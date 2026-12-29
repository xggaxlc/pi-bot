/**
 * 独立验收：#897（xggaxlc/pi-bot）
 *
 * 事故：工单被 `message_task` 默认 interrupt 插话打断后，新一轮遇到模型供应商错误（配额 / 限流 / 500），
 * 卡片上只剩 `unknown` +「运行未产出结果」——供应商原文与「重试」入口都丢了（drain 与未打断的 run 不是同一套）。
 *
 * 这份文件是独立验收（不复用 backend 的夹具与断言），分两层：
 *
 * A. 端到端（真实 platform + 真实 harness + 本地 scripted HTTP provider，随机端口）：
 *    A1 运行中工单被 interrupt 打断 → 新一轮撞 429 → 终态行 provider_error / 原文 / 回执 / 卡片入口 / 重试跑完；
 *    A2 续跑轮（resume）被打断 → 本轮再撞 429 → 回执与行用**本轮**原文（不是上一轮的）。
 * B. 相位级（真实 `defineWorkTask` 的 run / drain 相位 + 假会话转录）：
 *    B1 首轮（无下界）供应商错误 → failed + provider_error + 原文；
 *    B2 有半句文本 + 本轮供应商错误 → 仍 failed / provider_error；
 *    B3 无错误、无结果 → unknown 通用文案（不是 provider_error）；
 *    B4 checkpoint 已有 turn_limit 命名失败 → 不被本轮供应商错误覆盖；
 *    B5 续跑轮 afterEntryId 挡住上一轮留在会话里的 `stopReason:'error'`；
 *    B6 run（续跑轮）被打断 → drain checkpoint 带 afterEntryId；首轮不带；
 *    B7 run→drain 串联：旧轮 429 不误判本轮；本轮新 429 用新原文；
 *    B8 回归：墙钟超时优先；分身 drain 不发明 provider_error（error 带原文）；未打断的 model_error 仍 provider_error。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-drain-provider-indep-'));
const dataDir = path.join(root, 'data');
fs.mkdirSync(dataDir, { recursive: true });

// ─────────────────────────────────────────────────────────── 本地 scripted provider

/** 供应商原文按 marker 取；每条都带唯一串，断言能在库 / 回执 / 会话里定位到它。 */
const ERROR_TEXTS: Record<string, string> = {
  'drain-quota': '独立验收 #897：429 5 小时额度用尽（independent-drain-quota-A1）',
  'old-round': '独立验收 #897：旧轮 429（independent-old-round-B0）',
  'new-round': '独立验收 #897：新一轮 429（independent-new-round-C1）',
};

/** 只对工单会话生效的一次性「下一答」：重试轮不写 user 消息，靠 marker 分不出新旧，用这个切。 */
let overrideReply: { kind: 'answer'; text: string } | null = null;
/** 只对工单会话生效的一次性「挂住下一条请求」（用来制造 interrupt 窗口）。 */
let holdNextWorkOrderKey: string | null = null;
const held = new Map<string, http.ServerResponse>();

const sse = (res: http.ServerResponse): void => {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
};
const sseChunk = (res: http.ServerResponse, delta: unknown, finish: string | null = null): void => {
  res.write(
    `data: ${JSON.stringify({
      id: 'chatcmpl-indep-897',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'scripted-1',
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`,
  );
};
const sendText = (res: http.ServerResponse, text: string): void => {
  if (res.destroyed || res.writableEnded) return;
  sse(res);
  sseChunk(res, { role: 'assistant', content: text });
  sseChunk(res, {}, 'stop');
  res.write('data: [DONE]\n\n');
  res.end();
};
/** Zhipu 1308 = 非重试错误（pi-ai retry.js 见 `"code": 1308` 直接失败），不用等重试退避。 */
const sendProviderError = (res: http.ServerResponse, text: string): void => {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(429, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: { code: '1308', message: text } }));
};

const textOfContent = (content: unknown): string => {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) =>
        typeof part === 'string'
          ? part
          : typeof (part as { text?: string })?.text === 'string'
            ? (part as { text: string }).text
            : '',
      )
      .join('\n');
  }
  return '';
};
const messagesOf = (body: unknown): { role?: string; content?: unknown }[] =>
  ((body as { messages?: { role?: string; content?: unknown }[] })?.messages ?? []) as {
    role?: string;
    content?: unknown;
  }[];
const firstUserText = (body: unknown): string => {
  const first = messagesOf(body).find((message) => message.role === 'user');
  return textOfContent(first?.content);
};
const lastUserText = (body: unknown): string => {
  const users = messagesOf(body).filter((message) => message.role === 'user');
  return textOfContent(users[users.length - 1]?.content);
};
const marker = (text: string, name: string): string | undefined => {
  const match = new RegExp(`${name}:([A-Za-z0-9_-]+)`).exec(text);
  return match ? match[1] : undefined;
};

