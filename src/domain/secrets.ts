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
  'LOGNAME',
  'TERM',
  'LANG',
  'LOCPATH',
  'NLSPATH',
  'GCONV_PATH',
  'HOSTALIASES',
  'IFS',
  'ENV',
  'BASH_ENV',
  'CDPATH',
  'PS4',
  'PROMPT_COMMAND',
  'ZDOTDIR',
  'MAIL',
  'MAILPATH',
  'FCEDIT',
  'GLOBIGNORE',
  'TMPDIR',
  'TEMP',
  'TMP',
  'NODE_OPTIONS',
  'NODE_PATH',
  'NODE_EXTRA_CA_CERTS',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'DYLD_FRAMEWORK_PATH',
  'PYTHONPATH',
  'PYTHONSTARTUP',
  'PYTHONHOME',
  'RUBYOPT',
  'RUBYLIB',
  'PERL5OPT',
  'PERL5LIB',
  'JAVA_TOOL_OPTIONS',
  '_JAVA_OPTIONS',
  'JDK_JAVA_OPTIONS',
  'OPENSSL_CONF',
  'OPENSSL_ENGINES',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'CURL_HOME',
  'WGETRC',
  'NETRC',
  'GIT_SSH_COMMAND',
  'GIT_ASKPASS',
  'GIT_EXEC_PATH',
  'GIT_EXTERNAL_DIFF',
  'GIT_TEMPLATE_DIR',
  'GIT_CONFIG',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_SYSTEM',
  'SSH_ASKPASS',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
]);

export const BLOCKED_SECRET_PREFIXES: readonly string[] = [
  'PI_BOT_',
  'PI_',
  'LD_',
  'DYLD_',
  'GIT_CONFIG_',
  'BASH_FUNC_',
];

export const MIN_SECRET_VALUE_LEN = 4;
export const MAX_SECRET_VALUE_BYTES = 64 * 1024;
export const MAX_SECRET_LABEL_LEN = 120;
/** Minimum interval between persisting `lastUsedAt` updates for a bot secret vault. */
export const SECRET_LAST_USED_FLUSH_MS = 5 * 60 * 1000;

export const REDACTED_MARKER = '[REDACTED]';

export interface StoredSecretRecord {
  value: string;
  label?: string;
  createdAt: number;
  updatedAt: number;
  lastUsedAt?: number;
}

export interface SecretsVaultFile {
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

export function ensureSecretsDir(subDir?: string): string {
  if (fs.existsSync(PATHS.secrets)) {
    const stat = fs.lstatSync(PATHS.secrets);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error('Secrets directory path is not a regular directory');
    }
    if ((stat.mode & 0o777) !== 0o700) {
      fs.chmodSync(PATHS.secrets, 0o700);
    }
  } else {
    fs.mkdirSync(PATHS.secrets, { recursive: true, mode: 0o700 });
    fs.chmodSync(PATHS.secrets, 0o700);
  }
  if (!subDir) return PATHS.secrets;
  const target = path.join(PATHS.secrets, subDir);
  if (fs.existsSync(target)) {
    const stat = fs.lstatSync(target);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error(`Secrets subdirectory ${subDir} is not a regular directory`);
    }
    if ((stat.mode & 0o777) !== 0o700) {
      fs.chmodSync(target, 0o700);
    }
    return target;
  }
  fs.mkdirSync(target, { recursive: true, mode: 0o700 });
  fs.chmodSync(target, 0o700);
  return target;
}

