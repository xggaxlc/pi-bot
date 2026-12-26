import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { FeishuSecretStore } from './secrets.js';
import { inTransaction, isSafeBotId, noopLogger, type FeishuLogger } from './types.js';

const LEGACY_TABLES = [
  'feishu_bindings',
  'feishu_bind_candidates',
  'feishu_messages',
  'feishu_outbox',
  'feishu_sent',
] as const;

const MIGRATED_KEY = 'migrated_v1';

export interface LegacyFeishuMigrationOptions {
  feishuDb: DatabaseSync;
  legacyBotDb?: DatabaseSync;
  secretStore: FeishuSecretStore;
  legacySecretsDir?: string;
  now?: () => number;
  log?: FeishuLogger;
}

export interface LegacyFeishuMigrationResult {
  skipped: boolean;
  copiedRows: number;
  migratedSecrets: number;
  warnings: number;
  /**
   * A transient failure (unreadable legacy directory, secret store write error, DB copy error) kept the completion
   * marker unwritten; the next start retries the migration instead of treating it as done.
   */
  retryPending?: boolean;
}

function tableExists(db: DatabaseSync, table: string): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table) as { name?: unknown } | undefined;
  return row?.name === table;
}

function tableColumns(db: DatabaseSync, table: string): string[] {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: unknown }>;
  return rows.map((row) => String(row.name ?? '')).filter(Boolean);
}

