import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Context, Service } from 'cordis';
import type { ExtensionConfigField } from '../../contracts/plugin-shared.js';
import type {
  KernelCreatorTestResult,
  KernelPluginManifest,
  KernelPluginRegisteredRoute,
} from '../../contracts/kernel-plugins.js';
import { EXTENSION_ID_RE } from '../../domain/plugin-scope.js';
import { isPathInside, realpathIfExists, samePath } from '../../domain/path-normalize.js';
import { KernelStorageService } from '../services/storage-service.js';
import type { KernelExternalMcpHostTools } from '../services/external-mcp-host-tools.js';

const FORBIDDEN_CONFIG_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
export const MAX_CONFIG_JSON_BYTES = 128 * 1024;
export const RESERVED_KERNEL_TOOL_NAMES = new Set([
  'ext_inspect',
  'ext_save',
  'ext_test',
  'ext_apply',
  'ext_manage',
]);
export const EXCLUDED_PLUGIN_TOP_DIRS = new Set(['node_modules', '.git']);

export function assertConfigSizeLimit(config: Record<string, unknown>, label: string): void {
  const bytes = Buffer.byteLength(JSON.stringify(config), 'utf8');
  if (bytes > MAX_CONFIG_JSON_BYTES) {
    throw new Error(`${label} exceeds max JSON size (${bytes} bytes > ${MAX_CONFIG_JSON_BYTES} bytes)`);
  }
}

export function assertValidKernelToolName(
  pluginId: string,
  rawName: string,
  reservedToolNames?: ReadonlySet<string>,
): string {
  if (typeof rawName !== 'string' || !rawName.trim() || rawName !== rawName.trim()) {
    throw new Error(`Kernel plugin '${pluginId}' cannot register a tool with an empty or whitespace-padded name`);
  }
  if (
    rawName.startsWith('ext__') ||
    rawName.startsWith('mcp_') ||
    rawName.startsWith('pi.') ||
    RESERVED_KERNEL_TOOL_NAMES.has(rawName) ||
    reservedToolNames?.has(rawName)
  ) {
    throw new Error(`Kernel plugin '${pluginId}' cannot register reserved tool name '${rawName}'`);
  }
  return rawName;
}

export interface PluginModuleShape {
  name?: string;
  inject?: readonly string[] | Record<string, unknown>;
  apply?: (ctx: Context, config: Record<string, unknown>) => unknown;
  default?: unknown;
}

export function sanitizeConfigValue(value: unknown, depth = 0): unknown {
  if (depth > 12) return undefined;
  if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeConfigValue(item, depth + 1)).filter((item) => item !== undefined);
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_CONFIG_KEYS.has(k)) continue;
      const clean = sanitizeConfigValue(v, depth + 1);
      if (clean !== undefined) out[k] = clean;
    }
    return out;
  }
  return undefined;
}

export function sanitizeConfigObject(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (FORBIDDEN_CONFIG_KEYS.has(k)) continue;
    const clean = sanitizeConfigValue(v, 0);
    if (clean !== undefined) out[k] = clean;
  }
  return out;
}

export function normalizeInjectList(raw: readonly string[] | Record<string, unknown> | undefined): string[] {
  if (!raw) return [];
  if (Array.isArray(raw)) {
    return raw
      .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      .map((s) => s.trim());
  }
  if (typeof raw === 'object') {
    return Object.keys(raw).filter((k) => k.trim().length > 0);
  }
  return [];
}

export function extractPluginEntry(mod: PluginModuleShape): {
  component:
    | ((ctx: Context, config: Record<string, unknown>) => unknown)
    | (new (ctx: Context, config: Record<string, unknown>) => unknown)
    | { apply(ctx: Context, config: Record<string, unknown>): unknown };
  inject: string[];
} {
  const modInject = normalizeInjectList(mod.inject);
  if (typeof mod.apply === 'function') {
    return { component: mod.apply, inject: modInject };
  }
  const def = mod.default;
  if (typeof def === 'function') {
    const defInject = normalizeInjectList((def as { inject?: readonly string[] | Record<string, unknown> }).inject);
    return {
      component: def as (ctx: Context, config: Record<string, unknown>) => unknown,
      inject: [...new Set([...modInject, ...defInject])],
    };
  }
  if (def && typeof def === 'object' && typeof (def as { apply?: unknown }).apply === 'function') {
    const defObj = def as {
      inject?: readonly string[] | Record<string, unknown>;
      apply: (ctx: Context, config: Record<string, unknown>) => unknown;
    };
    return {
      component: defObj,
      inject: [...new Set([...modInject, ...normalizeInjectList(defObj.inject)])],
    };
  }
  throw new Error('Plugin entry must export an apply(ctx, config) function, default function/class, or default { apply }');
}

