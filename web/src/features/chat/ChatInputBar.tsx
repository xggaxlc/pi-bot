import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { upsertAcpAgentStatus } from '../../app/appStore';
import { useSlice } from '../../store/useStore';
import {
  BotConfig,
  MessageReply,
  ModelInfo,
  ModelRef,
  SendMode,
  ThinkingLevel,
  ThreadAttachment,
} from '../../types';
import { Composer, type ComposerHandle } from './Composer';
import { ModelSelector, type ModelSelectionResult } from '../../components/ModelSelector';
import { api, testAcpAgent } from '../../lib/api';
import type { ResolvedExtensionCommand } from '../../lib/extensionCommands';
import { pendingAttachmentSendError } from '../../lib/attachmentQueue';
import { PendingAttachmentList } from './PendingAttachmentList';
import type { LightboxImage } from '../dialogs/ImageLightbox';
import { sendErrorMessage } from '../../lib/sendError';
import { AcpDirectControls } from './AcpDirectControls';
import { useSlashSkills } from './useSlashSkills';
import type { SlashActionContext } from './composer/useComposerSlash';
import { useStagedAttachments } from './useStagedAttachments';
import { useI18n } from '../../lib/i18n';

export { AcpDirectControls } from './AcpDirectControls';
export type { AcpDirectControlsProps } from './AcpDirectControls';

const EMPTY_EXT_COMMANDS: readonly ResolvedExtensionCommand[] = [];
const autoProbedAcpAgents = new Set<string>();
const ACP_PROBE_STALE_MS = 5 * 60_000;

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
    existingAttachments?: ThreadAttachment[],
  ) => Promise<void>;
  inputRef?: React.RefObject<HTMLTextAreaElement>;
  reply?: MessageReply;
  running?: boolean;
  onAbort?: () => Promise<void> | void;
  onOpenLightbox?: (images: LightboxImage[], index: number) => void;
  onBeforeSend?: () => void;
  /** 打开设置的「模型厂商」页：没配模型时引导卡上的按钮用它（G-14）。 */
  onOpenProviders?: () => void;
  /** 打开设置的「ACP 智能体」页。 */
  onOpenAcpSettings?: () => void;
  /** 斜杠快捷命令回调 */
  onSlashNewTopic?: (ctx: SlashActionContext) => void;
  onSlashStopAll?: (ctx: SlashActionContext) => void;
  onSlashSchedule?: () => void;
  onSlashSettings?: () => void;
  /** 当前智能体已启用扩展声明的斜杠命令 */
  extensionCommands?: readonly ResolvedExtensionCommand[];
  onRunExtensionCommand?: (command: ResolvedExtensionCommand, args: string) => Promise<void> | void;
  prefillRequest?: { seq: number; text: string } | null;
  inputBarHandleRef?: React.MutableRefObject<ChatInputBarHandle | null>;
  queueEditMode?: { busy: boolean; busyAction?: boolean } | null;
}

