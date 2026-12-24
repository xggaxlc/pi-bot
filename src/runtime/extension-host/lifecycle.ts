import fs from 'node:fs';
import path from 'node:path';
import { PATHS } from '../../config.js';
import type { ExtensionScope, ExtensionStatus, ExtensionView } from '../../contracts/extensions.js';
import {
  EXTENSION_ID_RE,
  extensionToolName,
  normalizeExtensionScope,
  validateExtensionManifest,
} from '../../domain/extensions-manifest.js';
import { MAX_CONFIG_JSON_BYTES, log } from './constants.js';
import type { ExtensionHostInternal } from './internal.js';
import { sanitizeConfigObject } from './runtime-adapter.js';
import type { LoadedExtensionRecord } from './types.js';

/** Re-scan built-in (if configured) and `${extensionsDir}` directories, synchronizing Registry + daemon lifecycles. */
export async function reload(this: ExtensionHostInternal): Promise<void> {
  if (this.safeMode) return;
  const discoveredIds = new Set<string>();
  const scanRoot = async (rootDir: string, builtin: boolean): Promise<void> => {
    if (!fs.existsSync(rootDir)) return;
    const entries = fs.readdirSync(rootDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const extDir = path.join(rootDir, entry.name);
      const manifestFile = path.join(extDir, 'manifest.json');
      if (!fs.existsSync(manifestFile)) continue;
      // Built-in extensions own their id. Scanning `<data>/extensions` after the built-in directory would
      // otherwise let a same-named user extension silently replace the built-in record (records.set).
      if (!builtin && this.records.get(entry.name)?.builtin) {
        log.error(`用户扩展目录中的 '${entry.name}' 与内置扩展同名，已忽略（内置扩展优先）：${extDir}`);
        continue;
      }
      const loadedKey = await this.loadFromDir(extDir, entry.name, builtin);
      if (loadedKey) discoveredIds.add(loadedKey);
    }
  };

  if (this.builtinExtensionsDir) {
    await scanRoot(this.builtinExtensionsDir, true);
  }
  await scanRoot(this.extensionsDir, false);

  // Remove records whose directories disappeared on disk
  for (const extId of Array.from(this.records.keys())) {
    if (!discoveredIds.has(extId)) {
      await this.unloadExtension(extId);
    }
  }
}

