/**
 * `acp_run` 后台执行 v1 —— 独立端到端验收（真链路，不是重跑后端单测）。
 *
 * 与 `test/background-acp-jobs.test.ts`（注入假 `run`、不起子进程）互补：这里从**脚本化假厂商**出发，
 * 经真 harness → 真 `acp_run` 工具 → 真 `BackgroundJobService` → 真 `fake-acp-agent.mjs` 子进程，
 * 再回来验证 `bot.db` / `GET /api/threads/:cid/bg-jobs` / 日志接口 / `bg_job` SSE 事件 / 完成投递 entry。
 *
 * 四个关键事实（设计这份用例时踩出来的）：
 *  1. 默认 `standard` 预设下 `acp.delegate` 为 `ask`：模型第一次调用 `acp_run` 会先挂审批卡。主对话用例走真实路径
 *     `GET /api/approvals?status=pending` → `POST /api/approvals/:id/decide`，不是绕过工具层。
 *  2. 审批通过后，被批的那次调用会被直接执行；随后模型会收到一条「用户已批准…请直接再次调用」的恢复提示。
 *     脚本化模型对这条提示只回文本，否则同一次委派会开出第二个 job（第一次写成脚本时就踩到了）。
 *  3. `acp_run` 是延迟工具：脚本化模型必须先调 `tool_search`，第二轮请求的工具表里才会出现 `acp_run`。
 *  4. 后台权限 `ask` 的 fail-closed 只能在**真 ACP 子进程**里验证：fixture 的 `ASK_PERMISSION_WRITE` 会发
 *     `session/request_permission`，平台必须在无人值守时直接拒绝，并把 `perm=reject-1` 回给智能体。
 */
import assert from 'node:assert/strict';
import { execSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-acp-bg-e2e-home-'));
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-acp-bg-e2e-data-'));
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-acp-bg-e2e-ws-'));
process.env.HOME = home;
process.env.PI_BOT_DATA = dataDir;
process.env.PI_BOT_NO_SERVE = '1';
// 本文件自带假厂商目录（见下方写入 $HOME/.pi/agent/models.json），显式钉住，别读跑测试那台机器的目录。
process.env.PI_MODELS_PATH = path.join(home, '.pi', 'agent', 'models.json');

// ---------------------------------------------------------------- scripted provider

const requests: string[] = [];
const toolNamesPerRequest: string[][] = [];

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) =>
        typeof part === 'object' && part && 'text' in part ? String((part as { text: string }).text) : '',
      )
      .join('\n');
  }
  return '';
}

function messagesOf(body: unknown): any[] {
  const messages = (body as { messages?: unknown })?.messages;
  return Array.isArray(messages) ? (messages as any[]) : [];
}

function lastAssistantToolName(messages: any[]): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message?.role === 'assistant' && Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
      return String(message.tool_calls[message.tool_calls.length - 1]?.function?.name ?? '');
    }
  }
  return '';
}

/** 每个场景的 `acp_run` 参数：agent 固定、prompt 里带 fixture 指令与场景标记。 */
const SCENARIO_ARGS: Record<string, { agent: string; args: Record<string, unknown> }> = {
  main: {
    agent: 'e2e-main',
    args: {
      agent: 'e2e-main',
      prompt: 'E2E_MAIN_TASK DELAY_MS:1800 STREAM_STEPS:3:150',
      background: true,
    },
  },
  stop: {
    agent: 'e2e-stop',
    args: { agent: 'e2e-stop', prompt: 'E2E_STOP_TASK SLEEP_FOR_CANCEL', background: true },
  },
  perm: {
    agent: 'e2e-perm',
    args: { agent: 'e2e-perm', prompt: 'E2E_PERM_TASK ASK_PERMISSION_FETCH', background: true },
  },
};

function scenarioOf(messages: any[]): string {
  const joined = messages.map((m) => textOf(m.content)).join('\n');
  const match = joined.match(/\[\[E2E:([a-z0-9-]+)\]\]/);
  return match?.[1] ?? '';
}

type Reply = { kind: 'text'; text: string } | { kind: 'tool'; name: string; args: Record<string, unknown> };

/**
 * 剧本：
 *  - 完成通知（`app.bg-job-done`）→ 只回文本（证明唤醒确实进了模型，而不是堆在队列里）。
 *  - 审批恢复提示 → 只回文本（被批的调用已经执行过，重复调用会开第二个 job）。
 *  - 上一次是 `tool_search` 的工具结果 → 调 `acp_run`（参数按场景）。
 *  - 新用户消息 → 先 `tool_search` 载入延迟工具。
 */
