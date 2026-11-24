/**
 * #506 回执状态机穷举器：把「一条回执 + 它的副本 + 它换过的那把 `:re` + 账本四键」的所有可达形态，用长度 ≤ N 的
 * 事件序列压一遍，每一步都调用**实现自己的判定函数**，断言 6 条不变量。
 *
 * 真货 vs 适配层（适配层只有三处，见 {@link Model} 的头注）：
 *
 * | 环节 | 这里用的 |
 * |---|---|
 * | 判定 | 真 `confirmSharedReceipt`（`confirmReceipt` 就是它） |
 * | 巡检 | 真 `createReceiptSweep`（内部真 `planReceiptStep`）+ 真账本端口 `createDeliveryLedger(...).sweep`（`claim` / `delivered` / `nextCheck` / `exhaust` 全是生产实现） |
 * | 账本 | 真 `node:sqlite` + 真 `work_items` DDL + 真 `receiptStateOf`，四个写口一个都不伪造 |
 * | 底座（`submissions`） | 内存 Map（判定只读 `type` / `status` / `entry` 三列，见 `ReceiptRecord`） |
 * | 「没能送到」note 的落点 | 内存数组（真实现要过 harness 才写得进父会话；写不写由真 `exhaustReceiptsByRequestId` 的返回值决定——它与 note 同一个写者、同一个条件） |
 * | 巡检的 `pending` | 先把 `meta.next_check_at` 拨到「已到点」（生产 60 秒一拍，退避档迟早到点；本穷举器只关心到点那一拍。拨动只改值、不增删键） |
 *
 * 状态维度（穷举器的坐标系）：
 *
 * - 记录状态 `record`：`absent`（底座里没有这条）/ `queued`（排着队）/ `placed`（有 `entry`，进了转录）/ `dead`（终态无 `entry`）
 * - 副本维度 `copies`：`none` / `someQueued`（至少一条副本还在排队）/ `allDead`（有副本，但都不排队了）
 * - 是否换过 key `re`：`no` / `yes`
 * - 账本态 `ledger`：`required` / `exhausted` / `delivered`
 *
 * 事件语义见 {@link EVENT_DOC}。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import test, { after } from 'node:test';

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-receipt-exhaustive-'));
process.env.PI_BOT_DATA = scratch;

const { createWorkItemsSchema } = await import('../src/runtime/work-items-write.js');
const { createWorkItemEventsSchema } = await import('../src/runtime/work-status.js');
const { createReceiptSweep, RECEIPT_GIVE_UP_MS, SWEEP_INTERVAL_MS } = await import(
  '../src/runtime/delivery-sweep.js'
);
const { confirmSharedReceipt } = await import('../src/runtime/delivery-confirm.js');
const ledger = await import('../src/runtime/delivery-ledger.js');
const workIds = await import('../src/runtime/work-ids.js');

type ReceiptRecord = import('../src/runtime/delivery-confirm.js').ReceiptRecord;
type ReceiptVerdict = import('../src/runtime/delivery-confirm.js').ReceiptVerdict;
type ReceiptStateOfRow = import('../src/runtime/delivery-ledger.js').ReceiptStateOfRow;

after(() => {
  fs.rmSync(scratch, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------------------------------------------
// 坐标系
// ---------------------------------------------------------------------------------------------------------------

/** 这条回执的终态时刻（账本的 `completed_at`；退避档与放弃时刻都从它算）。 */
const T0 = 1_700_000_000_000;
const WORK = 'sa-exhaustive-506';
/** 这条回执真正交出去的 id（首交用的就是它；`:re` 是唯一的重交 key）。 */
const BASE = workIds.subagentReportRequestId(WORK);
const RETRY = workIds.receiptRetryRequestId(BASE);

type RecordState = 'absent' | 'queued' | 'placed' | 'dead';
type CopiesState = 'none' | 'someQueued' | 'allDead';
type LedgerState = 'required' | 'exhausted' | 'delivered';

/**
 * 事件。每一个都是「世界上发生的一件事」，不是账本的判定：
 *
 * | 事件 | 语义 |
 * |---|---|
 * | `submit` | 终态那一刻账本把回执交进父会话（父会话忙 → 底座记一条 `queued`）；同一个 id 再交一次是 D42 幂等 |
 * | `queue` | 一拍过去（60 秒），队列还没轮到它：底座与账本都不许动 |
 * | `place` | 底座把**原 id**（没有则最新副本）放进转录：`queued` → `placed`（有 `entry`） |
 * | `stop` | 用户点停止：`queued` 的那条被结算成 `unanswered`（`dead`，无 `entry`）；已 `placed` 的撤不回来 |
 * | `requeue` | 停止之后「恢复队列」把刚被撤的那条重新入队，id 是 `receipt-copy:<workId>:<token>`，并记进 `meta.receipt_copies` |
 * | `sweepTick` | 真巡检一拍（判定 → 盖章 / 再交 / 放弃） |
 * | `deadline15m` | 时钟推到 `completed_at + 15 分钟` 那一刻（账本一个字都不写；下一步巡检才落定） |
 * | `retryRe` | 巡检换 key：真 `claimReceipt` 赢了才把 `:re` 交出去（只一次） |
 * | `batchPartialPlace` | 一批里**别的行 / 副本**那条先落地：只有副本有 `entry`，原 id 还没有（#506 的共享证据路径） |
 */
