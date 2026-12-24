/**
 * The app credentials of a bot's Feishu app: `${PI_BOT_DATA}/secrets/_feishu/<botId>.json` (directory 0700, file
 * 0600, atomic write), in the same vault format as the other secret files. Nothing here is ever returned by a route,
 * logged or exported. A file without a binding row is an app whose setup did not finish: kept so that the next
 * attempt needs no new app.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createLogger } from '../log.js';
import { assertSafeBotId, ensureSecretsDir, readVaultFile, writeVaultFileAtomic, type StoredSecretRecord } from './secrets.js';

const log = createLogger('feishu-secrets');

/** Where the app was enabled: Feishu spreads events over all connections of one app, so only one place may connect. */
export interface FeishuEnabledOn {
  hostname: string;
  dataDir: string;
}

export interface FeishuSecret {
  appId: string;
  appSecret: string;
  /** The person who scanned, when Feishu returned it. Only in the file of a setup that did not finish; a binding has it in its row. */
  ownerOpenId?: string;
  enabledOn?: FeishuEnabledOn;
}

function feishuSecretPath(botId: string): string {
  const safeId = assertSafeBotId(botId);
  const root = path.resolve(ensureSecretsDir('_feishu'));
  const target = path.resolve(root, `${safeId}.json`);
  if (path.dirname(target) !== root) throw new Error('Feishu secret path escapes the secrets directory');
  return target;
}

/** `undefined` when there is none or it cannot be read; the reason is logged without any content. */
export function readFeishuSecret(botId: string): FeishuSecret | undefined {
  try {
    const { secrets } = readVaultFile(feishuSecretPath(botId), 'feishu');
    const appId = secrets.APP_ID?.value;
    const appSecret = secrets.APP_SECRET?.value;
    if (!appId || !appSecret) return undefined;
    const hostname = secrets.ENABLED_HOSTNAME?.value;
    const dataDir = secrets.ENABLED_DATA_DIR?.value;
    return {
      appId,
      appSecret,
      ...(secrets.OWNER_OPEN_ID?.value ? { ownerOpenId: secrets.OWNER_OPEN_ID.value } : {}),
      ...(hostname && dataDir ? { enabledOn: { hostname, dataDir } } : {}),
    };
  } catch (error) {
    log.warn('feishu secret file is not readable', (error as NodeJS.ErrnoException)?.code ?? 'invalid');
    return undefined;
  }
}

export function writeFeishuSecret(botId: string, secret: FeishuSecret, now: number = Date.now()): void {
  const entry = (value: string): StoredSecretRecord => ({ value, createdAt: now, updatedAt: now });
  const secrets: Record<string, StoredSecretRecord> = { APP_ID: entry(secret.appId), APP_SECRET: entry(secret.appSecret) };
  if (secret.ownerOpenId) secrets.OWNER_OPEN_ID = entry(secret.ownerOpenId);
  if (secret.enabledOn) {
    secrets.ENABLED_HOSTNAME = entry(secret.enabledOn.hostname);
    secrets.ENABLED_DATA_DIR = entry(secret.enabledOn.dataDir);
  }
  writeVaultFileAtomic(feishuSecretPath(botId), { version: 1, secrets }, 'feishu', 'feishu');
}

export function deleteFeishuSecret(botId: string): void {
  fs.rmSync(feishuSecretPath(botId), { force: true });
}
