import type {
  AcpAgentInput,
  AcpAgentStatus,
  AcpAuthAttemptView,
  AcpUsageView,
} from '../../types';
import { api } from './client';

export function listAcpAgents(): Promise<AcpAgentStatus[]> {
  return api<AcpAgentStatus[]>('/api/acp');
}

export function upsertAcpAgent(
  id: string,
  input: AcpAgentInput,
): Promise<{ ok: boolean; agent: AcpAgentStatus }> {
  return api<{ ok: boolean; agent: AcpAgentStatus }>(`/api/acp/${encodeURIComponent(id)}`, {
    method: 'PUT',
    body: input,
  });
}

export function setAcpAgentEnabled(
  id: string,
  enabled: boolean,
): Promise<{ ok: boolean; agent: AcpAgentStatus }> {
  return api<{ ok: boolean; agent: AcpAgentStatus }>(`/api/acp/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: { enabled },
  });
}

export function deleteAcpAgent(
  id: string,
): Promise<{ ok: boolean; deleted: boolean }> {
  return api<{ ok: boolean; deleted: boolean }>(`/api/acp/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
}

export function testAcpAgent(
  id: string,
): Promise<{ ok: boolean; status?: AcpAgentStatus; error?: string }> {
  return api<{ ok: boolean; status?: AcpAgentStatus; error?: string }>(
    `/api/acp/${encodeURIComponent(id)}/test`,
    { method: 'POST' },
  );
}

export function fetchAcpAgentUsage(
  id: string,
): Promise<{ ok: boolean; usage?: AcpUsageView; error?: string; code?: string }> {
  return api<{ ok: boolean; usage?: AcpUsageView; error?: string; code?: string }>(
    `/api/acp/${encodeURIComponent(id)}/usage`,
    { method: 'POST' },
  );
}

export function startAcpAuth(
  id: string,
  methodId?: string,
): Promise<AcpAuthAttemptView> {
  return api<AcpAuthAttemptView>(`/api/acp/${encodeURIComponent(id)}/auth/start`, {
    method: 'POST',
    body: methodId ? { methodId } : {},
  });
}

export function getAcpAuthAttempt(
  id: string,
  attemptId: string,
): Promise<AcpAuthAttemptView> {
  return api<AcpAuthAttemptView>(
    `/api/acp/${encodeURIComponent(id)}/auth/attempt/${encodeURIComponent(attemptId)}`,
  );
}

export function submitAcpAuthCode(
  id: string,
  input: { attemptId: string; code: string },
): Promise<AcpAuthAttemptView> {
  return api<AcpAuthAttemptView>(`/api/acp/${encodeURIComponent(id)}/auth/submit`, {
    method: 'POST',
    body: input,
  });
}

export function cancelAcpAuth(
  id: string,
  attemptId?: string,
): Promise<{ ok: boolean; cancelled: boolean }> {
  return api<{ ok: boolean; cancelled: boolean }>(
    `/api/acp/${encodeURIComponent(id)}/auth/cancel`,
    {
      method: 'POST',
      body: attemptId ? { attemptId } : {},
    },
  );
}

export function logoutAcpAuth(
  id: string,
): Promise<{ ok: boolean; status: AcpAgentStatus }> {
  return api<{ ok: boolean; status: AcpAgentStatus }>(
    `/api/acp/${encodeURIComponent(id)}/auth/logout`,
    { method: 'POST' },
  );
}
