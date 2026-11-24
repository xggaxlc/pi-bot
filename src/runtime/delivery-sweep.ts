/**
 * 回执巡检：谁还欠着一条回执、什么时候再看一眼（C1-h 工单 H3）。
 *
 * 方案：[c1g-h-i-plan.md](../../docs/archive/refactor/c1g-h-i-plan.md) §2.4 的巡检段与 §2.5；规格：
 * [账本 §3.2](../../docs/archive/refactor/01-spec-workitems-ledger.md) / §6 的 C1-h 第 2、3、9 条。本模块只交**纯函数**与一个
 * 只认注入端口的小 runner：不 import `platform.ts`、不碰 `DatabaseSync`、不读时钟（`now` 由端口给）。
 *
 * 三件事分开写，谁也别替谁决定：
 *
 * 1. **什么时候该看**（{@link nextReceiptCheckAt}）：退避 60s → 120s → 240s，封顶 15 分钟；这条不看库，只看
 *    「这一行已经等了多久」。
 * 2. **看到了什么就该做什么**（{@link planReceiptStep}）：转调 {@link confirmReceipt} 判定 + 15 分钟放弃。
 * 3. **怎么不撞车**（{@link ReceiptSweep}）：进程内一个 timer、重叠用旗标丢掉；真正要交出唯一性的是端口
 *    `claim` 的那一次 CAS（`receipt_attempts` 0→1 / `receipt_id` 换 key），输的那个**不提交**。
 *
 * 三条写歪了就会**反复叫醒父 Bot**或**把排队中的回执提前判死**：
 *
 * - **巡检从不发第一条回执。** 行上没有 `receipt_id` 就跳过：第一条由终态那一刻（H4 的 `deliverTerminal`）发。
 *   巡检只补两种提交：底座里根本没这条记录（`submit` 原 id，幂等）与死过一次（`:re`，只一次）。
 * - **排队中的 input 只观察，永远不判死。** `queued` 一律不提交、也**不放弃**，只写 `next_check_at`——排队不是
 *   「死了」，只是「还没轮到它」：它以 `placed` 进转录，或者被人撤掉（那时记录变成 `unanswered` 才算死）。
 *   15 分钟的放弃时刻只管**已经死了的记录**（见 {@link planReceiptStep}）。
 * - **副本算同一条回执。**「停止 → 重新入队」重投的那份拿着自己的 id（`receipt-copy:<workId>:<token>`，原 id
 *   已被 D42 占掉），账本把它记在 `meta.receipt_copies`。这一行上**任何一条**进了转录就算送达，**任何一条**还在
 *   排队就只等——否则「副本还排着队」会被读成「回执死了」，放弃时再把它清掉（#502）。
 * - **交接是 `claim` 之后的 `submit`，不是 `submit` 之后记一笔。** 反过来的话，两个巡检（重启重叠、双进程）
 *   会各自交一次 `:re`，父会话里同一条回执两段模型回合。
 * - **重交交的是判定选定的 id，不是这一行的 `receipt_id`。** 一批共用一个 `receipt_id`，而 `:re` 只记在抢到它的
 *   那一行上（`claimReceipt` 是单行 CAS）。拿着原 id 的行读到「`:re` 已认领、还没交出去」时，交的必须是那把 `:re`；
 *   换成原 id 再交一次只会撞回同一条死记录（D42），这条重试就永远没入队（#508）。
 *
 * 放弃之后这一行仍然被扫（`meta.receipt='exhausted'` + 有 `receipt_id`），但只做一件事：那条记录**后来真的进了
 * 转录**就把账本改回送达（{@link SweepStep} 的 `delivered` + `rollback`）。生产现场（2026-11-24）就是放弃之后
 * 那条 `:re` 才落地：`delivered_at` 永远是 NULL、`receipt` 永远 `exhausted`，界面上「没能送到」和回执正文同时在。
 *
 * 本模块**零行为**：没人 import 它（H4 才接线），合进来对在跑的会话和定时任务没有任何影响。
 */
