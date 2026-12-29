import {
  AGENT_METHODS,
  type ContentBlock,
  type PromptResponse,
  type SessionConfigOption,
  type SessionNotification,
} from '@agentclientprotocol/sdk/unstable';
import type { AcpAgentConfig } from '../../../contracts/acp.js';
import {
  ACP_AUTH_REQUIRED_MESSAGE,
  loadAcpConfig,
} from '../../../domain/acp-config.js';
import type { ProbeSummary } from '../probe-cache.js';
import {
  resolveWorkingDir,
  type spawnAndInitializeProcess,
  type SpawnedConnection,
  type WarmSessionEntry,
} from '../process-pool.js';
import {
  AcpClientError,
  buildLoadSessionRequest,
  buildNewSessionRequest,
  errorMessageOf,
  extractAcpToolMetaName,
  extractAcpUsageUpdateTokenUsage,
  extractToolUpdateOutput,
  isAuthRequiredError,
  isPerTurnPromptUsageInit,
  mapAuthMethods,
  parseConfigOptions,
  resolveThinkingValue,
  selectPermissionOutcome,
  supportsSteering,
  type AcpTimeoutPartialProgress,
  type ParsedConfigChoices,
} from '../protocol-options.js';
import {
  createTurnTimeoutWatchdog,
  formatTimeoutDuration,
  resolvePromptTimeoutSec,
  resolveTurnWatchdogBounds,
  runWithTimeout,
} from '../turn-watchdog.js';
import { createCancelDispatcher, waitForOrTimeout } from '../cancel-dispatch.js';
import { redactSecretsInText } from '../output-sanitize.js';
import { aggregateAcpTurnTokenUsage, normalizeAcpPromptTokenUsage } from '../prompt-token-usage.js';
import {
  noteIgnoredChunkContent,
  noteUnconsumedSessionUpdate,
  type UnconsumedUpdateTally,
} from '../unconsumed-update.js';
import {
  classifyAcpUsage,
  enforceAcpUsageInvariants,
  worseAcpUsageStatus,
  type AcpUsageStatus,
} from '../usage-normalize.js';
import {
  assertStrictModelApplied,
  assertStrictRequestedModel,
  selectSessionModel,
  strictModelSwitchError,
} from './model-selection.js';
import { log, SESSION_LOAD_SLOW_MESSAGE, withSlowStatusHint } from './shared.js';
import { spawnAndInitialize } from './probe.js';
import type { AcpClientManagerState } from './internal.js';
import type {
  AcpRunPromptInput,
  AcpRunPromptResult,
  AcpTokenUsageSource,
  AcpTurnTokenUsage,
} from './types.js';

