/**
 * ACP 外部智能体、旁路 `completeSimple`（记忆蒸馏 / 风险分类）与异常中断 DM 的用量入账回归测试。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-usage-acp-bypass-'));
const data = path.join(root, 'data');
const workspaceDir = path.join(root, 'workspace');
fs.mkdirSync(data, { recursive: true, mode: 0o700 });
fs.mkdirSync(workspaceDir, { recursive: true });

const PROMPT_TOKENS = 1200;
const COMPLETION_TOKENS = 120;
const CACHE_READ_TOKENS = 200;
const INPUT_PER_CALL = PROMPT_TOKENS - CACHE_READ_TOKENS;

interface ChatMsg {
  role?: string;
  content?: unknown;
}

interface ReqTool {
  function?: { name?: string };
}

function readMessages(body: unknown): ChatMsg[] {
  const list = (body as { messages?: ChatMsg[] })?.messages;
  return Array.isArray(list) ? list : [];
}

function textOfContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === 'string' ? part : (part as { text?: string }).text ?? ''))
      .join('\n');
  }
  return '';
}

function lastUserText(messages: ChatMsg[]): string {
  const users = messages.filter((m) => m.role === 'user');
  const last = users[users.length - 1];
  return textOfContent(last?.content);
}

let requestSeq = 0;

function writeSseUsage(res: http.ServerResponse): void {
  res.write(
    `data: ${JSON.stringify({
      id: 'chatcmpl-scripted',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'scripted-1',
      choices: [],
      usage: {
        prompt_tokens: PROMPT_TOKENS,
        completion_tokens: COMPLETION_TOKENS,
        total_tokens: PROMPT_TOKENS + COMPLETION_TOKENS,
        prompt_tokens_details: { cached_tokens: CACHE_READ_TOKENS },
      },
    })}\n\n`,
  );
  res.write('data: [DONE]\n\n');
  res.end();
}

function writeSseChunk(res: http.ServerResponse, delta: unknown, finishReason: string | null): void {
  res.write(
    `data: ${JSON.stringify({
      id: 'chatcmpl-scripted',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'scripted-1',
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    })}\n\n`,
  );
}

const provider = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (part) => (raw += part));
  req.on('end', () => {
    if (res.destroyed || res.writableEnded) return;
    requestSeq += 1;
    const seq = requestSeq;
    let body: { messages?: ChatMsg[]; tools?: ReqTool[] } = {};
    try {
      body = JSON.parse(raw) as { messages?: ChatMsg[]; tools?: ReqTool[] };
    } catch {
      body = {};
    }
    const messages = readMessages(body);
    const userText = lastUserText(messages);
    const hasToolResult = messages.some((m) => m.role === 'tool');
    const isAbortScenario = messages.some(
      (m) => m.role === 'user' && textOfContent(m.content).includes('ABORT_AFTER_TOOL'),
    );

    if (isAbortScenario && hasToolResult) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          error: { message: 'simulated step-2 failure after tool result', type: 'invalid_request_error' },
        }),
      );
      return;
    }

    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    });

    if (isAbortScenario && !hasToolResult) {
      const toolNames = (body.tools ?? [])
        .map((t) => t.function?.name)
        .filter((n): n is string => typeof n === 'string' && n.length > 0);
      const chosenName = toolNames.includes('memory') ? 'memory' : (toolNames[0] ?? 'memory');
      const chosenArgs =
        chosenName === 'memory' ? JSON.stringify({ action: 'view', scope: 'bot' }) : '{}';
      writeSseChunk(
        res,
        {
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: `call-abort-${seq}`,
              type: 'function',
              function: { name: chosenName, arguments: chosenArgs },
            },
          ],
        },
        null,
      );
      writeSseChunk(res, {}, 'tool_calls');
      writeSseUsage(res);
      return;
    }

    const content = userText.includes('Rule analysis:')
      ? JSON.stringify({ verdict: 'allow', reason: 'scripted safe build' })
      : `第 ${seq} 次响应`;
    writeSseChunk(res, { role: 'assistant', content }, null);
    writeSseChunk(res, {}, 'stop');
    writeSseUsage(res);
  });
});

await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', () => resolve()));
const providerPort = (provider.address() as import('node:net').AddressInfo).port;

const modelsPath = path.join(root, 'models.json');
fs.writeFileSync(
  modelsPath,
  JSON.stringify({
    $schema: 'https://pi.agent/models.json',
    providers: {
      scripted: {
        name: 'Scripted provider',
        api: 'openai-completions',
        apiKey: 'test-key',
        baseUrl: `http://127.0.0.1:${providerPort}/v1`,
        models: [
          { id: 'scripted-1', name: 'Scripted 1', contextWindow: 200000, maxTokens: 4096 },
          { id: 'gemini-4-neon', name: 'Gemini 4 Neon', contextWindow: 200000, maxTokens: 8192 },
        ],
      },
    },
  }),
  { mode: 0o600 },
);

process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';
process.env.PI_MODELS_PATH = modelsPath;

const { app, platform } = await import('../src/server.js');
const { closeAllAcpClients } = await import('../src/runtime/acp-manager.js');
const { conversationIdOf } = await import('../src/domain/conversation-id.js');
const usagePost = (platform as unknown as { usagePost: (conversationId: string) => Promise<unknown> }).usagePost;

const fixturePath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  'fixtures/fake-acp-agent.mjs',
);

await platform.ready;

after(async () => {
  await closeAllAcpClients();
  await platform.stop();
  await new Promise<void>((resolve) => provider.close(() => resolve()));
  fs.rmSync(root, { recursive: true, force: true });
});

interface UsageRow {
  day: string;
  bot_id: string;
  model: string;
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
  calls: number;
}

function usageRows(botId: string): UsageRow[] {
  return platform.db.db
    .prepare(
      `SELECT day, bot_id, model, input, output, cache_read, cache_write, calls
         FROM usage_daily WHERE bot_id = ? ORDER BY model`,
    )
    .all(botId) as unknown as UsageRow[];
}

async function apiJson(
  method: string,
  urlPath: string,
  body?: unknown,
): Promise<{ status: number; data: any }> {
  const res = await app.request(urlPath, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { status: res.status, data };
}

async function waitFor<T>(
  check: () => T | Promise<T>,
  label: string,
  timeoutMs = 20_000,
): Promise<Exclude<T, false | null | undefined>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await check();
    if (val) return val as Exclude<T, false | null | undefined>;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`waitFor timed out: ${label}`);
}

async function waitForThreadIdle(
  cid: string,
  minEntries: number,
  timeoutMs = 20_000,
): Promise<any> {
  let lastData: any;
  return await waitFor(async () => {
    const res = await apiJson('GET', `/api/threads/${encodeURIComponent(cid)}`);
    lastData = res.data;
    const entries = Array.isArray(lastData?.entries) ? lastData.entries : [];
    return entries.length >= minEntries && !lastData.live?.running ? lastData : false;
  }, `thread ${cid} idle >= ${minEntries} (len=${lastData?.entries?.length})`, timeoutMs);
}

async function setupFakeAgent(id: string): Promise<void> {
  const putRes = await apiJson('PUT', `/api/acp/${encodeURIComponent(id)}`, {
    name: `Agent ${id}`,
    description: 'Fake ACP Agent',
    command: process.execPath,
    args: [fixturePath],
    cwd: workspaceDir,
  });
  assert.equal(putRes.status, 200);
}

test('1. ACP DM：同 session 累计做差、session/load 后继续做差与 thoughtTokens 口径去重', async () => {
  await setupFakeAgent('fake-usage-dm');
  const created = await apiJson('POST', '/api/bots', {
    name: 'ACP-用量回归',
    acpAgentId: 'fake-usage-dm',
  });
  assert.equal(created.status, 200);
  const botId = created.data.id as string;
  const dm = await platform.ensureDmThread(botId);
  const cid = String(dm.id);

  // 第 1 轮：Codex 口径（thoughtTokens=50 已计入 outputTokens=200，input+output+cacheRead+cacheWrite === totalTokens=4250）
  const r1 = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
    text: 'TOKEN_USAGE:{"inputTokens":1000,"outputTokens":200,"cachedReadTokens":3000,"cachedWriteTokens":50,"thoughtTokens":50,"totalTokens":4250}',
  });
  assert.equal(r1.status, 200);
  await waitForThreadIdle(cid, 2);

  let rows = await waitFor(() => {
    const cur = usageRows(botId);
    return cur.length === 1 && cur[0].calls === 1 ? cur : false;
  }, 'turn 1 usage recorded');
  assert.equal(rows[0].model, 'acp:fake-usage-dm/gemini-4-neon');
  assert.equal(rows[0].input, 1000);
  assert.equal(rows[0].output, 200);
  assert.equal(rows[0].cache_read, 3000);
  assert.equal(rows[0].cache_write, 50);

  // 第 2 轮（热会话，PromptResponse.usage 上报会话累计值）：Gemini 口径（thoughtTokens=40 未计入 outputTokens=300 → 合计 340，差量 140）
  const r2 = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
    text: 'TOKEN_USAGE:{"inputTokens":1500,"outputTokens":300,"cachedReadTokens":4000,"cachedWriteTokens":50,"thoughtTokens":40,"totalTokens":5890}',
  });
  assert.equal(r2.status, 200);
  await waitForThreadIdle(cid, 4);

  rows = await waitFor(() => {
    const cur = usageRows(botId);
    return cur.length === 1 && cur[0].calls === 2 ? cur : false;
  }, 'turn 2 cumulative delta recorded');
  assert.equal(rows[0].input, 1500);
  assert.equal(rows[0].output, 340);
  assert.equal(rows[0].cache_read, 4000);
  assert.equal(rows[0].cache_write, 50);

  // 第 3 轮：关闭连接触发 session/load，继续按同一 sessionId 做差量（1700/390/4400/50 -> 增量 200/50/400/0）
  await closeAllAcpClients();
  const r3 = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
    text: 'TOKEN_USAGE:{"inputTokens":1700,"outputTokens":390,"cachedReadTokens":4400,"cachedWriteTokens":50}',
  });
  assert.equal(r3.status, 200);
  await waitForThreadIdle(cid, 6);

  rows = await waitFor(() => {
    const cur = usageRows(botId);
    return cur.length === 1 && cur[0].calls === 3 ? cur : false;
  }, 'turn 3 reload cumulative delta recorded');
  assert.equal(rows[0].input, 1700);
  assert.equal(rows[0].output, 390);
  assert.equal(rows[0].cache_read, 4400);
  assert.equal(rows[0].cache_write, 50);
});

test('2. ACP 派单与无 usage 分支：token 照常入账，无 usage 仍计 calls', async () => {
  await setupFakeAgent('fake-usage-worker');
  const caller = platform.store.createBot({
    name: '派单方-原生',
    model: { provider: 'scripted', modelId: 'scripted-1' },
    plugins: { config: { memory: { autoReview: 'off' } } },
  });
  const workerRes = await apiJson('POST', '/api/bots', {
    name: 'ACP-工人估算',
    acpAgentId: 'fake-usage-worker',
  });
  assert.equal(workerRes.status, 200);
  const workerId = workerRes.data.id as string;
  // #976 起 ACP Bot 也会在任务完成 / reset 时蒸馏记忆（会额外记一条旁路用量）；这里只测 ACP 回合用量。
  platform.store.saveBot({
    ...platform.store.getBot(workerId)!,
    plugins: { config: { memory: { autoReview: 'off' } } },
  });

  const callerDm = await platform.ensureDmThread(caller.id);
  const callerDmCid = String(callerDm.id);
  const work = (platform as unknown as {
    work: {
      assignTask: (input: {
        fromConversationId: string;
        toBotId: string;
        title: string;
        spec: string;
      }) => Promise<{ ok: boolean; task?: { id: string } }>;
    };
  }).work;

  const assigned = await work.assignTask({
    fromConversationId: callerDmCid,
    toBotId: workerId,
    title: 'ACP 目录价估算回归',
    spec: 'TOKEN_USAGE:{"inputTokens":100000,"outputTokens":5000,"cachedReadTokens":50000,"cachedWriteTokens":0}',
  });
  assert.equal(assigned.ok, true);
  const taskId = assigned.task?.id;
  assert.ok(taskId);

  await waitFor(() => {
    const task = platform.db.getTask(taskId);
    return task && task.status === 'completed' ? task : false;
  }, 'assignment task completed');
  // 等派单方 DM 回执唤醒收尾，避免清理阶段竞态
  await waitForThreadIdle(callerDmCid, 1);

  let rows = await waitFor(() => {
    const cur = usageRows(workerId);
    return cur.length === 1 && cur[0].calls === 1 ? cur : false;
  }, 'worker assignment usage recorded');
  assert.equal(rows[0].input, 100000);
  assert.equal(rows[0].output, 5000);
  assert.equal(rows[0].cache_read, 50000);

  // 再跑一轮 DM：不带 PromptResponse.usage → 仍计 calls=2，token 保持不变
  const workerDm = await platform.ensureDmThread(workerId);
  const workerDmCid = String(workerDm.id);
  const r2 = await apiJson('POST', `/api/bots/${encodeURIComponent(workerId)}/messages`, {
    text: 'ONLY_CALL_COUNT',
  });
  assert.equal(r2.status, 200);
  await waitForThreadIdle(workerDmCid, 2);

  rows = await waitFor(() => {
    const cur = usageRows(workerId);
    return cur.length === 1 && cur[0].calls === 2 ? cur : false;
  }, 'non-USD + no-usage turn counted');
  assert.equal(rows[0].input, 100000);
  assert.equal(rows[0].output, 5000);
  assert.equal(rows[0].cache_read, 50000);
});

test('3. 旁路 completeSimple：记忆蒸馏（distill-dm）与风险分类（autoMode）均进 usage_daily', async () => {
  const bot = platform.store.createBot({
    name: '旁路模型用量',
    model: { provider: 'scripted', modelId: 'scripted-1' },
    plugins: { config: { memory: { autoReview: 'both' } } },
  });
  const dm = await platform.ensureDmThread(bot.id);
  const cid = String(dm.id);

  // 第 1 次：常规 DM 对话
  const r1 = await apiJson('POST', `/api/bots/${encodeURIComponent(bot.id)}/messages`, {
    text: '第一句触发蒸馏对照',
  });
  assert.equal(r1.status, 200);
  await waitForThreadIdle(cid, 2);

  // 第 2+3 次：compact 触发压缩调用 + beforeCompact 异步触发 distill-dm（autoReview='both'）
  const { saveCompactionSettings } = await import('../src/domain/compaction.js');
  saveCompactionSettings({ enabled: true, reserveTokens: 16384, keepRecentTokens: 1, backgroundTokens: 0 });
  const conv = await platform.harnessInstance.conversation(conversationIdOf(cid), BACKGROUND_CONTEXT);
  assert.ok(conv, 'DM 会话应该在');
  const compacting = await conv.compact(undefined, BACKGROUND_CONTEXT);
  await platform.harnessInstance.waitForTask(compacting, BACKGROUND_CONTEXT);
  await usagePost(cid);
  let rows = await waitFor(() => {
    const cur = usageRows(bot.id);
    return cur.length === 1 && cur[0].calls >= 3 ? cur : false;
  }, 'dm + compact + distill-dm recorded');
  assert.equal(rows[0].model, 'scripted/scripted-1');
  assert.equal(rows[0].calls, 3);
  assert.equal(rows[0].input, 3 * INPUT_PER_CALL);
  assert.equal(rows[0].output, 3 * COMPLETION_TOKENS);
  assert.equal(rows[0].cache_read, 3 * CACHE_READ_TOKENS);

  // 第 4 次：Platform wired RiskClassifier（autoMode 调用 scripted-1 模型）
  const riskClassifier = (platform as unknown as {
    riskClassifier: {
      classify: (input: {
        botId: string;
        preset: 'standard';
        autoMode: boolean;
        tool: string;
        args: Record<string, unknown>;
        base: { decision: 'ask'; capability: string; reason: string };
      }) => Promise<{ decision: { decision: string } }>;
    };
  }).riskClassifier;
  const classified = await riskClassifier.classify({
    botId: bot.id,
    preset: 'standard',
    autoMode: true,
    tool: 'bash',
    args: { command: 'npm run build' },
    base: { decision: 'ask', capability: 'shell.exec', reason: 'standard bash ask' },
  });
  assert.equal(classified.decision.decision, 'allow');

  rows = await waitFor(() => {
    const cur = usageRows(bot.id);
    return cur.length === 1 && cur[0].calls === 4 ? cur : false;
  }, 'risk-classifier direct call recorded');
  assert.equal(rows[0].input, 4 * INPUT_PER_CALL);
  assert.equal(rows[0].output, 4 * COMPLETION_TOKENS);
  assert.equal(rows[0].cache_read, 4 * CACHE_READ_TOKENS);
});

test('4. 原生 DM 工具调用后第 2 步失败（绕过 afterRun）：handleLiveRunningChange 仍落第 1 步用量', async () => {
  const bot = platform.store.createBot({
    name: '异常中断用量',
    model: { provider: 'scripted', modelId: 'scripted-1' },
    plugins: { config: { memory: { autoReview: 'off' } } },
  });
  const dm = await platform.ensureDmThread(bot.id);
  const cid = String(dm.id);

  const r1 = await apiJson('POST', `/api/bots/${encodeURIComponent(bot.id)}/messages`, {
    text: 'ABORT_AFTER_TOOL 先调工具再在第二步报错失败',
  });
  assert.equal(r1.status, 200);

  // 等待至少写入了工具结果且会话运行状态归零
  await waitForThreadIdle(cid, 2);

  const rows = await waitFor(() => {
    const cur = usageRows(bot.id);
    return cur.length === 1 && cur[0].calls === 2 ? cur : false;
  }, 'aborted/failed DM step-1 usage settled');
  assert.equal(rows[0].model, 'scripted/scripted-1');
  assert.equal(rows[0].calls, 2);
  assert.equal(rows[0].input, INPUT_PER_CALL);
  assert.equal(rows[0].output, COMPLETION_TOKENS);
  assert.equal(rows[0].cache_read, CACHE_READ_TOKENS);
});


test('5. ACP DM：同 session 某字段变小不记负且不降基线；/reset 换 sessionId 后记全量', async () => {
  await setupFakeAgent('fake-usage-reset');
  const created = await apiJson('POST', '/api/bots', {
    name: 'ACP-差量重置',
    acpAgentId: 'fake-usage-reset',
  });
  assert.equal(created.status, 200);
  const botId = created.data.id as string;
  // #976 起 ACP Bot 也会在 reset 时蒸馏记忆（会额外记一条旁路用量）；这里只测 ACP 回合用量。
  platform.store.saveBot({
    ...platform.store.getBot(botId)!,
    plugins: { config: { memory: { autoReview: 'off' } } },
  });
  const dm = await platform.ensureDmThread(botId);
  const cid = String(dm.id);

  // 第 1 轮：累计 (100, 20, 300, 5) -> 记 (100, 20, 300, 5)
  const r1 = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
    text: 'TOKEN_USAGE:{"inputTokens":100,"outputTokens":20,"cachedReadTokens":300,"cachedWriteTokens":5}',
  });
  assert.equal(r1.status, 200);
  await waitForThreadIdle(cid, 2);

  let rows = await waitFor(() => {
    const cur = usageRows(botId);
    return cur.length === 1 && cur[0].calls === 1 ? cur : false;
  }, 'reset-test turn 1');
  assert.equal(rows[0].input, 100);
  assert.equal(rows[0].output, 20);
  assert.equal(rows[0].cache_read, 300);
  assert.equal(rows[0].cache_write, 5);

  // 第 2 轮：同 session output 变小 (10 < 20)，input 变大 (150 >= 100) -> output 本轮记 0，基线保持 20
  const r2 = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
    text: 'TOKEN_USAGE:{"inputTokens":150,"outputTokens":10,"cachedReadTokens":300,"cachedWriteTokens":5}',
  });
  assert.equal(r2.status, 200);
  await waitForThreadIdle(cid, 4);

  rows = await waitFor(() => {
    const cur = usageRows(botId);
    return cur.length === 1 && cur[0].calls === 2 ? cur : false;
  }, 'reset-test turn 2 shrink');
  assert.equal(rows[0].input, 150);
  assert.equal(rows[0].output, 20);
  assert.equal(rows[0].cache_read, 300);
  assert.equal(rows[0].cache_write, 5);

  // 第 3 轮：同 session output=15（仍小于基线 20，若基线降成 10 就会错加 5）-> output 仍记 0
  const r3 = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
    text: 'TOKEN_USAGE:{"inputTokens":150,"outputTokens":15,"cachedReadTokens":300,"cachedWriteTokens":5}',
  });
  assert.equal(r3.status, 200);
  await waitForThreadIdle(cid, 6);

  rows = await waitFor(() => {
    const cur = usageRows(botId);
    return cur.length === 1 && cur[0].calls === 3 ? cur : false;
  }, 'reset-test turn 3 baseline preserved');
  assert.equal(rows[0].input, 150);
  assert.equal(rows[0].output, 20);

  // /reset 换新 sessionId：新会话报 (40, 8, 50, 1)，整段全量入账，calls +1
  const resetRes = await apiJson('POST', `/api/threads/${encodeURIComponent(cid)}/reset`, {});
  assert.equal(resetRes.status, 200);
  const r4 = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
    text: 'TOKEN_USAGE:{"inputTokens":40,"outputTokens":8,"cachedReadTokens":50,"cachedWriteTokens":1}',
  });
  assert.equal(r4.status, 200);
  await waitForThreadIdle(cid, 2);

  rows = await waitFor(() => {
    const cur = usageRows(botId);
    return cur.length === 1 && cur[0].calls === 4 ? cur : false;
  }, 'reset-test turn 4 new sessionId');
  assert.equal(rows[0].input, 190);
  assert.equal(rows[0].output, 28);
  assert.equal(rows[0].cache_read, 350);
  assert.equal(rows[0].cache_write, 6);
});

test('6. ACP DM：usage_update 按 messageId 汇总路径（CodeBuddy 口径）即使变大也整段入账', async () => {
  await setupFakeAgent('fake-usage-stream');
  const created = await apiJson('POST', '/api/bots', {
    name: 'ACP-流式汇总',
    acpAgentId: 'fake-usage-stream',
  });
  assert.equal(created.status, 200);
  const botId = created.data.id as string;
  const dm = await platform.ensureDmThread(botId);
  const cid = String(dm.id);

  // 第 1 轮：usage_update 两段 message 汇总 = input 100, output 20, cacheRead 40
  const r1 = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
    text: 'STREAM_USAGE:[{"messageId":"m1","usage":{"prompt_tokens":100,"prompt_cache_hit_tokens":40,"prompt_cache_miss_tokens":60,"completion_tokens":15}},{"messageId":"m2","usage":{"prompt_tokens":40,"prompt_cache_hit_tokens":0,"prompt_cache_miss_tokens":40,"completion_tokens":5}}]',
  });
  assert.equal(r1.status, 200);
  await waitForThreadIdle(cid, 2);

  let rows = await waitFor(() => {
    const cur = usageRows(botId);
    return cur.length === 1 && cur[0].calls === 1 ? cur : false;
  }, 'stream turn 1');
  assert.equal(rows[0].input, 100);
  assert.equal(rows[0].output, 20);
  assert.equal(rows[0].cache_read, 40);

  // 第 2 轮（同 session）：usage_update 汇总 = input 150, output 30, cacheRead 60（比第 1 轮大），必须整段加上去
  const r2 = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
    text: 'STREAM_USAGE:[{"messageId":"m3","usage":{"prompt_tokens":210,"prompt_cache_hit_tokens":60,"prompt_cache_miss_tokens":150,"completion_tokens":30}}]',
  });
  assert.equal(r2.status, 200);
  await waitForThreadIdle(cid, 4);

  rows = await waitFor(() => {
    const cur = usageRows(botId);
    return cur.length === 1 && cur[0].calls === 2 ? cur : false;
  }, 'stream turn 2 full addition');
  assert.equal(rows[0].input, 250);
  assert.equal(rows[0].output, 50);
  assert.equal(rows[0].cache_read, 100);
  assert.equal(rows[0].calls, 2);
});
