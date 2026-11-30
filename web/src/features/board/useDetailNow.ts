import { useEffect, useState } from 'react';
import { subscribeElapsedMinuteTick } from '../../lib/liveClock';

/**
 * 详情弹窗常开时的「现在」：进弹窗取一次，之后按分钟刻度走一格。
 *
 * 病根（#568 review P2）：`nowMs = Date.now()` 只在渲染那一刻取值，弹窗开着不动时「下次触发」的倒计时
 * 永远停在「2 小时后」。倒计时文本是分钟粒度（`formatRelativeCountdown`：分钟 / 小时 / 天），60 秒一格足够。
 *
 * 定时器走共享的 `lib/liveClock.ts`（全站一个 `setTimeout` + 全局 `visibilitychange` / `focus` 唤醒），
 * 关闭 / 卸载即退订 —— 不在 `features/` 里自建 `setInterval`（见 `web-render-sidebar-status` 的定时器门禁）。
 */
export function useDetailNow(open: boolean): number {
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!open) return;
    const openedAt = Date.now();
    setNowMs(openedAt);
    return subscribeElapsedMinuteTick(openedAt, () => setNowMs(Date.now()));
  }, [open]);

  return nowMs;
}
