import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PATHS } from '../config.js';
import type { SecretMeta } from '../contracts/secrets.js';
import { createLogger } from '../log.js';

const log = createLogger('secrets');

/** Valid env-var secret key names: uppercase ASCII letter, then 1..63 uppercase letters, digits, or `_`. */
export const SECRET_NAME_RE = /^[A-Z][A-Z0-9_]{1,63}$/;

/** Safe bot identifier pattern matching `store.ts` (`BOT_ID_RE`), preventing path traversal into `secrets/`. */
const SAFE_BOT_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

/** Dangerous or platform-reserved environment variables that a bot secret may never overwrite. */
export const BLOCKED_SECRET_NAMES: ReadonlySet<string> = new Set([
  'PATH',
  'HOME',
  'SHELL',
  'USER',
  'TERM',
  'LANG',
  'IFS',
  'ENV',
  'BASH_ENV',
  'CDPATH',
  'NODE_OPTIONS',
  'NODE_PATH',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'DYLD_FRAMEWORK_PATH',
  'PYTHONPATH',
  'RUBYOPT',
  'PERL5OPT',
  'GIT_SSH_COMMAND',
  'GIT_ASKPASS',
  'SSH_ASKPASS',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
]);

export const BLOCKED_SECRET_PREFIXES: readonly string[] = ['PI_BOT_', 'PI_', 'LD_', 'DYLD_'];

export const REDACTED_MARKER = '[REDACTED]';

interface StoredSecretRecord {
  value: string;
  label?: string;
  createdAt: number;
  updatedAt: number;
  lastUsedAt?: number;
}

interface BotSecretsFile {
  version: 1;
  secrets: Record<string, StoredSecretRecord>;
}

export class SecretValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SecretValidationError';
  }
}

export function validateSecretName(name: string): { ok: true; name: string } | { ok: false; error: string } {
  if (typeof name !== 'string' || !SECRET_NAME_RE.test(name)) {
    return {
      ok: false,
      error: '凭据变量名必须为大写字母开头、仅包含大写字母/数字/下划线，长度 2–64（如 GITHUB_TOKEN）',
    };
  }
  if (BLOCKED_SECRET_NAMES.has(name) || BLOCKED_SECRET_PREFIXES.some((prefix) => name.startsWith(prefix))) {
    return {
      ok: false,
      error: `凭据变量名 ${name} 属于系统保留或受限环境变量，不允许使用`,
    };
  }
  return { ok: true, name };
}

export function assertValidSecretName(name: string): string {
  const checked = validateSecretName(name);
  if (!checked.ok) throw new SecretValidationError(checked.error);
  return checked.name;
}

export function assertSafeBotId(botId: string): string {
  if (typeof botId !== 'string' || !SAFE_BOT_ID_RE.test(botId)) {
    throw new SecretValidationError('Bot ID 不合法，无法访问凭据库');
  }
  return botId;
}

export function botSecretsPath(botId: string): string {
  const safeId = assertSafeBotId(botId);
  const root = path.resolve(PATHS.secrets);
  const target = path.resolve(root, `${safeId}.json`);
  if (path.dirname(target) !== root) {
    throw new SecretValidationError('凭据文件路径越界');
  }
  return target;
}

function ensureSecretsDir(): void {
  if (fs.existsSync(PATHS.secrets)) {
    const stat = fs.lstatSync(PATHS.secrets);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error('Secrets directory path is not a regular directory');
    }
    if ((stat.mode & 0o777) !== 0o700) {
      fs.chmodSync(PATHS.secrets, 0o700);
    }
    return;
  }
  fs.mkdirSync(PATHS.secrets, { recursive: true, mode: 0o700 });
  fs.chmodSync(PATHS.secrets, 0o700);
}

function readBotVault(botId: string): BotSecretsFile {
  const file = botSecretsPath(botId);
  if (!fs.existsSync(file)) {
    return { version: 1, secrets: {} };
  }
  const stat = fs.lstatSync(file);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`Refusing non-regular secrets file for bot ${botId}`);
  }
  // Repair file permissions if they ever drifted beyond owner-only read/write.
  if ((stat.mode & 0o777) !== 0o600) {
    fs.chmodSync(file, 0o600);
  }
  const raw = fs.readFileSync(file, 'utf8');
  if (!raw.trim()) return { version: 1, secrets: {} };
  const parsed = JSON.parse(raw) as Partial<BotSecretsFile>;
  if (!parsed || typeof parsed !== 'object' || typeof parsed.secrets !== 'object' || parsed.secrets === null) {
    throw new Error(`Corrupt secrets file for bot ${botId}`);
  }
  const normalized: Record<string, StoredSecretRecord> = {};
  for (const [key, entry] of Object.entries(parsed.secrets)) {
    if (!entry || typeof entry !== 'object' || typeof entry.value !== 'string') continue;
    normalized[key] = {
      value: entry.value,
      ...(typeof entry.label === 'string' && entry.label ? { label: entry.label } : {}),
      createdAt: typeof entry.createdAt === 'number' ? entry.createdAt : 0,
      updatedAt: typeof entry.updatedAt === 'number' ? entry.updatedAt : 0,
      ...(typeof entry.lastUsedAt === 'number' ? { lastUsedAt: entry.lastUsedAt } : {}),
    };
  }
  return { version: 1, secrets: normalized };
}

