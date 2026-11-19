import type {
  ExtCardView,
  ExtensionActionPayload,
  ExtensionCardActionResult,
  ExtensionScope,
  ExtensionView,
} from '../../types';
import { api } from './client';

export interface ExtensionListResponse {
  extensions: ExtensionView[];
  safeMode: boolean;
}

export interface ExtensionStateResponse {
  extId: string;
  scopeType: 'global' | 'bot' | 'conversation';
  scopeId: string;
  key: string;
  value: unknown;
  updatedAt: number | null;
}

export interface ExtensionPanelActionResult {
  ok: boolean;
  error?: string;
}

export function fetchExtensions(): Promise<ExtensionListResponse> {
  return api<ExtensionListResponse>('/api/extensions', { cache: 'no-store' });
}

export function reloadExtensions(): Promise<ExtensionListResponse> {
  return api<ExtensionListResponse>('/api/extensions/reload', { method: 'POST', body: {} });
}

export function updateExtensionState(
  extId: string,
  patch: { enabled?: boolean; scope?: ExtensionScope; config?: Record<string, unknown> },
): Promise<{ extension: ExtensionView }> {
  return api<{ extension: ExtensionView }>(`/api/extensions/${encodeURIComponent(extId)}/state`, {
    method: 'PUT',
    body: patch,
  });
}

export function deleteExtension(extId: string): Promise<{ ok: boolean; trashPath: string }> {
  return api<{ ok: boolean; trashPath: string }>(`/api/extensions/${encodeURIComponent(extId)}`, {
    method: 'DELETE',
  });
}

export function fetchExtensionState(
  extId: string,
  scopeType: 'global' | 'bot' | 'conversation',
  scopeId: string,
  key: string,
): Promise<ExtensionStateResponse> {
  const params = new URLSearchParams({ scopeType, scopeId, key });
  return api<ExtensionStateResponse>(`/api/ext/${encodeURIComponent(extId)}/state?${params.toString()}`, {
    cache: 'no-store',
  });
}

export function submitExtCardAction(
  extId: string,
  cardId: string,
  payload: ExtensionActionPayload,
): Promise<ExtensionCardActionResult & { card?: ExtCardView }> {
  return api<ExtensionCardActionResult & { card?: ExtCardView }>(
    `/api/ext/${encodeURIComponent(extId)}/cards/${encodeURIComponent(cardId)}/action`,
    {
      method: 'POST',
      body: payload,
    },
  );
}

export function submitExtPanelAction(
  extId: string,
  conversationId: string,
  payload: ExtensionActionPayload,
): Promise<ExtensionPanelActionResult> {
  return api<ExtensionPanelActionResult>(`/api/ext/${encodeURIComponent(extId)}/panel/action`, {
    method: 'POST',
    body: {
      conversationId,
      ...payload,
    },
  });
}
