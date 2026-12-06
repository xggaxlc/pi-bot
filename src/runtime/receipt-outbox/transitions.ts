import type { DatabaseSync } from 'node:sqlite';
import { cachedPrepare } from '../../util/db.js';
import { withSavepoint } from './internal.js';
import { RECEIPT_LATE_LANDING_WATCH_MS } from './schema.js';

/**
 * 原子盖章送达：同一个 `SAVEPOINT` 内将 `receipts.status` 置为 `'delivered'` 并同步补全所有关联 `work_items.delivered_at`。
 *
 * **不碰 `legacy_copies_json`**（#519-3 / #520）：那一列里躺的是启动对账**没撤回成功**的旧副本 ID，是「这条副本
 * 还可能从底座里落地」的唯一线索。以前这里默认清空、还带一个 `preserveLegacyCopies` 开关让调用方「记得」传 `true`
 * ——默认危险就一定会漏（#520 现场：撤回失败 + 原件被普通巡检正常盖章 → 线索没了 → 重启后那条副本照样落地 →
 * 转录里两条同一回执）。现在改成**只由清理成功路径收缩**：`setLegacyCopies(剩余)` / `clearLegacyCopies()`，
 * 也就是只有「确实把该撤的都撤掉了」的地方才能让这一列变短或消失。
 */
export function markReceiptDelivered(
  db: DatabaseSync,
  receiptId: string,
  at: number,
  options?: { readonly allowFromExhausted?: boolean; readonly now?: number },
): boolean {
  if (!Number.isFinite(at)) throw new Error(`markReceiptDelivered: at 不是有限数（${String(at)}）`);
  const updatedAt = options?.now ?? at;
  // 两路固定三元分别缓存（与 extensions/setRoutine 同先例）；不拼动态 IN 列表。
  const deliverSql = options?.allowFromExhausted
    ? `UPDATE receipts
            SET status = 'delivered',
                delivered_at = ?,
                next_check_at = NULL,
                withdrawn_at = NULL,
                updated_at = ?
          WHERE id = ?
            AND status IN ('pending', 'exhausted')`
    : `UPDATE receipts
            SET status = 'delivered',
                delivered_at = ?,
                next_check_at = NULL,
                withdrawn_at = NULL,
                updated_at = ?
          WHERE id = ?
            AND status IN ('pending')`;
  return withSavepoint(db, 'receipt_deliver', () => {
    const res = cachedPrepare(db, deliverSql).run(at, updatedAt, receiptId);
    if (Number(res.changes ?? 0) === 0) return false;
    cachedPrepare(
      db,
      `UPDATE work_items
          SET delivered_at = ?
        WHERE id IN (SELECT work_id FROM receipt_work_items WHERE receipt_id = ?)
          AND delivered_at IS NULL`,
    ).run(at, receiptId);
    return true;
  });
}

/**
 * 记下撤回意图（#512-1）：`active_request_id = ?` 的那条排队提交已经被（或马上要被）Stop 撤掉。
 *
 * 与 `recoverWithdrawn` 的「先撤回、再恢复」是同一个可持久化状态转换的两端：写在这里的意图由巡检在锁内
 * 按底座裁决（已经死了 → 按 `stop_recovery` 无损推进；还在排队 → 保留意图并继续等），所以**提前于 abort 写**
 * 也是安全的——这正是「撤回已落盘、恢复意图未写入就退出」那个窗口的堵口；巡检看到 `queued` 不清标记（#518-1），
 * 只由 `abortWithQueueRecovery` 在确认未被撤回时清掉。
 */
export function markReceiptWithdrawn(db: DatabaseSync, requestId: string, now = Date.now()): boolean {
  const res = cachedPrepare(
    db,
    `UPDATE receipts
          SET withdrawn_at = COALESCE(withdrawn_at, ?),
              next_check_at = NULL,
              updated_at = ?
        WHERE active_request_id = ?
          AND status = 'pending'`,
  ).run(now, now, requestId);
  return Number(res.changes ?? 0) > 0;
}

/** 撤回没有真的发生（那条排队项活下来了 / 已经落地）：撤掉意图，一切照常。 */
export function clearReceiptWithdrawn(db: DatabaseSync, requestId: string, now = Date.now()): boolean {
  const res = cachedPrepare(
    db,
    `UPDATE receipts
          SET withdrawn_at = NULL, updated_at = ?
        WHERE active_request_id = ?
          AND withdrawn_at IS NOT NULL`,
  ).run(now, requestId);
  return Number(res.changes ?? 0) > 0;
}

export function markReceiptWaiting(
  db: DatabaseSync,
  receiptId: string,
  nextCheckAt: number,
  submissionId?: number | null,
  now = Date.now(),
): boolean {
  if (!Number.isFinite(nextCheckAt)) throw new Error(`markReceiptWaiting: nextCheckAt 不是有限数（${String(nextCheckAt)}）`);
  const res =
    submissionId === undefined
      ? db
          .prepare(
            `UPDATE receipts
                SET next_check_at = CASE WHEN withdrawn_at IS NOT NULL THEN NULL ELSE ? END,
                    updated_at = ?
              WHERE id = ? AND status = 'pending'`,
          )
          .run(nextCheckAt, now, receiptId)
      : cachedPrepare(
          db,
          `UPDATE receipts
                SET next_check_at = CASE WHEN withdrawn_at IS NOT NULL THEN NULL ELSE ? END,
                    active_submission_id = ?,
                    updated_at = ?
              WHERE id = ? AND status = 'pending'`,
        ).run(nextCheckAt, submissionId, now, receiptId);
  return Number(res.changes ?? 0) > 0;
}

