/**
 * 合并回执的分桶（C1-h 工单 H2）。
 *
 * 方案：[c1g-h-i-plan.md](../../docs/archive/refactor/c1g-h-i-plan.md) §2.4；规格：
 * [账本 §3.3](../../docs/archive/refactor/01-spec-workitems-ledger.md)。本模块**只算桶和 `flushAt`**：不 `submit`、
 * 不读库、不读时钟（`now` 只在调用方判「到点没有」时用，这里一个时间函数都不调）。
 *
 * 窗口规则只有一条式子：
 *
 * ```text
 * flushAt = min(openedAt + 120_000, lastAt + 60_000)
 * ```
 *
 * `openedAt` / `lastAt` 取桶内项的 `completed_at`。下一条 `completed_at >= flushAt` 就另开桶。三种规格里的例子
 * 都能从这个式子推出来（用例 1–3 锁着）：0/59 并成一条、flush 在 119 秒；0/61 分成两条（60 秒那一刻桶已经刷了）；
 * 0/50/100 并进同一条（硬顶 120 秒）、121 另开。
 *
 * 两条写歪了就会**重投**或**漏收**：
 *
 * 1. **`decision` / `blocked` / `turn_limit` / `cancelled` / 全部 `routine_run` 绝不进桶。** 它们各自立刻按自己的
 *    id 交，而且**不把 debounce 往后推**——所以 {@link bucketReceipts} 先把不可合并的滤掉，再用剩下的算窗口；
 *    否则一条 `turn_limit` 会让同窗别人的回执多等一轮。
 * 2. **桶里只有一条时不能用批形状。** 那一条要用它**原来的** input 与**原来的** requestId（`report:<id>`），否则
 *    同一件事在父会话里会有两个 id、两个模型回合。长度判断留给调用方：{@link ReceiptBatch.items} `.length >= 2`
 *    才是批。
 *
 * 本模块**零行为**：没人 import 它（H4 才接线），合进来对在跑的会话和定时任务没有任何影响。
 */
import { isResumableFailureReason } from '../contracts/work.js';
import type { FailureReason } from './turn-limit.js';

/** 桶内两家回执（`completed_at`）之间最长隔多久还并进同一条。 */
export const BATCH_WINDOW_MS = 60_000;
/**
 * 一个桶从 `openedAt` 起最多攒多久——硬顶。没有它，一条持续有活干的父会话永远等不到汇总。
 *
 * `openedAt + 硬顶` 与 `lastAt + 窗口` 谁小听谁的：活干得密（`lastAt` 一直追上来）时硬顶说了算。
 */
export const BATCH_MAX_MS = 120_000;

/** 可合并的两个 `kind`：工单与分身。`routine_run` 一律直投，不走批。 */
const MERGEABLE_KINDS: ReadonlySet<string> = new Set(['assignment', 'subagent']);

/**
 * 可合并的失败原因：`''`（失败但给不出真因）/ `unknown`。
 *
 * **可续跑的原因一律不可合并**（`isResumableFailureReason`：`turn_limit` / `provider_error`）。理由是回执 Outbox
 * 的一条不变量（`docs/archive/refactor/c1h-h4b-plan.md` §2.1）：能从 `failed` 回到 `running` 的
 * 行会再开一轮、产生第二条回执（`report:<id>:<round>`），而 `receipts` 里那一轮的行还可能是 `pending`——
 * Outbox 重投时按**当前**行拼正文，一条 `running` 行会被拼成假的 `[任务 #<id> 完成]`。
 *
 * `turn_limit` 从来不在里面（D146 起就是这样）；`provider_error` 在 D262 可续跑之后也必须退出来。
 */
const MERGEABLE_FAILURE_REASONS: ReadonlySet<string> = new Set(['', 'unknown']);

/**
 * 一条等着送出的终态行（`work_items` 的那几列）。`completedAt` 是桶的时钟，`failureReason` 缺省按 `''` 算
 * （DDL 的默认值就是空串）。
 */
export interface BatchCandidate {
  readonly workId: string;
  /** `work_items.kind`：`assignment` / `subagent` / `routine_run`。 */
  readonly kind: string;
  /** `work_items.status`：终态之一。 */
  readonly status: string;
  /** 失败了才有意义；`''` = 失败但没真因。 */
  readonly failureReason?: FailureReason;
  /** 落终态的时刻（`work_items.completed_at`）。 */
  readonly completedAt: number;
}

