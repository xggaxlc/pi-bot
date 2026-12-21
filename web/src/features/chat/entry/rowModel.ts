import type {
  BoardTask,
  BotConfig,
  ExtCardView,
  ExtensionView,
  ScheduledTask,
  SubagentRun,
  ThreadAttachment,
  ThreadEntry,
} from '../../../types';
import type { DecisionAnswerInput } from '../../../lib/decisionAnswer';
import { buildWorkCardLayout, getProgressLabel, isSubagentWorkId, PROGRESS_LABEL, workGroupKey, type WorkCardLayout, type WorkCardView } from '../../../lib/workCard';
import {
  stackScheduledReports,
  type ScheduledReportStack,
  type ScheduledReportStacks,
} from '../../../lib/scheduled-report-stack';
import {
  alignSendFileEntries,
  appendTrailingThinkingToGroup,
  buildProcessGroupLayout,
  isStandaloneProcessEntry,
  type ProcessGroupItem,
  type ProcessGroupLayout,
  type ProcessGroupView,
} from '../../../lib/processGroup';
import { entryHasThinking } from '../../../lib/entryThinking';
import { collapsesIntoDispatchCard, isDispatchToolEntry } from '../../../lib/dispatchCollapse';
import {
  classifyBotMessage,
  getPlatformNoticeLead,
  getSubagentDoneLead,
  getWorkerRoundLead,
  workBatchCount,
  workBatchLead,
  workerRoundOutcomeLabel,
} from '../../../lib/botMessageKind';
import { formatShortDateTime, t as translate } from '../../../lib/i18n';
import { isExternalMcpSourceId } from '../../../lib/externalSource';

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
  /** 这一行是本轮助手输出的首个可见块（如过程组），需要由它承载 Bot 头像与名字。 */
  showTurnHeader?: boolean;
  /** 本轮前面已经有过带头像的块，隐藏重复的 Bot 头像与名字。 */
  hideBubbleHeader?: boolean;
  /** 这一行的思考正文已经折叠进上一条过程组里，气泡内不再重复画「已完成深度思考」。 */
  thinkingFolded?: boolean;
}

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
  /** 本轮前面已经有过带头像的块，隐藏重复的 Bot 头像与名字。 */
  hideBubbleHeader?: boolean;
  /** 这一行的思考正文已折进上一条过程组，气泡内不再重复画。 */
  thinkingFolded?: boolean;
  /** 本行过程组是本轮助手输出的首个可见块，由它承载 Bot 头像与名字。 */
  showTurnHeader?: boolean;
  /** 当前流式回合仍在进行中（紧随此过程组之后）。 */
  turnStreaming?: boolean;
  /** 这一行显示的时间（父组件按 {@link resolveEntryDisplayTs} 算好）。 */
  displayTs?: number;
  /** 看板上这一行的工单（`entry.taskId` 对上的那条，或旧数据从表头认出来的）。 */
  task?: BoardTask;
  /** 私有分身运行行（`workCard.direction === 'subagent'` 时按 `workCard.taskId` 匹配）。 */
  subagentRun?: SubagentRun;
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
  /** 分身卡片的详情：按 runId 取真实 subagent run（与检查器「历史子 Agent」同一数据源）。 */
  onOpenSubagent?: (runId: string, entry: ThreadEntry) => void;
  onOpenRunsDialog?: (scheduleId: string, runId?: string | null) => void;
  onOpenLightbox?: (options: { entryId?: string; images?: ThreadAttachment[]; index: number }) => void;
  onOpenBotMessage?: (entry: ThreadEntry) => void;
  onReply?: (entry: ThreadEntry) => void;
  onLocateReply?: (entryId: string) => void;
  onOpenCompaction?: (entry: ThreadEntry) => void;
  onToggleReport: (rowKey: string) => void;
  onToggleWorkCard: (taskId: string) => void;
  onContinueWork: (taskId: string) => void;
  /** 工作卡上的「停止这一条」（R-12）：只停这一项。不给就不画按钮。 */
  onStopWork?: (taskId: string) => void;
  onAnswerDecision: (workId: string, progressId: string, answer: DecisionAnswerInput) => void;
  extensions?: readonly ExtensionView[];
  onExtCardUpdated?: (card: ExtCardView) => void;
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
  /** 是否显示思考过程；开启时将紧跟在过程组后的末轮思考也收进上一组，避免额外多出一条「已完成深度思考」。 */
  showThinking?: boolean;
}): ChatEntryRowModel[] {
  const { entries, shownEntries, workCards, reportStacks, processGroups, showThinking = true } = params;
  const built: ChatEntryRowModel[] = shownEntries.map((entry, index) => {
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
        Boolean(processGroups?.hidden.has(index)) ||
        (entry.role === 'process-summary' && !processGroups?.anchors.has(index)),
      reportStack: reportStacks.stacks.get(index),
      // 折叠判定只对「可能是那张重复卡」的行跑（正文不动，仍是要不要画的规则，不在这里改）。
      collapsedIntoPrev: isTaskDispatch && collapsesIntoDispatchCard(entry, entries[index - 1]),
      displayTs: entry.ts && entry.ts > 0 ? entry.ts : resolveEntryDisplayTs(entries, index),
    };
  });

  let inAssistantTurn = false;
  let prevProcessRow: ChatEntryRowModel | null = null;
  for (const row of built) {
    if (row.workCard) {
      inAssistantTurn = false;
      prevProcessRow = null;
      continue;
    }
    if (row.hidden) continue;
    if (row.processGroup) {
      if (!inAssistantTurn) {
        row.showTurnHeader = true;
        inAssistantTurn = true;
      }
      prevProcessRow = row;
      continue;
    }
    const role = row.entry.role;
    if (role === 'assistant' || role === 'bot-file') {
      if (role === 'assistant' && !shouldRenderChatEntry(row.entry, { showThinking })) {
        continue;
      }
      if (inAssistantTurn) {
        row.hideBubbleHeader = true;
      } else {
        inAssistantTurn = true;
      }
      if (
        prevProcessRow?.processGroup &&
        showThinking &&
        role === 'assistant' &&
        entryHasThinking(row.entry) &&
        !row.entry.error
      ) {
        const trailingDurationMs =
          typeof row.entry.telemetry?.thinkingDurationMs === 'number' &&
          Number.isFinite(row.entry.telemetry.thinkingDurationMs) &&
          row.entry.telemetry.thinkingDurationMs >= 0
            ? row.entry.telemetry.thinkingDurationMs
            : undefined;
        const trailingStartedAt =
          trailingDurationMs !== undefined &&
          typeof row.entry.startedAt === 'number' &&
          Number.isFinite(row.entry.startedAt) &&
          row.entry.startedAt > 0
            ? row.entry.startedAt
            : undefined;
        const trailingItem: ProcessGroupItem = {
          key: `${row.rowKey}-trailing-thinking`,
          kind: 'thinking',
          text: (row.entry.thinking ?? '').trim(),
          entryId: row.entry.id,
          ...(typeof row.entry.seq === 'number' && Number.isFinite(row.entry.seq) ? { seq: row.entry.seq } : {}),
          ...(row.entry.conversationId ? { conversationId: row.entry.conversationId } : {}),
          ...(typeof row.entry.thinkingChars === 'number' ? { thinkingChars: row.entry.thinkingChars } : {}),
          ...(trailingDurationMs !== undefined ? { durationMs: trailingDurationMs } : {}),
          ...(trailingStartedAt !== undefined ? { startedAt: trailingStartedAt } : {}),
        };
        prevProcessRow.processGroup = appendTrailingThinkingToGroup(prevProcessRow.processGroup, trailingItem);
        row.thinkingFolded = true;
      }
      prevProcessRow = null;
      continue;
    }
    if (role === 'tool' || role === 'process-summary') continue;
    if (role === 'work-progress' || role === 'secret-request' || role === 'ext-card') {
      // 未决卡片 / 进展不拆断当前助手轮次；已回答或已关闭代表用户已交互、进入新回合，恢复独立头像。
      if (isResolvedInteractionCard(row.entry)) {
        inAssistantTurn = false;
      }
      prevProcessRow = null;
      continue;
    }
    inAssistantTurn = false;
    prevProcessRow = null;
  }

  return built;
}

