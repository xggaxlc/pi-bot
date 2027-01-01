import { matchAcpModel, pinnedAcpModelName } from '../../contracts/acp-model-identity.js';
import { resolveThinkingValue, type AcpOptionChoiceView } from '../../contracts/acp.js';
import { THINKING_LEVELS, type BotConfig, type ModelRef, type ThinkingLevel } from '../../domain/types.js';
import { listAcpAgentsStatus } from '../acp-manager.js';
import { resolveAcpBotModelAndThinking } from '../acp/protocol-options.js';
import type { ModelManager } from '../models.js';
import { effectiveThinkingLevel } from '../thread-instructions.js';
import {
  resolveAcpSubagentModel,
  resolveConfiguredModelRef,
  resolveConfiguredSubagentModel,
} from '../work-subagent-model.js';

export interface RoutineScheduleModelOverride {
  model?: ModelRef;
  modelName?: string;
  thinkingLevel?: ThinkingLevel;
}

export interface RoutineScheduleModelPatch {
  model?: ModelRef | string | null;
  modelName?: string | null;
  thinkingLevel?: ThinkingLevel | string | null;
}

export type RoutineExecutionModelResult =
  | {
      ok: true;
      model?: ModelRef;
      modelName?: string;
      thinkingLevel?: ThinkingLevel;
      sessionModel?: ModelRef;
      sessionModelName?: string;
      clearSessionModel?: boolean;
      sessionThinkingLevel?: ThinkingLevel;
      clearSessionThinkingLevel?: boolean;
      inheritBotThinking?: boolean;
    }
  | { ok: false; message: string };

function toThinkingLevel(raw: string | undefined): ThinkingLevel | undefined {
  const normalized = (raw ?? '').trim().toLowerCase();
  return (THINKING_LEVELS as readonly string[]).includes(normalized)
    ? (normalized as ThinkingLevel)
    : undefined;
}

function parseExplicitThinking(
  raw: ThinkingLevel | string,
): { ok: true; value: ThinkingLevel } | { ok: false; message: string } {
  const trimmed = raw.trim();
  const parsed = toThinkingLevel(trimmed);
  if (!parsed) {
    return {
      ok: false,
      message: `无效的思考等级「${trimmed}」：可选 ${THINKING_LEVELS.join(' / ')}。`,
    };
  }
  return { ok: true, value: parsed };
}

function alignAcpThinkingLevel(
  candidate: ThinkingLevel | undefined,
  supported: readonly AcpOptionChoiceView[],
): ThinkingLevel | undefined {
  if (!candidate) return undefined;
  const aligned = resolveThinkingValue(candidate, supported)?.toLowerCase();
  return aligned ? toThinkingLevel(aligned) : undefined;
}

function formatModelRef(ref: ModelRef): string {
  return `${ref.provider}/${ref.modelId}`;
}

