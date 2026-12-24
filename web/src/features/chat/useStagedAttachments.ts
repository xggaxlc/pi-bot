import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ThreadAttachment } from '../../types';
import { deleteStagedUpload, stageUpload } from '../../lib/api';
import { prepareAttachments } from '../../lib/prepareAttachments';
import {
  applyPreparedAttachments,
  isBlobPreviewUrl,
  pendingFromExistingAttachment,
  stageIncomingFiles,
  type PendingAttachment,
} from '../../lib/attachmentQueue';
import { readDraft, writeDraft } from '../../lib/drafts';
import { sendErrorMessage } from '../../lib/sendError';
import {
  EMPTY_ATTACHMENTS,
  NO_BOT_BUCKET,
  readAttachments,
  removeAttachment,
  shouldCleanupStagedOnPageHide,
  takeAttachments,
  writeAttachments,
  type AttachmentBuckets,
} from '../../lib/pendingAttachments';
import { t } from '../../lib/i18n';

/** 共享的空数组：`retryableFiles` 的初值，省掉每次渲染一个新引用。 */
const EMPTY_FILES: readonly File[] = [];

interface ComposerTextHandle {
  getText: () => string;
  setText: (nextText: string, options?: { focus?: boolean }) => void;
}

interface QueueEditHandle {
  swapForQueueEdit: (
    botId: string,
    next: { text: string; attachments?: readonly ThreadAttachment[] },
  ) => { hadSavedDraft: boolean };
  finishQueueEdit: (
    botId: string,
    options: { mode: 'restore' | 'keep-current'; cleanupCurrentStaged?: boolean },
  ) => void;
}

export interface TakenForSend {
  snapshot: readonly PendingAttachment[];
  stagedUploads: string[];
  existingAttachments: ThreadAttachment[];
  uploadFiles: File[];
}

/**
 * 待发附件：按 Bot 分桶、准备、暂存上传、删除、发送时摘走、失败放回。
 * 排队编辑会把「当前草稿的附件」和文字一起藏进 `stashedDraftsRef`，所以换手也放在这里。
 */
