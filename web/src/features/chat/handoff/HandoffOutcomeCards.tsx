import React from 'react';
import { AlertCircle, CheckCircle2, Clock, Loader2, StopCircle } from 'lucide-react';
import { BoardTask, BotConfig } from '../../../types';
import { MessageRenderer } from '../MessageRenderer';
import { formatDuration, formatTime, meaningfulProgress, resolveWorkTimestamps } from './handoffDescribe';
import type { OpenLightboxImage } from '../useAttachmentLightbox';
import { useI18n } from '../../../lib/i18n';

/**
 * 结论卡耗时：分秒格式沿用 `formatDuration`，起点改走 `startedAt`（缺失再退 `createdAt`）。
 * 算不出时长时调用方仍应显示完成时刻 `completedAt`。
 */
function outcomeDuration(task: BoardTask): string {
  const { start, end } = resolveWorkTimestamps(task);
  return formatDuration(start ?? undefined, end);
}

/** 正在排队等待接单卡片 */
export const HandoffQueuedCard: React.FC = () => {
  const { t } = useI18n();
  return (
  <div className="rounded-[var(--radius-lg)] border border-amber-500/25 bg-amber-500/10 p-3 flex items-center gap-2.5 text-xs text-amber-800 dark:text-amber-300 min-w-0 break-words">
    <Loader2 className="w-4 h-4 text-amber-600 dark:text-amber-400 animate-spin shrink-0" />
    <span className="min-w-0 break-words">{t('chat.handoff.waitingQueue')}</span>
  </div>
  );
};

interface HandoffOutcomeCardsProps {
  current: BoardTask;
  allBots: BotConfig[];
  onOpenBot?: (botId: string) => void;
  /** 时间线末尾是否已经完整展示了本次执行结论（避免重复渲染结论正文）。 */
  resultInTimeline?: boolean;
  subagent?: boolean;
  resultLoading?: boolean;
  resultError?: boolean;
  onRetryResult?: () => void;
  /** 弹窗自己的图片灯箱：结论正文里的 Markdown 图片点击放大。 */
  onOpenImage?: OpenLightboxImage;
}

