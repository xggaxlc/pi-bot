import { createHash, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import type { ScopedPluginSecrets } from 'pi-bot/kernel';
import { webhookSecretKey } from './db.js';
import { summarizeWebhookEvent } from './prompt.js';
import type { WebhookLogger } from './service.js';

const MIGRATED_KEY = 'migrated_legacy_v1';
const STATE_DONE = '1';
const STATE_SECRETS_PENDING = 'secrets_pending';

// Matches src/kernel/secrets-vault.ts PLUGIN_SECRET_KEY_RE and forbidden keys.
const PLUGIN_SECRET_KEY_RE = /^[A-Za-z][A-Za-z0-9_.-]{1,63}$/;
const FORBIDDEN_SECRET_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'toString',
  'valueOf',
  'hasOwnProperty',
]);

export interface LegacyWebhooksMigrationOptions {
  webhooksDb: DatabaseSync;
  legacyBotDb?: DatabaseSync;
  secrets: ScopedPluginSecrets;
  legacySecretsFile?: string;
  log?: WebhookLogger;
}

export interface LegacyWebhooksMigrationResult {
  skipped: boolean;
  migratedEndpoints: number;
  migratedPendingEvents: number;
  migratedSecrets: number;
  warnings: number;
  /**
   * Transient failure (SQLite busy, unreadable file, secret store I/O error) kept the completion
   * marker unfinished so the next plugin initialization retries cleanly.
   */
  retryPending?: boolean;
}

interface EndpointSecretRow {
  id: string;
  name: string;
  secretHash: string;
}

const noopLogger: WebhookLogger = {
  info() {},
  warn() {},
};

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function safeHexEqual(leftHex: string, rightHex: string): boolean {
  const a = Buffer.from(leftHex.toLowerCase(), 'utf8');
  const b = Buffer.from(rightHex.toLowerCase(), 'utf8');
  return a.length === b.length && a.length > 0 && timingSafeEqual(a, b);
}

function isSafeSecretKey(key: string): boolean {
  return PLUGIN_SECRET_KEY_RE.test(key) && !FORBIDDEN_SECRET_KEYS.has(key);
}

function tableExists(db: DatabaseSync, table: string): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table) as { name?: unknown } | undefined;
  return row?.name === table;
}

function tableColumns(db: DatabaseSync, table: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: unknown }>;
  return new Set(rows.map((row) => String(row.name ?? '')).filter(Boolean));
}

function readMetaState(webhooksDb: DatabaseSync): string | undefined {
  const row = webhooksDb
    .prepare('SELECT value FROM webhook_meta WHERE key = ?')
    .get(MIGRATED_KEY) as { value?: unknown } | undefined;
  return typeof row?.value === 'string' ? row.value : undefined;
}

function writeMetaState(webhooksDb: DatabaseSync, value: string): void {
  webhooksDb
    .prepare('INSERT OR REPLACE INTO webhook_meta (key, value) VALUES (?, ?)')
    .run(MIGRATED_KEY, value);
}

function countTableRows(db: DatabaseSync, table: string): number {
  const row = db.prepare(`SELECT count(*) AS n FROM "${table}"`).get() as { n?: unknown } | undefined;
  return Number(row?.n ?? 0);
}

