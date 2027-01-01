import { useCallback, useEffect, useRef, useState } from 'react';
import { useI18n } from '../../../lib/i18n';
import type {
  BotConfig,
  EditableQueuedMessage,
  LiveStateView,
  MessageReply,
  QueuedEditAnchor,
  ReinsertQueueItemResult,
  SendMode,
  ThreadAttachment,
  ThreadEntry,
} from '../../../types';
import type { ChatInputBarHandle } from '../ChatInputBar';
import { restoreQueueEdit } from './queueEditRestore';

export interface QueueEditSession {
  submissionId: string;
  conversationId: string;
  botId: string;
  mode: 'steer' | 'followUp';
  original: {
    text: string;
    attachments?: ThreadAttachment[];
    reply?: MessageReply;
  };
  editingReply: MessageReply | null;
  anchor: QueuedEditAnchor;
  hasSavedDraft: boolean;
  savedDraftReply: { id: string; conversationId: string; text: string } | null;
}

export interface UseQueueEditSessionParams {
  activeBot: BotConfig | null;
  activeConversationId: string | null;
  liveState?: LiveStateView | null;
  onBeginEditQueue?: (submissionId: string) => Promise<EditableQueuedMessage>;
  onClearQueueEditDraft?: (conversationId: string) => Promise<void>;
  onReinsertQueue?: (input: {
    conversationId?: string;
    text: string;
    mode?: 'steer' | 'followUp';
    existingAttachments?: ThreadAttachment[];
    stagedUploads?: string[];
    replyToEntryId?: string;
    anchor?: QueuedEditAnchor;
    onlyIfBusy?: boolean;
  }) => Promise<ReinsertQueueItemResult>;
  onSendMessage: (
    text: string,
    mode?: SendMode,
    files?: File[],
    reply?: MessageReply,
    stagedUploads?: string[],
    existingAttachments?: ThreadAttachment[],
  ) => Promise<void>;
}

/**
 * 管理引用回复目标与排队消息编辑会话（含服务端 `pendingQueueEdit` 留底恢复与 N7 取消回插流程）。
 */
