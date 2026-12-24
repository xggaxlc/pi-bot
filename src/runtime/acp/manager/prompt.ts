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
import { redactBase64InString, sanitizeRawOutputValue } from '../output-sanitize.js';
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

/**
 * `session/update` 变体里本层会消费的那几个；其余一律走 `noteUnconsumedUpdate` 留痕（A3）。
 * 这份清单镜像 SDK 的 `SessionUpdate` 联合（`@agentclientprotocol/sdk` v1 unstable bindings）：
 * 在清单里 = 「v1 已知但本产品还没渲染」，不在 = 「完全未知，可能是协议漂移」。协议升级时在这里补新类型。
 */
const KNOWN_SESSION_UPDATE_VARIANTS = new Set([
  'user_message_chunk',
  'agent_message_chunk',
  'agent_thought_chunk',
  'tool_call',
  'tool_call_update',
  'plan',
  'plan_update',
  'plan_removed',
  'available_commands_update',
  'current_mode_update',
  'config_option_update',
  'session_info_update',
  'usage_update',
  'notice',
  'compaction_update',
  'compaction_summary_chunk',
  'prompt_suggestions_update',
  'cursor_update',
  'subagent_update',
  'session_message',
  'session_message_chunk',
]);

const UNCONSUMED_SUMMARY_MAX_CHARS = 400;

/** 等一个可能在途的动作（cancel 入队/发出）完成：超时返回 false，绝不死等。 */
export async function waitForOrTimeout(pending: Promise<void>, timeoutMs: number): Promise<boolean> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([pending.then(() => true), timedOut]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** 按变体统计的未消费更新（一个轮次一份）。 */
export type UnconsumedUpdateTally = Map<string, { kind: 'known' | 'unknown'; count: number }>;

/** 本层不消费的 `session/update` 变体分类：在 v1 清单里 = known，不在 = unknown（可能是协议漂移）。 */
export function classifySessionUpdateVariant(variant: string): 'known' | 'unknown' {
  return KNOWN_SESSION_UPDATE_VARIANTS.has(variant) ? 'known' : 'unknown';
}

/** 未消费变体的摘要：先递归脱敏（图片 data / base64 折叠），再截断，避免把整段原始负载写进日志。 */
export function summarizeUnconsumedUpdate(update: unknown): string {
  let text: string;
  try {
    const sanitized = sanitizeRawOutputValue(update);
    text = JSON.stringify(sanitized.value) ?? String(sanitized.value);
  } catch {
    text = String(update);
  }
  const redacted = redactBase64InString(text);
  return redacted.length > UNCONSUMED_SUMMARY_MAX_CHARS
    ? `${redacted.slice(0, UNCONSUMED_SUMMARY_MAX_CHARS)}…(共 ${redacted.length} 字符)`
    : redacted;
}

/**
 * A14：cancel 只发一次，且必须等 `session/prompt` 真正入队后才发（abort 早于入队时 cancel 会被 agent 忽略）。
 * `trigger` 同步去重、内部异步等待——abort 路径永远不 await 它，所以卡不住；
 * `settled()` 给“驱逐进程前先把 cancel 发出去”用。
 */
export interface CancelDispatcher {
  trigger: () => void;
  /** 等已在途的 cancel 发完；从未触发则立即完成。 */
  settled: () => Promise<void>;
}

export function createCancelDispatcher(opts: {
  waitForPromptDispatch: () => Promise<boolean>;
  onLateDispatch: () => void;
  notify: () => Promise<unknown>;
}): CancelDispatcher {
  /** abort 信号 + watchdog 超时双触发时只发一次 cancel。 */
  let inFlight: Promise<void> | undefined;
  return {
    trigger: () => {
      if (inFlight) return;
      inFlight = (async () => {
        const dispatched = await opts.waitForPromptDispatch();
        if (!dispatched) opts.onLateDispatch();
        try {
          await opts.notify();
        } catch {
          // ignore cancel notify errors
        }
      })();
    },
    settled: () => inFlight ?? Promise.resolve(),
  };
}

/**
 * A3：记一笔未消费的 `session/update` 变体。每种变体只详打一次日志、只投递一次 notice，其余只计数。
 * 返回 true = 本轮第一次见到该变体（测试靠它断言去重）。
 */
export function noteUnconsumedSessionUpdate(
  tally: UnconsumedUpdateTally,
  agentId: string,
  update: unknown,
  emit: (notice: { type: 'notice'; variant: string; kind: 'known' | 'unknown'; summary: string }) => void,
): boolean {
  const rawVariant = (update as { sessionUpdate?: unknown } | null | undefined)?.sessionUpdate;
  const variant = typeof rawVariant === 'string' && rawVariant ? rawVariant : '(missing sessionUpdate)';
  const seen = tally.get(variant);
  if (seen) {
    seen.count += 1;
    return false;
  }
  const kind = classifySessionUpdateVariant(variant);
  tally.set(variant, { kind, count: 1 });
  const summary = summarizeUnconsumedUpdate(update);
  if (kind === 'known') {
    log.info(
      `ACP agent "${agentId}" sent an unconsumed session/update variant "${variant}" (known v1 type, not rendered yet): ${summary}`,
    );
  } else {
    log.warn(
      `ACP agent "${agentId}" sent an unknown session/update variant "${variant}" (not in the v1 session/update list): ${summary}`,
    );
  }
  emit({ type: 'notice', variant, kind, summary });
  return true;
}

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
      elicitationAgentId: input.agentId,
      allowElicitation: input.sessionKind === 'dm',
      sessionKind: input.sessionKind,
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
    /**
     * A3：本层不消费的 `session/update` 变体。每种变体只详打一次日志 / 只投递一次 notice，其余只计数：
     * 未知变体不再静默丢弃，又不会把一轮长流刷成日志垃圾。
     */
    const unconsumedUpdates: UnconsumedUpdateTally = new Map();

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
    const promptDispatched = new Promise<void>((resolve) => {
      markPromptDispatched = resolve;
    });
    const cancelDispatcher = createCancelDispatcher({
      waitForPromptDispatch: () => waitForOrTimeout(promptDispatched, CANCEL_DISPATCH_WAIT_MS),
      onLateDispatch: () => {
        log.warn(
          `ACP agent "${entry.agentId}" cancel sent before session/prompt was dispatched (waited ${CANCEL_DISPATCH_WAIT_MS}ms)`,
        );
      },
      notify: () =>
        entry.connection.agent.notify(AGENT_METHODS.session_cancel, {
          sessionId: entry.sessionId,
        }),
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

      input.onActivity?.();
      entry.activeTurnInFlight = true;
      const promptPromise = entry.connection.agent.request(
        AGENT_METHODS.session_prompt,
        {
          sessionId: entry.sessionId,
          prompt: promptBlocks,
        },
        { cancellationSignal: combinedSignal, stopWaitingOnCancel: true },
      );
      // 请求已进入 SDK 写队列（FIFO）：此后发出的 session/cancel 一定排在它后面。
      markPromptDispatched();
      const response = await promptPromise;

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
      };
    } catch (error) {
      // A14：先让在途的 cancel 真正写到 agent，再驱逐（关连接/杀进程）。否则 abort 刚触发就关连接，
      // `session/cancel` 还没出写队列就被丢掉，agent 会继续把这一轮跑完——“停止”看上去没生效。
      await waitForOrTimeout(cancelDispatcher.settled(), CANCEL_SETTLE_WAIT_MS);
      await this.pool.evictWarmSession(entry.key);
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
      throw new AcpClientError('runtime', errorMessageOf(error), { cause: error, partial: partialOf('runtime') });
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
    }
  }
