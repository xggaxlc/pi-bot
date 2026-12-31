import { useCallback, useEffect, useState } from 'react';
import { subscribeElapsedMinuteTick } from '../../lib/liveClock';

/**
 * 侧栏「动态」面板的 24 小时窗口时钟。
 *
 * 复用共享 `lib/liveClock.ts` 的分钟刻度在面板可见期间推进；页面不可见或切离动态视图时退订，
 * 恢复可见时立即补刷一次，避免长开页面窗口冻结或后台空转。
 */
export function useActivityNow(active: boolean): [number, () => void] {
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const refreshNow = useCallback(() => {
    setNowMs(Date.now());
  }, []);

  useEffect(() => {
    if (!active || typeof document === 'undefined') return undefined;
    let unsubscribe: (() => void) | null = null;
    const stopClock = () => {
      unsubscribe?.();
      unsubscribe = null;
    };
    const isVisible = () => document.visibilityState === 'visible';
    const startClock = () => {
      if (unsubscribe || !isVisible()) return;
      unsubscribe = subscribeElapsedMinuteTick(Date.now(), () => {
        if (!isVisible()) {
          stopClock();
          return;
        }
        setNowMs(Date.now());
      });
    };
    startClock();
    const onVisibility = () => {
      if (isVisible()) {
        setNowMs(Date.now());
        startClock();
      } else {
        stopClock();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      stopClock();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [active]);

  return [nowMs, refreshNow];
}
