/**
 * 任务卡「已进行 / 耗时」文案的活时钟：进行中按分钟边界刷新，已结束不再跳。
 * 走共享 `liveClock`（单定时器 + 全局 visibilitychange/focus），不在每张卡上自建定时器。
 * 测试可传入 `now` 锁住时间（SSR 渲染不跑 effect，本来也就只算一次）。
 */
import { useEffect, useState } from 'react';
import { subscribeElapsedMinuteTick } from '../../../lib/liveClock';
import { formatWorkElapsedLabel, resolveWorkTimestamps, type WorkElapsedInput } from './handoffDescribe';
import { useI18n } from '../../../lib/i18n';

export function useWorkElapsedLabel(input: WorkElapsedInput): string {
  useI18n();
  const controlled = input.now;
  const [, setTick] = useState(0);
  const { start, active } = resolveWorkTimestamps(input);
  const now = controlled ?? Date.now();
  // 起点在未来或没有可靠起点：不排定时器。传入 `now` 的测试同样不订。
  const canTick = controlled === undefined && active && start !== null && start <= now;

  useEffect(() => {
    if (!canTick || start === null) return;
    return subscribeElapsedMinuteTick(start, () => setTick((n) => n + 1));
  }, [canTick, start]);

  return formatWorkElapsedLabel({ ...input, now: controlled ?? Date.now() });
}
