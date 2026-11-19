import path from 'node:path';
import { PATHS } from '../config.js';
import type {
  McpHttpServerConfig,
  McpOAuthConfig,
  McpServerConfig,
  McpStdioServerConfig,
} from '../contracts/mcp.js';
import type { SecretMeta } from '../contracts/secrets.js';
import { createLogger } from '../log.js';
import {
  MIN_SECRET_VALUE_LEN,
  deleteVaultSecret,
  listVaultSecrets,
  readVaultFile,
  redactSecrets,
  setVaultSecretWithUndo,
} from './secrets.js';

const log = createLogger('mcp-secrets');

const MCP_VAR_REF_RE = /\$\$|\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
const SENSITIVE_PROC_VAR_RE = /(?:key|token|secret|password|auth|credential|cookie|session|private)/i;
/**
 * Sentinel shown in place of a stored plaintext secret (display-only; never persisted).
 *
 * P9: deliberately a form a user cannot plausibly type as a real value. The previous `••••••••`
 * could collide with a legitimately stored bullet string, which would then be silently replaced by
 * the old secret on save.
 */
export const MCP_MASKED_SECRET = '__MCP_MASKED_SECRET__';
const MCP_SECRET_FIELD_KEY_RE = /(?:api[-_]?key|authorization|token|secret|password|credential)/i;
const MCP_VAR_PLACEHOLDER_RE = /\$\{[A-Za-z_][A-Za-z0-9_]*\}/g;
/** `Bearer` / `Basic` / `Token` / `Digest` prefix plus the separator after it. */
const AUTH_SCHEME_PREFIX_RE = /^(?:bearer|basic|token|digest)(?=\s|:|$)[\s:]*/i;

/**
 * Host process env vars that must NEVER leak to external MCP servers via `${VAR}` fallback:
 * - pi-bot's own `PI_BOT_*` config/auth variables
 * - All LLM provider API key env vars recognized by `@earendil-works/pi-ai`
 * - Host cloud / VCS / registry credentials (`AWS_*`, `GH_TOKEN`, `GITHUB_TOKEN`, `NPM_TOKEN`)
 *
 * File/socket path variables (`GOOGLE_APPLICATION_CREDENTIALS`, `SSH_AUTH_SOCK`, etc.) are intentionally
 * excluded so legitimate path references are not falsely blocked.
 * If an operator intentionally wants an MCP server to use a blocked value, store it explicitly in `_mcp.json`.
 */
const BLOCKED_MCP_PROC_ENV_RE =
  /^(?:PI_BOT_.*|(?:ANTHROPIC|OPENAI|GEMINI|DEEPSEEK|OPENROUTER|AZURE_OPENAI|XAI|MISTRAL|GROQ|COHERE|TOGETHER|PERPLEXITY|BEDROCK|QWEN_TOKEN_PLAN|XIAOMI)_.*|GOOGLE_(?:API_KEY|CLOUD_API_KEY|GEMINI_.*|GENERATIVE_.*)|(?:ANT_LING|NVIDIA|CEREBRAS|TYPESAFE|RADIUS|AI_GATEWAY|ZAI|ZAI_CODING_CN|MINIMAX|MINIMAX_CN|MOONSHOT|FIREWORKS|BASETEN|OPENCODE|KIMI|META|CLOUDFLARE)_API_KEY|HF_TOKEN|COPILOT_GITHUB_TOKEN|AWS_ACCESS_KEY_ID|AWS_SECRET_ACCESS_KEY|AWS_SESSION_TOKEN|GH_TOKEN|GITHUB_TOKEN|NPM_TOKEN)$/;

export function isBlockedMcpProcessEnvVar(varName: string): boolean {
  return BLOCKED_MCP_PROC_ENV_RE.test(varName);
}

export class McpVariableError extends Error {
  readonly serverName: string;
  readonly varName: string;

  constructor(serverName: string, varName: string, reason?: string) {
    super(
      reason ??
        `MCP 服务 "${serverName}" 引用了未定义的变量 "\${${varName}}"（请在「设置 → MCP 服务 → 凭据变量」或进程环境变量中配置）`,
    );
    this.name = 'McpVariableError';
    this.serverName = serverName;
    this.varName = varName;
  }
}

export function mcpSecretsPath(): string {
  return path.join(PATHS.secrets, '_mcp.json');
}

