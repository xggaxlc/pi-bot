import type {
  ExtensionScope,
  KernelCreatorApplyResult,
  KernelCreatorImportPackageResult,
  KernelCreatorTestResult,
  KernelCreatorUpdateResult,
  KernelPluginClientsResponse,
  KernelPluginsListResponse,
  KernelPluginUpdateCheck,
  KernelPluginUpdatesResponse,
  KernelPluginView,
  KernelServiceSummary,
} from '../../types';
import { api, withErrorCode } from './client';

export type { KernelPluginUpdateCheck };

export function fetchKernelPlugins(): Promise<KernelPluginsListResponse> {
  return api<KernelPluginsListResponse>('/api/kernel-plugins', { cache: 'no-store' });
}

/**
 * 检查已安装的 GitHub 来源插件是否有新版本（`GET /api/kernel-plugins/updates`，只返回有 GitHub 来源的已安装非内置插件）。
 * 后端有 10 分钟内存缓存，`options.force` 传 `force=1` 跳过缓存（更新/回滚后强制重查）。
 */
export function checkKernelPluginUpdates(
  options?: { force?: boolean },
): Promise<KernelPluginUpdatesResponse> {
  return api<KernelPluginUpdatesResponse>(
    `/api/kernel-plugins/updates${options?.force ? '?force=1' : ''}`,
    { cache: 'no-store' },
  );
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
  reloaded?: boolean;
  safeMode?: boolean;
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

export class KernelPluginApiError extends Error {
  readonly code?: string;
  readonly status: number;
  readonly body?: unknown;
  readonly errors: string[];

  constructor(message: string, body: unknown, status: number) {
    super(message);
    this.name = 'KernelPluginApiError';
    this.status = status;
    this.body = body;
    const record = body && typeof body === 'object' ? (body as Record<string, unknown>) : undefined;
    if (typeof record?.code === 'string') this.code = record.code;
    this.errors =
      Array.isArray(record?.errors) && record.errors.length > 0
        ? record.errors.filter((item): item is string => typeof item === 'string')
        : [message];
    withErrorCode(this, body, status);
  }
}

async function readJsonOrNull(res: Response): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

function errorMessageFromBody(body: unknown, status: number): string {
  const record = body && typeof body === 'object' ? (body as Record<string, unknown>) : undefined;
  if (typeof record?.error === 'string' && record.error.trim()) return record.error;
  if (Array.isArray(record?.errors) && record.errors.length > 0) return record.errors.join('; ');
  return `HTTP ${status}`;
}

/** Upload zip into a draft. 200 returns `{ ok, draftSaved: true, ... }`; 400/413 throws KernelPluginApiError. */
export async function importKernelPluginZip(file: File): Promise<KernelCreatorImportPackageResult> {
  const form = new FormData();
  form.append('file', file, file.name);
  const res = await fetch('/api/kernel-plugins/import', { method: 'POST', body: form });
  const body = await readJsonOrNull(res);
  if (!res.ok) {
    throw new KernelPluginApiError(errorMessageFromBody(body, res.status), body, res.status);
  }
  return body as KernelCreatorImportPackageResult;
}

/** Fetch a public GitHub repo or `/tree/<ref>[/<subdir>]` into a draft. Non-2xx throws KernelPluginApiError. */
export async function importKernelPluginFromGitHub(url: string): Promise<KernelCreatorImportPackageResult> {
  const res = await fetch('/api/kernel-plugins/import-github', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url }),
  });
  const body = await readJsonOrNull(res);
  if (!res.ok) {
    throw new KernelPluginApiError(errorMessageFromBody(body, res.status), body, res.status);
  }
  return body as KernelCreatorImportPackageResult;
}

/** Fetch current preview metadata and draftHash for an existing uploaded draft. */
export async function fetchKernelPluginDraftPreview(id: string): Promise<KernelCreatorImportPackageResult> {
  const res = await fetch(`/api/kernel-plugins/drafts/${encodeURIComponent(id)}`, { cache: 'no-store' });
  const body = await readJsonOrNull(res);
  if (!res.ok) {
    throw new KernelPluginApiError(errorMessageFromBody(body, res.status), body, res.status);
  }
  return body as KernelCreatorImportPackageResult;
}

/** Publish draft. Non-2xx (including 400 validation / 409 draft_changed / load failure) throws KernelPluginApiError carrying `errors`. */
export async function applyKernelPluginDraft(input: {
  id: string;
  enable?: boolean;
  discardDraft?: boolean;
  draftHash?: string;
}): Promise<KernelCreatorApplyResult> {
  const res = await fetch('/api/kernel-plugins/creator/apply', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  const body = await readJsonOrNull(res);
  if (!res.ok) {
    throw new KernelPluginApiError(errorMessageFromBody(body, res.status), body, res.status);
  }
  return body as KernelCreatorApplyResult;
}

/**
 * 从 GitHub 来源重新拉取最新版本并覆盖安装（后端做拉取 + 校验 + 覆盖安装）。
 *
 * 返回形状同「安装并启用」（`KernelCreatorApplyResult`）。校验类失败沿用 apply 路由惯例：
 * 可能 200 + `{ ok: false, errors }`（由调用方检测 `ok`），也可能 400 + `{ ok: false, error, code }`
 * （非 2xx 抛 `KernelPluginApiError`，`body`/`errors` 原样挂在错误上，供 `describePackageError` 取用）。
 */
export async function updateKernelPluginFromGithub(id: string): Promise<KernelCreatorUpdateResult> {
  const res = await fetch(`/api/kernel-plugins/${encodeURIComponent(id)}/update-from-github`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  const body = await readJsonOrNull(res);
  if (!res.ok) {
    throw new KernelPluginApiError(errorMessageFromBody(body, res.status), body, res.status);
  }
  return body as KernelCreatorUpdateResult;
}

export function testKernelPluginDraft(input: {
  id: string;
  dryRunMount?: boolean;
  draftHash?: string;
}): Promise<KernelCreatorTestResult> {
  return api<KernelCreatorTestResult>('/api/kernel-plugins/creator/test', {
    method: 'POST',
    body: input,
  });
}

export interface KernelPluginExportFile {
  blob: Blob;
  filename: string;
}

export async function exportKernelPluginZip(id: string): Promise<KernelPluginExportFile> {
  const res = await fetch(`/api/kernel-plugins/${encodeURIComponent(id)}/export`, { cache: 'no-store' });
  if (!res.ok) {
    const body = await readJsonOrNull(res);
    throw new KernelPluginApiError(errorMessageFromBody(body, res.status), body, res.status);
  }
  const blob = await res.blob();
  const disposition = res.headers.get('Content-Disposition');
  const matched = /filename\s*=\s*"?([^";]+)"?/i.exec(disposition ?? '');
  const fallback = `${id}-plugin.zip`;
  const filename = matched?.[1]?.trim() || fallback;
  return { blob, filename };
}
