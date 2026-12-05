import { spawn, type ChildProcessByStdio } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { PATHS } from '../config.js';
import {
  AGENT_METHODS,
  CLIENT_METHODS,
  PROTOCOL_VERSION,
  RequestError,
  client,
  ndJsonStream,
  type AuthMethod,
  type ClientConnection,
  type ContentBlock,
  type InitializeResponse,
  type McpServer,
  type NewSessionRequest,
  type PermissionOption,
  type RequestPermissionResponse,
  type SessionConfigOption,
  type SessionConfigSelectGroup,
  type SessionConfigSelectOption,
  type SessionNotification,
  type StopReason,
} from '@agentclientprotocol/sdk';
import type {
  AcpAgentConfig,
  AcpAgentInfoView,
  AcpAgentInput,
  AcpAgentStatus,
  AcpAuthMethodView,
  AcpOptionChoiceView,
  AcpPermissionMode,
  AcpUsageBucketView,
  AcpUsageGroupView,
  AcpUsageView,
} from '../contracts/acp.js';
import {
  ACP_AUTH_REQUIRED_MESSAGE,
  ACP_DEFAULT_TIMEOUT_SEC,
  ACP_MAX_TIMEOUT_SEC,
  ACP_MAX_TURN_WALL_CLOCK_SEC,
  loadAcpConfig,
  normalizeAcpAgentInput,
  saveAcpConfig,
} from '../domain/acp-config.js';
import { createLogger } from '../log.js';

const log = createLogger('acp-manager');

const DEFAULT_PROBE_TIMEOUT_MS = 15_000;
/** `session/new` / `session/load` on a cold CLI is slower than a probe: 45s, not the probe's 15s. */
const SESSION_CREATE_TIMEOUT_MS = 45_000;
const DEFAULT_IDLE_TTL_MS = 15 * 60_000;
/** How many hot ACP sessions one manager keeps alive. Each is a whole external CLI process. */
const DEFAULT_MAX_WARM_SESSIONS = 8;
const MAX_STDERR_BYTES = 4096;
/** `fetch` used to be here: a URL fetch is an outbound request, not a read, so `read_only` must not allow it. */
const READ_ONLY_TOOL_KINDS = new Set(['read', 'search', 'think']);

/**
 * Environment keys that belong to the platform and must never reach an external ACP CLI. `PI_BOT_DATA` alone hands it
 * every bot's memory, the secrets vault and the runtime DB; `PI_MODELS_PATH` / `PI_ACP_CONFIG_PATH` are our config
 * pointers; `PI_BOT_EXT_*` are extension trust boundaries. Provider keys (`GEMINI_API_KEY`, `ANTHROPIC_API_KEY`, …) are
 * deliberately kept: the CLI needs its own login. Pattern-matched so future `PI_BOT_*` additions are covered by default.
 */
export function isPlatformOnlyEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  return (
    upper === 'PI_BOT_DATA' ||
    upper.startsWith('PI_BOT_') ||
    upper === 'PI_MODELS_PATH' ||
    upper === 'PI_ACP_CONFIG_PATH' ||
    upper === 'PI_MCP_CONFIG_PATH'
  );
}

/** The child environment of every ACP process: our own env minus platform-only keys, then the agent's `env`. */
export function buildAcpChildEnv(extraEnv?: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!isPlatformOnlyEnvKey(key)) env[key] = value;
  }
  for (const [key, value] of Object.entries(extraEnv ?? {})) {
    if (!isPlatformOnlyEnvKey(key)) env[key] = value;
  }
  return env;
}

type AcpChildProcess = ChildProcessByStdio<Writable, Readable, Readable>;

const removeCleanupHooks = new Set<(agentId: string) => void>();
const disableCleanupHooks = new Set<(agentId: string) => void>();
const closeAllCleanupHooks = new Set<() => void>();

export function registerAcpAuthCleanupHooks(hooks: {
  onRemoveAgent?: (agentId: string) => void;
  onDisableAgent?: (agentId: string) => void;
  onCloseAll?: () => void;
}): () => void {
  if (hooks.onRemoveAgent) removeCleanupHooks.add(hooks.onRemoveAgent);
  if (hooks.onDisableAgent) disableCleanupHooks.add(hooks.onDisableAgent);
  if (hooks.onCloseAll) closeAllCleanupHooks.add(hooks.onCloseAll);
  return () => {
    if (hooks.onRemoveAgent) removeCleanupHooks.delete(hooks.onRemoveAgent);
    if (hooks.onDisableAgent) disableCleanupHooks.delete(hooks.onDisableAgent);
    if (hooks.onCloseAll) closeAllCleanupHooks.delete(hooks.onCloseAll);
  };
}

function runHooks(hooks: Set<(agentId: string) => void>, agentId: string): void {
  for (const fn of hooks) {
    try {
      fn(agentId);
    } catch {
      // ignore cleanup hook failure
    }
  }
}

export class AcpClientError extends Error {
  readonly code: 'not_found' | 'disabled' | 'auth_required' | 'timeout' | 'cancelled' | 'runtime';

  constructor(
    code: AcpClientError['code'],
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'AcpClientError';
    this.code = code;
  }
}

export interface AcpTurnActivityControl {
  /** Reset the inactivity countdown after observable agent/protocol progress. */
  touch(): void;
  /** Pause the inactivity countdown while pi-bot itself holds a call (e.g. MCP tool/approval wait). */
  beginHold(): void;
  /** Release one external hold and re-arm the inactivity countdown once no holds remain. */
  endHold(): void;
}

export interface AcpClientManagerOptions {
  now?: () => number;
  idleTtlMs?: number;
  probeTimeoutMs?: number;
  /** Wall clock for `session/new` and `session/load` (default 45s). */
  sessionCreateTimeoutMs?: number;
  /** Idle-watchdog override in ms (primarily for fast deterministic tests). */
  promptIdleTimeoutMs?: number;
  /** Hard wall-clock ceiling for a single prompt turn in ms (default 4 hours). */
  maxTurnWallClockMs?: number;
  /** Upper bound on live warm sessions across all agents; the least recently used one is evicted first. */
  maxWarmSessions?: number;
  clientVersion?: string;
}

export type AcpPromptStreamEvent =
  | { type: 'text'; text: string }
  | { type: 'thinking'; text: string }
  | { type: 'usage'; used: number; size: number }
  | {
      type: 'tool_call';
      callId: string;
      title: string;
      name?: string;
      kind?: string;
      status?: string;
      rawInput?: unknown;
    }
  | {
      type: 'tool_call_update';
      callId: string;
      title?: string;
      name?: string;
      kind?: string;
      status?: string;
      rawInput?: unknown;
      output?: string;
      isError?: boolean;
    };

export interface AcpRunPromptInput {
  agentId: string;
  prompt: string;
  cwd: string;
  sessionId?: string;
  sessionScope?: string;
  model?: string;
  thinkingLevel?: string;
  timeoutSec?: number;
  maxWallClockSec?: number;
  systemPromptAppend?: string;
  mcpServers?: McpServer[];
  images?: Array<{ data: string; mimeType: string }>;
  onProgress?: (chunk: string) => void;
  onUpdate?: (event: AcpPromptStreamEvent) => void;
  bindActivity?: (control: AcpTurnActivityControl) => (() => void) | void;
  signal?: AbortSignal;
  customPath?: string;
}

export interface AcpRunPromptResult {
  sessionId: string;
  text: string;
  thinking?: string;
  stopReason: StopReason | string;
  toolCalls: string[];
  usage?: { used: number; size: number };
}

interface ParsedConfigChoices {
  models: AcpOptionChoiceView[];
  thinkingLevels: AcpOptionChoiceView[];
  modelConfigId?: string;
  thinkingConfigId?: string;
  currentModel?: string;
  currentThinkingLevel?: string;
}

const THINKING_FALLBACK_ORDER: Record<string, readonly string[]> = {
  max: ['xhigh', 'high', 'medium', 'low'],
  xhigh: ['high', 'medium', 'low'],
  high: ['medium', 'low'],
  medium: ['low', 'high'],
  low: ['minimal', 'medium'],
  minimal: ['low', 'off'],
  off: ['minimal', 'low'],
};

/**
 * `max` / `off` / `minimal` are **platform** thinking levels. An ACP agent speaks its own vocabulary
 * (`low`/`medium`/`high`/`xhigh`) and used to be sent the raw platform word — which either errored or silently did
 * nothing. Map ours to the closest ACP word *before* matching, so the raw word never goes out.
 */
const PLATFORM_ONLY_THINKING: Record<string, string> = {
  max: 'xhigh',
  off: 'low',
  minimal: 'low',
};

/**
 * 将请求的思考等级对齐到当前模型实际支持的选项；若不在支持列表内则按既定降级顺序回退，仍不匹配时返回 `undefined` 以跳过设置。
 */
export function resolveThinkingValue(
  requested: string,
  supported: readonly AcpOptionChoiceView[],
): string | undefined {
  const trimmed = requested.trim();
  if (!trimmed) return undefined;
  const lower = trimmed.toLowerCase();
  const normalized = PLATFORM_ONLY_THINKING[lower] ?? lower;
  const find = (value: string): AcpOptionChoiceView | undefined => {
    const wanted = value.toLowerCase();
    return supported.find((opt) => opt.id === value) ?? supported.find((opt) => opt.id.toLowerCase() === wanted);
  };
  // No advertised choices: send the normalized word, never the platform-only one.
  if (supported.length === 0) return normalized;

  const exact = find(normalized);
  if (exact) return exact.id;

  const fallbacks = THINKING_FALLBACK_ORDER[normalized] ?? [];
  for (const candidate of fallbacks) {
    // Fallback candidates are normalized too: a downgrade must not land on `minimal`/`off` either.
    const hit = find(PLATFORM_ONLY_THINKING[candidate] ?? candidate);
    if (hit) return hit.id;
  }
  return undefined;
}

interface ProbeSummary {
  connected: boolean;
  authenticated: boolean | 'unknown';
  needsAuth: boolean;
  agentInfo?: AcpAgentInfoView;
  authMethods: AcpAuthMethodView[];
  terminalEnvByMethod?: Record<string, Record<string, string>>;
  supportsLogout: boolean;
  supportsLoadSession: boolean;
  supportsCloseSession: boolean;
  models: AcpOptionChoiceView[];
  thinkingLevels: AcpOptionChoiceView[];
  error?: string;
  lastCheckedAt: number;
}

type PersistedProbeSummary = Omit<ProbeSummary, 'terminalEnvByMethod'>;

interface PersistedProbeCacheFile {
  version: 1;
  entries: Record<string, PersistedProbeSummary>;
}

function resolveProbeCachePath(customPath?: string): string {
  if (customPath) {
    const base = path.basename(customPath);
    if (base === 'acp.json' || base === 'acp.yaml' || base === 'acp.yml') {
      return path.join(path.dirname(customPath), 'acp-probe-cache.json');
    }
    return `${customPath}.probe-cache.json`;
  }
  return path.join(PATHS.data, 'acp-probe-cache.json');
}

