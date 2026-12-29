import { matchAcpModel, pinnedAcpModelName, type AcpModelPin } from '../contracts/acp-model-identity.js';
import { resolveThinkingValue, type AcpOptionChoiceView } from '../contracts/acp.js';
import { THINKING_LEVELS, type ModelRef, type ThinkingLevel } from '../domain/types.js';
import { listAcpAgentsStatus } from './acp-manager.js';
import { resolveAcpBotModelAndThinking } from './acp/protocol-options.js';
import type { ModelManager } from './models.js';
import { effectiveThinkingLevel } from './thread-instructions.js';

/** 校验显式传入的 `thinkingLevel` 字符串；空串按省略处理。 */
function parseRequestedThinkingLevel(
  raw: string | undefined,
): { ok: true; value?: ThinkingLevel } | { ok: false; message: string } {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return { ok: true };
  const normalized = trimmed.toLowerCase();
  if (!(THINKING_LEVELS as readonly string[]).includes(normalized)) {
    return {
      ok: false,
      message: `无效的思考等级「${trimmed}」：可选 ${THINKING_LEVELS.join(' / ')}。`,
    };
  }
  return { ok: true, value: normalized as ThinkingLevel };
}

function formatMissingConfiguredModel(
  catalog: ReadonlyArray<{ provider: string; id: string }>,
  label: string,
): { ok: false; message: string } {
  if (catalog.length === 0) {
    return { ok: false, message: `当前没有已配置的可用模型，无法指定「${label}」。` };
  }
  const preview = catalog
    .slice(0, 6)
    .map((m) => `${m.provider}/${m.id}`)
    .join('、');
  const suffix = catalog.length > 6 ? ` 等共 ${catalog.length} 个` : '';
  return { ok: false, message: `模型「${label}」不在已配置的模型目录里。可用模型：${preview}${suffix}。` };
}

/** 按 `provider` 与 `modelId` 严格双字段匹配已配置模型，不做字符串拼接或裸 id 回退。 */
export function resolveConfiguredModelRef(
  models: ModelManager | undefined,
  ref: ModelRef,
): { ok: true; model: ModelRef } | { ok: false; message: string } {
  const label = `${ref.provider}/${ref.modelId}`;
  if (!models) {
    return { ok: false, message: `模型目录未就绪，无法指定模型「${label}」。` };
  }
  const catalog = models.list();
  const exact = catalog.find((m) => m.provider === ref.provider && m.id === ref.modelId);
  if (exact) return { ok: true, model: { provider: exact.provider, modelId: exact.id } };
  return formatMissingConfiguredModel(catalog, label);
}

/** 从已配置的模型目录里解析分身指定的 `model`（支持 `provider/modelId` 或唯一裸 id）。 */
export function resolveConfiguredSubagentModel(
  models: ModelManager | undefined,
  raw: string,
): { ok: true; model: ModelRef } | { ok: false; message: string } {
  if (!models) {
    return { ok: false, message: `模型目录未就绪，无法指定模型「${raw}」。` };
  }
  const catalog = models.list();
  const exact = catalog.find((m) => `${m.provider}/${m.id}` === raw);
  if (exact) return { ok: true, model: { provider: exact.provider, modelId: exact.id } };

  const byId = catalog.filter((m) => m.id === raw);
  if (byId.length === 1) {
    return { ok: true, model: { provider: byId[0]!.provider, modelId: byId[0]!.id } };
  }
  if (byId.length > 1) {
    const candidates = byId.map((m) => `${m.provider}/${m.id}`).join('、');
    return { ok: false, message: `模型「${raw}」在多个提供商下都存在（${candidates}），请改用 provider/modelId 指定。` };
  }
  return formatMissingConfiguredModel(catalog, raw);
}

function formatAcpModelChoicesPreview(models: readonly AcpOptionChoiceView[]): string {
  const preview = models
    .slice(0, 8)
    .map((m) => (m.name && m.name !== m.id ? `${m.id}（${m.name}）` : m.id))
    .join('、');
  const suffix = models.length > 8 ? ` 等共 ${models.length} 个` : '';
  return `${preview}${suffix}`;
}

