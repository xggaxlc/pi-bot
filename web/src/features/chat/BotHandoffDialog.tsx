import React, { lazy, Suspense, useLayoutEffect, useRef } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { X, Loader2, Clock, Target, ChevronUp, Cpu, Sparkles, Gauge } from 'lucide-react';
import { BotConfig, FollowUpView, ModelInfo, QueuedSubmission } from '../../types';
import { BotAvatarIcon } from '../../components/BotAvatarIcon';
import { usePresence } from '../../lib/usePresence';
import { useSlice } from '../../store/useStore';
import { formatThinkingLabel, getThinkingLabel } from '../../lib/modelThinking';
import { pickCompactionHint } from '../../lib/compactionHint';
import {
  buildHandoffTimelineView,
  describeSpecPanel,
  hasCompletedResultInTimeline,
  hasInstructionBody,
  selectExecutionTimeline,
} from '../../lib/taskExecutionView';
import {
  formatWorkContext,
  type HandoffTask,
  resolveExecutor,
  resolveExecutorDisplayBot,
  resolveWorkContextWindow,
  resolveWorkModelLabel,
  workContextBadgeToneClass,
} from './handoff/handoffDescribe';
import { useWorkElapsedLabel } from './handoff/useWorkElapsedLabel';
import { HandoffStatusBadge } from './handoff/HandoffStatusBadge';
import { HandoffTimeline } from './handoff/HandoffTimeline';
import { HandoffDelegatorMessage } from './handoff/HandoffDelegatorMessage';
import { HandoffOutcomeCards, HandoffQueuedCard } from './handoff/HandoffOutcomeCards';
import { HandoffInstructionBar } from './handoff/HandoffInstructionBar';
import { LiveBubble } from './LiveBubble';
import { MessageRenderer } from './MessageRenderer';
import { FollowUpPanel } from './area/FollowUpPanel';
import { QueuedMessagesPanel } from './area/QueuedMessagesPanel';
import { useBotHandoff } from './handoff/useBotHandoff';
import { useAttachmentLightbox } from './useAttachmentLightbox';
import { ModalSkeleton } from '../../ui/ModalSkeleton';
import { useI18n } from '../../lib/i18n';
import { isExternalMcpSourceId } from '../../lib/externalSource';

// 灯箱在 `ChatAreaModals` 里已经是懒加载模块（`web-lazy-modals` 的硬约束）：这里同样按需拉，
// 不要静态 import，否则会把那一整块拖进本弹窗的 chunk。
const ImageLightbox = lazy(() =>
  import('../dialogs/ImageLightbox').then((m) => ({ default: m.ImageLightbox })),
);

export { HandoffTraceMessage, type HandoffTraceMessageProps } from './handoff/HandoffTraceItem';
export { describeHandoff, type HandoffHeadline } from './handoff/handoffDescribe';
export { shouldScrollHandoffToBottom } from './handoff/useBotHandoff';

interface BotHandoffDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  task: HandoffTask | null;
  fromBot: BotConfig | null;
  toBot: BotConfig | null;
  allBots: BotConfig[];
  /** 可选传入模型目录（测试 / SSR 静态渲染用；缺省读全局 store）。 */
  availableModels?: ModelInfo[];
  /** 是否展示工具调用步骤。受全局/Bot 设置 ui.showTools 驱动。 */
  showTools?: boolean;
  /** 是否展示思考过程折叠卡片。受全局/Bot 设置 ui.showThinking 驱动。 */
  showThinking?: boolean;
  /** 切到某个 Bot 的对话（用于「查看工作过程」）；不传则链接不显示。 */
  onOpenBot?: (botId: string) => void;
  /** 查看队列消息完整内容（打开上层 TextPreviewDialog）。 */
  onPreviewQueueItem?: (item: QueuedSubmission) => void;
  /** 测试注入的初始排队列表（SSR 静态渲染用）。 */
  initialQueue?: QueuedSubmission[];
  /** 测试注入的初始跟进提醒列表（SSR 静态渲染用）。 */
  initialFollowUps?: FollowUpView[];
}

/**
 * 分身执行控制台：**这个执行会话自己的完整时间线**。
 *
 * 站在 worker 视角（只读执行 Bot 自己收到的指令，不读上级的 `task.spec`），但不再把「首条指令」提成一张卡、把其余
 * 指令画成系统告警：会话里的每一行按时间顺序画，委派方消息（本轮 Spec 与之后的纠偏）都是委派方侧气泡，只有本轮的
 * Spec 带「本轮开始」标记。复用分身会话（`continueId`）时，上一轮的历史就排在它上面 —— 同一个上下文，不做过滤。
 */