import { confirmSharedReceipt, type ReceiptRecord } from './delivery-confirm.js';

/** `listen` 之后第一次扫描等多久（账本 §3.2）。给启动期的其它对账让路。 */
export const SWEEP_FIRST_DELAY_MS = 30_000;
/** 其后每多久扫一次。 */
export const SWEEP_INTERVAL_MS = 60_000;
/** 退避的第一档。 */
export const RECEIPT_BACKOFF_FIRST_MS = 60_000;
/** 退避封顶。比它更长的等待没有意义：15 分钟还没有 entry 就放弃了。 */
export const RECEIPT_BACKOFF_CAP_MS = 15 * 60_000;
/**
 * 从 `completed_at` 起多久还没有 entry 就放弃（账本 §3.2「15 分钟仍无 entry」→ `exhausted`）。
 *
 * 放弃之后写一条 display-only（`report-exhausted:<id>`），**失败也不再试**，而且不改回 `required`。
 */
export const RECEIPT_GIVE_UP_MS = 15 * 60_000;
/**
 * 放弃之后还盯多久（{@link planReceiptStep} 的 `rollback`）：这一臂只给「已经写坏的旧行」收尾——一条进了转录的
 * 回执，账本却写着 `exhausted` + `delivered_at` 为空（生产 2026-11-24）。终态的记录不会再进转录，所以过了这个
 * 窗口就彻底退出扫描，免得一堆放弃过的行永远每 15 分钟读一次不存在的记录。
 */
export const RECEIPT_ROLLBACK_WATCH_MS = 24 * 60 * 60_000;

/** 退避的累计阶梯：60s、180s、420s、900s 之后再往后的档就不再翻倍了（封顶 15 分钟兜着）。 */
const BACKOFF_STEPS_MS: readonly number[] = [60_000, 180_000, 420_000, RECEIPT_BACKOFF_CAP_MS];

/**
 * 已经等了 `waitedMs`，下一次该隔多久再看。
 *
 * 60s → 120s → 240s，之后按 480s 继续翻倍但**封顶** {@link RECEIPT_BACKOFF_CAP_MS}。写成「按已经等了多久
 * 推档」而不是「记住上一次的档」，是因为账本只给巡检四个 `meta` 键（§2.3），没有第五个位置记档位——而
 * `completed_at` 与 `now` 本来就在手上。
 */
export function receiptBackoffMs(waitedMs: number): number {
  const waited = Number.isFinite(waitedMs) && waitedMs > 0 ? waitedMs : 0;
  let rung = 0;
  while (rung < BACKOFF_STEPS_MS.length && waited >= BACKOFF_STEPS_MS[rung]) rung += 1;
  // `2 ** rung` 到 big 之后会溢出成 Infinity，所以先夹住：档位只需要到封顶为止。
  const delay = RECEIPT_BACKOFF_FIRST_MS * 2 ** Math.min(rung, 8);
  return Math.min(delay, RECEIPT_BACKOFF_CAP_MS);
}

/**
 * 下一次看这一行的时刻：`now + 退避`，但**不晚于** `completed_at + 15 分钟`。
 *
 * 正好落在放弃时刻是刻意的：那一扫不必再交第八次，直接按 `exhausted` 收尾。
 */
export function nextReceiptCheckAt(input: { readonly completedAt: number; readonly now: number }): number {
  const waited = Math.max(input.now - input.completedAt, 0);
  return Math.min(input.now + receiptBackoffMs(waited), input.completedAt + RECEIPT_GIVE_UP_MS);
}

/**
 * 一行等着送出的回执（`work_items` 的那几列 + `meta` 里的两个键）。**巡检不读 `receipt_attempts`**：它的条件在
 * 端口的 `claim` 里（同一次 CAS），这里读一遍再去改就等于把原子性搬到了两处。
 */
