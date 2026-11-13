/**
 * 时间线上的一行（W-c 第三刀，`07-spec-web-batch2` §2 第 3 条）。
 *
 * 为什么单独一个组件：`ChatMessageList` 里这一大段 JSX 以前是 `shownEntries.map((entry, index) => {…})` 的
 * 内联函数体 —— 列表一重画（新消息、任务 SSE、审批、展开某一项），**每一行**都跟着重画，每行的 markdown
 * 也重新解析。抽成组件 + `React.memo` 之后，只有「这一行自己的输入变了」的那几行会重画（比较函数是导出的
 * {@link chatEntryRowPropsEqual}，根测试直接跑，不需要 Profiler）。
 *
 * 三条纪律（别为了省事破坏它们，否则 memo 就白做）：
 *
 * 1. **行身份 = `entry.id` + `entry.seq`**（{@link chatEntryRowKey}）。identity 变了（快照重解析、决定卡补丁）
 *    就重画，不猜内容；没变就交给逐项比较。
 * 2. **props 里不放不稳定的回调**。要按行绑定的数据（工单 id、这一行的 key、进度 id）由行自己从 `entry` /
 *    `workCard` 里取，回调本体由父组件用 `useCallback` 固定（`onToggleReport` / `onContinueWork` /
 *    `onAnswerDecision` 等）。行内**自己**给子组件的内联箭头不在此列 —— 那些子组件不是 memo 边界。
 * 3. **派生计算不放渲染路径**。这一行画成什么（工作卡 / 折进上一张卡 / 时间戳）由 {@link buildChatEntryRows}
 *    这个纯函数一起算好，父组件的 map 里只剩拼 props。
 *
 * 显示规则一行都没改：每个分支的判定、文案、class 都是从 `ChatMessageList` 原样搬过来的。
 */
import React, { Suspense, useState } from 'react';
import type {
  BoardTask,
  BotConfig,
  ScheduledTask,
  ThreadAttachment,
  ThreadEntry,
} from '../../types';
import type { DecisionAnswerInput } from '../../lib/decisionAnswer';
import { toDecisionView } from '../../lib/workDecision';
import type { WorkCardLayout, WorkCardView } from '../../lib/workCard';
import type { ScheduledReportStack, ScheduledReportStacks } from '../../lib/scheduled-report-stack';
import {
  processGroupEqual,
  type ProcessGroupLayout,
  type ProcessGroupView,
} from '../../lib/processGroup';
import {
  collapsesIntoDispatchCard,
  isDispatchFailure,
  isDispatchToolEntry,
} from '../../lib/dispatchCollapse';
import {
  classifyBotMessage,
  SUBAGENT_DONE_LEAD,
  WORKER_ROUND_LEAD,
  workerRoundOutcomeLabel,
} from '../../lib/botMessageKind';
import { isLegacyTaskReport } from '../../lib/legacyTaskRef';
import { BotAvatarIcon } from '../../components/BotAvatarIcon';
import { BotHandoffBanner } from './BotHandoffBanner';
import { ProcessStepGroup } from './ProcessStepGroup';
import { ToolExecutionCard } from './ToolExecutionCard';
import { WorkCard } from '../board/WorkCard';

/**
 * 工作详情（R-06）：**懒加载**。它带弹窗、输入框和手势请求，不该进首屏包（`web/budget.json` 的
 * `initialJsGzipKb`）；`BotHandoffDialog` 走的是同一条路子（`ChatArea` 里 `lazy(() => import(...))`）。
 */
const WorkCardDetail = React.lazy(() =>
  import('../board/WorkCardDetail').then((mod) => ({ default: mod.WorkCardDetail })),
);
import { DecisionCard } from '../board/DecisionCard';
import { ScheduledReportCard } from '../board/ScheduledReportCard';
import { StatusBadge } from '../../ui/StatusBadge';
import { MessageRenderer } from './MessageRenderer';
import { AttachmentList } from './AttachmentList';
import { MessageCopyButton } from './MessageCopyButton';
import { Hint, clipHint } from '../../components/Tooltip';
import {
  AlertCircle,
  Bot,
  ChevronDown,
  ChevronRight,
  Maximize2,
  MessageSquareText,
  Send,
} from 'lucide-react';

// ───────────────────────────────────────────── 行模型（纯函数，父组件与测试共用）

/** 一行在时间线上的渲染形态：除了 `entry` 本身，其它都是**按位置**算出来的。 */
export interface ChatEntryRowModel {
  entry: ThreadEntry;
  /** React key：`entry.id`，没有 id 的旧数据退回下标。 */
  rowKey: string;
  /** 在 `shownEntries` 里的下标（旧数据的 key 兜底与时间戳回溯都按它）。 */
  index: number;
  /** 这一行画成的工作卡（`buildWorkCardLayout` 的锚点行才有）。 */
  workCard?: WorkCardView;
  /** 这一行画成的中间过程折叠组（`buildProcessGroupLayout` 的锚点行才有）。 */
  processGroup?: ProcessGroupView;
  /** 不画：已被工作卡覆盖，或者已经折进上一张定时汇报卡 / 过程组。 */
  hidden: boolean;
  /** 定时汇报叠（这一叠的头那一行才有）。 */
  reportStack?: ScheduledReportStack;
  /** 这条派单已经由**上一条**工具卡画了（只有没有 `taskId` 的旧数据会这样）。 */
  collapsedIntoPrev: boolean;
  /** 这一行显示的时间（`entry.ts` 为 0 时按时间线顺序回溯）。 */
  displayTs: number;
}

