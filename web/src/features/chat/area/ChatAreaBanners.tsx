import React, { lazy, Suspense } from 'react';
import { ErrorBoundary } from '../../../components/ErrorBoundary';
import type { TodoMutationAction } from '../../../lib/api';
import type { LiveStateView } from '../../../types';
import { FollowUpPanel } from './FollowUpPanel';
import { TodoPanelSkeleton } from './TodoPanelSkeleton';
import { TranscriptSyncErrorBanner } from './TranscriptStates';
import { hasRunningBackgroundJobs, useChatBackgroundJobs } from './useChatBackgroundJobs';

const TodoPanel = lazy(() =>
  import('./TodoPanel').then((m) => ({ default: m.TodoPanel })),
);

export interface ChatAreaBannersProps {
  activeConversationId: string | null;
  liveState?: LiveStateView | null;
  showSyncError: boolean;
  transcriptSyncError: string | null;
  onRetryTranscript?: () => void;
  onUpdateTodos?: (action: TodoMutationAction, id?: string) => Promise<void>;
  onCancelFollowUp?: (followUpId: string) => Promise<void>;
}

/**
 * 消息滚动区上方的状态条区域：后台同步失败细条、待办条（lazy）、运行中后台命令面板（日志弹窗挂在容器外避免随收起卸载）及后续定时提醒面板。
 */
export const ChatAreaBanners: React.FC<ChatAreaBannersProps> = ({
  activeConversationId,
  liveState,
  showSyncError,
  transcriptSyncError,
  onRetryTranscript,
  onUpdateTodos,
  onCancelFollowUp,
}) => {
  const hasTodos = Boolean(liveState?.todos && liveState.todos.length > 0);
  const hasFollowUps = Boolean(liveState?.followUps && liveState.followUps.length > 0);
  const hasRunningBgJobs = hasRunningBackgroundJobs(liveState?.backgroundJobs);
  const chatBgJobs = useChatBackgroundJobs(activeConversationId, liveState);

  return (
    <>
      {/* 后台补拉失败时：顶栏下方全宽细条，有明确边界、不遮消息、不挡输入框。 */}
      {showSyncError ? (
        <TranscriptSyncErrorBanner error={transcriptSyncError} onRetry={onRetryTranscript} />
      ) : null}

      {hasTodos || hasFollowUps || hasRunningBgJobs ? (
        <div className="px-3 sm:px-6 lg:px-10 pt-2 shrink-0 z-10">
          <div className="max-w-[780px] mx-auto w-full space-y-1.5">
            {hasTodos ? (
              <ErrorBoundary title="dialogs.eb.todo">
                <Suspense fallback={<TodoPanelSkeleton />}>
                  <TodoPanel todos={liveState!.todos!} key={activeConversationId ?? undefined} onUpdateTodos={onUpdateTodos} />
                </Suspense>
              </ErrorBoundary>
            ) : null}
            {chatBgJobs.panel}
            {hasFollowUps ? (
              <FollowUpPanel
                followUps={liveState!.followUps!}
                key={`fu-${activeConversationId ?? ''}`}
                onCancelFollowUp={onCancelFollowUp}
              />
            ) : null}
          </div>
        </div>
      ) : null}
      {chatBgJobs.modal}
    </>
  );
};
