import React, { useState, useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { Bot, RefreshCw } from 'lucide-react';
import { upsertAcpAgentStatus } from '../../app/appStore';
import { useSlice } from '../../store/useStore';
import {
  AcpAgentStatus,
  BotConfig,
  MessageReply,
  ModelInfo,
  ModelRef,
  SendMode,
  SkillCatalog,
  SkillEntry,
  ThreadAttachment,
  ThinkingLevel,
} from '../../types';
import { Composer } from './Composer';
import { ModelSelector, type ModelSelectionResult } from '../../components/ModelSelector';
import { api, deleteStagedUpload, stageUpload, testAcpAgent } from '../../lib/api';
import { activeSkillsFromCatalog } from '../../lib/slashCommands';
import type { ResolvedExtensionCommand } from '../../lib/extensionCommands';
import { prepareAttachments } from '../../lib/prepareAttachments';
import {
  applyPreparedAttachments,
  pendingAttachmentSendError,
  stageIncomingFiles,
  type PendingAttachment,
} from '../../lib/attachmentQueue';
import { PendingAttachmentList } from './PendingAttachmentList';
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
/** 共享的空数组：`retryableFiles` 的初值，省掉每次渲染一个新引用。 */
const EMPTY_FILES: readonly File[] = [];
const EMPTY_EXT_COMMANDS: readonly ResolvedExtensionCommand[] = [];
const autoProbedAcpAgents = new Set<string>();

export interface AcpDirectControlsProps {
  activeBot: BotConfig;
  linkedAcpAgent?: AcpAgentStatus;
  probing?: boolean;
  onUpdateBot: (botId: string, patch: Partial<BotConfig>) => Promise<void>;
  onOpenAcpSettings?: () => void;
}

export const AcpDirectControls: React.FC<AcpDirectControlsProps> = ({
  activeBot,
  linkedAcpAgent,
  probing = false,
  onUpdateBot,
  onOpenAcpSettings,
}) => {
  const displayName = linkedAcpAgent?.name || activeBot.acpAgentId || 'ACP';
  const models = linkedAcpAgent?.models ?? [];
  const thinkingLevels = linkedAcpAgent?.thinkingLevels ?? [];
  const currentModel = activeBot.acpModel ?? '';
  const currentThinking = activeBot.acpThinkingLevel ?? '';
  const showModelSelect = models.length > 0 || Boolean(currentModel);
  const showThinkingSelect = thinkingLevels.length > 0 || Boolean(currentThinking);

  return (
    <div className="flex items-center gap-1.5 min-w-0 flex-wrap">
      <button
        type="button"
        onClick={onOpenAcpSettings}
        title="前往「设置 → ACP 智能体」管理外部智能体"
        className="inline-flex items-center gap-1 px-2 py-1 rounded-full border border-[var(--border-subtle)] bg-[color-mix(in_srgb,var(--accent-brand)_10%,transparent)] text-[11px] font-medium text-[var(--accent-brand)] hover:opacity-90 truncate max-w-[160px] cursor-pointer"
      >
        <Bot className="w-3 h-3 shrink-0" />
        <span className="truncate">ACP · {displayName}</span>
      </button>

      {linkedAcpAgent?.needsAuth ? (
        <button
          type="button"
          onClick={onOpenAcpSettings}
          className="px-2 py-0.5 rounded-full bg-amber-500/15 border border-amber-500/30 text-[10.5px] font-medium text-amber-700 dark:text-amber-300 hover:opacity-90 cursor-pointer shrink-0"
        >
          去授权
        </button>
      ) : probing ? (
        <span className="text-[11px] text-[var(--text-muted)]">同步模型中…</span>
      ) : (
        <>
          {showModelSelect && (
            <select
              aria-label="选择 ACP 模型"
              value={currentModel}
              onChange={(e) => {
                void onUpdateBot(activeBot.id, { acpModel: e.target.value });
              }}
              className="h-6 px-2 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] focus:outline-none focus:border-[var(--border-strong)] cursor-pointer max-w-[140px] truncate"
            >
              <option value="">账号默认模型</option>
              {currentModel && !models.some((m) => m.id === currentModel) && (
                <option value={currentModel}>{currentModel}</option>
              )}
              {models.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name || m.id}
                </option>
              ))}
            </select>
          )}
          {showThinkingSelect && (
            <select
              aria-label="选择 ACP 思考等级"
              value={currentThinking}
              onChange={(e) => {
                void onUpdateBot(activeBot.id, { acpThinkingLevel: e.target.value });
              }}
              className="h-6 px-2 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] focus:outline-none focus:border-[var(--border-strong)] cursor-pointer max-w-[115px] truncate"
            >
              <option value="">默认思考</option>
              {currentThinking && !thinkingLevels.some((t) => t.id === currentThinking) && (
                <option value={currentThinking}>{currentThinking}</option>
              )}
              {thinkingLevels.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name || t.id}
                </option>
              ))}
            </select>
          )}
        </>
      )}
    </div>
  );
};