const EVENTS = [
  'submit',
  'queue',
  'place',
  'stop',
  'requeue',
  'sweepTick',
  'deadline15m',
  'retryRe',
  'batchPartialPlace',
] as const;
type Event = (typeof EVENTS)[number];

const EVENT_DOC: Record<Event, string> = {
  submit: '终态首交（父会话忙 → queued）',
  queue: '一拍过去，队列还没轮到它',
  place: '原 id（或最新副本）进转录',
  stop: '点停止：queued → unanswered（dead）',
  requeue: '停止后重新入队 → receipt-copy:*（记进 meta.receipt_copies）',
  sweepTick: '真巡检一拍',
  deadline15m: '时钟推到 completed_at + 15 分钟',
  retryRe: '真 claimReceipt 换 key，交 :re',
  batchPartialPlace: '批里另一条（副本）先落地',
};

/**
 * 一条序列的模型。
 *
 * 适配层就三处：底座是内存 Map（`records`）、note 落点是内存数组（`notes`）、巡检 `pending` 拨一下到期日。
 * 其余（账本四键、`delivered_at`、判定、巡检、放弃的条件更新）全在真实现里。
 */
interface Model {
  /** 注入的墙钟。 */
  now: number;
  /** 底座里的提交记录：`requestId → ReceiptRecord`（没有 = 底座从没收到过这条提交）。 */
  readonly records: Map<string, ReceiptRecord>;
  /** 记录 key → 副本 token（真实现里是「被撤那一条的 submission id」；同一 token 得同一个副本 id）。 */
  readonly tokens: Map<string, string>;
  /** 最近一次被 `stop` 撤掉的那条记录（`requeue` 的 token 来源）。 */
  withdrawn?: string;
  /** 写过的 `report-exhausted:` note id（同一 id 写两次会被 D42 吃掉，据此断言 note 幂等）。 */
  readonly notes: string[];
  /** 这一拍巡检在「有副本还在排队」的时候落了放弃 → 不变量 2 的账本证据。 */
  exhaustWhileQueued: boolean;
  /** 上一次巡检之后又落了地的 `entry`（此时账本还没机会回滚，属于合法窗口）。 */
  landingSinceSweep: boolean;
  /** 这条序列的巡检（与生产同一次 `start()` 之后复用同一个实例一样）。 */
  sweep?: ReturnType<typeof createReceiptSweep>;
}

// ---------------------------------------------------------------------------------------------------------------
// 库
// ---------------------------------------------------------------------------------------------------------------

let db: DatabaseSync;
let stmtRow: StatementSync;
let stmtRawRow: StatementSync;
let stmtRestore: StatementSync;
let stmtDelete: StatementSync;
let stmtInsert: StatementSync;
let stmtSetDue: StatementSync;

function freshDb(): DatabaseSync {
  // 内存库：一条序列一个形状，不落盘也不会互相串。
  const handle = new DatabaseSync(':memory:');
  createWorkItemsSchema(handle);
  createWorkItemEventsSchema(handle);
  return handle;
}

/** 一条 `subagent` 工单行终态那一刻的形状：`status='completed'` + `meta.receipt='required'` + 没盖章。 */
function newModel(): Model {
  stmtDelete.run();
  stmtInsert.run(
    WORK,
    `分身 ${WORK}`,
    '穷举器：一条回执的全部形态。',
    T0,
    T0,
    T0,
    JSON.stringify({ [ledger.RECEIPT_META_KEY]: 'required' }),
  );
  return {
    now: T0,
    records: new Map(),
    tokens: new Map(),
    notes: [],
    exhaustWhileQueued: false,
    landingSinceSweep: false,
  };
}

/** 一行读出来的样子：`meta` 用真 `receiptStateOf` 解（四个键的口径与生产同一份代码）。 */
interface RowView {
  readonly deliveredAt: number | null;
  readonly meta: Record<string, unknown>;
  readonly state: ReceiptStateOfRow;
}

function rowView(): RowView {
  const row = stmtRow.get(WORK) as unknown as { delivered_at: number | null; meta: string };
  const parsed: unknown = JSON.parse(row.meta);
  const meta = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : {};
  return { deliveredAt: row.delivered_at, meta, state: ledger.receiptStateOf(row.meta) };
}

function ledgerStateOf(view: RowView): LedgerState {
  if (view.deliveredAt !== null) return 'delivered';
  return view.state.receipt === 'exhausted' ? 'exhausted' : 'required';
}

function recordStateOf(model: Model, requestId: string): RecordState {
  const record = model.records.get(requestId);
  if (record === undefined) return 'absent';
  if (record.entry !== undefined) return 'placed';
  return record.status === 'queued' ? 'queued' : 'dead';
}

function copiesStateOf(model: Model, view: RowView): CopiesState {
  const copies = view.state.receiptCopies;
  if (copies.length === 0) return 'none';
  return copies.some((copy) => model.records.get(copy)?.status === 'queued') ? 'someQueued' : 'allDead';
}

/** 第三个维度：账本里已经换过那把 `:re`（`receipt_id` 是 `:re`，或底座里有它的记录）。 */
function usedReOf(model: Model, view: RowView): 'no' | 'yes' {
  return view.state.receiptId === RETRY || model.records.has(RETRY) ? 'yes' : 'no';
}

