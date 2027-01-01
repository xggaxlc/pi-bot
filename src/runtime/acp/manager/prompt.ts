import {
  AGENT_METHODS,
  type ContentBlock,
  type PromptResponse,
  type SessionModeState,
} from '@agentclientprotocol/sdk/unstable';
import type { AcpAgentConfig } from '../../../contracts/acp.js';
import { ACP_AUTH_REQUIRED_MESSAGE, loadAcpConfig } from '../../../domain/acp-config.js';
import {
  computeAcpLaunchPermissionKey,
  resolveEffectiveAcpLaunchPermissionMode,
} from '../bundled-command.js';
import { createCancelDispatcher, waitForOrTimeout } from '../cancel-dispatch.js';
import { redactSecretsInText } from '../output-sanitize.js';
import {
  resolveWorkingDir,
  type spawnAndInitializeProcess,
  type WarmSessionEntry,
} from '../process-pool.js';
import {
  AcpClientError,
  buildLoadSessionRequest,
  buildNewSessionRequest,
  errorMessageOf,
  isAuthRequiredError,
  parseConfigOptions,
  selectPermissionOutcome,
  supportsSteering,
  type ParsedConfigChoices,
} from '../protocol-options.js';
import {
  createTurnTimeoutWatchdog,
  formatTimeoutDuration,
  resolvePromptTimeoutSec,
  resolveTurnWatchdogBounds,
  runWithTimeout,
} from '../turn-watchdog.js';
import type { AcpClientManagerState } from './internal.js';
import { applySessionModelOverride } from './model-selection.js';
import { spawnAndInitialize } from './probe.js';
import {
  applySessionThinkingOverride,
  learnSessionConfig,
  persistAuthRequiredAndWrap,
  sessionCreateFailed,
} from './prompt-config.js';
import { createPromptStreamTracker } from './prompt-stream.js';
import {
  applyClaudeCurrentModeUpdate,
  isClaudeAcpEngine,
  parseSessionModeState,
  syncClaudeSessionMode,
} from './session-mode.js';
import { log, SESSION_LOAD_SLOW_MESSAGE, withSlowStatusHint } from './shared.js';
import type { AcpRunPromptInput, AcpRunPromptResult } from './types.js';

export { learnSessionConfig, sessionCreateFailed };

