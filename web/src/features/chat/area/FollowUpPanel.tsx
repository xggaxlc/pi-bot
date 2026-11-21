import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AlarmClock, ChevronDown, Clock, Loader2, X } from 'lucide-react';
import { cn } from '../../../lib/utils';
import type { FollowUpView } from '../../../types';

export interface FollowUpPanelProps {
  followUps: FollowUpView[];
  className?: string;
  defaultExpanded?: boolean;
  /** 可选注入当前时间（静态渲染与单元测试用），省略则内部按节奏自动刷新倒计时。 */
  nowMs?: number;
  onCancelFollowUp?: (followUpId: string) => Promise<void>;
}

/** 将到点剩余时间格式化为简洁中文倒计时。 */
export function formatFollowUpCountdown(fireAt: number, nowMs: number): string {
  const diff = fireAt - nowMs;
  if (diff <= 0) return '即将触发';
  const secs = Math.ceil(diff / 1000);
  if (secs < 60) return `${secs} 秒后`;
  const mins = Math.ceil(diff / 60_000);
  if (mins < 60) return `${mins} 分钟后`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours < 24) {
    return remMins > 0 ? `${hours} 小时 ${remMins} 分后` : `${hours} 小时后`;
  }
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `${days} 天 ${remHours} 小时后` : `${days} 天后`;
}