/**
 * 查找时间线末尾尚未落出正文的活跃过程组行下标（在 `live.running` 期间交给 `LiveBubble` 与流式思考/工具合并）。
 */
export function findTrailingProcessRowIndex(
  rows: readonly ChatEntryRowModel[],
  options: { showThinking: boolean; showTools: boolean },
): number | null {
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const row = rows[i]!;
    if (row.workCard) return null;
    if (row.hidden) continue;
    if (row.processGroup) return i;
    const { entry } = row;
    if (entry.role === 'process-summary') continue;
    if (entry.role === 'tool' && !isDispatchToolEntry(entry) && !options.showTools) continue;
    if (entry.role === 'assistant' && !shouldRenderChatEntry(entry, { showThinking: options.showThinking })) {
      continue;
    }
    return null;
  }
  return null;
}

/**
 * 计算流式回合尾部状态：
 * - 若时间线末尾存在活跃过程组，则把它抽出来交给 `LiveBubble` 与流式思考/工具合并成同一个 `ProcessStepGroup`，
 *   并根据该过程组原本是否承载回合头来决定 `LiveBubble` 是否隐藏重复头像；
 * - 否则回退到常规的 `hasActiveTurnHeader` 判断。
 */
export function resolveTrailingLiveTurn(params: {
  entries: ThreadEntry[];
  tasks: BoardTask[];
  showThinking: boolean;
  showTools: boolean;
}): {
  trailingProcessGroup: ProcessGroupView | null;
  hideHeader: boolean;
} {
  const { entries, tasks, showThinking, showTools } = params;
  if (entries.length === 0) {
    return { trailingProcessGroup: null, hideHeader: false };
  }
  const alignedEntries = alignSendFileEntries(entries);
  const workCards = buildWorkCardLayout(alignedEntries, tasks);
  const reportStacks = stackScheduledReports(alignedEntries);
  const preHidden = new Set<number>([
    ...workCards.hidden,
    ...workCards.anchors.keys(),
    ...reportStacks.folded,
    ...reportStacks.stacks.keys(),
  ]);
  const processGroups = buildProcessGroupLayout(alignedEntries, preHidden, { showThinking, showTools });
  const rows = buildChatEntryRows({
    entries: alignedEntries,
    shownEntries: alignedEntries,
    workCards,
    reportStacks,
    processGroups,
    showThinking,
  });

  const trailingIdx = findTrailingProcessRowIndex(rows, { showThinking, showTools });
  if (trailingIdx !== null) {
    const row = rows[trailingIdx]!;
    return {
      trailingProcessGroup: row.processGroup ?? null,
      hideHeader: !row.showTurnHeader,
    };
  }

  return {
    trailingProcessGroup: null,
    hideHeader: hasActiveTurnHeader(alignedEntries, { showThinking, showTools }),
  };
}