function decideReply(body: unknown): Reply {
  const messages = messagesOf(body);
  const allText = messages.map((m) => `${textOf(m.content)}\n${JSON.stringify(m.tool_calls ?? '')}`).join('\n');
  if (allText.includes('app.bg-job-done') || allText.includes('bg_job_done')) {
    return { kind: 'text', text: 'WAKE_OK' };
  }
  const lastUserText = [...messages].reverse().find((m) => m.role === 'user');
  const userText = lastUserText ? textOf(lastUserText.content) : '';
  if (userText.includes('用户已批准工具调用审批') || userText.includes('用户已拒绝工具调用审批')) {
    return { kind: 'text', text: 'APPROVAL_RESUME_OK' };
  }
  const last = messages[messages.length - 1];
  if (last?.role === 'tool') {
    const callName = lastAssistantToolName(messages);
    if (callName === 'tool_search') {
      const scenario = scenarioOf(messages);
      const entry = SCENARIO_ARGS[scenario];
      assert.ok(entry, `provider 收到未知场景：${scenario}`);
      return { kind: 'tool', name: 'acp_run', args: entry.args };
    }
    return { kind: 'text', text: `TOOL_DONE(${callName})` };
  }
  return { kind: 'tool', name: 'tool_search', args: { query: 'acp_run' } };
}

function sseJson(res: http.ServerResponse, delta: Record<string, unknown>, finish: string | null): void {
  res.write(
    `data: ${JSON.stringify({
      id: 'chatcmpl-acp-bg-e2e',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'fake-1',
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`,
  );
}

function writeReply(res: http.ServerResponse, reply: Reply): void {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
  if (reply.kind === 'text') {
    sseJson(res, { role: 'assistant', content: reply.text }, null);
    sseJson(res, {}, 'stop');
  } else {
    sseJson(
      res,
      {
        role: 'assistant',
        content: '',
        tool_calls: [
          {
            index: 0,
            id: `call_${reply.name}_${Math.random().toString(36).slice(2, 8)}`,
            type: 'function',
            function: { name: reply.name, arguments: JSON.stringify(reply.args) },
          },
        ],
      },
      null,
    );
    sseJson(res, {}, 'tool_calls');
  }
  res.write('data: [DONE]\n\n');
  res.end();
}

const provider = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (part) => (raw += part));
  req.on('end', () => {
    requests.push(raw);
    let body: unknown = {};
    try {
      body = JSON.parse(raw);
    } catch {
      body = {};
    }
    try {
      toolNamesPerRequest.push(
        ((body as { tools?: any[] }).tools ?? []).map((tool) => String(tool.function?.name ?? tool.name ?? '?')),
      );
      writeReply(res, decideReply(body));
    } catch (error) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
    }
  });
});

await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve));
const providerPort = (provider.address() as { port: number }).port;
fs.mkdirSync(path.join(home, '.pi', 'agent'), { recursive: true });
fs.writeFileSync(
  process.env.PI_MODELS_PATH,
  JSON.stringify({
    providers: {
      fake: {
        name: 'Fake',
        baseUrl: `http://127.0.0.1:${providerPort}/v1`,
        api: 'openai-completions',
        apiKey: 'test-key',
        models: [{ id: 'fake-1', name: 'Fake', contextWindow: 100_000, maxTokens: 2048 }],
      },
    },
  }),
);

// ---------------------------------------------------------------- real platform

const { app, platform } = await import('../src/server.js');
const { conversationIdOf } = await import('../src/domain/conversation-id.js');
const { closeAllAcpClients } = await import('../src/runtime/acp-manager.js');
const { createAcpPlugin } = await import('../src/plugins/acp.js');
const { h, importWeb } = await import('./helpers/web.js');

const ctx = BACKGROUND_CONTEXT;
const fixturePath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/fake-acp-agent.mjs');
await platform.ready;

after(async () => {
  await closeAllAcpClients();
  await platform.stop();
  await new Promise<void>((resolve) => provider.close(() => resolve()));
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor<T>(check: () => T | Promise<T>, what: string, timeoutMs = 30_000): Promise<Exclude<T, false | null | undefined>> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value as Exclude<T, false | null | undefined>;
    } catch (error) {
      lastError = error;
    }
    await sleep(50);
  }
  throw new Error(`waitFor timed out: ${what}${lastError ? ` (last error: ${String(lastError)})` : ''}`);
}