export function useQueueEditSession({
  activeBot,
  activeConversationId,
  liveState,
  onBeginEditQueue,
  onClearQueueEditDraft,
  onReinsertQueue,
  onSendMessage,
}: UseQueueEditSessionParams) {
  const { t } = useI18n();
  const composerInputRef = useRef<HTMLTextAreaElement>(null);
  const inputBarHandleRef = useRef<ChatInputBarHandle | null>(null);
  const [replyTarget, setReplyTarget] = useState<{ id: string; conversationId: string; text: string } | null>(null);
  const [editingSessions, setEditingSessions] = useState<Record<string, QueueEditSession>>({});
  const [cancellingQueueEdit, setCancellingQueueEdit] = useState(false);
  const [queueEditError, setQueueEditError] = useState<string | null>(null);
  const [queueEditIdleOpen, setQueueEditIdleOpen] = useState(false);
  /** 从服务端留底恢复过一次（提示「上次编辑未保存，已恢复」）。 */
  const [queueEditRestored, setQueueEditRestored] = useState(false);
  /** 已经恢复过的留底（`conversationId:submissionId:startedAt`）：同一条消息的两次编辑不互相顶掉。 */
  const restoredQueueEditsRef = useRef<Set<string>>(new Set());

  const activeEditSession = activeConversationId ? (editingSessions[activeConversationId] ?? null) : null;
  const activeEditSessionRef = useRef(activeEditSession);
  activeEditSessionRef.current = activeEditSession;
  const replyTargetRef = useRef(replyTarget);
  replyTargetRef.current = replyTarget;
  const activeBotRef = useRef(activeBot);
  activeBotRef.current = activeBot;

  const reply = activeEditSession
    ? (activeEditSession.editingReply ?? undefined)
    : replyTarget && replyTarget.conversationId === activeConversationId
      ? { entryId: replyTarget.id, preview: replyTarget.text.trim().slice(0, 2000) }
      : undefined;

  useEffect(() => {
    setReplyTarget(null);
    setQueueEditError(null);
    setQueueEditIdleOpen(false);
    setQueueEditRestored(false);
  }, [activeConversationId]);

  const handleReply = useCallback((entry: ThreadEntry) => {
    const editing = activeEditSessionRef.current;
    if (editing && editing.conversationId === entry.conversationId) {
      const nextReply: MessageReply = { entryId: entry.id, preview: entry.text.trim().slice(0, 2000) };
      setEditingSessions((prev) => {
        const cur = prev[editing.conversationId];
        if (!cur) return prev;
        return { ...prev, [editing.conversationId]: { ...cur, editingReply: nextReply } };
      });
    } else {
      setReplyTarget(entry);
    }
    composerInputRef.current?.focus({ preventScroll: true });
  }, []);

  const handleClearReply = useCallback(() => {
    const editing = activeEditSessionRef.current;
    if (editing) {
      setEditingSessions((prev) => {
        const cur = prev[editing.conversationId];
        if (!cur) return prev;
        return { ...prev, [editing.conversationId]: { ...cur, editingReply: null } };
      });
    } else {
      setReplyTarget(null);
    }
  }, []);

  const clearEditSession = useCallback((cid: string) => {
    setEditingSessions((prev) => {
      if (!(cid in prev)) return prev;
      const next = { ...prev };
      delete next[cid];
      return next;
    });
    setQueueEditRestored(false);
  }, []);

  /** 把一条已撤出队列的消息放进输入框并开始一次编辑会话（点「编辑」和「恢复留底」共用）。 */
  const beginEditSession = useCallback((item: EditableQueuedMessage) => {
    const bot = activeBotRef.current;
    if (!bot) return;
    const swap = inputBarHandleRef.current?.swapForQueueEdit(bot.id, {
      text: item.text,
      attachments: item.attachments,
    }) ?? { hadSavedDraft: false };
    const currentReply = replyTargetRef.current;
    const savedDraftReply =
      currentReply && currentReply.conversationId === item.conversationId
        ? { id: currentReply.id, conversationId: currentReply.conversationId, text: currentReply.text }
        : null;
    setReplyTarget(null);
    setEditingSessions((prev) => ({
      ...prev,
      [item.conversationId]: {
        submissionId: item.submissionId,
        conversationId: item.conversationId,
        botId: bot.id,
        mode: item.mode,
        original: {
          text: item.text,
          attachments: item.attachments,
          reply: item.reply,
        },
        editingReply: item.reply ?? null,
        anchor: item.anchor,
        hasSavedDraft: swap.hadSavedDraft || Boolean(savedDraftReply),
        savedDraftReply,
      },
    }));
  }, []);

  const handleStartEditQueue = useCallback(async (submissionId: string) => {
    if (!onBeginEditQueue || !activeBotRef.current) return;
    setQueueEditError(null);
    setQueueEditRestored(false);
    const item = await onBeginEditQueue(submissionId);
    beginEditSession(item);
  }, [beginEditSession, onBeginEditQueue]);

  /**
   * 重新打开会话时把服务端留底（`live.pendingQueueEdit`）恢复进输入框（N1）：响应丢失、编辑中关页面、
   * 换设备之后，那条消息已经不在队列里，只有这份留底还在。恢复后照常可以保存 / 取消编辑。
   */
  useEffect(() => {
    const pending = liveState?.pendingQueueEdit;
    const cid = activeConversationId;
    if (!pending || !cid || !activeBot) return;
    if (liveState?.conversationId && liveState.conversationId !== cid) return;
    if (editingSessions[cid]) return;
    const key = `${cid}:${pending.submissionId}:${pending.startedAt}`;
    if (restoredQueueEditsRef.current.has(key)) return;
    restoredQueueEditsRef.current.add(key);
    beginEditSession({ ...pending, conversationId: cid });
    setQueueEditRestored(true);
  }, [activeBot, activeConversationId, beginEditSession, editingSessions, liveState?.conversationId, liveState?.pendingQueueEdit]);

  const handleCancelQueueEdit = useCallback(async () => {
    const session = activeEditSessionRef.current;
    if (!session || cancellingQueueEdit || !onReinsertQueue) return;
    setQueueEditError(null);

    setCancellingQueueEdit(true);
    try {
      // N7：不再用本地 `liveState.running` 预判「智能体已空闲」。服务端的判据是 `running || queue.length > 0`，
      // 队列里还有消息时会话并不空，预判会误弹询问框、让取消编辑走不完。总是先请求，只有 `idle_rejected` 才弹。
      const outcome = await restoreQueueEdit({
        session: {
          conversationId: session.conversationId,
          text: session.original.text,
          mode: session.mode,
          attachments: session.original.attachments,
          reply: session.original.reply,
          anchor: session.anchor,
        },
        reinsertQueue: onReinsertQueue,
      });
      if (outcome === 'idle_rejected') {
        setQueueEditIdleOpen(true);
        return;
      }
      inputBarHandleRef.current?.finishQueueEdit(session.botId, {
        mode: 'restore',
        cleanupCurrentStaged: true,
      });
      setReplyTarget(session.savedDraftReply);
      clearEditSession(session.conversationId);
    } catch (err) {
      setQueueEditError(t('chat.area.cancelQueueEditError', { error: err instanceof Error ? err.message : String(err) }));
    } finally {
      setCancellingQueueEdit(false);
    }
  }, [cancellingQueueEdit, clearEditSession, onReinsertQueue, t]);

  const handleQueueEditIdleKeep = useCallback(() => {
    const session = activeEditSessionRef.current;
    if (!session) return;
    void onClearQueueEditDraft?.(session.conversationId)?.catch(() => undefined);
    inputBarHandleRef.current?.finishQueueEdit(session.botId, { mode: 'keep-current' });
    setReplyTarget(
      session.editingReply
        ? { id: session.editingReply.entryId, conversationId: session.conversationId, text: session.editingReply.preview }
        : null,
    );
    clearEditSession(session.conversationId);
  }, [clearEditSession, onClearQueueEditDraft]);

  const handleQueueEditIdleDiscard = useCallback(() => {
    const session = activeEditSessionRef.current;
    if (!session) return;
    void onClearQueueEditDraft?.(session.conversationId)?.catch(() => undefined);
    inputBarHandleRef.current?.finishQueueEdit(session.botId, {
      mode: 'restore',
      cleanupCurrentStaged: true,
    });
    setReplyTarget(session.savedDraftReply);
    clearEditSession(session.conversationId);
  }, [clearEditSession, onClearQueueEditDraft]);

  const handleSendReply = useCallback(async (
    text: string,
    mode?: SendMode,
    files?: File[],
    submittedReply?: MessageReply,
    stagedUploads?: string[],
    existingAttachments?: ThreadAttachment[],
  ) => {
    const session = activeEditSessionRef.current;
    if (session && onReinsertQueue) {
      setQueueEditError(null);
      await onReinsertQueue({
        conversationId: session.conversationId,
        text,
        mode: session.mode,
        existingAttachments,
        stagedUploads,
        replyToEntryId: submittedReply?.entryId,
        anchor: session.anchor,
      });
      inputBarHandleRef.current?.finishQueueEdit(session.botId, {
        mode: 'restore',
        cleanupCurrentStaged: false,
      });
      setReplyTarget(session.savedDraftReply);
      clearEditSession(session.conversationId);
      return;
    }
    await onSendMessage(text, mode, files, submittedReply, stagedUploads, existingAttachments);
    if (submittedReply) {
      setReplyTarget((current) => current?.id === submittedReply.entryId ? null : current);
    }
  }, [clearEditSession, onReinsertQueue, onSendMessage]);

  return {
    composerInputRef,
    inputBarHandleRef,
    activeEditSession,
    reply,
    cancellingQueueEdit,
    queueEditError,
    setQueueEditError,
    queueEditIdleOpen,
    setQueueEditIdleOpen,
    queueEditRestored,
    setQueueEditRestored,
    handleReply,
    handleClearReply,
    handleStartEditQueue,
    handleCancelQueueEdit,
    handleQueueEditIdleKeep,
    handleQueueEditIdleDiscard,
    handleSendReply,
  };
}