export async function runPrompt(state: AcpClientManagerState, input: AcpRunPromptInput): Promise<AcpRunPromptResult> {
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
    input.onActivity?.();
    const existingWarm = input.sessionId
      ? state.pool.get(state.pool.warmKey(input.agentId, input.sessionId, input.sessionScope))
      : undefined;

    if (existingWarm && state.pool.isReusable(existingWarm, cwd)) {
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
      signal: input.signal,
      timeoutMs: state.probeTimeoutMs,
      onUpdate: (notification) => {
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
      // A caller abort during `initialize` is wrapped as `runtime` by the process pool; it is a cancel, not a fault.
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
          () => runWithTimeout(state.sessionLoadTimeoutMs, (signal) => {
            const merged = input.signal ? AbortSignal.any([signal, input.signal]) : signal;
            return spawned.connection.agent.request(
              AGENT_METHODS.session_load,
              loadParams,
              { cancellationSignal: merged, stopWaitingOnCancel: true },
            );
          }),
        ).catch((error: unknown) => {
          // External abort (e.g. bg job stop) must read as cancelled, not as a session-create timeout:
          // `sessionCreateFailed` maps every AbortError to `timeout` regardless of its source.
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
        if (parsed.modelConfigId === undefined && parsed.thinkingConfigId === undefined) {
          // `session/load` 的 `configOptions` 在协议上是可选的：CLI 不回它时，我们既不知道配置项 id，也不知道
          // 可选值，用户选的模型/思考等级就会**静默失效**。开一条一次性 session 把 schema 学回来（同一个进程
          // 的同一份 schema），学不到就把缓存里的可选值用上并明说一句。
          parsed = (await learnSessionConfig(state, spawned, cwd)) ?? {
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
          return spawned.connection.agent.request(
            AGENT_METHODS.session_new,
            built.params,
            { cancellationSignal: merged, stopWaitingOnCancel: true },
          );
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
      }

      // A stop may land between a successful session/create and the turn start: honour it before enqueueing.
      if (input.signal?.aborted) {
        await spawned.close().catch(() => {});
        throw new AcpClientError('cancelled', 'ACP 智能体执行在建立会话阶段被取消');
      }

      const key = state.pool.warmKey(input.agentId, sessionId, input.sessionScope);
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
        supportsCloseSession, supportsSteering: supportsSteering(spawned.init),
        ...(pendingSystemPromptFallback ? { pendingSystemPromptFallback } : {}),
        lastUsedAt: state.now(),
        tail: Promise.resolve(),
        permissionMode: config.permissionMode ?? 'follow_policy',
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

      // Cap the number of live external CLIs before this one starts a turn.
      await state.pool.enforceWarmSessionLimit(key);
      input.onActivity?.();
      return await state.pool.enqueue(entry, () =>
        executePromptTurn(state, entry, config, input, timeoutSec),
      );
    } catch (error) {
      await spawned.close();
      if (isAuthRequiredError(error)) {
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
        throw new AcpClientError('auth_required', ACP_AUTH_REQUIRED_MESSAGE, {
          cause: error,
          ...(partial ? { partial } : {}),
        });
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

export function sessionCreateFailed(state: AcpClientManagerState, agentId: string, op: 'session/new' | 'session/load', error: unknown): Error {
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
      const detail = op === 'session/load'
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
  ): Promise<ParsedConfigChoices | undefined> {
    let created: { sessionId: string; configOptions?: SessionConfigOption[] | null } | undefined;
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

    const requestedModel = input.model?.trim() || config.defaultModel?.trim();
    const requestedModelName = input.model?.trim() ? input.modelName : undefined;
    if (input.strictModel && !input.signal?.aborted) {
      assertStrictRequestedModel(entry, requestedModel, requestedModelName);
    }
    // 名字只认调用方给的：缓存里的名字来自别的会话，拿来匹配会把热会话切到另一个模型。
    const selection = selectSessionModel(entry, requestedModel, requestedModelName);
    const targetModel = selection.targetModel;
    if (targetModel && entry.modelConfigId && targetModel !== entry.appliedModel && !input.signal?.aborted) {
      try {
        const modelRes = await runWithTimeout(state.probeTimeoutMs, (signal) =>
          entry.connection.agent.request(
            AGENT_METHODS.session_set_config_option,
            { sessionId: entry.sessionId, configId: entry.modelConfigId!, value: targetModel },
            { cancellationSignal: input.signal ? AbortSignal.any([signal, input.signal]) : signal, stopWaitingOnCancel: true },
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
          state.statusCache.syncFromSession(entry.agentId, entry.init, updated, undefined, undefined, entry.customPath);
        } else {
          entry.appliedModel = targetModel;
        }
      } catch (error) {
        if (input.signal?.aborted) {
          // Aborted while applying config: proceed straight to the cancel-ordered prompt path.
        } else if (input.strictModel) {
          throw strictModelSwitchError(entry.agentId, requestedModel, requestedModelName, error);
        } else log.warn(
          `ACP agent "${entry.agentId}" rejected model "${targetModel}" (keeping "${
            entry.appliedModel ?? entry.initialModel ?? 'session default'
          }"):`,
          error,
        );
      }
    }

    const fallback = selection.fallbackFrom(entry.appliedModel ?? entry.initialModel);
    if (!input.signal?.aborted) {
      if (input.strictModel) assertStrictModelApplied(entry.agentId, fallback);
      input.onModelResolved?.(fallback);
    }

    const supportsThinking = Boolean(entry.thinkingConfigId && entry.thinkingLevels.length > 0);
    const requestedThinking = supportsThinking
      ? input.thinkingLevel?.trim() || config.defaultThinkingLevel?.trim() || entry.initialThinkingLevel
      : undefined;
    if (requestedThinking && supportsThinking) {
      const effectiveThinking = resolveThinkingValue(requestedThinking, entry.thinkingLevels);
      if (!effectiveThinking) {
        log.warn(
          `ACP agent "${entry.agentId}" model "${entry.appliedModel ?? 'default'}" has no compatible thinking level for "${requestedThinking}", skipping`,
        );
      } else if (effectiveThinking !== entry.appliedThinkingLevel && !input.signal?.aborted) {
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
              { cancellationSignal: input.signal ? AbortSignal.any([signal, input.signal]) : signal, stopWaitingOnCancel: true },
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
      }
    }

    const textChunks: string[] = [];
    const thinkingChunks: string[] = [];
    const toolCalls: string[] = [];
    const seenToolIds = new Set<string>();
    let lastUsage: { used: number; size: number } | undefined;
    const streamUsageByMessage = new Map<
      string,
      { usage: AcpTurnTokenUsage; status: AcpUsageStatus; issues: string[] }
    >();
    let streamUsageSeq = 0;
    /**
     * A3：本层不消费的 `session/update` 变体。每种变体只详打一次日志 / 只投递一次 notice，其余只计数：
     * 未知变体不再静默丢弃，又不会把一轮长流刷成日志垃圾。
     */
    const unconsumedUpdates: UnconsumedUpdateTally = new Map();

    const { effectiveIdleTimeoutMs, maxWallClockMs } = resolveTurnWatchdogBounds({
      promptIdleTimeoutMs: state.promptIdleTimeoutMs, inputIdleTimeoutMs: input.idleTimeoutMs, timeoutSec,
      maxWallClockSec: input.maxWallClockSec, disableIdleWatchdog: input.disableIdleWatchdog, maxTurnWallClockMs: state.maxTurnWallClockMs,
    });
    const watchdog = createTurnTimeoutWatchdog(effectiveIdleTimeoutMs, maxWallClockMs);
    const unbindActivity = input.bindActivity?.(watchdog);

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
    entry.activeListener = (notification: SessionNotification) => {
      if (notification.sessionId !== entry.sessionId) return;
      watchdog.touch();
      input.onActivity?.();
      const update = notification.update;
      if (update.sessionUpdate === 'agent_message_chunk') {
        if (update.content.type === 'text') {
          textChunks.push(update.content.text);
          input.onProgress?.(update.content.text);
          input.onUpdate?.({ type: 'text', text: update.content.text });
        } else {
          noteIgnoredChunkContent(unconsumedUpdates, entry.agentId, 'agent_message_chunk', update.content.type);
        }
      } else if (update.sessionUpdate === 'agent_thought_chunk') {
        if (update.content.type === 'text') {
          thinkingChunks.push(update.content.text);
          input.onUpdate?.({ type: 'thinking', text: update.content.text });
        } else {
          noteIgnoredChunkContent(unconsumedUpdates, entry.agentId, 'agent_thought_chunk', update.content.type);
        }
      } else if (update.sessionUpdate === 'tool_call') {
        const label = update.title || update.toolCallId;
        if (!seenToolIds.has(update.toolCallId)) {
          seenToolIds.add(update.toolCallId);
          toolCalls.push(label);
        }
        const metaName = extractAcpToolMetaName((update as { _meta?: unknown })._meta);
        const toolName =
          (typeof update.name === 'string' && update.name ? update.name : undefined) ?? metaName;
        input.onProgress?.(`\n[ACP 工具] ${label}\n`);
        input.onUpdate?.({
          type: 'tool_call',
          callId: update.toolCallId,
          title: label,
          name: toolName,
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
        const metaName = extractAcpToolMetaName((update as { _meta?: unknown })._meta);
        const toolName =
          (typeof update.name === 'string' && update.name ? update.name : undefined) ?? metaName;
        const output = extractToolUpdateOutput(update);
        input.onUpdate?.({
          type: 'tool_call_update',
          callId: update.toolCallId,
          title: label,
          name: toolName,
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
        const streamedUsage = extractAcpUsageUpdateTokenUsage(update as { _meta?: unknown });
        if (streamedUsage) {
          const key = streamedUsage.messageId ?? `#${++streamUsageSeq}`;
          streamUsageByMessage.set(key, {
            usage: streamedUsage.usage,
            status: streamedUsage.status,
            issues: streamedUsage.issues,
          });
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
        state.statusCache.syncFromSession(entry.agentId, entry.init, parsed, undefined, undefined, entry.customPath);
      } else {
        // A3：收口——所有未处理变体（plan / current_mode_update / available_commands_update / 未来新增）
        // 以前在这里静默丢弃，出问题时什么都查不到。现在按变体去重留痕 + 投递 notice。
        noteUnconsumedSessionUpdate(unconsumedUpdates, entry.agentId, update, (notice) => {
          input.onUpdate?.(notice);
        });
      }
    };

    // A14：`session/cancel` 必须在 `session/prompt` 真正入队后才发。SDK 的写队列是 FIFO，所以「`agent.request()`
    // 已返回」就足以保证 prompt 先于 cancel 写到 agent；abort 早于该时刻时 cancel 会被 agent 忽略，于是
    // 「停止」看起来没生效、轮次继续跑。abort 路径不 await 这里，所以永远卡不住。
    const CANCEL_DISPATCH_WAIT_MS = 5_000;
    /** 驱逐前给在途 cancel 的落地时间上限：卡在关连接前面但不拖慢错误返回。 */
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
        if (!suppressCancel) log.warn(`ACP agent "${entry.agentId}" cancel sent before session/prompt was dispatched (limit ${CANCEL_DISPATCH_WAIT_MS}ms)`);
      },
      notify: () =>
        suppressCancel ? Promise.resolve() : entry.connection.agent.notify(AGENT_METHODS.session_cancel, { sessionId: entry.sessionId }),
    });
    const onAbort = (): void => cancelDispatcher.trigger();

    input.signal?.addEventListener('abort', onAbort, { once: true });
    watchdog.signal.addEventListener('abort', onAbort, { once: true });
    // 信号在注册前就已经 abort（例如排在同会话上一轮后面时被停止）：`addEventListener` 不会再触发，
    // 这里补一次，否则整个轮次一条 cancel 都不会发。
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
      // 请求已进入 SDK 写队列（FIFO）：此后发出的 session/cancel 一定排在它后面。
      promptSent = true;
      markPromptDispatched();
      const response = await promptPromise;

      state.pool.armIdleTimer(entry);
      const thinking = thinkingChunks.join('');
      const promptResult = normalizeAcpPromptTokenUsage(response);
      const hasPromptUsage = promptResult.usage !== undefined;
      const streamEntries = hasPromptUsage ? [] : [...streamUsageByMessage.values()];
      const rawStreamUsage = hasPromptUsage ? undefined : aggregateAcpTurnTokenUsage(streamEntries.map((item) => item.usage));
      const checkedStream = rawStreamUsage ? enforceAcpUsageInvariants(rawStreamUsage) : undefined;
      const tokenUsage = promptResult.usage ?? checkedStream?.usage;
      const tokenUsageSource: AcpTokenUsageSource | undefined = hasPromptUsage
        ? (isPerTurnPromptUsageInit(entry.init) ? 'prompt_response_turn' : 'prompt_response')
        : checkedStream ? 'usage_update' : undefined;
      const tokenUsageIssues = hasPromptUsage
        ? promptResult.issues
        : checkedStream
          ? [...new Set([...streamEntries.flatMap((item) => item.issues), ...checkedStream.issues])]
          : undefined;
      const tokenUsageStatus: AcpUsageStatus | undefined = hasPromptUsage
        ? promptResult.status
        : checkedStream
          ? worseAcpUsageStatus(
              streamEntries.reduce<AcpUsageStatus>((acc, item) => worseAcpUsageStatus(acc, item.status), 'complete'),
              classifyAcpUsage(checkedStream.usage, tokenUsageIssues),
            )
          : undefined;
      const resolvedModel = entry.appliedModel ?? targetModel ?? entry.initialModel ?? requestedModel;
      const resolvedThinking = entry.appliedThinkingLevel ?? (supportsThinking ? requestedThinking : undefined);
      return {
        sessionId: entry.sessionId,
        text: textChunks.join(''),
        ...(thinking ? { thinking } : {}),
        ...(resolvedModel ? { model: resolvedModel } : {}),
        ...(resolvedThinking ? { thinkingLevel: resolvedThinking } : {}),
        stopReason: response.stopReason,
        toolCalls,
        ...(lastUsage ? { usage: lastUsage } : {}),
        ...(tokenUsage ? { tokenUsage } : {}),
        ...(tokenUsageSource ? { tokenUsageSource } : {}),
        ...(tokenUsageStatus ? { tokenUsageStatus } : {}),
        ...(tokenUsageIssues && tokenUsageIssues.length > 0 ? { tokenUsageIssues } : {}),
      };
    } catch (error) {
      // A14：先让在途的 cancel 真正写到 agent，再驱逐（关连接/杀进程）。否则 abort 刚触发就关连接，
      // `session/cancel` 还没出写队列就被丢掉，agent 会继续把这一轮跑完——“停止”看上去没生效。
      if (promptSent) await waitForOrTimeout(cancelDispatcher.settled(), CANCEL_SETTLE_WAIT_MS);
      else { suppressCancel = true; markPromptDispatched(); }
      await state.pool.evictWarmSession(entry.key);
      const partialOf = (reason: 'wall_clock' | 'idle' | 'cancelled' | 'auth_required' | 'runtime') => ({
        sessionId: entry.sessionId,
        reason,
        resumable: Boolean(entry.init.agentCapabilities?.loadSession),
        text: textChunks.join(''),
        toolCalls: [...toolCalls],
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
      throw new AcpClientError('runtime', redactSecretsInText(errorMessageOf(error)), { cause: error, partial: partialOf('runtime') });
    } finally {
      watchdog.dispose();
      unbindActivity?.();
      // 轮次已经收尾：放行任何还在等 prompt 入队的 cancel，不让它们等兜底超时。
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
