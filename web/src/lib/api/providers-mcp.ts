import type {
  BuiltinProviderPreset,
  McpOAuthAttemptView,
  McpOAuthStartResult,
  McpServerInput,
  McpServerStatus,
  ProviderInput,
  ProviderProbeResult,
  ProviderSummary,
  SecretMeta,
  SyncCatalogResult,
} from '../../types';
import { api } from './client';

export function listProviders(): Promise<ProviderSummary[]> {
  return api<ProviderSummary[]>('/api/providers');
}

export function syncProviderCatalog(): Promise<SyncCatalogResult> {
  return api<SyncCatalogResult>('/api/providers/sync-catalog', { method: 'POST', body: {} });
}

/** `POST /api/providers/:id/refresh-models`（#419）：只用服务端已保存的连接信息，响应只有计数。 */
export function refreshProviderModels(id: string): Promise<{
  added: number; discovered: number; unknown: number;
}> {
  return api(`/api/providers/${encodeURIComponent(id)}/refresh-models`, { method: 'POST', body: {} });
}

export function listProviderPresets(): Promise<BuiltinProviderPreset[]> {
  return api<BuiltinProviderPreset[]>('/api/providers/presets');
}

export function updateProvider(id: string, input: ProviderInput): Promise<ProviderSummary> {
  return api<ProviderSummary>(`/api/providers/${encodeURIComponent(id)}`, {
    method: 'PUT',
    body: input,
  });
}

export function deleteProvider(id: string): Promise<{ ok: boolean; id: string }> {
  return api<{ ok: boolean; id: string }>(`/api/providers/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
}

export function probeProvider(
  id: string,
  draft?: { api?: string; apiKey?: string; baseUrl?: string; headers?: Record<string, string> },
): Promise<ProviderProbeResult> {
  return api<ProviderProbeResult>(`/api/providers/${encodeURIComponent(id)}/probe`, {
    method: 'POST',
    body: draft,
  });
}

export interface FetchProviderModelsInput {
  providerId?: string;
  baseUrl?: string;
  apiKey?: string;
  api?: string;
  headers?: Record<string, string>;
}

export interface FetchProviderModelsResult {
  ok: boolean;
  models?: Array<{
    id: string;
    name: string;
    contextWindow?: number;
    reasoning: boolean;
    input?: ('text' | 'image')[];
    thinkingLevels?: string[];
    thinkingLevelMap?: Record<string, string | null>;
  }>;
  error?: string;
}

export function fetchProviderModels(
  input: FetchProviderModelsInput,
): Promise<FetchProviderModelsResult> {
  const url = input.providerId
    ? `/api/providers/${encodeURIComponent(input.providerId)}/fetch-models`
    : '/api/providers/fetch-models';
  return api<FetchProviderModelsResult>(url, {
    method: 'POST',
    body: input,
  });
}

export function listMcpServers(): Promise<McpServerStatus[]> {
  return api<McpServerStatus[]>('/api/mcp');
}

export function upsertMcpServer(id: string, input: McpServerInput): Promise<McpServerStatus> {
  return api<McpServerStatus>(`/api/mcp/${encodeURIComponent(id)}`, {
    method: 'PUT',
    body: input,
  });
}

export function setMcpServerEnabled(id: string, enabled: boolean): Promise<McpServerStatus> {
  return api<McpServerStatus>(`/api/mcp/${encodeURIComponent(id)}/enabled`, {
    method: 'PATCH',
    body: { enabled },
  });
}

export function deleteMcpServer(id: string): Promise<{ ok: boolean; id: string }> {
  return api<{ ok: boolean; id: string }>(`/api/mcp/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
}

export function testMcpServer(id: string): Promise<{ ok: boolean; status?: McpServerStatus; error?: string }> {
  return api<{ ok: boolean; status?: McpServerStatus; error?: string }>(`/api/mcp/${encodeURIComponent(id)}/test`, {
    method: 'POST',
  });
}

export function listMcpSecrets(): Promise<{ secrets: SecretMeta[] }> {
  return api<{ secrets: SecretMeta[] }>('/api/mcp/secrets');
}

export function upsertMcpSecret(
  name: string,
  input: { value: string; label?: string },
): Promise<{ secret: SecretMeta }> {
  return api<{ secret: SecretMeta }>(`/api/mcp/secrets/${encodeURIComponent(name)}`, {
    method: 'PUT',
    body: input,
  });
}

export function deleteMcpSecret(name: string): Promise<{ ok: boolean; deleted: boolean }> {
  return api<{ ok: boolean; deleted: boolean }>(`/api/mcp/secrets/${encodeURIComponent(name)}`, {
    method: 'DELETE',
  });
}

export function startMcpOAuth(id: string): Promise<McpOAuthStartResult> {
  return api<McpOAuthStartResult>(`/api/mcp/${encodeURIComponent(id)}/oauth/start`, {
    method: 'POST',
    body: {},
  });
}

export function getMcpOAuthAttempt(id: string, attemptId: string): Promise<McpOAuthAttemptView> {
  return api<McpOAuthAttemptView>(
    `/api/mcp/${encodeURIComponent(id)}/oauth/attempt/${encodeURIComponent(attemptId)}`,
  );
}

export function completeMcpOAuth(
  id: string,
  input: { attemptId: string; redirectUrl: string },
): Promise<McpOAuthAttemptView> {
  return api<McpOAuthAttemptView>(`/api/mcp/${encodeURIComponent(id)}/oauth/complete`, {
    method: 'POST',
    body: input,
  });
}

export function cancelMcpOAuth(id: string, attemptId?: string): Promise<{ ok: boolean; cancelled: boolean }> {
  return api<{ ok: boolean; cancelled: boolean }>(`/api/mcp/${encodeURIComponent(id)}/oauth/cancel`, {
    method: 'POST',
    body: attemptId ? { attemptId } : {},
  });
}

export function logoutMcpOAuth(id: string): Promise<{ ok: boolean; status: McpServerStatus }> {
  return api<{ ok: boolean; status: McpServerStatus }>(`/api/mcp/${encodeURIComponent(id)}/oauth/logout`, {
    method: 'POST',
    body: {},
  });
}
