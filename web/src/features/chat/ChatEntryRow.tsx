/**
 * 时间线上的一行（W-c 第三刀，`07-spec-web-batch2` §2 第 3 条）。
 *
 * 为什么单独一个组件：`ChatMessageList` 里这一大段 JSX 以前是 `shownEntries.map((entry, index) => {…})` 的
 * 内联函数体 —— 列表一重画（新消息、任务 SSE、审批、展开某一项），**每一行**都跟着重画，每行的 markdown
 * 也重新解析。抽成组件 + `React.memo` 之后，只有「这一行自己的输入变了」的那几行会重画（比较函数是导出的
 * {@link chatEntryRowPropsEqual}，根测试直接跑，不需要 Profiler）。
 *
 * 各分支渲染与纯函数模型已拆至 `./entry/*`；本文件保留公开导出与 `React.memo` 边界。
 */
import React from 'react';
import { processGroupEqual } from '../../lib/processGroup';
import { isDispatchFailure, isDispatchToolEntry } from '../../lib/dispatchCollapse';
import { isLegacyTaskReport } from '../../lib/legacyTaskRef';
import { AttachmentList } from './AttachmentList';
import { ProcessStepGroup } from './ProcessStepGroup';
import { ToolExecutionCard } from './ToolExecutionCard';
import { ScheduledReportCard } from '../board/ScheduledReportCard';
import { SecretRequestCard } from './SecretRequestCard';
import { WorkspaceCard } from './WorkspaceCard';
import { ErrorBoundary } from '../../components/ErrorBoundary';
import { ExtCardRow } from '../extensions/ExtCardRow';
import { SwarmCard } from '../swarm/SwarmCard';
import { SwarmNoticeRow } from '../swarm/SwarmNoticeRow';
import { SwarmWakeRow } from '../swarm/SwarmWakeRow';
import {
  botsContentKey,
  formatEntryTimestamp,
  shouldRenderChatEntry,
  type ChatEntryRowProps,
} from './entry/rowModel';
import { WorkCardRow } from './entry/WorkCardRow';
import {
  BotMessageEntryRow,
  CompactionDividerRow,
  LegacyTaskReportRow,
  SystemNoteRow,
  TaskCardEntryRow,
  WorkProgressEntryRow,
} from './entry/StructuredEntryRows';
import { FeishuMessageRow } from './entry/FeishuMessageRow';
import { hasVisibleAssistantFooter, MessageBubbleRow } from './entry/MessageBubbleRow';
import { useI18n } from '../../lib/i18n';
import { KeyedSlot, useKeyedSlot, useListSlot } from '../../plugins';

export {
  buildChatEntryRows,
  chatEntryRowKey,
  describeBotMessage,
  findTrailingProcessRowIndex,
  formatEntryTimestamp,
  resolveEntryDisplayTs,
  resolveTrailingLiveTurn,
  shouldRenderChatEntry,
  type ChatEntryRowModel,
  type ChatEntryRowProps,
} from './entry/rowModel';

/**
 * 一行的 memo 比较（W-c 第三刀，替代「整张时间线跟着父组件重画」）。
 *
 * 1. `entry.id` / `entry.seq` 对不上 = 换了一行 → 必须重画；
 * 2. `entry` 对象换了就重画（快照重解析、决定卡补丁都会给出新对象）；
 * 3. 其余 props 逐项比（`allBots` 按内容指纹，回调由父组件 `useCallback` 固定）。
 */
