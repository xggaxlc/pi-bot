/**
 * H4 `delivery-ledger`：账本的库原语与「交付之后确认」（`src/runtime/delivery-ledger.ts`）。
 *
 * 方案：`docs/archive/refactor/c1g-h-i-plan.md` §2.3 / §2.4；规格：`docs/archive/refactor/01-spec-workitems-ledger.md` §3。真 sqlite
 * （临时文件，DDL 从 `createWorkItemsSchema()` 来）+ 假 harness + 注入时钟。
 *
 * | # | 场景 | 期望 |
 * |---|---|---|
 * | 1 | 终态写走 `applyWithReceipt` | `receipt='required'` 与终态**同一次写**；`pendingReceipts` 捞得到 |
 * | 2 | 同一个终态走裸 `applyWorkStatus`（对照） | 没有 `receipt` 键 → 巡检永远不捞（证明接线不是装饰） |
 * | 3 | 静默运行（D122） | `receipt='silent'`，巡检不捞 |
 * | 4 | CAS 没命中（行已是别的终态） | 一个键都不写：这条回执不发 |
 * | 5 | `receiptForTransition` | 只有 `routine_run` 有键；completed+空 / `notify:false` = silent，`[SILENT]` 只是普通正文（D220），别的状态 = required |
 * | 6 | 两个巡检抢同一行（§6 第 9 条） | `claim` 只赢一次：`attempts` 0→1 一次，只有一条提交 |
 * | 7 | `record()` 不存在的 id | `undefined`，不抛 |
 * | 8 | 重放 / 重启再扫（已送达） | `pending` 空，一次提交都没有（不产生第二条卡片 / 第二次叫醒） |
 * | 9 | 交付之后确认 | 记录进转录才写 `delivered_at`；排队中不写；不带 `receipt` 键的行不写 |
 * | 10 | 副本的账本键（#502） | `requeuedReceiptCopyId` 只给归账本追的行；`addReceiptCopy` 写进 `meta.receipt_copies`（去重、最多 8 条）；`pendingReceipts` 按 `receipt_id` 取并集，同批的每一行都看得见 |
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { after } from 'node:test';

import type { SubmissionRecord } from '@earendil-works/pi-durable';

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-delivery-ledger-'));
process.env.PI_BOT_DATA = scratch;

const { createWorkItemsSchema } = await import('../src/runtime/work-items-write.js');
const { createWorkItemEventsSchema, applyWorkStatus } = await import('../src/runtime/work-status.js');
const { createReceiptSweep } = await import('../src/runtime/delivery-sweep.js');
const {
  addReceiptCopy,
  applyWithReceipt,
  claimReceipt,
  createDeliveryLedger,
  createReceiptRecordLookup,
  originConversationOfWork,
  pendingReceipts,
  receiptForTransition,
  receiptStateOf,
  requeuedReceiptCopyId,
  toReceiptRecord,
} = await import('../src/runtime/delivery-ledger.js');
const { receiptCopyRequestId, scheduledReportRequestId } = await import('../src/runtime/work-ids.js');
type ReceiptRecord = import('../src/runtime/delivery-confirm.js').ReceiptRecord;
type WorkDelivery = import('../src/runtime/work-task.js').WorkDelivery;
type WorkDeliveryPorts = import('../src/runtime/work-task.js').WorkDeliveryPorts;
type DeliveryLedgerWiring = import('../src/runtime/delivery-ledger.js').DeliveryLedgerWiring;

after(() => {
  fs.rmSync(scratch, { recursive: true, force: true });
});

const T0 = 1_700_000_000_000;
const S = 1_000;
const RUN = 'rt1';
/** 卡片 / 叫醒的 id 一律走 H1 的前缀函数（不手写字面量）。 */
const CARD_ID = scheduledReportRequestId(RUN);
let seq = 0;

function freshDb(): DatabaseSync {
  seq += 1;
  const db = new DatabaseSync(path.join(scratch, `ledger-${seq}.db`));
  createWorkItemsSchema(db);
  createWorkItemEventsSchema(db);
  return db;
}

