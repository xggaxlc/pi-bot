/**
 * 任务卡「已进行 / 耗时」文案的活时钟：进行中按分钟边界刷新，已结束不再跳。
 * 测试可传入 `now` 锁住时间（SSR 渲染不跑 effect，本来也就只算一次）。
 */
import { useEffect, useState } from 'react';
import { formatWorkElapsedLabel, type WorkElapsedInput } from './handoffDescribe';

export function useWorkElapsedLabel(input: WorkElapsedInput): string {
  const controlled = input.now;
  const [, setTick] = useState(0);
  const active = input.status === 'running' || input.status === 'queued';
  const start =
    typeof input.createdAt === 'number' && Number.isFinite(input.createdAt) && input.createdAt > 0
      ? input.createdAt
      : null;

  useEffect(() => {
    if (controlled !== undefined || !active || start === null) return;

    const tick = () => setTick((n) => n + 1);

    const arm = (): number => {
      const now = Date.now();
      const elapsed = now - start;
      const delay =
        elapsed < 0 ? 15_000 : Math.min(60_000, Math.max(1_000, 60_000 - (elapsed % 60_000) + 50));
      return window.setTimeout(() => {
        tick();
        timer = arm();
      }, delay);
    };

    let timer = arm();
    const onVis = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') tick();
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVis);
    }
    return () => {
      window.clearTimeout(timer);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVis);
      }
    };
  }, [controlled, active, start]);

  return formatWorkElapsedLabel({ ...input, now: controlled ?? Date.now() });
}
