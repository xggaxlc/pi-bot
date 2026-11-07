import React, { useState, useRef, useEffect, useMemo } from 'react';
import { BotConfig, ModelInfo, ThreadEntry, LiveStateView, BoardTask, ApprovalRequest, SendMode, ThreadAttachment, ScheduledTask } from '../types';
import type { ScheduleDraftPayload } from '../lib/api';
import { BotAvatarIcon } from './BotAvatarIcon';
import { MessageRenderer } from './MessageRenderer';
import { BotHandoffBanner } from './BotHandoffBanner';
import { BotHandoffDialog } from './BotHandoffDialog';
import { TextPreviewDialog } from './TextPreviewDialog';
import { ToolExecutionCard } from './ToolExecutionCard';
import { ModelSelector } from './ModelSelector';
import { Composer } from './Composer';
import { QueuedMessageRow } from './QueuedMessageRow';
import { MessageDialog } from './MessageDialog';
import { ConfirmDialog } from './ConfirmDialog';
import { ImageLightbox } from './ImageLightbox';
import { ContextRing } from './ContextRing';
import { SafetyApprovalCard } from './SafetyApprovalCard';
import { RightTaskPanel } from './RightTaskPanel';
import { ScheduleTaskModal } from './ScheduleTaskModal';
import { ScheduleRunsDialog } from './ScheduleRunsDialog';
import type { TopicsPanelData } from './TopicList';
import { collapsesIntoDispatchCard, isDispatchFailure, isDispatchToolEntry } from '../lib/dispatchCollapse';
import {
  Send,
  MessageSquarePlus,
  CheckCircle2,
  AlertCircle,
  CalendarClock,
  ArrowDown,
  ChevronDown,
  ChevronRight,
  Clock,
  Zap,
  X,
  PanelRight,
  ShieldAlert,
  Pencil,
  FileText,
  MessageSquareText,
  Maximize2,
  Menu,
  AlertTriangle,
} from 'lucide-react';
import { attachmentError, classifyFile, MAX_ATTACHMENTS, type AttachmentKind } from '../lib/attachments';
import { MAX_IMAGE_EDGE, shrinkImage } from '../lib/imageShrink';
import { Hint, clipHint } from './Tooltip';

// 切换会话后的“瞬时窗口”：历史 / 快照 / 流式首批数据可能分几批到达，
// 这段时间内一律瞬移到底，别让短会话看到滑动动画。
const INSTANT_WINDOW_MS = 1500;

// 判定“用户是否贴着底部”的容差：小于它才算跟随。别放大到 150 / 1.5 屏这种量级，
// 距离远恰恰说明用户主动上翻在读历史，这时任何自动滚动都是干扰。
const FOLLOW_THRESHOLD = 60;

// Statuses `compactTaskStatus` knows. A task card can carry a status string the badge table predates,
// so unknown values degrade to `queued` instead of falling into the 超时 default branch.
const KNOWN_TASK_STATUSES: BoardTask['status'][] = ['queued', 'running', 'completed', 'failed', 'cancelled', 'timeout'];
const asTaskStatus = (value?: string): BoardTask['status'] =>
  KNOWN_TASK_STATUSES.includes(value as BoardTask['status']) ? (value as BoardTask['status']) : 'queued';

interface ChatAreaProps {
  activeBot: BotConfig | null;
  allBots: BotConfig[];
  availableModels: ModelInfo[];
  entries: ThreadEntry[];
  /** 当前话题比一次返回的上限长：顶部提示「更早的消息未加载」。 */
  transcriptTruncated?: boolean;
  liveState: LiveStateView | null;
  tasks: BoardTask[];
  schedules?: ScheduledTask[];
  defaultTimezone?: string;
  /** 外部（如左侧栏点击定时任务徽章）请求展开右侧定时任务面板的自增信号。 */
  focusSchedulesSeq?: number;
  approvals?: ApprovalRequest[];
  onOpenMobileMenu?: () => void;
  onSendMessage: (text: string, mode?: SendMode, files?: File[]) => Promise<void>;
  onResetThread: () => Promise<void>;
  onSelectBot: (botId: string) => void;
  onUpdateBot: (botId: string, patch: Partial<BotConfig>) => Promise<void>;
  onSaveSchedule?: (payload: ScheduleDraftPayload, existingId?: string) => Promise<void>;
  onToggleScheduleEnabled?: (schedule: ScheduledTask, enabled: boolean) => Promise<void>;
  onRunScheduleNow?: (scheduleId: string) => Promise<void>;
  onCancelScheduleRun?: (scheduleId: string) => Promise<void>;
  onDeleteSchedule?: (scheduleId: string) => Promise<void>;
  onSteerQueue?: (submissionId: string) => Promise<void>;
  onInterruptQueue?: (submissionId: string) => Promise<void>;
  onCancelQueue?: (submissionId: string) => Promise<void>;
  onEditQueue?: (
    submissionId: string,
    text: string,
    options?: { keepImageUrls?: string[]; removeImageUrls?: string[]; removeImageNames?: string[] },
  ) => Promise<void>;
  onDecideApproval?: (id: string, decision: 'allow' | 'deny' | 'always') => Promise<void>;
  /** 右栏「历史话题」的数据与回调；不传则整个区块不渲染。 */
  topicsPanel?: TopicsPanelData;
  /** 是否展示思考过程折叠卡片（全局与 Bot 覆盖计算后的结果，默认 true）。 */
  showThinking?: boolean;
  /** 是否展示普通工具调用卡片（全局与 Bot 覆盖计算后的结果，默认 false）。 */
  showTools?: boolean;
}

