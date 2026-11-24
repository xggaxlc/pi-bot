/**
 * 送达账本（C1-h 工单 H4）：把 H1 的确认函数、H2 的桶、H3 的巡检接到真库与真交付口上。
 *
 * 方案：[c1g-h-i-plan.md](../../docs/archive/refactor/c1g-h-i-plan.md) §2.3 / §2.4；规格：
 * [账本 §3](../../docs/archive/refactor/01-spec-workitems-ledger.md)。本模块只做三件事：
 *
 * 1. **`meta` 的五个键**（§2.3）：`receipt` / `receipt_id` / `receipt_attempts` / `next_check_at` 与 #502 的
 *    `receipt_copies` 的窄读窄写。`work_items` 上不加列、不加表、不加迁移——`delivered_at` 早就在 DDL 里。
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
 * - **副本也要记在账上**（#502）：停止之后「重新入队」的那条投稿拿的是一张自己的 id（原 id 已被 D42 占掉），
 *   它必须被写进 `meta.receipt_copies`。不记的话巡检只看 `receipt_id`，就会把「副本还在排队」读成「死了」，
 *   放弃 + 清副本——一份实际还能送达的回执就这么没了。
 *
 * 本单的边界（写在这里，别在评审时才问）：H4 只给 `routine_run` 写键（卡片 / 叫醒）。工单 / 分身的可合并终态从
 * **H4b（D172）** 起也写 `required`，但第一交不由 `report` 相位发：由 `delivery-batch-flush.ts` 的刷桶器按「来源
 * 会话 + 窗口」交一条批。本文件只加它们要的库原语：{@link receiptForMerge} 的取舍、{@link batchFlushCandidates} 的
 * 候选查询、{@link claimFirstDelivery} 的多行 CAS（不碰 `receipt_attempts`）、{@link waiveReceipts} 与
 * {@link exhaustReceiptsByRequestId}。已有导出函数的函数体一个没改。
 */
import type { DatabaseSync } from 'node:sqlite';
import type { SubmissionRecord } from '@earendil-works/pi-durable';
import type { ScheduledRunStatus } from '../domain/types.js';
import type { BatchFlushRow } from './delivery-batch-flush.js';
import { isMergeable } from './delivery-batch.js';
import { confirmReceipt, type ReceiptRecord } from './delivery-confirm.js';
import { isReceiptRetryRequest, receiptCopyRequestId } from './work-ids.js';
import { RECEIPT_ROLLBACK_WATCH_MS } from './delivery-sweep.js';
import type { PendingReceipt, ReceiptSweepPorts } from './delivery-sweep.js';
import { applyWorkStatus, type WorkStatusOutcome, type WorkStatusTransition } from './work-status.js';
import type { FailureReason } from './turn-limit.js';
import type { WorkDelivery, WorkDeliveryPorts } from './work-task.js';

/** `meta` 的五个键（§2.3）。巡检只认第一个：`receipt='required'`。 */
export const RECEIPT_META_KEY = 'receipt';
export const RECEIPT_ID_META_KEY = 'receipt_id';
export const RECEIPT_ATTEMPTS_META_KEY = 'receipt_attempts';
export const NEXT_CHECK_AT_META_KEY = 'next_check_at';
/**
 * `meta.receipt_copies`：这条回执的**副本 id**（「停止 → 重新入队」重投的那条，`receipt-copy:<workId>:<token>`）。
 *
 * 一个数组而不是一个值：副本可以不止一条（连续几次停止），而且旧的那些不一定已经结算完。最新的一条在最后，
 * 超过 {@link RECEIPT_COPY_LIMIT} 条时丢掉最旧的——真到那个数，前面那些早就死了（一条活着的副本会挡住下一次
 * 放弃，见 `planReceiptStep`）。
 */
export const RECEIPT_COPIES_META_KEY = 'receipt_copies';
/** 一行最多记住几条副本。 */
export const RECEIPT_COPY_LIMIT = 8;

/**
 * 一条终态回执的取舍（§2.3）。只有 `required` 会被巡检捞；其余三种都是「不必再送」的不同理由，分开记是为了
 * 对账时能回答「为什么没送到」。
 */
export type ReceiptState = 'required' | 'silent' | 'waived' | 'exhausted';

const RECEIPT_STATES: ReadonlySet<string> = new Set<ReceiptState>(['required', 'silent', 'waived', 'exhausted']);

/** 一行上的五个键读出来的样子（缺的键就是 `undefined` / 0 / 空数组，不编默认值）。 */
export interface ReceiptStateOfRow {
  readonly receipt?: ReceiptState;
  readonly receiptId?: string;
  /** `0` = 巡检还没重交过（第一交不算在这里）。 */
  readonly receiptAttempts: number;
  readonly nextCheckAt?: number;
  /** 这条回执的副本 id（队列恢复重投的那些），按写入顺序。 */
  readonly receiptCopies: readonly string[];
}

