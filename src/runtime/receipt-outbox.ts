/**
 * 单写者回执 Outbox 执行器与纯决策状态机（D258）。
 *
 * 将「初始派送、Stop 撤回恢复、后台退避巡检、强制清仓、升级后遗留收编」全部收敛到同一个串行调度器：
 * 1. **按 `receiptId` 串行互斥**：`deliverTerminalWork`、`stop_recovery`、`sweep`、`flush` 对同一回执排队进入
 *    {@link withReceiptLock}，彻底消除同一瞬间各自读取不同副本后分叉改库与重复提交。
 * 2. **单活提交不变量**：每条 `pending` 回执同一时刻在底座里至多存在一个未决的 `active_request_id`。
 * 3. **故障重试与队列撤回解耦**：
 *    - `stop_recovery`（用户主动中断/停止导致排队项被撤回）直接无损递增 `attempt_seq`（`:re` → `:a2` → `:a3`…），
 *      **不消耗 `failure_retries`**，也不受 15 分钟巡检超时上限影响（#508-1 / 无限次 Stop 安全）。
 *    - `sweep` / `initial` / `flush` 遇到无 entry 且非 `queued` 的死亡提交时，才消耗 `failure_retries` 并受 15 分钟上限约束。
 * 4. **排队永不判死**：底座里 `status === 'queued'` 时永远 `wait`，绝不 `exhaust` 或重投（#499）。
 * 5. **单行失败不拖累整拍、更不阻断启动**：巡检（{@link ReceiptOutbox.sweepDueOnce} / `flushPendingOnce`）
 *    与升级对账（{@link ReceiptOutbox.reconcileLegacyReceipts}）都逐行 `try`/`catch` + `warn`：一条毒行
 *    既不会让同拍其它回执停止投递，也不会把异常冒到 `Platform.start()` 让升级首启起不来。
 */
import type { DatabaseSync } from 'node:sqlite';
import { createLogger } from '../log.js';
import { errorMessage } from './errors.js';
import type { ReceiptRecord } from './delivery-confirm.js';
import { RECEIPT_GIVE_UP_MS, nextReceiptCheckAt } from './delivery-sweep.js';
import {
  OUTBOX_QUERY_CHUNK_SIZE,
  type ReceiptOutboxRow,
  advanceReceiptAttempt,
  adoptLegacyActiveAttempt,
  clearLegacyCopies,
  findReceiptIdByRequestId,
  getReceipt,
  listAllPendingReceipts,
  listDueReceipts,
  listLegacyReconcileReceipts,
  markReceiptDelivered,
  markReceiptExhausted,
  markReceiptWaived,
  markReceiptWaiting,
  recordReceiptSubmission,
} from './receipt-outbox-store.js';
import { receiptAttemptRequestId, receiptRetryRequestId } from './work-ids.js';

const log = createLogger('receipt-outbox');

export type ReceiptTrigger = 'initial' | 'stop_recovery' | 'sweep' | 'flush';

export type OutboxDecision =
  | { readonly kind: 'noop' }
  | { readonly kind: 'deliver'; readonly at: number }
  | { readonly kind: 'wait'; readonly nextCheckAt: number; readonly submissionId: number | null }
  | { readonly kind: 'submit'; readonly requestId: string; readonly attemptSeq: number }
  | {
      readonly kind: 'advance_and_submit';
      readonly nextAttemptSeq: number;
      readonly nextRequestId: string;
      readonly incrementFailureRetry: boolean;
    }
  | { readonly kind: 'exhaust'; readonly reason: 'retry_exhausted' | 'timeout' };

export interface ReceiptTarget {
  readonly conversationId: string;
  /** 若设为 true（例如子代理所属父工单已终态），Outbox 直接将回执置为 `waived` 而不报失败。 */
  readonly waive?: boolean;
}

export interface SubmitReceiptResult {
  readonly submissionId: number | null;
  readonly record?: ReceiptRecord;
}

export interface ReceiptOutboxPorts {
  readonly db: DatabaseSync;
  readonly now: () => number;
  readonly resolveTarget: (row: ReceiptOutboxRow) => Promise<ReceiptTarget | undefined> | ReceiptTarget | undefined;
  readonly readRecord: (conversationId: string, requestId: string) => Promise<ReceiptRecord | undefined>;
  readonly submit: (target: ReceiptTarget, requestId: string, row: ReceiptOutboxRow) => Promise<SubmitReceiptResult>;
  readonly writeExhaustedNote: (row: ReceiptOutboxRow, reason: string) => Promise<void> | void;
  readonly isConversationRecovering?: (conversationId: string) => boolean;
  readonly maxFailureRetries?: number;
  readonly giveUpMs?: number;
}