export interface PendingReceipt {
  readonly workId: string;
  /** `meta.receipt_id`：真正交出去的那个 id。没有 = 第一条还没发，巡检不管。 */
  readonly receiptId?: string;
  /**
   * 同一张回执换过的那把 `:re`（`pendingReceipts` 按 `retryBaseOf` 从同批的其它行取来）。批的每一行看同一份
   * 证据：`:re` 还排着队就只等、它进了转录就算送达——否则拿着原 id 的那一行会在 `:re` 活着的时候把整批判死（#506）。
   */
  readonly retryId?: string;
  /**
   * 这一行已经放弃过（`meta.receipt='exhausted'`）。只可能被「那条记录后来真的落地」翻回来：不再交、不再换 key、
   * 不再写第二条「没能送到」。
   */
  readonly exhausted?: boolean;
  /** `meta.next_check_at`：还没到就整行跳过（不看库，省一次读）。 */
  readonly nextCheckAt?: number;
  /**
   * `meta.receipt_copies`：这条回执的副本 id（「停止 → 重新入队」重投的那条），同 id 的行取并集（见
   * `pendingReceipts`）。它们的记录与 `receiptId` 那条一样参与判定：有一条进了转录就算送达，有一条还在排队就只等。
   *
   * **并集不限于候选行**（#508）：副本挂在**已经盖章**的成员行上时也要算（旧版按行盖章的升级遗留批），
   * 否则剩下的行读到原 id 已死，会在「副本早已落地」的时候把整批写成 `exhausted`。
   */
  readonly copies?: readonly string[];
  /**
   * 同一条回执的**另一个成员行已经盖过章**（`delivered_at` 非空，升级遗留的按行盖章 / 迁移）。它那一刻的值就是
   * 这条回执真正的送达时刻：整批是一个 input，「送没送到」对整批是同一个答案（#508）。
   */
  readonly settledAt?: number;
  /** `completed_at`：放弃时刻与退避档都从它算。 */
  readonly completedAt: number;
}

/**
 * 这一行这一扫该做什么。
 *
 * - `skip`：还没到点，或者第一条回执还没发（没有 `receipt_id`）。
 * - `wait`：还排队 / 已进转录但没结算，写 `next_check_at` 再看——**不提交**。
 * - `delivered`：进转录了，写 `delivered_at = deliveredAt`；`rollback` = 这一行曾经被判过 `exhausted`，那一次的判断
 *   是错的，账本要连同 `meta.receipt` 一起改回送达态。
 * - `submit`：`requestId` 就是这一扫要交的 id（原 id 或它的 `:re`）；调 `claim({workId, expectedReceiptId:
 *   row.receiptId, requestId})` **赢了才** `submit`。
 * - `exhausted`：放弃，写 display-only 的 `report-exhausted:`；此后不再提交、不再改回 `required`。放弃是一次
 *   基于**最新状态**的条件更新（端口带着这一行的副本快照，见 {@link ReceiptSweepPorts.exhaust}）。
 */
export type SweepStep =
  | { readonly action: 'skip' }
  | { readonly action: 'wait'; readonly nextCheckAt: number }
  | { readonly action: 'delivered'; readonly deliveredAt: number; readonly rollback?: true }
  | { readonly action: 'submit'; readonly expectedReceiptId?: string; readonly requestId: string }
  | { readonly action: 'exhausted'; readonly requestId: string };

/**
 * 一行 + 它那条提交记录 + 现在几点 → 下一步。纯函数：不读库、不读时钟、不改任何东西。
 *
 * 顺序是刻意的：**先盖章、再看排队、再放弃、最后才谈再交**。
 *
 * 1. 已经进转录的那条永远算送达——哪怕这一扫正好落在 15 分钟之后，也不能把一条用户已经看见的回执改成
 *    `exhausted` 再补一条「没送到」。已经放弃过的行走到这里要 `rollback`（连 `meta.receipt` 一起改回送达态）。
 * 2. 还在排队：等它。生产现场（`samwupnaf3qqc3`）就是这一条写反了：15 分钟那一刻 `:re` 还排在父会话的队列里，
 *    旧代码先命中放弃分支，写了「回执没能送到」；十几秒后那条 `:re` 进了转录，账本再也不看这一行（巡检只认
 *    `receipt='required'`），`delivered_at` 永远是 NULL。排队中的回执不是「死了」，它只是还没轮到。
 * 3. 死了（终态且从没进过转录）且等满 15 分钟才放弃。
 */