/**
 * 判死落定（`pending` → `exhausted`）。
 *
 * `options.watchLateLanding` 默认为真：给运行期新判死的行留一个短观察窗口（{@link RECEIPT_LATE_LANDING_WATCH_MS}），
 * `next_check_at` 兼作窗口截止时刻，供巡检在窗口内做**一次** entry 复查（命中就 `allowFromExhausted` 回滚成
 * `delivered`），到点由巡检收窗（置 NULL）并补写唯一一条「没能送到」。
 *
 * 只有「已经确定没有任何地方可以迟到落地」的路径才关窗：`target_missing`（连目标会话都不在，没有底座记录可读）。
 *
 * `withdrawn_at IS NULL` 是 #512-1 的原子护栏：巡检可能在**读过行之后**才遇到 Stop 的撤回意图写入，
 * 那样它手里的快照还写着「没有撤回」。把这条要求写进 `WHERE` 里，判死就无法越过撤回意图落地——
 * CAS 失败 = 这一拍什么都不做，下一拍按 `stop_recovery` 补齐。
 *
 * 两个 `options` 都是给「意图永远兑现不了」与「没撤回成功的副本 ID 不许丢」这两种例外开的口子，默认都不开：
 *
 * - `clearWithdrawnIntent`（#519-1）：撤回意图唯一的出路是「按 `stop_recovery` 重投一次」，而重投必须有目标会话。
 *   `target_missing` 时这条意图永远不可能兑现，`withdrawn_at IS NULL` 的 CAS 于是每次都失败——行永久 `pending`、
 *   标记永不清、每 60 秒重扫一次（生产实测三拍全是 `pending / withdrawn=true / next=NULL`）。这条路把「无意义的
 *   撤回意图」和判死放进同一条 `UPDATE`：要么一起落定，要么都不动（比「先 clear 再判死」少一个仍会被并发 Stop
 *   重新写回的窗口）。除 `target_missing` 外任何路径都不许开它。
 * `legacy_copies_json` 不在这条 `UPDATE` 里（#519-3 / #520）：与 {@link markReceiptDelivered} 同一条纪律——
 * 「没撤回成功的旧副本 ID」只由清理成功路径收缩，判死 / 盖章都不许顺手抹掉（抹掉之后副本一落地就是重复回执）。
 */
export function markReceiptExhausted(
  db: DatabaseSync,
  receiptId: string,
  expectedAttemptSeq: number,
  now = Date.now(),
  options?: { readonly watchLateLanding?: boolean; readonly clearWithdrawnIntent?: boolean },
): boolean {
  const watchUntil = options?.watchLateLanding === false ? null : now + RECEIPT_LATE_LANDING_WATCH_MS;
  // 两路完整固定串：只缓存过线的「带 withdrawn_at IS NULL」；无 guard（clearWithdrawnIntent）继续 bare。
  const res =
    options?.clearWithdrawnIntent === true
      ? db
          .prepare(
            `UPDATE receipts
          SET status = 'exhausted',
              next_check_at = ?,
              withdrawn_at = NULL,
              updated_at = ?
        WHERE id = ?
          AND status = 'pending'
          AND attempt_seq = ?`,
          )
          .run(watchUntil, now, receiptId, expectedAttemptSeq)
      : cachedPrepare(
          db,
          `UPDATE receipts
          SET status = 'exhausted',
              next_check_at = ?,
              withdrawn_at = NULL,
              updated_at = ?
        WHERE id = ?
          AND status = 'pending'
          AND attempt_seq = ?
          AND withdrawn_at IS NULL`,
        ).run(watchUntil, now, receiptId, expectedAttemptSeq);
  return Number(res.changes ?? 0) > 0;
}

/** 置为 `waived`（这条回执不投递）。同样**不碰** `legacy_copies_json`（#520：待清理副本 ID 只由清理成功路径收缩）。 */
export function markReceiptWaived(db: DatabaseSync, receiptId: string, now = Date.now()): boolean {
  const res = db
    .prepare(
      `UPDATE receipts
          SET status = 'waived',
              next_check_at = NULL,
              withdrawn_at = NULL,
              updated_at = ?
        WHERE id = ?
          AND status = 'pending'`,
    )
    .run(now, receiptId);
  return Number(res.changes ?? 0) > 0;
}

/** 按工作项 id 将仍在 `pending` 的回执置为 `waived`（例如定时任务跟进被抑制）。 */
export function waiveReceiptForWork(db: DatabaseSync, workId: string, now = Date.now()): number {
  const res = db
    .prepare(
      `UPDATE receipts
          SET status = 'waived',
              next_check_at = NULL,
              withdrawn_at = NULL,
              updated_at = ?
        WHERE status = 'pending'
          AND id IN (SELECT receipt_id FROM receipt_work_items WHERE work_id = ?)`,
    )
    .run(now, workId);
  return Number(res.changes ?? 0);
}