const provider = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (part) => (raw += part));
  req.on('end', () => {
    let body: unknown = {};
    try {
      body = JSON.parse(raw);
    } catch {
      // keep {}
    }
    // 工单会话的第一条 user 永远是 task_spec（message_task 插话只追加，不替换它）。
    const isWorkOrder = firstUserText(body).startsWith('<event kind="task_spec"');
    if (!isWorkOrder) {
      // 派单方 DM / 验收者的回执唤醒等：一律普通作答，不参与脚本。
      sendText(res, 'ok');
      return;
    }
    if (holdNextWorkOrderKey !== null) {
      const key = holdNextWorkOrderKey;
      holdNextWorkOrderKey = null;
      held.set(key, res);
      res.on('close', () => held.delete(key));
      return;
    }
    if (overrideReply !== null) {
      const reply = overrideReply;
      overrideReply = null;
      sendText(res, reply.text);
      return;
    }
    const last = lastUserText(body);
    const holdKey = marker(last, 'HOLD');
    if (holdKey) {
      held.set(holdKey, res);
      res.on('close', () => held.delete(holdKey));
      return;
    }
    const errKey = marker(last, 'ERR');
    if (errKey) {
      sendProviderError(res, ERROR_TEXTS[errKey] ?? `independent unknown marker ${errKey}`);
      return;
    }
    sendText(res, `ANSWER:${marker(last, 'ANSWER') ?? 'AUTO-OK'}`);
  });
});
await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', () => resolve()));
const providerPort = (provider.address() as { port: number }).port;

const modelsPath = path.join(root, 'models.json');
fs.writeFileSync(
  modelsPath,
  JSON.stringify({
    $schema: 'https://pi.agent/models.json',
    providers: {
      scripted: {
        name: 'Independent scripted provider',
        api: 'openai-completions',
        apiKey: 'sk-test',
        baseUrl: `http://127.0.0.1:${providerPort}/v1`,
        models: [{ id: 'scripted-1', name: 'Scripted 1', contextWindow: 100_000 }],
      },
    },
  }),
  { mode: 0o600 },
);

process.env.PI_BOT_DATA = dataDir;
process.env.PI_BOT_NO_SERVE = '1';
process.env.PI_MODELS_PATH = modelsPath;

const { platform, app } = await import('../src/server.js');
const { defineWorkTask } = await import('../src/runtime/work-task.js');
const { turnLimitCopy } = await import('../src/runtime/turn-limit.js');
const { conversationIdOf } = await import('../src/domain/conversation-id.js');
const { taskContinueRequestId } = await import('../src/runtime/work-ids.js');
const { h, importWeb, renderUi } = await import('./helpers/web.js');

const { continueAffordance, continueState } = await importWeb<{
  continueAffordance: (task: { id: string; status: string; toBotId: string; taskConversationId?: string; failureReason?: string }) => {
    action: 'interject' | 'continue' | 'retry';
    label: string;
    method: 'POST';
    path: string;
    body?: { mode: 'steer'; threadId?: string };
    caveat?: string;
  } | null;
  continueState: (task: { status: string; failureReason?: string }) => 'interject' | 'continue' | 'retry' | null;
}>('lib/continue');
const { runWorkGesture } = await importWeb<{
  runWorkGesture: (input: { affordance: any; taskId: string }) => Promise<{
    ok: boolean;
    sent: boolean;
    message?: string;
    already?: boolean;
    round?: number;
    skipped?: boolean;
  }>;
}>('lib/workGesture');
const { WorkCard } = await importWeb<{ WorkCard: any }>('features/board/WorkCard');

const ctx = BACKGROUND_CONTEXT;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitFor<T>(label: string, probe: () => T | undefined | false | Promise<T | undefined | false>, ms = 30_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > deadline) assert.fail(`超时：${label}`);
    await sleep(25);
  }
}

const modelRef = { provider: 'scripted', modelId: 'scripted-1' };
const newBot = (name: string) => platform.store.createBot({ name, model: modelRef });

const count = (html: string, pattern: string): number => (html.match(new RegExp(pattern, 'g')) ?? []).length;
const visibleText = (html: string): string => html.replace(/<[^>]*>/g, '');

/** 用真实行渲染真实的 WorkCard（入口/文案/pending/错误行都从生产组件出来）。 */
async function renderRealCard(row: any, extra: Record<string, unknown> = {}): Promise<string> {
  return await renderUi(
    h(WorkCard, {
      card: {
        taskId: row.id,
        title: row.title,
        direction: 'outbound',
        peerBotId: row.toBotId,
        status: row.status,
        latest: row.progress,
        stages: [],
        decisions: [],
      },
      task: row,
      peerBot: { id: row.toBotId, name: row.toBotId },
      allBots: [],
      onContinue: () => {},
      ...extra,
    }),
  );
}