export function listMcpSecrets(): SecretMeta[] {
  return listVaultSecrets(mcpSecretsPath(), 'mcp');
}

export function setMcpSecret(input: {
  name: string;
  value: string;
  label?: string;
  now?: number;
}): SecretMeta {
  return setVaultSecretWithUndo({
    file: mcpSecretsPath(),
    ownerLabel: 'mcp',
    tmpPrefix: '_mcp',
    name: input.name,
    value: input.value,
    label: input.label,
    now: input.now,
  }).meta;
}

export function deleteMcpSecret(name: string): boolean {
  return deleteVaultSecret(mcpSecretsPath(), 'mcp', '_mcp', name);
}

export function resolveMcpVaultMap(): { env: Record<string, string>; values: string[] } {
  const file = mcpSecretsPath();
  try {
    const vault = readVaultFile(file, 'mcp');
    const env: Record<string, string> = {};
    const values: string[] = [];
    for (const [key, rec] of Object.entries(vault.secrets)) {
      if (!rec.value) continue;
      env[key] = rec.value;
      values.push(rec.value);
    }
    return { env, values };
  } catch (error) {
    log.warn('failed to read MCP secrets vault:', error);
    return { env: {}, values: [] };
  }
}

function collectVarsFromString(raw: string | undefined, out: Set<string>): void {
  if (!raw) return;
  MCP_VAR_REF_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = MCP_VAR_REF_RE.exec(raw)) !== null) {
    if (match[1]) out.add(match[1]);
  }
}

/**
 * Extracts all `${VAR}` variable names referenced anywhere inside an MCP server configuration.
 */
export function extractMcpReferencedVars(config: McpServerConfig): string[] {
  const vars = new Set<string>();
  if ('command' in config) {
    for (const arg of config.args ?? []) collectVarsFromString(arg, vars);
    for (const val of Object.values(config.env ?? {})) collectVarsFromString(val, vars);
    collectVarsFromString(config.cwd, vars);
  } else {
    collectVarsFromString(config.url, vars);
    for (const val of Object.values(config.headers ?? {})) collectVarsFromString(val, vars);
    if (config.oauth) {
      collectVarsFromString(config.oauth.clientId, vars);
      collectVarsFromString(config.oauth.clientSecret, vars);
      collectVarsFromString(config.oauth.callbackUrl, vars);
      collectVarsFromString(config.oauth.authServerMetadataUrl, vars);
    }
  }
  return [...vars];
}

export function resolveMcpString(
  raw: string,
  serverName: string,
  vaultValues: Record<string, string>,
  usedSecrets: Set<string>,
  trackProcessEnvSecret = false,
): string {
  MCP_VAR_REF_RE.lastIndex = 0;
  return raw.replace(MCP_VAR_REF_RE, (full, varName: string | undefined) => {
    if (full === '$$') return '$';
    if (!varName) return full;
    if (Object.prototype.hasOwnProperty.call(vaultValues, varName)) {
      const value = vaultValues[varName]!;
      if (value.length >= MIN_SECRET_VALUE_LEN) usedSecrets.add(value);
      return value;
    }
    if (isBlockedMcpProcessEnvVar(varName)) {
      throw new McpVariableError(
        serverName,
        varName,
        `MCP 服务 "${serverName}" 不允许直接从宿主进程环境变量读取 "\${${varName}}"（请改在「设置 → MCP 服务 → 凭据变量」中显式配置）`,
      );
    }
    const envVal = process.env[varName];
    if (envVal !== undefined) {
      if (
        trackProcessEnvSecret &&
        SENSITIVE_PROC_VAR_RE.test(varName) &&
        envVal.length >= MIN_SECRET_VALUE_LEN
      ) {
        usedSecrets.add(envVal);
      }
      return envVal;
    }
    throw new McpVariableError(serverName, varName);
  });
}

/**
 * Resolves only the URL of an HTTP MCP server so an unrelated missing `${VAR}` in headers/oauth
 * does not hide URL mismatches during status checks.
 */
export function resolveMcpUrlOnly(serverName: string, rawUrl: string): string | undefined {
  try {
    const { env: vaultValues } = resolveMcpVaultMap();
    return resolveMcpString(rawUrl, serverName, vaultValues, new Set<string>(), false);
  } catch {
    return undefined;
  }
}

