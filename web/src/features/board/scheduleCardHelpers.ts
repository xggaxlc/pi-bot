import {
  DEFAULT_SCHEDULE_DELIVER,
  getScheduleDeliverOptions,
  normalizeScheduleDeliver,
} from '../../lib/scheduleDeliver';
import type { ScheduledTask } from '../../types';
import { getIntlLocale, t as translate } from '../../lib/i18n';

export function formatShortScheduleTime(ts: number | null | undefined, tz?: string): string {
  if (!ts) return '—';
  try {
    return new Date(ts).toLocaleString(getIntlLocale(), {
      ...(tz ? { timeZone: tz } : {}),
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
  } catch {
    return new Date(ts).toLocaleString(getIntlLocale(), {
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
  if (diff <= 0) return translate('ws.sched.countdownSoon');
  const mins = Math.ceil(diff / 60_000);
  if (mins < 60) return translate('ws.sched.countdownMins', { m: mins });
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours < 24) {
    return remMins > 0
      ? translate('ws.sched.countdownHourMins', { h: hours, m: remMins })
      : translate('ws.sched.countdownHours', { h: hours });
  }
  const days = Math.floor(hours / 24);
  return translate('ws.sched.countdownDays', { d: days });
}

export type ScheduleVisualState = 'running' | 'enabled' | 'finished' | 'paused';

export function resolveScheduleVisualState(
  schedule: Pick<ScheduledTask, 'runningRunId' | 'enabled' | 'kind' | 'runCount'>,
): { state: ScheduleVisualState; label: string } {
  if (schedule.runningRunId) return { state: 'running', label: translate('ws.sched.state.running') };
  if (schedule.enabled) return { state: 'enabled', label: translate('ws.sched.state.enabled') };
  if (schedule.kind === 'at' && schedule.runCount > 0) return { state: 'finished', label: translate('ws.sched.state.finished') };
  return { state: 'paused', label: translate('ws.sched.state.paused') };
}

export function describeScheduleDeliver(deliver?: string | null): { label: string; hint: string } {
  const mode = normalizeScheduleDeliver(deliver);
  return (
    getScheduleDeliverOptions().find((opt) => opt.value === mode) ??
    getScheduleDeliverOptions().find((opt) => opt.value === DEFAULT_SCHEDULE_DELIVER) ?? {
      label: translate('ws.sched.deliver.ifNeededLabel'),
      hint: translate('ws.sched.deliver.ifNeededHint'),
    }
  );
}