/** 这一行的形态（报告与转移表用的标签）。 */
function labelOf(model: Model, view: RowView): string {
  const requestId = view.state.receiptId ?? BASE;
  return `record=${recordStateOf(model, requestId)} copies=${copiesStateOf(model, view)}`
    + ` re=${usedReOf(model, view)} ledger=${ledgerStateOf(view)}`;
}

/**
 * 整张回执的证据：`receipt_id` 那条记录 + 它的副本 + 它换过的那把 `:re`（与 `pendingReceipts` 取并集的口径一致）。
 *
 * `verdict` 是**真判定**：`confirmSharedReceipt` 拿到同一份证据给的答案。不变量 1 / 2 在这一层断言。
 */
function evidenceOf(model: Model, view: RowView) {
  const requestId = view.state.receiptId ?? BASE;
  const record = model.records.get(requestId);
  const copies = view.state.receiptCopies;
  const copyRecords = copies.map((copy) => model.records.get(copy));
  const retryRecord = model.records.get(RETRY);
  // 自己就是那把 `:re` 时「换过 key」的信息没有意义（与 `confirmSharedReceipt` 同一个口径）。
  const retry =
    requestId === RETRY || retryRecord === undefined ? undefined : { requestId: RETRY, record: retryRecord };
  const verdict: ReceiptVerdict = confirmSharedReceipt({
    requestId,
    record,
    ...(retry === undefined ? {} : { retry }),
    copies: copyRecords,
    now: model.now,
  });
  const hasEntry =
    record?.entry !== undefined ||
    retry?.record?.entry !== undefined ||
    copyRecords.some((copy) => copy?.entry !== undefined);
  const hasQueued =
    record?.status === 'queued' ||
    retry?.record?.status === 'queued' ||
    copyRecords.some((copy) => copy?.status === 'queued');
  return { requestId, record, copies, copyRecords, retry, verdict, hasEntry, hasQueued };
}

function describeEvidence(evidence: ReturnType<typeof evidenceOf>): string {
  const show = (record: ReceiptRecord | undefined): string =>
    record === undefined ? 'absent' : `${record.status}${record.entry === undefined ? '' : '+entry'}`;
  return [
    `id=${evidence.requestId}`,
    `record=${show(evidence.record)}`,
    `retry=${evidence.retry === undefined ? '-' : show(evidence.retry.record)}`,
    `copies=[${evidence.copyRecords.map((copy) => show(copy)).join(' ')}]`,
  ].join(' ');
}

// ---------------------------------------------------------------------------------------------------------------
// 事件
// ---------------------------------------------------------------------------------------------------------------

function queuedRecord(type: ReceiptRecord['type'] = 'input'): ReceiptRecord {
  return { type, status: 'queued' };
}

function placedRecord(record: ReceiptRecord): ReceiptRecord {
  return {
    type: record.type,
    status: 'placed',
    entry: { kind: 'app.bot-message', data: { text: `回执正文（${WORK}）` } },
  };
}

/** 被撤掉的 `queued` 从来没有 `entry`（`unanswered` 是终态、记录是死的）。 */
function deadRecord(record: ReceiptRecord): ReceiptRecord {
  return { type: record.type, status: 'unanswered', reason: 'aborted' };
}

function tokenFor(model: Model, requestId: string): string {
  const existing = model.tokens.get(requestId);
  if (existing !== undefined) return existing;
  const token = `c${model.tokens.size + 1}`;
  model.tokens.set(requestId, token);
  return token;
}

/** 让底座里的这一条进转录。只对 `queued` 生效（`placed` / `dead` 的记录不会再进转录）。 */
function land(model: Model, requestId: string): boolean {
  const record = model.records.get(requestId);
  if (record === undefined || record.status !== 'queued') return false;
  model.records.set(requestId, placedRecord(record));
  model.landingSinceSweep = true;
  return true;
}

/** 「先原 id，再最新副本」——巡检与底座都按这条优先级处理一条回执。 */
function targetsOf(model: Model, view: RowView): string[] {
  return [view.state.receiptId ?? BASE, ...[...view.state.receiptCopies].reverse()];
}

/**
 * 巡检：真 `createReceiptSweep` + 真账本端口（`createDeliveryLedger(...).sweep`，与生产同一份实现）。
 *
 * 只有 `pending`（拨到期日 + 真 `pendingReceipts`）与 `record`（读内存底座）是这里的；`now` / timer / log 是注入的。
 * `exhaust` 端口在真实现外面多记一笔：放弃落定时账本里还有没有副本在排队（不变量 2 的账本证据）。
 */
