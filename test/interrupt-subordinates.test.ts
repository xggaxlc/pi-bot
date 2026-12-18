import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

/**
 * Default subordinate interjection = interrupt:
 * - message_task (bot tool + work/message.ts) interrupts the running turn and runs the new input next;
 * - spawn_subagent continueId (work-subagent.ts) does the same for a live subagent;
 * - a task/subagent whose round was interrupted drains the new round instead of settling failed;
 * - a task that has not started still withdraws the queued hand-off;
 * - an idle target starts the input immediately (placed).
 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-interrupt-subordinates-'));
const data = path.join(root, 'data');
fs.mkdirSync(data, { recursive: true });

const held = new Map<string, http.ServerResponse>();

const sse = (res: http.ServerResponse) => {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
};
const chunk = (res: http.ServerResponse, delta: unknown, finish: string | null = null) =>
  res.write(
    `data: ${JSON.stringify({
      id: 'chatcmpl-scripted',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'scripted-1',
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`,
  );
const sendAnswer = (res: http.ServerResponse, text: string) => {
  if (res.destroyed || res.writableEnded) return;
  sse(res);
  chunk(res, { role: 'assistant', content: text });
  chunk(res, {}, 'stop');
  res.write('data: [DONE]\n\n');
  res.end();
};
const sendError = (res: http.ServerResponse) => {
  if (res.destroyed || res.writableEnded) return;
  // 400 is not retryable for pi-ai (500/5xx would trigger 3 backoff retries, ~14s per test needlessly).
  res.writeHead(400, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: { message: 'scripted provider failure', type: 'invalid_request_error' } }));
};

const messageText = (message: { content?: unknown } | undefined): string => {
  if (!message) return '';
  if (typeof message.content === 'string') return message.content;
  if (Array.isArray(message.content)) {
    return message.content
      .map((part) =>
        typeof part === 'string' ? part : typeof (part as { text?: string })?.text === 'string' ? (part as { text: string }).text : '',
      )
      .join('\n');
  }
  return '';
};
const lastUserText = (body: unknown): string => {
  const messages = (body as { messages?: { role?: string; content?: unknown }[] })?.messages ?? [];
  const users = messages.filter((message) => message.role === 'user');
  return messageText(users[users.length - 1]);
};
const marker = (text: string, name: string): string | undefined => {
  const match = new RegExp(`${name}:([^\\n]*)`).exec(text);
  return match ? match[1]!.trim() : undefined;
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
    const text = lastUserText(body);
    const hold = marker(text, 'HOLD');
    if (hold) {
      held.set(hold, res);
      res.on('close', () => held.delete(hold));
      return;
    }
    if (marker(text, 'BREAK')) {
      sendError(res);
      return;
    }
    sendAnswer(res, marker(text, 'ANSWER') ?? 'ok');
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
        name: 'Scripted provider',
        api: 'openai-completions',
        apiKey: 'sk-test',
        baseUrl: `http://127.0.0.1:${providerPort}/v1`,
        models: [{ id: 'scripted-1', name: 'Scripted 1', contextWindow: 100000 }],
      },
    },
  }),
  { mode: 0o600 },
);

process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';
process.env.PI_MODELS_PATH = modelsPath;

const { platform } = await import('../src/server.js');
const { conversationIdOf } = await import('../src/domain/conversation-id.js');
const { LiveDoc } = await import('@earendil-works/pi-durable');
const { changeRequestId } = await import('../src/runtime/work-ids.js');
const { importWeb } = await import('./helpers/web.js');

/**
 * 卡片渲染的那一个入口（前端 `continueAffordance`）：失败行能不能给「重试」看的是它。
 * 复用现有前端渲染逻辑（`web-render-workcard` / `web-render-workdetail` 已钉住 `provider_error` → 「重试」），
 * 这里钉的是端到端落库的行与这个入口接得上（#897）。
 */
const { continueAffordance } = await importWeb<{
  continueAffordance: (task: {
    id: string;
    status: string;
    toBotId: string;
    taskConversationId?: string;
    failureReason?: string;
  }) => { action: 'interject' | 'continue' | 'retry'; label: string; path: string } | null;
}>('lib/continue');

const ctx = BACKGROUND_CONTEXT;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

after(async () => {
  await platform.stop();
  provider.close();
  fs.rmSync(root, { recursive: true, force: true });
});

async function waitFor(label: string, check: () => boolean | Promise<boolean>, ms = 20_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (await check()) return;
    await sleep(25);
  }
  assert.fail(`超时：${label}`);
}

const bot = (name: string) =>
  platform.store.createBot({ name, model: { provider: 'scripted', modelId: 'scripted-1' } });
const dmOf = async (botId: string) => String((await platform.ensureDmThread(botId)).id);

interface RegisteredTool {
  name: string;
  execute: (
    args: Record<string, unknown>,
    api: { conversationId: number },
    context: unknown,
  ) => Promise<{ output?: { type: string; text?: string }[]; isError?: boolean }>;
}
function botCommTool(name: string): RegisteredTool {
  const tools = (platform as unknown as { extensions: Map<string, { tools?: RegisteredTool[] }> }).extensions.get(
    'bot-comm',
  )?.tools;
  const tool = tools?.find((candidate) => candidate.name === name);
  assert.ok(tool, `bot-comm 里没有 ${name}`);
  return tool!;
}

