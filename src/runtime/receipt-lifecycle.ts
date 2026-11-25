import type { ReceiptOutboxRow } from './receipt-outbox-store.js';
import type { ReceiptRecord } from './delivery-confirm.js';
import { nextReceiptCheckAt, RECEIPT_GIVE_UP_MS } from './delivery-sweep.js';
import { receiptAttemptRequestId } from './work-ids.js';

const LEGACY_WATCH_MS = 24 * 60 * 60_000;

export function migrationWatchEligible(createdAt: number, now: number) {
  return createdAt + LEGACY_WATCH_MS >= now;
}
type Phase = 'pending' | 'delivered' | 'waived' | 'migration_watch' | 'observing' | 'closed';
type Snapshot = Pick<ReceiptOutboxRow, 'status' | 'createdAt' | 'nextCheckAt'> & Partial<Pick<ReceiptOutboxRow, 'legacyCopies'>>;

export function receiptPhase(row: Snapshot, now: number): Phase {
  if (row.status !== 'exhausted') return row.status;
  if (row.nextCheckAt !== null) return 'observing'; // 到点仍要终检，明确收窗后才是 closed
  return row.legacyCopies?.checkLateLanding && migrationWatchEligible(row.createdAt, now) ? 'migration_watch' : 'closed';
}

export function landingTransition(phase: Phase, landed: boolean) {
  return landed && (phase === 'pending' || phase === 'observing' || phase === 'migration_watch') ? 'deliver' : 'noop';
}

export function observationStep(row: Snapshot, now: number, landed: boolean, recovering: boolean) {
  const phase = receiptPhase(row, now);
  if (phase !== 'observing' || recovering) return 'noop';
  return landingTransition(phase, landed) === 'deliver' ? 'deliver' :
    row.nextCheckAt !== null && row.nextCheckAt <= now ? 'close' : 'noop';
}

/** 生命周期决定能否收编/等待；撤回清单独立计算，终态本身从不代表清理成功。 */
export function reconcilePlan(row: ReceiptOutboxRow, now: number, landed: boolean, queued: readonly string[]) {
  const phase = receiptPhase(row, now);
  const delivery = landingTransition(phase, landed);
  const watching = !landed && (phase === 'migration_watch' || (phase === 'observing' && row.legacyCopies?.checkLateLanding === true));
  const adopt = phase === 'pending' && !landed ? queued[0] : undefined;
  const keep = adopt ?? (watching ? queued[0] : undefined);
  return { delivery, adopt, watching, keep, withdraw: queued.filter(id => id !== keep) };
}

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
  /** 这一行的活跃提交已经被（或马上要被）Stop 撤掉（`receipts.withdrawn_at`）。见文件头第 7 条。 */
  readonly withdrawn?: boolean;
  /** 目标会话正在 Stop → 恢复保护窗口里（`isConversationRecovering`）。 */
  readonly recovering?: boolean;
}): OutboxDecision {
  const decision = decideReceiptCore(input);
  // 恢复保护窗口里绝不下终局判定（#512-1）：窗口内那条提交可能马上被重新入队，此刻判死就是不可纠正的假失败。
  // 只拦 `exhaust`（`deliver` / `wait` / `advance` 照常），`stop_recovery` 自己也不受限——它就是恢复的一部分。
  if (decision.kind === 'exhaust' && input.recovering === true && input.trigger !== 'stop_recovery') {
    return {
      kind: 'wait',
      nextCheckAt: nextReceiptCheckAt({ completedAt: input.row.createdAt, now: input.now }),
      submissionId: input.record?.submissionId ?? null,
    };
  }
  return decision;
}

function decideReceiptCore(input: {
  readonly row: Pick<
    ReceiptOutboxRow,
    'id' | 'status' | 'attemptSeq' | 'activeRequestId' | 'failureRetries' | 'nextCheckAt' | 'createdAt'
  >;
  readonly trigger: ReceiptTrigger;
  readonly record: ReceiptRecord | undefined;
  readonly now: number;
  readonly maxFailureRetries?: number;
  readonly giveUpMs?: number;
  readonly withdrawn?: boolean;
  readonly recovering?: boolean;
}): OutboxDecision {
  const { row, trigger, record, now } = input;
  const maxFailureRetries = input.maxFailureRetries ?? 1;
  const giveUpMs = input.giveUpMs ?? RECEIPT_GIVE_UP_MS;

  if (receiptPhase(row, now) !== 'pending') return { kind: 'noop' };

  if (trigger === 'sweep' && row.nextCheckAt !== null && row.nextCheckAt > now) {
    return { kind: 'noop' };
  }

  // 1. 只要已经落进父会话转录（placed / done / 带 entry 的 unanswered），立刻盖章送达。
  if (landingTransition(receiptPhase(row, now), record?.entry !== undefined) === 'deliver') {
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

  // 3. 撤回意图（#512-1）：Stop 已经（或马上要）撤掉这一条活跃提交，账本欠一次 `stop_recovery`。
  //    走到这里说明底座里那条记录既没进转录、也不再排队 —— 这是**撤回**，不是故障：无损推进
  //    `attempt_seq`，既不消耗 `failure_retries`，也不受 15 分钟放弃上限约束（#508-1 / #512-1）。
  //    排在「排队 → wait」之后：意图只是意图，底座说还在排队就以底座为准（那次撤回没成真）。
  if (input.withdrawn === true) {
    const nextAttemptSeq = row.attemptSeq + 1;
    return {
      kind: 'advance_and_submit',
      nextAttemptSeq,
      nextRequestId: receiptAttemptRequestId(row.id, nextAttemptSeq),
      incrementFailureRetry: false,
    };
  }

  // 4. 底座里还没有这条 active_request_id 的提交记录。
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

