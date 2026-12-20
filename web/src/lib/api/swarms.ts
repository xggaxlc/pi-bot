import type {
  SwarmDetailView,
  SwarmListResponse,
  SwarmMemberView,
  SwarmMessageView,
  SwarmView,
} from '../../types';
import { api } from './client';

export function listSwarms(
  params: { conversationId?: string; botId?: string; cursor?: string; limit?: number } = {},
): Promise<SwarmListResponse> {
  const query = new URLSearchParams();
  if (params.conversationId) query.set('conversationId', params.conversationId);
  if (params.botId) query.set('botId', params.botId);
  if (params.cursor) query.set('cursor', params.cursor);
  if (params.limit) query.set('limit', String(params.limit));
  const qs = query.toString();
  return api<SwarmListResponse>(`/api/swarms${qs ? `?${qs}` : ''}`, { cache: 'no-store' });
}

export function getSwarm(swarmId: string): Promise<SwarmDetailView> {
  return api<SwarmDetailView>(`/api/swarms/${encodeURIComponent(swarmId)}`, { cache: 'no-store' });
}

export function listSwarmMessages(
  swarmId: string,
  params: { afterSeq?: number; beforeSeq?: number; tail?: boolean; limit?: number; author?: string; mentions?: string } = {},
): Promise<{ messages: SwarmMessageView[] }> {
  const query = new URLSearchParams();
  if (params.afterSeq !== undefined) query.set('afterSeq', String(params.afterSeq));
  if (params.beforeSeq !== undefined) query.set('beforeSeq', String(params.beforeSeq));
  if (params.tail) query.set('tail', '1');
  if (params.limit !== undefined) query.set('limit', String(params.limit));
  if (params.author) query.set('author', params.author);
  if (params.mentions) query.set('mentions', params.mentions);
  const qs = query.toString();
  return api<{ messages: SwarmMessageView[] }>(`/api/swarms/${encodeURIComponent(swarmId)}/messages${qs ? `?${qs}` : ''}`, {
    cache: 'no-store',
  });
}

export function postSwarmMessage(
  swarmId: string,
  payload: { body: string; mentions?: string[]; urgent?: boolean; autoResume?: boolean },
): Promise<{ ok: boolean; message: string; entry?: SwarmMessageView }> {
  return api<{ ok: boolean; message: string; entry?: SwarmMessageView }>(`/api/swarms/${encodeURIComponent(swarmId)}/messages`, {
    method: 'POST',
    body: payload,
  });
}

export function pauseSwarm(swarmId: string): Promise<{ ok: boolean; message: string; swarm?: SwarmView }> {
  return api(`/api/swarms/${encodeURIComponent(swarmId)}/pause`, { method: 'POST', body: {} });
}

export function resumeSwarm(
  swarmId: string,
  payload: { resetBudget?: boolean; extendDeadlineMin?: number } = {},
): Promise<{ ok: boolean; message: string; swarm?: SwarmView }> {
  return api(`/api/swarms/${encodeURIComponent(swarmId)}/resume`, { method: 'POST', body: payload });
}

export function closeSwarm(
  swarmId: string,
  payload: { outcome?: 'completed' | 'cancelled'; summary?: string } = {},
): Promise<{ ok: boolean; message: string; swarm?: SwarmView }> {
  return api(`/api/swarms/${encodeURIComponent(swarmId)}/close`, { method: 'POST', body: payload });
}

export function retrySwarmCoordinator(
  swarmId: string,
): Promise<{ ok: boolean; message: string; swarm?: SwarmView }> {
  return api(`/api/swarms/${encodeURIComponent(swarmId)}/coordinator/retry`, { method: 'POST', body: {} });
}

export function killSwarmMember(
  swarmId: string,
  name: string,
  reason?: string,
): Promise<{ ok: boolean; message: string; member?: SwarmMemberView }> {
  return api(`/api/swarms/${encodeURIComponent(swarmId)}/members/${encodeURIComponent(name)}/kill`, {
    method: 'POST',
    body: reason ? { reason } : {},
  });
}

export function patchSwarmMemberModel(
  swarmId: string,
  name: string,
  payload: { model?: string; thinkingLevel?: string; wake?: boolean },
): Promise<{ ok: boolean; message: string; member?: SwarmMemberView }> {
  return api(`/api/swarms/${encodeURIComponent(swarmId)}/members/${encodeURIComponent(name)}/model`, {
    method: 'PATCH',
    body: payload,
  });
}