function sweepFor(model: Model): ReturnType<typeof createReceiptSweep> {
  if (model.sweep !== undefined) return model.sweep;
  const ledgerApi = ledger.createDeliveryLedger({
    db,
    now: () => model.now,
    // 交付形状与首交确认这条穷举器用不到（它从「终态那一刻」开始，首交由 `submit` 事件代表）。
    shape: {
      terminal: async () => {
        throw new Error('穷举器不交付形状');
      },
      cancel: async () => {
        throw new Error('穷举器不交付形状');
      },
      routine: async () => {
        throw new Error('穷举器不交付形状');
      },
    },
    receiptOf: () => undefined,
    ticketOf: async () => undefined,
    record: async () => undefined,
    recordById: async (requestId) => model.records.get(requestId),
    // 巡检的真重交（`WorkReceipts.resubmitReceipt`）要过 harness；这里只落「底座多了一条 queued 记录」这一半，
    // 另一半（行的形状、来源会话）不是本穷举器的判定对象。
    resubmit: async (input) => {
      if (!model.records.has(input.requestId)) model.records.set(input.requestId, queuedRecord());
    },
    exhaust: async (input) => {
      const exhaustedWorkIds = ledger.exhaustReceiptsByRequestId(db, input.requestId, input.expectedCopies);
      if (exhaustedWorkIds.length === 0) return;
      // 放弃落定了：这一刻账本里可不许还有「排着队的副本」（那样它还能送达）。
      const copies = ledger.readReceiptState(db, WORK)?.receiptCopies ?? [];
      if (copies.some((copy) => model.records.get(copy)?.status === 'queued')) model.exhaustWhileQueued = true;
      // note 的落点：真实现用 `report-exhausted:<workId>`（批 ≥2 行用批 id），同 id 重放被 D42 吃掉。
      const noteId =
        exhaustedWorkIds.length >= 2
          ? workIds.reportExhaustedRequestId(ledger.retryBaseOf(input.requestId))
          : workIds.reportExhaustedRequestId(input.workId);
      if (!model.notes.includes(noteId)) model.notes.push(noteId);
    },
    log: (message, error) => {
      throw error instanceof Error ? error : new Error(message);
    },
  });
  const sweep = createReceiptSweep({
    ...ledgerApi.sweep,
    now: () => model.now,
    pending: async () => {
      // 适配层：把这一行的到期日拨到「已到点」（生产 60 秒一拍，退避档迟早到点）。只改值、不增删键。
      stmtSetDue.run(model.now - 1, WORK);
      return ledger.pendingReceipts(db, model.now);
    },
    setTimer: () => undefined,
    clearTimer: () => undefined,
    log: (message, error) => {
      // 巡检内部逐行 catch 会吞错：这里让它冒出来，变成一次测试失败而不是悄悄放过。
      throw error instanceof Error ? error : new Error(message);
    },
  });
  model.sweep = sweep;
  return sweep;
}

