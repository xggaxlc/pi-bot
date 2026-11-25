/**
 * D249 / D258：工单 / 分身终态回执取消 60s 合批延迟，完成即通过单写者 Outbox 直投 + 巡检兜底。
 *
 * | # | 场景 | 期望 |
 * |---|---|---|
 * | 1 | Outbox 单测：assignment / subagent initial 派发 | 在 Outbox 内原子登记并直投；落地即盖 `delivered_at` 与 `status='delivered'` |
 * | 2 | Outbox 单测：`resolveTarget` 返回 `waive: true` | `receipts.status` 置为 `waived`，退出待巡检队列 |
 * | 3 | Outbox 单测：`ReceiptSweep` + `sweepDueOnce` 重交 | 缺失记录按原 id、已死记录按 `:re` 重交 |
 * | 4 | 真 Platform：单个分身完成 | 不调用 `flushReceiptBatches`，立即收到 `subagent-done`，Outbox `delivered` 与 `delivered_at` 落库 |
 * | 5 | 真 Platform：并发两个分身同时完成 | 各自立即收到 `subagent-done`，零 `work-batch` / `report-batch:` 合批 |
 * | 6 | 真 Platform：工单完成 | 不调用 `flushReceiptBatches`，立即收到 `report:<id>`，Outbox `delivered` 与 `delivered_at` 落库 |
 * | 7 | 真 Platform：父工单已终态下的分身完成 | Outbox 置为 `waived`，不向已终态工单会话投递回执 |
 * | 8 | 真 Platform：历史/未决 pending 行 | `flushReceiptBatches()` 无等待立即清仓补投 |
 * | 9 | 真 Platform：巡检重交分身时父工单已终态 | `sweepReceiptsOnce()` 将其置为 `waived` |
 * | 10 | 真 Platform：父 DM 忙碌时分身直投 + Stop 撤回 | 队列仅有一条回执，Stop 后原位推进 `:re`，`failure_retries` 为 0 |
 * | 11 | 真 Platform：运行期 pending 孤儿回执兜底 | 无需手动 flush，由 `PI_RECEIPT_SWEEP_*` 周期巡检时钟自动交付 |
 * | 12 | 真 Platform：端到端只投一次计数 | `deliverTerminalWork` 重放严格只投递 1 次（计数 = 1），零重复排队 |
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
process.env.PI_RECEIPT_SWEEP_FIRST_DELAY_MS = '50';
process.env.PI_RECEIPT_SWEEP_INTERVAL_MS = '50';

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
const { createEmptyLedger } = await import('./helpers/workitems-ledger.js');
const { createReceiptSweep } = await import('../src/runtime/delivery-sweep.js');
const { createDeliveryLedger, receiptForMerge } = await import('../src/runtime/delivery-ledger.js');
const { createReceiptOutbox } = await import('../src/runtime/receipt-outbox.js');
const {
  enqueueReceipt,
  getReceipt,
  getReceiptForWork,
  listAllPendingReceipts,
} = await import('../src/runtime/receipt-outbox-store.js');
const { reportRequestId, subagentReportRequestId } = await import('../src/runtime/work-ids.js');
type ReceiptRecord = import('../src/runtime/delivery-confirm.js').ReceiptRecord;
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
  createEmptyLedger(db, 1_700_000_000_000);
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

// ------------------------------------------------------------------ 1-3: Outbox 直投单元不变量

test('1. Outbox initial reconcile 登记 active_request_id 并立即提交，落地后原子盖 delivered_at（assignment / subagent）', async () => {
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

  const submitted: string[] = [];
  const ledger = createDeliveryLedger({
    db,
    receiptOf: (change, kind) => receiptForMerge(change, kind, () => true),
  });
  const outbox = createReceiptOutbox({
    db,
    now: () => T0 + 10_000,
    resolveTarget: () => ({ conversationId: '101' }),
    readRecord: async () => undefined,
    submit: async (_target, requestId) => {
      submitted.push(requestId);
      const record: ReceiptRecord = { type: 'input', status: 'done', entry: 12, submissionId: submitted.length };
      return { submissionId: submitted.length, record };
    },
    writeExhaustedNote: async () => undefined,
  });

  assert.equal(ledger.apply({ workId: 'wo-u1', from: 'running', to: 'completed', now: T0 + 1_000 }).applied, true);
  assert.equal(ledger.apply({ workId: 'sa-u1', from: 'running', to: 'completed', now: T0 + 1_000 }).applied, true);

  await outbox.reconcile(reportRequestId('wo-u1'), 'initial');
  await outbox.reconcile(subagentReportRequestId('sa-u1'), 'initial');

  assert.deepEqual(submitted, ['report:wo-u1', 'subagent-report:sa-u1']);

  const woOut = getReceiptForWork(db, 'wo-u1')!;
  const saOut = getReceiptForWork(db, 'sa-u1')!;
  assert.equal(woOut.status, 'delivered');
  assert.equal(woOut.activeRequestId, 'report:wo-u1');
  assert.equal(saOut.status, 'delivered');
  assert.equal(saOut.activeRequestId, 'subagent-report:sa-u1');

  const woRow = db.prepare('SELECT delivered_at FROM work_items WHERE id = ?').get('wo-u1') as { delivered_at: number | null };
  const saRow = db.prepare('SELECT delivered_at FROM work_items WHERE id = ?').get('sa-u1') as { delivered_at: number | null };
  assert.equal(woRow.delivered_at, T0 + 10_000);
  assert.equal(saRow.delivered_at, T0 + 10_000);
});

test('2. resolveTarget 返回 waive: true 时将 Outbox 标为 waived，不留悬挂 pending', async () => {
  const db = freshUnitDb();
  const T0 = 1_700_000_000_000;
  db.prepare(
    `INSERT INTO work_items (id, kind, owner_bot_id, executor_bot_id, origin_conversation_id, status, title, created_at, updated_at)
     VALUES ('sa-waive', 'subagent', 'b1', 'b1', '101', 'running', 'sa-waive', ?, ?)`,
  ).run(T0, T0);

  let submits = 0;
  const ledger = createDeliveryLedger({
    db,
    receiptOf: (change, kind) => receiptForMerge(change, kind, () => true),
  });
  const outbox = createReceiptOutbox({
    db,
    now: () => T0 + 5_000,
    resolveTarget: () => ({ conversationId: '101', waive: true }),
    readRecord: async () => undefined,
    submit: async () => {
      submits += 1;
      return { submissionId: 1 };
    },
    writeExhaustedNote: async () => undefined,
  });

  ledger.apply({ workId: 'sa-waive', from: 'running', to: 'completed', now: T0 + 1_000 });
  await outbox.reconcile(subagentReportRequestId('sa-waive'), 'initial');

  assert.equal(submits, 0);
  assert.equal(getReceiptForWork(db, 'sa-waive')?.status, 'waived');
  assert.deepEqual(listAllPendingReceipts(db), []);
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

  const ledger = createDeliveryLedger({
    db,
    receiptOf: (change, kind) => receiptForMerge(change, kind, () => true),
  });
  ledger.apply({ workId: 'wo-sweep-missing', from: 'running', to: 'completed', now: T0 + 1_000 });
  ledger.apply({ workId: 'wo-sweep-dead', from: 'running', to: 'completed', now: T0 + 1_000 });

  const resubmitted: Array<{ workId: string; requestId: string }> = [];
  const outbox = createReceiptOutbox({
    db,
    now: () => T0 + 90_000,
    resolveTarget: () => ({ conversationId: '101' }),
    readRecord: async (_cid, requestId) =>
      requestId === 'report:wo-sweep-dead'
        ? { type: 'input', status: 'unanswered', reason: 'aborted' }
        : undefined,
    submit: async (_target, requestId, row) => {
      resubmitted.push({ workId: row.workIds[0]!, requestId });
      return {
        submissionId: resubmitted.length,
        record: { type: 'input', status: 'queued', submissionId: resubmitted.length },
      };
    },
    writeExhaustedNote: async () => undefined,
  });

  const sweep = createReceiptSweep({
    scanOnce: () => outbox.sweepDueOnce(),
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
    .prepare('SELECT status, progress, delivered_at FROM work_items WHERE id = ?')
    .get(runId) as { status: string; progress: string; delivered_at: number | null };
  assert.equal(row.status, 'completed');
  assert.equal(row.progress, '已完成');
  assert.ok(typeof row.delivered_at === 'number' && row.delivered_at > 0);
  const out = getReceiptForWork(platform.db.db, runId)!;
  assert.equal(out.status, 'delivered');
  assert.equal(out.activeRequestId, `subagent-report:${runId}`);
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
  // 若其中一条入队时父会话正在处理上一条，等它进转录后清扫即可同步落 delivered（绝不重交）
  await platform.flushReceiptBatches();
  for (const runId of [a.runId!, b.runId!]) {
    const out = getReceiptForWork(platform.db.db, runId)!;
    assert.equal(out.activeRequestId, `subagent-report:${runId}`);
    assert.equal(out.status, 'delivered');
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
    .prepare('SELECT status, delivered_at FROM work_items WHERE id = ?')
    .get(taskId) as { status: string; delivered_at: number | null };
  assert.equal(row.status, 'completed');
  assert.ok(typeof row.delivered_at === 'number' && row.delivered_at > 0);
  const out = getReceiptForWork(platform.db.db, taskId)!;
  assert.equal(out.status, 'delivered');
  assert.equal(out.activeRequestId, `report:${taskId}`);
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

  assert.equal(getReceiptForWork(platform.db.db, runId)?.status, 'waived');
  const woEntries = await platform.transcript(woSession);
  assert.equal(
    woEntries.some((entry) => entry.notice === 'subagent-done' && entry.taskId === runId),
    false,
    '父工单已终态，不投 subagent-done 到工单会话',
  );
});

test('8. pending 未决行：flushReceiptBatches() 默认无等待立即清仓', async () => {
  const bot = await newBot();
  const now = Date.now();
  const legacyId = 'sa-legacy-unclaimed';
  platform.db.db
    .prepare(
      `INSERT INTO work_items (
         id, kind, owner_bot_id, executor_bot_id, origin_conversation_id,
         status, title, result, error, turns, resume_round,
         created_at, updated_at, completed_at, delivered_at, meta
       ) VALUES (?, 'subagent', ?, ?, ?, 'completed', '遗留分身', '升级前未出桶的结论', '', 1, 0, ?, ?, ?, NULL, '{}')`,
    )
    .run(legacyId, bot.id, bot.id, bot.dm, now, now, now);
  const receiptId = subagentReportRequestId(legacyId);
  enqueueReceipt(platform.db.db, {
    id: receiptId,
    kind: 'subagent',
    conversationId: bot.dm,
    workIds: [legacyId],
    createdAt: now,
    now,
  });

  await platform.flushReceiptBatches();

  const row = platform.db.db.prepare('SELECT delivered_at FROM work_items WHERE id = ?').get(legacyId) as {
    delivered_at: number | null;
  };
  assert.equal(getReceipt(platform.db.db, receiptId)?.activeRequestId, receiptId);
  assert.ok(row.delivered_at === null || row.delivered_at < now + 60_000);

  await waitFor(
    async () =>
      (await platform.transcript(bot.dm)).some(
        (entry) => entry.taskId === legacyId && entry.text.includes('升级前未出桶的结论'),
      ),
    'legacy pending row drained immediately without waiting 60s',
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
       ) VALUES (?, 'subagent', ?, ?, ?, 'completed', '迟到重交分身', '结果', '', 1, 0, ?, ?, ?, NULL, '{}')`,
    )
    .run(runId, worker.id, worker.id, woSession, old, old, old);
  enqueueReceipt(platform.db.db, {
    id: subagentReportRequestId(runId),
    kind: 'subagent',
    conversationId: woSession,
    workIds: [runId],
    createdAt: old,
    now: old,
  });

  await platform.sweepReceiptsOnce();
  assert.equal(getReceiptForWork(platform.db.db, runId)?.status, 'waived');
});

test('10. 父 DM 忙碌时分身直投排队 + 用户 Stop 撤回：仅有一条活跃回执并无损推进 `:re`', async () => {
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

  await platform.harnessInstance.commit(async (tx) => {
    const live = await tx.doc(LiveDoc, dmId);
    (live as never as { run?: unknown }).run = { taskId: 888_888, inputs: [], turns: 0 };
  }, ctx);

  sendSseReply(held.get('queue_busy')!, 'IMM-Q-BUSY-DONE');
  held.delete('queue_busy');

  await waitFor(() => platform.db.getSubagent(runId)?.progress === '已完成', 'subagent finished direct delivery');

  const beforeStop = getReceiptForWork(platform.db.db, runId)!;
  assert.equal(beforeStop.status, 'pending');
  assert.equal(beforeStop.activeRequestId, subagentReportRequestId(runId));
  let live = await platform.liveState(bot.dm);
  assert.equal(live.queue.filter((item) => item.text.includes('IMM-Q-BUSY-DONE')).length, 1);

  // Stop 撤回后由 Outbox 原位推进到 `:re`，不耗故障配额，仍保持单条排队
  await platform.abortThread(bot.dm);
  const afterStop = getReceiptForWork(platform.db.db, runId)!;
  assert.equal(afterStop.status, 'pending');
  assert.equal(afterStop.attemptSeq, 1);
  assert.equal(afterStop.failureRetries, 0);
  assert.equal(afterStop.activeRequestId, `${subagentReportRequestId(runId)}:re`);
  live = await platform.liveState(bot.dm);
  assert.equal(live.queue.filter((item) => item.text.includes('IMM-Q-BUSY-DONE')).length, 1);

  // 清理测试夹具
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

test('11. 运行期兜底：pending 未投递孤儿回执在无需重启或手动 flush 下由周期巡检时钟自动交付', async () => {
  const bot = await newBot();
  const now = Date.now();
  const orphanId = 'sa-runtime-orphan';
  platform.db.db
    .prepare(
      `INSERT INTO work_items (
         id, kind, owner_bot_id, executor_bot_id, origin_conversation_id,
         status, title, result, error, turns, resume_round,
         created_at, updated_at, completed_at, delivered_at, meta
       ) VALUES (?, 'subagent', ?, ?, ?, 'completed', '孤儿分身', '运行期异常中断留下的孤儿回执', '', 1, 0, ?, ?, ?, NULL, '{}')`,
    )
    .run(orphanId, bot.id, bot.id, bot.dm, now, now, now);
  const receiptId = subagentReportRequestId(orphanId);
  enqueueReceipt(platform.db.db, {
    id: receiptId,
    kind: 'subagent',
    conversationId: bot.dm,
    workIds: [orphanId],
    createdAt: now,
    now,
  });

  await waitFor(
    async () =>
      (await platform.transcript(bot.dm)).some(
        (entry) => entry.taskId === orphanId && entry.text.includes('运行期异常中断留下的孤儿回执'),
      ),
    'runtime orphan row delivered by background sweep clock without manual flush',
    2_000,
  );

  const row = platform.db.db.prepare('SELECT delivered_at FROM work_items WHERE id = ?').get(orphanId) as {
    delivered_at: number | null;
  };
  assert.equal(getReceipt(platform.db.db, receiptId)?.status, 'delivered');
  assert.ok(row.delivered_at !== null && row.delivered_at > 0);
});

test('12. 端到端计数：同一分身回执在多次 deliverTerminalWork 重放下严格只投一次（计数 = 1）', async () => {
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

  const delivery: WorkDelivery = {
    workId: runId,
    kind: 'subagent',
    botId: bot.id,
    parentConversationId: bot.dm,
    workerConversationId: bot.dm,
    status: 'completed',
    title: '只投一次分身',
    result: 'TAG:EXACTLY_ONCE 重试交付',
    error: '',
  };
  const workRuntime = (platform as unknown as {
    workRuntime: { deliverTerminalWork(d: WorkDelivery): Promise<void> };
  }).workRuntime;
  await workRuntime.deliverTerminalWork(delivery);

  const live = await platform.liveState(bot.dm);
  const queuedDuplicates = live.queue.filter((item) => item.text.includes(runId));
  assert.equal(queuedDuplicates.length, 0);

  const entries = await platform.transcript(bot.dm);
  const receiptEntries = entries.filter(
    (entry) => entry.taskId === runId && (entry.notice === 'subagent-done' || entry.text.includes('IMM-DONE-EXACTLY_ONCE')),
  );
  assert.equal(receiptEntries.length, 1);
});
