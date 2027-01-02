import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

/**
 * D61: Hermes-aligned post-task memory distillation (`app.memory.distill`).
 *
 * Uses a throwaway `HOME` + `PI_BOT_DATA` and a local `node:http` OpenAI-compatible SSE server so both real agent
 * tool loops and post-task distillation calls run end-to-end without touching live data or spending model money.
 */
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-distill-home-'));
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-distill-data-'));
process.env.HOME = home;
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

type ChatMessagePayload = {
  role?: string;
  content?: unknown;
  tool_call_id?: string;
  tool_calls?: unknown[];
};

type ChatRequestPayload = {
  model?: string;
  messages?: ChatMessagePayload[];
  tools?: unknown[];
};

type ScriptedTurn =
  | { kind: 'text'; text: string }
  | { kind: 'tool'; name: string; args: Record<string, unknown>; id?: string }
  | { kind: 'error'; status?: number; message?: string };

const distillRequests: ChatRequestPayload[] = [];
const agentTurnsQueue: ScriptedTurn[] = [];
const distillQueue: string[] = [];
/** M-e: the dm distiller is a different prompt, so it gets its own queue instead of sharing `distillQueue`. */
const dmDistillRequests: ChatRequestPayload[] = [];
const dmDistillQueue: string[] = [];

function textOfPayloadContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((item) =>
      item && typeof item === 'object' && 'text' in item ? String((item as { text?: unknown }).text ?? '') : '',
    )
    .join('\n');
}

function isDistillRequest(payload: ChatRequestPayload): boolean {
  const first = payload.messages?.[0];
  return first?.role === 'system' && textOfPayloadContent(first.content).includes('工作记忆提炼器');
}

function isDmDistillRequest(payload: ChatRequestPayload): boolean {
  const first = payload.messages?.[0];
  return first?.role === 'system' && textOfPayloadContent(first.content).includes('会话记忆提炼器');
}

function isDelegatorReceiptTurn(payload: ChatRequestPayload): boolean {
  const messages = payload.messages ?? [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i]!;
    if (m.role === 'user') {
      return textOfPayloadContent(m.content).includes('请据此向用户汇报，或决定下一步');
    }
  }
  return false;
}

