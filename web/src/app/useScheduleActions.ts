import { useCallback } from 'react';
import {
  cancelScheduleRun,
  createSchedule,
  deleteSchedule,
  runScheduleNow,
  updateSchedule,
  type ScheduleDraftPayload,
} from '../lib/api';
import { reduceScheduleEvent } from '../store/reducers';
import type { ScheduledTask } from '../types';
import { writeSchedules } from './appStore';

export function useScheduleActions() {
  const upsertLocalSchedule = useCallback((item: ScheduledTask) => {
    writeSchedules((prev) => reduceScheduleEvent(prev, { schedule: item }));
  }, []);

  const handleSaveSchedule = useCallback(
    async (payload: ScheduleDraftPayload, existingId?: string) => {
      if (existingId) {
        const saved = await updateSchedule(existingId, payload);
        upsertLocalSchedule(saved);
        return;
      }
      if (!payload.botId || !payload.title || !payload.prompt) return;
      const created = await createSchedule({
        ...payload,
        botId: payload.botId,
        title: payload.title,
        prompt: payload.prompt,
      });
      upsertLocalSchedule(created);
    },
    [upsertLocalSchedule],
  );

  const handleToggleScheduleEnabled = useCallback(
    async (schedule: ScheduledTask, enabled: boolean) => {
      const saved = await updateSchedule(schedule.id, { enabled });
      upsertLocalSchedule(saved);
    },
    [upsertLocalSchedule],
  );

  const handleRunScheduleNow = useCallback(
    async (scheduleId: string) => {
      const res = await runScheduleNow(scheduleId);
      if (res.schedule) upsertLocalSchedule(res.schedule);
    },
    [upsertLocalSchedule],
  );

  const handleCancelScheduleRun = useCallback(
    async (scheduleId: string) => {
      const res = await cancelScheduleRun(scheduleId);
      if (res.schedule) upsertLocalSchedule(res.schedule);
    },
    [upsertLocalSchedule],
  );

  const handleDeleteSchedule = useCallback(async (scheduleId: string) => {
    await deleteSchedule(scheduleId);
    writeSchedules((prev) => reduceScheduleEvent(prev, { deletedId: scheduleId }));
  }, []);

  return {
    handleSaveSchedule,
    handleToggleScheduleEnabled,
    handleRunScheduleNow,
    handleCancelScheduleRun,
    handleDeleteSchedule,
  };
}