after(async () => {
  await platform.stop();
  provider.close();
  fs.rmSync(root, { recursive: true, force: true });
});

// ══════════════════════════════════════════════════════ A. 端到端（真 platform + 真 harness）

test('A1 #897 端到端：interrupt 打断后新一轮撞供应商 429 → provider_error + 原文 + 回执 + 重试（同会话）跑完', async () => {
  const boss = newBot('IND-A1-BOSS');
  const worker = newBot('IND-A1-WORKER');
  const bossDm = String((await platform.ensureDmThread(boss.id)).id);

  const assigned = await platform.assignTask({
    fromConversationId: bossDm,
    toBotId: worker.id,
    title: '独立验收 #897 A1',
    spec: 'HOLD:a1-old 旧轮先挂住',
  });
  assert.equal(assigned.ok, true, assigned.message);
  const taskId = assigned.task!.id;
  await waitFor('A1 旧轮请求抵达 provider 并挂住', () => held.has('a1-old'));

  // 默认 interrupt：打断当前轮，把新输入递进同一会话。
  const steered = await platform.messageTask({ taskId, text: 'ERR:drain-quota 立刻处理这一句', fromBotId: boss.id });
  assert.equal(steered.ok, true, steered.message);
  assert.match(steered.message, /已打断它当前这一轮/);

  const failed = await waitFor('A1 行进入 failed 终态', () => {
    const row = platform.db.getTask(taskId);
    return row && row.status === 'failed' ? row : undefined;
  });

  // 终态行的四件事（#897 的核心）：可重试原因、进度文案、带前缀的供应商原文。
  assert.equal(failed.failureReason, 'provider_error', `drain 里的本轮供应商错误要落成 provider_error，实际 ${failed.failureReason}`);
  assert.equal(failed.progress, '模型服务出错');
  assert.ok(failed.error.startsWith('模型服务出错：'), `error 要以「模型服务出错：」开头，实际：${failed.error}`);
  assert.ok(failed.error.includes('independent-drain-quota-A1'), `供应商原文丢了：${failed.error}`);
  assert.notEqual(failed.error, '运行未产出结果', '不能落回通用兜底句');
  assert.notEqual(failed.failureReason, 'unknown');
  assert.ok(failed.taskConversationId, '任务会话必须留在行上（重试要用同一会话）');
  assert.equal(failed.resumeRound, 0, '还没点过重试');

  // 派单方 DM 收到带原因 + 原文的失败回执。
  const receipt = await waitFor('A1 派单方 DM 收到 provider_error 失败回执', async () => {
    const entries = await platform.transcript(bossDm);
    return entries.find(
      (entry) =>
        entry.text.includes(`[任务 #${taskId} 未完成]`) && entry.text.includes('independent-drain-quota-A1'),
    );
  });
  assert.ok(receipt.text.includes('模型服务出错：'), '回执正文要带「模型服务出错：」前缀');
  assert.equal(receipt.text.includes(`[任务 #${taskId} 完成]`), false);

  // 卡片入口（真实行直接喂前端唯一判据）。
  assert.equal(continueState(failed), 'retry');
  const affordance = continueAffordance(failed);
  assert.ok(affordance, 'provider_error 必须有可点的入口');
  assert.equal(affordance!.action, 'retry');
  assert.equal(affordance!.label, '重试');
  assert.equal(affordance!.method, 'POST');
  assert.equal(affordance!.path, `/api/tasks/${taskId}/continue`);
  assert.equal('body' in affordance!, false, '重试没有 body');
  assert.equal(affordance!.caveat, '会从原任务会话接着跑；额度或鉴权还没恢复时会再失败一次。');

  // 真实 WorkCard 渲染：有且只有一个入口、文案「重试」、不出现「继续交代 / 插话」、原文可见。
  const cardHtml = await renderRealCard(failed);
  assert.equal(count(cardHtml, 'data-work-continue='), 1, '有且只有一个「重试」入口');
  assert.equal(cardHtml.includes('data-work-retry'), false, '不为 retry 再加第二套入口/属性');
  assert.match(cardHtml, />重试</, '按钮文案是「重试」');
  const cardText = visibleText(cardHtml);
  assert.equal(cardText.includes('继续交代'), false);
  assert.equal(cardText.includes('插话'), false);
  assert.match(cardText, /模型服务出错/);
  assert.match(cardText, /independent-drain-quota-A1/, '失败原因原文在卡上可见');

  // pending 文案与错误行（点击反馈）。
  const pendingHtml = await renderRealCard(failed, { continuePending: true });
  assert.match(visibleText(pendingHtml), /重试中…/, 'pending 时写「重试中…」，不是「继续中…」');
  const errHtml = await renderRealCard(failed, {
    continueError: '任务 #t1 不是可继续的失败（只有轮次上限和供应商报错可以接着跑）。',
  });
  assert.equal(count(errHtml, 'role="alert"'), 1, '错误行恰好一行');
  assert.match(visibleText(errHtml), /不是可继续的失败/);

  // 重试：前端 runWorkGesture（点击链）→ 真实 HTTP 路由（app.request）→ 真实 continueTask。
  overrideReply = { kind: 'answer', text: 'ANSWER:RETRY-897-OK' };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = ((input: unknown, init?: unknown) =>
    app.request(typeof input === 'string' ? input : String((input as { url?: string })?.url ?? input), init as never)) as unknown as typeof fetch;
  let gesture;
  try {
    gesture = await runWorkGesture({ affordance: affordance!, taskId });
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(gesture.ok, true, gesture.message ?? '');
  assert.equal(gesture.sent, true, '点击真的发了请求');
  assert.equal(gesture.round, 1, '重试开的是第 1 轮');
  assert.equal(gesture.already, undefined, '第一次点击不是 already');

  const claimed = platform.db.getTask(taskId)!;
  assert.equal(claimed.resumeRound, 1);
  assert.equal(claimed.taskConversationId, failed.taskConversationId, '同一个任务会话（不重派）');

  const done = await waitFor('A1 重试轮跑完并 completed', () => {
    const row = platform.db.getTask(taskId);
    return row && row.status === 'completed' ? row : undefined;
  });
  assert.equal(done.failureReason, '', '成功后清空 failure_reason');
  assert.equal(done.resumeRound, 1);
  assert.equal(done.taskConversationId, failed.taskConversationId, '没有换会话');
  assert.ok(done.result.includes('RETRY-897-OK'), `重试轮的结果不对：${done.result}`);

  // 账本：重试走的是 task-continue:<id>:1（同一套账本，不加新表）。
  const ledger = await platform.harnessInstance.commit(
    async (tx) =>
      tx.submissionByRequest(conversationIdOf(failed.taskConversationId!), taskContinueRequestId(taskId, 1)),
    ctx,
  );
  assert.ok(ledger, 'task-continue:<id>:1 必须在账本里');

  // 回执：旧的「未完成」还在（不撤回），新增一条「完成」。
  const completedReceipt = await waitFor('A1 派单方 DM 收到重试轮完成回执', async () => {
    const entries = await platform.transcript(bossDm);
    return entries.find((entry) => entry.text.includes(`[任务 #${taskId} 完成]`));
  });
  assert.ok(completedReceipt);
  const receiptsAfter = await platform.transcript(bossDm);
  assert.ok(
    receiptsAfter.some(
      (entry) => entry.text.includes(`[任务 #${taskId} 未完成]`) && entry.text.includes('independent-drain-quota-A1'),
    ),
    '第 0 轮的失败回执是账本，不撤回',
  );
});

test('A2 #897 端到端：续跑轮被打断后本轮再撞 429 → 用本轮原文，不是上一轮的', async () => {
  const boss = newBot('IND-A2-BOSS');
  const worker = newBot('IND-A2-WORKER');
  const bossDm = String((await platform.ensureDmThread(boss.id)).id);

  const assigned = await platform.assignTask({
    fromConversationId: bossDm,
    toBotId: worker.id,
    title: '独立验收 #897 A2',
    spec: 'ERR:old-round 第 0 轮直接撞 429',
  });
  assert.equal(assigned.ok, true, assigned.message);
  const taskId = assigned.task!.id;

  const round0 = await waitFor('A2 第 0 轮 provider_error 落库', () => {
    const row = platform.db.getTask(taskId);
    return row && row.status === 'failed' && row.error.includes('independent-old-round-B0') ? row : undefined;
  });
  assert.equal(round0.failureReason, 'provider_error');
  assert.ok(round0.error.startsWith('模型服务出错：'), round0.error);

  // 第 1 轮（resume）：先把请求挂住，再用 message_task 打断它；插话那一轮撞新的 429。
  holdNextWorkOrderKey = 'a2-round1-hold';
  const retried = await platform.continueTask({ taskId });
  assert.equal(retried.ok, true, retried.message);
  assert.equal(retried.round, 1);
  assert.equal(retried.message, `任务 #${taskId} 重试中（第 1 轮）：从原任务会话接着跑，不是重派。`);
  await waitFor('A2 第 1 轮请求抵达 provider 并挂住', () => held.has('a2-round1-hold'));

  const steered = await platform.messageTask({ taskId, text: 'ERR:new-round 第二轮插话再撞 429', fromBotId: boss.id });
  assert.equal(steered.ok, true, steered.message);
  assert.match(steered.message, /已打断它当前这一轮/);

  const round1 = await waitFor('A2 第 1 轮 drain 落成 provider_error（本轮原文）', () => {
    const row = platform.db.getTask(taskId);
    return row && row.status === 'failed' && row.error.includes('independent-new-round-C1') ? row : undefined;
  });
  assert.equal(round1.failureReason, 'provider_error');
  assert.equal(round1.progress, '模型服务出错');
  assert.ok(round1.error.startsWith('模型服务出错：'), round1.error);
  assert.equal(round1.error.includes('independent-old-round-B0'), false, '不能把第 0 轮的 429 原文当本轮');
  assert.equal(round1.resumeRound, 1);
  assert.equal(round1.taskConversationId, round0.taskConversationId, '同一会话续跑');

  const newReceipt = await waitFor('A2 派单方 DM 收到本轮的 provider_error 回执', async () => {
    const entries = await platform.transcript(bossDm);
    return entries.find(
      (entry) =>
        entry.text.includes(`[任务 #${taskId} 未完成]`) && entry.text.includes('independent-new-round-C1'),
    );
  });
  assert.ok(newReceipt.text.includes('模型服务出错：'), newReceipt.text);
  assert.equal(newReceipt.text.includes('independent-old-round-B0'), false);
});

// ══════════════════════════════════════════════════════ B. 相位级（真 run / drain 相位）

const T0 = 1_700_000_000_000;

interface TranscriptEntry {
  id: number;
  kind?: string;
  data?: unknown;
  model?: unknown[];
}

/** 一条 `stopReason:'error'` 的助手消息：`sessionProviderError` 认的形状。 */
const errorEntry = (id: number, errorMessage: string): TranscriptEntry => ({
  id,
  model: [{ role: 'assistant', stopReason: 'error', errorMessage }],
});
const textEntry = (id: number, content: string): TranscriptEntry => ({
  id,
  model: [{ role: 'assistant', content }],
});
const userEntry = (id: number, content: string): TranscriptEntry => ({
  id,
  model: [{ role: 'user', content }],
});

/** 假会话：`entries()` 按 `order` 给页，与真实 Conversation.entries 的查询形状一致。 */
function conversationOf(entries: () => TranscriptEntry[] | readonly TranscriptEntry[]) {
  const read = (): TranscriptEntry[] => [...(typeof entries === 'function' ? entries() : entries)];
  return {
    entries: async (query: { order?: 'ascending' | 'descending' }, limit = 100) => {
      const sorted = read().sort((a, b) => (query.order === 'ascending' ? a.id - b.id : b.id - a.id));
      return { items: sorted.slice(0, limit) };
    },
    abort: async () => undefined,
  };
}

const deliveryPorts = {
  routine: async () => undefined,
  terminal: async () => undefined,
  cancel: async () => undefined,
};

const assignmentInput = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  workId: 't-indep-897',
  kind: 'assignment',
  title: '独立验收 #897 相位',
  timeoutMin: 15,
  executorBotId: 'dev',
  fromBotId: 'pm',
  originConversationId: 'dm-pm',
  spec: '把这一轮做完',
  ...overrides,
});

