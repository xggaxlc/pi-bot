import React, { useState, useEffect, useLayoutEffect, useRef, useCallback } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import {
  X,
  Loader2,
  CheckCircle2,
  AlertCircle,
  Clock,
  Square,
  Send,
  Target,
  ChevronDown,
  StopCircle,
} from 'lucide-react';
import { BotConfig, BoardTask, SubagentRun, ThreadEntry, TaskStatus } from '../../types';
import { BotAvatarIcon } from '../../components/BotAvatarIcon';
import { MessageRenderer } from './MessageRenderer';
import { AttachmentList } from './AttachmentList';
import { ToolExecutionCard } from './ToolExecutionCard';
import {
  describeMessageBody,
  describeSpecPanel,
  describeTraceKind,
  reconcileOptimistic,
  resolveExecutionTarget,
  selectExecutionView,
  type OptimisticInstruction,
} from '../../lib/taskExecutionView';
import { api } from '../../lib/api';
import { SPEC_COLLAPSED_MAX_PX, specToggleVisible } from '../../lib/specCollapse';

function isSubagentId(id: string | undefined): boolean {
  return Boolean(id && id.startsWith('sa'));
}

/** The dialog reads a board task. A subagent row is mapped onto that shape so the same console opens. */
function subagentAsTask(run: SubagentRun): BoardTask {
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

interface BotHandoffDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  task: BoardTask | null;
  fromBot: BotConfig | null;
  toBot: BotConfig | null;
  allBots: BotConfig[];
  /** 是否展示工具调用步骤。受全局/Bot 设置 ui.showTools 驱动。 */
  showTools?: boolean;
  /** 是否展示思考过程折叠卡片。受全局/Bot 设置 ui.showThinking 驱动。 */
  showThinking?: boolean;
  /** 切到某个 Bot 的对话（用于「查看工作过程」）；不传则链接不显示。 */
  onOpenBot?: (botId: string) => void;
}

/** 任务状态刷新间隔：只用来更新状态标签与执行条目。 */
const POLL_INTERVAL_MS = 1500;

/** 任务已经不会再变的状态，到了这些就停轮询。 */
const TERMINAL_STATUSES: TaskStatus[] = ['completed', 'failed', 'cancelled', 'timeout'];

const trimmed = (value?: string | null) => (value ?? '').trim();

/** 格式化时间戳 */
const formatTime = (ts?: number) => {
  if (!ts) return '';
  const date = new Date(ts);
  const now = new Date();
  const hours = date.getHours().toString().padStart(2, '0');
  const minutes = date.getMinutes().toString().padStart(2, '0');
  const sameDay =
    date.getDate() === now.getDate() &&
    date.getMonth() === now.getMonth() &&
    date.getFullYear() === now.getFullYear();
  return sameDay ? `今天 ${hours}:${minutes}` : `${date.getMonth() + 1}月${date.getDate()}日 ${hours}:${minutes}`;
};

/** 计算执行耗时 */
const formatDuration = (start?: number, end?: number | null) => {
  if (!start) return '';
  const finish = end || Date.now();
  const elapsedSec = Math.max(0, Math.floor((finish - start) / 1000));
  if (elapsedSec < 60) return `${elapsedSec}秒`;
  const minutes = Math.floor(elapsedSec / 60);
  const remainingSec = elapsedSec % 60;
  return `${minutes}分${remainingSec}秒`;
};

