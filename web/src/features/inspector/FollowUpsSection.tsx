import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AlarmClock, Clock, Loader2, X } from 'lucide-react';
import type { FollowUpView } from '../../types';
import { formatFollowUpCountdown, formatFollowUpTime } from '../chat/area/FollowUpPanel';
import { InspectorSection } from './InspectorSection';

export interface FollowUpsSectionProps {
  followUps: FollowUpView[];
  nowMs?: number;
  onCancelFollowUp?: (followUpId: string) => Promise<void>;
}

/** 右侧工作台里的「跟进提醒」模块：仅在当前会话存在待触发跟进时显示，便于集中查看与取消。 */
export const FollowUpsSection: React.FC<FollowUpsSectionProps> = ({
  followUps,
  nowMs: controlledNowMs,
  onCancelFollowUp,
}) => {
  const [tickNow, setTickNow] = useState(() => controlledNowMs ?? Date.now());
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const sorted = useMemo(
    () => [...followUps].sort((a, b) => a.fireAt - b.fireAt || a.createdAt - b.createdAt),
    [followUps],
  );

  const nowMs = controlledNowMs ?? tickNow;
  const earliest = sorted[0];
  const soon = earliest ? earliest.fireAt - nowMs <= 60_000 : false;

  useEffect(() => {
    setError(null);
    if (controlledNowMs === undefined) {
      setTickNow(Date.now());
    }
  }, [followUps, controlledNowMs]);

  useEffect(() => {
    if (controlledNowMs !== undefined || sorted.length === 0) return;
    const timer = window.setInterval(() => setTickNow(Date.now()), soon ? 1_000 : 15_000);
    return () => window.clearInterval(timer);
  }, [controlledNowMs, sorted.length, soon]);

  if (sorted.length === 0) return null;

  const busy = pendingId !== null;
  const earliestCountdown = formatFollowUpCountdown(earliest.fireAt, nowMs);
  const earliestTime = formatFollowUpTime(earliest.fireAt, nowMs);

  const handleCancel = async (id: string) => {
    if (!onCancelFollowUp || busy) return;
    setPendingId(id);
    setError(null);
    try {
      await onCancelFollowUp(id);
    } catch (err: unknown) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : '取消跟进提醒失败');
      }
    } finally {
      if (mountedRef.current) {
        setPendingId(null);
      }
    }
  };

  return (
    <InspectorSection
      id="follow-ups"
      icon={AlarmClock}
      title="跟进提醒"
      defaultOpen={true}
      subtitle="Bot 设置的一次性会话唤醒 · 升级重启不丢失"
      collapsedSummary={
        <span className="tabular-nums text-amber-700 dark:text-amber-300 font-medium">
          下次：{earliestCountdown}（{earliestTime}）
        </span>
      }
      badge={
        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[9.5px] font-medium bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-500/25 tabular-nums whitespace-nowrap shrink-0">
          <span className="w-1.5 h-1.5 rounded-full bg-amber-500 animate-pulse shrink-0" />
          <span>{sorted.length} 待触发</span>
        </span>
      }
    >
      <div className="space-y-2">
        {error ? (
          <div
            role="alert"
            className="rounded-[var(--radius-sm)] border border-rose-500/30 bg-rose-500/10 px-2 py-1.5 text-[11px] text-rose-700 dark:text-rose-300"
          >
            {error}
          </div>
        ) : null}

        {sorted.map((item) => {
          const countdown = formatFollowUpCountdown(item.fireAt, nowMs);
          const fireTime = formatFollowUpTime(item.fireAt, nowMs);
          const itemBusy = pendingId === item.id;
          return (
            <div
              key={item.id}
              data-inspector-followup={item.id}
              className="rounded-[var(--radius-lg)] border border-amber-500/25 bg-[var(--bg-surface)] p-2.5 space-y-1.5 shadow-[var(--shadow-xs)]"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1 text-[10.5px] font-medium text-amber-700 dark:text-amber-300 tabular-nums">
                  <Clock className="w-3 h-3 shrink-0" />
                  <span>{countdown}</span>
                  <span className="text-[var(--text-muted)] font-normal">({fireTime})</span>
                </span>
                {onCancelFollowUp ? (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleCancel(item.id)}
                    aria-label={`取消跟进提醒：${item.reason}`}
                    className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-[var(--radius-xs)] text-[10.5px] text-[var(--text-muted)] hover:text-rose-600 dark:hover:text-rose-400 hover:bg-rose-500/10 transition-colors cursor-pointer shrink-0 whitespace-nowrap disabled:opacity-50"
                  >
                    {itemBusy ? <Loader2 className="w-2.5 h-2.5 animate-spin" /> : <X className="w-2.5 h-2.5" />}
                    <span>取消</span>
                  </button>
                ) : null}
              </div>
              <p className="text-xs text-[var(--text-primary)] leading-snug break-words whitespace-pre-wrap">
                {item.reason}
              </p>
            </div>
          );
        })}
      </div>
    </InspectorSection>
  );
};