const drainBaseCheckpoint = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  phase: 'drain',
  sessionConversationId: 'c-indep',
  dmConversationId: 'dm-dev',
  startedAt: T0,
  failureReason: '',
  ...extra,
});

interface ReportCheckpoint {
  phase: 'report';
  status: string;
  result: string;
  error: string;
  failureReason?: string;
  turns?: number;
  maxTurns?: number;
  errorText?: string;
  workerConversationId?: string;
  [k: string]: unknown;
}

/** 调一次真实 `drain` 相位：假会话（转录由 `entries` 给、不忙），`commit` 的记录里取 report checkpoint。 */
async function drainReport(opts: {
  input?: Record<string, unknown>;
  checkpoint: Record<string, unknown>;
  entries: () => TranscriptEntry[] | readonly TranscriptEntry[];
  now?: number;
}): Promise<{ report: ReportCheckpoint; sleeps: Record<string, unknown>[] }> {
  const commits: { status?: string; checkpoint?: Record<string, unknown> }[] = [];
  const sleeps: Record<string, unknown>[] = [];
  const workTask = defineWorkTask({
    now: () => opts.now ?? T0,
    apply: () => ({ applied: true, eventReplayed: false }) as never,
    stampOpenColumns: () => undefined,
    createWorker: async () => ({ conversationId: 'c-indep' }),
    abortWorker: async () => undefined,
    transcript: async () => [],
    session: {
      conversationBusy: async () => false,
      conversationById: async () => conversationOf(opts.entries) as never,
    },
    delivery: deliveryPorts,
  });
  await workTask.definition.phases.drain(
    { input: opts.input ?? assignmentInput(), state: { phase: 'drain', checkpoint: opts.checkpoint } } as never,
    {
      taskId: 1 as never,
      now: () => opts.now ?? T0,
      signal: new AbortController().signal,
      commit: async (fn: (tx: unknown) => unknown) => {
        const next = await fn({});
        if (next !== undefined) commits.push(next as never);
        return undefined as never;
      },
      sleepUntil: async (_until: number, checkpoint: Record<string, unknown>) => {
        sleeps.push(checkpoint);
      },
      setTimer: () => () => undefined,
      conversation: async () => ({ abort: async () => undefined }) as never,
    } as never,
    ctx,
  );
  const reports = commits.filter((commit) => commit?.checkpoint?.phase === 'report');
  assert.equal(reports.length, 1, `drain 应恰好进一次 report，实际 ${reports.length}`);
  return { report: reports[0]!.checkpoint as ReportCheckpoint, sleeps };
}