export async function loadFromDir(this: ExtensionHostInternal, extDir: string, dirName: string, builtin: boolean): Promise<string> {
  const prevByDir = this.records.get(dirName);
  if (prevByDir?.retryTimer) {
    clearTimeout(prevByDir.retryTimer);
    prevByDir.retryTimer = undefined;
  }

  if (!EXTENSION_ID_RE.test(dirName)) {
    await this.stopProcess(dirName);
    this.uninstallFromRegistry(dirName);
    this.records.set(dirName, {
      id: dirName,
      dir: extDir,
      builtin,
      status: 'error',
      error: `扩展目录名 '${dirName}' 不符合 id 规范`,
      logs: prevByDir?.logs ?? [],
      crashCount: 0,
      lastCrashAt: 0,
    });
    return dirName;
  }

  const manifestFile = path.join(extDir, 'manifest.json');
  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    await this.stopProcess(dirName);
    this.uninstallFromRegistry(dirName);
    this.records.set(dirName, {
      id: dirName,
      dir: extDir,
      builtin,
      status: 'error',
      error: `manifest.json parse error: ${msg}`,
      logs: prevByDir?.logs ?? [],
      crashCount: 0,
      lastCrashAt: 0,
    });
    return dirName;
  }

  const validated = validateExtensionManifest(parsedRaw);
  if (!validated.ok) {
    await this.stopProcess(dirName);
    this.uninstallFromRegistry(dirName);
    this.records.set(dirName, {
      id: dirName,
      dir: extDir,
      builtin,
      status: 'error',
      error: validated.errors.join('; '),
      logs: prevByDir?.logs ?? [],
      crashCount: 0,
      lastCrashAt: 0,
    });
    return dirName;
  }

  const manifest = validated.manifest;
  if (manifest.id !== dirName) {
    await this.stopProcess(dirName);
    this.uninstallFromRegistry(dirName);
    this.records.set(dirName, {
      id: dirName,
      dir: extDir,
      builtin,
      status: 'error',
      error: `manifest.id ('${manifest.id}') 必须与目录名 ('${dirName}') 一致`,
      logs: prevByDir?.logs ?? [],
      crashCount: 0,
      lastCrashAt: 0,
    });
    return dirName;
  }

  const extId = manifest.id;
  const existingReg = this.db.getRegistry(extId) ?? this.db.upsertRegistry({ extId, enabled: true });

  const prev = this.records.get(extId);
  if (prev?.retryTimer) {
    clearTimeout(prev.retryTimer);
    prev.retryTimer = undefined;
  }
  // Always stop running subprocess on reload so updated entry code / config takes effect cleanly.
  if (this.processes.has(extId) || this.startingPromises.has(extId)) {
    await this.stopProcess(extId);
  }

  const record: LoadedExtensionRecord = {
    id: extId,
    dir: extDir,
    builtin,
    manifest,
    status: existingReg.enabled ? 'idle' : 'disabled',
    runtimeExt: prev?.runtimeExt,
    logs: prev?.logs ?? [],
    crashCount: 0,
    lastCrashAt: 0,
  };
  this.records.set(extId, record);

  if (existingReg.enabled) {
    this.syncRegistryForExtension(record);
    if (manifest.runtime === 'node' && manifest.daemon && this.started && !this.stopping) {
      // Non-blocking async daemon boot
      void this.ensureProcess(extId).catch((error) => {
        log.warn(`daemon extension ${extId} initial start failed`, error);
      });
    }
  } else {
    this.uninstallFromRegistry(extId);
  }
  return extId;
}

export async function unloadExtension(this: ExtensionHostInternal, extId: string): Promise<void> {
  const record = this.records.get(extId);
  if (record?.retryTimer) {
    clearTimeout(record.retryTimer);
    record.retryTimer = undefined;
  }
  this.uninstallFromRegistry(extId);
  await this.stopProcess(extId);
  this.records.delete(extId);
}

// ── Queries & Management ─────────────────────────────────────────────────

