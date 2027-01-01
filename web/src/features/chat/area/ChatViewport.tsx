import React, { type RefObject } from 'react';
import { ArrowDown } from 'lucide-react';
import { ErrorBoundary } from '../../../components/ErrorBoundary';
import { Hint } from '../../../components/Tooltip';
import { useI18n } from '../../../lib/i18n';
import type { ChatLiveBanner } from '../../../lib/liveBanner';
import type { TranscriptView } from '../../../lib/transcriptLoad';
import { formatScrollBottomLabel } from '../../../lib/unreadAnchor';
import type { ApprovalRequest, BoardTask, BotConfig, LiveStateView, ScheduledTask, ThreadEntry } from '../../../types';
import { ChatMessageList, type ChatMessageListProps } from '../ChatMessageList';
import { LiveStreamBubble } from '../LiveStreamBubble';
import { ChatMotionButton } from '../motion/MotionPrimitives';
import type { useDecisionAnswers } from '../useDecisionAnswers';
import { TranscriptErrorState, TranscriptLoadingState } from './TranscriptStates';

export interface ChatViewportProps {
  scrollContainerRef: RefObject<HTMLDivElement>;
  messagesEndRef: RefObject<HTMLDivElement>;
  onScroll: () => void;
  transcriptView: TranscriptView;
  onRetryTranscript?: () => void;
  activeBot: BotConfig | null;
  activeConversationId: string | null;
  allBots: BotConfig[];
  entries: ThreadEntry[];
  tasks: BoardTask[];
  schedules: ScheduledTask[];
  approvals: ApprovalRequest[];
  /** 仅用于控制面指纹（列表已按 `liveBannerKey` 窄化，不含 token 级字段）。 */
  listLiveState: ChatLiveBanner | null;
  /** 仅当 `ChatArea` 调用方显式传入（SSR / 组件测试）时下发；生产路径为 `undefined`，流式字段由气泡自订阅。 */
  liveStateProp?: LiveStateView | null;
  running: boolean;
  waitingForUser?: boolean;
  blockingCompaction: boolean;
  liveTurnTail: {
    trailingProcessGroup: ReturnType<typeof import('../ChatEntryRow').resolveTrailingLiveTurn>['trailingProcessGroup'];
    hideHeader: boolean;
  };
  transcriptTruncated: boolean;
  earlierStatus: ChatMessageListProps['earlierStatus'];
  onLoadEarlier: () => void;
  unreadAnchorSeq: number | null;
  showThinking: boolean;
  showTools: boolean;
  scrollToBottomPresent: boolean;
  scrollToBottomVisible: boolean;
  unreadCount: number;
  onScrollToBottomClick: () => void;
  onSelectBot: (botId: string) => void;
  onSelectTask: ChatMessageListProps['onSelectTask'];
  onOpenHandoff: ChatMessageListProps['onOpenHandoff'];
  onOpenSubagent: ChatMessageListProps['onOpenSubagent'];
  onOpenRunsDialog: ChatMessageListProps['onOpenRunsDialog'];
  onDecideApproval?: ChatMessageListProps['onDecideApproval'];
  onOpenLightbox: ChatMessageListProps['onOpenLightbox'];
  onOpenBotMessage: ChatMessageListProps['onOpenBotMessage'];
  onOpenCompaction: ChatMessageListProps['onOpenCompaction'];
  dismissedCompactionError: ChatMessageListProps['dismissedCompactionError'];
  onDismissCompactionError: ChatMessageListProps['onDismissCompactionError'];
  decisionAnswers: ReturnType<typeof useDecisionAnswers>;
  onReply: (entry: ThreadEntry) => void;
  onLocateReply: (entryId: string) => void;
}

/**
 * 聊天主滚动视口：承载加载态/错误态、消息列表、`LiveStreamBubble` 兄弟叶子以及「回到底部」悬浮按钮。
 * 不接收 token 级流式字段（`partial` / `partialThinking` / `tools`），保持 `ChatMessageList` 渲染隔离。
 */
