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
import { BotAvatarIcon } from '../../components/BotAvatarIcon';
import { useSlice } from '../../store/useStore';
import { StatusBadge } from '../../ui/StatusBadge';
import { InspectorSection } from './InspectorSection';

export interface CollaborationsSectionProps {
  tasks: BoardTask[];
  allBots: BotConfig[];
  activeBot: BotConfig | null;
  onSelectTask: (task: BoardTask) => void;
  defaultOpen?: boolean;
}

export const CollaborationsSection: React.FC<CollaborationsSectionProps> = ({
  tasks,
  allBots,
  activeBot,
  onSelectTask,
  defaultOpen = false,
}) => {
  const [showArchived, setShowArchived] = useState(false);
  const tasksError = useSlice((state) => state.board.tasksError);

  // 跨 Bot 工单：当前 Bot 是发起方或执行方。私有分身不在这张表里。
  const collaborationTasks = useMemo(() => {
    if (!activeBot) return [];
    return tasks.filter((t) => {
      if (t.fromBotId === t.toBotId) return false;
      return t.fromBotId === activeBot.id || t.toBotId === activeBot.id;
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
        <div className="text-[11px] text-rose-700 dark:text-rose-300 line-clamp-2 bg-rose-500/10 p-1.5 rounded-[var(--radius-md)] border border-rose-500/20 font-mono flex items-start gap-1.5">
          <AlertCircle className="w-3 h-3 text-rose-500 shrink-0 mt-0.5" />
          <span className="min-w-0 flex-1 break-words">{errorMsg}</span>
        </div>
      );
    }

    // 已完成：若展示进度，渲染浅绿卡片
    if (task.status === 'completed' && task.progress && task.progress !== '后台执行中') {
      return (
        <div className="text-[11px] text-emerald-700 dark:text-emerald-300 line-clamp-2 bg-emerald-500/10 p-1.5 rounded-[var(--radius-md)] border border-emerald-500/20 font-mono flex items-start gap-1.5">
          <CheckCircle2 className="w-3 h-3 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
          <span className="min-w-0 flex-1 break-words">{task.progress}</span>
        </div>
      );
    }

    // 运行中：若有 progress，渲染带有蓝色 Activity 心跳的执行中步骤
    if (task.status === 'running') {
      if (task.progress) {
        return (
          <div className="text-[11px] text-[var(--text-secondary)] line-clamp-2 bg-[var(--bg-surface)] p-1.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] font-mono flex items-start gap-1.5">
            <Activity className="w-3 h-3 text-sky-500 shrink-0 mt-0.5 animate-pulse" />
            <span className="min-w-0 flex-1 break-words">{task.progress}</span>
          </div>
        );
      }
      return (
        <div className="text-[10.5px] text-[var(--text-muted)] italic bg-[var(--bg-surface)] p-1.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] flex items-center gap-1.5">
          <Activity className="w-3 h-3 text-sky-500 shrink-0 animate-pulse" />
          <span className="min-w-0 flex-1 break-words">正在协作处理中…</span>
        </div>
      );
    }

    // 排队中
    if (task.status === 'queued') {
      return (
        <div className="text-[11px] text-amber-700 dark:text-amber-300 line-clamp-2 bg-amber-500/10 p-1.5 rounded-[var(--radius-md)] border border-amber-500/20 font-mono flex items-start gap-1.5">
          <Clock className="w-3 h-3 text-amber-500 shrink-0 mt-0.5" />
          <span className="min-w-0 flex-1 break-words">{task.progress || '排队等待协同执行…'}</span>
        </div>
      );
    }

    // 已取消或其它非运行态
    if (task.progress) {
      return (
        <div className="text-[11px] text-[var(--text-secondary)] line-clamp-2 bg-[var(--bg-surface)] p-1.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] font-mono flex items-start gap-1.5">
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
        className={`group p-2.5 rounded-[var(--radius-lg)] border transition-all cursor-pointer space-y-2 ${
          isArchive
            ? 'bg-[var(--bg-surface)] border-[var(--border-subtle)] hover:bg-[var(--bg-elevated)] hover:border-[var(--border-strong)]'
            : 'bg-[var(--bg-elevated)] border-[var(--border-subtle)] hover:border-[var(--border-strong)] shadow-[var(--shadow-xs)]'
        }`}
      >
        {/* 顶部标题与完成状态 */}
        <div className="flex items-start justify-between gap-1.5">
          <h5 className="text-xs font-medium text-[var(--text-primary)] leading-snug line-clamp-2 group-hover:text-[var(--accent-brand)] transition-colors">
            {task.title}
          </h5>
          <div className="shrink-0"><StatusBadge status={task.status} /></div>
        </div>

        {/* 智能体协作流向 (A ➔ B) */}
        <div className="flex items-center gap-1.5 text-[10.5px] text-[var(--text-muted)]">
          <div className="flex items-center gap-1 font-medium text-[var(--text-secondary)] truncate max-w-[90px]">
            <BotAvatarIcon avatar={fromBot?.avatar} name={fromBot?.name || task.fromBotId} size="xs" />
            <span className="truncate">{fromBot?.name || task.fromBotId}</span>
          </div>

          <ArrowRight className="w-2.5 h-2.5 text-[var(--text-muted)] opacity-60 shrink-0" />

          <div className="flex items-center gap-1 font-medium text-[var(--text-secondary)] truncate max-w-[90px]">
            <BotAvatarIcon avatar={toBot?.avatar} name={toBot?.name || task.toBotId} size="xs" />
            <span className="truncate">{toBot?.name || task.toBotId}</span>
          </div>

          <span className="text-[var(--text-muted)] ml-auto font-mono text-[9.5px] whitespace-nowrap shrink-0">#{task.id.slice(-4)}</span>
        </div>

        {/* 当前执行步骤或进展 */}
        {renderProgressContent(task)}

        {/* 底部查看提示与更新时间 */}
        <div className="flex items-center justify-between text-[10px] text-[var(--text-muted)] group-hover:text-[var(--accent-brand)] transition-colors pt-0.5">
          <span className="text-[9.5px] text-[var(--text-muted)] whitespace-nowrap shrink-0">
            {formatRelativeTime(task.updatedAt || task.createdAt)}
          </span>
          <span className="inline-flex items-center gap-0.5 font-medium whitespace-nowrap shrink-0">
            查看详情 <ExternalLink className="w-2.5 h-2.5 shrink-0" />
          </span>
        </div>
      </div>
    );
  };

  const collapsedSummaryNode = tasksError ? (
    <span className="text-rose-600 dark:text-rose-400 font-medium">读取失败：{tasksError}</span>
  ) : activeTasks.length > 0 ? (
    <span className="text-sky-700 dark:text-sky-300 font-medium">
      协同中：{activeTasks[0].title}
      {activeTasks.length > 1 ? ` 等 ${activeTasks.length} 项` : ''}
    </span>
  ) : archivedTasks.length > 0 ? (
    <span>空闲 · {archivedTasks.length} 条历史协作</span>
  ) : (
    <span>当前无跨智能体协作</span>
  );

  return (
    <InspectorSection
      id="collaborations"
      icon={ArrowLeftRight}
      title="智能体协作"
      subtitle={`${activeBot ? activeBot.name + ' 参与的' : ''}跨智能体任务流转`}
      collapsedSummary={collapsedSummaryNode}
      badge={
        activeTasks.length > 0 ? (
          <span className="px-1.5 py-0.5 rounded-full text-[9.5px] font-medium bg-sky-500/15 text-sky-700 dark:text-sky-300 border border-sky-500/25 whitespace-nowrap shrink-0">
            {activeTasks.length} 进行中
          </span>
        ) : (
          <span className="px-1.5 py-0.5 rounded-full text-[9.5px] font-medium bg-[var(--bg-surface-2)] text-[var(--text-muted)] whitespace-nowrap shrink-0">
            {archivedTasks.length > 0 ? `0 / ${archivedTasks.length}` : '0'}
          </span>
        )
      }
      defaultOpen={defaultOpen}
    >
      <div className="space-y-2">
        {tasksError && (
          <div
            role="alert"
            data-testid="collaborations-load-error"
            className="py-2.5 px-2.5 flex items-start gap-2 rounded-[var(--radius-lg)] bg-rose-500/10 border border-rose-500/20 text-rose-700 dark:text-rose-300"
          >
            <AlertCircle className="w-4 h-4 text-rose-500 shrink-0 mt-0.5" />
            <div className="min-w-0 flex-1 space-y-0.5">
              <p className="text-xs font-medium">协作任务读取失败</p>
              <p className="text-[10.5px] text-rose-600 dark:text-rose-400 break-words">{tasksError}</p>
            </div>
          </div>
        )}

        {/* 活跃协作任务列表 */}
        {activeTasks.length > 0 ? (
          <div className="space-y-2">
            {activeTasks.map((task) => renderCollabCard(task, false))}
          </div>
        ) : !tasksError ? (
          <div className="py-2 px-2.5 flex items-center gap-2 rounded-[var(--radius-md)] bg-[var(--bg-surface)] border border-dashed border-[var(--border-subtle)] text-[11px] text-[var(--text-muted)]">
            <Sparkles className="w-3.5 h-3.5 text-[var(--text-muted)] opacity-60 shrink-0" />
            <span className="truncate">当前没有进行中的协作任务</span>
          </div>
        ) : null}

        {/* 历史归档折叠项 */}
        {archivedTasks.length > 0 && (
          <div className="pt-1.5 border-t border-[var(--border-subtle)]">
            <button
              type="button"
              onClick={() => setShowArchived((prev) => !prev)}
              className="flex items-center justify-between w-full text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] py-0.5 transition-colors cursor-pointer select-none"
            >
              <span className="flex items-center gap-1 font-medium whitespace-nowrap shrink-0">
                查看历史协作
                <span className="text-[var(--text-muted)] font-normal">({archivedTasks.length} 条)</span>
              </span>
              <ChevronDown
                className={`w-3.5 h-3.5 text-[var(--text-muted)] shrink-0 transition-transform ${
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