/** 行身份：`entry.id` + `entry.seq`（`types/index.ts` 的 `seq` 是排序键；两者一起才是「同一行」）。 */
export function chatEntryRowKey(entry: ThreadEntry, index: number): string {
  return entry.id ? `${entry.id}\u0000${entry.seq ?? ''}` : `idx-${index}`;
}

/** 旧数据没有时间（`ts <= 0`）：按时间线顺序先向前、再向后找最近一条有时间戳的。 */
export function resolveEntryDisplayTs(entries: readonly ThreadEntry[], index: number): number {
  const own = entries[index]?.ts ?? 0;
  if (own > 0) return own;
  for (let i = index - 1; i >= 0; i -= 1) {
    const prev = entries[i];
    if (prev?.ts && prev.ts > 0) return prev.ts;
  }
  for (let i = index + 1; i < entries.length; i += 1) {
    const next = entries[i];
    if (next?.ts && next.ts > 0) return next.ts;
  }
  return 0;
}

/**
 * 把「这一屏画哪些行、每行画成什么」一次算完。
 *
 * 纯函数：同样的输入（`entries` / `shownEntries` / 两份布局）给出同样的行模型，且**没变的 entry 还是同一个
 * 对象** —— 这是行 memo 能跳过重画的前提（测试里数「追加一条消息时几行会变」就是在数它）。
 */
export function buildChatEntryRows(params: {
  /** 原始 entries：派单折叠要看**上一条**（补丁只改内容、不增删，下标与 `shownEntries` 一一对应）。 */
  entries: readonly ThreadEntry[];
  /** 盖过决定补丁之后的 entries（`applyDecisionPatches`）。 */
  shownEntries: readonly ThreadEntry[];
  workCards: WorkCardLayout;
  reportStacks: ScheduledReportStacks;
  processGroups?: ProcessGroupLayout;
}): ChatEntryRowModel[] {
  const { entries, shownEntries, workCards, reportStacks, processGroups } = params;
  return shownEntries.map((entry, index) => {
    const isTaskDispatch = entry.role === 'note' || isDispatchToolEntry(entry);
    return {
      entry,
      rowKey: chatEntryRowKey(entry, index),
      index,
      workCard: workCards.anchors.get(index),
      processGroup: processGroups?.anchors.get(index),
      hidden:
        workCards.hidden.has(index) ||
        reportStacks.folded.has(index) ||
        Boolean(processGroups?.hidden.has(index)),
      reportStack: reportStacks.stacks.get(index),
      // 折叠判定只对「可能是那张重复卡」的行跑（正文不动，仍是要不要画的规则，不在这里改）。
      collapsedIntoPrev: isTaskDispatch && collapsesIntoDispatchCard(entry, entries[index - 1]),
      displayTs: entry.ts && entry.ts > 0 ? entry.ts : resolveEntryDisplayTs(entries, index),
    };
  });
}

// ───────────────────────────────────────────── 小工具（原样从 ChatMessageList 搬来）

const KNOWN_TASK_STATUSES: BoardTask['status'][] = [
  'queued',
  'running',
  'completed',
  'failed',
  'cancelled',
  'timeout',
];

/**
 * `work-progress` 的种类前缀（C1-d / D148）。没折进工作卡的进展用这一行展示，不弃数据。
 */
const PROGRESS_LABEL: Record<string, string> = {
  progress: '进展',
  result: '结论',
  blocked: '卡住了',
  plan_change: '换了做法',
  decision: '需要你决定',
};

const asTaskStatus = (value?: string): BoardTask['status'] =>
  KNOWN_TASK_STATUSES.includes(value as BoardTask['status'])
    ? (value as BoardTask['status'])
    : 'queued';

export function describeBotMessage(
  entry: ThreadEntry,
  activeBotId?: string | null,
  getBot?: (id?: string) => BotConfig | undefined,
) {
  const isOutgoing = Boolean(activeBotId && entry.from === activeBotId);
  const peerId = isOutgoing ? entry.to : entry.from;
  const kind = classifyBotMessage(entry);
  const peerBot = getBot ? getBot(peerId) : undefined;
  const peerName = peerBot?.name ?? peerId ?? '';

  // A background-round wake-up is **self-addressed** (from = to = the executor) and it is not a message anyone sent:
  // the platform is telling the bot that its own round ended. 「已发消息给 <自己>」 read as if someone had actively
  // written to it, and named the same bot on both ends (D123). No peer, and the tail carries the round outcome.
  if (kind === 'worker-round' || kind === 'subagent-done') {
    const outcome = workerRoundOutcomeLabel(entry.roundStatus);
    return {
      kind,
      isOutgoing: false,
      peerBot: undefined,
      peerName: '',
      lead: kind === 'subagent-done' ? SUBAGENT_DONE_LEAD : WORKER_ROUND_LEAD,
      tail: outcome ? ` · ${outcome}` : '',
    };
  }

  if (kind === 'task-reply') {
    return {
      kind,
      isOutgoing,
      peerBot,
      peerName,
      lead: isOutgoing ? '已向' : '收到来自',
      tail: isOutgoing ? '交付任务成果' : '的任务回执',
    };
  }

  return {
    kind,
    isOutgoing,
    peerBot,
    peerName,
    lead: isOutgoing ? '已发消息给' : '收到来自',
    tail: isOutgoing ? '' : '的消息',
  };
}

