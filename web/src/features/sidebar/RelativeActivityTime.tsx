import React, { useEffect, useState } from 'react';
import { formatShortDateTime, useLocale, type UiLocale } from '../../lib/i18n';
import { subscribeRelativeActivityTick } from '../../lib/liveClock';
import { formatRelativeActivityTime } from './sidebarActivity';

interface RelativeActivityTimeProps {
  ts: number;
  /** 仅用于测试注入固定时钟；生产省略并走实时时钟。 */
  nowMs?: number;
}

function buildTitle(ts: number, nowMs: number, locale: UiLocale): string {
  const date = new Date(ts);
  const now = new Date(nowMs);
  const sameDay =
    date.getDate() === now.getDate() &&
    date.getMonth() === now.getMonth() &&
    date.getFullYear() === now.getFullYear();
  return formatShortDateTime(date, sameDay, locale);
}

/** 轻量相对时间标签，复用共享 `liveClock` 按档调度（支持时钟偏移与跨天 `title` 更新，不自建定时器）。 */
export const RelativeActivityTime: React.FC<RelativeActivityTimeProps> = ({ ts, nowMs }) => {
  const locale = useLocale();
  const [, setTick] = useState(0);

  useEffect(() => {
    if (nowMs !== undefined || !Number.isFinite(ts) || ts <= 0) return undefined;
    return subscribeRelativeActivityTick(ts, () => {
      setTick((n) => n + 1);
    });
  }, [ts, nowMs]);

  const effectiveNow = nowMs ?? Date.now();
  const label = formatRelativeActivityTime(ts, effectiveNow, locale);
  if (!label) return null;

  return (
    <span
      data-bot-activity-time=""
      title={buildTitle(ts, effectiveNow, locale)}
      className="text-[10px] text-[var(--text-muted)] tabular-nums shrink-0 whitespace-nowrap"
    >
      {label}
    </span>
  );
};