export const BotHandoffDialog: React.FC<BotHandoffDialogProps> = ({
  open,
  onOpenChange,
  task,
  fromBot,
  toBot,
  allBots,
  availableModels,
  showTools = false,
  showThinking = true,
  onOpenBot,
  onPreviewQueueItem,
  initialQueue,
  initialFollowUps,
}) => {
  const { t } = useI18n();
  const { present, visible } = usePresence(open, 150);
  const storeModels = useSlice((state) => state.session.models);
  const acpAgents = useSlice((state) => state.session.acpAgents);
  const catalogModels = availableModels ?? storeModels;
  const {
    entries,
    liveState,
    specEntry,
    hasEarlier,
    loadingEarlier,
    handleLoadEarlier,
    queue,
    followUps,
    queueExpanded,
    setQueueExpanded,
    loading,
    resultLoading,
    resultError,
    retryResult,
    current,
    target,
    subagent,
    workModel,
    workThinking,
    workContextTokens,
    workContextWindow,
    executionConvId,
    isActive,
    canAppend,
    instructionText,
    setInstructionText,
    sending,
    cancelling,
    actionError,
    scrollContainerRef,
    handleScroll,
    textareaRef,
    handleSendInstruction,
    handleSteerQueue,
    handleInterruptQueue,
    handleCancelQueue,
    handleCancelFollowUp,
    handleCancelTask,
    handleKeyDown,
  } = useBotHandoff(present, task);
  const effectiveQueue = queue.length > 0 ? queue : initialQueue ?? [];
  const effectiveFollowUps = followUps.length > 0 ? followUps : initialFollowUps ?? [];
  // 弹窗自己的图片灯箱：这棵树里拿不到 `ChatArea` 的那份状态，不自己持有一份图片就点不开。
  const lightbox = useAttachmentLightbox();

  /**
   * 「加载更早的步骤」的验位锡：点击前记下容器高度与列首条目，更早的一页落地后按高度差补 `scrollTop`，
   * 视线停在原地（否则新插入的内容会把当前阅读位置推下去）。只在「顶上真多了条目」时生效：底部追加与
   * 加载失败都不应当动视线。
   */
  const earlierAnchorRef = useRef<{ height: number; firstId: string | null } | null>(null);
  useLayoutEffect(() => {
    const element = scrollContainerRef.current;
    const anchor = earlierAnchorRef.current;
    if (!anchor || !element) return;
    const firstId = entries[0]?.id ?? null;
    if (firstId === anchor.firstId) {
      // 条目没变（加载失败 / 那一页都是不可显示的记录）：放弃验位，别让后续轮询跳一下。
      if (!loadingEarlier) earlierAnchorRef.current = null;
      return;
    }
    earlierAnchorRef.current = null;
    const delta = element.scrollHeight - anchor.height;
    if (delta > 0) element.scrollTop += delta;
  }, [entries, loadingEarlier]);

  const elapsedSource = current ?? task;
  const elapsedActive = elapsedSource?.status === 'running' || elapsedSource?.status === 'queued';
  const elapsedLabel = useWorkElapsedLabel({
    status: elapsedSource?.status,
    createdAt: elapsedSource?.createdAt,
    startedAt: elapsedSource?.startedAt,
    updatedAt: elapsedSource?.updatedAt,
    completedAt: elapsedSource?.completedAt,
  });

  if (!present) return null;
  if (!task || !current) return null;

  if (task.id === 'handoff') {
    const recordBody = (task.spec ?? '').trim();
    return (
      <Dialog.Root open={visible} onOpenChange={onOpenChange}>
        <Dialog.Portal forceMount>
          <Dialog.Overlay
            forceMount
            className="fixed inset-0 bg-black/45 backdrop-blur-xs z-50 data-[state=open]:animate-in data-[state=open]:fade-in data-[state=closed]:animate-out data-[state=closed]:fade-out data-[state=closed]:!pointer-events-none"
          />
          <Dialog.Content
            forceMount
            aria-describedby={undefined}
            className="fixed top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[94vw] max-w-[680px] max-h-[80vh] bg-[var(--bg-elevated)] text-[var(--text-primary)] rounded-[var(--radius-xl)] shadow-lg z-50 flex flex-col overflow-hidden border border-[var(--border-subtle)] outline-none data-[state=open]:animate-dialog-in data-[state=closed]:animate-dialog-out data-[state=closed]:pointer-events-none"
          >
            <div className="px-4 sm:px-6 py-3.5 flex items-center justify-between gap-3 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)]">
              <Dialog.Title className="font-bold text-sm text-[var(--text-primary)] truncate">
                {task.title || t('chat.controller.workRecord')}
              </Dialog.Title>
              <Dialog.Close asChild>
                <button
                  type="button"
                  className="w-8 h-8 rounded-[var(--radius-sm)] flex items-center justify-center text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors shrink-0 cursor-pointer"
                  aria-label={t('chat.handoff.closeConsole')}
                >
                  <X className="w-4 h-4" />
                </button>
              </Dialog.Close>
            </div>
            <div
              data-handoff-record-fallback=""
              className="flex-1 overflow-y-auto px-4 sm:px-6 py-4 min-w-0 select-text"
            >
              {recordBody ? (
                <div className="text-[13px] leading-relaxed text-[var(--text-primary)] min-w-0 break-words">
                  <MessageRenderer
                    content={recordBody}
                    allBots={allBots}
                    showThinking={false}
                    onSelectBot={onOpenBot}
                  />
                </div>
              ) : (
                <p className="text-xs text-[var(--text-muted)] leading-relaxed">{t('chat.handoff.recordMissing')}</p>
              )}
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    );
  }

  const { executorBot, executorName } = resolveExecutor(current, fromBot, toBot, allBots);
  const delegatorIsExternal = isExternalMcpSourceId(current.fromBotId);
  const delegatorBot = delegatorIsExternal
    ? null
    : fromBot || allBots.find((b) => b.id === current.fromBotId) || null;
  const delegatorName = delegatorIsExternal
    ? t('common.externalAccess')
    : delegatorBot?.name || t('chat.handoff.delegatorDefault');
  const executorDisplayBot = resolveExecutorDisplayBot(executorBot, executorName, subagent);
  const workModelLabel = resolveWorkModelLabel(workModel, catalogModels, acpAgents);
  const canSteerQueue =
    !executorBot?.acpAgentId ||
    acpAgents.some((a) => a.id === executorBot.acpAgentId && a.supportsSteering === true);
  const resolvedContextWindow = resolveWorkContextWindow(workModel, workContextWindow, catalogModels);
  const workContext = formatWorkContext(workContextTokens, resolvedContextWindow);

  // 完整会话时间线：本轮 Spec 由后端 `specEntry` 按 taskId 认出（同一个分身会话被复用时也只认本轮那条），
  // 旧轮历史原样按时间顺序保留，不按 taskId / run 过滤。
  const view = selectExecutionTimeline(entries, { showThinking, showTools }, specEntry);
  const blockingCompaction = pickCompactionHint(liveState)?.blocking === true;
  const liveBubbleActive = Boolean(isActive && liveState?.running && !blockingCompaction);
  const timelineLayout = buildHandoffTimelineView(view.rows, {
    showThinking,
    showTools,
    liveRunning: liveBubbleActive,
  });
  const resultInTimeline = hasCompletedResultInTimeline(view, current);
  const specPanel = describeSpecPanel({ source: target.source, loading, spec: view.spec });
  /**
   * 本轮 opener 已经被翻出窗口（长执行的首条指令不在最新一页里）：在时间线顶端补一次，带「本轮开始」标记。
   * 窗口里有时它就是时间线上的那一行 —— 两条路径只有一条会走，Spec 永远只出现一次。
   */
  const headOpener = view.openerOffWindow && hasInstructionBody(specEntry) ? specEntry : null;

  /** 记下点击前的容器高度，交给上面的验位 effect 把视线拉回来。 */
  const handleLoadEarlierClick = () => {
    const element = scrollContainerRef.current;
    earlierAnchorRef.current = element ? { height: element.scrollHeight, firstId: entries[0]?.id ?? null } : null;
    void handleLoadEarlier();
  };

  return (
    <Dialog.Root open={visible} onOpenChange={onOpenChange}>
      <Dialog.Portal forceMount>
        <Dialog.Overlay
          forceMount
          className="fixed inset-0 bg-black/45 backdrop-blur-xs z-50 data-[state=open]:animate-in data-[state=open]:fade-in data-[state=closed]:animate-out data-[state=closed]:fade-out data-[state=closed]:!pointer-events-none"
        />
        <Dialog.Content
          forceMount
          aria-describedby={undefined}
          // 图片灯箱是另一个同级的 modal：它开着时，这里的「点击外部关闭 / Esc 关闭」要让位，
          // 否则点放大层会顺手把整个执行控制台关掉。
          onPointerDownOutside={(event) => {
            if (lightbox.state) event.preventDefault();
          }}
          onEscapeKeyDown={(event) => {
            if (lightbox.state) event.preventDefault();
          }}
          className="fixed top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[94vw] max-w-[780px] h-[88vh] h-[88dvh] max-h-[780px] bg-[var(--bg-elevated)] text-[var(--text-primary)] rounded-[var(--radius-xl)] shadow-lg z-50 flex flex-col overflow-hidden border border-[var(--border-subtle)] outline-none data-[state=open]:animate-dialog-in data-[state=closed]:animate-dialog-out data-[state=closed]:pointer-events-none max-sm:top-auto max-sm:bottom-0 max-sm:left-0 max-sm:right-0 max-sm:translate-x-0 max-sm:translate-y-0 max-sm:w-full max-sm:max-w-none max-sm:h-[88dvh] max-sm:max-h-none max-sm:rounded-t-[var(--radius-xl)] max-sm:rounded-b-none max-sm:border-b-0 max-sm:data-[state=open]:animate-sheet-bottom max-sm:data-[state=closed]:animate-sheet-bottom-out"
        >
          {/* 对话框标题（满足无障碍要求同时作为控制台 Header） */}
          <Dialog.Title className="sr-only">
            {`${executorName}${t('chat.handoff.roundTitleSuffix')}`}
          </Dialog.Title>

          {/* 顶部 Header：清晰的从属单实体结构 [Avatar] Dev 2 · 任务执行 + 状态徽标 */}
          <div className="pt-4 pb-3.5 px-4 sm:px-6 flex items-center justify-between border-b border-[var(--border-subtle)] select-none bg-[var(--bg-surface)]">
            <div className="flex items-center gap-3 min-w-0">
              <BotAvatarIcon avatar={executorBot?.avatar} name={executorName} size="md" />
              <div className="flex flex-col min-w-0">
                <div className="flex items-center gap-2 min-w-0 flex-wrap">
                  <span className="font-bold text-sm text-[var(--text-primary)] truncate">
                    {executorName}{t('chat.handoff.roundTitleSuffix')}
                  </span>
                  <HandoffStatusBadge status={current.status} />
                  {((workModelLabel && workModel) || workThinking || workContext) && (
                    <div className="inline-flex items-center gap-x-2.5 gap-y-1 min-w-0 max-w-full flex-wrap text-[11px] text-[var(--text-muted)]">
                      {workModelLabel && workModel && (
                        <span
                          data-testid="handoff-model-badge"
                          title={`${workModel.provider}/${workModel.modelId}`}
                          className="inline-flex items-center gap-1 text-[var(--text-secondary)] max-w-[180px] sm:max-w-[240px]"
                        >
                          <Cpu className="w-3 h-3 text-[var(--text-muted)] shrink-0" aria-hidden="true" />
                          <span className="truncate">{workModelLabel}</span>
                        </span>
                      )}
                      {workThinking && (
                        <span
                          data-testid="handoff-thinking-badge"
                          title={`${t('chat.handoff.thinkingPrefix')}${getThinkingLabel(workThinking)}`}
                          className="inline-flex items-center gap-1 text-[var(--text-secondary)] shrink-0"
                        >
                          <Sparkles className="w-3 h-3 text-[var(--accent-brand)] shrink-0" aria-hidden="true" />
                          <span>{formatThinkingLabel(workThinking)}</span>
                        </span>
                      )}
                      {workContext && (
                        <span
                          data-testid="handoff-context-badge"
                          title={workContext.title}
                          className={`inline-flex items-center gap-1 tabular-nums shrink-0 ${workContextBadgeToneClass(workContext.tone)}`}
                        >
                          <Gauge className="w-3 h-3 shrink-0" aria-hidden="true" />
                          <span>{workContext.label}</span>
                        </span>
                      )}
                    </div>
                  )}
                </div>
                <div className="text-[11px] text-[var(--text-muted)] min-w-0">
                  <span className="truncate inline-block max-w-full align-bottom">
                    {t('chat.handoff.taskBadgePrefix')}{current.id.slice(0, 12)}
                    {current.title ? ` · ${current.title}` : ''}
                  </span>
                  {elapsedActive && elapsedLabel ? (
                    <span data-testid="work-detail-elapsed" className="tabular-nums whitespace-nowrap">
                      {' · '}
                      {elapsedLabel}
                    </span>
                  ) : null}
                </div>
              </div>
            </div>

            <Dialog.Close asChild>
              <button
                type="button"
                className="w-8 h-8 rounded-[var(--radius-sm)] flex items-center justify-center text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors shrink-0 cursor-pointer"
                aria-label={t('chat.handoff.closeConsole')}
              >
                <X className="w-4 h-4" />
              </button>
            </Dialog.Close>
          </div>

          {/* 控制台主体 = 一条完整会话时间线：更早一轮的历史 -> 本轮开始 -> 本轮 Spec -> 工具 / 产出 / 纠偏 -> 终态结论 */}
          <div
            ref={scrollContainerRef}
            onScroll={handleScroll}
            className="chat-stream flex-1 overflow-y-auto overflow-x-hidden min-w-0 px-3.5 sm:px-6 py-4 bg-[color-mix(in_srgb,var(--bg-canvas)_55%,transparent)]"
          >
            {/* 1. 本轮还画不出 Spec（没开始 / 加载中 / 确实没记录）：一行状态，不抢时间线的位置。
                有 Spec 时它就在时间线上（本轮 opener 那条委派方消息），这里不再重复画一遍。 */}
            {specPanel !== 'spec' && !headOpener && (
              <div
                data-handoff-spec-empty={specPanel}
                className="rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-4 py-3 shadow-xs space-y-1.5 min-w-0 break-words"
              >
                <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)] min-w-0">
                  <Target className="w-4 h-4 text-[var(--accent-brand)] shrink-0" />
                  <span className="truncate">{t('chat.handoff.specHeader')}</span>
                </div>
                {specPanel === 'waiting' ? (
                  <div className="flex items-center gap-2 py-0.5 text-xs text-[var(--text-muted)] min-w-0">
                    <Clock className="w-3.5 h-3.5 shrink-0" />
                    <span className="min-w-0 break-words">{t('chat.handoff.waitingStart')}</span>
                  </div>
                ) : specPanel === 'loading' ? (
                  <div className="flex items-center gap-2 py-0.5 text-xs text-[var(--text-muted)] min-w-0">
                    <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                    <span className="min-w-0 break-words">{t('chat.handoff.loadingTrace')}</span>
                  </div>
                ) : (
                  <div className="text-xs text-[var(--text-muted)]">{t('chat.handoff.noInitialInstruction')}</div>
                )}
              </div>
            )}

            {/* 2. 正在排队等待接单卡片 */}
            {executionConvId && current.status === 'queued' && <HandoffQueuedCard />}

            {/* 2b. 更早的步骤：时间线按页加载，翻到这个会话的第一条记录为止 */}
            {hasEarlier && (
              <div className="flex justify-center">
                <button
                  type="button"
                  onClick={handleLoadEarlierClick}
                  disabled={loadingEarlier}
                  className="text-[11px] font-medium text-[var(--accent-brand)] hover:underline transition-colors cursor-pointer inline-flex items-center gap-1 disabled:opacity-60 disabled:cursor-default disabled:no-underline"
                >
                  {loadingEarlier ? (
                    <Loader2 className="w-3 h-3 animate-spin" />
                  ) : (
                    <ChevronUp className="w-3 h-3" />
                  )}
                  <span>{loadingEarlier ? t('chat.handoff.loadingEarlier') : t('chat.handoff.loadEarlier')}</span>
                </button>
              </div>
            )}

            {/* 2c. 本轮 opener 已翻出窗口：在时间线顶端补一次（带「本轮开始」标记）。窗口里没有它时才会走这条。 */}
            {headOpener && (
              <HandoffDelegatorMessage
                entry={headOpener}
                roundStart
                collapsible
                delegatorName={delegatorName}
                ts={headOpener.ts}
                allBots={allBots}
                onOpenBot={onOpenBot}
                onOpenLightbox={lightbox.openAttachments}
                onOpenImage={lightbox.openImage}
              />
            )}

            {/* 3. 时间线：上一轮历史 -> 本轮开始 -> Spec -> 工具 / 输出 / 插话，全部按会话自己的顺序 */}
            <HandoffTimeline
              rows={view.rows}
              showThinking={showThinking}
              showTools={showTools}
              subagent={subagent}
              executorBot={executorBot}
              executorName={executorName}
              delegatorName={delegatorName}
              timelineView={timelineLayout}
              allBots={allBots}
              onOpenBot={onOpenBot}
              onOpenLightbox={lightbox.openAttachments}
              onOpenImage={lightbox.openImage}
            />

            {/* 3b. 流式进行中气泡（与主对话同一套 LiveBubble，合并末尾过程组） */}
            {liveBubbleActive && (
              <LiveBubble
                running={true}
                waitingForUser={liveState?.waitingForUser}
                partial={liveState?.partial ?? ''}
                partialThinking={liveState?.partialThinking}
                tools={liveState?.tools}
                nestedTools={liveState?.nestedTools}
                blockingCompaction={blockingCompaction}
                trailingProcessGroup={timelineLayout.trailingProcessGroup}
                activeBot={executorDisplayBot}
                allBots={allBots}
                showThinking={showThinking}
                showTools={showTools}
                hideHeader={timelineLayout.liveHideHeader}
                onSelectBot={(botId) => onOpenBot?.(botId)}
              />
            )}

            {/* 4 & 5. 实时执行状态与终态结论 / 状态收口 */}
            <HandoffOutcomeCards
              current={current}
              allBots={allBots}
              onOpenBot={onOpenBot}
              resultInTimeline={resultInTimeline}
              subagent={subagent}
              resultLoading={resultLoading}
              resultError={resultError}
              onRetryResult={retryResult}
              onOpenImage={lightbox.openImage}
            />
          </div>

          {/* 独立任务会话的待触发跟进提醒 */}
          {target.source === 'task-session' && effectiveFollowUps.length > 0 && (
            <div className="px-3.5 sm:px-4 pt-2 border-t border-[var(--border-subtle)] bg-[color-mix(in_srgb,var(--bg-surface)_95%,transparent)]">
              <FollowUpPanel
                key={executionConvId ?? ''}
                followUps={effectiveFollowUps}
                onCancelFollowUp={handleCancelFollowUp}
              />
            </div>
          )}

          {/* 尚未生效的待处理队列（仅限独立任务/分身会话）：关闭重开不丢，可取消或打断立即执行 */}
          {target.source === 'task-session' && effectiveQueue.length > 0 && (
            <div className="px-3.5 sm:px-4 pt-2 border-t border-[var(--border-subtle)] bg-[color-mix(in_srgb,var(--bg-surface)_95%,transparent)]">
              <QueuedMessagesPanel
                queue={effectiveQueue}
                expanded={queueExpanded}
                onExpandedChange={setQueueExpanded}
                allBots={allBots}
                onSteerQueue={canSteerQueue ? handleSteerQueue : undefined}
                onInterruptQueue={handleInterruptQueue}
                onCancelQueue={handleCancelQueue}
                onPreviewFullText={onPreviewQueueItem}
                allowBotQueueActions
              />
            </div>
          )}

          {/* 底部控制栏：运行中开放中止与人工插话；终态后收口为明确的只读提示条 */}
          <HandoffInstructionBar
            subagent={subagent}
            isActive={isActive}
            canAppend={canAppend}
            sending={sending}
            cancelling={cancelling}
            instructionText={instructionText}
            actionError={actionError}
            parentBotName={delegatorIsExternal ? t('common.externalAccess') : delegatorBot?.name}
            onBackToParent={
              onOpenBot && delegatorBot
                ? () => {
                    onOpenChange(false);
                    onOpenBot(delegatorBot.id);
                  }
                : undefined
            }
            textareaRef={textareaRef}
            onInstructionChange={setInstructionText}
            onKeyDown={handleKeyDown}
            onSend={() => void handleSendInstruction()}
            onCancel={() => void handleCancelTask()}
          />
        </Dialog.Content>

        {/* 图片放大：挂在 Portal 里、Control 外面 —— 不占用控制台的滚动容器，也不被它的 overflow 裁掉。
            `Dialog.Content` 上的 outside / Esc 守卫保证点放大层不会顺手关掉整个控制台。 */}
        {lightbox.state ? (
          <Suspense fallback={<ModalSkeleton label={t('chat.modals.loadingImage')} />}>
            <ImageLightbox
              images={lightbox.state.images}
              index={lightbox.state.index}
              onIndexChange={lightbox.changeIndex}
            />
          </Suspense>
        ) : null}
      </Dialog.Portal>
    </Dialog.Root>
  );
};

/** 别名导出，方便未来全站语义升级 */
export const SubagentConsoleDialog = BotHandoffDialog;
