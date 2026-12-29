import type { ModelRef, ScheduleKind, ScheduledTask, ScheduledTaskRun, ThinkingLevel, ThreadEntry } from '../../types';
import { api } from './client';

export interface ScheduleDraftPayload {
  botId?: string;
  title?: string;
  prompt?: string;
  kind?: ScheduleKind;
  cronExpr?: string;
  every?: string | number;
  everyMs?: number | null;
  at?: string | number;
  atMs?: number | null;
  timezone?: string;
  enabled?: boolean;
  deleteAfterRun?: boolean;
  /** D220：送达方式（三档）。创建不传 = `if_needed`；编辑不传 = 不改。 */
  deliver?: 'card' | 'wake' | 'if_needed';
  /** 可选模型覆写；传 `null` 清除并恢复跟随 Bot 默认。 */
  model?: ModelRef | string | null;
  /** ACP 模型选定时的显示名；传 `null` 清除。 */
  modelName?: string | null;
  /** 可选思考等级覆写；传 `null` 清除并恢复跟随 Bot 默认。 */
  thinkingLevel?: ThinkingLevel | null;
}

/** `GET /api/schedules`：跨 Bot 的一张总表（R-09）；传 `botId` 就只有那一个 Bot 的。 */
export function listSchedules(botId?: string): Promise<ScheduledTask[]> {
  const query = botId ? `?botId=${encodeURIComponent(botId)}` : '';
  return api<ScheduledTask[]>(`/api/schedules${query}`);
}

export function createSchedule(
  payload: ScheduleDraftPayload & { botId: string; title: string; prompt: string },
): Promise<ScheduledTask> {
  return api<ScheduledTask>('/api/schedules', {
    method: 'POST',
    body: payload,
  });
}

export function updateSchedule(id: string, patch: ScheduleDraftPayload): Promise<ScheduledTask> {
  return api<ScheduledTask>(`/api/schedules/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: patch,
  });
}

export function runScheduleNow(id: string): Promise<{ ok: true; schedule: ScheduledTask; run: ScheduledTaskRun }> {
  return api(`/api/schedules/${encodeURIComponent(id)}/run`, {
    method: 'POST',
  });
}

export function cancelScheduleRun(id: string): Promise<{ ok: true; schedule: ScheduledTask; message: string }> {
  return api(`/api/schedules/${encodeURIComponent(id)}/cancel`, {
    method: 'POST',
  });
}

export function deleteSchedule(id: string): Promise<{ ok: true }> {
  return api(`/api/schedules/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
}

export function listScheduleRuns(id: string, limit = 30): Promise<ScheduledTaskRun[]> {
  return api<ScheduledTaskRun[]>(
    `/api/schedules/${encodeURIComponent(id)}/runs?limit=${encodeURIComponent(String(limit))}`,
  );
}

export function getScheduleRunEntries(id: string, runId: string): Promise<{ entries: ThreadEntry[] }> {
  return api<{ entries: ThreadEntry[] }>(
    `/api/schedules/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}/entries`,
  );
}

/**
 * 让 Bot 就这一次运行的结果跟进（S-a §2.2）：发一条和「叫醒」同文的 input 到主 DM。
 *
 * 幂等在服务端：`woken_at` 已有就不再 `submit`，重试撞上同一个 `sched-notify:<runId>` requestId。
 * 错误按现有风格抛 `Error`（`api()` 4xx/5xx 都是）：
 * - 409「这次没有送到聊天，不能跟进」（静默运行 / 卡片没写上）；
 * - 500「没能让它跟进」（投递失败，可以重试）。
 */
export function followScheduleRun(id: string, runId: string): Promise<{ followed: true }> {
  return api(`/api/schedules/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}/follow`, { method: 'POST' });
}
