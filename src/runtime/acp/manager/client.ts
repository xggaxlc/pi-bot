import type {
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionNotification,
} from '@agentclientprotocol/sdk/unstable';
import type {
  AcpAgentConfig,
  AcpAgentInput,
  AcpAgentStatus,
  AcpAuthMethodView,
  AcpPermissionMode,
  AcpUsageView,
} from '../../../contracts/acp.js';
import { ACP_MAX_TURN_WALL_CLOCK_SEC } from '../../../domain/acp-config.js';
import { AcpStatusCache } from '../probe-cache.js';
import {
  DEFAULT_IDLE_TTL_MS,
  DEFAULT_MAX_WARM_SESSIONS,
  WarmSessionPool,
  type SpawnedConnection,
  type WarmSessionEntry,
  type WarmSessionProcess,
} from '../process-pool.js';
import type { ParsedConfigChoices } from '../protocol-options.js';
import {
  DEFAULT_PROBE_TIMEOUT_MS,
  SESSION_CREATE_TIMEOUT_MS,
  SESSION_LOAD_SLOW_HINT_MS,
  SESSION_LOAD_TIMEOUT_MS,
} from './shared.js';
import type {
  AcpClientManagerOptions,
  AcpRunPromptInput,
  AcpRunPromptResult,
} from './types.js';
import type { AcpClientManagerInternal } from './internal.js';
import {
  getCachedAuthMethods as getCachedAuthMethodsImpl,
  getCachedTerminalEnv as getCachedTerminalEnvImpl,
  spawnAndInitialize as spawnAndInitializeImpl,
  discoverAuthMethods as discoverAuthMethodsImpl,
  probeAgent as probeAgentImpl,
  fetchUsage as fetchUsageImpl,
  fetchUsageOnce as fetchUsageOnceImpl,
  probeAgentOnce as probeAgentOnceImpl,
} from './probe.js';
import {
  logoutAgent as logoutAgentImpl,
  listStatuses as listStatusesImpl,
  upsertAgent as upsertAgentImpl,
  setAgentEnabled as setAgentEnabledImpl,
  removeAgent as removeAgentImpl,
  evictSession as evictSessionImpl,
  closeSessionsForAgent as closeSessionsForAgentImpl,
  closeAll as closeAllImpl,
  sessionsUnderDir as sessionsUnderDirImpl,
  closeSessionsUnderDir as closeSessionsUnderDirImpl,
} from './registry.js';
import {
  runPrompt as runPromptImpl,
  sessionCreateFailed as sessionCreateFailedImpl,
  learnSessionConfig as learnSessionConfigImpl,
  executePromptTurn as executePromptTurnImpl,
} from './prompt.js';
import {
  supportsAgentSteering as supportsAgentSteeringImpl,
  steerSession as steerSessionImpl,
  type AcpSteerSessionInput,
} from './steering.js';

