/**
 * H4b `delivery-batch-flush`：工单 / 分身回执的合并桶（`src/runtime/delivery-batch-flush.ts`，D172）。
 *
 * 方案：`docs/archive/refactor/c1h-h4b-plan.md` §2.3 / §6；规格：`docs/archive/refactor/01-spec-workitems-ledger.md` §3.3。
 * 真 sqlite（临时文件，DDL 从 `createWorkItemsSchema()` 来）+ 假底座（按 requestId 记住提交记录：没有 / `queued` /
 * 有 entry / 已死）+ 注入时钟。不真等。
 *
 * | # | 场景 | 期望 |
 * |---|---|---|
 * | A | 同一来源会话，两个互不重叠的窗口各 3 个不同 `workId` | 父会话恰好 **2** 条 `report-batch:`，`batch.items` 各 3 |
 * | B | 行已终态 + `receipt=required`（键写完了刷桶器还没跑）| 新实例交 1 次，id 与「没被杀时会用的」相同；再换实例不增加 |
 * | C | flush 时记录停在 `queued` | 不盖章、`next_check_at` 有限、`receipt_id` 是批 id、`attempts` 仍是 0 |
 * | D | 两个来源会话各 3 条 | 2 条批，不是 1 条；每条的 id 带自己的会话 |
 * | E | 窗口里只有 1 条工单 | 原 id（`report:<id>[:round]`）与原形状（有 `taskId`），不是批 |
 * | F | 窗口里夹一条 `turn_limit` | 它不进桶、不被交；另外两条的 `flushAt` 与没有它时相同 |
 * | G | `routine_run` | 候选查询里没有它；`receiptForMerge` 的三步顺序 |
 * | H | 两个刷桶器同时抢同一桶 | 底座只有 1 条记录，`receipt_attempts` 第一交之后仍是 0 |
 * | J | 来源会话为 NULL / 分身的父工单已终态 | `receipt='waived'`、不提交；掉一条后重新算桶 |
 * | K | 批的共享 id 15 分钟仍无 entry | 同 id 的行全部 `exhausted`（只一条 note 由接线方写），不再改回 `required` |
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { after } from 'node:test';

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-batch-flush-'));
process.env.PI_BOT_DATA = scratch;

const { createWorkItemsSchema } = await import('../src/runtime/work-items-write.js');
const { createWorkItemEventsSchema } = await import('../src/runtime/work-status.js');
const {
  batchFlushCandidates,
  claimFirstDelivery,
  exhaustReceiptsByRequestId,
  flushRowsByReceiptId,
  receiptForMerge,
  receiptStateOf,
  setNextReceiptCheck,
  stampDelivered,
  waiveReceipts,
} = await import('../src/runtime/delivery-ledger.js');
const { createBatchFlusher } = await import('../src/runtime/delivery-batch-flush.js');
const { nextReceiptCheckAt } = await import('../src/runtime/delivery-sweep.js');
const { reportBatchRequestId, reportExhaustedRequestId, reportRequestId, subagentReportRequestId } = await import(
  '../src/runtime/work-ids.js'
);

type ReceiptInput = import('../src/runtime/delivery-batch-flush.js').ReceiptInput;
type ReceiptRecord = import('../src/runtime/delivery-confirm.js').ReceiptRecord;
type BatchFlusher = import('../src/runtime/delivery-batch-flush.js').BatchFlusher;
type BatchFlushPorts = import('../src/runtime/delivery-batch-flush.js').BatchFlushPorts;

after(() => {
  fs.rmSync(scratch, { recursive: true, force: true });
});

const ORIGIN = '9001';
const OTHER = '9002';
const S = 1_000;
let seq = 0;

function freshDb(): DatabaseSync {
  seq += 1;
  const db = new DatabaseSync(path.join(scratch, `flush-${seq}.db`));
  createWorkItemsSchema(db);
  createWorkItemEventsSchema(db);
  return db;
}

/** 手写一行可合并终态（`apply` 那一步在别的测试里；这里只摆「键已写」的状态）。 */
function seed(
  db: DatabaseSync,
  row: {
    id: string;
    completedAt: number;
    kind?: 'assignment' | 'subagent';
    status?: string;
    failureReason?: string;
    origin?: string | null;
    receipt?: 'required' | 'silent' | 'waived' | 'exhausted' | null;
    receiptId?: string;
    attempts?: number;
    title?: string;
    result?: string;
    resumeRound?: number;
    owner?: string;
  },
): void {
  const meta: Record<string, unknown> = {};
  // 缺省就是「键已写」（`applyWithReceipt` 那一步之后的正常状态）；`null` = 这一行没有键（`turn_limit` 等）。
  const receipt = row.receipt === undefined ? 'required' : row.receipt;
  if (receipt !== null) meta.receipt = receipt;
  if (row.receiptId !== undefined) meta.receipt_id = row.receiptId;
  if (row.attempts !== undefined) meta.receipt_attempts = row.attempts;
  const values: Record<string, unknown> = {
    id: row.id,
    kind: row.kind ?? 'assignment',
    owner_bot_id: row.owner ?? 'pi-bot-2',
    executor_bot_id: 'pi-bot-9',
    origin_conversation_id: row.origin === undefined ? ORIGIN : row.origin,
    status: row.status ?? 'completed',
    title: row.title ?? `标题 ${row.id}`,
    result: row.result ?? `结果 ${row.id}`,
    error: '',
    turns: 3,
    resume_round: row.resumeRound ?? 0,
    completed_at: row.completedAt,
    created_at: 0,
    updated_at: row.completedAt,
    meta: JSON.stringify(meta),
  };
  if (row.failureReason !== undefined) values.failure_reason = row.failureReason;
  const columns = Object.keys(values);
  db.prepare(`INSERT INTO work_items (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`).run(
    ...(Object.values(values) as (string | number | null)[]),
  );
}