/** 在当前外部 ACP 智能体探测到的可用模型里解析分身指定的 `model`（拒绝跨智能体 `acp:<other>/...`）。 */
export function resolveAcpSubagentModel(
  agentId: string,
  raw: string,
  models: readonly AcpOptionChoiceView[],
): { ok: true; modelId: string } | { ok: false; message: string } {
  let candidate = raw.trim();
  if (!candidate) {
    return { ok: false, message: `ACP 模型名不能为空。` };
  }
  if (candidate.toLowerCase().startsWith('acp:')) {
    const slash = candidate.indexOf('/');
    if (slash === 4) {
      return {
        ok: false,
        message: `ACP 模型「${raw}」缺少智能体 ID。`,
      };
    }
    if (slash > 4) {
      const prefixAgent = candidate.slice(4, slash);
      if (prefixAgent !== agentId) {
        return {
          ok: false,
          message: `外部 ACP 分身只能在当前智能体「${agentId}」内切换模型，不能跨智能体指定「${raw}」。`,
        };
      }
      candidate = candidate.slice(slash + 1).trim();
      if (!candidate) {
        return {
          ok: false,
          message: `ACP 模型「${raw}」缺少模型 ID。`,
        };
      }
    }
  }
  // 尚未探测到可用列表时放行（与 validateAcpModel 语义一致，运行期由 manager 兜底回落）。
  if (models.length === 0) {
    return { ok: true, modelId: candidate };
  }
  const exact = models.find((m) => m.id === candidate);
  if (exact) return { ok: true, modelId: exact.id };

  const candidateLower = candidate.toLowerCase();
  const byIdCi = models.filter((m) => m.id.toLowerCase() === candidateLower);
  if (byIdCi.length === 1) return { ok: true, modelId: byIdCi[0]!.id };

  const byNameCi = models.filter((m) => m.name.trim().toLowerCase() === candidateLower);
  if (byNameCi.length === 1) return { ok: true, modelId: byNameCi[0]!.id };

  return {
    ok: false,
    message: `ACP 模型「${raw}」不在外部智能体「${agentId}」的可用列表中。可用模型：${formatAcpModelChoicesPreview(models)}。`,
  };
}

function alignAcpThinkingLevel(
  rawCandidate: ThinkingLevel | undefined,
  supported: readonly AcpOptionChoiceView[],
): ThinkingLevel | undefined {
  if (!rawCandidate) return undefined;
  const aligned = resolveThinkingValue(rawCandidate, supported)?.toLowerCase();
  return aligned && (THINKING_LEVELS as readonly string[]).includes(aligned)
    ? (aligned as ThinkingLevel)
    : undefined;
}