export function chatEntryRowPropsEqual(prev: ChatEntryRowProps, next: ChatEntryRowProps): boolean {
  if (prev.entry.id !== next.entry.id || prev.entry.seq !== next.entry.seq) return false;
  if (prev.entry !== next.entry) return false;
  const needsExtensions = next.entry.role === 'assistant' && Boolean(next.entry.telemetry);
  return (
    prev.rowKey === next.rowKey &&
    prev.workCard === next.workCard &&
    processGroupEqual(prev.processGroup, next.processGroup) &&
    prev.hidden === next.hidden &&
    prev.reportStack === next.reportStack &&
    prev.collapsedIntoPrev === next.collapsedIntoPrev &&
    prev.showTurnHeader === next.showTurnHeader &&
    prev.turnStreaming === next.turnStreaming &&
    prev.hideBubbleHeader === next.hideBubbleHeader &&
    prev.thinkingFolded === next.thinkingFolded &&
    prev.displayTs === next.displayTs &&
    prev.task === next.task &&
    prev.subagentRun === next.subagentRun &&
    prev.schedule === next.schedule &&
    prev.activeBot === next.activeBot &&
    prev.showThinking === next.showThinking &&
    prev.showTools === next.showTools &&
    prev.workCardExpanded === next.workCardExpanded &&
    prev.reportExpanded === next.reportExpanded &&
    prev.continuePending === next.continuePending &&
    prev.continueError === next.continueError &&
    prev.stopPending === next.stopPending &&
    prev.stopError === next.stopError &&
    prev.decisionPending === next.decisionPending &&
    prev.decisionNotices === next.decisionNotices &&
    (!needsExtensions || prev.extensions === next.extensions) &&
    prev.onExtCardUpdated === next.onExtCardUpdated &&
    prev.onSelectBot === next.onSelectBot &&
    prev.onSelectTask === next.onSelectTask &&
    prev.onOpenHandoff === next.onOpenHandoff &&
    prev.onOpenSubagent === next.onOpenSubagent &&
    prev.onOpenRunsDialog === next.onOpenRunsDialog &&
    prev.onOpenLightbox === next.onOpenLightbox &&
    prev.onOpenBotMessage === next.onOpenBotMessage &&
    prev.onOpenCompaction === next.onOpenCompaction &&
    prev.onReply === next.onReply &&
    prev.onLocateReply === next.onLocateReply &&
    prev.onToggleReport === next.onToggleReport &&
    prev.onToggleWorkCard === next.onToggleWorkCard &&
    prev.onContinueWork === next.onContinueWork &&
    prev.onStopWork === next.onStopWork &&
    prev.onAnswerDecision === next.onAnswerDecision &&
    botsContentKey(prev.allBots) === botsContentKey(next.allBots)
  );
}

