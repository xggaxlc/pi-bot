import {
  AGENT_METHODS,
  type ContentBlock,
  type SessionConfigOption,
  type SessionNotification,
  type SessionUpdate,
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
  buildNewSessionRequest,
  errorMessageOf,
  extractToolUpdateOutput,
  isAuthRequiredError,
  mapAuthMethods,
  parseConfigOptions,
  resolveThinkingValue,
  selectPermissionOutcome,
  type ParsedConfigChoices,
} from '../protocol-options.js';
import {
  createTurnTimeoutWatchdog,
  formatTimeoutDuration,
  resolvePromptTimeoutSec,
  runWithTimeout,
} from '../turn-watchdog.js';
import { log } from './shared.js';
import type {
  AcpRunPromptInput,
  AcpRunPromptResult,
  AcpTurnTokenUsage,
} from './types.js';

function nonNegInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

function parseUsageCost(raw: unknown): { amount: number; currency: string } | null | undefined {
  if (raw === null) return null;
  if (!raw || typeof raw !== 'object') return undefined;
  const record = raw as { amount?: unknown; currency?: unknown };
  if (typeof record.amount !== 'number' || !Number.isFinite(record.amount) || record.amount < 0) return undefined;
  if (typeof record.currency !== 'string' || !record.currency.trim()) return undefined;
  return { amount: record.amount, currency: record.currency.trim().toUpperCase() };
}