/** 一个窗口内的若干条回执。`items` 已按 `(completedAt, workId)` 排好（批里的条目顺序是规格定的）。 */
export interface ReceiptBatch {
  /** 桶里最早那条的 `completedAt`：批 id 的后半段就是它（崩溃重放交回同一条，D42）。 */
  readonly openedAt: number;
  /** 到点就刷：`min(openedAt + 120_000, lastAt + 60_000)`。合并 entry 的 `batch.closedAt` 用它。 */
  readonly flushAt: number;
  readonly items: readonly BatchCandidate[];
}

/**
 * 这一条能不能进桶（账本 §3.3 的「可合并」四行）。纯函数：只看 `kind` / `status` / `failureReason`。
 *
 * 不在表里的一律 `false`：`decision` / `blocked` 是 C1-d 的进展而不是终态回执，`cancelled` 要立刻告诉父 Bot
 * 别再等，可续跑的失败（`turn_limit` / `provider_error`）要立刻决定续不续 / 重试不重试，`routine_run` 直投。
 * 默认 `false` 是刻意的——将来多了新状态，它进不了桶会被立刻发现，而不是被悄悄攒进汇总。
 */
export function isMergeable(item: Pick<BatchCandidate, 'kind' | 'status' | 'failureReason'>): boolean {
  if (!MERGEABLE_KINDS.has(item.kind)) return false;
  if (item.status === 'completed' || item.status === 'timeout') return true;
  if (item.status !== 'failed') return false;
  const reason = item.failureReason ?? '';
  // 第二道闸：`MERGEABLE_FAILURE_REASONS` 已经不含可续跑原因，这里再按 allowlist 挡一次——将来有人把某个
  // 可续跑原因加回上面那张表，也进不了桶（`test/delivery-batch.test.ts` 用例 8 / 9 钉着这个方向）。
  if (isResumableFailureReason(reason)) return false;
  return MERGEABLE_FAILURE_REASONS.has(reason);
}

/** `(completedAt, workId)` 升序：规格里 `batch.items` 就按这个顺序，同刻的两条靠 id 定先后。 */
function byCompletedAt(a: BatchCandidate, b: BatchCandidate): number {
  if (a.completedAt !== b.completedAt) return a.completedAt - b.completedAt;
  return a.workId < b.workId ? -1 : a.workId > b.workId ? 1 : 0;
}

/**
 * 这个桶什么时候刷。空桶没有窗口，直接抛（调用方的 bug，不吞）。
 *
 * 只接受有限数：`completed_at` 是 NULL / NaN 的行不能参与分桶——算出来 NaN 的 `flushAt` 会让桶永远不刷，
 * 而用户只会看到「回执没来」。这种行由调用方按单条直投（本函数不替它猜时间）。
 */
export function batchFlushAt(items: readonly BatchCandidate[]): number {
  if (items.length === 0) throw new Error('batchFlushAt: 空桶没有 flushAt');
  let openedAt = Number.POSITIVE_INFINITY;
  let lastAt = Number.NEGATIVE_INFINITY;
  for (const item of items) {
    if (!Number.isFinite(item.completedAt)) {
      throw new Error(`batchFlushAt: ${item.workId} 的 completedAt 不是有限数（${String(item.completedAt)}）`);
    }
    openedAt = Math.min(openedAt, item.completedAt);
    lastAt = Math.max(lastAt, item.completedAt);
  }
  return Math.min(openedAt + BATCH_MAX_MS, lastAt + BATCH_WINDOW_MS);
}

/**
 * 把一堆积压的回执分成桶。先滤掉不可合并的（它们由调用方按单条立即送），再按 `(completedAt, workId)` 排序，
 * 然后一条一条地问「`completed_at` 是不是还落在当前桶的 `flushAt` 之前」——是就并进去并重算 `flushAt`，
 * 不是就以它为 `openedAt` 另开一个桶。
 *
 * 不修改入参（排序在副本上做）；同样的输入永远同样的输出，重启后按 `completed_at` 重放同一条规则。
 */
export function bucketReceipts(items: readonly BatchCandidate[]): readonly ReceiptBatch[] {
  const rows = items.filter(isMergeable).slice().sort(byCompletedAt);
  const buckets: { openedAt: number; flushAt: number; items: BatchCandidate[] }[] = [];
  for (const row of rows) {
    const open = buckets.at(-1);
    // `<` 而不是 `<=`：正好落在 flushAt 上的那条属于**下一个**窗口（那 60 秒的桶已经刷了）。
    if (open !== undefined && row.completedAt < open.flushAt) {
      open.items.push(row);
      open.flushAt = batchFlushAt(open.items);
      continue;
    }
    buckets.push({ openedAt: row.completedAt, flushAt: batchFlushAt([row]), items: [row] });
  }
  return buckets;
}
