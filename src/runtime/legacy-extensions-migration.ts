import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { DatabaseSync } from 'node:sqlite';
import type { ExtensionScope } from '../contracts/plugin-shared.js';
import { normalizeExtensionScope } from '../domain/plugin-scope.js';
import { createLogger } from '../log.js';
import { openDb } from '../util/db.js';

const log = createLogger('legacy-extensions');

export interface LegacyMigrationTargetDb {
  getRegistry(pluginId: string): unknown;
  upsertRegistry(input: {
    pluginId: string;
    enabled?: boolean;
    scope?: ExtensionScope;
    config?: Record<string, unknown>;
  }): unknown;
}

function buildReadOnlyLegacyUri(dbPath: string): string {
  // For a cleanly closed WAL database (no -wal/-shm/-journal sidecars), `immutable=1` guarantees
  // SQLite neither creates new -wal/-shm files nor mutates the legacy database file on disk.
  const hasNonEmptyWal = (() => {
    try {
      return fs.statSync(`${dbPath}-wal`).size > 0;
    } catch {
      return false;
    }
  })();
  const hasShm = fs.existsSync(`${dbPath}-shm`);
  const hasJournal = fs.existsSync(`${dbPath}-journal`);
  const baseUrl = pathToFileURL(path.resolve(dbPath)).href;
  return hasNonEmptyWal || hasShm || hasJournal ? `${baseUrl}?mode=ro` : `${baseUrl}?mode=ro&immutable=1`;
}

function parseLegacyConfig(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'string') return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function parseLegacyScope(raw: unknown): ExtensionScope {
  if (typeof raw !== 'string') return normalizeExtensionScope(undefined);
  try {
    return normalizeExtensionScope(JSON.parse(raw));
  } catch {
    return normalizeExtensionScope(undefined);
  }
}

/**
 * One-time idempotent read-only carryover of legacy v1 `perf-metrics` settings
 * from `${dataDir}/extensions.db` into `kernel-plugins.db`.
 *
 * Never creates, modifies, or deletes `extensions.db` (or its `-wal`/`-shm` sidecars).
 * Missing table, corrupted file, or lock contention logs a warning and returns `false`.
 */
export function migrateLegacyPerfMetricsState(
  dataDir: string,
  kernelDb: LegacyMigrationTargetDb,
  options: { busyTimeoutMs?: number } = {},
): boolean {
  if (kernelDb.getRegistry('perf-metrics')) return false;

  const extensionsDir = path.join(dataDir, 'extensions');
  if (fs.existsSync(path.join(extensionsDir, 'perf-metrics', 'manifest.json'))) {
    return false;
  }

  const dbPath = path.join(dataDir, 'extensions.db');
  if (!fs.existsSync(dbPath)) return false;

  let db: DatabaseSync | undefined;
  try {
    db = openDb(buildReadOnlyLegacyUri(dbPath), {
      readOnly: true,
      busyTimeoutMs: options.busyTimeoutMs ?? 500,
    });
    const tableRow = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'ext_registry'")
      .get() as { name?: string } | undefined;
    if (!tableRow?.name) {
      log.warn(`legacy extensions.db at ${dbPath} has no ext_registry table; skipping perf-metrics settings migration`);
      return false;
    }
    const row = db
      .prepare('SELECT enabled, scope_json, config_json FROM ext_registry WHERE ext_id = ?')
      .get('perf-metrics') as
      | { enabled: number; scope_json: string; config_json: string }
      | undefined;
    if (!row) return false;

    kernelDb.upsertRegistry({
      pluginId: 'perf-metrics',
      enabled: Boolean(row.enabled),
      scope: parseLegacyScope(row.scope_json),
      config: parseLegacyConfig(row.config_json),
    });
    return true;
  } catch (error) {
    log.warn(`failed to read legacy extensions.db at ${dbPath}; skipping perf-metrics settings migration`, error);
    return false;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close errors on a failed read-only handle
    }
  }
}

/**
 * Emit a single startup warning if legacy v1 extension directories (`<id>/manifest.json`)
 * still exist under `${dataDir}/extensions/`. Leaves all files untouched on disk.
 */
export function warnLegacyV1Extensions(dataDir: string): string[] {
  const extensionsDir = path.join(dataDir, 'extensions');
  if (!fs.existsSync(extensionsDir)) return [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(extensionsDir, { withFileTypes: true });
  } catch (error) {
    log.warn(`failed to inspect legacy extensions directory at ${extensionsDir}`, error);
    return [];
  }
  const found: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const manifestPath = path.join(extensionsDir, entry.name, 'manifest.json');
    if (fs.existsSync(manifestPath)) {
      found.push(entry.name);
    }
  }
  found.sort();
  if (found.length > 0) {
    log.warn(
      `detected legacy v1 extensions in ${extensionsDir} (${found.join(', ')}); v1 extensions have been removed and are no longer loaded (files left untouched on disk)`,
    );
  }
  return found;
}
