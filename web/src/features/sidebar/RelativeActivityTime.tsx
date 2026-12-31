import React, { useEffect, useState } from 'react';
import { formatShortDateTime, useLocale } from '../../lib/i18n';
import { subscribeElapsedMinuteTick } from '../../lib/liveClock';
import { formatRelativeActivityLabel } from './sidebarActivity';

interface RelativeActivityTimeProps {
  ts: number;
}

function buildTitle(ts: number): string {
  const date = new Date(ts);
  const now = new Date();
  const sameDay =
    date.getDate() === now.getDate() &&
    date.getMonth() === now.getMonth() &&
    date.getFullYear() === now.getFullYear();
  return formatShortDateTime(date, sameDay);
}

/** 轻量相对时间标签，复用共享 `liveClock` 分钟刻度，不自建定时器。 */
export const RelativeActivityTime: React.FC<RelativeActivityTimeProps> = ({ ts }) => {
  const locale = useLocale();
  const [label, setLabel] = useState(() => formatRelativeActivityLabel(ts));

  useEffect(() => {
    setLabel(formatRelativeActivityLabel(ts));
    if (!Number.isFinite(ts) || ts <= 0) return undefined;
    return subscribeElapsedMinuteTick(ts, () => {
      setLabel(formatRelativeActivityLabel(ts));
    });
  }, [ts, locale]);

  if (!label) return null;

  return (
    <span
      data-bot-activity-time=""
      title={buildTitle(ts)}
      className="text-[10px] text-[var(--text-muted)] tabular-nums shrink-0 whitespace-nowrap"
    >
      {label}
    </span>
  );
};