export async function invokePluginComponent(
  comp: ReturnType<typeof extractPluginEntry>['component'],
  pluginCtx: Context,
  cfg: Record<string, unknown>,
): Promise<unknown> {
  if (typeof comp === 'function') {
    if (/^class\s/.test(Function.prototype.toString.call(comp))) {
      const instance = new (comp as new (ctx: Context, config: Record<string, unknown>) => unknown)(pluginCtx, cfg);
      const init = (instance as Record<PropertyKey, unknown> | null)?.[Service.init];
      if (typeof init === 'function') {
        return await init.call(instance);
      }
      return await instance;
    }
    return await (comp as (ctx: Context, config: Record<string, unknown>) => unknown)(pluginCtx, cfg);
  }
  return await comp.apply(pluginCtx, cfg);
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function resolveConfigDefaults(
  schema: ExtensionConfigField[] | undefined,
  stored: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const field of schema ?? []) {
    if (field.default !== undefined) out[field.key] = field.default;
  }
  return { ...out, ...stored };
}

export function resolveContainedPluginEntry(pluginDir: string, entryRel: string): { realDir: string; realEntry: string } {
  const realDir = realpathIfExists(pluginDir);
  if (!realDir) {
    throw new Error(`Plugin directory not found: ${pluginDir}`);
  }
  const candidate = path.resolve(pluginDir, entryRel);
  const realEntry = realpathIfExists(candidate);
  if (!realEntry) {
    throw new Error(`Entry file not found: ${entryRel}`);
  }
  if (!isInsidePluginDir(realDir, realEntry) || !fs.statSync(realEntry).isFile()) {
    throw new Error(`Entry escapes plugin directory: ${entryRel}`);
  }
  return { realDir, realEntry };
}

// ── Self-contained safe filesystem helpers (zero src/runtime/* imports) ────

export function assertSafePluginId(raw: string): string {
  const id = String(raw ?? '').trim();
  if (!id || path.basename(id) !== id || !EXTENSION_ID_RE.test(id)) {
    throw new Error(`Invalid kernel plugin id (must match ^[a-z][a-z0-9-]{1,47}$): ${raw}`);
  }
  return id;
}

export function normalizeRelativeFilePath(raw: string): string {
  const normalized = String(raw ?? '').replace(/\\/g, '/').trim();
  if (!normalized || normalized.includes('\0')) {
    throw new Error(`Invalid file path: ${raw}`);
  }
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) {
    throw new Error(`Absolute paths are not allowed: ${raw}`);
  }
  const segments = normalized.split('/').filter((s) => s.length > 0);
  if (segments.length === 0) throw new Error(`Empty file path: ${raw}`);
  for (const seg of segments) {
    if (seg === '.' || seg === '..') {
      throw new Error(`Path segments '.' and '..' are not allowed: ${raw}`);
    }
  }
  const top = segments[0]!;
  if (EXCLUDED_PLUGIN_TOP_DIRS.has(top)) {
    throw new Error(`Access to protected directory '${top}' is not allowed: ${raw}`);
  }
  return segments.join('/');
}

export function isInsidePluginDir(root: string, target: string): boolean {
  return !samePath(root, target) && isPathInside(root, target);
}

export function hasSymlinkInRelativePath(rootDir: string, relPath: string): boolean {
  const cleaned = relPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!cleaned) return false;
  let cur = rootDir;
  for (const seg of cleaned.split('/').filter(Boolean)) {
    cur = path.join(cur, seg);
    try {
      if (fs.lstatSync(cur).isSymbolicLink()) return true;
    } catch {
      return false;
    }
  }
  return false;
}

export function listPluginFilesRecursive(root: string): string[] {
  if (!fs.existsSync(root)) return [];
  const out: string[] = [];
  const walk = (dir: string, prefix: string, depth: number) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (depth === 0 && EXCLUDED_PLUGIN_TOP_DIRS.has(entry.name)) continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, rel, depth + 1);
      else if (entry.isFile()) out.push(rel);
    }
  };
  walk(root, '', 0);
  return out;
}

