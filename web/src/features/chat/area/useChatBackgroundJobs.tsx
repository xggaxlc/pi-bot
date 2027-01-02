import { lazy, Suspense } from 'react';
import { ErrorBoundary } from '../../../components/ErrorBoundary';
import { DIALOG_HOST_EXIT_MS, usePresenceValue } from '../../../lib/usePresence';
import { ModalSkeleton } from '../../../ui/ModalSkeleton';
import type { BackgroundJobView, LiveStateView } from '../../../types';
import { BackgroundJobsPanel } from './BackgroundJobsPanel';
import { useBackgroundJobActions } from './useBackgroundJobActions';
import { useI18n } from '../../../lib/i18n';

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
  const { t } = useI18n();
  const bgJobs = useBackgroundJobActions(
    conversationId || liveState?.conversationId || null,
    liveState?.backgroundJobs,
  );
  const logModalPresence = usePresenceValue(
    bgJobs.modalProps.open ? bgJobs.modalProps.job : null,
    DIALOG_HOST_EXIT_MS,
  );
  const hasRunning = hasRunningBackgroundJobs(liveState?.backgroundJobs);
  return {
    panel: hasRunning ? (
      <BackgroundJobsPanel {...bgJobs.panelProps} key={`bg-${conversationId ?? ''}`} />
    ) : null,
    modal: logModalPresence.present && logModalPresence.value ? (
      <ErrorBoundary title="dialogs.eb.bgLog">
        <Suspense fallback={<ModalSkeleton label={t('chat.bg.loadingLogModal')} variant="sheet" />}>
          <BackgroundJobLogModal
            {...bgJobs.modalProps}
            open={logModalPresence.visible}
            job={logModalPresence.value}
          />
        </Suspense>
      </ErrorBoundary>
    ) : null,
  };
}
