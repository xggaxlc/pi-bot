import React, { useEffect, useState } from 'react';
import { formatEntryTimestamp } from '../features/chat/entry/rowModel';
import { subscribeTimestampTick } from '../lib/liveClock';
import { useLocale } from '../lib/i18n';

export interface EntryTimestampProps {
  ts: number;
  fallback?: string;
}

function computeLabel(ts: number, fallback: string): string {
  return ts > 0 ? formatEntryTimestamp(ts) : fallback;
}

/**
 * Renders a formatted entry timestamp and updates it automatically when relative boundaries
 * (`刚刚` → `今天 HH:mm` → `M月D日 HH:mm`) are crossed while the chat stays open.
 */
export const EntryTimestamp: React.FC<EntryTimestampProps> = ({ ts, fallback = '' }) => {
  const locale = useLocale();
  const [label, setLabel] = useState(() => computeLabel(ts, fallback));

  useEffect(() => {
    setLabel(computeLabel(ts, fallback));
    if (ts <= 0) return;
    return subscribeTimestampTick(ts, () => {
      setLabel(computeLabel(ts, fallback));
    });
  }, [ts, fallback, locale]);

  return <>{label}</>;
};