export function findPluginSymlinksRecursive(root: string): string[] {
  if (!fs.existsSync(root)) return [];
  const out: string[] = [];
  const walk = (dir: string, prefix: string, depth: number) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (depth === 0 && EXCLUDED_PLUGIN_TOP_DIRS.has(entry.name)) continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(full);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink()) out.push(rel);
      else if (stat.isDirectory()) walk(full, rel, depth + 1);
    }
  };
  walk(root, '', 0);
  return out;
}

export function copyPluginDirectoryTree(
  src: string,
  dest: string,
  options?: {
    maxBytes?: number;
    maxFiles?: number;
    maxFileBytes?: number;
    exemptRootFile?: { name: string; maxBytes: number };
  },
): void {
  fs.mkdirSync(dest, { recursive: true });
  let totalBytes = 0;
  let totalFiles = 0;
  const walk = (curSrc: string, curDest: string, depth: number) => {
    for (const entry of fs.readdirSync(curSrc, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      if (depth === 0 && EXCLUDED_PLUGIN_TOP_DIRS.has(entry.name)) continue;
      const srcPath = path.join(curSrc, entry.name);
      const destPath = path.join(curDest, entry.name);
      if (entry.isDirectory()) {
        fs.mkdirSync(destPath, { recursive: true });
        walk(srcPath, destPath, depth + 1);
      } else if (entry.isFile()) {
        const isExempt = Boolean(
          depth === 0 && options?.exemptRootFile && entry.name === options.exemptRootFile.name,
        );
        const st = fs.statSync(srcPath);
        if (isExempt) {
          if (st.size > options!.exemptRootFile!.maxBytes) {
            throw new Error(`File exceeds size limit (${options!.exemptRootFile!.maxBytes} bytes): ${entry.name}`);
          }
        } else {
          totalFiles += 1;
          if (options?.maxFiles !== undefined && totalFiles > options.maxFiles) {
            throw new Error(`File count exceeds limit (${options.maxFiles})`);
          }
          if (options?.maxFileBytes !== undefined && st.size > options.maxFileBytes) {
            throw new Error(`File exceeds size limit (${options.maxFileBytes} bytes): ${entry.name}`);
          }
          totalBytes += st.size;
          if (options?.maxBytes !== undefined && totalBytes > options.maxBytes) {
            throw new Error(`Total directory size exceeds limit (${options.maxBytes} bytes)`);
          }
        }
        fs.copyFileSync(srcPath, destPath);
      }
    }
  };
  walk(src, dest, 0);
}

export function swapDirectoryAtomic(stagingDir: string, targetDir: string): void {
  const parent = path.dirname(targetDir);
  fs.mkdirSync(parent, { recursive: true });
  const backupTmp = path.join(parent, `.swap-${path.basename(targetDir)}-${crypto.randomBytes(4).toString('hex')}`);
  const existed = fs.existsSync(targetDir);
  if (existed) fs.renameSync(targetDir, backupTmp);
  try {
    fs.renameSync(stagingDir, targetDir);
  } catch (error) {
    if (existed && fs.existsSync(backupTmp) && !fs.existsSync(targetDir)) {
      try {
        fs.renameSync(backupTmp, targetDir);
      } catch {
        // best effort rollback
      }
    }
    throw error;
  }
  if (existed && fs.existsSync(backupTmp)) {
    try {
      fs.rmSync(backupTmp, { recursive: true, force: true });
    } catch {
      // ignore cleanup warning
    }
  }
}

export function moveDirectory(src: string, dest: string): void {
  try {
    fs.renameSync(src, dest);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'EXDEV') throw error;
    copyPluginDirectoryTree(src, dest);
    fs.rmSync(src, { recursive: true, force: true });
  }
}

const DRY_RUN_STUB_SERVICES = new Set([
  'logger',
  'storage',
  'secrets',
  'http',
  'lifecycle',
  'media',
  'harness',
  'acp',
  'externalMcp',
  'channels',
  'uploads',
  'events',
  'plugins',
]);

