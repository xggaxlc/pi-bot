import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertCircle,
  ArrowLeftRight,
  ArrowRight,
  CheckCircle2,
  Clock,
  Cpu,
  ExternalLink,
  Gauge,
  RefreshCw,
  Sparkles,
} from 'lucide-react';
import type { BoardTask, BotConfig, ModelInfo } from '../../types';
import { BotAvatarIcon } from '../../components/BotAvatarIcon';
import { getAuthState } from '../../lib/auth';
import { formatThinkingLabel, THINKING_LABELS } from '../../lib/modelThinking';
import { fetchCollaborationsPage } from '../../lib/subagentsFetch';
import { setCollaborationPageLoadingMore, store } from '../../store/state';
import { useSlice } from '../../store/useStore';
import { StatusBadge } from '../../ui/StatusBadge';
import {
  formatWorkContext,
  meaningfulProgress,
  resolveWorkContextWindow,
  resolveWorkModelLabel,
  workCardTimeLabel,
  workContextBadgeToneClass,
} from '../chat/handoff/handoffDescribe';
import { InspectorSection, readInspectorSectionOpen } from './InspectorSection';
import { WorkHistoryArchive } from './WorkHistoryArchive';

export interface CollaborationsSectionProps {
  tasks: BoardTask[];
  allBots: BotConfig[];
  activeBot: BotConfig | null;
  availableModels?: ModelInfo[];
  onSelectTask: (task: BoardTask) => void;
  defaultOpen?: boolean;
}

