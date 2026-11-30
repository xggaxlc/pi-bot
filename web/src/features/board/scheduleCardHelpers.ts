import {
  DEFAULT_SCHEDULE_DELIVER,
  SCHEDULE_DELIVER_OPTIONS,
  normalizeScheduleDeliver,
} from '../../lib/scheduleDeliver';
import type { ScheduledTask } from '../../types';

export function formatShortScheduleTime(ts: number | null | undefined, tz?: string): string {
  if (!ts) return '—';
  try {
    return new Date(ts).toLocaleString('zh-CN', {
      ...(tz ? { timeZone: tz } : {}),
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
  } catch {
    return new Date(ts).toLocaleString('zh-CN', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
  }
}

export function formatRelativeCountdown(targetMs: number | null | undefined, nowMs: number): string {
  if (!targetMs) return '';
  const diff = targetMs - nowMs;
  if (diff <= 0) return '即将触发';
  const mins = Math.ceil(diff / 60_000);
  if (mins < 60) return `${mins} 分钟后`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours < 24) {
    return remMins > 0 ? `${hours} 小时 ${remMins} 分后` : `${hours} 小时后`;
  }
  const days = Math.floor(hours / 24);
  return `${days} 天后`;
}

export type ScheduleVisualState = 'running' | 'enabled' | 'finished' | 'paused';

export function resolveScheduleVisualState(
  schedule: Pick<ScheduledTask, 'runningRunId' | 'enabled' | 'kind' | 'runCount'>,
): { state: ScheduleVisualState; label: string } {
  if (schedule.runningRunId) return { state: 'running', label: '执行中' };
  if (schedule.enabled) return { state: 'enabled', label: '启用中' };
  if (schedule.kind === 'at' && schedule.runCount > 0) return { state: 'finished', label: '单次已执行' };
  return { state: 'paused', label: '已暂停' };
}

export function describeScheduleDeliver(deliver?: string | null): { label: string; hint: string } {
  const mode = normalizeScheduleDeliver(deliver);
  return (
    SCHEDULE_DELIVER_OPTIONS.find((opt) => opt.value === mode) ??
    SCHEDULE_DELIVER_OPTIONS.find((opt) => opt.value === DEFAULT_SCHEDULE_DELIVER) ?? {
      label: '有问题才通知',
      hint: '没事不出声；有问题送到聊天并让 Bot 跟进处理',
    }
  );
}