export const ChatArea: React.FC<ChatAreaProps> = ({
  activeBot,
  allBots,
  availableModels,
  entries,
  transcriptTruncated = false,
  liveState,
  tasks,
  schedules = [],
  defaultTimezone,
  focusSchedulesSeq = 0,
  approvals = [],
  onOpenMobileMenu,
  onSendMessage,
  onResetThread,
  onSelectBot,
  onUpdateBot,
  onSaveSchedule,
  onToggleScheduleEnabled,
  onRunScheduleNow,
  onCancelScheduleRun,
  onDeleteSchedule,
  onSteerQueue,
  onInterruptQueue,
  onCancelQueue,
  onEditQueue,
  onDecideApproval,
  topicsPanel,
  showThinking = true,
  showTools = false,
}) => {
  const [pendingFiles, setPendingFiles] = useState<Array<{ id: string; file: File; kind: AttachmentKind; previewUrl?: string; shrunk?: boolean }>>([]);
  const [attachError, setAttachError] = useState('');
  const [sending, setSending] = useState(false);
  // 点击队列摘要后展示全文的弹窗（存 id，队列项被移除时弹窗自动关闭）
  const [previewQueueId, setPreviewQueueId] = useState<string | null>(null);
  // 大图查看：直接指定 images，或 entryId（用户消息用 entry.id，队列项用 item.id）+ 该条消息里全部图片的下标。
  const [lightbox, setLightbox] = useState<{ entryId?: string; images?: ThreadAttachment[]; index: number } | null>(null);
  const [expandedReports, setExpandedReports] = useState<Record<string, boolean>>({});
  // Bot 间消息不在行内展开：点击折叠行直接开弹窗看全文（消息体可能是整份任务书）。
  const [previewBotMessage, setPreviewBotMessage] = useState<ThreadEntry | null>(null);
  // 压缩摘要默认折叠在这一行里，点开才在弹窗里按 markdown 看。
  const [previewCompaction, setPreviewCompaction] = useState<ThreadEntry | null>(null);
  /** 被手点关掉的那条压缩失败（按 error 文本记住，换一条失败会重新出现）。 */
  const [dismissedCompactionError, setDismissedCompactionError] = useState<string | null>(null);
  const [rightPanelOpen, setRightPanelOpen] = useState<boolean>(() => {
    try {
      const saved = localStorage.getItem('pi-right-inspector-open');
      if (saved !== null) return saved === 'true';
    } catch {
      // ignore
    }
    return typeof window !== 'undefined' && window.innerWidth >= 1100;
  });
  const updateRightPanelOpen = (next: boolean) => {
    setRightPanelOpen(next);
    try {
      localStorage.setItem('pi-right-inspector-open', String(next));
    } catch {
      // ignore
    }
  };
  const [scheduleModalOpen, setScheduleModalOpen] = useState(false);
  const [editingSchedule, setEditingSchedule] = useState<ScheduledTask | null>(null);
  const [runsDialogTarget, setRunsDialogTarget] = useState<{ scheduleId: string; runId?: string | null } | null>(null);

  const openSchedulesInspector = () => {
    try {
      localStorage.setItem('pi-inspector-section-scheduled-tasks', 'true');
    } catch {
      // ignore
    }
    updateRightPanelOpen(true);
    setTimeout(() => {
      document.getElementById('inspector-scheduled-tasks')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }, 60);
  };

  useEffect(() => {
    if (focusSchedulesSeq > 0) {
      openSchedulesInspector();
    }
  }, [focusSchedulesSeq]);
  // 「新话题」二次确认：手机端按钮只露图标，一跳就把上下文清掉代价太大。
  const [confirmResetOpen, setConfirmResetOpen] = useState(false);
  /** 重置请求进行中：只驱动 ConfirmDialog 的 loading（转圈 + 按钮 disabled），与弹窗开关无关。 */
  const [resetting, setResetting] = useState(false);
  // 仅用于“回到底部”按钮的显隐与未读计数；跟随状态本身存在 followingRef 里。
  const [showScrollToBottom, setShowScrollToBottom] = useState(false);
  const [unreadCount, setUnreadCount] = useState(0);

  // 跨 Bot 传话弹窗状态
  const [handoffOpen, setHandoffOpen] = useState(false);
  const [currentHandoffTask, setCurrentHandoffTask] = useState<BoardTask | null>(null);

  const messagesEndRef = useRef<HTMLDivElement>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  // 上一次滚动时的 bot id：undefined 表示还没滚动过（首次挂载）
  const lastBotIdRef = useRef<string | null | undefined>(undefined);
  // 切 Bot 后历史 entries 会稍后分批到达（fetch 全量 + SSE snapshot + SSE entries 合并），
  // 用一段时间的“瞬时窗口”覆盖整个切换过程，窗口内所有自动滚动都瞬移到底。
  const instantUntilRef = useRef(0);
  const lastEntriesRef = useRef<ThreadEntry[] | null>(null);
  // 用户是否“贴着底部”。只有贴底时才自动跟随新消息；一旦上翻就完全不改滚动位置。
  // 用 ref 承接 onScroll 的高频写入，避免每帧滚动都触发重渲染。
  const followingRef = useRef(true);
  // 上一次 onScroll 看到的距底距离，用来区分“用户上翻”和“自动平滑滚动的动画途中”
  const lastDistanceRef = useRef(Number.POSITIVE_INFINITY);

  // 当前 Bot 的安全审批 与 其它 Bot 的待审批
  const activeBotPendingApprovals = approvals.filter(
    (a) => a.botId === activeBot?.id && a.status === 'pending'
  );
  const otherPendingApprovals = approvals.filter(
    (a) => a.botId !== activeBot?.id && a.status === 'pending'
  );
  const previewQueueItem = previewQueueId
    ? liveState?.queue?.find((item) => item.id === previewQueueId) ?? null
    : null;
  // Lightbox 的图片源：先当直接传入的 images，找不到再当 pending / entry id / 队列项找。
  const lightboxImages = useMemo(() => {
    if (!lightbox) return [];
    if (lightbox.images) return lightbox.images;
    const pick = (attachments?: ThreadAttachment[]) =>
      (attachments ?? []).filter((item) => item.kind === 'image' && item.url);
    if (lightbox.entryId === 'pending') {
      return pendingFiles
        .filter((item) => item.kind === 'image' && item.previewUrl)
        .map((item) => ({
          name: item.file.name,
          kind: 'image' as const,
          url: item.previewUrl!,
        }));
    }
    const fromEntry = entries.find((entry) => entry.id === lightbox.entryId);
    if (fromEntry) return pick(fromEntry.attachments);
    const fromQueue = liveState?.queue?.find((item) => item.id === lightbox.entryId);
    return pick(fromQueue?.attachments);
  }, [lightbox, entries, liveState?.queue, pendingFiles]);

  // 空对话时展示的「最近协作任务」：只取派给当前 Bot 的任务，createdAt 倒序，最多 5 条。
  // filter 已返回新数组，sort 不会就地改动 tasks prop。
  const recentBotTasks = activeBot
    ? tasks
        .filter((t) => t.toBotId === activeBot.id)
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, 5)
    : [];

  const activeBotSchedules = useMemo(
    () => (activeBot ? schedules.filter((s) => s.botId === activeBot.id) : []),
    [schedules, activeBot],
  );
  const enabledBotSchedulesCount = activeBotSchedules.filter((s) => s.enabled).length;
  const runningBotSchedulesCount = activeBotSchedules.filter((s) => Boolean(s.runningRunId)).length;
  const runsDialogSchedule = runsDialogTarget
    ? schedules.find((s) => s.id === runsDialogTarget.scheduleId) ?? null
    : null;

  const distanceToBottom = (el: HTMLElement) => el.scrollHeight - el.scrollTop - el.clientHeight;

  // instant 优先级最高：切换会话 / 首次挂载 / 点击“回到底部”时永远瞬移。
  // 跟随状态（平滑贴底）只在调用方确认 following 时才走，这里不再按距离自行决定跳到底。
  const scrollToBottom = (instant = false) => {
    followingRef.current = true;
    setShowScrollToBottom(false);
    setUnreadCount(0);
    const container = scrollContainerRef.current;
    if (!container) {
      messagesEndRef.current?.scrollIntoView({ behavior: instant ? 'auto' : 'smooth' });
      return;
    }
    container.scrollTo({ top: container.scrollHeight, behavior: instant ? 'auto' : 'smooth' });
  };

  // 每次滚动重新判定是否贴底：只有贴底才跟随，上翻后连“回到底部”按钮一起露出来。
  const handleScroll = () => {
    const container = scrollContainerRef.current;
    if (!container) return;
    const distance = distanceToBottom(container);
    const prevDistance = lastDistanceRef.current;
    lastDistanceRef.current = distance;

    if (distance < FOLLOW_THRESHOLD) {
      followingRef.current = true;
      setShowScrollToBottom(false);
      setUnreadCount(0);
      return;
    }
    // 距离变大 = 用户真的往上翻了；距离变小说明是自动平滑滚动的动画途中，不能当成上翻。
    // 否则长消息追加时动画中途的距离会误判成“用户跑了”，流式输出会在半路停止跟随。
    if (distance > prevDistance) {
      followingRef.current = false;
      setShowScrollToBottom(true);
    }
  };

  const handleScrollToBottomClick = () => {
    scrollToBottom(true);
  };

  useEffect(() => {
    const botId = activeBot?.id ?? null;
    const firstMount = lastBotIdRef.current === undefined;
    const botChanged = lastBotIdRef.current !== botId;
    const entriesChanged = lastEntriesRef.current !== entries;
    lastBotIdRef.current = botId;
    lastEntriesRef.current = entries;

    // 首次进入 / 切换 Bot（会话）：直接瞬间到底，不做平滑动画，并打开瞬时窗口
    if (firstMount || botChanged) {
      instantUntilRef.current = Date.now() + INSTANT_WINDOW_MS;
      scrollToBottom(true);
      return;
    }

    // 唯一真理：只有用户当前贴底时才跟随。上翻阅读期间，新消息 / 流式输出一律不改滚动位置。
    if (!followingRef.current) {
      if (entriesChanged) setUnreadCount((n) => n + 1);
      return;
    }

    // 贴底跟随：切换后分批到达的历史仍瞬移（避免滑动动画），其余平滑贴底即可。
    scrollToBottom(Date.now() < instantUntilRef.current);
  }, [entries, liveState?.partial, liveState?.running, liveState?.tools, activeBot?.id]);

  const addFiles = async (list: File[]) => {
    if (list.length === 0) return;
    setAttachError('');
    const notices: string[] = [];
    const prepared: Array<{ file: File; kind: AttachmentKind; shrunk: boolean }> = [];
    for (const original of list) {
      const kind = classifyFile(original);
      let file = original;
      let shrunk = false;
      let note: string | undefined;
      if (kind === 'image') {
        // 超限的图片先在浏览器里等比缩小；服务端 2000px 的兜底校验不动。
        const result = await shrinkImage(original);
        file = result.file;
        shrunk = result.shrunk;
        note = result.note;
        // 只有 blocked 才不该进入待发列表（动图无法压缩、图片无法解码）。
        // 「压缩无收益」不是阻断：note 只做提示，原图照常带上发出去。
        if (result.blocked === true) {
          notices.push(note ? `「${original.name}」${note}` : `「${original.name}」无法发送，已跳过。`);
          continue;
        }
      }
      const problem = attachmentError(file, kind);
      if (problem || !kind) {
        notices.push(note ? `${problem ?? ''} ${note}`.trim() : problem ?? `不支持「${original.name}」。`);
        continue;
      }
      if (note) notices.push(`「${original.name}」${note}`);
      prepared.push({ file, kind, shrunk });
    }
    if (prepared.length === 0) {
      setAttachError(notices.join(' '));
      return;
    }
    setPendingFiles((current) => {
      const next = [...current];
      for (const item of prepared) {
        if (next.length >= MAX_ATTACHMENTS) {
          setAttachError(`一次最多 ${MAX_ATTACHMENTS} 个文件。`);
          break;
        }
        next.push({
          id: `${Date.now()}-${next.length}-${item.file.name}`,
          file: item.file,
          kind: item.kind,
          shrunk: item.shrunk,
          previewUrl: item.kind === 'image' ? URL.createObjectURL(item.file) : undefined,
        });
      }
      return next;
    });
    if (notices.length > 0) setAttachError(notices.join(' '));
  };

  const removePending = (id: string) => {
    setPendingFiles((current) => {
      const found = current.find((item) => item.id === id);
      if (found?.previewUrl) URL.revokeObjectURL(found.previewUrl);
      return current.filter((item) => item.id !== id);
    });
  };

  // 文本由 Composer 持有并传进来；附件、乐观更新、队列仍在这一层。
  // 失败时把附件放回并向上抛，Composer 据此保留输入框里的文本。
  const handleSendText = async (text: string, forcedMode?: SendMode) => {
    const files = pendingFiles.map((item) => item.file);
    if ((!text && files.length === 0) || sending || !activeBot) return;

    followingRef.current = true;
    scrollToBottom(true);

    const snapshot = pendingFiles;
    setPendingFiles([]);
    setAttachError('');

    setSending(true);
    try {
      await onSendMessage(text, forcedMode, files);
      for (const item of snapshot) {
        if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
      }
    } catch (error) {
      setPendingFiles(snapshot);
      throw error;
    } finally {
      setSending(false);
    }
  };

  // 空态任务行的紧凑状态徽标：配色对齐 RightTaskPanel，但只留圆点 + 文字，行高更省。
  const compactTaskStatus = (status: BoardTask['status']) => {
    switch (status) {
      case 'completed':
        return { label: '已完成', tone: 'text-emerald-600 bg-emerald-50 border-emerald-200/60', dot: 'bg-emerald-500' };
      case 'running':
        return { label: '执行中', tone: 'text-blue-600 bg-blue-50 border-blue-200/60', dot: 'bg-blue-500 animate-pulse' };
      case 'failed':
        return { label: '失败', tone: 'text-rose-600 bg-rose-50 border-rose-200/60', dot: 'bg-rose-500' };
      case 'queued':
        return { label: '排队中', tone: 'text-zinc-500 bg-zinc-50 border-zinc-200/70', dot: 'bg-zinc-400' };
      case 'cancelled':
        return { label: '已取消', tone: 'text-zinc-400 bg-zinc-50 border-zinc-200/60', dot: 'bg-zinc-300' };
      case 'timeout':
      default:
        return { label: '超时', tone: 'text-zinc-400 bg-zinc-50 border-zinc-200/60', dot: 'bg-zinc-300' };
    }
  };

  const formatTimestamp = (ts: number) => {
    const date = new Date(ts);
    const now = new Date();
    const isToday =
      date.getDate() === now.getDate() &&
      date.getMonth() === now.getMonth() &&
      date.getFullYear() === now.getFullYear();

    const hours = date.getHours().toString().padStart(2, '0');
    const minutes = date.getMinutes().toString().padStart(2, '0');

    return isToday ? `今天 ${hours}:${minutes}` : `${date.getMonth() + 1}月${date.getDate()}日 ${hours}:${minutes}`;
  };

  const toggleReport = (id: string) => {
    setExpandedReports((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  /**
   * 真正执行重置。ConfirmDialog 内部会 `await onConfirm()` 再自己 `onOpenChange(false)`，
   * 所以这里 **不** 手动关弹窗（否则同一次点击会关两次），只负责转圈与复位；
   * `resetting` 兼作重入锁，避免连点两下发两个 reset 请求。
   */
  const handleConfirmReset = async () => {
    if (resetting) return;
    setResetting(true);
    try {
      await onResetThread();
    } finally {
      setResetting(false);
    }
  };

  /** Peer lookup for structured entries: only ids we can resolve in `allBots`, never an invented label. */
  const botById = (id?: string) => (id ? allBots.find((b) => b.id === id) : undefined);
  const botDisplayName = (id?: string) => botById(id)?.name ?? id ?? '';

  /**
   * Wording for a structured bot-to-bot message. The entry says who sent it and to whom, so the
   * direction is read from ids only — no text parsing (old regex guessed the peer from "→ dev：…").
   */
  const describeBotMessage = (entry: ThreadEntry) => {
    const isOutgoing = Boolean(activeBot && entry.from === activeBot.id);
    const peerId = isOutgoing ? entry.to : entry.from;
    const isReply = entry.direction === 'reply';
    const peerBot = botById(peerId);

    return {
      isOutgoing,
      peerBot,
      peerName: peerBot?.name ?? peerId ?? '',
      // Four wordings, all symmetric around the peer name: <lead> <name> <tail>.
      // request/outgoing 已发消息给 dev · request/incoming 收到 pm 的消息 · reply/outgoing 已回复 pm · reply/incoming 收到 dev 的回复
      lead: isOutgoing ? (isReply ? '已回复' : '已发消息给') : '收到',
      tail: isOutgoing ? '' : isReply ? '的回复' : '的消息',
    };
  };

  // 弹窗标题复用折叠行的措辞：<lead> <peerName> <tail>。
  const describeBotMessageTitle = (entry: ThreadEntry) => {
    const { lead, peerName, tail } = describeBotMessage(entry);
    return [lead, peerName, tail].filter(Boolean).join(' ');
  };

  /**
   * Maps an entry to a real row in `tasks`, or null when there is none.
   *
   * `entry.taskId` is the structured id (for a dispatch tool result it comes from the tool's `details`, see
   * D44); it is only trusted after it hits a row, because an old entry may carry an id that was never a board
   * task (`byTaskId`, e.g. '3351').
   *
   * The `#<id>` fallback stays for **historical** data only: notes written before the app stored ids structured
   * them into the text as `[任务 #x]`. Do not delete it (AGENTS §6.3), and do not extend it to new entries.
   */
  const findTaskForEntry = (entry: ThreadEntry) => {
    if (entry.taskId) {
      const found = tasks.find((t) => t.id === entry.taskId);
      if (found) return found;
    }
    const match = entry.text.match(/#([a-zA-Z0-9_-]+)/);
    if (match) {
      const taskId = match[1];
      const found = tasks.find((t) => t.id === taskId);
      if (found) return found;
    }
    return null;
  };

  /**
   * Who the hand-off actually went to, resolved from ids only: the task row is authoritative,
   * then the structured `to` / `from` fields. Legacy notes with no task and no ids resolve to null,
   * which makes the banner fall back to neutral wording instead of guessing from the text.
   */
  const resolveHandoffTarget = (entry: ThreadEntry, task: BoardTask | null) => {
    const candidateIds = [task?.toBotId, entry.to, entry.from];
    for (const id of candidateIds) {
      const bot = botById(id);
      if (bot) return bot;
    }
    return null;
  };

  const handleOpenHandoff = (entry: ThreadEntry, targetBot?: BotConfig) => {
    const task = findTaskForEntry(entry);
    if (task) {
      setCurrentHandoffTask(task);
    } else {
      // 字段来源：结构化 `entry.from` / `entry.to` 优先（写入方给的真相）。
      // 不要再拿 `activeBot` 当发起方 —— 对一条 note 来说它是作者，不是发起人，
      // 以前这样填就是「发起：架构师」那个错名的直接来源。
      const fromBotId = entry.from ?? '';
      const toBotId = entry.to ?? targetBot?.id ?? '';
      // 两侧都没有（或就是同一个 Bot）→ 本 Bot 自己的工作记录，不是 Bot 之间的往来。
      const isRecord = (fromBotId === '' && toBotId === '') || fromBotId === toBotId;
      setCurrentHandoffTask({
        id: 'handoff',
        // The dispatched task's own title, structured in the tool result (D44); the generic label is only for
        // entries that have none (legacy notes, plain bot messages).
        title: entry.title ?? (isRecord ? '工作记录' : '跨智能体协作传话'),
        spec: entry.text,
        result: '',
        priority: 'normal',
        status: 'completed',
        fromBotId,
        fromConversationId: '',
        // Never guess a recipient: an empty id makes the dialog use neutral wording.
        toBotId,
        conversationId: null,
        runtimeTaskId: null,
        depth: 1,
        progress: '已完成',
        error: '',
        createdAt: entry.ts,
        updatedAt: entry.ts,
        completedAt: entry.ts,
      });
    }
    setHandoffOpen(true);
  };

  // 本次 run 的工具轮次预算：服务端只在 run 进行中带 turns，缺任一条件（未运行 / 未上报）整块不渲染，
  // 免得顶部栏出现 `0/undefined` 这种半截状态。maxTurns 缺省 = 无上限。
  const turns = liveState?.running === true && typeof liveState.turns === 'number' ? liveState.turns : null;
  const maxTurns = typeof liveState?.maxTurns === 'number' && liveState.maxTurns > 0 ? liveState.maxTurns : null;
  const turnBudgetTight = turns !== null && maxTurns !== null && turns / maxTurns >= 0.8;
  // 上下文用量：两个字段都得有值才能算比例，缺一个就整块不渲染（宁可不显示也不显示半截/NaN）。
  const contextTokens =
    typeof liveState?.contextTokens === 'number' && liveState.contextTokens >= 0 ? liveState.contextTokens : null;
  const contextWindow =
    typeof liveState?.contextWindow === 'number' && liveState.contextWindow > 0 ? liveState.contextWindow : null;
  // 压缩状态优先于“生成回复中”：blocking 压缩期间生成其实在等它，用户等的就是它。背景压缩不遮住
  // 正在流式的文本（否则生成内容会被一行状态盖掉），只在空闲时显示。
  const compactions = liveState?.compactions ?? [];
  const compaction =
    compactions.find((item) => item.blocking === true) ?? (liveState?.running ? undefined : compactions[0]);
  // `compactionFailure` 在压缩任务结束之后仍会保留（底座 live.d.ts:161：「so a client can show it after the
  // task ended」），所以失败提示不能挂在 `compactions` 上：重试耗尽/放弃后 `compactions` 会空掉。
  const compactionFailure = liveState?.compactionFailure ?? null;
  const compactionFailed = compaction !== undefined && compactionFailure != null;
  // 关掉的那一条失败按 error 文本记住；error 变了（新的失败）就不是同一条，自动重新出现。
  const failureDismissed = compactionFailure !== null && compactionFailure.error === dismissedCompactionError;
  const failureText = compactionFailure
    ? `${
        compactionFailure.trigger === 'threshold'
          ? '上下文达到阈值，压缩失败'
          : compactionFailure.trigger === 'overflow'
            ? '上下文溢出，压缩失败'
            : compactionFailure.trigger === 'manual'
              ? '手动压缩失败'
              : '上下文压缩失败'
      }：${compactionFailure.error.length > 80 ? `${compactionFailure.error.slice(0, 80)}…` : compactionFailure.error}`
    : '';
  const compactionText = compaction
    ? compactionFailed
      ? '压缩失败，正在重试…'
      : compaction.trigger === 'threshold'
        ? '上下文达到阈值，正在压缩…'
        : compaction.trigger === 'overflow'
          ? '上下文溢出，正在压缩…'
          : '正在压缩上下文…'
    : '';

  return (
    <div className="flex-1 h-full bg-[#fbfbfb] flex flex-col overflow-hidden relative">
      {/* 顶部轻量栏 */}
      <div className="h-12 px-3 sm:px-6 pt-safe border-b border-zinc-200/60 bg-white/80 backdrop-blur-md flex items-center justify-between select-none z-10">
        <div className="flex items-center gap-2 min-w-0">
          <Hint label="打开智能体列表">
            <button
              type="button"
              onClick={onOpenMobileMenu}
              className="md:hidden p-1.5 -ml-1 rounded-lg text-zinc-600 hover:text-zinc-900 hover:bg-zinc-100 transition-colors cursor-pointer"
              aria-label="打开侧边栏"
            >
              <Menu className="w-5 h-5" />
            </button>
          </Hint>

          {activeBot && (
            <div className="md:hidden flex-shrink-0 cursor-pointer" onClick={onOpenMobileMenu}>
              <BotAvatarIcon avatar={activeBot.avatar} name={activeBot.name} size="xs" />
            </div>
          )}

          <span className="font-semibold text-xs text-zinc-900 truncate max-w-[140px] sm:max-w-none">
            {activeBot?.name || '选择一个智能体'}
          </span>
        </div>

        <div className="flex items-center gap-1 sm:gap-1.5 flex-shrink-0">
          {turns !== null && (
            <Hint
              label={`本次回复已用 ${turns} 个工具轮次${maxTurns !== null ? ` / 上限 ${maxTurns}` : ''}`}
            >
              <span
                className={`text-[11px] tabular-nums px-1.5 py-0.5 rounded-md border truncate ${
                  turnBudgetTight
                    ? 'text-amber-700 border-amber-200 bg-amber-50'
                    : 'text-zinc-500 border-zinc-200 bg-zinc-50'
                }`}
              >
                ⚡ {turns}{maxTurns !== null ? `/${maxTurns}` : ''}
              </span>
            </Hint>
          )}

          {contextTokens !== null && contextWindow !== null && (
            <ContextRing tokens={contextTokens} window={contextWindow} />
          )}

          {activeBot && (
            <Hint
              label={
                runningBotSchedulesCount > 0
                  ? `${runningBotSchedulesCount} 个定时任务正在后台执行 · 点击在侧边栏查看`
                  : enabledBotSchedulesCount > 0
                    ? `当前启用 ${enabledBotSchedulesCount} 个定时任务 · 点击在侧边栏查看与管理`
                    : '查看或新建当前 Bot 的定时任务'
              }
            >
              <button
                type="button"
                aria-label="查看当前 Bot 的定时任务"
                onClick={openSchedulesInspector}
                className={`flex items-center gap-1 px-2 sm:px-2.5 py-1 text-xs rounded-lg transition-colors cursor-pointer tabular-nums ${
                  runningBotSchedulesCount > 0
                    ? 'bg-blue-50 text-blue-700 border border-blue-200/80'
                    : enabledBotSchedulesCount > 0
                      ? 'bg-emerald-50/80 text-emerald-700 border border-emerald-200/70 hover:bg-emerald-50'
                      : 'text-zinc-500 hover:text-zinc-800 hover:bg-zinc-100'
                }`}
              >
                <CalendarClock className="w-3.5 h-3.5 flex-shrink-0" />
                <span className="hidden sm:inline">定时</span>
                {(enabledBotSchedulesCount > 0 || runningBotSchedulesCount > 0) && (
                  <span className="font-semibold">
                    {runningBotSchedulesCount > 0 ? `${runningBotSchedulesCount} 运行` : enabledBotSchedulesCount}
                  </span>
                )}
                {runningBotSchedulesCount > 0 && (
                  <span className="w-1.5 h-1.5 rounded-full bg-blue-500 animate-pulse" />
                )}
              </button>
            </Hint>
          )}

          {activeBot && (
            <Hint label="清空当前上下文并开启新话题（需确认）">
              <button
                type="button"
                aria-label="清空当前上下文并开启新话题（需确认）"
                onClick={() => setConfirmResetOpen(true)}
                className="flex items-center gap-1 px-2 sm:px-2.5 py-1 text-xs text-zinc-500 hover:text-zinc-800 hover:bg-zinc-100 rounded-lg transition-colors cursor-pointer"
              >
                <MessageSquarePlus className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">新话题</span>
              </button>
            </Hint>
          )}

          {/* 右侧面板折叠开关 */}
          <Hint label={rightPanelOpen ? '折叠检查器面板' : '展开检查器面板'}>
            <button
              aria-label={rightPanelOpen ? '折叠检查器面板' : '展开检查器面板'}
              type="button"
              onClick={() => updateRightPanelOpen(!rightPanelOpen)}
              className={`w-7 h-7 rounded-lg flex items-center justify-center transition-colors cursor-pointer relative ${
                rightPanelOpen
                  ? 'bg-zinc-200/90 text-zinc-900 shadow-2xs'
                  : 'text-zinc-500 hover:text-zinc-800 hover:bg-zinc-100'
              }`}
            >
              <PanelRight className="w-4 h-4" />
              {(tasks.filter((t) => t.status === 'running').length > 0 || runningBotSchedulesCount > 0) && (
                <span className="w-1.5 h-1.5 rounded-full bg-blue-500 absolute top-1 right-1" />
              )}
            </button>
          </Hint>
        </div>
      </div>

      {/* 其它 Bot 待审批提示横幅 */}
      {otherPendingApprovals.length > 0 && (
        <div className="bg-amber-50/90 border-b border-amber-200/80 px-3 sm:px-4 py-2 flex items-center justify-between text-xs text-amber-900 z-10 animate-in fade-in select-none gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <ShieldAlert className="w-3.5 h-3.5 text-amber-600 flex-shrink-0" />
            <span className="truncate">
              智能体 <strong className="font-semibold">{otherPendingApprovals[0].botId}</strong> 等待审批
            </span>
          </div>
          <button
            type="button"
            onClick={() => onSelectBot(otherPendingApprovals[0].botId)}
            className="text-amber-800 font-semibold hover:underline flex items-center gap-1 cursor-pointer text-xs flex-shrink-0"
          >
            处理 →
          </button>
        </div>
      )}

      {/* 主体双栏区域：左侧聊天，右侧折叠协作任务面板 */}
      <div className="flex-1 flex overflow-hidden min-h-0 relative">
        {/* 左侧消息主区域 */}
        <div className="flex-1 flex flex-col min-w-0 h-full">
          {/* 消息滚动区（relative 供右下角“回到底部”按钮定位，不遮挡输入框） */}
          <div className="relative flex-1 min-w-0 min-h-0 flex flex-col">
          {/* 聊天内容滚动容器。
              overflow-x-hidden 是兜底：`overflow-y: auto` 会把 `overflow-x: visible` 计算成 auto，
              于是任何内部超宽内容（长路径 / URL / 宽图）都会把这一列变成可横滚，滚到中间时气泡左缘被裁。
              超宽内容一律在自身元素内部消化（break / overflow-x-auto），不要靠这里。 */}
          <div ref={scrollContainerRef} onScroll={handleScroll} className="flex-1 min-w-0 overflow-y-auto overflow-x-hidden px-3 sm:px-12 py-3 sm:py-6 space-y-3 sm:space-y-4">
        {entries.length === 0 && (!liveState || !liveState.running) ? (
          <div className="h-full flex flex-col items-center justify-center text-center p-8 select-none">
            {activeBot && (
              <div className="mb-4">
                <BotAvatarIcon
                  avatar={activeBot.avatar}
                  name={activeBot.name}
                  size="xl"
                />
              </div>
            )}
            <h3 className="font-semibold text-zinc-800 text-sm mb-1">
              {allBots.length === 0 ? '还没有 Bot' : `向 ${activeBot?.name || '智能体'} 发起对话`}
            </h3>
            <p className="text-xs text-zinc-400 max-w-sm leading-relaxed">
              {allBots.length === 0
                ? '先在左侧创建一个 Bot，再开始对话。'
                : `这是与 ${activeBot?.name || '智能体'} 的对话，还没有消息。它执行的协作任务会记录在下方。`}
            </p>
            {/* DM 线程是懒创建的、本身 0 条消息，产出都在 task 线程里；
                这里把该 Bot 最近的任务列出来，避免看起来像坏了。无任务时整块不渲染。 */}
            {recentBotTasks.length > 0 && (
              <div className="max-w-md w-full mt-6 space-y-1.5 text-left">
                <div className="text-[11px] font-medium text-zinc-400 px-1">最近协作任务</div>
                {recentBotTasks.map((task) => {
                  const badge = compactTaskStatus(task.status);
                  return (
                    <Hint label={task.title}>
                      <button
                        aria-label={task.title}
                        key={task.id}
                        type="button"
                        onClick={() => {
                          setCurrentHandoffTask(task);
                          setHandoffOpen(true);
                        }}
                        className="w-full flex items-center gap-2 rounded-xl border border-zinc-200/70 bg-white hover:bg-zinc-50 px-3 py-2 text-xs transition-colors cursor-pointer"
                      >
                        <span
                          className={`flex items-center gap-1 flex-shrink-0 rounded-full border px-1.5 py-0.5 text-[10px] font-medium ${badge.tone}`}
                        >
                          <span className={`w-1.5 h-1.5 rounded-full ${badge.dot}`} />
                          <span>{badge.label}</span>
                        </span>
                        <span className="flex-1 min-w-0 truncate text-zinc-700">{task.title}</span>
                        <span className="flex-shrink-0 text-[10px] text-zinc-400 tabular-nums">
                          {formatTimestamp(task.createdAt)}
                        </span>
                      </button>
                    </Hint>
                  );
                })}
              </div>
            )}
          </div>
        ) : (
          <>
            {/* 压缩不是话题边界，但话题可能很长：只显示最近 N 条时明确告诉用户上方还有内容（不静默截断）。 */}
            {transcriptTruncated && (
              <div className="text-center text-[11px] text-zinc-400 select-none" role="note">
                更早的消息未加载（只显示当前话题最近的消息）
              </div>
            )}
            {entries.map((entry, index) => {
              const isTool = entry.role === 'tool';
              const isNote = entry.role === 'note';
              const isTaskReport =
                entry.role === 'user' && entry.text.trim().startsWith('[任务 #');
              // 派发工具名单只有一处定义（`lib/dispatchCollapse.ts`）：这里手写会与折叠逻辑漂移。
              const isDispatchTool = isDispatchToolEntry(entry);
              const isTaskDispatch = isNote || isDispatchTool;

              // Structured bot-to-bot message: peer and direction come from the entry fields. The row stays a
              // pill like the banner; the body (possibly a whole spec) opens in a dialog, never inline.
              if (entry.role === 'bot-message') {
                const messageKey = entry.id || String(index);
                const { isOutgoing, peerBot, peerName, lead, tail } = describeBotMessage(entry);

                return (
                  <div key={messageKey} className="my-2 pl-10 flex justify-start">
                    <div className="border border-zinc-200 bg-white shadow-2xs overflow-hidden max-w-xl rounded-full">
                      <Hint label="查看消息全文">
                        <button
                          type="button"
                          onClick={() => setPreviewBotMessage(entry)}
                          aria-haspopup="dialog"
                          className="group w-full flex items-center gap-1.5 px-3.5 py-1 text-xs text-zinc-500 hover:bg-zinc-50 transition-colors select-none cursor-pointer"
                        >
                          {isOutgoing ? (
                            <Send className="w-3 h-3 text-zinc-400 group-hover:text-zinc-600 transition-colors flex-shrink-0" />
                          ) : (
                            <MessageSquareText className="w-3 h-3 text-zinc-400 group-hover:text-zinc-600 transition-colors flex-shrink-0" />
                          )}

                          <span className="font-normal text-[11.5px] text-zinc-400">{lead}</span>

                          {peerName && (
                            <span className="inline-flex items-center gap-1 font-semibold text-zinc-800 min-w-0">
                              {peerBot && (
                                <BotAvatarIcon name={peerName} avatar={peerBot.avatar} size="xs" />
                              )}
                              <span className="truncate group-hover:text-emerald-700 transition-colors">{peerName}</span>
                            </span>
                          )}

                          {tail && peerName && <span className="text-[11.5px] text-zinc-400 flex-shrink-0">{tail}</span>}

                          <Maximize2 className="w-3 h-3 ml-auto text-zinc-400 group-hover:text-zinc-600 transition-colors flex-shrink-0" />
                        </button>
                      </Hint>
                    </div>
                  </div>
                );
              }

              // Task card written when a hand-off was dispatched: the row in `tasks` owns the live status,
              // the entry only carries a snapshot. Without the row the card is informational only.
              if (entry.role === 'task-card') {
                const cardKey = entry.id || String(index);
                const task = entry.taskId ? tasks.find((t) => t.id === entry.taskId) : undefined;
                const badge = compactTaskStatus(task?.status ?? asTaskStatus(entry.status));
                const targetName = botDisplayName(entry.to);

                return (
                  <div key={cardKey} className="pl-10">
                    <div className="my-2 max-w-xl">
                      <Hint label={clipHint(entry.text)}>
                        <button
                          type="button"
                          disabled={!task}
                          onClick={
                            task
                              ? () => {
                                  setCurrentHandoffTask(task);
                                  setHandoffOpen(true);
                                }
                              : undefined
                          }
                          className={`w-full flex items-center gap-2 rounded-xl border border-zinc-200/80 bg-white px-3 py-2 text-xs text-left shadow-2xs transition-colors ${
                            task ? 'hover:bg-zinc-50 cursor-pointer' : 'cursor-default opacity-80'
                          }`}
                        >
                          <FileText className="w-3.5 h-3.5 text-zinc-400 flex-shrink-0" />
                          <span className="flex-1 min-w-0 truncate text-zinc-700">{entry.text || '（无标题任务）'}</span>
                          {targetName && (
                            <span className="flex-shrink-0 text-[10px] text-zinc-400">→ {targetName}</span>
                          )}
                          <span
                            className={`flex items-center gap-1 flex-shrink-0 rounded-full border px-1.5 py-0.5 text-[10px] font-medium ${badge.tone}`}
                          >
                            <span className={`w-1.5 h-1.5 rounded-full ${badge.dot}`} />
                            <span>{badge.label}</span>
                          </span>
                        </button>
                      </Hint>
                    </div>
                  </div>
                );
              }

              // Structured scheduled task completion notification (`app.scheduled-report`):
              // rendered strictly from structured fields without any text regex.
              if (entry.role === 'scheduled-report') {
                const reportKey = entry.id || String(index);
                const isExpanded = expandedReports[reportKey] ?? false;
                const isFailed = entry.status === 'failed' || entry.status === 'timeout';
                const statusBadge =
                  entry.status === 'completed'
                    ? { label: '已完成', cls: 'bg-emerald-50 text-emerald-700 border-emerald-200/80' }
                    : entry.status === 'timeout'
                      ? { label: '执行超时', cls: 'bg-amber-50 text-amber-700 border-amber-200/80' }
                      : entry.status === 'cancelled'
                        ? { label: '已取消', cls: 'bg-zinc-100 text-zinc-600 border-zinc-200' }
                        : { label: '执行失败', cls: 'bg-rose-50 text-rose-700 border-rose-200/80' };
                const linkedSchedule = entry.scheduleId
                  ? schedules.find((s) => s.id === entry.scheduleId)
                  : undefined;

                return (
                  <div key={reportKey} className="my-2 pl-10 max-w-xl">
                    <div
                      className={`rounded-xl border overflow-hidden text-xs shadow-2xs ${
                        isFailed
                          ? 'border-rose-200/80 bg-rose-50/40'
                          : 'border-zinc-200/90 bg-white'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2 px-3 py-2">
                        <button
                          type="button"
                          onClick={() => toggleReport(reportKey)}
                          className="flex items-center gap-2 min-w-0 flex-1 text-left cursor-pointer"
                        >
                          {isFailed ? (
                            <AlertCircle className="w-3.5 h-3.5 text-rose-600 flex-shrink-0" />
                          ) : (
                            <CalendarClock className="w-3.5 h-3.5 text-emerald-600 flex-shrink-0" />
                          )}
                          <span className="font-medium text-zinc-900 truncate">
                            定时任务：{entry.title || '未命名计划'}
                          </span>
                          <span className={`px-1.5 py-0.5 rounded-full text-[10px] font-medium border flex-shrink-0 ${statusBadge.cls}`}>
                            {statusBadge.label}
                          </span>
                          {entry.scheduleSummary && (
                            <span className="hidden sm:inline text-[10.5px] text-zinc-400 truncate">
                              · {entry.scheduleSummary}
                            </span>
                          )}
                        </button>

                        <div className="flex items-center gap-2 text-[11px] text-zinc-400 flex-shrink-0">
                          {linkedSchedule && (
                            <button
                              type="button"
                              onClick={() => setRunsDialogTarget({ scheduleId: linkedSchedule.id, runId: entry.runId })}
                              className="text-zinc-600 hover:text-zinc-900 hover:underline font-medium cursor-pointer"
                            >
                              执行记录
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => toggleReport(reportKey)}
                            className="flex items-center gap-0.5 hover:text-zinc-700 cursor-pointer"
                          >
                            <span>{isExpanded ? '收起' : '展开'}</span>
                            {isExpanded ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
                          </button>
                        </div>
                      </div>

                      {isExpanded && (
                        <div className="p-3 bg-zinc-50/60 border-t border-zinc-100 text-zinc-800 text-xs max-h-64 overflow-y-auto">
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

              // `pi.compaction`：摘要正文不进聊天流，只留一行可点的分隔线（点开在弹窗里按 markdown 渲染）。
              if (entry.role === 'divider' && entry.kind === 'app.compaction') {
                return (
                  <Hint label="查看压缩摘要">
                    <button
                      key={entry.id || index}
                      type="button"
                      onClick={() => setPreviewCompaction(entry)}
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

              // `pi.reset` 之类的分隔线不再进聊天流（DECISIONS D25）：上下文重置由侧边栏的话题分段表达，
              // 聊天里再画一条线只是噪音。按 `role === 'divider'` 整体兜住，避免以后新增 divider 又冒出来；
              // 唯一例外是 `app.compaction`，它带摘要正文、语义不同，已在上面单独处理。
              if (entry.role === 'divider') {
                return null;
              }

              if (isTaskDispatch) {
                const prev = entries[index - 1];
                // One dispatch must render one card: the note written by a successful hand-off collapses into
                // the tool result right above it. Only a **note** may collapse — two adjacent dispatch tool
                // results are two different hand-offs (a parallel tool round emits them back to back) and each
                // keeps its banner (`lib/dispatchCollapse.ts`).
                if (collapsesIntoDispatchCard(entry, prev)) {
                  return null;
                }

                const task = findTaskForEntry(entry);
                // Red only when the tool itself failed (`isError`). A dispatch whose board row has not arrived
                // yet still renders the banner — `tasks` lags `entries` by its own SSE event, and reading that
                // race as "failed" painted a red card over a task that was already running (D44).
                if (isDispatchTool && isDispatchFailure(entry, task)) {
                  return (
                    <div key={entry.id || index} className="pl-10 flex justify-start">
                      <ToolExecutionCard
                        toolName={entry.toolName}
                        text={entry.text}
                        status="error"
                      />
                    </div>
                  );
                }

                const targetBot = resolveHandoffTarget(entry, task);

                return (
                  <div key={entry.id || index} className="my-2">
                    <BotHandoffBanner
                      targetBot={targetBot || undefined}
                      onClick={() => handleOpenHandoff(entry, targetBot || undefined)}
                    />
                  </div>
                );
              }

              if (isTool) {
                if (!showTools) {
                  return null;
                }
                return (
                  <div key={entry.id || index} className="pl-10 flex justify-start">
                    <ToolExecutionCard
                      toolName={entry.toolName}
                      text={entry.text}
                      // Same verdict as the dispatch card (D44): a failed tool must not render a green check.
                      status={entry.failed ? 'error' : 'success'}
                    />
                  </div>
                );
              }

              if (isTaskReport) {
                const isExpanded = expandedReports[entry.id || index];
                const titleLine = entry.text.split('\n')[0] || '后台协作任务已完成';
                const task = findTaskForEntry(entry);

                return (
                  <div key={entry.id || index} className="my-1.5 pl-10 max-w-xl">
                    <div className="rounded-xl border border-zinc-200/80 bg-zinc-50/80 overflow-hidden text-xs shadow-2xs">
                      <div className="w-full flex items-center justify-between px-3 py-1.5 hover:bg-zinc-100/60 transition-colors">
                        <button
                          type="button"
                          onClick={() => toggleReport(entry.id || String(index))}
                          className="flex items-center gap-2 text-zinc-700 flex-1 text-left"
                        >
                          <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 flex-shrink-0" />
                          <span className="font-medium text-zinc-800 truncate max-w-[280px]">
                            {titleLine}
                          </span>
                        </button>

                        <div className="flex items-center gap-2 text-[11px] text-zinc-400">
                          {task && (
                            <button
                              type="button"
                              onClick={() => {
                                setCurrentHandoffTask(task);
                                setHandoffOpen(true);
                              }}
                              className="text-emerald-700 hover:underline font-medium"
                            >
                              查看消息往来
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => toggleReport(entry.id || String(index))}
                            className="flex items-center gap-0.5 hover:text-zinc-600"
                          >
                            <span>{isExpanded ? '收起' : '展开'}</span>
                            {isExpanded ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
                          </button>
                        </div>
                      </div>

                      {isExpanded && (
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

              if (entry.role === 'user') {
                return (
                  <div key={entry.id || index} className="flex flex-col items-end gap-1">
                    <div className="max-w-[85%] sm:max-w-[70%] bg-[#1a1a1c] text-white px-4 py-2.5 rounded-2xl rounded-tr-xs shadow-xs text-[13.5px] leading-relaxed [overflow-wrap:anywhere] whitespace-pre-wrap select-text">
                      {entry.text}
                      {(() => {
                        // 一条消息的全部图片进 Lightbox，缩略图只露前 3 张；下标仍是「全部图片」里的位置。
                        const photos = (entry.attachments ?? []).filter((item) => item.kind === 'image' && item.url);
                        if (photos.length === 0) return null;
                        const shown = photos.slice(0, 3);
                        const hidden = photos.length - shown.length;
                        return (
                          <div className="mt-2 flex flex-wrap gap-2">
                            {shown.map((item, photoIndex) => (
                              <Hint label="查看大图">
                                <button
                                  key={item.url}
                                  type="button"
                                  onClick={() => setLightbox({ entryId: entry.id, index: photoIndex })}
                                  aria-label={`查看图片 ${item.name}`}
                                  className="relative max-w-full min-w-0 rounded-lg overflow-hidden cursor-zoom-in hover:opacity-90 transition-opacity"
                                >
                                  <img
                                    src={item.url}
                                    alt={item.name}
                                    loading="lazy"
                                    className="h-20 w-auto max-w-full rounded-lg object-cover"
                                  />
                                  {hidden > 0 && photoIndex === shown.length - 1 && (
                                    <span className="absolute inset-0 flex items-center justify-center bg-black/50 text-white text-xs font-medium">
                                      +{hidden}
                                    </span>
                                  )}
                                </button>
                              </Hint>
                            ))}
                          </div>
                        );
                      })()}
                    </div>
                    {/* ts=0 表示时间未知（老数据没有 `at`，排序走 seq）：不渲染整块，else 空格子会多占一个 gap。 */}
                    {entry.ts > 0 && (
                      <div className="text-[10px] text-zinc-400 px-1 select-none">
                        {formatTimestamp(entry.ts)}
                      </div>
                    )}
                  </div>
                );
              }

              return (
                <div key={entry.id || index} className="flex flex-col gap-2">
                  <div className="flex items-start gap-3">
                    <div className="mt-1 select-none">
                      <BotAvatarIcon
                        avatar={activeBot?.avatar}
                        name={activeBot?.name || 'Bot'}
                        size="md"
                      />
                    </div>

                    {/* min-w-0：flex 子项默认 min-width:auto，长无空格串会把最小宽度顶到内容宽度之上，
                        此时 max-w-[92%] 只夹住盒子、文字仍溢出去撑大滚动容器的 scrollWidth。
                        下面气泡上的 [overflow-wrap:anywhere]：只有盒子没有宽度上限时（这里正是 flex 子项、
                        由 min-content 驱动）才和 break-words 分胜负；有 max-width 的盒子里两者逐值一致，
                        anywhere 更稳，保留。 */}
                    <div className="flex-1 min-w-0 max-w-[92%] sm:max-w-[85%] space-y-2">
                      <div className="min-w-0 max-w-full bg-[#f4f4f6] text-zinc-900 p-4 rounded-2xl rounded-tl-xs shadow-2xs">
                        <MessageRenderer
                          content={entry.text}
                          allBots={allBots}
                          onSelectBot={onSelectBot}
                          showThinking={showThinking}
                        />
                      </div>
                    </div>
                  </div>

                  {index === entries.length - 1 && entry.ts > 0 && (
                    <div className="text-[10px] text-zinc-400 pl-10 select-none">
                      {formatTimestamp(entry.ts)}
                    </div>
                  )}
                </div>
              );
            })}

            {/* 重试耗尽后 `compactions` 变空，但失败要一直看得见，直到用户自己关掉（或出现新的失败）。 */}
            {compactionFailure && !compaction && !failureDismissed && (
              <Hint label={clipHint(`${failureText}\ntrigger: ${compactionFailure.trigger}\n${compactionFailure.error}`)}>
                <div
                  className="flex items-center gap-2 rounded-xl border border-red-200 bg-red-50 px-3 py-1.5 text-xs text-red-700 select-none"
                >
                  <AlertTriangle className="w-3.5 h-3.5 flex-shrink-0" />
                  <span className="truncate">{failureText}</span>
                  <button
                    type="button"
                    onClick={() => setDismissedCompactionError(compactionFailure.error)}
                    aria-label="忽略这条压缩失败"
                    className="ml-auto flex-shrink-0 rounded p-0.5 text-red-400 hover:text-red-700 hover:bg-red-100 transition-colors cursor-pointer"
                  >
                    <X className="w-3 h-3" />
                  </button>
                </div>
              </Hint>
            )}

            {compaction && (
              <Hint
                label={
                  compactionFailed
                    ? `压缩失败：${liveState?.compactionFailure?.error || compaction.error || '未知原因'}${
                        compaction.attempt && compaction.attempt > 1 ? `（第 ${compaction.attempt} 次重试）` : ''
                      }`
                    : ''
                }
              >
                <div
                  className={`flex items-center gap-2 rounded-xl border px-3 py-2 text-xs select-none ${
                    compactionFailed
                      ? 'border-red-200 bg-red-50 text-red-700'
                      : 'border-amber-200 bg-amber-50 text-amber-700'
                  }`}
                >
                  {compactionFailed ? (
                    <AlertTriangle className="w-3.5 h-3.5 flex-shrink-0" />
                  ) : (
                    <Zap className="w-3.5 h-3.5 flex-shrink-0 animate-pulse" />
                  )}
                  <span className="truncate">{compactionText}</span>
                  {compaction.attempt && compaction.attempt > 1 && (
                    <span className="flex-shrink-0 opacity-70">第 {compaction.attempt} 次</span>
                  )}
                </div>
              </Hint>
            )}

            {liveState && liveState.running && !compaction && (
              <div className="flex items-start gap-3">
                <div className="mt-1 select-none">
                  <BotAvatarIcon
                    avatar={activeBot?.avatar}
                    name={activeBot?.name || 'Bot'}
                    size="md"
                  />
                </div>

                <div className="flex-1 min-w-0 max-w-[92%] sm:max-w-[85%] space-y-2">
                  <div className="min-w-0 max-w-full bg-[#f4f4f6] text-zinc-900 p-4 rounded-2xl rounded-tl-xs shadow-2xs">
                    <MessageRenderer
                      content={liveState.partial}
                      isStreaming={true}
                      allBots={allBots}
                      onSelectBot={onSelectBot}
                      showThinking={showThinking}
                    />

                    {showTools && liveState.tools && liveState.tools.length > 0 && (
                      <div className="mt-2 space-y-1">
                        {liveState.tools.map((t) => (
                          <ToolExecutionCard
                            key={t.callId}
                            toolName={t.name}
                            text={t.output || '正在运行中…'}
                            status={t.status === 'running' ? 'running' : 'success'}
                          />
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              </div>
            )}

            {/* 当前智能体的待审批请求 (安全审批直接在对话中处理) */}
            {activeBotPendingApprovals.length > 0 && (
              <div className="space-y-2 pt-1">
                {activeBotPendingApprovals.map((approval) => (
                  <SafetyApprovalCard
                    key={approval.id}
                    approval={approval}
                    onDecide={onDecideApproval || (async () => {})}
                  />
                ))}
              </div>
            )}

          </>
        )}

        <div ref={messagesEndRef} />
      </div>

      {showScrollToBottom && (
        <Hint label="回到底部">
          <button
            type="button"
            onClick={handleScrollToBottomClick}
            aria-label="回到底部"
            className="absolute bottom-3 right-3 sm:right-6 z-20 flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-white/95 backdrop-blur border border-zinc-200 text-zinc-600 shadow-md hover:bg-white hover:text-zinc-900 hover:border-zinc-300 active:scale-95 transition-all cursor-pointer select-none animate-in fade-in"
          >
            <ArrowDown className="w-3.5 h-3.5" />
            <span className="text-[11px] font-medium">
              {unreadCount > 0 ? `${unreadCount > 99 ? '99+' : unreadCount} 条新消息` : '回到底部'}
            </span>
          </button>
        </Hint>
      )}
          </div>

      {/* 底部输入框。还没发出去的消息钉在输入框上方，不进对话流。 */}
      <div className="p-2.5 sm:px-12 pb-[calc(0.625rem_+_env(safe-area-inset-bottom,0px))] bg-gradient-to-t from-[#fbfbfb] via-[#fbfbfb] to-transparent">
        {liveState?.queue && liveState.queue.length > 0 && (
          <div className="mb-2 space-y-1.5">
            {liveState.queue.map((item) => (
              <QueuedMessageRow
                key={item.id}
                item={item}
                allBots={allBots}
                onSteerQueue={onSteerQueue}
                onInterruptQueue={onInterruptQueue}
                onCancelQueue={onCancelQueue}
                onSaveEdit={onEditQueue}
                onPreviewFullText={(it) => setPreviewQueueId(it.id)}
                onOpenLightbox={(images, idx) => setLightbox({ images, index: idx })}
              />
            ))}
          </div>
        )}

        <Composer
          disabled={!activeBot}
          sending={sending}
          pendingCount={pendingFiles.length}
          running={Boolean(liveState?.running)}
          attachError={attachError}
          placeholder={
            liveState?.running
              ? `给 ${activeBot?.name || '智能体'} 发消息（排队）`
              : `给 ${activeBot?.name || '智能体'} 发消息`
          }
          onSend={handleSendText}
          onFiles={(files) => void addFiles(files)}
          attachments={
            pendingFiles.length > 0 ? (
              <ul className="flex flex-wrap gap-1.5 px-1 pb-2">
              {pendingFiles.map((item) => {
                const imagePendingFiles = pendingFiles.filter((f) => f.kind === 'image' && f.previewUrl);
                const imageIndex = imagePendingFiles.findIndex((f) => f.id === item.id);
                return (
                <li key={item.id} className="flex items-center gap-1.5 max-w-full rounded-xl border border-zinc-200 bg-zinc-50 pl-1 pr-1 py-1">
                  {item.previewUrl ? (
                    <Hint label="点击查看大图">
                      <button
                        type="button"
                        onClick={() => {
                          if (imageIndex >= 0) {
                            setLightbox({ entryId: 'pending', index: imageIndex });
                          }
                        }}
                        className="cursor-zoom-in block flex-shrink-0"
                        aria-label={`查看图片 ${item.file.name}`}
                      >
                        <img src={item.previewUrl} alt="" className="w-8 h-8 rounded-lg object-cover hover:opacity-90 transition-opacity" />
                      </button>
                    </Hint>
                  ) : (
                    <span className="w-8 h-8 rounded-lg bg-zinc-200 text-zinc-500 flex items-center justify-center">
                      <FileText className="w-3.5 h-3.5" />
                    </span>
                  )}
                  <span className="truncate max-w-[160px] text-[11px] text-zinc-700">{item.file.name}</span>
                  {item.shrunk && (
                    <Hint label={`已自动等比压缩到 ${MAX_IMAGE_EDGE}px 以内`}>
                      <span
                        className="shrink-0 rounded-full bg-emerald-50 px-1 text-[10px] leading-4 text-emerald-700"
                      >
                        已压缩
                      </span>
                    </Hint>
                  )}
                  <button
                    type="button"
                    onClick={() => removePending(item.id)}
                    className="w-5 h-5 rounded-full flex items-center justify-center text-zinc-400 hover:text-zinc-700 hover:bg-zinc-200"
                    aria-label={`移除 ${item.file.name}`}
                  >
                    <X className="w-3 h-3" />
                  </button>
                </li>
              );
            })}
            </ul>
            ) : null
          }
          modelSelector={
            <ModelSelector
              activeBot={activeBot}
              availableModels={availableModels}
              onUpdateBot={onUpdateBot}
            />
          }
        />

        <div className="flex items-center justify-end text-[10.5px] text-zinc-400 px-2 sm:px-4 pt-1.5 select-none">
          <span>
            <span className="hidden sm:inline">
              {liveState?.running
                ? 'Enter 排队，Shift+Enter 换行'
                : 'Enter 发送，Shift+Enter 换行'}
              <span className="mx-1.5">·</span>
            </span>
            <span>长文本粘贴会存成文件</span>
          </span>
        </div>
      </div>
    </div>

    {/* 右侧折叠面板 (Inspector: 底座监控、定时任务、活跃任务、历史话题、记忆与能力) */}
    <RightTaskPanel
      open={rightPanelOpen}
      onClose={() => updateRightPanelOpen(false)}
      tasks={tasks}
      schedules={schedules}
      allBots={allBots}
      activeBot={activeBot}
      liveState={liveState}
      availableModels={availableModels}
      conversationId={liveState?.conversationId || entries[0]?.conversationId || null}
      onSelectTask={(task) => {
        setCurrentHandoffTask(task);
        setHandoffOpen(true);
      }}
      onCreateSchedule={() => {
        setEditingSchedule(null);
        setScheduleModalOpen(true);
      }}
      onEditSchedule={(schedule) => {
        setEditingSchedule(schedule);
        setScheduleModalOpen(true);
      }}
      onOpenScheduleRuns={(schedule) => {
        setRunsDialogTarget({ scheduleId: schedule.id, runId: null });
      }}
      onToggleScheduleEnabled={onToggleScheduleEnabled}
      onRunScheduleNow={onRunScheduleNow}
      onCancelScheduleRun={onCancelScheduleRun}
      onDeleteSchedule={onDeleteSchedule}
      topicsPanel={topicsPanel}
    />
  </div>

  {/* 新建 / 编辑定时任务弹窗 */}
      <ScheduleTaskModal
        open={scheduleModalOpen}
        onOpenChange={setScheduleModalOpen}
        bot={activeBot}
        editingSchedule={editingSchedule}
        defaultTimezone={defaultTimezone}
        onSave={async (payload, existingId) => {
          await onSaveSchedule?.(payload, existingId);
        }}
      />

      {/* 定时任务历史运行记录与后台日志弹窗 */}
      <ScheduleRunsDialog
        open={runsDialogSchedule !== null}
        onOpenChange={(next) => {
          if (!next) setRunsDialogTarget(null);
        }}
        schedule={runsDialogSchedule}
        initialRunId={runsDialogTarget?.runId ?? null}
        allBots={allBots}
        onSelectBot={onSelectBot}
        onRunNow={onRunScheduleNow}
      />

  {/* 跨智能体消息往来弹窗 */}
      <BotHandoffDialog
        open={handoffOpen}
        onOpenChange={setHandoffOpen}
        task={currentHandoffTask}
        fromBot={allBots.find((b) => b.id === currentHandoffTask?.fromBotId) || null}
        toBot={allBots.find((b) => b.id === currentHandoffTask?.toBotId) || null}
        allBots={allBots}
        onOpenBot={onSelectBot}
      />
      {/* 队列消息全文预览弹窗 */}
      <TextPreviewDialog
        open={previewQueueItem !== null}
        onOpenChange={(next) => {
          if (!next) setPreviewQueueId(null);
        }}
        title={previewQueueItem?.mode === 'steer' ? '干预中消息' : '排队中消息'}
        content={previewQueueItem?.text ?? ''}
        images={(previewQueueItem?.attachments ?? [])
          .filter((item) => item.kind === 'image' && item.url)
          .map((item) => ({ name: item.name, url: item.url }))}
      />
      {/* 图片大图：用户消息与队列缩略图共用，index 是「该条消息全部图片」里的下标 */}
      <ImageLightbox
        images={lightboxImages}
        index={lightbox?.index ?? null}
        onIndexChange={(next) =>
          setLightbox((current) => (current === null || next === null ? null : { ...current, index: next }))
        }
      />
      {/* Bot 间消息全文：点折叠行打开，正文走 MessageRenderer（markdown / 代码块） */}
      <MessageDialog
        open={previewCompaction !== null}
        onOpenChange={(next) => {
          if (!next) setPreviewCompaction(null);
        }}
        title="上下文压缩摘要"
        content={previewCompaction?.text ?? ''}
        allBots={allBots}
        onSelectBot={onSelectBot}
      />
      <MessageDialog
        open={previewBotMessage !== null}
        onOpenChange={(next) => {
          if (!next) setPreviewBotMessage(null);
        }}
        title={previewBotMessage ? describeBotMessageTitle(previewBotMessage) : ''}
        content={previewBotMessage?.text ?? ''}
        allBots={allBots}
        onSelectBot={onSelectBot}
      />
      {/* 「新话题」二次确认：不是删数据，是清上下文，所以用 warning 而不是 danger。 */}
      <ConfirmDialog
        open={confirmResetOpen}
        onOpenChange={setConfirmResetOpen}
        variant="warning"
        title="开启新话题？"
        description={
          <>
            <span className="block">· 当前上下文会被清空，Bot 不再记得这之前的对话。</span>
            <span className="block">· 聊天记录不会被删除，之后可在历史话题里回看。</span>
            <span className="block">· 记忆不受影响。</span>
          </>
        }
        confirmText="开启新话题"
        cancelText="取消"
        loading={resetting}
        onConfirm={handleConfirmReset}
      />
    </div>
  );
};
