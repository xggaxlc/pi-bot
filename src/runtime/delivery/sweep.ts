/**
 * 回执后台巡检调度与退避时钟（H3 / D258）。
 *
 * 状态迁移与并发互斥已收口到 `receipt-outbox.ts`（{@link createReceiptOutbox}），
 * 本模块仅保留 zero-import 的纯函数与调度器：
 * 1. 统一的指数退避序列（60s → 120s → 240s → 480s，封顶 15 分钟）与 15 分钟故障放弃窗口；
 * 2. 轻量定时器调度器 {@link createReceiptSweep}（不重叠护栏 + 失败隔离 + start/stop/scanOnce）。
 */

/** 进程启动后第一次扫要等多久：给刚起步的会话与首批投递让路，避免一启动就碰撞。 */
export const SWEEP_FIRST_DELAY_MS = 30_000;
/** 两轮巡检的间隔。 */
export const SWEEP_INTERVAL_MS = 60_000;
/** 最短退避。 */
export const RECEIPT_BACKOFF_FIRST_MS = 60_000;
/** 单步退避上限（等于放弃阈值：总共等 15 分钟）。 */
export const RECEIPT_BACKOFF_CAP_MS = 15 * 60_000;
/** 从 `completed_at` 起算的故障放弃阈值（`stop_recovery` 主动撤回不受此窗口限制，D258）。 */
export const RECEIPT_GIVE_UP_MS = 15 * 60_000;

/** 退避的累计阶梯：60s、180s、420s、900s 之后不再翻倍（封顶 15 分钟兜着）。 */
const BACKOFF_STEPS_MS: readonly number[] = [60_000, 180_000, 420_000, RECEIPT_BACKOFF_CAP_MS];

/**
 * 已经等了 `waitedMs`，下一次该隔多久再看（60s → 120s → 240s → 480s，封顶 15 分钟）。
 */
export function receiptBackoffMs(waitedMs: number): number {
  const waited = Number.isFinite(waitedMs) && waitedMs > 0 ? waitedMs : 0;
  let rung = 0;
  while (rung < BACKOFF_STEPS_MS.length && waited >= BACKOFF_STEPS_MS[rung]!) rung += 1;
  const delay = RECEIPT_BACKOFF_FIRST_MS * 2 ** Math.min(rung, 8);
  return Math.min(delay, RECEIPT_BACKOFF_CAP_MS);
}

/**
 * 下一次检查的绝对时间戳（上限封顶在 `completedAt + RECEIPT_GIVE_UP_MS`）。
 */
export function nextReceiptCheckAt(input: { readonly completedAt: number; readonly now: number }): number {
  const waited = Math.max(input.now - input.completedAt, 0);
  return Math.min(input.now + receiptBackoffMs(waited), input.completedAt + RECEIPT_GIVE_UP_MS);
}

export interface SweepScanStats {
  readonly scanned: number;
  readonly delivered?: number;
  readonly waited?: number;
  readonly retried?: number;
  readonly exhausted?: number;
  readonly skipped?: number;
}

export interface SweepOutcome extends Omit<SweepScanStats, 'skipped'> {
  /** 本次调用因上一轮尚未结束而直接让出，未重复扫描。 */
  readonly skipped: boolean;
  /** 本次因处于 recovery 保护窗口内而跳过的条目数。 */
  readonly skippedItems?: number;
}

export interface ReceiptSweepPorts {
  readonly scanOnce: () => Promise<SweepScanStats>;
  readonly setTimer: (fn: () => void, ms: number) => unknown;
  readonly clearTimer: (handle: unknown) => void;
  readonly firstDelayMs?: number;
  readonly intervalMs?: number;
  readonly log?: (message: string, error?: unknown) => void;
}

export interface ReceiptSweep {
  start(): void;
  stop(): void;
  scanOnce(): Promise<SweepOutcome>;
}

/**
 * 创建可启停、防重入的后台巡检定时器。`start()` 后先等 `firstDelayMs`，之后每轮结束后隔 `intervalMs` 再扫。
 */
export function createReceiptSweep(ports: ReceiptSweepPorts): ReceiptSweep {
  const firstDelayMs = ports.firstDelayMs ?? SWEEP_FIRST_DELAY_MS;
  const intervalMs = ports.intervalMs ?? SWEEP_INTERVAL_MS;
  let timer: unknown;
  let stopped = true;
  let busy = false;
  let scheduled = false;

  const scanOnce = async (): Promise<SweepOutcome> => {
    if (busy) return { skipped: true, scanned: 0 };
    busy = true;
    try {
      const stats = await ports.scanOnce();
      return {
        scanned: stats.scanned,
        ...(stats.delivered === undefined ? {} : { delivered: stats.delivered }),
        ...(stats.waited === undefined ? {} : { waited: stats.waited }),
        ...(stats.retried === undefined ? {} : { retried: stats.retried }),
        ...(stats.exhausted === undefined ? {} : { exhausted: stats.exhausted }),
        ...(stats.skipped === undefined ? {} : { skippedItems: stats.skipped }),
        skipped: false,
      };
    } finally {
      busy = false;
    }
  };

  const tick = (): Promise<void> => {
    scheduled = false;
    return scanOnce()
      .catch((error) => {
        ports.log?.('回执巡检：整次扫描失败', error);
      })
      .then(() => {
        if (!stopped) schedule(intervalMs);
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
      if (!scheduled) schedule(firstDelayMs);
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