function readVaultEntryValue(secretsMap: Record<string, unknown>, key: string): string | undefined {
  const entry = secretsMap[key];
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return undefined;
  const value = (entry as { value?: unknown }).value;
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function isLegacyMigrated(feishuDb: DatabaseSync): boolean {
  const row = feishuDb
    .prepare('SELECT value FROM feishu_meta WHERE key = ?')
    .get(MIGRATED_KEY) as { value?: unknown } | undefined;
  return row?.value === '1';
}

function markLegacyMigrated(feishuDb: DatabaseSync): void {
  feishuDb
    .prepare('INSERT OR REPLACE INTO feishu_meta (key, value) VALUES (?, ?)')
    .run(MIGRATED_KEY, '1');
}

function copyLegacyTables(feishuDb: DatabaseSync, legacyBotDb: DatabaseSync): number {
  const plans: Array<{ table: string; columns: string[]; rows: Array<Record<string, unknown>> }> = [];
  for (const table of LEGACY_TABLES) {
    if (!tableExists(legacyBotDb, table) || !tableExists(feishuDb, table)) continue;
    const targetCols = new Set(tableColumns(feishuDb, table));
    const sharedCols = tableColumns(legacyBotDb, table).filter((col) => targetCols.has(col));
    if (sharedCols.length === 0) continue;
    const rows = legacyBotDb
      .prepare(`SELECT ${sharedCols.map((c) => `"${c}"`).join(', ')} FROM "${table}"`)
      .all() as Array<Record<string, unknown>>;
    if (rows.length > 0) plans.push({ table, columns: sharedCols, rows });
  }
  if (plans.length === 0) return 0;

  let copied = 0;
  inTransaction(feishuDb, () => {
    for (const plan of plans) {
      const colList = plan.columns.map((c) => `"${c}"`).join(', ');
      const placeholders = plan.columns.map(() => '?').join(', ');
      const stmt = feishuDb.prepare(`INSERT OR IGNORE INTO "${plan.table}" (${colList}) VALUES (${placeholders})`);
      for (const row of plan.rows) {
        const values = plan.columns.map((col) => {
          const val = row[col];
          return val === undefined ? null : (val as string | number | bigint | Uint8Array | null);
        });
        copied += Number(stmt.run(...values).changes);
      }
    }
  });
  return copied;
}

function lstatOrNull(target: string): fs.Stats | null {
  try {
    return fs.lstatSync(target);
  } catch {
    return null;
  }
}

/**
 * One-time idempotent migration from legacy `bot.db` Feishu tables and `${DATA_DIR}/secrets/_feishu/*.json`.
 * Never modifies legacy tables or deletes legacy secret files (keeps rollback safe).
 * Never logs secret contents and never aborts plugin startup on corrupt legacy files.
 */
export function migrateLegacyFeishuState(options: LegacyFeishuMigrationOptions): LegacyFeishuMigrationResult {
  const { feishuDb, legacyBotDb, secretStore, legacySecretsDir } = options;
  const now = options.now ?? Date.now;
  const log = options.log ?? noopLogger;
  const warn = (message: string) => {
    try {
      log.warn(message);
    } catch {
      // Logging must never break migration.
    }
  };

  if (isLegacyMigrated(feishuDb)) {
    return { skipped: true, copiedRows: 0, migratedSecrets: 0, warnings: 0 };
  }

  let copiedRows = 0;
  let migratedSecrets = 0;
  let warnings = 0;
  // Transient failures: leave the completion marker unwritten so the next start tries again. Everything else
  // (corrupt files, symlinks, invalid bot ids, a non-directory legacy dir) is permanent: warn, skip, finish.
  let retryPending = false;

  if (legacyBotDb) {
    try {
      copiedRows = copyLegacyTables(feishuDb, legacyBotDb);
    } catch (error) {
      warnings += 1;
      warn(`飞书旧数据库表迁移失败：${(error as NodeJS.ErrnoException)?.code ?? 'error'}`);
      return { skipped: false, copiedRows, migratedSecrets, warnings, retryPending: true };
    }
  }

  if (legacySecretsDir) {
    const dirStat = lstatOrNull(legacySecretsDir);
    if (dirStat) {
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
        warnings += 1;
        warn('飞书旧凭据目录不是普通目录（或符号链接），已跳过迁移');
      } else {
        let entries: string[] = [];
        try {
          entries = fs.readdirSync(legacySecretsDir).filter((name) => name.endsWith('.json')).sort();
        } catch {
          warnings += 1;
          retryPending = true;
          warn('读取飞书旧凭据目录失败，下次启动重试');
        }
        for (const name of entries) {
          const botId = name.slice(0, -'.json'.length);
          if (!isSafeBotId(botId)) {
            warnings += 1;
            warn('飞书旧凭据文件名不是合法 Bot ID，已跳过');
            continue;
          }
          if (secretStore.hasMetadata(botId)) continue;
          const filePath = path.join(legacySecretsDir, name);
          const stat = lstatOrNull(filePath);
          if (!stat || stat.isSymbolicLink() || !stat.isFile()) {
            warnings += 1;
            warn(`飞书旧凭据文件 ${botId}.json 不是普通文件（或符号链接），已跳过`);
            continue;
          }
          let parsed: unknown;
          try {
            const raw = fs.readFileSync(filePath, 'utf8');
            if (!raw.trim()) throw new Error('empty');
            parsed = JSON.parse(raw);
          } catch {
            warnings += 1;
            warn(`飞书旧凭据文件 ${botId}.json 格式损坏，已跳过`);
            continue;
          }
          const rawSecrets =
            parsed && typeof parsed === 'object' && !Array.isArray(parsed)
              ? (parsed as { secrets?: unknown }).secrets
              : undefined;
          if (!rawSecrets || typeof rawSecrets !== 'object' || Array.isArray(rawSecrets)) {
            warnings += 1;
            warn(`飞书旧凭据文件 ${botId}.json 缺少 secrets 字段，已跳过`);
            continue;
          }
          const secretsMap = rawSecrets as Record<string, unknown>;
          const appId = readVaultEntryValue(secretsMap, 'APP_ID');
          const appSecret = readVaultEntryValue(secretsMap, 'APP_SECRET');
          if (!appId || !appSecret) {
            warnings += 1;
            warn(`飞书旧凭据文件 ${botId}.json 缺少必需字段，已跳过`);
            continue;
          }
          const ownerOpenId = readVaultEntryValue(secretsMap, 'OWNER_OPEN_ID');
          const hostname = readVaultEntryValue(secretsMap, 'ENABLED_HOSTNAME');
          const dataDir = readVaultEntryValue(secretsMap, 'ENABLED_DATA_DIR');
          try {
            secretStore.write(
              botId,
              {
                appId,
                appSecret,
                ...(ownerOpenId ? { ownerOpenId } : {}),
                ...(hostname && dataDir ? { enabledOn: { hostname, dataDir } } : {}),
              },
              now(),
            );
            migratedSecrets += 1;
          } catch (error) {
            warnings += 1;
            retryPending = true;
            warn(`飞书旧凭据文件 ${botId}.json 写入插件凭据库失败，下次启动重试：${(error as NodeJS.ErrnoException)?.code ?? 'error'}`);
          }
        }
      }
    }
  }

  if (retryPending) {
    // Next start retries: rows are INSERT OR IGNORE and secrets whose metadata already landed are skipped.
    return { skipped: false, copiedRows, migratedSecrets, warnings, retryPending: true };
  }
  markLegacyMigrated(feishuDb);
  return { skipped: false, copiedRows, migratedSecrets, warnings };
}
