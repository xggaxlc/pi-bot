/**
 * 送达确认：一条回执的 requestId 到底**落地了没有**（C1-h 工单 H1）。
 *
 * 方案：[c1g-h-i-plan.md](../../docs/archive/refactor/c1g-h-i-plan.md) §2.3 的确认表；规格：
 * [账本 §3.1](../../docs/archive/refactor/01-spec-workitems-ledger.md)。本模块**只交纯函数**：吃「提交记录长什么样」，
 * 吐「账本该做什么」，不连 harness、不读库、不读时钟（`now` 由调用方给）。
 *
 * 三条口径写歪了就会**重复回执**或**丢回执**：
 *
 * 1. **不看 `submit()` 的返回值，只看底座里的那条记录。** `submit()` 返回 ≠ 父会话里有这条 entry：输入还在
 *    排队时点一次停止就撤掉了（`withdrawQueuedInputs()` 只处理 inbox 里的 queued 项），账本若已写
 *    `delivered_at`，巡检再也不会补。
 * 2. **只被撤掉的是 queued。** 底座 `abort()`/`withdrawQueuedInputs()` 只结算仍在 inbox 里的项；已 `placed`
 *    的输入撤不回来（`abort()` 对它返回 `already_placed`），而且它结算成 `unanswered` 时**保留 `entry`**
 *    （`applySubmissionChange()`：an unanswered input keeps its entry）。所以判「进没进转录」看 `entry`，
 *    不看 `status` 是不是 `done`——否则父 Bot 中途被停会把一条已经在时间线里的回执判成「死了」，再投一条。
 * 3. **`:re` 只一次，且原 id 还活着时不许 `:re`。** 底座对已知 requestId 交回第一条（含已死的），所以要换新
 *    key；但只能换一次，第二次就得放弃（`exhausted`），否则同一条回执会在父会话里越滚越多。
 * 4. **同一条回执的副本也要看。** 「停止 → 重新入队」把回执放回队列时用的是一张自己的 id
 *    （`receipt-copy:<workId>:<token>`，D42 不给复用原 id），账本把它的 id 记在 `meta.receipt_copies`。只看原
 *    id 就会把「副本还在排队」读成「这条回执死了」——放弃 + 清副本，把一份实际还能送达的回执删掉（#502）。
 *    优先级与单条记录一致：**任何一条进了转录**就算送达，**任何一条还在排队**就只观察。
 * 5. **整张回执一起判，别按行判。** 一批回执共用**一个** `receipt_id`（多行），而副本与 `:re` 只记在**其中一行**
 *    上。按行判就会在那一行盖章 / 换 key 之后丢掉共享证据：剩下的行把「已经送达」读成「死了」（#506）。所以证据
 *    取**并集**（{@link confirmSharedReceipt}：原 id + `:re` + 副本），盖章与放弃也按 `receipt_id` 整批写。
 *
 * 本模块**零行为**：纯函数，不连 harness、不读库、不读时钟。
 */
import { isReceiptRetryRequest, receiptRetryRequestId } from './work-ids.js';

/**
 * 判定一条回执所读的提交记录——`pi-durable` 的 `SubmissionRecord` 里**只有这几列**参与判定。
 *
 * 回执只有两种提交：`input`（要叫醒模型的回执 / 叫醒）与 `write`（display-only 的卡片与 note）。`continue`
 * 结构上不可能出现在这里（它不落 entry），所以类型里不收——让需要它的调用方先编译不过，而不是在运行期猜。
 */
export interface ReceiptRecord {
  readonly type: 'input' | 'write';
  readonly status: 'queued' | 'placed' | 'done' | 'unanswered';
  /** 进了转录就有值。`unanswered` 的 `input` 也保留它（见文件头第 2 条）。 */
  readonly entry?: unknown;
  /** `unanswered` 的原因（`aborted` / `stale` / `model_error` …），只用于诊断，不参与判定。 */
  readonly reason?: string;
}

/**
 * 账本这一步该做什么。四个判定 + 一个「再试」的 kebab：
 *
 * - `submit`：底座里没有这条记录 → 用**原 id** 再交一次（同一 id 幂等，D42；不必也不该换成 `:re`）。
 * - `observe`：还排着队（或它的副本还排着队）→ 只观察，不提交、不写 `delivered_at`（停止还会撤）。
 * - `stamp`：进了转录 → 写 `delivered_at = now`（`now` 由调用方给，本模块不读时钟）。
 * - `retry`：记录已死且还没换过 key → 用一次 `:re` 交（原 id 已死，换 key 不是重复投递）。
 * - `exhausted`：`:re` 也死了 → 放弃，改投 display-only 的 `report-exhausted:`，不再试。
 */
export type ReceiptVerdict =
  | { readonly action: 'submit'; readonly requestId: string }
  | { readonly action: 'observe' }
  | { readonly action: 'stamp'; readonly deliveredAt: number }
  | { readonly action: 'retry'; readonly requestId: string }
  | { readonly action: 'exhausted' };

/**
 * 同一张回执换过的那把 key（`:re`）与它的记录。由**同一批**里持有 `:re` 的那一行提供（`pendingReceipts` 按
 * `retryBaseOf` 取并集）：批的每一行看同一份证据，才不会一行判死、另一行还在等。
 */
export interface ReceiptRetryState {
  /** `:re` 的 id（就是 `receiptRetryRequestId(原 id)`）。 */
  readonly requestId: string;
  /** 底座里那条记录；`undefined` = claim 过但还没交出去（崩在中间）。 */
  readonly record?: ReceiptRecord;
}