function rowOf(db: DatabaseSync, id: string): Record<string, any> {
  return db.prepare('SELECT * FROM work_items WHERE id = ?').get(id) as unknown as Record<string, any>;
}

/** 假底座：按 requestId 记住提交记录（D42：同一个 id 再交回第一条，不插第二条）。 */
interface FakeBase {
  readonly submissions: { requestId: string; input: ReceiptInput }[];
  readonly records: Map<string, ReceiptRecord>;
  readonly logs: string[];
  /** 下一次提交之后留下的记录形状。`dead` = 终态且没有 entry。 */
  policy: 'done' | 'queued' | 'dead';
  /** 模拟「抢到 id 之后、submit 之前进程被杀」。 */
  failSubmit?: boolean;
}

function fakeBase(): FakeBase {
  return { submissions: [], records: new Map(), logs: [], policy: 'done' };
}

/** 假 `textOf`：正常的行给一段正文；`waive` 表里的行按给定理由放弃。 */
function fakeFlusher(
  db: DatabaseSync,
  base: FakeBase,
  clock: { now: number },
  waive: ReadonlyMap<string, 'no-origin' | 'parent-terminal'> = new Map(),
): BatchFlusher {
  const ports: BatchFlushPorts = {
    now: () => clock.now,
    candidates: async () => batchFlushCandidates(db),
    textOf: async (row) => {
      const reason = waive.get(row.workId);
      if (reason !== undefined) return { action: 'waive', reason };
      return { action: 'text', text: `[${row.kind} #${row.workId}] ${row.title}\n正文 ${row.workId}` };
    },
    claim: ({ workIds, requestId }) => claimFirstDelivery(db, { workIds, requestId }),
    submit: async (request) => {
      if (base.failSubmit === true) throw new Error('进程在 submit 之前被杀');
      if (base.records.has(request.requestId)) return; // D42：同一个 id 只承认第一条
      const input =
        request.rows.length >= 2
          ? (await import('../src/runtime/delivery-batch-flush.js')).batchReceiptInput({
              rows: request.rows,
              texts: request.texts,
              requestId: request.requestId,
              flushAt: request.flushAt,
            })
          : (await import('../src/runtime/delivery-batch-flush.js')).singleReceiptInput({
              row: request.rows[0]!,
              text: request.texts[0] ?? '',
              requestId: request.requestId,
              now: request.now,
            });
      base.submissions.push({ requestId: request.requestId, input });
      base.records.set(
        request.requestId,
        base.policy === 'queued'
          ? { type: 'input', status: 'queued' }
          : base.policy === 'dead'
            ? { type: 'input', status: 'unanswered' }
            : { type: 'input', status: 'placed', entry: base.submissions.length },
      );
    },
    record: async (requestId) => base.records.get(requestId),
    stamp: (workIds, at) => {
      for (const workId of workIds) stampDelivered(db, workId, at);
    },
    nextCheck: (rows, now) => {
      for (const row of rows) setNextReceiptCheck(db, row.workId, nextReceiptCheckAt({ completedAt: row.completedAt, now }));
    },
    waive: (workIds) => {
      waiveReceipts(db, workIds);
    },
    setTimer: () => 0,
    clearTimer: () => undefined,
    log: (message) => base.logs.push(message),
    info: (message) => base.logs.push(message),
  };
  return createBatchFlusher(ports);
}

