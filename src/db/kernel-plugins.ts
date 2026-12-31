import type { DatabaseSync } from 'node:sqlite';
import type { ExtensionScope } from '../contracts/plugin-shared.js';
import { defaultExtensionScope, normalizeExtensionScope } from '../domain/plugin-scope.js';
import { cachedPrepare, openDb } from '../util/db.js';

export interface KernelPluginRegistryRow {
  pluginId: string;
  enabled: boolean;
  scope: ExtensionScope;
  config: Record<string, unknown>;
  /** Normalized GitHub URL recorded at apply time; '' for upload/local/built-in plugins. */
  sourceUrl: string;
  installedAt: number;
  updatedAt: number;
}

function safeParseJson<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

/**
 * Dedicated SQLite store for Cordis Kernel Plugins (`${PATHS.data}/kernel-plugins.db`).
 *
 * Uses `openDb()` (WAL + `busy_timeout` + `foreign_keys`) and maintains a write-through
 * in-memory cache of registry rows so hot-path bot visibility checks pay zero SQLite IO.
 */
export class KernelPluginsDb {
  readonly db: DatabaseSync;
  private readonly registryCache = new Map<string, KernelPluginRegistryRow>();

  constructor(readonly file: string) {
    this.db = openDb(file);
    this.initSchema();
    this.hydrateRegistryCache();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS kernel_plugin_registry (
        plugin_id TEXT PRIMARY KEY,
        enabled INTEGER NOT NULL DEFAULT 1,
        scope_json TEXT NOT NULL,
        config_json TEXT NOT NULL DEFAULT '{}',
        source_url TEXT NOT NULL DEFAULT '',
        installed_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS kernel_plugin_bot_config (
        plugin_id TEXT NOT NULL,
        bot_id TEXT NOT NULL,
        config_json TEXT NOT NULL DEFAULT '{}',
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (plugin_id, bot_id)
      );
      CREATE INDEX IF NOT EXISTS idx_kernel_plugin_bot_cfg_bot ON kernel_plugin_bot_config (bot_id);
    `);
    // Smooth migration for existing databases: add source_url in place, keeping every existing row.
    const columns = this.db.prepare('PRAGMA table_info(kernel_plugin_registry)').all() as Array<{ name: string }>;
    if (!columns.some((column) => column.name === 'source_url')) {
      this.db.exec("ALTER TABLE kernel_plugin_registry ADD COLUMN source_url TEXT NOT NULL DEFAULT ''");
    }
  }

  private hydrateRegistryCache(): void {
    const rows = this.db
      .prepare(
        'SELECT plugin_id, enabled, scope_json, config_json, source_url, installed_at, updated_at FROM kernel_plugin_registry ORDER BY installed_at ASC, plugin_id ASC',
      )
      .all() as Array<{
      plugin_id: string;
      enabled: number;
      scope_json: string;
      config_json: string;
      source_url: string;
      installed_at: number;
      updated_at: number;
    }>;
    this.registryCache.clear();
    for (const row of rows) {
      const mapped = this.mapRegistryRow(row);
      this.registryCache.set(mapped.pluginId, mapped);
    }
  }

  close(): void {
    this.db.close();
  }

  /** Zero-IO read from the write-through cache. */
  getRegistry(pluginId: string): KernelPluginRegistryRow | undefined {
    return this.registryCache.get(pluginId);
  }

  listRegistry(): KernelPluginRegistryRow[] {
    return [...this.registryCache.values()].sort(
      (a, b) => a.installedAt - b.installedAt || a.pluginId.localeCompare(b.pluginId),
    );
  }

  upsertRegistry(input: {
    pluginId: string;
    enabled?: boolean;
    scope?: ExtensionScope;
    config?: Record<string, unknown>;
    /** Omit to keep the currently recorded GitHub URL; pass '' to clear it. */
    sourceUrl?: string;
    now?: number;
  }): KernelPluginRegistryRow {
    const now = input.now ?? Date.now();
    const existing = this.getRegistry(input.pluginId);
    const enabled = input.enabled ?? existing?.enabled ?? true;
    const scope = normalizeExtensionScope(input.scope ?? existing?.scope ?? defaultExtensionScope());
    const config = input.config ?? existing?.config ?? {};
    const sourceUrl = input.sourceUrl ?? existing?.sourceUrl ?? '';
    const installedAt = existing?.installedAt ?? now;

    cachedPrepare(
      this.db,
      `INSERT INTO kernel_plugin_registry (plugin_id, enabled, scope_json, config_json, source_url, installed_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(plugin_id) DO UPDATE SET
         enabled = excluded.enabled,
         scope_json = excluded.scope_json,
         config_json = excluded.config_json,
         source_url = excluded.source_url,
         updated_at = excluded.updated_at`,
    ).run(input.pluginId, enabled ? 1 : 0, JSON.stringify(scope), JSON.stringify(config), sourceUrl, installedAt, now);

    const row: KernelPluginRegistryRow = {
      pluginId: input.pluginId,
      enabled,
      scope,
      config,
      sourceUrl,
      installedAt,
      updatedAt: now,
    };
    this.registryCache.set(input.pluginId, row);
    return row;
  }

  /**
   * Persist only the GitHub source URL for an existing registry row (metadata write: keeps
   * `enabled`/`scope`/`config`/`installedAt`/`updated_at` unchanged). No-op when the row is absent.
   */
  setRegistrySourceUrl(pluginId: string, sourceUrl: string): void {
    const existing = this.registryCache.get(pluginId);
    if (!existing) return;
    cachedPrepare(this.db, 'UPDATE kernel_plugin_registry SET source_url = ? WHERE plugin_id = ?').run(sourceUrl, pluginId);
    this.registryCache.set(pluginId, { ...existing, sourceUrl });
  }

  deletePluginData(pluginId: string): void {
    cachedPrepare(this.db, 'DELETE FROM kernel_plugin_registry WHERE plugin_id = ?').run(pluginId);
    this.registryCache.delete(pluginId);
    cachedPrepare(this.db, 'DELETE FROM kernel_plugin_bot_config WHERE plugin_id = ?').run(pluginId);
  }

  /**
   * Delete only the `kernel_plugin_registry` row for `pluginId` (and its write-through cache entry).
   * Unlike `deletePluginData`, never touches `kernel_plugin_bot_config` or any other data.
   * Idempotent when the row does not exist.
   */
  deleteRegistry(pluginId: string): void {
    cachedPrepare(this.db, 'DELETE FROM kernel_plugin_registry WHERE plugin_id = ?').run(pluginId);
    this.registryCache.delete(pluginId);
  }

  /**
   * Restore (upsert) a single `kernel_plugin_registry` row from a prior `getRegistry()` snapshot,
   * preserving `enabled`, `scope`, `config`, `installedAt`, and `updatedAt` exactly (using the same
   * serialization as `upsertRegistry`). Never touches `kernel_plugin_bot_config`.
   *
   * `prev` must be a non-null snapshot row (`getRegistry()` returns `undefined` when absent).
   * Callers must branch on presence: pass a non-null snapshot here, or call `deleteRegistry(id)`
   * when there was no prior registry row. Throws when `prev` is null/undefined, malformed, or its
   * `installedAt`/`updatedAt` timestamps are not finite numbers.
   */
  restoreRegistry(prev: KernelPluginRegistryRow): void {
    if (!prev || typeof prev !== 'object' || typeof prev.pluginId !== 'string' || prev.pluginId.length === 0) {
      throw new Error('restoreRegistry requires a non-null registry snapshot row');
    }
    const installedAt = prev.installedAt;
    const updatedAt = prev.updatedAt;
    if (
      typeof installedAt !== 'number' || !Number.isFinite(installedAt)
      || typeof updatedAt !== 'number' || !Number.isFinite(updatedAt)
    ) {
      throw new Error('restoreRegistry requires finite installedAt/updatedAt timestamps');
    }
    const scope = normalizeExtensionScope(prev.scope);
    const config = prev.config ?? {};
    const sourceUrl = typeof prev.sourceUrl === 'string' ? prev.sourceUrl : '';

    cachedPrepare(
      this.db,
      `INSERT INTO kernel_plugin_registry (plugin_id, enabled, scope_json, config_json, source_url, installed_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(plugin_id) DO UPDATE SET
         enabled = excluded.enabled,
         scope_json = excluded.scope_json,
         config_json = excluded.config_json,
         source_url = excluded.source_url,
         installed_at = excluded.installed_at,
         updated_at = excluded.updated_at`,
    ).run(prev.pluginId, prev.enabled ? 1 : 0, JSON.stringify(scope), JSON.stringify(config), sourceUrl, installedAt, updatedAt);

    const row: KernelPluginRegistryRow = {
      pluginId: prev.pluginId,
      enabled: prev.enabled,
      scope,
      config,
      sourceUrl,
      installedAt,
      updatedAt,
    };
    this.registryCache.set(prev.pluginId, row);
  }

  getBotConfig(pluginId: string, botId: string): Record<string, unknown> | undefined {
    const row = cachedPrepare(
      this.db,
      'SELECT config_json FROM kernel_plugin_bot_config WHERE plugin_id = ? AND bot_id = ?',
    ).get(pluginId, botId) as { config_json: string } | undefined;
    if (!row) return undefined;
    const parsed = safeParseJson<unknown>(row.config_json, undefined);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  }

  listBotConfigs(pluginId: string): Record<string, Record<string, unknown>> {
    const rows = cachedPrepare(
      this.db,
      'SELECT bot_id, config_json FROM kernel_plugin_bot_config WHERE plugin_id = ? ORDER BY bot_id ASC',
    ).all(pluginId) as Array<{ bot_id: string; config_json: string }>;
    const out: Record<string, Record<string, unknown>> = {};
    for (const row of rows) {
      const parsed = safeParseJson<unknown>(row.config_json, undefined);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        out[row.bot_id] = parsed as Record<string, unknown>;
      }
    }
    return out;
  }

  setBotConfig(pluginId: string, botId: string, config: Record<string, unknown>, now = Date.now()): void {
    cachedPrepare(
      this.db,
      `INSERT INTO kernel_plugin_bot_config (plugin_id, bot_id, config_json, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(plugin_id, bot_id) DO UPDATE SET
         config_json = excluded.config_json,
         updated_at = excluded.updated_at`,
    ).run(pluginId, botId, JSON.stringify(config), now);
  }

  deleteBotConfig(pluginId: string, botId: string): void {
    cachedPrepare(
      this.db,
      'DELETE FROM kernel_plugin_bot_config WHERE plugin_id = ? AND bot_id = ?',
    ).run(pluginId, botId);
  }

  purgeBotConfigs(botId: string): void {
    cachedPrepare(this.db, 'DELETE FROM kernel_plugin_bot_config WHERE bot_id = ?').run(botId);
  }

  private mapRegistryRow(row: {
    plugin_id: string;
    enabled: number;
    scope_json: string;
    config_json: string;
    source_url: string;
    installed_at: number;
    updated_at: number;
  }): KernelPluginRegistryRow {
    return {
      pluginId: row.plugin_id,
      enabled: row.enabled === 1,
      scope: normalizeExtensionScope(safeParseJson(row.scope_json, defaultExtensionScope())),
      config: safeParseJson<Record<string, unknown>>(row.config_json, {}),
      sourceUrl: typeof row.source_url === 'string' ? row.source_url : '',
      installedAt: row.installed_at,
      updatedAt: row.updated_at,
    };
  }
}