function resolveOAuthConfig(
  oauth: McpOAuthConfig,
  serverName: string,
  vaultValues: Record<string, string>,
  usedSecrets: Set<string>,
): McpOAuthConfig {
  return {
    ...oauth,
    ...(oauth.clientId !== undefined
      ? { clientId: resolveMcpString(oauth.clientId, serverName, vaultValues, usedSecrets, false) }
      : {}),
    ...(oauth.clientSecret !== undefined
      ? { clientSecret: resolveMcpString(oauth.clientSecret, serverName, vaultValues, usedSecrets, true) }
      : {}),
    ...(oauth.callbackUrl !== undefined
      ? { callbackUrl: resolveMcpString(oauth.callbackUrl, serverName, vaultValues, usedSecrets, false) }
      : {}),
    ...(oauth.authServerMetadataUrl !== undefined
      ? {
          authServerMetadataUrl: resolveMcpString(
            oauth.authServerMetadataUrl,
            serverName,
            vaultValues,
            usedSecrets,
            false,
          ),
        }
      : {}),
  };
}

/**
 * Resolves `${VAR}` placeholders in an MCP server configuration without mutating the source object.
 * Lookup order: isolated MCP secrets vault (`secrets/_mcp.json`) -> `process.env`.
 */
export function resolveMcpServerConfig(
  serverName: string,
  config: McpServerConfig,
): { config: McpServerConfig; usedSecretValues: string[]; referencedVars: string[] } {
  const { env: vaultValues } = resolveMcpVaultMap();
  const usedSecrets = new Set<string>();
  const referencedVars = extractMcpReferencedVars(config);

  if ('command' in config) {
    const resolvedEnv: Record<string, string> | undefined = config.env
      ? Object.fromEntries(
          Object.entries(config.env).map(([k, v]) => [
            k,
            resolveMcpString(v, serverName, vaultValues, usedSecrets, true),
          ]),
        )
      : undefined;
    const resolvedArgs = config.args?.map((arg) =>
      resolveMcpString(arg, serverName, vaultValues, usedSecrets, true),
    );
    const resolvedCwd =
      config.cwd !== undefined
        ? resolveMcpString(config.cwd, serverName, vaultValues, usedSecrets, false)
        : undefined;

    const resolved: McpStdioServerConfig = {
      ...config,
      ...(resolvedArgs !== undefined ? { args: resolvedArgs } : {}),
      ...(resolvedEnv !== undefined ? { env: resolvedEnv } : {}),
      ...(resolvedCwd !== undefined ? { cwd: resolvedCwd } : {}),
    };
    return { config: resolved, usedSecretValues: [...usedSecrets], referencedVars };
  }

  const resolvedHeaders: Record<string, string> | undefined = config.headers
    ? Object.fromEntries(
        Object.entries(config.headers).map(([k, v]) => [
          k,
          resolveMcpString(v, serverName, vaultValues, usedSecrets, true),
        ]),
      )
    : undefined;
  const resolvedUrl = resolveMcpString(config.url, serverName, vaultValues, usedSecrets, true);
  const resolvedOAuth = config.oauth
    ? resolveOAuthConfig(config.oauth, serverName, vaultValues, usedSecrets)
    : undefined;

  const resolved: McpHttpServerConfig = {
    ...config,
    url: resolvedUrl,
    ...(resolvedHeaders !== undefined ? { headers: resolvedHeaders } : {}),
    ...(resolvedOAuth !== undefined ? { oauth: resolvedOAuth } : {}),
  };
  return { config: resolved, usedSecretValues: [...usedSecrets], referencedVars };
}

/**
 * Scrubs any MCP secret values (plus optional extra values from the current resolution) out of text.
 */
export function redactMcpSecretText(text: string, extraValues: readonly string[] = []): string {
  if (!text) return text;
  const { values } = resolveMcpVaultMap();
  const all = extraValues.length > 0 ? [...values, ...extraValues] : values;
  return redactSecrets(text, all);
}

function isMaskedSecretSentinel(value: string | undefined): boolean {
  return value !== undefined && value.trim() === MCP_MASKED_SECRET;
}

function safeDecodeUriComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Removes every `${VAR}` placeholder and a leading auth scheme prefix (`Bearer` / `Basic` / `Token` /
 * `Digest`), so what is left is only literal content.
 */
