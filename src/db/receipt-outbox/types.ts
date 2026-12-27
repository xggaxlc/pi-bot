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

export interface EnqueueReceiptInput {
  readonly id: string;
  readonly kind: ReceiptKind;
  readonly conversationId: string | null;
  readonly workIds: readonly string[];
  readonly createdAt: number;
  readonly now: number;
}

export interface DueReceiptsQuery {
  readonly limit?: number;
  readonly after?: { readonly createdAt: number; readonly id: string };
}

export interface LegacyMigrationResult {
  readonly migratedWorkItems: number;
  readonly createdReceipts: number;
  readonly healedMembers: number;
}