/**
 * 轨迹里的一条「阶段输出 / 反馈消息 / 投递文件」气泡（`describeTraceKind === 'message'` 那一条分支）。
 *
 * 抽成独立组件有两个理由：弹窗本体要 Radix Portal + 1.5s 轮询才渲染得出来（`test/web-lazy-modals.test.ts`），
 * 而气泡的**渲染条件**完全能脱离这些做静态断言；这条分支的 bug 也正是「两个条件各管一半」——
 * `hasThinking` 决定「要不要画气泡」，正文却只在 `hasText` 时才交给 `MessageRenderer`，于是「只有 thinking、
 * 正文为空」的回合（模型的 thinking block 落了库、正文为空）在 `ui.showThinking` 打开时画出一个有头像、
 * 有边框、里面空无一物的圆角气泡。现在只有一个判据 `describeMessageBody`（与 `isTraceEntry` 同源），
 * 有内容就一定交给渲染器；thinking-only 回合的渲染出口是渲染器自己的思考折叠卡片。
 */
export interface HandoffTraceMessageProps {
  entry: ThreadEntry;
  /** `ui.showThinking`：关掉时 thinking-only 回合整条不画（`isTraceEntry` 已经不把它放进轨迹）。 */
  showThinking?: boolean;
  executorBot?: BotConfig | null;
  executorName: string;
  allBots: BotConfig[];
  onOpenBot?: (botId: string) => void;
}

export const HandoffTraceMessage: React.FC<HandoffTraceMessageProps> = ({
  entry,
  showThinking = true,
  executorBot,
  executorName,
  allBots,
  onOpenBot,
}) => {
  const body = describeMessageBody(entry, { showThinking });
  const attachments = entry.attachments ?? [];
  const hasAttachments = attachments.length > 0;
  // 没正文、没附件、也没错误：不画气泡（空框就是这条 bug 的样子）。
  if (!body.renderer && !body.error && !hasAttachments) return null;

  return (
    <div className="space-y-1.5 min-w-0">
      <div className="flex items-center gap-2 select-none min-w-0">
        <BotAvatarIcon avatar={executorBot?.avatar} name={executorName} size="xs" />
        <span className="text-[11.5px] font-medium text-zinc-600 truncate">
          {entry.role === 'bot-file' ? '投递文件' : entry.role === 'assistant' ? '执行阶段产出' : '反馈消息'}
        </span>
        <span className="ml-auto text-[10px] text-zinc-400 shrink-0">{formatTime(entry.ts)}</span>
      </div>
      <div
        data-handoff-bubble={entry.role}
        className="rounded-2xl border border-zinc-200/80 bg-white p-3.5 shadow-2xs text-xs text-zinc-800 leading-relaxed min-w-0 break-words overflow-hidden space-y-2"
      >
        {hasAttachments && (
          <AttachmentList
            attachments={attachments}
            entryId={entry.id}
            conversationId={entry.conversationId}
            deletable={entry.role === 'bot-file'}
          />
        )}
        {body.error && (
          <div className="flex items-start gap-1.5 text-rose-700 min-w-0 break-words [overflow-wrap:anywhere]">
            <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
            <span className="min-w-0">{body.error}</span>
          </div>
        )}
        {body.renderer && (
          <MessageRenderer
            content={body.content}
            thinking={body.thinking}
            allBots={allBots}
            showThinking={showThinking}
            onSelectBot={onOpenBot}
          />
        )}
      </div>
    </div>
  );
};

/**
 * 历史辅助函数兼容保留（对外导出，保持旧引用稳健不破裂）
 */
export interface HandoffHeadline {
  mode: 'cross' | 'one' | 'record';
  title: string;
  origin: string | null;
  status: string;
}

export function describeHandoff(
  task: { status: BoardTask['status']; conversationId?: string | null },
  names: { from?: string | null; to?: string | null },
): HandoffHeadline {
  const from = trimmed(names.from);
  const to = trimmed(names.to);
  const status = task.status;
  const targetName = to || from || '任务执行';

  return {
    mode: 'record',
    title: `${targetName} · 任务执行`,
    origin: null,
    status:
      status === 'completed'
        ? '已完成'
        : status === 'running'
          ? '执行中'
          : status === 'queued'
            ? '排队中'
            : status === 'failed'
              ? '执行失败'
              : status === 'cancelled'
                ? '已中止'
                : status === 'timeout'
                  ? '执行超时'
                  : status,
  };
}

