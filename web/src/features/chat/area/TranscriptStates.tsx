import React, { useEffect, useState } from 'react';
import { AlertCircle, RefreshCw } from 'lucide-react';
import { Hint } from '../../../components/Tooltip';
import { MARKDOWN_RUNTIME_LOAD_ERROR } from '../../../lib/markdownRuntime';
import {
  TRANSCRIPT_LOAD_ERROR,
  TRANSCRIPT_SYNC_ERROR,
  TRANSCRIPT_SYNC_HINT_DELAY_MS,
  resolveSyncHint,
} from '../../../lib/transcriptLoad';
import { type MessageKey, useI18n } from '../../../lib/i18n';

/**
 * 加载态：一个 spinner + 骨架行。加载中 ≠ 空，所以这里绝不能落到「还没有消息」的空态。
 */
const KNOWN_TRANSCRIPT_SENTINELS: Record<string, MessageKey> = {
  [MARKDOWN_RUNTIME_LOAD_ERROR]: 'chat.transcript.markdownError',
  [TRANSCRIPT_LOAD_ERROR]: 'chat.transcript.loadError',
  [TRANSCRIPT_SYNC_ERROR]: 'chat.transcript.syncError',
};

export const TranscriptLoadingState: React.FC = () => {
  const { t } = useI18n();
  return (
  <div
    className="h-full flex flex-col items-center justify-center text-center p-8 select-none"
    role="status"
    aria-live="polite"
    aria-busy="true"
  >
    <div className="flex items-center gap-2 text-xs text-[var(--text-secondary)] font-medium">
      <span className="w-3.5 h-3.5 rounded-full border-2 border-[var(--border-strong)] border-t-[var(--text-primary)] animate-spin" />
      <span>{t('chat.transcript.loading')}</span>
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
};

/**
 * 失败态：说清发生了什么 + 一个重试按钮。网络挂了不能静默当「没有消息」。
 */
export const TranscriptErrorState: React.FC<{ message: string; onRetry?: () => void }> = ({ message, onRetry }) => {
  const { t } = useI18n();
  const sentinelKey = KNOWN_TRANSCRIPT_SENTINELS[message];
  const displayMessage = sentinelKey ? t(sentinelKey) : message;
  return (
  <div className="h-full flex flex-col items-center justify-center text-center p-8 select-none" role="alert">
    <div className="w-10 h-10 rounded-full bg-rose-500/10 border border-rose-500/25 flex items-center justify-center mb-3">
      <RefreshCw className="w-4 h-4 text-rose-500 dark:text-rose-400" />
    </div>
    <h3 className="font-semibold text-[var(--text-primary)] text-sm mb-1">{t('chat.transcript.errorTitle')}</h3>
    <p className="text-xs text-[var(--text-secondary)] max-w-xs leading-relaxed">{displayMessage}</p>
    {onRetry && (
      <button
        type="button"
        onClick={onRetry}
        aria-label={t('chat.transcript.retryLoadAria')}
        className="mt-4 inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-[var(--radius-sm)] text-xs font-medium text-[var(--accent-brand-fg)] bg-[var(--accent-brand)] hover:brightness-110 active:scale-95 transition-[filter,transform] cursor-pointer shadow-xs"
      >
        <RefreshCw className="w-3.5 h-3.5" />
        <span>{t('chat.transcript.retry')}</span>
      </button>
    )}
  </div>
);
};

/**
 * 「正在同步新消息…」的展示延迟（只有展示）：刚巧快于 300ms 的增量同步不该在界面上闪一下。
 *
 * 判断交给纯函数 `resolveSyncHint`，组件只负责在到点时重算一次 —— 这样「多快算快」可以直接测，
 * 不用在 DOM 里数秒表。
 */
function useSyncHintNow(syncing: boolean, startedAt: number | null, error?: string | null): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!syncing || (typeof error === 'string' && error.trim() !== '')) return;
    const start = startedAt ?? Date.now();
    const remaining = Math.max(0, TRANSCRIPT_SYNC_HINT_DELAY_MS - (Date.now() - start));
    const timer = setTimeout(() => setNow(Date.now()), remaining + 1);
    return () => clearTimeout(timer);
  }, [syncing, startedAt, error]);
  return now;
}