/** 手写一行 `routine_run`：`work_items` 的行由 `claimScheduledRunSlot` 插，生下来就是 `running`。 */
function seedRun(db: DatabaseSync, overrides: Record<string, unknown> = {}): void {
  const row: Record<string, unknown> = {
    id: RUN,
    kind: 'routine_run',
    owner_bot_id: 'pi-bot-2',
    executor_bot_id: 'pi-bot-2',
    status: 'running',
    title: '早报',
    schedule_id: 'sc1',
    started_at: T0,
    created_at: T0,
    updated_at: T0,
    meta: JSON.stringify({ trigger: 'scheduled' }),
    ...overrides,
  };
  const columns = Object.keys(row);
  db.prepare(
    `INSERT INTO work_items (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
  ).run(...(Object.values(row) as (string | number | null)[]));
}

function rowOf(db: DatabaseSync, id = RUN): Record<string, any> {
  return db.prepare('SELECT * FROM work_items WHERE id = ?').get(id) as unknown as Record<string, any>;
}

/** 一次终态写：`running → completed`（与 `app.work` 的 `report` 同一个形状）。 */
const completed = (result = '三条：一、二、三') =>
  ({ workId: RUN, from: 'running', to: 'completed', now: T0 + 60 * S, result }) as const;

/** D220 的判定（测试里给一份参照，接线方注入的是 `shouldDeliverRunResult`）：失败一定要报；`notify` 优先，没有就看正文是否为空。 */
const delivers = (status: string, result: string, notify?: boolean): boolean => {
  if (status !== 'completed') return true;
  if (notify !== undefined) return notify;
  return result.trim().length > 0;
};

test('1. 终态写与 receipt=required 同一次写，巡检谓词捞得到', () => {
  const db = freshDb();
  seedRun(db);

  const outcome = applyWithReceipt(db, completed(), 'required');
  assert.equal(outcome.applied, true);

  const row = rowOf(db);
  assert.equal(row.status, 'completed');
  assert.equal(receiptStateOf(row.meta).receipt, 'required', 'receipt 键必须与终态同一次写落下');
  assert.equal(row.delivered_at, null);

  const pending = pendingReceipts(db);
  assert.deepEqual(
    pending.map((item) => item.workId),
    [RUN],
    '巡检只扫 receipt=required 且没盖过章的行',
  );
  assert.equal(pending[0]?.completedAt, T0 + 60 * S, 'completedAt 取终态那一次写的时间');
});

test('2. 同一终态走裸 applyWorkStatus（对照）：没有键 → 巡检永远不捞', () => {
  const db = freshDb();
  seedRun(db);
  applyWorkStatus(db, completed());
  assert.equal(receiptStateOf(rowOf(db).meta).receipt, undefined);
  assert.deepEqual(pendingReceipts(db), []);
});

test('3. 静默运行写 silent，巡检不捞', () => {
  const db = freshDb();
  seedRun(db);
  applyWithReceipt(db, completed(''), 'silent');
  assert.equal(receiptStateOf(rowOf(db).meta).receipt, 'silent');
  assert.deepEqual(pendingReceipts(db), []);
});

test('4. CAS 没命中（行已被先写入的终态拿走）：一个键都不写', () => {
  const db = freshDb();
  seedRun(db, { status: 'cancelled', completed_at: T0 + 30 * S });
  const outcome = applyWithReceipt(db, completed(), 'required');
  assert.equal(outcome.applied, false);
  assert.equal(outcome.rejection?.status, 'cancelled');
  assert.equal(receiptStateOf(rowOf(db).meta).receipt, undefined, '被抢先的那条终态没有回执，也就不该有键');
});

test('5. receiptForTransition：只有 routine_run 有键；静默按 D220 判', () => {
  assert.equal(receiptForTransition(completed(), 'routine_run', delivers), 'required');
  assert.equal(receiptForTransition(completed(''), 'routine_run', delivers), 'silent');
  assert.equal(receiptForTransition(completed('[SILENT]'), 'routine_run', delivers), 'required', 'D220：[SILENT] 不再是记号');
  assert.equal(receiptForTransition({ ...completed('一切正常'), notify: false }, 'routine_run', delivers), 'silent');
  assert.equal(receiptForTransition({ ...completed(''), notify: true }, 'routine_run', delivers), 'required');
  assert.equal(
    receiptForTransition({ workId: 'w1', from: 'running', to: 'failed', now: T0, error: '炸了' }, 'routine_run', delivers),
    'required',
    '失败一定要报（D122）',
  );
  assert.equal(receiptForTransition(completed(), 'assignment', delivers), undefined, '工单的回执账本不在本单');
  assert.equal(receiptForTransition(completed(), 'subagent', delivers), undefined);
});

test('6. 两个巡检抢同一行：claim 只赢一次，attempts 0→1 一次，只有一条提交', async () => {
  const db = freshDb();
  // 第一交已经把 id 记下来了（`setReceiptId`）：巡检只补第二交，不发第一条。
  seedRun(db, {
    completed_at: T0 + 60 * S,
    meta: JSON.stringify({ trigger: 'scheduled', receipt: 'required', receipt_id: CARD_ID }),
  });
  const submits: string[] = [];
  const wiring = fakeWiring(db, {
    // 底座里没有这条记录：巡检按原 id 再交一次（幂等键没变）。
    recordById: async () => undefined,
    resubmit: async ({ requestId }) => {
      submits.push(requestId);
    },
  });
  const ledger = createDeliveryLedger(wiring);
  const now = T0 + 120 * S;
  const one = createReceiptSweep({ ...ledger.sweep, now: () => now, setTimer: () => 0, clearTimer: () => undefined });
  const two = createReceiptSweep({ ...ledger.sweep, now: () => now, setTimer: () => 0, clearTimer: () => undefined });

  // 两个实例同时扫同一行：真正的竞争发生在 `claim` 的那条 UPDATE 上。
  const [first, second] = await Promise.all([one.scanOnce(), two.scanOnce()]);
  assert.deepEqual([first.scanned, second.scanned], [1, 1]);

  assert.equal(submits.length, 1, '只允许一条提交（反了就是两条回执）');
  const state = receiptStateOf(rowOf(db).meta);
  assert.equal(state.receiptAttempts, 1, 'attempts 只 0→1 一次');
  assert.equal(state.receiptId, CARD_ID, '第一交记下 receipt_id，重交用同一个 id');
  assert.equal(rowOf(db).delivered_at, null, '底座里没有记录 = 没送到，不盖章');
});

test('7. record() 对不存在的 id 返回 undefined，不抛', async () => {
  const lookup = createReceiptRecordLookup({
    conversationFor: async (requestId) => (requestId === CARD_ID ? '424242' : undefined),
    submission: async () => undefined,
  });
  assert.equal(await lookup('report-batch:nope:1'), undefined, '解析不出会话 = 没有记录，不是异常');
  assert.equal(await lookup(CARD_ID), undefined, '会话在、记录不在 → 也是 undefined');

  assert.equal(toReceiptRecord(undefined), undefined);
  assert.equal(
    toReceiptRecord({ id: 's1', conversationId: '424242', type: 'continue', status: 'placed' } as unknown as SubmissionRecord),
    undefined,
    'continue 不落 entry，结构上不该进账本',
  );
});

test('8. 重放 / 重启再扫：已送达的行不再捞，也不再提交', async () => {
  const db = freshDb();
  seedRun(db, {
    completed_at: T0 + 60 * S,
    meta: JSON.stringify({ trigger: 'scheduled', receipt: 'required', receipt_id: CARD_ID }),
  });
  const submits: string[] = [];
  const wiring = fakeWiring(db, {
    recordById: async () => ({ type: 'write', status: 'done', entry: 7 }),
    resubmit: async ({ requestId }) => {
      submits.push(requestId);
    },
  });
  const ledger = createDeliveryLedger(wiring);
  const first = createReceiptSweep({
    ...ledger.sweep,
    now: () => T0 + 120 * S,
    setTimer: () => 0,
    clearTimer: () => undefined,
  });
  await first.scanOnce();
  assert.equal(rowOf(db).delivered_at, T0 + 120 * S, '进了转录 → 盖章');

  // 「重启」：换一个巡检实例，同样的库。
  const restarted = createReceiptSweep({
    ...ledger.sweep,
    now: () => T0 + 180 * S,
    setTimer: () => 0,
    clearTimer: () => undefined,
  });
  const again = await restarted.scanOnce();
  assert.deepEqual(again, { skipped: false, scanned: 0 }, '盖过章的行不在谓词里');
  assert.deepEqual(submits, [], '重放不产生第二条卡片 / 第二次叫醒');
});

test('9. 交付之后确认：进了转录才盖章，排队 / 无键不写', async () => {
  const delivered: WorkDelivery = {
    workId: RUN,
    kind: 'routine_run',
    botId: 'pi-bot-2',
    title: '早报',
    scheduleId: 'sc1',
    runId: RUN,
    status: 'completed',
    result: '三条：一、二、三',
    error: '',
    workerConversationId: '424242',
  };

  // 9a：记录已进转录 → 第一次交付的 id 记下来 + 盖章。
  {
    const db = freshDb();
    seedRun(db, {
      completed_at: T0 + 60 * S,
      meta: JSON.stringify({ trigger: 'scheduled', receipt: 'required' }),
    });
    const shape = fakeShape();
    const ledger = createDeliveryLedger(
      fakeWiring(db, {
        shape,
        record: async () => ({ type: 'write', status: 'done', entry: 3 }),
      }),
    );
    await ledger.ports.terminal(delivered);
    assert.equal(shape.terminals.length, 1, '旧形状照走（正文一个字不改）');
    assert.equal(receiptStateOf(rowOf(db).meta).receiptId, CARD_ID);
    assert.equal(rowOf(db).delivered_at, T0 + 100 * S, '确认之后才写 delivered_at');
  }

  // 9b：还在排队 → 不盖章（点一次停止就撤了）。
  {
    const db = freshDb();
    seedRun(db, {
      completed_at: T0 + 60 * S,
      meta: JSON.stringify({ trigger: 'scheduled', receipt: 'required' }),
    });
    const ledger = createDeliveryLedger(
      fakeWiring(db, { record: async () => ({ type: 'input', status: 'queued' }) }),
    );
    await ledger.ports.terminal(delivered);
    assert.equal(rowOf(db).delivered_at, null);
    assert.equal(receiptStateOf(rowOf(db).meta).receiptId, CARD_ID, 'id 仍然记下来：巡检要靠它');
  }

  // 9c：行上没有 receipt 键（本单不记账的 kind）→ 交付照走，账本一个字不写。
  {
    const db = freshDb();
    seedRun(db, { completed_at: T0 + 60 * S });
    const shape = fakeShape();
    const ledger = createDeliveryLedger(fakeWiring(db, { shape, record: async () => undefined }));
    await ledger.ports.terminal(delivered);
    assert.equal(shape.terminals.length, 1);
    assert.equal(rowOf(db).delivered_at, null);
    assert.equal(receiptStateOf(rowOf(db).meta).receiptId, undefined);
  }
});

// ------------------------------------------------------------------ 假实现

function fakeShape(): WorkDeliveryPorts & { terminals: WorkDelivery[]; cancels: WorkDelivery[] } {
  const terminals: WorkDelivery[] = [];
  const cancels: WorkDelivery[] = [];
  return {
    terminals,
    cancels,
    terminal: async (delivery) => {
      terminals.push(delivery);
    },
    cancel: async (delivery) => {
      cancels.push(delivery);
    },
    routine: async () => undefined,
  };
}

function fakeWiring(
  db: DatabaseSync,
  overrides: Partial<DeliveryLedgerWiring> & {
    recordById?: DeliveryLedgerWiring['recordById'];
    resubmit?: DeliveryLedgerWiring['resubmit'];
  } = {},
): DeliveryLedgerWiring {
  const shape = overrides.shape ?? fakeShape();
  return {
    db,
    now: () => T0 + 100 * S,
    shape,
    receiptOf: (change, kind) => receiptForTransition(change, kind, delivers),
    ticketOf: async () => ({ requestId: CARD_ID, conversationId: '424242' }),
    record: async () => undefined,
    recordById: async () => undefined,
    resubmit: async () => undefined,
    exhaust: async () => undefined,
    ...overrides,
  };
}

// `claimReceipt` 的边界（`setReceiptId` 之后抢不到）单独钉一条：CAS 的期望值写错会变成「每次都能抢」。
test('claim 的期望值：receipt_id 已经变了就抢不到', () => {
  const db = freshDb();
  seedRun(db, {
    completed_at: T0 + 60 * S,
    meta: JSON.stringify({ trigger: 'scheduled', receipt: 'required', receipt_id: CARD_ID }),
  });
  assert.equal(claimReceipt(db, { workId: RUN, expectedReceiptId: CARD_ID, requestId: `${CARD_ID}:re` }), true);
  assert.equal(
    claimReceipt(db, { workId: RUN, expectedReceiptId: CARD_ID, requestId: `${CARD_ID}:re` }),
    false,
    '第二条抢同一行的巡检必须输（attempts 已经是 1）',
  );
  assert.equal(claimReceipt(db, { workId: RUN, requestId: CARD_ID }), false, '缺省期望值 = 必须还没有 id');
});

// `ReceiptRecord` 的类型在 H1 那边；这份用例只用它的两个字段，声明一次免得每个地方都 `as`。
type _KeepTypeImports = ReceiptRecord;

test('10. 副本的账本键：记进 `meta.receipt_copies`，同 `receipt_id` 的行取并集（#502）', () => {
  const db = freshDb();
  const batch = 'report-batch:7:1700000000000';
  // 一批两行共用一个 `receipt_id`：副本只会记在其中一行上。
  for (const [id, completedAt] of [
    ['a1', T0],
    ['b1', T0 + 1],
  ] as const) {
    seedRun(db, {
      id,
      kind: 'subagent',
      status: 'completed',
      completed_at: completedAt,
      origin_conversation_id: '7',
      meta: JSON.stringify({ receipt: 'required', receipt_id: batch }),
    });
  }
  const copy = requeuedReceiptCopyId(db, { workId: 'a1', token: '12' });
  assert.equal(copy, receiptCopyRequestId('a1', '12'), '副本 id 与那一行同源');
  assert.equal(addReceiptCopy(db, { workId: 'a1', requestId: copy! }), true);

  // 同一条回执的每一行都看得见这份副本：否则同批的另一行会先判死，顺手把「还在排队」的副本清掉。
  const pending = pendingReceipts(db, T0 + 2 * S);
  assert.equal(pending.length, 2);
  for (const row of pending) assert.deepEqual(row.copies, [copy]);

  // 重复记不重复入账；最多 8 条，最旧的先丢。
  assert.equal(addReceiptCopy(db, { workId: 'a1', requestId: copy! }), true);
  assert.deepEqual([...receiptStateOf(rowOf(db, 'a1').meta).receiptCopies], [copy]);
  for (let index = 0; index < 10; index += 1) {
    addReceiptCopy(db, { workId: 'a1', requestId: receiptCopyRequestId('a1', `n${index}`) });
  }
  const copies = receiptStateOf(rowOf(db, 'a1').meta).receiptCopies;
  assert.equal(copies.length, 8, '封顶 8 条');
  assert.equal(copies.at(-1), receiptCopyRequestId('a1', 'n9'), '最新的在最后');

  // 已送达的行不再追：不给副本 id，也不记副本。
  db.prepare('UPDATE work_items SET delivered_at = ? WHERE id = ?').run(T0 + 3 * S, 'b1');
  assert.equal(requeuedReceiptCopyId(db, { workId: 'b1', token: '12' }), undefined);
  assert.equal(addReceiptCopy(db, { workId: 'b1', requestId: receiptCopyRequestId('b1', '12') }), false);

  // 不归账本管的行（`waived`）同样不记。
  db.prepare("UPDATE work_items SET delivered_at = NULL, meta = json_set(meta, '$.receipt', 'waived') WHERE id = 'b1'").run();
  assert.equal(requeuedReceiptCopyId(db, { workId: 'b1', token: '13' }), undefined);
  assert.equal(addReceiptCopy(db, { workId: 'b1', requestId: receiptCopyRequestId('b1', '13') }), false);

  // 逐行找账本行：副本 id 里的 workId 靠它找到会话（巡检读副本记录时走这个）。
  assert.equal(originConversationOfWork(db, 'a1'), '7');
});