/** A 的布置：两个互不重叠的窗口，各 3 个不同 `workId`。 */
function seedTwoWindows(db: DatabaseSync, origin = ORIGIN): void {
  seed(db, { id: 'a1', completedAt: 0 });
  seed(db, { id: 'a2', completedAt: 1 });
  seed(db, { id: 'a3', completedAt: 2 });
  seed(db, { id: 'b1', completedAt: 200 * S });
  seed(db, { id: 'b2', completedAt: 200 * S + 1 });
  seed(db, { id: 'b3', completedAt: 200 * S + 2 });
  for (const id of ['a1', 'a2', 'a3', 'b1', 'b2', 'b3']) {
    assert.equal(rowOf(db, id).origin_conversation_id, origin === undefined ? ORIGIN : origin);
  }
}

// ---------------------------------------------------------------------------------------- A

test('A. 同一来源会话两个窗口各 3 条 → 父会话恰好 2 条 report-batch', async () => {
  const db = freshDb();
  seedTwoWindows(db);
  const base = fakeBase();
  const clock = { now: 300 * S };
  const flusher = fakeFlusher(db, base, clock);

  const outcome = await flusher.scanOnce();
  assert.equal(outcome.skipped, false);
  assert.equal(outcome.scanned, 6);
  assert.equal(outcome.flushed, 6, '六条都进了两个桶');

  const inputs = base.submissions.filter((item) => item.input.type === 'input');
  assert.equal(inputs.length, 2, '两个窗口 = 两条 input（一条窗口一段汇总）');
  assert.deepEqual(
    base.submissions.map((item) => item.requestId),
    [reportBatchRequestId(ORIGIN, 0), reportBatchRequestId(ORIGIN, 200 * S)],
    'id 的 openedAt 是各自的窗口起点',
  );
  assert.equal(
    base.submissions.some((item) => item.requestId.startsWith('report:') || item.requestId.startsWith('subagent-report:')),
    false,
    '长度 ≥2 的桶不再交各条自己的回执',
  );

  for (const submission of base.submissions) {
    const data = submission.input.entry.data as {
      batch: { openedAt: number; closedAt: number; items: { workId: string; text: string }[] };
      taskId?: string;
    };
    assert.equal(data.batch.items.length, 3);
    assert.equal(data.taskId, undefined, '批不写 taskId（写了会折成一张工作卡盖住同窗其它项）');
    for (const item of data.batch.items) {
      assert.ok(item.text.length > 0, '每条正文非空');
      assert.ok(item.text.length <= 500, '每条正文截断 500');
    }
    assert.match(submission.input.content, /^<event kind="work_batch" sender="system" count="3">\n\[本窗口 3 项回执\]/);
    assert.match(submission.input.entry.data.text as string, /^\[本窗口 3 项回执\]/);
  }
  const ids = base.submissions.flatMap((item) =>
    ((item.input.entry.data as { batch: { items: { workId: string }[] } }).batch.items ?? []).map((one) => one.workId),
  );
  assert.deepEqual(ids, ['a1', 'a2', 'a3', 'b1', 'b2', 'b3'], '六个 workId 都在，按 completed_at 再按 id');

  for (const window of [['a1', 'a2', 'a3'], ['b1', 'b2', 'b3']]) {
    const stamps = window.map((id) => rowOf(db, id).delivered_at);
    assert.equal(new Set(stamps).size, 1, '批内三行一个 delivered_at（同一次扫描的 now）');
    assert.equal(stamps[0], 300 * S);
  }
  // 第一交不碰 attempts：真死了的时候巡检才抢得到唯一的 `:re`。
  assert.equal(receiptStateOf(rowOf(db, 'a1').meta).receiptAttempts, 0);
});

// ---------------------------------------------------------------------------------------- B