/** 调一次真实 `run` 相位（工单）；`settled` 默认是「被打断」（unanswered / aborted）。 */
async function runPhaseResult(opts: {
  input: Record<string, unknown>;
  checkpoint: Record<string, unknown>;
  entries: () => TranscriptEntry[] | readonly TranscriptEntry[];
  settled?: Record<string, unknown>;
}): Promise<{ report?: ReportCheckpoint; sleeps: Record<string, unknown>[] }> {
  const commits: { status?: string; checkpoint?: Record<string, unknown> }[] = [];
  const sleeps: Record<string, unknown>[] = [];
  const submission = {
    wait: async () => opts.settled ?? { status: 'unanswered', reason: 'aborted' },
    abort: async () => 'aborted',
  };
  const workTask = defineWorkTask({
    now: () => T0,
    apply: () => ({ applied: true, eventReplayed: false }) as never,
    stampOpenColumns: () => undefined,
    createWorker: async () => ({ conversationId: 'c-indep' }),
    abortWorker: async () => undefined,
    transcript: async () => [],
    session: {
      conversationBusy: async () => false,
      conversationById: async () => conversationOf(opts.entries) as never,
    },
    delivery: deliveryPorts,
  });
  await workTask.definition.phases.run(
    { input: opts.input, state: { phase: 'run', checkpoint: opts.checkpoint } } as never,
    {
      taskId: 2 as never,
      now: () => T0,
      signal: new AbortController().signal,
      commit: async (fn: (tx: unknown) => unknown) => {
        const next = await fn({ submissionByRequest: async () => undefined });
        if (next !== undefined) commits.push(next as never);
        return undefined as never;
      },
      sleepUntil: async (_until: number, checkpoint: Record<string, unknown>) => {
        sleeps.push(checkpoint);
      },
      setTimer: () => () => undefined,
      conversation: async () =>
        ({
          submit: async () => submission,
          abort: async () => 'aborted',
        }) as never,
    } as never,
    ctx,
  );
  const reports = commits.filter((commit) => commit?.checkpoint?.phase === 'report');
  return { report: reports[0]?.checkpoint as ReportCheckpoint | undefined, sleeps };
}