export interface OutboxSweepStats {
  readonly scanned: number;
  readonly delivered: number;
  readonly waited: number;
  readonly retried: number;
  readonly exhausted: number;
  readonly skipped: number;
  /** 单行抛错被兜住（跳过继续）的行数。为 0 才说明这一拍全量处理成功。 */
  readonly failed: number;
}

export interface LegacyReconcileReport {
  readonly checked: number;
  readonly delivered: number;
  readonly adopted: number;
  readonly cleared: number;
  /** 单行抛错被兜住（留待下次启动重试）的行数。 */
  readonly failed: number;
}

export interface ReceiptOutbox {
  withReceiptLock: <T>(receiptId: string, fn: () => Promise<T>) => Promise<T>;
  reconcile: (
    receiptId: string,
    trigger: ReceiptTrigger,
  ) => Promise<'noop' | 'delivered' | 'waited' | 'retried' | 'exhausted' | 'submitted'>;
  confirmRoutineDelivery: (receiptId: string, conversationId: string) => Promise<'noop' | 'delivered' | 'waited'>;
  recoverWithdrawn: (requestId: string | undefined) => Promise<'handled' | 'not_receipt'>;
  reconcileLegacyReceipts: () => Promise<LegacyReconcileReport>;
  sweepDueOnce: () => Promise<OutboxSweepStats>;
  flushPendingOnce: () => Promise<OutboxSweepStats>;
}

/**
 * 纯状态迁移判定：给定 Outbox 行快照、触发原因与底座提交记录，返回下一步动作。
 */
export function decideReceiptStep(input: {
  readonly row: Pick<
    ReceiptOutboxRow,
    'id' | 'status' | 'attemptSeq' | 'activeRequestId' | 'failureRetries' | 'nextCheckAt' | 'createdAt'
  >;
  readonly trigger: ReceiptTrigger;
  readonly record: ReceiptRecord | undefined;
  readonly now: number;
  readonly maxFailureRetries?: number;
  readonly giveUpMs?: number;
}): OutboxDecision {
  const { row, trigger, record, now } = input;
  const maxFailureRetries = input.maxFailureRetries ?? 1;
  const giveUpMs = input.giveUpMs ?? RECEIPT_GIVE_UP_MS;

  if (row.status !== 'pending') return { kind: 'noop' };

  if (trigger === 'sweep' && row.nextCheckAt !== null && row.nextCheckAt > now) {
    return { kind: 'noop' };
  }

  // 1. 只要已经落进父会话转录（placed / done / 带 entry 的 unanswered），立刻盖章送达。
  if (record?.entry !== undefined) {
    return { kind: 'deliver', at: now };
  }

  // 2. 还在队列里排着 → 永远只等不判死，按退避计划下次巡检时间。
  if (record?.status === 'queued') {
    return {
      kind: 'wait',
      nextCheckAt: nextReceiptCheckAt({ completedAt: row.createdAt, now }),
      submissionId: record.submissionId ?? null,
    };
  }

  // 3. 底座里还没有这条 active_request_id 的提交记录。
  if (record === undefined) {
    // 只有之前已经提交/退避过（nextCheckAt !== null）且巡检已过放弃上限时才判 timeout；
    // 从未建过提交（nextCheckAt === null，例如落库后进程崩溃）即便离线超过 15 分钟仍补第一交。
    if (trigger === 'sweep' && row.nextCheckAt !== null && now - row.createdAt >= giveUpMs) {
      return { kind: 'exhaust', reason: 'timeout' };
    }
    return {
      kind: 'submit',
      requestId: row.activeRequestId,
      attemptSeq: row.attemptSeq,
    };
  }

  // 4. 记录存在、既未进转录也没在排队 → 这一次提交已死亡。
  // Stop 撤回恢复：无损推进 attempt_seq，不计入故障重试也不受 15 分钟放弃窗口影响。
  if (trigger === 'stop_recovery') {
    const nextAttemptSeq = row.attemptSeq + 1;
    return {
      kind: 'advance_and_submit',
      nextAttemptSeq,
      nextRequestId: receiptAttemptRequestId(row.id, nextAttemptSeq),
      incrementFailureRetry: false,
    };
  }

  if (row.failureRetries >= maxFailureRetries) {
    return { kind: 'exhaust', reason: 'retry_exhausted' };
  }

  if (now - row.createdAt >= giveUpMs) {
    return { kind: 'exhaust', reason: 'timeout' };
  }

  const nextAttemptSeq = row.attemptSeq + 1;
  return {
    kind: 'advance_and_submit',
    nextAttemptSeq,
    nextRequestId: receiptAttemptRequestId(row.id, nextAttemptSeq),
    incrementFailureRetry: true,
  };
}