test('B. 键已写、刷桶器还没跑（进程被杀）→ 新实例只交一次，id 不变', async () => {
  const db = freshDb();
  seed(db, { id: 'a1', completedAt: 0 });
  seed(db, { id: 'a2', completedAt: 1 });
  seed(db, { id: 'a3', completedAt: 2 });
  const base = fakeBase();
  const clock = { now: 300 * S };

  const first = fakeFlusher(db, base, clock);
  assert.equal((await first.scanOnce()).flushed, 3);

  // 「重启」：同一个 sqlite，换一个刷桶器实例。
  const second = fakeFlusher(db, base, clock);
  assert.equal((await second.scanOnce()).flushed, 0, '盖过章的行不在候选里');
  assert.deepEqual(base.submissions.map((item) => item.requestId), [reportBatchRequestId(ORIGIN, 0)]);
  for (const id of ['a1', 'a2', 'a3']) assert.ok(rowOf(db, id).delivered_at !== null);

  // 第三次：记录已有 entry → 一条都不多交。
  const third = fakeFlusher(db, base, clock);
  await third.scanOnce();
  assert.equal(base.submissions.length, 1, '没有第 7 条 input');
});

test('B2. 抢到 id 之后 submit 抛错：id 留着，下一轮扫描不重抢、也不改回 NULL', async () => {
  const db = freshDb();
  seed(db, { id: 'a1', completedAt: 0 });
  seed(db, { id: 'a2', completedAt: 1 });
  seed(db, { id: 'a3', completedAt: 2 });
  const base = fakeBase();
  base.failSubmit = true;
  const clock = { now: 300 * S };
  const flusher = fakeFlusher(db, base, clock);
  await assert.rejects(() => flusher.scanOnce(), /进程在 submit 之前被杀/);

  const batchId = reportBatchRequestId(ORIGIN, 0);
  for (const id of ['a1', 'a2', 'a3']) {
    assert.equal(receiptStateOf(rowOf(db, id).meta).receiptId, batchId, 'id 已经写下：巡检要靠它补');
    assert.equal(rowOf(db, id).delivered_at, null);
  }
  base.failSubmit = false;
  // 刷桶器不再抢（候选要求 receipt_id 为空）：这一条交给巡检按原 id 补。
  assert.deepEqual(
    (await flusher.scanOnce()).scanned,
    0,
    '有 id 的行不在候选里，不会由刷桶器再交一次',
  );
});

// ---------------------------------------------------------------------------------------- C

test('C. flush 时记录仍在排队：不盖章、写 next_check_at、attempts 仍是 0', async () => {
  const db = freshDb();
  seed(db, { id: 'a1', completedAt: 0 });
  seed(db, { id: 'a2', completedAt: 1 });
  seed(db, { id: 'a3', completedAt: 2 });
  const base = fakeBase();
  base.policy = 'queued';
  const clock = { now: 300 * S };
  const flusher = fakeFlusher(db, base, clock);

  assert.equal((await flusher.scanOnce()).flushed, 3);
  const batchId = reportBatchRequestId(ORIGIN, 0);
  for (const id of ['a1', 'a2', 'a3']) {
    const row = rowOf(db, id);
    assert.equal(row.delivered_at, null, '排队中的 input 点一次停止就撤了');
    assert.equal(receiptStateOf(row.meta).receiptId, batchId);
    assert.equal(receiptStateOf(row.meta).receiptAttempts, 0);
    assert.equal(Number.isFinite(receiptStateOf(row.meta).nextCheckAt), true, 'next_check_at 是有限数');
  }
  assert.ok(
    base.logs.some((line) => line.includes('result=queued') && line.includes('n=3')),
    '日志要能把「哪条批进了排队」对上',
  );

  // 再扫一次：底座记录仍是 queued → 不提交第二次。
  await flusher.scanOnce();
  assert.equal(base.submissions.length, 1, '排队中不再 submit');
});

// ---------------------------------------------------------------------------------------- D

test('D. 两个来源会话各 3 条：两条批，id 各带自己的会话', async () => {
  const db = freshDb();
  seedTwoWindows(db, ORIGIN);
  seed(db, { id: 'c1', completedAt: 0, origin: OTHER });
  seed(db, { id: 'c2', completedAt: 1, origin: OTHER });
  seed(db, { id: 'c3', completedAt: 2, origin: OTHER });
  const base = fakeBase();
  const clock = { now: 300 * S };
  await fakeFlusher(db, base, clock).scanOnce();

  const ids = base.submissions.map((item) => item.requestId).sort();
  assert.deepEqual(
    ids,
    [reportBatchRequestId(OTHER, 0), reportBatchRequestId(ORIGIN, 0), reportBatchRequestId(ORIGIN, 200 * S)].sort(),
    '每个会话自己的桶，不跨会话合并',
  );
});