function isResolvedInteractionCard(entry: ThreadEntry): boolean {
  if (entry.role === 'work-progress') {
    return Boolean(entry.answeredWith || entry.closedReason);
  }
  if (entry.role === 'secret-request') {
    return Boolean(entry.secretRequest && entry.secretRequest.status !== 'pending');
  }
  if (entry.role === 'ext-card') {
    return Boolean(entry.extCard && entry.extCard.status !== 'active');
  }
  return false;
}

/**
 * 判断时间线尾部是否已经处在当前 Bot 回复轮次中（已画过过程组或助手气泡），
 * 用来决定流式 `LiveBubble` 是否需要隐藏重复头像与名字。
 */
export function hasActiveTurnHeader(
  entries: readonly ThreadEntry[],
  options: { showThinking: boolean; showTools: boolean },
): boolean {
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (e.taskId || workGroupKey(e)) return false;
    const role = e.role;
    if (role === 'assistant') {
      if (e.text.trim() || e.error || (options.showThinking && entryHasThinking(e))) return true;
      continue;
    }
    if (role === 'process-summary') {
      if (isStandaloneProcessEntry(e, options)) return true;
      continue;
    }
    if (role === 'tool') {
      if (options.showTools) return true;
      continue;
    }
    if (role === 'bot-file') return true;
    if (role === 'work-progress' || role === 'secret-request' || role === 'ext-card') {
      if (isResolvedInteractionCard(e)) return false;
      continue;
    }
    return false;
  }
  return false;
}

const KNOWN_TASK_STATUSES: BoardTask['status'][] = [
  'queued',
  'running',
  'completed',
  'failed',
  'cancelled',
  'timeout',
];

export { getProgressLabel, PROGRESS_LABEL };

