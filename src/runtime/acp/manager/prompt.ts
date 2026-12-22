import {
  AGENT_METHODS,
  type ContentBlock,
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
import { log } from './shared.js';
import type { AcpClientManagerInternal } from './internal.js';
import type {
  AcpRunPromptInput,
  AcpRunPromptResult,
  AcpTokenUsageSource,
  AcpTurnTokenUsage,
} from './types.js';

function nonNegInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

function extractRawPromptUsage(response: { usage?: unknown; _meta?: unknown }): Record<string, unknown> | undefined {
  if (response.usage && typeof response.usage === 'object') {
    return response.usage as Record<string, unknown>;
  }
  const meta = response._meta;
  if (meta && typeof meta === 'object') {
    const quota = (meta as { quota?: unknown }).quota;
    if (quota && typeof quota === 'object') {
      const tokenCount = (quota as { token_count?: unknown }).token_count;
      if (tokenCount && typeof tokenCount === 'object') {
        return tokenCount as Record<string, unknown>;
      }
    }
  }
  return undefined;
}

function extractAcpPromptTokenUsage(response: { usage?: unknown; _meta?: unknown }): AcpTurnTokenUsage | undefined {
  const raw = extractRawPromptUsage(response);
  if (!raw) return undefined;
  const hasAnyTokenField = [
    'inputTokens',
    'outputTokens',
    'cachedReadTokens',
    'cachedInputTokens',
    'cachedWriteTokens',
    'cacheWriteInputTokens',
    'thoughtTokens',
    'reasoningOutputTokens',
    'totalTokens',
  ].some((key) => typeof raw[key] === 'number' && Number.isFinite(raw[key]));
  if (!hasAnyTokenField) return undefined;
  const input = nonNegInt(raw.inputTokens);
  const rawOutput = nonNegInt(raw.outputTokens);
  const cachedRead = nonNegInt(raw.cachedReadTokens ?? raw.cachedInputTokens);
  const cachedWrite = nonNegInt(raw.cachedWriteTokens ?? raw.cacheWriteInputTokens);
  const thought = nonNegInt(raw.thoughtTokens ?? raw.reasoningOutputTokens);
  const reportedTotal = nonNegInt(raw.totalTokens);
  const output =
    thought > 0 && reportedTotal > 0 && input + cachedRead + cachedWrite + rawOutput + thought <= reportedTotal
      ? rawOutput + thought
      : rawOutput;
  const totalTokens = Math.max(reportedTotal, input + output + cachedRead + cachedWrite);
  return {
    inputTokens: input,
    outputTokens: output,
    cachedReadTokens: cachedRead,
    cachedWriteTokens: cachedWrite,
    ...(thought > 0 ? { thoughtTokens: thought } : {}),
    totalTokens,
  };
}

function aggregateAcpTurnTokenUsage(
  items: Iterable<AcpTurnTokenUsage>,
): AcpTurnTokenUsage | undefined {
  let count = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedReadTokens = 0;
  let cachedWriteTokens = 0;
  let thoughtTokens = 0;
  let totalTokens = 0;
  for (const item of items) {
    count += 1;
    inputTokens += item.inputTokens;
    outputTokens += item.outputTokens;
    cachedReadTokens += item.cachedReadTokens;
    cachedWriteTokens += item.cachedWriteTokens;
    thoughtTokens += item.thoughtTokens ?? 0;
    totalTokens += item.totalTokens;
  }
  if (count === 0) return undefined;
  return {
    inputTokens,
    outputTokens,
    cachedReadTokens,
    cachedWriteTokens,
    ...(thoughtTokens > 0 ? { thoughtTokens } : {}),
    totalTokens,
  };
}

export async function runPrompt(this: AcpClientManagerInternal, input: AcpRunPromptInput): Promise<AcpRunPromptResult> {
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
      ? this.pool.get(this.pool.warmKey(input.agentId, input.sessionId, input.sessionScope))
      : undefined;

    if (existingWarm && this.pool.isReusable(existingWarm, cwd)) {
      input.onSessionId?.(input.sessionId!);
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
      signal: input.signal,
      timeoutMs: this.probeTimeoutMs,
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
    }).catch((error: unknown) => {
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
        const loaded = await runWithTimeout(this.sessionCreateTimeoutMs, (signal) => {
          const merged = input.signal ? AbortSignal.any([signal, input.signal]) : signal;
          return spawned.connection.agent.request(
            AGENT_METHODS.session_load,
            loadParams,
            { cancellationSignal: merged, stopWaitingOnCancel: true },
          );
        }).catch((error: unknown) => {
          // External abort (e.g. bg job stop) must read as cancelled, not as a session-create timeout:
          // `sessionCreateFailed` maps every AbortError to `timeout` regardless of its source.
          if (input.signal?.aborted) {
            throw new AcpClientError('cancelled', 'ACP 智能体执行在建立会话阶段被取消', { cause: error });
          }
          throw this.sessionCreateFailed(input.agentId, 'session/load', error);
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
        const created = await runWithTimeout(this.sessionCreateTimeoutMs, (signal) => {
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
          throw this.sessionCreateFailed(input.agentId, 'session/new', error);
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
        supportsCloseSession, supportsSteering: supportsSteering(spawned.init),
        ...(pendingSystemPromptFallback ? { pendingSystemPromptFallback } : {}),
        lastUsedAt: this.now(),
        tail: Promise.resolve(),
        permissionMode: config.permissionMode ?? 'follow_policy',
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
      input.onActivity?.();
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
      throw new AcpClientError('runtime', errorMessageOf(error), {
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

export function sessionCreateFailed(this: AcpClientManagerInternal, agentId: string, op: 'session/new' | 'session/load', error: unknown): Error {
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

export async function learnSessionConfig(
    this: AcpClientManagerInternal,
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

export async function executePromptTurn(
    this: AcpClientManagerInternal,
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
    const streamUsageByMessage = new Map<string, AcpTurnTokenUsage>();
    let streamUsageSeq = 0;

    const { effectiveIdleTimeoutMs, maxWallClockMs } = resolveTurnWatchdogBounds({
      promptIdleTimeoutMs: this.promptIdleTimeoutMs, inputIdleTimeoutMs: input.idleTimeoutMs, timeoutSec,
      maxWallClockSec: input.maxWallClockSec, disableIdleWatchdog: input.disableIdleWatchdog, maxTurnWallClockMs: this.maxTurnWallClockMs,
    });
    const watchdog = createTurnTimeoutWatchdog(effectiveIdleTimeoutMs, maxWallClockMs);
    const unbindActivity = input.bindActivity?.(watchdog);

    entry.permissionMode = config.permissionMode ?? 'follow_policy';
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
          streamUsageByMessage.set(key, streamedUsage.usage);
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

      input.onActivity?.(); entry.activeTurnInFlight = true;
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
      const promptTokenUsage = extractAcpPromptTokenUsage(response);
      const streamTokenUsage = promptTokenUsage
        ? undefined
        : aggregateAcpTurnTokenUsage(streamUsageByMessage.values());
      const tokenUsage = promptTokenUsage ?? streamTokenUsage;
      const tokenUsageSource: AcpTokenUsageSource | undefined = promptTokenUsage
        ? (isPerTurnPromptUsageInit(entry.init) ? 'prompt_response_turn' : 'prompt_response')
        : streamTokenUsage ? 'usage_update' : undefined;
      const resolvedModel = entry.appliedModel ?? targetModel ?? entry.initialModel ?? requestedModel;
      const resolvedThinking = entry.appliedThinkingLevel ?? requestedThinking;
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
      };
    } catch (error) {
      const timedOutReason = watchdog.reason();
      if (timedOutReason) {
        await this.pool.evictWarmSession(entry.key);
        const message =
          timedOutReason === 'wall_clock'
            ? `ACP 智能体 "${input.agentId}" 单轮总耗时超过上限（${formatTimeoutDuration(maxWallClockMs ?? 0)}），已强制中止`
            : `ACP 智能体 "${input.agentId}" 连续 ${formatTimeoutDuration(effectiveIdleTimeoutMs ?? 0)}无响应，已超时中止`;
        throw new AcpClientError('timeout', message, {
          cause: error,
          partial: {
            sessionId: entry.sessionId,
            reason: timedOutReason,
            resumable: Boolean(entry.init.agentCapabilities?.loadSession),
            text: textChunks.join(''),
            toolCalls: [...toolCalls],
          },
        });
      }
      if (input.signal?.aborted) {
        await this.pool.evictWarmSession(entry.key);
        throw new AcpClientError('cancelled', `ACP 智能体 "${input.agentId}" 执行已取消`, {
          cause: error,
          partial: {
            sessionId: entry.sessionId,
            reason: 'cancelled',
            resumable: Boolean(entry.init.agentCapabilities?.loadSession),
            text: textChunks.join(''),
            toolCalls: [...toolCalls],
          },
        });
      }
      if (isAuthRequiredError(error)) {
        await this.pool.evictWarmSession(entry.key);
        throw new AcpClientError('auth_required', ACP_AUTH_REQUIRED_MESSAGE, {
          cause: error,
          partial: {
            sessionId: entry.sessionId,
            reason: 'auth_required',
            resumable: Boolean(entry.init.agentCapabilities?.loadSession),
            text: textChunks.join(''),
            toolCalls: [...toolCalls],
          },
        });
      }
      await this.pool.evictWarmSession(entry.key);
      throw new AcpClientError('runtime', errorMessageOf(error), {
        cause: error,
        partial: {
          sessionId: entry.sessionId,
          reason: 'runtime',
          resumable: Boolean(entry.init.agentCapabilities?.loadSession),
          text: textChunks.join(''),
          toolCalls: [...toolCalls],
        },
      });
    } finally {
      watchdog.dispose();
      unbindActivity?.();
      input.signal?.removeEventListener('abort', onExternalAbort);
      watchdog.signal.removeEventListener('abort', onTimeoutAbort);
      entry.activeTurnInFlight = false; entry.activeListener = undefined; entry.activeActivity = undefined; entry.activePermissionHandler = undefined;
    }
  }
