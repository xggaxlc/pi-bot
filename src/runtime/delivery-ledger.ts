/**
 * 送达账本（C1-h 工单 H4）：把 H1 的确认函数、H2 的桶、H3 的巡检接到真库与真交付口上。
 *
 * 方案：[c1g-h-i-plan.md](../../docs/refactor/c1g-h-i-plan.md) §2.3 / §2.4；规格：
 * [账本 §3](../../docs/refactor/01-spec-workitems-ledger.md)。本模块只做三件事：
 *
 * 1. **`meta` 的四个键**（§2.3）：`receipt` / `receipt_id` / `receipt_attempts` / `next_check_at` 的窄读窄写。
 *    `work_items` 上不加列、不加表、不加迁移——`delivered_at` 早就在 DDL 里。
 * 2. **终态写与 `receipt` 键同一次写**（{@link applyWithReceipt}）：CAS 与 `json_set(meta,'$.receipt',…)` 在同一个
 *    `SAVEPOINT` 里。分成两次提交的话，进程死在中间就是「行已终态、`receipt` 键没有」——而巡检只扫
 *    `receipt='required'`，漏写的行**永远不会被巡检**，回执就此丢掉。
 * 3. **交付之后的确认**（{@link createDeliveryLedger}）：H1 的 {@link confirmReceipt} 判「进没进转录」，
 *    进了才写 `delivered_at`；没进就留给 H3 的巡检。`delivered_at` 不看 `submit()` 的返回值。
 *
 * 三条写歪了就会**重复回执**或**丢回执**：
 *
 * - **先抢后交**：巡检的重交走 `claim` 的一次 CAS（{@link claimReceipt}：`receipt_id` 期望值 + `receipt_attempts`
 *   0/缺失 → 1）。反过来的话两个巡检（重启重叠、双进程）各交一次 `:re`，父会话里同一条回执两段模型回合。
 * - **`delivered_at` 只在记录进转录之后写**：排队中的 input 点一次停止就撤了。
 * - **同一条回执只有一个 id**：第一次交付写下 `receipt_id`，此后重交都用它（死过一次才换一次 `:re`，D42）。
 *
 * 本单的边界（写在这里，别在评审时才问）：`receipt` 键只给 `routine_run` 的行（卡片 / 叫醒）。工单 / 分身的
 * 回执账本要**先**接上 `delivery-batch.ts` 的合并桶（一个进程内 timer + 批 entry 形状），那是 C1-h 的另一半，
 * 不在 H4 的验收表里——它们今天仍靠确定 id（D42）只交一次，行上不写这个键 = 巡检不捞，与历史行同状态。
 */
import type { DatabaseSync } from 'node:sqlite';
import type { SubmissionRecord } from '@earendil-works/pi-durable';
import type { ScheduledRunStatus } from '../domain/types.js';
import { confirmReceipt, type ReceiptRecord } from './delivery-confirm.js';
import type { PendingReceipt, ReceiptSweepPorts } from './delivery-sweep.js';
import { applyWorkStatus, type WorkStatusOutcome, type WorkStatusTransition } from './work-status.js';
import type { WorkDelivery, WorkDeliveryPorts } from './work-task.js';

/** `meta` 的四个键（§2.3）。巡检只认第一个：`receipt='required'`。 */
export const RECEIPT_META_KEY = 'receipt';
export const RECEIPT_ID_META_KEY = 'receipt_id';
export const RECEIPT_ATTEMPTS_META_KEY = 'receipt_attempts';
export const NEXT_CHECK_AT_META_KEY = 'next_check_at';

/**
 * 一条终态回执的取舍（§2.3）。只有 `required` 会被巡检捞；其余三种都是「不必再送」的不同理由，分开记是为了
 * 对账时能回答「为什么没送到」。
 */
export type ReceiptState = 'required' | 'silent' | 'waived' | 'exhausted';

const RECEIPT_STATES: ReadonlySet<string> = new Set<ReceiptState>(['required', 'silent', 'waived', 'exhausted']);

/** 一行上的四个键读出来的样子（缺的键就是 `undefined` / 0，不编默认值）。 */
export interface ReceiptStateOfRow {
  readonly receipt?: ReceiptState;
  readonly receiptId?: string;
  /** `0` = 巡检还没重交过（第一交不算在这里）。 */
  readonly receiptAttempts: number;
  readonly nextCheckAt?: number;
}