/**
 * 校验消息条目是否应当在外层渲染消息行。
 * 若无文本、无可见思考、无附件、无错误，则直接返回 false，彻底避免外层孤立渲染头像与时间戳。
 *
 * 判空只看拿到的文本（视图层已经洗过，W-w）—— 不再自己剥一遍前缀。前缀 / 附件引导语 / 旧版本追加的
 * 「图片：xxx」行归 `src/runtime/live-view.ts` 的 `cleanUserMessageText`（入口在 `:755`）：它是**唯一**
 * 一份展示侧的上下文裁切，前端在 W-w 里把自己那份删了（两份实现会漂，多剥一层会把真正文吃掉）。
 */
export function shouldRenderChatEntry(
  entry: ThreadEntry,
  options: { showThinking?: boolean } = {},
): boolean {
  const isUser = entry.role === 'user';
  const isAssistantError = !isUser && Boolean(entry.error);
  // 只有空白的正文不算正文（D220）：定时叫醒后主对话什么都没说时，不能留下一个空气泡。用户自己发的空白照旧。
  const displayText = isUser ? entry.text ?? '' : (entry.text ?? '').trim();
  const hasThinking = !isUser && Boolean(options.showThinking && entry.thinking);
  const hasAttachments = Boolean(entry.attachments && entry.attachments.length > 0);
  const hasError = isAssistantError;

  return Boolean(displayText || hasThinking || hasAttachments || hasError);
}

/** 时间线的时钟：60 秒内「刚刚」，当天「今天 HH:mm」，更早「M月D日 HH:mm」。 */
export function formatEntryTimestamp(ts: number): string {
  if (!ts || ts <= 0) return '';
  const date = new Date(ts);
  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  // 只有真正 60 秒以内发出的消息才显示「刚刚」
  if (diffMs >= 0 && diffMs < 60_000) return '刚刚';
  const isToday =
    date.getDate() === now.getDate() &&
    date.getMonth() === now.getMonth() &&
    date.getFullYear() === now.getFullYear();

  const hours = date.getHours().toString().padStart(2, '0');
  const minutes = date.getMinutes().toString().padStart(2, '0');

  return isToday ? `今天 ${hours}:${minutes}` : `${date.getMonth() + 1}月${date.getDate()}日 ${hours}:${minutes}`;
}

/** 按 id 找 Bot（`allBots` 是十个量级的数组，不为一行建一张 Map）。 */
function findBot(allBots: readonly BotConfig[], id?: string): BotConfig | undefined {
  if (!id) return undefined;
  return allBots.find((bot) => bot.id === id);
}

/** 派单横幅指向谁：看板行优先，其次结构化字段 `to` / `from`。 */
function resolveHandoffTarget(
  entry: ThreadEntry,
  task: BoardTask | undefined,
  allBots: readonly BotConfig[],
): BotConfig | undefined {
  for (const id of [task?.toBotId, entry.to, entry.from]) {
    const bot = findBot(allBots, id);
    if (bot) return bot;
  }
  return undefined;
}

// ───────────────────────────────────────────── 组件

export interface ChatEntryRowProps {
  entry: ThreadEntry;
  /** {@link chatEntryRowKey} 的结果：React key、展开态、折叠判定的键。 */
  rowKey: string;
  /** 这一行画成的工作卡（锚点行）。 */
  workCard?: WorkCardView;
  /** 这一行画成的中间过程折叠组（锚点行）。 */
  processGroup?: ProcessGroupView;
  /** 不画：被工作卡覆盖 / 折进上一张定时汇报卡 / 过程组。 */
  hidden?: boolean;
  /** 定时汇报叠（头那一行）。 */
  reportStack?: ScheduledReportStack;
  /** 派单已折进上一条（旧数据）。 */
  collapsedIntoPrev?: boolean;
  /** 这一行显示的时间（父组件按 {@link resolveEntryDisplayTs} 算好）。 */
  displayTs?: number;
  /** 看板上这一行的工单（`entry.taskId` 对上的那条，或旧数据从表头认出来的）。 */
  task?: BoardTask;
  /** 定时任务行对应的计划（只用它的时区）。 */
  schedule?: ScheduledTask;

  activeBot: BotConfig | null;
  allBots: BotConfig[];
  showThinking?: boolean;
  showTools?: boolean;

