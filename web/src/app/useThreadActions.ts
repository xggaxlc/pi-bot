import { useCallback } from 'react';
import { t } from '../lib/i18n';
import { parseExplicitUserSlashCommand } from '../../../src/contracts/thread.js';
import { api, cancelThreadFollowUp, postMessage, updateThreadTodos, type TodoMutationAction } from '../lib/api';
import { classifyFile, displayMessage } from '../lib/attachments';
import { upsertApproval } from '../lib/boardUpsert';
import { nextTopicSeqAfterLocalReset, transcriptWatermark } from '../lib/transcriptSync';
import { evictCachedTranscript } from '../lib/transcriptCache';
import { normalizeForCompare, userEntryRawText } from '../store/reducers';
import { store } from '../store/state';
import type {
  ApprovalRequest,
  BeginEditQueueItemResult,
  CompactionPolicy,
  EditableQueuedMessage,
  MessageReply,
  QueuedEditAnchor,
  ReinsertQueueItemResult,
  SendMode,
  ThreadAttachment,
  ThreadEntry,
} from '../types';
import {
  releaseTempMedia,
  setCompaction,
  setConversationId,
  setEntries,
  setEntriesCursor,
  setLiveState,
  setTopicSeq,
  setTranscriptTruncated,
} from './appStore';
import { claimTempQueueItem, createClientSubmissionId, noteClaimedQueueSubmission } from './appEventHelpers';
import { writeApprovalIncrement } from './boardSnapshot';
import { refreshTasksAndApprovals } from './useAppBootstrap';