export const CollaborationsSection: React.FC<CollaborationsSectionProps> = ({
  tasks,
  allBots,
  activeBot,
  availableModels,
  onSelectTask,
  defaultOpen = false,
}) => {
  const [showArchived, setShowArchived] = useState(false);
  const [sectionOpen, setSectionOpen] = useState<boolean>(() =>
    readInspectorSectionOpen('collaborations', defaultOpen),
  );
  const activeBotId = activeBot?.id ?? null;
  const transcriptLoading = useSlice((state) => state.threads.transcript.loading);
  const collabRows = useSlice((state) => (activeBotId ? state.board.collaborationsByBotId[activeBotId] : undefined));
  const collabMeta = useSlice((state) => (activeBotId ? state.board.collaborationMetaByBotId[activeBotId] : undefined));
  const tasksError = useSlice((state) => state.board.tasksError);
  const storeModels = useSlice((state) => state.session.models);
  const catalogModels = availableModels ?? storeModels;
  const fetchedBotIdsRef = useRef<Set<string>>(new Set());

  const handleOpenChange = useCallback((next: boolean) => {
    setSectionOpen(next);
  }, []);

  // 首拉与展开同步：等主聊天首屏结束后拉取首页 50 条与真实统计；收起态仅首拉一次，之后由 SSE task 事件实时更新。
  useEffect(() => {
    if (!activeBotId || transcriptLoading) return undefined;
    if (!sectionOpen && fetchedBotIdsRef.current.has(activeBotId)) return undefined;
    let cancelled = false;
    const timer = setTimeout(() => {
      if (cancelled || store.get().threads.transcript.loading) return;
      void fetchCollaborationsPage(activeBotId, {
        shouldSkipSync: () => cancelled || getAuthState().required,
      }).then((page) => {
        if (!cancelled && page !== null) {
          fetchedBotIdsRef.current.add(activeBotId);
        }
      });
    }, 0);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [activeBotId, sectionOpen, transcriptLoading]);

  // 优先读取按 Bot 分页拉取的结果；未拉取过（例如纯静态测试直接传 tasks prop）时回落到全局 tasks 过滤。
  const collaborationTasks = useMemo(() => {
    if (!activeBot) return [];
    const source = collabRows ?? tasks;
    return source.filter((t) => {
      if (t.fromBotId === t.toBotId) return false;
      return t.fromBotId === activeBot.id || t.toBotId === activeBot.id;
    });
  }, [collabRows, tasks, activeBot]);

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

  const activeCount = collabMeta ? collabMeta.counts.active : activeTasks.length;
  const archivedCount = collabMeta ? collabMeta.counts.archived : archivedTasks.length;
  const loadError = collabMeta !== undefined ? collabMeta.error : tasksError;

  const handleRetry = useCallback(() => {
    if (!activeBotId) return;
    void fetchCollaborationsPage(activeBotId, {
      shouldSkipSync: () => getAuthState().required,
    });
  }, [activeBotId]);

  const handleLoadMore = useCallback(() => {
    if (!activeBotId || !collabMeta?.nextCursor || collabMeta.loadingMore) return;
    setCollaborationPageLoadingMore(activeBotId, true);
    void fetchCollaborationsPage(activeBotId, {
      cursor: collabMeta.nextCursor,
      shouldSkipSync: () => getAuthState().required,
    });
  }, [activeBotId, collabMeta?.nextCursor, collabMeta?.loadingMore]);

  const renderProgressContent = (task: BoardTask) => {
    const progress = meaningfulProgress(task.progress);

    // 失败与超时：渲染浅红卡片，严禁渲染蓝色 Activity 或通用运行态占位
    if (task.status === 'failed' || task.status === 'timeout') {
      const errorMsg = task.error || progress || '执行中断或失败';
      return (
        <div className="text-[11px] text-rose-700 dark:text-rose-300 line-clamp-2 bg-rose-500/10 p-1.5 rounded-[var(--radius-md)] border border-rose-500/20 font-mono flex items-start gap-1.5">
          <AlertCircle className="w-3 h-3 text-rose-500 shrink-0 mt-0.5" />
          <span className="min-w-0 flex-1 break-words">{errorMsg}</span>
        </div>
      );
    }

    // 已完成：若展示进度，渲染浅绿卡片
    if (task.status === 'completed' && progress) {
      return (
        <div className="text-[11px] text-emerald-700 dark:text-emerald-300 line-clamp-2 bg-emerald-500/10 p-1.5 rounded-[var(--radius-md)] border border-emerald-500/20 font-mono flex items-start gap-1.5">
          <CheckCircle2 className="w-3 h-3 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
          <span className="min-w-0 flex-1 break-words">{progress}</span>
        </div>
      );
    }

    // 运行中：顶部徽标已显示「进行中」，不再展示「执行中」「后台执行中」或兜底占位文案；
    // 只有真正具体的 progress 才渲染进度行，让卡片保持简洁。
    if (task.status === 'running') {
      if (!progress) return null;
      return (
        <div className="text-[11px] text-[var(--text-secondary)] line-clamp-2 bg-[var(--bg-surface)] p-1.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] font-mono flex items-start gap-1.5">
          <Activity className="w-3 h-3 text-sky-500 shrink-0 mt-0.5 animate-pulse" />
          <span className="min-w-0 flex-1 break-words">{progress}</span>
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
    if (progress) {
      return (
        <div className="text-[11px] text-[var(--text-secondary)] line-clamp-2 bg-[var(--bg-surface)] p-1.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] font-mono flex items-start gap-1.5">
          <span className="min-w-0 flex-1 break-words">{progress}</span>
        </div>
      );
    }

    return null;
  };

  const renderCollabCard = (task: BoardTask, isArchive = false) => {
    const fromBot = allBots.find((b) => b.id === task.fromBotId);
    const toBot = allBots.find((b) => b.id === task.toBotId);
    const modelLabel = resolveWorkModelLabel(task.model, catalogModels);
    const contextView = formatWorkContext(
      task.contextTokens,
      resolveWorkContextWindow(task.model, task.contextWindow, catalogModels),
    );
    const hasRuntimeMeta = Boolean((modelLabel && task.model) || task.thinkingLevel || contextView);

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

        {/* 执行模型、思考等级与上下文用量 */}
        {hasRuntimeMeta && (
          <div className="flex items-center flex-wrap gap-1.5 text-[10.5px] text-[var(--text-muted)] min-w-0">
            {modelLabel && task.model ? (
              <span
                data-testid="collab-card-model-badge"
                title={`${task.model.provider}/${task.model.modelId}`}
                className="px-1.5 py-0.5 rounded-[var(--radius-sm)] text-[9.5px] font-medium bg-[var(--bg-surface-2)] text-[var(--text-secondary)] border border-[var(--border-subtle)] inline-flex items-center gap-1 min-w-0"
              >
                <Cpu className="w-2.5 h-2.5 text-[var(--text-muted)] shrink-0" aria-hidden="true" />
                <span className="truncate">{modelLabel}</span>
              </span>
            ) : null}

            {task.thinkingLevel ? (
              <span
                data-testid="collab-card-thinking-badge"
                title={`思考等级：${THINKING_LABELS[task.thinkingLevel] ?? task.thinkingLevel}`}
                className="px-1.5 py-0.5 rounded-[var(--radius-sm)] text-[9.5px] font-medium bg-[var(--bg-surface-2)] text-[var(--text-secondary)] border border-[var(--border-subtle)] inline-flex items-center gap-1 whitespace-nowrap shrink-0"
              >
                <Sparkles className="w-2.5 h-2.5 text-[var(--accent-brand)] shrink-0" aria-hidden="true" />
                <span>{formatThinkingLabel(task.thinkingLevel)}</span>
              </span>
            ) : null}

            {contextView ? (
              <span
                data-testid="collab-card-context-badge"
                title={contextView.title}
                className={`px-1.5 py-0.5 rounded-[var(--radius-sm)] text-[9.5px] font-medium border inline-flex items-center gap-1 whitespace-nowrap tabular-nums shrink-0 ${workContextBadgeToneClass(contextView.tone)}`}
              >
                <Gauge className="w-2.5 h-2.5 shrink-0" aria-hidden="true" />
                <span>{contextView.label}</span>
              </span>
            ) : null}
          </div>
        )}

        {/* 当前执行步骤或进展 */}
        {renderProgressContent(task)}

        {/* 底部查看提示与时间：绝对时间（运行中＝开始时刻，归档＝结束时刻），不用「刚刚」 */}
        <div className="flex items-center justify-between text-[10px] text-[var(--text-muted)] group-hover:text-[var(--accent-brand)] transition-colors pt-0.5">
          <span
            data-testid="collab-card-time"
            className="text-[9.5px] text-[var(--text-muted)] whitespace-nowrap shrink-0 tabular-nums"
          >
            {workCardTimeLabel(task)}
          </span>
          <span className="inline-flex items-center gap-0.5 font-medium whitespace-nowrap shrink-0">
            查看详情 <ExternalLink className="w-2.5 h-2.5 shrink-0" />
          </span>
        </div>
      </div>
    );
  };

  const collapsedSummaryNode = loadError && collaborationTasks.length === 0 ? (
    <span className="text-rose-600 dark:text-rose-400 font-medium">读取失败：{loadError}</span>
  ) : activeTasks.length > 0 ? (
    <span className="text-sky-700 dark:text-sky-300 font-medium">
      协同中：{activeTasks[0].title}
      {activeCount > 1 ? ` 等 ${activeCount} 项` : ''}
    </span>
  ) : archivedCount > 0 ? (
    <span>空闲 · {archivedCount} 条历史协作</span>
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
        activeCount > 0 ? (
          <span className="px-1.5 py-0.5 rounded-full text-[9.5px] font-medium bg-sky-500/15 text-sky-700 dark:text-sky-300 border border-sky-500/25 whitespace-nowrap shrink-0">
            {activeCount} 进行中
          </span>
        ) : (
          <span className="px-1.5 py-0.5 rounded-full text-[9.5px] font-medium bg-[var(--bg-surface-2)] text-[var(--text-muted)] whitespace-nowrap shrink-0">
            {archivedCount > 0 ? `0 / ${archivedCount}` : '0'}
          </span>
        )
      }
      defaultOpen={defaultOpen}
      open={sectionOpen}
      onOpenChange={handleOpenChange}
    >
      <div className="space-y-2">
        {loadError && !collabMeta?.loadingMore && (
          <div
            role="alert"
            data-testid="collaborations-load-error"
            className="py-2.5 px-2.5 flex items-start gap-2 rounded-[var(--radius-lg)] bg-rose-500/10 border border-rose-500/20 text-rose-700 dark:text-rose-300"
          >
            <AlertCircle className="w-4 h-4 text-rose-500 shrink-0 mt-0.5" />
            <div className="min-w-0 flex-1 space-y-1">
              <p className="text-xs font-medium">协作任务读取失败</p>
              <p className="text-[10.5px] text-rose-600 dark:text-rose-400 break-words">{loadError}</p>
              {activeBotId && (
                <button
                  type="button"
                  onClick={handleRetry}
                  className="inline-flex items-center gap-1 text-[10.5px] font-medium underline hover:opacity-80 cursor-pointer"
                >
                  <RefreshCw className="w-3 h-3" />
                  重试
                </button>
              )}
            </div>
          </div>
        )}

        {/* 活跃协作任务列表 */}
        {activeTasks.length > 0 ? (
          <div className="space-y-2">
            {activeTasks.map((task) => renderCollabCard(task, false))}
          </div>
        ) : !(loadError && collaborationTasks.length === 0) ? (
          <div className="py-2 px-2.5 flex items-center gap-2 rounded-[var(--radius-md)] bg-[var(--bg-surface)] border border-dashed border-[var(--border-subtle)] text-[11px] text-[var(--text-muted)]">
            <Sparkles className="w-3.5 h-3.5 text-[var(--text-muted)] opacity-60 shrink-0" />
            <span className="truncate">当前没有进行中的协作任务</span>
          </div>
        ) : null}

        {/* 历史归档折叠项（支持每页 50 条分页加载 + 真实总数统计） */}
        <WorkHistoryArchive
          label="查看历史协作"
          items={archivedTasks}
          archivedCount={archivedCount}
          open={showArchived}
          onToggle={() => setShowArchived((prev) => !prev)}
          renderCard={(task) => renderCollabCard(task, true)}
          hasMore={Boolean(collabMeta?.nextCursor)}
          loadingMore={Boolean(collabMeta?.loadingMore)}
          loadMoreError={collabMeta?.loadMoreError ?? null}
          onLoadMore={handleLoadMore}
          testIdPrefix="collab"
        />
      </div>
    </InspectorSection>
  );
};