function stripPlaceholdersAndScheme(value: string): string {
  let rest = value.replace(MCP_VAR_PLACEHOLDER_RE, '');
  for (let i = 0; i < 3; i += 1) {
    const next = rest.replace(AUTH_SCHEME_PREFIX_RE, '');
    if (next === rest) break;
    rest = next;
  }
  // 只剩分隔符（如 `${USER}:${PASS}` -> ':'）不算明文内容
  return rest.replace(/^[\s:]+/, '').replace(/[\s:]+$/, '');
}

/**
 * True when a field value still carries literal secret material.
 *
 * P3: a value is only "safe" when it is *entirely* references — `Bearer ${TOKEN}` (no mask),
 * `${VAR}` (no mask). `Bearer ${TOKEN}-plainfallback` is a mixed value and must be masked.
 */
function isPlaintextSecretValue(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed === MCP_MASKED_SECRET) return false;
  return stripPlaceholdersAndScheme(trimmed).length > 0;
}

function maskSecretRecord(record: Record<string, string> | undefined): Record<string, string> | undefined {
  if (!record) return undefined;
  let changed = false;
  const masked: Record<string, string> = {};
  for (const [key, value] of Object.entries(record)) {
    if (MCP_SECRET_FIELD_KEY_RE.test(key) && isPlaintextSecretValue(value)) {
      masked[key] = MCP_MASKED_SECRET;
      changed = true;
    } else {
      masked[key] = value;
    }
  }
  return changed ? masked : record;
}

function restoreMaskedRecord(
  incoming: Record<string, string> | undefined,
  existing: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!incoming) return undefined;
  const restored: Record<string, string> = {};
  for (const [key, value] of Object.entries(incoming)) {
    if (isMaskedSecretSentinel(value)) {
      if (existing && Object.prototype.hasOwnProperty.call(existing, key)) {
        restored[key] = existing[key]!;
      }
      // If no existing secret exists for this key, drop the mask sentinel rather than persisting literal bullets.
      continue;
    }
    restored[key] = value;
  }
  return Object.keys(restored).length > 0 ? restored : undefined;
}

/** `--flag` / `--flag=value` -> `flag` (leading dashes stripped), `undefined` for positional args. */
function argFlagName(arg: string): string | undefined {
  if (!arg.startsWith('-')) return undefined;
  const eq = arg.indexOf('=');
  const name = (eq >= 0 ? arg.slice(0, eq) : arg).replace(/^-+/, '').trim();
  return name.length > 0 ? name : undefined;
}

/** `["--token", "value"]` style: a value item is a following token that is not itself a flag. */
function isValueItem(item: string | undefined): item is string {
  return item !== undefined && !item.startsWith('-');
}

/**
 * P2: masks plaintext secret values passed through argv — both `--token=value` and `--token value`.
 * `${VAR}` placeholders are kept untouched, and non-secret flags (`--port=8080`, `--path=/tmp`) survive.
 */
function maskArgs(args: string[] | undefined): string[] | undefined {
  if (!args || args.length === 0) return args;
  let changed = false;
  const masked = [...args];
  for (let i = 0; i < masked.length; i += 1) {
    const arg = masked[i]!;
    const flag = argFlagName(arg);
    if (!flag) continue;
    const eq = arg.indexOf('=');
    if (eq > 0) {
      const value = arg.slice(eq + 1);
      if (!MCP_SECRET_FIELD_KEY_RE.test(flag) || !isPlaintextSecretValue(value)) continue;
      masked[i] = `${arg.slice(0, eq + 1)}${MCP_MASKED_SECRET}`;
      changed = true;
      continue;
    }
    if (!MCP_SECRET_FIELD_KEY_RE.test(flag)) continue;
    const next = masked[i + 1];
    if (!isValueItem(next) || !isPlaintextSecretValue(next)) continue;
    masked[i + 1] = MCP_MASKED_SECRET;
    changed = true;
    i += 1;
  }
  return changed ? masked : args;
}

/** Flag -> last value seen, for restoring masked args from the previously stored config. */
function collectArgValues(args: string[] | undefined): Map<string, string> {
  const values = new Map<string, string>();
  if (!args) return values;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    const flag = argFlagName(arg);
    if (!flag) continue;
    const eq = arg.indexOf('=');
    if (eq > 0) {
      values.set(flag, arg.slice(eq + 1));
      continue;
    }
    const next = args[i + 1];
    if (isValueItem(next)) {
      values.set(flag, next);
      i += 1;
    }
  }
  return values;
}