export class AcpClientManager {
  private readonly now: () => number;
  private readonly probeTimeoutMs: number;
  private readonly sessionCreateTimeoutMs: number;
  private readonly sessionLoadTimeoutMs: number;
  private readonly sessionLoadSlowHintMs: number;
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
    this.sessionLoadTimeoutMs = options.sessionLoadTimeoutMs ?? SESSION_LOAD_TIMEOUT_MS;
    this.sessionLoadSlowHintMs = options.sessionLoadSlowHintMs ?? SESSION_LOAD_SLOW_HINT_MS;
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
    return getCachedAuthMethodsImpl.call(this as unknown as AcpClientManagerInternal, agentId);
  }

  getCachedTerminalEnv(agentId: string, methodId: string): Record<string, string> | undefined {
    return getCachedTerminalEnvImpl.call(this as unknown as AcpClientManagerInternal, agentId, methodId);
  }

  async spawnAndInitialize(
    config: AcpAgentConfig,
    options: {
      cwd?: string;
      permissionMode?: AcpPermissionMode;
      onUpdate?: (notification: SessionNotification) => void;
      onCustomNotification?: (method: string, params: unknown) => void;
      onPermissionRequest?: (sessionId: string) => void;
      handlePermissionRequest?: (params: RequestPermissionRequest) => Promise<RequestPermissionResponse | undefined>;
      signal?: AbortSignal;
      timeoutMs?: number;
    } = {},
  ): Promise<SpawnedConnection> {
    return spawnAndInitializeImpl.call(this as unknown as AcpClientManagerInternal, config, options);
  }

  async discoverAuthMethods(
    id: string,
    customPath?: string,
  ): Promise<{ config: AcpAgentConfig; authMethods: AcpAuthMethodView[]; supportsLogout: boolean }> {
    return discoverAuthMethodsImpl.call(this as unknown as AcpClientManagerInternal, id, customPath);
  }

  async probeAgent(id: string, customPath?: string): Promise<AcpAgentStatus> {
    return probeAgentImpl.call(this as unknown as AcpClientManagerInternal, id, customPath);
  }

  fetchUsage(id: string, customPath?: string): Promise<AcpUsageView> {
    return fetchUsageImpl.call(this as unknown as AcpClientManagerInternal, id, customPath);
  }

  private async fetchUsageOnce(id: string, customPath?: string): Promise<AcpUsageView> {
    return fetchUsageOnceImpl.call(this as unknown as AcpClientManagerInternal, id, customPath);
  }

  private async probeAgentOnce(id: string, customPath?: string): Promise<AcpAgentStatus> {
    return probeAgentOnceImpl.call(this as unknown as AcpClientManagerInternal, id, customPath);
  }

  async logoutAgent(id: string, customPath?: string): Promise<AcpAgentStatus> {
    return logoutAgentImpl.call(this as unknown as AcpClientManagerInternal, id, customPath);
  }

  listStatuses(customPath?: string): AcpAgentStatus[] {
    return listStatusesImpl.call(this as unknown as AcpClientManagerInternal, customPath);
  }

  upsertAgent(id: string, input: AcpAgentInput, customPath?: string): AcpAgentStatus {
    return upsertAgentImpl.call(this as unknown as AcpClientManagerInternal, id, input, customPath);
  }

  async setAgentEnabled(
    id: string,
    enabled: boolean,
    customPath?: string,
  ): Promise<AcpAgentStatus | undefined> {
    return setAgentEnabledImpl.call(this as unknown as AcpClientManagerInternal, id, enabled, customPath);
  }

  async removeAgent(id: string, customPath?: string): Promise<boolean> {
    return removeAgentImpl.call(this as unknown as AcpClientManagerInternal, id, customPath);
  }

  async evictSession(agentId: string, sessionId: string, sessionScope?: string): Promise<void> {
    return evictSessionImpl.call(this as unknown as AcpClientManagerInternal, agentId, sessionId, sessionScope);
  }

  async closeSessionsForAgent(agentId: string): Promise<void> {
    return closeSessionsForAgentImpl.call(this as unknown as AcpClientManagerInternal, agentId);
  }

  /** 还活着且 cwd 在这个目录里的热会话。删 Bot 前先看是谁占着（规格 §3.2）。 */
  sessionsUnderDir(dir: string): WarmSessionProcess[] {
    return sessionsUnderDirImpl.call(this as unknown as AcpClientManagerInternal, dir);
  }

  /** 关掉 cwd 在这个目录里的会话，返回关掉的数量。 */
  async closeSessionsUnderDir(dir: string): Promise<number> {
    return await closeSessionsUnderDirImpl.call(this as unknown as AcpClientManagerInternal, dir);
  }

  async closeAll(): Promise<void> {
    return closeAllImpl.call(this as unknown as AcpClientManagerInternal);
  }

  async runPrompt(input: AcpRunPromptInput): Promise<AcpRunPromptResult> {
    return runPromptImpl.call(this as unknown as AcpClientManagerInternal, input);
  }

  supportsSteering(agentId: string): boolean {
    return supportsAgentSteeringImpl.call(this as unknown as AcpClientManagerInternal, agentId);
  }

  async steerSession(input: AcpSteerSessionInput): Promise<boolean> {
    return steerSessionImpl.call(this as unknown as AcpClientManagerInternal, input);
  }

  /** Readable `session/new` / `session/load` failures: the raw AbortError told the user nothing. */
  private sessionCreateFailed(agentId: string, op: 'session/new' | 'session/load', error: unknown): Error {
    return sessionCreateFailedImpl.call(this as unknown as AcpClientManagerInternal, agentId, op, error);
  }

  /** Learn the session config schema (model / thought_level ids + choices) with a throwaway `session/new`. */
  private async learnSessionConfig(
    spawned: SpawnedConnection,
    cwd: string,
  ): Promise<ParsedConfigChoices | undefined> {
    return learnSessionConfigImpl.call(this as unknown as AcpClientManagerInternal, spawned, cwd);
  }

  private async executePromptTurn(
    entry: WarmSessionEntry,
    config: AcpAgentConfig,
    input: AcpRunPromptInput,
    timeoutSec: number,
  ): Promise<AcpRunPromptResult> {
    return executePromptTurnImpl.call(this as unknown as AcpClientManagerInternal, entry, config, input, timeoutSec);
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
