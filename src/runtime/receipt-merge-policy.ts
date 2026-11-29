/**
 * 回执是否可合并的政策（原 `delivery-batch.ts` 里仍存活的部分）。
 *
 * 合批窗口调度（`bucketReceipts` / `batchFlushAt` / `BATCH_WINDOW_MS` / `BATCH_MAX_MS`）已删除；
 * 本模块只保留 {@link isMergeable} 与政策表，供 {@link import('./delivery-ledger.js').receiptForMerge}
 * 判断一条终态是否进入回执 Outbox（`required`）。不 `submit`、不读库、不读时钟、不做分桶。
 */
import { isResumableFailureReason } from '../contracts/work.js';
import type { FailureReason } from './turn-limit.js';

/** 可合并的两个 `kind`：工单与分身。`routine_run` 一律直投，不走合并政策。 */
const MERGEABLE_KINDS: ReadonlySet<string> = new Set(['assignment', 'subagent']);

/**
 * 可合并的失败原因：`''`（失败但给不出真因）/ `unknown`。
 *
 * **可续跑的原因一律不可合并**（`isResumableFailureReason`：`turn_limit` / `provider_error`）。理由是回执 Outbox
 * 的一条不变量（`docs/archive/refactor/c1h-h4b-plan.md` §2.1）：能从 `failed` 回到 `running` 的
 * 行会再开一轮、产生第二条回执（`report:<id>:<round>`），而 `receipts` 里那一轮的行还可能是 `pending`——
 * Outbox 重投时按**当前**行拼正文，一条 `running` 行会被拼成假的 `[任务 #<id> 完成]`。
 *
 * `turn_limit` 从来不在里面（D146 起就是这样）；`provider_error` 在 D263 可续跑之后也必须退出来。
 */
const MERGEABLE_FAILURE_REASONS: ReadonlySet<string> = new Set(['', 'unknown']);

/** {@link isMergeable} 只看这三列。 */
export interface MergeableReceiptInput {
  readonly kind: string;
  readonly status: string;
  /** 失败了才有意义；缺省按 `''` 算（DDL 的默认值就是空串）。 */
  readonly failureReason?: FailureReason;
}

/**
 * 这一条能不能按可合并回执处理（账本 §3.3 的「可合并」四行）。纯函数：只看 `kind` / `status` / `failureReason`。
 *
 * 不在表里的一律 `false`：`decision` / `blocked` 是 C1-d 的进展而不是终态回执，`cancelled` 要立刻告诉父 Bot
 * 别再等，可续跑的失败（`turn_limit` / `provider_error`）要立刻决定续不续 / 重试不重试，`routine_run` 直投。
 * 默认 `false` 是刻意的——将来多了新状态，它进不了可合并集合会被立刻发现，而不是被悄悄当成可合并。
 */
export function isMergeable(item: MergeableReceiptInput): boolean {
  if (!MERGEABLE_KINDS.has(item.kind)) return false;
  if (item.status === 'completed' || item.status === 'timeout') return true;
  if (item.status !== 'failed') return false;
  const reason = item.failureReason ?? '';
  // 第二道闸：`MERGEABLE_FAILURE_REASONS` 已经不含可续跑原因，这里再按 allowlist 挡一次——将来有人把某个
  // 可续跑原因加回上面那张表，也进不了可合并集合（`test/receipt-merge-policy.test.ts` 钉着这个方向）。
  if (isResumableFailureReason(reason)) return false;
  return MERGEABLE_FAILURE_REASONS.has(reason);
}
