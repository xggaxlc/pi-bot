import React, { useState, useEffect, useLayoutEffect, useRef } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { X, Loader2, Clock, Target, ChevronDown, ChevronUp, Cpu, Sparkles, Gauge } from 'lucide-react';
import { BotConfig, FollowUpView, ModelInfo, QueuedSubmission } from '../../types';
import { BotAvatarIcon } from '../../components/BotAvatarIcon';
import { useSlice } from '../../store/useStore';
import { formatThinkingLabel, THINKING_LABELS } from '../../lib/modelThinking';
import { MessageRenderer } from './MessageRenderer';
import { ProcessStepGroup } from './ProcessStepGroup';
import { buildFoldedProcessLayout } from '../../lib/processGroup';
import { describeSpecPanel, selectExecutionView } from '../../lib/taskExecutionView';
import { SPEC_COLLAPSED_MAX_PX, specToggleVisible } from '../../lib/specCollapse';
import {
  formatTime,
  formatWorkContext,
  type HandoffTask,
  resolveExecutor,
  resolveWorkContextWindow,
  resolveWorkModelLabel,
  workContextBadgeToneClass,
} from './handoff/handoffDescribe';
import { useWorkElapsedLabel } from './handoff/useWorkElapsedLabel';
import { HandoffStatusBadge } from './handoff/HandoffStatusBadge';
import { HandoffTraceItem } from './handoff/HandoffTraceItem';
import { HandoffOutcomeCards, HandoffQueuedCard } from './handoff/HandoffOutcomeCards';
import { HandoffInstructionBar } from './handoff/HandoffInstructionBar';
import { FollowUpPanel } from './area/FollowUpPanel';
import { QueuedMessagesPanel } from './area/QueuedMessagesPanel';
import { useBotHandoff } from './handoff/useBotHandoff';
import { WORKBENCH_CONTENT_MOTION_CLASS, WORKBENCH_OVERLAY_CLASS, WORKBENCH_SAFE_AREA_CLASS } from '../../ui/workbenchLayer';
import { cn } from '../../lib/utils';
import { Button } from '../../ui/Button';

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
 * 子 Agent 执行控制台：站在 **worker 视角** —— 只展示该执行 Bot 自己收到的首条指令（Spec）与其后的执行轨迹。
 * 上级 Bot 的原始任务描述（`task.spec`）不在此窗口出现，也不会被当作空态填充物。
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
  const storeModels = useSlice((state) => state.session.models);
  const catalogModels = availableModels ?? storeModels;
  const {
    entries,
    specEntry,
    hasEarlier,
    loadingEarlier,
    handleLoadEarlier,
    queue,
    followUps,
    queueExpanded,
    setQueueExpanded,
    loading,
    entriesError,
    retryEntries,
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
    textareaRef,
    handleSendInstruction,
    handleSteerQueue,
    handleInterruptQueue,
    handleCancelQueue,
    handleCancelFollowUp,
    handleCancelTask,
    handleKeyDown,
  } = useBotHandoff(open, task);
  const effectiveQueue = queue.length > 0 ? queue : initialQueue ?? [];
  const effectiveFollowUps = followUps.length > 0 ? followUps : initialFollowUps ?? [];

  const [specExpanded, setSpecExpanded] = useState(false);
  /**
   * Whether the collapsed Spec body actually hides something (`scrollHeight` > the clamped `clientHeight`).
   * `null` = not measured yet, see `specToggleVisible`.
   */
  const [specOverflows, setSpecOverflows] = useState<boolean | null>(null);
  const specBodyRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (open) setSpecExpanded(false);
  }, [open, task?.id]);

  // Measure the collapsed Spec body so the toggle only appears when it really reveals something (D124).
  // Lives **below the refs and above any early return** so hook count never shifts between renders (React #310).
  useLayoutEffect(() => {
    if (specExpanded) return;
    const element = specBodyRef.current;
    if (!element) return;
    const measure = () => setSpecOverflows(element.scrollHeight > element.clientHeight + 1);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [open, specExpanded, entries]);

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

  if (!task || !current) return null;

  const { executorBot, executorName } = resolveExecutor(current, fromBot, toBot, allBots);
  const workModelLabel = resolveWorkModelLabel(workModel, catalogModels);
  const resolvedContextWindow = resolveWorkContextWindow(workModel, workContextWindow, catalogModels);
  const workContext = formatWorkContext(workContextTokens, resolvedContextWindow);

  // worker 视角切片：Spec = 实际收到的首条指令（后端单独查，不受窗口大小影响），轨迹从它之后开始（按 id 排除）。
  const view = selectExecutionView(entries, { showThinking, showTools }, specEntry);
  const specPanel = describeSpecPanel({ source: target.source, loading, spec: view.spec, error: Boolean(entriesError) });
  const traceProcessLayout = buildFoldedProcessLayout(view.trace, { showThinking, showTools });

  /** 记下点击前的容器高度，交给上面的验位 effect 把视线拉回来。 */
  const handleLoadEarlierClick = () => {
    const element = scrollContainerRef.current;
    earlierAnchorRef.current = element ? { height: element.scrollHeight, firstId: entries[0]?.id ?? null } : null;
    void handleLoadEarlier();
  };

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className={cn(WORKBENCH_OVERLAY_CLASS, "transition-opacity")} />
        <Dialog.Content
          aria-describedby={undefined}
          className={cn(
            "fixed top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[94vw] max-w-[720px] h-[88vh] h-[88dvh] max-h-[760px] bg-[var(--bg-elevated)] text-[var(--text-primary)] rounded-[var(--radius-xl)] shadow-lg z-50 flex flex-col overflow-hidden border border-[var(--border-subtle)]",
            WORKBENCH_CONTENT_MOTION_CLASS,
            WORKBENCH_SAFE_AREA_CLASS,
          )}
        >
          {/* 对话框标题（满足无障碍要求同时作为控制台 Header） */}
          <Dialog.Title className="sr-only">
            {`${executorName} · 任务执行`}
          </Dialog.Title>

          {/* 顶部 Header：清晰的从属单实体结构 [Avatar] Dev 2 · 任务执行 + 状态徽标 */}
          <div className="pt-4 pb-3.5 px-4 sm:px-6 flex items-center justify-between border-b border-[var(--border-subtle)] select-none bg-[var(--bg-surface)]">
            <div className="flex items-center gap-3 min-w-0">
              <BotAvatarIcon avatar={executorBot?.avatar} name={executorName} size="md" />
              <div className="flex flex-col min-w-0">
                <div className="flex items-center gap-2 min-w-0 flex-wrap">
                  <span className="font-bold text-sm text-[var(--text-primary)] truncate">
                    {executorName} · 任务执行
                  </span>
                  <HandoffStatusBadge status={current.status} />
                  {((workModelLabel && workModel) || workThinking || workContext) && (
                    <div className="inline-flex items-center gap-1.5 min-w-0 max-w-full flex-wrap">
                      {workModelLabel && workModel && (
                        <span
                          data-testid="handoff-model-badge"
                          title={`${workModel.provider}/${workModel.modelId}`}
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] font-medium bg-[var(--bg-surface-2)] text-[var(--text-secondary)] border border-[var(--border-subtle)] max-w-[180px] sm:max-w-[240px]"
                        >
                          <Cpu className="w-3 h-3 text-[var(--text-muted)] shrink-0" aria-hidden="true" />
                          <span className="truncate">{workModelLabel}</span>
                        </span>
                      )}
                      {workThinking && (
                        <span
                          data-testid="handoff-thinking-badge"
                          title={`思考等级：${THINKING_LABELS[workThinking] ?? workThinking}`}
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] font-medium bg-[var(--bg-surface-2)] text-[var(--text-secondary)] border border-[var(--border-subtle)] shrink-0"
                        >
                          <Sparkles className="w-3 h-3 text-[var(--accent-brand)] shrink-0" aria-hidden="true" />
                          <span>{formatThinkingLabel(workThinking)}</span>
                        </span>
                      )}
                      {workContext && (
                        <span
                          data-testid="handoff-context-badge"
                          title={workContext.title}
                          className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] font-medium border tabular-nums shrink-0 ${workContextBadgeToneClass(workContext.tone)}`}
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
                    任务 #{current.id.slice(0, 12)}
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
                aria-label="关闭控制台"
              >
                <X className="w-4 h-4" />
              </button>
            </Dialog.Close>
          </div>

          {/* 工作流内容透视区：初始 Spec -> 思考过程 -> 工具折叠轨迹 -> 中途追加 -> 最终结论 */}
          <div
            ref={scrollContainerRef}
            className="flex-1 overflow-y-auto overflow-x-hidden min-w-0 px-3.5 sm:px-6 py-4 space-y-4 bg-[var(--bg-canvas)]/55"
          >
            {/* 1. 初始执行目标卡片 (Spec) */}
            <div className="rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-4 shadow-xs space-y-2 min-w-0 break-words">
              <div className="flex items-center justify-between text-xs min-w-0">
                <div className="flex items-center gap-1.5 font-semibold text-[var(--text-primary)] min-w-0">
                  <Target className="w-4 h-4 text-[var(--accent-brand)] shrink-0" />
                  <span className="truncate">执行目标 (Spec)</span>
                </div>
                {specPanel === 'spec' && (
                  <span className="text-[10.5px] text-[var(--text-muted)] shrink-0">{formatTime(current.createdAt)}</span>
                )}
              </div>

              {specPanel === 'spec' ? (
                <div className="space-y-1 min-w-0">
                  <div className="relative min-w-0">
                    <div
                      ref={specBodyRef}
                      className="text-xs text-[var(--text-primary)] leading-relaxed transition-all min-w-0 break-words overflow-hidden"
                      // A real height limit: `line-clamp` cannot clamp markdown's block content (D124).
                      style={specExpanded ? undefined : { maxHeight: SPEC_COLLAPSED_MAX_PX }}
                    >
                      <MessageRenderer content={view.spec} allBots={allBots} onSelectBot={onOpenBot} />
                    </div>
                    {!specExpanded && specOverflows && (
                      <div
                        aria-hidden="true"
                        className="pointer-events-none absolute inset-x-0 bottom-0 h-10 bg-gradient-to-t from-[var(--bg-elevated)] via-[var(--bg-elevated)]/75 to-transparent rounded-b-[var(--radius-md)]"
                      />
                    )}
                  </div>
                  {specToggleVisible(specOverflows) && (
                    <button
                      type="button"
                      onClick={() => setSpecExpanded(!specExpanded)}
                      className="text-[11px] font-medium text-[var(--accent-brand)] hover:underline transition-colors cursor-pointer pt-0.5 inline-flex items-center gap-0.5"
                    >
                      <span>{specExpanded ? '收起目标说明' : '展开查看完整目标'}</span>
                      {specExpanded ? (
                        <ChevronDown className="w-3 h-3 rotate-180 transition-transform" />
                      ) : (
                        <ChevronDown className="w-3 h-3 transition-transform" />
                      )}
                    </button>
                  )}
                </div>
              ) : specPanel === 'waiting' ? (
                <div className="flex items-center gap-2 py-1 text-xs text-[var(--text-muted)] min-w-0">
                  <Clock className="w-3.5 h-3.5 shrink-0" />
                  <span className="min-w-0 break-words">等待执行启动</span>
                </div>
              ) : specPanel === 'loading' ? (
                <div className="flex items-center gap-2 py-1 text-xs text-[var(--text-muted)] min-w-0">
                  <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                  <span className="min-w-0 break-words">正在加载执行流轨迹…</span>
                </div>
              ) : specPanel === 'error' ? (
                <div className="flex flex-col gap-2 py-1 text-xs text-rose-600 dark:text-rose-400 min-w-0" data-testid="handoff-trace-error">
                  <span className="min-w-0 break-words">{entriesError ?? '执行轨迹加载失败，请稍后重试。'}</span>
                  <Button type="button" variant="secondary" size="xs" onClick={retryEntries} className="self-start">
                    重新加载轨迹
                  </Button>
                </div>
              ) : (
                <div className="text-xs text-[var(--text-muted)] py-1">（本次执行未记录首条指令）</div>
              )}
            </div>

            {/* 2. 正在排队等待接单卡片 */}
            {executionConvId && current.status === 'queued' && <HandoffQueuedCard />}

            {/* 2b. 更早的步骤：轨迹按页加载，翻到这条执行的第一条记录为止（Spec 卡不依赖窗口） */}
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
                  <span>{loadingEarlier ? '正在加载更早的步骤…' : '加载更早的步骤'}</span>
                </button>
              </div>
            )}

            {/* 3. 执行轨迹流：按主聊天框规则把纯思考与普通工具调用合并为过程组，再渲染正文产出与追加指示 */}
            {view.trace.map((entry, index) => {
              if (traceProcessLayout.hidden.has(index)) return null;
              const processGroup = traceProcessLayout.anchors.get(index);
              if (processGroup) {
                return (
                  <div key={processGroup.id} className="min-w-0">
                    <ProcessStepGroup group={processGroup} flush />
                  </div>
                );
              }
              return (
                <HandoffTraceItem
                  key={entry.id || `entry-${index}`}
                  entry={entry}
                  showThinking={showThinking && !traceProcessLayout.thinkingFolded.has(index)}
                  executorBot={executorBot}
                  executorName={executorName}
                  allBots={allBots}
                  onOpenBot={onOpenBot}
                />
              );
            })}

            {/* 4 & 5. 实时执行状态与终态结论卡片 */}
            <HandoffOutcomeCards
              current={current}
              allBots={allBots}
              onOpenBot={onOpenBot}
              resultLoading={resultLoading}
              resultError={resultError}
              onRetryResult={retryResult}
            />
          </div>

          {/* 独立任务会话的待触发跟进提醒 */}
          {target.source === 'task-session' && effectiveFollowUps.length > 0 && (
            <div className="px-3.5 sm:px-4 pt-2 border-t border-[var(--border-subtle)] bg-[var(--bg-surface)]/95">
              <FollowUpPanel
                key={executionConvId ?? ''}
                followUps={effectiveFollowUps}
                onCancelFollowUp={handleCancelFollowUp}
              />
            </div>
          )}

          {/* 尚未生效的待处理队列（仅限独立任务/分身会话）：关闭重开不丢，可取消或打断立即执行 */}
          {target.source === 'task-session' && effectiveQueue.length > 0 && (
            <div className="px-3.5 sm:px-4 pt-2 border-t border-[var(--border-subtle)] bg-[var(--bg-surface)]/95">
              <QueuedMessagesPanel
                queue={effectiveQueue}
                expanded={queueExpanded}
                onExpandedChange={setQueueExpanded}
                allBots={allBots}
                onSteerQueue={handleSteerQueue}
                onInterruptQueue={handleInterruptQueue}
                onCancelQueue={handleCancelQueue}
                onPreviewFullText={onPreviewQueueItem}
                allowBotQueueActions
              />
            </div>
          )}

          {/* 底部常驻控制与追加输入栏 */}
          <HandoffInstructionBar
            subagent={subagent}
            isActive={isActive}
            canAppend={canAppend}
            sending={sending}
            cancelling={cancelling}
            instructionText={instructionText}
            actionError={actionError}
            textareaRef={textareaRef}
            onInstructionChange={setInstructionText}
            onKeyDown={handleKeyDown}
            onSend={() => void handleSendInstruction()}
            onCancel={() => void handleCancelTask()}
          />
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
};

/** 别名导出，方便未来全站语义升级 */
export const SubagentConsoleDialog = BotHandoffDialog;