function parseObjectJson(raw: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function errorCodeOf(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

function isPermanentSecretWriteError(error: unknown): boolean {
  if (errorCodeOf(error)) return false;
  const msg = error instanceof Error ? error.message : '';
  return /exceeds|Invalid plugin secret key|non-empty/i.test(msg);
}

function buildSelectExpr(columns: Set<string>, col: string, fallbackSql: string): string {
  return columns.has(col) ? `"${col}"` : `${fallbackSql} AS "${col}"`;
}

function migrateSecrets(
  webhooksDb: DatabaseSync,
  secrets: ScopedPluginSecrets,
  legacySecretsFile: string | undefined,
  warn: (message: string) => void,
): { migratedSecrets: number; warnings: number; retryPending: boolean } {
  let migratedSecrets = 0;
  let warnings = 0;
  let retryPending = false;

  const endpoints = (
    webhooksDb
      .prepare('SELECT id, name, secret_hash FROM webhook_endpoints ORDER BY created_at ASC, rowid ASC')
      .all() as Array<Record<string, unknown>>
  ).map((row): EndpointSecretRow => ({
    id: String(row.id ?? ''),
    name: String(row.name ?? ''),
    secretHash: String(row.secret_hash ?? ''),
  }));

  if (endpoints.length === 0) {
    return { migratedSecrets, warnings, retryPending };
  }

  if (!legacySecretsFile) {
    warnings += 1;
    warn('webhooks 旧密钥文件路径未提供，已跳过 HMAC 密钥迁移（令牌鉴权仍可用，如需 HMAC 请在界面轮换密钥）');
    return { migratedSecrets, warnings, retryPending };
  }

  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(legacySecretsFile);
  } catch (error) {
    if (errorCodeOf(error) === 'ENOENT') {
      warnings += 1;
      warn(`未找到旧 webhook-secrets.json，已跳过 ${endpoints.length} 个端点的 HMAC 密钥迁移（令牌鉴权仍可用，如需 HMAC 请在界面轮换密钥）`);
      return { migratedSecrets, warnings, retryPending: false };
    }
    warnings += 1;
    warn(`检查旧 webhook-secrets.json 失败（${errorCodeOf(error) ?? 'error'}），下次启动重试`);
    return { migratedSecrets, warnings, retryPending: true };
  }

  if (stat.isSymbolicLink() || !stat.isFile()) {
    warnings += 1;
    warn('旧 webhook-secrets.json 不是普通文件（或符号链接），已跳过 HMAC 密钥迁移');
    return { migratedSecrets, warnings, retryPending: false };
  }

  let rawText: string;
  try {
    rawText = fs.readFileSync(legacySecretsFile, 'utf8');
  } catch (error) {
    if (errorCodeOf(error) === 'ENOENT') {
      warnings += 1;
      warn(`未找到旧 webhook-secrets.json，已跳过 ${endpoints.length} 个端点的 HMAC 密钥迁移（令牌鉴权仍可用，如需 HMAC 请在界面轮换密钥）`);
      return { migratedSecrets, warnings, retryPending: false };
    }
    warnings += 1;
    warn(`读取旧 webhook-secrets.json 失败（${errorCodeOf(error) ?? 'error'}），下次启动重试`);
    return { migratedSecrets, warnings, retryPending: true };
  }

  if (!rawText.trim()) {
    warnings += 1;
    warn('旧 webhook-secrets.json 为空，已跳过 HMAC 密钥迁移');
    return { migratedSecrets, warnings, retryPending: false };
  }

  const parsedMap = parseObjectJson(rawText);
  if (!parsedMap) {
    warnings += 1;
    warn('旧 webhook-secrets.json 格式无效，已跳过 HMAC 密钥迁移');
    return { migratedSecrets, warnings, retryPending: false };
  }

  for (const ep of endpoints) {
    if (!ep.id) continue;
    const key = webhookSecretKey(ep.id);
    if (!isSafeSecretKey(key)) {
      warnings += 1;
      warn(`旧 Webhook 端点 ${ep.id} 的密钥键名不合法，已跳过 HMAC 密钥迁移`);
      continue;
    }

    let existingSecret: string | undefined;
    try {
      existingSecret = secrets.get(key);
    } catch (error) {
      warnings += 1;
      retryPending = true;
      warn(`读取插件凭据库中的端点 ${ep.id} 密钥失败（${errorCodeOf(error) ?? 'error'}），下次启动重试`);
      continue;
    }
    if (existingSecret !== undefined) continue;

    const candidate = Object.hasOwn(parsedMap, ep.id) ? parsedMap[ep.id] : undefined;
    if (typeof candidate !== 'string' || candidate.length === 0) {
      warnings += 1;
      warn(`旧 webhook-secrets.json 缺少端点 ${ep.id} 的密钥（令牌鉴权仍可用，如需 HMAC 请在界面轮换密钥）`);
      continue;
    }

    if (!ep.secretHash || !safeHexEqual(sha256Hex(candidate), ep.secretHash)) {
      warnings += 1;
      warn(`旧 webhook-secrets.json 中端点 ${ep.id} 的密钥与数据库哈希不一致，已跳过 HMAC 密钥迁移`);
      continue;
    }

    try {
      const label = `Webhook: ${ep.name.trim() || 'Webhook'}`.slice(0, 64);
      secrets.set(key, candidate, label);
      migratedSecrets += 1;
    } catch (error) {
      warnings += 1;
      if (isPermanentSecretWriteError(error)) {
        warn(`旧 Webhook 端点 ${ep.id} 密钥不符合插件凭据库限制，已跳过`);
      } else {
        retryPending = true;
        warn(`写入旧 Webhook 端点 ${ep.id} 密钥到插件凭据库失败（${errorCodeOf(error) ?? 'error'}），下次启动重试`);
      }
    }
  }

  return { migratedSecrets, warnings, retryPending };
}

/**
 * One-time idempotent migration from legacy core `bot.db` webhook tables and `<dataDir>/webhook-secrets.json`
 * into the built-in `webhooks` plugin database (`webhooks.db`) and `ctx.secrets.scoped('webhooks')`.
 *
 * - Runs only when `webhooks.db` has no endpoints yet and legacy `bot.db` has a non-empty `webhook_endpoints` table
 *   (or when resuming secret migration after a transient write failure).
 * - Migrates all legacy endpoints with `events_json = '[]'` (receive all events, matching v0.48.x semantics).
 * - Migrates legacy `pending` webhook events with freshly computed `summary`; skips `processing`, `processed`,
 *   and `failed` rows to avoid duplicating in-flight deliveries or polluting plugin history.
 * - Never modifies or deletes legacy `bot.db` tables or `webhook-secrets.json`.
 * - Never logs plaintext secrets and never throws to abort plugin startup.
 */
export function migrateLegacyWebhooksState(
  options: LegacyWebhooksMigrationOptions,
): LegacyWebhooksMigrationResult {
  const { webhooksDb, legacyBotDb, secrets, legacySecretsFile } = options;
  const log = options.log ?? noopLogger;
  const warn = (message: string) => {
    try {
      log.warn(message);
    } catch {
      // Logging must never break migration.
    }
  };

  let state: string | undefined;
  try {
    state = readMetaState(webhooksDb);
  } catch (error) {
    warn(`读取 webhooks 迁移状态失败（${errorCodeOf(error) ?? 'error'}），下次启动重试`);
    return {
      skipped: false,
      migratedEndpoints: 0,
      migratedPendingEvents: 0,
      migratedSecrets: 0,
      warnings: 1,
      retryPending: true,
    };
  }

  if (state === STATE_DONE) {
    return {
      skipped: true,
      migratedEndpoints: 0,
      migratedPendingEvents: 0,
      migratedSecrets: 0,
      warnings: 0,
    };
  }

  let migratedEndpoints = 0;
  let migratedPendingEvents = 0;
  let warnings = 0;

  if (state !== STATE_SECRETS_PENDING) {
    let existingCount = 0;
    try {
      existingCount = countTableRows(webhooksDb, 'webhook_endpoints');
    } catch (error) {
      warn(`检查插件 webhooks 端点表失败（${errorCodeOf(error) ?? 'error'}），下次启动重试`);
      return {
        skipped: false,
        migratedEndpoints: 0,
        migratedPendingEvents: 0,
        migratedSecrets: 0,
        warnings: 1,
        retryPending: true,
      };
    }

    if (existingCount > 0) {
      try {
        writeMetaState(webhooksDb, STATE_DONE);
      } catch (error) {
        warn(`写入 webhooks 迁移标记失败（${errorCodeOf(error) ?? 'error'}）`);
        warnings += 1;
      }
      return {
        skipped: true,
        migratedEndpoints: 0,
        migratedPendingEvents: 0,
        migratedSecrets: 0,
        warnings,
      };
    }

    if (!legacyBotDb) {
      return {
        skipped: true,
        migratedEndpoints: 0,
        migratedPendingEvents: 0,
        migratedSecrets: 0,
        warnings: 0,
      };
    }

    let legacyEndpointRows: Array<Record<string, unknown>> = [];
    let legacyPendingEventRows: Array<Record<string, unknown>> = [];
    try {
      if (!tableExists(legacyBotDb, 'webhook_endpoints')) {
        writeMetaState(webhooksDb, STATE_DONE);
        return {
          skipped: true,
          migratedEndpoints: 0,
          migratedPendingEvents: 0,
          migratedSecrets: 0,
          warnings: 0,
        };
      }

      const epCols = tableColumns(legacyBotDb, 'webhook_endpoints');
      if (!epCols.has('id') || !epCols.has('bot_id') || !epCols.has('secret_hash')) {
        warn('旧 webhook_endpoints 表缺少必需列（id / bot_id / secret_hash），已跳过迁移');
        writeMetaState(webhooksDb, STATE_DONE);
        return {
          skipped: true,
          migratedEndpoints: 0,
          migratedPendingEvents: 0,
          migratedSecrets: 0,
          warnings: 1,
        };
      }

      legacyEndpointRows = legacyBotDb
        .prepare(
          `SELECT ${[
            '"id"',
            '"bot_id"',
            buildSelectExpr(epCols, 'name', "''"),
            buildSelectExpr(epCols, 'source', "'generic'"),
            '"secret_hash"',
            buildSelectExpr(epCols, 'secret_prefix', "''"),
            buildSelectExpr(epCols, 'enabled', '1'),
            buildSelectExpr(epCols, 'created_at', '0'),
            buildSelectExpr(epCols, 'updated_at', 'NULL'),
            buildSelectExpr(epCols, 'last_event_at', 'NULL'),
          ].join(', ')} FROM "webhook_endpoints" ORDER BY created_at ASC, rowid ASC`,
        )
        .all() as Array<Record<string, unknown>>;

      if (legacyEndpointRows.length === 0) {
        writeMetaState(webhooksDb, STATE_DONE);
        return {
          skipped: true,
          migratedEndpoints: 0,
          migratedPendingEvents: 0,
          migratedSecrets: 0,
          warnings: 0,
        };
      }

      if (tableExists(legacyBotDb, 'webhook_events')) {
        const evCols = tableColumns(legacyBotDb, 'webhook_events');
        if (evCols.has('id') && evCols.has('bot_id') && evCols.has('endpoint_id') && evCols.has('status')) {
          legacyPendingEventRows = legacyBotDb
            .prepare(
              `SELECT ${[
                '"id"',
                '"bot_id"',
                '"endpoint_id"',
                buildSelectExpr(evCols, 'source', "'generic'"),
                buildSelectExpr(evCols, 'external_event_id', 'NULL'),
                buildSelectExpr(evCols, 'event_type', "''"),
                buildSelectExpr(evCols, 'headers_json', "'{}'"),
                buildSelectExpr(evCols, 'payload_json', "'{}'"),
                buildSelectExpr(evCols, 'attempts', '0'),
                buildSelectExpr(evCols, 'created_at', '0'),
                buildSelectExpr(evCols, 'processed_at', 'NULL'),
                buildSelectExpr(evCols, 'error', "''"),
              ].join(', ')} FROM "webhook_events" WHERE status = 'pending' ORDER BY created_at ASC, rowid ASC`,
            )
            .all() as Array<Record<string, unknown>>;
        }
      }
    } catch (error) {
      warn(`读取旧 bot.db Webhook 数据失败（${errorCodeOf(error) ?? 'error'}），下次启动重试`);
      return {
        skipped: false,
        migratedEndpoints: 0,
        migratedPendingEvents: 0,
        migratedSecrets: 0,
        warnings: 1,
        retryPending: true,
      };
    }

    webhooksDb.exec('BEGIN IMMEDIATE');
    try {
      const insertEp = webhooksDb.prepare(
        `INSERT OR IGNORE INTO webhook_endpoints (
           id, bot_id, name, source, events_json, secret_hash, secret_prefix,
           enabled, created_at, updated_at, last_event_at
         ) VALUES (?, ?, ?, ?, '[]', ?, ?, ?, ?, ?, ?)`,
      );
      for (const row of legacyEndpointRows) {
        const id = String(row.id ?? '').trim();
        const botId = String(row.bot_id ?? '').trim();
        const secretHash = String(row.secret_hash ?? '').trim();
        if (!id || !botId || !secretHash) {
          warnings += 1;
          warn(`跳过不完整的旧 Webhook 端点记录（id=${id || 'unknown'}）`);
          continue;
        }
        const createdAt = Number(row.created_at ?? 0);
        const updatedAt = row.updated_at === null || row.updated_at === undefined ? createdAt : Number(row.updated_at);
        const lastEventAt =
          row.last_event_at === null || row.last_event_at === undefined ? null : Number(row.last_event_at);
        const res = insertEp.run(
          id,
          botId,
          String(row.name ?? ''),
          String(row.source ?? 'generic'),
          secretHash,
          String(row.secret_prefix ?? ''),
          Number(row.enabled ?? 1) !== 0 ? 1 : 0,
          createdAt,
          updatedAt,
          lastEventAt,
        );
        migratedEndpoints += Number(res.changes ?? 0);
      }

      const insertEv = webhooksDb.prepare(
        `INSERT OR IGNORE INTO webhook_events (
           id, bot_id, endpoint_id, source, external_event_id, event_type, summary,
           headers_json, payload_json, status, batch_id, attempts, created_at, processed_at, error
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?, ?, ?, ?)`,
      );
      for (const row of legacyPendingEventRows) {
        const id = String(row.id ?? '').trim();
        const botId = String(row.bot_id ?? '').trim();
        const endpointId = String(row.endpoint_id ?? '').trim();
        if (!id || !botId || !endpointId) {
          warnings += 1;
          warn(`跳过不完整的旧待处理 Webhook 事件记录（id=${id || 'unknown'}）`);
          continue;
        }
        const source = String(row.source ?? 'generic');
        const eventType = String(row.event_type ?? '');
        const payloadJson = String(row.payload_json ?? '{}');
        const summary = summarizeWebhookEvent(source, eventType, parseObjectJson(payloadJson));
        const externalEventId =
          row.external_event_id === null || row.external_event_id === undefined
            ? null
            : String(row.external_event_id);
        const processedAt =
          row.processed_at === null || row.processed_at === undefined ? null : Number(row.processed_at);
        const res = insertEv.run(
          id,
          botId,
          endpointId,
          source,
          externalEventId,
          eventType,
          summary,
          String(row.headers_json ?? '{}'),
          payloadJson,
          Number(row.attempts ?? 0),
          Number(row.created_at ?? 0),
          processedAt,
          String(row.error ?? ''),
        );
        migratedPendingEvents += Number(res.changes ?? 0);
      }

      writeMetaState(webhooksDb, STATE_SECRETS_PENDING);
      webhooksDb.exec('COMMIT');
    } catch (error) {
      try {
        webhooksDb.exec('ROLLBACK');
      } catch {
        // ignore rollback failure
      }
      warn(`写入旧 Webhook 数据到 webhooks.db 失败（${errorCodeOf(error) ?? 'error'}），下次启动重试`);
      return {
        skipped: false,
        migratedEndpoints: 0,
        migratedPendingEvents: 0,
        migratedSecrets: 0,
        warnings: warnings + 1,
        retryPending: true,
      };
    }
  }

  const secretResult = migrateSecrets(webhooksDb, secrets, legacySecretsFile, warn);
  warnings += secretResult.warnings;
  if (secretResult.retryPending) {
    return {
      skipped: false,
      migratedEndpoints,
      migratedPendingEvents,
      migratedSecrets: secretResult.migratedSecrets,
      warnings,
      retryPending: true,
    };
  }

  try {
    writeMetaState(webhooksDb, STATE_DONE);
  } catch (error) {
    warnings += 1;
    warn(`写入 webhooks 迁移完成标记失败（${errorCodeOf(error) ?? 'error'}），下次启动重试`);
    return {
      skipped: false,
      migratedEndpoints,
      migratedPendingEvents,
      migratedSecrets: secretResult.migratedSecrets,
      warnings,
      retryPending: true,
    };
  }

  return {
    skipped: false,
    migratedEndpoints,
    migratedPendingEvents,
    migratedSecrets: secretResult.migratedSecrets,
    warnings,
  };
}
