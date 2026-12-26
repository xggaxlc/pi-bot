import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { ScopedPluginSecrets } from 'pi-bot/kernel';
import { assertSafeBotId, cachedPrepare, noopLogger, type FeishuLogger } from './types.js';

/** Where the app was enabled: Feishu spreads events over all connections of one app, so only one place may connect. */
export interface FeishuEnabledOn {
  hostname: string;
  dataDir: string;
}

export interface FeishuSecret {
  appId: string;
  appSecret: string;
  /** The person who scanned, when Feishu returned it. Only for unfinished setups; an active binding keeps it in its row. */
  ownerOpenId?: string;
  enabledOn?: FeishuEnabledOn;
}

export interface FeishuSecretStore {
  read(botId: string): FeishuSecret | undefined;
  write(botId: string, secret: FeishuSecret, now?: number): void;
  delete(botId: string): void;
  hasMetadata(botId: string): boolean;
}

/** Deterministic safe vault key fitting `PLUGIN_SECRET_KEY_RE` for any botId. */
export function feishuSecretKey(botId: string): string {
  const safeId = assertSafeBotId(botId);
  return `s_${createHash('sha256').update(safeId).digest('hex').slice(0, 32)}`;
}

/**
 * Splits credentials cleanly:
 * - ONLY the raw `appSecret` string goes into `ctx.secrets.scoped('feishu')`, so host output redaction
 *   redacts the exact `appSecret` and never non-secret metadata.
 * - Non-secret `appId`, `ownerOpenId`, and `enabledOn` live in `feishu.db`'s `feishu_app_credentials`.
 */
export function createFeishuSecretStore(
  db: DatabaseSync,
  secrets: ScopedPluginSecrets,
  log: FeishuLogger = noopLogger,
): FeishuSecretStore {
  const readRow = (botId: string) =>
    cachedPrepare(
      db,
      'SELECT app_id, owner_open_id, enabled_hostname, enabled_data_dir FROM feishu_app_credentials WHERE bot_id = ?',
    ).get(botId) as Record<string, unknown> | undefined;

  return {
    hasMetadata(botId: string): boolean {
      try {
        return readRow(assertSafeBotId(botId)) !== undefined;
      } catch {
        return false;
      }
    },

    read(botId: string): FeishuSecret | undefined {
      let safeId: string;
      try {
        safeId = assertSafeBotId(botId);
      } catch {
        log.warn('feishu secret lookup rejected invalid bot id');
        return undefined;
      }
      try {
        const row = readRow(safeId);
        if (!row) return undefined;
        const appId = typeof row.app_id === 'string' ? row.app_id : '';
        if (!appId) return undefined;
        const appSecret = secrets.get(feishuSecretKey(safeId));
        if (!appSecret) return undefined;
        const ownerOpenId = typeof row.owner_open_id === 'string' && row.owner_open_id ? row.owner_open_id : undefined;
        const hostname = typeof row.enabled_hostname === 'string' ? row.enabled_hostname : '';
        const dataDir = typeof row.enabled_data_dir === 'string' ? row.enabled_data_dir : '';
        return {
          appId,
          appSecret,
          ...(ownerOpenId ? { ownerOpenId } : {}),
          ...(hostname && dataDir ? { enabledOn: { hostname, dataDir } } : {}),
        };
      } catch (error) {
        log.warn('feishu secret is not readable', (error as NodeJS.ErrnoException)?.code ?? 'invalid');
        return undefined;
      }
    },

    write(botId: string, secret: FeishuSecret, now: number = Date.now()): void {
      const safeId = assertSafeBotId(botId);
      const key = feishuSecretKey(safeId);
      const prevSecret = secrets.get(key);
      secrets.set(key, secret.appSecret, 'feishu app secret');
      try {
        cachedPrepare(
          db,
          `INSERT INTO feishu_app_credentials (bot_id, app_id, owner_open_id, enabled_hostname, enabled_data_dir, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(bot_id) DO UPDATE SET
             app_id = excluded.app_id,
             owner_open_id = excluded.owner_open_id,
             enabled_hostname = excluded.enabled_hostname,
             enabled_data_dir = excluded.enabled_data_dir,
             updated_at = excluded.updated_at`,
        ).run(
          safeId,
          secret.appId,
          secret.ownerOpenId ?? '',
          secret.enabledOn?.hostname ?? '',
          secret.enabledOn?.dataDir ?? '',
          now,
        );
      } catch (error) {
        // Restore prior vault state so metadata and secret never drift apart on DB failure.
        try {
          if (prevSecret) secrets.set(key, prevSecret, 'feishu app secret');
          else secrets.delete(key);
        } catch {
          // Ignore rollback failure.
        }
        throw error;
      }
    },

    delete(botId: string): void {
      const safeId = assertSafeBotId(botId);
      const key = feishuSecretKey(safeId);
      try {
        secrets.delete(key);
      } finally {
        cachedPrepare(db, 'DELETE FROM feishu_app_credentials WHERE bot_id = ?').run(safeId);
      }
    },
  };
}
