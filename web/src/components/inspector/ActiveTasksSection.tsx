import React, { useState, useMemo } from 'react';
import {
  AlertCircle,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  Clock,
  ExternalLink,
  Layers,
  Sparkles,
} from 'lucide-react';
import type { BoardTask, BotConfig } from '../../types';
import { BotAvatarIcon } from '../BotAvatarIcon';
import { InspectorSection } from './InspectorSection';

interface ActiveTasksSectionProps {
  tasks: BoardTask[];
  allBots: BotConfig[];
  activeBot: BotConfig | null;
  onSelectTask: (task: BoardTask) => void;
}

export const ActiveTasksSection: React.FC<ActiveTasksSectionProps> = ({
  tasks,
  allBots,
  activeBot,
  onSelectTask,
}) => {
  const [showArchived, setShowArchived] = useState(false);

  // 仅保留与当前 Bot 相关的协作任务（发起方 或 接收方）
  const botTasks = useMemo(() => {
    if (!activeBot) return tasks;
    return tasks.filter((t) => t.fromBotId === activeBot.id || t.toBotId === activeBot.id);
  }, [tasks, activeBot]);

  // 1. 过滤进行中的活跃协作任务（排队中 或 执行中）
  const activeTasks = useMemo(
    () => botTasks.filter((t) => t.status === 'running' || t.status === 'queued'),
    [botTasks],
  );

  // 2. 归档任务（已完成、已失败、已取消、超时）
  const archivedTasks = useMemo(
    () => botTasks.filter((t) => t.status !== 'running' && t.status !== 'queued'),
    [botTasks],
  );

  const getStatusBadge = (status: BoardTask['status']) => {
    switch (status) {
      case 'running':
        return (
          <span className="flex items-center gap-1 text-[10.5px] text-blue-600 bg-blue-50 border border-blue-200/60 px-2 py-0.5 rounded-full font-medium">
            <span className="w-1.5 h-1.5 rounded-full bg-blue-500 animate-pulse" />
            <span>执行中</span>
          </span>
        );
      case 'queued':
        return (
          <span className="flex items-center gap-1 text-[10.5px] text-amber-600 bg-amber-50 border border-amber-200/60 px-2 py-0.5 rounded-full font-medium">
            <Clock className="w-3 h-3" />
            <span>排队中</span>
          </span>
        );
      case 'completed':
        return (
          <span className="flex items-center gap-1 text-[10.5px] text-emerald-600 bg-emerald-50 border border-emerald-200/60 px-2 py-0.5 rounded-full font-medium">
            <CheckCircle2 className="w-3 h-3" />
            <span>已完成</span>
          </span>
        );
      case 'failed':
      case 'timeout':
        return (
          <span className="flex items-center gap-1 text-[10.5px] text-rose-600 bg-rose-50 border border-rose-200/60 px-2 py-0.5 rounded-full font-medium">
            <AlertCircle className="w-3 h-3" />
            <span>失败</span>
          </span>
        );
      case 'cancelled':
      default:
        return (
          <span className="flex items-center gap-1 text-[10.5px] text-zinc-500 bg-zinc-100 px-2 py-0.5 rounded-full font-medium">
            已取消
          </span>
        );
    }
  };

  const renderTaskCard = (task: BoardTask, isArchive = false) => {
    const fromBot = allBots.find((b) => b.id === task.fromBotId);
    const toBot = allBots.find((b) => b.id === task.toBotId);

    return (
      <div
        key={task.id}
        onClick={() => onSelectTask(task)}
        className={`group p-2.5 rounded-xl border transition-all cursor-pointer space-y-2 ${
          isArchive
            ? 'bg-zinc-50/60 border-zinc-200/60 hover:bg-white hover:border-zinc-300'
            : 'bg-white border-zinc-200 hover:border-zinc-300 shadow-2xs hover:shadow-xs'
        }`}
      >
        <div className="flex items-start justify-between gap-1.5">
          <h5 className="text-xs font-medium text-zinc-900 leading-snug line-clamp-2 group-hover:text-emerald-700 transition-colors">
            {task.title}
          </h5>
          <div className="flex-shrink-0">{getStatusBadge(task.status)}</div>
        </div>

        {/* 智能体流向关系 */}
        <div className="flex items-center gap-1.5 text-[10.5px] text-zinc-500">
          <div className="flex items-center gap-1 font-medium text-zinc-700 truncate max-w-[90px]">
            <BotAvatarIcon avatar={fromBot?.avatar} name={fromBot?.name || task.fromBotId} size="xs" />
            <span className="truncate">{fromBot?.name || task.fromBotId}</span>
          </div>

          <ArrowRight className="w-2.5 h-2.5 text-zinc-300 flex-shrink-0" />

          <div className="flex items-center gap-1 font-medium text-zinc-700 truncate max-w-[90px]">
            <BotAvatarIcon avatar={toBot?.avatar} name={toBot?.name || task.toBotId} size="xs" />
            <span className="truncate">{toBot?.name || task.toBotId}</span>
          </div>

          <span className="text-zinc-300 ml-auto font-mono text-[9.5px]">#{task.id.slice(-4)}</span>
        </div>

        {/* 任务进展 */}
        {task.progress && (
          <div className="text-[10.5px] text-zinc-500 line-clamp-1 bg-zinc-50 px-2 py-0.5 rounded border border-zinc-100">
            {task.progress}
          </div>
        )}

        {/* 底部查看提示 */}
        <div className="flex items-center justify-end text-[10px] text-zinc-400 group-hover:text-emerald-600 transition-colors">
          <span className="inline-flex items-center gap-0.5">
            详情 <ExternalLink className="w-2.5 h-2.5" />
          </span>
        </div>
      </div>
    );
  };

  return (
    <InspectorSection
      id="active-tasks"
      icon={Layers}
      title="协作与子任务"
      subtitle={activeBot ? `${activeBot.name} 参与的协作与执行` : '多 Agent 派活与后台执行'}
      badge={
        activeTasks.length > 0 ? (
          <span className="px-1.5 py-0.5 rounded-full text-[9.5px] font-medium bg-blue-100 text-blue-800 border border-blue-200">
            {activeTasks.length} 进行中
          </span>
        ) : (
          <span className="px-1.5 py-0.5 rounded-full text-[9.5px] font-medium bg-zinc-100 text-zinc-500">
            0
          </span>
        )
      }
      defaultOpen={true}
    >
      <div className="space-y-2.5">
        {/* 活跃任务列表 */}
        {activeTasks.length > 0 ? (
          <div className="space-y-2">
            {activeTasks.map((task) => renderTaskCard(task, false))}
          </div>
        ) : (
          <div className="py-4 px-2 flex flex-col items-center justify-center text-center rounded-xl bg-zinc-50/50 border border-dashed border-zinc-200/70">
            <Sparkles className="w-5 h-5 text-zinc-300 mb-1" />
            <p className="text-xs text-zinc-500 font-medium">当前无进行中的后台协作</p>
            <p className="text-[10.5px] text-zinc-400 mt-0.5 max-w-[200px]">
              当智能体之间互相派发任务时，实时卡片将在此追踪。
            </p>
          </div>
        )}

        {/* 历史归档折叠项 */}
        {archivedTasks.length > 0 && (
          <div className="pt-2 border-t border-zinc-100">
            <button
              type="button"
              onClick={() => setShowArchived((prev) => !prev)}
              className="flex items-center justify-between w-full text-[11px] text-zinc-500 hover:text-zinc-800 py-1 transition-colors cursor-pointer select-none"
            >
              <span className="flex items-center gap-1 font-medium">
                查看历史归档
                <span className="text-zinc-400 font-normal">({archivedTasks.length} 条)</span>
              </span>
              <ChevronDown
                className={`w-3.5 h-3.5 text-zinc-400 transition-transform ${
                  showArchived ? 'rotate-180' : ''
                }`}
              />
            </button>

            {showArchived && (
              <div className="mt-2 space-y-2 max-h-64 overflow-y-auto pr-1 animate-in fade-in duration-150">
                {archivedTasks.map((task) => renderTaskCard(task, true))}
              </div>
            )}
          </div>
        )}
      </div>
    </InspectorSection>
  );
};
