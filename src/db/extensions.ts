import type { DatabaseSync } from 'node:sqlite';
import type {
  EntryTelemetry,
  ExtCardStatus,
  ExtCardView,
  ExtensionScope,
  ExtensionSourceInfo,
  UiBlock,
} from '../contracts/extensions.js';
import { defaultExtensionScope, normalizeExtensionScope } from '../domain/extensions-manifest.js';
import { cachedPrepare, openDb } from '../util/db.js';

export const EXT_REMINDER_MAX_PER_EXT = 500;
export const EXT_REMINDER_MAX_TOTAL = 1500;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * 扩展数据的保留期（#446 m8）：`ext_cards` / `entry_telemetry` 以前只增不减，一张卡一轮交互、一条指标一次回复，
 * 谁也不会回来删。已结束的卡片与指标各留 30 天——比 Bot 目录回收站的 7 天长，是因为它们只是渲染用的旁注。
 */
export const EXT_CLOSED_CARD_RETENTION_DAYS = 30;
export const EXT_TELEMETRY_RETENTION_DAYS = 30;

/**
 * 单个扩展 `ext_state` 的体积上限（#446 m8）。状态是扩展自己的 KV，不是它的数据库：2 MiB 够存游标、快照与
 * 面板数据，还不至于让某个扩展把 `extensions.db` 变成自己的存储层。
 */
export const EXT_STATE_MAX_BYTES_PER_EXT = 2 * 1024 * 1024;

/** 扩展状态写入会超过 `EXT_STATE_MAX_BYTES_PER_EXT`；调用方据此回 413 并告诉扩展作者去清。 */
export class ExtensionStateQuotaError extends Error {}

export interface ExtRegistryRow {
  extId: string;
  enabled: boolean;
  scope: ExtensionScope;
  source: ExtensionSourceInfo;
  config: Record<string, unknown>;
  installedAt: number;
  updatedAt: number;
}

export interface UpsertExtCardInput {
  cardId: string;
  extId: string;
  conversationId: string;
  title?: string;
  status?: ExtCardStatus;
  blocks: UiBlock[];
  closeOnUserMessage?: boolean;
  closedReason?: string;
  resolvedText?: string;
  payload?: Record<string, unknown>;
}

export interface PersistedEntryTelemetry {
  entryId: string;
  conversationId: string;
  ttftMs?: number;
  tokensPerSecond?: number;
  durationMs?: number;
  toolCallCount?: number;
  createdAt: number;
}

function safeParseJson<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

/**
 * Dedicated SQLite store for Feature Extensions (`${PATHS.data}/extensions.db`).
 *
 * Opened exclusively through `openDb()` (WAL + `busy_timeout` + `foreign_keys`).
 * Maintains write-through in-memory caches for `ext_registry` and `ext_reminders`
 * so `beforeRequest` hooks pay zero SQLite IO on the hot generation path.
 */
export class ExtensionsDb {
  readonly db: DatabaseSync;
  private readonly reminderCache = new Map<string, Map<string, string>>();
  private readonly registryCache = new Map<string, ExtRegistryRow>();

