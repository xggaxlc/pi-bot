import {
  AGENT_METHODS,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionNotification,
} from '@agentclientprotocol/sdk/unstable';
import type {
  AcpAgentConfig,
  AcpAgentInfoView,
  AcpAgentStatus,
  AcpAuthMethodView,
  AcpOptionChoiceView,
  AcpPermissionMode,
  AcpUsageView,
} from '../../../contracts/acp.js';
import {
  ACP_AUTH_REQUIRED_MESSAGE,
  loadAcpConfig,
} from '../../../domain/acp-config.js';
import {
  buildStatusView,
  flushAcpProbeCache,
  type ProbeSummary,
} from '../probe-cache.js';
import {
  resolveWorkingDir,
  runUsageCliCommand,
  spawnAndInitializeProcess,
  type SpawnedConnection,
} from '../process-pool.js';
import {
  ACP_QUOTA_UNSUPPORTED_MESSAGE,
  AcpClientError,
  errorMessageOf,
  isAntigravityInit,
  isAuthRequiredError,
  mapAuthMethods,
  parseConfigOptions,
  supportsAcpUsageCli,
  supportsQuotaStatus,
  supportsSteering,
  type ParsedConfigChoices,
} from '../protocol-options.js';
import {
  fetchQuotaStatusOnConnection,
  fetchQuotaStatusWithTempProcess,
} from '../quota-status.js';
import { runWithTimeout } from '../turn-watchdog.js';
import type { AcpClientManagerState } from './internal.js';

const MAX_MODELS_THINKING_PROBE = 24;
const PER_MODEL_PROBE_TIMEOUT_MS = 3000;

function isUnsupportedOrTimeoutProbeError(error: unknown): boolean {
  if (error && typeof error === 'object') {
    const code = (error as { code?: unknown }).code;
    if (code === -32601) return true;
    const name = (error as { name?: unknown }).name;
    if (name === 'AbortError' || name === 'TimeoutError') return true;
  }
  const msg = errorMessageOf(error);
  return /method not found|abort|timed? ?out/i.test(msg);
}

async function probeModelsThinkingLevels(
  connection: SpawnedConnection['connection'],
  sessionId: string,
  parsed: ParsedConfigChoices,
  probeTimeoutMs: number,
): Promise<AcpOptionChoiceView[]> {
  if (!parsed.modelConfigId || parsed.models.length === 0) {
    return parsed.models;
  }
  const byModel = new Map<string, AcpOptionChoiceView[]>();
  if (parsed.currentModel) {
    byModel.set(parsed.currentModel, [...parsed.thinkingLevels]);
  }
  const stepTimeoutMs = Math.min(probeTimeoutMs, PER_MODEL_PROBE_TIMEOUT_MS);
  for (const model of parsed.models.slice(0, MAX_MODELS_THINKING_PROBE)) {
    if (model.id === parsed.currentModel) continue;
    try {
      const res = await runWithTimeout(stepTimeoutMs, (signal) =>
        connection.agent.request(
          AGENT_METHODS.session_set_config_option,
          { sessionId, configId: parsed.modelConfigId!, value: model.id },
          { cancellationSignal: signal, stopWaitingOnCancel: true },
        ),
      );
      if (Array.isArray(res?.configOptions)) {
        const updated = parseConfigOptions(res.configOptions);
        byModel.set(model.id, [...updated.thinkingLevels]);
      }
    } catch (err) {
      if (isUnsupportedOrTimeoutProbeError(err)) break;
    }
  }
  return parsed.models.map((model) => {
    const levels = byModel.get(model.id);
    return levels !== undefined ? { ...model, thinkingLevels: levels } : model;
  });
}

export function getCachedAuthMethods(state: AcpClientManagerState, agentId: string): AcpAuthMethodView[] {
    return state.statusCache.getCachedAuthMethods(agentId);
  }

export function getCachedTerminalEnv(state: AcpClientManagerState, agentId: string, methodId: string): Record<string, string> | undefined {
    return state.statusCache.getCachedTerminalEnv(agentId, methodId);
  }

export async function spawnAndInitialize(
    state: AcpClientManagerState,
    config: AcpAgentConfig,
    options: {
      cwd?: string;
      permissionMode?: AcpPermissionMode;
      launchPermissionMode?: AcpPermissionMode;
      onUpdate?: (notification: SessionNotification) => void;
      onCustomNotification?: (method: string, params: unknown) => void;
      onPermissionRequest?: (sessionId: string) => void;
      handlePermissionRequest?: (params: RequestPermissionRequest) => Promise<RequestPermissionResponse | undefined>;
      elicitationAgentId?: string;
      allowElicitation?: boolean;
      sessionKind?: string;
      resolveElicitationPolicy?: () => { allowElicitation: boolean; sessionKind?: string };
      signal?: AbortSignal;
      timeoutMs?: number;
    } = {},
  ): Promise<SpawnedConnection> {
    return await spawnAndInitializeProcess(config, {
      ...options,
      clientVersion: state.clientVersion,
    });
  }