/** 格式化预计唤醒时间：同一自然日只显示 HH:mm，跨日显示 MM-DD HH:mm。 */
export function formatFollowUpTime(fireAt: number, nowMs: number): string {
  try {
    const target = new Date(fireAt);
    const now = new Date(nowMs);
    const sameDay =
      target.getFullYear() === now.getFullYear() &&
      target.getMonth() === now.getMonth() &&
      target.getDate() === now.getDate();
    return target.toLocaleString('zh-CN', {
      ...(sameDay ? {} : { month: '2-digit', day: '2-digit' }),
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
  } catch {
    return new Date(fireAt).toISOString().slice(11, 16);
  }
}

export const FollowUpPanel: React.FC<FollowUpPanelProps> = ({
  followUps,
  className,
  defaultExpanded = false,
  nowMs: controlledNowMs,
  onCancelFollowUp,
}) => {
  const [expanded, setExpanded] = useState(defaultExpanded);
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

  useEffect(() => {
    setError(null);
    if (controlledNowMs === undefined) {
      setTickNow(Date.now());
    }
  }, [followUps, controlledNowMs]);

  const sorted = useMemo(
    () => [...followUps].sort((a, b) => a.fireAt - b.fireAt || a.createdAt - b.createdAt),
    [followUps],
  );

  const nowMs = controlledNowMs ?? tickNow;
  const earliest = sorted[0];
  const soon = earliest ? earliest.fireAt - nowMs <= 60_000 : false;

  useEffect(() => {
    if (controlledNowMs !== undefined || sorted.length === 0) return;
    const intervalMs = soon ? 1_000 : 15_000;
    const timer = window.setInterval(() => setTickNow(Date.now()), intervalMs);
    return () => window.clearInterval(timer);
  }, [controlledNowMs, sorted.length, soon]);

  if (sorted.length === 0) return null;

  const total = sorted.length;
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
    <div
      data-followup-panel=""
      className={cn(
        'rounded-[var(--radius-lg)] border border-amber-500/25 bg-[var(--bg-elevated)] backdrop-blur-sm px-3 py-2 shadow-xs transition-colors',
        className,
      )}
    >
      <div className="flex items-center justify-between gap-2 min-w-0">
        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          data-followup-toggle=""
          aria-expanded={expanded}
          aria-label={expanded ? '收起跟进提醒' : '展开跟进提醒'}
          className="flex items-center justify-between gap-2 min-w-0 flex-1 text-left cursor-pointer select-none rounded-[var(--radius-sm)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-500/40"
        >
          <div className="flex items-center gap-2 min-w-0 flex-1">
            <div className="flex items-center gap-1.5 shrink-0">
              <AlarmClock className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
              <span
                data-followup-title=""
                className="text-[11.5px] font-semibold text-[var(--text-secondary)] whitespace-nowrap"
              >
                跟进提醒{total > 1 ? ` ${total}` : ''}
              </span>
            </div>

            <span
              data-followup-countdown=""
              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[10.5px] font-medium tabular-nums bg-amber-500/12 text-amber-700 dark:text-amber-300 border border-amber-500/25 whitespace-nowrap shrink-0"
              title={`预计触发时间：${earliestTime}`}
            >
              <span className="w-1.5 h-1.5 rounded-full bg-amber-500 animate-pulse shrink-0" />
              <span>{earliestCountdown}</span>
              <span className="hidden sm:inline opacity-75">· {earliestTime}</span>
            </span>

            <span className="text-[var(--border-strong)] shrink-0 text-xs hidden sm:inline">·</span>

            <span
              data-followup-summary=""
              className="text-[12px] text-[var(--text-primary)] truncate min-w-0 flex-1"
              title={earliest.reason}
            >
              {earliest.reason}
            </span>
          </div>

          <span className="inline-flex items-center gap-1 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] px-2 py-1 rounded-[var(--radius-xs)] transition-colors shrink-0 whitespace-nowrap">
            <span>{expanded ? '收起' : total > 1 ? '查看全部' : '详情'}</span>
            <ChevronDown
              className={cn('w-3.5 h-3.5 transition-transform duration-200', expanded && 'rotate-180')}
            />
          </span>
        </button>

        {onCancelFollowUp && total === 1 ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleCancel(earliest.id)}
            data-followup-quick-cancel=""
            aria-label="取消跟进提醒"
            title="取消这条跟进提醒"
            className="inline-flex items-center gap-1 text-[11px] px-2 py-1 rounded-[var(--radius-xs)] text-[var(--text-muted)] hover:text-rose-600 dark:hover:text-rose-400 hover:bg-rose-500/10 transition-colors cursor-pointer shrink-0 whitespace-nowrap disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {pendingId === earliest.id ? (
              <Loader2 className="w-3 h-3 animate-spin" />
            ) : (
              <X className="w-3 h-3" />
            )}
            <span>取消</span>
          </button>
        ) : null}
      </div>

      {error ? (
        <div
          role="alert"
          data-followup-error=""
          className="mt-2 rounded-[var(--radius-sm)] border border-rose-500/30 bg-rose-500/10 px-2.5 py-1.5 text-[11px] text-rose-700 dark:text-rose-300"
        >
          {error}
        </div>
      ) : null}

      {expanded ? (
        <ul
          data-followup-list=""
          className="mt-2 pt-2 border-t border-[var(--border-subtle)] space-y-1.5 max-h-48 overflow-y-auto pr-0.5"
        >
          {sorted.map((item) => {
            const countdown = formatFollowUpCountdown(item.fireAt, nowMs);
            const fireTime = formatFollowUpTime(item.fireAt, nowMs);
            const itemBusy = pendingId === item.id;
            return (
              <li
                key={item.id}
                data-followup-item={item.id}
                className="flex items-start justify-between gap-2 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5"
              >
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-1.5 text-[10.5px] tabular-nums">
                    <span className="inline-flex items-center gap-1 font-medium text-amber-700 dark:text-amber-300">
                      <Clock className="w-3 h-3 shrink-0" />
                      <span>{countdown}</span>
                    </span>
                    <span className="text-[var(--text-muted)]">预计 {fireTime} 唤醒</span>
                  </div>
                  <p className="text-xs text-[var(--text-primary)] leading-snug break-words whitespace-pre-wrap">
                    {item.reason}
                  </p>
                </div>

                {onCancelFollowUp ? (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleCancel(item.id)}
                    data-followup-cancel={item.id}
                    aria-label={`取消跟进提醒：${item.reason}`}
                    className="inline-flex items-center gap-1 px-2 py-1 rounded-[var(--radius-xs)] text-[11px] text-[var(--text-muted)] hover:text-rose-600 dark:hover:text-rose-400 hover:bg-rose-500/10 transition-colors cursor-pointer shrink-0 whitespace-nowrap disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    {itemBusy ? <Loader2 className="w-3 h-3 animate-spin" /> : <X className="w-3 h-3" />}
                    <span>取消</span>
                  </button>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
};