export interface ChatInputBarHandle {
  swapForQueueEdit: (
    botId: string,
    next: { text: string; attachments?: readonly ThreadAttachment[] },
  ) => { hadSavedDraft: boolean };
  finishQueueEdit: (
    botId: string,
    options: { mode: 'restore' | 'keep-current'; cleanupCurrentStaged?: boolean },
  ) => void;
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
  inputBarHandleRef,
  queueEditMode = null,
}) => {
  const { t } = useI18n();
  const composerHandleRef = useRef<ComposerHandle | null>(null);
  const { visibleSkills, visibleSkillsLoading, refreshSlashSkills } = useSlashSkills(activeBot?.id);
  const {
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
  } = useStagedAttachments({
    activeBotId: activeBot?.id,
    composerHandleRef,
    inputBarHandleRef,
  });
  const [sending, setSending] = useState(false);
  /** 同步闸：同帧连点时 `useState` 尚未提交，靠 ref 挡住第二次 POST。 */
  const sendingRef = useRef(false);

  const handleSendText = useCallback(async (text: string, forcedMode?: SendMode) => {
    // 发送目标在按下 Enter 那一刻定死：await 期间用户可能已经切到别的 Bot。
    const botId = activeBot?.id;
    const files = pendingFiles.map((item) => item.file);
    if ((!text && files.length === 0) || sendingRef.current || !activeBot) return;
    // 准备中 / 上传中 / 上传失败都不许发（文案与判据只有 `pendingAttachmentSendError` 一处）。
    const blocked = pendingAttachmentSendError(pendingFiles);
    if (blocked) {
      setAttachError(blocked);
      return;
    }

    onBeforeSend?.();

    const { snapshot, stagedUploads, existingAttachments, uploadFiles } = takeForSend(botId);

    sendingRef.current = true;
    setSending(true);
    try {
      await onSendMessage(
        text,
        forcedMode,
        uploadFiles,
        reply,
        stagedUploads.length > 0 ? stagedUploads : undefined,
        existingAttachments.length > 0 ? existingAttachments : undefined,
      );
      commitSentAttachments(snapshot);
    } catch (error) {
      rollbackSend(botId, snapshot);
      if (currentBotIdRef.current === botId) {
        // 发送失败的原因就近显示在输入框下方（与附件校验共用那条 `role="alert"` 提示），不弹浏览器原生弹窗。
        setAttachError(sendErrorMessage(error));
      }
      throw error;
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  }, [
    pendingFiles,
    activeBot,
    onBeforeSend,
    onSendMessage,
    reply,
    takeForSend,
    commitSentAttachments,
    rollbackSend,
    currentBotIdRef,
    setAttachError,
  ]);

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
      if (!onRunExtensionCommand || sendingRef.current || !botId) return;
      setAttachError('');
      sendingRef.current = true;
      setSending(true);
      try {
        await onRunExtensionCommand(command, args);
      } catch (err) {
        if (currentBotIdRef.current === botId) {
          setAttachError(err instanceof Error ? err.message : t('chat.area.extCommandFailed'));
        }
        throw err;
      } finally {
        sendingRef.current = false;
        setSending(false);
      }
    },
    [activeBot?.id, onRunExtensionCommand],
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
      if (!activeBot) return { ok: false, error: t('chat.input.noBotSelected') };
      if (conversationId) {
        try {
          await api(`/api/threads/${encodeURIComponent(conversationId)}/agent`, { method: 'PATCH', body: patch });
        } catch (error) {
          return { ok: false, error: t('chat.input.switchModelFailed', { error: error instanceof Error ? error.message : String(error) }) };
        }
      }
      try {
        await onUpdateBot(activeBot.id, patch);
      } catch (error) {
        // 会话已经切好了，Bot 默认没存上只是少了一层「下次也用它」，不把显示退回旧模型。
        return { ok: true, error: t('chat.input.saveDefaultModelFailed', { error: error instanceof Error ? error.message : String(error) }) };
      }
      return { ok: true };
    },
    [activeBot, conversationId, onUpdateBot],
  );

  const placeholder = queueEditMode
    ? queueEditMode.busy
      ? t('chat.input.editQueuePlaceholder')
      : t('chat.input.editIdlePlaceholder')
    : running
      ? t('chat.input.placeholderRunning', { name: activeBot?.name || 'Bot' })
      : t('chat.input.placeholderIdle', { name: activeBot?.name || 'Bot' });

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

  const refreshAcpAgentModels = useCallback((agentId: string) => {
    setProbingAcp(true);
    void testAcpAgent(agentId)
      .then((res) => {
        if (mountedRef.current && res.status) {
          upsertAcpAgentStatus(res.status);
        }
      })
      .catch(() => {
        // 静默探测失败时不阻断对话输入
      })
      .finally(() => {
        if (mountedRef.current) setProbingAcp(false);
      });
  }, []);

  useEffect(() => {
    if (!isAcpDirectBot || !linkedAcpAgent || linkedAcpAgent.enabled === false) return;
    const isMissingOrStale =
      linkedAcpAgent.lastCheckedAt === undefined ||
      Date.now() - linkedAcpAgent.lastCheckedAt > ACP_PROBE_STALE_MS;
    if (!isMissingOrStale) return;
    if (autoProbedAcpAgents.has(linkedAcpAgent.id)) return;
    autoProbedAcpAgents.add(linkedAcpAgent.id);
    refreshAcpAgentModels(linkedAcpAgent.id);
  }, [isAcpDirectBot, linkedAcpAgent, refreshAcpAgentModels]);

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
        {t('chat.input.retryDecode')}
      </button>
    );
  }, [retryPrepare, retryableFiles.length]);

  return (
    <div>
      <Composer
        disabled={!activeBot}
        draftKey={activeBot?.id}
        inputRef={inputRef}
        composerHandleRef={composerHandleRef}
        queueEditMode={queueEditMode}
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
        onPickError={(message) => setAttachError(message)}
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
              onRefreshModels={
                linkedAcpAgent ? () => refreshAcpAgentModels(linkedAcpAgent.id) : undefined
              }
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


    </div>
  );
});