export const ChatEntryRow = React.memo(function ChatEntryRow({
  entry,
  rowKey,
  workCard,
  processGroup,
  hidden = false,
  reportStack,
  collapsedIntoPrev = false,
  showTurnHeader = false,
  turnStreaming = false,
  hideBubbleHeader = false,
  thinkingFolded = false,
  displayTs = 0,
  task,
  subagentRun,
  schedule,
  activeBot,
  allBots,
  showThinking = true,
  showTools = false,
  workCardExpanded = false,
  reportExpanded = false,
  continuePending = false,
  continueError,
  stopPending = false,
  stopError,
  decisionPending,
  decisionNotices,
  extensions,
  onExtCardUpdated,
  onSelectBot,
  onSelectTask,
  onOpenHandoff,
  onOpenSubagent,
  onOpenRunsDialog,
  onOpenLightbox,
  onOpenBotMessage,
  onOpenCompaction,
  onReply,
  onLocateReply,
  onToggleReport,
  onToggleWorkCard,
  onContinueWork,
  onStopWork,
  onAnswerDecision,
}: ChatEntryRowProps) {
  const { t } = useI18n();
  const customRenderer = useKeyedSlot('entry.renderer', entry.kind, undefined, activeBot?.id);
  const kernelFooterEntries = useListSlot('message.footer', undefined, activeBot?.id);
  if (workCard) {
    return (
      <WorkCardRow
        workCard={workCard}
        entry={entry}
        task={task}
        subagentRun={subagentRun}
        activeBot={activeBot}
        allBots={allBots}
        showThinking={showThinking}
        showTools={showTools}
        expanded={workCardExpanded}
        continuePending={continuePending}
        continueError={continueError}
        stopPending={stopPending}
        stopError={stopError}
        decisionPending={decisionPending}
        decisionNotices={decisionNotices}
        onSelectBot={onSelectBot}
        onSelectTask={onSelectTask}
        onOpenHandoff={onOpenHandoff}
        onOpenSubagent={onOpenSubagent}
        onToggleWorkCard={onToggleWorkCard}
        onContinueWork={onContinueWork}
        onStopWork={onStopWork}
        onAnswerDecision={onAnswerDecision}
      />
    );
  }

  if (hidden) return null;

  if (processGroup) {
    return (
      <ProcessStepGroup
        group={processGroup}
        showThinking={showThinking}
        showTools={showTools}
        turnHeader={
          showTurnHeader
            ? {
                activeBot,
                timestamp: displayTs,
                timestampLabel: formatEntryTimestamp(displayTs),
                streaming: turnStreaming,
              }
            : undefined
        }
      />
    );
  }

  if (entry.role === 'process-summary') return null;

  if (customRenderer) {
    return (
      <KeyedSlot
        name="entry.renderer"
        slotKey={entry.kind}
        botId={activeBot?.id}
        slotProps={{ entry, activeBot, allBots }}
      />
    );
  }

  if (entry.role === 'work-progress') {
    return (
      <WorkProgressEntryRow
        entry={entry}
        showTools={showTools}
        decisionPending={decisionPending}
        decisionNotices={decisionNotices}
        onAnswerDecision={onAnswerDecision}
      />
    );
  }
  if (entry.role === 'workspace-card' && entry.workspace) {
    // 工作区卡片（`share_workspace`）：路径 + 备注 + 「在 VS Code 中打开 / 复制路径」，链接由后端现算。
    // 与扩展交互卡同一处理：一张卡片渲染炸了只隔离它自己，不能把整条聊天记录打断。
    return (
      <ErrorBoundary
        fallback={
          <div className="my-1.5 pl-11 text-[11.5px] text-rose-600 dark:text-rose-400">
            {t('chat.entryRow.workspaceCardError')}
          </div>
        }
      >
        <WorkspaceCard entry={entry} />
      </ErrorBoundary>
    );
  }

  if (entry.role === 'swarm-card' && entry.swarmCard) {
    return (
      <ErrorBoundary
        fallback={
          <div className="my-1.5 pl-11 text-[11.5px] text-rose-600 dark:text-rose-400">
            {t('swarm.card.error')}
          </div>
        }
      >
        <SwarmCard entry={entry} />
      </ErrorBoundary>
    );
  }

  if (entry.role === 'swarm-wake' && entry.swarmWake) {
    return <SwarmWakeRow entry={entry} />;
  }

  if (entry.role === 'secret-request' && entry.secretRequest) {
    return <SecretRequestCard request={entry.secretRequest} showId={showTools} />;
  }

  if (entry.role === 'ext-card' && entry.extCard) {
    return (
      <ErrorBoundary
        fallback={
          <div className="my-1.5 pl-11 text-[11.5px] text-rose-600 dark:text-rose-400">
            {t('chat.entryRow.extCardError')}
          </div>
        }
      >
        <ExtCardRow
          card={entry.extCard}
          showId={showTools}
          onCardUpdated={onExtCardUpdated}
        />
      </ErrorBoundary>
    );
  }

  if (entry.role === 'bot-message') {
    return (
      <BotMessageEntryRow
        entry={entry}
        activeBotId={activeBot?.id}
        allBots={allBots}
        onOpenBotMessage={onOpenBotMessage}
      />
    );
  }

  if (entry.role === 'task-card') {
    return (
      <TaskCardEntryRow
        entry={entry}
        task={task}
        allBots={allBots}
        onSelectTask={onSelectTask}
        onOpenHandoff={onOpenHandoff}
      />
    );
  }

  // 定时汇报卡（`app.scheduled-report`，S-a §2.1）。
  if (entry.role === 'scheduled-report') {
    return (
      <ScheduledReportCard
        entry={entry}
        older={reportStack?.older ?? []}
        schedule={schedule}
        expanded={reportExpanded}
        onToggle={() => onToggleReport(rowKey)}
        onOpenRuns={onOpenRunsDialog}
        allBots={allBots}
        onSelectBot={onSelectBot}
        showThinking={showThinking}
      />
    );
  }

  if (entry.kind === 'app.compaction' || (entry.role === 'divider' && entry.kind === 'app.compaction')) {
    return <CompactionDividerRow entry={entry} onOpenCompaction={onOpenCompaction} />;
  }

  if (entry.role === 'divider') {
    return null;
  }

  if (entry.role === 'note') {
    if (entry.swarmNotice) {
      return (
        <ErrorBoundary fallback={<SystemNoteRow entry={entry} />}>
          <SwarmNoticeRow entry={entry} />
        </ErrorBoundary>
      );
    }
    if (entry.feishu) {
      return (
        <FeishuMessageRow
          entry={entry}
          displayTs={displayTs}
          onOpenLightbox={onOpenLightbox}
        />
      );
    }
    if (collapsedIntoPrev) return null;
    if (!entry.attachments?.length) return <SystemNoteRow entry={entry} />;
    return (
      <>
        <SystemNoteRow entry={entry} />
        <div className="flex justify-center px-4">
          <AttachmentList attachments={entry.attachments} entryId={entry.id} onOpenLightbox={onOpenLightbox} />
        </div>
      </>
    );
  }

  const isDispatchTool = isDispatchToolEntry(entry);
  if (isDispatchTool && isDispatchFailure(entry, task)) {
    if (collapsedIntoPrev) return null;
    return (
      <div className="pl-10 flex justify-start">
        <ToolExecutionCard
          toolName={entry.toolName}
          text={entry.text}
          textChars={entry.textChars}
          toolArgs={entry.toolArgs}
          toolArgsPreview={entry.toolArgsPreview}
          toolArgsChars={entry.toolArgsChars}
          toolArgsTruncated={entry.toolArgsTruncated}
          durationMs={entry.durationMs}
          entryId={entry.id}
          conversationId={entry.conversationId}
          status="error"
        />
      </div>
    );
  }

  if (entry.role === 'tool') {
    // 没有 taskId 的历史成功派单不能并入工作卡：普通视图不再画匿名横幅，开发者视图按普通工具记录展示。
    if (!showTools) return null;
    return (
      <div className="pl-10 flex justify-start">
        <ToolExecutionCard
          toolName={entry.toolName}
          text={entry.text}
          textChars={entry.textChars}
          toolArgs={entry.toolArgs}
          toolArgsPreview={entry.toolArgsPreview}
          toolArgsChars={entry.toolArgsChars}
          toolArgsTruncated={entry.toolArgsTruncated}
          durationMs={entry.durationMs}
          entryId={entry.id}
          conversationId={entry.conversationId}
          status={entry.failed ? 'error' : 'success'}
        />
      </div>
    );
  }

  if (isLegacyTaskReport(entry)) {
    return (
      <LegacyTaskReportRow
        entry={entry}
        rowKey={rowKey}
        task={task}
        allBots={allBots}
        showThinking={showThinking}
        expanded={reportExpanded}
        onToggleReport={onToggleReport}
        onSelectBot={onSelectBot}
        onSelectTask={onSelectTask}
      />
    );
  }

  if (
    !shouldRenderChatEntry(entry, { showThinking }) &&
    !hasVisibleAssistantFooter(entry, extensions, activeBot?.id, kernelFooterEntries)
  ) {
    return null;
  }

  return (
    <MessageBubbleRow
      entry={entry}
      displayTs={displayTs}
      activeBot={activeBot}
      allBots={allBots}
      showThinking={showThinking && !thinkingFolded}
      hideHeader={hideBubbleHeader}
      extensions={extensions}
      onReply={onReply}
      onLocateReply={onLocateReply}
      onSelectBot={onSelectBot}
      onOpenLightbox={onOpenLightbox}
    />
  );
}, chatEntryRowPropsEqual);
