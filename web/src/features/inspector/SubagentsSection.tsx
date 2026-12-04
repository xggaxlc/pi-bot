import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertCircle,
  CheckCircle2,
  Clock,
  Cpu,
  ExternalLink,
  Gauge,
  RefreshCw,
  Sparkles,
} from 'lucide-react';
import type { BoardTask, BotConfig, ModelInfo, PagedWorkList, SubagentRun } from '../../types';
import { getAuthState } from '../../lib/auth';
import { formatThinkingLabel, THINKING_LABELS } from '../../lib/modelThinking';
import { pageVisible, pollIntervalMs } from '../../lib/pollSchedule';
import { fetchSubagentsPage } from '../../lib/subagentsFetch';
import { setSubagentPageLoadingMore, store, syncSubagentPage } from '../../store/state';
import { useSlice } from '../../store/useStore';
import { StatusBadge } from '../../ui/StatusBadge';
import {
  formatWorkContext,
  type HandoffTask,
  meaningfulProgress,
  resolveWorkContextWindow,
  resolveWorkModelLabel,
  subagentAsTask,
  workCardTimeLabel,
  workContextBadgeToneClass,
} from '../chat/handoff/handoffDescribe';
import { InspectorSection, readInspectorSectionOpen } from './InspectorSection';
import { WorkHistoryArchive } from './WorkHistoryArchive';

export interface SubagentsSectionProps {
  tasks: BoardTask[];
  allBots: BotConfig[];
  activeBot: BotConfig | null;
  availableModels?: ModelInfo[];
  onSelectTask: (task: BoardTask) => void;
  /** 当前会话正在生成回复（`liveState.running`）：这段时间最可能刚派出分身，用快档轮询（W-d）。 */
  botBusy?: boolean;
  defaultOpen?: boolean;
}

interface SubagentRunsPollerProps {
  botId: string;
  /** 有东西在动（分身运行/排队，或当前会话正在生成）→ 快档振铃；否则兜底档。 */
  active: boolean;
  onSyncPage: (botId: string, page: PagedWorkList<SubagentRun>, requestStartedAt: number) => void;
}

/**
 * 展开态下的定时轮询兜底：`GET /api/subagents?botId=`，并把结果与 SSE 状态合并写回 store。
 *
 * **它必须挂在 `InspectorSection` 的展开分支里**：区间收起时它就不存在，自然不轮询；收起期间依靠
 * 首次挂载的单次拉取 + `subagent` SSE 事件实时更新（见 `SubagentsSection` 内的单次同步 effect）。
 *
 * 轮询规则本身在 `lib/pollSchedule.ts`（纯函数 + 单测）：可见性守卫、只在展开时、闲置 60s / 忙时 15s。
 */
const SubagentRunsPoller: React.FC<SubagentRunsPollerProps> = ({ botId, active, onSyncPage }) => {
  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    function load() {
      // 页面在后台：一个请求都不发。切回前台由 `visibilitychange` 立刻补一次，不会留下空洞。
      if (!pageVisible(document.visibilityState)) return;
      void fetchSubagentsPage(botId, {
        onSync: onSyncPage,
        shouldSkipSync: () => cancelled || getAuthState().required,
      });
    }

    // 链式 `setTimeout` 而不是 `setInterval`：请求慢过间隔时不会叠请求，换档位也不会有旧定时器残留。
    // `open` 恒为 `true`：本组件只在展开分支里渲染，挂载即展开。
    function schedule() {
      if (timer) clearTimeout(timer);
      const every = pollIntervalMs({ visible: pageVisible(document.visibilityState), open: true, active });
      timer = every > 0 ? setTimeout(tick, every) : undefined;
    }

    function tick() {
      load();
      schedule();
    }

    function onVisibilityChange() {
      if (!pageVisible(document.visibilityState)) {
        if (timer) clearTimeout(timer);
        timer = undefined;
        return;
      }
      load();
      schedule();
    }

    load();
    schedule();
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [botId, active, onSyncPage]);

  return null;
};