  /** 工作卡展开态（受控）。 */
  workCardExpanded?: boolean;
  /** 报告块 / 定时汇报卡展开态（受控）。 */
  reportExpanded?: boolean;
  /** 「继续」在飞 / 失败（D146）。 */
  continuePending?: boolean;
  continueError?: string;
  /** 「停止这一条」在飞 / 失败（R-12）。 */
  stopPending?: boolean;
  stopError?: string;
  /** 决定卡的在飞态与结果话（`progressId → …`）。 */
  decisionPending?: Record<string, boolean>;
  decisionNotices?: Record<string, string>;

  // 全部由父组件 `useCallback` 固定：身份变了整表重画，memo 就白做。
  onSelectBot: (botId: string) => void;
  onSelectTask?: (task: BoardTask) => void;
  onOpenHandoff?: (entry: ThreadEntry, targetBot?: BotConfig) => void;
  onOpenRunsDialog?: (scheduleId: string, runId?: string | null) => void;
  onOpenLightbox?: (options: { entryId?: string; images?: ThreadAttachment[]; index: number }) => void;
  onOpenBotMessage?: (entry: ThreadEntry) => void;
  onOpenCompaction?: (entry: ThreadEntry) => void;
  onToggleReport: (rowKey: string) => void;
  onToggleWorkCard: (taskId: string) => void;
  onContinueWork: (taskId: string) => void;
  /** 工作卡上的「停止这一条」（R-12）：只停这一项。不给就不画按钮。 */
  onStopWork?: (taskId: string) => void;
  onAnswerDecision: (workId: string, progressId: string, answer: DecisionAnswerInput) => void;
}

/**
 * 一行的 memo 比较（W-c 第三刀，替代「整张时间线跟着父组件重画」）。
 *
 * 顺序是先**行身份**、再**内容身份**、最后逐项比较：
 *
 * 1. `entry.id` / `entry.seq` 对不上 = 换了一行（删除、重排让下标搬家）→ 必须重画；
 * 2. `entry` 对象换了就重画：快照重解析、决定卡补丁（`applyDecisionPatches`）都会给出新对象，字段可能变，
 *    不拿 id + seq 猜内容没变（猜错的代价是用户的回答不落显示）；
 * 3. 其余 props 逐项比。`allBots` 比**内容**（轮询会给出内容相同的新数组），其余按引用 / 原始值。
 *
 * 对比项里没有 `onSelectBot` 以外的回调省略：回调都由父组件固定，比引用就够了。行内给子组件的箭头
 * （`onToggle` / `onOpenDetail`）是行自己造的，不进比较。
 */
export function chatEntryRowPropsEqual(prev: ChatEntryRowProps, next: ChatEntryRowProps): boolean {
  if (prev.entry.id !== next.entry.id || prev.entry.seq !== next.entry.seq) return false;
  if (prev.entry !== next.entry) return false;
  return (
    prev.rowKey === next.rowKey &&
    prev.workCard === next.workCard &&
    processGroupEqual(prev.processGroup, next.processGroup) &&
    prev.hidden === next.hidden &&
    prev.reportStack === next.reportStack &&
    prev.collapsedIntoPrev === next.collapsedIntoPrev &&
    prev.displayTs === next.displayTs &&
    prev.task === next.task &&
    prev.schedule === next.schedule &&
    prev.activeBot === next.activeBot &&
    prev.showThinking === next.showThinking &&
    prev.showTools === next.showTools &&
    prev.workCardExpanded === next.workCardExpanded &&
    prev.reportExpanded === next.reportExpanded &&
    prev.continuePending === next.continuePending &&
    prev.continueError === next.continueError &&
    prev.stopPending === next.stopPending &&
    prev.stopError === next.stopError &&
    prev.decisionPending === next.decisionPending &&
    prev.decisionNotices === next.decisionNotices &&
    prev.onSelectBot === next.onSelectBot &&
    prev.onSelectTask === next.onSelectTask &&
    prev.onOpenHandoff === next.onOpenHandoff &&
    prev.onOpenRunsDialog === next.onOpenRunsDialog &&
    prev.onOpenLightbox === next.onOpenLightbox &&
    prev.onOpenBotMessage === next.onOpenBotMessage &&
    prev.onOpenCompaction === next.onOpenCompaction &&
    prev.onToggleReport === next.onToggleReport &&
    prev.onToggleWorkCard === next.onToggleWorkCard &&
    prev.onContinueWork === next.onContinueWork &&
    prev.onStopWork === next.onStopWork &&
    prev.onAnswerDecision === next.onAnswerDecision &&
    botsContentKey(prev.allBots) === botsContentKey(next.allBots)
  );
}

/** `allBots` 的内容指纹（与 `components/MessageRenderer` 的 `botsSignature` 同一口径）。 */
function botsContentKey(allBots: readonly BotConfig[] | undefined): string {
  if (!allBots?.length) return '';
  return allBots.map((bot) => `${bot.id}\u0000${bot.name}`).join('\u0001');
}

const botById = (allBots: readonly BotConfig[], id?: string): BotConfig | undefined => findBot(allBots, id);