export function planReceiptStep(input: {
  readonly row: PendingReceipt;
  /** 底座里 `row.receiptId` 那条记录；没有就是 `undefined`（端口负责把「不存在」变成 `undefined`）。 */
  readonly record: ReceiptRecord | undefined;
  /** `row.copies` 各自的记录，与 `row.copies` 一一对应（没有副本就是空）。 */
  readonly copyRecords?: readonly (ReceiptRecord | undefined)[];
  /** `row.retryId` 那条记录（换过 key 的 `:re`）；没换过 key 就是 `undefined`。 */
  readonly retryRecord?: ReceiptRecord | undefined;
  readonly now: number;
}): SweepStep {
  const { row, record, now } = input;
  if (!Number.isFinite(row.completedAt)) {
    // 放弃时刻与退避档都从 `completed_at` 算：坏时间算出来是 NaN，`next_check_at` 也会被写成 NaN，
    // 遂就是「每分钟空扫一次、永远不结束」。不静默：抛给调用方（巡检的 runner 会记一行日志）。
    throw new Error(`planReceiptStep: ${row.workId} 的 completedAt 不是有限数（${String(row.completedAt)}）`);
  }
  if (row.nextCheckAt !== undefined && row.nextCheckAt > now) return { action: 'skip' };
  if (row.receiptId === undefined) return { action: 'skip' };
  // 同一条回执已经有一个成员盖过章：整条回执早就送达了（升级遗留的按行盖章）。这一行只差补盖章——
  // 判死的分支一个都不许走：那会写一条「没能送到」，而回执正文早就在时间线里了（#508）。
  if (row.settledAt !== undefined) {
    return row.exhausted === true
      ? { action: 'delivered', deliveredAt: row.settledAt, rollback: true }
      : { action: 'delivered', deliveredAt: row.settledAt };
  }
  // 证据取整张回执的并集（原 id + `:re` + 副本）：批的每一行都看同一份，才不会有「一行判死、另一行还在等」（#506）。
  const verdict = confirmSharedReceipt({
    requestId: row.receiptId,
    record,
    ...(row.retryId === undefined ? {} : { retry: { requestId: row.retryId, record: input.retryRecord } }),
    ...(input.copyRecords === undefined ? {} : { copies: input.copyRecords }),
    now,
  });
  // 撤不回来的那一条优先：它已经进了父会话的时间线，账本只是还没记上。放弃过的行到这里要回滚（那一判是错的）。
  if (verdict.action === 'stamp') {
    return row.exhausted === true
      ? { action: 'delivered', deliveredAt: verdict.deliveredAt, rollback: true }
      : { action: 'delivered', deliveredAt: verdict.deliveredAt };
  }
  // 放弃过的行只等「那条记录后来真的落地」：不再交、不再换 key、不再写第二条「没能送到」。
  if (row.exhausted === true) {
    // 盯满一天就放手：那一天之外「这条回执迟到落地」不可能再发生（终态记录不会再进转录）。
    if (now > row.completedAt + RECEIPT_ROLLBACK_WATCH_MS) return { action: 'skip' };
    return { action: 'wait', nextCheckAt: now + RECEIPT_BACKOFF_CAP_MS };
  }
  // 还在排队：等它落地（或被人撤掉之后变成「死了」）。**到点也不判死**，见文件头第 2 条。
  if (verdict.action === 'observe') {
    const clamped = nextReceiptCheckAt({ completedAt: row.completedAt, now });
    // 过了放弃时刻就不再往 `completed_at + 15 分钟` 上夹：那个时刻在过去，写下去等于每分钟空扫一次。
    return { action: 'wait', nextCheckAt: clamped > now ? clamped : now + receiptBackoffMs(now - row.completedAt) };
  }
  // 到这里记录是死的（终态且从没进过转录）或底座里根本没有：等满 15 分钟就放弃，不再空扫。
  if (now >= row.completedAt + RECEIPT_GIVE_UP_MS) return { action: 'exhausted', requestId: row.receiptId };
  // 交的是**判定选定的那个 id**：`submit` 是原 id（底座里没有这条记录 → 同一 id 再交一次，幂等），`retry` /
  // 「claim 赢了但没交」是那把 `:re`。在这一层重新推一遍（拿 `row.receiptId` 当 requestId）会把一批里另一行认领的
  // `:re` 换成原 id 再交一次：原 id 已死、D42 又交回同一条死记录，这次重试就永远没入队（#508）。
  if (verdict.action === 'submit' || verdict.action === 'retry') {
    return { action: 'submit', expectedReceiptId: row.receiptId, requestId: verdict.requestId };
  }
  return { action: 'exhausted', requestId: row.receiptId };
}