/** 还没拉过（或这个 Bot 没有分身）：用同一个空数组，selector 才能保持引用稳定。 */
const EMPTY_RUNS: SubagentRun[] = [];

export const SubagentsSection: React.FC<SubagentsSectionProps> = ({
  activeBot,
  availableModels,
  onSelectTask,
  botBusy = false,
  defaultOpen = false,
}) => {
  const [showArchived, setShowArchived] = useState(false);
  const [sectionOpen, setSectionOpen] = useState<boolean>(() =>
    readInspectorSectionOpen('subagents', defaultOpen),
  );
  const storeModels = useSlice((state) => state.session.models);
  const catalogModels = availableModels ?? storeModels;

  const activeBotId = activeBot?.id ?? null;
  const transcriptLoading = useSlice((state) => state.threads.transcript.loading);
  // 分身缓存按 Bot 分桶：收起时挂在标题栏仍能展示当前运行中的分身（首次挂载拉一次 + SSE `subagent` 事件实时推送）；
  // 展开时才挂载 `SubagentRunsPoller` 做周期兜底轮询。
  const runs = useSlice(
    (state) => (activeBotId ? state.subagents.runsByBotId[activeBotId] : undefined) ?? EMPTY_RUNS,
  );
  const meta = useSlice((state) => (activeBotId ? state.subagents.metaByBotId[activeBotId] : undefined));
  const fetchedBotIdsRef = useRef<Set<string>>(new Set());

  const handleOpenChange = useCallback((next: boolean) => {
    setSectionOpen(next);
  }, []);

  // 折叠状态下等主聊天首屏完成后单次同步当前分身快照（不设定时器、与 ChatMessageList 去重），避免切 Bot 时抢占带宽；之后由 SSE `subagent` 事件驱动。
  useEffect(() => {
    if (!activeBotId) return undefined;
    if (sectionOpen) {
      fetchedBotIdsRef.current.add(activeBotId);
      return undefined;
    }
    if (transcriptLoading) return undefined;
    if (fetchedBotIdsRef.current.has(activeBotId)) return undefined;
    let cancelled = false;
    // 切 Bot 首帧子组件 effect 早于父组件 `loadConversation` 把 `transcript.loading` 置为 true；
    // 让出一个 macrotask 确认主聊天窗口没有进入加载态后再拉取，避免无谓发请求又被取消。
    const timer = setTimeout(() => {
      if (cancelled || store.get().threads.transcript.loading) return;
      void fetchSubagentsPage(activeBotId, {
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

  // 有东西在动吗：分身运行/排队中，或当前会话正在生成。决定用 15 秒还是 60 秒那一档（见 `lib/pollSchedule`）。
  const busy = botBusy || runs.some((run) => run.status === 'running' || run.status === 'queued');

  const subagentTasks = useMemo(() => runs.map(subagentAsTask), [runs]);

  // 1. 进行中的子 Agent（排队中 或 执行中）
  const activeTasks = useMemo(
    () => subagentTasks.filter((t) => t.status === 'running' || t.status === 'queued'),
    [subagentTasks],
  );

  // 2. 归档的子 Agent（已完成、已失败、已取消、超时）
  const archivedTasks = useMemo(
    () => subagentTasks.filter((t) => t.status !== 'running' && t.status !== 'queued'),
    [subagentTasks],
  );

  const activeCount = meta ? meta.counts.active : activeTasks.length;
  const archivedCount = meta ? meta.counts.archived : archivedTasks.length;
  const loadError = meta?.error ?? null;

  const handleRetry = useCallback(() => {
    if (!activeBotId) return;
    void fetchSubagentsPage(activeBotId, {
      shouldSkipSync: () => getAuthState().required,
    });
  }, [activeBotId]);

  const handleLoadMore = useCallback(() => {
    if (!activeBotId || !meta?.nextCursor || meta.loadingMore) return;
    setSubagentPageLoadingMore(activeBotId, true);
    void fetchSubagentsPage(activeBotId, {
      cursor: meta.nextCursor,
      shouldSkipSync: () => getAuthState().required,
    });
  }, [activeBotId, meta?.nextCursor, meta?.loadingMore]);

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

    // 已完成：若展示进度，渲染浅绿卡片 + 已完成说明
    if (task.status === 'completed') {
      const completedMsg = progress || '已完成';
      return (
        <div className="text-[11px] text-emerald-700 dark:text-emerald-300 line-clamp-2 bg-emerald-500/10 p-1.5 rounded-[var(--radius-md)] border border-emerald-500/20 font-mono flex items-start gap-1.5">
          <CheckCircle2 className="w-3 h-3 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
          <span className="min-w-0 flex-1 break-words">{completedMsg}</span>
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
          <span className="min-w-0 flex-1 break-words">{task.progress || '排队等待执行…'}</span>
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

  const renderSubagentCard = (task: HandoffTask, isArchive = false) => {
    const modelLabel = resolveWorkModelLabel(task.model, catalogModels);
    const contextView = formatWorkContext(
      task.contextTokens,
      resolveWorkContextWindow(task.model, task.contextWindow, catalogModels),
    );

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
        {/* 顶部标题与运行状态 */}
        <div className="flex items-start justify-between gap-1.5">
          <h5 className="text-xs font-medium text-[var(--text-primary)] leading-snug line-clamp-2 group-hover:text-[var(--accent-brand)] transition-colors">
            {task.title}
          </h5>
          <div className="shrink-0"><StatusBadge status={task.status} /></div>
        </div>

        {/* 执行模型、思考等级、上下文与分身编号 */}
        <div className="flex items-center flex-wrap gap-1.5 text-[10.5px] text-[var(--text-muted)] min-w-0">
          {modelLabel && task.model ? (
            <span
              data-testid="subagent-card-model-badge"
              title={`${task.model.provider}/${task.model.modelId}`}
              className="px-1.5 py-0.5 rounded-[var(--radius-sm)] text-[9.5px] font-medium bg-[var(--bg-surface-2)] text-[var(--text-secondary)] border border-[var(--border-subtle)] inline-flex items-center gap-1 min-w-0"
            >
              <Cpu className="w-2.5 h-2.5 text-[var(--text-muted)] shrink-0" aria-hidden="true" />
              <span className="truncate">{modelLabel}</span>
            </span>
          ) : null}

          {task.thinkingLevel ? (
            <span
              data-testid="subagent-card-thinking-badge"
              title={`思考等级：${THINKING_LABELS[task.thinkingLevel] ?? task.thinkingLevel}`}
              className="px-1.5 py-0.5 rounded-[var(--radius-sm)] text-[9.5px] font-medium bg-[var(--bg-surface-2)] text-[var(--text-secondary)] border border-[var(--border-subtle)] inline-flex items-center gap-1 whitespace-nowrap shrink-0"
            >
              <Sparkles className="w-2.5 h-2.5 text-[var(--accent-brand)] shrink-0" aria-hidden="true" />
              <span>{formatThinkingLabel(task.thinkingLevel)}</span>
            </span>
          ) : null}

          {contextView ? (
            <span
              data-testid="subagent-card-context-badge"
              title={contextView.title}
              className={`px-1.5 py-0.5 rounded-[var(--radius-sm)] text-[9.5px] font-medium border inline-flex items-center gap-1 whitespace-nowrap tabular-nums shrink-0 ${workContextBadgeToneClass(contextView.tone)}`}
            >
              <Gauge className="w-2.5 h-2.5 shrink-0" aria-hidden="true" />
              <span>{contextView.label}</span>
            </span>
          ) : null}

          <span className="text-[var(--text-muted)] ml-auto font-mono text-[9.5px] whitespace-nowrap shrink-0">#{task.id.slice(-4)}</span>
        </div>

        {/* 当前执行步骤或进展 */}
        {renderProgressContent(task)}

        {/* 底部查看提示与时间：绝对时间（运行中＝开始时刻，归档＝结束时刻），不用「刚刚」 */}
        <div className="flex items-center justify-between text-[10px] text-[var(--text-muted)] group-hover:text-[var(--accent-brand)] transition-colors pt-0.5">
          <span
            data-testid="subagent-card-time"
            className="text-[9.5px] text-[var(--text-muted)] whitespace-nowrap shrink-0 tabular-nums"
          >
            {workCardTimeLabel(task)}
          </span>
          <span className="inline-flex items-center gap-0.5 font-medium whitespace-nowrap shrink-0">
            查看执行过程 <ExternalLink className="w-2.5 h-2.5 shrink-0" />
          </span>
        </div>
      </div>
    );
  };

  const collapsedSummaryNode =
    loadError && runs.length === 0 ? (
      <span className="text-rose-600 dark:text-rose-400 font-medium">读取失败：{loadError}</span>
    ) : activeTasks.length > 0 ? (
      <span className="text-emerald-700 dark:text-emerald-300 font-medium">
        正在执行：{activeTasks[0].title}
        {activeCount > 1 ? ` 等 ${activeCount} 项` : ''}
      </span>
    ) : archivedCount > 0 ? (
      <span>空闲 · {archivedCount} 条历史分身记录</span>
    ) : (
      <span>当前无进行中的分身</span>
    );

  return (
    <InspectorSection
      id="subagents"
      icon={Cpu}
      title="后台分身"
      subtitle={`${activeBot ? activeBot.name + ' 的' : ''}并行子任务`}
      collapsedSummary={collapsedSummaryNode}
      badge={
        activeCount > 0 ? (
          <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[9.5px] font-medium bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/25 whitespace-nowrap shrink-0">
            <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse shrink-0" />
            <span>{activeCount} 进行中</span>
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
        {/* 只有展开时才会被渲染 —— 收起即停止轮询（见 `SubagentRunsPoller`）。 */}
        {activeBotId && <SubagentRunsPoller botId={activeBotId} active={busy} onSyncPage={syncSubagentPage} />}
        {loadError && !meta?.loadingMore && runs.length === 0 && (
          <div
            role="alert"
            data-testid="subagents-load-error"
            className="py-2.5 px-2.5 flex items-start gap-2 rounded-[var(--radius-lg)] bg-rose-500/10 border border-rose-500/20 text-rose-700 dark:text-rose-300"
          >
            <AlertCircle className="w-4 h-4 text-rose-500 shrink-0 mt-0.5" />
            <div className="min-w-0 flex-1 space-y-1">
              <p className="text-xs font-medium">后台分身读取失败</p>
              <p className="text-[10.5px] text-rose-600 dark:text-rose-400 break-words">{loadError}</p>
              <button
                type="button"
                onClick={handleRetry}
                className="inline-flex items-center gap-1 text-[10.5px] font-medium underline hover:opacity-80 cursor-pointer"
              >
                <RefreshCw className="w-3 h-3" />
                重试
              </button>
            </div>
          </div>
        )}
        {/* 活跃中的子 Agent 列表 */}
        {activeTasks.length > 0 ? (
          <div className="space-y-2">
            {activeTasks.map((task) => renderSubagentCard(task, false))}
          </div>
        ) : !(loadError && runs.length === 0) ? (
          <div className="py-2 px-2.5 flex items-center gap-2 rounded-[var(--radius-md)] bg-[var(--bg-surface)] border border-dashed border-[var(--border-subtle)] text-[11px] text-[var(--text-muted)]">
            <Sparkles className="w-3.5 h-3.5 text-[var(--text-muted)] opacity-60 shrink-0" />
            <span className="truncate">当前没有进行中的后台分身</span>
          </div>
        ) : null}

        {/* 历史归档折叠项（支持每页 50 条分页加载 + 真实总数统计） */}
        <WorkHistoryArchive
          label="查看历史子 Agent"
          items={archivedTasks}
          archivedCount={archivedCount}
          open={showArchived}
          onToggle={() => setShowArchived((prev) => !prev)}
          renderCard={(task) => renderSubagentCard(task, true)}
          hasMore={Boolean(meta?.nextCursor)}
          loadingMore={Boolean(meta?.loadingMore)}
          loadMoreError={meta?.loadMoreError ?? null}
          onLoadMore={handleLoadMore}
          testIdPrefix="subagent"
        />
      </div>
    </InspectorSection>
  );
};
