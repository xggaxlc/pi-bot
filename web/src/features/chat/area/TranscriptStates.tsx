import React, { useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import {
  TRANSCRIPT_SYNC_ERROR,
  TRANSCRIPT_SYNC_HINT,
  TRANSCRIPT_SYNC_HINT_DELAY_MS,
  resolveSyncHint,
} from '../../../lib/transcriptLoad';

/**
 * 加载态：一个 spinner + 骨架行。加载中 ≠ 空，所以这里绝不能落到「还没有消息」的空态。
 */
export const TranscriptLoadingState: React.FC = () => (
  <div
    className="h-full flex flex-col items-center justify-center text-center p-8 select-none"
    role="status"
    aria-live="polite"
    aria-busy="true"
  >
    <div className="flex items-center gap-2 text-xs text-[var(--text-secondary)] font-medium">
      <span className="w-3.5 h-3.5 rounded-full border-2 border-[var(--border-strong)] border-t-[var(--text-primary)] animate-spin" />
      <span>正在加载聊天记录…</span>
    </div>
    <div className="w-full max-w-md mt-6 space-y-3" aria-hidden="true">
      {[
        { align: 'start', widths: ['70%', '45%'] },
        { align: 'end', widths: ['55%', '30%'] },
        { align: 'start', widths: ['65%', '40%'] },
      ].map((row, rowIndex) => (
        <div
          key={rowIndex}
          className={`flex flex-col gap-1.5 ${row.align === 'end' ? 'items-end' : 'items-start'}`}
        >
          {row.widths.map((width, index) => (
            <div
              key={index}
              className="h-3 rounded-full bg-[var(--bg-surface-2)] animate-pulse"
              style={{ width }}
            />
          ))}
        </div>
      ))}
    </div>
  </div>
);

/**
 * 失败态：说清发生了什么 + 一个重试按钮。网络挂了不能静默当「没有消息」。
 */
export const TranscriptErrorState: React.FC<{ message: string; onRetry?: () => void }> = ({ message, onRetry }) => (
  <div className="h-full flex flex-col items-center justify-center text-center p-8 select-none" role="alert">
    <div className="w-10 h-10 rounded-full bg-rose-500/10 border border-rose-500/25 flex items-center justify-center mb-3">
      <RefreshCw className="w-4 h-4 text-rose-500 dark:text-rose-400" />
    </div>
    <h3 className="font-semibold text-[var(--text-primary)] text-sm mb-1">聊天记录没能加载出来</h3>
    <p className="text-xs text-[var(--text-secondary)] max-w-xs leading-relaxed">{message}</p>
    {onRetry && (
      <button
        type="button"
        onClick={onRetry}
        aria-label="重新加载聊天记录"
        className="mt-4 inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-[var(--radius-sm)] text-xs font-medium text-[var(--accent-brand-fg)] bg-[var(--accent-brand)] hover:brightness-110 active:scale-95 transition-all cursor-pointer shadow-xs"
      >
        <RefreshCw className="w-3.5 h-3.5" />
        <span>重试</span>
      </button>
    )}
  </div>
);

/**
 * 「正在同步新消息…」的展示延迟（只有展示）：刚巧快于 300ms 的增量同步不该在界面上闪一下。
 *
 * 判断交给纯函数 `resolveSyncHint`，组件只负责在到点时重算一次 —— 这样「多快算快」可以直接测，
 * 不用在 DOM 里数秒表。
 */
function useSyncHintNow(syncing: boolean, startedAt: number | null): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!syncing) return;
    const start = startedAt ?? Date.now();
    const remaining = Math.max(0, TRANSCRIPT_SYNC_HINT_DELAY_MS - (Date.now() - start));
    const timer = setTimeout(() => setNow(Date.now()), remaining + 1);
    return () => clearTimeout(timer);
  }, [syncing, startedAt]);
  return now;
}

export interface TranscriptSyncHintProps {
  /** 屏幕上已有旧消息、后台正在补拉。 */
  syncing: boolean;
  /** 这一轮同步开始的时刻；`null` 表示不知道起点（按「已经该显示」处理）。 */
  startedAt: number | null;
  /** 补拉失败的短句（`TRANSCRIPT_SYNC_ERROR`）；非空就立刻显示，不等 300ms。 */
  error?: string | null;
  onRetry?: () => void;
}

/**
 * 后台补拉的顶部提示条：**在流里**（滚动区上方），不遮消息、不挡输入框。
 *
 * 失败时同一位置换成短句 +「重试」：已经画出来的旧消息必须留着，不能把整屏换成错误态。
 */
export const TranscriptSyncHint: React.FC<TranscriptSyncHintProps> = ({ syncing, startedAt, error, onRetry }) => {
  const now = useSyncHintNow(syncing, startedAt);
  const view = resolveSyncHint({ syncing, startedAt, error, now });
  if (view.kind === 'none') return null;
  const failed = view.kind === 'failed';
  return (
    <div className="shrink-0 px-3 sm:px-6 lg:px-10 pt-2" role="status" aria-live="polite">
      <div className="max-w-[780px] mx-auto w-full">
        <div
          className={`inline-flex items-center gap-2 rounded-[var(--radius-sm)] border px-2.5 py-1 text-xs ${
            failed
              ? 'border-rose-500/25 bg-rose-500/10 text-rose-600 dark:text-rose-400'
              : 'border-[var(--border-subtle)] bg-[var(--bg-surface-2)] text-[var(--text-secondary)]'
          }`}
        >
          {failed ? (
            <>
              <span>{TRANSCRIPT_SYNC_ERROR}</span>
              {onRetry ? (
                <button
                  type="button"
                  onClick={onRetry}
                  aria-label="重新同步聊天记录"
                  className="inline-flex items-center gap-1 rounded-[var(--radius-sm)] px-1.5 py-0.5 font-medium text-[var(--accent-brand-fg)] bg-[var(--accent-brand)] hover:brightness-110 active:scale-95 transition-all cursor-pointer"
                >
                  <RefreshCw className="w-3 h-3" />
                  <span>重试</span>
                </button>
              ) : null}
            </>
          ) : (
            <>
              <span
                className="w-3 h-3 rounded-full border-2 border-[var(--border-strong)] border-t-[var(--text-primary)] animate-spin"
                aria-hidden="true"
              />
              <span>{TRANSCRIPT_SYNC_HINT}</span>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