function checkAcpThinkingForTarget(params: {
  agentId: string;
  targetModelId: string;
  targetModelName?: string;
  availableModels: readonly AcpOptionChoiceView[];
  agentThinkingLevels: readonly AcpOptionChoiceView[];
  candidate: ThinkingLevel;
  explicit: boolean;
}): { ok: true; thinkingLevel?: ThinkingLevel; noThinkingSupported: boolean } | { ok: false; message: string } {
  const {
    agentId,
    targetModelId,
    targetModelName,
    availableModels,
    agentThinkingLevels,
    candidate,
    explicit,
  } = params;
  const matchedId = targetModelId
    ? matchAcpModel(availableModels, targetModelId, targetModelName)?.id
    : undefined;
  const modelEntry = matchedId ? availableModels.find((m) => m.id === matchedId) : undefined;

  if (modelEntry?.thinkingLevels !== undefined) {
    if (modelEntry.thinkingLevels.length === 0) {
      if (explicit) {
        return {
          ok: false,
          message: `ACP 模型「${targetModelName ?? targetModelId}」不支持思考等级，请省略或清空 thinkingLevel。`,
        };
      }
      return { ok: true, thinkingLevel: undefined, noThinkingSupported: true };
    }
    const aligned = alignAcpThinkingLevel(candidate, modelEntry.thinkingLevels);
    if (!aligned) {
      if (explicit) {
        const supported = modelEntry.thinkingLevels.map((l) => l.id).filter(Boolean).join(' / ');
        return {
          ok: false,
          message: `ACP 模型「${targetModelName ?? targetModelId}」不支持思考等级「${candidate}」${supported ? `（支持：${supported}）` : ''}。`,
        };
      }
      return { ok: true, thinkingLevel: undefined, noThinkingSupported: false };
    }
    return { ok: true, thinkingLevel: aligned, noThinkingSupported: false };
  }

  if (agentThinkingLevels.length > 0) {
    const aligned = alignAcpThinkingLevel(candidate, agentThinkingLevels);
    if (!aligned) {
      if (explicit) {
        const supported = agentThinkingLevels.map((l) => l.id).filter(Boolean).join(' / ');
        return {
          ok: false,
          message: `外部智能体「${agentId}」不支持思考等级「${candidate}」${supported ? `（支持：${supported}）` : ''}。`,
        };
      }
      return { ok: true, thinkingLevel: undefined, noThinkingSupported: false };
    }
    return { ok: true, thinkingLevel: aligned, noThinkingSupported: false };
  }

  return { ok: true, thinkingLevel: candidate, noThinkingSupported: false };
}

/**
 * 保存定时任务时校验并归一化 `model` / `modelName` / `thinkingLevel`。
 *
 * 暂停或只改标题/指令/时间时（`patch.model === undefined && patch.thinkingLevel === undefined`）
 * 直接原样保留 `existing`，不重新校验已下线的旧模型，确保用户仍能暂停或编辑该任务。
 */
