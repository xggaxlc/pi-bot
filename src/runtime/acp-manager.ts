import { spawn, type ChildProcessByStdio } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import {
  AGENT_METHODS,
  CLIENT_METHODS,
  PROTOCOL_VERSION,
  RequestError,
  client,
  ndJsonStream,
  type AuthMethod,
  type ClientConnection,
  type InitializeResponse,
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
} from '../contracts/acp.js';
import {
  ACP_AUTH_REQUIRED_MESSAGE,
  ACP_DEFAULT_TIMEOUT_SEC,
  loadAcpConfig,
  normalizeAcpAgentInput,
  saveAcpConfig,
} from '../domain/acp-config.js';

const DEFAULT_PROBE_TIMEOUT_MS = 15_000;
const DEFAULT_IDLE_TTL_MS = 15 * 60_000;
const MAX_STDERR_BYTES = 4096;
const READ_ONLY_TOOL_KINDS = new Set(['read', 'search', 'think', 'fetch']);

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

export interface AcpClientManagerOptions {
  now?: () => number;
  idleTtlMs?: number;
  probeTimeoutMs?: number;
  clientVersion?: string;
}

export type AcpPromptStreamEvent =
  | { type: 'text'; text: string }
  | { type: 'thinking'; text: string }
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
      output?: string;
      isError?: boolean;
    };

export interface AcpRunPromptInput {
  agentId: string;
  prompt: string;
  cwd: string;
  sessionId?: string;
  model?: string;
  thinkingLevel?: string;
  timeoutSec?: number;
  onProgress?: (chunk: string) => void;
  onUpdate?: (event: AcpPromptStreamEvent) => void;
  signal?: AbortSignal;
  customPath?: string;
}

export interface AcpRunPromptResult {
  sessionId: string;
  text: string;
  thinking?: string;
  stopReason: StopReason | string;
  toolCalls: string[];
}

interface ParsedConfigChoices {
  models: AcpOptionChoiceView[];
  thinkingLevels: AcpOptionChoiceView[];
  modelConfigId?: string;
  thinkingConfigId?: string;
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

interface WarmSessionEntry {
  key: string;
  agentId: string;
  sessionId: string;
  cwd: string;
  child: AcpChildProcess;
  connection: ClientConnection;
  init: InitializeResponse;
  modelConfigId?: string;
  thinkingConfigId?: string;
  supportsCloseSession: boolean;
  lastUsedAt: number;
  idleTimer?: ReturnType<typeof setTimeout>;
  tail: Promise<void>;
  activeListener?: (notification: SessionNotification) => void;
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
    if (cat === 'model' || (!result.modelConfigId && idLower.includes('model'))) {
      result.modelConfigId = opt.id;
      result.models = choices;
    } else if (
      cat === 'thought_level' ||
      (!result.thinkingConfigId && /thought|think|effort/.test(idLower))
    ) {
      result.thinkingConfigId = opt.id;
      result.thinkingLevels = choices;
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

async function terminateProcess(child: AcpChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  try {
    child.stdin.end();
  } catch {
    // ignore
  }
  await new Promise<void>((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      resolve();
    };
    child.once('exit', done);
    try {
      child.kill('SIGTERM');
    } catch {
      done();
      return;
    }
    const killTimer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
      done();
    }, 1000);
    killTimer.unref?.();
  });
}

export class AcpClientManager {
  private readonly now: () => number;
  private readonly idleTtlMs: number;
  private readonly probeTimeoutMs: number;
  private readonly clientVersion: string;
  private readonly statusCache = new Map<string, ProbeSummary>();
  private readonly warmSessions = new Map<string, WarmSessionEntry>();

  constructor(options: AcpClientManagerOptions = {}) {
    this.now = options.now ?? Date.now;
    this.idleTtlMs = options.idleTtlMs ?? DEFAULT_IDLE_TTL_MS;
    this.probeTimeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
    this.clientVersion = options.clientVersion ?? '1.0.0';
  }

  getCachedAuthMethods(agentId: string): AcpAuthMethodView[] {
    return this.statusCache.get(agentId)?.authMethods ?? [];
  }

  getCachedTerminalEnv(agentId: string, methodId: string): Record<string, string> | undefined {
    return this.statusCache.get(agentId)?.terminalEnvByMethod?.[methodId];
  }

