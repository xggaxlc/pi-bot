import type {
  ExtCardView,
  ExtensionActionPayload,
  ExtensionCardActionResult,
  ExtensionScope,
  ExtensionView,
} from '../../types';
import { api, withErrorCode } from './client';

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
  result?: unknown;
}

export function fetchExtensions(): Promise<ExtensionListResponse> {
  return api<ExtensionListResponse>('/api/extensions', { cache: 'no-store' });
}

export function reloadExtensions(): Promise<{ ok: boolean; extensions: ExtensionView[] }> {
  return api<{ ok: boolean; extensions: ExtensionView[] }>('/api/extensions/reload', {
    method: 'POST',
    body: {},
  });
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

export function deleteExtension(extId: string): Promise<{ ok: boolean; extId: string }> {
  return api<{ ok: boolean; extId: string }>(`/api/extensions/${encodeURIComponent(extId)}`, {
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

export async function submitExtCardAction(
  extId: string,
  cardId: string,
  payload: ExtensionActionPayload,
): Promise<ExtensionCardActionResult & { card?: ExtCardView }> {
  const res = await fetch(
    `/api/ext/${encodeURIComponent(extId)}/cards/${encodeURIComponent(cardId)}/action`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    },
  );
  let data: (ExtensionCardActionResult & { card?: ExtCardView }) | undefined;
  try {
    data = (await res.json()) as ExtensionCardActionResult & { card?: ExtCardView };
  } catch {
    // ignore malformed or empty error payload
  }
  if (!res.ok) {
    const err = withErrorCode(
      new Error(data?.error || `HTTP ${res.status}`),
      data,
    ) as Error & {
      status?: number;
      card?: ExtCardView;
    };
    err.status = res.status;
    if (data?.card) err.card = data.card;
    throw err;
  }
  return data ?? { ok: true };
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