export function resolveRoutineScheduleOverrides(params: {
  bot: BotConfig;
  models?: ModelManager;
  customAcpPath?: string;
  existing?: RoutineScheduleModelOverride;
  patch: RoutineScheduleModelPatch;
}): { ok: true; model?: ModelRef; modelName?: string; thinkingLevel?: ThinkingLevel } | { ok: false; message: string } {
  const { bot, models, customAcpPath, existing, patch } = params;
  if (patch.model === undefined && patch.thinkingLevel === undefined) {
    return {
      ok: true,
      ...(existing?.model ? { model: existing.model } : {}),
      ...(existing?.model && existing.modelName ? { modelName: existing.modelName } : {}),
      ...(existing?.thinkingLevel ? { thinkingLevel: existing.thinkingLevel } : {}),
    };
  }

  const agentId = bot.acpAgentId?.trim() || '';
  const requestedModelName =
    typeof patch.modelName === 'string' && patch.modelName.trim() ? patch.modelName.trim() : undefined;

  let nextModel: ModelRef | undefined = existing?.model;
  let nextModelName: string | undefined = existing?.model ? existing.modelName : undefined;
  let modelChanged = false;

  if (patch.model !== undefined) {
    modelChanged = true;
    if (patch.model === null || (typeof patch.model === 'string' && patch.model.trim() === '')) {
      nextModel = undefined;
      nextModelName = undefined;
    } else if (agentId) {
      const expectedProvider = `acp:${agentId}`;
      const acpStatus = listAcpAgentsStatus(customAcpPath).find((a) => a.id === agentId);
      const availableModels = acpStatus?.models ?? [];

      let candidateRaw: string;
      if (typeof patch.model === 'string') {
        candidateRaw = patch.model.trim();
        if (candidateRaw.toLowerCase().startsWith('acp:')) {
          const slash = candidateRaw.indexOf('/');
          if (slash <= 4 || !candidateRaw.slice(slash + 1).trim()) {
            return {
              ok: false,
              message: `ACP 模型「${candidateRaw}」格式无效，应为「acp:<智能体 ID>/<模型 ID>」或直接传入模型 ID。`,
            };
          }
          const prefixAgent = candidateRaw.slice(4, slash);
          if (prefixAgent !== agentId) {
            return {
              ok: false,
              message: `外部 ACP 智能体「${agentId}」的定时任务只能在当前智能体内选择模型，不能跨智能体指定「${candidateRaw}」。`,
            };
          }
          candidateRaw = candidateRaw.slice(slash + 1).trim();
        }
      } else {
        const provider = patch.model.provider.trim();
        const modelId = patch.model.modelId.trim();
        if (!provider || !modelId) {
          return { ok: false, message: 'ACP 模型引用缺少 provider 或 modelId。' };
        }
        if (provider !== expectedProvider) {
          return {
            ok: false,
            message: `外部 ACP 智能体「${agentId}」的定时任务只能在当前智能体内选择模型，不能指定「${provider}/${modelId}」。`,
          };
        }
        candidateRaw = modelId;
      }

      if (!candidateRaw.toLowerCase().startsWith('acp:') && candidateRaw.includes('/')) {
        const inAcp = availableModels.some(
          (m) => m.id === candidateRaw || m.id.toLowerCase() === candidateRaw.toLowerCase(),
        );
        if (!inAcp && models) {
          const nativeMatch = models
            .list()
            .some((m) => `${m.provider}/${m.id}` === candidateRaw);
          if (nativeMatch) {
            return {
              ok: false,
              message: `外部 ACP 智能体「${agentId}」的定时任务不能指定原生模型「${candidateRaw}」。`,
            };
          }
        }
      }

      let resolvedModelId: string | undefined;
      let resolvedModelName: string | undefined;
      if (requestedModelName && availableModels.length > 0) {
        const match = matchAcpModel(availableModels, candidateRaw, requestedModelName);
        if (match?.exact) {
          resolvedModelId = match.id;
          resolvedModelName =
            availableModels.find((m) => m.id === match.id)?.name?.trim() || requestedModelName;
        }
      }
      if (!resolvedModelId) {
        const resolved = resolveAcpSubagentModel(agentId, candidateRaw, availableModels);
        if (!resolved.ok) return resolved;
        resolvedModelId = resolved.modelId;
        resolvedModelName =
          availableModels.find((m) => m.id === resolvedModelId)?.name?.trim() || requestedModelName;
      }
      nextModel = { provider: expectedProvider, modelId: resolvedModelId };
      nextModelName = resolvedModelName;
    } else {
      let resolved: { ok: true; model: ModelRef } | { ok: false; message: string };
      if (typeof patch.model === 'string') {
        const candidateRaw = patch.model.trim();
        if (candidateRaw.toLowerCase().startsWith('acp:')) {
          return {
            ok: false,
            message: `当前 Bot 使用原生模型，不能指定外部 ACP 模型「${candidateRaw}」。`,
          };
        }
        resolved = resolveConfiguredSubagentModel(models, candidateRaw);
      } else {
        const provider = patch.model.provider.trim();
        const modelId = patch.model.modelId.trim();
        if (!provider || !modelId) {
          return { ok: false, message: '模型引用缺少 provider 或 modelId。' };
        }
        if (provider.toLowerCase().startsWith('acp:')) {
          return {
            ok: false,
            message: `当前 Bot 使用原生模型，不能指定外部 ACP 模型「${provider}/${modelId}」。`,
          };
        }
        resolved = resolveConfiguredModelRef(models, { provider, modelId });
      }
      if (!resolved.ok) return resolved;
      nextModel = resolved.model;
      nextModelName = undefined;
    }
  }

  let nextThinking: ThinkingLevel | undefined = existing?.thinkingLevel;
  let thinkingExplicit = false;
  if (patch.thinkingLevel !== undefined) {
    if (patch.thinkingLevel === null || patch.thinkingLevel.trim() === '') {
      nextThinking = undefined;
    } else {
      const parsed = parseExplicitThinking(patch.thinkingLevel);
      if (!parsed.ok) return parsed;
      nextThinking = parsed.value;
      thinkingExplicit = true;
    }
  }

  if (nextThinking !== undefined && (thinkingExplicit || modelChanged)) {
    if (agentId) {
      const acpStatus = listAcpAgentsStatus(customAcpPath).find((a) => a.id === agentId);
      const availableModels = acpStatus?.models ?? [];
      const base = resolveAcpBotModelAndThinking(bot, acpStatus);
      const matchesCurrentAgent = nextModel?.provider === `acp:${agentId}`;
      const targetModelId = matchesCurrentAgent ? nextModel!.modelId : base.model.modelId;
      const targetModelName = matchesCurrentAgent ? nextModelName : pinnedAcpModelName(bot);
      const checked = checkAcpThinkingForTarget({
        agentId,
        targetModelId,
        targetModelName,
        availableModels,
        agentThinkingLevels: acpStatus?.thinkingLevels ?? [],
        candidate: nextThinking,
        explicit: thinkingExplicit,
      });
      if (!checked.ok) return checked;
      nextThinking = checked.thinkingLevel;
    } else if (models) {
      const clampTarget = nextModel ?? bot.model ?? models.defaultModelRef();
      if (clampTarget) {
        nextThinking = models.clampThinkingLevel(clampTarget, nextThinking);
      }
    }
  }

  return {
    ok: true,
    ...(nextModel ? { model: nextModel } : {}),
    ...(nextModel && nextModelName ? { modelName: nextModelName } : {}),
    ...(nextThinking !== undefined ? { thinkingLevel: nextThinking } : {}),
  };
}