// 只把明确不产生新 token 消耗的会话事件排除在「输出」之外：
// - usage_update / config_option_update 是元数据/账本事件，前者本身就是 cost 上报，后者只改模型与思考配置；
// - available_commands_update / current_mode_update 只改可用命令列表和当前模式，不产出 token。
// 其余一律按输出处理（fail-closed）：plan / plan_update 表示模型继续产出计划内容，compaction_* 会消耗一次
// 压缩调用的 token，subagent_* 是新会话（本函数按 entry.sessionId 过滤，收不到）。这样 ACP 以后新增事件
// 类型时默认按「有输出」处理：宁可多估一轮（少记），也不会把非轮末累计值当基线重复计入（多记）。
function isNonOutputUpdate(update: SessionUpdate): boolean {
  switch (update.sessionUpdate) {
    case 'usage_update':
    case 'config_option_update':
    case 'available_commands_update':
    case 'current_mode_update':
      return true;
    default:
      return false;
  }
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

function extractAcpPromptTokenUsage(
  response: { usage?: unknown; _meta?: unknown },
  costUsd: number | undefined,
): AcpTurnTokenUsage | undefined {
  const raw = extractRawPromptUsage(response);
  if (!raw) {
    if (costUsd === undefined) return undefined;
    return {
      inputTokens: 0,
      outputTokens: 0,
      cachedReadTokens: 0,
      cachedWriteTokens: 0,
      totalTokens: 0,
      costUsd,
    };
  }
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
  if (!hasAnyTokenField) {
    if (costUsd === undefined) return undefined;
    return {
      inputTokens: 0,
      outputTokens: 0,
      cachedReadTokens: 0,
      cachedWriteTokens: 0,
      totalTokens: 0,
      costUsd,
    };
  }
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
    ...(costUsd !== undefined ? { costUsd } : {}),
  };
}
import type { AcpClientManagerInternal } from './internal.js';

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
    let preloadedCost: { amount: number; currency: string } | undefined;
    const spawned = await this.spawnAndInitialize(config, {
      cwd,
      timeoutMs: this.probeTimeoutMs,
      onUpdate: (notification) => {
        if (!entryRef) {
          if (input.sessionId && notification.update?.sessionUpdate === 'usage_update') {
            const parsedCost = parseUsageCost((notification.update as { cost?: unknown }).cost);
            if (parsedCost === null) preloadedCost = undefined;
            else if (parsedCost !== undefined) preloadedCost = parsedCost;
          }
          return;
        }
        entryRef.activeListener?.(notification);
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
        ...(preloadedCost ? { lastReportedCost: preloadedCost } : {}),
        ...(input.sessionId && !preloadedCost ? { needsCostBaseline: true } : {}),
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
    let modelOutputSeen = false;
    // 新会话的累计 cost 从 0 起算；session/load 且没拿到预载基线、或上一轮完全没有 cost 上报时，
    // 基线未知（`needsCostBaseline`），不能用陈旧的累计值冒充本轮花费，等智能体补报一次新基线再用。
    let turnStartCost = entry.needsCostBaseline
      ? undefined
      : entry.lastReportedCost
        ? { ...entry.lastReportedCost }
        : input.sessionId
          ? undefined
          : { amount: 0, currency: 'USD' };
    let sawTurnCostUpdate = false;
    // 末次有效 cost 上报是否发生在模型输出之后。轮末据此判断这条累计值是不是真正的「轮末累计值」。
    let lastCostReportAfterOutput: boolean | undefined;
    // 末次有效 cost 上报之后是否又出现过模型输出。只看「上报时前面有没有输出」不够：上报之后的输出会发生新消耗，不会回写到这条累计值里，
    // 那它就不是真正的「轮末累计值」，不能给下一轮当差量起点。
    let outputAfterLastCostReport = false;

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

    entry.permissionMode = config.permissionMode ?? 'follow_policy';
    entry.activeActivity = () => {
      watchdog.touch();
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
      const update = notification.update;
      // 事件被处理时先按 fail-closed 标记输出：只要不是明确不消耗 token 的类型，就说明末次 cost 上报之后
      // 还有模型输出，这条累计值不能给下一轮当差量起点。usage_update 必须排除，否则会把自己置真。
      if (!isNonOutputUpdate(update) && lastCostReportAfterOutput !== undefined) {
        outputAfterLastCostReport = true;
      }
      if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text') {
        modelOutputSeen = true;
        entry.needsCostBaseline = false;
        textChunks.push(update.content.text);
        input.onProgress?.(update.content.text);
        input.onUpdate?.({ type: 'text', text: update.content.text });
      } else if (update.sessionUpdate === 'agent_thought_chunk' && update.content.type === 'text') {
        modelOutputSeen = true;
        entry.needsCostBaseline = false;
        thinkingChunks.push(update.content.text);
        input.onUpdate?.({ type: 'thinking', text: update.content.text });
      } else if (update.sessionUpdate === 'tool_call') {
        modelOutputSeen = true;
        entry.needsCostBaseline = false;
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
        modelOutputSeen = true;
        entry.needsCostBaseline = false;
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
        const parsedCost = parseUsageCost((update as { cost?: unknown }).cost);
        if (parsedCost === null) {
          entry.lastReportedCost = undefined;
          lastCostReportAfterOutput = undefined;
          outputAfterLastCostReport = false;
          if (!modelOutputSeen) turnStartCost = undefined;
        } else if (parsedCost !== undefined) {
          const costReportAfterOutput = modelOutputSeen;
          if (entry.needsCostBaseline && !modelOutputSeen) {
            entry.lastReportedCost = parsedCost;
            turnStartCost = parsedCost;
            entry.needsCostBaseline = false;
          } else {
            entry.lastReportedCost = parsedCost;
            sawTurnCostUpdate = true;
          }
          lastCostReportAfterOutput = costReportAfterOutput;
          outputAfterLastCostReport = false;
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
      let costUsd: number | undefined;
      if (sawTurnCostUpdate && entry.lastReportedCost?.currency === 'USD' && turnStartCost?.currency === 'USD') {
        const delta = entry.lastReportedCost.amount - turnStartCost.amount;
        // 只有严格大于 0 的差量才是可信的本轮实报：差量为 0（累计值没变，或只在首包前报过一次）
        // 不能当成「供应商实报了 $0」，否则下游会跳过目录估价并记成 estimated=0。这里故意不把
        // 恒为 0 的免费模型累计值当成实报——宁可标成估算，也不要假装是实报的 0。
        // 负差量（累计值回退）同样不产生负成本，也不当成实报，交给目录估价兜底。
        if (delta > 0) costUsd = delta;
      }
      // 轮末判断「当前累计值能不能给下一轮当差量起点」：
      // 1) 本轮记到了正的实报差量（costUsd 有值）：这段累计值已被本轮消费，下一轮可以安全地从它起算。
      // 2) 本轮没有可用起点（turnStartCost === undefined，例如会话重载后基线未知），且末次 cost 上报
      //    发生在模型输出之后，且之后再没有新的模型输出：这个值是真正的轮末累计值，
      //    可以当下一轮起点。否则用例 6 第 4 轮的 0.06 实报差量会退化成估算。
      //    上报之后又有输出（修 #754）时不能信任：这条值只到上报那一刻，后面的输出消耗尚未计入。
      //    1) 的 costUsd 不受此影响：那时本轮已记正实报差量，后续输出会在下一轮差额里自然覆盖。
      // 其余情况一律标脏（整轮没上报、只在模型输出前上报、差量为 0、差量为负）。尤其是负差量：
      // 回退后的低值若被当成下一轮起点，下一轮的差额会把本轮已按估价入账的区间再算一遍。
      // 取舍：回退后的下一轮只能按估算入账、少记一轮实报；宁可少记，也不重复记。
      const endCostIsTrusted =
        costUsd !== undefined ||
        (turnStartCost === undefined &&
          lastCostReportAfterOutput === true &&
          !outputAfterLastCostReport);
      entry.needsCostBaseline = !endCostIsTrusted;
      const tokenUsage = extractAcpPromptTokenUsage(response, costUsd);
      const resolvedModel = entry.appliedModel ?? targetModel ?? entry.initialModel ?? requestedModel;
      return {
        sessionId: entry.sessionId,
        text: textChunks.join(''),
        ...(thinking ? { thinking } : {}),
        ...(resolvedModel ? { model: resolvedModel } : {}),
        stopReason: response.stopReason,
        toolCalls,
        ...(lastUsage ? { usage: lastUsage } : {}),
        ...(tokenUsage ? { tokenUsage } : {}),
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
      entry.activePermissionHandler = undefined;
    }
  }
