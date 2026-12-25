import type {
  ExtensionScope,
  KernelPluginsListResponse,
  KernelPluginView,
  KernelServiceSummary,
} from '../../types';
import type { KernelPluginClientsResponse } from '../../plugins/types';
import { api } from './client';

export function fetchKernelPlugins(): Promise<KernelPluginsListResponse> {
  return api<KernelPluginsListResponse>('/api/kernel-plugins', { cache: 'no-store' });
}

export function fetchKernelPluginClients(): Promise<KernelPluginClientsResponse> {
  return api<KernelPluginClientsResponse>('/api/kernel-plugins/clients', { cache: 'no-store' });
}

export function reloadKernelPlugins(): Promise<{ ok: boolean } & KernelPluginsListResponse> {
  return api<{ ok: boolean } & KernelPluginsListResponse>('/api/kernel-plugins/reload', {
    method: 'POST',
    body: {},
  });
}

export function reloadKernelPlugin(
  id: string,
): Promise<{ ok: boolean; plugin: KernelPluginView; services: KernelServiceSummary[] }> {
  return api<{ ok: boolean; plugin: KernelPluginView; services: KernelServiceSummary[] }>(
    `/api/kernel-plugins/${encodeURIComponent(id)}/reload`,
    {
      method: 'POST',
      body: {},
    },
  );
}

export function updateKernelPluginState(
  id: string,
  patch: {
    enabled?: boolean;
    scope?: ExtensionScope;
    config?: Record<string, unknown>;
    botId?: string;
    botConfig?: Record<string, unknown>;
  },
): Promise<{ ok: boolean; plugin: KernelPluginView; services: KernelServiceSummary[] }> {
  return api<{ ok: boolean; plugin: KernelPluginView; services: KernelServiceSummary[] }>(
    `/api/kernel-plugins/${encodeURIComponent(id)}/state`,
    {
      method: 'PUT',
      body: patch,
    },
  );
}