function createInMemorySecretsStub() {
  const store = new Map<string, Map<string, { value: string; label?: string; createdAt: number; updatedAt: number }>>();
  const bucket = (pluginId: string) => {
    let b = store.get(pluginId);
    if (!b) {
      b = new Map();
      store.set(pluginId, b);
    }
    return b;
  };
  const api = {
    get: (pluginId: string, key: string) => bucket(pluginId).get(key)?.value,
    set: (pluginId: string, key: string, value: string, label?: string) => {
      const ts = Date.now();
      bucket(pluginId).set(key, { value, ...(label ? { label } : {}), createdAt: ts, updatedAt: ts });
      return { name: key, ...(label ? { label } : {}), createdAt: ts, updatedAt: ts };
    },
    delete: (pluginId: string, key: string) => bucket(pluginId).delete(key),
    list: (pluginId: string) =>
      [...bucket(pluginId).entries()].map(([name, r]) => ({
        name,
        ...(r.label ? { label: r.label } : {}),
        createdAt: r.createdAt,
        updatedAt: r.updatedAt,
      })),
    scoped: (pluginId: string) => ({
      get: (key: string) => api.get(pluginId, key),
      set: (key: string, value: string, label?: string) => api.set(pluginId, key, value, label),
      delete: (key: string) => api.delete(pluginId, key),
      list: () => api.list(pluginId),
    }),
  };
  return api;
}

function unavailableDryRunHostTool(name: string): () => Promise<never> {
  return async () => {
    throw new Error(`externalMcp.hostTools.${name} is unavailable during dry-run`);
  };
}

function unavailableDryRunHostToolSync(name: string): () => never {
  return () => {
    throw new Error(`externalMcp.hostTools.${name} is unavailable during dry-run`);
  };
}

function createUnavailableDryRunHostToolsProxy(): Readonly<KernelExternalMcpHostTools> {
  return new Proxy(Object.freeze({}) as KernelExternalMcpHostTools, {
    get(_target, prop) {
      if (prop === 'then' || typeof prop === 'symbol') return undefined;
      return unavailableDryRunHostToolSync(String(prop));
    },
  });
}

async function buildDryRunExternalMcpHostTools(): Promise<Readonly<KernelExternalMcpHostTools>> {
  // Load lazily so lightweight callers of loader-utils do not pull in runtime tool modules.
  const { externalMcpHostTools } = await import('../services/external-mcp-host-tools.js');
  return Object.freeze<KernelExternalMcpHostTools>({
    // Pure / read-only helpers reuse the real host implementation.
    expandToolPath: externalMcpHostTools.expandToolPath,
    getBrowserExtToolDefinitions: externalMcpHostTools.getBrowserExtToolDefinitions,
    getCodingToolDefinitions: externalMcpHostTools.getCodingToolDefinitions,
    isPathInside: externalMcpHostTools.isPathInside,
    isProtectedSecretsTarget: externalMcpHostTools.isProtectedSecretsTarget,
    realpathIfExists: externalMcpHostTools.realpathIfExists,
    resolveCanonicalPath: externalMcpHostTools.resolveCanonicalPath,
    resolveCanonicalPathChecked: externalMcpHostTools.resolveCanonicalPathChecked,
    resolveCanonicalToolPath: externalMcpHostTools.resolveCanonicalToolPath,
    samePath: externalMcpHostTools.samePath,
    scanShellPathCandidates: externalMcpHostTools.scanShellPathCandidates,
    // Host-state readers and side-effecting runners stay disabled during dry-run.
    listSkillsForExternalMcp: () => [],
    formatEnvListText: unavailableDryRunHostToolSync('formatEnvListText'),
    readSkillForExternalMcp: unavailableDryRunHostToolSync('readSkillForExternalMcp'),
    listPlatformMcpTools: unavailableDryRunHostTool('listPlatformMcpTools'),
    callPlatformMcpTool: unavailableDryRunHostTool('callPlatformMcpTool'),
    executeRemoteBash: unavailableDryRunHostTool('executeRemoteBash'),
    runBrowserExtTool: unavailableDryRunHostTool('runBrowserExtTool'),
    runCodingTool: unavailableDryRunHostTool('runCodingTool'),
    runLocalBash: unavailableDryRunHostTool('runLocalBash'),
  });
}

/**
 * Mounts a draft kernel plugin component inside an isolated disposable Cordis `Context`
 * backed by spy/in-memory stubs, records registered routes/tools/channels/extensions,
 * and tears down all resources cleanly in `finally`.
 */