/** 实时执行中状态提示卡片 + 终态执行结论卡片 */
export const HandoffOutcomeCards: React.FC<HandoffOutcomeCardsProps> = ({
  current,
  allBots,
  onOpenBot,
  resultInTimeline = false,
  subagent = false,
  resultLoading = false,
  resultError = false,
  onRetryResult,
  onOpenImage,
}) => {
  // 只有空格 / 换行或通用占位词（「执行中」「后台执行中」）等于没有：顶部已有「进行中」徽标。
  const { t } = useI18n();
  const progress = meaningfulProgress(current.progress);
  const hasDeferredResult =
    typeof current.resultChars === 'number' && Number.isFinite(current.resultChars) && current.resultChars > 0;
  return (
  <>
    {/*
      「执行中」这件事弹窗顶部已经有一个徽标了，这里不再写一遍标题；只留一行真实的 `progress`
      （「排队中」「第 3 轮」这种人话）。没有 progress 就整块不画——一块空的蓝卡比不画更让人以为卡住了。
    */}
    {current.status === 'running' && progress ? (
      <div className="rounded-[var(--radius-md)] border border-sky-500/25 bg-sky-500/10 px-2.5 py-1.5 flex items-center gap-2 min-w-0 text-[11px] font-mono text-sky-800 dark:text-sky-200">
        <Loader2 className="w-3.5 h-3.5 text-sky-600 dark:text-sky-400 animate-spin shrink-0" />
        <span className="min-w-0 flex-1 truncate" title={progress}>
          {progress}
        </span>
      </div>
    ) : null}

    {current.status === 'completed' && resultInTimeline && (
      <div
        data-handoff-completed-bar=""
        className="w-full flex items-center gap-2.5 pt-2 pb-1 text-[11.5px] select-none min-w-0"
      >
        <span aria-hidden="true" className="h-px flex-1 bg-emerald-500/25" />
        <span className="inline-flex items-center gap-1.5 text-emerald-700 dark:text-emerald-300 font-medium shrink-0">
          <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
          <span>{subagent ? t('chat.handoff.roundCompleted') : t('chat.handoff.taskCompleted')}</span>
          {outcomeDuration(current) ? (
            <span className="text-[11px] font-normal text-emerald-700/80 dark:text-emerald-400/80 tabular-nums">
              {t('chat.handoff.durationSep')} {outcomeDuration(current)}
            </span>
          ) : null}
          {current.completedAt ? (
            <span className="text-[11px] font-normal text-emerald-700/80 dark:text-emerald-400/80 tabular-nums">
              · {formatTime(current.completedAt)}
            </span>
          ) : null}
        </span>
        <span aria-hidden="true" className="h-px flex-1 bg-emerald-500/25" />
      </div>
    )}

    {current.status === 'completed' && !resultInTimeline && (
      <div className="rounded-[var(--radius-lg)] border border-emerald-500/35 bg-[var(--bg-elevated)] p-4 space-y-3 shadow-xs min-w-0 break-words">
        <div className="flex items-center justify-between gap-2 pb-2.5 border-b border-emerald-500/15 text-xs min-w-0">
          <div className="flex items-center gap-1.5 font-bold text-emerald-700 dark:text-emerald-300 min-w-0">
            <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
            <span className="truncate">{t('chat.handoff.conclusionHeader')}</span>
          </div>
          <div className="flex items-center gap-2 text-[10.5px] text-emerald-700/80 dark:text-emerald-400/80 shrink-0 tabular-nums">
            {outcomeDuration(current) ? <span>{t('chat.handoff.durationLabel')} {outcomeDuration(current)}</span> : null}
            <span>{formatTime(current.completedAt || undefined)}</span>
          </div>
        </div>
        {current.result?.trim() ? (
          <div className="text-xs text-[var(--text-primary)] leading-relaxed min-w-0 break-words overflow-hidden">
            <MessageRenderer
              content={current.result}
              allBots={allBots}
              showThinking={false}
              onSelectBot={onOpenBot}
              onOpenImage={onOpenImage}
            />
          </div>
        ) : resultError ? (
          <div className="text-xs text-rose-700 dark:text-rose-300 leading-relaxed min-w-0 break-words flex items-center gap-2">
            <span>{t('chat.handoff.conclusionFailed')}</span>
            {onRetryResult && (
              <button
                type="button"
                onClick={onRetryResult}
                className="underline text-[var(--accent-brand)] hover:opacity-80 cursor-pointer shrink-0"
              >
                {t('common.retry')}
              </button>
            )}
          </div>
        ) : resultLoading || hasDeferredResult ? (
          <div className="text-xs text-[var(--text-muted)] leading-relaxed min-w-0 break-words flex items-center gap-1.5">
            <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
            <span>{t('chat.handoff.loadingConclusion')}</span>
          </div>
        ) : (
          <div className="text-xs text-emerald-700 dark:text-emerald-300 leading-relaxed min-w-0 break-words">
            {t('chat.handoff.defaultSuccessDesc')}
          </div>
        )}
      </div>
    )}

    {current.status === 'failed' && (
      <div className="rounded-[var(--radius-lg)] border border-rose-500/35 bg-[var(--bg-elevated)] p-4 space-y-2.5 shadow-xs min-w-0 break-words">
        <div className="flex items-center justify-between gap-2 pb-2 border-b border-rose-500/15 text-xs min-w-0">
          <div className="flex items-center gap-1.5 font-bold text-rose-700 dark:text-rose-300 min-w-0">
            <AlertCircle className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0" />
            <span className="truncate">{t('chat.handoff.failedTitle')}</span>
          </div>
          <span className="text-[10.5px] text-rose-700/80 dark:text-rose-400/80 shrink-0 tabular-nums">
            {formatTime(current.completedAt || undefined)}
          </span>
        </div>
        <div className="text-xs text-rose-800 dark:text-rose-200 leading-relaxed font-mono min-w-0 break-words [overflow-wrap:anywhere]">
          {current.error || t('chat.handoff.failedFallback')}
        </div>
      </div>
    )}

    {current.status === 'cancelled' && (
      <div className="rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] p-4 space-y-1.5 shadow-xs min-w-0 break-words">
        <div className="flex items-center justify-between text-xs min-w-0">
          <div className="flex items-center gap-1.5 font-bold text-[var(--text-primary)] min-w-0">
            <StopCircle className="w-4 h-4 text-[var(--text-muted)] shrink-0" />
            <span className="truncate">{t('chat.handoff.cancelledTitle')}</span>
          </div>
          <span className="text-[10.5px] text-[var(--text-muted)] shrink-0">
            {formatTime(current.completedAt || undefined)}
          </span>
        </div>
        <p className="text-xs text-[var(--text-secondary)] leading-relaxed min-w-0 break-words">
          {t('chat.handoff.cancelledDesc')}
        </p>
      </div>
    )}

    {current.status === 'timeout' && (
      <div className="rounded-[var(--radius-lg)] border border-amber-500/25 bg-amber-500/10 p-4 space-y-1.5 shadow-xs min-w-0 break-words">
        <div className="flex items-center justify-between text-xs min-w-0">
          <div className="flex items-center gap-1.5 font-bold text-amber-800 dark:text-amber-300 min-w-0">
            <Clock className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
            <span className="truncate">{t('chat.handoff.timeoutTitle')}</span>
          </div>
          <span className="text-[10.5px] text-amber-700 dark:text-amber-400 shrink-0">
            {formatTime(current.completedAt || undefined)}
          </span>
        </div>
        <p className="text-xs text-amber-900 dark:text-amber-200 leading-relaxed min-w-0 break-words">
          {t('chat.handoff.timeoutDesc')}
        </p>
      </div>
    )}
  </>
  );
};