/**
 * 工作卡的「打开详情」：有看板行就开真工单；分身开它的记录；都没有时给弹窗一个 BoardTask 形状的占位
 * （和旧 task-card 分支一样：只用来显示，不是数据源）。
 */
function openWorkDetail(params: {
  card: WorkCardView;
  entry: ThreadEntry;
  task?: BoardTask;
  activeBot: BotConfig | null;
  allBots: readonly BotConfig[];
  onSelectTask?: (task: BoardTask) => void;
  onOpenHandoff?: (entry: ThreadEntry, targetBot?: BotConfig) => void;
}): void {
  const { card, entry, task, activeBot, allBots, onSelectTask, onOpenHandoff } = params;
  if (task) {
    onSelectTask?.(task);
    return;
  }
  const peerBot = card.peerBotId ? findBot(allBots, card.peerBotId) : undefined;
  if (card.direction === 'subagent') {
    onOpenHandoff?.(entry, peerBot);
    return;
  }
  const activeBotId = activeBot?.id ?? '';
  // 合成行只为了打开详情（这一项活在时间线上，看板里没有行）。状态**可能未知**：如实留空，别编一个——
  // 详情面板 / 弹窗会按 id 自己取（D189）。
  onSelectTask?.({
    id: card.taskId,
    title: card.title,
    spec: '',
    priority: 'normal',
    status: card.status as BoardTask['status'],
    fromBotId: card.direction === 'inbound' ? card.peerBotId ?? '' : activeBotId,
    fromConversationId: entry.conversationId,
    toBotId: card.direction === 'inbound' ? activeBotId : card.peerBotId ?? '',
    conversationId: null,
    runtimeTaskId: null,
    depth: 0,
    progress: '',
    result: '',
    error: '',
    createdAt: entry.ts || Date.now(),
    updatedAt: entry.ts || Date.now(),
    completedAt: null,
  });
}

