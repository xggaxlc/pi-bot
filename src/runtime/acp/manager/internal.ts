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
import type { AcpStatusCache } from '../probe-cache.js';
import type {
  WarmSessionPool,
  SpawnedConnection,
  WarmSessionEntry,
} from '../process-pool.js';
import type { ParsedConfigChoices } from '../protocol-options.js';
import type { WarmSessionProcess } from '../process-pool.js';
import type {
  AcpRunPromptInput,
  AcpRunPromptResult,
} from './types.js';
import type { AcpSteerSessionInput } from './steering.js';

/**
 * Sibling-module view of AcpClientManager. Methods that moved out of the class
 * keep the original statements and still run with the manager instance as `this`.
 * Not part of the public entry (`manager.ts` does not re-export this).
 */
export interface AcpClientManagerInternal {
  readonly now: () => number;
  readonly probeTimeoutMs: number;
  readonly sessionCreateTimeoutMs: number;
  readonly sessionLoadTimeoutMs: number;
  readonly sessionLoadSlowHintMs: number;
  readonly promptIdleTimeoutMs: number | undefined;
  readonly maxTurnWallClockMs: number;
  readonly clientVersion: string;
  readonly statusCache: AcpStatusCache;
  readonly pool: WarmSessionPool;
  readonly inFlightProbes: Map<string, Promise<AcpAgentStatus>>;
  readonly inFlightUsage: Map<string, Promise<AcpUsageView>>;

  getCachedAuthMethods(agentId: string): AcpAuthMethodView[];

  getCachedTerminalEnv(agentId: string, methodId: string): Record<string, string> | undefined;

  spawnAndInitialize(
    config: AcpAgentConfig,
    options: {
      cwd?: string;
      permissionMode?: AcpPermissionMode;
      onUpdate?: (notification: SessionNotification) => void;
      onPermissionRequest?: (sessionId: string) => void;
      handlePermissionRequest?: (params: RequestPermissionRequest) => Promise<RequestPermissionResponse | undefined>;
      elicitationAgentId?: string;
      allowElicitation?: boolean;
      sessionKind?: string;
      resolveElicitationPolicy?: () => { allowElicitation: boolean; sessionKind?: string };
      signal?: AbortSignal;
      timeoutMs?: number;
    },
  ): Promise<SpawnedConnection>;

  discoverAuthMethods(
    id: string,
    customPath?: string,
  ): Promise<{ config: AcpAgentConfig; authMethods: AcpAuthMethodView[]; supportsLogout: boolean }>;

  probeAgent(id: string, customPath?: string): Promise<AcpAgentStatus>;

  fetchUsage(id: string, customPath?: string): Promise<AcpUsageView>;

  fetchUsageOnce(id: string, customPath?: string): Promise<AcpUsageView>;

  probeAgentOnce(id: string, customPath?: string): Promise<AcpAgentStatus>;

  logoutAgent(id: string, customPath?: string): Promise<AcpAgentStatus>;

  listStatuses(customPath?: string): AcpAgentStatus[];

  upsertAgent(id: string, input: AcpAgentInput, customPath?: string): AcpAgentStatus;

  setAgentEnabled(
    id: string,
    enabled: boolean,
    customPath?: string,
  ): Promise<AcpAgentStatus | undefined>;

  removeAgent(id: string, customPath?: string): Promise<boolean>;

  evictSession(agentId: string, sessionId: string, sessionScope?: string): Promise<void>;

  closeSessionsForAgent(agentId: string): Promise<void>;

  sessionsUnderDir(dir: string): WarmSessionProcess[];

  closeSessionsUnderDir(dir: string): Promise<number>;

  closeAll(): Promise<void>;

  runPrompt(input: AcpRunPromptInput): Promise<AcpRunPromptResult>;

  supportsSteering(agentId: string): boolean;

  steerSession(input: AcpSteerSessionInput): Promise<boolean>;

  sessionCreateFailed(agentId: string, op: 'session/new' | 'session/load', error: unknown): Error;

  learnSessionConfig(
    spawned: SpawnedConnection,
    cwd: string,
  ): Promise<ParsedConfigChoices | undefined>;

  executePromptTurn(
    entry: WarmSessionEntry,
    config: AcpAgentConfig,
    input: AcpRunPromptInput,
    timeoutSec: number,
  ): Promise<AcpRunPromptResult>;
}