export const asTaskStatus = (value?: string): BoardTask['status'] =>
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
  const peerIsExternal = isExternalMcpSourceId(peerId);
  const peerBot = peerIsExternal ? undefined : getBot ? getBot(peerId) : undefined;
  const peerName = peerIsExternal ? translate('common.externalAccess') : peerBot?.name ?? peerId ?? '';

  // Merged receipts are self-addressed too (from = to = the receiving bot, D222): one row stands for a whole window
  // of receipts. Naming a peer printed the same bot on both ends — 「已发消息给 pi-bot · PM」 read as if it had
  // messaged itself. The count is display only; the classification itself stays on `notice` (D123).
  if (kind === 'work-batch') {
    return {
      kind,
      isOutgoing: false,
      peerBot: undefined,
      peerName: '',
      lead: workBatchLead(workBatchCount(entry)),
      tail: '',
    };
  }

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
      lead: kind === 'subagent-done' ? getSubagentDoneLead() : getWorkerRoundLead(),
      tail: outcome ? ` · ${outcome}` : '',
    };
  }

  if (kind === 'task-reply') {
    return {
      kind,
      isOutgoing,
      peerBot,
      peerName,
      lead: isOutgoing ? translate('chat.row.taskReplyOutLead') : translate('chat.row.taskReplyInLead'),
      tail: isOutgoing ? translate('chat.row.taskReplyOutTail') : translate('chat.row.taskReplyInTail'),
    };
  }

  // `send_message` refuses to deliver to the sender itself, so a real `from === to` bot-message can only be a notice
  // the platform wrote into this bot's own dm. Never dress it up as 「已发消息给 <自己>」: a notice kind this build
  // does not know degrades to a neutral label instead of naming a peer on both ends (D222). Empty ids are *unknown*
  // peers, not a self-address — those keep the old 「收到的消息」 wording.
  if (entry.from && entry.from === entry.to) {
    return {
      kind,
      isOutgoing: false,
      peerBot: undefined,
      peerName: '',
      lead: getPlatformNoticeLead(),
      tail: '',
    };
  }

  return {
    kind,
    isOutgoing,
    peerBot,
    peerName,
    lead: isOutgoing ? translate('chat.row.msgSentLead') : translate('chat.row.msgRecvLead'),
    tail: isOutgoing ? '' : translate('chat.row.msgRecvTail'),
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
  if (entry.role === 'swarm-card' && entry.swarmCard) return true;
  if (entry.role === 'swarm-wake' && entry.swarmWake) return true;
  const isUser = entry.role === 'user';
  const isAssistantError = !isUser && Boolean(entry.error);
  // 只有空白的正文不算正文（D220）：定时叫醒后主对话什么都没说时，不能留下一个空气泡。用户自己发的空白照旧。
  const displayText = isUser ? entry.text ?? '' : (entry.text ?? '').trim();
  const hasSlashCommand = isUser && Boolean(entry.slashCommand);
  const hasThinking = !isUser && Boolean(options.showThinking && entryHasThinking(entry));
  const hasAttachments = Boolean(entry.attachments && entry.attachments.length > 0);
  const hasError = isAssistantError;

  return Boolean(displayText || hasSlashCommand || hasThinking || hasAttachments || hasError);
}

/**
 * 用户气泡「复制全文」要复制的**原始输入**（#639）。
 *
 * 展示层把 `/skill:<name>` / `/acp:<id>` 从正文里剥出去画成徽章（`entry.slashCommand`），`entry.text` 只剩正文。
 * 复制要给回**可直接重新提交**的那一行：指令 + 一个空格 + 正文；正文为空（或只有空白）时只给指令。
 * 没有指令的普通消息原样返回正文（连首尾空白都不动，保持既有语义）。
 */
export function userCopyText(entry: Pick<ThreadEntry, 'text' | 'slashCommand'>): string {
  const text = entry.text ?? '';
  const raw = entry.slashCommand?.raw?.trim();
  if (!raw) return text;
  const body = text.trim();
  return body ? `${raw} ${body}` : raw;
}

/**
 * 历史话题查看器（`TopicHistoryDialog`）要不要画这一条 —— **与主窗口同一套判据**（#638）。
 *
 * 以前这个弹窗自己写了一份 `entry.text?.trim()` 的判空：`#634` 把斜杠指令从正文里剥进 `entry.slashCommand`
 * 之后，一条独立的 `/skill:demo`（正文为空）在历史里就整个消失了，而主窗口看得见。
 * 现在只要这一条会画成气泡（user / assistant / bot-file），判断就交给 {@link shouldRenderChatEntry}，
 * 两份判据不许再漂。
 *
 * 这条弹窗自己还有两条差异，与主窗口的渲染形态有关，必须保留：
 * - `divider`（压缩摘要线）在历史里没有对应行；
 * - 关掉工具时历史不画任何工具行（主窗口至少还留派单横幅，历史没有横幅）。
 * 其余结构化行（note / task-card / bot-message / scheduled-report / 卡片）都是一行摘要，按原样保留。
 *
 * 统一的副作用有一个，是**有意**留下的：只有空白的 user 正文（`'   '`）在主窗口本来就会画一个空白气泡
 * （D220：用户自己发的空白照旧），以前历史用 `text.trim()` 把它藏了。既然判据合一，历史也照主窗口的画 ——
 * 历史是只读回看，跟主对话一致比「看起来干净」重要，条目数也不会跟话题的 `entryCount` 对不上。
 */