function writeSseText(res: http.ServerResponse, text: string): void {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const base = {
    id: `chunk-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model: 'fake-1',
  };
  res.write(
    `data: ${JSON.stringify({
      ...base,
      choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }],
    })}\n\n`,
  );
  res.write(
    `data: ${JSON.stringify({
      ...base,
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    })}\n\n`,
  );
  res.write('data: [DONE]\n\n');
  res.end();
}

function writeSseToolCall(
  res: http.ServerResponse,
  name: string,
  args: Record<string, unknown>,
  callId = `call_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
): void {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const base = {
    id: `chunk-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model: 'fake-1',
  };
  res.write(
    `data: ${JSON.stringify({
      ...base,
      choices: [
        {
          index: 0,
          delta: {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: callId,
                type: 'function',
                function: { name, arguments: JSON.stringify(args) },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    })}\n\n`,
  );
  res.write(
    `data: ${JSON.stringify({
      ...base,
      choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
    })}\n\n`,
  );
  res.write('data: [DONE]\n\n');
  res.end();
}

const provider = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (chunk: Buffer) => chunks.push(chunk));
  req.on('end', () => {
    const raw = Buffer.concat(chunks).toString('utf8');
    const payload = (raw ? JSON.parse(raw) : {}) as ChatRequestPayload;

    if (isDmDistillRequest(payload)) {
      dmDistillRequests.push(payload);
      writeSseText(res, dmDistillQueue.shift() ?? '{"journal":"","profile":{"action":"none"}}');
      return;
    }

    if (isDistillRequest(payload)) {
      distillRequests.push(payload);
      const reply = distillQueue.shift() ?? '{"action":"none"}';
      writeSseText(res, reply);
      return;
    }

    if (isDelegatorReceiptTurn(payload)) {
      writeSseText(res, '已收到执行方回执。');
      return;
    }

    const scripted = agentTurnsQueue.shift() ?? { kind: 'text', text: '默认回答' };
    if (scripted.kind === 'error') {
      res.writeHead(scripted.status ?? 500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: scripted.message ?? 'boom' } }));
      return;
    }
    if (scripted.kind === 'tool') {
      writeSseToolCall(res, scripted.name, scripted.args, scripted.id);
      return;
    }
    writeSseText(res, scripted.text);
  });
});

await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve));
const port = (provider.address() as { port: number }).port;
fs.mkdirSync(path.join(home, '.pi', 'agent'), { recursive: true });
fs.writeFileSync(
  path.join(home, '.pi', 'agent', 'models.json'),
  JSON.stringify({
    providers: {
      fake: {
        name: 'Fake',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        api: 'openai-completions',
        apiKey: 'fake-local-key',
        models: [{ id: 'fake-1', name: 'Fake', contextWindow: 100000, maxTokens: 2048 }],
      },
    },
  }),
);

const { defineTask } = await import('@earendil-works/pi-durable');
const { platform } = await import('../src/server.js');
const { AppMemory } = await import('../src/domain/docs.js');
const { conversationIdOf } = await import('../src/domain/conversation-id.js');
const {
  MAX_DISTILLED_ENTRY_CHARS,
  distillStateKey,
  extractTaskTrace,
  parseDistillDecision,
  validateAndApplyDistillDecision,
} = await import('../src/memory/distill.js');

const ctx = BACKGROUND_CONTEXT;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const fakeModel = { provider: 'fake', modelId: 'fake-1' };

const pm = platform.store.createBot({ name: 'DistillPM', model: fakeModel });
const dev = platform.store.createBot({ name: 'DistillDev', model: fakeModel });
const pmDm = String((await platform.ensureDmThread(pm.id)).id);
const devDm = String((await platform.ensureDmThread(dev.id)).id);

async function waitForTaskTerminal(taskId: string): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    const row = platform.db.getTask(taskId);
    if (row && ['completed', 'failed', 'cancelled', 'timeout'].includes(row.status)) return;
    await sleep(30);
  }
  throw new Error(`task ${taskId} did not settle in time`);
}

async function waitForDistillState(taskId: string): Promise<string> {
  const key = distillStateKey(taskId);
  for (let i = 0; i < 200; i += 1) {
    const value = platform.memoryDb.state(key);
    if (value) return value;
    await sleep(30);
  }
  throw new Error(`distillation state ${key} was never recorded`);
}

async function readDmSnapshot(conversationId: string): Promise<{ user: string; bot: string; takenAt: number }> {
  const doc = await platform.harnessInstance.snapshot(AppMemory, conversationIdOf(conversationId), ctx);
  return doc ? { user: doc.user, bot: doc.bot, takenAt: doc.takenAt } : { user: '', bot: '', takenAt: 0 };
}

const Hanging = defineTask<{ tag: string }, { phase: 'wait' }, void, object>({
  name: 'test.distill.hanging',
  version: 1,
  initial: () => ({ phase: 'wait' }),
  phases: {
    wait: async (_task, runtime) => {
      if (runtime.signal.aborted) return;
      await new Promise<void>((resolve) => runtime.signal.addEventListener('abort', () => resolve(), { once: true }));
    },
  },
});
(platform as unknown as { registry: { install(ext: unknown): void } }).registry.install({
  name: 'test-distill-hanging',
  tasks: [Hanging],
});
const liveOwners: number[] = [];

after(async () => {
  for (const id of liveOwners) {
    try {
      await platform.harnessInstance.abortTask(id as never, ctx);
    } catch {
      // already settled
    }
  }
  await platform.stop();
  await new Promise<void>((resolve) => provider.close(() => resolve()));
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(data, { recursive: true, force: true });
});

// ------------------------------------------------------------------ 1. 纯逻辑单测
test('parseDistillDecision handles raw JSON, fenced JSON, and rejects malformed outputs', () => {
  assert.deepEqual(parseDistillDecision('{"action":"none"}'), { action: 'none' });
  assert.deepEqual(parseDistillDecision('```json\n{"action":"add","content":"一条经验"}\n```'), {
    action: 'add',
    content: '一条经验',
  });
  assert.deepEqual(parseDistillDecision('{"action":"replace","index":2,"content":"合并经验"}'), {
    action: 'replace',
    index: 2,
    content: '合并经验',
  });
  assert.equal(parseDistillDecision('').action, 'invalid');
  assert.equal(parseDistillDecision('我觉得不用记').action, 'invalid');
  assert.equal(parseDistillDecision('{"action":"replace","index":0,"content":"x"}').action, 'invalid');
  assert.equal(parseDistillDecision('{"action":"delete","index":1}').action, 'invalid');
});

test('validateAndApplyDistillDecision enforces exact-entry replace, >=80% cap, length ceiling, and receipt filter', () => {
  const created = platform.store.createBot({ name: 'UnitSandbox', model: fakeModel });
  const sandboxBot = platform.store.saveBot({
    ...created,
    plugins: { config: { memory: { limits: { bot: 200 } } } },
  });

  // 1) Exact match wins even when entry [1] is a substring of entry [2].
  platform.memory.apply('bot', { action: 'add', content: '端口 3210 是 live' }, sandboxBot, {
    botId: sandboxBot.id,
    source: 'tool',
  });
  platform.memory.apply(
    'bot',
    { action: 'add', content: '端口 3210 是 live，验证实例必须起在 3400 以上端口（src/config.ts）' },
    sandboxBot,
    { botId: sandboxBot.id, source: 'tool' },
  );
  const viewBefore = platform.memory.read('bot', sandboxBot);
  assert.equal(viewBefore.entries.length, 2);

  const exactReplaced = validateAndApplyDistillDecision({
    decision: { action: 'replace', index: 1, content: 'live 固定占用 3210 端口，严禁在工作区重启（AGENTS.md §3）' },
    snapshotEntries: viewBefore.entries,
    nearCap: false,
    memory: platform.memory,
    bot: sandboxBot,
    conversationId: null,
  });
  assert.equal(exactReplaced.status, 'applied');
  assert.equal(exactReplaced.action, 'replace');
  const viewAfter = platform.memory.read('bot', sandboxBot);
  assert.equal(viewAfter.entries.length, 2);
  assert.match(viewAfter.entries[0]!, /严禁在工作区重启/);

  // 2) Capacity >= 80%: `add` is hard-rejected in code, while `replace` still works within limit.
  const capBlocked = validateAndApplyDistillDecision({
    decision: { action: 'add', content: '超八成容量时不允许新增（src/memory/distill.ts）' },
    snapshotEntries: viewAfter.entries,
    nearCap: true,
    memory: platform.memory,
    bot: sandboxBot,
    conversationId: null,
  });
  assert.equal(capBlocked.status, 'skipped');
  assert.equal(capBlocked.reason, 'over_capacity_add_forbidden');

  // 3) Over-length (> MAX_DISTILLED_ENTRY_CHARS) and task-receipt IDs (#txxxxx / [任务 #...]) are rejected.
  const tooLong = validateAndApplyDistillDecision({
    decision: { action: 'add', content: '长'.repeat(MAX_DISTILLED_ENTRY_CHARS + 5) },
    snapshotEntries: viewAfter.entries,
    nearCap: false,
    memory: platform.memory,
    bot: sandboxBot,
    conversationId: null,
  });
  assert.equal(tooLong.reason, 'entry_too_long');

  const receiptPolluted = validateAndApplyDistillDecision({
    decision: { action: 'add', content: '[任务 #tabc123 完成] 已经改好了 src/server.ts 并通过测试' },
    snapshotEntries: viewAfter.entries,
    nearCap: false,
    memory: platform.memory,
    bot: sandboxBot,
    conversationId: null,
  });
  assert.equal(receiptPolluted.reason, 'task_receipt_pollution');

  // 4) Embedded `\n§\n` cannot smuggle two entries through a single replace.
  const smuggle = validateAndApplyDistillDecision({
    decision: { action: 'replace', index: 1, content: '第一句经验\n§\n偷渡第二条（AGENTS.md）' },
    snapshotEntries: platform.memory.read('bot', sandboxBot).entries,
    nearCap: false,
    memory: platform.memory,
    bot: sandboxBot,
    conversationId: null,
  });
  assert.equal(smuggle.status, 'applied');
  assert.equal(platform.memory.read('bot', sandboxBot).entries.length, 2, 'entry count did not inflate');

  // 5) Duplicate add: the store writes nothing, so the outcome must not be `applied` (issue #1292).
  const currentEntries = platform.memory.read('bot', sandboxBot).entries;
  const duplicate = validateAndApplyDistillDecision({
    decision: { action: 'add', content: currentEntries[0]! },
    snapshotEntries: currentEntries,
    nearCap: false,
    memory: platform.memory,
    bot: sandboxBot,
    conversationId: null,
  });
  assert.deepEqual(duplicate, { status: 'none', reason: 'duplicate' });
  assert.equal(
    platform.memory.read('bot', sandboxBot).entries.length,
    currentEntries.length,
    'duplicate add writes no second entry',
  );
});

// ------------------------------------------------------------------ 2. 端到端集成测试
test('0 tool calls: completed trivial task skips distillation with zero review LLM requests', async () => {
  const beforeCount = distillRequests.length;
  agentTurnsQueue.push({ kind: 'text', text: '纯文本直接回答，不需要调用任何工具。' });

  const assigned = await platform.assignTask({
    fromConversationId: pmDm,
    toBotId: dev.id,
    title: '纯问答任务',
    spec: '回答一句简单问题',
    priority: 'normal',
  });
  assert.equal(assigned.ok, true);
  const taskId = assigned.task!.id;

  await waitForTaskTerminal(taskId);
  assert.equal(platform.db.getTask(taskId)!.status, 'completed');

  const recorded = JSON.parse(await waitForDistillState(taskId)) as { status: string; reason: string };
  assert.equal(recorded.status, 'skipped');
  assert.equal(recorded.reason, 'no_tools');
  assert.equal(distillRequests.length, beforeCount, 'zero distillation LLM calls were made');
  assert.equal(platform.memory.read('bot', dev).entries.length, 0);
});

test('completed task with tool calls distills into bot scope ONLY and does NOT re-freeze AppMemory', async () => {
  const userBefore = platform.memory.read('user', dev).text;
  const beforeDistillCalls = distillRequests.length;

  // Executor calls a real tool (`list_bots`), then finishes; distiller extracts 1 `bot` memory.
  agentTurnsQueue.push(
    { kind: 'tool', name: 'list_bots', args: {} },
    { kind: 'text', text: '排查完成：tx.createTask 返回 Promise，漏写 await 会触发 Transaction settle 报错。' },
  );
  distillQueue.push(
    JSON.stringify({
      action: 'add',
      content: 'pi-durable 的 tx.createTask 返回 Promise，在 harness.commit 回调里必须 await，否则事务提前结算报错（src/runtime/platform.ts）。',
    }),
  );

  const assigned = await platform.assignTask({
    fromConversationId: pmDm,
    toBotId: dev.id,
    title: '排查事务报错',
    spec: '定位 Session commit callback settled before its pending Tx operations 的原因',
    priority: 'normal',
  });
  assert.equal(assigned.ok, true);
  const taskId = assigned.task!.id;
  // `assignTask` re-freezes `AppMemory` before the hand-off (`refreshBeforeDispatch`, D37); distillation after `report` must NOT re-freeze it again!
  const snapshotAtDispatch = await readDmSnapshot(devDm);

  await waitForTaskTerminal(taskId);
  const recorded = JSON.parse(await waitForDistillState(taskId)) as { status: string; action?: string };
  assert.equal(recorded.status, 'applied');
  assert.equal(recorded.action, 'add');
  assert.equal(distillRequests.length, beforeDistillCalls + 1, 'exactly one short review call');
  assert.equal(distillRequests.at(-1)?.tools, undefined, 'distillation sends zero tool schemas');

  // Written to `bot` scope with `source === 'review'`, undoable; `user` scope untouched.
  const botView = platform.memory.read('bot', dev);
  assert.equal(botView.entries.length, 1);
  assert.match(botView.entries[0]!, /tx\.createTask 返回 Promise/);
  assert.equal(platform.memory.read('user', dev).text, userBefore, 'user scope is never touched');

  const events = platform.memory.history('bot', dev, 5);
  assert.equal(events[0]?.source, 'review');
  assert.equal(events[0]?.op, 'add');

  // Crucial prompt-cache invariant (D47 / D61): distillation does NOT re-freeze `AppMemory` mid-session!
  const snapshotRightAfter = await readDmSnapshot(devDm);
  assert.doesNotMatch(
    snapshotRightAfter.bot,
    /tx\.createTask 返回 Promise/,
    'AppMemory snapshot stays frozen right after distillation so prompt prefix cache is preserved',
  );
  assert.equal(snapshotRightAfter.takenAt, snapshotAtDispatch.takenAt, 'snapshot takenAt was not touched by distillation');

  // Idempotency: scheduling distillation again for the same taskId is a no-op.
  await platform.scheduleTaskMemoryDistill(taskId);
  await sleep(60);
  assert.equal(distillRequests.length, beforeDistillCalls + 1, 're-scheduling does not call the model again');
});

test('same-topic distillation uses replace (merges into existing entry) and next dispatch sees updated memory', async () => {
  const beforeDistillCalls = distillRequests.length;

  agentTurnsQueue.push(
    { kind: 'tool', name: 'list_bots', args: {} },
    { kind: 'text', text: '进一步确认：harness.commit 内部严禁调 snapshot()，只能通过 tx 读。' },
  );
  distillQueue.push(
    JSON.stringify({
      action: 'replace',
      index: 1,
      content:
        'pi-durable 的 harness.commit 回调里：tx.createTask 必须 await，且只许通过 tx 读取（禁调 snapshot/getTask 否则死锁，src/runtime/platform.ts）。',
    }),
  );

  const assigned = await platform.assignTask({
    fromConversationId: pmDm,
    toBotId: dev.id,
    title: '补充 commit 事务约束',
    spec: '核查 harness.commit 回调内的读写规范',
    priority: 'normal',
  });
  assert.equal(assigned.ok, true);
  const taskId = assigned.task!.id;

  // Dispatching this second task re-froze `AppMemory` (`refreshBeforeDispatch`), so entry #1 from the previous task is now in snapshot!
  const snapshotAfterDispatch = await readDmSnapshot(devDm);
  assert.match(snapshotAfterDispatch.bot, /tx\.createTask 返回 Promise/, 'next dispatch picked up prior distilled memory');

  await waitForTaskTerminal(taskId);
  const recorded = JSON.parse(await waitForDistillState(taskId)) as { status: string; action?: string };
  assert.equal(recorded.status, 'applied');
  assert.equal(recorded.action, 'replace');
  assert.equal(distillRequests.length, beforeDistillCalls + 1);

  // Verify the prompt showed `[1]` to the distiller and entry count stayed 1 (merged, not appended!).
  const sentPrompt = textOfPayloadContent(distillRequests.at(-1)?.messages?.[1]?.content);
  assert.match(sentPrompt, /\[1\] pi-durable 的 tx\.createTask 返回 Promise/);

  const botView = platform.memory.read('bot', dev);
  assert.equal(botView.entries.length, 1, 'same-topic insight replaced entry [1] instead of appending a second entry');
  assert.match(botView.entries[0]!, /禁调 snapshot\/getTask/);
});

test('skips distillation when the bot already wrote bot memory via the memory tool during the task', async () => {
  const beforeDistillCalls = distillRequests.length;

  agentTurnsQueue.push(
    { kind: 'tool', name: 'list_bots', args: {} },
    {
      kind: 'tool',
      name: 'memory',
      args: {
        action: 'add',
        scope: 'bot',
        content: 'Bot 自己在收尾时主动写入的约定：前端 tsc 必须进 web/ 单独跑（AGENTS.md §2）。',
      },
    },
    { kind: 'text', text: '已完成并在收尾主动记入记忆。' },
  );

  const assigned = await platform.assignTask({
    fromConversationId: pmDm,
    toBotId: dev.id,
    title: '主动记忆任务',
    spec: '检查前端类型检查命令',
    priority: 'normal',
  });
  assert.equal(assigned.ok, true);
  const taskId = assigned.task!.id;

  await waitForTaskTerminal(taskId);
  const recorded = JSON.parse(await waitForDistillState(taskId)) as { status: string; reason?: string };
  assert.equal(recorded.status, 'skipped');
  assert.equal(recorded.reason, 'already_written_by_bot');
  assert.equal(distillRequests.length, beforeDistillCalls, 'no duplicate review LLM call when bot already wrote memory');
  assert.equal(platform.memory.read('bot', dev).entries.length, 2);
});

test('a dedicated work-order session distills that session, not the executor dm', async () => {
  const workerBot = platform.store.createBot({ name: 'BgWorkerBot', model: fakeModel });
  const workerDm = String((await platform.ensureDmThread(workerBot.id)).id);
  const beforeDistillCalls = distillRequests.length;

  const owner = Number(
    await platform.harnessInstance.commit(
      async (tx) =>
        tx.createTask(Hanging, { tag: 'bg-distill-owner' }, {
          ownership: { kind: 'conversation' },
          conversationId: conversationIdOf(workerDm),
          background: true,
        }),
      ctx,
    ),
  );
  liveOwners.push(owner);

  const workerConv = await platform.createTaskWorkerConversation({
    botId: workerBot.id,
    boardTaskId: 'tbg-distill-1',
    title: '后台构建排查',
    depth: 1,
    runtimeTaskId: owner as never,
    fresh: true,
  });

  agentTurnsQueue.push(
    { kind: 'tool', name: 'list_bots', args: {} },
    { kind: 'text', text: '后台 worker 查明：public/ 受 emptyOutDir: true 控制，禁放受跟踪静态文件。' },
  );
  distillQueue.push(
    JSON.stringify({
      action: 'add',
      content: 'web/vite.config.ts 开启了 emptyOutDir: true，public/ 目录严禁提交受 git 跟踪的文件（AGENTS.md §6.3）。',
    }),
  );

  const workerHandle = (await platform.harnessInstance.conversation(
    conversationIdOf(workerConv.conversationId),
    ctx,
  ))!;
  await workerHandle.submit({ type: 'input', content: '检查 vite emptyOutDir 行为' }, ctx);
  for (let i = 0; i < 100; i += 1) {
    const live = await platform.liveState(workerConv.conversationId);
    if (!live.running) break;
    await sleep(30);
  }

  platform.db.upsertTask({
    id: 'tbg-distill-1',
    title: '后台构建排查',
    spec: '检查 vite emptyOutDir 行为',
    priority: 'normal',
    status: 'completed',
    fromBotId: pm.id,
    fromConversationId: pmDm,
    toBotId: workerBot.id,
    conversationId: workerDm,
    taskConversationId: workerConv.conversationId,
    runtimeTaskId: String(owner),
    depth: 1,
    progress: '已完成',
    result: '结论：public/ 会被 emptyOutDir 清空，不能放跟踪文件。',
    error: '',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    completedAt: Date.now(),
  });

  await platform.scheduleTaskMemoryDistill('tbg-distill-1');
  const recorded = JSON.parse(await waitForDistillState('tbg-distill-1')) as { status: string; action?: string };
  assert.equal(recorded.status, 'applied');
  assert.equal(recorded.action, 'add');
  assert.equal(distillRequests.length, beforeDistillCalls + 1);

  const workerMem = platform.memory.read('bot', workerBot);
  assert.equal(workerMem.entries.length, 1);
  assert.match(workerMem.entries[0]!, /emptyOutDir: true/);
});

test('respects autoReview=off and skips failed tasks without calling the review model', async () => {
  const quietCreated = platform.store.createBot({ name: 'QuietBot', model: fakeModel });
  const quietBot = platform.store.saveBot({
    ...quietCreated,
    plugins: { config: { memory: { autoReview: 'off' } } },
  });
  await platform.ensureDmThread(quietBot.id);
  const beforeDistillCalls = distillRequests.length;

  // 1) Completed task with tool calls, but `autoReview: 'off'` -> skipped with 0 review calls.
  agentTurnsQueue.push(
    { kind: 'tool', name: 'list_bots', args: {} },
    { kind: 'text', text: '做完了，但我关了 autoReview。' },
  );
  const offAssigned = await platform.assignTask({
    fromConversationId: pmDm,
    toBotId: quietBot.id,
    title: '关闭自动提炼的任务',
    spec: '执行一次工具调用',
    priority: 'normal',
  });
  await waitForTaskTerminal(offAssigned.task!.id);
  const offState = JSON.parse(await waitForDistillState(offAssigned.task!.id)) as { status: string; reason?: string };
  assert.equal(offState.status, 'skipped');
  assert.equal(offState.reason, 'auto_review_off');
  assert.equal(distillRequests.length, beforeDistillCalls);

  // 2) Failed task (`no_model`) -> `report` runs with `status === 'failed'`, never schedules distillation.
  const brokenBot = platform.store.createBot({
    name: 'NoModelBot',
    model: { provider: 'missing', modelId: 'missing' },
  });
  await platform.ensureDmThread(brokenBot.id);
  const failedAssigned = await platform.assignTask({
    fromConversationId: pmDm,
    toBotId: brokenBot.id,
    title: '必定失败的任务',
    spec: '模型不存在',
    priority: 'normal',
  });
  await waitForTaskTerminal(failedAssigned.task!.id);
  assert.equal(platform.db.getTask(failedAssigned.task!.id)!.status, 'failed');
  await sleep(60);
  assert.equal(platform.memoryDb.state(distillStateKey(failedAssigned.task!.id)), undefined);
  assert.equal(distillRequests.length, beforeDistillCalls);
});

/**
 * M-e (02-spec-memory §5): a dm's compaction/reset distils it **before** the re-freeze. Default sink is the journal;
 * the Bot's own L1 only moves when the user asked for it (and then the entry is pinned) or when merging an unpinned
 * entry. A dm window without a single user message costs no model call.
 */
const appendDmTurn = async (conversationId: string, role: 'user' | 'assistant', text: string) => {
  await platform.harnessInstance.commit(async (tx) => {
    await tx.appendEntry(conversationIdOf(conversationId), {
      kind: role === 'user' ? 'pi.user' : 'pi.assistant',
      model: [{ role, content: [{ type: 'text', text }] }],
      data: { text, author: role },
    } as never);
  }, ctx);
};

const waitFor = async (label: string, check: () => boolean): Promise<void> => {
  for (let i = 0; i < 200; i += 1) {
    if (check()) return;
    await sleep(30);
  }
  throw new Error(`timed out waiting for ${label}`);
};

test('M-e: resetting a dm distils it first — the journal gets a line and a user-asked fact lands pinned', async () => {
  const { journalFile } = await import('../src/memory/journal.js');
  const dmBot = platform.store.createBot({ name: 'DmDistillBot', model: fakeModel });
  const dm = String((await platform.ensureDmThread(dmBot.id)).id);
  await appendDmTurn(dm, 'user', '记住：以后汇报先给结论，再给依据。');
  await appendDmTurn(dm, 'assistant', '好的，以后都先给结论。');

  dmDistillQueue.push(
    JSON.stringify({
      journal: '用户要求汇报先给结论再给依据。',
      profile: { action: 'add', content: '汇报先给结论，再给依据。' },
    }),
  );
  const journalFileForBot = journalFile(dmBot.id);
  await platform.resetThread(dm);
  await waitFor('the dm journal line', () => fs.existsSync(journalFileForBot));
  await waitFor('the pinned entry', () => platform.memory.read('bot', dmBot).entries.length === 1);

  const journalText = fs.readFileSync(journalFileForBot, 'utf-8');
  assert.match(journalText, /用户要求汇报先给结论再给依据。 <!-- m:.* src:dm -->/);

  const { entryMeta, splitEntries } = await import('../src/memory/store.js');
  const [entry] = splitEntries(platform.memory.read('bot', dmBot).text);
  assert.equal(entryMeta(entry!)?.pin, true, '「记住」 is what lets the dm path add a pinned entry');
  assert.equal(entryMeta(entry!)?.src, 'dm');
  assert.equal(dmDistillRequests.length, 1, 'exactly one model call for this head');

  // Same head again: the state key short-circuits, no second call, no second journal line.
  await platform.resetThread(dm);
  await sleep(120);
  assert.equal(dmDistillRequests.length, 1);
  assert.equal(fs.readFileSync(journalFileForBot, 'utf-8'), journalText);
});

test('M-e: a dm window with no user message records the state and calls no model', async () => {
  const dmBot = platform.store.createBot({ name: 'NoUserDmBot', model: fakeModel });
  const dm = String((await platform.ensureDmThread(dmBot.id)).id);
  await appendDmTurn(dm, 'assistant', '这是一条没有用户参与的助手输出。');

  const before = dmDistillRequests.length;
  await platform.resetThread(dm);
  await sleep(150);
  assert.equal(dmDistillRequests.length, before, 'no user words, no distillation call');
  assert.equal(platform.memory.read('bot', dmBot).entries.length, 0, 'and the profile is untouched');
});

test('ACP: extractTaskTrace extracts app.acp-tool steps and unwraps wrapped memory writes', () => {
  const mkAcpTool = (id: number, data: Record<string, unknown>) =>
    ({ id, kind: 'app.acp-tool', data } as never);

  const trace = extractTaskTrace([
    mkAcpTool(1, {
      callId: 'c1',
      toolName: 'bash',
      input: { CommandLine: 'npm test' },
      output: 'FAIL test/foo.test.ts',
      isError: true,
    }),
    mkAcpTool(2, {
      callId: 'c2',
      toolName: 'read',
      input: { file_path: 'src/app.ts' },
      output: 'export const x = 1;',
    }),
    mkAcpTool(3, {
      callId: 'c3',
      toolName: 'edit',
      input: { TargetFile: 'src/app.ts' },
      output: 'updated',
    }),
    mkAcpTool(4, {
      callId: 'c4',
      toolName: 'acp_step',
      title: 'Check remote status',
      output: 'ok',
    }),
    mkAcpTool(5, {
      callId: 'c5',
      toolName: 'memory',
      input: { action: 'view', scope: 'bot' },
      output: '(empty)',
    }),
    mkAcpTool(6, {
      callId: 'c6',
      toolName: 'memory',
      input: { action: 'add', scope: 'bot', content: 'failed write' },
      output: 'error',
      isError: true,
    }),
  ]);

  assert.equal(trace.botWroteOwnMemory, false);
  assert.equal(trace.substantiveSteps.length, 4);
  assert.deepEqual(
    trace.substantiveSteps.map((s) => s.name),
    ['bash', 'read', 'edit', 'acp_step'],
  );
  assert.equal(trace.substantiveSteps[0]!.isError, true);
  assert.equal(trace.substantiveSteps[0]!.args.CommandLine, 'npm test');
  assert.equal(trace.substantiveSteps[1]!.args.file_path, 'src/app.ts');
  assert.equal(trace.substantiveSteps[2]!.args.TargetFile, 'src/app.ts');
  assert.deepEqual(trace.substantiveSteps[3]!.args, { title: 'Check remote status' });

  // Direct memory add
  const directWrite = extractTaskTrace([
    mkAcpTool(10, {
      callId: 'w1',
      toolName: 'memory',
      input: { action: 'add', scope: 'bot', content: 'fact' },
      output: 'ok',
    }),
  ]);
  assert.equal(directWrite.botWroteOwnMemory, true);

  // Wrapped call_mcp_tool memory replace
  const wrappedWrite = extractTaskTrace([
    mkAcpTool(11, {
      callId: 'w2',
      toolName: 'memory',
      input: {
        ServerName: 'pibot-platform',
        ToolName: 'memory',
        Arguments: { action: 'replace', scope: 'bot', oldText: 'a', content: 'b' },
      },
      output: 'ok',
    }),
  ]);
  assert.equal(wrappedWrite.botWroteOwnMemory, true);

  // 2-hop DeferExecuteTool -> call_mcp_tool memory remove
  const deferredWrite = extractTaskTrace([
    mkAcpTool(12, {
      callId: 'w3',
      toolName: 'memory',
      input: {
        ToolName: 'call_mcp_tool',
        params: {
          ServerName: 'pibot-platform',
          ToolName: 'memory',
          Arguments: { action: 'remove', scope: 'bot', oldText: 'a' },
        },
      },
      output: 'ok',
    }),
  ]);
  assert.equal(deferredWrite.botWroteOwnMemory, true);

  // Cancelled/errored ACP memory write persisted with isError: true must not count as written
  const failedWrite = extractTaskTrace([
    mkAcpTool(13, {
      callId: 'w4',
      toolName: 'memory',
      input: { action: 'add', scope: 'bot', content: 'aborted fact' },
      output: '',
      isError: true,
    }),
  ]);
  assert.equal(failedWrite.botWroteOwnMemory, false);
});

test('ACP: work-order distillation reads app.acp-tool entries and skips when bot already wrote memory', async () => {
  const acpBot = platform.store.createBot({ name: 'AcpDistillBot', acpAgentId: 'fake-acp-distill' });
  const acpDm = String((await platform.ensureDmThread(acpBot.id)).id);
  const beforeDistillCalls = distillRequests.length;

  const owner = Number(
    await platform.harnessInstance.commit(
      async (tx) =>
        tx.createTask(Hanging, { tag: 'acp-distill-owner' }, {
          ownership: { kind: 'conversation' },
          conversationId: conversationIdOf(acpDm),
          background: true,
        }),
      ctx,
    ),
  );
  liveOwners.push(owner);

  // 1) Task with substantive app.acp-tool + app.acp-reply -> distilled and applied.
  const workerConv1 = await platform.createTaskWorkerConversation({
    botId: acpBot.id,
    boardTaskId: 'tacp-distill-1',
    title: 'ACP 构建排查',
    depth: 1,
    runtimeTaskId: owner as never,
    fresh: true,
  });
  await platform.harnessInstance.commit(async (tx) => {
    await tx.appendEntry(conversationIdOf(workerConv1.conversationId), {
      kind: 'app.acp-tool',
      data: {
        callId: 'acp-c1',
        toolName: 'bash',
        title: 'Run build check',
        input: { command: 'npm run check:web' },
        output: 'build ok: web dist generated',
        at: Date.now(),
      },
    } as never);
    await tx.appendEntry(conversationIdOf(workerConv1.conversationId), {
      kind: 'app.acp-reply',
      data: {
        text: 'ACP 排查完成：构建需要先执行 npm run check:web。',
        agentId: 'fake-acp-distill',
        at: Date.now(),
      },
    } as never);
  }, ctx);

  distillQueue.push(
    JSON.stringify({
      action: 'add',
      content: 'ACP 构建排查结论：前端校验需执行 npm run check:web。',
    }),
  );

  const now = Date.now();
  platform.db.upsertTask({
    id: 'tacp-distill-1',
    title: 'ACP 构建排查',
    spec: '运行前端校验',
    priority: 'normal',
    status: 'completed',
    fromBotId: pm.id,
    fromConversationId: pmDm,
    toBotId: acpBot.id,
    conversationId: acpDm,
    taskConversationId: workerConv1.conversationId,
    runtimeTaskId: String(owner),
    depth: 1,
    progress: '已完成',
    result: '前端校验需执行 npm run check:web。',
    error: '',
    createdAt: now,
    updatedAt: now,
    completedAt: now,
  });

  await platform.scheduleTaskMemoryDistill('tacp-distill-1');
  const state1 = JSON.parse(await waitForDistillState('tacp-distill-1')) as { status: string; action?: string };
  assert.equal(state1.status, 'applied');
  assert.equal(state1.action, 'add');
  assert.equal(distillRequests.length, beforeDistillCalls + 1);
  const reviewPrompt = textOfPayloadContent(distillRequests[beforeDistillCalls]!.messages?.[1]?.content);
  assert.ok(reviewPrompt.includes('npm run check:web'), 'distill prompt should include formatted ACP bash step');
  assert.equal(platform.memory.read('bot', acpBot).entries.length, 1);

  // 2) Task where ACP bot already wrote memory(add) via wrapped call_mcp_tool -> skipped, 0 extra calls.
  const workerConv2 = await platform.createTaskWorkerConversation({
    botId: acpBot.id,
    boardTaskId: 'tacp-distill-2',
    title: 'ACP 自记经验',
    depth: 1,
    runtimeTaskId: owner as never,
    fresh: true,
  });
  await platform.harnessInstance.commit(async (tx) => {
    await tx.appendEntry(conversationIdOf(workerConv2.conversationId), {
      kind: 'app.acp-tool',
      data: {
        callId: 'acp-c2',
        toolName: 'bash',
        input: { CommandLine: 'ls -la' },
        output: 'ok',
        at: Date.now(),
      },
    } as never);
    await tx.appendEntry(conversationIdOf(workerConv2.conversationId), {
      kind: 'app.acp-tool',
      data: {
        callId: 'acp-c3',
        toolName: 'memory',
        input: {
          ServerName: 'pibot-platform',
          ToolName: 'memory',
          Arguments: { action: 'add', scope: 'bot', content: 'ACP 已自行记录' },
        },
        output: '已添加',
        at: Date.now(),
      },
    } as never);
  }, ctx);

  platform.db.upsertTask({
    id: 'tacp-distill-2',
    title: 'ACP 自记经验',
    spec: '自己沉淀经验',
    priority: 'normal',
    status: 'completed',
    fromBotId: pm.id,
    fromConversationId: pmDm,
    toBotId: acpBot.id,
    conversationId: acpDm,
    taskConversationId: workerConv2.conversationId,
    runtimeTaskId: String(owner),
    depth: 1,
    progress: '已完成',
    result: '已自行写入记忆。',
    error: '',
    createdAt: now,
    updatedAt: now,
    completedAt: now,
  });

  await platform.scheduleTaskMemoryDistill('tacp-distill-2');
  const state2 = JSON.parse(await waitForDistillState('tacp-distill-2')) as { status: string; reason?: string };
  assert.equal(state2.status, 'skipped');
  assert.equal(state2.reason, 'already_written_by_bot');
  assert.equal(distillRequests.length, beforeDistillCalls + 1);
});

test('ACP: resetting an ACP dm distills app.chat and app.acp-reply (excluding error replies)', async () => {
  const { journalFile } = await import('../src/memory/journal.js');
  const acpDmBot = platform.store.createBot({ name: 'AcpDmDistillBot', acpAgentId: 'fake-acp-dm' });
  const acpDm = String((await platform.ensureDmThread(acpDmBot.id)).id);

  await platform.harnessInstance.commit(async (tx) => {
    await tx.appendEntry(conversationIdOf(acpDm), {
      kind: 'app.chat',
      data: { author: 'user', text: '记住：ACP 汇报统一用项目符号。', at: Date.now() },
    } as never);
    await tx.appendEntry(conversationIdOf(acpDm), {
      kind: 'app.acp-reply',
      data: { text: '收到，后续统一使用项目符号。', agentId: 'fake-acp-dm', at: Date.now() },
    } as never);
    await tx.appendEntry(conversationIdOf(acpDm), {
      kind: 'app.acp-reply',
      data: { text: '不应出现的报错文本', error: 'timeout', agentId: 'fake-acp-dm', at: Date.now() },
    } as never);
  }, ctx);

  const beforeCalls = dmDistillRequests.length;
  dmDistillQueue.push(
    JSON.stringify({
      journal: '用户要求 ACP 汇报使用项目符号。',
      profile: { action: 'add', content: 'ACP 汇报统一用项目符号。' },
    }),
  );

  const journalPath = journalFile(acpDmBot.id);
  await platform.resetThread(acpDm);
  await waitFor('acp dm journal line', () => fs.existsSync(journalPath));
  await waitFor('acp dm pinned entry', () => platform.memory.read('bot', acpDmBot).entries.length === 1);

  assert.equal(dmDistillRequests.length, beforeCalls + 1);
  const sentPrompt = textOfPayloadContent(dmDistillRequests[beforeCalls]!.messages?.[1]?.content);
  assert.ok(sentPrompt.includes('记住：ACP 汇报统一用项目符号。'));
  assert.ok(sentPrompt.includes('收到，后续统一使用项目符号。'));
  assert.equal(sentPrompt.includes('不应出现的报错文本'), false, 'error app.acp-reply must be excluded');

  const journalText = fs.readFileSync(journalPath, 'utf-8');
  assert.match(journalText, /用户要求 ACP 汇报使用项目符号。 <!-- m:.* src:dm -->/);

  const { entryMeta, splitEntries } = await import('../src/memory/store.js');
  const [entry] = splitEntries(platform.memory.read('bot', acpDmBot).text);
  assert.equal(entryMeta(entry!)?.pin, true);
  assert.equal(entryMeta(entry!)?.src, 'dm');

  // Reset again immediately with no new user messages -> no second review call.
  await platform.resetThread(acpDm);
  await sleep(150);
  assert.equal(dmDistillRequests.length, beforeCalls + 1);
  assert.equal(fs.readFileSync(journalPath, 'utf-8'), journalText);
});