// ---------------------------------------------------------------------------------------- E

test('E. 窗口里只有 1 条：原 id、原形状（有 taskId），不是批', async () => {
  const db = freshDb();
  seed(db, { id: 'solo', completedAt: 0, resumeRound: 2 });
  const base = fakeBase();
  const clock = { now: 300 * S };
  await fakeFlusher(db, base, clock).scanOnce();

  assert.equal(base.submissions.length, 1);
  const [only] = base.submissions;
  assert.equal(only!.requestId, reportRequestId('solo', 2), '工单的 id 带 resumeRound');
  const data = only!.input.entry.data as { taskId?: string; batch?: unknown };
  assert.equal(data.taskId, 'solo', '单条形状与今天一样');
  assert.equal(data.batch, undefined, '不许套批外壳');
  assert.match(only!.input.content, /请据此向用户汇报，或决定下一步/);

  // 分身的单条用 `subagent-report:<id>`，不带轮次。
  const db2 = freshDb();
  seed(db2, { id: 'sub1', completedAt: 0, kind: 'subagent', resumeRound: 3 });
  const base2 = fakeBase();
  await fakeFlusher(db2, base2, clock).scanOnce();
  assert.equal(base2.submissions[0]?.requestId, subagentReportRequestId('sub1'));
});

// ---------------------------------------------------------------------------------------- F

test('F. 夹一条 turn_limit：不进桶、不推别人的 flushAt', async () => {
  const withLimit = freshDb();
  seed(withLimit, { id: 't1', completedAt: 0 });
  seed(withLimit, { id: 't2', completedAt: 1 });
  seed(withLimit, {
    id: 'lim',
    completedAt: 50 * S,
    status: 'failed',
    failureReason: 'turn_limit',
    result: '半成品',
  });

  const control = freshDb();
  seed(control, { id: 't1', completedAt: 0 });
  seed(control, { id: 't2', completedAt: 1 });

  const clock = { now: 60 * S };
  const base = fakeBase();
  const baseControl = fakeBase();
  // 60_000 正好是两条可合并那组的 flushAt（min(0+120_000, 1+60_000) = 60_001 之前）：turn_limit 不推它。
  const before = fakeFlusher(withLimit, base, { now: 60 * S });
  const beforeControl = fakeFlusher(control, baseControl, { now: 60 * S });
  assert.equal((await before.scanOnce()).pending, 1, '60 秒还差 1 毫秒：两条那一组在等，turn_limit 不参与');
  assert.equal((await beforeControl.scanOnce()).pending, 1, '没有 turn_limit 时同一个窗口也在等');
  assert.deepEqual(base.submissions, []);
  assert.deepEqual(baseControl.submissions, []);

  clock.now = 61 * S;
  await fakeFlusher(withLimit, base, clock).scanOnce();
  await fakeFlusher(control, baseControl, clock).scanOnce();
  assert.deepEqual(
    base.submissions.map((item) => item.requestId),
    baseControl.submissions.map((item) => item.requestId),
    'turn_limit 没有把这一组的 flushAt 往后推',
  );
  const batch = base.submissions[0]!.input.entry.data as { batch: { items: { workId: string }[] } };
  assert.deepEqual(
    batch.batch.items.map((item) => item.workId),
    ['t1', 't2'],
    'turn_limit 不在 batch.items 里（它自己在终态那刻就交了）',
  );
  // 它自己那一行没有被动过：仍是 required、没有 id、没盖章。
  const limitRow = rowOf(withLimit, 'lim');
  assert.equal(receiptStateOf(limitRow.meta).receipt, 'required');
  assert.equal(receiptStateOf(limitRow.meta).receiptId, undefined);
  assert.equal(limitRow.delivered_at, null);
});

// ---------------------------------------------------------------------------------------- G