export function isTopicHistoryVisible(
  entry: ThreadEntry,
  options: { showThinking?: boolean; showTools?: boolean } = {},
): boolean {
  if (entry.role === 'divider') return false;
  if (entry.role === 'tool' && !options.showTools) return false;
  if (entry.role === 'user' || entry.role === 'assistant' || entry.role === 'bot-file') {
    return shouldRenderChatEntry(entry, { showThinking: options.showThinking });
  }
  return true;
}

/** 时间线的时钟：60 秒内「刚刚」，当天「今天 HH:mm」，更早「M月D日 HH:mm」。 */
export function formatEntryTimestamp(ts: number, nowMs: number = Date.now()): string {
  if (!ts || ts <= 0) return '';
  const date = new Date(ts);
  const now = new Date(nowMs);
  const diffMs = now.getTime() - date.getTime();
  // 只有真正 60 秒以内发出的消息才显示「刚刚」
  if (diffMs >= 0 && diffMs < 60_000) return translate('chat.row.justNow');
  const isToday =
    date.getDate() === now.getDate() &&
    date.getMonth() === now.getMonth() &&
    date.getFullYear() === now.getFullYear();

  return formatShortDateTime(date, isToday);
}

/** 按 id 找 Bot（`allBots` 是十个量级的数组，不为一行建一张 Map）。 */
export function findBot(allBots: readonly BotConfig[], id?: string): BotConfig | undefined {
  if (!id) return undefined;
  return allBots.find((bot) => bot.id === id);
}

/** 派单横幅指向谁：看板行优先，其次结构化字段 `to` / `from`。 */
export function resolveHandoffTarget(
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

/** `allBots` 的内容指纹（与 `components/MessageRenderer` 的 `botsSignature` 同一口径）。 */
export function botsContentKey(allBots: readonly BotConfig[] | undefined): string {
  if (!allBots?.length) return '';
  return allBots.map((bot) => `${bot.id}\u0000${bot.name}\u0000${bot.avatar ?? ''}`).join('\u0001');
}

/**
 * 工作卡的「打开详情」：有看板行就开真工单；分身开它的 `subagent run`；都没有时给弹窗一个 BoardTask 形状的占位
 * （和旧 task-card 分支一样：只用来显示，不是数据源）。
 *
 * 分身卡**不能**走交接弹窗（`onOpenHandoff`）：那条路读的是 entry 上的 spec / result 字段，而分身回执的
 * entry 只有正文、没有这两列——弹窗于是显示成「等待执行启动 / 兜底结论 / 耗时 0 秒」。真实的 run 由
 * `GET /api/subagents/:id` 给，`onOpenSubagent` 用它，与检查器里的「历史子 Agent」同一份数据。
 */
export function openWorkDetail(params: {
  card: WorkCardView;
  entry: ThreadEntry;
  task?: BoardTask;
  activeBot: BotConfig | null;
  allBots: readonly BotConfig[];
  onSelectTask?: (task: BoardTask) => void;
  onOpenHandoff?: (entry: ThreadEntry, targetBot?: BotConfig) => void;
  onOpenSubagent?: (runId: string, entry: ThreadEntry) => void;
}): void {
  const { card, entry, task, activeBot, allBots, onSelectTask, onOpenHandoff, onOpenSubagent } = params;
  if (task) {
    onSelectTask?.(task);
    return;
  }
  if (card.direction === 'subagent') {
    // 真数据源优先：runId 就在卡片上（`entry.taskId`），调用方换成 `subagentAsTask(run)` 再开同一个控制台。
    if (onOpenSubagent && isSubagentWorkId(card.taskId)) {
      onOpenSubagent(card.taskId, entry);
      return;
    }
    const peerBot = card.peerBotId ? findBot(allBots, card.peerBotId) : undefined;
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
