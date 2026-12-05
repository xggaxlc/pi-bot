import {
  AGENT_METHODS,
  type ContentBlock,
  type McpServer,
  type SessionConfigOption,
  type SessionNotification,
  type StopReason,
} from '@agentclientprotocol/sdk';
import type {
  AcpAgentConfig,
  AcpAgentInfoView,
  AcpAgentInput,
  AcpAgentStatus,
  AcpAuthMethodView,
  AcpPermissionMode,
  AcpUsageView,
} from '../../contracts/acp.js';
import {
  ACP_AUTH_REQUIRED_MESSAGE,
  ACP_MAX_TURN_WALL_CLOCK_SEC,
  loadAcpConfig,
  normalizeAcpAgentInput,
  saveAcpConfig,
} from '../../domain/acp-config.js';
import { createLogger } from '../../log.js';
import {
  AcpStatusCache,
  buildStatusView,
  flushAcpProbeCache,
  type ProbeSummary,
} from './probe-cache.js';
import {
  DEFAULT_IDLE_TTL_MS,
  DEFAULT_MAX_WARM_SESSIONS,
  WarmSessionPool,
  buildAcpChildEnv,
  isPlatformOnlyEnvKey,
  killAcpProcessGroup,
  resolveWorkingDir,
  runUsageCliCommand,
  spawnAndInitializeProcess,
  type SpawnedConnection,
  type WarmSessionEntry,
} from './process-pool.js';
import {
  AcpClientError,
  buildNewSessionRequest,
  buildUsageCommandArgs,
  errorMessageOf,
  extractToolUpdateOutput,
  isAuthRequiredError,
  mapAuthMethods,
  parseAcpUsageJson,
  parseConfigOptions,
  resolveThinkingValue,
  selectPermissionOutcome,
  type AcpPromptStreamEvent,
  type ParsedConfigChoices,
} from './protocol-options.js';
import {
  createTurnTimeoutWatchdog,
  formatTimeoutDuration,
  resolvePromptTimeoutSec,
  runWithTimeout,
  type AcpTurnActivityControl,
} from './turn-watchdog.js';

export {
  isPlatformOnlyEnvKey,
  buildAcpChildEnv,
  killAcpProcessGroup,
  AcpClientError,
  resolveThinkingValue,
  flushAcpProbeCache,
  selectPermissionOutcome,
  resolvePromptTimeoutSec,
  buildUsageCommandArgs,
  parseAcpUsageJson,
};
export type { AcpTurnActivityControl, AcpPromptStreamEvent };

const log = createLogger('acp-manager');

const DEFAULT_PROBE_TIMEOUT_MS = 15_000;
/** `session/new` / `session/load` on a cold CLI is slower than a probe: 45s, not the probe's 15s. */
const SESSION_CREATE_TIMEOUT_MS = 45_000;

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

export class AcpClientManager {
  private readonly now: () => number;
  private readonly probeTimeoutMs: number;
  private readonly sessionCreateTimeoutMs: number;
  private readonly promptIdleTimeoutMs: number | undefined;
  private readonly maxTurnWallClockMs: number;
  private readonly clientVersion: string;
  private readonly statusCache: AcpStatusCache;
  private readonly pool: WarmSessionPool;
  private readonly inFlightProbes = new Map<string, Promise<AcpAgentStatus>>();
  private readonly inFlightUsage = new Map<string, Promise<AcpUsageView>>();

  constructor(options: AcpClientManagerOptions = {}) {
    this.now = options.now ?? Date.now;
    const idleTtlMs = options.idleTtlMs ?? DEFAULT_IDLE_TTL_MS;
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
    const maxWarmSessions = Math.max(1, options.maxWarmSessions ?? DEFAULT_MAX_WARM_SESSIONS);
    this.clientVersion = options.clientVersion ?? '1.0.0';
    this.statusCache = new AcpStatusCache(this.now);
    this.pool = new WarmSessionPool(idleTtlMs, maxWarmSessions, this.now);
  }

  getCachedAuthMethods(agentId: string): AcpAuthMethodView[] {
    return this.statusCache.getCachedAuthMethods(agentId);
  }

  getCachedTerminalEnv(agentId: string, methodId: string): Record<string, string> | undefined {
    return this.statusCache.getCachedTerminalEnv(agentId, methodId);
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
    return await spawnAndInitializeProcess(config, {
      ...options,
      clientVersion: this.clientVersion,
    });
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

    return await runUsageCliCommand(id, config, this.probeTimeoutMs, this.now);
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

      const cwd = resolveWorkingDir(config.cwd);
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
        this.statusCache.setAndPersist(id, summary, customPath);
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
          this.statusCache.setAndPersist(id, summary, customPath);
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
    this.statusCache.deleteAndPurge(id, customPath);
    return await this.probeAgent(id, customPath);
  }