export async function discoverAuthMethods(
    state: AcpClientManagerState,
    id: string,
    customPath?: string,
  ): Promise<{ config: AcpAgentConfig; authMethods: AcpAuthMethodView[]; supportsLogout: boolean }> {
    const file = loadAcpConfig(customPath);
    const config = file.acpAgents?.[id];
    if (!config) {
      throw new AcpClientError('not_found', `ACP 智能体 "${id}" 不存在`);
    }
    const spawned = await spawnAndInitialize(state, config, {
      permissionMode: 'deny_all',
      timeoutMs: state.probeTimeoutMs,
    });
    try {
      const mapped = mapAuthMethods(spawned.init.authMethods);
      const authMethods = mapped.views;
      const supportsLogout = Boolean(spawned.init.agentCapabilities?.auth?.logout);
      const prev = state.statusCache.get(id);
      state.statusCache.set(id, {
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
        ...(supportsSteering(spawned.init) ? { supportsSteering: true } : {}),
        supportsQuotaStatus: supportsQuotaStatus(spawned.init),
        models: prev?.models ?? [],
        thinkingLevels: prev?.thinkingLevels ?? [],
        lastCheckedAt: state.now(),
      });
      return { config, authMethods, supportsLogout };
    } finally {
      await spawned.close();
    }
  }

export async function probeAgent(state: AcpClientManagerState, id: string, customPath?: string): Promise<AcpAgentStatus> {
    const probeKey = `${customPath ?? ''}::${id}`;
    const existing = state.inFlightProbes.get(probeKey);
    if (existing) return existing;

    const pending = probeAgentOnce(state, id, customPath).finally(() => {
      if (state.inFlightProbes.get(probeKey) === pending) {
        state.inFlightProbes.delete(probeKey);
      }
      // An explicit probe is a user-visible action: make its cache write durable before answering, instead of waiting
      // for the 500ms coalescing window (the chatty in-run updates are what the batching is for).
      flushAcpProbeCache();
    });
    state.inFlightProbes.set(probeKey, pending);
    return pending;
  }

export function fetchUsage(state: AcpClientManagerState, id: string, customPath?: string): Promise<AcpUsageView> {
    const usageKey = `${customPath ?? ''}::${id}`;
    const existing = state.inFlightUsage.get(usageKey);
    if (existing) return existing;

    const pending = fetchUsageOnce(state, id, customPath).finally(() => {
      if (state.inFlightUsage.get(usageKey) === pending) {
        state.inFlightUsage.delete(usageKey);
      }
    });
    state.inFlightUsage.set(usageKey, pending);
    return pending;
  }

export async function fetchUsageOnce(state: AcpClientManagerState, id: string, customPath?: string): Promise<AcpUsageView> {
    const file = loadAcpConfig(customPath);
    const config = file.acpAgents?.[id];
    if (!config) {
      throw new AcpClientError('not_found', `ACP 智能体 "${id}" 不存在`);
    }
    if (config.enabled === false) {
      throw new AcpClientError('disabled', `ACP 智能体 "${id}" 已停用`);
    }

    const cachedProbe = state.statusCache.get(id);
    if (supportsAcpUsageCli(config, cachedProbe?.agentInfo)) {
      return await runUsageCliCommand(id, config, state.probeTimeoutMs, state.now);
    }

    const idleSession = state.pool.findIdleSession(
      id,
      (entry) => (entry.customPath ?? '') === (customPath ?? ''),
    );
    if (idleSession) {
      if (supportsQuotaStatus(idleSession.init)) {
        try {
          return await fetchQuotaStatusOnConnection(
            id,
            idleSession.connection,
            idleSession.init,
            state.probeTimeoutMs,
            state.now,
          );
        } catch (error) {
          const dead =
            idleSession.connection.signal.aborted ||
            idleSession.child.exitCode !== null ||
            idleSession.child.signalCode !== null;
          if (
            !dead ||
            (error instanceof AcpClientError &&
              (error.code === 'unsupported' || error.code === 'auth_required' || error.code === 'timeout'))
          ) {
            throw error;
          }
        }
      } else if (!cachedProbe && isAntigravityInit(idleSession.init)) {
        return await runUsageCliCommand(id, config, state.probeTimeoutMs, state.now);
      } else {
        throw new AcpClientError('unsupported', ACP_QUOTA_UNSUPPORTED_MESSAGE);
      }
    }

    if (cachedProbe?.connected === true && cachedProbe.supportsQuotaStatus === false) {
      throw new AcpClientError('unsupported', ACP_QUOTA_UNSUPPORTED_MESSAGE);
    }

    const result = await fetchQuotaStatusWithTempProcess(state, id, config, {
      allowLegacyAgyFallback: !cachedProbe,
    });
    if (result.fallbackToUsageCli) {
      return await runUsageCliCommand(id, config, state.probeTimeoutMs, state.now);
    }
    return result.usage;
  }