/** 状态徽标渲染组件 */
const StatusBadge: React.FC<{ status: TaskStatus }> = ({ status }) => {
  switch (status) {
    case 'running':
      return (
        <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-blue-50 text-blue-700 border border-blue-200/70 shadow-2xs">
          <span className="w-1.5 h-1.5 rounded-full bg-blue-500 animate-pulse" />
          <span>执行中</span>
        </span>
      );
    case 'queued':
      return (
        <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-amber-50 text-amber-700 border border-amber-200/70 shadow-2xs">
          <Clock className="w-3 h-3 text-amber-500" />
          <span>排队中</span>
        </span>
      );
    case 'completed':
      return (
        <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-emerald-50 text-emerald-700 border border-emerald-200/70 shadow-2xs">
          <CheckCircle2 className="w-3 h-3 text-emerald-600" />
          <span>已完成</span>
        </span>
      );
    case 'cancelled':
      return (
        <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-zinc-100 text-zinc-600 border border-zinc-200/80 shadow-2xs">
          <StopCircle className="w-3 h-3 text-zinc-400" />
          <span>已中止</span>
        </span>
      );
    case 'failed':
      return (
        <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-rose-50 text-rose-700 border border-rose-200/70 shadow-2xs">
          <AlertCircle className="w-3 h-3 text-rose-600" />
          <span>执行失败</span>
        </span>
      );
    case 'timeout':
      return (
        <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-amber-50 text-amber-700 border border-amber-200/70 shadow-2xs">
          <Clock className="w-3 h-3 text-amber-600" />
          <span>执行超时</span>
        </span>
      );
    default:
      return (
        <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-medium bg-zinc-100 text-zinc-600">
          {status}
        </span>
      );
  }
};

/**
 * 子 Agent 执行控制台：站在 **worker 视角** —— 只展示该执行 Bot 自己收到的首条指令（Spec）与其后的执行轨迹。
 * 上级 Bot 的原始工单（`task.spec`）不在此窗口出现，也不会被当作空态填充物。
 */