/** 一次扫描的结果：重叠被丢掉时 `scanned` 是 0，且这一次没读库。 */
export interface SweepOutcome {
  readonly skipped: boolean;
  readonly scanned: number;
}

/** 巡检要的外部能力。全部注入：本模块不 import `db.ts` / `platform.ts`，测试用假实现，不真等。 */
export interface ReceiptSweepPorts {
  /** 注入的墙钟。 */
  now(): number;
  /** `delivered_at IS NULL AND json_extract(meta,'$.receipt')='required'` 的行，最老的在前。 */
  pending(): Promise<readonly PendingReceipt[]>;
  /** 底座里这个 id 的记录；**不存在的 id 返回 `undefined`**（别把「没有」变成抛错）。 */
  record(requestId: string): Promise<ReceiptRecord | undefined>;
  /**
   * 抢这一次提交：条件写 `meta.receipt_id`（仍是 `expectedReceiptId`；缺省 = 必须还没有）并把
   * `meta.receipt_attempts` 从 0/缺失改成 1。返回 `false` = 别人赢了，**不要**再 `submit`。
   *
   * 这是「两个巡检只有一个 `:re`」的唯一保证：`submit` 幂等只挡同 id，换 key 的那一次挡不住。
   */
  claim(request: { workId: string; expectedReceiptId?: string; requestId: string }): Promise<boolean>;
  /** 真正提交（原 id 或 `:re`）。 */
  submit(request: { workId: string; requestId: string }): Promise<void>;
  /**
   * 写 `delivered_at`。`rollback` = 这一行曾经被判成 `exhausted`：连同 `meta.receipt` 一起改回送达态，否则库里会留着一个
   * 「放弃过」的假状态。
   */
  delivered(workId: string, at: number, rollback?: boolean): Promise<void>;
  /** 写 `meta.next_check_at`。 */
  nextCheck(workId: string, at: number): Promise<void>;
  /**
   * 放弃：`receipt=exhausted` + display-only 的 `report-exhausted:<id>`，失败也不再试。
   *
   * `expectedCopies` 是这一拍巡检看到的副本快照（`meta.receipt_copies`）。放弃必须是**基于最新状态的条件更新**：
   * 扫描期间「停止 → 重新入队」登记了新副本就说明这一行还能送达，这一刀不许落（#506）。
   */
  exhaust(request: {
    workId: string;
    requestId: string;
    expectedCopies?: readonly string[];
  }): Promise<void>;
  /** 一个进程内 timer。回调可能返回 promise（测试直接 await 它），实现方不必依赖这个返回值。 */
  setTimer(callback: () => void | Promise<void>, delayMs: number): unknown;
  clearTimer(handle: unknown): void;
  /** 单行失败时的出口，不静默。 */
  log?(message: string, error?: unknown): void;
}

