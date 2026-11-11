import React, { useCallback, useEffect, useState, useMemo } from 'react';
import {
  Activity,
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  Clock,
  Cpu,
  ExternalLink,
  Sparkles,
} from 'lucide-react';
import type { BoardTask, BotConfig, SubagentRun } from '../../types';
import { api } from '../../lib/api';
import { pageVisible, pollIntervalMs } from '../../lib/pollSchedule';
import { setSubagentRuns } from '../../store/state';
import { useSlice } from '../../store/useStore';
import { BotAvatarIcon } from '../../components/BotAvatarIcon';
import { InspectorSection } from './InspectorSection';

/** The dialog already knows how to open a board task. A subagent is the same shape with its session id. */
function asBoardTask(run: SubagentRun): BoardTask {
  return {
    id: run.id,
    title: run.title,
    spec: run.spec,
    priority: 'normal',
    status: run.status,
    fromBotId: run.botId,
    fromConversationId: run.parentConversationId,
    toBotId: run.botId,
    conversationId: run.parentConversationId,
    taskConversationId: run.subagentConversationId ?? undefined,
    runtimeTaskId: run.runtimeTaskId,
    depth: 1,
    progress: run.progress,
    result: run.result,
    error: run.error,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    completedAt: run.completedAt,
    turns: run.turns,
    cost: run.cost,
  };
}

export interface SubagentsSectionProps {
  tasks: BoardTask[];
  allBots: BotConfig[];
  activeBot: BotConfig | null;
  onSelectTask: (task: BoardTask) => void;
  /** 当前会话正在生成回复（`liveState.running`）：这段时间最可能刚派出分身，用快档轮询（W-d）。 */
  botBusy?: boolean;
}

interface SubagentRunsPollerProps {
  botId: string;
  /** 有东西在动（分身运行/排队，或当前会话正在生成）→ 快档振铃；否则兜底档。 */
  active: boolean;
  onRuns: (runs: SubagentRun[]) => void;
}

/**
 * 只干一件事：轮询 `GET /api/subagents?botId=`，把结果交回父组件。不渲染任何东西。
 *
 * **它必须挂在 `InspectorSection` 的展开分支里**：区间收起时它就不存在，自然不轮询。把 effect 留在
 * `SubagentsSection` 身上是不够的 —— 那个组件由 `RightTaskPanel` 无条件挂载，区间收起后照样活，07-web-perf §1.5
 * 说的“收起时 0 次”其实只在整块检查器关掉时成立（区间本身收起时老代码依旧 4 秒一次，W-d 实测）。
 *
 * 轮询规则本身在 `lib/pollSchedule.ts`（纯函数 + 单测）：可见性守卫、只在展开时、闲置 60s / 忙时 15s。
 */