export function createReceiptOutbox(ports: ReceiptOutboxPorts): ReceiptOutbox {
  const chains = new Map<string, Promise<unknown>>();
  const maxFailureRetries = ports.maxFailureRetries ?? 1;
  const giveUpMs = ports.giveUpMs ?? RECEIPT_GIVE_UP_MS;

  async function withReceiptLock<T>(receiptId: string, fn: () => Promise<T>): Promise<T> {
    const prev = chains.get(receiptId) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(fn);
    chains.set(receiptId, next);
    try {
      return await next;
    } finally {
      if (chains.get(receiptId) === next) {
        chains.delete(receiptId);
      }
    }
  }

  async function submitAndConfirm(
    row: ReceiptOutboxRow,
    target: ReceiptTarget,
    requestId: string,
    attemptSeq: number,
  ): Promise<'delivered' | 'waited'> {
    let result: SubmitReceiptResult;
    try {
      result = await ports.submit(target, requestId, row);
    } catch (error) {
      log.warn(`回执提交失败（receipt=${row.id}, req=${requestId}），转退避等待下次巡检`, error);
      const waitAt = ports.now();
      markReceiptWaiting(
        ports.db,
        row.id,
        nextReceiptCheckAt({ completedAt: row.createdAt, now: waitAt }),
        null,
        waitAt,
      );
      return 'waited';
    }

    const afterNow = ports.now();
    recordReceiptSubmission(
      ports.db,
      row.id,
      attemptSeq,
      result.submissionId,
      target.conversationId,
      afterNow,
    );

    const confirmed = result.record ?? (await ports.readRecord(target.conversationId, requestId));
    if (confirmed?.entry !== undefined) {
      markReceiptDelivered(ports.db, row.id, afterNow, { now: afterNow });
      return 'delivered';
    }

    const nextCheckAt = nextReceiptCheckAt({ completedAt: row.createdAt, now: afterNow });
    markReceiptWaiting(
      ports.db,
      row.id,
      nextCheckAt,
      confirmed?.submissionId ?? result.submissionId,
      afterNow,
    );
    return 'waited';
  }

  async function reconcileLocked(
    receiptId: string,
    trigger: ReceiptTrigger,
  ): Promise<'noop' | 'delivered' | 'waited' | 'retried' | 'exhausted' | 'submitted'> {
    const row = getReceipt(ports.db, receiptId);
    if (!row || row.status !== 'pending') return 'noop';

    const now = ports.now();
    if (trigger === 'sweep' && row.nextCheckAt !== null && row.nextCheckAt > now) {
      return 'noop';
    }

    const target = await ports.resolveTarget(row);
    if (target?.waive) {
      markReceiptWaived(ports.db, row.id, now);
      return 'noop';
    }
    if (!target || !target.conversationId) {
      if (markReceiptExhausted(ports.db, row.id, row.attemptSeq, now)) {
        await ports.writeExhaustedNote(row, 'target_missing');
        return 'exhausted';
      }
      return 'noop';
    }

    const record = await ports.readRecord(target.conversationId, row.activeRequestId);
    const stepNow = ports.now();
    const decision = decideReceiptStep({
      row,
      trigger,
      record,
      now: stepNow,
      maxFailureRetries,
      giveUpMs,
    });

    switch (decision.kind) {
      case 'noop':
        return 'noop';

      case 'deliver': {
        markReceiptDelivered(ports.db, row.id, decision.at, { now: decision.at });
        return 'delivered';
      }

      case 'wait': {
        markReceiptWaiting(ports.db, row.id, decision.nextCheckAt, decision.submissionId, stepNow);
        return 'waited';
      }

      case 'exhaust': {
        if (markReceiptExhausted(ports.db, row.id, row.attemptSeq, stepNow)) {
          await ports.writeExhaustedNote(row, decision.reason);
          return 'exhausted';
        }
        return 'noop';
      }

      case 'submit': {
        const outcome = await submitAndConfirm(row, target, decision.requestId, decision.attemptSeq);
        return outcome === 'delivered' ? 'delivered' : trigger === 'initial' ? 'waited' : 'submitted';
      }

      case 'advance_and_submit': {
        const advanced = advanceReceiptAttempt(ports.db, {
          receiptId: row.id,
          expectedAttemptSeq: row.attemptSeq,
          nextAttemptSeq: decision.nextAttemptSeq,
          nextRequestId: decision.nextRequestId,
          incrementFailureRetry: decision.incrementFailureRetry,
          now: stepNow,
        });
        if (!advanced) return 'noop';
        const updated = getReceipt(ports.db, row.id);
        if (!updated || updated.status !== 'pending') return 'noop';
        await submitAndConfirm(updated, target, decision.nextRequestId, decision.nextAttemptSeq);
        return 'retried';
      }
    }
  }

  async function reconcile(
    receiptId: string,
    trigger: ReceiptTrigger,
  ): Promise<'noop' | 'delivered' | 'waited' | 'retried' | 'exhausted' | 'submitted'> {
    return withReceiptLock(receiptId, () => reconcileLocked(receiptId, trigger));
  }

  async function confirmRoutineDelivery(
    receiptId: string,
    conversationId: string,
  ): Promise<'noop' | 'delivered' | 'waited'> {
    return withReceiptLock(receiptId, async () => {
      const row = getReceipt(ports.db, receiptId);
      if (!row || row.status !== 'pending') return 'noop';
      const now = ports.now();
      const rec = await ports.readRecord(conversationId, row.activeRequestId);
      recordReceiptSubmission(
        ports.db,
        row.id,
        row.attemptSeq,
        rec?.submissionId ?? null,
        conversationId,
        now,
      );
      if (rec?.entry !== undefined) {
        markReceiptDelivered(ports.db, row.id, now, { now });
        return 'delivered';
      }
      const nextCheckAt = nextReceiptCheckAt({ completedAt: row.createdAt, now });
      markReceiptWaiting(ports.db, row.id, nextCheckAt, rec?.submissionId ?? null, now);
      return 'waited';
    });
  }

  async function recoverWithdrawn(requestId: string | undefined): Promise<'handled' | 'not_receipt'> {
    if (!requestId) return 'not_receipt';
    const receiptId = findReceiptIdByRequestId(ports.db, requestId);
    if (!receiptId) return 'not_receipt';

    return withReceiptLock(receiptId, async (): Promise<'handled'> => {
      const row = getReceipt(ports.db, receiptId);
      if (!row || row.status !== 'pending' || row.activeRequestId !== requestId) {
        return 'handled';
      }
      await reconcileLocked(receiptId, 'stop_recovery');
      return 'handled';
    });
  }

  async function reconcileLegacyReceipts(): Promise<LegacyReconcileReport> {
    const legacyRows = listLegacyReconcileReceipts(ports.db);
    let checked = 0;
    let delivered = 0;
    let adopted = 0;
    let cleared = 0;
    let failed = 0;

    for (const staleSnapshot of legacyRows) {
      checked += 1;
      // 单行失败不得冒到 `Platform.start()`：抛出去就是「不 listen、`/health` 挂」，升级首启整个起不来。
      // 逐行兜住并记日志，剩余行留给下次启动（`legacy_copies_json` 还在，下次仍会进这张表）。
      try {
        await withReceiptLock(staleSnapshot.id, async () => {
          const row = getReceipt(ports.db, staleSnapshot.id);
          if (!row || row.legacyCopies === null) return;
          const now = ports.now();
          const target =
            row.conversationId !== null ? { conversationId: row.conversationId } : await ports.resolveTarget(row);
          const conversationId = target?.conversationId;
          if (!conversationId) {
            if (row.status === 'exhausted') {
              clearLegacyCopies(ports.db, row.id, now);
              cleared += 1;
            } else if (row.status === 'pending' && markReceiptExhausted(ports.db, row.id, row.attemptSeq, now)) {
              await ports.writeExhaustedNote(row, 'target_missing');
            }
            return;
          }

          const candidateIds: string[] = [];
          const addCandidate = (id: string) => {
            if (id !== '' && !candidateIds.includes(id)) candidateIds.push(id);
          };
          addCandidate(row.activeRequestId);
          addCandidate(receiptRetryRequestId(row.id));
          for (const copyId of row.legacyCopies.copies) addCandidate(copyId);

          const records = new Map<string, ReceiptRecord | undefined>();
          for (const cid of candidateIds) {
            const rec = await ports.readRecord(conversationId, cid);
            records.set(cid, rec);
            if (rec?.entry !== undefined) {
              const marked = markReceiptDelivered(ports.db, row.id, now, {
                allowFromExhausted: row.status === 'exhausted',
                now,
              });
              if (marked) delivered += 1;
              return;
            }
          }

          if (row.status === 'pending') {
            for (const copyId of [...row.legacyCopies.copies].reverse()) {
              const rec = records.get(copyId);
              if (rec?.status === 'queued') {
                const didAdopt = adoptLegacyActiveAttempt(ports.db, {
                  receiptId: row.id,
                  requestId: copyId,
                  submissionId: rec.submissionId ?? null,
                  nextAttemptSeq: Math.max(row.attemptSeq, 1),
                  now,
                });
                if (didAdopt) {
                  adopted += 1;
                  return;
                }
              }
            }
          }

          clearLegacyCopies(ports.db, row.id, now);
          cleared += 1;
        });
      } catch (error) {
        failed += 1;
        log.warn(`升级遗留回执对账单行失败，留待下次启动重试（${staleSnapshot.id}）: ${errorMessage(error)}`);
      }
    }

    return { checked, delivered, adopted, cleared, failed };
  }

  async function scanPage(
    trigger: 'sweep' | 'flush',
    fetchPage: (after?: { readonly createdAt: number; readonly id: string }) => readonly ReceiptOutboxRow[],
  ): Promise<OutboxSweepStats> {
    let scanned = 0;
    let delivered = 0;
    let waited = 0;
    let retried = 0;
    let exhausted = 0;
    let skipped = 0;
    let failed = 0;
    let after: { readonly createdAt: number; readonly id: string } | undefined;

    for (;;) {
      const page = fetchPage(after);
      if (page.length === 0) break;

      for (const row of page) {
        scanned += 1;
        if (row.conversationId !== null && ports.isConversationRecovering?.(row.conversationId)) {
          skipped += 1;
          continue;
        }
        // 单行失败不拖累同一次扫描（旧 `delivery-sweep` 的护栏，重构时连测试一起删了）：
        // `readRecord` / `resolveTarget` / `submit` 都可能抛（底座连接已关、目标会话不在…）。扫描按
        // `created_at ASC` 推进，最老一条持久性失败若冒到外层，本页其余行这一拍全不处理且没有任何报错
        // ——全平台回执投递就这么静默停摆。逐行兜住记日志，cursor 照常前进。
        try {
          const outcome = await reconcile(row.id, trigger);
          if (outcome === 'delivered') delivered += 1;
          else if (outcome === 'waited' || outcome === 'submitted') waited += 1;
          else if (outcome === 'retried') retried += 1;
          else if (outcome === 'exhausted') exhausted += 1;
          else skipped += 1;
        } catch (error) {
          failed += 1;
          log.warn(`回执巡检单行失败，跳过继续（${trigger} / ${row.id}）: ${errorMessage(error)}`);
        }
      }

      if (page.length < OUTBOX_QUERY_CHUNK_SIZE) break;
      const last = page[page.length - 1]!;
      after = { createdAt: last.createdAt, id: last.id };
    }

    return { scanned, delivered, waited, retried, exhausted, skipped, failed };
  }

  async function sweepDueOnce(): Promise<OutboxSweepStats> {
    const scanNow = ports.now();
    return scanPage('sweep', (after) =>
      listDueReceipts(ports.db, scanNow, { limit: OUTBOX_QUERY_CHUNK_SIZE, after }),
    );
  }

  async function flushPendingOnce(): Promise<OutboxSweepStats> {
    return scanPage('flush', (after) =>
      listAllPendingReceipts(ports.db, { limit: OUTBOX_QUERY_CHUNK_SIZE, after }),
    );
  }

  return {
    withReceiptLock,
    reconcile,
    confirmRoutineDelivery,
    recoverWithdrawn,
    reconcileLegacyReceipts,
    sweepDueOnce,
    flushPendingOnce,
  };
}
