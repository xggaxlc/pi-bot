/**
 * D249：工单 / 分身终态回执取消 60s 合批延迟，完成即直投；保留送达账本（`delivery-ledger`）与回执巡检（`ReceiptSweep`）。
 *
 * | # | 场景 | 期望 |
 * |---|---|---|
 * | 1 | 账本单测：assignment / subagent terminal | 先写 `receipt_id` 再立即交付；已落盘时盖 `delivered_at` |
 * | 2 | 账本单测：ticketOf 返回 undefined（缺来源 / 父工单终态） | `meta.receipt` 置为 `waived`，不留脏 `required` |
 * | 3 | 账本单测：ReceiptSweep 重交 assignment | 以 `report:<id>:re` 重交 |
 * | 4 | 真 Platform：单个分身完成 | 不调用 `flushReceiptBatches`，立即收到 `subagent-done`，`receipt_id` 与 `delivered_at` 落库 |
 * | 5 | 真 Platform：并发两个分身同时完成 | 各自立即收到 `subagent-done`，零 `work-batch` / `report-batch:` 合批 |
 * | 6 | 真 Platform：工单完成 | 不调用 `flushReceiptBatches`，立即收到 `report:<id>`，`receipt_id` 与 `delivered_at` 落库 |
 * | 7 | 真 Platform：父工单已终态下的分身完成 | `meta.receipt = 'waived'`，不向已终态工单会话投递回执 |
 * | 8 | 真 Platform：升级前遗留 `receipt='required'` 且无 `receipt_id` 行 | `flushReceiptBatches()` 无需 60s 等待立即清仓补投 |
 * | 9 | 真 Platform：巡检重交分身时父工单已终态 | `sweepReceiptsOnce()` 将其置为 `waived` 并停止重投 |
 * | 10 | 真 Platform：父 DM 忙碌时分身直投 | 真回执入队，同 taskId 匿名旧副本 settle 成 superseded |
 * | 11 | 真 Platform：运行期孤儿行兜底 | 无需重启或手动 flush，由 60s 周期兜底时钟自动交付 |
 * | 12 | 真 Platform：端到端只投一次计数 | 同一分身在多次重试/重入下严格只投递 1 次（计数 = 1） |
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-imm-receipt-home-'));
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-imm-receipt-data-'));
const modelsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-imm-receipt-models-'));
process.env.HOME = home;
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';
process.env.PI_BATCH_FLUSH_FIRST_DELAY_MS = '50';
process.env.PI_BATCH_FLUSH_INTERVAL_MS = '50';

const held = new Map<string, http.ServerResponse>();

function sendSseReply(res: http.ServerResponse, reply: string): void {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const chunk = {
    id: `chunk-${Date.now()}`,
    object: 'chat.completion.chunk',
    created: 0,
    model: 'fake-1',
    choices: [{ index: 0, delta: { role: 'assistant', content: reply }, finish_reason: null }],
  };
  res.write(`data: ${JSON.stringify(chunk)}\n\n`);
  res.write(`data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
}

const provider = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (chunk: Buffer) => chunks.push(chunk));
  req.on('end', () => {
    const body = Buffer.concat(chunks).toString('utf8');
    const holdMatch = /HOLD:([a-zA-Z0-9_-]+)/.exec(body);
    if (holdMatch && !body.includes('IMM-PARENT-ACK')) {
      const key = holdMatch[1]!;
      held.set(key, res);
      res.on('close', () => held.delete(key));
      return;
    }
    const tagMatch = /TAG:([a-zA-Z0-9_-]+)/.exec(body);
    const reply = tagMatch ? `IMM-DONE-${tagMatch[1]}` : 'IMM-PARENT-ACK 收到回执。';
    sendSseReply(res, reply);
  });
});

await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve));
const port = (provider.address() as { port: number }).port;
const modelsFile = path.join(modelsDir, 'models.json');
fs.writeFileSync(
  modelsFile,
  JSON.stringify({
    providers: {
      fake: {
        name: 'Fake',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        api: 'openai-completions',
        apiKey: 'fake-key-local',
        models: [{ id: 'fake-1', name: 'Fake', contextWindow: 100000, maxTokens: 1024 }],
      },
    },
  }),
);
process.env.PI_MODELS_PATH = modelsFile;

const { platform } = await import('../src/server.js');
const { createWorkItemsSchema } = await import('../src/runtime/work-items-write.js');
const { createWorkItemEventsSchema } = await import('../src/runtime/work-status.js');
const { createReceiptSweep } = await import('../src/runtime/delivery-sweep.js');
const {
  createDeliveryLedger,
  createReceiptRecordLookup,
  readReceiptState,
  receiptForMerge,
  receiptStateOf,
} = await import('../src/runtime/delivery-ledger.js');
const { reportRequestId, subagentReportRequestId } = await import('../src/runtime/work-ids.js');
type WorkDelivery = import('../src/runtime/work-task.js').WorkDelivery;

const ctx = BACKGROUND_CONTEXT;
const fakeModel = { provider: 'fake', modelId: 'fake-1' };

let botSeq = 0;
async function newBot(): Promise<{ id: string; dm: string }> {
  botSeq += 1;
  const bot = platform.store.createBot({ name: `ImmBot${botSeq}`, model: fakeModel });
  const dm = String((await platform.ensureDmThread(bot.id)).id);
  return { id: bot.id, dm };
}

async function waitFor(predicate: () => boolean | Promise<boolean>, what: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

let unitSeq = 0;
function freshUnitDb(): DatabaseSync {
  unitSeq += 1;
  const db = new DatabaseSync(path.join(data, `imm-unit-${unitSeq}.db`));
  createWorkItemsSchema(db);
  createWorkItemEventsSchema(db);
  return db;
}

after(async () => {
  for (const res of held.values()) res.destroy();
  held.clear();
  await platform.stop();
  provider.close();
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(data, { recursive: true, force: true });
  fs.rmSync(modelsDir, { recursive: true, force: true });
});

// ------------------------------------------------------------------ 1-3: 账本直投单元不变量

test('1. ledger.ports.terminal 先记下 receipt_id 再立即交付并盖 delivered_at（assignment / subagent）', async () => {
  const db = freshUnitDb();
  const T0 = 1_700_000_000_000;
  for (const [id, kind] of [
    ['wo-u1', 'assignment'],
    ['sa-u1', 'subagent'],
  ] as const) {
    db.prepare(
      `INSERT INTO work_items (id, kind, owner_bot_id, executor_bot_id, origin_conversation_id, status, title, created_at, updated_at)
       VALUES (?, ?, 'b1', 'b1', '101', 'running', ?, ?, ?)`,
    ).run(id, kind, id, T0, T0);
  }

  const seenDuringShape: { workId: string; receiptId?: string }[] = [];
  const ledger = createDeliveryLedger({
    db,
    now: () => T0 + 10_000,
    shape: {
      terminal: async (delivery) => {
        seenDuringShape.push({
          workId: delivery.workId,
          receiptId: readReceiptState(db, delivery.workId)?.receiptId,
        });
      },
      cancel: async () => undefined,
      routine: async () => undefined,
    },
    receiptOf: (change, kind) => receiptForMerge(change, kind, () => true),
    ticketOf: async (delivery) => ({
      requestId:
        delivery.kind === 'assignment' ? reportRequestId(delivery.workId, 0) : subagentReportRequestId(delivery.workId),
      conversationId: '101',
    }),
    record: async ({ requestId }) => ({ type: 'input', status: 'done', entry: 12, requestId } as never),
    recordById: async () => undefined,
    resubmit: async () => undefined,
    exhaust: async () => undefined,
  });

  const woDelivery: WorkDelivery = {
    workId: 'wo-u1',
    kind: 'assignment',
    botId: 'b1',
    title: 'wo-u1',
    status: 'completed',
    result: 'done',
    error: '',
    workerConversationId: '201',
    originConversationId: '101',
  };
  const saDelivery: WorkDelivery = {
    workId: 'sa-u1',
    kind: 'subagent',
    botId: 'b1',
    title: 'sa-u1',
    status: 'completed',
    result: 'done',
    error: '',
    workerConversationId: '202',
    parentConversationId: '101',
  };

  assert.equal(ledger.apply({ workId: 'wo-u1', from: 'running', to: 'completed', now: T0 + 1_000 }).applied, true);
  assert.equal(ledger.apply({ workId: 'sa-u1', from: 'running', to: 'completed', now: T0 + 1_000 }).applied, true);

  await ledger.ports.terminal(woDelivery);
  await ledger.ports.terminal(saDelivery);

  assert.deepEqual(seenDuringShape, [
    { workId: 'wo-u1', receiptId: 'report:wo-u1' },
    { workId: 'sa-u1', receiptId: 'subagent-report:sa-u1' },
  ]);

  const woRow = db.prepare('SELECT delivered_at, meta FROM work_items WHERE id = ?').get('wo-u1') as {
    delivered_at: number | null;
    meta: string;
  };
  const saRow = db.prepare('SELECT delivered_at, meta FROM work_items WHERE id = ?').get('sa-u1') as {
    delivered_at: number | null;
    meta: string;
  };
  assert.equal(woRow.delivered_at, T0 + 10_000);
  assert.equal(saRow.delivered_at, T0 + 10_000);
  assert.equal(receiptStateOf(woRow.meta).receiptId, 'report:wo-u1');
  assert.equal(receiptStateOf(saRow.meta).receiptId, 'subagent-report:sa-u1');
});

test('2. ticketOf 返回 undefined 时将 receipt 标为 waived，不留悬挂 required', async () => {
  const db = freshUnitDb();
  const T0 = 1_700_000_000_000;
  db.prepare(
    `INSERT INTO work_items (id, kind, owner_bot_id, executor_bot_id, origin_conversation_id, status, title, created_at, updated_at)
     VALUES ('sa-waive', 'subagent', 'b1', 'b1', '101', 'running', 'sa-waive', ?, ?)`,
  ).run(T0, T0);

  let shapeCalled = 0;
  const ledger = createDeliveryLedger({
    db,
    now: () => T0 + 5_000,
    shape: {
      terminal: async () => {
        shapeCalled += 1;
      },
      cancel: async () => undefined,
      routine: async () => undefined,
    },
    receiptOf: (change, kind) => receiptForMerge(change, kind, () => true),
    ticketOf: async () => undefined,
    record: async () => undefined,
    recordById: async () => undefined,
    resubmit: async () => undefined,
    exhaust: async () => undefined,
  });

  ledger.apply({ workId: 'sa-waive', from: 'running', to: 'completed', now: T0 + 1_000 });
  await ledger.ports.terminal({
    workId: 'sa-waive',
    kind: 'subagent',
    botId: 'b1',
    title: 'sa-waive',
    status: 'completed',
    result: 'done',
    error: '',
    workerConversationId: '202',
    parentConversationId: '101',
  });

  assert.equal(shapeCalled, 1);
  const state = readReceiptState(db, 'sa-waive');
  assert.equal(state?.receipt, 'waived');
  assert.equal(state?.receiptId, undefined);
  assert.deepEqual(await ledger.sweep.pending(), []);
});

test('3. 直投阶段提交缺失（原 id）或死亡（:re）时 ReceiptSweep 分别按原 id 与 :re 重交', async () => {
  const db = freshUnitDb();
  const T0 = 1_700_000_000_000;
  for (const id of ['wo-sweep-missing', 'wo-sweep-dead']) {
    db.prepare(
      `INSERT INTO work_items (id, kind, owner_bot_id, executor_bot_id, origin_conversation_id, status, title, created_at, updated_at)
       VALUES (?, 'assignment', 'b1', 'b1', '101', 'running', ?, ?, ?)`,
    ).run(id, id, T0, T0);
  }

  const resubmitted: { workId: string; requestId: string }[] = [];
  const ledger = createDeliveryLedger({
    db,
    now: () => T0 + 90_000,
    shape: {
      terminal: async () => {
        // 模拟第一次直接投递中断或死在队列里
      },
      cancel: async () => undefined,
      routine: async () => undefined,
    },
    receiptOf: (change, kind) => receiptForMerge(change, kind, () => true),
    ticketOf: async (delivery) => ({ requestId: reportRequestId(delivery.workId, 0), conversationId: '101' }),
    record: async () => undefined,
    recordById: createReceiptRecordLookup({
      conversationFor: async () => '101',
      submission: async (_cid, requestId) =>
        requestId === 'report:wo-sweep-dead'
          ? ({ type: 'input', status: 'unanswered', reason: 'aborted' } as never)
          : undefined,
    }),
    resubmit: async (input) => {
      resubmitted.push(input);
    },
    exhaust: async () => undefined,
  });

  for (const id of ['wo-sweep-missing', 'wo-sweep-dead']) {
    ledger.apply({ workId: id, from: 'running', to: 'completed', now: T0 + 1_000 });
    await ledger.ports.terminal({
      workId: id,
      kind: 'assignment',
      botId: 'b1',
      title: id,
      status: 'completed',
      result: 'done',
      error: '',
      workerConversationId: '201',
      originConversationId: '101',
    });
  }

  assert.equal(readReceiptState(db, 'wo-sweep-missing')?.receiptId, 'report:wo-sweep-missing');
  assert.equal(readReceiptState(db, 'wo-sweep-dead')?.receiptId, 'report:wo-sweep-dead');

  const sweep = createReceiptSweep({
    ...ledger.sweep,
    now: () => T0 + 90_000,
    setTimer: () => 0,
    clearTimer: () => undefined,
  });
  await sweep.scanOnce();
  resubmitted.sort((a, b) => a.workId.localeCompare(b.workId));
  assert.deepEqual(resubmitted, [
    { workId: 'wo-sweep-dead', requestId: 'report:wo-sweep-dead:re' },
    { workId: 'wo-sweep-missing', requestId: 'report:wo-sweep-missing' },
  ]);
});

// ------------------------------------------------------------------ 4-9: 真 Platform 立即直投验证

test('4. 真 Platform：单个分身完成后立即收到 subagent-done，不等 60s 也不调用 flushReceiptBatches', async () => {
  const bot = await newBot();
  const spawned = await platform.work.spawnSubagent({
    conversationId: bot.dm,
    spec: 'TAG:SA1 立刻交回执',
    title: '直投分身-1',
  });
  assert.equal(spawned.ok, true, spawned.message);
  const runId = spawned.runId!;

  await waitFor(
    async () =>
      (await platform.transcript(bot.dm)).some(
        (entry) => entry.notice === 'subagent-done' && entry.taskId === runId && entry.text.includes('IMM-DONE-SA1'),
      ),
    'immediate subagent-done receipt in parent DM',
  );

  const row = platform.db.db
    .prepare('SELECT status, progress, delivered_at, meta FROM work_items WHERE id = ?')
    .get(runId) as { status: string; progress: string; delivered_at: number | null; meta: string };
  assert.equal(row.status, 'completed');
  assert.equal(row.progress, '已完成');
  const state = receiptStateOf(row.meta);
  assert.equal(state.receipt, 'required');
  assert.equal(state.receiptId, `subagent-report:${runId}`);
  assert.ok(typeof row.delivered_at === 'number' && row.delivered_at > 0, '回执进入转录后即盖 delivered_at');
});

test('5. 真 Platform：并发两个分身各自立即投递 subagent-done，零 work-batch 合批', async () => {
  const bot = await newBot();
  const [a, b] = await Promise.all([
    platform.work.spawnSubagent({ conversationId: bot.dm, spec: 'TAG:CONC_A 并行甲', title: '并行甲' }),
    platform.work.spawnSubagent({ conversationId: bot.dm, spec: 'TAG:CONC_B 并行乙', title: '并行乙' }),
  ]);
  assert.equal(a.ok, true, a.message);
  assert.equal(b.ok, true, b.message);

  await waitFor(async () => {
    const entries = await platform.transcript(bot.dm);
    const hasA = entries.some((entry) => entry.notice === 'subagent-done' && entry.taskId === a.runId);
    const hasB = entries.some((entry) => entry.notice === 'subagent-done' && entry.taskId === b.runId);
    return hasA && hasB;
  }, 'both concurrent subagents deliver separate receipts immediately');

  const entries = await platform.transcript(bot.dm);
  assert.equal(
    entries.some((entry) => entry.notice === 'work-batch' || entry.text.includes('[本窗口')),
    false,
    '不再合成 work-batch 批量回执',
  );
  for (const runId of [a.runId!, b.runId!]) {
    const row = platform.db.db.prepare('SELECT meta FROM work_items WHERE id = ?').get(runId) as { meta: string };
    assert.equal(receiptStateOf(row.meta).receiptId, `subagent-report:${runId}`);
  }
});

test('6. 真 Platform：工单完成后立即交付到派单方 DM，不调用 flushReceiptBatches', async () => {
  const pm = await newBot();
  const worker = await newBot();
  const assigned = await platform.assignTask({
    fromConversationId: pm.dm,
    toBotId: worker.id,
    title: '直投工单',
    spec: 'TAG:WO1 立刻交工单回执',
  });
  assert.equal(assigned.ok, true, assigned.message);
  const taskId = assigned.task!.id;

  await waitFor(
    async () => (await platform.transcript(pm.dm)).some((entry) => entry.taskId === taskId && entry.text.includes('IMM-DONE-WO1')),
    'immediate assignment receipt in delegator DM',
  );

  const row = platform.db.db
    .prepare('SELECT status, delivered_at, meta FROM work_items WHERE id = ?')
    .get(taskId) as { status: string; delivered_at: number | null; meta: string };
  assert.equal(row.status, 'completed');
  const state = receiptStateOf(row.meta);
  assert.equal(state.receipt, 'required');
  assert.equal(state.receiptId, `report:${taskId}`);
  assert.ok(typeof row.delivered_at === 'number' && row.delivered_at > 0);
});

test('7. 真 Platform：父工单已终态下的分身完成后立即标为 waived，不向工单会话投回执', async () => {
  const pm = await newBot();
  const worker = await newBot();
  const assigned = await platform.assignTask({
    fromConversationId: pm.dm,
    toBotId: worker.id,
    title: '先结工单',
    spec: 'TAG:WO_DONE 先结束',
  });
  assert.equal(assigned.ok, true, assigned.message);
  const taskId = assigned.task!.id;

  await waitFor(() => platform.db.getTask(taskId)?.status === 'completed', 'parent work order completed');
  const woSession = String(platform.db.getTask(taskId)!.taskConversationId);

  const spawned = await platform.work.spawnSubagent({
    conversationId: woSession,
    spec: 'HOLD:term_parent TAG:TERM_SA',
    title: '晚于父工单完成的分身',
  });
  assert.equal(spawned.ok, true, spawned.message);
  const runId = spawned.runId!;

  await waitFor(() => held.has('term_parent'), 'subagent running');
  sendSseReply(held.get('term_parent')!, 'IMM-TERM-SA-ANSWER');
  held.delete('term_parent');

  await waitFor(
    () => {
      const row = platform.db.getSubagent(runId);
      return row?.status === 'completed' && row.progress === '已完成';
    },
    'subagent settled after terminal parent work order',
  );

  const raw = platform.db.db.prepare('SELECT meta FROM work_items WHERE id = ?').get(runId) as { meta: string };
  const state = receiptStateOf(raw.meta);
  assert.equal(state.receipt, 'waived');
  assert.equal(state.receiptId, undefined);
  const woEntries = await platform.transcript(woSession);
  assert.equal(
    woEntries.some((entry) => entry.notice === 'subagent-done' && entry.taskId === runId),
    false,
    '父工单已终态，不投 subagent-done 到工单会话',
  );
});

test('8. 升级前遗留行（receipt=required 且无 receipt_id）：flushReceiptBatches() 默认无等待立即清仓', async () => {
  const bot = await newBot();
  const now = Date.now();
  const legacyId = 'sa-legacy-unclaimed';
  platform.db.db
    .prepare(
      `INSERT INTO work_items (
         id, kind, owner_bot_id, executor_bot_id, origin_conversation_id,
         status, title, result, error, turns, resume_round,
         created_at, updated_at, completed_at, delivered_at, meta
       ) VALUES (?, 'subagent', ?, ?, ?, 'completed', '遗留分身', '升级前未出桶的结论', '', 1, 0, ?, ?, ?, NULL, ?)`,
    )
    .run(legacyId, bot.id, bot.id, bot.dm, now, now, now, JSON.stringify({ receipt: 'required' }));

  // 即使 completed_at === now（刚发生、未满 60s），无参 flushReceiptBatches()（以及启动清仓）也立即交付
  await platform.flushReceiptBatches();

  const row = platform.db.db.prepare('SELECT delivered_at, meta FROM work_items WHERE id = ?').get(legacyId) as {
    delivered_at: number | null;
    meta: string;
  };
  assert.equal(receiptStateOf(row.meta).receiptId, `subagent-report:${legacyId}`);
  // 即便立即清仓，delivered_at 也是真实时间戳（不会被 MAX_SAFE_INTEGER 污染）
  assert.ok(row.delivered_at === null || row.delivered_at < now + 60_000);

  await waitFor(
    async () =>
      (await platform.transcript(bot.dm)).some(
        (entry) => entry.taskId === legacyId && entry.text.includes('升级前未出桶的结论'),
      ),
    'legacy unclaimed row drained immediately without waiting 60s',
  );
});

test('9. 巡检重交时若分身的父工单已变为终态：sweepReceiptsOnce() 将其标为 waived', async () => {
  const pm = await newBot();
  const worker = await newBot();
  const assigned = await platform.assignTask({
    fromConversationId: pm.dm,
    toBotId: worker.id,
    title: '巡检前结工单',
    spec: 'TAG:WO_SWEEP 先结',
  });
  assert.equal(assigned.ok, true, assigned.message);
  const taskId = assigned.task!.id;
  await waitFor(() => platform.db.getTask(taskId)?.status === 'completed', 'work order completed');
  const woSession = String(platform.db.getTask(taskId)!.taskConversationId);

  const old = Date.now() - 120_000;
  const runId = 'sa-sweep-waive';
  platform.db.db
    .prepare(
      `INSERT INTO work_items (
         id, kind, owner_bot_id, executor_bot_id, origin_conversation_id,
         status, title, result, error, turns, resume_round,
         created_at, updated_at, completed_at, delivered_at, meta
       ) VALUES (?, 'subagent', ?, ?, ?, 'completed', '迟到重交分身', '结果', '', 1, 0, ?, ?, ?, NULL, ?)`,
    )
    .run(
      runId,
      worker.id,
      worker.id,
      woSession,
      old,
      old,
      old,
      JSON.stringify({ receipt: 'required', receipt_id: `subagent-report:${runId}` }),
    );

  await platform.sweepReceiptsOnce();

  const row = platform.db.db.prepare('SELECT meta FROM work_items WHERE id = ?').get(runId) as { meta: string };
  assert.equal(receiptStateOf(row.meta).receipt, 'waived');
});

test('10. 父 DM 忙碌时分身完成直投：真回执入队，同 taskId 匿名旧副本立即被 settle 成 superseded', async () => {
  const bot = await newBot();
  const dmId = Number(bot.dm);
  const { LiveDoc } = await import('@earendil-works/pi-durable');

  const spawned = await platform.work.spawnSubagent({
    conversationId: bot.dm,
    spec: 'HOLD:queue_busy TAG:Q_BUSY',
    title: '忙碌直投分身',
  });
  assert.equal(spawned.ok, true, spawned.message);
  const runId = spawned.runId!;

  await waitFor(() => held.has('queue_busy'), 'subagent running');

  // 模拟父 DM 正在跑另一轮，且队列里已经有一条同 taskId 的匿名旧副本
  await platform.harnessInstance.commit(async (tx) => {
    const live = await tx.doc(LiveDoc, dmId);
    (live as never as { run?: unknown }).run = { taskId: 888_888, inputs: [], turns: 0 };
  }, ctx);

  const conversation = await platform.harnessInstance.conversation(dmId, ctx);
  const stale = await conversation!.submit(
    {
      type: 'input',
      content: [{ type: 'text', text: `[分身 #${runId} 完成] 旧副本` }],
      whenBusy: 'followUp',
      entry: {
        kind: 'app.bot-message',
        data: { taskId: runId, direction: 'reply', notice: 'subagent-done', from: bot.id, to: bot.id, at: Date.now() },
      } as never,
    },
    ctx,
  );
  const staleId = Number(stale.id);

  // 放行分身响应：直投入口 immediately 提交真回执并清掉旧副本，无需调用 flushReceiptBatches
  sendSseReply(held.get('queue_busy')!, 'IMM-Q-BUSY-DONE');
  held.delete('queue_busy');

  await waitFor(() => platform.db.getSubagent(runId)?.progress === '已完成', 'subagent finished direct delivery');

  const live = await platform.liveState(bot.dm);
  assert.equal(
    live.queue.some((item) => item.text.includes('旧副本')),
    false,
    '旧副本从队列消失',
  );
  assert.ok(
    live.queue.some((item) => item.text.includes('IMM-Q-BUSY-DONE')),
    '真回执已立即进入父会话队列',
  );

  const staleHandle = await platform.harnessInstance.submission(staleId, ctx);
  const staleStatus = (await staleHandle?.status(ctx)) as { status?: string; reason?: string } | undefined;
  assert.equal(staleStatus?.status, 'unanswered');
  assert.equal(staleStatus?.reason, 'superseded');

  // 清理测试夹具（清掉虚假 run 与残留排队项）
  await platform.harnessInstance.commit(async (tx) => {
    const liveDoc = await tx.doc(LiveDoc, dmId);
    delete (liveDoc as never as { run?: unknown }).run;
  }, ctx);
  const inspection = await platform.harnessInstance.inspect(ctx);
  for (const sub of inspection.submissions) {
    if (sub.conversationId === dmId && sub.status === 'queued') {
      await platform.harnessInstance.abortSubmission(sub.id, ctx, dmId);
    }
  }
});

test('11. 运行期兜底：receipt=required 且无 receipt_id 的孤儿行在无需重启或手动 flush 下由周期兜底时钟自动交付', async () => {
  const bot = await newBot();
  const now = Date.now();
  const orphanId = 'sa-runtime-orphan';
  platform.db.db
    .prepare(
      `INSERT INTO work_items (
         id, kind, owner_bot_id, executor_bot_id, origin_conversation_id,
         status, title, result, error, turns, resume_round,
         created_at, updated_at, completed_at, delivered_at, meta
       ) VALUES (?, 'subagent', ?, ?, ?, 'completed', '孤儿分身', '运行期异常中断留下的孤儿回执', '', 1, 0, ?, ?, ?, NULL, ?)`,
    )
    .run(orphanId, bot.id, bot.id, bot.dm, now, now, now, JSON.stringify({ receipt: 'required' }));

  // 不调用 platform.flushReceiptBatches()，也不重启进程，等待兜底周期自动投递（超时 2 秒）
  await waitFor(
    async () =>
      (await platform.transcript(bot.dm)).some(
        (entry) => entry.taskId === orphanId && entry.text.includes('运行期异常中断留下的孤儿回执'),
      ),
    'runtime orphan row delivered by background sweep clock without manual flush',
    2_000,
  );

  const row = platform.db.db.prepare('SELECT delivered_at, meta FROM work_items WHERE id = ?').get(orphanId) as {
    delivered_at: number | null;
    meta: string;
  };
  assert.equal(receiptStateOf(row.meta).receiptId, `subagent-report:${orphanId}`);
  assert.ok(row.delivered_at !== null && row.delivered_at > 0);
});

test('12. 端到端计数：同一分身回执在多次投递/重试推进下严格只投一次（计数 = 1）', async () => {
  const bot = await newBot();
  const spawned = await platform.work.spawnSubagent({
    conversationId: bot.dm,
    spec: 'TAG:EXACTLY_ONCE 只投一次验证',
    title: '只投一次分身',
  });
  assert.equal(spawned.ok, true, spawned.message);
  const runId = spawned.runId!;

  await waitFor(
    async () =>
      (await platform.transcript(bot.dm)).some(
        (entry) => entry.notice === 'subagent-done' && entry.taskId === runId,
      ),
    'receipt arrived in parent DM',
  );

  // 模拟同一任务再次触发终态直投交付（例如重试、重入或并发重复交付）
  const delivery = {
    workId: runId,
    kind: 'subagent' as const,
    botId: bot.id,
    parentConversationId: bot.dm,
    workerConversationId: bot.dm,
    status: 'completed',
    title: '只投一次分身',
    result: 'TAG:EXACTLY_ONCE 重试交付',
    error: '',
  };
  const workRuntime = (platform as unknown as { workRuntime: { deliverTerminalWork(d: unknown, l: unknown): Promise<void>; ledger: unknown } }).workRuntime;
  await workRuntime.deliverTerminalWork(delivery, workRuntime.ledger);

  // 校验去重键防御：父会话中绝不产生第二条排队副本，转录与队列中的回执总数严格为 1
  const live = await platform.liveState(bot.dm);
  const queuedDuplicates = live.queue.filter((item) => item.text.includes(runId));
  assert.equal(queuedDuplicates.length, 0, `去重键生效：重复交付不得进入排队队列，实际排队 ${queuedDuplicates.length} 条`);

  const entries = await platform.transcript(bot.dm);
  const receiptEntries = entries.filter(
    (entry) => entry.taskId === runId && (entry.notice === 'subagent-done' || entry.text.includes('IMM-DONE-EXACTLY_ONCE')),
  );
  assert.equal(receiptEntries.length, 1, `回执必须严格只投递 1 次，实际收到 ${receiptEntries.length} 条`);
});