export function useStagedAttachments(params: {
  activeBotId: string | undefined;
  composerHandleRef: React.RefObject<ComposerTextHandle | null>;
  inputBarHandleRef?: React.MutableRefObject<QueueEditHandle | null>;
}): {
  pendingFiles: readonly PendingAttachment[];
  attachError: string;
  setAttachError: React.Dispatch<React.SetStateAction<string>>;
  retryableFiles: readonly File[];
  retryPrepare: () => void;
  addFiles: (list: File[], directories?: string[]) => Promise<void>;
  removePending: (id: string) => void;
  retryUpload: (id: string) => void;
  brokenPreviews: Record<string, true>;
  markPreviewBroken: (id: string) => void;
  currentBotIdRef: React.MutableRefObject<string | undefined>;
  mountedRef: React.MutableRefObject<boolean>;
  takeForSend: (botId: string | undefined) => TakenForSend;
  commitSentAttachments: (snapshot: readonly PendingAttachment[]) => void;
  rollbackSend: (botId: string | undefined, snapshot: readonly PendingAttachment[]) => void;
} {
  const { activeBotId, composerHandleRef, inputBarHandleRef } = params;

  /**
   * 待发附件按 Bot 分开存（`Map<botId, 附件[]>`），见 `lib/pendingAttachments.ts`。
   * `ChatInputBar` 切换 Bot 时不会卸载，所以放组件单份 `useState` 会让 A 里拖进来的文件跑到 B 上。
   * 只存内存、不写 `localStorage`：`File` 不可序列化，刷新后丢是正确行为。
   * 桶是唯一真相，`pendingFiles` 只是「当前 Bot 那个桶」的视图。
   */
  const bucketsRef = useRef<AttachmentBuckets<PendingAttachment>>(new Map());
  const [pendingFiles, setPendingFiles] = useState<readonly PendingAttachment[]>(EMPTY_ATTACHMENTS);
  /** 当前 `pendingFiles` 是谁的。切换时靠它判断要不要换手。 */
  const currentBotIdRef = useRef<string | undefined>(activeBotId);
  const [attachError, setAttachError] = useState('');
  /**
   * 解码超时（不是坏图、也不是超限）的文件：给「重试解码」按钮用。
   *
   * (#548 review A2) 超时后这张卡片会被摘掉（闸门随之放开，见 A3），但没有它用户就只能自己回想
   * 「刚才选的是哪一张」再回相册找一遍 —— 原地重试是超时这种**可恢复**失败该给的出口。
   */
  const [retryableFiles, setRetryableFiles] = useState<readonly File[]>(EMPTY_FILES);
  const [brokenPreviews, setBrokenPreviews] = useState<Record<string, true>>({});
  const uploadControllersRef = useRef<Map<string, AbortController>>(new Map());
  const stashedDraftsRef = useRef<Map<string, { text: string; attachments: PendingAttachment[] }>>(new Map());
  /** 卸载后迟到的准备结果不许再写回桶（桶已经清空，写回去只会漏 Object URL）。 */
  const mountedRef = useRef(true);


  // 换了 Bot：当前那份列表在每次改动时就已经写回它自己的 key 了，这里只负责载入新 Bot 的列表。
  // layout effect 在绘制前跑，界面上不会先闪一下上一个 Bot 的附件（与 Composer 的草稿换手一致）。
  useLayoutEffect(() => {
    const previous = currentBotIdRef.current;
    if (previous === activeBotId) return;
    currentBotIdRef.current = activeBotId;
    setAttachError('');
    setPendingFiles(readAttachments(bucketsRef.current, activeBotId));
  }, [activeBotId]);

  const cleanupAllStaged = useCallback(() => {
    for (const ctrl of uploadControllersRef.current.values()) {
      ctrl.abort();
    }
    uploadControllersRef.current.clear();
    for (const [bucketBotId, items] of bucketsRef.current.entries()) {
      if (bucketBotId === NO_BOT_BUCKET) continue;
      for (const item of items) {
        if (item.stageId) {
          void deleteStagedUpload(bucketBotId, item.stageId, { keepalive: true }).catch(() => undefined);
        }
      }
    }
    for (const [stashedBotId, draft] of stashedDraftsRef.current.entries()) {
      for (const item of draft.attachments) {
        if (item.stageId) {
          void deleteStagedUpload(stashedBotId, item.stageId, { keepalive: true }).catch(() => undefined);
        }
      }
    }
  }, []);

  // 页面关闭或非 bfcache 离开时，尽力用 keepalive DELETE 清理已暂存但未发送的附件；
  // `persisted === true` 代表进入往返缓存，恢复后附件仍在界面上，不能删除服务端暂存。
  useEffect(() => {
    const onPageHide = (event: PageTransitionEvent) => {
      if (!shouldCleanupStagedOnPageHide(event)) return;
      cleanupAllStaged();
    };
    window.addEventListener('pagehide', onPageHide);
    return () => {
      window.removeEventListener('pagehide', onPageHide);
    };
  }, [cleanupAllStaged]);

  // 卸载才回收：切走时**不能** revoke（切回来预览还得能用），但组件都没了就没处显示，
  // 留着只会泄漏 blob。老实现完全没有这一步，等于每次切会话/退出都漏一批 Object URL。
  useEffect(() => {
    // React 18 StrictMode 在开发环境会 mount → unmount → 再 mount：挂载时置回 true，
    // 否则重挂之后 addFiles 里那次 `mountedRef` 判断会把所有准备结果都丢掉。
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      cleanupAllStaged();
      for (const items of bucketsRef.current.values()) {
        for (const item of items) {
          if (isBlobPreviewUrl(item.previewUrl)) URL.revokeObjectURL(item.previewUrl!);
        }
      }
      bucketsRef.current.clear();
      for (const draft of stashedDraftsRef.current.values()) {
        for (const item of draft.attachments) {
          if (isBlobPreviewUrl(item.previewUrl)) URL.revokeObjectURL(item.previewUrl!);
        }
      }
      stashedDraftsRef.current.clear();
    };
  }, [cleanupAllStaged]);

  const updatePendingItem = useCallback(
    (botId: string | undefined, itemId: string, patch: Partial<PendingAttachment>): boolean => {
      const current = readAttachments(bucketsRef.current, botId);
      const idx = current.findIndex((item) => item.id === itemId);
      if (idx >= 0) {
        const updated = current.map((item, i) => (i === idx ? { ...item, ...patch } : item));
        bucketsRef.current = writeAttachments(bucketsRef.current, botId, updated);
        if (currentBotIdRef.current === botId) setPendingFiles(updated);
        return true;
      }
      if (botId) {
        const stashed = stashedDraftsRef.current.get(botId);
        if (stashed) {
          const stashedIdx = stashed.attachments.findIndex((item) => item.id === itemId);
          if (stashedIdx >= 0) {
            stashed.attachments = stashed.attachments.map((item, i) =>
              i === stashedIdx ? { ...item, ...patch } : item,
            );
            return true;
          }
        }
      }
      return false;
    },
    [],
  );

  const startStageUpload = useCallback(
    async (botId: string, itemId: string, file: File) => {
      uploadControllersRef.current.get(itemId)?.abort();
      const ctrl = new AbortController();
      uploadControllersRef.current.set(itemId, ctrl);
      let lastPct = -1;

      try {
        const res = await stageUpload(botId, file, {
          signal: ctrl.signal,
          onProgress: (loaded, total) => {
            const pct = total > 0 ? Math.min(99, Math.round((loaded / total) * 100)) : 0;
            if (pct === lastPct) return;
            lastPct = pct;
            updatePendingItem(botId, itemId, { progress: pct });
          },
        });
        const stillExists = updatePendingItem(botId, itemId, {
          uploadStatus: 'ready',
          progress: 100,
          stageId: res.stageId,
          uploadError: undefined,
        });
        if (!stillExists) {
          void deleteStagedUpload(botId, res.stageId).catch(() => undefined);
        }
      } catch (error) {
        if (ctrl.signal.aborted) return;
        const message = sendErrorMessage(error);
        updatePendingItem(botId, itemId, {
          uploadStatus: 'error',
          uploadError: message,
        });
      } finally {
        if (uploadControllersRef.current.get(itemId) === ctrl) {
          uploadControllersRef.current.delete(itemId);
        }
      }
    },
    [updatePendingItem],
  );

  const addFiles = useCallback(async (list: File[], directories: string[] = []) => {
    if (list.length === 0 && directories.length === 0) return;
    // 附件记在「拖进来那一刻」正在看的 Bot 名下：下面要 await 读文件/压缩图片，期间用户可能已经切走，
    // 不能让别的 Bot 的输入框长出这批附件来。
    const botId = activeBotId;
    if (!botId) {
      setAttachError(t('chat.attach.selectBotFirst'));
      return;
    }
    const isCurrent = () => currentBotIdRef.current === botId;
    setAttachError('');

    // 第一段（同步）：立刻入列。手机上一张 12MP 照片要 3–10 秒才能解码 + 重编码完，
    // 这段时间必须有缩略图 + 「处理中」——老实现是「全部准备完再入列」，用户看到的就是没反应。
    // id 与 previewUrl 在这里定死，第二段只换 `file`/`kind`/`shrunk`，缩略图不会闪一下再重载。
    const existingFiles = readAttachments(bucketsRef.current, botId).map((item) => item.file);
    const staged = stageIncomingFiles(bucketsRef.current, botId, list);
    bucketsRef.current = staged.buckets;
    if (staged.entries.length > 0 && isCurrent()) {
      setPendingFiles(readAttachments(bucketsRef.current, botId));
    }

    // 第二段（异步）：逐文件准备仍委托给 prepareAttachments 纯逻辑：
    // 执行 classifyAttachmentWithReadCheck、materializeReadableFile、probeFileReadable、大文件切片探测、图片压缩及待发总量拦截。
    try {
      const { prepared, errorMessage, retryable } = await prepareAttachments(list, {
        existingFiles,
        directories,
      });
      if (!mountedRef.current) {
        // 组件已经卸载：桶也被清了，别把结果写回去（只会漏一批 Object URL）。
        for (const entry of staged.entries) {
          if (isBlobPreviewUrl(entry.previewUrl)) URL.revokeObjectURL(entry.previewUrl!);
        }
        return;
      }

      if (isCurrent()) {
        setRetryableFiles(retryable.map((item) => item.file));
        if (errorMessage) {
          setAttachError((prev) => (prev && prev !== errorMessage ? `${prev} ${errorMessage}` : errorMessage));
        }
      }

      const applied = applyPreparedAttachments(bucketsRef.current, botId, staged.entries, prepared);
      bucketsRef.current = applied.buckets;
      if (isCurrent()) setPendingFiles(applied.items);
      // 准备完成后才起 staging 上传（`uploadStatus`/`progress` 语义不变：仍从 0% 开始）。
      for (const entry of applied.accepted) {
        void startStageUpload(botId, entry.id, entry.file);
      }
    } catch (error) {
      // 准备阶段整体失败（例如压缩模块加载失败）：不能把「处理中」永远挂在界面上。
      const applied = applyPreparedAttachments(bucketsRef.current, botId, staged.entries, []);
      bucketsRef.current = applied.buckets;
      if (isCurrent()) {
        setPendingFiles(applied.items);
        setRetryableFiles(EMPTY_FILES);
        const message = sendErrorMessage(error);
        setAttachError((prev) => (prev && prev !== message ? `${prev} ${message}` : message));
      }
    }
  }, [activeBotId, startStageUpload]);

  /**
   * 「重试解码」：拿上一轮因为解码超时被摘掉的原文件，原样再走一遍 `addFiles`。
   *
   * 不要求用户删掉重选 —— 超时是设备/编码的偶然（同一张图第二次常常就解开了，见 `imageShrink` 里
   * 「换 `<img>` 解码器再试一次」那段），把重试的代价压到一次点击。
   */
  const retryPrepare = useCallback(() => {
    const files = retryableFiles;
    if (files.length === 0) return;
    setRetryableFiles(EMPTY_FILES);
    setAttachError('');
    void addFiles([...files]);
  }, [addFiles, retryableFiles]);

  const removePending = useCallback((id: string) => {
    const botId = currentBotIdRef.current;
    const activeCtrl = uploadControllersRef.current.get(id);
    if (activeCtrl) {
      activeCtrl.abort();
      uploadControllersRef.current.delete(id);
    }
    const { buckets, removed, items } = removeAttachment(bucketsRef.current, botId, id);
    bucketsRef.current = buckets;
    // 只有这里（用户显式移除）和「发送成功」「组件卸载」回收 Object URL。去重：从桶里摘掉后
    // 它就再也不会被 revoke 第二次，别在这里之外再对同一份 previewUrl 调 revoke。
    if (isBlobPreviewUrl(removed?.previewUrl)) URL.revokeObjectURL(removed!.previewUrl!);
    if (removed?.stageId && botId) {
      void deleteStagedUpload(botId, removed.stageId).catch(() => undefined);
    }
    if (currentBotIdRef.current === botId) setPendingFiles(items);
  }, []);

  const retryUpload = useCallback(
    (id: string) => {
      const botId = currentBotIdRef.current;
      if (!botId) return;
      const item = readAttachments(bucketsRef.current, botId).find((entry) => entry.id === id);
      if (!item) return;
      setAttachError('');
      updatePendingItem(botId, id, { uploadStatus: 'uploading', progress: 0, uploadError: undefined });
      void startStageUpload(botId, id, item.file);
    },
    [startStageUpload, updatePendingItem],
  );

  const takeForSend = useCallback((botId: string | undefined): TakenForSend => {
    // 先把这个 Bot 的列表从桶里摘出来：成功就回收，失败原样放回**这个** Bot（不落到别人头上）。
    const taken = takeAttachments(bucketsRef.current, botId);
    bucketsRef.current = taken.buckets;
    const snapshot = taken.taken;
    const stagedUploads = snapshot.map((item) => item.stageId).filter((id): id is string => Boolean(id));
    const existingAttachments = snapshot
      .map((item) => item.existingAttachment)
      .filter((att): att is ThreadAttachment => Boolean(att));
    const uploadFiles = snapshot.filter((item) => !item.existingAttachment).map((item) => item.file);
    if (currentBotIdRef.current === botId) setPendingFiles([]);
    setAttachError('');
    return { snapshot, stagedUploads, existingAttachments, uploadFiles };
  }, []);

  const commitSentAttachments = useCallback((snapshot: readonly PendingAttachment[]) => {
    for (const item of snapshot) {
      if (isBlobPreviewUrl(item.previewUrl)) URL.revokeObjectURL(item.previewUrl!);
    }
  }, []);

  const rollbackSend = useCallback((botId: string | undefined, snapshot: readonly PendingAttachment[]) => {
    bucketsRef.current = writeAttachments(bucketsRef.current, botId, snapshot);
    if (currentBotIdRef.current === botId) setPendingFiles(snapshot);
  }, []);

  useEffect(() => {
    if (!inputBarHandleRef) return;
    inputBarHandleRef.current = {
      swapForQueueEdit: (botId, next) => {
        const isCurrent = currentBotIdRef.current === botId;
        const prevText = isCurrent
          ? (composerHandleRef.current?.getText() ?? readDraft(botId))
          : readDraft(botId);
        const taken = takeAttachments(bucketsRef.current, botId);
        bucketsRef.current = taken.buckets;
        const prevStashed = stashedDraftsRef.current.get(botId);
        if (prevStashed) {
          for (const item of prevStashed.attachments) {
            if (isBlobPreviewUrl(item.previewUrl)) URL.revokeObjectURL(item.previewUrl!);
            if (item.stageId) void deleteStagedUpload(botId, item.stageId).catch(() => undefined);
          }
        }
        stashedDraftsRef.current.set(botId, { text: prevText, attachments: taken.taken });

        const existingItems = (next.attachments ?? []).map((att, idx) =>
          pendingFromExistingAttachment(att, idx),
        );
        bucketsRef.current = writeAttachments(bucketsRef.current, botId, existingItems);
        if (isCurrent) {
          setPendingFiles(existingItems);
          setAttachError('');
          composerHandleRef.current?.setText(next.text, { focus: true });
        } else {
          writeDraft(botId, next.text);
        }
        return {
          hadSavedDraft: prevText.trim().length > 0 || taken.taken.length > 0,
        };
      },
      finishQueueEdit: (botId, options) => {
        const stashed = stashedDraftsRef.current.get(botId);
        stashedDraftsRef.current.delete(botId);
        const isCurrent = currentBotIdRef.current === botId;

        if (options.mode === 'keep-current') {
          if (stashed) {
            for (const item of stashed.attachments) {
              uploadControllersRef.current.get(item.id)?.abort();
              uploadControllersRef.current.delete(item.id);
              if (isBlobPreviewUrl(item.previewUrl)) URL.revokeObjectURL(item.previewUrl!);
              if (item.stageId) void deleteStagedUpload(botId, item.stageId).catch(() => undefined);
            }
          }
          return;
        }

        if (options.cleanupCurrentStaged) {
          const taken = takeAttachments(bucketsRef.current, botId);
          bucketsRef.current = taken.buckets;
          for (const item of taken.taken) {
            uploadControllersRef.current.get(item.id)?.abort();
            uploadControllersRef.current.delete(item.id);
            if (isBlobPreviewUrl(item.previewUrl)) URL.revokeObjectURL(item.previewUrl!);
            if (item.stageId) void deleteStagedUpload(botId, item.stageId).catch(() => undefined);
          }
        }

        const restoreFiles = stashed?.attachments ?? [];
        const restoreText = stashed?.text ?? '';
        bucketsRef.current = writeAttachments(bucketsRef.current, botId, restoreFiles);
        if (isCurrent) {
          setPendingFiles(restoreFiles);
          setAttachError('');
          composerHandleRef.current?.setText(restoreText, { focus: Boolean(restoreText) });
        } else {
          writeDraft(botId, restoreText);
        }
      },
    };
    return () => {
      if (inputBarHandleRef) inputBarHandleRef.current = null;
    };
  }, [inputBarHandleRef]);

  const markPreviewBroken = useCallback((id: string) => {
    setBrokenPreviews((prev) => (prev[id] ? prev : { ...prev, [id]: true }));
  }, []);

  return {
    pendingFiles,
    attachError,
    setAttachError,
    retryableFiles,
    retryPrepare,
    addFiles,
    removePending,
    retryUpload,
    brokenPreviews,
    markPreviewBroken,
    currentBotIdRef,
    mountedRef,
    takeForSend,
    commitSentAttachments,
    rollbackSend,
  };
}
