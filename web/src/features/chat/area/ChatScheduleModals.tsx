import React, { lazy, Suspense } from 'react';
import type { BotConfig, ScheduledTask } from '../../../types';
import type { ScheduleDraftPayload } from '../../../lib/api';
import { ModalSkeleton } from '../../../ui/ModalSkeleton';
import { ErrorBoundary } from '../../../components/ErrorBoundary';
import { DIALOG_HOST_EXIT_MS, usePresence, usePresenceValue } from '../../../lib/usePresence';
import { useI18n } from '../../../lib/i18n';
import { useChatActions } from './ChatActionsContext';

/*
 * 定时任务相关重弹窗（按需懒加载，只在打开时挂载）。
 */
const ScheduleTaskModal = lazy(() =>
  import('../../board/ScheduleTaskModal').then((m) => ({ default: m.ScheduleTaskModal })),
);
const ScheduleDetailModal = lazy(() =>
  import('../../board/ScheduleDetailModal').then((m) => ({ default: m.ScheduleDetailModal })),
);
const ScheduleRunsDialog = lazy(() =>
  import('../../board/ScheduleRunsDialog').then((m) => ({ default: m.ScheduleRunsDialog })),
);

export interface ChatScheduleModalsState {
  modalOpen: boolean;
  onModalOpenChange: (open: boolean) => void;
  editing: ScheduledTask | null;
  onSave?: (payload: ScheduleDraftPayload, existingId?: string) => Promise<void>;
  detail?: ScheduledTask | null;
  onCloseDetail?: () => void;
  onEditFromDetail?: (schedule: ScheduledTask) => void;
  onOpenRunsFromDetail?: (schedule: ScheduledTask) => void;
  onToggleEnabled?: (schedule: ScheduledTask, enabled: boolean) => Promise<void>;
  onCancelRun?: (scheduleId: string) => Promise<void>;
  runsSchedule: ScheduledTask | null;
  runsRunId: string | null;
  onCloseRuns: () => void;
  onRunNow?: (scheduleId: string) => Promise<void>;
}

export interface ChatScheduleModalsProps {
  activeBot: BotConfig | null;
  allBots: BotConfig[];
  botById: (id?: string) => BotConfig | undefined;
  showThinking: boolean;
  defaultTimezone?: string;
  onSelectBot?: (botId: string) => void;
  schedule: ChatScheduleModalsState;
}

/** 定时任务表单、只读详情与历史运行记录弹窗宿主。 */
export const ChatScheduleModals: React.FC<ChatScheduleModalsProps> = ({
  activeBot,
  allBots,
  botById,
  showThinking,
  defaultTimezone,
  onSelectBot: onSelectBotProp,
  schedule,
}) => {
  const { t } = useI18n();
  const actions = useChatActions();
  const onSelectBot = onSelectBotProp ?? actions.onSelectBot ?? (() => {});
  const onSaveSchedule = schedule.onSave ?? actions.onSaveSchedule;
  const onToggleScheduleEnabled = schedule.onToggleEnabled ?? actions.onToggleScheduleEnabled;
  const onCancelScheduleRun = schedule.onCancelRun ?? actions.onCancelScheduleRun;
  const onRunScheduleNow = schedule.onRunNow ?? actions.onRunScheduleNow;

  const scheduleModalPresence = usePresence(schedule.modalOpen, DIALOG_HOST_EXIT_MS);
  const editingSchedulePresence = usePresenceValue(schedule.editing, DIALOG_HOST_EXIT_MS);
  const retainedEditingSchedule = schedule.modalOpen ? schedule.editing : (editingSchedulePresence.value ?? null);
  const detailSchedulePresence = usePresenceValue(schedule.detail ?? null, DIALOG_HOST_EXIT_MS);
  const retainedDetailSchedule = detailSchedulePresence.value ?? null;
  const runsDialogTarget = schedule.runsSchedule
    ? { schedule: schedule.runsSchedule, runId: schedule.runsRunId }
    : null;
  const runsDialogPresence = usePresenceValue(runsDialogTarget, DIALOG_HOST_EXIT_MS);
  const retainedRunsTarget = runsDialogPresence.value;

  return (
    <>
      {/* 新建 / 编辑定时任务弹窗 */}
      {scheduleModalPresence.present ? (
        <Suspense fallback={<ModalSkeleton label={t('chat.modals.loadingScheduleForm')} variant="sheet" />}>
          <ScheduleTaskModal
            open={scheduleModalPresence.visible}
            onOpenChange={schedule.onModalOpenChange}
            bot={activeBot}
            editingSchedule={retainedEditingSchedule}
            defaultTimezone={defaultTimezone}
            onSave={async (payload, existingId) => {
              await onSaveSchedule?.(payload, existingId);
            }}
          />
        </Suspense>
      ) : null}

      {/* 定时任务只读详情弹窗 */}
      {detailSchedulePresence.present && retainedDetailSchedule ? (
        <ErrorBoundary title="dialogs.eb.scheduleDetail">
          <Suspense fallback={<ModalSkeleton label={t('chat.modals.loadingScheduleDetail')} variant="sheet" />}>
            <ScheduleDetailModal
              open={detailSchedulePresence.visible}
              onOpenChange={(next) => {
                if (!next) schedule.onCloseDetail?.();
              }}
              schedule={retainedDetailSchedule}
              bot={botById(retainedDetailSchedule.botId) ?? activeBot}
              onEdit={schedule.onEditFromDetail}
              onOpenRuns={schedule.onOpenRunsFromDetail}
              onToggleEnabled={onToggleScheduleEnabled}
              onRunNow={onRunScheduleNow}
              onCancelRun={onCancelScheduleRun}
            />
          </Suspense>
        </ErrorBoundary>
      ) : null}

      {/* 定时任务历史运行记录与后台日志弹窗 */}
      {runsDialogPresence.present && retainedRunsTarget ? (
        <Suspense fallback={<ModalSkeleton label={t('chat.modals.loadingRuns')} variant="fullscreen" />}>
          <ScheduleRunsDialog
            open={runsDialogPresence.visible}
            onOpenChange={(next) => {
              if (!next) schedule.onCloseRuns();
            }}
            schedule={retainedRunsTarget.schedule}
            initialRunId={retainedRunsTarget.runId}
            allBots={allBots}
            showThinking={showThinking}
            onSelectBot={onSelectBot}
            onRunNow={onRunScheduleNow}
          />
        </Suspense>
      ) : null}
    </>
  );
};