export const BotHandoffDialog: React.FC<BotHandoffDialogProps> = ({
  open,
  onOpenChange,
  task,
  fromBot,
  toBot,
  allBots,
  showTools = false,
  showThinking = true,
  onOpenBot,
}) => {
  const [entries, setEntries] = useState<ThreadEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [liveTask, setLiveTask] = useState<BoardTask | null>(null);

  // 追加控制输入状态
  const [instructionText, setInstructionText] = useState('');
  const [sending, setSending] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [localInstructions, setLocalInstructions] = useState<OptimisticInstruction[]>([]);
  const [specExpanded, setSpecExpanded] = useState(false);
  /**
   * Whether the collapsed Spec body actually hides something (`scrollHeight` > the clamped `clientHeight`).
   * `null` = not measured yet, see `specToggleVisible`.
   */
  const [specOverflows, setSpecOverflows] = useState<boolean | null>(null);
  const specBodyRef = useRef<HTMLDivElement | null>(null);

  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  // Measure the collapsed Spec body so the toggle only appears when it really reveals something (D124).
  //
  // The previous rule was `spec.length > 280` — a character count has nothing to do with rendered height, which is how
  // the user ended up with a toggle that only changed its own label. `line-clamp-6` was the other half of the bug: it
  // never applies to markdown (block content), so collapsed and expanded rendered at the same height.
  //
  // It lives **below the refs and above any early return**: `BotHandoffDialog` bails out with `return null` while no
  // task is selected, so a hook declared after that guard renders a different number of hooks between renders
  // (React #310, caught in the browser pass). `entries` is the dep that changes when the spec does — `view.spec` is
  // derived from it, and depending on the derived string here would mean referencing `view` before it exists.
  //
  // Measured only while collapsed: once expanded the body is unclamped, and re-measuring there would flip
  // `specOverflows` to false and make the「收起目标说明」button disappear mid-interaction.
  useLayoutEffect(() => {
    if (specExpanded) return;
    const element = specBodyRef.current;
    if (!element) return;
    const measure = () => setSpecOverflows(element.scrollHeight > element.clientHeight + 1);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [open, specExpanded, entries]);

  const current = liveTask ?? task;
  // 工单会话优先，否则执行方 dm。私有分身的会话写在 taskConversationId 上。`task.spec` 不读。
  const target = resolveExecutionTarget(current);
  const subagent = isSubagentId(current?.id);
  const executionConvId = target.conversationId;
  const isActive = current?.status === 'running' || current?.status === 'queued';

  // 解析从属单实体主体（执行主体）
  const executorBot =
    allBots.find((b) => b.id === current?.toBotId) ||
    toBot ||
    allBots.find((b) => b.id === current?.fromBotId) ||
    fromBot;
  const executorName = executorBot?.name || current?.toBotId || current?.fromBotId || '智能体';

  // 打开时重置或初始化状态
  useEffect(() => {
    if (!open) return;
    setEntries([]);
    setLiveTask(null);
    setInstructionText('');
    setActionError(null);
    setLocalInstructions([]);
    setSpecExpanded(false);
    setLoading(false);
  }, [open, task?.id]);

  // 拉取条目数据
  const fetchEntries = useCallback(async (convId: string, taskId: string) => {
    try {
      const res = await api<{ entries: ThreadEntry[] }>(
        `/api/threads/${encodeURIComponent(convId)}?taskId=${encodeURIComponent(taskId)}`,
      );
      if (res?.entries) {
        setEntries(res.entries);
        // 真实 entry 已到：撤掉对应的乐观卡片，别让同一条指示显示两遍。
        setLocalInstructions((prev) => reconcileOptimistic(prev, res.entries));
      }
    } catch {
      // 容错忽略
    }
  }, []);

  // 初始加载执行流数据
  useEffect(() => {
    if (!open || !task || !executionConvId) {
      setEntries([]);
      return;
    }
    let cancelled = false;
    setLoading(true);
    api<{ entries: ThreadEntry[] }>(
      `/api/threads/${encodeURIComponent(executionConvId)}?taskId=${encodeURIComponent(task.id)}`,
    )
      .then((res) => {
        if (!cancelled) setEntries(res?.entries ?? []);
      })
      .catch(() => {
        if (!cancelled) setEntries([]);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, task?.id, executionConvId]);

  // 轮询刷新任务状态与条目
  const status = current?.status;
  useEffect(() => {
    if (!open || !task || (status && TERMINAL_STATUSES.includes(status))) return;
    const fetchLatest = () => {
      const apply = (updated: BoardTask) => {
        setLiveTask(updated);
        const convId = resolveExecutionTarget(updated).conversationId;
        if (convId) void fetchEntries(convId, task.id);
      };
      if (isSubagentId(task.id)) {
        void api<SubagentRun>(`/api/subagents/${encodeURIComponent(task.id)}`)
          .then((run) => apply(subagentAsTask(run)))
          .catch(() => {});
        return;
      }
      void api<BoardTask>(`/api/tasks/${encodeURIComponent(task.id)}`)
        .then(apply)
        .catch(() => {});
    };
    void fetchLatest();
    const timer = setInterval(fetchLatest, POLL_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [open, task?.id, status, fetchEntries]);

  // 追加指示直接打进工单会话。私有分身不可寻址，这个入口对它们不开放。
  const handleSendInstruction = async () => {
    const text = instructionText.trim();
    if (!text || sending || !isActive || !current || isSubagentId(current.id)) return;
    setSending(true);
    setActionError(null);
    try {
      await api<{ ok: boolean; message: string }>(`/api/tasks/${encodeURIComponent(current.id)}/message`, {
        method: 'POST',
        body: { text, mode: 'steer' },
      });
      setInstructionText('');
      setLocalInstructions((prev) => [...prev, { id: `local-${Date.now()}`, text, ts: Date.now() }]);
      if (executionConvId) {
        await fetchEntries(executionConvId, current.id);
      }
      // 滚动到底部
      setTimeout(() => {
        if (scrollContainerRef.current) {
          scrollContainerRef.current.scrollTo({
            top: scrollContainerRef.current.scrollHeight,
            behavior: 'smooth',
          });
        }
      }, 100);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      setActionError(msg || '追加指示发送失败');
    } finally {
      setSending(false);
    }
  };

  // 立即中止任务
  const handleCancelTask = async () => {
    if (cancelling || !isActive || !current) return;
    setCancelling(true);
    setActionError(null);
    try {
      const path = isSubagentId(current.id)
        ? `/api/subagents/${encodeURIComponent(current.id)}/cancel`
        : `/api/tasks/${encodeURIComponent(current.id)}/cancel`;
      await api<{ ok: boolean; message: string }>(path, {
        method: 'POST',
        body: { reason: '操作者手动中止' },
      });
      setLiveTask((prev) => (prev ? { ...prev, status: 'cancelled' } : null));
      if (executionConvId) {
        await fetchEntries(executionConvId, current.id);
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      setActionError(msg || '中止任务失败');
    } finally {
      setCancelling(false);
    }
  };

  // 键盘快捷键响应：Enter 发送，Shift+Enter 换行
  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void handleSendInstruction();
    }
  };

  if (!task || !current) return null;

  // worker 视角切片：Spec = 实际收到的首条指令，轨迹从它之后开始（按位置排除，不做文本比较）。
  const view = selectExecutionView(entries, { showThinking, showTools });
  const specPanel = describeSpecPanel({ source: target.source, loading, spec: view.spec });

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 bg-black/45 backdrop-blur-xs z-50 animate-in fade-in transition-opacity" />
        <Dialog.Content
          aria-describedby={undefined}
          className="fixed top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[94vw] max-w-[720px] h-[88vh] h-[88dvh] max-h-[760px] bg-white rounded-3xl shadow-2xl z-50 flex flex-col overflow-hidden border border-zinc-200 outline-none animate-in zoom-in-95"
        >
          {/* 对话框标题（满足无障碍要求同时作为控制台 Header） */}
          <Dialog.Title className="sr-only">
            {`${executorName} · 任务执行`}
          </Dialog.Title>

          {/* 顶部 Header：清晰的从属单实体结构 [Avatar] Dev 2 · 任务执行 + 状态徽标，坚决无对冲头像与对传箭头 */}
          <div className="pt-4 pb-3.5 px-4 sm:px-6 flex items-center justify-between border-b border-zinc-100 select-none bg-white">
            <div className="flex items-center gap-3 min-w-0">
              <BotAvatarIcon avatar={executorBot?.avatar} name={executorName} size="md" />
              <div className="flex flex-col min-w-0">
                <div className="flex items-center gap-2 min-w-0">
                  <span className="font-bold text-sm text-zinc-900 truncate">
                    {executorName} · 任务执行
                  </span>
                  <StatusBadge status={current.status} />
                </div>
                <div className="text-[11px] text-zinc-400 truncate">
                  任务 #{current.id.slice(0, 12)}
                  {current.title ? ` · ${current.title}` : ''}
                </div>
              </div>
            </div>

            {/* 右上角标准 ✕ 关闭按钮 */}
            <Dialog.Close asChild>
              <button
                type="button"
                className="w-8 h-8 rounded-full flex items-center justify-center text-zinc-400 hover:text-zinc-700 hover:bg-zinc-100 transition-colors shrink-0 cursor-pointer"
                aria-label="关闭控制台"
              >
                <X className="w-4 h-4" />
              </button>
            </Dialog.Close>
          </div>

          {/* 工作流内容透视区：初始 Spec -> 思考过程 -> 工具折叠轨迹 -> 中途追加 -> 最终结论 */}
          <div
            ref={scrollContainerRef}
            className="flex-1 overflow-y-auto overflow-x-hidden min-w-0 px-3.5 sm:px-6 py-4 space-y-4 bg-zinc-50/40"
          >
            {/* 1. 初始执行目标卡片 (Spec) —— 内容就是该 worker 实际收到的首条指令；worker 没启动就只给空态，
                   绝不拿上级 Bot 的原始工单填充（那会把上一级需求搬到 worker 视角里） */}
            <div className="rounded-2xl border border-zinc-200/90 bg-white p-4 shadow-2xs space-y-2 min-w-0 break-words">
              <div className="flex items-center justify-between text-xs min-w-0">
                <div className="flex items-center gap-1.5 font-semibold text-zinc-700 min-w-0">
                  <Target className="w-4 h-4 text-emerald-600 shrink-0" />
                  <span className="truncate">执行目标 (Spec)</span>
                </div>
                {specPanel === 'spec' && (
                  <span className="text-[10.5px] text-zinc-400 shrink-0">{formatTime(current.createdAt)}</span>
                )}
              </div>

              {specPanel === 'spec' ? (
                <div className="space-y-1 min-w-0">
                  <div className="relative min-w-0">
                    <div
                      ref={specBodyRef}
                      className="text-xs text-zinc-700 leading-relaxed transition-all min-w-0 break-words overflow-hidden"
                      // A real height limit: `line-clamp` cannot clamp markdown's block content (D124).
                      style={specExpanded ? undefined : { maxHeight: SPEC_COLLAPSED_MAX_PX }}
                    >
                      <MessageRenderer content={view.spec} allBots={allBots} onSelectBot={onOpenBot} />
                    </div>
                    {/* 底部渐变：告诉读者“下面还有”，且不挡住点击（pointer-events-none） */}
                    {!specExpanded && specOverflows && (
                      <div
                        aria-hidden="true"
                        className="pointer-events-none absolute inset-x-0 bottom-0 h-10 bg-gradient-to-t from-white via-white/70 to-transparent rounded-b-xl"
                      />
                    )}
                  </div>
                  {specToggleVisible(specOverflows) && (
                    <button
                      type="button"
                      onClick={() => setSpecExpanded(!specExpanded)}
                      className="text-[11px] font-medium text-emerald-700 hover:text-emerald-800 hover:underline transition-colors cursor-pointer pt-0.5 inline-flex items-center gap-0.5"
                    >
                      <span>{specExpanded ? '收起目标说明' : '展开查看完整目标'}</span>
                      {specExpanded ? (
                        <ChevronDown className="w-3 h-3 rotate-180 transition-transform" />
                      ) : (
                        <ChevronDown className="w-3 h-3 transition-transform" />
                      )}
                    </button>
                  )}
                </div>
              ) : specPanel === 'waiting' ? (
                <div className="flex items-center gap-2 py-1 text-xs text-zinc-400 min-w-0">
                  <Clock className="w-3.5 h-3.5 shrink-0" />
                  <span className="min-w-0 break-words">等待执行启动</span>
                </div>
              ) : specPanel === 'loading' ? (
                <div className="flex items-center gap-2 py-1 text-xs text-zinc-400 min-w-0">
                  <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                  <span className="min-w-0 break-words">正在加载执行流轨迹…</span>
                </div>
              ) : (
                <div className="text-xs text-zinc-400 py-1">（本次执行未记录首条指令）</div>
              )}
            </div>

            {/* 2. 正在执行中等待接单状态卡片（worker 会话已存在、任务还在排队） */}
            {executionConvId && current.status === 'queued' && (
              <div className="rounded-xl border border-amber-200/70 bg-amber-50/50 p-3 flex items-center gap-2.5 text-xs text-amber-800 min-w-0 break-words">
                <Loader2 className="w-4 h-4 text-amber-600 animate-spin shrink-0" />
                <span className="min-w-0 break-words">等待开始执行调度…</span>
              </div>
            )}

            {/* 3. 执行轨迹流：工具调用轨迹、思考折叠、中间回复与中途追加 */}
            {view.trace.map((entry, index) => {
              const key = entry.id || `entry-${index}`;
              const traceKind = describeTraceKind(entry);

              // A. 工具调用步骤折叠轨迹
              if (traceKind === 'tool') {
                return (
                  <div key={key} className="space-y-1 min-w-0">
                    <ToolExecutionCard
                      toolName={entry.toolName}
                      text={entry.text}
                      status={entry.failed ? 'error' : 'success'}
                    />
                  </div>
                );
              }

              // B. 中途追加的指示历史（首条指令已在 Spec 卡片，这里只剩第 2 条及之后的 request / 用户纠偏）
              if (traceKind === 'addendum') {
                const addendumText = entry.text?.trim() ? entry.text : '';
                const addendumAttachments = entry.attachments ?? [];
                // 同族问题的另一半：`isTraceEntry` 也放「只有附件」的指示进来（用户只发一张图纠偏是合法的），
                // 卡片正文却只画 `entry.text` —— 图被吞掉，只剩一个空琥珀框。附件也在这里画出来。
                if (!addendumText && addendumAttachments.length === 0) return null;
                return (
                  <div
                    key={key}
                    className="rounded-xl border border-amber-200 bg-amber-50/70 p-3 text-xs text-amber-950 space-y-1 shadow-2xs min-w-0 break-words"
                  >
                    <div className="flex items-center justify-between font-semibold text-[11px] text-amber-800 select-none min-w-0">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <Send className="w-3 h-3 text-amber-600 shrink-0" />
                        <span className="truncate">中途追加 / 纠偏指示</span>
                      </div>
                      <span className="text-[10px] text-amber-600/80 font-normal shrink-0">
                        {formatTime(entry.ts)}
                      </span>
                    </div>
                    {addendumText ? (
                      <div className="whitespace-pre-wrap break-words min-w-0 leading-relaxed text-amber-900 pt-0.5">
                        {addendumText}
                      </div>
                    ) : null}
                    {addendumAttachments.length > 0 && (
                      <AttachmentList
                        attachments={addendumAttachments}
                        align="start"
                        entryId={entry.id}
                        conversationId={entry.conversationId}
                      />
                    )}
                  </div>
                );
              }

              // C. 阶段输出与深度思考 (Assistant)：正文与「要不要画气泡」是同一个判据，见组件注释。
              return (
                <HandoffTraceMessage
                  key={key}
                  entry={entry}
                  showThinking={showThinking}
                  executorBot={executorBot}
                  executorName={executorName}
                  allBots={allBots}
                  onOpenBot={onOpenBot}
                />
              );
            })}

            {/* 本地乐观展示已发送的追加指示 */}
            {localInstructions.map((item) => (
              <div
                key={item.id}
                className="rounded-xl border border-amber-200 bg-amber-50/70 p-3 text-xs text-amber-950 space-y-1 shadow-2xs animate-in fade-in min-w-0 break-words"
              >
                <div className="flex items-center justify-between font-semibold text-[11px] text-amber-800 select-none min-w-0">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <Send className="w-3 h-3 text-amber-600 shrink-0" />
                    <span className="truncate">中途追加指示 (已投递)</span>
                  </div>
                  <span className="text-[10px] text-amber-600/80 font-normal shrink-0">
                    {formatTime(item.ts)}
                  </span>
                </div>
                <div className="whitespace-pre-wrap break-words min-w-0 leading-relaxed text-amber-900 pt-0.5">
                  {item.text}
                </div>
              </div>
            ))}

            {/* 4. 实时执行中状态提示卡片 */}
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

            {/* 5. 最终执行结论卡片 */}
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
          </div>

          {/* 底部常驻控制与追加输入栏：包含立即中止按钮、追加指示输入框与发送按钮 */}
          <div className="border-t border-zinc-200/80 bg-white/95 backdrop-blur-xs p-3 sm:p-4 select-none">
            <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
              {/* 追加输入框：移动端排在上方独占整行，桌面端位于中间 flex-1 */}
              {subagent ? (
                <div className="order-1 sm:order-2 flex-1 relative min-w-0 w-full">
                  <p className="rounded-xl border border-zinc-200 bg-zinc-50 px-3.5 py-2.5 text-xs text-zinc-500">
                    私有分身不可追加指示。需要改方向就中止它，再开一个新的。
                  </p>
                </div>
              ) : (
              <div className="order-1 sm:order-2 flex-1 relative min-w-0 w-full">
                <textarea
                  ref={textareaRef}
                  rows={1}
                  disabled={!isActive || sending}
                  value={instructionText}
                  onChange={(e) => setInstructionText(e.target.value)}
                  onKeyDown={handleKeyDown}
                  placeholder={
                    isActive
                      ? '追加补充要求或纠偏指示 (Enter 发送, Shift+Enter 换行)…'
                      : '当前任务已完结，不可再追加指示'
                  }
                  className="w-full resize-none rounded-xl border border-zinc-200 bg-white px-3.5 py-2.5 text-xs text-zinc-800 placeholder-zinc-400 focus:border-zinc-400 focus:outline-none focus:ring-1 focus:ring-zinc-400 disabled:bg-zinc-50 disabled:text-zinc-400 transition-all max-h-24 overflow-y-auto"
                />
              </div>
              )}

              {/* 操作按钮区：移动端排在下方左右两端（justify-between），桌面端展平为单行（sm:contents） */}
              <div className="order-2 flex items-center justify-between gap-2 w-full sm:contents">
                {/* 立即中止按钮 */}
                {isActive ? (
                  <button
                    type="button"
                    disabled={cancelling}
                    onClick={() => void handleCancelTask()}
                    className="h-10 px-3.5 rounded-xl border border-rose-200/80 bg-rose-50 hover:bg-rose-100 text-rose-600 hover:text-rose-700 text-xs font-semibold flex items-center gap-1.5 transition-colors cursor-pointer shrink-0 disabled:opacity-50 sm:order-1"
                    title="立即中止当前工单或分身"
                  >
                    {cancelling ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Square className="w-3.5 h-3.5 fill-current" />
                    )}
                    <span>立即中止</span>
                  </button>
                ) : (
                  <div className="h-10 px-3 rounded-xl border border-zinc-200/70 bg-zinc-50 text-zinc-400 text-xs font-medium flex items-center gap-1.5 shrink-0 sm:order-1">
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    <span>任务已完结</span>
                  </div>
                )}

                {/* 发送追加按钮。分身不可寻址，不提供这个入口。 */}
                <button
                  type="button"
                  disabled={subagent || !isActive || sending || !instructionText.trim()}
                  onClick={() => void handleSendInstruction()}
                  className="h-10 px-4 rounded-xl bg-zinc-900 hover:bg-zinc-800 text-white text-xs font-semibold flex items-center gap-1.5 transition-colors cursor-pointer disabled:bg-zinc-200 disabled:text-zinc-400 disabled:cursor-not-allowed shrink-0 sm:order-3"
                >
                  {sending ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Send className="w-3.5 h-3.5" />
                  )}
                  <span>发送追加</span>
                </button>
              </div>
            </div>

            {actionError && (
              <p className="mt-1.5 text-[11px] text-rose-500 flex items-center gap-1">
                <AlertCircle className="w-3 h-3 shrink-0" />
                <span>{actionError}</span>
              </p>
            )}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
};

/** 别名导出，方便未来全站语义升级 */
export const SubagentConsoleDialog = BotHandoffDialog;