/**
 * 运行期解析定时任务实际使用的模型与思考等级。
 * 显式指定的模型一旦不可用（从目录移除、凭据失效、引擎切换、ACP 模型不存在），直接返回 `ok: false` 报错提醒，不静默回退。
 */
export function resolveRoutineExecutionModel(params: {
  bot: BotConfig;
  schedule: RoutineScheduleModelOverride;
  models?: ModelManager;
  customAcpPath?: string;
}): RoutineExecutionModelResult {
  const { bot, schedule, models, customAcpPath } = params;
  const agentId = bot.acpAgentId?.trim() || '';

  if (agentId) {
    const expectedProvider = `acp:${agentId}`;
    const acpStatus = listAcpAgentsStatus(customAcpPath).find((a) => a.id === agentId);
    const availableModels = acpStatus?.models ?? [];
    const base = resolveAcpBotModelAndThinking(bot, acpStatus);

    let effectiveModelId: string;
    let effectiveModelName: string | undefined;
    const hasPinnedModel = Boolean(schedule.model);

    if (schedule.model) {
      if (schedule.model.provider !== expectedProvider) {
        return {
          ok: false,
          message: `定时任务指定的模型「${formatModelRef(schedule.model)}」与当前 Bot 绑定的外部 ACP 智能体「${agentId}」不匹配，本次未执行，请编辑该定时任务更换模型或恢复跟随 Bot 默认。`,
        };
      }
      if (availableModels.length > 0) {
        const match = matchAcpModel(availableModels, schedule.model.modelId, schedule.modelName);
        if (!match || !match.exact) {
          return {
            ok: false,
            message: `定时任务指定的 ACP 模型「${schedule.modelName ?? schedule.model.modelId}」在外部智能体「${agentId}」当前可用列表中不可用，本次未执行，请编辑该定时任务更换模型或恢复跟随 Bot 默认。`,
          };
        }
        effectiveModelId = match.id;
        effectiveModelName =
          availableModels.find((m) => m.id === match.id)?.name?.trim() || schedule.modelName;
      } else {
        effectiveModelId = schedule.model.modelId;
        effectiveModelName = schedule.modelName;
      }
    } else {
      effectiveModelId = base.model.modelId;
      effectiveModelName = pinnedAcpModelName(bot);
    }

    const effectiveModel: ModelRef = { provider: expectedProvider, modelId: effectiveModelId };
    const matchedId = effectiveModelId
      ? matchAcpModel(availableModels, effectiveModelId, effectiveModelName)?.id
      : undefined;
    const modelEntry = matchedId ? availableModels.find((m) => m.id === matchedId) : undefined;
    const modelHasNoThinking =
      modelEntry?.thinkingLevels !== undefined && modelEntry.thinkingLevels.length === 0;

    let effectiveThinking: ThinkingLevel | undefined;
    let sessionThinkingLevel: ThinkingLevel | undefined;
    let clearSessionThinkingLevel: boolean | undefined;
    let inheritBotThinking: boolean | undefined;

    if (modelHasNoThinking) {
      effectiveThinking = undefined;
      clearSessionThinkingLevel = true;
    } else if (schedule.thinkingLevel !== undefined) {
      const checked = checkAcpThinkingForTarget({
        agentId,
        targetModelId: effectiveModelId,
        targetModelName: effectiveModelName,
        availableModels,
        agentThinkingLevels: acpStatus?.thinkingLevels ?? [],
        candidate: schedule.thinkingLevel,
        explicit: false,
      });
      if (checked.ok && checked.thinkingLevel !== undefined) {
        effectiveThinking = checked.thinkingLevel;
        sessionThinkingLevel = checked.thinkingLevel;
      } else {
        inheritBotThinking = true;
      }
    } else {
      inheritBotThinking = true;
      const baseThinking = toThinkingLevel(base.thinkingLevel);
      if (baseThinking) {
        const checked = checkAcpThinkingForTarget({
          agentId,
          targetModelId: effectiveModelId,
          targetModelName: effectiveModelName,
          availableModels,
          agentThinkingLevels: acpStatus?.thinkingLevels ?? [],
          candidate: baseThinking,
          explicit: false,
        });
        if (checked.ok) effectiveThinking = checked.thinkingLevel;
      }
    }

    return {
      ok: true,
      model: effectiveModel,
      ...(effectiveModelName ? { modelName: effectiveModelName } : {}),
      ...(effectiveThinking !== undefined ? { thinkingLevel: effectiveThinking } : {}),
      ...(hasPinnedModel
        ? {
            sessionModel: effectiveModel,
            ...(effectiveModelName ? { sessionModelName: effectiveModelName } : {}),
          }
        : { clearSessionModel: true }),
      ...(sessionThinkingLevel !== undefined ? { sessionThinkingLevel } : {}),
      ...(clearSessionThinkingLevel ? { clearSessionThinkingLevel: true } : {}),
      ...(inheritBotThinking ? { inheritBotThinking: true } : {}),
    };
  }

  const supported = models
    ? (ref: ModelRef | string | undefined) => models.supportedThinkingLevels(ref)
    : () => [...THINKING_LEVELS];
  const clamp = models
    ? (ref: ModelRef | string | undefined, level: ThinkingLevel) => models.clampThinkingLevel(ref, level)
    : (_ref: ModelRef | string | undefined, level: ThinkingLevel) => level;

  if (schedule.model) {
    if (schedule.model.provider.toLowerCase().startsWith('acp:')) {
      return {
        ok: false,
        message: `定时任务指定的外部 ACP 模型「${formatModelRef(schedule.model)}」与当前原生模型 Bot 不匹配，本次未执行，请编辑该定时任务更换模型或恢复跟随 Bot 默认。`,
      };
    }
    if (models) {
      const available = models
        .list()
        .some((m) => m.provider === schedule.model!.provider && m.id === schedule.model!.modelId);
      if (!available) {
        return {
          ok: false,
          message: `定时任务指定的模型「${schedule.model.provider}/${schedule.model.modelId}」当前不可用（已从可用模型目录移除或凭据失效），本次未执行，请编辑该定时任务更换模型或恢复跟随 Bot 默认。`,
        };
      }
    }
    const thinkingLevel = effectiveThinkingLevel(bot, schedule.model, supported, clamp, schedule.thinkingLevel);
    return {
      ok: true,
      model: schedule.model,
      thinkingLevel,
      sessionModel: schedule.model,
      ...(schedule.thinkingLevel !== undefined
        ? { sessionThinkingLevel: thinkingLevel }
        : { inheritBotThinking: true }),
    };
  }

  const effectiveModel = bot.model ?? models?.defaultModelRef();
  const thinkingLevel = effectiveThinkingLevel(bot, effectiveModel, supported, clamp, schedule.thinkingLevel);
  return {
    ok: true,
    ...(effectiveModel ? { model: effectiveModel } : {}),
    thinkingLevel,
    clearSessionModel: true,
    ...(schedule.thinkingLevel !== undefined
      ? { sessionThinkingLevel: thinkingLevel }
      : { inheritBotThinking: true }),
  };
}
