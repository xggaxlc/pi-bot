import { AGENT_METHODS } from '@agentclientprotocol/sdk/unstable';
import type { AcpAgentConfig } from '../../../contracts/acp.js';
import { matchAcpModel, sameAcpModelName } from '../../../contracts/acp-model-identity.js';
import type { WarmSessionEntry } from '../process-pool.js';
import { AcpClientError, errorMessageOf, parseConfigOptions } from '../protocol-options.js';
import { runWithTimeout } from '../turn-watchdog.js';
import type { AcpClientManagerState } from './internal.js';
import { log } from './shared.js';
import type { AcpModelFallback, AcpRunPromptInput } from './types.js';

type SessionModels = Pick<
  WarmSessionEntry,
  'agentId' | 'models' | 'initialModel' | 'appliedModel' | 'modelConfigId'
>;

export interface SessionModelSelection {
  targetModel: string | undefined;
  /** 传入实际生效的 id；没用上所选模型时返回两边的显示名。 */
  fallbackFrom(appliedModel: string | undefined): AcpModelFallback | undefined;
}

export function assertStrictRequestedModel(
  entry: SessionModels,
  requestedModel: string | undefined,
  requestedName: string | undefined,
): void {
  if (!requestedModel) return;
  if (entry.models.length > 0) {
    const match = matchAcpModel(entry.models, requestedModel, requestedName);
    if (!match || !match.exact) {
      throw new AcpClientError(
        'invalid_model',
        `定时任务指定的 ACP 模型「${requestedName ?? requestedModel}」在外部智能体「${entry.agentId}」当前可用列表中不可用，本次未执行，请编辑该定时任务更换模型或恢复跟随 Bot 默认。`,
      );
    }
  }
  if (!entry.modelConfigId) {
    const current = entry.appliedModel ?? entry.initialModel;
    if (
      !current ||
      (current !== requestedModel && (!requestedName || !sameAcpModelName(current, requestedName)))
    ) {
      throw new AcpClientError(
        'invalid_model',
        `外部智能体「${entry.agentId}」不支持切换模型，无法使用定时任务指定的 ACP 模型「${requestedName ?? requestedModel}」，本次未执行，请编辑该定时任务恢复跟随 Bot 默认。`,
      );
    }
  }
}

export function strictModelSwitchError(
  agentId: string,
  requestedModel: string | undefined,
  requestedName: string | undefined,
  error: unknown,
): AcpClientError {
  return new AcpClientError(
    'invalid_model',
    `外部智能体「${agentId}」拒绝切换到定时任务指定的 ACP 模型「${requestedName ?? requestedModel}」：${errorMessageOf(error)}`,
    { cause: error },
  );
}

export function assertStrictModelApplied(
  agentId: string,
  fallback: AcpModelFallback | undefined,
): void {
  if (!fallback) return;
  throw new AcpClientError(
    'invalid_model',
    `定时任务指定的 ACP 模型「${fallback.requested}」未能生效（外部智能体「${agentId}」仍停留在「${fallback.actual}」），本次未执行，请编辑该定时任务更换模型或恢复跟随 Bot 默认。`,
  );
}

export async function applySessionModelOverride(
  state: AcpClientManagerState,
  entry: WarmSessionEntry,
  config: AcpAgentConfig,
  input: AcpRunPromptInput,
): Promise<{ targetModel: string | undefined; requestedModel: string | undefined }> {
  const requestedModel = input.model?.trim() || config.defaultModel?.trim();
  const requestedModelName = input.model?.trim() ? input.modelName : undefined;
  try {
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
        } else {
          log.warn(
            `ACP agent "${entry.agentId}" rejected model "${targetModel}" (keeping "${
              entry.appliedModel ?? entry.initialModel ?? 'session default'
            }"):`,
            error,
          );
        }
      }
    }

    const fallback = selection.fallbackFrom(entry.appliedModel ?? entry.initialModel);
    if (!input.signal?.aborted) {
      if (input.strictModel) assertStrictModelApplied(entry.agentId, fallback);
      input.onModelResolved?.(fallback);
    }
    return { targetModel, requestedModel };
  } catch (error) {
    state.pool.armIdleTimer(entry);
    throw error;
  }
}

/**
 * 选出本轮要用的模型。列表里没有所选模型时回落到会话初始模型而不是中断整轮，由 `fallbackFrom` 告知调用方。
 */
export function selectSessionModel(
  entry: Pick<WarmSessionEntry, 'agentId' | 'models' | 'initialModel'>,
  requestedModel: string | undefined,
  requestedName: string | undefined,
): SessionModelSelection {
  if (!requestedModel || entry.models.length === 0) {
    return { targetModel: requestedModel || entry.initialModel, fallbackFrom: () => undefined };
  }
  const before = entry.models;
  const match = matchAcpModel(entry.models, requestedModel, requestedName);
  const targetModel = match?.id ?? entry.initialModel;
  if (!match?.exact) {
    log.warn(
      `ACP agent "${entry.agentId}" has no model "${requestedName ?? requestedModel}" (${requestedModel}; known: ${entry.models
        .map((option) => option.id)
        .join(', ')}); falling back to "${targetModel ?? 'session default'}"`,
    );
  }
  return {
    targetModel,
    fallbackFrom: (appliedModel) => {
      if (!requestedName && appliedModel && appliedModel === match?.id) return undefined;
      const nameIn = (models: typeof before, id: string | undefined) => models.find((option) => option.id === id)?.name;
      // 切换模型后智能体可能换一份列表，也可能把完整 id 规范成同名别名：以切换后的列表为准，按名字比。
      const actual = nameIn(entry.models, appliedModel) ?? nameIn(before, appliedModel) ?? appliedModel;
      const wanted = requestedName ?? nameIn(before, match?.id) ?? requestedModel;
      if (actual && sameAcpModelName(actual, wanted)) return undefined;
      return { requested: wanted, actual: actual ?? '会话默认模型' };
    },
  };
}
