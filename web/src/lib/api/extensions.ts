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

export interface ExtensionBackupEntry {
  stamp: string;
  version?: string;
}

export function fetchExtensionLogs(extId: string): Promise<{ extId: string; logs: string[] }> {
  return api<{ extId: string; logs: string[] }>(`/api/extensions/${encodeURIComponent(extId)}/logs`, {
    cache: 'no-store',
  });
}

export function fetchExtensionBackups(
  extId: string,
): Promise<{ extId: string; backups: ExtensionBackupEntry[] }> {
  return api<{ extId: string; backups: ExtensionBackupEntry[] }>(
    `/api/extensions/${encodeURIComponent(extId)}/backups`,
    { cache: 'no-store' },
  );
}

export function rollbackExtension(
  extId: string,
  stamp?: string,
): Promise<{ ok: boolean; id: string; restoredFrom?: string; backupId?: string; extension?: ExtensionView }> {
  return api<{ ok: boolean; id: string; restoredFrom?: string; backupId?: string; extension?: ExtensionView }>(
    `/api/extensions/${encodeURIComponent(extId)}/rollback`,
    {
      method: 'POST',
      body: stamp ? { stamp } : {},
    },
  );
}

export async function importExtensionZip(
  file: File,
  options?: { enable?: boolean },
): Promise<{ ok: boolean; id: string; backupId?: string; extension?: ExtensionView }> {
  const form = new FormData();
  form.append('file', file, file.name);
  if (options?.enable !== undefined) {
    form.set('enable', options.enable ? 'true' : 'false');
  }
  const res = await fetch('/api/extensions/import', {
    method: 'POST',
    body: form,
  });
  let data: { ok?: boolean; id?: string; backupId?: string; extension?: ExtensionView; error?: string } | undefined;
  try {
    data = (await res.json()) as typeof data;
  } catch {
    // ignore malformed error body
  }
  if (!res.ok) {
    throw withErrorCode(new Error(data?.error || `HTTP ${res.status}`), data, res.status);
  }
  return {
    ok: true,
    id: data?.id ?? '',
    backupId: data?.backupId,
    extension: data?.extension,
  };
}

export function importExtensionGit(input: {
  url: string;
  ref?: string;
  subpath?: string;
  enable?: boolean;
}): Promise<{ ok: boolean; id: string; backupId?: string; extension?: ExtensionView }> {
  return api<{ ok: boolean; id: string; backupId?: string; extension?: ExtensionView }>(
    '/api/extensions/import-git',
    {
      method: 'POST',
      body: {
        url: input.url,
        ...(input.ref ? { ref: input.ref } : {}),
        ...(input.subpath ? { subpath: input.subpath } : {}),
        ...(input.enable !== undefined ? { enable: input.enable } : {}),
      },
    },
  );
}

export function exportExtensionUrl(extId: string): string {
  return `/api/extensions/${encodeURIComponent(extId)}/export`;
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
      res.status,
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

export function runExtensionCommand(
  extId: string,
  conversationId: string,
  commandName: string,
  args?: string,
): Promise<ExtensionPanelActionResult> {
  return api<ExtensionPanelActionResult>(`/api/ext/${encodeURIComponent(extId)}/command`, {
    method: 'POST',
    body: {
      conversationId,
      commandName,
      ...(args && args.trim() ? { args: args.trim() } : {}),
    },
  });
}

export function fetchExtensionPanelHtml(
  extId: string,
): Promise<{ ok: boolean; extId: string; html: string; height?: number }> {
  return api<{ ok: boolean; extId: string; html: string; height?: number }>(
    `/api/ext/${encodeURIComponent(extId)}/panel/html`,
    { cache: 'no-store' },
  );
}
