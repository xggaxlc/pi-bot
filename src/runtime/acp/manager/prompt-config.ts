import {
  AGENT_METHODS,
  type SessionConfigOption,
  type SessionModeState,
} from '@agentclientprotocol/sdk/unstable';
import type { AcpAgentConfig } from '../../../contracts/acp.js';
import { ACP_AUTH_REQUIRED_MESSAGE } from '../../../domain/acp-config.js';
import type { ProbeSummary } from '../probe-cache.js';
import type { SpawnedConnection, WarmSessionEntry } from '../process-pool.js';
import {
  AcpClientError,
  errorMessageOf,
  mapAuthMethods,
  parseConfigOptions,
  resolveThinkingValue,
  type AcpTimeoutPartialProgress,
  type ParsedConfigChoices,
} from '../protocol-options.js';
import { redactSecretsInText } from '../output-sanitize.js';
import { runWithTimeout } from '../turn-watchdog.js';
import type { AcpClientManagerState } from './internal.js';
import { log } from './shared.js';
import type { AcpRunPromptInput } from './types.js';

export function sessionCreateFailed(
  state: AcpClientManagerState,
  agentId: string,
  op: 'session/new' | 'session/load',
  error: unknown,
): Error {
  const label = op === 'session/load' ? '恢复会话' : '创建会话';
  if (error instanceof AcpClientError) return error;
  const name = (error as { name?: unknown } | null)?.name;
  const message = redactSecretsInText(errorMessageOf(error));
  const aborted =
    name === 'AbortError' ||
    name === 'TimeoutError' ||
    /abort|cancel|timed? ?out/i.test(message);
  const timeoutMs = op === 'session/load' ? state.sessionLoadTimeoutMs : state.sessionCreateTimeoutMs;
  const seconds = Math.round(timeoutMs / 1000);
  if (aborted) {
    const detail =
      op === 'session/load'
        ? `ACP 智能体 "${agentId}" 恢复会话超时（${seconds} 秒）：会话记录可能太大或网络较慢，历史没有丢失，可稍后重试`
        : `ACP 智能体 "${agentId}" ${label}超时（${seconds} 秒）：CLI 可能卡在登录、网络或首次下载；可稍后重试或重新授权`;
    return new AcpClientError('timeout', detail, { cause: error });
  }
  return new AcpClientError('runtime', `ACP 智能体 "${agentId}" ${label}失败：${message}`, {
    cause: error,
  });
}

export async function learnSessionConfig(
  state: AcpClientManagerState,
  spawned: SpawnedConnection,
  cwd: string,
  onModes?: (modes: SessionModeState | null | undefined) => void,
): Promise<ParsedConfigChoices | undefined> {
  let created:
    | { sessionId: string; configOptions?: SessionConfigOption[] | null; modes?: SessionModeState | null }
    | undefined;
  try {
    created = await runWithTimeout(state.probeTimeoutMs, (signal) =>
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
  onModes?.(created.modes);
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

export async function applySessionThinkingOverride(
  state: AcpClientManagerState,
  entry: WarmSessionEntry,
  config: AcpAgentConfig,
  input: AcpRunPromptInput,
): Promise<{ supportsThinking: boolean; requestedThinking: string | undefined }> {
  const supportsThinking = Boolean(entry.thinkingConfigId && entry.thinkingLevels.length > 0);
  const requestedThinking = supportsThinking
    ? input.thinkingLevel?.trim() || config.defaultThinkingLevel?.trim() || entry.initialThinkingLevel
    : undefined;
  if (!requestedThinking || !supportsThinking) {
    return { supportsThinking, requestedThinking };
  }
  const effectiveThinking = resolveThinkingValue(requestedThinking, entry.thinkingLevels);
  if (!effectiveThinking) {
    log.warn(
      `ACP agent "${entry.agentId}" model "${entry.appliedModel ?? 'default'}" has no compatible thinking level for "${requestedThinking}", skipping`,
    );
    return { supportsThinking, requestedThinking };
  }
  if (effectiveThinking === entry.appliedThinkingLevel || input.signal?.aborted) {
    return { supportsThinking, requestedThinking };
  }
  if (effectiveThinking !== requestedThinking) {
    log.warn(
      `ACP agent "${entry.agentId}" downgraded thinking level "${requestedThinking}" -> "${effectiveThinking}" for model "${entry.appliedModel ?? 'default'}"`,
    );
  }
  try {
    const thinkRes = await runWithTimeout(state.probeTimeoutMs, (signal) =>
      entry.connection.agent.request(
        AGENT_METHODS.session_set_config_option,
        { sessionId: entry.sessionId, configId: entry.thinkingConfigId!, value: effectiveThinking },
        {
          cancellationSignal: input.signal ? AbortSignal.any([signal, input.signal]) : signal,
          stopWaitingOnCancel: true,
        },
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
    if (!input.signal?.aborted) {
      log.warn(
        `ACP agent "${entry.agentId}" rejected thinking level "${effectiveThinking}" (keeping session default):`,
        err,
      );
    }
  }
  return { supportsThinking, requestedThinking };
}

export function persistAuthRequiredAndWrap(
  state: AcpClientManagerState,
  spawned: SpawnedConnection,
  input: AcpRunPromptInput,
  knownSessionId: string | undefined,
  knownSupportsLoadSession: boolean,
  error: unknown,
): AcpClientError {
  const prev = state.statusCache.get(input.agentId);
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
    lastCheckedAt: state.now(),
  };
  state.statusCache.setAndPersist(input.agentId, authSummary, input.customPath);
  const existingPartial = error instanceof AcpClientError ? error.partial : undefined;
  const partial: AcpTimeoutPartialProgress | undefined =
    existingPartial || knownSessionId
      ? {
          ...(existingPartial ?? {
            reason: 'auth_required' as const,
            resumable: knownSupportsLoadSession,
            text: '',
            toolCalls: [] as string[],
          }),
          sessionId: knownSessionId ?? existingPartial!.sessionId,
        }
      : undefined;
  return new AcpClientError('auth_required', ACP_AUTH_REQUIRED_MESSAGE, {
    cause: error,
    ...(partial ? { partial } : {}),
  });
}
