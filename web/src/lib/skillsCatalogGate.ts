/**
 * 「可用技能」目录补拉的守门器（#568 review P2）。
 *
 * 病根：`BotSkillsModal` 的 `reload` 曾经是 `useCallback(..., [activeBot.id, onCatalogLoaded])`，
 * 而父组件（`CapabilitiesSection`）传的是**内联箭头函数** —— 父组件每重渲染一次就换一个新身份，
 * 自动补拉的 effect 于是跟着重跑，一次开合能把 `/api/skills/:id` 打十几次。
 *
 * 规则收在这里（组件只接线，判断全在纯函数里，方便单测）：
 * 1. `auto`：一个「开合周期」内最多发起一次；已有在途请求时复用它，不叠加。
 * 2. `manual`（刷新按钮 / 失败重试）：总是发起新请求，但同样复用在途的那一个。
 * 3. `reset()`：开合切换或换 Bot 时调用 —— 只清标记，**不取消**已发出的请求。
 */

export type CatalogLoadMode = 'auto' | 'manual';

export type CatalogLoadOutcome<T> =
  | { status: 'loaded'; value: T }
  | { status: 'failed'; error: unknown }
  | { status: 'skipped' };

export interface CatalogLoadHandle<T> {
  /** 这次调用是否真的发了请求；`false` = 本周期已尝试过（skipped）或复用了在途请求。 */
  started: boolean;
  outcome: Promise<CatalogLoadOutcome<T>>;
}

export interface SkillsCatalogGate<T> {
  readonly pending: boolean;
  load(mode: CatalogLoadMode, fetcher: () => Promise<T>): CatalogLoadHandle<T>;
  reset(): void;
}

export function createSkillsCatalogGate<T>(): SkillsCatalogGate<T> {
  let inFlight: Promise<CatalogLoadOutcome<T>> | null = null;
  let autoAttempted = false;

  const start = (fetcher: () => Promise<T>): Promise<CatalogLoadOutcome<T>> => {
    // 失败也落成 outcome，不往调用方抛：调用方只有一处 `.then`，不用再挂 catch。
    const run: Promise<CatalogLoadOutcome<T>> = (async () => {
      try {
        return { status: 'loaded' as const, value: await fetcher() };
      } catch (error) {
        return { status: 'failed' as const, error };
      }
    })();
    inFlight = run;
    void run.then(() => {
      if (inFlight === run) inFlight = null;
    });
    return run;
  };

  return {
    get pending() {
      return inFlight !== null;
    },
    load(mode, fetcher) {
      if (inFlight) return { started: false, outcome: inFlight };
      if (mode === 'auto') {
        if (autoAttempted) return { started: false, outcome: Promise.resolve({ status: 'skipped' as const }) };
        autoAttempted = true;
      }
      return { started: true, outcome: start(fetcher) };
    },
    reset() {
      autoAttempted = false;
      inFlight = null;
    },
  };
}