export async function probeAgentOnce(state: AcpClientManagerState, id: string, customPath?: string): Promise<AcpAgentStatus> {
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
        authMethods: state.statusCache.get(id)?.authMethods ?? [],
        supportsLogout: state.statusCache.get(id)?.supportsLogout ?? false,
        supportsLoadSession: state.statusCache.get(id)?.supportsLoadSession ?? false,
        supportsCloseSession: state.statusCache.get(id)?.supportsCloseSession ?? false,
        models: [],
        thinkingLevels: [],
        lastCheckedAt: state.now(),
      };
      state.statusCache.set(id, disabledSummary);
      return buildStatusView(id, config, disabledSummary);
    }

    let spawned: SpawnedConnection | undefined;
    try {
      spawned = await spawnAndInitialize(state, config, {
        permissionMode: 'deny_all',
        timeoutMs: state.probeTimeoutMs,
      });
      const init = spawned.init;
      const mapped = mapAuthMethods(init.authMethods);
      const authMethods = mapped.views;
      const supportsLogout = Boolean(init.agentCapabilities?.auth?.logout);
      const supportsLoadSession = Boolean(init.agentCapabilities?.loadSession);
      const supportsCloseSession = Boolean(init.agentCapabilities?.sessionCapabilities?.close);
      const agentSupportsSteering = supportsSteering(init);
      const agentSupportsQuotaStatus = supportsQuotaStatus(init);
      const agentInfo: AcpAgentInfoView | undefined = init.agentInfo
        ? {
            name: init.agentInfo.name,
            ...(init.agentInfo.title ? { title: init.agentInfo.title } : {}),
            version: init.agentInfo.version,
          }
        : undefined;

      const cwd = resolveWorkingDir(config.cwd);
      try {
        const sessionRes = await runWithTimeout(state.probeTimeoutMs, (signal) =>
          spawned!.connection.agent.request(
            AGENT_METHODS.session_new,
            { cwd, mcpServers: [] },
            { cancellationSignal: signal, stopWaitingOnCancel: true },
          ),
        );
        const parsed = parseConfigOptions(sessionRes.configOptions);
        const models = await probeModelsThinkingLevels(
          spawned.connection,
          sessionRes.sessionId,
          parsed,
          state.probeTimeoutMs,
        );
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
          ...(agentSupportsSteering ? { supportsSteering: true } : {}),
          supportsQuotaStatus: agentSupportsQuotaStatus,
          ...(parsed.currentModel ? { initialModel: parsed.currentModel } : {}),
          models,
          thinkingLevels: parsed.thinkingLevels,
          lastCheckedAt: state.now(),
        };
        state.statusCache.setAndPersist(id, summary, customPath);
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
            ...(agentSupportsSteering ? { supportsSteering: true } : {}),
            supportsQuotaStatus: agentSupportsQuotaStatus,
            models: [],
            thinkingLevels: [],
            error: ACP_AUTH_REQUIRED_MESSAGE,
            lastCheckedAt: state.now(),
          };
          state.statusCache.setAndPersist(id, summary, customPath);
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
          ...(agentSupportsSteering ? { supportsSteering: true } : {}),
          supportsQuotaStatus: agentSupportsQuotaStatus,
          models: [],
          thinkingLevels: [],
          error: errorMessageOf(sessionError),
          lastCheckedAt: state.now(),
        };
        state.statusCache.set(id, summary);
        return buildStatusView(id, config, summary);
      }
    } catch (error) {
      const prev = state.statusCache.get(id);
      const summary: ProbeSummary = {
        connected: false,
        authenticated: 'unknown',
        needsAuth: false,
        authMethods: [],
        supportsLogout: false,
        supportsLoadSession: false,
        supportsCloseSession: false,
        ...(prev?.supportsSteering ? { supportsSteering: true } : {}),
        ...(typeof prev?.supportsQuotaStatus === 'boolean'
          ? { supportsQuotaStatus: prev.supportsQuotaStatus }
          : {}),
        models: [],
        thinkingLevels: [],
        error: errorMessageOf(error),
        lastCheckedAt: state.now(),
      };
      state.statusCache.set(id, summary);
      return buildStatusView(id, config, summary);
    } finally {
      if (spawned) {
        await spawned.close();
      }
    }
  }