export interface ChatInputBarProps {
  activeBot: BotConfig | null;
  availableModels: ModelInfo[];
  onUpdateBot: (botId: string, patch: Partial<BotConfig>) => Promise<void>;
  /**
   * 当前窗口看到的会话 id（`ChatArea` 的 `activeConversationId`）。有它，切换模型才会写到**这个会话**的
   * `pi.agent`；没有（新窗口还没建会话）时只改 Bot 默认。
   */
  conversationId?: string | null;
  /** 这个会话实际在跑的模型 / 思考档（`liveState.model` / `liveState.thinkingLevel`），底部显示的就是它。 */
  runtimeModel?: ModelRef | null;
  runtimeThinkingLevel?: ThinkingLevel | null;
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
  /** 打开设置的「ACP 智能体」页。 */
  onOpenAcpSettings?: () => void;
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
  conversationId,
  runtimeModel,
  runtimeThinkingLevel,
  onSendMessage,
  inputRef,
  reply,
  running = false,
  onAbort,
  onOpenLightbox,
  onBeforeSend,
  onOpenProviders,
  onOpenAcpSettings,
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
  /**
   * 解码超时（不是坏图、也不是超限）的文件：给「重试解码」按钮用。
   *
   * (#548 review A2) 超时后这张卡片会被摘掉（闸门随之放开，见 A3），但没有它用户就只能自己回想
   * 「刚才选的是哪一张」再回相册找一遍 —— 原地重试是超时这种**可恢复**失败该给的出口。
   */
  const [retryableFiles, setRetryableFiles] = useState<readonly File[]>(EMPTY_FILES);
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
  /** 卸载后迟到的准备结果不许再写回桶（桶已经清空，写回去只会漏 Object URL）。 */
  const mountedRef = useRef(true);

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
  useEffect(() => {
    // React 18 StrictMode 在开发环境会 mount → unmount → 再 mount：挂载时置回 true，
    // 否则重挂之后 addFiles 里那次 `mountedRef` 判断会把所有准备结果都丢掉。
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      cleanupAllStaged();
      for (const items of bucketsRef.current.values()) {
        for (const item of items) {
          if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
        }
      }
      bucketsRef.current.clear();
    };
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
          if (entry.previewUrl) URL.revokeObjectURL(entry.previewUrl);
        }
        return;
      }

      if (isCurrent()) {
        setRetryableFiles(retryable.map((item) => item.file));
        if (errorMessage) setAttachError(errorMessage);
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
        setAttachError(sendErrorMessage(error));
      }
    }
  }, [activeBot?.id, startStageUpload]);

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
    // 准备中 / 上传中 / 上传失败都不许发（文案与判据只有 `pendingAttachmentSendError` 一处）。
    const blocked = pendingAttachmentSendError(pendingFiles);
    if (blocked) {
      setAttachError(blocked);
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

  const markPreviewBroken = useCallback((id: string) => {
    setBrokenPreviews((prev) => (prev[id] ? prev : { ...prev, [id]: true }));
  }, []);

  const attachmentsNode = useMemo(() => {
    if (pendingFiles.length === 0) return null;
    return (
      <PendingAttachmentList
        items={pendingFiles}
        brokenPreviews={brokenPreviews}
        onPreviewBroken={markPreviewBroken}
        onRemove={removePending}
        onRetryUpload={retryUpload}
        onOpenLightbox={onOpenLightbox}
      />
    );
  }, [pendingFiles, brokenPreviews, markPreviewBroken, onOpenLightbox, removePending, retryUpload]);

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

  /**
   * 选一个模型 / 思考档：**先**写当前会话的 `pi.agent`（这一轮真正跑什么由它决定），**再**写 Bot 默认。
   *
   * 顺序不能反：`PATCH /api/bots/:id` 会为这只 Bot 的每个会话跑一次 `refreshMemory()`，而那个冻结点以
   * `app.thread.model` 为准 —— 会话侧先落盘，Bot 那次保存才不会把刚切好的会话又改回 Bot 默认。
   * 会话侧失败 = 什么都没变（写 `pi.agent` 是同一个 commit），回执 `ok: false` 让选择器把乐观显示撤回去。
   */
  const handleSelectModel = useCallback(
    async (patch: { model?: ModelRef; thinkingLevel?: ThinkingLevel }): Promise<ModelSelectionResult> => {
      if (!activeBot) return { ok: false, error: '没有选中的智能体' };
      if (conversationId) {
        try {
          await api(`/api/threads/${encodeURIComponent(conversationId)}/agent`, { method: 'PATCH', body: patch });
        } catch (error) {
          return { ok: false, error: `切换失败：${error instanceof Error ? error.message : String(error)}` };
        }
      }
      try {
        await onUpdateBot(activeBot.id, patch);
      } catch (error) {
        // 会话已经切好了，Bot 默认没存上只是少了一层「下次也用它」，不把显示退回旧模型。
        return { ok: true, error: `Bot 默认模型没保存成功：${error instanceof Error ? error.message : String(error)}` };
      }
      return { ok: true };
    },
    [activeBot, conversationId, onUpdateBot],
  );

  const placeholder = running
    ? `给 ${activeBot?.name || '智能体'} 发消息（生成中）...`
    : `给 ${activeBot?.name || '智能体'} 发消息...`;

  const acpAgents = useSlice((state) => state.session.acpAgents);
  const enabledAcpAgents = useMemo(
    () => acpAgents.filter((agent) => agent.enabled !== false),
    [acpAgents],
  );
  const isAcpDirectBot = Boolean(activeBot?.acpAgentId);
  const linkedAcpAgent = useMemo(
    () =>
      activeBot?.acpAgentId
        ? acpAgents.find((agent) => agent.id === activeBot.acpAgentId)
        : undefined,
    [acpAgents, activeBot?.acpAgentId],
  );

  const [probingAcp, setProbingAcp] = useState(false);
  useEffect(() => {
    if (!isAcpDirectBot || !linkedAcpAgent || linkedAcpAgent.enabled === false) return;
    if (linkedAcpAgent.lastCheckedAt !== undefined) return;
    if (autoProbedAcpAgents.has(linkedAcpAgent.id)) return;
    autoProbedAcpAgents.add(linkedAcpAgent.id);

    let cancelled = false;
    setProbingAcp(true);
    void testAcpAgent(linkedAcpAgent.id)
      .then((res) => {
        if (!cancelled && res.status) {
          upsertAcpAgentStatus(res.status);
        }
      })
      .catch(() => {
        // 静默探测失败时不阻断对话输入
      })
      .finally(() => {
        if (!cancelled) setProbingAcp(false);
      });
    return () => {
      cancelled = true;
    };
  }, [isAcpDirectBot, linkedAcpAgent]);

  /** 附件错误提示旁的动作（现在只有「重试解码」）：把可恢复的失败做成一次点击，而不是让用户删掉重选。 */
  const attachErrorAction = useMemo(() => {
    if (retryableFiles.length === 0) return undefined;
    return (
      <button
        type="button"
        onClick={retryPrepare}
        data-action="retry-prepare"
        className="ml-1.5 inline-flex items-center gap-1 rounded-full border border-rose-400/40 px-1.5 py-0.5 text-[10.5px] text-rose-600 dark:text-rose-400 hover:bg-rose-500/10 transition-colors cursor-pointer"
      >
        <RefreshCw className="w-2.5 h-2.5" />
        重试解码
      </button>
    );
  }, [retryPrepare, retryableFiles.length]);

  return (
    <div>
      <Composer
        disabled={!activeBot}
        draftKey={activeBot?.id}
        inputRef={inputRef}
        sending={sending}
        pendingCount={pendingFiles.length}
        preparing={pendingFiles.some((item) => item.preparing === true)}
        running={running}
        onAbort={onAbort}
        attachError={attachError}
        attachErrorAction={attachErrorAction}
        placeholder={placeholder}
        onSend={handleSendText}
        onFiles={(files, directories) => void addFiles(files, directories)}
        onDropRejected={(message) => setAttachError(message)}
        attachments={attachmentsNode}
        modelsAvailable={isAcpDirectBot ? true : availableModels.length > 0}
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
        acpAgents={isAcpDirectBot ? undefined : enabledAcpAgents}
        prefillRequest={prefillRequest}
        modelSelector={
          isAcpDirectBot && activeBot ? (
            <AcpDirectControls
              activeBot={activeBot}
              linkedAcpAgent={linkedAcpAgent}
              probing={probingAcp}
              onUpdateBot={onUpdateBot}
              onOpenAcpSettings={onOpenAcpSettings}
            />
          ) : (
            <ModelSelector
              activeBot={activeBot}
              availableModels={availableModels}
              onSelectModel={handleSelectModel}
              conversationId={conversationId}
              runtimeModel={runtimeModel}
              runtimeThinkingLevel={runtimeThinkingLevel}
              onManageModels={onOpenProviders}
            />
          )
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