/**
 * Restores sentinel-bearing args from the stored config, matching by flag name (positions may move).
 * Sentinels without a matching stored flag are dropped instead of being persisted.
 */
function restoreArgs(incoming: string[], existing: string[] | undefined): string[] {
  const previous = collectArgValues(existing);
  const restored: string[] = [];
  let changed = false;
  for (let i = 0; i < incoming.length; i += 1) {
    const arg = incoming[i]!;
    const flag = argFlagName(arg);
    const eq = arg.indexOf('=');
    if (flag && eq > 0 && isMaskedSecretSentinel(arg.slice(eq + 1))) {
      changed = true;
      const previousValue = previous.get(flag);
      if (previousValue !== undefined) restored.push(`${arg.slice(0, eq + 1)}${previousValue}`);
      continue;
    }
    if (flag && eq < 0) {
      restored.push(arg);
      const next = incoming[i + 1];
      if (isMaskedSecretSentinel(next)) {
        changed = true;
        const previousValue = previous.get(flag);
        if (previousValue !== undefined) restored.push(previousValue);
        i += 1;
      }
      continue;
    }
    if (isMaskedSecretSentinel(arg)) {
      changed = true;
      continue;
    }
    restored.push(arg);
  }
  return changed ? restored : incoming;
}

interface UrlParts {
  head: string;
  query: string;
  tail: string;
}

function splitUrl(url: string): UrlParts | undefined {
  const hashIndex = url.indexOf('#');
  const beforeHash = hashIndex >= 0 ? url.slice(0, hashIndex) : url;
  const tail = hashIndex >= 0 ? url.slice(hashIndex) : '';
  const queryIndex = beforeHash.indexOf('?');
  if (queryIndex < 0) return undefined;
  return { head: beforeHash.slice(0, queryIndex), query: beforeHash.slice(queryIndex + 1), tail };
}

/**
 * P2: masks plaintext secrets carried in URL query parameters.
 *
 * The query is edited pair-by-pair and re-joined verbatim: `${VAR}` placeholders must stay byte-identical
 * (no percent-encoding), so `new URL(...).searchParams.set()` is explicitly not used here.
 */
function maskUrlSecrets(url: string | undefined): string | undefined {
  if (!url) return url;
  const parts = splitUrl(url);
  if (!parts || !parts.query) return url;
  let changed = false;
  const query = parts.query
    .split('&')
    .map((pair) => {
      const eq = pair.indexOf('=');
      if (eq <= 0) return pair;
      const rawKey = pair.slice(0, eq);
      const rawValue = pair.slice(eq + 1);
      if (!MCP_SECRET_FIELD_KEY_RE.test(safeDecodeUriComponent(rawKey))) return pair;
      if (!isPlaintextSecretValue(safeDecodeUriComponent(rawValue))) return pair;
      changed = true;
      return `${rawKey}=${MCP_MASKED_SECRET}`;
    })
    .join('&');
  return changed ? `${parts.head}?${query}${parts.tail}` : url;
}

/** Decoded query key -> raw value, for restoring masked query params from the stored config. */
function collectUrlQueryValues(url: string | undefined): Map<string, string> {
  const values = new Map<string, string>();
  if (!url) return values;
  const parts = splitUrl(url);
  if (!parts) return values;
  for (const pair of parts.query.split('&')) {
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    const key = safeDecodeUriComponent(pair.slice(0, eq));
    if (!values.has(key)) values.set(key, pair.slice(eq + 1));
  }
  return values;
}

/**
 * Restores sentinel-bearing query params from the stored URL, keeping every other byte untouched.
 * Params whose sentinel cannot be matched are dropped rather than persisted.
 */
function restoreUrlSecrets(incoming: string, existingUrl: string | undefined): string {
  const parts = splitUrl(incoming);
  if (!parts || !parts.query) return incoming;
  const previous = collectUrlQueryValues(existingUrl);
  let changed = false;
  const kept: string[] = [];
  for (const pair of parts.query.split('&')) {
    const eq = pair.indexOf('=');
    if (eq > 0 && isMaskedSecretSentinel(safeDecodeUriComponent(pair.slice(eq + 1)))) {
      changed = true;
      const key = safeDecodeUriComponent(pair.slice(0, eq));
      const previousValue = previous.get(key);
      if (previousValue !== undefined) kept.push(`${pair.slice(0, eq)}=${previousValue}`);
      continue;
    }
    kept.push(pair);
  }
  if (!changed) return incoming;
  const query = kept.length > 0 ? `?${kept.join('&')}` : '';
  return `${parts.head}${query}${parts.tail}`;
}