function boardRow(taskId: string, input: { bossId: string; bossDm: string; workerId: string; workerDm: string }) {
  const now = Date.now();
  return {
    id: taskId,
    title: `interrupt fixture ${taskId}`,
    spec: 'old spec',
    priority: 'normal' as const,
    status: 'running' as const,
    fromBotId: input.bossId,
    fromConversationId: input.bossDm,
    toBotId: input.workerId,
    conversationId: input.workerDm,
    taskConversationId: input.workerDm,
    runtimeTaskId: null,
    depth: 1,
    progress: '执行中',
    result: '',
    error: '',
    createdAt: now,
    updatedAt: now,
    completedAt: null,
  };
}

test('message_task 默认 interrupt：打断运行中任务的当前轮并立即投递，最终 completed', async () => {
  const boss = bot('T1-BOSS');
  const worker = bot('T1-WORKER');
  const bossDm = await dmOf(boss.id);
  const assigned = await platform.assignTask({
    fromConversationId: bossDm,
    toBotId: worker.id,
    title: '中断运行中任务',
    spec: 'HOLD:t1-old',
  });
  assert.equal(assigned.ok, true, assigned.message);
  const taskId = assigned.task!.id;
  await waitFor('旧任务轮已抵达模型', () => held.has('t1-old'));

  const tool = botCommTool('message_task');
  const res = await tool.execute({ taskId, text: 'ANSWER:T1-NEW-ANSWER 立即处理' }, { conversationId: Number(bossDm) }, ctx);
  const text = res.output?.[0]?.text ?? '';
  assert.equal(res.isError, false, text);
  assert.match(text, /已打断它当前这一轮/);
  assert.match(text, /（interrupt）/);

  await waitFor('被打断的任务最终 completed', () => platform.db.getTask(taskId)?.status === 'completed');
  const row = platform.db.getTask(taskId)!;
  assert.ok(row.result.includes('T1-NEW-ANSWER'), row.result);
  assert.equal(row.status, 'completed');
});

test('message_task 默认 interrupt：打断后新轮确实失败时才 failed', async () => {
  const boss = bot('T2-BOSS');
  const worker = bot('T2-WORKER');
  const bossDm = await dmOf(boss.id);
  const assigned = await platform.assignTask({
    fromConversationId: bossDm,
    toBotId: worker.id,
    title: '打断后新轮失败',
    spec: 'HOLD:t2-old',
  });
  assert.equal(assigned.ok, true, assigned.message);
  const taskId = assigned.task!.id;
  await waitFor('旧任务轮已抵达模型', () => held.has('t2-old'));

  const res = await platform.messageTask({
    taskId,
    text: 'BREAK:1 T2-NEW-FAIL',
    fromBotId: boss.id,
  });
  assert.equal(res.ok, true, res.message);
  assert.match(res.message, /已打断它当前这一轮/);

  await waitFor('任务进入终态（行上的进度已写成模型服务出错）', () => {
    const row = platform.db.getTask(taskId);
    return row?.status === 'failed' && row.progress === '模型服务出错';
  });
  const failed = platform.db.getTask(taskId)!;
  assert.equal(failed.status, 'failed');
  // #897：`drain` 里读到本轮供应商错误时，要按 D263 落成命名失败（而不再是 unknown +「运行未产出结果」）。
  assert.equal(failed.failureReason, 'provider_error', 'drain 里的供应商错误要落成可重试的 provider_error');
  assert.equal(failed.progress, '模型服务出错');
  assert.match(failed.error, /^模型服务出错：/, '前缀与未打断的供应商失败同一句');
  assert.match(failed.error, /scripted provider failure/, '供应商原文要留下来');
  assert.notEqual(failed.error, '运行未产出结果', '不能落回通用兜底句');

  // 卡片入口：行上的原因能直接喂给前端那个纯函数（`provider_error` → 「重试」，同一路由）。
  const affordance = continueAffordance(failed);
  assert.equal(affordance?.action, 'retry');
  assert.equal(affordance?.label, '重试');
  assert.equal(affordance?.path, `/api/tasks/${taskId}/continue`);

  // 回执（work delivery）也带着同一个原因与原文到原任务会话（派单方 dm）。
  await waitFor('原任务会话收到带原因的失败回执', async () => {
    const entries = await platform.transcript(bossDm);
    return entries.some(
      (entry) =>
        entry.text.includes(`[任务 #${taskId} 未完成]`) && entry.text.includes('模型服务出错：'),
    );
  });
});

