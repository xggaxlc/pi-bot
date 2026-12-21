import type { SecretMeta, SecretRequestView } from '../../types';
import { api, withErrorCode } from './client';

export function listBotSecrets(botId: string): Promise<{ secrets: SecretMeta[] }> {
  return api<{ secrets: SecretMeta[] }>(`/api/bots/${encodeURIComponent(botId)}/secrets`, {
    cache: 'no-store',
  });
}

export function putBotSecret(
  botId: string,
  name: string,
  input: { value: string; label?: string },
): Promise<{ secret: SecretMeta }> {
  return api<{ secret: SecretMeta }>(
    `/api/bots/${encodeURIComponent(botId)}/secrets/${encodeURIComponent(name)}`,
    {
      method: 'PUT',
      body: input,
    },
  );
}

export function deleteBotSecret(botId: string, name: string): Promise<{ ok: boolean; deleted: boolean }> {
  return api<{ ok: boolean; deleted: boolean }>(
    `/api/bots/${encodeURIComponent(botId)}/secrets/${encodeURIComponent(name)}`,
    {
      method: 'DELETE',
    },
  );
}

export async function submitSecretRequest(
  id: string,
  input: { value?: string; decline?: boolean },
): Promise<{ request: SecretRequestView }> {
  const res = await fetch(`/api/secret-requests/${encodeURIComponent(id)}/submit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  let data: { request?: SecretRequestView; error?: string } | undefined;
  try {
    data = (await res.json()) as { request?: SecretRequestView; error?: string };
  } catch {
    // ignore malformed or empty error payload
  }
  if (!res.ok) {
    const err = withErrorCode(new Error(data?.error || `HTTP ${res.status}`), data, res.status) as Error & {
      status?: number;
      request?: SecretRequestView;
    };
    err.status = res.status;
    if (data?.request) err.request = data.request;
    throw err;
  }
  return { request: data?.request as SecretRequestView };
}
