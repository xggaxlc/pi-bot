/**
 * A14：`session/cancel` 的调度原语（只依赖 Promise / setTimeout，零业务耦合）。
 *
 * **新增能力，不是从 `manager/prompt.ts` 搬出来的代码**：以前 cancel 直接 `agent.notify()`，abort 早于
 * `session/prompt` 入队时这条 cancel 会被 agent 直接忽略（协议里 cancel 只对「正在跑的 prompt」有意义），
 * 于是「停止」看上去没生效、轮次继续跑完。这里把「等 prompt 入队再发 cancel」收成可测的原语。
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
        // 契约是「trigger 永不抛出」：abort 路径不 await 这个 promise，真冒出 unhandledRejection 会直接
        // 杀掉 Node 进程（Node 15+ 默认如此）。所以等待入队这一步自己也要兜住。
        let dispatched: boolean;
        try {
          dispatched = await opts.waitForPromptDispatch();
        } catch {
          dispatched = false;
        }
        if (!dispatched) {
          try {
            opts.onLateDispatch();
          } catch {
            // 契约是「trigger 永不抛出」：回调故障不能阻断 cancel，也不能让 settled() 变 rejected。
          }
        }
        try {
          await opts.notify();
        } catch {
          // ignore cancel notify errors
        }
      })();
    },
    settled: () => (inFlight ? inFlight.catch(() => {}) : Promise.resolve()),
  };
}