test('G. routine_run 不进候选；receiptForMerge 的三步顺序', async () => {
  const db = freshDb();
  seed(db, { id: 'r1', completedAt: 0, kind: 'routine_run' as never });
  seed(db, { id: 'a1', completedAt: 0 });
  const candidates = batchFlushCandidates(db);
  assert.deepEqual(
    candidates.map((row) => row.workId),
    ['a1'],
    '刷桶器的候选查询里没有 routine_run（定时直投，永不进批）',
  );
  // 定时卡片的 id 反查不到工单 / 分身行 → 接线的 `resubmit` 必须走 `resubmitRoutineReceipt`（§7 的雷区）。
  assert.deepEqual(flushRowsByReceiptId(db, 'sched-report:rt1'), []);

  const delivers = (status: string, result: string, notify?: boolean): boolean => {
    if (status !== 'completed') return true;
    if (notify !== undefined) return notify;
    return result.trim().length > 0;
  };
  const at = (to: string, extra: Record<string, unknown> = {}) =>
    ({ workId: 'w1', from: 'running', to, now: 0, ...extra }) as never;
  assert.equal(receiptForMerge(at('completed'), 'assignment', delivers), 'required', '可合并的工单要写键');
  assert.equal(receiptForMerge(at('completed'), 'subagent', delivers), 'required');
  assert.equal(
    receiptForMerge(at('failed', { failureReason: 'turn_limit' }), 'assignment', delivers),
    undefined,
    'turn_limit 不写键（要立刻决定续不续）',
  );
  assert.equal(receiptForMerge(at('cancelled'), 'assignment', delivers), undefined);
  assert.equal(
    receiptForMerge(at('failed', { failureReason: 'model_error' }), 'assignment', delivers),
    undefined,
    'model_error 不可合并',
  );
  assert.equal(
    receiptForMerge({ workId: 'w1', from: 'running', to: 'completed', now: 0, result: '早报' }, 'routine_run', delivers),
    'required',
    '定时运行仍走 receiptForTransition（D122）',
  );
  assert.equal(
    receiptForMerge({ workId: 'w1', from: 'running', to: 'completed', now: 0, result: '一切正常', notify: false }, 'routine_run', delivers),
    'silent',
  );
});

// ---------------------------------------------------------------------------------------- H

test('H. 两个刷桶器同时抢同一桶：只有一条记录，第一交之后 attempts 仍是 0', async () => {
  const db = freshDb();
  seed(db, { id: 'a1', completedAt: 0 });
  seed(db, { id: 'a2', completedAt: 1 });
  seed(db, { id: 'a3', completedAt: 2 });
  const base = fakeBase();
  const clock = { now: 300 * S };
  const one = fakeFlusher(db, base, clock);
  const two = fakeFlusher(db, base, clock);

  const [first, second] = await Promise.all([one.scanOnce(), two.scanOnce()]);
  assert.equal(first.skipped, false);
  assert.equal(second.skipped, false, '两个实例各扫自己的（旗标是每个实例各一份）');
  assert.equal(base.submissions.length, 1, '底座只有 1 条该 requestId 的记录');
  for (const id of ['a1', 'a2', 'a3']) {
    assert.equal(receiptStateOf(rowOf(db, id).meta).receiptAttempts, 0, '第一交不碰 attempts');
  }
});

// ---------------------------------------------------------------------------------------- J

test('J. 来源会话为 NULL：waived，不提交', async () => {
  const db = freshDb();
  seed(db, { id: 'orphan', completedAt: 0, origin: null });
  const base = fakeBase();
  const clock = { now: 300 * S };
  await fakeFlusher(db, base, clock).scanOnce();

  assert.equal(rowOf(db, 'orphan').status, 'completed');
  assert.equal(receiptStateOf(rowOf(db, 'orphan').meta).receipt, 'waived', '没有来源会话 = 永久放弃');
  assert.equal(rowOf(db, 'orphan').delivered_at, null);
  assert.deepEqual(base.submissions, []);
  assert.ok(base.logs.some((line) => line.includes('reason=no-origin')));

  await fakeFlusher(db, base, clock).scanOnce();
  assert.deepEqual(base.submissions, [], 'waived 的行不再进候选');
});