export function useThreadActions(params: {
  activeBotId: string | null;
  conversationId: string | null;
  loadTopics: () => Promise<void>;
}) {
  const { activeBotId, conversationId, loadTopics } = params;

  const handleSendMessage = useCallback(
    async (
      text: string,
      mode?: SendMode,
      files?: File[],
      reply?: MessageReply,
      stagedUploads?: string[],
      existingAttachments?: ThreadAttachment[],
    ) => {
      if (!activeBotId) return;

      const currentLive = store.get().threads.live;
      const isRunning = Boolean(currentLive && currentLive.running);
      const chosenMode: SendMode | undefined = mode || (isRunning ? 'followUp' : undefined);
      const shown = displayMessage(
        text,
        [
          ...(existingAttachments ?? []).map((att) => ({
            name: att.name,
            kind: att.kind === 'image' ? ('image' as const) : ('text' as const),
          })),
          ...(files ?? []).map((file) => ({
            name: file.name,
            kind: classifyFile(file) === 'image' ? ('image' as const) : ('text' as const),
          })),
        ],
      );

      const parsedSlash = parseExplicitUserSlashCommand(shown);

      let tempQueueId: string | undefined;
      let clientSubmissionId: string | undefined;
      if (isRunning && chosenMode !== 'interrupt') {
        clientSubmissionId = createClientSubmissionId();
        tempQueueId = `temp-queue-${clientSubmissionId}`;
        setLiveState((prev) => {
          if (!prev) return prev;
          const currentQueue = prev.queue || [];
          return {
            ...prev,
            queue: [
              ...currentQueue,
              {
                id: tempQueueId!,
                clientSubmissionId,
                text: shown,
                mode: chosenMode === 'steer' ? 'steer' : 'followUp',
                ...(parsedSlash ? { slashCommand: parsedSlash.command } : {}),
              },
            ],
          };
        });
      } else {
        const tempImages: ThreadAttachment[] = [
          ...(existingAttachments ?? []).filter((att) => att.kind === 'image' && Boolean(att.url)),
          ...(files ?? [])
            .filter((file) => classifyFile(file) === 'image')
            .map((file) => ({
              name: file.name,
              kind: 'image' as const,
              url: URL.createObjectURL(file),
            })),
        ];
        const tempUserEntry: ThreadEntry = {
          id: `temp-${Date.now()}`,
          conversationId: conversationId || '',
          kind: 'text',
          role: 'user',
          text: parsedSlash ? parsedSlash.body : shown,
          ...(parsedSlash ? { slashCommand: parsedSlash.command } : {}),
          reply,
          ts: Date.now(),
          seq: Number.MAX_SAFE_INTEGER,
          attachments: tempImages,
        };
        setEntries((prev) => [...prev, tempUserEntry]);
        if (chosenMode === 'interrupt') {
          setLiveState((prev) => (prev ? { ...prev, running: false, partial: '', tools: [] } : prev));
        }
      }

      try {
        const res = await postMessage(activeBotId, {
          text,
          mode: chosenMode,
          threadId: conversationId || undefined,
          stagedUploads,
          existingAttachments,
          replyToEntryId: reply?.entryId,
          clientSubmissionId,
        });

        // 成功立刻用服务端 submissionId 换掉 temp，并记入短保护窗防止在途旧 SSE 将其刷没。
        if (tempQueueId && res?.submissionId) {
          const claimedId = res.submissionId;
          const claimedTemp = tempQueueId;
          setLiveState((prev) => {
            if (!prev?.queue) return prev;
            if (!prev.running) {
              return { ...prev, queue: prev.queue.filter((item) => item.id !== claimedTemp) };
            }
            const wasTempPresent = prev.queue.some((item) => item.id === claimedTemp);
            const nextQueue = claimTempQueueItem(prev.queue, claimedTemp, claimedId);
            if (wasTempPresent && nextQueue.some((item) => item.id === claimedId)) {
              noteClaimedQueueSubmission(claimedId);
            }
            return { ...prev, queue: nextQueue };
          });
        }
        if (res?.conversationId && res.conversationId !== conversationId) {
          setConversationId(res.conversationId);
        }
      } catch (err: unknown) {
        setEntries((prev) =>
          prev.filter((item) => {
            const drop =
              item.id.startsWith('temp-') &&
              normalizeForCompare(userEntryRawText(item)) === normalizeForCompare(shown);
            if (drop) releaseTempMedia(item);
            return !drop;
          }),
        );
        setLiveState((prev) => {
          if (!prev?.queue) return prev;
          return {
            ...prev,
            queue: prev.queue.filter((item) =>
              tempQueueId
                ? item.id !== tempQueueId
                : !(item.id.startsWith('temp-queue-') && normalizeForCompare(item.text) === normalizeForCompare(shown)),
            ),
          };
        });
        throw err;
      }
    },
    [activeBotId, conversationId],
  );

  const handleSteerQueue = useCallback(
    async (submissionId: string) => {
      if (!conversationId) return;
      const res = await api<{ ok: boolean }>(
        `/api/threads/${encodeURIComponent(conversationId)}/queue/${encodeURIComponent(submissionId)}/steer`,
        { method: 'POST' },
      );
      if (!res?.ok) {
        throw new Error(t('app.thread.cannotSteer'));
      }
      setLiveState((prev) => {
        if (!prev || !prev.queue) return prev;
        return {
          ...prev,
          queue: prev.queue.map((item) => (item.id === submissionId ? { ...item, mode: 'steer' as const } : item)),
        };
      });
    },
    [conversationId],
  );

  const handleCancelQueue = useCallback(
    async (submissionId: string) => {
      if (!conversationId) return;
      const res = await api<{ ok: boolean }>(
        `/api/threads/${encodeURIComponent(conversationId)}/queue/${encodeURIComponent(submissionId)}`,
        { method: 'DELETE' },
      );
      if (!res?.ok) {
        throw new Error(t('app.thread.alreadySent'));
      }
      setLiveState((prev) => {
        if (!prev || !prev.queue) return prev;
        return {
          ...prev,
          queue: prev.queue.filter((item) => item.id !== submissionId),
        };
      });
    },
    [conversationId],
  );

  const handleEditQueue = useCallback(
    async (
      submissionId: string,
      text: string,
      options?: { keepImageUrls?: string[]; removeImageNames?: string[] },
    ) => {
      if (!conversationId) return;
      const next = text.trim();
      if (!next) return;
      const res = await api<{ ok: boolean }>(
        `/api/threads/${encodeURIComponent(conversationId)}/queue/${encodeURIComponent(submissionId)}`,
        {
          method: 'PATCH',
          body: {
            text: next,
            keepImageUrls: options?.keepImageUrls,
            removeImageNames: options?.removeImageNames,
          },
        },
      );
      if (!res?.ok) {
        throw new Error(t('app.thread.cannotUpdateSent'));
      }
      setLiveState((prev) => {
        if (!prev?.queue) return prev;
        return {
          ...prev,
          queue: prev.queue.map((item) => {
            if (item.id !== submissionId) return item;
            let attachments = item.attachments;
            if (options?.keepImageUrls && attachments) {
              attachments = attachments.filter((att) => options.keepImageUrls!.includes(att.url));
            } else if (options?.removeImageNames && attachments) {
              attachments = attachments.filter((att) => !options.removeImageNames!.includes(att.name));
            }
            return { ...item, text: next, attachments };
          }),
        };
      });
    },
    [conversationId],
  );

  const handleBeginEditQueue = useCallback(
    async (submissionId: string): Promise<EditableQueuedMessage> => {
      if (!conversationId) {
        throw new Error(t('app.thread.notReady'));
      }
      const res = await api<BeginEditQueueItemResult>(
        `/api/threads/${encodeURIComponent(conversationId)}/queue/${encodeURIComponent(submissionId)}/begin-edit`,
        { method: 'POST' },
      );
      if (!res?.ok) {
        if (res && 'reason' in res && res.reason === 'already_placed') {
          throw new Error(t('app.thread.editSent'));
        }
        if (res && 'reason' in res && res.reason === 'not_editable') {
          throw new Error(t('app.thread.editUnsupported'));
        }
        throw new Error(t('app.thread.editMissing'));
      }
      setLiveState((prev) => {
        if (!prev?.queue) return prev;
        return {
          ...prev,
          queue: prev.queue.filter((item) => item.id !== submissionId),
        };
      });
      return res.item;
    },
    [conversationId],
  );

  const handleReinsertQueue = useCallback(
    async (input: {
      conversationId?: string;
      text: string;
      mode?: 'steer' | 'followUp';
      existingAttachments?: ThreadAttachment[];
      stagedUploads?: string[];
      replyToEntryId?: string;
      anchor?: QueuedEditAnchor;
      onlyIfBusy?: boolean;
    }): Promise<ReinsertQueueItemResult> => {
      const targetCid = input.conversationId || conversationId;
      if (!targetCid) {
        throw new Error(t('app.thread.notReady'));
      }
      const res = await api<ReinsertQueueItemResult>(
        `/api/threads/${encodeURIComponent(targetCid)}/queue/reinsert`,
        {
          method: 'POST',
          body: {
            text: input.text,
            mode: input.mode,
            existingAttachments: input.existingAttachments,
            stagedUploads: input.stagedUploads,
            replyToEntryId: input.replyToEntryId,
            anchor: input.anchor,
            onlyIfBusy: input.onlyIfBusy,
          },
        },
      );
      if (!res?.ok) {
        throw new Error(t('app.thread.reinsertFailed'));
      }
      return res;
    },
    [conversationId],
  );

  /**
   * 清掉「编辑中的排队消息」服务端留底（N1）：用户选了保留在输入框 / 放弃之后，这条消息不再属于队列，
   * 下次打开会话不该再被恢复一次。
   */
  const handleClearQueueEditDraft = useCallback(
    async (targetCid?: string) => {
      const cid = targetCid || conversationId;
      if (!cid) return;
      await api<{ ok: boolean }>(`/api/threads/${encodeURIComponent(cid)}/queue/edit-draft`, {
        method: 'DELETE',
      });
    },
    [conversationId],
  );

  const handleInterruptQueue = useCallback(
    async (submissionId: string) => {
      if (!conversationId) return;
      const res = await api<{ ok: boolean }>(
        `/api/threads/${encodeURIComponent(conversationId)}/queue/${encodeURIComponent(submissionId)}/interrupt`,
        { method: 'POST' },
      );
      if (!res?.ok) {
        throw new Error(t('app.thread.interruptSent'));
      }
    },
    [conversationId],
  );

  const handleSaveCompaction = useCallback(async (policy: CompactionPolicy) => {
    const saved = await api<{ compaction: CompactionPolicy }>('/api/settings', {
      method: 'PUT',
      body: { compaction: policy },
    });
    setCompaction(saved.compaction);
  }, []);

  const handleResetThread = useCallback(async (options?: { swarmAction?: 'pause' | 'cancel' }) => {
    if (!conversationId) return;
    const preResetWatermark = transcriptWatermark(store.get().threads.entries);
    await api(`/api/threads/${encodeURIComponent(conversationId)}/reset`, {
      method: 'POST',
      body: options?.swarmAction ? { swarmAction: options.swarmAction } : {},
    });
    if (store.get().threads.conversationId !== conversationId) return;
    // SSE 可能在 POST 返回前已经把新话题的 `pi.reset`（及后续条目）推过来：
    // 只清掉 reset 之前的旧条目，不把刚到达的新话题切分线抹掉。
    setEntries((prev) =>
      prev.filter((item) => item.seq > preResetWatermark && item.seq < Number.MAX_SAFE_INTEGER),
    );
    setTranscriptTruncated(false);
    setEntriesCursor(null);
    const threads = store.get().threads;
    setTopicSeq(nextTopicSeqAfterLocalReset(threads.topicSeq, threads.entries));
    evictCachedTranscript(conversationId);
    setLiveState((prev) =>
      prev && prev.conversationId === conversationId && !prev.running
        ? { ...prev, todos: undefined }
        : null,
    );
    await loadTopics();
  }, [conversationId, loadTopics]);

  const handleAbortThread = useCallback(async () => {
    if (!conversationId) return;
    try {
      await api(`/api/threads/${encodeURIComponent(conversationId)}/abort`, {
        method: 'POST',
      });
    } catch (err: unknown) {
      console.error('Abort thread failed:', err);
    }
  }, [conversationId]);

  const handleDecideApproval = useCallback(async (id: string, decision: 'allow' | 'deny' | 'always') => {
    try {
      const updated = await api<ApprovalRequest>(`/api/approvals/${encodeURIComponent(id)}`, {
        method: 'POST',
        body: { decision },
      });
      // 记账入口：审批决定本身也是一条「本地真相」，看板快照在途时不许被旧快照盖回 pending（#657）。
      if (updated?.id) writeApprovalIncrement(updated.id, (prev) => upsertApproval(prev, updated));
    } catch (err: unknown) {
      if ((err as { status?: number })?.status === 409) {
        // 409 = 这条审批已被别处处理：重读一遍队列与看板。走 `refreshTasksAndApprovals`（带「只认最新一发」
        // 序号守卫）而不是裸 `writeApprovals(rows)` —— 后者是一次无条件整表替换，和任何在途刷新互相盖。
        void refreshTasksAndApprovals().catch(() => {});
      }
      console.error(`审批操作失败:`, err);
      throw err;
    }
  }, []);

  const handleUpdateTodos = useCallback(
    async (action: TodoMutationAction, id?: string) => {
      const threads = store.get().threads;
      const targetCid = conversationId || threads.conversationId || threads.live?.conversationId;
      if (!targetCid) return;
      const beforeTodos = threads.live?.todos;
      const res = await updateThreadTodos(targetCid, { action, id });
      const activeCid = store.get().threads.conversationId;
      if (activeCid !== null && activeCid !== targetCid) return;
      if (activeCid === null && store.get().threads.live === null) return;
      setLiveState((prev) => {
        if (!prev) return prev;
        if (prev.conversationId && prev.conversationId !== targetCid) return prev;
        if (prev.todos !== beforeTodos) return prev;
        return {
          ...prev,
          todos: res.todos.length > 0 ? res.todos : undefined,
        };
      });
    },
    [conversationId],
  );

  const handleCancelFollowUp = useCallback(
    async (followUpId: string) => {
      const threads = store.get().threads;
      const targetCid = conversationId || threads.conversationId || threads.live?.conversationId;
      if (!targetCid) return;
      const beforeFollowUps = threads.live?.followUps;
      const res = await cancelThreadFollowUp(targetCid, followUpId);
      const activeCid = store.get().threads.conversationId;
      if (activeCid !== null && activeCid !== targetCid) return;
      if (activeCid === null && store.get().threads.live === null) return;
      setLiveState((prev) => {
        if (!prev) return prev;
        if (prev.conversationId && prev.conversationId !== targetCid) return prev;
        if (prev.followUps === beforeFollowUps) {
          return {
            ...prev,
            followUps: res.followUps.length > 0 ? res.followUps : undefined,
          };
        }
        if (!prev.followUps?.some((item) => item.id === followUpId)) return prev;
        const filtered = prev.followUps.filter((item) => item.id !== followUpId);
        return {
          ...prev,
          followUps: filtered.length > 0 ? filtered : undefined,
        };
      });
    },
    [conversationId],
  );

  return {
    handleSendMessage,
    handleSteerQueue,
    handleCancelQueue,
    handleBeginEditQueue,
    handleClearQueueEditDraft,
    handleReinsertQueue,
    handleEditQueue,
    handleInterruptQueue,
    handleSaveCompaction,
    handleResetThread,
    handleAbortThread,
    handleDecideApproval,
    handleUpdateTodos,
    handleCancelFollowUp,
  };
}
