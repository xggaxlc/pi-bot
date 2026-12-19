import type {
  SwarmDetailView,
  ApprovalRequest,
  SwarmMemberView,
  SwarmMemberWorktreeStatus,
  SwarmMessageView,
  SwarmView,
} from '../../types';
import { api } from './client';

export interface CreateSwarmPayload {
  botId: string;
  conversationId: string;
  title?: string;
  goal: string;
  envId?: string;
  repoPath?: string;
  maxMembers?: number;
  maxConcurrent?: number;
  maxBoardMessages?: number;
  maxAutoWakes?: number;
  deadlineMin?: number;
}

export function createSwarm(payload: CreateSwarmPayload): Promise<SwarmDetailView> {
  return api<SwarmDetailView>('/api/swarms', {
    method: 'POST',
    body: payload,
  });
}

export function listSwarms(params: { conversationId?: string; botId?: string; limit?: number } = {}): Promise<{ swarms: SwarmView[] }> {
  const query = new URLSearchParams();
  if (params.conversationId) query.set('conversationId', params.conversationId);
  if (params.botId) query.set('botId', params.botId);
  if (params.limit) query.set('limit', String(params.limit));
  const qs = query.toString();
  return api<{ swarms: SwarmView[] }>(`/api/swarms${qs ? `?${qs}` : ''}`, { cache: 'no-store' });
}

export function getSwarm(swarmId: string): Promise<SwarmDetailView> {
  return api<SwarmDetailView>(`/api/swarms/${encodeURIComponent(swarmId)}`, { cache: 'no-store' });
}

export function listSwarmMessages(
  swarmId: string,
  params: { afterSeq?: number; limit?: number; author?: string; mentions?: string } = {},
): Promise<{ messages: SwarmMessageView[] }> {
  const query = new URLSearchParams();
  if (params.afterSeq !== undefined) query.set('afterSeq', String(params.afterSeq));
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

export function killSwarmMember(
  swarmId: string,
  name: string,
  reason?: string,
  force?: boolean,
): Promise<{ ok: boolean; message: string; member?: SwarmMemberView }> {
  return api(`/api/swarms/${encodeURIComponent(swarmId)}/members/${encodeURIComponent(name)}/kill`, {
    method: 'POST',
    body: {
      ...(reason ? { reason } : {}),
      ...(force ? { force: true } : {}),
    },
  });
}

/** Note: `approvals` is kept for API compatibility; the UI now reads live approvals directly. */
export function getSwarmChanges(
  swarmId: string,
): Promise<{ changes: SwarmMemberWorktreeStatus[]; approvals: ApprovalRequest[] }> {
  return api(`/api/swarms/${encodeURIComponent(swarmId)}/changes`, { cache: 'no-store' });
}

export function switchSwarmMemberModel(
  swarmId: string,
  name: string,
  payload: { model?: string; thinkingLevel?: string; wake?: boolean },
): Promise<{ ok: boolean; message: string; member?: SwarmMemberView }> {
  return api(`/api/swarms/${encodeURIComponent(swarmId)}/members/${encodeURIComponent(name)}/model`, {
    method: 'PATCH',
    body: payload,
  });
}
