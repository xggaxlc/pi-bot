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
          {
            id: 'gemini-4-neon',
            name: 'Gemini 4 Neon',
            contextWindow: 200000,
            maxTokens: 8192,
            cost: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 0 },
          },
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
  cost: number;
  calls: number;
  estimated: number;
}

function usageRows(botId: string): UsageRow[] {
  return platform.db.db
    .prepare(
      `SELECT day, bot_id, model, input, output, cache_read, cache_write, cost, calls, estimated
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

function assertApprox(actual: number, expected: number, label: string): void {
  assert.ok(Math.abs(actual - expected) < 1e-9, `${label}: expected ${expected}, got ${actual}`);
}

function captureTurnCosts(): {
  turnCostUsd: Array<number | undefined>;
  restore: () => void;
} {
  const acpDirect = (platform as unknown as {
    conversations: {
      acpDirect: {
        deps: { onAcpTurnUsage?: (report: { tokenUsage?: { costUsd?: number } }) => void };
      };
    };
  }).conversations.acpDirect;
  const originalOnAcpTurnUsage = acpDirect.deps.onAcpTurnUsage;
  const turnCostUsd: Array<number | undefined> = [];
  acpDirect.deps.onAcpTurnUsage = (report) => {
    turnCostUsd.push(report.tokenUsage?.costUsd);
    originalOnAcpTurnUsage?.(report);
  };
  return {
    turnCostUsd,
    restore: () => {
      acpDirect.deps.onAcpTurnUsage = originalOnAcpTurnUsage;
    },
  };
}

test('1. ACP DM：多轮累计 cost 差量、session/load 预载基线扣减与 thoughtTokens 口径去重', async () => {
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
    text: 'COST_USD:0.12 TOKEN_USAGE:{"inputTokens":1000,"outputTokens":200,"cachedReadTokens":3000,"cachedWriteTokens":50,"thoughtTokens":50,"totalTokens":4250}',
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
  assert.equal(rows[0].estimated, 0);
  assertApprox(rows[0].cost, 0.12, 'turn 1 cost');

  // 第 2 轮（热会话）：Gemini 口径（thoughtTokens=40 未计入 outputTokens=100，应累加到 140），cost 报累计 0.30（差量 0.18）
  const r2 = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
    text: 'COST_USD:0.30 TOKEN_USAGE:{"inputTokens":500,"outputTokens":100,"cachedReadTokens":1000,"thoughtTokens":40,"totalTokens":1640}',
  });
  assert.equal(r2.status, 200);
  await waitForThreadIdle(cid, 4);

  rows = await waitFor(() => {
    const cur = usageRows(botId);
    return cur.length === 1 && cur[0].calls === 2 ? cur : false;
  }, 'turn 2 usage accumulated');
  assert.equal(rows[0].input, 1500);
  assert.equal(rows[0].output, 340);
  assert.equal(rows[0].cache_read, 4000);
  assert.equal(rows[0].cache_write, 50);
  assert.equal(rows[0].estimated, 0);
  assertApprox(rows[0].cost, 0.30, 'turn 2 cumulative cost');

  // 第 3 轮：关闭连接触发 session/load（needsCostBaseline=true），预载基线 0.30 + 本轮结尾 0.45 → 仅记差量 0.15
  await closeAllAcpClients();
  const r3 = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
    text: 'PRELOAD_COST_USD:0.30 COST_USD:0.45 TOKEN_USAGE:{"inputTokens":200,"outputTokens":50,"cachedReadTokens":400}',
  });
  assert.equal(r3.status, 200);
  await waitForThreadIdle(cid, 6);

  rows = await waitFor(() => {
    const cur = usageRows(botId);
    return cur.length === 1 && cur[0].calls === 3 ? cur : false;
  }, 'turn 3 reload baseline cost');
  assert.equal(rows[0].input, 1700);
  assert.equal(rows[0].output, 390);
  assert.equal(rows[0].cache_read, 4400);
  assert.equal(rows[0].cache_write, 50);
  assert.equal(rows[0].estimated, 0);
  assertApprox(rows[0].cost, 0.45, 'turn 3 cumulative cost after reload');
});

test('2. ACP 派单与无实报分支：缺失 cost 走目录估算、非 USD 币种忽略、无 usage 仍计 calls', async () => {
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

  // 100k * $2/1M + 5k * $10/1M + 50k * $0.2/1M = 0.20 + 0.05 + 0.01 = 0.26 USD
  let rows = await waitFor(() => {
    const cur = usageRows(workerId);
    return cur.length === 1 && cur[0].calls === 1 ? cur : false;
  }, 'worker assignment usage recorded');
  assert.equal(rows[0].input, 100000);
  assert.equal(rows[0].output, 5000);
  assert.equal(rows[0].cache_read, 50000);
  assert.equal(rows[0].estimated, 1);
  assertApprox(rows[0].cost, 0.26, 'catalog fallback cost');

  // 再跑一轮 DM：报非 USD（COST_CNY）且不带 PromptResponse.usage → 仍计 calls=2，token 与 cost 保持不变
  const workerDm = await platform.ensureDmThread(workerId);
  const workerDmCid = String(workerDm.id);
  const r2 = await apiJson('POST', `/api/bots/${encodeURIComponent(workerId)}/messages`, {
    text: 'COST_CNY:99.5 ONLY_CALL_COUNT',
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
  assert.equal(rows[0].estimated, 1);
  assertApprox(rows[0].cost, 0.26, 'CNY cost must not add to USD cost');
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

test('5. ACP 轮次差量为 0：不把累计值未增长的轮次当成供应商实报 $0，按目录价估算', async () => {
  await setupFakeAgent('fake-usage-zero-delta');
  const created = await apiJson('POST', '/api/bots', {
    name: 'ACP-零差量估算',
    acpAgentId: 'fake-usage-zero-delta',
  });
  assert.equal(created.status, 200);
  const botId = created.data.id as string;
  const dm = await platform.ensureDmThread(botId);
  const cid = String(dm.id);

  // 第 1 轮：新会话累计 cost 从 0 起算，首包前报 0.12 建立基线（实报）
  const r1 = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
    text: 'COST_USD:0.12 TOKEN_USAGE:{"inputTokens":1000,"outputTokens":100}',
  });
  assert.equal(r1.status, 200);
  await waitForThreadIdle(cid, 2);

  let rows = await waitFor(() => {
    const cur = usageRows(botId);
    return cur.length === 1 && cur[0].calls === 1 ? cur : false;
  }, 'zero-delta baseline turn recorded');
  assert.equal(rows[0].estimated, 0);
  assertApprox(rows[0].cost, 0.12, 'turn 1 reported cost');

  // 第 2 轮（热会话）：首包前仍只报累计 0.12，本轮差量为 0；但 PromptResponse.usage 确有 token。
  // 这一轮不能记成供应商实报的 $0，必须走目录价估算：100k*$2/1M + 5k*$10/1M + 50k*$0.2/1M = 0.26。
  const r2 = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
    text: 'COST_USD:0.12 TOKEN_USAGE:{"inputTokens":100000,"outputTokens":5000,"cachedReadTokens":50000,"cachedWriteTokens":0}',
  });
  assert.equal(r2.status, 200);
  await waitForThreadIdle(cid, 4);

  rows = await waitFor(() => {
    const cur = usageRows(botId);
    return cur.length === 1 && cur[0].calls === 2 ? cur : false;
  }, 'zero-delta turn settled');
  assert.equal(rows[0].input, 101000);
  assert.equal(rows[0].output, 5100);
  assert.equal(rows[0].cache_read, 50000);
  assert.equal(rows[0].estimated, 1, 'delta=0 must be estimated, not reported $0');
  assert.notEqual(rows[0].cost, 0, 'delta=0 must not be recorded as reported $0');
  assertApprox(rows[0].cost, 0.12 + 0.26, 'turn 2 catalog estimate added');
});

test('6. ACP 跨轮恢复上报：中间轮无 cost 估算后，下一轮累计差额不再重复计入已估算区间', async () => {
  await setupFakeAgent('fake-usage-cost-gap');
  const created = await apiJson('POST', '/api/bots', {
    name: 'ACP-跨轮成本缺口',
    acpAgentId: 'fake-usage-cost-gap',
  });
  assert.equal(created.status, 200);
  const botId = created.data.id as string;
  const dm = await platform.ensureDmThread(botId);
  const cid = String(dm.id);
  // usage_daily.estimated 是「当天同模型桶只要估算过一次就保持 1」的 MAX 口径，不会回落到 0；
  // 这里直接观察每轮交给 recordAcpTurnUsage 的 tokenUsage.costUsd：undefined 即本轮按估算入账，
  // 有值即本轮按实报差量入账（recordAcpTurnUsage 只有这时才写 estimated=0）。
  const { turnCostUsd, restore } = captureTurnCosts();
  const gapTokens =
    'TOKEN_USAGE:{"inputTokens":100000,"outputTokens":5000,"cachedReadTokens":50000,"cachedWriteTokens":0}';
  try {
    // 第 1 轮：新会话报累计 0.12，作为本轮实报。
    const r1 = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
      text: 'COST_USD:0.12 TOKEN_USAGE:{"inputTokens":1000,"outputTokens":200,"cachedReadTokens":3000,"cachedWriteTokens":50}',
    });
    assert.equal(r1.status, 200);
    await waitForThreadIdle(cid, 2);

    let rows = await waitFor(() => {
      const cur = usageRows(botId);
      return cur.length === 1 && cur[0].calls === 1 ? cur : false;
    }, 'cost-gap turn 1 usage recorded');
    assert.equal(rows[0].estimated, 0);
    assertApprox(rows[0].cost, 0.12, 'turn 1 reported cost');
    assertApprox(turnCostUsd[0]!, 0.12, 'turn 1 reported delta');

    // 第 2 轮：完全不报 cost，只能按目录价估算 0.26；这一轮结束后基线必须失效。
    const r2 = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
      text: gapTokens,
    });
    assert.equal(r2.status, 200);
    await waitForThreadIdle(cid, 4);

    rows = await waitFor(() => {
      const cur = usageRows(botId);
      return cur.length === 1 && cur[0].calls === 2 ? cur : false;
    }, 'cost-gap turn 2 estimated');
    assert.equal(rows[0].estimated, 1, 'cost-less turn must be estimated');
    assert.equal(turnCostUsd[1], undefined, 'turn 2 must not report a cost delta');
    assertApprox(rows[0].cost, 0.12 + 0.26, 'turn 2 catalog estimate added');

    // 第 3 轮：累计 cost 恢复上报 0.64。首个上报只能当新基线，本轮仍按目录价估算 0.26，
    // 不能把 0.64 - 0.12 = 0.52 整段记进来（其中 0.26 已在第 2 轮估算过）。
    const r3 = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
      text: `COST_USD:0.64 ${gapTokens}`,
    });
    assert.equal(r3.status, 200);
    await waitForThreadIdle(cid, 6);

    rows = await waitFor(() => {
      const cur = usageRows(botId);
      return cur.length === 1 && cur[0].calls === 3 ? cur : false;
    }, 'cost-gap turn 3 re-baselined');
    assertApprox(rows[0].cost, 0.64, 'turn 3 cumulative must not double count the gap');
    assert.equal(rows[0].estimated, 1, 're-baseline turn must be estimated');
    assert.equal(turnCostUsd[2], undefined, 'turn 3 first cost report is the new baseline');

    // 第 4 轮：基线已重建，0.70 - 0.64 = 0.06 恢复实报差量。
    const r4 = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
      text: `COST_USD:0.70 ${gapTokens}`,
    });
    assert.equal(r4.status, 200);
    await waitForThreadIdle(cid, 8);

    rows = await waitFor(() => {
      const cur = usageRows(botId);
      return cur.length === 1 && cur[0].calls === 4 ? cur : false;
    }, 'cost-gap turn 4 delta restored');
    assertApprox(rows[0].cost, 0.70, 'turn 4 delta 0.06 appended');
    const turn4CostUsd = turnCostUsd[3];
    assert.notEqual(turn4CostUsd, undefined, 'turn 4 must report a cost delta (estimated=0)');
    assertApprox(turn4CostUsd!, 0.06, 'turn 4 reported delta');
    assert.equal(turnCostUsd.length, 4, 'each turn reports usage exactly once');
  } finally {
    restore();
  }
});

test('7. ACP 缺陷 A：只在模型输出前上报同值基线，轮末不得把该值当成下一轮差量起点', async () => {
  await setupFakeAgent('fake-usage-pre-cost');
  const created = await apiJson('POST', '/api/bots', {
    name: 'ACP-输出前同值基线',
    acpAgentId: 'fake-usage-pre-cost',
  });
  assert.equal(created.status, 200);
  const botId = created.data.id as string;
  const dm = await platform.ensureDmThread(botId);
  const cid = String(dm.id);
  const { turnCostUsd, restore } = captureTurnCosts();
  const gapTokens =
    'TOKEN_USAGE:{"inputTokens":100000,"outputTokens":5000,"cachedReadTokens":50000,"cachedWriteTokens":0}';
  try {
    // 第 1 轮：新会话从 0 起算，0.12 是实报差量，轮末基线可信。
    const r1 = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
      text: 'COST_USD:0.12 TOKEN_USAGE:{"inputTokens":1000,"outputTokens":100}',
    });
    assert.equal(r1.status, 200);
    await waitForThreadIdle(cid, 2);

    let rows = await waitFor(() => {
      const cur = usageRows(botId);
      return cur.length === 1 && cur[0].calls === 1 ? cur : false;
    }, 'pre-cost turn 1 recorded');
    assert.equal(rows[0].estimated, 0);
    assertApprox(rows[0].cost, 0.12, 'turn 1 reported cost');
    assertApprox(turnCostUsd[0]!, 0.12, 'turn 1 reported delta');

    // 第 2 轮：模型输出前上报累计 0.12（与基线同值，差量为 0），本轮只能按目录价估算 0.26。
    // 这条上报发生在任何模型输出之前，正是旧夹具没覆盖的路径；轮末必须标脏，不能拿 0.12 当下一轮起点。
    const r2 = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
      text: `COST_PRE:0.12 ${gapTokens}`,
    });
    assert.equal(r2.status, 200);
    await waitForThreadIdle(cid, 4);

    rows = await waitFor(() => {
      const cur = usageRows(botId);
      return cur.length === 1 && cur[0].calls === 2 ? cur : false;
    }, 'pre-cost turn 2 estimated');
    assert.equal(rows[0].estimated, 1, 'zero-delta pre-output report must be estimated');
    assert.equal(turnCostUsd[1], undefined, 'turn 2 must not report a cost delta');
    assertApprox(rows[0].cost, 0.38, 'turn 2 catalog estimate added');

    // 第 3 轮：累计上报 0.64。第 2 轮已标脏，这里只能当新基线，本轮仍估算 0.26 → 0.64；
    // 不能把 0.64 - 0.12 = 0.52 整段记进来，否则累计会变成 0.90。
    const r3 = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
      text: `COST_USD:0.64 ${gapTokens}`,
    });
    assert.equal(r3.status, 200);
    await waitForThreadIdle(cid, 6);

    rows = await waitFor(() => {
      const cur = usageRows(botId);
      return cur.length === 1 && cur[0].calls === 3 ? cur : false;
    }, 'pre-cost turn 3 re-baselined');
    assertApprox(rows[0].cost, 0.64, 'turn 3 cumulative must be 0.64, not 0.90');
    assert.equal(turnCostUsd[2], undefined, 'turn 3 must be estimated, not a 0.52 delta');
    assert.equal(turnCostUsd.length, 3, 'each turn reports usage exactly once');
  } finally {
    restore();
  }
});

test('8. ACP 缺陷 B：累计值回退后的低值不得当下一轮起点，避免差额重复计入', async () => {
  await setupFakeAgent('fake-usage-cost-regression');
  const created = await apiJson('POST', '/api/bots', {
    name: 'ACP-累计值回退',
    acpAgentId: 'fake-usage-cost-regression',
  });
  assert.equal(created.status, 200);
  const botId = created.data.id as string;
  const dm = await platform.ensureDmThread(botId);
  const cid = String(dm.id);
  const { turnCostUsd, restore } = captureTurnCosts();
  const gapTokens =
    'TOKEN_USAGE:{"inputTokens":100000,"outputTokens":5000,"cachedReadTokens":50000,"cachedWriteTokens":0}';
  try {
    // 第 1 轮：0.50 实报，轮末基线可信。
    const r1 = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
      text: 'COST_USD:0.50 TOKEN_USAGE:{"inputTokens":1000,"outputTokens":100}',
    });
    assert.equal(r1.status, 200);
    await waitForThreadIdle(cid, 2);

    let rows = await waitFor(() => {
      const cur = usageRows(botId);
      return cur.length === 1 && cur[0].calls === 1 ? cur : false;
    }, 'regression turn 1 recorded');
    assert.equal(rows[0].estimated, 0);
    assertApprox(rows[0].cost, 0.50, 'turn 1 reported cost');
    assertApprox(turnCostUsd[0]!, 0.50, 'turn 1 reported delta');

    // 第 2 轮：累计值回退到 0.40（负差量），不产生负成本，按目录价估算 0.26 → 0.76。
    // 轮末必须标脏：0.40 不能当下一轮起点，否则第 3 轮会算 0.60 - 0.40 = 0.20，累计 0.96。
    const r2 = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
      text: `COST_USD:0.40 ${gapTokens}`,
    });
    assert.equal(r2.status, 200);
    await waitForThreadIdle(cid, 4);

    rows = await waitFor(() => {
      const cur = usageRows(botId);
      return cur.length === 1 && cur[0].calls === 2 ? cur : false;
    }, 'regression turn 2 estimated');
    assert.equal(rows[0].estimated, 1, 'negative delta must be estimated');
    assert.equal(turnCostUsd[1], undefined, 'turn 2 must not report a negative cost');
    assertApprox(rows[0].cost, 0.76, 'turn 2 catalog estimate added');

    // 第 3 轮：0.60 只能当新基线，本轮仍按目录价估算 0.26 → 累计 1.02（不是 0.96）。
    // 真值是 0.60，这里的偏差来自两轮估价，属于可接受的取舍；关键是不能把第 2 轮已估过的区间再算一遍。
    const r3 = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
      text: `COST_USD:0.60 ${gapTokens}`,
    });
    assert.equal(r3.status, 200);
    await waitForThreadIdle(cid, 6);

    rows = await waitFor(() => {
      const cur = usageRows(botId);
      return cur.length === 1 && cur[0].calls === 3 ? cur : false;
    }, 'regression turn 3 re-baselined');
    assertApprox(rows[0].cost, 1.02, 'turn 3 must be 0.50 + 0.26 + 0.26, not 0.96');
    assert.equal(turnCostUsd[2], undefined, 'turn 3 must be estimated, not a 0.20 delta');
    assert.equal(turnCostUsd.length, 3, 'each turn reports usage exactly once');
  } finally {
    restore();
  }
});

test('9. ACP 输出前上报的新基线：轮末不得当成可信的轮末累计值', async () => {
  await setupFakeAgent('fake-usage-pre-cost-reload');
  const created = await apiJson('POST', '/api/bots', {
    name: 'ACP-重载后输出前基线',
    acpAgentId: 'fake-usage-pre-cost-reload',
  });
  assert.equal(created.status, 200);
  const botId = created.data.id as string;
  const dm = await platform.ensureDmThread(botId);
  const cid = String(dm.id);
  const { turnCostUsd, restore } = captureTurnCosts();
  const gapTokens =
    'TOKEN_USAGE:{"inputTokens":100000,"outputTokens":5000,"cachedReadTokens":50000,"cachedWriteTokens":0}';
  try {
    // 第 1 轮：0.12 实报，轮末基线可信。
    const r1 = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
      text: 'COST_USD:0.12 TOKEN_USAGE:{"inputTokens":1000,"outputTokens":100}',
    });
    assert.equal(r1.status, 200);
    await waitForThreadIdle(cid, 2);

    let rows = await waitFor(() => {
      const cur = usageRows(botId);
      return cur.length === 1 && cur[0].calls === 1 ? cur : false;
    }, 'pre-cost-reload turn 1 recorded');
    assert.equal(rows[0].estimated, 0);
    assertApprox(rows[0].cost, 0.12, 'turn 1 reported cost');

    // 关闭连接触发 session/load，且不预载 cost：needsCostBaseline=true。
    // 第 2 轮 COST_PRE:0.12 会命中 needsCostBaseline && !modelOutputSeen 分支，0.12 只是本轮起点；
    // 轮末必须标脏，本轮按目录价估算 0.26 → 0.38。
    await closeAllAcpClients();
    const r2 = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
      text: `COST_PRE:0.12 ${gapTokens}`,
    });
    assert.equal(r2.status, 200);
    await waitForThreadIdle(cid, 4);

    rows = await waitFor(() => {
      const cur = usageRows(botId);
      return cur.length === 1 && cur[0].calls === 2 ? cur : false;
    }, 'pre-cost-reload turn 2 estimated');
    assert.equal(rows[0].estimated, 1, 'pre-output baseline must be estimated');
    assert.equal(turnCostUsd[1], undefined, 'turn 2 must not report a cost delta');
    assertApprox(rows[0].cost, 0.38, 'turn 2 catalog estimate added');

    // 第 3 轮：0.64 只能当新基线，本轮仍估算 0.26 → 0.64（不是 0.90）。
    const r3 = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
      text: `COST_USD:0.64 ${gapTokens}`,
    });
    assert.equal(r3.status, 200);
    await waitForThreadIdle(cid, 6);

    rows = await waitFor(() => {
      const cur = usageRows(botId);
      return cur.length === 1 && cur[0].calls === 3 ? cur : false;
    }, 'pre-cost-reload turn 3 re-baselined');
    assertApprox(rows[0].cost, 0.64, 'turn 3 cumulative must be 0.64, not 0.90');
    assert.equal(turnCostUsd[2], undefined, 'turn 3 must be estimated, not a 0.52 delta');
    assert.equal(turnCostUsd.length, 3, 'each turn reports usage exactly once');
  } finally {
    restore();
  }
});

// 参考价下 gapTokens 的目录估价：100k*$2/1M + 5k*$10/1M + 50k*$0.2/1M = 0.20 + 0.05 + 0.01 = 0.26 USD。
const GAP_ESTIMATE_USD = 0.26;
const GAP_TOKENS =
  'TOKEN_USAGE:{"inputTokens":100000,"outputTokens":5000,"cachedReadTokens":50000,"cachedWriteTokens":0}';

test('10. ACP #754 回归：恢复轮「输出中途」的 cost 上报不能当轮末基线', async () => {
  await setupFakeAgent('fake-usage-cost-midstream');
  const created = await apiJson('POST', '/api/bots', {
    name: 'ACP-输出中途上报',
    acpAgentId: 'fake-usage-cost-midstream',
  });
  assert.equal(created.status, 200);
  const botId = created.data.id as string;
  const dm = await platform.ensureDmThread(botId);
  const cid = String(dm.id);
  const { turnCostUsd, restore } = captureTurnCosts();
  try {
    // 第 1 轮：0.20 实报，轮末基线可信。
    const r1 = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
      text: 'COST_USD:0.20 TOKEN_USAGE:{"inputTokens":1000,"outputTokens":100}',
    });
    assert.equal(r1.status, 200);
    await waitForThreadIdle(cid, 2);

    let rows = await waitFor(() => {
      const cur = usageRows(botId);
      return cur.length === 1 && cur[0].calls === 1 ? cur : false;
    }, 'midstream turn 1 recorded');
    assert.equal(rows[0].estimated, 0);
    assertApprox(rows[0].cost, 0.20, 'turn 1 reported cost');
    assertApprox(turnCostUsd[0]!, 0.20, 'turn 1 reported delta');

    // 第 2 轮：完全缺报，按目录价估算 0.26 → 0.46；第 1 轮的累计值不再代表轮末值，基线标脏。
    const r2 = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
      text: GAP_TOKENS,
    });
    assert.equal(r2.status, 200);
    await waitForThreadIdle(cid, 4);

    rows = await waitFor(() => {
      const cur = usageRows(botId);
      return cur.length === 1 && cur[0].calls === 2 ? cur : false;
    }, 'midstream turn 2 estimated');
    assert.equal(rows[0].estimated, 1);
    assert.equal(turnCostUsd[1], undefined, 'turn 2 must be estimated');
    assertApprox(rows[0].cost, 0.46, 'turn 2 catalog estimate added');

    // 第 3 轮（恢复轮，needsCostBaseline=true）：事件顺序为
    //   正文 A → usage_update(cost=0.50) → 正文 B → prompt 返回。
    // 0.50 只到中途，B 的消耗还没计进去，因此不能当下一轮的差量起点；本轮仍按目录价估算 0.26 → 0.72。
    // 修复前这里会把 0.50 当成可信轮末值，下一轮记 0.80-0.50=0.30 假差额，少记了 B 的消耗。
    const r3 = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
      text: `COST_MID:0.50 ${GAP_TOKENS}`,
    });
    assert.equal(r3.status, 200);
    await waitForThreadIdle(cid, 6);

    rows = await waitFor(() => {
      const cur = usageRows(botId);
      return cur.length === 1 && cur[0].calls === 3 ? cur : false;
    }, 'midstream turn 3 estimated, not a trusted baseline');
    assert.equal(
      turnCostUsd[2],
      undefined,
      'turn 3 mid-stream report must not be recorded as a reported cost',
    );
    assertApprox(rows[0].cost, 0.20 + GAP_ESTIMATE_USD + GAP_ESTIMATE_USD, 'turn 3 catalog estimate added');
    assert.equal(rows[0].estimated, 1);

    // 第 4 轮：累计上报 0.80（真实轮末值）。第 3 轮已标脏，0.80 只能当新基线。
    // 若把 0.50 当旧基线，这里会记 0.30（恢复前的 bug）；修复后本轮必须仍按估算入账。
    const r4 = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
      text: `COST_USD:0.80 ${GAP_TOKENS}`,
    });
    assert.equal(r4.status, 200);
    await waitForThreadIdle(cid, 8);

    rows = await waitFor(() => {
      const cur = usageRows(botId);
      return cur.length === 1 && cur[0].calls === 4 ? cur : false;
    }, 'midstream turn 4 re-baselined');
    assert.equal(turnCostUsd[3], undefined, 'turn 4 must not record a fake 0.30 delta');
    // 累计 = 0.20 实报 + 0.26*3 估算 = 0.98；真值是第 4 轮末 0.80。
    // 偏差 0.18 来自第 2-4 轮按目录价估算（每轮 0.26，实际成本不同），属于已知取舍；
    // 关键是不能把第 3 轮已估算过的区间再当实报算一遍（那样会是 0.20+0.26+0.26+0.30=1.02）。
    assertApprox(rows[0].cost, 0.20 + 3 * GAP_ESTIMATE_USD, 'turn 4 must re-baseline, not add 0.30');
    assert.equal(rows[0].estimated, 1);
    assert.equal(turnCostUsd.length, 4, 'each turn reports usage exactly once');
  } finally {
    restore();
  }
});

test('11. ACP #754 正向对照：真正的轮末上报仍可当基线，下一轮正常记实报差量', async () => {
  await setupFakeAgent('fake-usage-cost-midstream-end');
  const created = await apiJson('POST', '/api/bots', {
    name: 'ACP-轮末上报对照',
    acpAgentId: 'fake-usage-cost-midstream-end',
  });
  assert.equal(created.status, 200);
  const botId = created.data.id as string;
  const dm = await platform.ensureDmThread(botId);
  const cid = String(dm.id);
  const { turnCostUsd, restore } = captureTurnCosts();
  try {
    const r1 = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
      text: 'COST_USD:0.20 TOKEN_USAGE:{"inputTokens":1000,"outputTokens":100}',
    });
    assert.equal(r1.status, 200);
    await waitForThreadIdle(cid, 2);

    let rows = await waitFor(() => {
      const cur = usageRows(botId);
      return cur.length === 1 && cur[0].calls === 1 ? cur : false;
    }, 'turn-end turn 1 recorded');
    assert.equal(rows[0].estimated, 0);
    assertApprox(rows[0].cost, 0.20, 'turn 1 reported cost');

    // 第 2 轮：完全缺报，基线标脏 → 0.46。
    const r2 = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
      text: GAP_TOKENS,
    });
    assert.equal(r2.status, 200);
    await waitForThreadIdle(cid, 4);
    rows = await waitFor(() => {
      const cur = usageRows(botId);
      return cur.length === 1 && cur[0].calls === 2 ? cur : false;
    }, 'turn-end turn 2 estimated');
    assert.equal(turnCostUsd[1], undefined, 'turn 2 must be estimated');
    assertApprox(rows[0].cost, 0.46, 'turn 2 catalog estimate added');

    // 第 3 轮（恢复轮）：输出之后上报 0.50，且之后再没有模型输出，就是真正的轮末累计值。
    // 这一轮仍按目录价估算 0.26 → 0.72，但轮末基线应保留。
    const r3 = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
      text: `COST_USD:0.50 ${GAP_TOKENS}`,
    });
    assert.equal(r3.status, 200);
    await waitForThreadIdle(cid, 6);
    rows = await waitFor(() => {
      const cur = usageRows(botId);
      return cur.length === 1 && cur[0].calls === 3 ? cur : false;
    }, 'turn-end turn 3 estimated, trusted baseline');
    assert.equal(turnCostUsd[2], undefined, 'turn 3 must be estimated (baseline unknown)');
    assertApprox(rows[0].cost, 0.20 + 2 * GAP_ESTIMATE_USD, 'turn 3 catalog estimate added');

    // 第 4 轮：0.80 - 0.50 = 0.30 真实差量。证明修复没有把「真正的轮末上报」也误判成脏。
    const r4 = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
      text: `COST_USD:0.80 ${GAP_TOKENS}`,
    });
    assert.equal(r4.status, 200);
    await waitForThreadIdle(cid, 8);
    rows = await waitFor(() => {
      const cur = usageRows(botId);
      return cur.length === 1 && cur[0].calls === 4 ? cur : false;
    }, 'turn-end turn 4 delta recorded');
    const turn4CostUsd = turnCostUsd[3];
    assert.notEqual(turn4CostUsd, undefined, 'turn 4 must record a reported delta');
    assertApprox(turn4CostUsd!, 0.30, 'turn 4 reported delta = 0.80 - 0.50');
    // 累计 = 0.20 + 0.26 + 0.26 + 0.30 = 1.02；真值 0.80，偏差来自第 2-3 轮的目录仰估。
    assertApprox(rows[0].cost, 0.20 + 2 * GAP_ESTIMATE_USD + 0.30, 'turn 4 reported delta appended');
    assert.equal(turnCostUsd.length, 4, 'each turn reports usage exactly once');
  } finally {
    restore();
  }
});

test('12. ACP fail-closed：cost 上报之后的 plan 事件也算输出，不能当轮末基线', async () => {
  await setupFakeAgent('fake-usage-plan-after-cost');
  const created = await apiJson('POST', '/api/bots', {
    name: 'ACP-cost 后 plan',
    acpAgentId: 'fake-usage-plan-after-cost',
  });
  assert.equal(created.status, 200);
  const botId = created.data.id as string;
  const dm = await platform.ensureDmThread(botId);
  const cid = String(dm.id);
  const { turnCostUsd, restore } = captureTurnCosts();
  try {
    // 第 1 轮：0.20 实报，轮末基线可信。
    const r1 = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
      text: 'COST_USD:0.20 TOKEN_USAGE:{"inputTokens":1000,"outputTokens":100}',
    });
    assert.equal(r1.status, 200);
    await waitForThreadIdle(cid, 2);

    let rows = await waitFor(() => {
      const cur = usageRows(botId);
      return cur.length === 1 && cur[0].calls === 1 ? cur : false;
    }, 'plan-after-cost turn 1 recorded');
    assert.equal(rows[0].estimated, 0);
    assertApprox(rows[0].cost, 0.20, 'turn 1 reported cost');
    assertApprox(turnCostUsd[0]!, 0.20, 'turn 1 reported delta');

    // 第 2 轮：完全缺报，按目录价估算 0.26；基线标脏。
    const r2 = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
      text: GAP_TOKENS,
    });
    assert.equal(r2.status, 200);
    await waitForThreadIdle(cid, 4);
    rows = await waitFor(() => {
      const cur = usageRows(botId);
      return cur.length === 1 && cur[0].calls === 2 ? cur : false;
    }, 'plan-after-cost turn 2 estimated');
    assert.equal(turnCostUsd[1], undefined, 'turn 2 must be estimated');
    assertApprox(rows[0].cost, 0.20 + GAP_ESTIMATE_USD, 'turn 2 catalog estimate added');

    // 第 3 轮（恢复轮，needsCostBaseline=true）：事件顺序为
    //   正文 A → usage_update(cost=0.50) → plan（本轮最后一个会话事件）→ prompt 返回。
    // plan 表示模型继续产出计划内容，会消耗 token；旧实现只枚举 4 类输出，会漏掉 plan，
    // 把 0.50 当成可信轮末值，下一轮记 0.80-0.50=0.30 假差额。
    // 修复按 fail-closed 把 plan 视为输出：本轮仍估算 0.26，且 0.50 不能当下一轮起点。
    const r3 = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
      text: `PLAN_AFTER_COST:0.50 PLAN_LAST ${GAP_TOKENS}`,
    });
    assert.equal(r3.status, 200);
    await waitForThreadIdle(cid, 6);
    rows = await waitFor(() => {
      const cur = usageRows(botId);
      return cur.length === 1 && cur[0].calls === 3 ? cur : false;
    }, 'plan-after-cost turn 3 estimated, not a trusted baseline');
    assert.equal(
      turnCostUsd[2],
      undefined,
      'turn 3 cost-before-plan must not be recorded as a reported cost',
    );
    assertApprox(
      rows[0].cost,
      0.20 + 2 * GAP_ESTIMATE_USD,
      'turn 3 catalog estimate added, plan reported cost is not a baseline',
    );
    assert.equal(rows[0].estimated, 1);

    // 第 4 轮：累计上报 0.80。第 3 轮已标脏，0.80 只能当新基线，本轮仍按估算入账，
    // 绝不能记 0.80-0.50=0.30：0.50 之后还有 plan 的输出消耗未计入。
    const r4 = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
      text: `COST_USD:0.80 ${GAP_TOKENS}`,
    });
    assert.equal(r4.status, 200);
    await waitForThreadIdle(cid, 8);
    rows = await waitFor(() => {
      const cur = usageRows(botId);
      return cur.length === 1 && cur[0].calls === 4 ? cur : false;
    }, 'plan-after-cost turn 4 re-baselined');
    assert.equal(turnCostUsd[3], undefined, 'turn 4 must not record a fake 0.30 delta');
    // 累计 = 0.20 实报 + 0.26*3 估算 = 0.98；真实轮末累计值是 0.80。
    // 偏差 0.18 来自第 2-4 轮按目录价估算，属于 fail-closed 的已知取舍；
    // 旧实现会把第 3 轮的 0.50 当基线，累计变成 0.20+0.26+0.26+0.30=1.02（多记）。
    assertApprox(rows[0].cost, 0.20 + 3 * GAP_ESTIMATE_USD, 'turn 4 must re-baseline, not add 0.30');
    assert.equal(rows[0].estimated, 1);
    assert.equal(turnCostUsd.length, 4, 'each turn reports usage exactly once');
  } finally {
    restore();
  }
});