test('B1 首轮 drain（无 afterEntryId）：本轮供应商错误 → failed + provider_error + 原文', async () => {
  const { report } = await drainReport({
    checkpoint: drainBaseCheckpoint(),
    entries: () => [errorEntry(10, '429 independent first-round')],
  });
  assert.equal(report.status, 'failed');
  assert.equal(report.failureReason, 'provider_error');
  assert.equal(report.error, '模型服务出错：429 independent first-round');
  assert.equal(report.errorText, '429 independent first-round');
  assert.equal(report.result, '');
  assert.equal(report.workerConversationId, 'c-indep');
});

test('B2 drain：有半句助手文本 + 本轮供应商错误 → 仍 failed / provider_error（不被文本洗成 completed）', async () => {
  const { report } = await drainReport({
    checkpoint: drainBaseCheckpoint(),
    entries: () => [errorEntry(20, '429 independent with-text'), textEntry(18, '半句回复')],
  });
  assert.equal(report.status, 'failed');
  assert.equal(report.failureReason, 'provider_error');
  assert.equal(report.error, '模型服务出错：429 independent with-text');
  assert.equal(report.result, '半句回复');
  assert.equal(report.errorText, '429 independent with-text');
});

test('B3 drain：无错误、无结果 → unknown 通用文案（不是 provider_error）', async () => {
  const { report } = await drainReport({
    checkpoint: drainBaseCheckpoint(),
    entries: () => [userEntry(12, '插话，但没有产出')],
  });
  assert.equal(report.status, 'failed');
  assert.equal(report.error, '运行未产出结果');
  assert.notEqual(report.failureReason, 'provider_error');
  assert.equal(report.failureReason ?? '', '');
  assert.equal('errorText' in report, false, '没有供应商原文');
});