export function readVaultFile(file: string, ownerLabel: string): SecretsVaultFile {
  if (!fs.existsSync(file)) {
    return { version: 1, secrets: {} };
  }
  const stat = fs.lstatSync(file);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`Refusing non-regular secrets file for ${ownerLabel}`);
  }
  // Repair file permissions if they ever drifted beyond owner-only read/write.
  if ((stat.mode & 0o777) !== 0o600) {
    fs.chmodSync(file, 0o600);
  }
  const raw = fs.readFileSync(file, 'utf8');
  if (!raw.trim()) return { version: 1, secrets: {} };
  const parsed = JSON.parse(raw) as Partial<SecretsVaultFile>;
  if (!parsed || typeof parsed !== 'object' || typeof parsed.secrets !== 'object' || parsed.secrets === null) {
    throw new Error(`Corrupt secrets file for ${ownerLabel}`);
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

export function writeVaultFileAtomic(
  file: string,
  vault: SecretsVaultFile,
  ownerLabel: string,
  tmpPrefix: string,
): void {
  ensureSecretsDir();
  if (fs.existsSync(file)) {
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error(`Refusing to overwrite non-regular secrets file for ${ownerLabel}`);
    }
  }
  const dir = path.dirname(file);
  const tmp = path.join(dir, `.${tmpPrefix}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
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

export function listVaultSecrets(file: string, ownerLabel: string): SecretMeta[] {
  const vault = readVaultFile(file, ownerLabel);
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

export function listBotSecrets(botId: string): SecretMeta[] {
  return listVaultSecrets(botSecretsPath(botId), `bot ${botId}`);
}

export function validateSecretValue(value: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new SecretValidationError('凭据值不能为空');
  }
  if (value.length < MIN_SECRET_VALUE_LEN) {
    throw new SecretValidationError(`凭据长度至少需要 ${MIN_SECRET_VALUE_LEN} 个字符，以确保可安全脱敏`);
  }
  if (Buffer.byteLength(value, 'utf8') > MAX_SECRET_VALUE_BYTES) {
    throw new SecretValidationError(`凭据内容过长（上限 ${MAX_SECRET_VALUE_BYTES / 1024} KiB）`);
  }
  return value;
}

export function setVaultSecretWithUndo(input: {
  file: string;
  ownerLabel: string;
  tmpPrefix: string;
  name: string;
  value: string;
  label?: string;
  now?: number;
}): { meta: SecretMeta; undo: () => void } {
  const key = assertValidSecretName(input.name);
  const value = validateSecretValue(input.value);
  const rawLabel = typeof input.label === 'string' ? input.label.trim() : '';
  if (rawLabel.length > MAX_SECRET_LABEL_LEN) {
    throw new SecretValidationError(`凭据说明最长 ${MAX_SECRET_LABEL_LEN} 个字符`);
  }
  const now = input.now ?? Date.now();
  const vault = readVaultFile(input.file, input.ownerLabel);
  const existing = vault.secrets[key];
  const previous = existing ? { ...existing } : undefined;
  const label = rawLabel || existing?.label;
  const record: StoredSecretRecord = {
    value,
    ...(label ? { label } : {}),
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
    ...(existing?.lastUsedAt !== undefined ? { lastUsedAt: existing.lastUsedAt } : {}),
  };
  vault.secrets[key] = record;
  writeVaultFileAtomic(input.file, vault, input.ownerLabel, input.tmpPrefix);
  const meta: SecretMeta = {
    name: key,
    ...(record.label ? { label: record.label } : {}),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    ...(record.lastUsedAt !== undefined ? { lastUsedAt: record.lastUsedAt } : {}),
  };
  const undo = () => {
    const latestVault = readVaultFile(input.file, input.ownerLabel);
    if (previous) {
      latestVault.secrets[key] = previous;
      writeVaultFileAtomic(input.file, latestVault, input.ownerLabel, input.tmpPrefix);
      return;
    }
    delete latestVault.secrets[key];
    if (Object.keys(latestVault.secrets).length === 0) {
      fs.rmSync(input.file, { force: true });
      return;
    }
    writeVaultFileAtomic(input.file, latestVault, input.ownerLabel, input.tmpPrefix);
  };
  return { meta, undo };
}

export function setBotSecretWithUndo(input: {
  botId: string;
  name: string;
  value: string;
  label?: string;
  now?: number;
}): { meta: SecretMeta; undo: () => void } {
  const file = botSecretsPath(input.botId);
  return setVaultSecretWithUndo({
    file,
    ownerLabel: `bot ${input.botId}`,
    tmpPrefix: input.botId,
    name: input.name,
    value: input.value,
    label: input.label,
    now: input.now,
  });
}

export function setBotSecret(input: {
  botId: string;
  name: string;
  value: string;
  label?: string;
  now?: number;
}): SecretMeta {
  return setBotSecretWithUndo(input).meta;
}

export function deleteVaultSecret(file: string, ownerLabel: string, tmpPrefix: string, name: string): boolean {
  const key = assertValidSecretName(name);
  const vault = readVaultFile(file, ownerLabel);
  if (!(key in vault.secrets)) return false;
  delete vault.secrets[key];
  if (Object.keys(vault.secrets).length === 0) {
    fs.rmSync(file, { force: true });
    return true;
  }
  writeVaultFileAtomic(file, vault, ownerLabel, tmpPrefix);
  return true;
}

export function deleteBotSecret(botId: string, name: string): boolean {
  return deleteVaultSecret(botSecretsPath(botId), `bot ${botId}`, botId, name);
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
  const file = botSecretsPath(botId);
  let vault: SecretsVaultFile;
  try {
    vault = readVaultFile(file, `bot ${botId}`);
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
    if (rec.lastUsedAt === undefined || now - rec.lastUsedAt >= SECRET_LAST_USED_FLUSH_MS) {
      rec.lastUsedAt = now;
      touched = true;
    }
  }
  if (touched) {
    try {
      writeVaultFileAtomic(file, vault, `bot ${botId}`, botId);
    } catch (error) {
      log.warn(`failed to update lastUsedAt for bot ${botId}`, error);
    }
  }
  return { env, values };
}

/**
 * Collect all secret values stored across vaults (bot vaults, MCP secrets vault, and MCP OAuth token files)
 * for redaction defense-in-depth (strictly read-only; never injects other bots' values into env, only prevents
 * leakage through tool output if touched on disk).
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
    const stem = entry.name.slice(0, -'.json'.length);
    if (stem !== '_mcp' && !SAFE_BOT_ID_RE.test(stem)) continue;
    try {
      const vault = readVaultFile(path.join(PATHS.secrets, entry.name), stem);
      for (const rec of Object.values(vault.secrets)) {
        if (rec.value) values.push(rec.value);
      }
    } catch {
      // ignore unreadable/corrupt file during defensive redaction scan
    }
  }
  // Legacy Feishu app secrets (`_feishu/<botId>.json`, same vault format): the migration keeps these files on disk
  // for rollback safety and no longer uses them, so their APP_SECRET must still be redacted from output. The app id
  // is not a secret.
  const feishuDir = path.join(PATHS.secrets, '_feishu');
  if (fs.existsSync(feishuDir)) {
    try {
      for (const entry of fs.readdirSync(feishuDir, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith('.json') || entry.name.startsWith('.')) continue;
        try {
          const appSecret = readVaultFile(path.join(feishuDir, entry.name), 'feishu').secrets.APP_SECRET?.value;
          if (appSecret) values.push(appSecret);
        } catch {
          // ignore unreadable/corrupt file
        }
      }
    } catch {
      // ignore directory scan error
    }
  }
  // Kernel plugin secrets (`plugins/<pluginId>.json`, same vault format).
  const pluginsDir = path.join(PATHS.secrets, 'plugins');
  if (fs.existsSync(pluginsDir)) {
    try {
      for (const entry of fs.readdirSync(pluginsDir, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith('.json') || entry.name.startsWith('.')) continue;
        try {
          const vault = readVaultFile(path.join(pluginsDir, entry.name), `plugin:${entry.name}`);
          for (const rec of Object.values(vault.secrets)) {
            if (rec.value) values.push(rec.value);
          }
        } catch {
          // ignore unreadable/corrupt file during defensive redaction scan
        }
      }
    } catch {
      // ignore directory scan error
    }
  }
  const oauthDir = path.join(PATHS.secrets, '_mcp-oauth');
  if (fs.existsSync(oauthDir)) {
    try {
      for (const entry of fs.readdirSync(oauthDir, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith('.json') || entry.name.startsWith('.')) continue;
        try {
          const raw = fs.readFileSync(path.join(oauthDir, entry.name), 'utf8');
          const parsed = JSON.parse(raw) as {
            tokens?: { access_token?: unknown; refresh_token?: unknown; id_token?: unknown };
            clientInformation?: { client_secret?: unknown };
          };
          if (typeof parsed?.tokens?.access_token === 'string' && parsed.tokens.access_token) {
            values.push(parsed.tokens.access_token);
          }
          if (typeof parsed?.tokens?.refresh_token === 'string' && parsed.tokens.refresh_token) {
            values.push(parsed.tokens.refresh_token);
          }
          if (typeof parsed?.tokens?.id_token === 'string' && parsed.tokens.id_token) {
            values.push(parsed.tokens.id_token);
          }
          if (typeof parsed?.clientInformation?.client_secret === 'string' && parsed.clientInformation.client_secret) {
            values.push(parsed.clientInformation.client_secret);
          }
        } catch {
          // ignore unreadable/corrupt file
        }
      }
    } catch {
      // ignore directory scan error
    }
  }
  return values;
}

function wrapColumns(text: string, width: number, eol = '\n'): string {
  const lines: string[] = [];
  for (let i = 0; i < text.length; i += width) {
    lines.push(text.slice(i, i + width));
  }
  return lines.join(eol);
}

/**
 * Build sorted deduplicated redaction needles (longest first) covering:
 * - exact values (>= 4 chars)
 * - multiline normalized forms and individual lines (>= 8 chars to avoid false-positive corruption)
 * - base64 (`value` and `value + "\n"`), 64/76-col wrapped base64, unpadded base64, base64url (>= 6 chars)
 * - URL-encoded (`encodeURIComponent` / `encodeURI`, >= 6 chars)
 * - JSON string escaped form (>= 4 chars)
 *
 * Whitespace-only candidates are skipped: masking every run of spaces would destroy indentation in all output.
 */
export function buildRedactionNeedles(values: readonly string[]): string[] {
  const needles = new Set<string>();
  const add = (candidate: string, minLen: number) => {
    if (candidate.length >= minLen && candidate.trim() !== '') needles.add(candidate);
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
        add(line, 8);
        const trimmed = line.trim();
        add(trimmed, 8);
      }
    }

    const b64 = Buffer.from(raw, 'utf8').toString('base64');
    add(b64, 6);
    add(b64.replace(/=+$/, ''), 6);
    add(Buffer.from(raw, 'utf8').toString('base64url'), 6);
    if (b64.length > 64) {
      add(wrapColumns(b64, 64), 6);
      add(wrapColumns(b64, 76), 6);
    }

    // `echo "$SECRET" | base64` appends a trailing newline before encoding.
    const b64Nl = Buffer.from(`${raw}\n`, 'utf8').toString('base64');
    add(b64Nl, 6);
    add(b64Nl.replace(/=+$/, ''), 6);
    if (b64Nl.length > 64) {
      add(wrapColumns(b64Nl, 64), 6);
      add(wrapColumns(b64Nl, 76), 6);
    }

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

function longestNeedlePrefixSuffix(
  text: string,
  byFirstChar: ReadonlyMap<number, readonly string[]>,
  maxHoldback: number,
): number {
  if (!text || maxHoldback <= 0) return 0;
  const startMin = Math.max(0, text.length - maxHoldback);
  for (let start = startMin; start < text.length; start += 1) {
    const candidates = byFirstChar.get(text.charCodeAt(start));
    if (!candidates) continue;
    const suffixLen = text.length - start;
    for (let i = 0; i < candidates.length; i += 1) {
      const needle = candidates[i]!;
      if (needle.length <= suffixLen) continue;
      let match = true;
      for (let j = 1; j < suffixLen; j += 1) {
        if (needle.charCodeAt(j) !== text.charCodeAt(start + j)) {
          match = false;
          break;
        }
      }
      if (match) return suffixLen;
    }
  }
  return 0;
}

/**
 * Streaming redactor that holds back only a trailing suffix matching a proper prefix of a needle
 * (up to `maxNeedleLen - 1` characters) so secrets split across chunks are redacted without hiding
 * normal short outputs prior to flush/exit.
 */
export function createStreamRedactor(
  needles: readonly string[],
  emit: (chunk: string) => void,
): { push(chunk: string): void; flush(): void } {
  let maxLen = 0;
  const byFirstChar = new Map<number, string[]>();
  for (const needle of needles) {
    if (!needle) continue;
    if (needle.length > maxLen) maxLen = needle.length;
    if (needle.length > 1) {
      const code = needle.charCodeAt(0);
      let list = byFirstChar.get(code);
      if (!list) {
        list = [];
        byFirstChar.set(code, list);
      }
      list.push(needle);
    }
  }
  if (maxLen === 0) {
    return {
      push(chunk: string) {
        if (chunk) emit(chunk);
      },
      flush() {},
    };
  }
  const maxHoldback = maxLen - 1;
  let tail = '';

  return {
    push(chunk: string) {
      if (!chunk) return;
      const combined = redactWithNeedles(tail + chunk, needles);
      const holdLen = longestNeedlePrefixSuffix(combined, byFirstChar, maxHoldback);
      if (holdLen === 0) {
        tail = '';
        if (combined) emit(combined);
        return;
      }
      const cut = combined.length - holdLen;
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
