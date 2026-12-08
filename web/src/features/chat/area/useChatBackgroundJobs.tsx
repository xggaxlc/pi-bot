import { lazy, Suspense } from 'react';
import { ErrorBoundary } from '../../../components/ErrorBoundary';
import { ModalSkeleton } from '../../../ui/ModalSkeleton';
import type { BackgroundJobView, LiveStateView } from '../../../types';
import { BackgroundJobsPanel } from './BackgroundJobsPanel';
import { useBackgroundJobActions } from './useBackgroundJobActions';

const BackgroundJobLogModal = lazy(() =>
  import('./BackgroundJobLogModal').then((m) => ({ default: m.BackgroundJobLogModal })),
);

/** 有正在跑的后台命令：决定消息区顶部任务条容器要不要出现。 */
export function hasRunningBackgroundJobs(jobs: readonly BackgroundJobView[] | undefined): boolean {
  return Boolean(jobs?.some((job) => job.status === 'running'));
}

/**
 * ChatArea 顶部的后台命令接线（#779）：运行中渲染面板，点「日志」时懒加载日志弹窗。
 *
 * 两个槽位分开返回，是为了保持原有 DOM：面板留在顶部任务条容器里，弹窗挂到容器外
 * （Dialog 走 Portal）—— 任务跑完时容器收起，已经打开的日志窗不会被一起卸载。
 */
export function useChatBackgroundJobs(
  conversationId: string | null,
  liveState: LiveStateView | null | undefined,
) {
  const bgJobs = useBackgroundJobActions(
    conversationId || liveState?.conversationId || null,
    liveState?.backgroundJobs,
  );
  const hasRunning = hasRunningBackgroundJobs(liveState?.backgroundJobs);
  return {
    panel: hasRunning ? (
      <BackgroundJobsPanel {...bgJobs.panelProps} key={`bg-${conversationId ?? ''}`} />
    ) : null,
    modal: bgJobs.modalProps.open ? (
      <ErrorBoundary title="后台命令日志加载异常">
        <Suspense fallback={<ModalSkeleton label="正在加载后台命令日志…" />}>
          <BackgroundJobLogModal {...bgJobs.modalProps} />
        </Suspense>
      </ErrorBoundary>
    ) : null,
  };
}