test('B4 drain：checkpoint 已有 turn_limit 命名失败时不被本轮供应商错误覆盖', async () => {
  const { report } = await drainReport({
    checkpoint: drainBaseCheckpoint({ failureReason: 'turn_limit', turns: 3, maxTurns: 2 }),
    entries: () => [errorEntry(10, '429 must-not-overwrite')],
  });
  assert.equal(report.status, 'failed');
  assert.equal(report.failureReason, 'turn_limit', 'run 带过来的命名失败优先');
  assert.equal(report.error, turnLimitCopy(3, 2).error);
  assert.equal('errorText' in report, false, 'turn_limit 的文案/材料不被供应商原文改写');
  assert.equal(report.turns, 3);
  assert.equal(report.maxTurns, 2);
});

test('B5 drain：续跑轮 afterEntryId 挡住上一轮留在会话里的 stopReason:error；下界之前才看得见', async () => {
  const staleEntries = (): TranscriptEntry[] => [
    userEntry(120, '新一轮的插话'),
    errorEntry(90, '429 第 0 轮的旧错误'),
  ];

  // 下界 100：旧错误（id 90）被挡住 → unknown 通用文案，不是 provider_error。
  const blocked = await drainReport({
    checkpoint: drainBaseCheckpoint({ afterEntryId: 100 }),
    entries: staleEntries,
  });
  assert.equal(blocked.report.status, 'failed');
  assert.equal(blocked.report.error, '运行未产出结果');
  assert.notEqual(blocked.report.failureReason, 'provider_error');
  assert.equal('errorText' in blocked.report, false, '上一条 429 原文没有被翻出来');

  // 对照：下界调到旧错误之前（50），同一条错误就会被看到（证明挡住它的是下界，不是别的）。
  const control = await drainReport({
    checkpoint: drainBaseCheckpoint({ afterEntryId: 50 }),
    entries: staleEntries,
  });
  assert.equal(control.report.failureReason, 'provider_error');
  assert.equal(control.report.error, '模型服务出错：429 第 0 轮的旧错误');
  assert.equal(control.report.errorText, '429 第 0 轮的旧错误');

  // 下界之后有本轮新错误（id 140）→ 用新错误，不是旧的。
  const fresh = await drainReport({
    checkpoint: drainBaseCheckpoint({ afterEntryId: 100 }),
    entries: () => [
      errorEntry(140, '429 本轮的新错误'),
      userEntry(120, '新一轮的插话'),
      errorEntry(90, '429 第 0 轮的旧错误'),
    ],
  });
  assert.equal(fresh.report.failureReason, 'provider_error');
  assert.equal(fresh.report.error, '模型服务出错：429 本轮的新错误');
  assert.equal(fresh.report.errorText, '429 本轮的新错误');
  assert.equal(fresh.report.error.includes('旧错误'), false);
});

test('B6 run：续跑轮被打断 → drain checkpoint 带 afterEntryId；首轮（无 resume）不带', async () => {
  const entries = (): TranscriptEntry[] => [errorEntry(70, '429 上一轮'), userEntry(85, '第 1 轮起点')];

  const resumeInput = assignmentInput({
    resume: true,
    round: 1,
    sessionConversationId: 'c-indep',
    dmConversationId: 'dm-dev',
  });
  const runCheckpoint = {
    phase: 'run',
    sessionConversationId: 'c-indep',
    dmConversationId: 'dm-dev',
    startedAt: T0,
    failureReason: '',
  };
  const resumed = await runPhaseResult({ input: resumeInput, checkpoint: runCheckpoint, entries });
  assert.equal(resumed.sleeps.length, 1, '打断后进 drain');
  assert.deepEqual(resumed.sleeps[0], {
    phase: 'drain',
    sessionConversationId: 'c-indep',
    dmConversationId: 'dm-dev',
    startedAt: T0,
    failureReason: '',
    afterEntryId: 85,
  });

  const firstInput = assignmentInput({ sessionConversationId: 'c-indep', dmConversationId: 'dm-dev' });
  const first = await runPhaseResult({ input: firstInput, checkpoint: runCheckpoint, entries });
  assert.equal(first.sleeps.length, 1);
  assert.equal(first.sleeps[0]!.phase, 'drain');
  assert.equal('afterEntryId' in first.sleeps[0]!, false, '首轮会话是新的，不加下界');
});