  constructor(readonly file: string) {
    this.db = openDb(file);
    this.initSchema();
    this.hydrateRegistryCache();
    this.hydrateReminderCache();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS ext_registry (
        ext_id TEXT PRIMARY KEY,
        enabled INTEGER NOT NULL DEFAULT 1,
        scope_json TEXT NOT NULL,
        source_json TEXT NOT NULL,
        config_json TEXT NOT NULL DEFAULT '{}',
        installed_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS ext_state (
        ext_id TEXT NOT NULL,
        scope_type TEXT NOT NULL,
        scope_id TEXT NOT NULL,
        key TEXT NOT NULL,
        value_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (ext_id, scope_type, scope_id, key)
      );
      CREATE INDEX IF NOT EXISTS idx_ext_state_scope ON ext_state (scope_type, scope_id);

      CREATE TABLE IF NOT EXISTS ext_cards (
        card_id TEXT PRIMARY KEY,
        ext_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        status TEXT NOT NULL,
        title TEXT,
        close_on_user_message INTEGER NOT NULL DEFAULT 0,
        closed_reason TEXT,
        resolved_text TEXT,
        schema_json TEXT NOT NULL,
        payload_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_ext_cards_conv_status ON ext_cards (conversation_id, status);

      CREATE TABLE IF NOT EXISTS ext_reminders (
        ext_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        text TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (ext_id, conversation_id)
      );
      CREATE INDEX IF NOT EXISTS idx_ext_reminders_conv ON ext_reminders (conversation_id);

      CREATE TABLE IF NOT EXISTS entry_telemetry (
        entry_id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        ttft_ms REAL,
        tokens_per_second REAL,
        duration_ms REAL,
        thinking_duration_ms REAL,
        tool_call_count INTEGER,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_entry_telemetry_conv ON entry_telemetry (conversation_id);
    `);
    // Idempotent column migration for existing `extensions.db` files created before `duration_ms` / `thinking_duration_ms`.
    const telemetryCols = this.db.prepare('PRAGMA table_info(entry_telemetry)').all() as Array<{ name: string }>;
    if (!telemetryCols.some((col) => col.name === 'duration_ms')) {
      this.db.exec('ALTER TABLE entry_telemetry ADD COLUMN duration_ms REAL');
    }
    if (!telemetryCols.some((col) => col.name === 'thinking_duration_ms')) {
      this.db.exec('ALTER TABLE entry_telemetry ADD COLUMN thinking_duration_ms REAL');
    }
  }

  private hydrateRegistryCache(): void {
    const rows = this.db
      .prepare(
        'SELECT ext_id, enabled, scope_json, source_json, config_json, installed_at, updated_at FROM ext_registry ORDER BY installed_at ASC, ext_id ASC',
      )
      .all() as Array<{
      ext_id: string;
      enabled: number;
      scope_json: string;
      source_json: string;
      config_json: string;
      installed_at: number;
      updated_at: number;
    }>;
    this.registryCache.clear();
    for (const row of rows) {
      const mapped = this.mapRegistryRow(row);
      this.registryCache.set(mapped.extId, mapped);
    }
  }

  private hydrateReminderCache(): void {
    const rows = this.db
      .prepare('SELECT ext_id, conversation_id, text FROM ext_reminders ORDER BY updated_at ASC')
      .all() as Array<{ ext_id: string; conversation_id: string; text: string }>;
    this.reminderCache.clear();
    for (const row of rows) {
      let byExt = this.reminderCache.get(row.conversation_id);
      if (!byExt) {
        byExt = new Map();
        this.reminderCache.set(row.conversation_id, byExt);
      }
      byExt.set(row.ext_id, row.text);
    }
  }

  close(): void {
    this.db.close();
  }

  // ── Registry ─────────────────────────────────────────────────────────────

  /** Zero-IO read from the write-through cache (used on `beforeRequest` hot path). */
  getRegistry(extId: string): ExtRegistryRow | undefined {
    return this.registryCache.get(extId);
  }

  listRegistry(): ExtRegistryRow[] {
    return [...this.registryCache.values()].sort(
      (a, b) => a.installedAt - b.installedAt || a.extId.localeCompare(b.extId),
    );
  }

  upsertRegistry(input: {
    extId: string;
    enabled?: boolean;
    scope?: ExtensionScope;
    source?: ExtensionSourceInfo;
    config?: Record<string, unknown>;
    now?: number;
  }): ExtRegistryRow {
    const now = input.now ?? Date.now();
    const existing = this.getRegistry(input.extId);
    const enabled = input.enabled ?? existing?.enabled ?? true;
    const scope = normalizeExtensionScope(input.scope ?? existing?.scope ?? defaultExtensionScope());
    const source: ExtensionSourceInfo = input.source ?? existing?.source ?? { kind: 'local' };
    const config = input.config ?? existing?.config ?? {};
    const installedAt = existing?.installedAt ?? now;

    cachedPrepare(
      this.db,
        `INSERT INTO ext_registry (ext_id, enabled, scope_json, source_json, config_json, installed_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(ext_id) DO UPDATE SET
           enabled = excluded.enabled,
           scope_json = excluded.scope_json,
           source_json = excluded.source_json,
           config_json = excluded.config_json,
           updated_at = excluded.updated_at`,
      )
      .run(
        input.extId,
        enabled ? 1 : 0,
        JSON.stringify(scope),
        JSON.stringify(source),
        JSON.stringify(config),
        installedAt,
        now,
      );

    const row: ExtRegistryRow = {
      extId: input.extId,
      enabled,
      scope,
      source,
      config,
      installedAt,
      updatedAt: now,
    };
    this.registryCache.set(input.extId, row);
    return row;
  }

  deleteExtensionData(extId: string): void {
    cachedPrepare(this.db, 'DELETE FROM ext_registry WHERE ext_id = ?').run(extId);
    this.registryCache.delete(extId);
    cachedPrepare(this.db, 'DELETE FROM ext_state WHERE ext_id = ?').run(extId);
    cachedPrepare(this.db, 'DELETE FROM ext_reminders WHERE ext_id = ?').run(extId);
    for (const [convId, byExt] of this.reminderCache) {
      byExt.delete(extId);
      if (byExt.size === 0) this.reminderCache.delete(convId);
    }
  }

  private mapRegistryRow(row: {
    ext_id: string;
    enabled: number;
    scope_json: string;
    source_json: string;
    config_json: string;
    installed_at: number;
    updated_at: number;
  }): ExtRegistryRow {
    return {
      extId: row.ext_id,
      enabled: row.enabled === 1,
      scope: normalizeExtensionScope(safeParseJson(row.scope_json, defaultExtensionScope())),
      source: safeParseJson<ExtensionSourceInfo>(row.source_json, { kind: 'local' }),
      config: safeParseJson<Record<string, unknown>>(row.config_json, {}),
      installedAt: row.installed_at,
      updatedAt: row.updated_at,
    };
  }

  // ── Controlled State ─────────────────────────────────────────────────────

  getState(
    extId: string,
    scopeType: 'global' | 'bot' | 'conversation',
    scopeId: string,
    key: string,
  ): { value: unknown; updatedAt: number } | undefined {
    const row = cachedPrepare(
      this.db,
        'SELECT value_json, updated_at FROM ext_state WHERE ext_id = ? AND scope_type = ? AND scope_id = ? AND key = ?',
      )
      .get(extId, scopeType, scopeId, key) as { value_json: string; updated_at: number } | undefined;
    if (!row) return undefined;
    return { value: safeParseJson<unknown>(row.value_json, null), updatedAt: row.updated_at };
  }

  listState(
    extId: string,
    scopeType: 'global' | 'bot' | 'conversation',
    scopeId: string,
  ): Record<string, { value: unknown; updatedAt: number }> {
    const rows = cachedPrepare(
      this.db,
        'SELECT key, value_json, updated_at FROM ext_state WHERE ext_id = ? AND scope_type = ? AND scope_id = ?',
      )
      .all(extId, scopeType, scopeId) as Array<{ key: string; value_json: string; updated_at: number }>;
    const out: Record<string, { value: unknown; updatedAt: number }> = {};
    for (const row of rows) {
      out[row.key] = { value: safeParseJson<unknown>(row.value_json, null), updatedAt: row.updated_at };
    }
    return out;
  }

  setState(
    extId: string,
    scopeType: 'global' | 'bot' | 'conversation',
    scopeId: string,
    key: string,
    value: unknown,
    now = Date.now(),
  ): number {
    if (value === undefined || value === null) {
      cachedPrepare(this.db, 'DELETE FROM ext_state WHERE ext_id = ? AND scope_type = ? AND scope_id = ? AND key = ?')
        .run(extId, scopeType, scopeId, key);
      return now;
    }
    const payload = JSON.stringify(value);
    this.assertStateBudget(extId, scopeType, scopeId, key, Buffer.byteLength(payload, 'utf8'));
    cachedPrepare(
      this.db,
        `INSERT INTO ext_state (ext_id, scope_type, scope_id, key, value_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(ext_id, scope_type, scope_id, key) DO UPDATE SET
           value_json = excluded.value_json,
           updated_at = excluded.updated_at`,
      )
      .run(extId, scopeType, scopeId, key, payload, now);
    return now;
  }

  /**
   * 写入前算一遍这个扩展的 `ext_state` 总量（#446 m8）：覆盖写按差值算，别因为「同一个 key 反复写」把限额也反复收。
   * 走 SQL 的字节数（`CAST AS BLOB`）而不是 `length()`——后者对 TEXT 数的是字符。
   */
  private assertStateBudget(
    extId: string,
    scopeType: 'global' | 'bot' | 'conversation',
    scopeId: string,
    key: string,
    incomingBytes: number,
  ): void {
    const total = cachedPrepare(this.db, "SELECT COALESCE(SUM(LENGTH(CAST(value_json AS BLOB))), 0) AS bytes FROM ext_state WHERE ext_id = ?")
      .get(extId) as { bytes: number } | undefined;
    const previous = cachedPrepare(
      this.db,
        `SELECT LENGTH(CAST(value_json AS BLOB)) AS bytes FROM ext_state
         WHERE ext_id = ? AND scope_type = ? AND scope_id = ? AND key = ?`,
      )
      .get(extId, scopeType, scopeId, key) as { bytes: number } | undefined;
    const nextBytes = Number(total?.bytes ?? 0) - Number(previous?.bytes ?? 0) + incomingBytes;
    if (nextBytes > EXT_STATE_MAX_BYTES_PER_EXT) {
      throw new ExtensionStateQuotaError(
        `扩展状态超过单扩展上限：写入后约 ${nextBytes} 字节，上限 ${EXT_STATE_MAX_BYTES_PER_EXT} 字节。` +
          '请自行清理不再需要的 key（写 null 即删除）。',
      );
    }
  }

  /**
   * 每日维护 pass 里的一次保留扫描（#446 m8）：删掉结束超过保留期的卡片与指标。
   * 已 `active` 的卡片与保留期内的行一律不动——它们是界面正在用的内容，不是垃圾。
   */
  pruneRetention(
    options: { now?: number; cardRetentionDays?: number; telemetryRetentionDays?: number } = {},
  ): { cards: number; telemetry: number } {
    const now = options.now ?? Date.now();
    const cardCutoff = now - (options.cardRetentionDays ?? EXT_CLOSED_CARD_RETENTION_DAYS) * DAY_MS;
    const telemetryCutoff = now - (options.telemetryRetentionDays ?? EXT_TELEMETRY_RETENTION_DAYS) * DAY_MS;
    const cards = cachedPrepare(this.db, "DELETE FROM ext_cards WHERE status IN ('closed', 'expired') AND updated_at < ?")
      .run(cardCutoff);
    const telemetry = cachedPrepare(this.db, 'DELETE FROM entry_telemetry WHERE created_at < ?').run(telemetryCutoff);
    return { cards: Number(cards.changes), telemetry: Number(telemetry.changes) };
  }

  // ── Cards ────────────────────────────────────────────────────────────────

  upsertCard(input: UpsertExtCardInput, now = Date.now()): ExtCardView {
    const existing = this.getCard(input.cardId);
    const status: ExtCardStatus = input.status ?? existing?.status ?? 'active';
    const createdAt = existing ? undefined : now;
    const closeOnUserMessage = input.closeOnUserMessage ?? existing?.closeOnUserMessage ?? false;
    const payloadJson = JSON.stringify(input.payload ?? {});

    if (existing) {
      cachedPrepare(
      this.db,
          `UPDATE ext_cards
           SET status = ?, title = ?, close_on_user_message = ?, closed_reason = ?, resolved_text = ?,
               schema_json = ?, payload_json = ?, updated_at = ?
           WHERE card_id = ?`,
        )
        .run(
          status,
          input.title ?? existing.title ?? null,
          closeOnUserMessage ? 1 : 0,
          input.closedReason ?? existing.closedReason ?? null,
          input.resolvedText ?? existing.resolvedText ?? null,
          JSON.stringify(input.blocks),
          payloadJson,
          now,
          input.cardId,
        );
    } else {
      cachedPrepare(
      this.db,
          `INSERT INTO ext_cards (
             card_id, ext_id, conversation_id, status, title, close_on_user_message,
             closed_reason, resolved_text, schema_json, payload_json, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.cardId,
          input.extId,
          input.conversationId,
          status,
          input.title ?? null,
          closeOnUserMessage ? 1 : 0,
          input.closedReason ?? null,
          input.resolvedText ?? null,
          JSON.stringify(input.blocks),
          payloadJson,
          createdAt ?? now,
          now,
        );
    }

    return this.getCard(input.cardId)!;
  }

  updateCard(
    cardId: string,
    patch: {
      status?: ExtCardStatus;
      title?: string;
      blocks?: UiBlock[];
      closedReason?: string;
      resolvedText?: string;
    },
    now = Date.now(),
  ): ExtCardView | undefined {
    const existing = this.getCard(cardId);
    if (!existing) return undefined;
    cachedPrepare(
      this.db,
        `UPDATE ext_cards
         SET status = ?, title = ?, closed_reason = ?, resolved_text = ?, schema_json = ?, updated_at = ?
         WHERE card_id = ?`,
      )
      .run(
        patch.status ?? existing.status,
        patch.title !== undefined ? patch.title : (existing.title ?? null),
        patch.closedReason !== undefined ? patch.closedReason : (existing.closedReason ?? null),
        patch.resolvedText !== undefined ? patch.resolvedText : (existing.resolvedText ?? null),
        JSON.stringify(patch.blocks ?? existing.blocks),
        now,
        cardId,
      );
    return this.getCard(cardId);
  }

  deleteCard(cardId: string): void {
    cachedPrepare(this.db, 'DELETE FROM ext_cards WHERE card_id = ?').run(cardId);
  }

  getCard(cardId: string): ExtCardView | undefined {
    const row = cachedPrepare(
      this.db,
        `SELECT card_id, ext_id, conversation_id, status, title, close_on_user_message,
                closed_reason, resolved_text, schema_json, updated_at
         FROM ext_cards WHERE card_id = ?`,
      )
      .get(cardId) as
      | {
          card_id: string;
          ext_id: string;
          conversation_id: string;
          status: string;
          title: string | null;
          close_on_user_message: number;
          closed_reason: string | null;
          resolved_text: string | null;
          schema_json: string;
          updated_at: number;
        }
      | undefined;
    return row ? this.mapCardRow(row) : undefined;
  }

  listCardsForConversation(conversationId: string, onlyActive = false): ExtCardView[] {
    const sql = onlyActive
      ? `SELECT card_id, ext_id, conversation_id, status, title, close_on_user_message,
                closed_reason, resolved_text, schema_json, updated_at
         FROM ext_cards WHERE conversation_id = ? AND status = 'active' ORDER BY updated_at ASC`
      : `SELECT card_id, ext_id, conversation_id, status, title, close_on_user_message,
                closed_reason, resolved_text, schema_json, updated_at
         FROM ext_cards WHERE conversation_id = ? ORDER BY updated_at ASC`;
    const rows = cachedPrepare(this.db, sql).all(conversationId) as Array<{
      card_id: string;
      ext_id: string;
      conversation_id: string;
      status: string;
      title: string | null;
      close_on_user_message: number;
      closed_reason: string | null;
      resolved_text: string | null;
      schema_json: string;
      updated_at: number;
    }>;
    return rows.map((row) => this.mapCardRow(row));
  }

  /**
   * Bounded card replay for SSE delta reconnects: returns all `active` cards plus up to `terminalLimit`
   * most recently updated terminal cards, ordered oldest-to-newest by `updated_at`.
   */
  listRecentCardsForConversation(conversationId: string, options: { terminalLimit?: number } = {}): ExtCardView[] {
    const limit = Math.max(0, options.terminalLimit ?? 50);
    const active = this.listCardsForConversation(conversationId, true);
    if (limit === 0) return active;
    const terminalRows = cachedPrepare(
      this.db,
        `SELECT card_id, ext_id, conversation_id, status, title, close_on_user_message,
                closed_reason, resolved_text, schema_json, updated_at
         FROM ext_cards
         WHERE conversation_id = ? AND status != 'active'
         ORDER BY updated_at DESC
         LIMIT ?`,
      )
      .all(conversationId, limit) as Array<{
      card_id: string;
      ext_id: string;
      conversation_id: string;
      status: string;
      title: string | null;
      close_on_user_message: number;
      closed_reason: string | null;
      resolved_text: string | null;
      schema_json: string;
      updated_at: number;
    }>;
    const merged = [...active, ...terminalRows.map((row) => this.mapCardRow(row))];
    merged.sort((a, b) => a.updatedAt - b.updatedAt || a.cardId.localeCompare(b.cardId));
    return merged;
  }

  closeCardsOnUserMessage(conversationId: string, now = Date.now()): ExtCardView[] {
    const targets = cachedPrepare(
      this.db,
        `SELECT card_id FROM ext_cards
         WHERE conversation_id = ? AND status = 'active' AND close_on_user_message = 1`,
      )
      .all(conversationId) as Array<{ card_id: string }>;
    if (targets.length === 0) return [];
    const updated: ExtCardView[] = [];
    for (const { card_id } of targets) {
      const card = this.updateCard(card_id, { status: 'closed', closedReason: 'answered_by_text' }, now);
      if (card) updated.push(card);
    }
    return updated;
  }

  closeActiveCardsForConversation(conversationId: string, closedReason: string, now = Date.now()): ExtCardView[] {
    const targets = cachedPrepare(this.db, `SELECT card_id FROM ext_cards WHERE conversation_id = ? AND status = 'active'`)
      .all(conversationId) as Array<{ card_id: string }>;
    if (targets.length === 0) return [];
    const updated: ExtCardView[] = [];
    for (const { card_id } of targets) {
      const card = this.updateCard(card_id, { status: 'closed', closedReason }, now);
      if (card) updated.push(card);
    }
    return updated;
  }

  closeActiveCardsForExtension(extId: string, closedReason: string, now = Date.now()): ExtCardView[] {
    const targets = cachedPrepare(this.db, `SELECT card_id FROM ext_cards WHERE ext_id = ? AND status = 'active'`)
      .all(extId) as Array<{ card_id: string }>;
    if (targets.length === 0) return [];
    const updated: ExtCardView[] = [];
    for (const { card_id } of targets) {
      const card = this.updateCard(card_id, { status: 'closed', closedReason }, now);
      if (card) updated.push(card);
    }
    return updated;
  }

  private mapCardRow(row: {
    card_id: string;
    ext_id: string;
    conversation_id: string;
    status: string;
    title: string | null;
    close_on_user_message: number;
    closed_reason: string | null;
    resolved_text: string | null;
    schema_json: string;
    updated_at: number;
  }): ExtCardView {
    return {
      cardId: row.card_id,
      extId: row.ext_id,
      conversationId: row.conversation_id,
      ...(row.title ? { title: row.title } : {}),
      status: (row.status as ExtCardStatus) || 'active',
      blocks: safeParseJson<UiBlock[]>(row.schema_json, []),
      ...(row.close_on_user_message === 1 ? { closeOnUserMessage: true } : {}),
      ...(row.closed_reason ? { closedReason: row.closed_reason } : {}),
      ...(row.resolved_text ? { resolvedText: row.resolved_text } : {}),
      updatedAt: row.updated_at,
    };
  }

  // ── Tail Reminders (Write-through Cache) ─────────────────────────────────

  setReminder(extId: string, conversationId: string, text: string | null, now = Date.now()): void {
    const normalized = text === null ? '' : text.trim().slice(0, EXT_REMINDER_MAX_PER_EXT);
    if (!normalized) {
      cachedPrepare(this.db, 'DELETE FROM ext_reminders WHERE ext_id = ? AND conversation_id = ?').run(extId, conversationId);
      const byExt = this.reminderCache.get(conversationId);
      if (byExt) {
        byExt.delete(extId);
        if (byExt.size === 0) this.reminderCache.delete(conversationId);
      }
      return;
    }
    cachedPrepare(
      this.db,
        `INSERT INTO ext_reminders (ext_id, conversation_id, text, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(ext_id, conversation_id) DO UPDATE SET
           text = excluded.text,
           updated_at = excluded.updated_at`,
      )
      .run(extId, conversationId, normalized, now);

    let byExt = this.reminderCache.get(conversationId);
    if (!byExt) {
      byExt = new Map();
      this.reminderCache.set(conversationId, byExt);
    }
    byExt.set(extId, normalized);
  }

  /** Zero-IO read from the write-through cache for `beforeRequest` hooks. */
  getCachedReminders(conversationId: string): ReadonlyMap<string, string> | undefined {
    return this.reminderCache.get(conversationId);
  }

  clearConversationData(conversationId: string): void {
    cachedPrepare(this.db, 'DELETE FROM ext_reminders WHERE conversation_id = ?').run(conversationId);
    this.reminderCache.delete(conversationId);
    cachedPrepare(this.db, "DELETE FROM ext_state WHERE scope_type = 'conversation' AND scope_id = ?")
      .run(conversationId);
  }

  /**
   * Cascade cleanup when a Bot (and/or its purged conversations) are permanently deleted:
   * removes conversation-scoped state, reminders, cards, telemetry, and optionally bot-scoped state.
   */
  purgeBotData(botId: string, conversationIds: readonly string[], options: { purgeBotScope?: boolean } = {}): void {
    for (const conversationId of conversationIds) {
      this.clearConversationData(conversationId);
      cachedPrepare(this.db, 'DELETE FROM ext_cards WHERE conversation_id = ?').run(conversationId);
      cachedPrepare(this.db, 'DELETE FROM entry_telemetry WHERE conversation_id = ?').run(conversationId);
    }
    if (options.purgeBotScope !== false && botId) {
      cachedPrepare(this.db, "DELETE FROM ext_state WHERE scope_type = 'bot' AND scope_id = ?").run(botId);
    }
  }

  // ── Entry Telemetry ──────────────────────────────────────────────────────

  recordEntryTelemetry(input: {
    entryId: string;
    conversationId: string;
    ttftMs?: number;
    tokensPerSecond?: number;
    durationMs?: number;
    thinkingDurationMs?: number;
    toolCallCount?: number;
    now?: number;
  }): void {
    const now = input.now ?? Date.now();
    cachedPrepare(
      this.db,
        `INSERT INTO entry_telemetry (entry_id, conversation_id, ttft_ms, tokens_per_second, duration_ms, thinking_duration_ms, tool_call_count, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(entry_id) DO UPDATE SET
           ttft_ms = COALESCE(excluded.ttft_ms, entry_telemetry.ttft_ms),
           tokens_per_second = COALESCE(excluded.tokens_per_second, entry_telemetry.tokens_per_second),
           duration_ms = COALESCE(excluded.duration_ms, entry_telemetry.duration_ms),
           thinking_duration_ms = COALESCE(excluded.thinking_duration_ms, entry_telemetry.thinking_duration_ms),
           tool_call_count = COALESCE(excluded.tool_call_count, entry_telemetry.tool_call_count)`,
      )
      .run(
        input.entryId,
        input.conversationId,
        typeof input.ttftMs === 'number' && Number.isFinite(input.ttftMs) ? input.ttftMs : null,
        typeof input.tokensPerSecond === 'number' && Number.isFinite(input.tokensPerSecond) ? input.tokensPerSecond : null,
        typeof input.durationMs === 'number' && Number.isFinite(input.durationMs) ? input.durationMs : null,
        typeof input.thinkingDurationMs === 'number' && Number.isFinite(input.thinkingDurationMs)
          ? input.thinkingDurationMs
          : null,
        typeof input.toolCallCount === 'number' && Number.isFinite(input.toolCallCount) ? input.toolCallCount : null,
        now,
      );
  }

  getEntryTelemetry(
    entryId: string,
  ): Pick<EntryTelemetry, 'ttftMs' | 'tokensPerSecond' | 'durationMs' | 'thinkingDurationMs' | 'toolCallCount'> | undefined {
    const row = cachedPrepare(
      this.db,
        'SELECT ttft_ms, tokens_per_second, duration_ms, thinking_duration_ms, tool_call_count FROM entry_telemetry WHERE entry_id = ?',
      )
      .get(entryId) as
      | {
          ttft_ms: number | null;
          tokens_per_second: number | null;
          duration_ms: number | null;
          thinking_duration_ms: number | null;
          tool_call_count: number | null;
        }
      | undefined;
    if (!row) return undefined;
    const out: Pick<
      EntryTelemetry,
      'ttftMs' | 'tokensPerSecond' | 'durationMs' | 'thinkingDurationMs' | 'toolCallCount'
    > = {};
    if (typeof row.ttft_ms === 'number') out.ttftMs = row.ttft_ms;
    if (typeof row.tokens_per_second === 'number') out.tokensPerSecond = row.tokens_per_second;
    if (typeof row.duration_ms === 'number') out.durationMs = row.duration_ms;
    if (typeof row.thinking_duration_ms === 'number') out.thinkingDurationMs = row.thinking_duration_ms;
    if (typeof row.tool_call_count === 'number') out.toolCallCount = row.tool_call_count;
    return out;
  }
}