async function apiJson(method: string, urlPath: string, body?: unknown): Promise<{ status: number; data: any }> {
  const res = await app.request(urlPath, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let parsed: any = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    // keep raw text
  }
  return { status: res.status, data: parsed };
}

async function setupAgent(id: string, options: { permissionMode?: string; cwd: string }): Promise<void> {
  const res = await apiJson('PUT', `/api/acp/${encodeURIComponent(id)}`, {
    name: `Agent ${id}`,
    description: 'E2E fake ACP agent',
    command: process.execPath,
    args: [fixturePath],
    cwd: options.cwd,
    permissionMode: options.permissionMode ?? 'follow_policy',
  });
  assert.equal(res.status, 200, JSON.stringify(res.data));
}

async function createBot(name: string): Promise<string> {
  const res = await apiJson('POST', '/api/bots', { name, model: { provider: 'fake', modelId: 'fake-1' } });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  return String(res.data.id);
}

async function dmOf(botId: string): Promise<string> {
  const dm = await platform.ensureDmThread(botId);
  return String(dm.id);
}

async function sendUserText(botId: string, text: string): Promise<void> {
  const res = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, { text });
  assert.equal(res.status, 200, JSON.stringify(res.data));
}

async function approvePendingAcpRun(conversationId: string): Promise<number> {
  const pending = await waitFor(async () => {
    const res = await apiJson('GET', '/api/approvals?status=pending');
    const rows = Array.isArray(res.data) ? res.data : [];
    const hit = rows.filter((row: any) => row.tool === 'acp_run' && row.conversationId === conversationId);
    return hit.length > 0 ? hit : false;
  }, 'pending acp_run approval');
  for (const row of pending) {
    const res = await apiJson('POST', `/api/approvals/${encodeURIComponent(row.id)}/decide`, { decision: 'allow' });
    assert.equal(res.status, 200, JSON.stringify(res.data));
  }
  return pending.length;
}

interface RawEntry {
  kind: string;
  data: any;
  /** `model` 的 JSON 串：工具结果 / 告警正文都在里面，断言只读它，不改写。 */
  text: string;
}

/** 真会话的原始 entry（含 `data` 与 model 内容），分页读到尾。 */
async function rawEntries(conversationId: string): Promise<RawEntry[]> {
  const conversation = await platform.harnessInstance.conversation(conversationIdOf(conversationId), ctx);
  if (!conversation) return [];
  const out: RawEntry[] = [];
  let cursor: any;
  for (let page = 0; page < 50; page += 1) {
    const chunk = await conversation.entries({ order: 'ascending' }, 200, cursor, ctx);
    for (const record of chunk.items) {
      out.push({
        kind: record.kind,
        data: record.data as any,
        text: record.model ? JSON.stringify(record.model) : '',
      });
    }
    cursor = chunk.next;
    if (!cursor) break;
  }
  return out;
}

async function listJobs(conversationId: string): Promise<any[]> {
  const res = await apiJson('GET', `/api/threads/${conversationId}/bg-jobs`);
  assert.equal(res.status, 200, JSON.stringify(res.data));
  return Array.isArray(res.data.jobs) ? res.data.jobs : [];
}

