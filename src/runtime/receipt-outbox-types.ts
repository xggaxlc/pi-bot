/**
 * 回执 Outbox 的中性类型与迁移观察窗判定。
 *
 * store 与 lifecycle 都只依赖本模块，彼此不再互相 import（含 type-only）。
 * 行为与抽离前一致：迁移期 24 小时观察窗（{@link migrationWatchEligible}）。
 */

export type ReceiptKind = 'assignment' | 'subagent' | 'routine_run' | 'batch';
export type ReceiptOutboxStatus = 'pending' | 'delivered' | 'exhausted' | 'waived';

export interface LegacyCopiesPayload {
  readonly orphaned?: true; // 无目标且已过重试期：保留证据，不再自动重试。
  readonly checkLateLanding: boolean;
  readonly copies: readonly string[];
}

export interface ReceiptOutboxRow {
  readonly id: string;
  readonly kind: ReceiptKind;
  readonly conversationId: string | null;
  readonly status: ReceiptOutboxStatus;
  readonly attemptSeq: number;
  readonly activeRequestId: string;
  readonly activeSubmissionId: number | null;
  readonly failureRetries: number;
  /**
   * 「Stop 已经（或马上要）撤掉这一行的活跃提交」的可持久化意图（#512-1）；`null` = 没有。
   *
   * 只表达意图，真值永远读底座：已进转录直接盖章、已经死了按 `stop_recovery` 推进；**巡检读到 `queued` 不得
   * 清掉它**（#518-1，防止 Stop 在写标记之后、abort 之前遇到并发巡检把跨重启证据擦掉），只有 Stop 确认
   * 该项未被撤回或 `advanceReceiptAttempt` / 终态转换落定后才清掉。见 `receipt-outbox.ts` 的 `decideReceiptStep`。
   */
  readonly withdrawnAt: number | null;
  readonly nextCheckAt: number | null;
  readonly createdAt: number;
  readonly deliveredAt: number | null;
  readonly updatedAt: number;
  readonly legacyCopies: LegacyCopiesPayload | null;
  readonly workIds: readonly string[];
}

const LEGACY_WATCH_MS = 24 * 60 * 60_000;

/** 迁移期 24 小时观察窗：升级前判死的行可能第二天开机才补上一次核对。 */
export function migrationWatchEligible(createdAt: number, now: number) {
  return createdAt + LEGACY_WATCH_MS >= now;
}
