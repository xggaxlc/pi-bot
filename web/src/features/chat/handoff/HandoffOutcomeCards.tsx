import React from 'react';
import { AlertCircle, CheckCircle2, Clock, Loader2, StopCircle } from 'lucide-react';
import { BoardTask, BotConfig } from '../../../types';
import { MessageRenderer } from '../MessageRenderer';
import { formatDuration, formatTime } from './handoffDescribe';

/** 正在排队等待接单卡片 */
export const HandoffQueuedCard: React.FC = () => (
  <div className="rounded-[var(--radius-lg)] border border-amber-500/25 bg-amber-500/10 p-3 flex items-center gap-2.5 text-xs text-amber-800 dark:text-amber-300 min-w-0 break-words">
    <Loader2 className="w-4 h-4 text-amber-600 dark:text-amber-400 animate-spin shrink-0" />
    <span className="min-w-0 break-words">等待开始执行调度…</span>
  </div>
);

interface HandoffOutcomeCardsProps {
  current: BoardTask;
  allBots: BotConfig[];
  onOpenBot?: (botId: string) => void;
}

/** 实时执行中状态提示卡片 + 终态执行结论卡片 */
export const HandoffOutcomeCards: React.FC<HandoffOutcomeCardsProps> = ({
  current,
  allBots,
  onOpenBot,
}) => (
  <>
    {current.status === 'running' && (
      <div className="rounded-[var(--radius-lg)] border border-sky-500/25 bg-sky-500/10 p-3.5 flex items-start gap-3 shadow-xs min-w-0 break-words">
        <Loader2 className="w-4 h-4 text-sky-600 dark:text-sky-400 animate-spin shrink-0 mt-0.5" />
        <div className="min-w-0 flex-1 text-xs">
          <div className="font-semibold text-sky-900 dark:text-sky-200 flex items-center gap-2">
            <span>正在执行中…</span>
          </div>
          {current.progress ? (
            <div className="mt-1 font-mono text-[11px] text-sky-800 dark:text-sky-200 bg-sky-500/10 rounded-[var(--radius-sm)] px-2 py-1 leading-relaxed break-all">
              {current.progress}
            </div>
          ) : (
            <p className="mt-0.5 text-sky-800/80 dark:text-sky-300/80 leading-relaxed text-[11px]">
              正在调用工具、分析代码或组织任务产出…
            </p>
          )}
        </div>
      </div>
    )}

    {current.status === 'completed' && (
      <div className="rounded-[var(--radius-lg)] border border-emerald-500/25 bg-emerald-500/10 p-4 space-y-2 shadow-xs min-w-0 break-words">
        <div className="flex items-center justify-between text-xs min-w-0">
          <div className="flex items-center gap-1.5 font-bold text-emerald-800 dark:text-emerald-300 min-w-0">
            <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
            <span className="truncate">任务执行结论</span>
          </div>
          <div className="flex items-center gap-2 text-[10.5px] text-emerald-700 dark:text-emerald-400 shrink-0">
            {formatDuration(current.createdAt, current.completedAt) && (
              <span>耗时 {formatDuration(current.createdAt, current.completedAt)}</span>
            )}
            <span>{formatTime(current.completedAt || undefined)}</span>
          </div>
        </div>
        {current.result ? (
          <div className="text-xs text-[var(--text-primary)] leading-relaxed bg-[var(--bg-elevated)] rounded-[var(--radius-md)] p-3 border border-[var(--border-subtle)] min-w-0 break-words overflow-hidden">
            <MessageRenderer
              content={current.result}
              allBots={allBots}
              showThinking={false}
              onSelectBot={onOpenBot}
            />
          </div>
        ) : (
          <div className="text-xs text-emerald-800 dark:text-emerald-300 leading-relaxed min-w-0 break-words">
            已顺利交付目标产物，执行过程全部顺利完成。
          </div>
        )}
      </div>
    )}

    {current.status === 'failed' && (
      <div className="rounded-[var(--radius-lg)] border border-rose-500/25 bg-rose-500/10 p-4 space-y-2 shadow-xs min-w-0 break-words">
        <div className="flex items-center justify-between text-xs min-w-0">
          <div className="flex items-center gap-1.5 font-bold text-rose-800 dark:text-rose-300 min-w-0">
            <AlertCircle className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0" />
            <span className="truncate">执行失败</span>
          </div>
          <span className="text-[10.5px] text-rose-700 dark:text-rose-400 shrink-0">
            {formatTime(current.completedAt || undefined)}
          </span>
        </div>
        <div className="text-xs text-rose-900 dark:text-rose-200 leading-relaxed bg-[var(--bg-elevated)] rounded-[var(--radius-md)] p-3 border border-rose-500/20 font-mono min-w-0 break-words [overflow-wrap:anywhere]">
          {current.error || '执行遇到错误中断'}
        </div>
      </div>
    )}

    {current.status === 'cancelled' && (
      <div className="rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] p-4 space-y-1.5 shadow-xs min-w-0 break-words">
        <div className="flex items-center justify-between text-xs min-w-0">
          <div className="flex items-center gap-1.5 font-bold text-[var(--text-primary)] min-w-0">
            <StopCircle className="w-4 h-4 text-[var(--text-muted)] shrink-0" />
            <span className="truncate">任务已中止</span>
          </div>
          <span className="text-[10.5px] text-[var(--text-muted)] shrink-0">
            {formatTime(current.completedAt || undefined)}
          </span>
        </div>
        <p className="text-xs text-[var(--text-secondary)] leading-relaxed min-w-0 break-words">
          当前 Worker 的后台执行已手动中止，执行流已停止。
        </p>
      </div>
    )}

    {current.status === 'timeout' && (
      <div className="rounded-[var(--radius-lg)] border border-amber-500/25 bg-amber-500/10 p-4 space-y-1.5 shadow-xs min-w-0 break-words">
        <div className="flex items-center justify-between text-xs min-w-0">
          <div className="flex items-center gap-1.5 font-bold text-amber-800 dark:text-amber-300 min-w-0">
            <Clock className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
            <span className="truncate">执行超时</span>
          </div>
          <span className="text-[10.5px] text-amber-700 dark:text-amber-400 shrink-0">
            {formatTime(current.completedAt || undefined)}
          </span>
        </div>
        <p className="text-xs text-amber-900 dark:text-amber-200 leading-relaxed min-w-0 break-words">
          后台执行超出指定时限，已被调度系统自动停止。
        </p>
      </div>
    )}
  </>
);