/** 巡检本体：`start()` 之后 30 秒首扫，其后每 60 秒；重叠的那一次直接丢掉。 */
export interface ReceiptSweep {
  start(): void;
  stop(): void;
  /** 手动扫一次（测试与「启动后立刻对账」用）。重叠时就地返回 `{skipped: true}`。 */
  scanOnce(): Promise<SweepOutcome>;
}

/**
 * 造一个巡检。**不自动启动**：接线方显式 `start()`（H4 在 `platform.start()` 里加那一行），所以本模块单独
 * 合进来时一个 timer 都没有。
 */
export function createReceiptSweep(ports: ReceiptSweepPorts): ReceiptSweep {
  let timer: unknown;
  let stopped = true;
  let busy = false;
  /** 已经排着的 timer。`stop()` 之后到点的那一次不再重排。 */
  let scheduled = false;

  const scanOnce = async (): Promise<SweepOutcome> => {
    // 旗标先看再置：同一 tick 里第二次调用（或上一扫还没 await 完）就地返回，连 `pending()` 都不读。
    if (busy) return { skipped: true, scanned: 0 };
    busy = true;
    try {
      const now = ports.now();
      const rows = await ports.pending();
      for (const row of rows) {
        try {
          const record = row.receiptId === undefined ? undefined : await ports.record(row.receiptId);
          const retryRecord = row.retryId === undefined ? undefined : await ports.record(row.retryId);
          // 副本一个一个读：端口背后是 harness 的一次 commit（并发读同一条会话没有必要，也排不上队）。
          const copyRecords: Array<ReceiptRecord | undefined> = [];
          for (const copy of row.copies ?? []) copyRecords.push(await ports.record(copy));
          const step = planReceiptStep({
            row,
            record,
            ...(row.retryId === undefined ? {} : { retryRecord }),
            ...(row.copies === undefined ? {} : { copyRecords }),
            now,
          });
          if (step.action === 'skip') continue;
          if (step.action === 'delivered') {
            await ports.delivered(row.workId, step.deliveredAt, step.rollback === true);
            continue;
          }
          if (step.action === 'wait') {
            await ports.nextCheck(row.workId, step.nextCheckAt);
            continue;
          }
          if (step.action === 'exhausted') {
            // 带上这一行的**副本快照**：放弃是条件更新（扫描期间登记了新副本就不许放弃，否则会把一份刚恢复、
            // 还能送达的回执连副本一起清掉，#506）。
            await ports.exhaust({ workId: row.workId, requestId: step.requestId, expectedCopies: row.copies ?? [] });
            continue;
          }
          // 先抢后交：抢不到就不交（另一个巡检正在交同一条）。
          const won = await ports.claim({
            workId: row.workId,
            expectedReceiptId: step.expectedReceiptId,
            requestId: step.requestId,
          });
          if (won) await ports.submit({ workId: row.workId, requestId: step.requestId });
        } catch (error) {
          // 单行失败不拖累同一次扫描的其它行：下一扫（60 秒后）还会再看到它。错误一定从这里出去。
          ports.log?.(`回执巡检：${row.workId} 这一行失败`, error);
        }
      }
      return { skipped: false, scanned: rows.length };
    } finally {
      busy = false;
    }
  };

  const tick = (): Promise<void> => {
    scheduled = false;
    return scanOnce()
      .catch((error) => {
        // 整次扫描失败（`pending()` 自己抛）：记一笔，等下一刻。定时器不能因为一次失败就停。
        ports.log?.('回执巡检：整次扫描失败', error);
      })
      .then(() => {
        if (!stopped) schedule(SWEEP_INTERVAL_MS);
      });
  };

  const schedule = (delayMs: number): void => {
    scheduled = true;
    timer = ports.setTimer(tick, delayMs);
  };

  return {
    start(): void {
      if (!stopped) return;
      stopped = false;
      if (!scheduled) schedule(SWEEP_FIRST_DELAY_MS);
    },
    stop(): void {
      stopped = true;
      if (!scheduled) return;
      scheduled = false;
      ports.clearTimer(timer);
      timer = undefined;
    },
    scanOnce,
  };
}
