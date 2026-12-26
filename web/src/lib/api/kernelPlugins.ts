import type {
  ExtensionScope,
  KernelPluginClientsResponse,
  KernelPluginsListResponse,
  KernelPluginView,
  KernelServiceSummary,
} from '../../types';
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
): Promise<{
  ok: boolean;
  plugin: KernelPluginView;
  plugins?: KernelPluginView[];
  services?: KernelServiceSummary[];
}> {
  return api<{
    ok: boolean;
    plugin: KernelPluginView;
    plugins?: KernelPluginView[];
    services?: KernelServiceSummary[];
  }>(`/api/kernel-plugins/${encodeURIComponent(id)}/reload`, {
    method: 'POST',
    body: {},
  });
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
): Promise<{
  ok: boolean;
  plugin: KernelPluginView;
  plugins?: KernelPluginView[];
  services?: KernelServiceSummary[];
}> {
  return api<{
    ok: boolean;
    plugin: KernelPluginView;
    plugins?: KernelPluginView[];
    services?: KernelServiceSummary[];
  }>(`/api/kernel-plugins/${encodeURIComponent(id)}/state`, {
    method: 'PUT',
    body: patch,
  });
}

export interface KernelPluginBackupItem {
  id: string;
  stamp: string;
  version?: string;
  name?: string;
}

export function fetchKernelPluginBackups(
  id: string,
): Promise<{ backups: KernelPluginBackupItem[] }> {
  return api<{ backups: KernelPluginBackupItem[] }>(
    `/api/kernel-plugins/${encodeURIComponent(id)}/backups`,
    { cache: 'no-store' },
  );
}

export function rollbackKernelPlugin(
  id: string,
  stamp?: string,
): Promise<{
  ok: boolean;
  id: string;
  restoredFrom?: string;
  plugin?: KernelPluginView;
  plugins?: KernelPluginView[];
  services?: KernelServiceSummary[];
  error?: string;
}> {
  return api<{
    ok: boolean;
    id: string;
    restoredFrom?: string;
    plugin?: KernelPluginView;
    plugins?: KernelPluginView[];
    services?: KernelServiceSummary[];
    error?: string;
  }>(`/api/kernel-plugins/${encodeURIComponent(id)}/rollback`, {
    method: 'POST',
    body: stamp ? { stamp } : {},
  });
}

export function uninstallKernelPlugin(
  id: string,
): Promise<{
  ok: boolean;
  id: string;
  uninstalled: true;
  trashPath?: string;
  plugins?: KernelPluginView[];
  services?: KernelServiceSummary[];
  error?: string;
}> {
  return api<{
    ok: boolean;
    id: string;
    uninstalled: true;
    trashPath?: string;
    plugins?: KernelPluginView[];
    services?: KernelServiceSummary[];
    error?: string;
  }>(`/api/kernel-plugins/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
}

export function installKernelPluginDeps(
  id: string,
  options?: { allowScripts?: boolean },
): Promise<{
  ok: boolean;
  id: string;
  output?: string;
  plugin?: KernelPluginView;
  plugins?: KernelPluginView[];
  services?: KernelServiceSummary[];
  warning?: string;
  restartRequired?: boolean;
  error?: string;
}> {
  return api(`/api/kernel-plugins/${encodeURIComponent(id)}/install-deps`, {
    method: 'POST',
    body: options?.allowScripts ? { allowScripts: true } : {},
  });
}
