import fs from 'node:fs';
import path from 'node:path';
import type { ExtensionScope } from '../contracts/plugin-shared.js';
import { normalizeExtensionScope } from '../domain/plugin-scope.js';
import {
  assertConfigSizeLimit,
  copyPluginDirectoryTree,
  sanitizeConfigObject,
  swapDirectoryAtomic,
} from './loader-utils.js';

export interface PresetPluginStatePatch {
  enabled?: boolean;
  scope?: ExtensionScope;
  config?: Record<string, unknown>;
}

/** Shared merge + size validation for presetPluginState so applyDraft can pre-check before touching disk. */
export function computePresetPluginState(
  id: string,
  current: { enabled: boolean; scope?: ExtensionScope; config: Record<string, unknown> } | undefined,
  patch: PresetPluginStatePatch,
): { enabled: boolean; scope: ExtensionScope | undefined; config: Record<string, unknown> } | undefined {
  const hasPatch = patch.enabled !== undefined || patch.scope !== undefined || patch.config !== undefined;
  if (current && !hasPatch) return undefined;
  const enabled = patch.enabled ?? current?.enabled ?? true;
  const scope = patch.scope ? normalizeExtensionScope(patch.scope) : current?.scope;
  const config = patch.config
    ? { ...sanitizeConfigObject(current?.config ?? {}), ...sanitizeConfigObject(patch.config) }
    : (current?.config ?? {});
  assertConfigSizeLimit(config, `Kernel plugin '${id}' config`);
  return { enabled, scope, config };
}

/** Restore a previously backed-up live directory into pluginsDir/id without pruning backups. */
export function restoreLiveDirectoryFromBackup(
  backupsDir: string,
  pluginsDir: string,
  id: string,
  backupId: string | undefined,
): void {
  const liveDir = path.join(pluginsDir, id);
  const savedDir = backupId ? path.join(backupsDir, id, backupId) : undefined;
  if (!savedDir || !fs.existsSync(savedDir)) {
    fs.rmSync(liveDir, { recursive: true, force: true });
    return;
  }
  const staging = fs.mkdtempSync(path.join(pluginsDir, `.restore-${id}-`));
  try {
    copyPluginDirectoryTree(savedDir, staging);
    swapDirectoryAtomic(staging, liveDir);
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}