export async function runKernelDryRunMount(options: {
  id: string;
  manifest: KernelPluginManifest;
  component: ReturnType<typeof extractPluginEntry>['component'];
  inject: string[];
  overrideConfig?: Record<string, unknown>;
  result: KernelCreatorTestResult;
  tmpRoot?: string;
  onDisposeWarn?: (error: unknown) => void;
}): Promise<void> {
  const { id, manifest, component, inject, overrideConfig, result, onDisposeWarn } = options;
  const missingFromStub = inject.filter((dep) => !DRY_RUN_STUB_SERVICES.has(dep));
  if (missingFromStub.length > 0) {
    result.dryRunStatus = 'pending';
    result.dryRunSkippedReason = `Skipped dry-run mount because non-stub services are required: ${missingFromStub.join(', ')}`;
    return;
  }

  const ownsTmpRoot = !options.tmpRoot;
  const tmpRoot = options.tmpRoot ?? fs.mkdtempSync(path.join(os.tmpdir(), `pibot-kernel-dryrun-${id}-`));
  const storage = new KernelStorageService(path.join(tmpRoot, 'storage'));
  const tempCtx = new Context();
  const registeredRoutes: KernelPluginRegisteredRoute[] = [];
  const registeredToolsMap = new Map<string, { name: string; risk: 'read' | 'write'; native: boolean; acp: boolean; externalMcp?: boolean }>();
  const registeredChannels: string[] = [];
  let registeredExtensions = 0;

  const recordTool = (name: string, risk: 'read' | 'write' | undefined, kind: 'native' | 'acp' | 'externalMcp') => {
    const resolvedRisk = risk === 'read' ? 'read' : 'write';
    const existing = registeredToolsMap.get(name);
    if (existing) {
      existing[kind] = true;
      if (resolvedRisk === 'write') existing.risk = 'write';
    } else {
      registeredToolsMap.set(name, {
        name,
        risk: resolvedRisk,
        native: kind === 'native',
        acp: kind === 'acp',
        ...(kind === 'externalMcp' ? { externalMcp: true } : {}),
      });
    }
  };

  const noopLogger = { info() {}, warn() {}, error() {}, debug() {} };
  tempCtx.provide('logger', () => noopLogger);
  tempCtx.provide('storage', storage);
  tempCtx.provide('secrets', createInMemorySecretsStub());
  tempCtx.provide('http', {
    mountApi: (pid: string) => {
      registeredRoutes.push({ kind: 'api', prefix: `/api/p/${pid}` });
      return () => {};
    },
    mountWebhook: (pid: string) => {
      registeredRoutes.push({ kind: 'webhook', prefix: `/api/webhooks/p/${pid}` });
      return () => {};
    },
    mountWs: (pid: string, _handler: unknown, opts?: { path?: string }) => {
      const raw = (opts?.path ?? '/ws').trim() || '/ws';
      const normalized = raw.startsWith('/') ? raw : `/${raw}`;
      registeredRoutes.push({ kind: 'ws', prefix: `/api/p/${pid}${normalized}` });
      return () => {};
    },
    hasApi: () => false,
    hasWebhook: () => false,
    hasWs: () => false,
    routesOf: () => registeredRoutes,
  });
  tempCtx.provide('media', {
    encodeRaw: async () => Buffer.alloc(0),
    transcode: async (_buf: unknown, opts: { format?: string }) => ({
      data: Buffer.alloc(0),
      width: 0,
      height: 0,
      mimeType: opts?.format === 'png' ? 'image/png' : opts?.format === 'jpeg' ? 'image/jpeg' : 'image/webp',
    }),
    metadata: async () => ({}),
  });
  tempCtx.provide('harness', {
    registerExtension: (reg: { extension?: { tools?: Array<{ name: string }> }; toolRisks?: Record<string, 'read' | 'write'> }) => {
      registeredExtensions += 1;
      for (const t of reg.extension?.tools ?? []) recordTool(t.name, reg.toolRisks?.[t.name], 'native');
      return () => {};
    },
  });
  tempCtx.provide('acp', {
    registerTool: (reg: { name: string; risk?: 'read' | 'write' }) => {
      recordTool(reg.name, reg.risk, 'acp');
      return () => {};
    },
    registerPromptSection: () => () => {},
    listPromptSectionsForContext: () => [],
    getAgent: () => undefined,
    getAgentRevision: () => undefined,
    runAgentCommand: async () => {
      throw new Error('acp.runAgentCommand is unavailable during dry-run');
    },
    upsertAgent: () => {
      throw new Error('acp.upsertAgent is unavailable during dry-run');
    },
    removeAgent: async () => {
      throw new Error('acp.removeAgent is unavailable during dry-run');
    },
  });
  tempCtx.provide('channels', {
    registerAdapter: (_pid: string, adapter: { channelId: string }) => {
      registeredChannels.push(adapter.channelId);
      return () => {};
    },
    listAdapters: () => registeredChannels.map((channelId) => ({ pluginId: id, channelId, hasOnDeliver: false })),
    ingest: async () => ({ ok: true, route: 'native' as const }),
    notifyDelivery: async () => ({ delivered: 0, errors: [] }),
    registerWakeSource: () => () => {},
    getWakeSourceHandler: () => undefined,
    isImmutableWakeSource: () => false,
    enqueuePersistedAcpWake: async () => {},
    hasPersistedAcpWake: () => false,
    registerReceiptHandler: () => () => {},
    registerEntryKind: () => () => {},
    getEntryKindSpec: () => undefined,
    isImmutableEntryKind: () => false,
  });
  tempCtx.provide('lifecycle', {
    dataDir: tmpRoot,
    isTestMode: () => true,
    listTrashBots: () => [],
    onBeforeResume: () => () => {},
    onReady: () => () => {},
    onBeforeStop: () => () => {},
    onBotPurged: () => () => {},
    onRetention: () => () => {},
    onConversationRunEnded: () => () => {},
    isConversationRecovering: () => false,
    hasActiveAcpRun: () => false,
  });
  tempCtx.provide('uploads', {
    storeInboundAttachments: async () => [],
    buildNativeContent: (text: string) => text,
    trashBotUploads: () => ({ moved: [], missing: [], failed: [] }),
    uploadPath: () => undefined,
    uploadUrl: () => '',
    listBotUploads: () => [],
    detectImageMime: () => undefined,
    readOutboundFile: async () => {
      throw new Error('uploads.readOutboundFile is unavailable during dry-run');
    },
  });
  tempCtx.provide('events', { subscribe: () => () => {}, publish: () => {} });
  tempCtx.provide('plugins', {
    isSafeMode: () => false,
    listPlugins: () => [],
    getPlugin: () => undefined,
    listServices: () => [],
    getBotConfig: () => ({}),
    isEnabledForBot: () => true,
  });

  try {
    const hostTools = inject.includes('externalMcp')
      ? await buildDryRunExternalMcpHostTools()
      : createUnavailableDryRunHostToolsProxy();
    tempCtx.provide('externalMcp', {
      hostTools,
      registerTool: (reg: { name: string; risk?: 'read' | 'write' }) => {
        recordTool(reg.name, reg.risk, 'externalMcp');
        return () => {};
      },
      hasTool: () => false,
      toolsOf: () => [],
      listToolDefinitions: () => [],
      callTool: async () => ({ found: false as const }),
    });
    const fiber = tempCtx.use(
      {
        name: `dryrun:${id}`,
        inject,
        async apply(pluginCtx: Context, cfg: Record<string, unknown>) {
          const awaited = await invokePluginComponent(component, pluginCtx, cfg);
          if (typeof awaited === 'function') pluginCtx.effect(() => awaited as () => unknown);
        },
      },
      resolveConfigDefaults(manifest.configSchema, overrideConfig ?? {}),
    );
    await fiber.settle();
    const snap = fiber.snapshot;
    if (snap.state === 'ACTIVE') result.dryRunStatus = 'mounted';
    else if (snap.state === 'PENDING') {
      result.dryRunStatus = 'pending';
      result.dryRunSkippedReason = `Pending services in dry-run context: ${snap.missing.join(', ')}`;
    } else if (snap.state === 'FAILED') {
      result.dryRunStatus = 'failed';
      result.ok = false;
      result.errors.push(`Dry-run mount failed: ${errorText(snap.reason)}`);
    } else {
      result.dryRunStatus = 'pending';
      result.dryRunSkippedReason = `Unexpected dry-run fiber state: ${snap.state}`;
    }
    result.registeredRoutes = registeredRoutes;
    result.registeredTools = [...registeredToolsMap.values()].sort((a, b) => a.name.localeCompare(b.name));
    result.registeredChannels = registeredChannels.sort();
    result.registeredExtensions = registeredExtensions;
  } catch (error) {
    result.dryRunStatus = 'failed';
    result.ok = false;
    result.errors.push(`Dry-run mount failed: ${errorText(error)}`);
  } finally {
    storage.closeAll();
    try {
      await tempCtx.fiber.dispose();
    } catch (error) {
      onDisposeWarn?.(error);
    }
    if (ownsTmpRoot) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }
}