/** 解析 `work_items.meta`。坏 JSON / 不是对象都当「没有这些键」——不能因为一行脏元数据让整次扫描抛。 */
export function receiptStateOf(meta: unknown): ReceiptStateOfRow {
  const parsed = parseMeta(meta);
  const receipt = parsed[RECEIPT_META_KEY];
  const receiptId = parsed[RECEIPT_ID_META_KEY];
  const attempts = parsed[RECEIPT_ATTEMPTS_META_KEY];
  const nextCheckAt = parsed[NEXT_CHECK_AT_META_KEY];
  const copies = parsed[RECEIPT_COPIES_META_KEY];
  return {
    ...(typeof receipt === 'string' && RECEIPT_STATES.has(receipt) ? { receipt: receipt as ReceiptState } : {}),
    ...(typeof receiptId === 'string' && receiptId !== '' ? { receiptId } : {}),
    receiptAttempts: typeof attempts === 'number' && Number.isFinite(attempts) ? attempts : 0,
    ...(typeof nextCheckAt === 'number' && Number.isFinite(nextCheckAt) ? { nextCheckAt } : {}),
    receiptCopies: Array.isArray(copies)
      ? copies.filter((copy): copy is string => typeof copy === 'string' && copy !== '')
      : [],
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
 * 巡检谓词（§2.4）：`delivered_at IS NULL AND json_extract(meta,'$.receipt')='required'`，**加上放弃过的行**。
 *
 * 放弃过的行（`receipt='exhausted'` 且有 `receipt_id`）也要扫：那条记录可能在我们放弃之后才进转录（生产
 * 2026-11-24：`:re` 一直排队，15 分钟那一刻被判死，十几秒后它落地了）。这一臂只用来把账本改回送达
 * （`planReceiptStep` 对 `exhausted` 的行只允许 `delivered`），不会重交、也不会写第二条「没能送到」。
 *
 * `completed_at` 的过滤是必要的守卫：退避档与放弃时刻都从它算（`planReceiptStep` 对非有限数直接抛），而没有
 * `completed_at` 的 `required` 行本该不存在（键是终态那次写落的）。把坏行挡在扫描之外，而不是让它每 60 秒抛一次。
 *
 * 顺序按 `completed_at` 升序：最老的先补，与 §3.2 的「先欠先还」一致。`id` 只用来给同刻的行定先后。
 *
 * `now` 只用来夹「放弃过的行还值不值得看」：过了观察窗口（{@link RECEIPT_ROLLBACK_WATCH_MS}）就不再是候选，
 * 否则一堆收尾过的行会永远每 15 分钟读一次不存在的记录。生产行（2026-11-24）就在窗口内，升级后第一次扫描
 * 就会把 `delivered_at` 补上。
 *
 * **共享证据从整条回执的所有行取，不限于候选行**（#508）：副本与 `:re` 只记在**一行**上，而「有没有送达」是整条回执
 * 的事。从 v0.38.4 升级上来的批里，旧版按行盖章——拿着副本证据的那一行已经 `delivered_at` 非空、早就不是候选；
 * 只从候选行取并集等于把这份证据一起滤掉，剩下的行会读到原 id 已死，在「副本早已落地」的时候把整批写成
 * `exhausted`，再念一条「没能送到」。同理，已盖章的成员本身就是「这条回执已送达」的证据（{@link PendingReceipt.settledAt}）。
 */
export function pendingReceipts(db: DatabaseSync, now = Date.now()): readonly PendingReceipt[] {
  const rows = db
    .prepare(
      `SELECT id, completed_at, meta
         FROM work_items
        WHERE delivered_at IS NULL
          AND completed_at IS NOT NULL
          AND (json_extract(meta, '$.receipt') = 'required'
               OR (json_extract(meta, '$.receipt') = 'exhausted'
                   AND json_extract(meta, '$.receipt_id') IS NOT NULL))
        ORDER BY completed_at ASC, id ASC`,
    )
    .all() as unknown as { id: unknown; completed_at: unknown; meta: unknown }[];
  const pending: Array<{
    readonly row: PendingReceipt;
    readonly receiptId?: string;
    readonly copies: readonly string[];
  }> = [];
  for (const row of rows) {
    const completedAt = typeof row.completed_at === 'number' ? row.completed_at : Number(row.completed_at);
    if (!Number.isFinite(completedAt)) continue;
    const state = receiptStateOf(row.meta);
    // 放弃过的行只在观察窗口内还算候选（{@link RECEIPT_ROLLBACK_WATCH_MS}）：过了就是「已经收尾的旧行」。
    if (state.receipt === 'exhausted' && completedAt + RECEIPT_ROLLBACK_WATCH_MS < now) continue;
    pending.push({
      row: {
        workId: String(row.id),
        completedAt,
        ...(state.receiptId === undefined ? {} : { receiptId: state.receiptId }),
        ...(state.nextCheckAt === undefined ? {} : { nextCheckAt: state.nextCheckAt }),
        ...(state.receipt === 'exhausted' ? { exhausted: true } : {}),
      },
      ...(state.receiptId === undefined ? {} : { receiptId: state.receiptId }),
      copies: state.receiptCopies,
    });
  }
  // 同一条回执可能有好几行（一批共用一个 `receipt_id`）：副本 / `:re` 记在其中的一行上，但「副本还活着没有」是
  // **整条回执**的事。按 `retryBaseOf(receipt_id)` 从**所有**行取并集（包括已经盖章的成员行），同 id 的每一行看到
  // 同一份证据——否则同批的其它行会先判死，顺手把「还在排队、真能送达」的那份副本清掉（#502 / #508）。
  const bases = new Set<string>();
  for (const entry of pending) if (entry.receiptId !== undefined) bases.add(retryBaseOf(entry.receiptId));
  const evidence = readReceiptEvidence(db, [...bases]);
  return pending.map(({ row, receiptId }) => {
    const base = receiptId === undefined ? undefined : retryBaseOf(receiptId);
    const shared = base === undefined ? undefined : evidence.get(base);
    const copies = shared?.copies ?? [];
    const retryId = shared?.retryId;
    const settledAt = shared?.deliveredAt;
    let next: PendingReceipt = row;
    if (copies.length > 0) next = { ...next, copies };
    if (retryId !== undefined && retryId !== receiptId) next = { ...next, retryId };
    if (settledAt !== undefined) next = { ...next, settledAt };
    return next;
  });
}

/** 一条回执的共享证据（与行无关：整条回执所有行取并集）。 */
interface ReceiptEvidence {
  /** `meta.receipt_copies` 的并集（按写入顺序，不重复）。 */
  readonly copies: string[];
  /** 换过的那把 `:re`（某行的 `receipt_id` 就是它）。 */
  retryId?: string;
  /** 已经有成员盖过章（`delivered_at`）；值是最早的那一次。 */
  deliveredAt?: number;
}

/** `receipt_id IN (base, base:re)` 的所有行（**不设 `delivered_at` 条件**）→ 按 `retryBaseOf` 合并的证据。 */
function readReceiptEvidence(db: DatabaseSync, bases: readonly string[]): ReadonlyMap<string, ReceiptEvidence> {
  const evidence = new Map<string, ReceiptEvidence>();
  if (bases.length === 0) return evidence;
  const ids = bases.flatMap((base) => [base, `${base}:re`]);
  const marks = ids.map(() => '?').join(', ');
  const rows = db
    .prepare(
      `SELECT delivered_at, meta
         FROM work_items
        WHERE json_extract(meta, '$.receipt_id') IN (${marks})
        ORDER BY completed_at ASC, id ASC`,
    )
    .all(...ids) as unknown as { delivered_at: unknown; meta: unknown }[];
  for (const row of rows) {
    const state = receiptStateOf(row.meta);
    if (state.receiptId === undefined) continue;
    const base = retryBaseOf(state.receiptId);
    const slot: ReceiptEvidence = evidence.get(base) ?? { copies: [] };
    for (const copy of state.receiptCopies) if (!slot.copies.includes(copy)) slot.copies.push(copy);
    if (isReceiptRetryRequest(state.receiptId)) slot.retryId = state.receiptId;
    const deliveredAt = typeof row.delivered_at === 'number' ? row.delivered_at : Number(row.delivered_at);
    if (row.delivered_at !== null && Number.isFinite(deliveredAt)) {
      slot.deliveredAt = slot.deliveredAt === undefined ? deliveredAt : Math.min(slot.deliveredAt, deliveredAt);
    }
    evidence.set(base, slot);
  }
  return evidence;
}

/**
 * 账本此刻记着的副本 id（整条回执的并集，含已盖章的成员行）。清场（`supersedeQueuedReceiptCopies`）用它：
 * **读取器**交给清场，而不是快照——快照会把「登记 → 清场」之间那段异步窗口重新打开（#508）。
 */
export function registeredReceiptCopies(db: DatabaseSync, requestId: string): readonly string[] {
  return readReceiptEvidence(db, [retryBaseOf(requestId)]).get(retryBaseOf(requestId))?.copies ?? [];
}

/**
 * 抢这一次重交（{@link ReceiptSweepPorts.claim} 的实现）：**先抢后交**，一条 SQL 就是那个 CAS。
 *
 * 条件三条：`receipt='required'`、`receipt_attempts` 是 0 或缺失、`receipt_id` 还是 `expectedReceiptId`
 * （`undefined` = 必须还没有）。赢了才把 `receipt_id` 换成这次的 id 并把 `receipt_attempts` 写成 1；
 * 输了的那个**不提交**——两个巡检同时补同一条回执时，只有这一个能交。
 *
 * 一个例外（#508）：`expectedReceiptId` 与 `requestId` **是同一把 `:re`**（这一行上写着的 id 已经它就是这次要交的）
 * 时重新允许。那是「`claim` 赢了、`submit` 没跑」（进程在两者之间被杀）的唯一形状；同一个 id 再交一次是 D42 幂等的，
 * 所以重新允许不破坏「两个巡检只有一个 `:re`」——想换 key 的那一方仍然过不去（`receipt_id` 不等于它的 requestId）。
 * 少了这一条，那个窗口里的 `:re` 永远没人交（巡检每次都在这里被自己的 CAS 挡住）。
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
  // 「这一行上写着的 id 已经就是这次要交的那把 `:re`」= 只可能发生在 `claim` 赢了、`submit` 没跑的那一瞬（#508）。
  // 这一种允许重新认领（同一个 id 再交一次是 D42 幂等的，不影响唯一性）；其余情况仍要 `receipt_attempts = 0`——
  // 那一条计数就是「两个巡检只有一个能交」的保证。
  const reentry = input.expectedReceiptId === input.requestId && isReceiptRetryRequest(input.requestId);
  const attemptsGuard = reentry
    ? '1 = 1'
    : "COALESCE(json_extract(meta, '$.receipt_attempts'), 0) = 0";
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
          AND ${attemptsGuard}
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

/**
 * 整张回执一起盖章（#506）：`receipt_id` 相同（含它的 `:re`）的每一行都写同一个 `delivered_at`。
 *
 * 为什么按回执而不按行：一批回执是**一个** input（多行共用一个 id），送达与否对整批是同一个答案。只盖被巡检处理
 * 到的那一行，剩下的行下一拍就失去了「已经送达」这份共享证据（副本 / `:re` 挂在已经盖章的那一行上），于是被判
 * `exhausted` 并写一条「本窗口 N 项回执没能送到」——整批其实早就送达了。
 */
export function stampReceiptDelivered(db: DatabaseSync, requestId: string, at: number): number {
  if (!Number.isFinite(at)) throw new Error(`stampReceiptDelivered: at 不是有限数（${String(at)}）`);
  const base = retryBaseOf(requestId);
  const result = db
    .prepare(
      `UPDATE work_items
          SET delivered_at = ?
        WHERE json_extract(meta, '$.receipt_id') IN (?, ?)
          AND delivered_at IS NULL`,
    )
    .run(at, base, `${base}:re`);
  return Number(result.changes ?? 0);
}

/**
 * 回滚：一条被判过 `exhausted` 的回执，后来**真的进了转录**。
 *
 * 两条写必须是**同一条 SQL**：只写 `delivered_at` 会把 `receipt='exhausted'` 留在行上——那正是生产现场的假状态
 * （一条已经送达、库里却写着「放弃」）。改回 `required` 是刻意的：库里每一条正常送达的行都是这个形状
 * （`receipt='required'` + `delivered_at` 非空，见 `receiptForMerge` 的写入方），而「送没送到」的唯一真相是
 * `delivered_at`。
 *
 * 只改 `exhausted` 且没盖过章的行：`waived` / `silent` 是「本就不发」，不是「发丢了」，没有回滚这回事。
 */
export function rollbackExhaustedReceipt(db: DatabaseSync, workId: string, at: number): boolean {
  if (!Number.isFinite(at)) throw new Error(`rollbackExhaustedReceipt: at 不是有限数（${String(at)}）`);
  const result = db
    .prepare(
      `UPDATE work_items
          SET delivered_at = ?, meta = json_set(COALESCE(meta, '{}'), '$.receipt', 'required')
        WHERE id = ?
          AND delivered_at IS NULL
          AND json_extract(meta, '$.receipt') = 'exhausted'`,
    )
    .run(at, workId);
  return Number(result.changes ?? 0) > 0;
}

/**
 * 整张回执一起回滚（#506）：批里任何一条迟到落地，同 `receipt_id` 的行都要回到送达态。少了这一步，同一批的其它行
 * 会留在 `exhausted` 上——界面上「没能送到」与回执正文同时挂着（#499 的形状，只是换成了按行回滚）。
 */
export function rollbackExhaustedReceipts(db: DatabaseSync, requestId: string, at: number): number {
  if (!Number.isFinite(at)) throw new Error(`rollbackExhaustedReceipts: at 不是有限数（${String(at)}）`);
  const base = retryBaseOf(requestId);
  const result = db
    .prepare(
      `UPDATE work_items
          SET delivered_at = ?, meta = json_set(COALESCE(meta, '{}'), '$.receipt', 'required')
        WHERE json_extract(meta, '$.receipt_id') IN (?, ?)
          AND delivered_at IS NULL
          AND json_extract(meta, '$.receipt') = 'exhausted'`,
    )
    .run(at, base, `${base}:re`);
  return Number(result.changes ?? 0);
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

/** 这一行还归账本追吗（没盖章、回执状态是 `required` / `exhausted`）。副本的两个写入口共用它。 */
function trackedReceiptRow(
  db: DatabaseSync,
  workId: string,
): { readonly state: ReceiptStateOfRow } | undefined {
  const row = db.prepare('SELECT delivered_at, meta FROM work_items WHERE id = ?').get(workId) as
    | { delivered_at: unknown; meta: unknown }
    | undefined;
  if (row === undefined || row.delivered_at !== null) return undefined;
  const state = receiptStateOf(row.meta);
  if (state.receipt !== 'required' && state.receipt !== 'exhausted') return undefined;
  return { state };
}

/**
 * 这次「重新入队」要用的 requestId——只有账本还在追这一行时才给（#502）。
 *
 * 返回 `receipt-copy:<workId>:<token>`，token 由调用方给（被撤那一条的 submission id）：同一次撤回重放得到
 * 同一个 id（D42），而每一次新的撤回都是一个新的 submission id，所以副本永远不会被上一次的死记录吃掉。
 *
 * 不在追的行（已经送达、`waived` / `silent`、或根本不是账本里的工作）返回 `undefined`：队列恢复照旧当普通
 * 消息重投，不带 id。
 */
export function requeuedReceiptCopyId(
  db: DatabaseSync,
  input: { readonly workId: string; readonly token: string },
): string | undefined {
  if (trackedReceiptRow(db, input.workId) === undefined) return undefined;
  return receiptCopyRequestId(input.workId, input.token);
}

/**
 * 把一条「重新入队」的副本记进这一行的账本（`meta.receipt_copies`）：巡检据此知道「还有一条副本活着」。
 *
 * 与 {@link requeuedReceiptCopyId} 同一组条件（行在、没盖章、`required` / `exhausted`），不满足就什么都不写。
 * 重复 id 不重复记；最长 {@link RECEIPT_COPY_LIMIT} 条，最旧的先丢。
 */
export function addReceiptCopy(
  db: DatabaseSync,
  input: { readonly workId: string; readonly requestId: string },
): boolean {
  const tracked = trackedReceiptRow(db, input.workId);
  if (tracked === undefined) return false;
  const copies = [...tracked.state.receiptCopies.filter((id) => id !== input.requestId), input.requestId].slice(
    -RECEIPT_COPY_LIMIT,
  );
  const result = db
    .prepare(
      `UPDATE work_items
          SET meta = json_set(COALESCE(meta, '{}'), '$.receipt_copies', json(?))
        WHERE id = ?`,
    )
    .run(JSON.stringify(copies), input.workId);
  return Number(result.changes ?? 0) > 0;
}

/**
 * 一行回执落在哪个会话。副本 id（`receipt-copy:<workId>:<token>`）不像 `report:` / `report-batch:` 那样能把会话
 * 从账本行反查出来，所以巡检读副本记录时走这里。
 */
export function originConversationOfWork(db: DatabaseSync, workId: string): string | undefined {
  const row = db.prepare('SELECT origin_conversation_id FROM work_items WHERE id = ?').get(workId) as
    | { origin_conversation_id?: unknown }
    | undefined;
  const origin = row?.origin_conversation_id;
  return typeof origin === 'string' && origin !== '' ? origin : undefined;
}

/**
 * H4b 的取舍（§2.2 的组合）：先问 `routine_run` 的现成规则，再问合并桶。
 *
 * 三步，顺序不能换：
 *
 * 1. {@link receiptForTransition} 返回了值（只有 `routine_run` 会）就用它。
 * 2. 否则这条终态可合并（`isMergeable`：工单 / 分身的 `completed` / `timeout` / 无名失败）→ `'required'`。
 * 3. 否则 `undefined`：`turn_limit`（要立刻决定续不续）、`cancelled`、`model_error`、`decision` / `blocked` 都不记键，
 *    照旧由 `report` 相位一条条交。
 *
 * `terminalWriteOf` 会把空的 `failureReason` 写成 `'unknown'`——`unknown` 可合并，`model_error` 不可。不要
 * 「修好」这个差别：前者重试可能成，后者是供应商这一轮的问题（`turn-limit.ts` 的三值规则，D146）。
 */
export function receiptForMerge(
  change: WorkStatusTransition,
  kind: string | undefined,
  delivers: (status: ScheduledRunStatus, result: string, notify?: boolean) => boolean,
): ReceiptState | undefined {
  const routine = receiptForTransition(change, kind, delivers);
  if (routine !== undefined) return routine;
  if (kind === undefined) return undefined;
  return isMergeable({ kind, status: change.to, failureReason: change.failureReason }) ? 'required' : undefined;
}

/**
 * 刷桶器的候选查询（§2.3）：`kind IN ('assignment','subagent')` 且 `delivered_at IS NULL` 且 `completed_at`
 * 有限 且 `receipt='required'` 且 `receipt_id` 空。
 *
 * 「没有 `receipt_id`」是关键：有了 id 的行已经交给巡检（`planReceiptStep` 不会再跳过它），刷桶器再抢一次就是
 * 第二条回执。`routine_run` 不进候选：定时运行直投，永远不走批（§2.3 / 账本 §3.3）。
 */
export function batchFlushCandidates(db: DatabaseSync): readonly BatchFlushRow[] {
  const rows = db
    .prepare(
      `SELECT ${FLUSH_ROW_COLUMNS}
         FROM work_items
        WHERE delivered_at IS NULL
          AND completed_at IS NOT NULL
          AND kind IN ('assignment', 'subagent')
          AND json_extract(meta, '$.receipt') = 'required'
          AND json_extract(meta, '$.receipt_id') IS NULL
        ORDER BY completed_at ASC, id ASC`,
    )
    .all() as unknown as Record<string, unknown>[];
  return rows.map(flushRowOf);
}

/**
 * 一条批 id 对应的全部行（`resubmit` / `exhaust` 用）。**剥掉末尾那次 `:re`**：重交之后行上写的是 `…:re`，
 * 而批的其余行可能还在旧 id 上（各自 CAS），两边都要找到。
 */
export function flushRowsByReceiptId(db: DatabaseSync, requestId: string): readonly BatchFlushRow[] {
  const base = retryBaseOf(requestId);
  const rows = db
    .prepare(
      `SELECT ${FLUSH_ROW_COLUMNS}
         FROM work_items
        WHERE json_extract(meta, '$.receipt_id') IN (?, ?)
        ORDER BY completed_at ASC, id ASC`,
    )
    .all(base, `${base}:re`) as unknown as Record<string, unknown>[];
  return rows.map(flushRowOf);
}

/** `…:re` → `…`；其它 id 原样返回（`:re2` 不存在，D42）。 */
export function retryBaseOf(requestId: string): string {
  return requestId.endsWith(':re') ? requestId.slice(0, -':re'.length) : requestId;
}

/**
 * 第一交的多行 CAS（§2.3「抢第一条 id 用**新**函数」）：一个 `BEGIN IMMEDIATE` 里把桶里每一行的 `receipt_id`
 * 写成**同一个** id。**不碰 `receipt_attempts`**——那个计数是重交的（`claimReceipt` 才 0→1），第一交就记 1 的话
 * 真死了的时候巡检抢不到唯一的 `:re`。
 *
 * 回滚的两种情况：集合和开事务前不一样（并发的另一次扫描已经改过其中一行），或者改动行数不等于桶长。回滚 = 本轮
 * 不交：下一次扫描会重算桶（id 也重算）。
 */
export function claimFirstDelivery(
  db: DatabaseSync,
  input: { readonly workIds: readonly string[]; readonly requestId: string },
): boolean {
  const ids = [...input.workIds];
  if (ids.length === 0) return false;
  const marks = ids.map(() => '?').join(', ');
  db.exec('BEGIN IMMEDIATE');
  try {
    const rows = db
      .prepare(`SELECT id, delivered_at, meta FROM work_items WHERE id IN (${marks})`)
      .all(...ids) as unknown as { id: unknown; delivered_at: unknown; meta: unknown }[];
    if (rows.length !== ids.length) {
      db.exec('ROLLBACK');
      return false;
    }
    for (const row of rows) {
      const state = receiptStateOf(row.meta);
      if (row.delivered_at !== null || state.receipt !== 'required' || state.receiptId !== undefined) {
        db.exec('ROLLBACK');
        return false;
      }
    }
    const result = db
      .prepare(
        `UPDATE work_items
            SET meta = json_set(COALESCE(meta, '{}'), '$.receipt_id', ?)
          WHERE id IN (${marks})
            AND delivered_at IS NULL
            AND json_extract(meta, '$.receipt') = 'required'
            AND json_extract(meta, '$.receipt_id') IS NULL`,
      )
      .run(input.requestId, ...ids);
    if (Number(result.changes ?? 0) !== ids.length) {
      db.exec('ROLLBACK');
      return false;
    }
    db.exec('COMMIT');
    return true;
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // 连接已经死了：往上抛的必须是第一个错。
    }
    throw error;
  }
}

/** 不再发（§2.3 的 `waived`）：来源会话没有，或分身的父工单已终态。只改还是 `required` 且没盖章的行。 */
export function waiveReceipts(db: DatabaseSync, workIds: readonly string[]): number {
  const ids = [...workIds];
  if (ids.length === 0) return 0;
  const marks = ids.map(() => '?').join(', ');
  const result = db
    .prepare(
      `UPDATE work_items
          SET meta = json_set(COALESCE(meta, '{}'), '$.receipt', 'waived')
        WHERE id IN (${marks})
          AND delivered_at IS NULL
          AND json_extract(meta, '$.receipt') = 'required'`,
    )
    .run(...ids);
  return Number(result.changes ?? 0);
}

/**
 * 共享一个 `receipt_id` 的行一起放弃（§3.2 的建议）：某一行到了 `completed_at + 15 分钟` 仍无 entry，同 id 且仍是
 * `required` 的行全部改成 `exhausted`，display-only note **只写一条**。
 *
 * 返回被放弃的那些 `workId`（调用方据此决定 note 的 id 与 `n`）。**什么都没改成时返回空数组**。
 *
 * 这是一次**基于最新状态的条件更新**（#506）：调用方把这一拍巡检看到的副本快照（`expectedCopies`）交进来，写之前
 * 在一个 `BEGIN IMMEDIATE` 里重读一次最新状态——只要有一行上多出了一条快照里没有的副本（扫描期间「停止 → 重新
 * 入队」登记进来的），就**整批不动**、返回空。反过来的顺序（这一刀先落定、副本随后才登记）不丢回执：
 * `addReceiptCopy` 对 `exhausted` 的行照记，副本落地之后巡检按 `rollback` 把它改回送达态。
 *
 * 为什么是条件更新而不是「与重新入队登记串行化」：登记副本在 `ConversationService` 那条 async 链上（要过 harness
 * 的 `commit`），放弃这边也要过 harness 才能写 note；把两者塞进同一把锁就得横跨 await 持锁，进程里其它写者会等在
 * 一个不受自己控制的时间上。而账本的状态只在 SQLite 里，**写之前重读 + 带条件的 UPDATE** 就够：单写者语义下
 * 「读到的状态」与「写下去的状态」之间没有别人能插进来（`BEGIN IMMEDIATE`）。
 */
export function exhaustReceiptsByRequestId(
  db: DatabaseSync,
  requestId: string,
  expectedCopies?: readonly string[],
): readonly string[] {
  const base = retryBaseOf(requestId);
  db.exec('BEGIN IMMEDIATE');
  try {
    const rows = db
      .prepare(
        `SELECT id, meta
           FROM work_items
          WHERE json_extract(meta, '$.receipt_id') IN (?, ?)
            AND delivered_at IS NULL
            AND json_extract(meta, '$.receipt') = 'required'
          ORDER BY completed_at ASC, id ASC`,
      )
      .all(base, `${base}:re`) as unknown as { id: unknown; meta: unknown }[];
    if (rows.length === 0) {
      db.exec('ROLLBACK');
      return [];
    }
    if (expectedCopies !== undefined) {
      const snapshot = new Set(expectedCopies);
      const moved = rows.some((row) =>
        receiptStateOf(row.meta).receiptCopies.some((copy) => !snapshot.has(copy)),
      );
      if (moved) {
        db.exec('ROLLBACK');
        return [];
      }
    }
    const ids = rows.map((row) => String(row.id));
    const marks = ids.map(() => '?').join(', ');
    const result = db
      .prepare(
        `UPDATE work_items
            SET meta = json_set(COALESCE(meta, '{}'), '$.receipt', 'exhausted')
          WHERE id IN (${marks})
            AND delivered_at IS NULL
            AND json_extract(meta, '$.receipt') = 'required'`,
      )
      .run(...ids);
    if (Number(result.changes ?? 0) !== ids.length) {
      db.exec('ROLLBACK');
      return [];
    }
    db.exec('COMMIT');
    return ids;
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // 连接已经死了：往上抛的必须是第一个错。
    }
    throw error;
  }
}

/** 一行读出来的样子（候选 / 按 id 读都走这两列集合，免得两处 SELECT 漂移）。 */
const FLUSH_ROW_COLUMNS = `id, kind, status, failure_reason, completed_at, origin_conversation_id,
  owner_bot_id, executor_bot_id, title, result, error, turns, resume_round`;

/** `work_items` 行 → 刷桶器的候选行（`kind` 只有两个值：查询已经滤过）。 */
function flushRowOf(row: Record<string, unknown>): BatchFlushRow {
  const origin = row.origin_conversation_id;
  const failureReason = typeof row.failure_reason === 'string' ? row.failure_reason : '';
  return {
    workId: String(row.id),
    kind: row.kind === 'subagent' ? 'subagent' : 'assignment',
    status: String(row.status ?? ''),
    ...(failureReason === '' ? {} : { failureReason: failureReason as FailureReason }),
    completedAt: typeof row.completed_at === 'number' ? row.completed_at : Number(row.completed_at),
    ...(typeof origin === 'string' && origin !== '' ? { originConversationId: origin } : {}),
    ownerBotId: String(row.owner_bot_id ?? ''),
    executorBotId: String(row.executor_bot_id ?? ''),
    title: String(row.title ?? ''),
    result: String(row.result ?? ''),
    error: String(row.error ?? ''),
    ...(typeof row.turns === 'number' ? { turns: row.turns } : {}),
    resumeRound: typeof row.resume_round === 'number' ? row.resume_round : 0,
  };
}

/**
 * `routine_run` 的回执取舍：静默（D122 / D220：`notify: false`，或没调收尾工具且正文为空）= `silent`，其余 `required`。别的 kind 不写键（本单边界，见文件头）。
 *
 * `delivers` 由接线方给（`shouldDeliverRunResult`）：这是 D122 的判定，不在这份账本里另写一份。
 */
export function receiptForTransition(
  change: WorkStatusTransition,
  kind: string | undefined,
  delivers: (status: ScheduledRunStatus, result: string, notify?: boolean) => boolean,
): ReceiptState | undefined {
  if (kind !== 'routine_run') return undefined;
  const result = change.result ?? '';
  // D220：`notify` 来自 `routine_complete`（终态写同一次带过来）；没调收尾工具就是 `undefined`，按正文判。
  return delivers(change.to as ScheduledRunStatus, result, change.notify) ? 'required' : 'silent';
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
  /** 放弃时那条 display-only note（`report-exhausted:<id>`）。`expectedCopies` 见 `ReceiptSweepPorts.exhaust`。 */
  readonly exhaust: (input: {
    readonly workId: string;
    readonly requestId: string;
    readonly expectedCopies?: readonly string[];
  }) => Promise<void>;
  /** 异常日志输出。 */
  readonly log?: (message: string, error?: unknown) => void;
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
    try {
      const state = readReceiptState(wiring.db, delivery.workId);
      // 账本只管带 `receipt` 键的行：不带键的是「本单不记账」的 kind（文件头），连确认都不该有副作用。
      if (state?.receipt !== 'required') return;
      const resolved = ticket ?? (await wiring.ticketOf(delivery));
      if (resolved?.conversationId === undefined) return;
      // 第一次交付的 id 记下来：巡检重交要用，且「有了就不再换 id」。
      setReceiptId(wiring.db, delivery.workId, resolved.requestId);
      const record = await wiring.record({ conversationId: resolved.conversationId, requestId: resolved.requestId });
      const verdict = confirmReceipt({ requestId: resolved.requestId, record, now: wiring.now() });
      // 按回执整批盖章（#506）：一批是一个 input，送达对整批是同一个答案。
      if (verdict.action === 'stamp') stampReceiptDelivered(wiring.db, resolved.requestId, verdict.deliveredAt);
    } catch (error) {
      wiring.log?.(`确认回执交付状态失败 work=${delivery.workId}`, error);
    }
  };

  return {
    apply: (change) =>
      applyWithReceipt(wiring.db, change, wiring.receiptOf(change, workItemKindOf(wiring.db, change.workId))),
    ports: {
      terminal: async (delivery) => {
        // 先记下 receipt_id（或不可送达时直接 waive），再交第一条：即使交付过程抛错或进程重启，巡检也能接手。
        const state = readReceiptState(wiring.db, delivery.workId);
        let ticket: { readonly requestId: string; readonly conversationId?: string } | undefined;
        if (state?.receipt === 'required') {
          ticket = await wiring.ticketOf(delivery);
          if (ticket?.conversationId === undefined) {
            waiveReceipts(wiring.db, [delivery.workId]);
          } else {
            setReceiptId(wiring.db, delivery.workId, ticket.requestId);
          }
        }
        await wiring.shape.terminal(delivery);
        await confirmAfterDelivery(delivery, ticket);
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
      pending: async () => pendingReceipts(wiring.db, wiring.now()),
      record: (requestId) => wiring.recordById(requestId),
      claim: async ({ workId, expectedReceiptId, requestId }) =>
        claimReceipt(wiring.db, { workId, expectedReceiptId, requestId }),
      submit: (input) => wiring.resubmit(input),
      delivered: async (workId, at, rollback) => {
        // 放弃过的那一行迟到落地：`delivered_at` 与 `receipt` 必须同一次写（见 `rollbackExhaustedReceipt`）。
        // 同一张回执（`receipt_id` 相同，含 `:re`）的行**一起**写（#506）：一批是一个 input，送达对整批是同一个答案，
        // 只写被处理到的那一行会让剩下的行失去共享证据、下一拍被判死。
        const receiptId = readReceiptState(wiring.db, workId)?.receiptId;
        if (receiptId !== undefined) {
          if (rollback === true) rollbackExhaustedReceipts(wiring.db, receiptId, at);
          else stampReceiptDelivered(wiring.db, receiptId, at);
          return;
        }
        if (rollback === true) rollbackExhaustedReceipt(wiring.db, workId, at);
        else stampDelivered(wiring.db, workId, at);
      },
      nextCheck: async (workId, at) => {
        setNextReceiptCheck(wiring.db, workId, at);
      },
      exhaust: (input) => wiring.exhaust(input),
    },
  };
}