function sanitizeOptionChoices(raw: unknown): AcpOptionChoiceView[] {
  if (!Array.isArray(raw)) return [];
  const out: AcpOptionChoiceView[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.id !== 'string' || !rec.id) continue;
    out.push({
      id: rec.id,
      name: typeof rec.name === 'string' && rec.name ? rec.name : rec.id,
    });
  }
  return out;
}

function sanitizeAuthMethods(raw: unknown): AcpAuthMethodView[] {
  if (!Array.isArray(raw)) return [];
  const out: AcpAuthMethodView[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.id !== 'string' || !rec.id) continue;
    const type: 'agent' | 'terminal' = rec.type === 'terminal' ? 'terminal' : 'agent';
    const args = Array.isArray(rec.args)
      ? rec.args.filter((a): a is string => typeof a === 'string')
      : undefined;
    out.push({
      id: rec.id,
      name: typeof rec.name === 'string' && rec.name ? rec.name : rec.id,
      type,
      ...(typeof rec.description === 'string' ? { description: rec.description } : {}),
      ...(args && args.length > 0 ? { args } : {}),
    });
  }
  return out;
}

function sanitizePersistedEntry(raw: unknown): PersistedProbeSummary | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const rec = raw as Record<string, unknown>;
  if (typeof rec.connected !== 'boolean' || typeof rec.needsAuth !== 'boolean') return undefined;
  if (typeof rec.lastCheckedAt !== 'number' || !Number.isFinite(rec.lastCheckedAt)) return undefined;
  const authenticated =
    rec.authenticated === true || rec.authenticated === false ? rec.authenticated : 'unknown';
  const rawInfo = rec.agentInfo && typeof rec.agentInfo === 'object' ? (rec.agentInfo as Record<string, unknown>) : undefined;
  const agentInfo: AcpAgentInfoView | undefined = rawInfo
    ? {
        ...(typeof rawInfo.name === 'string' ? { name: rawInfo.name } : {}),
        ...(typeof rawInfo.title === 'string' ? { title: rawInfo.title } : {}),
        ...(typeof rawInfo.version === 'string' ? { version: rawInfo.version } : {}),
      }
    : undefined;
  const hasAgentInfo = Boolean(agentInfo && (agentInfo.name || agentInfo.title || agentInfo.version));
  return {
    connected: rec.connected,
    authenticated,
    needsAuth: rec.needsAuth,
    ...(hasAgentInfo ? { agentInfo } : {}),
    authMethods: sanitizeAuthMethods(rec.authMethods),
    supportsLogout: Boolean(rec.supportsLogout),
    supportsLoadSession: Boolean(rec.supportsLoadSession),
    supportsCloseSession: Boolean(rec.supportsCloseSession),
    models: sanitizeOptionChoices(rec.models),
    thinkingLevels: sanitizeOptionChoices(rec.thinkingLevels),
    ...(typeof rec.error === 'string' ? { error: rec.error } : {}),
    lastCheckedAt: rec.lastCheckedAt,
  };
}

function toPersistedProbeSummary(summary: ProbeSummary): PersistedProbeSummary {
  const { terminalEnvByMethod: _omitted, ...rest } = summary;
  return rest;
}

function readProbeCache(cachePath: string): Record<string, PersistedProbeSummary> {
  try {
    if (!fs.existsSync(cachePath)) return {};
    const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8')) as Partial<PersistedProbeCacheFile>;
    if (!parsed || parsed.version !== 1 || !parsed.entries || typeof parsed.entries !== 'object') {
      return {};
    }
    const out: Record<string, PersistedProbeSummary> = {};
    for (const [id, entry] of Object.entries(parsed.entries)) {
      const sanitized = sanitizePersistedEntry(entry);
      if (sanitized) out[id] = sanitized;
    }
    return out;
  } catch {
    return {};
  }
}