/**
 * 一条回执的下一步。纯函数：同样的 `(requestId, record, copies, now)` 永远同一个答案，不读时钟、不读库。
 *
 * 「15 分钟还没有 entry」这条**不在这里**：它要看行上的 `completed_at` 与轮次，属于巡检的退避（H3）。
 * 这里只回答「凭这几条记录，现在能不能算送到了」。
 *
 * 单条形状（只有原 id 与副本）；一批共享 `receipt_id` 的多行走 {@link confirmSharedReceipt}，证据取并集。
 */
export function confirmReceipt(input: {
  /** 这条回执真正提交用的 requestId（原 id 或它的 `:re`）。 */
  readonly requestId: string;
  /** 底座里这个 id 的记录；没有就是 `undefined`（从不读第二个 id）。 */
  readonly record: ReceiptRecord | undefined;
  /**
   * 同一条回执的其它副本（「停止 → 重新入队」重投的那条，见 `work-ids.ts` 的 `receipt-copy:`）的记录。
   * 顺序无关：只要有一条进了转录就算送达、只要有一条还在排队就只观察。`undefined` = 这条回执没有副本。
   */
  readonly copies?: readonly (ReceiptRecord | undefined)[];
  /** 写 `delivered_at` 用的当前时刻，由调用方给。 */
  readonly now: number;
}): ReceiptVerdict {
  return confirmSharedReceipt(input);
}

/**
 * **整张回执**的下一步：原 id、它换过的那把 `:re`、以及「停止 → 重新入队」重投的副本，证据合起来判一次。
 *
 * 为什么必须一起判（#506）：一批回执共用**一个** `receipt_id`，但账本的行是**多行**（一行一件工作）。只看自己
 * 这一行就会出两种错：
 *
 * - 副本只记在批的第一行上（`meta.receipt_copies` 挂在被撤的那一行）。那一行先盖章之后就从巡检的候选里消失了，
 *   剩下的行再也看不到「副本已经落地」这份证据，于是被判 `exhausted`，还写一条「本窗口 N 项回执没能送到」——
 *   可整批其实早就送达了。
 * - 重交的 `:re` 也只记在**一行**的 `receipt_id` 上（`claimReceipt` 是单行 CAS）。剩下的行读到原 id 还死着，
 *   就在 `:re` 还排着队的时候把整批判死，顺手把活着的 `:re` 行也改成 `exhausted`。
 *
 * 判定顺序与单条一致，只是证据取**并集**：任何一条进了转录 → 送达；任何一条还在排队 → 只观察；都死了才谈再交与
 * 放弃。`retry` 缺省时行为与 {@link confirmReceipt} 完全一样。
 */
export function confirmSharedReceipt(input: {
  readonly requestId: string;
  readonly record: ReceiptRecord | undefined;
  /** 同一张回执换过的那把 `:re`（`requestId` 自己就是 `:re` 时忽略）。 */
  readonly retry?: ReceiptRetryState;
  readonly copies?: readonly (ReceiptRecord | undefined)[];
  readonly now: number;
}): ReceiptVerdict {
  const { requestId, record, copies = [], now } = input;
  // 自己就是那把 `:re` 时「换过 key」的信息没有意义（不然会自己指向自己）。
  const retry = input.retry?.requestId === requestId ? undefined : input.retry;
  // 撤不回来的那一条最优先：**任何一条**（原 id、它的 `:re`、它的副本）进了转录，用户就已经看见了，这一条不许再判死。
  // `unanswered` 的 input 保留 `entry`（`applySubmissionChange()`），所以判「进没进转录」看 `entry`，不看 `status`。
  if (record?.entry !== undefined || retry?.record?.entry !== undefined) return { action: 'stamp', deliveredAt: now };
  if (copies.some((copy) => copy?.entry !== undefined)) return { action: 'stamp', deliveredAt: now };
  // 还在排队：停止会把它撤掉，所以现在既不算送达、也不再交第二条。副本 / `:re` 排着也一样——那是「还没轮到」。
  if (record?.status === 'queued' || retry?.record?.status === 'queued') return { action: 'observe' };
  if (copies.some((copy) => copy?.status === 'queued')) return { action: 'observe' };
  // 记录不存在：底座从没收到过这条提交（崩在 submit 之前）。原 id 再交一次——幂等键没变，不会多一条。
  if (record === undefined) return { action: 'submit', requestId };
  // 换过 key：`claim` 赢了但 `submit` 没跑（`:re` 没有记录）→ 把 `:re` 交掉；交过了还是死的 → 放弃。
  // 这一步不能只看 `requestId` 是不是 `:re`：拿着原 id 的那一行同样要知道「这张回执已经换过 key 了」，否则它会
  // 再换一次（D42 只允许一次），或者更糟——在 `:re` 还活着的时候把整批判死（#506）。
  if (retry !== undefined) {
    return retry.record === undefined
      ? { action: 'submit', requestId: retry.requestId }
      : { action: 'exhausted' };
  }
  // 到这里 = 终态且从未进过转录（queued 被撤、或 write 判 stale）：这条 id 死了，永远交回同一条死记录。
  if (isReceiptRetryRequest(requestId)) return { action: 'exhausted' };
  return { action: 'retry', requestId: receiptRetryRequestId(requestId) };
}