export const ChatEntryRow = React.memo(function ChatEntryRow({
  entry,
  rowKey,
  workCard,
  processGroup,
  hidden = false,
  reportStack,
  collapsedIntoPrev = false,
  displayTs = 0,
  task,
  schedule,
  activeBot,
  allBots,
  showThinking = true,
  showTools = false,
  workCardExpanded = false,
  reportExpanded = false,
  continuePending = false,
  continueError,
  stopPending = false,
  stopError,
  decisionPending,
  decisionNotices,
  onSelectBot,
  onSelectTask,
  onOpenHandoff,
  onOpenRunsDialog,
  onOpenLightbox,
  onOpenBotMessage,
  onOpenCompaction,
  onToggleReport,
  onToggleWorkCard,
  onContinueWork,
  onStopWork,
  onAnswerDecision,
}: ChatEntryRowProps) {
  // 详情的开关在行自己身上：卡片点开的是「这项工作」（R-06），与看板里那行控制台（`onOpenDetail`）不是同一个入口。
  const [detailOpen, setDetailOpen] = useState(false);
  if (workCard) {
    const cardPeerBot = workCard.peerBotId ? botById(allBots, workCard.peerBotId) : undefined;
    return (
      <>
        <WorkCard
          card={workCard}
          task={task}
          peerBot={cardPeerBot}
          allBots={allBots}
          onSelectBot={onSelectBot}
          expanded={workCardExpanded}
          onToggle={() => onToggleWorkCard(workCard.taskId)}
          onOpenDetail={() =>
            openWorkDetail({
              card: workCard,
              entry,
              task,
              activeBot,
              allBots,
              onSelectTask,
              onOpenHandoff,
            })
          }
          onOpenCard={() => setDetailOpen(true)}
          onInterject={() => setDetailOpen(true)}
          onContinue={() => onContinueWork(workCard.taskId)}
          continuePending={continuePending}
          continueError={continueError}
          onStop={onStopWork ? () => onStopWork(workCard.taskId) : undefined}
          stopPending={stopPending}
          stopError={stopError}
          showId={showTools}
          showThinking={showThinking}
          onAnswerDecision={(progressId, answer) => onAnswerDecision(workCard.taskId, progressId, answer)}
          decisionPending={decisionPending}
          decisionNotices={decisionNotices}
        />
      {detailOpen ? (
        <Suspense fallback={null}>
          <WorkCardDetail
            open
            onOpenChange={setDetailOpen}
            card={workCard}
            task={task}
            peerBot={cardPeerBot}
          />
        </Suspense>
      ) : null}
      </>
    );
  }

  if (hidden) return null;

  if (processGroup) {
    return <ProcessStepGroup group={processGroup} />;
  }

  if (entry.role === 'work-progress') {
    // 没折进卡里的进展 / 决定卡（主会话里的 `dm:<id>` 决定就是这样，没有工作卡可挂）。
    const decision = toDecisionView(entry);
    if (decision) {
      return (
        <DecisionCard
          decision={decision}
          onAnswer={(progressId, answer) =>
            onAnswerDecision(entry.workId ?? `dm:${entry.conversationId}`, progressId, answer)
          }
          pending={decisionPending?.[decision.progressId] ?? false}
          notice={decisionNotices?.[decision.progressId]}
          showId={showTools}
        />
      );
    }
    return (
      <div className="my-1.5 pl-10 flex justify-start max-w-full min-w-0" data-work-progress="">
        <p className="text-[11.5px] text-zinc-500 whitespace-pre-wrap break-words max-w-xl">
          <span className="text-zinc-400 mr-1">{PROGRESS_LABEL[entry.progressKind ?? 'progress'] ?? '进展'}</span>
          {entry.text}
        </p>
      </div>
    );
  }

  const isTool = entry.role === 'tool';
  const isNote = entry.role === 'note';
  const isTaskReport = isLegacyTaskReport(entry);
  const isDispatchTool = isDispatchToolEntry(entry);
  const isTaskDispatch = isNote || isDispatchTool;

  if (entry.role === 'bot-message') {
    const { kind, isOutgoing, peerBot, peerName, lead, tail } = describeBotMessage(
      entry,
      activeBot?.id,
      (id?: string) => findBot(allBots, id),
    );

    return (
      <div className="my-2 pl-10 flex justify-start max-w-full min-w-0">
        <div className="border border-zinc-200 bg-white shadow-2xs overflow-hidden max-w-xl max-w-full min-w-0 rounded-2xl">
          <Hint label={kind === 'worker-round' || kind === 'subagent-done' ? '查看这一轮的回执' : '查看消息全文'}>
            <button
              type="button"
              onClick={() => onOpenBotMessage?.(entry)}
              aria-haspopup="dialog"
              className="group w-full flex flex-wrap items-center gap-x-1.5 gap-y-1 px-3.5 py-1.5 text-xs text-zinc-500 hover:bg-zinc-50 transition-colors select-none cursor-pointer text-left"
            >
              {kind === 'worker-round' || kind === 'subagent-done' ? (
                // A system notice about the bot's own round: neither a send nor an incoming message.
                <Bot className="w-3 h-3 text-zinc-400 group-hover:text-zinc-600 transition-colors shrink-0" />
              ) : isOutgoing ? (
                <Send className="w-3 h-3 text-zinc-400 group-hover:text-zinc-600 transition-colors shrink-0" />
              ) : (
                <MessageSquareText className="w-3 h-3 text-zinc-400 group-hover:text-zinc-600 transition-colors shrink-0" />
              )}

              <span className="font-normal text-[11.5px] text-zinc-400 whitespace-nowrap">{lead}</span>

              {peerName && (
                <span className="inline-flex items-center gap-1 font-medium text-zinc-700 text-xs shrink-0 whitespace-nowrap">
                  <BotAvatarIcon
                    avatar={peerBot?.avatar}
                    name={peerName}
                    size="xs"
                  />
                  <span>{peerName}</span>
                </span>
              )}

              {tail && <span className="font-normal text-[11.5px] text-zinc-400 whitespace-nowrap">{tail}</span>}

              <span className="ml-1 text-[11px] text-zinc-400 group-hover:text-zinc-600 transition-colors whitespace-nowrap shrink-0">
                查看 →
              </span>
            </button>
          </Hint>
        </div>
      </div>
    );
  }

  if (entry.role === 'task-card') {
    const taskId = entry.taskId || task?.id;
    const inbound = entry.cardDirection === 'inbound';
    const peerId = inbound ? entry.from || task?.fromBotId : entry.to || task?.toBotId;
    const targetBot = botById(allBots, peerId);
    const targetName = targetBot?.name || peerId || '智能体';
    // 没有名字就叫它一项工作，不编「未命名任务」（D189）。
    const title = entry.title || entry.text || task?.title || '一项工作';
    const delivered = entry.phase === 'delivered';
    const lead = inbound
      ? delivered
        ? '已完成来自'
        : '正在处理来自'
      : '派发任务给';
    const badge = task?.status ?? asTaskStatus(entry.status);

    return (
      <div className="my-2 pl-10 flex justify-start max-w-full min-w-0">
        <div className="border border-zinc-200 bg-white shadow-2xs overflow-hidden max-w-xl max-w-full min-w-0 rounded-2xl w-full">
          <Hint label={taskId ? `查看协作任务 #${taskId}` : '查看协作任务详情'}>
            <button
              type="button"
              onClick={() => {
                if (task) {
                  onSelectTask?.(task);
                } else if (taskId) {
                  onSelectTask?.({
                    id: taskId,
                    title,
                    spec: '',
                    priority: 'normal',
                    status: asTaskStatus(entry.status),
                    fromBotId: entry.from || '',
                    fromConversationId: entry.conversationId,
                    toBotId: entry.to || targetBot?.id || '',
                    conversationId: null,
                    runtimeTaskId: null,
                    depth: 0,
                    progress: '',
                    result: '',
                    error: '',
                    createdAt: entry.ts || Date.now(),
                    updatedAt: entry.ts || Date.now(),
                    completedAt: null,
                  });
                } else {
                  onOpenHandoff?.(entry, targetBot);
                }
              }}
              className="w-full text-left p-3 hover:bg-zinc-50/70 transition-colors cursor-pointer"
            >
              <div className="flex items-center justify-between gap-2 mb-1.5">
                <div className="flex items-center gap-1.5 min-w-0">
                  <span className="text-[11px] font-medium text-zinc-400 flex-shrink-0">{lead}</span>
                  <span className="inline-flex items-center gap-1 text-xs font-semibold text-zinc-700 truncate">
                    <BotAvatarIcon avatar={targetBot?.avatar} name={targetName} size="xs" />
                    <span>{targetName}</span>
                  </span>
                </div>
                <StatusBadge status={badge} />
              </div>

              <div className="text-xs font-medium text-zinc-900 truncate mb-1">
                {title}
              </div>
              {entry.summary ? (
                <p className="text-[11px] text-zinc-500 line-clamp-2 mb-1">{entry.summary}</p>
              ) : null}

              <div className="flex items-center justify-between text-[11px] text-zinc-400">
                <span className="truncate">
                  {taskId ? `#${taskId}` : ''}
                </span>
                <span className="text-zinc-300 group-hover:text-zinc-500 transition-colors flex-shrink-0">
                  打开详情 →
                </span>
              </div>
            </button>
          </Hint>
        </div>
      </div>
    );
  }

  // 定时汇报卡（`app.scheduled-report`，S-a §2.1）。
  // 同一计划的连续几次汇报已经由 `stackScheduledReports` 收成一叠：这里只画头，被折进去的
  // 下标在行模型里就是 `hidden`。归并只影响渲染，不改 entries、不改未读（见 lib/scheduled-report-stack.ts）。
  if (entry.role === 'scheduled-report') {
    return (
      <ScheduledReportCard
        entry={entry}
        older={reportStack?.older ?? []}
        schedule={schedule}
        expanded={reportExpanded}
        onToggle={() => onToggleReport(rowKey)}
        onOpenRuns={onOpenRunsDialog}
        allBots={allBots}
        onSelectBot={onSelectBot}
        showThinking={showThinking}
      />
    );
  }

  if (entry.kind === 'app.compaction' || (entry.role === 'divider' && entry.kind === 'app.compaction')) {
    const firstLine = entry.text.split('\n').find((l) => l.trim().length > 0) || '上下文已自动压缩';
    const summaryPreview = clipHint(firstLine.replace(/^#+\s*/, ''), 80);

    return (
      <Hint label="查看压缩摘要">
        <button
          type="button"
          onClick={() => onOpenCompaction?.(entry)}
          className="group w-full flex items-center gap-3 py-2 my-2 select-none cursor-pointer rounded-lg hover:bg-zinc-50/80 transition-colors"
        >
          <div className="flex-1 h-px bg-zinc-200 group-hover:bg-zinc-300 transition-colors" />
          <span className="flex-shrink-0 text-center text-[11px] text-zinc-400 group-hover:text-zinc-600 transition-colors">
            上下文已压缩 · 查看摘要
          </span>
          <div className="flex-1 h-px bg-zinc-200 group-hover:bg-zinc-300 transition-colors" />
        </button>
      </Hint>
    );
  }

  if (entry.role === 'divider') {
    return null;
  }

  if (isTaskDispatch) {
    if (collapsedIntoPrev) {
      return null;
    }

    if (isDispatchTool && isDispatchFailure(entry, task)) {
      return (
        <div className="pl-10 flex justify-start">
          <ToolExecutionCard
            toolName={entry.toolName}
            text={entry.text}
            status="error"
          />
        </div>
      );
    }

    const targetBot = resolveHandoffTarget(entry, task, allBots);

    return (
      <div className="my-2">
        <BotHandoffBanner
          targetBot={targetBot || undefined}
          onClick={() => onOpenHandoff?.(entry, targetBot || undefined)}
        />
      </div>
    );
  }

  if (isTool) {
    if (!showTools) {
      return null;
    }
    return (
      <div className="pl-10 flex justify-start">
        <ToolExecutionCard
          toolName={entry.toolName}
          text={entry.text}
          status={entry.failed ? 'error' : 'success'}
        />
      </div>
    );
  }

  if (isTaskReport) {
    const titleLine = entry.text.split('\n')[0] || '后台协作任务已完成';

    return (
      <div className="my-1.5 pl-10 max-w-xl">
        <div className="border border-zinc-200 bg-white rounded-xl shadow-2xs overflow-hidden">
          <div
            onClick={() => onToggleReport(rowKey)}
            className="flex items-center justify-between p-2.5 bg-zinc-50/50 hover:bg-zinc-50 cursor-pointer select-none transition-colors"
          >
            <div className="flex items-center gap-2 overflow-hidden pr-2">
              {reportExpanded ? (
                <ChevronDown className="w-3.5 h-3.5 text-zinc-400 flex-shrink-0" />
              ) : (
                <ChevronRight className="w-3.5 h-3.5 text-zinc-400 flex-shrink-0" />
              )}
              <span className="text-xs font-semibold text-zinc-700 truncate">
                {titleLine}
              </span>
            </div>

            <div className="flex items-center gap-1.5 flex-shrink-0">
              {task && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onSelectTask?.(task);
                  }}
                  className="text-[11px] text-zinc-400 hover:text-zinc-600 flex items-center gap-1"
                >
                  <Maximize2 className="w-3 h-3" />
                  详情
                </button>
              )}
            </div>
          </div>

          {reportExpanded && (
            <div className="p-3 bg-white border-t border-zinc-100 text-zinc-700 text-xs max-h-60 overflow-y-auto">
              <MessageRenderer
                content={entry.text}
                allBots={allBots}
                onSelectBot={onSelectBot}
                showThinking={showThinking}
              />
            </div>
          )}
        </div>
      </div>
    );
  }

  if (!shouldRenderChatEntry(entry, { showThinking })) {
    return null;
  }

  const isUser = entry.role === 'user';

  return (
    <div className={`group flex items-start gap-3 ${isUser ? 'flex-row-reverse' : 'flex-row'}`}>
      <div className="mt-1 select-none">
        {isUser ? (
          <div className="w-8 h-8 rounded-full bg-zinc-900 text-white flex items-center justify-center font-bold text-xs shadow-2xs">
            U
          </div>
        ) : (
          <BotAvatarIcon
            avatar={activeBot?.avatar}
            name={activeBot?.name || 'Bot'}
            size="md"
          />
        )}
      </div>

      <div
        className={`flex-1 min-w-0 max-w-[92%] sm:max-w-[85%] space-y-1 ${
          isUser ? 'items-end' : 'items-start'
        }`}
      >
        <div
          className={`flex items-center gap-1.5 text-[11px] text-zinc-400 select-none ${
            isUser ? 'justify-end pr-1' : 'justify-start pl-1'
          }`}
        >
          <span className="font-semibold text-zinc-700">
            {isUser ? '你' : activeBot?.name || '智能体'}
          </span>
          <span className="text-[10px]">·</span>
          <span className="tabular-nums">
            {displayTs > 0 ? formatEntryTimestamp(displayTs) : '刚刚'}
          </span>
        </div>

        {entry.attachments && entry.attachments.length > 0 && (
          <AttachmentList
            attachments={entry.attachments}
            align={isUser ? 'end' : 'start'}
            entryId={entry.id}
            conversationId={entry.conversationId}
            deletable={entry.role === 'bot-file'}
            onOpenLightbox={onOpenLightbox}
            className="mb-1.5"
          />
        )}

        {(() => {
          const isAssistantError = !isUser && Boolean(entry.error);
          if (isAssistantError) {
            return (
              <div className="flex flex-col items-start w-full">
                <div className="min-w-0 max-w-full p-3.5 rounded-2xl bg-rose-50/90 border border-rose-200/80 text-rose-950 rounded-tl-xs shadow-2xs space-y-2">
                  <div className="flex items-center gap-2 text-xs font-semibold text-rose-800">
                    <AlertCircle className="w-4 h-4 text-rose-500 shrink-0" />
                    <span>模型调用失败</span>
                  </div>
                  <div className="text-xs text-rose-700/90 font-mono whitespace-pre-wrap break-words bg-rose-100/50 p-2.5 rounded-xl border border-rose-200/50">
                    {entry.error || entry.text || '模型响应异常，未返回有效输出'}
                  </div>
                </div>
                <div className="flex items-center pt-0.5 px-0.5 sm:opacity-0 sm:group-hover:opacity-100 transition-opacity justify-start">
                  <MessageCopyButton text={entry.error || entry.text} isBot={true} />
                </div>
              </div>
            );
          }

          const displayText = entry.text;
          // 只推理、正文为空（或只有 toolCall）的 assistant 条目也要出气泡：否则思考卡片没处渲染，
          // 这正是结构化 thinking 在 UI 里完全消失的原因。showThinking=false 时不为此破例。
          const hasThinking = !isUser && showThinking && Boolean(entry.thinking);
          if (!displayText && !hasThinking) return null;
          return (
            <div className={`flex flex-col ${isUser ? 'items-end' : 'items-start'}`}>
              <div
                className={`min-w-0 max-w-full p-4 rounded-2xl ${
                  isUser
                    ? 'bg-zinc-900 text-white rounded-tr-xs shadow-2xs whitespace-pre-wrap text-sm leading-relaxed break-words font-sans select-text selection:bg-blue-600/50 selection:text-white'
                    : 'bg-[#f4f4f6] text-zinc-900 rounded-tl-xs shadow-2xs'
                }`}
              >
                {isUser ? (
                  displayText
                ) : (
                  <MessageRenderer
                    content={entry.text}
                    thinking={entry.thinking}
                    allBots={allBots}
                    onSelectBot={onSelectBot}
                    showThinking={showThinking}
                  />
                )}
              </div>

              {displayText && (
                <div
                  className={`flex items-center pt-0.5 px-0.5 sm:opacity-0 sm:group-hover:opacity-100 transition-opacity ${
                    isUser ? 'justify-end' : 'justify-start'
                  }`}
                >
                  <MessageCopyButton text={displayText} isBot={!isUser} />
                </div>
              )}
            </div>
          );
        })()}
      </div>
    </div>
  );
}, chatEntryRowPropsEqual);
