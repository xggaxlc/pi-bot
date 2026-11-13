import React from 'react';
import { AlertCircle, CheckCircle2, Clock, Loader2, StopCircle } from 'lucide-react';
import { BoardTask, BotConfig } from '../../../types';
import { MessageRenderer } from '../MessageRenderer';
import { formatDuration, formatTime } from './handoffDescribe';

/** 正在排队等待接单卡片 */
export const HandoffQueuedCard: React.FC = () => (
  <div className="rounded-xl border border-amber-200/70 bg-amber-50/50 p-3 flex items-center gap-2.5 text-xs text-amber-800 min-w-0 break-words">
    <Loader2 className="w-4 h-4 text-amber-600 animate-spin shrink-0" />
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
      <div className="rounded-xl border border-blue-200 bg-blue-50/70 p-3.5 flex items-start gap-3 shadow-2xs min-w-0 break-words">
        <Loader2 className="w-4 h-4 text-blue-600 animate-spin shrink-0 mt-0.5" />
        <div className="min-w-0 flex-1 text-xs">
          <div className="font-semibold text-blue-900 flex items-center gap-2">
            <span>正在执行中…</span>
          </div>
          {current.progress ? (
            <div className="mt-1 font-mono text-[11px] text-blue-800 bg-blue-100/60 rounded px-2 py-1 leading-relaxed break-all">
              {current.progress}
            </div>
          ) : (
            <p className="mt-0.5 text-blue-700/80 leading-relaxed text-[11px]">
              正在调用工具、分析代码或组织任务产出…
            </p>
          )}
        </div>
      </div>
    )}

    {current.status === 'completed' && (
      <div className="rounded-2xl border border-emerald-200 bg-emerald-50/70 p-4 space-y-2 shadow-2xs min-w-0 break-words">
        <div className="flex items-center justify-between text-xs min-w-0">
          <div className="flex items-center gap-1.5 font-bold text-emerald-800 min-w-0">
            <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
            <span className="truncate">任务执行结论</span>
          </div>
          <div className="flex items-center gap-2 text-[10.5px] text-emerald-700 shrink-0">
            {formatDuration(current.createdAt, current.completedAt) && (
              <span>耗时 {formatDuration(current.createdAt, current.completedAt)}</span>
            )}
            <span>{formatTime(current.completedAt || undefined)}</span>
          </div>
        </div>
        {current.result ? (
          <div className="text-xs text-emerald-950 leading-relaxed bg-white/70 rounded-xl p-3 border border-emerald-100 min-w-0 break-words overflow-hidden">
            <MessageRenderer
              content={current.result}
              allBots={allBots}
              showThinking={false}
              onSelectBot={onOpenBot}
            />
          </div>
        ) : (
          <div className="text-xs text-emerald-800 leading-relaxed min-w-0 break-words">
            已顺利交付目标产物，执行过程全部顺利完成。
          </div>
        )}
      </div>
    )}

    {current.status === 'failed' && (
      <div className="rounded-2xl border border-rose-200 bg-rose-50/70 p-4 space-y-2 shadow-2xs min-w-0 break-words">
        <div className="flex items-center justify-between text-xs min-w-0">
          <div className="flex items-center gap-1.5 font-bold text-rose-800 min-w-0">
            <AlertCircle className="w-4 h-4 text-rose-600 shrink-0" />
            <span className="truncate">执行失败</span>
          </div>
          <span className="text-[10.5px] text-rose-700 shrink-0">
            {formatTime(current.completedAt || undefined)}
          </span>
        </div>
        <div className="text-xs text-rose-900 leading-relaxed bg-white/70 rounded-xl p-3 border border-rose-100 font-mono min-w-0 break-words [overflow-wrap:anywhere]">
          {current.error || '执行遇到错误中断'}
        </div>
      </div>
    )}

    {current.status === 'cancelled' && (
      <div className="rounded-2xl border border-zinc-200 bg-zinc-100/80 p-4 space-y-1.5 shadow-2xs min-w-0 break-words">
        <div className="flex items-center justify-between text-xs min-w-0">
          <div className="flex items-center gap-1.5 font-bold text-zinc-700 min-w-0">
            <StopCircle className="w-4 h-4 text-zinc-500 shrink-0" />
            <span className="truncate">任务已中止</span>
          </div>
          <span className="text-[10.5px] text-zinc-500 shrink-0">
            {formatTime(current.completedAt || undefined)}
          </span>
        </div>
        <p className="text-xs text-zinc-600 leading-relaxed min-w-0 break-words">
          当前 Worker 的后台执行已手动中止，执行流已停止。
        </p>
      </div>
    )}

    {current.status === 'timeout' && (
      <div className="rounded-2xl border border-amber-200 bg-amber-50/70 p-4 space-y-1.5 shadow-2xs min-w-0 break-words">
        <div className="flex items-center justify-between text-xs min-w-0">
          <div className="flex items-center gap-1.5 font-bold text-amber-800 min-w-0">
            <Clock className="w-4 h-4 text-amber-600 shrink-0" />
            <span className="truncate">执行超时</span>
          </div>
          <span className="text-[10.5px] text-amber-700 shrink-0">
            {formatTime(current.completedAt || undefined)}
          </span>
        </div>
        <p className="text-xs text-amber-900 leading-relaxed min-w-0 break-words">
          后台执行超出指定时限，已被调度系统自动停止。
        </p>
      </div>
    )}
  </>
);