test('J2. 分身的父工单已终态：这一行 waive，桶重新算（2 条掉 1 条 → 退回单条形状）', async () => {
  const db = freshDb();
  seed(db, { id: 'sub1', completedAt: 0, kind: 'subagent' });
  seed(db, { id: 'sub2', completedAt: 1, kind: 'subagent' });
  const base = fakeBase();
  const clock = { now: 300 * S };
  const waive = new Map<string, 'no-origin' | 'parent-terminal'>([['sub2', 'parent-terminal']]);
  await fakeFlusher(db, base, clock, waive).scanOnce();

  assert.equal(receiptStateOf(rowOf(db, 'sub2').meta).receipt, 'waived');
  assert.equal(rowOf(db, 'sub2').delivered_at, null);
  assert.equal(base.submissions.length, 1);
  assert.equal(base.submissions[0]?.requestId, subagentReportRequestId('sub1'), '掉一条之后长度 1：用原 id，不套批壳');
  assert.equal((base.submissions[0]!.input.entry.data as { batch?: unknown }).batch, undefined);
});

// ---------------------------------------------------------------------------------------- K

test('K. 批的共享 id 15 分钟仍无 entry：同 id 的行一起 exhausted，不改回 required', () => {
  const db = freshDb();
  const batchId = reportBatchRequestId(ORIGIN, 0);
  seed(db, { id: 'a1', completedAt: 0, receiptId: batchId });
  seed(db, { id: 'a2', completedAt: 1, receiptId: batchId });
  seed(db, { id: 'a3', completedAt: 2, receiptId: `${batchId}:re`, attempts: 1 });
  seed(db, { id: 'other', completedAt: 0, receiptId: 'report:other' });

  const exhausted = exhaustReceiptsByRequestId(db, batchId);
  assert.deepEqual(exhausted, ['a1', 'a2', 'a3'], '同 id（含一次 :re）的行一起放弃');
  for (const id of ['a1', 'a2', 'a3']) {
    assert.equal(receiptStateOf(rowOf(db, id).meta).receipt, 'exhausted');
    assert.equal(rowOf(db, id).delivered_at, null);
  }
  assert.equal(receiptStateOf(rowOf(db, 'other').meta).receipt, 'required', '别的回执不受影响');
  assert.deepEqual(exhaustReceiptsByRequestId(db, batchId), [], '再放弃一次什么都不改（不改回 required）');
  // 批的 note id：剥一次 `:re` 再加前缀，避免 `:re:re`。
  assert.equal(
    reportExhaustedRequestId(batchId),
    `report-exhausted:${batchId}`,
    '批的 note 只看一次，按行各写一条会把一轮叫醒拆回去',
  );
});

// ---------------------------------------------------------------------------------------- 原语边界

test('claimFirstDelivery：多行 CAS 不碰 attempts，集合变了 / 有 id 就回滚', () => {
  const db = freshDb();
  seed(db, { id: 'a1', completedAt: 0 });
  seed(db, { id: 'a2', completedAt: 1 });
  const batchId = reportBatchRequestId(ORIGIN, 0);
  assert.equal(claimFirstDelivery(db, { workIds: ['a1', 'a2'], requestId: batchId }), true);
  for (const id of ['a1', 'a2']) {
    const state = receiptStateOf(rowOf(db, id).meta);
    assert.equal(state.receiptId, batchId);
    assert.equal(state.receiptAttempts, 0, '第一交不算重交：attempts 仍是 0');
  }
  assert.equal(claimFirstDelivery(db, { workIds: ['a1', 'a2'], requestId: batchId }), false, 'id 已经有了：抢不到');
  assert.equal(claimFirstDelivery(db, { workIds: ['a1'], requestId: 'report:a1' }), false);
  // 集合里有一行不存在：整次回滚。
  assert.equal(claimFirstDelivery(db, { workIds: ['a1', 'nope'], requestId: 'x' }), false);
  assert.equal(receiptStateOf(rowOf(db, 'a1').meta).receiptId, batchId, '回滚之后一个键都没改');
});

test('waiveReceipts：只改还是 required 且没盖章的行', () => {
  const db = freshDb();
  seed(db, { id: 'a1', completedAt: 0 });
  seed(db, { id: 'a2', completedAt: 0, receipt: 'exhausted' });
  assert.equal(waiveReceipts(db, ['a1', 'a2']), 1);
  assert.equal(receiptStateOf(rowOf(db, 'a1').meta).receipt, 'waived');
  assert.equal(receiptStateOf(rowOf(db, 'a2').meta).receipt, 'exhausted', '已经是终态的不改回去');
  assert.equal(waiveReceipts(db, ['a1']), 0);
});
