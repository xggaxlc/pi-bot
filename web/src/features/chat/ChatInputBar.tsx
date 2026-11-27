import React, { useState, useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { BotConfig, MessageReply, ModelInfo, SendMode, SkillCatalog, SkillEntry, ThreadAttachment } from '../../types';
import { Composer } from './Composer';
import { ModelSelector } from '../../components/ModelSelector';
import { Hint } from '../../components/Tooltip';
import { FileText, Image as ImageIcon, RotateCcw, X } from 'lucide-react';
import { api, deleteStagedUpload, stageUpload } from '../../lib/api';
import { activeSkillsFromCatalog } from '../../lib/slashCommands';
import type { ResolvedExtensionCommand } from '../../lib/extensionCommands';
import { prepareAttachments } from '../../lib/prepareAttachments';
import {
  canBrowserPreviewImage,
  MAX_IMAGE_EDGE,
  type AttachmentKind,
} from '../../lib/attachments';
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

const EMPTY_SKILLS: SkillEntry[] = [];
const EMPTY_EXT_COMMANDS: readonly ResolvedExtensionCommand[] = [];

interface PendingAttachment {
  id: string;
  file: File;
  kind: AttachmentKind;
  previewUrl?: string;
  shrunk?: boolean;
  uploadStatus: 'uploading' | 'ready' | 'error';
  progress: number;
  stageId?: string;
  uploadError?: string;
}

export interface ChatInputBarProps {
  activeBot: BotConfig | null;
  availableModels: ModelInfo[];
  onUpdateBot: (botId: string, patch: Partial<BotConfig>) => Promise<void>;
  onSendMessage: (
    text: string,
    mode?: SendMode,
    files?: File[],
    reply?: MessageReply,
    stagedUploads?: string[],
  ) => Promise<void>;
  inputRef?: React.RefObject<HTMLTextAreaElement>;
  reply?: MessageReply;
  running?: boolean;
  onAbort?: () => Promise<void> | void;
  onOpenLightbox?: (images: ThreadAttachment[], index: number) => void;
  onBeforeSend?: () => void;
  /** 打开设置的「模型厂商」页：没配模型时引导卡上的按钮用它（G-14）。 */
  onOpenProviders?: () => void;
  /** 斜杠快捷命令回调 */
  onSlashNewTopic?: () => void;
  onSlashStopAll?: () => void;
  onSlashSchedule?: () => void;
  onSlashSettings?: () => void;
  /** 当前智能体已启用扩展声明的斜杠命令 */
  extensionCommands?: readonly ResolvedExtensionCommand[];
  onRunExtensionCommand?: (command: ResolvedExtensionCommand, args: string) => Promise<void> | void;
  prefillRequest?: { seq: number; text: string } | null;
}

export const ChatInputBar: React.FC<ChatInputBarProps> = React.memo(({
  activeBot,
  availableModels,
  onUpdateBot,
  onSendMessage,
  inputRef,
  reply,
  running = false,
  onAbort,
  onOpenLightbox,
  onBeforeSend,
  onOpenProviders,
  onSlashNewTopic,
  onSlashStopAll,
  onSlashSchedule,
  onSlashSettings,
  extensionCommands = EMPTY_EXT_COMMANDS,
  onRunExtensionCommand,
  prefillRequest = null,
}) => {
  /**
   * 待发附件按 Bot 分开存（`Map<botId, 附件[]>`），见 `lib/pendingAttachments.ts`。
   * `ChatInputBar` 切换 Bot 时不会卸载，所以放组件单份 `useState` 会让 A 里拖进来的文件跑到 B 上。
   * 只存内存、不写 `localStorage`：`File` 不可序列化，刷新后丢是正确行为。
   * 桶是唯一真相，`pendingFiles` 只是「当前 Bot 那个桶」的视图。
   */
  const bucketsRef = useRef<AttachmentBuckets<PendingAttachment>>(new Map());
  const [pendingFiles, setPendingFiles] = useState<readonly PendingAttachment[]>(EMPTY_ATTACHMENTS);
  /** 当前 `pendingFiles` 是谁的。切换时靠它判断要不要换手。 */
  const currentBotIdRef = useRef<string | undefined>(activeBot?.id);
  const [attachError, setAttachError] = useState('');
  const [sending, setSending] = useState(false);
  const [brokenPreviews, setBrokenPreviews] = useState<Record<string, true>>({});
  const [skillsState, setSkillsState] = useState<{
    botId: string | undefined;
    skills: SkillEntry[];
    loading: boolean;
  }>({ botId: activeBot?.id, skills: EMPTY_SKILLS, loading: false });
  const skillsCacheRef = useRef<Map<string, SkillEntry[]>>(new Map());
  const lastSkillsFetchRef = useRef<Map<string, number>>(new Map());
  const requestSeqRef = useRef<Map<string, number>>(new Map());
  const inFlightRef = useRef<Set<string>>(new Set());
  const activeBotIdRef = useRef(activeBot?.id);
  activeBotIdRef.current = activeBot?.id;
  const uploadControllersRef = useRef<Map<string, AbortController>>(new Map());

  const loadBotSkills = useCallback(async (botId: string, showLoading: boolean) => {
    if (inFlightRef.current.has(botId)) return;
    inFlightRef.current.add(botId);
    lastSkillsFetchRef.current.set(botId, Date.now());
    const seq = (requestSeqRef.current.get(botId) ?? 0) + 1;
    requestSeqRef.current.set(botId, seq);

    if (showLoading) {
      setSkillsState((prev) => ({
        botId,
        skills: prev.botId === botId ? prev.skills : EMPTY_SKILLS,
        loading: true,
      }));
    }
    try {
      const catalog = await api<SkillCatalog>(`/api/skills/${encodeURIComponent(botId)}`);
      if (requestSeqRef.current.get(botId) !== seq) return;
      const next = activeSkillsFromCatalog(catalog);
      skillsCacheRef.current.set(botId, next);
      if (activeBotIdRef.current === botId) {
        setSkillsState({ botId, skills: next, loading: false });
      }
    } catch {
      lastSkillsFetchRef.current.delete(botId);
      if (requestSeqRef.current.get(botId) !== seq) return;
      if (activeBotIdRef.current === botId) {
        setSkillsState((prev) => ({
          botId,
          skills: prev.botId === botId ? prev.skills : EMPTY_SKILLS,
          loading: false,
        }));
      }
    } finally {
      if (requestSeqRef.current.get(botId) === seq) {
        inFlightRef.current.delete(botId);
      }
    }
  }, []);

  useEffect(() => {
    const botId = activeBot?.id;
    if (!botId) {
      setSkillsState({ botId: undefined, skills: EMPTY_SKILLS, loading: false });
      return;
    }
    const cached = skillsCacheRef.current.get(botId);
    if (cached) {
      setSkillsState({ botId, skills: cached, loading: false });
      void loadBotSkills(botId, false);
    } else {
      void loadBotSkills(botId, true);
    }
  }, [activeBot?.id, loadBotSkills]);

  const refreshSlashSkills = useCallback(() => {
    const botId = activeBotIdRef.current;
    if (!botId || inFlightRef.current.has(botId)) return;
    const lastAt = lastSkillsFetchRef.current.get(botId) ?? 0;
    if (Date.now() - lastAt < 2000) return;
    void loadBotSkills(botId, false);
  }, [loadBotSkills]);

  const currentBotId = activeBot?.id;
  const cachedForCurrent = currentBotId ? skillsCacheRef.current.get(currentBotId) : undefined;
  const visibleSkills = !currentBotId
    ? EMPTY_SKILLS
    : skillsState.botId === currentBotId
      ? skillsState.skills
      : (cachedForCurrent ?? EMPTY_SKILLS);
  const visibleSkillsLoading = !currentBotId
    ? false
    : skillsState.botId === currentBotId
      ? skillsState.loading
      : cachedForCurrent === undefined;

  // 换了 Bot：当前那份列表在每次改动时就已经写回它自己的 key 了，这里只负责载入新 Bot 的列表。
  // layout effect 在绘制前跑，界面上不会先闪一下上一个 Bot 的附件（与 Composer 的草稿换手一致）。
  useLayoutEffect(() => {
    const previous = currentBotIdRef.current;
    if (previous === activeBot?.id) return;
    currentBotIdRef.current = activeBot?.id;
    setAttachError('');
    setPendingFiles(readAttachments(bucketsRef.current, activeBot?.id));
  }, [activeBot?.id]);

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
  useEffect(() => () => {
    cleanupAllStaged();
    for (const items of bucketsRef.current.values()) {
      for (const item of items) {
        if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
      }
    }
    bucketsRef.current.clear();
  }, [cleanupAllStaged]);

  const updatePendingItem = useCallback(
    (botId: string | undefined, itemId: string, patch: Partial<PendingAttachment>): boolean => {
      const current = readAttachments(bucketsRef.current, botId);
      const idx = current.findIndex((item) => item.id === itemId);
      if (idx < 0) return false;
      const updated = current.map((item, i) => (i === idx ? { ...item, ...patch } : item));
      bucketsRef.current = writeAttachments(bucketsRef.current, botId, updated);
      if (currentBotIdRef.current === botId) setPendingFiles(updated);
      return true;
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
    const botId = activeBot?.id;
    if (!botId) {
      setAttachError('请先选择一个 Bot 再添加附件');
      return;
    }
    const isCurrent = () => currentBotIdRef.current === botId;
    setAttachError('');

    // 逐文件准备委托给 prepareAttachments 纯逻辑：
    // 执行 classifyAttachmentWithReadCheck、materializeReadableFile、probeFileReadable、大文件切片探测及待发总量拦截
    const existing = readAttachments(bucketsRef.current, botId);
    const { prepared, errorMessage } = await prepareAttachments(list, {
      existingFiles: existing.map((item) => item.file),
      directories,
    });

    if (errorMessage && isCurrent()) {
      setAttachError(errorMessage);
    }

    if (prepared.length > 0) {
      const latest = readAttachments(bucketsRef.current, botId);
      const next = [...latest];
      const added: PendingAttachment[] = [];
      for (const item of prepared) {
        const entry: PendingAttachment = {
          id: `${Date.now()}-${next.length}-${Math.random().toString(36).slice(2, 7)}`,
          file: item.file,
          kind: item.kind,
          shrunk: item.shrunk,
          previewUrl: item.kind === 'image' && canBrowserPreviewImage(item.file) ? URL.createObjectURL(item.file) : undefined,
          uploadStatus: 'uploading',
          progress: 0,
        };
        next.push(entry);
        added.push(entry);
      }
      bucketsRef.current = writeAttachments(bucketsRef.current, botId, next);
      if (isCurrent()) setPendingFiles(next);
      for (const entry of added) {
        void startStageUpload(botId, entry.id, entry.file);
      }
    }
  }, [activeBot?.id, startStageUpload]);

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
    if (removed?.previewUrl) URL.revokeObjectURL(removed.previewUrl);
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

  const handleSendText = useCallback(async (text: string, forcedMode?: SendMode) => {
    // 发送目标在按下 Enter 那一刻定死：await 期间用户可能已经切到别的 Bot。
    const botId = activeBot?.id;
    const files = pendingFiles.map((item) => item.file);
    if ((!text && files.length === 0) || sending || !activeBot) return;
    if (pendingFiles.some((item) => item.uploadStatus === 'uploading')) {
      setAttachError('附件仍在上传中，请稍候再发送。');
      return;
    }
    if (pendingFiles.some((item) => item.uploadStatus === 'error')) {
      setAttachError('有附件上传失败，请重试或移除后再发送。');
      return;
    }

    onBeforeSend?.();

    // 先把这个 Bot 的列表从桶里摘出来：成功就回收，失败原样放回**这个** Bot（不落到别人头上）。
    const taken = takeAttachments(bucketsRef.current, botId);
    bucketsRef.current = taken.buckets;
    const snapshot = taken.taken;
    const stagedUploads = snapshot.map((item) => item.stageId).filter((id): id is string => Boolean(id));
    if (currentBotIdRef.current === botId) setPendingFiles([]);
    setAttachError('');

    setSending(true);
    try {
      await onSendMessage(text, forcedMode, files, reply, stagedUploads.length > 0 ? stagedUploads : undefined);
      for (const item of snapshot) {
        if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
      }
    } catch (error) {
      bucketsRef.current = writeAttachments(bucketsRef.current, botId, snapshot);
      if (currentBotIdRef.current === botId) {
        setPendingFiles(snapshot);
        // 发送失败的原因就近显示在输入框下方（与附件校验共用那条 `role="alert"` 提示），不弹浏览器原生弹窗。
        setAttachError(sendErrorMessage(error));
      }
      throw error;
    } finally {
      setSending(false);
    }
  }, [pendingFiles, sending, activeBot, onBeforeSend, onSendMessage, reply]);

  const imagePendingFiles = useMemo(
    () => pendingFiles.filter((f) => f.kind === 'image' && f.previewUrl && !brokenPreviews[f.id]),
    [pendingFiles, brokenPreviews]
  );

  const attachmentsNode = useMemo(() => {
    if (pendingFiles.length === 0) return null;

    return (
      <ul className="flex flex-wrap gap-1.5 px-1 pb-2">
        {pendingFiles.map((item) => {
          const hasPreview = Boolean(item.previewUrl && !brokenPreviews[item.id]);
          const imageIndex = item.kind === 'image' && hasPreview
            ? imagePendingFiles.findIndex((f) => f.id === item.id)
            : -1;

          return (
            <li
              key={item.id}
              className="flex items-center gap-1.5 max-w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] pl-1 pr-1.5 py-1"
            >
              {hasPreview ? (
                <Hint label="点击查看大图">
                  <button
                    type="button"
                    onClick={() => {
                      if (imageIndex >= 0 && onOpenLightbox) {
                        const images: ThreadAttachment[] = imagePendingFiles.map((f) => ({
                          name: f.file.name,
                          kind: 'image' as const,
                          url: f.previewUrl!,
                        }));
                        onOpenLightbox(images, imageIndex);
                      }
                    }}
                    className="cursor-zoom-in block flex-shrink-0"
                    aria-label={`查看图片 ${item.file.name}`}
                  >
                    <img
                      src={item.previewUrl}
                      alt=""
                      onError={() => setBrokenPreviews((prev) => (prev[item.id] ? prev : { ...prev, [item.id]: true }))}
                      className="w-8 h-8 rounded-lg object-cover hover:opacity-90 transition-opacity"
                    />
                  </button>
                </Hint>
              ) : (
                <span className="w-8 h-8 rounded-lg bg-[var(--bg-hover)] text-[var(--text-secondary)] flex items-center justify-center">
                  {item.kind === 'image' ? <ImageIcon className="w-3.5 h-3.5" /> : <FileText className="w-3.5 h-3.5" />}
                </span>
              )}
              <span className="truncate max-w-[160px] text-[11px] text-[var(--text-primary)]">{item.file.name}</span>
              {item.shrunk && (
                <Hint label={`已自动等比压缩到 ${MAX_IMAGE_EDGE}px 以内`}>
                  <span className="shrink-0 rounded-full bg-emerald-500/12 px-1.5 text-[10px] leading-4 text-emerald-700 dark:text-emerald-300">
                    已压缩
                  </span>
                </Hint>
              )}
              {item.uploadStatus === 'uploading' && (
                <span className="shrink-0 rounded-full bg-[var(--bg-hover)] px-1.5 text-[10px] leading-4 tabular-nums text-[var(--text-muted)]">
                  {item.progress}%
                </span>
              )}
              {item.uploadStatus === 'error' && (
                <>
                  <Hint label={item.uploadError || '上传失败'}>
                    <span className="shrink-0 rounded-full bg-rose-500/12 px-1.5 text-[10px] leading-4 text-rose-600 dark:text-rose-400">
                      失败
                    </span>
                  </Hint>
                  <Hint label="重试上传">
                    <button
                      type="button"
                      onClick={() => retryUpload(item.id)}
                      className="w-5 h-5 rounded-full flex items-center justify-center text-rose-600 dark:text-rose-400 hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
                      aria-label={`重试上传 ${item.file.name}`}
                    >
                      <RotateCcw className="w-3 h-3" />
                    </button>
                  </Hint>
                </>
              )}
              <button
                type="button"
                onClick={() => removePending(item.id)}
                className="w-5 h-5 rounded-full flex items-center justify-center text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
                aria-label={`移除 ${item.file.name}`}
              >
                <X className="w-3 h-3" />
              </button>
            </li>
          );
        })}
      </ul>
    );
  }, [pendingFiles, brokenPreviews, imagePendingFiles, onOpenLightbox, removePending, retryUpload]);

  const handleRunExtensionCommand = useCallback(
    async (command: ResolvedExtensionCommand, args: string) => {
      const botId = activeBot?.id;
      if (!onRunExtensionCommand || sending || !botId) return;
      setAttachError('');
      setSending(true);
      try {
        await onRunExtensionCommand(command, args);
      } catch (err) {
        if (currentBotIdRef.current === botId) {
          setAttachError(err instanceof Error ? err.message : '执行扩展命令失败');
        }
        throw err;
      } finally {
        setSending(false);
      }
    },
    [activeBot?.id, onRunExtensionCommand, sending],
  );

  const placeholder = running
    ? `给 ${activeBot?.name || '智能体'} 发消息（生成中）...`
    : `给 ${activeBot?.name || '智能体'} 发消息...`;

  return (
    <div>
      <Composer
        disabled={!activeBot}
        draftKey={activeBot?.id}
        inputRef={inputRef}
        sending={sending}
        pendingCount={pendingFiles.length}
        running={running}
        onAbort={onAbort}
        attachError={attachError}
        placeholder={placeholder}
        onSend={handleSendText}
        onFiles={(files, directories) => void addFiles(files, directories)}
        onDropRejected={(message) => setAttachError(message)}
        attachments={attachmentsNode}
        modelsAvailable={availableModels.length > 0}
        onOpenProviders={onOpenProviders}
        onSlashNewTopic={onSlashNewTopic}
        onSlashStopAll={onSlashStopAll}
        onSlashSchedule={onSlashSchedule}
        onSlashSettings={onSlashSettings}
        slashSkills={visibleSkills}
        slashSkillsLoading={visibleSkillsLoading}
        onSlashMenuOpen={refreshSlashSkills}
        extensionCommands={extensionCommands}
        onRunExtensionCommand={onRunExtensionCommand ? handleRunExtensionCommand : undefined}
        prefillRequest={prefillRequest}
        modelSelector={
          <ModelSelector
            activeBot={activeBot}
            availableModels={availableModels}
            onUpdateBot={onUpdateBot}
            onManageModels={onOpenProviders}
          />
        }
      />

      <div className="flex items-center justify-between text-[10.5px] text-[var(--text-muted)] px-2 sm:px-3 pt-1.5 select-none">
        <span className="hidden sm:inline font-mono opacity-80">
          输入 / 查看快捷指令
        </span>
        <span className="ml-auto">
          <span className="hidden sm:inline">
            {running
              ? 'Enter 排队，Shift+Enter 换行'
              : 'Enter 发送，Shift+Enter 换行'}
            <span className="mx-1.5">·</span>
          </span>
          <span>长文本粘贴会存成文件</span>
        </span>
      </div>
    </div>
  );
});