export async function runPrompt(
  state: AcpClientManagerState,
  input: AcpRunPromptInput,
): Promise<AcpRunPromptResult> {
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
  const configuredPermissionMode = config.permissionMode ?? 'follow_policy';
  const launchPermissionMode = resolveEffectiveAcpLaunchPermissionMode(
    configuredPermissionMode,
    input.effectiveSecurityPreset,
    { hasTightenedRules: input.hasTightenedSecurityRules },
  );
  const launchPermissionKey = computeAcpLaunchPermissionKey(config, launchPermissionMode);
  input.onActivity?.();
  const existingWarm = input.sessionId
    ? state.pool.get(state.pool.warmKey(input.agentId, input.sessionId, input.sessionScope))
    : undefined;

  if (existingWarm && state.pool.isReusable(existingWarm, cwd, launchPermissionKey)) {
    input.onSessionId?.(input.sessionId!);
    return await state.pool.enqueue(existingWarm, () =>
      executePromptTurn(state, existingWarm, config, input, timeoutSec),
    );
  }

  if (existingWarm) {
    await state.pool.evictWarmSession(existingWarm.key);
  }

  let entryRef: WarmSessionEntry | undefined;
  const spawnOptions: Omit<Parameters<typeof spawnAndInitializeProcess>[1], 'clientVersion'> = {
    cwd,
    launchPermissionMode,
    signal: input.signal,
    timeoutMs: state.probeTimeoutMs,
    onUpdate: (notification) => {
      if (
        entryRef &&
        notification.sessionId === entryRef.sessionId &&
        notification.update.sessionUpdate === 'current_mode_update'
      ) {
        applyClaudeCurrentModeUpdate(entryRef, notification.update);
      }
      entryRef?.activeListener?.(notification);
    },
    onPermissionRequest: (sid) => {
      if (entryRef && sid === entryRef.sessionId) {
        entryRef.activeActivity?.();
      }
    },
    handlePermissionRequest: async (params) => {
      if (entryRef && params.sessionId === entryRef.sessionId) {
        if (entryRef.activePermissionHandler) {
          return await entryRef.activePermissionHandler(params);
        }
        return selectPermissionOutcome(
          entryRef.permissionMode,
          params.toolCall?.kind,
          params.options ?? [],
        );
      }
      return undefined;
    },
    elicitationAgentId: input.agentId,
    allowElicitation: input.sessionKind === 'dm',
    sessionKind: input.sessionKind,
    resolveElicitationPolicy: () => ({
      allowElicitation: entryRef ? entryRef.activeAllowElicitation === true : input.sessionKind === 'dm',
      sessionKind: entryRef?.activeSessionKind ?? input.sessionKind,
    }),
  };
  const spawned = await spawnAndInitialize(state, config, spawnOptions).catch((error: unknown) => {
    if (input.signal?.aborted) {
      throw new AcpClientError('cancelled', 'ACP 智能体执行在建立会话阶段被取消', { cause: error });
    }
    throw error;
  });

  let knownSessionId: string | undefined;
  let knownSupportsLoadSession = false;
  try {
    input.onActivity?.();
    const supportsCloseSession = Boolean(spawned.init.agentCapabilities?.sessionCapabilities?.close);
    const supportsLoadSession = Boolean(spawned.init.agentCapabilities?.loadSession);
    knownSupportsLoadSession = supportsLoadSession;
    let sessionId: string;
    let parsed: ParsedConfigChoices;
    let sessionModes: SessionModeState | null | undefined;

    const mcpServers = input.resolveMcpServers
      ? await input.resolveMcpServers(spawned.init)
      : (input.mcpServers ?? []);
    let pendingSystemPromptFallback: string | undefined;

    if (input.sessionId) {
      if (!supportsLoadSession) {
        throw new AcpClientError(
          'runtime',
          `ACP 智能体 "${input.agentId}" 不支持会话恢复 (session/load)`,
        );
      }
      const loadParams = buildLoadSessionRequest(input.sessionId!, cwd, mcpServers, spawned.init);
      const loaded = await withSlowStatusHint(
        state.sessionLoadSlowHintMs,
        SESSION_LOAD_SLOW_MESSAGE,
        input.onStatusHint,
        () =>
          runWithTimeout(state.sessionLoadTimeoutMs, (signal) => {
            const merged = input.signal ? AbortSignal.any([signal, input.signal]) : signal;
            return spawned.connection.agent.request(AGENT_METHODS.session_load, loadParams, {
              cancellationSignal: merged,
              stopWaitingOnCancel: true,
            });
          }),
      ).catch((error: unknown) => {
        if (input.signal?.aborted) {
          throw new AcpClientError('cancelled', 'ACP 智能体执行在建立会话阶段被取消', { cause: error });
        }
        throw sessionCreateFailed(state, input.agentId, 'session/load', error);
      });
      sessionId = input.sessionId;
      knownSessionId = sessionId;
      input.onSessionId?.(sessionId);
      input.onActivity?.();
      parsed = parseConfigOptions(loaded?.configOptions);
      sessionModes = loaded?.modes;
      if (parsed.modelConfigId === undefined && parsed.thinkingConfigId === undefined) {
        parsed = (await learnSessionConfig(state, spawned, cwd, (modes) => {
          sessionModes ??= modes;
        })) ?? {
          ...parsed,
          models: state.statusCache.get(input.agentId)?.models ?? parsed.models,
          thinkingLevels: state.statusCache.get(input.agentId)?.thinkingLevels ?? parsed.thinkingLevels,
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
      const created = await runWithTimeout(state.sessionCreateTimeoutMs, (signal) => {
        const merged = input.signal ? AbortSignal.any([signal, input.signal]) : signal;
        return spawned.connection.agent.request(AGENT_METHODS.session_new, built.params, {
          cancellationSignal: merged,
          stopWaitingOnCancel: true,
        });
      }).catch((error: unknown) => {
        if (input.signal?.aborted) {
          throw new AcpClientError('cancelled', 'ACP 智能体执行在建立会话阶段被取消', { cause: error });
        }
        throw sessionCreateFailed(state, input.agentId, 'session/new', error);
      });
      sessionId = created.sessionId;
      knownSessionId = sessionId;
      input.onSessionId?.(sessionId);
      input.onActivity?.();
      parsed = parseConfigOptions(created.configOptions);
      sessionModes = created.modes;
    }

    if (input.signal?.aborted) {
      await spawned.close().catch(() => {});
      throw new AcpClientError('cancelled', 'ACP 智能体执行在建立会话阶段被取消');
    }

    const key = state.pool.warmKey(input.agentId, sessionId, input.sessionScope);
    const sessionModeState = isClaudeAcpEngine(config.command, spawned.init)
      ? parseSessionModeState(sessionModes)
      : undefined;
    const entry: WarmSessionEntry = {
      key,
      agentId: input.agentId,
      sessionId,
      cwd,
      ...(input.customPath ? { customPath: input.customPath } : {}),
      child: spawned.child,
      connection: spawned.connection,
      init: spawned.init,
      elicitationServerName: spawned.elicitationServerName,
      modelConfigId: parsed.modelConfigId,
      thinkingConfigId: parsed.thinkingConfigId,
      models: parsed.models,
      thinkingLevels: parsed.thinkingLevels,
      initialModel: parsed.currentModel,
      initialThinkingLevel: parsed.currentThinkingLevel,
      appliedModel: parsed.currentModel,
      appliedThinkingLevel: parsed.currentThinkingLevel,
      supportsCloseSession,
      supportsSteering: supportsSteering(spawned.init),
      ...(pendingSystemPromptFallback ? { pendingSystemPromptFallback } : {}),
      lastUsedAt: state.now(),
      tail: Promise.resolve(),
      permissionMode: configuredPermissionMode,
      launchPermissionKey,
      ...(sessionModeState ? { sessionModeState } : {}),
    };
    entryRef = entry;
    await state.pool.register(key, entry);

    state.statusCache.syncFromSession(
      input.agentId,
      spawned.init,
      parsed,
      supportsLoadSession,
      supportsCloseSession,
      input.customPath,
    );

    await state.pool.enforceWarmSessionLimit(key);
    input.onActivity?.();
    return await state.pool.enqueue(entry, () =>
      executePromptTurn(state, entry, config, input, timeoutSec),
    );
  } catch (error) {
    await spawned.close();
    if (isAuthRequiredError(error)) {
      throw persistAuthRequiredAndWrap(state, spawned, input, knownSessionId, knownSupportsLoadSession, error);
    }
    if (error instanceof AcpClientError) throw error;
    throw new AcpClientError('runtime', redactSecretsInText(errorMessageOf(error)), {
      cause: error,
      ...(knownSessionId
        ? {
            partial: {
              sessionId: knownSessionId,
              reason: 'runtime' as const,
              resumable: knownSupportsLoadSession,
              text: '',
              toolCalls: [] as string[],
            },
          }
        : {}),
    });
  }
}

export async function executePromptTurn(
  state: AcpClientManagerState,
  entry: WarmSessionEntry,
  config: AcpAgentConfig,
  input: AcpRunPromptInput,
  timeoutSec: number,
): Promise<AcpRunPromptResult> {
  if (entry.idleTimer) {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = undefined;
  }

  const { targetModel, requestedModel } = await applySessionModelOverride(state, entry, config, input);
  const { supportsThinking, requestedThinking } = await applySessionThinkingOverride(state, entry, config, input);
  await syncClaudeSessionMode(state, entry, config, input);

  const { effectiveIdleTimeoutMs, maxWallClockMs } = resolveTurnWatchdogBounds({
    promptIdleTimeoutMs: state.promptIdleTimeoutMs,
    inputIdleTimeoutMs: input.idleTimeoutMs,
    timeoutSec,
    maxWallClockSec: input.maxWallClockSec,
    disableIdleWatchdog: input.disableIdleWatchdog,
    maxTurnWallClockMs: state.maxTurnWallClockMs,
  });
  const watchdog = createTurnTimeoutWatchdog(effectiveIdleTimeoutMs, maxWallClockMs);
  const unbindActivity = input.bindActivity?.(watchdog);
  const stream = createPromptStreamTracker(state, entry, input, () => watchdog.touch());

  entry.permissionMode = config.permissionMode ?? 'follow_policy';
  entry.activeAllowElicitation = input.sessionKind === 'dm';
  entry.activeSessionKind = input.sessionKind;
  entry.activeActivity = () => {
    watchdog.touch();
    input.onActivity?.();
  };
  entry.activePermissionHandler = input.onPermissionRequest
    ? async (params) => {
        watchdog.beginHold();
        try {
          return await input.onPermissionRequest!(params);
        } finally {
          watchdog.endHold();
        }
      }
    : undefined;
  entry.activeListener = stream.listener;

  const CANCEL_DISPATCH_WAIT_MS = 5_000;
  const CANCEL_SETTLE_WAIT_MS = 1_000;
  let markPromptDispatched!: () => void;
  let promptSent = false;
  let suppressCancel = false;
  const promptDispatched = new Promise<void>((resolve) => {
    markPromptDispatched = resolve;
  });
  const cancelDispatcher = createCancelDispatcher({
    waitForPromptDispatch: () => waitForOrTimeout(promptDispatched, CANCEL_DISPATCH_WAIT_MS),
    onLateDispatch: () => {
      if (!suppressCancel) {
        log.warn(`ACP agent "${entry.agentId}" cancel sent before session/prompt was dispatched (limit ${CANCEL_DISPATCH_WAIT_MS}ms)`);
      }
    },
    notify: () =>
      suppressCancel
        ? Promise.resolve()
        : entry.connection.agent.notify(AGENT_METHODS.session_cancel, { sessionId: entry.sessionId }),
  });
  const onAbort = (): void => cancelDispatcher.trigger();

  input.signal?.addEventListener('abort', onAbort, { once: true });
  watchdog.signal.addEventListener('abort', onAbort, { once: true });
  if (input.signal?.aborted) onAbort();
  if (watchdog.signal.aborted) onAbort();

  const combinedSignal = input.signal
    ? AbortSignal.any([input.signal, watchdog.signal])
    : watchdog.signal;

  try {
    let promptText = input.prompt;
    if (entry.pendingSystemPromptFallback && !input.signal?.aborted && !watchdog.signal.aborted) {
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

    input.onActivity?.();
    entry.activeTurnInFlight = true;
    let promptPromise: Promise<PromptResponse>;
    try {
      promptPromise = entry.connection.agent.request(
        AGENT_METHODS.session_prompt,
        { sessionId: entry.sessionId, prompt: promptBlocks },
        { cancellationSignal: combinedSignal, stopWaitingOnCancel: true },
      );
    } catch (syncError) {
      suppressCancel = true;
      markPromptDispatched();
      throw syncError;
    }
    promptSent = true;
    markPromptDispatched();
    const response = await promptPromise;

    state.pool.armIdleTimer(entry);
    const thinking = stream.thinkingChunks.join('');
    const { lastUsage, tokenUsage, tokenUsageSource, tokenUsageStatus, tokenUsageIssues } =
      stream.finalizeUsage(response);
    const resolvedModel = entry.appliedModel ?? targetModel ?? entry.initialModel ?? requestedModel;
    const resolvedThinking = entry.appliedThinkingLevel ?? (supportsThinking ? requestedThinking : undefined);
    return {
      sessionId: entry.sessionId,
      text: stream.textChunks.join(''),
      ...(thinking ? { thinking } : {}),
      ...(resolvedModel ? { model: resolvedModel } : {}),
      ...(resolvedThinking ? { thinkingLevel: resolvedThinking } : {}),
      stopReason: response.stopReason,
      toolCalls: stream.toolCalls,
      ...(lastUsage ? { usage: lastUsage } : {}),
      ...(tokenUsage ? { tokenUsage } : {}),
      ...(tokenUsageSource ? { tokenUsageSource } : {}),
      ...(tokenUsageStatus ? { tokenUsageStatus } : {}),
      ...(tokenUsageIssues && tokenUsageIssues.length > 0 ? { tokenUsageIssues } : {}),
    };
  } catch (error) {
    if (promptSent) await waitForOrTimeout(cancelDispatcher.settled(), CANCEL_SETTLE_WAIT_MS);
    else {
      suppressCancel = true;
      markPromptDispatched();
    }
    await state.pool.evictWarmSession(entry.key);
    const partialOf = (reason: 'wall_clock' | 'idle' | 'cancelled' | 'auth_required' | 'runtime') => ({
      sessionId: entry.sessionId,
      reason,
      resumable: Boolean(entry.init.agentCapabilities?.loadSession),
      text: stream.textChunks.join(''),
      toolCalls: [...stream.toolCalls],
    });
    const timedOutReason = watchdog.reason();
    if (timedOutReason) {
      const message =
        timedOutReason === 'wall_clock'
          ? `ACP 智能体 "${input.agentId}" 单轮总耗时超过上限（${formatTimeoutDuration(maxWallClockMs ?? 0)}），已强制中止`
          : `ACP 智能体 "${input.agentId}" 连续 ${formatTimeoutDuration(effectiveIdleTimeoutMs ?? 0)}无响应，已超时中止`;
      throw new AcpClientError('timeout', message, { cause: error, partial: partialOf(timedOutReason) });
    }
    if (input.signal?.aborted) {
      throw new AcpClientError('cancelled', `ACP 智能体 "${input.agentId}" 执行已取消`, {
        cause: error,
        partial: partialOf('cancelled'),
      });
    }
    if (isAuthRequiredError(error)) {
      throw new AcpClientError('auth_required', ACP_AUTH_REQUIRED_MESSAGE, {
        cause: error,
        partial: partialOf('auth_required'),
      });
    }
    throw new AcpClientError('runtime', redactSecretsInText(errorMessageOf(error)), {
      cause: error,
      partial: partialOf('runtime'),
    });
  } finally {
    watchdog.dispose();
    unbindActivity?.();
    markPromptDispatched();
    input.signal?.removeEventListener('abort', onAbort);
    watchdog.signal.removeEventListener('abort', onAbort);
    entry.activeTurnInFlight = false;
    entry.activeListener = undefined;
    entry.activeActivity = undefined;
    entry.activePermissionHandler = undefined;
    entry.activeAllowElicitation = undefined;
    entry.activeSessionKind = undefined;
  }
}
