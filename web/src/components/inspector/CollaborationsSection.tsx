import React, { useState, useMemo } from 'react';
import {
  Activity,
  AlertCircle,
  ArrowLeftRight,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  Clock,
  ExternalLink,
  Sparkles,
} from 'lucide-react';
import type { BoardTask, BotConfig } from '../../types';
import { BotAvatarIcon } from '../BotAvatarIcon';
import { InspectorSection } from './InspectorSection';

export interface CollaborationsSectionProps {
  tasks: BoardTask[];
  allBots: BotConfig[];
  activeBot: BotConfig | null;
  onSelectTask: (task: BoardTask) => void;
}

export const CollaborationsSection: React.FC<CollaborationsSectionProps> = ({
  tasks,
  allBots,
  activeBot,
  onSelectTask,
}) => {
  const [showArchived, setShowArchived] = useState(false);

  // 判定规则：跨 Bot 任务（fromBotId !== toBotId），且当前 Bot 参与（发起或执行）
  // 消除重复展示：若当前 Bot 作为执行方且该任务已在 SubagentsSection（后台 Worker）中展示，则在此排除
  const collaborationTasks = useMemo(() => {
    if (!activeBot) return [];
    return tasks.filter((t) => {
      if (t.fromBotId === t.toBotId) return false;
      const isParticipant = t.fromBotId === activeBot.id || t.toBotId === activeBot.id;
      if (!isParticipant) return false;

      // 若当前 Bot 作为执行方，且该任务已有后台 Worker（已在 SubagentsSection 展示），在此排除
      const isHandledByMySubagent =
        t.toBotId === activeBot.id &&
        (Boolean(t.workerConversationId) || t.depth > 1);
      if (isHandledByMySubagent) return false;

      return true;
    });
  }, [tasks, activeBot]);

  // 1. 进行中的跨 Bot 协作任务（排队中 或 执行中）
  const activeTasks = useMemo(
    () => collaborationTasks.filter((t) => t.status === 'running' || t.status === 'queued'),
    [collaborationTasks],
  );

  // 2. 归档的跨 Bot 协作任务（已完成、已失败、已取消、超时）
  const archivedTasks = useMemo(
    () => collaborationTasks.filter((t) => t.status !== 'running' && t.status !== 'queued'),
    [collaborationTasks],
  );

  const getStatusBadge = (status: BoardTask['status']) => {
    switch (status) {
      case 'running':
        return (
          <span className="flex items-center gap-1 text-[10.5px] text-blue-600 bg-blue-50 border border-blue-200/60 px-2 py-0.5 rounded-full font-medium whitespace-nowrap shrink-0">
            <span className="w-1.5 h-1.5 rounded-full bg-blue-500 animate-pulse shrink-0" />
            <span>执行中</span>
          </span>
        );
      case 'queued':
        return (
          <span className="flex items-center gap-1 text-[10.5px] text-amber-600 bg-amber-50 border border-amber-200/60 px-2 py-0.5 rounded-full font-medium whitespace-nowrap shrink-0">
            <Clock className="w-3 h-3 shrink-0" />
            <span>排队中</span>
          </span>
        );
      case 'completed':
        return (
          <span className="flex items-center gap-1 text-[10.5px] text-emerald-600 bg-emerald-50 border border-emerald-200/60 px-2 py-0.5 rounded-full font-medium whitespace-nowrap shrink-0">
            <CheckCircle2 className="w-3 h-3 shrink-0" />
            <span>已完成</span>
          </span>
        );
      case 'failed':
      case 'timeout':
        return (
          <span className="flex items-center gap-1 text-[10.5px] text-rose-600 bg-rose-50 border border-rose-200/60 px-2 py-0.5 rounded-full font-medium whitespace-nowrap shrink-0">
            <AlertCircle className="w-3 h-3 shrink-0" />
            <span>失败</span>
          </span>
        );
      case 'cancelled':
      default:
        return (
          <span className="flex items-center gap-1 text-[10.5px] text-zinc-500 bg-zinc-100 px-2 py-0.5 rounded-full font-medium whitespace-nowrap shrink-0">
            已取消
          </span>
        );
    }
  };

  const formatRelativeTime = (ts?: number) => {
    if (!ts) return '';
    const diffSec = Math.floor((Date.now() - ts) / 1000);
    if (diffSec < 60) return '刚刚';
    if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
    if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
    return new Date(ts).toLocaleDateString([], { month: 'numeric', day: 'numeric' });
  };

  const renderProgressContent = (task: BoardTask) => {
    // 失败与超时：渲染浅红卡片，严禁渲染蓝色 Activity 或“后台执行中”
    if (task.status === 'failed' || task.status === 'timeout') {
      const errorMsg =
        task.error ||
        (task.progress && task.progress !== '后台执行中' ? task.progress : '') ||
        '执行中断或失败';
      return (
        <div className="text-[11px] text-rose-700 line-clamp-2 bg-rose-50/70 p-1.5 rounded-lg border border-rose-200/60 font-mono flex items-start gap-1.5">
          <AlertCircle className="w-3 h-3 text-rose-500 shrink-0 mt-0.5" />
          <span className="min-w-0 flex-1 break-words">{errorMsg}</span>
        </div>
      );
    }

    // 已完成：若展示进度，渲染浅绿卡片
    if (task.status === 'completed' && task.progress && task.progress !== '后台执行中') {
      return (
        <div className="text-[11px] text-emerald-700 line-clamp-2 bg-emerald-50/70 p-1.5 rounded-lg border border-emerald-200/60 font-mono flex items-start gap-1.5">
          <CheckCircle2 className="w-3 h-3 text-emerald-600 shrink-0 mt-0.5" />
          <span className="min-w-0 flex-1 break-words">{task.progress}</span>
        </div>
      );
    }

    // 运行中：若有 progress，渲染带有蓝色 Activity 心跳的执行中步骤
    if (task.status === 'running') {
      if (task.progress) {
        return (
          <div className="text-[11px] text-zinc-600 line-clamp-2 bg-zinc-50 p-1.5 rounded-lg border border-zinc-100 font-mono flex items-start gap-1.5">
            <Activity className="w-3 h-3 text-blue-500 shrink-0 mt-0.5 animate-pulse" />
            <span className="min-w-0 flex-1 break-words">{task.progress}</span>
          </div>
        );
      }
      return (
        <div className="text-[10.5px] text-zinc-400 italic bg-zinc-50/50 p-1.5 rounded-lg border border-zinc-100 flex items-center gap-1.5">
          <Activity className="w-3 h-3 text-blue-500 shrink-0 animate-pulse" />
          <span className="min-w-0 flex-1 break-words">智能体协同执行中…</span>
        </div>
      );
    }

    // 排队中
    if (task.status === 'queued') {
      return (
        <div className="text-[11px] text-amber-700 line-clamp-2 bg-amber-50/60 p-1.5 rounded-lg border border-amber-200/60 font-mono flex items-start gap-1.5">
          <Clock className="w-3 h-3 text-amber-500 shrink-0 mt-0.5" />
          <span className="min-w-0 flex-1 break-words">{task.progress || '排队等待协同执行…'}</span>
        </div>
      );
    }

    // 已取消或其它非运行态
    if (task.progress) {
      return (
        <div className="text-[11px] text-zinc-500 line-clamp-2 bg-zinc-50 p-1.5 rounded-lg border border-zinc-100 font-mono flex items-start gap-1.5">
          <span className="min-w-0 flex-1 break-words">{task.progress}</span>
        </div>
      );
    }

    return null;
  };

  const renderCollabCard = (task: BoardTask, isArchive = false) => {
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
        {/* 顶部标题与完成状态 */}
        <div className="flex items-start justify-between gap-1.5">
          <h5 className="text-xs font-medium text-zinc-900 leading-snug line-clamp-2 group-hover:text-emerald-700 transition-colors">
            {task.title}
          </h5>
          <div className="shrink-0">{getStatusBadge(task.status)}</div>
        </div>

        {/* 智能体协作流向 (A ➔ B) */}
        <div className="flex items-center gap-1.5 text-[10.5px] text-zinc-500">
          <div className="flex items-center gap-1 font-medium text-zinc-700 truncate max-w-[90px]">
            <BotAvatarIcon avatar={fromBot?.avatar} name={fromBot?.name || task.fromBotId} size="xs" />
            <span className="truncate">{fromBot?.name || task.fromBotId}</span>
          </div>

          <ArrowRight className="w-2.5 h-2.5 text-zinc-300 shrink-0" />

          <div className="flex items-center gap-1 font-medium text-zinc-700 truncate max-w-[90px]">
            <BotAvatarIcon avatar={toBot?.avatar} name={toBot?.name || task.toBotId} size="xs" />
            <span className="truncate">{toBot?.name || task.toBotId}</span>
          </div>

          <span className="text-zinc-400 ml-auto font-mono text-[9.5px] whitespace-nowrap shrink-0">#{task.id.slice(-4)}</span>
        </div>

        {/* 当前执行步骤或进展 */}
        {renderProgressContent(task)}

        {/* 底部查看提示与更新时间 */}
        <div className="flex items-center justify-between text-[10px] text-zinc-400 group-hover:text-emerald-600 transition-colors pt-0.5">
          <span className="text-[9.5px] text-zinc-400 whitespace-nowrap shrink-0">
            {formatRelativeTime(task.updatedAt || task.createdAt)}
          </span>
          <span className="inline-flex items-center gap-0.5 font-medium whitespace-nowrap shrink-0">
            查看详情 <ExternalLink className="w-2.5 h-2.5 shrink-0" />
          </span>
        </div>
      </div>
    );
  };

  return (
    <InspectorSection
      id="collaborations"
      icon={ArrowLeftRight}
      title="智能体协作 (Collaborations)"
      subtitle={`${activeBot ? activeBot.name + ' 参与的' : ''}跨 Bot 派发与流转`}
      badge={
        activeTasks.length > 0 ? (
          <span className="px-1.5 py-0.5 rounded-full text-[9.5px] font-medium bg-blue-100 text-blue-800 border border-blue-200 whitespace-nowrap shrink-0">
            {activeTasks.length} 进行中
          </span>
        ) : (
          <span className="px-1.5 py-0.5 rounded-full text-[9.5px] font-medium bg-zinc-100 text-zinc-500 whitespace-nowrap shrink-0">
            0
          </span>
        )
      }
      defaultOpen={true}
    >
      <div className="space-y-2.5">
        {/* 活跃协作任务列表 */}
        {activeTasks.length > 0 ? (
          <div className="space-y-2">
            {activeTasks.map((task) => renderCollabCard(task, false))}
          </div>
        ) : (
          <div className="py-4 px-2 flex flex-col items-center justify-center text-center rounded-xl bg-zinc-50/50 border border-dashed border-zinc-200/70">
            <Sparkles className="w-5 h-5 text-zinc-300 mb-1" />
            <p className="text-xs text-zinc-500 font-medium">当前无进行中的跨 Bot 协作</p>
            <p className="text-[10.5px] text-zinc-400 mt-0.5 max-w-[210px]">
              当智能体之间互相派发任务时，流转与协同卡片将在此处追踪。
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
              <span className="flex items-center gap-1 font-medium whitespace-nowrap shrink-0">
                查看历史协作
                <span className="text-zinc-400 font-normal">({archivedTasks.length} 条)</span>
              </span>
              <ChevronDown
                className={`w-3.5 h-3.5 text-zinc-400 shrink-0 transition-transform ${
                  showArchived ? 'rotate-180' : ''
                }`}
              />
            </button>

            {showArchived && (
              <div className="mt-2 space-y-2 max-h-64 overflow-y-auto pr-1 animate-in fade-in duration-150">
                {archivedTasks.map((task) => renderCollabCard(task, true))}
              </div>
            )}
          </div>
        )}
      </div>
    </InspectorSection>
  );
};
