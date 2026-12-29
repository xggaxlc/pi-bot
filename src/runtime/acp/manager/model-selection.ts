import { matchAcpModel, sameAcpModelName } from '../../../contracts/acp-model-identity.js';
import type { WarmSessionEntry } from '../process-pool.js';
import { AcpClientError, errorMessageOf } from '../protocol-options.js';
import { log } from './shared.js';
import type { AcpModelFallback } from './types.js';

type SessionModels = Pick<WarmSessionEntry, 'agentId' | 'models' | 'initialModel'>;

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
  if (!requestedModel || entry.models.length === 0) return;
  const match = matchAcpModel(entry.models, requestedModel, requestedName);
  if (!match || !match.exact) {
    throw new AcpClientError(
      'invalid_model',
      `定时任务指定的 ACP 模型「${requestedName ?? requestedModel}」在外部智能体「${entry.agentId}」当前可用列表中不可用，本次未执行，请编辑该定时任务更换模型或恢复跟随 Bot 默认。`,
    );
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

/**
 * 选出本轮要用的模型。列表里没有所选模型时回落到会话初始模型而不是中断整轮，由 `fallbackFrom` 告知调用方。
 */
export function selectSessionModel(
  entry: SessionModels,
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
      const nameIn = (models: SessionModels['models'], id: string | undefined) => models.find((option) => option.id === id)?.name;
      // 切换模型后智能体可能换一份列表，也可能把完整 id 规范成同名别名：以切换后的列表为准，按名字比。
      const actual = nameIn(entry.models, appliedModel) ?? nameIn(before, appliedModel) ?? appliedModel;
      const wanted = requestedName ?? nameIn(before, match?.id) ?? requestedModel;
      if (actual && sameAcpModelName(actual, wanted)) return undefined;
      return { requested: wanted, actual: actual ?? '会话默认模型' };
    },
  };
}
