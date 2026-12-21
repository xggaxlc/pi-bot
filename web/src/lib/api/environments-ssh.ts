import type {
  EnvironmentHostKeyRecord,
  EnvironmentProbeResult,
  EnvironmentScanResult,
  RemoteEnvironment,
  RemoteEnvironmentInput,
  SshConfigResponse,
} from '../../types';
import { api, withErrorCode } from './client';
import { markAuthRequired } from '../auth';
import { t } from '../i18n';

export function listEnvironments(): Promise<RemoteEnvironment[]> {
  return api<RemoteEnvironment[]>('/api/environments');
}

export function getSshConfig(): Promise<SshConfigResponse> {
  return api<SshConfigResponse>('/api/environments/ssh-config');
}

export function upsertEnvironment(id: string, input: RemoteEnvironmentInput): Promise<RemoteEnvironment> {
  return api<RemoteEnvironment>(`/api/environments/${encodeURIComponent(id)}`, {
    method: 'PUT',
    body: input,
  });
}

export function deleteEnvironment(id: string): Promise<{ ok: boolean }> {
  return api<{ ok: boolean }>(`/api/environments/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
}

export async function scanEnvironment(id: string): Promise<EnvironmentScanResult> {
  const res = await fetch(`/api/environments/${encodeURIComponent(id)}/scan`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw withErrorCode(new Error(data.error || t('lib.env.scanFailedHttp', { status: res.status })), data, res.status);
  }
  return data as EnvironmentScanResult;
}

export async function acceptEnvironment(
  id: string,
  lines: string[],
): Promise<{ ok: boolean; hostKey?: EnvironmentHostKeyRecord }> {
  return api<{ ok: boolean; hostKey?: EnvironmentHostKeyRecord }>(
    `/api/environments/${encodeURIComponent(id)}/accept`,
    {
      method: 'POST',
      body: { lines },
    },
  );
}

export async function forgetEnvironment(id: string): Promise<{ ok: boolean }> {
  return api<{ ok: boolean }>(`/api/environments/${encodeURIComponent(id)}/forget`, {
    method: 'POST',
  });
}

export async function probeEnvironment(
  id: string,
  options?: { signal?: AbortSignal },
): Promise<EnvironmentProbeResult> {
  // 不带 autoAccept：未知主机必须人工核对指纹后走 acceptEnvironment（D139 / D231）。
  const signal = options?.signal;
  const res = await fetch(`/api/environments/${encodeURIComponent(id)}/probe`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
    signal,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && data?.code === 'unauthorized') {
      markAuthRequired();
    }
    return {
      ok: false,
      error: data.error || t('lib.env.probeFailedHttp', { status: res.status }),
      code: data.code,
      // 未知主机：指纹与待接受的行要带出去给确认 UI（D138），否则用户无法核对
      ...(data.hostKey ? { hostKey: data.hostKey } : {}),
    };
  }
  return {
    ok: true,
    ...data,
  };
}