/** cwd 归一：macOS 的 `/var` 是 `/private/var` 的软链，lsof 报真实路径，不归一就和 tmpdir 写法对不上。 */
function realCwd(target: string): string {
  try {
    return fs.realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

/**
 * 跑 fake-acp-agent 子进程的 PID：cmdline 同一份 fixture + 该 agent 自己的 cwd（每个场景一个目录）。
 * Linux 读 `/proc/<pid>/cwd`；macOS 没有 /proc，先 `ps -axo pid=,args=`（macOS/Linux 通用）找 fixture 进程，
 * 再用 `lsof -d cwd` 取各自的 cwd，语义与 Linux 分支一致。按 cwd 区分是必须的：场景之间的进程可以共存，
 * 前一个场景的 warm session 进程在收尾前会一直挂着，不能算到这个场景头上。
 */
function acpFixtureProcesses(cwd: string): number[] {
  if (process.platform !== 'linux') {
    const pids: number[] = [];
    const table = execSync('ps -axo pid=,args=', { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
    for (const line of table.split('\n')) {
      const match = /^\s*(\d+)\s+(.*)$/.exec(line);
      if (!match) continue;
      const pid = Number(match[1]);
      const args = match[2] ?? '';
      if (!args.includes('fake-acp-agent.mjs')) continue;
      pids.push(pid);
    }
    if (pids.length === 0) return [];
    // `lsof -Fn` 每组三行（p<PID> / f<fd> / n<路径>）。某个 PID 刚好退出会让 lsof 非零退出，但已打印的 stdout 仍可用。
    const lsofBin = fs.existsSync('/usr/sbin/lsof') ? '/usr/sbin/lsof' : 'lsof';
    const lsof = spawnSync(lsofBin, ['-a', '-p', pids.join(','), '-d', 'cwd', '-Fn'], { encoding: 'utf8' });
    const cwds = new Map<number, string>();
    let current = 0;
    for (const line of (lsof.stdout ?? '').split('\n')) {
      if (line.startsWith('p')) current = Number(line.slice(1));
      else if (line.startsWith('n') && current > 0) cwds.set(current, line.slice(1));
    }
    const wanted = realCwd(cwd);
    return pids.filter((pid) => {
      const link = cwds.get(pid);
      return link !== undefined && realCwd(link) === wanted;
    });
  }
  const resolved = path.resolve(cwd);
  const pids: number[] = [];
  for (const name of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const cmdline = fs.readFileSync(`/proc/${name}/cmdline`, 'utf8');
      if (!cmdline.includes('fake-acp-agent.mjs')) continue;
      const link = fs.readlinkSync(`/proc/${name}/cwd`);
      if (path.resolve(link) === resolved) pids.push(Number(name));
    } catch {
      // 进程已退出 / 无权限：都不算命中。
    }
  }
  return pids;
}

function workspaceFor(name: string): string {
  const dir = path.join(tmpRoot, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// ---------------------------------------------------------------- tests

test('1. 主对话 background:true：转后台 + bg-jobs/日志可见 + 完成投递恰好一条 + SSE/reducer 更新', async () => {
  const workspace = workspaceFor('main');
  await setupAgent('e2e-main', { cwd: workspace });
  const botId = await createBot('E2E 主对话');
  const cid = await dmOf(botId);

  const ssePayloads: any[] = [];
  const unsubscribe = platform.events.subscribe((event: any) => {
    if (event?.type === 'bg_job' && event.data?.conversationId === cid) ssePayloads.push(event.data);
  });

  try {
    await sendUserText(botId, '[[E2E:main]] 把这份任务交给外部智能体后台执行');
    assert.equal(await approvePendingAcpRun(cid), 1, '主对话的委派必须走一次真实审批');

    const visible = await waitFor(async () => {
      const jobs = await listJobs(cid);
      const job = jobs.find((candidate: any) => candidate.kind === 'acp' && candidate.acpAgent === 'e2e-main');
      return job ?? false;
    }, 'ACP job appears in GET bg-jobs');
    const jobId = String(visible.id);
    assert.ok(jobId.startsWith('bg_'), jobId);
    assert.equal(visible.status, 'running');
    assert.equal(visible.envId, 'local');
    assert.equal(visible.daemon, false);
    assert.ok(String(visible.command).startsWith('acp:e2e-main E2E_MAIN_TASK'), visible.command);
    assert.equal(String(visible.command).includes('STREAM_STEPS'), true, 'command 是首行摘要');

    // 1a. 工具立刻返回 jobId：该 entry 在任务还 running 时就已经落进会话。
    const toolText = await waitFor(async () => {
      const entries = await rawEntries(cid);
      const hit = entries.find(
        (entry) => entry.kind === 'pi.tool-result' && entry.text.includes(jobId) && entry.text.includes('已转入后台执行'),
      );
      return hit?.text ?? false;
    }, 'acp_run tool result mentions the job id');
    assert.ok(toolText.includes('外部智能体 e2e-main'), '工具返回要写明外部智能体');
    assert.ok(toolText.includes('完成后会自动唤醒当前对话'), '主对话 notifyOnExit=true 的唤醒提示');
    const stillRunning = (await listJobs(cid)).find((job: any) => job.id === jobId);
    assert.equal(stillRunning?.status, 'running', '工具返回时任务必须仍在跑（= 立即返回，不是同步等结果）');

    // 1b. 日志接口能读到流式 chunk（不是等完成后一次性写）。
    const streamed = await waitFor(async () => {
      const res = await apiJson('GET', `/api/threads/${cid}/bg-jobs/${jobId}/logs?tail=1&tailLines=400`);
      if (res.status !== 200) return false;
      const content = String(res.data.content ?? '');
      return content.includes('[acp] agent=e2e-main') && content.includes('step-2;') ? res.data : false;
    }, 'streaming chunks reach the job log');
    assert.ok(String(streamed.content).includes('step-1;'), '第一段流式输出也要在日志里');

    // 1c. 完成：状态 + sessionId 落库，日志有尾行。
    const finished = await waitFor(async () => {
      const job = (await listJobs(cid)).find((candidate: any) => candidate.id === jobId);
      return job?.status === 'completed' ? job : false;
    }, 'job completed');
    const sessionId = String(finished.acpSessionId);
    assert.ok(sessionId.startsWith('sess-'), `sessionId 未回填：${sessionId}`);
    const logRes = await apiJson('GET', `/api/threads/${cid}/bg-jobs/${jobId}/logs?tail=1&tailLines=400`);
    assert.equal(logRes.status, 200);
    assert.ok(String(logRes.data.content).includes(`[acp] status=completed sessionId=${sessionId} stopReason=end_turn`), String(logRes.data.content).slice(-400));

    // 1d. 完成投递：恰好一条 app.bg-job-done，data.kind='acp'，带 sessionId；正文是外部智能体文案。
    const delivered = await waitFor(async () => {
      const entries = await rawEntries(cid);
      const hits = entries.filter((entry) => entry.kind === 'app.bg-job-done' && entry.data?.jobId === jobId);
      return hits.length > 0 ? hits : false;
    }, 'bg-job-done delivery');
    assert.equal(delivered.length, 1, '一次完成只能投一条');
    assert.equal(delivered[0]!.data.kind, 'acp');
    assert.equal(delivered[0]!.data.acpAgent, 'e2e-main');
    assert.equal(delivered[0]!.data.acpSessionId, sessionId);
    assert.match(String(delivered[0]!.data.summary), /外部智能体任务/);
    assert.ok(delivered[0]!.text.includes('外部智能体任务已完成通知'));
    assert.ok(delivered[0]!.text.includes(sessionId), '唤醒正文要带 sessionId');
    assert.equal(delivered[0]!.text.includes('后台命令'), false, 'ACP 不应复用 shell 文案');

    // 1e. 唤醒真的进了模型；再查无重复条目。
    await waitFor(async () => {
      const entries = await rawEntries(cid);
      return entries.some((entry) => entry.kind === 'pi.assistant' && entry.text.includes('WAKE_OK'));
    }, 'wake reaches the model');
    await sleep(400);
    const doneAgain = (await rawEntries(cid)).filter(
      (entry) => entry.kind === 'app.bg-job-done' && entry.data?.jobId === jobId,
    );
    assert.equal(doneAgain.length, 1, '唤醒后不得重复投递');

    // 1f. SSE payload：kind/acpAgent/acpSessionId 一路带到底；前端 reducer 用同一份 payload 能更新列表。
    assert.ok(ssePayloads.length >= 2, `bg_job 事件太少：${ssePayloads.length}`);
    const withJob = ssePayloads.filter((payload) => (payload.jobs ?? []).some((job: any) => job.id === jobId));
    assert.ok(withJob.length >= 2, '至少要有启动与收尾两个 bg_job 事件');
    assert.ok(
      withJob.some((payload) => payload.jobs.some((job: any) => job.id === jobId && job.kind === 'acp' && job.acpAgent === 'e2e-main')),
      'SSE 首帧就应带 kind/acpAgent',
    );
    const finalPayload = withJob[withJob.length - 1]!;
    const finalJob = finalPayload.jobs.find((job: any) => job.id === jobId);
    assert.equal(finalJob.status, 'completed');
    assert.equal(finalJob.acpSessionId, sessionId);

    const { handleBgJob } = await importWeb<{ handleBgJob: (e: { data: string }, ctx: any, scope: { es: unknown }) => void }>(
      'app/events/transcriptHandlers',
    );
    const { setLiveState } = await importWeb<{ setLiveState: (next: unknown) => void }>('app/appStore');
    const { store } = await importWeb<{ store: { get: () => any } }>('store/state');
    setLiveState(null);
    const es = {};
    handleBgJob(
      { data: JSON.stringify(finalPayload) },
      {
        conversationId: cid,
        live: { disposed: false, currentEs: es },
        sseLiveRef: { current: null },
        touchActivity: () => {},
      },
      { es },
    );
    const liveJobs = store.get().threads.live?.backgroundJobs ?? [];
    const reduced = liveJobs.find((job: any) => job.id === jobId);
    assert.ok(reduced, 'reducer 没把 ACP job 写进 live.backgroundJobs');
    assert.equal(reduced.kind, 'acp');
    assert.equal(reduced.acpAgent, 'e2e-main');
    assert.equal(reduced.acpSessionId, sessionId);
    setLiveState(null);

    // 1g. 会话视图里也没有重复的投递行（UI 直接读 entries）。
    const thread = await apiJson('GET', `/api/threads/${cid}`);
    const visibleDone = (thread.data.entries ?? []).filter((entry: any) => entry.kind === 'app.bg-job-done');
    assert.equal(visibleDone.length, 1);
  } finally {
    unsubscribe();
  }
});

test('2. 停止：POST stop → cancelled、日志/状态一致、子进程退出、无残留唤醒', async () => {
  const workspace = workspaceFor('stop');
  await setupAgent('e2e-stop', { cwd: workspace });
  const botId = await createBot('E2E 停止');
  const cid = await dmOf(botId);

  await sendUserText(botId, '[[E2E:stop]] 起一个可停止的后台任务');
  await approvePendingAcpRun(cid);
  const job = await waitFor(async () => {
    const hit = (await listJobs(cid)).find((candidate: any) => candidate.kind === 'acp' && candidate.acpAgent === 'e2e-stop');
    return hit?.status === 'running' ? hit : false;
  }, 'stop scenario job running');
  const jobId = String(job.id);

  // 先确认外部进程真的起来了，否则「停止后没有残留」是空断言。
  await waitFor(() => acpFixtureProcesses(workspace).length > 0, 'fake ACP child spawned');

  const stopRes = await apiJson('POST', `/api/threads/${cid}/bg-jobs/${jobId}/stop`);
  assert.equal(stopRes.status, 200, JSON.stringify(stopRes.data));
  assert.equal(stopRes.data.ok, true);
  assert.equal(stopRes.data.job.status, 'cancelled');
  assert.equal(String(stopRes.data.job.error), '用户在界面手动终止');

  const afterStop = await waitFor(async () => {
    const hit = (await listJobs(cid)).find((candidate: any) => candidate.id === jobId);
    return hit?.status === 'cancelled' ? hit : false;
  }, 'bg-jobs reflects cancelled');
  assert.equal(afterStop.status, 'cancelled');

  const logRes = await apiJson('GET', `/api/threads/${cid}/bg-jobs/${jobId}/logs?tail=1&tailLines=400`);
  assert.equal(logRes.status, 200);
  const logText = String(logRes.data.content ?? '');
  assert.ok(logText.includes('status=cancelled'), `日志尾行必须是 cancelled：${logText.slice(-300)}`);
  assert.ok(logText.includes('stopReason=cancelled'), '取消原因也要落日志');

  // service 的 live handle 释放；外部进程按 cancel + evictWarmSession 退出。
  assert.equal((platform.backgroundJobs as any).active.has(jobId), false, '停止后不应再持有 active handle');
  await waitFor(() => acpFixtureProcesses(workspace).length === 0, 'stopped ACP child exited', 15_000);

  // 主动取消不投递。
  await sleep(500);
  const entries = await rawEntries(cid);
  assert.equal(
    entries.filter((entry) => entry.kind === 'app.bg-job-done' && entry.data?.jobId === jobId).length,
    0,
    'cancelled 任务不得投递完成通知',
  );
});

test('3. 权限 fail-closed：后台 permissionMode=ask 的 ask 自动拒绝（不建卡）+ audit + 日志行，任务正常收尾', async () => {
  const workspace = workspaceFor('perm');
  await setupAgent('e2e-perm', { cwd: workspace, permissionMode: 'ask' });
  const botId = await createBot('E2E 权限');
  const cid = await dmOf(botId);

  await sendUserText(botId, '[[E2E:perm]] 后台任务里请求一次本可放行的网络操作（sync 下会弹卡）');
  await approvePendingAcpRun(cid);

  const job = await waitFor(async () => {
    const hit = (await listJobs(cid)).find((candidate: any) => candidate.kind === 'acp' && candidate.acpAgent === 'e2e-perm');
    return hit ?? false;
  }, 'permission scenario job visible');
  const jobId = String(job.id);

  const finished = await waitFor(async () => {
    const hit = (await listJobs(cid)).find((candidate: any) => candidate.id === jobId);
    return hit?.status === 'completed' ? hit : false;
  }, 'permission scenario job settles (no hang)', 40_000);
  assert.equal(finished.status, 'completed');

  const logRes = await apiJson('GET', `/api/threads/${cid}/bg-jobs/${jobId}/logs?tail=1&tailLines=600`);
  const logText = String(logRes.data.content ?? '');
  assert.ok(logText.includes('[权限] 后台无人审批，已拒绝：'), `日志缺拒绝行：${logText.slice(-500)}`);
  assert.ok(logText.includes('perm=reject-1'), '外部智能体必须收到 reject 选项（证明真的被拒，不是没问）');

  const audit = platform.db.listAudit(400);
  assert.ok(
    audit.some(
      (row: any) =>
        row.conversationId === cid &&
        row.decision === 'deny' &&
        row.capability === 'network' &&
        String(row.detail).includes('后台执行无人值守'),
    ),
    'audit 必须留下 deny 记录',
  );

  // 只应存在「委派 acp_run」这一张审批卡；后台权限 ask 不得再建审批。
  const approvals = platform.db.listApprovals().filter((row: any) => row.conversationId === cid);
  assert.equal(approvals.length, 1, `后台权限 ask 不应创建审批卡：${JSON.stringify(approvals.map((a: any) => a.tool))}`);
  assert.equal(approvals[0]!.tool, 'acp_run');
  assert.equal(
    platform.db.listApprovals('pending').filter((row: any) => row.conversationId === cid).length,
    0,
    '不得留下 pending 审批',
  );
});

test('4. 会话种类闸门：分身/定时拒绝且提示同步调用；工单允许但 notifyOnExit=false 不投递', async () => {
  const workspace = workspaceFor('gate');
  await setupAgent('e2e-gate', { cwd: workspace });
  const botId = await createBot('E2E 会话闸门');
  const cid = await dmOf(botId);

  const services = (platform as unknown as { services: any }).services;
  const acpRunTool = createAcpPlugin(services).tools?.find((tool: any) => tool.name === 'acp_run');
  assert.ok(acpRunTool, 'acp_run 必须存在');

  async function invoke(snapshot: ((doc: unknown, id: unknown, context: unknown) => Promise<unknown>) | undefined, args: Record<string, unknown>) {
    const out = await (acpRunTool as any).execute(
      args,
      { conversationId: cid, snapshot } as any,
      ctx,
    );
    const block = (out.output ?? [])[0];
    return {
      isError: Boolean(out.isError),
      text: block && block.type === 'text' ? String(block.text) : '',
      details: out.details as any,
    };
  }

  // 分身 / 定时：拒绝，文案必须说「改用同步 acp_run」，不能写死 bash / 建议 daemon。
  for (const [label, taskId] of [
    ['分身', 'sa_e2e_gate'],
    ['定时任务', 'sched:e2e_gate'],
  ] as const) {
    const res = await invoke(async () => ({ kind: 'task', taskId, botId }), {
      agent: 'e2e-gate',
      prompt: `E2E_GATE_${label}`,
      background: true,
    });
    assert.equal(res.isError, true, `${label} 必须拒绝`);
    assert.ok(res.text.includes('分身会话或定时任务不支持非常驻的后台执行'), res.text);
    assert.ok(res.text.includes('请改用同步 acp_run 调用'), `${label} 的出路必须是同步 acp_run：${res.text}`);
    assert.equal(res.text.includes('daemon: true'), false, 'ACP 没有 daemon，不该建议 daemon');
  }
  assert.equal(platform.db.listBackgroundJobs({ conversationId: cid, status: 'all', limit: 50 }).length, 0);

  // 缺 snapshot / kind 非法：fail-closed。
  const noSnapshot = await invoke(undefined, { agent: 'e2e-gate', prompt: 'E2E_GATE_NONE', background: true });
  assert.equal(noSnapshot.isError, true);
  assert.ok(noSnapshot.text.includes('缺少会话快照接口'), noSnapshot.text);
  const badKind = await invoke(async () => ({ kind: 'weird', taskId: 'x', botId }), {
    agent: 'e2e-gate',
    prompt: 'E2E_GATE_BAD',
    background: true,
  });
  assert.equal(badKind.isError, true);
  assert.ok(badKind.text.includes('无法识别当前会话类型'), badKind.text);

  // 工单：允许，但 notifyOnExit=false → 完成不投递、不唤醒。
  const assignment = await invoke(async () => ({ kind: 'task', taskId: 'task_e2e_gate', botId }), {
    agent: 'e2e-gate',
    prompt: 'E2E_GATE_ASSIGNMENT DELAY_MS:200',
    background: true,
  });
  assert.equal(assignment.isError, false, assignment.text);
  const jobId = String(assignment.details?.backgroundJobId ?? '');
  assert.ok(jobId.startsWith('bg_'), JSON.stringify(assignment.details));
  assert.ok(assignment.text.includes('外部智能体任务已启动（不会自动通知'), assignment.text);
  const row = await waitFor(() => {
    const current = platform.db.getBackgroundJob(jobId);
    return current?.status === 'completed' ? current : false;
  }, 'assignment job completed');
  assert.equal(row.notifyOnExit, false);
  assert.equal(row.kind, 'acp');
  await sleep(400);
  const entries = await rawEntries(cid);
  assert.equal(
    entries.filter((entry) => entry.kind === 'app.bg-job-done' && entry.data?.jobId === jobId).length,
    0,
    '工单会话不允许自动唤醒',
  );
});

test('5. waitSec：窗口内完成=completed_sync 不唤醒；窗口外转后台，完成后照常投递', async () => {
  const workspace = workspaceFor('wait');
  await setupAgent('e2e-wait', { cwd: workspace });
  const botId = await createBot('E2E waitSec');
  const cid = await dmOf(botId);

  const services = (platform as unknown as { services: any }).services;
  const acpRunTool = createAcpPlugin(services).tools?.find((tool: any) => tool.name === 'acp_run');
  assert.ok(acpRunTool);
  const snapshot = async () => ({ kind: 'dm', botId });
  const invoke = async (args: Record<string, unknown>) => {
    const out = await (acpRunTool as any).execute(args, { conversationId: cid, snapshot } as any, ctx);
    const block = (out.output ?? [])[0];
    return {
      isError: Boolean(out.isError),
      text: block && block.type === 'text' ? String(block.text) : '',
      details: out.details as any,
    };
  };

  // 5a. 窗口内完成：直接拿结果，不等后台，也不投递。
  const fast = await invoke({ agent: 'e2e-wait', prompt: 'E2E_WAIT_FAST DELAY_MS:150', waitSec: 5 });
  assert.equal(fast.isError, false, fast.text);
  assert.ok(fast.text.includes('ACP sessionId: sess-'), fast.text);
  assert.ok(fast.text.includes('status: completed'), fast.text);
  assert.equal(fast.text.includes('已转入后台执行'), false, '窗口内完成不该说已转后台');
  const fastJobId = String(fast.details?.backgroundJobId ?? '');
  const fastRow = platform.db.getBackgroundJob(fastJobId)!;
  assert.equal(fastRow.status, 'completed');
  assert.equal(fastRow.notifyOnExit, true);
  await sleep(400);
  assert.equal(
    (await rawEntries(cid)).filter((entry) => entry.kind === 'app.bg-job-done' && entry.data?.jobId === fastJobId).length,
    0,
    'completed_sync 不得唤醒',
  );

  // 5b. 窗口外：转后台 → 完成后按 notifyOnExit 投递。
  const slow = await invoke({ agent: 'e2e-wait', prompt: 'E2E_WAIT_SLOW DELAY_MS:2200', waitSec: 1 });
  assert.equal(slow.isError, false, slow.text);
  assert.ok(slow.text.includes('已转入后台执行'), slow.text);
  assert.ok(slow.text.includes('外部智能体 e2e-wait'), slow.text);
  const slowJobId = String(slow.details?.backgroundJobId ?? '');
  const slowRow = await waitFor(() => {
    const current = platform.db.getBackgroundJob(slowJobId);
    return current?.status === 'completed' ? current : false;
  }, 'waitSec window expiry job completed', 30_000);
  assert.ok(String(slowRow.acpSessionId).startsWith('sess-'));
  await waitFor(async () => {
    const entries = await rawEntries(cid);
    return entries.filter((entry) => entry.kind === 'app.bg-job-done' && entry.data?.jobId === slowJobId).length === 1;
  }, 'window-expiry job delivers once');
});