function writeProbeCacheAtomically(cachePath: string, entries: Record<string, PersistedProbeSummary>): void {
  try {
    const dir = path.dirname(cachePath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const payload: PersistedProbeCacheFile = { version: 1, entries };
    const tmp = `${cachePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, cachePath);
  } catch (error) {
    log.warn(`写入 ACP 探测缓存失败 (${cachePath}):`, error);
  }
}

/**
 * Probe-cache writes are coalesced (500ms): a running session emits `config_option_update` notifications that each used
 * to rewrite the whole JSON file. Buffered per cache path and merged into the file on flush, so concurrent agents do not
 * clobber each other's keys either.
 */
const PROBE_CACHE_FLUSH_MS = 500;
const pendingProbeWrites = new Map<string, Map<string, PersistedProbeSummary>>();
let probeFlushTimer: ReturnType<typeof setTimeout> | undefined;

function flushProbeCacheWrites(): void {
  probeFlushTimer = undefined;
  const pending = new Map(pendingProbeWrites);
  pendingProbeWrites.clear();
  for (const [cachePath, entries] of pending) {
    try {
      const onDisk = readProbeCache(cachePath);
      for (const [agentId, summary] of entries) onDisk[agentId] = summary;
      writeProbeCacheAtomically(cachePath, onDisk);
    } catch (error) {
      log.warn(`ACP probe cache write failed (${cachePath})`, error);
    }
  }
}

/** Write everything still buffered right now (explicit probes, shutdown, tests). */
export function flushAcpProbeCache(): void {
  if (probeFlushTimer) {
    clearTimeout(probeFlushTimer);
    probeFlushTimer = undefined;
  }
  flushProbeCacheWrites();
}

function persistProbeSummary(customPath: string | undefined, agentId: string, summary: ProbeSummary): void {
  const cachePath = resolveProbeCachePath(customPath);
  let bucket = pendingProbeWrites.get(cachePath);
  if (!bucket) {
    bucket = new Map<string, PersistedProbeSummary>();
    pendingProbeWrites.set(cachePath, bucket);
  }
  bucket.set(agentId, toPersistedProbeSummary(summary));
  if (!probeFlushTimer) {
    probeFlushTimer = setTimeout(flushProbeCacheWrites, PROBE_CACHE_FLUSH_MS);
    probeFlushTimer.unref?.();
  }
}

function deletePersistedProbeSummary(customPath: string | undefined, agentId: string): void {
  const cachePath = resolveProbeCachePath(customPath);
  // Drop a buffered summary too, otherwise the pending flush would resurrect the deleted agent.
  pendingProbeWrites.get(cachePath)?.delete(agentId);
  if (!fs.existsSync(cachePath)) return;
  const entries = readProbeCache(cachePath);
  if (!(agentId in entries)) return;
  delete entries[agentId];
  writeProbeCacheAtomically(cachePath, entries);
}

interface WarmSessionEntry {
  key: string;
  agentId: string;
  sessionId: string;
  cwd: string;
  customPath?: string;
  child: AcpChildProcess;
  connection: ClientConnection;
  init: InitializeResponse;
  modelConfigId?: string;
  thinkingConfigId?: string;
  models: AcpOptionChoiceView[];
  thinkingLevels: AcpOptionChoiceView[];
  initialModel?: string;
  initialThinkingLevel?: string;
  appliedModel?: string;
  appliedThinkingLevel?: string;
  supportsCloseSession: boolean;
  pendingSystemPromptFallback?: string;
  lastUsedAt: number;
  idleTimer?: ReturnType<typeof setTimeout>;
  tail: Promise<void>;
  activeListener?: (notification: SessionNotification) => void;
  activeActivity?: () => void;
  permissionMode: AcpPermissionMode;
}

interface SpawnedConnection {
  child: AcpChildProcess;
  connection: ClientConnection;
  init: InitializeResponse;
  stderrTail: () => string;
  close: () => Promise<void>;
}

function isAuthRequiredError(error: unknown): boolean {
  if (error instanceof RequestError && error.code === -32000) return true;
  if (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === -32000
  ) {
    return true;
  }
  const msg = error instanceof Error ? error.message : String(error);
  return /authentication required|auth_required|unauthenticated|not logged in|please sign in/i.test(
    msg,
  );
}

function errorMessageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function mapAuthMethods(raw?: AuthMethod[]): {
  views: AcpAuthMethodView[];
  terminalEnvByMethod: Record<string, Record<string, string>>;
} {
  if (!Array.isArray(raw)) return { views: [], terminalEnvByMethod: {} };
  const views: AcpAuthMethodView[] = [];
  const terminalEnvByMethod: Record<string, Record<string, string>> = {};
  for (const method of raw) {
    if (!method || typeof method !== 'object' || typeof method.id !== 'string') continue;
    const isTerminal = 'type' in method && method.type === 'terminal';
    views.push({
      id: method.id,
      name: typeof method.name === 'string' && method.name ? method.name : method.id,
      ...(typeof method.description === 'string' && method.description
        ? { description: method.description }
        : {}),
      type: isTerminal ? 'terminal' : 'agent',
      ...(isTerminal && Array.isArray(method.args) ? { args: [...method.args] } : {}),
    });
    if (isTerminal && method.env && typeof method.env === 'object') {
      terminalEnvByMethod[method.id] = { ...method.env };
    }
  }
  return { views, terminalEnvByMethod };
}

function flattenSelectOptions(
  options: Array<SessionConfigSelectOption> | Array<SessionConfigSelectGroup>,
): AcpOptionChoiceView[] {
  const out: AcpOptionChoiceView[] = [];
  for (const item of options) {
    if (!item || typeof item !== 'object') continue;
    if ('options' in item && Array.isArray(item.options)) {
      for (const child of item.options) {
        if (child && typeof child.value === 'string') {
          out.push({ id: child.value, name: child.name || child.value });
        }
      }
    } else if ('value' in item && typeof item.value === 'string') {
      out.push({ id: item.value, name: item.name || item.value });
    }
  }
  return out;
}

function parseConfigOptions(configOptions?: Array<SessionConfigOption> | null): ParsedConfigChoices {
  const result: ParsedConfigChoices = { models: [], thinkingLevels: [] };
  if (!Array.isArray(configOptions)) return result;

  for (const opt of configOptions) {
    if (!opt || typeof opt !== 'object' || opt.type !== 'select') continue;
    const idLower = opt.id.toLowerCase();
    const cat = typeof opt.category === 'string' ? opt.category.toLowerCase() : '';
    const choices = flattenSelectOptions(opt.options);
    const currentValue =
      typeof opt.currentValue === 'string' && opt.currentValue ? opt.currentValue : undefined;
    if (cat === 'model' || (!result.modelConfigId && idLower.includes('model'))) {
      result.modelConfigId = opt.id;
      result.models = choices;
      result.currentModel = currentValue;
    } else if (
      cat === 'thought_level' ||
      (!result.thinkingConfigId && /thought|think|effort/.test(idLower))
    ) {
      result.thinkingConfigId = opt.id;
      result.thinkingLevels = choices;
      result.currentThinkingLevel = currentValue;
    }
  }
  return result;
}

export function selectPermissionOutcome(
  mode: AcpPermissionMode,
  toolKind: string | null | undefined,
  options: PermissionOption[],
): RequestPermissionResponse {
  const pickByKinds = (kinds: string[]): PermissionOption | undefined => {
    for (const kind of kinds) {
      const hit = options.find((opt) => opt.kind === kind);
      if (hit) return hit;
    }
    return undefined;
  };

  if (mode === 'auto_allow') {
    const chosen = pickByKinds(['allow_once', 'allow_always']);
    if (chosen) return { outcome: { outcome: 'selected', optionId: chosen.optionId } };
    return { outcome: { outcome: 'cancelled' } };
  }

  if (mode === 'read_only') {
    const isReadOnly = typeof toolKind === 'string' && READ_ONLY_TOOL_KINDS.has(toolKind);
    const chosen = isReadOnly
      ? pickByKinds(['allow_once', 'allow_always'])
      : pickByKinds(['reject_once', 'reject_always']);
    if (chosen) return { outcome: { outcome: 'selected', optionId: chosen.optionId } };
    return { outcome: { outcome: 'cancelled' } };
  }

  const rejected = pickByKinds(['reject_once', 'reject_always']);
  if (rejected) return { outcome: { outcome: 'selected', optionId: rejected.optionId } };
  return { outcome: { outcome: 'cancelled' } };
}

function createSpawnErrorMessage(command: string, error: unknown, stderr: string): string {
  const errObj = error as { code?: string; message?: string };
  if (errObj?.code === 'ENOENT') {
    return `找不到命令 "${command}"，请确认对应 CLI 已安装并位于 PATH 中（或填写绝对路径）`;
  }
  const base = errorMessageOf(error);
  const tail = stderr.trim();
  return tail && !base.includes(tail) ? `${base} (${tail.slice(-300)})` : base;
}

function buildStatusView(
  id: string,
  config: AcpAgentConfig,
  probe?: ProbeSummary,
): AcpAgentStatus {
  const enabled = config.enabled !== false;
  return {
    id,
    name: config.name?.trim() || id,
    ...(config.description ? { description: config.description } : {}),
    command: config.command,
    args: [...(config.args ?? [])],
    ...(config.cwd ? { cwd: config.cwd } : {}),
    envKeys: Object.keys(config.env ?? {}).sort(),
    ...(config.defaultModel ? { defaultModel: config.defaultModel } : {}),
    ...(config.defaultThinkingLevel ? { defaultThinkingLevel: config.defaultThinkingLevel } : {}),
    permissionMode: config.permissionMode ?? 'auto_allow',
    timeoutSec: config.timeoutSec ?? ACP_DEFAULT_TIMEOUT_SEC,
    enabled,
    connected: enabled && Boolean(probe?.connected),
    authenticated: enabled ? (probe?.authenticated ?? 'unknown') : 'unknown',
    needsAuth: enabled && Boolean(probe?.needsAuth),
    ...(probe?.agentInfo ? { agentInfo: probe.agentInfo } : {}),
    authMethods: probe?.authMethods ?? [],
    supportsLogout: Boolean(probe?.supportsLogout),
    supportsLoadSession: Boolean(probe?.supportsLoadSession),
    models: probe?.models ?? [],
    thinkingLevels: probe?.thinkingLevels ?? [],
    ...(probe?.error ? { error: probe.error } : {}),
    ...(probe?.lastCheckedAt !== undefined ? { lastCheckedAt: probe.lastCheckedAt } : {}),
  };
}

function appendBounded(current: string, chunk: string, maxLen: number): string {
  const next = current + chunk;
  return next.length > maxLen ? next.slice(-maxLen) : next;
}

function createTimeoutControl(ms: number): { signal: AbortSignal; clear: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  timer.unref?.();
  return {
    signal: controller.signal,
    clear: () => clearTimeout(timer),
  };
}

async function runWithTimeout<T>(
  ms: number,
  fn: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const timeout = createTimeoutControl(ms);
  try {
    return await fn(timeout.signal);
  } finally {
    timeout.clear();
  }
}

type TurnTimeoutReason = 'idle' | 'wall_clock';

interface TurnTimeoutWatchdog extends AcpTurnActivityControl {
  signal: AbortSignal;
  reason(): TurnTimeoutReason | undefined;
  dispose(): void;
}

function formatTimeoutDuration(ms: number): string {
  return ms >= 1000 ? `${Math.round(ms / 1000)} 秒` : `${ms} 毫秒`;
}

/**
 * Coordinates two distinct turn timeouts:
 * - An activity-renewed idle timer (paused only while pi-bot itself holds the call via `beginHold`/`endHold`)
 * - An unpausable wall-clock cap so an endless output loop still terminates cleanly.
 */
function createTurnTimeoutWatchdog(
  idleTimeoutMs: number,
  maxWallClockMs: number,
): TurnTimeoutWatchdog {
  const controller = new AbortController();
  let timedOutReason: TurnTimeoutReason | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let wallTimer: ReturnType<typeof setTimeout> | undefined;
  let holdCount = 0;
  let disposed = false;

  const clearIdle = () => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
  };

  const trip = (reason: TurnTimeoutReason) => {
    if (disposed || timedOutReason) return;
    timedOutReason = reason;
    clearIdle();
    if (wallTimer) {
      clearTimeout(wallTimer);
      wallTimer = undefined;
    }
    controller.abort();
  };

  const armIdle = () => {
    clearIdle();
    if (disposed || timedOutReason || holdCount > 0) return;
    idleTimer = setTimeout(() => {
      trip('idle');
    }, idleTimeoutMs);
    idleTimer.unref?.();
  };

  wallTimer = setTimeout(() => {
    trip('wall_clock');
  }, maxWallClockMs);
  wallTimer.unref?.();
  armIdle();

  return {
    signal: controller.signal,
    reason: () => timedOutReason,
    touch() {
      if (disposed || timedOutReason || holdCount > 0) return;
      armIdle();
    },
    beginHold() {
      if (disposed || timedOutReason) return;
      holdCount += 1;
      clearIdle();
    },
    endHold() {
      if (holdCount <= 0) return;
      holdCount -= 1;
      if (holdCount === 0) armIdle();
    },
    dispose() {
      disposed = true;
      clearIdle();
      if (wallTimer) {
        clearTimeout(wallTimer);
        wallTimer = undefined;
      }
    },
  };
}

/**
 * The effective prompt timeout: the caller's value (possibly model-supplied via `acp_run.timeout`) clamped to
 * `1..ACP_MAX_TIMEOUT_SEC`; the agent's configured timeout is only the default.
 */
export function resolvePromptTimeoutSec(
  requestedSec: number | undefined,
  configuredSec: number | undefined,
): number {
  const requested =
    requestedSec !== undefined && Number.isFinite(requestedSec) ? Math.floor(requestedSec) : undefined;
  return Math.min(
    ACP_MAX_TIMEOUT_SEC,
    Math.max(1, requested ?? configuredSec ?? ACP_DEFAULT_TIMEOUT_SEC),
  );
}

/**
 * Signals the child's **whole process group**. Spawned with `detached: true` it is its own group leader, so `kill(-pid)`
 * reaches `npx`/shell wrappers and every process they forked — killing only the direct child used to leave the real
 * agent (and its file watchers) behind. Windows has no negative-pid semantics; there we fall back to the direct child.
 */
export function killAcpProcessGroup(
  child: { pid?: number; kill(signal?: NodeJS.Signals | number): boolean },
  signal: NodeJS.Signals,
): void {
  const pid = child.pid;
  if (pid && process.platform !== 'win32') {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      // group already gone, or the child was not a group leader: fall through
    }
  }
  try {
    child.kill(signal);
  } catch {
    // ignore
  }
}

async function terminateProcess(child: AcpChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  try {
    child.stdin.end();
  } catch {
    // ignore
  }
  await new Promise<void>((resolve) => {
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      if (killTimer) clearTimeout(killTimer);
      resolve();
    };
    child.once('exit', done);
    if (child.pid === undefined) {
      done();
      return;
    }
    killAcpProcessGroup(child, 'SIGTERM');
    killTimer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        killAcpProcessGroup(child, 'SIGKILL');
      }
      done();
    }, 1000);
    killTimer.unref?.();
  });
}

function resolveWindowOrder(win?: string): number {
  const lower = (win || '').trim().toLowerCase();
  if (lower === '5h' || lower === '5_hour') return 0;
  if (lower === 'weekly' || lower === 'week' || lower === '7d') return 1;
  return 2;
}

export function buildUsageCommandArgs(agentArgs: readonly string[]): string[] {
  const filtered: string[] = [];
  for (let i = 0; i < agentArgs.length; i += 1) {
    const arg = agentArgs[i]!;
    if (i === 0 && arg === 'acp') continue;
    if (arg === '--stdio' || arg === '--worker' || arg === '--process-per-session') continue;
    filtered.push(arg);
  }
  return [...filtered, '--print', '/usage', '--output-format', 'json'];
}

function tryParseUsageObject(raw: string): Record<string, unknown> | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    const lines = trimmed.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i]?.trim();
      if (!line || !line.startsWith('{')) continue;
      try {
        const parsed = JSON.parse(line) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        // continue scanning
      }
    }
  }
  return undefined;
}

export function parseAcpUsageJson(
  agentId: string,
  stdout: string,
  checkedAt: number,
): AcpUsageView {
  const root = tryParseUsageObject(stdout);
  if (!root) {
    throw new AcpClientError('runtime', '无法解析 CLI 额度输出（非有效 JSON）');
  }
  if (typeof root.status === 'string' && root.status !== 'SUCCESS') {
    const errText =
      typeof root.error === 'string' && root.error.trim()
        ? root.error.trim()
        : typeof root.response === 'string' && root.response.trim()
          ? root.response.trim()
          : `状态 ${root.status}`;
    if (isAuthLikeText(errText)) {
      throw new AcpClientError('auth_required', ACP_AUTH_REQUIRED_MESSAGE);
    }
    throw new AcpClientError('runtime', `查询额度失败：${errText}`);
  }
  const cmd = root.command && typeof root.command === 'object' ? (root.command as Record<string, unknown>) : undefined;
  const data = cmd?.data && typeof cmd.data === 'object' ? (cmd.data as Record<string, unknown>) : undefined;
  if (!data || !Array.isArray(data.groups)) {
    throw new AcpClientError('runtime', 'CLI 输出缺少订阅额度数据');
  }

  const groups: AcpUsageGroupView[] = [];
  for (const rawGroup of data.groups) {
    if (!rawGroup || typeof rawGroup !== 'object') continue;
    const g = rawGroup as Record<string, unknown>;
    const groupName = typeof g.name === 'string' && g.name.trim() ? g.name.trim() : '默认配额';
    const rawBuckets = Array.isArray(g.buckets) ? g.buckets : [];
    const indexedBuckets: Array<{ order: number; bucket: AcpUsageBucketView }> = [];

    for (let idx = 0; idx < rawBuckets.length; idx += 1) {
      const rawBucket = rawBuckets[idx];
      if (!rawBucket || typeof rawBucket !== 'object') continue;
      const b = rawBucket as Record<string, unknown>;
      const rawFraction =
        typeof b.remaining_fraction === 'number'
          ? b.remaining_fraction
          : typeof b.remainingFraction === 'number'
            ? b.remainingFraction
            : NaN;
      if (!Number.isFinite(rawFraction)) continue;
      const clamped = Math.min(1, Math.max(0, rawFraction));
      const win = typeof b.window === 'string' && b.window.trim() ? b.window.trim() : undefined;
      const resetTime =
        typeof b.reset_time === 'string' && b.reset_time.trim()
          ? b.reset_time.trim()
          : typeof b.resetTime === 'string' && b.resetTime.trim()
            ? b.resetTime.trim()
            : undefined;
      indexedBuckets.push({
        order: idx,
        bucket: {
          id: typeof b.id === 'string' && b.id.trim() ? b.id.trim() : `${groupName}-${idx}`,
          name: typeof b.name === 'string' && b.name.trim() ? b.name.trim() : win ?? `bucket-${idx}`,
          ...(typeof b.description === 'string' && b.description.trim()
            ? { description: b.description.trim() }
            : {}),
          ...(win ? { window: win } : {}),
          remainingFraction: clamped,
          ...(resetTime ? { resetTime } : {}),
        },
      });
    }

    indexedBuckets.sort((a, b) => {
      const diff = resolveWindowOrder(a.bucket.window) - resolveWindowOrder(b.bucket.window);
      return diff !== 0 ? diff : a.order - b.order;
    });

    groups.push({
      name: groupName,
      ...(typeof g.description === 'string' && g.description.trim()
        ? { description: g.description.trim() }
        : {}),
      buckets: indexedBuckets.map((entry) => entry.bucket),
    });
  }

  return {
    agentId,
    ...(typeof data.description === 'string' && data.description.trim()
      ? { description: data.description.trim() }
      : {}),
    groups,
    checkedAt,
  };
}

function isAuthLikeText(text: string): boolean {
  const lower = text.toLowerCase();
  return (
    lower.includes('auth') ||
    lower.includes('login') ||
    lower.includes('unauthenticated') ||
    lower.includes('unauthorized') ||
    lower.includes('-32000')
  );
}

const MAX_USAGE_STDOUT_BYTES = 256 * 1024;

export class AcpClientManager {
  private readonly now: () => number;
  private readonly idleTtlMs: number;
  private readonly probeTimeoutMs: number;
  private readonly sessionCreateTimeoutMs: number;
  private readonly promptIdleTimeoutMs: number | undefined;
  private readonly maxTurnWallClockMs: number;
  private readonly maxWarmSessions: number;
  private readonly clientVersion: string;
  private readonly statusCache = new Map<string, ProbeSummary>();
  private readonly warmSessions = new Map<string, WarmSessionEntry>();
  private readonly inFlightProbes = new Map<string, Promise<AcpAgentStatus>>();
  private readonly inFlightUsage = new Map<string, Promise<AcpUsageView>>();

  constructor(options: AcpClientManagerOptions = {}) {
    this.now = options.now ?? Date.now;
    this.idleTtlMs = options.idleTtlMs ?? DEFAULT_IDLE_TTL_MS;
    this.probeTimeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
    this.sessionCreateTimeoutMs = options.sessionCreateTimeoutMs ?? SESSION_CREATE_TIMEOUT_MS;
    this.promptIdleTimeoutMs =
      options.promptIdleTimeoutMs !== undefined && Number.isFinite(options.promptIdleTimeoutMs) && options.promptIdleTimeoutMs > 0
        ? Math.floor(options.promptIdleTimeoutMs)
        : undefined;
    this.maxTurnWallClockMs =
      options.maxTurnWallClockMs !== undefined && Number.isFinite(options.maxTurnWallClockMs) && options.maxTurnWallClockMs > 0
        ? Math.floor(options.maxTurnWallClockMs)
        : ACP_MAX_TURN_WALL_CLOCK_SEC * 1000;
    this.maxWarmSessions = Math.max(1, options.maxWarmSessions ?? DEFAULT_MAX_WARM_SESSIONS);
    this.clientVersion = options.clientVersion ?? '1.0.0';
  }

  getCachedAuthMethods(agentId: string): AcpAuthMethodView[] {
    return this.statusCache.get(agentId)?.authMethods ?? [];
  }

  getCachedTerminalEnv(agentId: string, methodId: string): Record<string, string> | undefined {
    return this.statusCache.get(agentId)?.terminalEnvByMethod?.[methodId];
  }

  /**
   * The working directory of an ACP child process. A configured path must exist and be a directory; a wrong path is an
   * error, never a silent `process.cwd()` (that used to hand the server's own repo to an external CLI). Only when
   * nothing is configured at all do we fall back to a neutral scratch dir — `session/new` requires one, and probing an
   * agent before its first edit must stay possible.
   */
  private resolveWorkingDir(preferred?: string): string {
    const wanted = preferred?.trim();
    if (!wanted) {
      const fallback = path.join(os.tmpdir(), 'pi-bot-acp');
      try {
        fs.mkdirSync(fallback, { recursive: true });
      } catch {
        return os.tmpdir();
      }
      return fallback;
    }
    if (!path.isAbsolute(wanted)) {
      throw new AcpClientError('runtime', `ACP 工作目录必须是绝对路径：${wanted}`);
    }
    let stat: fs.Stats;
    try {
      stat = fs.statSync(wanted);
    } catch {
      throw new AcpClientError('runtime', `ACP 工作目录不存在：${wanted}`);
    }
    if (!stat.isDirectory()) {
      throw new AcpClientError('runtime', `ACP 工作目录不是目录：${wanted}`);
    }
    return wanted;
  }

  async spawnAndInitialize(
    config: AcpAgentConfig,
    options: {
      cwd?: string;
      permissionMode?: AcpPermissionMode;
      onUpdate?: (notification: SessionNotification) => void;
      onPermissionRequest?: (sessionId: string) => void;
      signal?: AbortSignal;
      timeoutMs?: number;
    } = {},
  ): Promise<SpawnedConnection> {
    const cwd = this.resolveWorkingDir(options.cwd ?? config.cwd);
    const child = spawn(config.command, config.args ?? [], {
      cwd,
      env: buildAcpChildEnv(config.env),
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      // Windows 上不加这个，每启动一次 ACP 子进程就弹一个控制台窗口。
      windowsHide: true,
      // Its own process group, so `terminateProcess` can kill a wrapper together with everything it forked.
      detached: process.platform !== 'win32',
    }) as AcpChildProcess;

    let stderrBuf = '';
    child.stderr.on('data', (chunk: Buffer | string) => {
      stderrBuf = appendBounded(stderrBuf, chunk.toString(), MAX_STDERR_BYTES);
    });
    child.stdin.on('error', () => {
      // Ignore EPIPE when child exits mid-write
    });

    const spawnExitPromise = new Promise<never>((_resolve, reject) => {
      child.once('error', (err) => reject(err));
      child.once('exit', (code, signal) => {
        reject(
          new Error(
            `ACP 进程已提前退出（code=${code ?? 'null'}, signal=${signal ?? 'null'}）${stderrBuf.trim() ? `: ${stderrBuf.trim().slice(-300)}` : ''}`,
          ),
        );
      });
    });
    // Prevent unhandled rejection if exit happens after init succeeds
    spawnExitPromise.catch(() => {});

    const permissionMode = options.permissionMode ?? config.permissionMode ?? 'auto_allow';
    const app = client({ name: 'pi-bot-acp-client' })
      .onRequest(CLIENT_METHODS.session_request_permission, async (ctx) => {
        options.onPermissionRequest?.(ctx.params.sessionId);
        return selectPermissionOutcome(
          permissionMode,
          ctx.params.toolCall?.kind,
          ctx.params.options ?? [],
        );
      })
      .onNotification(CLIENT_METHODS.session_update, (ctx) => {
        options.onUpdate?.(ctx.params);
      });

    const stream = ndJsonStream(
      Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
    );
    const connection = app.connect(stream);

    const close = async () => {
      try {
        connection.close();
      } catch {
        // ignore
      }
      await terminateProcess(child);
    };

    const timeout =
      options.timeoutMs !== undefined ? createTimeoutControl(options.timeoutMs) : undefined;
    const combinedSignal =
      options.signal && timeout
        ? AbortSignal.any([options.signal, timeout.signal])
        : options.signal ?? timeout?.signal;

    try {
      const init = await Promise.race([
        connection.agent.request(
          AGENT_METHODS.initialize,
          {
            protocolVersion: PROTOCOL_VERSION,
            clientCapabilities: { auth: { terminal: true } },
            clientInfo: { name: 'pi-bot', version: this.clientVersion },
          },
          combinedSignal ? { cancellationSignal: combinedSignal, stopWaitingOnCancel: true } : undefined,
        ),
        spawnExitPromise,
      ]);
      return {
        child,
        connection,
        init,
        stderrTail: () => stderrBuf,
        close,
      };
    } catch (error) {
      await close();
      throw new AcpClientError(
        isAuthRequiredError(error) ? 'auth_required' : 'runtime',
        createSpawnErrorMessage(config.command, error, stderrBuf),
        { cause: error },
      );
    } finally {
      timeout?.clear();
    }
  }

  async discoverAuthMethods(
    id: string,
    customPath?: string,
  ): Promise<{ config: AcpAgentConfig; authMethods: AcpAuthMethodView[]; supportsLogout: boolean }> {
    const file = loadAcpConfig(customPath);
    const config = file.acpAgents?.[id];
    if (!config) {
      throw new AcpClientError('not_found', `ACP 智能体 "${id}" 不存在`);
    }
    const spawned = await this.spawnAndInitialize(config, { timeoutMs: this.probeTimeoutMs });
    try {
      const mapped = mapAuthMethods(spawned.init.authMethods);
      const authMethods = mapped.views;
      const supportsLogout = Boolean(spawned.init.agentCapabilities?.auth?.logout);
      const prev = this.statusCache.get(id);
      this.statusCache.set(id, {
        connected: true,
        authenticated: prev?.authenticated ?? 'unknown',
        needsAuth: prev?.needsAuth ?? false,
        ...(spawned.init.agentInfo
          ? {
              agentInfo: {
                name: spawned.init.agentInfo.name,
                ...(spawned.init.agentInfo.title ? { title: spawned.init.agentInfo.title } : {}),
                version: spawned.init.agentInfo.version,
              },
            }
          : {}),
        authMethods,
        terminalEnvByMethod: mapped.terminalEnvByMethod,
        supportsLogout,
        supportsLoadSession: Boolean(spawned.init.agentCapabilities?.loadSession),
        supportsCloseSession: Boolean(spawned.init.agentCapabilities?.sessionCapabilities?.close),
        models: prev?.models ?? [],
        thinkingLevels: prev?.thinkingLevels ?? [],
        lastCheckedAt: this.now(),
      });
      return { config, authMethods, supportsLogout };
    } finally {
      await spawned.close();
    }
  }

  private syncStatusFromSession(
    agentId: string,
    init: InitializeResponse,
    parsed: ParsedConfigChoices,
    supportsLoadSession = Boolean(init.agentCapabilities?.loadSession),
    supportsCloseSession = Boolean(init.agentCapabilities?.sessionCapabilities?.close),
    customPath?: string,
  ): void {
    const prev = this.statusCache.get(agentId);
    const mapped = mapAuthMethods(init.authMethods);
    const nextSummary: ProbeSummary = {
      connected: true,
      authenticated: true,
      needsAuth: false,
      ...(init.agentInfo
        ? {
            agentInfo: {
              name: init.agentInfo.name,
              ...(init.agentInfo.title ? { title: init.agentInfo.title } : {}),
              version: init.agentInfo.version,
            },
          }
        : prev?.agentInfo
          ? { agentInfo: prev.agentInfo }
          : {}),
      authMethods: mapped.views.length > 0 ? mapped.views : prev?.authMethods ?? [],
      terminalEnvByMethod:
        Object.keys(mapped.terminalEnvByMethod).length > 0
          ? mapped.terminalEnvByMethod
          : prev?.terminalEnvByMethod,
      supportsLogout: Boolean(init.agentCapabilities?.auth?.logout) || Boolean(prev?.supportsLogout),
      supportsLoadSession,
      supportsCloseSession,
      models:
        prev?.authenticated === true && prev.models.length > 0
          ? prev.models
          : parsed.models.length > 0
            ? parsed.models
            : prev?.models ?? [],
      thinkingLevels:
        prev?.authenticated === true && prev.thinkingLevels.length > 0
          ? prev.thinkingLevels
          : parsed.thinkingLevels.length > 0
            ? parsed.thinkingLevels
            : prev?.thinkingLevels ?? [],
      lastCheckedAt: this.now(),
    };
    this.statusCache.set(agentId, nextSummary);
    persistProbeSummary(customPath, agentId, nextSummary);
  }

  async probeAgent(id: string, customPath?: string): Promise<AcpAgentStatus> {
    const probeKey = `${customPath ?? ''}::${id}`;
    const existing = this.inFlightProbes.get(probeKey);
    if (existing) return existing;

    const pending = this.probeAgentOnce(id, customPath).finally(() => {
      if (this.inFlightProbes.get(probeKey) === pending) {
        this.inFlightProbes.delete(probeKey);
      }
      // An explicit probe is a user-visible action: make its cache write durable before answering, instead of waiting
      // for the 500ms coalescing window (the chatty in-run updates are what the batching is for).
      flushAcpProbeCache();
    });
    this.inFlightProbes.set(probeKey, pending);
    return pending;
  }

  fetchUsage(id: string, customPath?: string): Promise<AcpUsageView> {
    const usageKey = `${customPath ?? ''}::${id}`;
    const existing = this.inFlightUsage.get(usageKey);
    if (existing) return existing;

    const pending = this.fetchUsageOnce(id, customPath).finally(() => {
      if (this.inFlightUsage.get(usageKey) === pending) {
        this.inFlightUsage.delete(usageKey);
      }
    });
    this.inFlightUsage.set(usageKey, pending);
    return pending;
  }

  private async fetchUsageOnce(id: string, customPath?: string): Promise<AcpUsageView> {
    const file = loadAcpConfig(customPath);
    const config = file.acpAgents?.[id];
    if (!config) {
      throw new AcpClientError('not_found', `ACP 智能体 "${id}" 不存在`);
    }
    if (config.enabled === false) {
      throw new AcpClientError('disabled', `ACP 智能体 "${id}" 已停用`);
    }

    const cwd = this.resolveWorkingDir(config.cwd);
    const usageArgs = buildUsageCommandArgs(config.args ?? []);
    const env = { ...process.env, ...config.env };

    return await new Promise<AcpUsageView>((resolve, reject) => {
      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(config.command, usageArgs, {
          cwd,
          env,
          stdio: ['ignore', 'pipe', 'pipe'],
          shell: false,
          windowsHide: true,
        });
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') {
          reject(new AcpClientError('runtime', `找不到命令 "${config.command}"，请确认已安装并在 PATH 中`, { cause: err }));
        } else {
          reject(new AcpClientError('runtime', errorMessageOf(err), { cause: err }));
        }
        return;
      }

      let stdout = '';
      let stderr = '';
      let settled = false;
      let timedOut = false;

      const killChild = () => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
        const forceTimer = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) {
            try {
              child.kill('SIGKILL');
            } catch {
              // ignore
            }
          }
        }, 800);
        forceTimer.unref?.();
      };

      const timeoutTimer = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        killChild();
        settled = true;
        reject(new AcpClientError('timeout', `查询 ACP 订阅额度超时 (${Math.round(this.probeTimeoutMs / 1000)}s)`));
      }, this.probeTimeoutMs);
      timeoutTimer.unref?.();

      child.stdout?.on('data', (chunk: Buffer | string) => {
        if (stdout.length >= MAX_USAGE_STDOUT_BYTES) return;
        stdout += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        if (stdout.length > MAX_USAGE_STDOUT_BYTES) {
          stdout = stdout.slice(0, MAX_USAGE_STDOUT_BYTES);
        }
      });

      child.stderr?.on('data', (chunk: Buffer | string) => {
        if (stderr.length >= MAX_STDERR_BYTES) return;
        stderr += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        if (stderr.length > MAX_STDERR_BYTES) {
          stderr = stderr.slice(-MAX_STDERR_BYTES);
        }
      });

      child.once('error', (err: NodeJS.ErrnoException) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutTimer);
        if (err.code === 'ENOENT') {
          reject(new AcpClientError('runtime', `找不到命令 "${config.command}"，请确认已安装并在 PATH 中`, { cause: err }));
        } else {
          reject(new AcpClientError('runtime', errorMessageOf(err), { cause: err }));
        }
      });

      child.once('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutTimer);
        if (timedOut) return;

        const trimmedErr = stderr.trim();
        if (code !== 0) {
          // Even with non-zero exit code, check if stdout still carries structured error/auth info
          const parsedObj = tryParseUsageObject(stdout);
          if (parsedObj && parsedObj.status === 'SUCCESS') {
            try {
              resolve(parseAcpUsageJson(id, stdout, this.now()));
              return;
            } catch {
              // fall through to error handling below
            }
          }
          if (isAuthLikeText(`${trimmedErr}\n${stdout}`)) {
            reject(new AcpClientError('auth_required', ACP_AUTH_REQUIRED_MESSAGE));
            return;
          }
          reject(
            new AcpClientError(
              'runtime',
              trimmedErr || `查询额度命令退出码 ${code ?? 'unknown'}`,
            ),
          );
          return;
        }

        try {
          resolve(parseAcpUsageJson(id, stdout, this.now()));
        } catch (err) {
          reject(err);
        }
      });
    });
  }

  private async probeAgentOnce(id: string, customPath?: string): Promise<AcpAgentStatus> {
    const file = loadAcpConfig(customPath);
    const config = file.acpAgents?.[id];
    if (!config) {
      throw new AcpClientError('not_found', `ACP 智能体 "${id}" 不存在`);
    }
    if (config.enabled === false) {
      const disabledSummary: ProbeSummary = {
        connected: false,
        authenticated: 'unknown',
        needsAuth: false,
        authMethods: this.statusCache.get(id)?.authMethods ?? [],
        supportsLogout: this.statusCache.get(id)?.supportsLogout ?? false,
        supportsLoadSession: this.statusCache.get(id)?.supportsLoadSession ?? false,
        supportsCloseSession: this.statusCache.get(id)?.supportsCloseSession ?? false,
        models: [],
        thinkingLevels: [],
        lastCheckedAt: this.now(),
      };
      this.statusCache.set(id, disabledSummary);
      return buildStatusView(id, config, disabledSummary);
    }

    let spawned: SpawnedConnection | undefined;
    try {
      spawned = await this.spawnAndInitialize(config, { timeoutMs: this.probeTimeoutMs });
      const init = spawned.init;
      const mapped = mapAuthMethods(init.authMethods);
      const authMethods = mapped.views;
      const supportsLogout = Boolean(init.agentCapabilities?.auth?.logout);
      const supportsLoadSession = Boolean(init.agentCapabilities?.loadSession);
      const supportsCloseSession = Boolean(init.agentCapabilities?.sessionCapabilities?.close);
      const agentInfo: AcpAgentInfoView | undefined = init.agentInfo
        ? {
            name: init.agentInfo.name,
            ...(init.agentInfo.title ? { title: init.agentInfo.title } : {}),
            version: init.agentInfo.version,
          }
        : undefined;

      const cwd = this.resolveWorkingDir(config.cwd);
      try {
        const sessionRes = await runWithTimeout(this.probeTimeoutMs, (signal) =>
          spawned!.connection.agent.request(
            AGENT_METHODS.session_new,
            { cwd, mcpServers: [] },
            { cancellationSignal: signal, stopWaitingOnCancel: true },
          ),
        );
        const parsed = parseConfigOptions(sessionRes.configOptions);
        if (supportsCloseSession) {
          try {
            await spawned.connection.agent.request(AGENT_METHODS.session_close, {
              sessionId: sessionRes.sessionId,
            });
          } catch {
            // ignore close errors on probe
          }
        }
        const summary: ProbeSummary = {
          connected: true,
          authenticated: true,
          needsAuth: false,
          ...(agentInfo ? { agentInfo } : {}),
          authMethods,
          terminalEnvByMethod: mapped.terminalEnvByMethod,
          supportsLogout,
          supportsLoadSession,
          supportsCloseSession,
          models: parsed.models,
          thinkingLevels: parsed.thinkingLevels,
          lastCheckedAt: this.now(),
        };
        this.statusCache.set(id, summary);
        persistProbeSummary(customPath, id, summary);
        return buildStatusView(id, config, summary);
      } catch (sessionError) {
        if (isAuthRequiredError(sessionError)) {
          const summary: ProbeSummary = {
            connected: true,
            authenticated: false,
            needsAuth: true,
            ...(agentInfo ? { agentInfo } : {}),
            authMethods,
            terminalEnvByMethod: mapped.terminalEnvByMethod,
            supportsLogout,
            supportsLoadSession,
            supportsCloseSession,
            models: [],
            thinkingLevels: [],
            error: ACP_AUTH_REQUIRED_MESSAGE,
            lastCheckedAt: this.now(),
          };
          this.statusCache.set(id, summary);
          persistProbeSummary(customPath, id, summary);
          return buildStatusView(id, config, summary);
        }
        const summary: ProbeSummary = {
          connected: false,
          authenticated: 'unknown',
          needsAuth: false,
          ...(agentInfo ? { agentInfo } : {}),
          authMethods,
          terminalEnvByMethod: mapped.terminalEnvByMethod,
          supportsLogout,
          supportsLoadSession,
          supportsCloseSession,
          models: [],
          thinkingLevels: [],
          error: errorMessageOf(sessionError),
          lastCheckedAt: this.now(),
        };
        this.statusCache.set(id, summary);
        return buildStatusView(id, config, summary);
      }
    } catch (error) {
      const summary: ProbeSummary = {
        connected: false,
        authenticated: 'unknown',
        needsAuth: false,
        authMethods: [],
        supportsLogout: false,
        supportsLoadSession: false,
        supportsCloseSession: false,
        models: [],
        thinkingLevels: [],
        error: errorMessageOf(error),
        lastCheckedAt: this.now(),
      };
      this.statusCache.set(id, summary);
      return buildStatusView(id, config, summary);
    } finally {
      if (spawned) {
        await spawned.close();
      }
    }
  }

  async logoutAgent(id: string, customPath?: string): Promise<AcpAgentStatus> {
    const file = loadAcpConfig(customPath);
    const config = file.acpAgents?.[id];
    if (!config) {
      throw new AcpClientError('not_found', `ACP 智能体 "${id}" 不存在`);
    }
    await this.closeSessionsForAgent(id);

    const spawned = await this.spawnAndInitialize(config, { timeoutMs: this.probeTimeoutMs });
    try {
      if (spawned.init.agentCapabilities?.auth?.logout) {
        await runWithTimeout(this.probeTimeoutMs, (signal) =>
          spawned.connection.agent.request(
            AGENT_METHODS.logout,
            {},
            { cancellationSignal: signal, stopWaitingOnCancel: true },
          ),
        );
      }
    } finally {
      await spawned.close();
    }
    this.statusCache.delete(id);
    deletePersistedProbeSummary(customPath, id);
    return await this.probeAgent(id, customPath);
  }

  listStatuses(customPath?: string): AcpAgentStatus[] {
    const file = loadAcpConfig(customPath);
    const agents = file.acpAgents ?? {};
    const diskEntries = readProbeCache(resolveProbeCachePath(customPath));
    return Object.entries(agents).map(([id, cfg]) => {
      if (!this.statusCache.has(id) && diskEntries[id]) {
        this.statusCache.set(id, diskEntries[id]);
      }
      return buildStatusView(id, cfg, this.statusCache.get(id));
    });
  }

  upsertAgent(id: string, input: AcpAgentInput, customPath?: string): AcpAgentStatus {
    const file = loadAcpConfig(customPath);
    const agents = { ...file.acpAgents };
    const existing = agents[id];
    const normalized = normalizeAcpAgentInput(input, existing);
    agents[id] = normalized;
    saveAcpConfig({ ...file, acpAgents: agents }, customPath);
    this.statusCache.delete(id);
    deletePersistedProbeSummary(customPath, id);
    void this.closeSessionsForAgent(id);
    return buildStatusView(id, normalized);
  }

  async setAgentEnabled(
    id: string,
    enabled: boolean,
    customPath?: string,
  ): Promise<AcpAgentStatus | undefined> {
    const file = loadAcpConfig(customPath);
    const agents = { ...file.acpAgents };
    const existing = agents[id];
    if (!existing) return undefined;
    const updated: AcpAgentConfig = { ...existing, enabled };
    agents[id] = updated;
    saveAcpConfig({ ...file, acpAgents: agents }, customPath);
    if (!enabled) {
      runHooks(disableCleanupHooks, id);
      await this.closeSessionsForAgent(id);
    }
    this.statusCache.delete(id);
    deletePersistedProbeSummary(customPath, id);
    return buildStatusView(id, updated);
  }

  async removeAgent(id: string, customPath?: string): Promise<boolean> {
    const file = loadAcpConfig(customPath);
    const agents = { ...file.acpAgents };
    if (!agents[id]) return false;
    delete agents[id];
    saveAcpConfig({ ...file, acpAgents: agents }, customPath);
    runHooks(removeCleanupHooks, id);
    this.statusCache.delete(id);
    deletePersistedProbeSummary(customPath, id);
    await this.closeSessionsForAgent(id);
    return true;
  }

  private warmKey(agentId: string, sessionId: string, sessionScope?: string): string {
    return sessionScope ? `${agentId}::${sessionScope}::${sessionId}` : `${agentId}::${sessionId}`;
  }

  private armIdleTimer(entry: WarmSessionEntry): void {
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    entry.lastUsedAt = this.now();
    entry.idleTimer = setTimeout(() => {
      void this.evictWarmSession(entry.key);
    }, this.idleTtlMs);
    entry.idleTimer.unref?.();
  }

  private async evictWarmSession(key: string): Promise<void> {
    const entry = this.warmSessions.get(key);
    if (!entry) return;
    this.warmSessions.delete(key);
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
    if (entry.supportsCloseSession) {
      try {
        await runWithTimeout(1500, (signal) =>
          entry.connection.agent.request(
            AGENT_METHODS.session_close,
            { sessionId: entry.sessionId },
            { cancellationSignal: signal, stopWaitingOnCancel: true },
          ),
        );
      } catch {
        // ignore close failure on eviction
      }
    }
    try {
      entry.connection.close();
    } catch {
      // ignore
    }
    await terminateProcess(entry.child);
  }

  private async enforceWarmSessionLimit(keepKey?: string): Promise<void> {
    if (this.warmSessions.size <= this.maxWarmSessions) return;
    // Busy sessions are never evicted mid-turn: their `tail` promise is what the caller is awaiting.
    const candidates = [...this.warmSessions.values()]
      .filter((entry) => entry.key !== keepKey && entry.activeListener === undefined)
      .sort((a, b) => a.lastUsedAt - b.lastUsedAt);
    while (this.warmSessions.size > this.maxWarmSessions && candidates.length > 0) {
      const victim = candidates.shift();
      if (!victim) break;
      log.info(
        `ACP warm session limit (${this.maxWarmSessions}) reached: evicting ${victim.agentId}/${victim.sessionId}`,
      );
      await this.evictWarmSession(victim.key);
    }
    if (this.warmSessions.size > this.maxWarmSessions) {
      log.warn(
        `ACP warm sessions still ${this.warmSessions.size} > ${this.maxWarmSessions}: every candidate is busy`,
      );
    }
  }

  async evictSession(agentId: string, sessionId: string, sessionScope?: string): Promise<void> {
    await this.evictWarmSession(this.warmKey(agentId, sessionId, sessionScope));
  }

  async closeSessionsForAgent(agentId: string): Promise<void> {
    const keys = [...this.warmSessions.values()]
      .filter((entry) => entry.agentId === agentId)
      .map((entry) => entry.key);
    await Promise.all(keys.map((key) => this.evictWarmSession(key)));
  }

  async closeAll(): Promise<void> {
    for (const hook of closeAllCleanupHooks) {
      try {
        hook();
      } catch {
        // ignore
      }
    }
    const keys = [...this.warmSessions.keys()];
    await Promise.all(keys.map((key) => this.evictWarmSession(key)));
    this.statusCache.clear();
    flushAcpProbeCache();
  }

  async runPrompt(input: AcpRunPromptInput): Promise<AcpRunPromptResult> {
    const file = loadAcpConfig(input.customPath);
    const config = file.acpAgents?.[input.agentId];
    if (!config) {
      throw new AcpClientError('not_found', `未找到 ACP 智能体 "${input.agentId}"`);
    }
    if (config.enabled === false) {
      throw new AcpClientError('disabled', `ACP 智能体 "${input.agentId}" 已停用`);
    }

    const cwd = this.resolveWorkingDir(input.cwd || config.cwd);
    const timeoutSec = resolvePromptTimeoutSec(input.timeoutSec, config.timeoutSec);

    const existingWarm = input.sessionId
      ? this.warmSessions.get(this.warmKey(input.agentId, input.sessionId, input.sessionScope))
      : undefined;

    if (
      existingWarm &&
      !existingWarm.connection.signal.aborted &&
      existingWarm.child.exitCode === null &&
      existingWarm.cwd === cwd
    ) {
      return await this.enqueueOnWarmSession(existingWarm, config, input, timeoutSec);
    }

    if (existingWarm) {
      await this.evictWarmSession(existingWarm.key);
    }

    let entryRef: WarmSessionEntry | undefined;
    const spawned = await this.spawnAndInitialize(config, {
      cwd,
      timeoutMs: this.probeTimeoutMs,
      onUpdate: (notification) => {
        entryRef?.activeListener?.(notification);
      },
      onPermissionRequest: (sid) => {
        if (entryRef && sid === entryRef.sessionId) {
          entryRef.activeActivity?.();
        }
      },
    });

    try {
      const supportsCloseSession = Boolean(spawned.init.agentCapabilities?.sessionCapabilities?.close);
      const supportsLoadSession = Boolean(spawned.init.agentCapabilities?.loadSession);
      let sessionId: string;
      let parsed: ParsedConfigChoices;

      const mcpServers = input.mcpServers ?? [];
      let pendingSystemPromptFallback: string | undefined;

      if (input.sessionId) {
        if (!supportsLoadSession) {
          throw new AcpClientError(
            'runtime',
            `ACP 智能体 "${input.agentId}" 不支持会话恢复 (session/load)`,
          );
        }
        const loaded = await runWithTimeout(this.sessionCreateTimeoutMs, (signal) =>
          spawned.connection.agent.request(
            AGENT_METHODS.session_load,
            { sessionId: input.sessionId!, cwd, mcpServers },
            { cancellationSignal: signal, stopWaitingOnCancel: true },
          ),
        ).catch((error: unknown) => {
          throw this.sessionCreateFailed(input.agentId, 'session/load', error);
        });
        sessionId = input.sessionId;
        parsed = parseConfigOptions(loaded?.configOptions);
        if (parsed.modelConfigId === undefined && parsed.thinkingConfigId === undefined) {
          // `session/load` 的 `configOptions` 在协议上是可选的：CLI 不回它时，我们既不知道配置项 id，也不知道
          // 可选值，用户选的模型/思考等级就会**静默失效**。开一条一次性 session 把 schema 学回来（同一个进程
          // 的同一份 schema），学不到就把缓存里的可选值用上并明说一句。
          parsed = (await this.learnSessionConfig(spawned, cwd)) ?? {
            ...parsed,
            models: this.statusCache.get(input.agentId)?.models ?? parsed.models,
            thinkingLevels: this.statusCache.get(input.agentId)?.thinkingLevels ?? parsed.thinkingLevels,
          };
          if (parsed.modelConfigId === undefined && parsed.thinkingConfigId === undefined) {
            log.warn(
              `ACP agent "${input.agentId}" returned no configOptions for session/load: model/thinking overrides cannot be applied to ${input.sessionId}`,
            );
          }
        }
      } else {
        const newSessionParams: NewSessionRequest = { cwd, mcpServers };
        const systemAppend = input.systemPromptAppend?.trim();
        if (systemAppend) {
          const antigravityMeta = (
            spawned.init.agentCapabilities?._meta as Record<string, unknown> | undefined
          )?.antigravity as { systemPrompt?: { append?: unknown } } | undefined;
          if (antigravityMeta?.systemPrompt?.append === true) {
            newSessionParams._meta = {
              antigravity: { systemPrompt: { append: systemAppend } },
            };
          } else if (spawned.init.agentCapabilities?.sessionCapabilities?.systemPrompt) {
            newSessionParams.systemPrompt = {
              mode: 'append',
              content: [{ type: 'text', text: systemAppend }],
            };
          } else {
            pendingSystemPromptFallback = systemAppend;
          }
        }
        const created = await runWithTimeout(this.sessionCreateTimeoutMs, (signal) =>
          spawned.connection.agent.request(
            AGENT_METHODS.session_new,
            newSessionParams,
            { cancellationSignal: signal, stopWaitingOnCancel: true },
          ),
        ).catch((error: unknown) => {
          throw this.sessionCreateFailed(input.agentId, 'session/new', error);
        });
        sessionId = created.sessionId;
        parsed = parseConfigOptions(created.configOptions);
      }

      const key = this.warmKey(input.agentId, sessionId, input.sessionScope);
      const previous = this.warmSessions.get(key);
      if (previous) {
        await this.evictWarmSession(key);
      }
      const entry: WarmSessionEntry = {
        key,
        agentId: input.agentId,
        sessionId,
        cwd,
        ...(input.customPath ? { customPath: input.customPath } : {}),
        child: spawned.child,
        connection: spawned.connection,
        init: spawned.init,
        modelConfigId: parsed.modelConfigId,
        thinkingConfigId: parsed.thinkingConfigId,
        models: parsed.models,
        thinkingLevels: parsed.thinkingLevels,
        initialModel: parsed.currentModel,
        initialThinkingLevel: parsed.currentThinkingLevel,
        appliedModel: parsed.currentModel,
        appliedThinkingLevel: parsed.currentThinkingLevel,
        supportsCloseSession,
        ...(pendingSystemPromptFallback ? { pendingSystemPromptFallback } : {}),
        lastUsedAt: this.now(),
        tail: Promise.resolve(),
        permissionMode: config.permissionMode ?? 'auto_allow',
      };
      entryRef = entry;
      this.warmSessions.set(key, entry);
      spawned.child.once('exit', () => {
        if (this.warmSessions.get(key) === entry) {
          this.warmSessions.delete(key);
          if (entry.idleTimer) clearTimeout(entry.idleTimer);
        }
      });

      this.syncStatusFromSession(
        input.agentId,
        spawned.init,
        parsed,
        supportsLoadSession,
        supportsCloseSession,
        input.customPath,
      );

      // Cap the number of live external CLIs before this one starts a turn.
      await this.enforceWarmSessionLimit(key);

      return await this.enqueueOnWarmSession(entry, config, input, timeoutSec);
    } catch (error) {
      await spawned.close();
      if (isAuthRequiredError(error)) {
        const prev = this.statusCache.get(input.agentId);
        const mapped = mapAuthMethods(spawned.init.authMethods);
        const authSummary: ProbeSummary = {
          connected: true,
          authenticated: false,
          needsAuth: true,
          ...(prev?.agentInfo ? { agentInfo: prev.agentInfo } : {}),
          authMethods: prev?.authMethods ?? mapped.views,
          terminalEnvByMethod: prev?.terminalEnvByMethod ?? mapped.terminalEnvByMethod,
          supportsLogout: prev?.supportsLogout ?? Boolean(spawned.init.agentCapabilities?.auth?.logout),
          supportsLoadSession:
            prev?.supportsLoadSession ?? Boolean(spawned.init.agentCapabilities?.loadSession),
          supportsCloseSession:
            prev?.supportsCloseSession ?? Boolean(spawned.init.agentCapabilities?.sessionCapabilities?.close),
          models: [],
          thinkingLevels: [],
          error: ACP_AUTH_REQUIRED_MESSAGE,
          lastCheckedAt: this.now(),
        };
        this.statusCache.set(input.agentId, authSummary);
        persistProbeSummary(input.customPath, input.agentId, authSummary);
        throw new AcpClientError('auth_required', ACP_AUTH_REQUIRED_MESSAGE, { cause: error });
      }
      if (error instanceof AcpClientError) throw error;
      throw new AcpClientError('runtime', errorMessageOf(error), { cause: error });
    }
  }

  /** Readable `session/new` / `session/load` failures: the raw AbortError told the user nothing. */
  private sessionCreateFailed(agentId: string, op: 'session/new' | 'session/load', error: unknown): Error {
    const label = op === 'session/load' ? '恢复会话' : '创建会话';
    if (error instanceof AcpClientError) return error;
    const name = (error as { name?: unknown } | null)?.name;
    const message = errorMessageOf(error);
    const aborted =
      name === 'AbortError' ||
      name === 'TimeoutError' ||
      /abort|cancel|timed? ?out/i.test(message);
    const seconds = Math.round(this.sessionCreateTimeoutMs / 1000);
    if (aborted) {
      return new AcpClientError(
        'timeout',
        `ACP 智能体 "${agentId}" ${label}超时（${seconds} 秒）：CLI 可能卡在登录、网络或首次下载；可稍后重试或重新授权`,
        { cause: error },
      );
    }
    return new AcpClientError('runtime', `ACP 智能体 "${agentId}" ${label}失败：${message}`, {
      cause: error,
    });
  }

  /** Learn the session config schema (model / thought_level ids + choices) with a throwaway `session/new`. */
  private async learnSessionConfig(
    spawned: SpawnedConnection,
    cwd: string,
  ): Promise<ParsedConfigChoices | undefined> {
    let created: { sessionId: string; configOptions?: SessionConfigOption[] | null } | undefined;
    try {
      created = await runWithTimeout(this.probeTimeoutMs, (signal) =>
        spawned.connection.agent.request(
          AGENT_METHODS.session_new,
          { cwd, mcpServers: [] },
          { cancellationSignal: signal, stopWaitingOnCancel: true },
        ),
      );
    } catch (error) {
      log.warn('ACP session config discovery failed (session/load returned no configOptions):', error);
      return undefined;
    }
    const parsed = parseConfigOptions(created.configOptions);
    try {
      await runWithTimeout(1500, (signal) =>
        spawned.connection.agent.request(
          AGENT_METHODS.session_close,
          { sessionId: created!.sessionId },
          { cancellationSignal: signal, stopWaitingOnCancel: true },
        ),
      );
    } catch {
      // best effort: a CLI that cannot close a session keeps one idle session, not a broken turn.
    }
    return parsed;
  }

  private enqueueOnWarmSession(
    entry: WarmSessionEntry,
    config: AcpAgentConfig,
    input: AcpRunPromptInput,
    timeoutSec: number,
  ): Promise<AcpRunPromptResult> {
    const run = entry.tail.then(() =>
      this.executePromptTurn(entry, config, input, timeoutSec),
    );
    entry.tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async executePromptTurn(
    entry: WarmSessionEntry,
    config: AcpAgentConfig,
    input: AcpRunPromptInput,
    timeoutSec: number,
  ): Promise<AcpRunPromptResult> {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }

    const requestedModel = input.model?.trim() || config.defaultModel?.trim();
    let targetModel = requestedModel || entry.initialModel;
    if (
      requestedModel &&
      entry.models.length > 0 &&
      !entry.models.some((option) => option.id === requestedModel)
    ) {
      // A stale value (model renamed or removed upstream) used to abort the whole turn. Fall back to the session's
      // initial model and keep going; the caller still sees which model answered in the reply metadata.
      log.warn(
        `ACP agent "${entry.agentId}" has no model "${requestedModel}" (known: ${entry.models
          .map((option) => option.id)
          .join(', ')}); falling back to "${entry.initialModel ?? 'session default'}"`,
      );
      targetModel = entry.initialModel;
    }
    if (targetModel && entry.modelConfigId && targetModel !== entry.appliedModel) {
      try {
        const modelRes = await runWithTimeout(this.probeTimeoutMs, (signal) =>
          entry.connection.agent.request(
            AGENT_METHODS.session_set_config_option,
            { sessionId: entry.sessionId, configId: entry.modelConfigId!, value: targetModel },
            { cancellationSignal: signal, stopWaitingOnCancel: true },
          ),
        );
        if (Array.isArray(modelRes?.configOptions)) {
          const updated = parseConfigOptions(modelRes.configOptions);
          entry.modelConfigId = updated.modelConfigId ?? entry.modelConfigId;
          entry.thinkingConfigId = updated.thinkingConfigId;
          entry.thinkingLevels = updated.thinkingLevels;
          if (updated.models.length > 0) entry.models = updated.models;
          entry.appliedModel = updated.currentModel ?? targetModel;
          entry.appliedThinkingLevel = updated.currentThinkingLevel;
          this.syncStatusFromSession(entry.agentId, entry.init, updated, undefined, undefined, entry.customPath);
        } else {
          entry.appliedModel = targetModel;
        }
      } catch (error) {
        // One rejected `session/set_config_option` must not evict the session: the prompt still runs on the session's
        // current model, which is what the user gets anyway if the model no longer exists.
        log.warn(
          `ACP agent "${entry.agentId}" rejected model "${targetModel}" (keeping "${
            entry.appliedModel ?? entry.initialModel ?? 'session default'
          }"):`,
          error,
        );
      }
    }

    const requestedThinking =
      input.thinkingLevel?.trim() || config.defaultThinkingLevel?.trim() || entry.initialThinkingLevel;
    if (requestedThinking && entry.thinkingConfigId) {
      const effectiveThinking = resolveThinkingValue(requestedThinking, entry.thinkingLevels);
      if (!effectiveThinking) {
        log.warn(
          `ACP agent "${entry.agentId}" model "${entry.appliedModel ?? 'default'}" has no compatible thinking level for "${requestedThinking}", skipping`,
        );
      } else if (effectiveThinking !== entry.appliedThinkingLevel) {
        if (effectiveThinking !== requestedThinking) {
          log.warn(
            `ACP agent "${entry.agentId}" downgraded thinking level "${requestedThinking}" -> "${effectiveThinking}" for model "${entry.appliedModel ?? 'default'}"`,
          );
        }
        try {
          const thinkRes = await runWithTimeout(this.probeTimeoutMs, (signal) =>
            entry.connection.agent.request(
              AGENT_METHODS.session_set_config_option,
              { sessionId: entry.sessionId, configId: entry.thinkingConfigId!, value: effectiveThinking },
              { cancellationSignal: signal, stopWaitingOnCancel: true },
            ),
          );
          if (Array.isArray(thinkRes?.configOptions)) {
            const updated = parseConfigOptions(thinkRes.configOptions);
            entry.thinkingConfigId = updated.thinkingConfigId ?? entry.thinkingConfigId;
            entry.thinkingLevels = updated.thinkingLevels;
            entry.appliedThinkingLevel = updated.currentThinkingLevel ?? effectiveThinking;
          } else {
            entry.appliedThinkingLevel = effectiveThinking;
          }
        } catch (err) {
          log.warn(
            `ACP agent "${entry.agentId}" rejected thinking level "${effectiveThinking}" (keeping session default):`,
            err,
          );
        }
      }
    }

    const textChunks: string[] = [];
    const thinkingChunks: string[] = [];
    const toolCalls: string[] = [];
    const seenToolIds = new Set<string>();
    let lastUsage: { used: number; size: number } | undefined;

    const extractToolUpdateOutput = (update: {
      rawOutput?: unknown;
      content?: unknown;
    }): string | undefined => {
      const parts: string[] = [];
      if (Array.isArray(update.content)) {
        for (const item of update.content) {
          if (!item || typeof item !== 'object') continue;
          const typed = item as {
            type?: unknown;
            path?: unknown;
            content?: { type?: unknown; text?: unknown };
          };
          if (
            typed.type === 'content' &&
            typed.content &&
            typeof typed.content.text === 'string' &&
            typed.content.text
          ) {
            parts.push(typed.content.text);
          } else if (typed.type === 'diff' && typeof typed.path === 'string' && typed.path) {
            parts.push(`修改文件: ${typed.path}`);
          }
        }
      }
      if (parts.length > 0) return parts.join('\n');
      if (typeof update.rawOutput === 'string') return update.rawOutput;
      if (update.rawOutput !== undefined && update.rawOutput !== null) {
        try {
          return JSON.stringify(update.rawOutput, null, 2);
        } catch {
          return String(update.rawOutput);
        }
      }
      return undefined;
    };

    const idleTimeoutMs = this.promptIdleTimeoutMs ?? timeoutSec * 1000;
    const maxWallClockMs =
      input.maxWallClockSec !== undefined &&
      Number.isFinite(input.maxWallClockSec) &&
      input.maxWallClockSec > 0
        ? Math.max(1000, Math.floor(input.maxWallClockSec) * 1000)
        : Math.max(idleTimeoutMs, this.maxTurnWallClockMs);
    const effectiveIdleTimeoutMs = Math.min(idleTimeoutMs, maxWallClockMs);
    const watchdog = createTurnTimeoutWatchdog(effectiveIdleTimeoutMs, maxWallClockMs);
    const unbindActivity = input.bindActivity?.(watchdog);

    entry.activeActivity = () => {
      watchdog.touch();
    };
    entry.activeListener = (notification: SessionNotification) => {
      if (notification.sessionId !== entry.sessionId) return;
      watchdog.touch();
      const update = notification.update;
      if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text') {
        textChunks.push(update.content.text);
        input.onProgress?.(update.content.text);
        input.onUpdate?.({ type: 'text', text: update.content.text });
      } else if (update.sessionUpdate === 'agent_thought_chunk' && update.content.type === 'text') {
        thinkingChunks.push(update.content.text);
        input.onUpdate?.({ type: 'thinking', text: update.content.text });
      } else if (update.sessionUpdate === 'tool_call') {
        const label = update.title || update.toolCallId;
        if (!seenToolIds.has(update.toolCallId)) {
          seenToolIds.add(update.toolCallId);
          toolCalls.push(label);
        }
        input.onProgress?.(`\n[ACP 工具] ${label}\n`);
        input.onUpdate?.({
          type: 'tool_call',
          callId: update.toolCallId,
          title: label,
          name: typeof update.name === 'string' && update.name ? update.name : undefined,
          kind: typeof update.kind === 'string' && update.kind ? update.kind : undefined,
          status: typeof update.status === 'string' && update.status ? update.status : 'running',
          rawInput: update.rawInput,
        });
      } else if (update.sessionUpdate === 'tool_call_update') {
        const label = typeof update.title === 'string' && update.title ? update.title : undefined;
        if (label && !seenToolIds.has(update.toolCallId)) {
          seenToolIds.add(update.toolCallId);
          toolCalls.push(label);
        }
        const output = extractToolUpdateOutput(update);
        input.onUpdate?.({
          type: 'tool_call_update',
          callId: update.toolCallId,
          title: label,
          name: typeof update.name === 'string' && update.name ? update.name : undefined,
          kind: typeof update.kind === 'string' && update.kind ? update.kind : undefined,
          status: typeof update.status === 'string' && update.status ? update.status : undefined,
          ...(update.rawInput !== undefined ? { rawInput: update.rawInput } : {}),
          output,
          isError: update.status === 'failed',
        });
      } else if (update.sessionUpdate === 'usage_update') {
        const rawUsed = (update as { used?: unknown }).used;
        const rawSize = (update as { size?: unknown }).size;
        if (
          typeof rawUsed === 'number' &&
          Number.isFinite(rawUsed) &&
          rawUsed >= 0 &&
          typeof rawSize === 'number' &&
          Number.isFinite(rawSize) &&
          rawSize > 0
        ) {
          lastUsage = { used: Math.round(rawUsed), size: Math.round(rawSize) };
          input.onUpdate?.({ type: 'usage', ...lastUsage });
        }
      } else if (update.sessionUpdate === 'config_option_update') {
        const parsed = parseConfigOptions(update.configOptions);
        entry.modelConfigId = parsed.modelConfigId ?? entry.modelConfigId;
        entry.thinkingConfigId = parsed.thinkingConfigId;
        entry.thinkingLevels = parsed.thinkingLevels;
        if (parsed.models.length > 0) entry.models = parsed.models;
        if (parsed.currentModel) entry.appliedModel = parsed.currentModel;
        if (parsed.currentThinkingLevel !== undefined) {
          entry.appliedThinkingLevel = parsed.currentThinkingLevel;
        }
        this.syncStatusFromSession(entry.agentId, entry.init, parsed, undefined, undefined, entry.customPath);
      }
    };

    const cancelHandler = async () => {
      try {
        await entry.connection.agent.notify(AGENT_METHODS.session_cancel, {
          sessionId: entry.sessionId,
        });
      } catch {
        // ignore cancel notify errors
      }
    };

    const onExternalAbort = () => {
      void cancelHandler();
    };
    const onTimeoutAbort = () => {
      void cancelHandler();
    };

    input.signal?.addEventListener('abort', onExternalAbort, { once: true });
    watchdog.signal.addEventListener('abort', onTimeoutAbort, { once: true });

    const combinedSignal = input.signal
      ? AbortSignal.any([input.signal, watchdog.signal])
      : watchdog.signal;

    try {
      let promptText = input.prompt;
      if (entry.pendingSystemPromptFallback) {
        promptText = `<pi-bot-context>\n${entry.pendingSystemPromptFallback}\n</pi-bot-context>\n\n${promptText}`;
        entry.pendingSystemPromptFallback = undefined;
      }
      const promptBlocks: ContentBlock[] = [{ type: 'text', text: promptText }];
      if (input.images?.length && entry.init.agentCapabilities?.promptCapabilities?.image === true) {
        for (const img of input.images) {
          promptBlocks.push({
            type: 'image',
            data: img.data,
            mimeType: img.mimeType,
          });
        }
      }

      const response = await entry.connection.agent.request(
        AGENT_METHODS.session_prompt,
        {
          sessionId: entry.sessionId,
          prompt: promptBlocks,
        },
        { cancellationSignal: combinedSignal, stopWaitingOnCancel: true },
      );

      this.armIdleTimer(entry);
      const thinking = thinkingChunks.join('');
      return {
        sessionId: entry.sessionId,
        text: textChunks.join(''),
        ...(thinking ? { thinking } : {}),
        stopReason: response.stopReason,
        toolCalls,
        ...(lastUsage ? { usage: lastUsage } : {}),
      };
    } catch (error) {
      const timedOutReason = watchdog.reason();
      if (timedOutReason) {
        await this.evictWarmSession(entry.key);
        const message =
          timedOutReason === 'wall_clock'
            ? `ACP 智能体 "${input.agentId}" 单轮总耗时超过上限（${formatTimeoutDuration(maxWallClockMs)}），已强制中止`
            : `ACP 智能体 "${input.agentId}" 连续 ${formatTimeoutDuration(effectiveIdleTimeoutMs)}无响应，已超时中止`;
        throw new AcpClientError('timeout', message, { cause: error });
      }
      if (input.signal?.aborted) {
        await this.evictWarmSession(entry.key);
        throw new AcpClientError('cancelled', `ACP 智能体 "${input.agentId}" 执行已取消`, {
          cause: error,
        });
      }
      if (isAuthRequiredError(error)) {
        await this.evictWarmSession(entry.key);
        throw new AcpClientError('auth_required', ACP_AUTH_REQUIRED_MESSAGE, { cause: error });
      }
      await this.evictWarmSession(entry.key);
      throw new AcpClientError('runtime', errorMessageOf(error), { cause: error });
    } finally {
      watchdog.dispose();
      unbindActivity?.();
      input.signal?.removeEventListener('abort', onExternalAbort);
      watchdog.signal.removeEventListener('abort', onTimeoutAbort);
      entry.activeListener = undefined;
      entry.activeActivity = undefined;
    }
  }
}

