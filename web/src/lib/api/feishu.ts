import type {
  FeishuAccessUpdate,
  FeishuMemberList,
  FeishuRegisterStart,
  FeishuRegisterStatus,
  FeishuState,
} from '../../types';
import { api } from './client';

export interface FeishuRequestOptions {
  signal?: AbortSignal;
}

export function getFeishuState(botId: string, options?: FeishuRequestOptions): Promise<FeishuState> {
  return api<FeishuState>(`/api/bots/${encodeURIComponent(botId)}/feishu`, {
    signal: options?.signal,
  });
}

export function startFeishuRegister(
  botId: string,
  options?: FeishuRequestOptions,
): Promise<FeishuRegisterStart> {
  return api<FeishuRegisterStart>(`/api/bots/${encodeURIComponent(botId)}/feishu/register`, {
    method: 'POST',
    signal: options?.signal,
  });
}

export function getFeishuRegisterStatus(
  botId: string,
  sessionId: string,
  options?: FeishuRequestOptions,
): Promise<FeishuRegisterStatus> {
  return api<FeishuRegisterStatus>(
    `/api/bots/${encodeURIComponent(botId)}/feishu/register/${encodeURIComponent(sessionId)}`,
    { signal: options?.signal },
  );
}

export function cancelFeishuRegister(
  botId: string,
  sessionId: string,
): Promise<{ ok: true }> {
  return api<{ ok: true }>(
    `/api/bots/${encodeURIComponent(botId)}/feishu/register/${encodeURIComponent(sessionId)}`,
    { method: 'DELETE' },
  );
}

export function confirmFeishuCandidate(
  botId: string,
  messageId: string,
): Promise<FeishuState> {
  return api<FeishuState>(
    `/api/bots/${encodeURIComponent(botId)}/feishu/candidates/${encodeURIComponent(messageId)}/confirm`,
    { method: 'POST' },
  );
}

export function rejectFeishuCandidate(
  botId: string,
  messageId: string,
): Promise<FeishuState> {
  return api<FeishuState>(
    `/api/bots/${encodeURIComponent(botId)}/feishu/candidates/${encodeURIComponent(messageId)}`,
    { method: 'DELETE' },
  );
}

export function rebindFeishu(
  botId: string,
  changeOwner: boolean,
): Promise<FeishuState> {
  return api<FeishuState>(`/api/bots/${encodeURIComponent(botId)}/feishu/rebind`, {
    method: 'POST',
    body: { changeOwner },
  });
}

export function listFeishuMembers(botId: string, options?: FeishuRequestOptions): Promise<FeishuMemberList> {
  return api<FeishuMemberList>(`/api/bots/${encodeURIComponent(botId)}/feishu/members`, {
    signal: options?.signal,
  });
}

export function setFeishuAccess(botId: string, access: FeishuAccessUpdate): Promise<FeishuState> {
  return api<FeishuState>(`/api/bots/${encodeURIComponent(botId)}/feishu/access`, {
    method: 'PUT',
    body: access,
  });
}

export function enableFeishu(botId: string): Promise<FeishuState> {
  return api<FeishuState>(`/api/bots/${encodeURIComponent(botId)}/feishu/enable`, {
    method: 'POST',
  });
}

export function unbindFeishu(botId: string): Promise<{ ok: true }> {
  return api<{ ok: true }>(`/api/bots/${encodeURIComponent(botId)}/feishu`, {
    method: 'DELETE',
  });
}