async function applyEvent(model: Model, event: Event): Promise<void> {
  switch (event) {
    case 'submit': {
      if (model.records.has(BASE)) return; // D42：同一个 id 再交，底座交回第一条
      if (!ledger.setReceiptId(db, WORK, BASE)) return; // 账本不再追这一行（已盖章 / 已 waive）
      model.records.set(BASE, queuedRecord()); // 父会话忙 → 底座记一条排队
      return;
    }
    case 'queue': {
      model.now += SWEEP_INTERVAL_MS; // 一拍过去，队列还没轮到它：底座与账本都不许动
      return;
    }
    case 'place': {
      for (const requestId of targetsOf(model, rowView())) if (land(model, requestId)) return;
      return;
    }
    case 'batchPartialPlace': {
      for (const requestId of [...rowView().state.receiptCopies].reverse()) if (land(model, requestId)) return;
      return;
    }
    case 'stop': {
      for (const requestId of targetsOf(model, rowView())) {
        const record = model.records.get(requestId);
        // 已 `placed` 的撤不回来（`abort()` 对它是 `already_placed`）。
        if (record === undefined || record.status !== 'queued') continue;
        model.records.set(requestId, deadRecord(record));
        model.withdrawn = requestId;
        return;
      }
      return;
    }
    case 'requeue': {
      const withdrawn = model.withdrawn;
      if (withdrawn === undefined) return;
      const copyId = ledger.requeuedReceiptCopyId(db, { workId: WORK, token: tokenFor(model, withdrawn) });
      if (copyId === undefined) return; // 账本不再追这一行：队列恢复投普通消息，不带 id
      assert.equal(
        ledger.addReceiptCopy(db, { workId: WORK, requestId: copyId }),
        true,
        `账本还在追的行必须记下副本 ${copyId}`,
      );
      if (!model.records.has(copyId)) model.records.set(copyId, queuedRecord());
      return;
    }
    case 'retryRe': {
      const view = rowView();
      const receiptId = view.state.receiptId;
      if (receiptId === undefined) return; // 巡检从不发第一条
      if (model.records.has(RETRY)) return; // `:re` 只一次（D42）
      // 适配层：换 key 在生产里**只由判定发起**（`planReceiptStep` 的 `submit` + `claimReceipt`）。这里同样要求判定
      // 说 `retry`——否则会造出「原 id 已经有 entry、账本却把 `receipt_id` 换成 `:re`」这种实现永远不产生的对账
      // 错位状态，把不变量判成违规（穷举器自己制造的假反例）。
      if (evidenceOf(model, view).verdict.action !== 'retry') return;
      // 真 CAS：抢不到（`receipt_attempts` 已 1、或行已盖章、或回执已放弃）就不交。
      if (!ledger.claimReceipt(db, { workId: WORK, expectedReceiptId: receiptId, requestId: RETRY })) return;
      model.records.set(RETRY, queuedRecord());
      return;
    }
    case 'deadline15m': {
      model.now = T0 + RECEIPT_GIVE_UP_MS; // 时钟跨过放弃时刻；账本一个字都不写
      return;
    }
    case 'sweepTick': {
      await sweepFor(model).scanOnce();
      model.landingSinceSweep = false;
      return;
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------
// 不变量
// ---------------------------------------------------------------------------------------------------------------

interface Violation {
  readonly invariant: string;
  readonly detail: string;
  readonly events: readonly Event[];
  readonly steps: readonly string[];
}

function report(violation: Violation): void {
  const bucket = violations.get(violation.invariant) ?? { count: 0, examples: [] };
  bucket.count += 1;
  if (bucket.examples.length < 2) bucket.examples.push(violation);
  violations.set(violation.invariant, bucket);
}

/**
 * 6 条不变量，每一步都查一遍。
 *
 * | # | 不变量 | 查在哪一层 |
 * |---|---|---|
 * | 1 | 任一条有 `entry` → `delivered`，绝不 `exhausted` | 判定层每一步；账本层在巡检之后与序列末尾 |
 * | 2 | 任一 `queued` → 绝不 `exhausted` | 判定层每一步；账本层看「放弃落定那一刻还有没有副本在排队」 |
 * | 3 | `exhausted` 之后落地 → 必须回滚 `delivered` | 落地之后的下一拍巡检 |
 * | 4 | 同一 workId 上送达与放弃不能同时生效 | 账本层每一步 |
 * | 5 | `meta` 的 `receipt` / `receipt_id` / `receipt_copies` / `next_check_at` 不被任何路径吃掉 | 键与值每一步 |
 * | 6 | 同一序列重复执行不改变终态 | 序列末尾整段重放 |
 */
function checkAfterEvent(
  model: Model,
  event: Event,
  view: RowView,
  before: { readonly keys: ReadonlySet<string>; readonly copies: readonly string[]; readonly ledger: LedgerState },
  events: readonly Event[],
  steps: readonly string[],
): void {
  const evidence = evidenceOf(model, view);
  const fail = (invariant: string, detail: string): void => report({ invariant, detail, events, steps });
  const ledgerState = ledgerStateOf(view);

  // 1 / 2 判定层：真函数给的答案必须与证据一致。
  if (evidence.hasEntry && evidence.verdict.action !== 'stamp') {
    fail('1', `有 entry 但判定是 ${evidence.verdict.action}（${describeEvidence(evidence)}）`);
  }
  if (!evidence.hasEntry && evidence.hasQueued && evidence.verdict.action !== 'observe') {
    fail('2', `有 queued 且没 entry，判定却是 ${evidence.verdict.action}（${describeEvidence(evidence)}）`);
  }

  // 2 账本层：放弃落定那一刻还有副本在排队。
  if (model.exhaustWhileQueued) {
    model.exhaustWhileQueued = false;
    fail('2', '巡检在「副本还在排队」时把这条回执放弃了');
  }

  if (event === 'sweepTick' && before.ledger === 'exhausted' && evidence.hasEntry) {
    observations.add('不变量 3 真被走过：exhausted 之后副本落地，这一拍巡检把账本连同 receipt 一起回滚成 delivered');
  }

  // 1 / 3 账本层：巡检跑过之后，有 entry 就必须是 delivered（放弃过的行要回滚）。
  if (event === 'sweepTick' && evidence.hasEntry && ledgerState !== 'delivered') {
    fail('3', `落地之后这一拍没有回滚（ledger=${ledgerState}，delivered_at=${String(view.deliveredAt)}）`);
  }

  // 4 送达与放弃不能同时生效。
  if (view.deliveredAt !== null && view.state.receipt === 'exhausted') {
    fail('4', 'delivered_at 已写、meta.receipt 还是 exhausted（同一个 workId 上两个终态同时挂着）');
  }
  if (model.notes.length > 1) {
    fail('4', `「没能送到」note 写了 ${model.notes.length} 条（${model.notes.join(', ')}）`);
  }
  if (model.notes.length > 0 && evidence.hasEntry && ledgerState === 'exhausted' && !model.landingSinceSweep) {
    fail('4', '「没能送到」note 已写、回执正文也进了转录，账本却还停在 exhausted');
  }

  // 5 meta 四键不被吃掉（键在就必须还在；副本表不许丢旧 id）。
  const keysAfter = new Set(Object.keys(view.meta));
  for (const key of before.keys) {
    if (!keysAfter.has(key)) fail('5', `meta.${key} 在这一步被吃掉了`);
  }
  const copiesAfter = view.state.receiptCopies;
  for (const copy of before.copies) {
    if (!copiesAfter.includes(copy) && copiesAfter.length < ledger.RECEIPT_COPY_LIMIT) {
      fail('5', `meta.${ledger.RECEIPT_COPIES_META_KEY} 丢了 ${copy}`);
    }
  }
  const receiptId = view.state.receiptId;
  if (receiptId !== undefined && receiptId !== BASE && receiptId !== RETRY) {
    fail('5', `receipt_id 变成了 ${receiptId}（只允许 ${BASE} 或它的 :re）`);
  }
}

/** 账本终态：不变量 6 比较的就是这几项（回执侧的收口；底座侧允许继续变化）。 */
function ledgerTuple(model: Model): string {
  const view = rowView();
  return JSON.stringify({
    deliveredAt: view.deliveredAt,
    receipt: view.state.receipt ?? null,
    receiptId: view.state.receiptId ?? null,
    notes: model.notes,
  });
}

// ---------------------------------------------------------------------------------------------------------------
// 状态图的节点操作（BFS 用）
// ---------------------------------------------------------------------------------------------------------------

interface RowSnapshot {
  readonly meta: string;
  readonly deliveredAt: number | null;
}

function snapshotRow(): RowSnapshot {
  const row = stmtRawRow.get(WORK) as unknown as { delivered_at: number | null; meta: string };
  return { meta: row.meta, deliveredAt: row.delivered_at };
}

function restoreRow(snapshot: RowSnapshot): void {
  stmtRestore.run(snapshot.meta, snapshot.deliveredAt, WORK);
}

function cloneModel(source: Model): Model {
  return {
    now: source.now,
    records: new Map(source.records),
    tokens: new Map(source.tokens),
    ...(source.withdrawn === undefined ? {} : { withdrawn: source.withdrawn }),
    notes: [...source.notes],
    exhaustWhileQueued: false,
    landingSinceSweep: source.landingSinceSweep,
  };
}

/**
 * 状态的规范形式（BFS 去重用）。`next_check_at` 只记「在不在」：它的值由 `completed_at` 与 `now` 推出来、每拍都被
 * 巡检重写，不构成新的行为分支。时钟只记「有没有跨过放弃时刻」——同样只通过那一个比较影响判定。
 */
function stateKey(model: Model): string {
  const view = rowView();
  return JSON.stringify({
    phase: model.now >= T0 + RECEIPT_GIVE_UP_MS ? 'past15' : 'pre15',
    ledger: ledgerStateOf(view),
    receipt: view.state.receipt ?? null,
    receiptId: view.state.receiptId ?? null,
    nextCheck: view.state.nextCheckAt !== undefined,
    copies: view.state.receiptCopies,
    records: [...model.records.keys()].sort().map((id) => `${id}=${recordStateOf(model, id)}`),
    tokens: [...model.tokens.entries()].sort(),
    withdrawn: model.withdrawn ?? null,
    notes: model.notes,
    landingSinceSweep: model.landingSinceSweep,
  });
}

// ---------------------------------------------------------------------------------------------------------------
// 不变量 6 与「序列末尾」：对「一条走法走到底」的收口检查
// ---------------------------------------------------------------------------------------------------------------

/**
 * 走到这一步之后的收口检查（每一步都查的 6 条之外）：
 *
 * - 不变量 1 的账本侧：有 `entry` 就绝不许停在 `exhausted`（落地之后还没扫过的那一拍是合法窗口，见不变量 3）。
 * - 不变量 6：终态是吸收态时，把这条走法整段重放一遍，回执侧的收口（`delivered_at` / `receipt` / `receipt_id` /
 *   note 条数）不许变。
 */
async function checkTerminal(model: Model, events: readonly Event[], steps: readonly string[]): Promise<void> {
  const snapshot = snapshotRow();
  try {
    const view = rowView();
    const evidence = evidenceOf(model, view);
    const ledgerState = ledgerStateOf(view);
    if (evidence.hasEntry && !model.landingSinceSweep && ledgerState !== 'delivered') {
      report({
        invariant: '1',
        detail: `走到这里账本是 ${ledgerState}，但回执已经进了转录`,
        events,
        steps,
      });
    }

    if (ledgerState !== 'delivered' && !(ledgerState === 'exhausted' && !model.landingSinceSweep)) return;
    replays += 1;
    const tupleBefore = ledgerTuple(model);
    const hasEntryBefore = evidence.hasEntry;
    // 重放跑在**克隆体**上：底座是内存 Map，直接在原模型上重放会把它一起改掉（BFS 的父状态就被污染了）。
    const probe = cloneModel(model);
    for (const event of events) await applyEvent(probe, event);
    const tupleAfter = ledgerTuple(probe);
    const hasEntryAfter = evidenceOf(probe, rowView()).hasEntry;
    if (ledgerState === 'delivered' && tupleAfter !== tupleBefore) {
      report({ invariant: '6', detail: `重放改变了送达终态：${tupleBefore} → ${tupleAfter}`, events, steps });
    }
    if (ledgerState === 'exhausted' && !hasEntryAfter && !hasEntryBefore && tupleAfter !== tupleBefore) {
      report({ invariant: '6', detail: `重放改了放弃终态且没有新证据：${tupleBefore} → ${tupleAfter}`, events, steps });
    }
  } finally {
    restoreRow(snapshot);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// 跑
// ---------------------------------------------------------------------------------------------------------------

/** 序列穷举的长度上限（9 个事件的 4 次方 = 6561 条，加上更短的共 7380 条，跑得动）。 */
const MAX_LENGTH = 4;
/**
 * 状态图穷举的上限。为什么还要第二条腿：有些形态**走 4 步到不了**——`ledger=exhausted` 只在「停掉 → 跨过 15 分钟
 * → 巡检放弃」之后才出现（4 步），它之后的转移（迟到落地 → 回滚）在第 5 步以后。所以序列穷举之外再按**状态**做一次
 * BFS：同一个状态只展开一次，深度不再受组合数约束。
 */
const MAX_DEPTH = 14;
const MAX_STATES = 4000;
const INITIAL_LABEL = 'record=absent copies=none re=no ledger=required';

const transitions = new Set<string>();
const reachable = new Set<string>();
const observations = new Set<string>();
const violations = new Map<string, { count: number; examples: Violation[] }>();
let sequences = 0;
let replays = 0;
let identityQueue = 0;

function resetRun(): void {
  transitions.clear();
  reachable.clear();
  observations.clear();
  violations.clear();
  sequences = 0;
  replays = 0;
  identityQueue = 0;
}

async function runSequence(events: readonly Event[]): Promise<void> {
  sequences += 1;
  const model = newModel();
  const opening = labelOf(model, rowView());
  assert.equal(opening, INITIAL_LABEL, '初始形态与报告里的坐标系一致');
  const steps: string[] = [opening];
  reachable.add(opening);
  for (const event of events) {
    const beforeView = rowView();
    const before = {
      label: labelOf(model, beforeView),
      keys: new Set(Object.keys(beforeView.meta)),
      copies: beforeView.state.receiptCopies,
      ledger: ledgerStateOf(beforeView),
    };
    await applyEvent(model, event);
    const afterView = rowView();
    const after = labelOf(model, afterView);
    reachable.add(after);
    transitions.add(`${before.label} | ${event} | ${after}`);
    if (event === 'queue') {
      if (after === before.label) identityQueue += 1;
      else observations.add(`queue 事件改变了状态：${before.label} → ${after}`);
    }
    if (ledgerStateOf(afterView) === 'exhausted' && evidenceOf(model, afterView).hasQueued) {
      observations.add(
        '可达状态：账本已 exhausted、仍有副本在排队（设计上接受：CAS 挡住「先登记后放弃」，副本落地时按 rollback 翻回送达）',
      );
    }
    steps.push(`${after}  ←  ${event}（${EVENT_DOC[event]}）`);
    checkAfterEvent(model, event, afterView, before, events, steps);
  }
  await checkTerminal(model, events, steps);
}

/** 长度 ≤ `MAX_LENGTH` 的全部序列（按长度递增：第一个反例就是最短的那个）。 */
function* sequencesUpTo(length: number): Generator<Event[]> {
  for (let size = 1; size <= length; size += 1) {
    const total = EVENTS.length ** size;
    for (let index = 0; index < total; index += 1) {
      let rest = index;
      const sequence: Event[] = [];
      for (let position = 0; position < size; position += 1) {
        sequence.push(EVENTS[rest % EVENTS.length]!);
        rest = Math.floor(rest / EVENTS.length);
      }
      yield sequence;
    }
  }
}

interface GraphStats {
  states: number;
  edges: number;
  depth: number;
  truncated: boolean;
}

/** 按**状态**穷举：同一个状态只展开一次，9 个事件全试；深度到 `MAX_DEPTH` 或状态数到 `MAX_STATES` 为止。 */
async function runGraph(): Promise<GraphStats> {
  const root = newModel();
  const queue: Array<{ model: Model; row: RowSnapshot; depth: number; path: Event[]; steps: string[] }> = [
    { model: root, row: snapshotRow(), depth: 0, path: [], steps: [labelOf(root, rowView())] },
  ];
  const seen = new Set<string>([stateKey(root)]);
  reachable.add(labelOf(root, rowView()));
  let edges = 0;
  let depth = 0;
  let truncated = false;
  for (let index = 0; index < queue.length; index += 1) {
    const node = queue[index]!;
    restoreRow(node.row);
    const beforeView = rowView();
    const before = {
      label: labelOf(node.model, beforeView),
      keys: new Set(Object.keys(beforeView.meta)),
      copies: beforeView.state.receiptCopies,
      ledger: ledgerStateOf(beforeView),
    };
    for (const event of EVENTS) {
      restoreRow(node.row);
      const child = cloneModel(node.model);
      await applyEvent(child, event);
      edges += 1;
      const afterView = rowView();
      const after = labelOf(child, afterView);
      transitions.add(`${before.label} | ${event} | ${after}`);
      const steps = [...node.steps, `${after}  ←  ${event}（${EVENT_DOC[event]}）`];
      const path = [...node.path, event];
      checkAfterEvent(child, event, afterView, before, path, steps);
      const key = stateKey(child);
      if (seen.has(key)) continue;
      if (node.depth + 1 > MAX_DEPTH || seen.size >= MAX_STATES) {
        truncated = true;
        continue;
      }
      seen.add(key);
      reachable.add(after);
      depth = Math.max(depth, node.depth + 1);
      const row = snapshotRow();
      await checkTerminal(child, path, steps);
      restoreRow(row);
      queue.push({ model: child, row, depth: node.depth + 1, path, steps });
      restoreRow(node.row);
    }
    restoreRow(node.row);
  }
  return { states: seen.size, edges, depth, truncated };
}

// ---------------------------------------------------------------------------------------------------------------
// 报告
// ---------------------------------------------------------------------------------------------------------------

function printHeader(lines: readonly string[]): void {
  console.log(['', ...lines.map((line) => `[穷举器] ${line}`)].join('\n'));
}

function printTransitions(skip: ReadonlySet<string> = new Set()): void {
  console.log('[穷举器] 转移表（按事件分组，去重后的 from → to；恒等转移折叠成计数）：');
  for (const event of EVENTS) {
    const pairs = [...transitions]
      .filter((entry) => entry.split(' | ')[1] === event && !skip.has(entry))
      .map((entry) => entry.split(' | ') as [string, string, string])
      .sort();
    const changed = pairs.filter(([from, , to]) => from !== to);
    console.log(`  ${event}（${EVENT_DOC[event]}）: ${changed.length} 条转移，${pairs.length - changed.length} 条恒等`);
    for (const [from, , to] of changed) console.log(`    ${from}  →  ${to}`);
  }
  if (observations.size > 0) {
    console.log('[穷举器] 观测：');
    for (const observation of observations) console.log(`  - ${observation}`);
  }
}

function printInvariantsAndAssert(): void {
  for (const invariant of ['1', '2', '3', '4', '5', '6']) {
    const bucket = violations.get(invariant);
    if (bucket === undefined) {
      console.log(`[穷举器] 不变量 ${invariant}：成立（0 条违规）`);
      continue;
    }
    console.log(`[穷举器] 不变量 ${invariant}：违规 ${bucket.count} 条，最小反例：`);
    for (const example of bucket.examples) {
      console.log(`  事件序列：${example.events.join(' → ')}`);
      console.log(`  原因：${example.detail}`);
      console.log(`  每步状态：\n    ${example.steps.join('\n    ')}`);
    }
  }
  const failing = [...violations.keys()].sort();
  assert.deepEqual(
    failing,
    [],
    `不变量违规：${failing.map((key) => `${key}（${violations.get(key)!.count} 条）`).join('、')}`,
  );
}

function initDb(): void {
  db = freshDb();
  stmtRawRow = db.prepare('SELECT delivered_at, meta FROM work_items WHERE id = ?');
  stmtRow = stmtRawRow;
  stmtDelete = db.prepare('DELETE FROM work_items');
  stmtInsert = db.prepare(
    `INSERT INTO work_items (
       id, kind, owner_bot_id, executor_bot_id, origin_conversation_id,
       status, title, result, error, turns, resume_round,
       created_at, updated_at, completed_at, delivered_at, meta
     ) VALUES (?, 'subagent', 'pi-bot-x', 'pi-bot-x', 'dm:1', 'completed', ?, ?, '', 3, 0, ?, ?, ?, NULL, ?)`,
  );
  stmtRestore = db.prepare('UPDATE work_items SET meta = ?, delivered_at = ? WHERE id = ?');
  stmtSetDue = db.prepare(
    `UPDATE work_items SET meta = json_set(meta, '$.${ledger.NEXT_CHECK_AT_META_KEY}', ?)
      WHERE id = ? AND json_extract(meta, '$.${ledger.NEXT_CHECK_AT_META_KEY}') IS NOT NULL`,
  );
}

// ---------------------------------------------------------------------------------------------------------------
// 用例
// ---------------------------------------------------------------------------------------------------------------

test(`回执状态机穷举（1/2）：长度 ≤ ${MAX_LENGTH} 的所有事件序列`, async () => {
  initDb();
  resetRun();

  let combinations = 0;
  const perLength: number[] = [];
  for (let size = 1; size <= MAX_LENGTH; size += 1) {
    combinations += EVENTS.length ** size;
    perLength.push(EVENTS.length ** size);
  }
  for (const sequence of sequencesUpTo(MAX_LENGTH)) await runSequence(sequence);

  printHeader([
    `状态集合：record 4（absent/queued/placed/dead）× copies 3（none/someQueued/allDead）`
      + ` × re 2（no/yes）× ledger 3（required/exhausted/delivered）= 名义 ${4 * 3 * 2 * 3} 态，`
      + `这些序列实际走到 ${reachable.size} 态`,
    `事件集合：${EVENTS.map((event) => `${event}（${EVENT_DOC[event]}）`).join('；')}`,
    `序列长度上限 ${MAX_LENGTH}，组合数 ${combinations}（${perLength.join(' + ')}），实际跑了 ${sequences} 条，`
      + `终态重放 ${replays} 次，「queue 事件恒等」${identityQueue} 次`,
  ]);
  printTransitions();
  printInvariantsAndAssert();
});

test(`回执状态机穷举（2/2）：按状态 BFS（深度 ≤ ${MAX_DEPTH}），补上 4 步以上才可达的形态`, async () => {
  initDb();
  resetRun();
  const phaseOne = new Set(transitions);
  const stats = await runGraph();

  printHeader([
    `状态图：访问 ${stats.states} 个状态、${stats.edges} 条边、最短路径最长 ${stats.depth} 步`
      + `${stats.truncated ? `（到上限：深度 ${MAX_DEPTH} / 状态 ${MAX_STATES}）` : '（已收敛：没有新状态）'}，`
      + `终态重放 ${replays} 次`,
    `状态集合：这半边实际走到 ${reachable.size} 态（与 1/2 的并集）`,
  ]);
  console.log('[穷举器] 新增转移（序列穷举没覆盖到的）：');
  const phaseOneOnly = new Set([...phaseOne].filter((entry) => !transitions.has(entry)));
  for (const stale of phaseOneOnly) transitions.delete(stale);
  printTransitions();
  printInvariantsAndAssert();
});