export const ChatViewport: React.FC<ChatViewportProps> = (props) => {
  const { t } = useI18n();
  const {
    scrollContainerRef,
    messagesEndRef,
    onScroll,
    transcriptView,
    onRetryTranscript,
    activeBot,
    activeConversationId,
    allBots,
    entries,
    tasks,
    schedules,
    approvals,
    listLiveState,
    liveStateProp,
    running,
    waitingForUser,
    blockingCompaction,
    liveTurnTail,
    transcriptTruncated,
    earlierStatus,
    onLoadEarlier,
    unreadAnchorSeq,
    showThinking,
    showTools,
    scrollToBottomPresent,
    scrollToBottomVisible,
    unreadCount,
    onScrollToBottomClick,
    onSelectBot,
    onSelectTask,
    onOpenHandoff,
    onOpenSubagent,
    onOpenRunsDialog,
    onDecideApproval,
    onOpenLightbox,
    onOpenBotMessage,
    onOpenCompaction,
    dismissedCompactionError,
    onDismissCompactionError,
    decisionAnswers,
    onReply,
    onLocateReply,
  } = props;

  return (
    <>
      <div
        ref={scrollContainerRef}
        onScroll={onScroll}
        data-chat-scroll=""
        className="flex-1 min-w-0 overflow-y-auto overflow-x-hidden chat-scroll-pane [overflow-anchor:none] px-3 sm:px-6 lg:px-10 py-4 sm:py-6"
      >
        <div data-chat-stream="" className="chat-stream max-w-[780px] mx-auto w-full min-h-full">
          {transcriptView.kind === 'loading' ? (
            <TranscriptLoadingState />
          ) : transcriptView.kind === 'error' ? (
            <TranscriptErrorState message={transcriptView.message} onRetry={onRetryTranscript} />
          ) : (
            <ErrorBoundary key={`${activeBot?.id ?? 'chat'}:${activeConversationId ?? ''}`}>
              <ChatMessageList
                entries={entries}
                activeBot={activeBot}
                allBots={allBots}
                tasks={tasks}
                schedules={schedules}
                approvals={approvals}
                liveState={listLiveState}
                transcriptTruncated={transcriptTruncated}
                earlierStatus={earlierStatus}
                onLoadEarlier={onLoadEarlier}
                unreadAnchorSeq={unreadAnchorSeq}
                showThinking={showThinking}
                showTools={showTools}
                onSelectBot={onSelectBot}
                onSelectTask={onSelectTask}
                onOpenHandoff={onOpenHandoff}
                onOpenSubagent={onOpenSubagent}
                onOpenRunsDialog={onOpenRunsDialog}
                onDecideApproval={onDecideApproval}
                onOpenLightbox={onOpenLightbox}
                onOpenBotMessage={onOpenBotMessage}
                onOpenCompaction={onOpenCompaction}
                dismissedCompactionError={dismissedCompactionError}
                onDismissCompactionError={onDismissCompactionError}
                decisionAnswers={decisionAnswers}
                onReply={onReply}
                onLocateReply={onLocateReply}
              />
              {/* `liveState` 只在调用方显式传入时下发（组件测试 / SSR 静态渲染）；生产路径由 `App` 渲染，
                  没有这个 prop，气泡就自己订阅流式字段 —— token 不会经过 `ChatArea`。 */}
              <LiveStreamBubble
                liveState={liveStateProp}
                running={running}
                waitingForUser={waitingForUser}
                blockingCompaction={blockingCompaction}
                trailingProcessGroup={liveTurnTail.trailingProcessGroup}
                activeBot={activeBot}
                allBots={allBots}
                showThinking={showThinking}
                showTools={showTools}
                hideHeader={liveTurnTail.hideHeader}
                onSelectBot={onSelectBot}
              />
            </ErrorBoundary>
          )}
          <div ref={messagesEndRef} data-messages-end="true" />
        </div>
      </div>

      {scrollToBottomPresent && (
        <Hint label={t('chat.area.scrollBottom')}>
          <ChatMotionButton
            visible={scrollToBottomVisible}
            onClick={onScrollToBottomClick}
            aria-label={t('chat.area.scrollBottom')}
            aria-hidden={!scrollToBottomVisible || undefined}
            tabIndex={!scrollToBottomVisible ? -1 : undefined}
          >
            <ArrowDown className="w-3.5 h-3.5" />
            <span className="text-[11px] font-medium">
              {formatScrollBottomLabel(unreadCount, running)}
            </span>
          </ChatMotionButton>
        </Hint>
      )}
    </>
  );
};