/** 解析本轮分身记录到台账上的模型/思考等级，以及（若有覆写）传给执行会话的值。 */
export function resolveSubagentModelAndThinking(params: {
  models: ModelManager | undefined;
  bot: Parameters<typeof effectiveThinkingLevel>[0] & { acpAgentId?: string; acpModel?: string; acpModelPin?: AcpModelPin; acpThinkingLevel?: string };
  rawModel?: string;
  rawThinking?: string;
  inheritedModel?: ModelRef;
  inheritedModelName?: string;
  inheritedThinking?: ThinkingLevel;
  customAcpPath?: string;
}):
  | {
      ok: true;
      model?: ModelRef;
      modelName?: string;
      thinkingLevel?: ThinkingLevel;
      contextWindow?: number;
      sessionModel?: ModelRef;
      sessionModelName?: string;
      sessionThinkingLevel?: ThinkingLevel;
      clearSessionThinkingLevel?: boolean;
    }
  | { ok: false; message: string } {
  const { models, bot, rawModel, rawThinking, inheritedModel, inheritedModelName, inheritedThinking, customAcpPath } = params;
  const thinkingParsed = parseRequestedThinkingLevel(rawThinking);
  if (!thinkingParsed.ok) return thinkingParsed;

  const trimmedModel = (rawModel ?? '').trim();
  if (bot.acpAgentId?.trim()) {
    const agentId = bot.acpAgentId.trim();
    const expectedProvider = `acp:${agentId}`;
    const acpStatus = listAcpAgentsStatus(customAcpPath).find((a) => a.id === agentId);
    const availableModels = acpStatus?.models ?? [];

    let explicitModelId: string | undefined;
    let explicitModelName: string | undefined;
    if (trimmedModel) {
      const resolvedModel = resolveAcpSubagentModel(agentId, trimmedModel, availableModels);
      if (!resolvedModel.ok) return resolvedModel;
      explicitModelId = resolvedModel.modelId;
      explicitModelName =
        availableModels.find((model) => model.id === explicitModelId)?.name?.trim() || undefined;
    }

    const base = resolveAcpBotModelAndThinking(bot, acpStatus);
    const rawInheritedModelId =
      inheritedModel?.provider === expectedProvider ? inheritedModel.modelId.trim() : '';
    const inheritedModelId =
      rawInheritedModelId && rawInheritedModelId !== 'default' ? rawInheritedModelId : undefined;
    const effectiveModelId = explicitModelId ?? inheritedModelId ?? base.model.modelId;
    const effectiveModel: ModelRef = { provider: expectedProvider, modelId: effectiveModelId };
    // 名字是选中时记下的身份：显式选的看当时的列表，续用看旧记录，继承主 Bot 才看它当前有效的绑定；
    // 旧记录没有名字时保持只按 id，不借用主 Bot 的绑定去猜。
    const effectiveModelName = explicitModelId
      ? explicitModelName
      : inheritedModelId
        ? inheritedModelName?.trim() || undefined
        : effectiveModelId === bot.acpModel
          ? pinnedAcpModelName(bot)
          : undefined;

    const explicitThinking = thinkingParsed.value;
    const rawCandidateThinking = explicitThinking ?? inheritedThinking ?? base.thinkingLevel;
    // 按执行时会找回的那个模型判断思考等级。
    const matchedModelId = matchAcpModel(availableModels, effectiveModelId, effectiveModelName)?.id;
    const selectedModelEntry = availableModels.find((m) => m.id === matchedModelId);
    let effectiveThinking: ThinkingLevel | undefined;
    if (selectedModelEntry?.thinkingLevels !== undefined) {
      if (selectedModelEntry.thinkingLevels.length === 0) {
        if (explicitThinking !== undefined) {
          return {
            ok: false,
            message: `ACP 模型「${effectiveModelId}」不支持思考等级（该模型不支持思考等级），请省略 thinkingLevel。`,
          };
        }
        effectiveThinking = undefined;
      } else {
        effectiveThinking = alignAcpThinkingLevel(rawCandidateThinking, selectedModelEntry.thinkingLevels);
        if (explicitThinking !== undefined && effectiveThinking === undefined) {
          const supported = selectedModelEntry.thinkingLevels.map((l) => l.id).filter(Boolean).join(' / ');
          return {
            ok: false,
            message: `ACP 模型「${effectiveModelId}」不支持思考等级「${explicitThinking}」${supported ? `（支持：${supported}）` : ''}。`,
          };
        }
      }
    } else if ((acpStatus?.thinkingLevels ?? []).length > 0 && rawCandidateThinking) {
      effectiveThinking = alignAcpThinkingLevel(rawCandidateThinking, acpStatus!.thinkingLevels);
      if (explicitThinking !== undefined && effectiveThinking === undefined) {
        const supported = acpStatus!.thinkingLevels.map((l) => l.id).filter(Boolean).join(' / ');
        return {
          ok: false,
          message: `外部智能体「${agentId}」不支持思考等级「${explicitThinking}」${supported ? `（支持：${supported}）` : ''}。`,
        };
      }
    } else {
      effectiveThinking = rawCandidateThinking;
    }

    // 主 Bot 可能重选了同一个 id、但名字已不同的模型：只比 id 会让续用的分身跟着换。
    const inheritedDiffersFromBot =
      inheritedModelId !== undefined &&
      (inheritedModelId !== base.model.modelId ||
        (effectiveModelName !== undefined && effectiveModelName !== pinnedAcpModelName(bot)));
    const sessionModel =
      effectiveModelId !== 'default' &&
      (explicitModelId !== undefined || inheritedDiffersFromBot)
        ? effectiveModel
        : undefined;
    const sessionThinkingLevel =
      effectiveThinking !== undefined &&
      (explicitThinking !== undefined ||
        explicitModelId !== undefined ||
        (inheritedThinking !== undefined && inheritedThinking !== base.thinkingLevel))
        ? effectiveThinking
        : undefined;
    const clearSessionThinkingLevel =
      effectiveThinking === undefined &&
      (inheritedThinking !== undefined ||
        ((explicitModelId !== undefined || inheritedModelId !== undefined) && base.thinkingLevel !== undefined))
        ? true
        : undefined;

    return {
      ok: true,
      model: effectiveModel,
      ...(effectiveModelName ? { modelName: effectiveModelName } : {}),
      ...(effectiveThinking ? { thinkingLevel: effectiveThinking } : {}),
      ...(sessionModel ? { sessionModel } : {}),
      ...(sessionModel && effectiveModelName ? { sessionModelName: effectiveModelName } : {}),
      ...(sessionThinkingLevel ? { sessionThinkingLevel } : {}),
      ...(clearSessionThinkingLevel ? { clearSessionThinkingLevel: true } : {}),
    };
  }

  let explicitModel: ModelRef | undefined;
  if (trimmedModel) {
    const resolved = resolveConfiguredSubagentModel(models, trimmedModel);
    if (!resolved.ok) return resolved;
    explicitModel = resolved.model;
  }

  const effectiveModel = explicitModel ?? inheritedModel ?? bot.model ?? models?.defaultModelRef();
  const supported = models ? (ref: ModelRef | string | undefined) => models.supportedThinkingLevels(ref) : () => [...THINKING_LEVELS];
  const clamp = models
    ? (ref: ModelRef | string | undefined, level: ThinkingLevel) => models.clampThinkingLevel(ref, level)
    : (_ref: ModelRef | string | undefined, level: ThinkingLevel) => level;

  const thinkingLevel = effectiveThinkingLevel(
    bot,
    effectiveModel,
    supported,
    clamp,
    thinkingParsed.value ?? inheritedThinking,
  );
  const rawContextWindow = effectiveModel ? models?.contextWindow(effectiveModel) : undefined;
  const contextWindow =
    typeof rawContextWindow === 'number' && Number.isFinite(rawContextWindow) && rawContextWindow > 0
      ? Math.round(rawContextWindow)
      : undefined;
  return {
    ok: true,
    ...(effectiveModel ? { model: effectiveModel } : {}),
    thinkingLevel,
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(explicitModel ? { sessionModel: explicitModel } : {}),
    ...(thinkingParsed.value !== undefined || explicitModel ? { sessionThinkingLevel: thinkingLevel } : {}),
  };
}