function writeBotVaultAtomic(botId: string, vault: BotSecretsFile): void {
  ensureSecretsDir();
  const file = botSecretsPath(botId);
  if (fs.existsSync(file)) {
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error(`Refusing to overwrite non-regular secrets file for bot ${botId}`);
    }
  }
  const dir = path.dirname(file);
  const tmp = path.join(dir, `.${botId}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(vault, null, 2)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
    fs.chmodSync(file, 0o600);
  } catch (error) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // ignore cleanup failure
    }
    throw error;
  }
}

export function listBotSecrets(botId: string): SecretMeta[] {
  const vault = readBotVault(botId);
  return Object.entries(vault.secrets)
    .map(([name, rec]) => ({
      name,
      ...(rec.label ? { label: rec.label } : {}),
      createdAt: rec.createdAt,
      updatedAt: rec.updatedAt,
      ...(rec.lastUsedAt !== undefined ? { lastUsedAt: rec.lastUsedAt } : {}),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function setBotSecret(input: {
  botId: string;
  name: string;
  value: string;
  label?: string;
  now?: number;
}): SecretMeta {
  const key = assertValidSecretName(input.name);
  if (typeof input.value !== 'string' || input.value.length === 0 || input.value.trim().length === 0) {
    throw new SecretValidationError('凭据值不能为空');
  }
  const now = input.now ?? Date.now();
  const vault = readBotVault(input.botId);
  const existing = vault.secrets[key];
  const label = typeof input.label === 'string' && input.label.trim() ? input.label.trim() : existing?.label;
  const record: StoredSecretRecord = {
    value: input.value,
    ...(label ? { label } : {}),
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
    ...(existing?.lastUsedAt !== undefined ? { lastUsedAt: existing.lastUsedAt } : {}),
  };
  vault.secrets[key] = record;
  writeBotVaultAtomic(input.botId, vault);
  return {
    name: key,
    ...(record.label ? { label: record.label } : {}),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    ...(record.lastUsedAt !== undefined ? { lastUsedAt: record.lastUsedAt } : {}),
  };
}

export function deleteBotSecret(botId: string, name: string): boolean {
  const key = assertValidSecretName(name);
  const vault = readBotVault(botId);
  if (!(key in vault.secrets)) return false;
  delete vault.secrets[key];
  if (Object.keys(vault.secrets).length === 0) {
    const file = botSecretsPath(botId);
    fs.rmSync(file, { force: true });
    return true;
  }
  writeBotVaultAtomic(botId, vault);
  return true;
}

export function deleteBotSecrets(botId: string): void {
  const file = botSecretsPath(botId);
  try {
    fs.rmSync(file, { force: true });
  } catch (error) {
    log.warn(`failed to remove secrets for bot ${botId}`, error);
  }
}

/**
 * Load env vars for one bot's local `bash` execution, filtering out any key that fails validation/denylist,
 * and stamp `lastUsedAt` in the vault. Never exposes secrets of other bots.
 */
export function resolveBotSecretsForExecution(
  botId: string,
  now = Date.now(),
): { env: Record<string, string>; values: string[] } {
  let vault: BotSecretsFile;
  try {
    vault = readBotVault(botId);
  } catch (error) {
    log.warn(`failed to read secrets for bot ${botId}`, error);
    return { env: {}, values: [] };
  }
  const env: Record<string, string> = {};
  const values: string[] = [];
  let touched = false;
  for (const [key, rec] of Object.entries(vault.secrets)) {
    const check = validateSecretName(key);
    if (!check.ok || !rec.value) continue;
    env[key] = rec.value;
    values.push(rec.value);
    rec.lastUsedAt = now;
    touched = true;
  }
  if (touched) {
    try {
      writeBotVaultAtomic(botId, vault);
    } catch (error) {
      log.warn(`failed to update lastUsedAt for bot ${botId}`, error);
    }
  }
  return { env, values };
}

/**
 * Collect all secret values stored across vaults for redaction defense-in-depth (strictly read-only;
 * never injects other bots' values into env, only prevents leakage through tool output if touched on disk).
 */
export function collectAllSecretValuesForRedaction(): string[] {
  if (!fs.existsSync(PATHS.secrets)) return [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(PATHS.secrets, { withFileTypes: true });
  } catch {
    return [];
  }
  const values: string[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json') || entry.name.startsWith('.')) continue;
    const botId = entry.name.slice(0, -'.json'.length);
    if (!SAFE_BOT_ID_RE.test(botId)) continue;
    try {
      const vault = readBotVault(botId);
      for (const rec of Object.values(vault.secrets)) {
        if (rec.value) values.push(rec.value);
      }
    } catch {
      // ignore unreadable/corrupt file during defensive redaction scan
    }
  }
  return values;
}

/**
 * Build sorted deduplicated redaction needles (longest first) covering:
 * - exact values (>= 4 chars)
 * - multiline normalized forms and individual lines (>= 4 chars)
 * - base64 (`value` and `value + "\n"`), unpadded base64, base64url (>= 6 chars)
 * - URL-encoded (`encodeURIComponent` / `encodeURI`, >= 6 chars)
 * - JSON string escaped form (>= 4 chars)
 */
export function buildRedactionNeedles(values: readonly string[]): string[] {
  const needles = new Set<string>();
  const add = (candidate: string, minLen: number) => {
    if (candidate.length >= minLen) needles.add(candidate);
  };

  for (const raw of values) {
    if (typeof raw !== 'string' || raw.length === 0) continue;
    add(raw, 4);

    if (raw.includes('\n') || raw.includes('\r')) {
      const lf = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
      const crlf = lf.replace(/\n/g, '\r\n');
      add(lf, 4);
      add(crlf, 4);
      for (const line of lf.split('\n')) {
        add(line, 4);
        const trimmed = line.trim();
        add(trimmed, 4);
      }
    }

    const b64 = Buffer.from(raw, 'utf8').toString('base64');
    add(b64, 6);
    add(b64.replace(/=+$/, ''), 6);
    add(Buffer.from(raw, 'utf8').toString('base64url'), 6);

    // `echo "$SECRET" | base64` appends a trailing newline before encoding.
    const b64Nl = Buffer.from(`${raw}\n`, 'utf8').toString('base64');
    add(b64Nl, 6);
    add(b64Nl.replace(/=+$/, ''), 6);

    try {
      add(encodeURIComponent(raw), 6);
      add(encodeURI(raw), 6);
    } catch {
      // ignore malformed surrogate sequences
    }

    const jsonEscaped = JSON.stringify(raw).slice(1, -1);
    if (jsonEscaped !== raw) {
      add(jsonEscaped, 4);
    }
  }

  return [...needles].sort((a, b) => b.length - a.length);
}

export function redactWithNeedles(text: string, needles: readonly string[]): string {
  if (!text || needles.length === 0) return text;
  let result = text;
  for (const needle of needles) {
    if (result.includes(needle)) {
      result = result.split(needle).join(REDACTED_MARKER);
    }
  }
  return result;
}

export function redactSecrets(text: string, values: readonly string[]): string {
  if (!text || values.length === 0) return text;
  return redactWithNeedles(text, buildRedactionNeedles(values));
}

/**
 * Streaming redactor that holds back at most `maxNeedleLen - 1` characters across chunk boundaries
 * so a secret split between two `onOutput` chunks is never emitted unredacted.
 */
export function createStreamRedactor(
  needles: readonly string[],
  emit: (chunk: string) => void,
): { push(chunk: string): void; flush(): void } {
  const maxLen = needles.reduce((max, item) => Math.max(max, item.length), 0);
  if (maxLen === 0) {
    return {
      push(chunk: string) {
        if (chunk) emit(chunk);
      },
      flush() {},
    };
  }
  const holdback = maxLen - 1;
  let tail = '';

  return {
    push(chunk: string) {
      if (!chunk) return;
      const combined = redactWithNeedles(tail + chunk, needles);
      if (combined.length <= holdback) {
        tail = combined;
        return;
      }
      const cut = combined.length - holdback;
      const safePrefix = combined.slice(0, cut);
      tail = combined.slice(cut);
      if (safePrefix) emit(safePrefix);
    },
    flush() {
      if (!tail) return;
      const out = redactWithNeedles(tail, needles);
      tail = '';
      if (out) emit(out);
    },
  };
}
