/**
 * A14：`session/cancel` 的调度原语（只依赖 Promise / setTimeout，零业务耦合）。
 *
 * 从 `manager/prompt.ts` 原样搬出，只为守住单文件 800 行棘轮；行为逐字未变。
 */

/** 等一个可能在途的动作（cancel 入队/发出）完成：超时返回 false，绝不死等。 */
export async function waitForOrTimeout(pending: Promise<void>, timeoutMs: number): Promise<boolean> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([pending.then(() => true), timedOut]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * A14：cancel 只发一次，且必须等 `session/prompt` 真正入队后才发（abort 早于入队时 cancel 会被 agent 忽略）。
 * `trigger` 同步去重、内部异步等待——abort 路径永远不 await 它，所以卡不住；
 * `settled()` 给“驱逐进程前先把 cancel 发出去”用。
 */
export interface CancelDispatcher {
  trigger: () => void;
  /** 等已在途的 cancel 发完；从未触发则立即完成。 */
  settled: () => Promise<void>;
}

export function createCancelDispatcher(opts: {
  waitForPromptDispatch: () => Promise<boolean>;
  onLateDispatch: () => void;
  notify: () => Promise<unknown>;
}): CancelDispatcher {
  /** abort 信号 + watchdog 超时双触发时只发一次 cancel。 */
  let inFlight: Promise<void> | undefined;
  return {
    trigger: () => {
      if (inFlight) return;
      inFlight = (async () => {
        const dispatched = await opts.waitForPromptDispatch();
        if (!dispatched) opts.onLateDispatch();
        try {
          await opts.notify();
        } catch {
          // ignore cancel notify errors
        }
      })();
    },
    settled: () => inFlight ?? Promise.resolve(),
  };
}