/** 解析 `work_items.meta`。坏 JSON / 不是对象都当「没有这些键」——不能因为一行脏元数据让整次扫描抛。 */
export function receiptStateOf(meta: unknown): ReceiptStateOfRow {
  const parsed = parseMeta(meta);
  const receipt = parsed[RECEIPT_META_KEY];
  const receiptId = parsed[RECEIPT_ID_META_KEY];
  const attempts = parsed[RECEIPT_ATTEMPTS_META_KEY];
  const nextCheckAt = parsed[NEXT_CHECK_AT_META_KEY];
  return {
    ...(typeof receipt === 'string' && RECEIPT_STATES.has(receipt) ? { receipt: receipt as ReceiptState } : {}),
    ...(typeof receiptId === 'string' && receiptId !== '' ? { receiptId } : {}),
    receiptAttempts: typeof attempts === 'number' && Number.isFinite(attempts) ? attempts : 0,
    ...(typeof nextCheckAt === 'number' && Number.isFinite(nextCheckAt) ? { nextCheckAt } : {}),
  };
}

/** `meta` 可能是 NULL / 空串 / 坏 JSON（历史行）。一律读到 `{}`，不抛。 */
function parseMeta(meta: unknown): Record<string, unknown> {
  if (typeof meta !== 'string' || meta.trim() === '') return {};
  try {
    const parsed: unknown = JSON.parse(meta);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/**
 * 巡检谓词（§2.4）：`delivered_at IS NULL AND json_extract(meta,'$.receipt')='required'`。
 *
 * `completed_at` 的过滤是必要的守卫：退避档与放弃时刻都从它算（`planReceiptStep` 对非有限数直接抛），而没有
 * `completed_at` 的 `required` 行本该不存在（键是终态那次写落的）。把坏行挡在扫描之外，而不是让它每 60 秒抛一次。
 *
 * 顺序按 `completed_at` 升序：最老的先补，与 §3.2 的「先欠先还」一致。`id` 只用来给同刻的行定先后。
 */
export function pendingReceipts(db: DatabaseSync): readonly PendingReceipt[] {
  const rows = db
    .prepare(
      `SELECT id, completed_at, meta
         FROM work_items
        WHERE delivered_at IS NULL
          AND completed_at IS NOT NULL
          AND json_extract(meta, '$.receipt') = 'required'
        ORDER BY completed_at ASC, id ASC`,
    )
    .all() as unknown as { id: unknown; completed_at: unknown; meta: unknown }[];
  const pending: PendingReceipt[] = [];
  for (const row of rows) {
    const completedAt = typeof row.completed_at === 'number' ? row.completed_at : Number(row.completed_at);
    if (!Number.isFinite(completedAt)) continue;
    const state = receiptStateOf(row.meta);
    pending.push({
      workId: String(row.id),
      completedAt,
      ...(state.receiptId === undefined ? {} : { receiptId: state.receiptId }),
      ...(state.nextCheckAt === undefined ? {} : { nextCheckAt: state.nextCheckAt }),
    });
  }
  return pending;
}

/**
 * 抢这一次重交（{@link ReceiptSweepPorts.claim} 的实现）：**先抢后交**，一条 SQL 就是那个 CAS。
 *
 * 条件三条：`receipt='required'`、`receipt_attempts` 是 0 或缺失、`receipt_id` 还是 `expectedReceiptId`
 * （`undefined` = 必须还没有）。赢了才把 `receipt_id` 换成这次的 id 并把 `receipt_attempts` 写成 1；
 * 输了的那个**不提交**——两个巡检同时补同一条回执时，只有这一个能交。
 *
 * 不写 `updated_at`：运行行的 `updated_at` 是派生的（`COALESCE(completed_at, started_at)`），账本只写自己那四
 * 个键与 `delivered_at`。
 */
export function claimReceipt(
  db: DatabaseSync,
  input: { readonly workId: string; readonly expectedReceiptId?: string; readonly requestId: string },
): boolean {
  const expected =
    input.expectedReceiptId === undefined
      ? "json_extract(meta, '$.receipt_id') IS NULL"
      : "json_extract(meta, '$.receipt_id') = ?";
  const params: string[] = [input.requestId, input.workId];
  if (input.expectedReceiptId !== undefined) params.push(input.expectedReceiptId);
  const result = db
    .prepare(
      `UPDATE work_items
          SET meta = json_set(COALESCE(meta, '{}'), '$.receipt_id', ?, '$.receipt_attempts', 1)
        WHERE id = ?
          AND delivered_at IS NULL
          AND completed_at IS NOT NULL
          AND json_extract(meta, '$.receipt') = 'required'
          AND COALESCE(json_extract(meta, '$.receipt_attempts'), 0) = 0
          AND ${expected}`,
    )
    .run(...params);
  return Number(result.changes ?? 0) > 0;
}

/**
 * 第一次交付时把 `receipt_id` 记下来（§2.3：「真正 `submit` 的那一次」）。
 *
 * 只写还是 NULL 的行：重放撞上同一个键就不再改，`receipt_attempts` 也不动（它是巡检重交的计数，第一交不算）。
 * 与 {@link claimReceipt} 的区别就在这：这里不抢——终态那次 CAS 已经决出唯一赢家，交付的是它。
 */
export function setReceiptId(db: DatabaseSync, workId: string, requestId: string): boolean {
  const result = db
    .prepare(
      `UPDATE work_items
          SET meta = json_set(COALESCE(meta, '{}'), '$.receipt_id', ?)
        WHERE id = ?
          AND delivered_at IS NULL
          AND json_extract(meta, '$.receipt_id') IS NULL`,
    )
    .run(requestId, workId);
  return Number(result.changes ?? 0) > 0;
}

/** 盖章：记录进了转录（或 `write` 已落时间线）才写。只写一次（`delivered_at IS NULL`）。 */
export function stampDelivered(db: DatabaseSync, workId: string, at: number): boolean {
  if (!Number.isFinite(at)) throw new Error(`stampDelivered: at 不是有限数（${String(at)}）`);
  const result = db
    .prepare('UPDATE work_items SET delivered_at = ? WHERE id = ? AND delivered_at IS NULL')
    .run(at, workId);
  return Number(result.changes ?? 0) > 0;
}

/** 写 `meta.next_check_at`（巡检的退避）。 */
export function setNextReceiptCheck(db: DatabaseSync, workId: string, at: number): boolean {
  if (!Number.isFinite(at)) throw new Error(`setNextReceiptCheck: at 不是有限数（${String(at)}）`);
  const result = db
    .prepare(
      `UPDATE work_items
          SET meta = json_set(COALESCE(meta, '{}'), '$.next_check_at', ?)
        WHERE id = ? AND delivered_at IS NULL`,
    )
    .run(at, workId);
  return Number(result.changes ?? 0) > 0;
}

/**
 * 放弃：`receipt` 从 `required` 改成 `exhausted`（§2.3 最后一行）。此后巡检不再捞、也不再改回 `required`。
 *
 * 只在还没送达时改：已经盖过章的行不动（一条进了转录的回执不能被判成「没送到」）。
 */
export function markReceiptExhausted(db: DatabaseSync, workId: string): boolean {
  const result = db
    .prepare(
      `UPDATE work_items
          SET meta = json_set(COALESCE(meta, '{}'), '$.receipt', 'exhausted')
        WHERE id = ?
          AND delivered_at IS NULL
          AND json_extract(meta, '$.receipt') = 'required'`,
    )
    .run(workId);
  return Number(result.changes ?? 0) > 0;
}

/** 一行是哪个 kind（只给 `apply` 判 `receipt` 键用）。行不在 → `undefined`。 */
export function workItemKindOf(db: DatabaseSync, workId: string): string | undefined {
  const row = db.prepare('SELECT kind FROM work_items WHERE id = ?').get(workId) as { kind?: unknown } | undefined;
  return typeof row?.kind === 'string' ? row.kind : undefined;
}

/** 一行现在的 `receipt` 状态（交付之后要不要确认，先问它）。 */
export function readReceiptState(db: DatabaseSync, workId: string): ReceiptStateOfRow | undefined {
  const row = db.prepare('SELECT meta FROM work_items WHERE id = ?').get(workId) as
    | { meta: unknown }
    | undefined;
  if (row === undefined) return undefined;
  return receiptStateOf(row.meta);
}

/**
 * `routine_run` 的回执取舍：静默（D122）= `silent`，其余 `required`。别的 kind 不写键（本单边界，见文件头）。
 *
 * `delivers` 由接线方给（`shouldDeliverRunResult`）：这是 D122 的判定，不在这份账本里另写一份。
 */
export function receiptForTransition(
  change: WorkStatusTransition,
  kind: string | undefined,
  delivers: (status: ScheduledRunStatus, result: string) => boolean,
): ReceiptState | undefined {
  if (kind !== 'routine_run') return undefined;
  const result = change.result ?? '';
  return delivers(change.to as ScheduledRunStatus, result) ? 'required' : 'silent';
}

/**
 * 终态写 + `receipt` 键，**同一次写**（§2.3「与状态同一事务」）。
 *
 * 为什么必须是同一个事务：CAS 命中之后、`receipt` 键落下之前被杀，行就是终态但没有键——巡检只扫
 * `receipt='required'`，这条回执永远补不回来。用 `SAVEPOINT` 而不是 `BEGIN`：调用方可能已经在事务里
 * （`work_task` 的 `report` 与 `settle` 各自的边界），嵌进去不会撞 "cannot start a transaction within a
 * transaction"，而 `applyWorkStatus` 自己那个 `SAVEPOINT` 照旧在里层。
 *
 * `receipt` 是 `undefined` = 这一行不带账本（工单 / 分身，见文件头）。CAS 没命中也什么都不写：行是别的终态
 * （例如先取消），那条回执不发，键也不该有。
 */
export function applyWithReceipt(
  db: DatabaseSync,
  change: WorkStatusTransition,
  receipt: ReceiptState | undefined,
): WorkStatusOutcome {
  const savepoint = 'work_receipt_write';
  db.exec(`SAVEPOINT ${savepoint}`);
  try {
    const outcome = applyWorkStatus(db, change);
    if (outcome.applied && receipt !== undefined) {
      db.prepare(
        `UPDATE work_items
            SET meta = json_set(COALESCE(meta, '{}'), '$.receipt', ?)
          WHERE id = ? AND json_extract(meta, '$.receipt') IS NULL`,
      ).run(receipt, change.workId);
    }
    db.exec(`RELEASE ${savepoint}`);
    return outcome;
  } catch (error) {
    try {
      db.exec(`ROLLBACK TO ${savepoint}`);
      db.exec(`RELEASE ${savepoint}`);
    } catch {
      // 连接已经死了：往上抛的必须是第一个错。
    }
    throw error;
  }
}

/**
 * `pi-durable` 的提交记录 → H1 的 {@link ReceiptRecord}。`continue` 结构上到不了这里（它不落 entry），
 * 见到就当「没有记录」——宁可让巡检再看一眼，也不在运行期猜一个类型。
 */
export function toReceiptRecord(record: SubmissionRecord | undefined): ReceiptRecord | undefined {
  if (record === undefined) return undefined;
  if (record.type !== 'input' && record.type !== 'write') return undefined;
  return {
    type: record.type,
    status: record.status,
    ...(record.entry === undefined ? {} : { entry: record.entry }),
    ...('reason' in record && typeof record.reason === 'string' ? { reason: record.reason } : {}),
  };
}

/**
 * 按 requestId 读一条提交记录——巡检端口的 `record`（`ReceiptSweepPorts.record` 只拿得到 id）。
 *
 * 两条约定：
 *
 * 1. **解析不出会话就是 `undefined`，不是异常。** id 不认识（本单只认 `sched-report:`）、运行行 / Bot 已经不在，
 *    都是「这条记录不存在」的正常答案；抛出去会让巡检把整行当成失败，每分钟记一条同样的错。
 * 2. 记录本身由底座回答（接线方用 `harness.commit(tx => tx.submissionByRequest(...))` 包一层），`continue` 当
 *    `undefined`（{@link toReceiptRecord}）。
 */
export function createReceiptRecordLookup(wiring: {
  readonly conversationFor: (requestId: string) => Promise<string | undefined>;
  readonly submission: (conversationId: string, requestId: string) => Promise<ReceiptRecord | undefined>;
}): (requestId: string) => Promise<ReceiptRecord | undefined> {
  return async (requestId) => {
    const conversationId = await wiring.conversationFor(requestId);
    if (conversationId === undefined || conversationId === '') return undefined;
    return wiring.submission(conversationId, requestId);
  };
}

/** 账本要的外部能力。全部注入：本模块不 import `platform.ts` / `scheduler.ts`，测试用假实现。 */
export interface DeliveryLedgerWiring {
  readonly db: DatabaseSync;
  readonly now: () => number;
  /** 旧形状：真正把回执 / 卡片 / note 写进会话（`work-delivery.ts` 与平台注入的 routine 口）。 */
  readonly shape: WorkDeliveryPorts;
  /** 终态迁移要不要带 `receipt` 键（按行的 kind / 结果判，见 {@link receiptForTransition}）。 */
  readonly receiptOf: (change: WorkStatusTransition, kind: string | undefined) => ReceiptState | undefined;
  /**
   * 这条交付的回执 id 与它落在哪个会话；解析不出来就 `undefined`（不猜）。异步是因为要拿 DM 会话，
   * 而本模块不 import `platform.ts`。
   */
  readonly ticketOf: (
    delivery: WorkDelivery,
  ) => Promise<{ readonly requestId: string; readonly conversationId?: string } | undefined>;
  /** 读一条提交记录；**不存在的 id 返回 `undefined`**（别把「没有」变成抛错）。 */
  readonly record: (input: {
    readonly conversationId: string;
    readonly requestId: string;
  }) => Promise<ReceiptRecord | undefined>;
  /** 巡检按 id 读记录（会话由 id 解析，见平台那一段）。 */
  readonly recordById: (requestId: string) => Promise<ReceiptRecord | undefined>;
  /** 巡检重交：按工作项重建同一条回执（id 不变 → D42 不会插第二条）。 */
  readonly resubmit: (input: { readonly workId: string; readonly requestId: string }) => Promise<void>;
  /** 放弃时那条 display-only note（`report-exhausted:<id>`）。 */
  readonly exhaust: (input: { readonly workId: string; readonly requestId: string }) => Promise<void>;
}

/** 接线方拿到的东西：`app.work` 的 `apply` + `delivery`，以及巡检端口。 */
export interface DeliveryLedger {
  /** `app.work` 的 `apply`：终态写与 `receipt` 键同一次写。 */
  apply(change: WorkStatusTransition): WorkStatusOutcome;
  /** `app.work` 的 `delivery`：形状不变，交付之后按 H1 确认一次。 */
  readonly ports: WorkDeliveryPorts;
  /** 巡检端口（timer / now / log 由接线方补，`createReceiptSweep` 只要这些）。 */
  readonly sweep: Omit<ReceiptSweepPorts, 'now' | 'setTimer' | 'clearTimer' | 'log'>;
}

/**
 * 把账本接到三条交付口上。
 *
 * 三条口都是「先走旧形状（正文、卡片、journal、progress 一个字不改），**然后**按 H1 确认」：记录进了转录才写
 * `delivered_at`；没有记录 / 还在排队 / 死过一次就什么都不写，留给巡检（它有自己的退避与 `:re`）。
 *
 * 定时运行的 `receipt_id` 在交付**之前**记下（`shape.routine` 里就包含那次卡片提交）：交付抛错时巡检还能靠它
 * 重交；静默运行不取 ticket（不为一条不发的东西建 DM）。
 */
export function createDeliveryLedger(wiring: DeliveryLedgerWiring): DeliveryLedger {
  const confirmAfterDelivery = async (
    delivery: WorkDelivery,
    ticket?: { readonly requestId: string; readonly conversationId?: string },
  ): Promise<void> => {
    const state = readReceiptState(wiring.db, delivery.workId);
    // 账本只管带 `receipt` 键的行：不带键的是「本单不记账」的 kind（文件头），连确认都不该有副作用。
    if (state?.receipt !== 'required') return;
    const resolved = ticket ?? (await wiring.ticketOf(delivery));
    if (resolved?.conversationId === undefined) return;
    // 第一次交付的 id 记下来：巡检重交要用，且「有了就不再换 id」。
    setReceiptId(wiring.db, delivery.workId, resolved.requestId);
    const record = await wiring.record({ conversationId: resolved.conversationId, requestId: resolved.requestId });
    const verdict = confirmReceipt({ requestId: resolved.requestId, record, now: wiring.now() });
    if (verdict.action === 'stamp') stampDelivered(wiring.db, delivery.workId, verdict.deliveredAt);
  };

  return {
    apply: (change) =>
      applyWithReceipt(wiring.db, change, wiring.receiptOf(change, workItemKindOf(wiring.db, change.workId))),
    ports: {
      terminal: async (delivery) => {
        await wiring.shape.terminal(delivery);
        await confirmAfterDelivery(delivery);
      },
      cancel: async (delivery) => {
        await wiring.shape.cancel(delivery);
        await confirmAfterDelivery(delivery);
      },
      routine: async (delivery) => {
        // 静默运行没有 ticket（不为一条不发的东西建 DM）；要送的那种先记 id，再交。
        const state = readReceiptState(wiring.db, delivery.workId);
        let ticket: { readonly requestId: string; readonly conversationId?: string } | undefined;
        if (state?.receipt === 'required') {
          ticket = await wiring.ticketOf(delivery);
          if (ticket !== undefined) setReceiptId(wiring.db, delivery.workId, ticket.requestId);
        }
        await wiring.shape.routine(delivery);
        await confirmAfterDelivery(delivery, ticket);
      },
    },
    sweep: {
      pending: async () => pendingReceipts(wiring.db),
      record: (requestId) => wiring.recordById(requestId),
      claim: async ({ workId, expectedReceiptId, requestId }) =>
        claimReceipt(wiring.db, { workId, expectedReceiptId, requestId }),
      submit: (input) => wiring.resubmit(input),
      delivered: async (workId, at) => {
        stampDelivered(wiring.db, workId, at);
      },
      nextCheck: async (workId, at) => {
        setNextReceiptCheck(wiring.db, workId, at);
      },
      exhaust: (input) => wiring.exhaust(input),
    },
  };
}