export interface TranscriptSyncHeaderHintProps {
  /** 屏幕上已有旧消息、后台正在补拉。 */
  syncing: boolean;
  /** 这一轮同步开始的时刻；`null` 表示不知道起点（按「已经该显示」处理）。 */
  startedAt: number | null;
  /** 补拉失败的短句；非空时顶栏不再转圈，交给下方全宽错误条展示。 */
  error?: string | null;
}

/**
 * 顶栏标题旁的同步状态指示：零竖向占位，不推挤消息列表；窄屏（`< sm`）只留小转圈。
 */
export const TranscriptSyncHeaderHint: React.FC<TranscriptSyncHeaderHintProps> = ({
  syncing,
  startedAt,
  error,
}) => {
  const { t } = useI18n();
  const syncHintText = t('chat.transcript.syncingHint');
  const now = useSyncHintNow(syncing, startedAt, error);
  const view = resolveSyncHint({ syncing, startedAt, error, now });
  if (view.kind !== 'syncing') return null;
  return (
    <Hint label={syncHintText}>
      <span
        role="progressbar"
        aria-label={syncHintText}
        aria-live="polite"
        data-transcript-sync-hint="header"
        className="inline-flex items-center gap-1.5 min-w-0 shrink-[3] overflow-hidden text-[11px] font-normal text-[var(--text-muted)]"
      >
        <span
          className="w-3 h-3 shrink-0 rounded-full border-[1.5px] border-[var(--border-strong)] border-t-[var(--text-secondary)] animate-spin"
          aria-hidden="true"
        />
        <span className="hidden sm:inline truncate">{syncHintText}</span>
      </span>
    </Hint>
  );
};

export interface TranscriptSyncErrorBannerProps {
  /** 补拉失败的短句（`TRANSCRIPT_SYNC_ERROR`）；非空就立刻显示，不等 300ms。 */
  error?: string | null;
  onRetry?: () => void;
}

/**
 * 后台补拉失败时的顶栏下方全宽细条：贴住顶栏下沿、不飘在画布里，也不抹掉已经画出来的旧消息。
 */
export const TranscriptSyncErrorBanner: React.FC<TranscriptSyncErrorBannerProps> = ({ error, onRetry }) => {
  const { t } = useI18n();
  const view = resolveSyncHint({ syncing: false, startedAt: null, error, now: 0 });
  if (view.kind !== 'failed') return null;
  return (
    <div
      role="status"
      aria-live="polite"
      data-transcript-sync-hint="error-banner"
      className="shrink-0 w-full border-b border-rose-500/20 bg-rose-500/10 px-3 sm:px-5 py-1.5 flex items-center justify-between gap-2 text-xs text-rose-700 dark:text-rose-300 select-none z-10 animate-in fade-in"
    >
      <div className="flex items-center gap-2 min-w-0">
        <AlertCircle className="w-3.5 h-3.5 text-rose-600 dark:text-rose-400 shrink-0" aria-hidden="true" />
        <span className="truncate">{t('chat.transcript.syncError')}</span>
      </div>
      {onRetry ? (
        <button
          type="button"
          onClick={onRetry}
          aria-label={t('chat.transcript.retrySyncAria')}
          className="inline-flex items-center gap-1 min-h-6 px-2.5 py-0.5 rounded-[var(--radius-sm)] font-medium text-[var(--accent-brand-fg)] bg-[var(--accent-brand)] hover:brightness-110 active:scale-95 transition-[filter,transform] cursor-pointer shrink-0 whitespace-nowrap"
        >
          <RefreshCw className="w-3 h-3" aria-hidden="true" />
          <span>{t('chat.transcript.retry')}</span>
        </button>
      ) : null}
    </div>
  );
};