const SubagentRunsPoller: React.FC<SubagentRunsPollerProps> = ({ botId, active, onRuns }) => {
  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    function load() {
      // 页面在后台：一个请求都不发。切回前台由 `visibilitychange` 立刻补一次，不会留下空洞。
      if (!pageVisible(document.visibilityState)) return;
      void api<SubagentRun[]>(`/api/subagents?botId=${encodeURIComponent(botId)}`)
        .then((list) => {
          if (!cancelled) onRuns(Array.isArray(list) ? list : []);
        })
        .catch(() => {
          if (!cancelled) onRuns([]);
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
  }, [botId, active, onRuns]);

  return null;
};

/** 还没拉过（或这个 Bot 没有分身）：用同一个空数组，selector 才能保持引用稳定。 */
const EMPTY_RUNS: SubagentRun[] = [];

export const SubagentsSection: React.FC<SubagentsSectionProps> = ({
  tasks,
  allBots,
  activeBot,
  onSelectTask,
  botBusy = false,
}) => {
  const [showArchived, setShowArchived] = useState(false);

  const activeBotId = activeBot?.id ?? null;
  // 分身缓存已经抬进 store（W-f PR2，`07-spec-web-store.md` §2.1 `subagents.byBotId`）：按 Bot 分桶，
  // 切 Bot 天然不会把上一个 Bot 的分身算到这个头上；收起分区后停在最后一次快照上（「最后已知」而不是实时值），
  // 重新展开会立刻拉一次。
  const runs = useSlice(
    (state) => (activeBotId ? state.subagents.runsByBotId[activeBotId] : undefined) ?? EMPTY_RUNS,
  );
  // 回写入口。引用必须稳定：`SubagentRunsPoller` 把 `onRuns` 放在 effect 依赖里，每次渲染换一个就会重新拉一次。
  const handleRuns = useCallback(
    (list: SubagentRun[]) => {
      if (activeBotId) setSubagentRuns(activeBotId, list);
    },
    [activeBotId],
  );

  // 有东西在动吗：分身运行/排队中，或当前会话正在生成。决定用 15 秒还是 60 秒那一档（见 `lib/pollSchedule`）。
  const busy = botBusy || runs.some((run) => run.status === 'running' || run.status === 'queued');

  const subagentTasks = useMemo(() => runs.map(asBoardTask), [runs]);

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

    // 已完成：若展示进度，渲染浅绿卡片 + 已完成说明
    if (task.status === 'completed') {
      const completedMsg =
        (task.progress && task.progress !== '后台执行中' ? task.progress : '') || '已完成';
      return (
        <div className="text-[11px] text-emerald-700 line-clamp-2 bg-emerald-50/70 p-1.5 rounded-lg border border-emerald-200/60 font-mono flex items-start gap-1.5">
          <CheckCircle2 className="w-3 h-3 text-emerald-600 shrink-0 mt-0.5" />
          <span className="min-w-0 flex-1 break-words">{completedMsg}</span>
        </div>
      );
    }

    // 运行中：若有 progress，才渲染带有蓝色 Activity 心跳的执行中步骤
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
        <div className="text-[10.5px] text-zinc-400 italic bg-zinc-50/50 p-1.5 rounded border border-zinc-100">
          正在执行指令与工具调用…
        </div>
      );
    }

    // 排队中
    if (task.status === 'queued') {
      return (
        <div className="text-[11px] text-amber-700 line-clamp-2 bg-amber-50/60 p-1.5 rounded-lg border border-amber-200/60 font-mono flex items-start gap-1.5">
          <Clock className="w-3 h-3 text-amber-500 shrink-0 mt-0.5" />
          <span className="min-w-0 flex-1 break-words">{task.progress || '排队等待执行…'}</span>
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

  const renderSubagentCard = (task: BoardTask, isArchive = false) => {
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
        {/* 顶部标题与运行状态 */}
        <div className="flex items-start justify-between gap-1.5">
          <h5 className="text-xs font-medium text-zinc-900 leading-snug line-clamp-2 group-hover:text-emerald-700 transition-colors">
            {task.title}
          </h5>
          <div className="shrink-0">{getStatusBadge(task.status)}</div>
        </div>

        {/* 属性胶囊与宿主 Bot */}
        <div className="flex items-center gap-1.5 text-[10.5px] text-zinc-500">
          <span className="px-1.5 py-0.5 rounded-md text-[9.5px] font-medium bg-emerald-50 text-emerald-700 border border-emerald-200/70 inline-flex items-center gap-1 whitespace-nowrap shrink-0">
            <Cpu className="w-2.5 h-2.5 shrink-0" />
            私有分身
          </span>

          <div className="flex items-center gap-1 font-medium text-zinc-700 truncate max-w-[110px]">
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
            查看执行过程 <ExternalLink className="w-2.5 h-2.5 shrink-0" />
          </span>
        </div>
      </div>
    );
  };

  return (
    <InspectorSection
      id="subagents"
      icon={Cpu}
      title="后台子 Agent (Subagents)"
      subtitle={`${activeBot ? activeBot.name + ' 的' : ''}私有分身`}
      badge={
        activeTasks.length > 0 ? (
          <span className="px-1.5 py-0.5 rounded-full text-[9.5px] font-medium bg-emerald-100 text-emerald-800 border border-emerald-200 whitespace-nowrap shrink-0">
            {activeTasks.length} 运行中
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
        {/* 只有展开时才会被渲染 —— 收起即停止轮询（见 `SubagentRunsPoller`）。 */}
        {activeBotId && <SubagentRunsPoller botId={activeBotId} active={busy} onRuns={handleRuns} />}
        {/* 活跃中的子 Agent 列表 */}
        {activeTasks.length > 0 ? (
          <div className="space-y-2">
            {activeTasks.map((task) => renderSubagentCard(task, false))}
          </div>
        ) : (
          <div className="py-4 px-2 flex flex-col items-center justify-center text-center rounded-xl bg-zinc-50/50 border border-dashed border-zinc-200/70">
            <Sparkles className="w-5 h-5 text-zinc-300 mb-1" />
            <p className="text-xs text-zinc-500 font-medium">当前无运行中的私有分身</p>
            <p className="text-[10.5px] text-zinc-400 mt-0.5 max-w-[210px]">
              用 spawn_subagent 把耗时或可并行的工作转到后台后，分身会在这里追踪。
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
                查看历史子 Agent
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
                {archivedTasks.map((task) => renderSubagentCard(task, true))}
              </div>
            )}
          </div>
        )}
      </div>
    </InspectorSection>
  );
};