  listStatuses(customPath?: string): AcpAgentStatus[] {
    const file = loadAcpConfig(customPath);
    const agents = file.acpAgents ?? {};
    return this.statusCache.listStatuses(agents, customPath);
  }

  upsertAgent(id: string, input: AcpAgentInput, customPath?: string): AcpAgentStatus {
    const file = loadAcpConfig(customPath);
    const agents = { ...file.acpAgents };
    const existing = agents[id];
    const normalized = normalizeAcpAgentInput(input, existing);
    agents[id] = normalized;
    saveAcpConfig({ ...file, acpAgents: agents }, customPath);
    this.statusCache.deleteAndPurge(id, customPath);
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
    this.statusCache.deleteAndPurge(id, customPath);
    return buildStatusView(id, updated);
  }

  async removeAgent(id: string, customPath?: string): Promise<boolean> {
    const file = loadAcpConfig(customPath);
    const agents = { ...file.acpAgents };
    if (!agents[id]) return false;
    delete agents[id];
    saveAcpConfig({ ...file, acpAgents: agents }, customPath);
    runHooks(removeCleanupHooks, id);
    this.statusCache.deleteAndPurge(id, customPath);
    await this.closeSessionsForAgent(id);
    return true;
  }

  async evictSession(agentId: string, sessionId: string, sessionScope?: string): Promise<void> {
    await this.pool.evictSession(agentId, sessionId, sessionScope);
  }

  async closeSessionsForAgent(agentId: string): Promise<void> {
    await this.pool.closeSessionsForAgent(agentId);
  }

  async closeAll(): Promise<void> {
    for (const hook of closeAllCleanupHooks) {
      try {
        hook();
      } catch {
        // ignore
      }
    }
    await this.pool.closeAll();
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

    const cwd = resolveWorkingDir(input.cwd || config.cwd);
    const timeoutSec = resolvePromptTimeoutSec(input.timeoutSec, config.timeoutSec);

    const existingWarm = input.sessionId
      ? this.pool.get(this.pool.warmKey(input.agentId, input.sessionId, input.sessionScope))
      : undefined;

    if (existingWarm && this.pool.isReusable(existingWarm, cwd)) {
      return await this.pool.enqueue(existingWarm, () =>
        this.executePromptTurn(existingWarm, config, input, timeoutSec),
      );
    }

    if (existingWarm) {
      await this.pool.evictWarmSession(existingWarm.key);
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
        const built = buildNewSessionRequest(cwd, mcpServers, spawned.init, input.systemPromptAppend);
        pendingSystemPromptFallback = built.pendingSystemPromptFallback;
        const created = await runWithTimeout(this.sessionCreateTimeoutMs, (signal) =>
          spawned.connection.agent.request(
            AGENT_METHODS.session_new,
            built.params,
            { cancellationSignal: signal, stopWaitingOnCancel: true },
          ),
        ).catch((error: unknown) => {
          throw this.sessionCreateFailed(input.agentId, 'session/new', error);
        });
        sessionId = created.sessionId;
        parsed = parseConfigOptions(created.configOptions);
      }

      const key = this.pool.warmKey(input.agentId, sessionId, input.sessionScope);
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
      await this.pool.register(key, entry);

      this.statusCache.syncFromSession(
        input.agentId,
        spawned.init,
        parsed,
        supportsLoadSession,
        supportsCloseSession,
        input.customPath,
      );

      // Cap the number of live external CLIs before this one starts a turn.
      await this.pool.enforceWarmSessionLimit(key);

      return await this.pool.enqueue(entry, () =>
        this.executePromptTurn(entry, config, input, timeoutSec),
      );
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
        this.statusCache.setAndPersist(input.agentId, authSummary, input.customPath);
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
          this.statusCache.syncFromSession(entry.agentId, entry.init, updated, undefined, undefined, entry.customPath);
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
        this.statusCache.syncFromSession(entry.agentId, entry.init, parsed, undefined, undefined, entry.customPath);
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

      this.pool.armIdleTimer(entry);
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
        await this.pool.evictWarmSession(entry.key);
        const message =
          timedOutReason === 'wall_clock'
            ? `ACP 智能体 "${input.agentId}" 单轮总耗时超过上限（${formatTimeoutDuration(maxWallClockMs)}），已强制中止`
            : `ACP 智能体 "${input.agentId}" 连续 ${formatTimeoutDuration(effectiveIdleTimeoutMs)}无响应，已超时中止`;
        throw new AcpClientError('timeout', message, { cause: error });
      }
      if (input.signal?.aborted) {
        await this.pool.evictWarmSession(entry.key);
        throw new AcpClientError('cancelled', `ACP 智能体 "${input.agentId}" 执行已取消`, {
          cause: error,
        });
      }
      if (isAuthRequiredError(error)) {
        await this.pool.evictWarmSession(entry.key);
        throw new AcpClientError('auth_required', ACP_AUTH_REQUIRED_MESSAGE, { cause: error });
      }
      await this.pool.evictWarmSession(entry.key);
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
