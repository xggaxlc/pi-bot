import type { ScheduleKind, ScheduledTask, ScheduledTaskRun, ThreadEntry } from '../types';

export interface ApiOptions extends Omit<RequestInit, 'body'> {
  body?: any;
}

export async function postMessage(
  botId: string,
  input: { text: string; mode?: string; threadId?: string; files?: File[] },
): Promise<{ conversationId?: string; submissionId?: string }> {
  const files = input.files ?? [];
  if (files.length === 0) {
    return api(`/api/bots/${encodeURIComponent(botId)}/messages`, {
      method: 'POST',
      body: { text: input.text, mode: input.mode, threadId: input.threadId },
    });
  }
  const form = new FormData();
  form.set('text', input.text);
  if (input.mode) form.set('mode', input.mode);
  if (input.threadId) form.set('threadId', input.threadId);
  for (const file of files) form.append('file', file, file.name);
  const res = await fetch(`/api/bots/${encodeURIComponent(botId)}/messages`, { method: 'POST', body: form });
  if (!res.ok) {
    let errMessage = `HTTP ${res.status}`;
    try {
      const data = await res.json();
      if (data?.error) errMessage = data.error;
    } catch {
      // ignore
    }
    throw new Error(errMessage);
  }
  return res.json();
}

/** Rename a group. Only `name` changes; the groupId and its bot membership stay untouched. */
export async function renameGroup(
  groupId: string,
  name: string,
): Promise<{ id: string; name: string; createdAt: number; updatedAt: number }> {
  return api(`/api/groups/${encodeURIComponent(groupId)}`, {
    method: 'PATCH',
    body: { name },
  });
}

export async function api<T>(endpoint: string, options?: ApiOptions): Promise<T> {
  const res = await fetch(endpoint, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(options?.headers || {}),
    },
    body: options?.body !== undefined ? (typeof options.body === 'string' ? options.body : JSON.stringify(options.body)) : undefined,
  });

  if (!res.ok) {
    let errMessage = `HTTP ${res.status}`;
    try {
      const data = await res.json();
      if (data?.error) errMessage = data.error;
    } catch {
      // ignore
    }
    throw new Error(errMessage);
  }

  return res.json() as Promise<T>;
}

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
}

export function listSchedules(botId?: string): Promise<ScheduledTask[]> {
  const qs = botId ? `?botId=${encodeURIComponent(botId)}` : '';
  return api<ScheduledTask[]>(`/api/schedules${qs}`);
}

export function createSchedule(payload: ScheduleDraftPayload & { botId: string; title: string; prompt: string }): Promise<ScheduledTask> {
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