test('B7 run→drain 串联（续跑轮）：旧轮 429 不误判本轮；本轮新 429 用新原文', async () => {
  const entries: TranscriptEntry[] = [errorEntry(90, '429 旧轮 B0'), userEntry(120, '第 1 轮起点')];
  const resumeInput = assignmentInput({
    resume: true,
    round: 1,
    sessionConversationId: 'c-indep',
    dmConversationId: 'dm-dev',
  });
  const runCheckpoint = {
    phase: 'run',
    sessionConversationId: 'c-indep',
    dmConversationId: 'dm-dev',
    startedAt: T0,
    failureReason: '',
  };
  const { sleeps } = await runPhaseResult({ input: resumeInput, checkpoint: runCheckpoint, entries });
  assert.equal(sleeps.length, 1);
  const drainCheckpoint = sleeps[0]!;

  // 插话进来了，但这一轮没产出文本、也没报错 → 不是 provider_error。
  entries.push(userEntry(121, '插话但没有产出'));
  const quiet = await drainReport({ input: resumeInput, checkpoint: drainCheckpoint, entries: () => entries });
  assert.equal(quiet.report.status, 'failed');
  assert.equal(quiet.report.error, '运行未产出结果');
  assert.notEqual(quiet.report.failureReason, 'provider_error');
  assert.equal('errorText' in quiet.report, false);

  // 同一场景，本轮真的撞了 429（id 150）→ 用本轮原文，不是旧轮的。
  entries.push(errorEntry(150, '429 本轮 C1'));
  const fresh = await drainReport({ input: resumeInput, checkpoint: drainCheckpoint, entries: () => entries });
  assert.equal(fresh.report.status, 'failed');
  assert.equal(fresh.report.failureReason, 'provider_error');
  assert.equal(fresh.report.error, '模型服务出错：429 本轮 C1');
  assert.equal(fresh.report.errorText, '429 本轮 C1');
  assert.equal(fresh.report.error.includes('旧轮 B0'), false);
});

test('B8 回归：drain 墙钟超时优先；分身 drain 不走 provider_error；未打断的 model_error 仍 provider_error', async () => {
  // 1) 墙钟超时：超窗时直接 timeout，不再看会话里的 429。
  const timedOut = await drainReport({
    checkpoint: drainBaseCheckpoint(),
    entries: () => [errorEntry(10, '429 but too late')],
    now: T0 + 15 * 60_000 + 1,
  });
  assert.equal(timedOut.report.status, 'timeout');
  assert.equal(timedOut.report.error, '任务执行超时');
  assert.notEqual(timedOut.report.failureReason, 'provider_error');
  assert.equal('errorText' in timedOut.report, false);

  // 2) 分身 drain：error 带本轮供应商原文，但不发明 provider_error failureReason（不进可续跑集合、不改回执合并）。
  const subagent = await drainReport({
    input: {
      workId: 'sa-indep-897',
      kind: 'subagent',
      title: '独立验收 #897 分身',
      timeoutMin: 15,
      botId: 'dev',
      parentConversationId: 'dm-parent',
    },
    checkpoint: {
      phase: 'drain',
      sessionConversationId: 'c-indep',
      startedAt: T0,
      failureReason: '',
    },
    entries: () => [errorEntry(10, '429 subagent')],
  });
  assert.equal(subagent.report.status, 'failed');
  assert.equal(subagent.report.error, '模型服务出错：429 subagent');
  assert.notEqual(subagent.report.failureReason, 'provider_error');
  assert.equal('errorText' in subagent.report, false);

  // 3) 未打断的 run（#543 老路径）：settled.reason = model_error + detail → provider_error + 原文直达 report。
  const direct = await runPhaseResult({
    input: assignmentInput({ sessionConversationId: 'c-indep', dmConversationId: 'dm-dev' }),
    checkpoint: {
      phase: 'run',
      sessionConversationId: 'c-indep',
      dmConversationId: 'dm-dev',
      startedAt: T0,
      failureReason: '',
    },
    entries: () => [],
    settled: { status: 'unanswered', reason: 'model_error', detail: '429 direct model_error' },
  });
  assert.ok(direct.report, '未打断的失败直接进 report');
  assert.equal(direct.report!.status, 'failed');
  assert.equal(direct.report!.failureReason, 'provider_error');
  assert.equal(direct.report!.error, '模型服务出错：429 direct model_error');
  assert.equal(direct.report!.errorText, '429 direct model_error');
});