test('message_task 默认 interrupt：任务未开跑时仍撤回排队中的派发', async () => {
  const boss = bot('T3-BOSS');
  const worker = bot('T3-WORKER');
  const bossDm = await dmOf(boss.id);
  const workerDm = await dmOf(worker.id);
  const workerConvId = conversationIdOf(workerDm);
  const taskId = 't3-queued-handoff';
  platform.db.upsertTask(boardRow(taskId, { bossId: boss.id, bossDm, workerId: worker.id, workerDm }));

  await platform.harnessInstance.commit(async (tx) => {
    const live = await tx.doc(LiveDoc, workerConvId);
    (live as unknown as { run?: unknown }).run = { taskId: 999_001, inputs: [], turns: 0 };
  }, ctx);
  const conversation = await platform.harnessInstance.conversation(workerConvId, ctx);
  assert.ok(conversation);
  const now = Date.now();
  await conversation!.submit(
    {
      type: 'input',
      content: [{ type: 'text', text: 'OLD-HANDOFF' }],
      whenBusy: 'followUp',
      requestId: `assign:${taskId}`,
      entry: {
        kind: 'app.bot-message',
        data: { from: boss.id, to: worker.id, text: 'OLD-HANDOFF', direction: 'request', taskId, at: now },
      },
    },
    ctx,
  );

  const res = await platform.messageTask({ taskId, text: 'NEW-HANDOFF-MESSAGE', fromBotId: boss.id });
  assert.equal(res.ok, true, res.message);
  assert.match(res.message, /已撤回任务 #t3-queued-handoff 排队中的派发（原指令未执行）/);
  assert.match(res.message, /（followUp）/);

  const handoff = await platform.harnessInstance.commit(
    async (tx) => tx.submissionByRequest(workerConvId, `assign:${taskId}`),
    ctx,
  );
  assert.equal(handoff?.status, 'unanswered');
  assert.equal(handoff && 'reason' in handoff ? handoff.reason : undefined, 'aborted');

  const token = platform.db.pendingChange(taskId);
  assert.ok(token, '新消息已经登记为待生效的变更');
  const next = await platform.harnessInstance.commit(
    async (tx) => tx.submissionByRequest(workerConvId, changeRequestId(taskId, token!)),
    ctx,
  );
  assert.equal(next?.status, 'queued', '假运行还在时新消息只排队（没有把它打断）');
  assert.equal((await platform.liveState(workerDm)).running, true);
  assert.equal(await platform.conversationBusy(workerDm), true);

  await platform.harnessInstance.commit(async (tx) => {
    const live = await tx.doc(LiveDoc, workerConvId);
    delete (live as unknown as { run?: unknown }).run;
  }, ctx);
  if (next) await platform.harnessInstance.abortSubmission(next.id, ctx, workerConvId);
});

test('message_task 默认 interrupt：目标空闲时 placed 直接开跑', async () => {
  const boss = bot('T4-BOSS');
  const worker = bot('T4-WORKER');
  const bossDm = await dmOf(boss.id);
  const workerDm = await dmOf(worker.id);
  const taskId = 't4-idle-target';
  platform.db.upsertTask(boardRow(taskId, { bossId: boss.id, bossDm, workerId: worker.id, workerDm }));

  const res = await platform.messageTask({
    taskId,
    text: 'ANSWER:T4-IDLE-ANSWER 直接开跑',
    fromBotId: boss.id,
  });
  assert.equal(res.ok, true, res.message);
  assert.match(res.message, /（interrupt）/);
  assert.match(res.message, /它当前空闲，已立即开始处理/);

  await waitFor('空闲任务会话立即执行新输入', async () =>
    (await platform.transcript(workerDm)).some(
      (entry) => entry.role === 'assistant' && entry.text.includes('T4-IDLE-ANSWER'),
    ),
  );
});

test('spawn_subagent continueId 默认 interrupt：打断运行中分身，任务不判 failed 并最终 completed', async () => {
  const alpha = bot('T5-ALPHA');
  const alphaDm = await dmOf(alpha.id);
  const spawned = await platform.work.spawnSubagent({
    conversationId: alphaDm,
    title: '被打断的分身',
    spec: 'HOLD:t5-old',
  });
  assert.equal(spawned.ok, true, spawned.message);
  const runId = spawned.runId!;
  await waitFor('旧分身轮已抵达模型', () => held.has('t5-old'));
  const rowsBefore = platform.db.listSubagents({ botId: alpha.id, limit: 100 }).length;

  const tool = botCommTool('spawn_subagent');
  const res = await tool.execute(
    { continueId: runId, title: '追加要求', spec: 'ANSWER:T5-SUB-ANSWER 新要求' },
    { conversationId: Number(alphaDm) },
    ctx,
  );
  const text = res.output?.[0]?.text ?? '';
  assert.equal(res.isError, false, text);
  assert.match(text, /已插话到分身/);
  assert.match(text, /（interrupt）/);
  assert.match(text, /已打断它当前这一轮/);
  assert.match(text, /已转到后台，完成后会回来/);
  assert.equal((res as { details?: { runId?: string } }).details?.runId, runId);

  await waitFor('被打断的分身最终 completed', () => platform.db.getSubagent(runId)?.status === 'completed');
  const row = platform.db.getSubagent(runId)!;
  assert.ok(row.result.includes('T5-SUB-ANSWER'), row.result);
  assert.equal(row.status, 'completed');
  assert.equal(platform.db.listSubagents({ botId: alpha.id, limit: 100 }).length, rowsBefore, '插话不建新行');
});