/**
 * Masks plaintext secret values in an MCP server config before sending it to the UI/API.
 *
 * Covers `env` / `headers` / `oauth.clientSecret` (original scope) plus `args` values and URL query
 * parameters (P2). `${VAR}` placeholders are preserved verbatim so the user can inspect and edit references.
 */
export function maskMcpConfigForDisplay(config: McpServerConfig): McpServerConfig {
  if ('command' in config) {
    const maskedEnv = maskSecretRecord(config.env);
    const maskedArgs = maskArgs(config.args);
    if (maskedEnv === config.env && maskedArgs === config.args) return config;
    return {
      ...config,
      ...(maskedEnv !== undefined ? { env: maskedEnv } : {}),
      ...(maskedArgs !== undefined ? { args: maskedArgs } : {}),
    };
  }
  const maskedHeaders = maskSecretRecord(config.headers);
  const maskedUrl = maskUrlSecrets(config.url);
  const maskedOAuth =
    config.oauth && config.oauth.clientSecret !== undefined && isPlaintextSecretValue(config.oauth.clientSecret)
      ? { ...config.oauth, clientSecret: MCP_MASKED_SECRET }
      : config.oauth;
  if (maskedHeaders === config.headers && maskedOAuth === config.oauth && maskedUrl === config.url) {
    return config;
  }
  return {
    ...config,
    ...(maskedUrl !== config.url && maskedUrl !== undefined ? { url: maskedUrl } : {}),
    ...(maskedHeaders !== undefined ? { headers: maskedHeaders } : {}),
    ...(maskedOAuth !== undefined ? { oauth: maskedOAuth } : {}),
  };
}

/**
 * Restores any fields submitted with `MCP_MASKED_SECRET` from the previously stored config.
 *
 * P4: an explicitly empty `oauth.clientSecret` deletes the stored secret (the UI distinguishes
 * "untouched" — sentinel — from "cleared" — empty string); otherwise a saved secret could never be removed.
 */
export function restoreMaskedMcpSecrets(
  incoming: McpServerConfig,
  existing?: McpServerConfig,
): McpServerConfig {
  if ('command' in incoming) {
    const existingStdio = existing && 'command' in existing ? existing : undefined;
    const next: McpStdioServerConfig = { ...incoming };
    let touched = false;
    if (incoming.env) {
      const restoredEnv = restoreMaskedRecord(incoming.env, existingStdio?.env);
      if (restoredEnv) next.env = restoredEnv;
      else delete next.env;
      touched = true;
    }
    if (incoming.args) {
      next.args = restoreArgs(incoming.args, existingStdio?.args);
      touched = true;
    }
    return touched ? next : incoming;
  }

  const existingHttp = existing && !('command' in existing) ? existing : undefined;
  const next: McpHttpServerConfig = { ...incoming };
  if (incoming.headers) {
    const restoredHeaders = restoreMaskedRecord(incoming.headers, existingHttp?.headers);
    if (restoredHeaders) next.headers = restoredHeaders;
    else delete next.headers;
  }
  if (incoming.url) {
    next.url = restoreUrlSecrets(incoming.url, existingHttp?.url);
  }
  if (incoming.oauth) {
    const submittedClientSecret = incoming.oauth.clientSecret;
    if (isMaskedSecretSentinel(submittedClientSecret)) {
      const nextOAuth: McpOAuthConfig = { ...incoming.oauth };
      if (existingHttp?.oauth?.clientSecret) {
        nextOAuth.clientSecret = existingHttp.oauth.clientSecret;
      } else {
        delete nextOAuth.clientSecret;
      }
      next.oauth = nextOAuth;
    } else if (submittedClientSecret !== undefined && submittedClientSecret.trim() === '') {
      const nextOAuth: McpOAuthConfig = { ...incoming.oauth };
      delete nextOAuth.clientSecret;
      next.oauth = nextOAuth;
    }
  }
  return next;
}