export function listExtensions(this: ExtensionHostInternal): ExtensionView[] {
  const out: ExtensionView[] = [];
  for (const record of this.records.values()) {
    const reg = this.db.getRegistry(record.id);
    const manifest = record.manifest;
    const enabled = reg?.enabled ?? false;
    const scope = reg?.scope ?? { scope: 'global' };
    const config = this.resolveConfig(manifest, reg?.config ?? {});
    const status: ExtensionStatus = !manifest
      ? 'error'
      : !enabled
        ? 'disabled'
        : record.status;

    out.push({
      id: record.id,
      name: manifest?.name ?? record.id,
      version: manifest?.version ?? '0.0.0',
      description: manifest?.description ?? '',
      runtime: manifest?.runtime ?? 'none',
      ...(manifest?.daemon ? { daemon: true } : {}),
      ...(record.builtin ? { builtin: true } : {}),
      enabled,
      scope,
      config,
      status,
      ...(record.error ? { error: record.error } : {}),
      tools: (manifest?.tools ?? []).map((t) => ({
        name: t.name,
        fullName: extensionToolName(record.id, t.name),
        description: t.description,
        risk: t.risk === 'read' ? 'read' : 'write',
        ...(t.deferred !== undefined ? { deferred: t.deferred } : {}),
      })),
      ...(manifest?.ui ? { ui: manifest.ui } : {}),
      ...(manifest?.configSchema ? { configSchema: manifest.configSchema } : {}),
      ...(manifest?.commands ? { commands: manifest.commands } : {}),
      installedAt: reg?.installedAt ?? 0,
      updatedAt: reg?.updatedAt ?? 0,
    });
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * Update enabled/scope/config state for an extension and hot-sync `Registry` & subprocesses.
 */
export async function updateExtensionState(
  this: ExtensionHostInternal,
  extId: string,
  patch: { enabled?: boolean; scope?: ExtensionScope; config?: Record<string, unknown> },
): Promise<ExtensionView | undefined> {
  const record = this.records.get(extId);
  if (!record || !record.manifest) return undefined;

  const current = this.db.getRegistry(extId) ?? this.db.upsertRegistry({ extId, enabled: true });
  const nextEnabled = patch.enabled ?? current.enabled;
  const nextScope = patch.scope ? normalizeExtensionScope(patch.scope) : current.scope;
  const nextConfig = patch.config
    ? { ...sanitizeConfigObject(current.config), ...sanitizeConfigObject(patch.config) }
    : current.config;
  if (patch.config && Buffer.byteLength(JSON.stringify(nextConfig), 'utf8') > MAX_CONFIG_JSON_BYTES) {
    throw new Error(`扩展配置体积超过上限（${MAX_CONFIG_JSON_BYTES} 字节）`);
  }

  this.db.upsertRegistry({
    extId,
    enabled: nextEnabled,
    scope: nextScope,
    config: nextConfig,
  });

  if (nextEnabled) {
    // Channel daemons consume their protocol config on startup; do not leave a stale process running after edits.
    if (record.manifest.channelAdapter && patch.config) await this.stopProcess(extId);
    record.crashCount = 0;
    record.error = undefined;
    if (record.status === 'disabled' || record.status === 'tripped') {
      record.status = 'idle';
    }
    this.syncRegistryForExtension(record);
    if (record.manifest.runtime === 'node' && record.manifest.daemon && this.started && !this.stopping) {
      void this.ensureProcess(extId).catch((error) => {
        log.warn(`daemon extension ${extId} start failed`, error);
      });
    }
  } else {
    record.status = 'disabled';
    if (record.retryTimer) {
      clearTimeout(record.retryTimer);
      record.retryTimer = undefined;
    }
    this.uninstallFromRegistry(extId);
    await this.stopProcess(extId);
  }

  this.onGlobalChange?.();
  return this.getExtension(extId);
}

/**
 * Soft-delete a user extension by moving its directory into `<data>/trash/extensions/<YYYY-MM-DD>/<extId>/`.
 * Built-in repository extensions cannot be deleted (disable via `updateExtensionState` instead).
 */
export async function uninstallExtension(this: ExtensionHostInternal, extId: string, trashRoot = PATHS.extensionsTrash): Promise<boolean> {
  if (path.basename(extId) !== extId || !EXTENSION_ID_RE.test(extId)) return false;
  const record = this.records.get(extId);
  if (!record || record.builtin) return false;
  const dir = record.dir;
  await this.unloadExtension(extId);
  const closedCards = this.db.closeActiveCardsForExtension(extId, 'extension_uninstalled');
  for (const card of closedCards) {
    this.events.publish({ type: 'ext_card', data: { card } });
  }
  this.db.deleteExtensionData(extId);

  if (fs.existsSync(dir)) {
    const dateDir = new Date().toISOString().slice(0, 10);
    const destParent = path.resolve(trashRoot, dateDir);
    fs.mkdirSync(destParent, { recursive: true });
    let dest = path.resolve(destParent, extId);
    if (fs.existsSync(dest)) {
      dest = path.resolve(destParent, `${extId}-${Date.now()}`);
    }
    const rel = path.relative(destParent, dest);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error(`Unsafe trash destination for extension '${extId}'`);
    }
    fs.renameSync(dir, dest);
  }

  // If a built-in extension with the same id exists, reload so it cleanly resumes active ownership.
  if (this.builtinExtensionsDir && fs.existsSync(path.join(this.builtinExtensionsDir, extId, 'manifest.json'))) {
    await this.reload();
  }

  this.onGlobalChange?.();
  return true;
}