export const globalAcpManager = new AcpClientManager();

export function listAcpAgentsStatus(customPath?: string): AcpAgentStatus[] {
  return globalAcpManager.listStatuses(customPath);
}

export async function probeAcpAgent(id: string, customPath?: string): Promise<AcpAgentStatus> {
  return await globalAcpManager.probeAgent(id, customPath);
}

export async function fetchAcpAgentUsage(id: string, customPath?: string): Promise<AcpUsageView> {
  return await globalAcpManager.fetchUsage(id, customPath);
}

export function upsertAcpAgent(
  id: string,
  input: AcpAgentInput,
  customPath?: string,
): AcpAgentStatus {
  return globalAcpManager.upsertAgent(id, input, customPath);
}

export async function setAcpAgentEnabled(
  id: string,
  enabled: boolean,
  customPath?: string,
): Promise<AcpAgentStatus | undefined> {
  return await globalAcpManager.setAgentEnabled(id, enabled, customPath);
}

export async function removeAcpAgent(id: string, customPath?: string): Promise<boolean> {
  return await globalAcpManager.removeAgent(id, customPath);
}

export async function logoutAcpAgent(id: string, customPath?: string): Promise<AcpAgentStatus> {
  return await globalAcpManager.logoutAgent(id, customPath);
}

export async function closeAllAcpClients(): Promise<void> {
  await globalAcpManager.closeAll();
}