  private resolveWorkingDir(preferred?: string): string {
    if (preferred && path.isAbsolute(preferred) && fs.existsSync(preferred)) {
      return preferred;
    }
    return process.cwd();
  }

  async spawnAndInitialize(
    config: AcpAgentConfig,
    options: {
      cwd?: string;
      permissionMode?: AcpPermissionMode;
      onUpdate?: (notification: SessionNotification) => void;
      signal?: AbortSignal;
      timeoutMs?: number;
    } = {},
  ): Promise<SpawnedConnection> {
    const cwd = this.resolveWorkingDir(options.cwd ?? config.cwd);
    const mergedEnv: NodeJS.ProcessEnv = { ...process.env, ...config.env };
    const child = spawn(config.command, config.args ?? [], {
      cwd,
      env: mergedEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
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

  async probeAgent(id: string, customPath?: string): Promise<AcpAgentStatus> {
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
    return await this.probeAgent(id, customPath);
  }

  listStatuses(customPath?: string): AcpAgentStatus[] {
    const file = loadAcpConfig(customPath);
    const agents = file.acpAgents ?? {};
    return Object.entries(agents).map(([id, cfg]) =>
      buildStatusView(id, cfg, this.statusCache.get(id)),
    );
  }

  upsertAgent(id: string, input: AcpAgentInput, customPath?: string): AcpAgentStatus {
    const file = loadAcpConfig(customPath);
    const agents = { ...file.acpAgents };
    const existing = agents[id];
    const normalized = normalizeAcpAgentInput(input, existing);
    agents[id] = normalized;
    saveAcpConfig({ ...file, acpAgents: agents }, customPath);
    this.statusCache.delete(id);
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
    await this.closeSessionsForAgent(id);
    return true;
  }

  private warmKey(agentId: string, sessionId: string): string {
    return `${agentId}:${sessionId}`;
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

  async evictSession(agentId: string, sessionId: string): Promise<void> {
    await this.evictWarmSession(this.warmKey(agentId, sessionId));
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

    const cwd = path.resolve(input.cwd || config.cwd || process.cwd());
    const timeoutSec = Math.max(
      1,
      input.timeoutSec && Number.isFinite(input.timeoutSec)
        ? Math.floor(input.timeoutSec)
        : config.timeoutSec ?? ACP_DEFAULT_TIMEOUT_SEC,
    );

    const existingWarm = input.sessionId
      ? this.warmSessions.get(this.warmKey(input.agentId, input.sessionId))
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
    });

    try {
      const supportsCloseSession = Boolean(spawned.init.agentCapabilities?.sessionCapabilities?.close);
      const supportsLoadSession = Boolean(spawned.init.agentCapabilities?.loadSession);
      let sessionId: string;
      let parsed: ParsedConfigChoices;

      if (input.sessionId) {
        if (!supportsLoadSession) {
          throw new AcpClientError(
            'runtime',
            `ACP 智能体 "${input.agentId}" 不支持会话恢复 (session/load)`,
          );
        }
        const loaded = await runWithTimeout(this.probeTimeoutMs, (signal) =>
          spawned.connection.agent.request(
            AGENT_METHODS.session_load,
            { sessionId: input.sessionId!, cwd, mcpServers: [] },
            { cancellationSignal: signal, stopWaitingOnCancel: true },
          ),
        );
        sessionId = input.sessionId;
        parsed = parseConfigOptions(loaded?.configOptions);
      } else {
        const created = await runWithTimeout(this.probeTimeoutMs, (signal) =>
          spawned.connection.agent.request(
            AGENT_METHODS.session_new,
            { cwd, mcpServers: [] },
            { cancellationSignal: signal, stopWaitingOnCancel: true },
          ),
        );
        sessionId = created.sessionId;
        parsed = parseConfigOptions(created.configOptions);
      }

      const key = this.warmKey(input.agentId, sessionId);
      const previous = this.warmSessions.get(key);
      if (previous) {
        await this.evictWarmSession(key);
      }
      const entry: WarmSessionEntry = {
        key,
        agentId: input.agentId,
        sessionId,
        cwd,
        child: spawned.child,
        connection: spawned.connection,
        init: spawned.init,
        modelConfigId: parsed.modelConfigId,
        thinkingConfigId: parsed.thinkingConfigId,
        supportsCloseSession,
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

      const prev = this.statusCache.get(input.agentId);
      const mapped = mapAuthMethods(spawned.init.authMethods);
      this.statusCache.set(input.agentId, {
        connected: true,
        authenticated: true,
        needsAuth: false,
        ...(spawned.init.agentInfo
          ? {
              agentInfo: {
                name: spawned.init.agentInfo.name,
                ...(spawned.init.agentInfo.title ? { title: spawned.init.agentInfo.title } : {}),
                version: spawned.init.agentInfo.version,
              },
            }
          : {}),
        authMethods: mapped.views,
        terminalEnvByMethod: mapped.terminalEnvByMethod,
        supportsLogout: Boolean(spawned.init.agentCapabilities?.auth?.logout),
        supportsLoadSession,
        supportsCloseSession,
        models: parsed.models.length > 0 ? parsed.models : prev?.models ?? [],
        thinkingLevels:
          parsed.thinkingLevels.length > 0 ? parsed.thinkingLevels : prev?.thinkingLevels ?? [],
        lastCheckedAt: this.now(),
      });

      return await this.enqueueOnWarmSession(entry, config, input, timeoutSec);
    } catch (error) {
      await spawned.close();
      if (isAuthRequiredError(error)) {
        const prev = this.statusCache.get(input.agentId);
        const mapped = mapAuthMethods(spawned.init.authMethods);
        this.statusCache.set(input.agentId, {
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
        });
        throw new AcpClientError('auth_required', ACP_AUTH_REQUIRED_MESSAGE, { cause: error });
      }
      if (error instanceof AcpClientError) throw error;
      throw new AcpClientError('runtime', errorMessageOf(error), { cause: error });
    }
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

    const model = input.model?.trim() || config.defaultModel?.trim();
    if (model && entry.modelConfigId) {
      await runWithTimeout(this.probeTimeoutMs, (signal) =>
        entry.connection.agent.request(
          AGENT_METHODS.session_set_config_option,
          { sessionId: entry.sessionId, configId: entry.modelConfigId!, value: model },
          { cancellationSignal: signal, stopWaitingOnCancel: true },
        ),
      );
    }

    const thinking = input.thinkingLevel?.trim() || config.defaultThinkingLevel?.trim();
    if (thinking && entry.thinkingConfigId) {
      await runWithTimeout(this.probeTimeoutMs, (signal) =>
        entry.connection.agent.request(
          AGENT_METHODS.session_set_config_option,
          { sessionId: entry.sessionId, configId: entry.thinkingConfigId!, value: thinking },
          { cancellationSignal: signal, stopWaitingOnCancel: true },
        ),
      );
    }

    const textChunks: string[] = [];
    const thinkingChunks: string[] = [];
    const toolCalls: string[] = [];
    const seenToolIds = new Set<string>();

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

    entry.activeListener = (notification: SessionNotification) => {
      if (notification.sessionId !== entry.sessionId) return;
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
          output,
          isError: update.status === 'failed',
        });
      } else if (update.sessionUpdate === 'config_option_update') {
        const parsed = parseConfigOptions(update.configOptions);
        if (parsed.modelConfigId) entry.modelConfigId = parsed.modelConfigId;
        if (parsed.thinkingConfigId) entry.thinkingConfigId = parsed.thinkingConfigId;
      }
    };

    const timeoutController = new AbortController();
    let timedOut = false;
    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      timeoutController.abort();
    }, timeoutSec * 1000);
    timeoutTimer.unref?.();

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
    timeoutController.signal.addEventListener('abort', onTimeoutAbort, { once: true });

    const combinedSignal = input.signal
      ? AbortSignal.any([input.signal, timeoutController.signal])
      : timeoutController.signal;

    try {
      const response = await entry.connection.agent.request(
        AGENT_METHODS.session_prompt,
        {
          sessionId: entry.sessionId,
          prompt: [{ type: 'text', text: input.prompt }],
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
      };
    } catch (error) {
      if (timedOut) {
        await this.evictWarmSession(entry.key);
        throw new AcpClientError(
          'timeout',
          `ACP 智能体 "${input.agentId}" 执行超时（${timeoutSec} 秒）`,
          { cause: error },
        );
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
      clearTimeout(timeoutTimer);
      input.signal?.removeEventListener('abort', onExternalAbort);
      timeoutController.signal.removeEventListener('abort', onTimeoutAbort);
      entry.activeListener = undefined;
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
