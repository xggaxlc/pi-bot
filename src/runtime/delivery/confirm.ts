/**
 * 送达确认：一条回执的当前 requestId 到底**落地了没有**（C1-h 工单 H1，D258 收敛为单记录判定）。
 *
 * 本模块**只交纯函数**：吃「提交记录长什么样」，吐「账本该做什么」，不连 harness、不读库、不读时钟（`now` 由调用方给）。
 *
 * 核心口径：
 * 1. **不看 `submit()` 的返回值，只看底座里的那条记录。** 还在排队时点停止会被 `withdrawQueuedInputs()` 撤掉。
 * 2. **只被撤掉的是 queued。** 已 `placed` 的输入结算成 `unanswered` 时保留 `entry`；判「进没进转录」看 `entry` 是否存在。
 * 3. **`:re` 只一次，且原 id 还活着时不许 `:re`。** 工单/分身/定时卡片的并发单写者调度在 `receipt-outbox.ts`（单活不变量），
 *    本文件也继续服务于 `RoutineDelivery.submitWake` 的单记录两步试探。
 *
 * 本模块**零行为**：纯函数，不连 harness、不读库、不读时钟。
 */
import { isReceiptRetryRequest, receiptRetryRequestId } from '../work-ids.js';

/**
 * 判定一条回执所读的提交记录——`pi-durable` 的 `SubmissionRecord` 里参与判定的几列。
 *
 * 回执只有两种提交：`input`（要叫醒模型的回执 / 叫醒）与 `write`（display-only 的卡片与 note）。`continue`
 * 结构上不可能出现在这里（它不落 entry），所以类型里不收。
 */
export interface ReceiptRecord {
  readonly type: 'input' | 'write';
  readonly status: 'queued' | 'placed' | 'done' | 'unanswered';
  /** 进了转录就有值。`unanswered` 的 `input` 也保留它。 */
  readonly entry?: unknown;
  /** `unanswered` 的原因（`aborted` / `stale` / `model_error` …），只用于诊断，不参与判定。 */
  readonly reason?: string;
  /** 底座分配的数值 submission id（可选，仅作诊断与 Outbox 记录）。 */
  readonly submissionId?: number;
}

/**
 * 账本这一步该做什么：
 * - `submit`：底座里没有这条记录 → 用当前 `requestId` 提交一次（幂等，D42）。
 * - `observe`：还排着队 → 只观察，不提交、不写 `delivered_at`。
 * - `stamp`：进了转录 → 写 `delivered_at = now`。
 * - `retry`：记录已死且还没换过 key → 用 `:re` 提交一次。
 * - `exhausted`：`:re` 也死了 → 放弃。
 */
export type ReceiptVerdict =
  | { readonly action: 'submit'; readonly requestId: string }
  | { readonly action: 'observe' }
  | { readonly action: 'stamp'; readonly deliveredAt: number }
  | { readonly action: 'retry'; readonly requestId: string }
  | { readonly action: 'exhausted' };

/**
 * 一条回执提交记录的下一步。纯函数：同样的 `(requestId, record, now)` 永远同一个答案，不读时钟、不读库。
 */
export function confirmReceipt(input: {
  readonly requestId: string;
  readonly record: ReceiptRecord | undefined;
  readonly now: number;
}): ReceiptVerdict {
  const { requestId, record, now } = input;
  if (record?.entry !== undefined) return { action: 'stamp', deliveredAt: now };
  if (record?.status === 'queued') return { action: 'observe' };
  if (record === undefined) return { action: 'submit', requestId };
  if (isReceiptRetryRequest(requestId)) return { action: 'exhausted' };
  return { action: 'retry', requestId: receiptRetryRequestId(requestId) };
}
