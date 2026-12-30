import React, { useId } from 'react';
import { AlertTriangle, ChevronDown } from 'lucide-react';
import { matchAcpModel, pinnedAcpModelName } from '../../../../src/contracts/acp-model-identity.js';
import { resolveThinkingValue } from '../../../../src/contracts/acp.js';
import type { AcpAgentStatus, AcpOptionChoiceView, BotConfig, ModelInfo, ThinkingLevel } from '../../types';
import { SettingsModelPicker } from '../../components/SettingsModelPicker';
import { useSlice } from '../../store/useStore';
import { parseGlobalDefault } from '../../lib/modelSelectorState';
import {
  THINKING_ORDER,
  clampToModel,
  formatThinkingLabel,
  getThinkingLabel,
  middleLevel,
  thinkingLevelsOf,
} from '../../lib/modelThinking';
import { useI18n } from '../../lib/i18n';

export interface ScheduleModelSummaryTarget {
  model?: { provider: string; modelId: string };
  modelName?: string;
  thinkingLevel?: ThinkingLevel;
}

/** 详情弹窗 / 概览卡片共用的模型与思考等级展示文案。 */
export function formatScheduleModelSummary(
  target: ScheduleModelSummaryTarget,
  t: ReturnType<typeof useI18n>['t'],
): string {
  const modelLabel = target.model
    ? target.modelName?.trim() || `${target.model.provider}/${target.model.modelId}`
    : '';
  const thinkingLabel = target.thinkingLevel ? formatThinkingLabel(target.thinkingLevel) : '';
  if (modelLabel && thinkingLabel) {
    return t('ws.sched.modelWithThinking', { model: modelLabel, level: thinkingLabel });
  }
  if (modelLabel) return modelLabel;
  if (thinkingLabel) {
    return t('ws.sched.modelFollowBotThinking', { level: thinkingLabel });
  }
  return t('ws.sched.modelFollowBot');
}

export type ScheduleEffectiveModelSource = 'schedule' | 'bot' | 'global' | 'none';

export interface ResolveScheduleEffectiveModelParams {
  schedule: ScheduleModelSummaryTarget;
  bot?: BotConfig | null;
  availableModels?: readonly ModelInfo[];
  acpAgents?: readonly AcpAgentStatus[];
  globalDefaultModel?: string | null;
}

export interface ResolvedScheduleModel {
  model?: { provider: string; modelId: string };
  /** 优先目录 name（ACP 优先 modelName / acpModelPin / 目录 name），否则 provider/modelId（ACP 回退 id）。 */
  modelDisplay: string;
  /** 完整引用文本（供 title tooltip 或详情次行展示）。 */
  modelRefText: string;
  /** 生效思考等级；未知（目录缺失且无显式配置）或模型不支持思考时为 undefined。 */
  thinkingLevel?: ThinkingLevel;
  modelSource: ScheduleEffectiveModelSource;
  thinkingSource: 'schedule' | 'bot' | 'auto' | 'none';
  /** 任务覆写是否真的生效：被模型能力丢弃的思考覆写不算。 */
  hasOverride: boolean;
  isAcp: boolean;
  thinkingUnsupported: boolean;
}

const VALID_THINKING_SET = new Set<string>(THINKING_ORDER);

function toValidThinkingLevel(raw: string | undefined): ThinkingLevel | undefined {
  const normalized = (raw ?? '').trim().toLowerCase();
  return VALID_THINKING_SET.has(normalized) ? (normalized as ThinkingLevel) : undefined;
}

/**
 * 与后端 `ModelManager.defaultModelRef` 同序：完整 `provider/id` → 裸 id。目录已加载却找不到时后端会改用
 * 环境变量或自动挑选，前端算不出结果，返回 `undefined` 走占位；仅订阅类引用后端会原样保留。
 */
function resolveGlobalDefaultRef(
  value: string | null | undefined,
  models: readonly ModelInfo[],
): { provider: string; modelId: string } | undefined {
  const configured = (value ?? '').trim();
  if (!configured) return undefined;
  const hit =
    models.find((m) => `${m.provider}/${m.id}` === configured) ?? models.find((m) => m.id === configured);
  if (hit) return { provider: hit.provider, modelId: hit.id };
  const keepsRawRef = models.length === 0 || /^(?:chatgpt-subscription|openai-codex)\//.test(configured);
  return keepsRawRef ? parseGlobalDefault(configured) : undefined;
}

/**
 * 与后端 `src/runtime/routine-model.ts` / `effectiveThinkingLevel` 对齐的生效模型与思考等级推导。
 * - 原生 Bot：模型 = 任务覆写 → Bot `model` → 全局 `model.default`；思考 = 任务覆写 → Bot → 目录支持档位中间档并 clamp。
 *   目录拿不到且无显式思考等级时返回 `thinkingLevel: undefined`，避免捏造档位。
 * - ACP Bot：模型 = 任务覆写 → Bot `acpModel`（优先 `modelName`/`acpModelPin`/目录 `name`，回退 id）；
 *   思考按 `resolveThinkingValue` 对齐并回退 Bot `acpThinkingLevel`。
 */
export function resolveScheduleEffectiveModel(
  params: ResolveScheduleEffectiveModelParams,
): ResolvedScheduleModel {
  const { schedule, bot = null, availableModels = [], acpAgents = [], globalDefaultModel } = params;
  const acpAgentId = bot?.acpAgentId?.trim() || '';

  if (acpAgentId) {
    const expectedProvider = `acp:${acpAgentId}`;
    const acpStatus = acpAgents.find((a) => a.id === acpAgentId);
    const acpModels = acpStatus?.models ?? [];
    const agentThinkingLevels = acpStatus?.thinkingLevels ?? [];

    let model: { provider: string; modelId: string } | undefined;
    let modelDisplay = '';
    let modelRefText = '';
    let modelSource: ScheduleEffectiveModelSource = 'none';
    let matchedEntry: AcpOptionChoiceView | undefined;

    if (schedule.model) {
      model = schedule.model;
      modelSource = 'schedule';
      if (schedule.model.provider === expectedProvider) {
        const match = matchAcpModel(acpModels, schedule.model.modelId, schedule.modelName);
        matchedEntry = match ? acpModels.find((m) => m.id === match.id) : undefined;
        const effectiveId = matchedEntry?.id ?? schedule.model.modelId;
        modelDisplay = schedule.modelName?.trim() || matchedEntry?.name?.trim() || schedule.model.modelId;
        modelRefText = `${schedule.model.provider}/${effectiveId}`;
      } else {
        modelDisplay = schedule.modelName?.trim() || `${schedule.model.provider}/${schedule.model.modelId}`;
        modelRefText = `${schedule.model.provider}/${schedule.model.modelId}`;
      }
    } else {
      const botModelId = bot?.acpModel?.trim() || '';
      const statusModelId = acpStatus?.defaultModel?.trim() || acpStatus?.initialModel?.trim() || '';
      const effectiveId = botModelId || statusModelId;
      const botPinnedName = botModelId && bot ? pinnedAcpModelName(bot) : undefined;
      if (effectiveId) {
        const match = matchAcpModel(acpModels, effectiveId, botPinnedName);
        matchedEntry = match ? acpModels.find((m) => m.id === match.id) : undefined;
        const resolvedId = matchedEntry?.id ?? effectiveId;
        model = { provider: expectedProvider, modelId: resolvedId };
        modelSource = 'bot';
        modelDisplay = botPinnedName || matchedEntry?.name?.trim() || effectiveId;
        modelRefText = `${expectedProvider}/${resolvedId}`;
      }
    }

    const modelHasNoThinking =
      matchedEntry?.thinkingLevels !== undefined && matchedEntry.thinkingLevels.length === 0;
    const supportedThinking =
      matchedEntry?.thinkingLevels !== undefined ? matchedEntry.thinkingLevels : agentThinkingLevels;
    const alignAcpThinking = (candidate: string | undefined): ThinkingLevel | undefined => {
      if (!candidate) return undefined;
      if (supportedThinking.length > 0) {
        return toValidThinkingLevel(resolveThinkingValue(candidate, supportedThinking));
      }
      return toValidThinkingLevel(candidate);
    };

    let thinkingLevel: ThinkingLevel | undefined;
    let thinkingSource: ResolvedScheduleModel['thinkingSource'] = 'none';
    if (!modelHasNoThinking) {
      const baseThinkingRaw = bot?.acpThinkingLevel?.trim() || acpStatus?.defaultThinkingLevel?.trim() || '';
      if (schedule.thinkingLevel) {
        const alignedOverride = alignAcpThinking(schedule.thinkingLevel);
        if (alignedOverride) {
          thinkingLevel = alignedOverride;
          thinkingSource = 'schedule';
        } else {
          const baseAligned = alignAcpThinking(baseThinkingRaw);
          thinkingLevel = baseAligned;
          thinkingSource = baseAligned ? 'bot' : 'none';
        }
      } else {
        const baseAligned = alignAcpThinking(baseThinkingRaw);
        thinkingLevel = baseAligned;
        thinkingSource = baseAligned ? 'bot' : 'none';
      }
    }

    return {
      model,
      modelDisplay,
      modelRefText,
      thinkingLevel,
      modelSource,
      thinkingSource,
      hasOverride: modelSource === 'schedule' || thinkingSource === 'schedule',
      isAcp: true,
      thinkingUnsupported: modelHasNoThinking,
    };
  }

  let model: { provider: string; modelId: string } | undefined;
  let modelSource: ScheduleEffectiveModelSource = 'none';
  if (schedule.model) {
    model = schedule.model;
    modelSource = 'schedule';
  } else if (bot?.model) {
    model = bot.model;
    modelSource = 'bot';
  } else {
    const globalRef = resolveGlobalDefaultRef(globalDefaultModel, availableModels);
    if (globalRef) {
      model = globalRef;
      modelSource = 'global';
    }
  }

  const modelObj = model
    ? availableModels.find((m) => m.provider === model.provider && m.id === model.modelId)
    : undefined;
  const modelRefText = model ? `${model.provider}/${model.modelId}` : '';
  const modelDisplay = model
    ? (schedule.model && schedule.modelName?.trim()) || modelObj?.name?.trim() || modelRefText
    : '';

  const requested = schedule.thinkingLevel ?? bot?.thinkingLevel;
  const requestedSource: ResolvedScheduleModel['thinkingSource'] = schedule.thinkingLevel
    ? 'schedule'
    : bot?.thinkingLevel
      ? 'bot'
      : 'auto';

  let thinkingLevel: ThinkingLevel | undefined;
  let thinkingSource: ResolvedScheduleModel['thinkingSource'] = 'none';
  let thinkingUnsupported = false;
  if (modelObj) {
    if (modelObj.thinkingLevels.length === 0) {
      thinkingUnsupported = true;
    } else {
      thinkingLevel = clampToModel(requested ?? middleLevel(modelObj.thinkingLevels), modelObj.thinkingLevels);
      thinkingSource = requestedSource;
    }
  } else if (requested) {
    thinkingLevel = requested;
    thinkingSource = requestedSource;
  }

  return {
    model,
    modelDisplay,
    modelRefText,
    thinkingLevel,
    modelSource,
    thinkingSource,
    hasOverride: modelSource === 'schedule' || thinkingSource === 'schedule',
    isAcp: false,
    thinkingUnsupported,
  };
}

/** 卡片与详情弹窗共用的生效模型展示文本、来源标签与 tooltip。 */
export function formatResolvedScheduleModel(
  resolved: ResolvedScheduleModel,
  t: ReturnType<typeof useI18n>['t'],
): {
  summary: string;
  compact: string;
  baseModelLabel: string;
  thinkingLabel: string;
  sourceTag: string | null;
  sourceDetail: string;
  tooltip: string;
} {
  const placeholder = resolved.isAcp ? t('ws.sched.modelFollowBot') : t('ws.schedSec.modelFollowGlobal');
  const baseModelLabel = resolved.modelDisplay || placeholder;
  const thinkingLabel = resolved.thinkingLevel
    ? formatThinkingLabel(resolved.thinkingLevel)
    : !resolved.thinkingUnsupported && resolved.modelDisplay
      ? t('common.auto')
      : '';

  const compact = thinkingLabel ? `${baseModelLabel} · ${thinkingLabel}` : baseModelLabel;
  const summary = thinkingLabel
    ? t('ws.sched.modelWithThinking', { model: baseModelLabel, level: thinkingLabel })
    : baseModelLabel;

  let sourceTag: string | null = null;
  let sourceDetail: string;
  if (resolved.hasOverride) {
    sourceTag = t('ws.schedSec.modelTagPinned');
    if (resolved.modelSource === 'schedule' && resolved.thinkingSource === 'schedule') {
      sourceDetail = t('ws.schedSec.modelTagPinned');
    } else if (resolved.modelSource === 'schedule') {
      sourceDetail = t('ws.schedSec.modelTitlePinnedModel');
    } else if (resolved.modelSource === 'global' || (resolved.modelSource === 'none' && !resolved.isAcp)) {
      sourceDetail = t('ws.schedSec.modelTitlePinnedThinkingGlobal');
    } else {
      sourceDetail = t('ws.schedSec.modelTitlePinnedThinkingBot');
    }
  } else if (resolved.modelSource === 'bot') {
    sourceTag = t('ws.schedSec.modelTagFollowBot');
    sourceDetail = t('ws.sched.modelFollowBot');
  } else if (resolved.modelSource === 'global') {
    sourceTag = t('ws.schedSec.modelTagFollowGlobal');
    sourceDetail = t('ws.schedSec.modelFollowGlobal');
  } else {
    sourceDetail = placeholder;
  }

  const tooltipParts = [summary];
  if (resolved.modelRefText && resolved.modelRefText !== resolved.modelDisplay) {
    tooltipParts.push(resolved.modelRefText);
  }
  if (sourceTag !== null) {
    tooltipParts.push(sourceDetail);
  }

  return {
    summary,
    compact,
    baseModelLabel,
    thinkingLabel,
    sourceTag,
    sourceDetail,
    tooltip: tooltipParts.join(' · '),
  };
}

/** 过滤并归一化 ACP 思考选项为后端接受的小写 ThinkingLevel，按 id 去重。 */
export function normalizeAcpThinkingOptions(
  options: readonly AcpOptionChoiceView[],
): { id: ThinkingLevel; label: string }[] {
  const seen = new Set<ThinkingLevel>();
  const out: { id: ThinkingLevel; label: string }[] = [];
  for (const opt of options) {
    const normalized = opt.id.trim().toLowerCase();
    if (!VALID_THINKING_SET.has(normalized)) continue;
    const id = normalized as ThinkingLevel;
    if (seen.has(id)) continue;
    seen.add(id);
    const label = opt.name && opt.name.trim() ? opt.name.trim() : opt.id;
    out.push({ id, label });
  }
  return out;
}

function isUnsupportedNativeThinking(modelInfo: ModelInfo | undefined): boolean {
  if (!modelInfo) return false;
  const levels = thinkingLevelsOf(modelInfo);
  return levels.length <= 1 && (levels.length === 0 || levels[0] === 'off');
}

/** 原生模型切换（含切回「跟随 Bot 默认」）时对齐或清空不兼容的思考等级。 */
export function reconcileNativeThinkingOnModelChange(
  nextRef: string,
  currentThinking: ThinkingLevel | '',
  botModelInfo: ModelInfo | undefined,
  availableModels: readonly ModelInfo[],
): ThinkingLevel | '' {
  if (!currentThinking) return '';
  const targetInfo = nextRef
    ? availableModels.find((m) => `${m.provider}/${m.id}` === nextRef)
    : botModelInfo;
  if (isUnsupportedNativeThinking(targetInfo)) return '';
  const nextLevels = thinkingLevelsOf(targetInfo);
  if (nextLevels.length > 0 && !nextLevels.includes(currentThinking)) {
    return clampToModel(currentThinking, nextLevels);
  }
  return currentThinking;
}

function acpThinkingOptionsOf(
  targetModelId: string,
  targetModelName: string | undefined,
  models: readonly AcpOptionChoiceView[],
  agentThinkingLevels: readonly AcpOptionChoiceView[],
): { levels: { id: ThinkingLevel; label: string }[]; knownEmpty: boolean } {
  const matched = targetModelId ? matchAcpModel(models, targetModelId, targetModelName) : undefined;
  const entry = matched ? models.find((m) => m.id === matched.id) : undefined;
  if (entry?.thinkingLevels !== undefined) {
    if (entry.thinkingLevels.length === 0) return { levels: [], knownEmpty: true };
    const normalized = normalizeAcpThinkingOptions(entry.thinkingLevels);
    return { levels: normalized, knownEmpty: normalized.length === 0 };
  }
  return { levels: normalizeAcpThinkingOptions(agentThinkingLevels), knownEmpty: false };
}

/** ACP 模型切换（含切回「跟随 Bot 默认」）时清空不再兼容的思考等级。 */
export function reconcileAcpThinkingOnModelChange(
  nextId: string,
  nextName: string,
  currentThinking: ThinkingLevel | '',
  botBaseModelId: string,
  botPinnedName: string | undefined,
  acpModels: readonly AcpOptionChoiceView[],
  agentThinkingLevels: readonly AcpOptionChoiceView[],
): ThinkingLevel | '' {
  if (!currentThinking) return '';
  const targetId = nextId || botBaseModelId;
  const targetName = nextId ? (nextName || undefined) : botPinnedName;
  const nextMeta = acpThinkingOptionsOf(targetId, targetName, acpModels, agentThinkingLevels);
  if (nextMeta.knownEmpty) return '';
  if (nextMeta.levels.length > 0 && !nextMeta.levels.some((opt) => opt.id === currentThinking)) {
    return '';
  }
  return currentThinking;
}

export interface ScheduleModelFieldProps {
  bot: BotConfig | null;
  /** 原生为 `provider/modelId`；ACP 为 `modelId`（若与当前智能体 provider 不匹配则保留完整 `provider/modelId`）；空串表示跟随 Bot 默认。 */
  modelValue: string;
  /** ACP 选定时的显示名；原生为空串。 */
  modelName: string;
  /** 空串表示跟随 Bot 默认。 */
  thinkingValue: ThinkingLevel | '';
  /** 当前编辑的 modelValue 与 Bot 绑定的 ACP 智能体 provider 不匹配（如切引擎/换绑智能体）。 */
  providerMismatch?: boolean;
  onModelChange: (nextValue: string, nextName: string) => void;
  onThinkingChange: (next: ThinkingLevel | '') => void;
  /** 可选覆盖（供 SSR 单测无 store 时注入）。 */
  availableModels?: readonly ModelInfo[];
  acpAgents?: readonly AcpAgentStatus[];
  disabled?: boolean;
}

const SELECT_CLASS =
  'w-full min-h-9 appearance-none rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 pr-8 text-xs text-[var(--text-primary)] outline-none hover:border-[var(--border-strong)] focus-visible:border-[var(--border-strong)] focus-visible:ring-2 focus-visible:ring-[var(--border-subtle)] cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed transition-colors';

export const ScheduleModelField: React.FC<ScheduleModelFieldProps> = ({
  bot,
  modelValue,
  modelName,
  thinkingValue,
  providerMismatch = false,
  onModelChange,
  onThinkingChange,
  availableModels: modelsProp,
  acpAgents: acpAgentsProp,
  disabled = false,
}) => {
  const { t } = useI18n();
  const baseId = useId();
  const storeModels = useSlice((state) => state.session.models);
  const storeAcpAgents = useSlice((state) => state.session.acpAgents);
  const availableModels = modelsProp ?? storeModels;
  const acpAgents = acpAgentsProp ?? storeAcpAgents;

  if (!bot) return null;

  const hasOverride = Boolean(modelValue || thinkingValue);
  const acpAgentId = bot.acpAgentId?.trim() || '';
  const modelInputId = `${baseId}-model`;
  const thinkingInputId = `${baseId}-thinking`;
  const hintId = `${baseId}-hint`;
  const warningId = `${baseId}-warning`;

  const handleReset = () => {
    onModelChange('', '');
    onThinkingChange('');
  };

  if (acpAgentId) {
    const linkedAcp = acpAgents.find((a) => a.id === acpAgentId);
    const acpModels = linkedAcp?.models ?? [];
    const agentThinkingLevels = linkedAcp?.thinkingLevels ?? [];
    const botPinnedName = pinnedAcpModelName(bot);
    const botBaseModelId = bot.acpModel?.trim() || linkedAcp?.defaultModel?.trim() || linkedAcp?.initialModel?.trim() || '';
    const botBaseLabel =
      botPinnedName ||
      acpModels.find((m) => m.id === bot.acpModel?.trim())?.name ||
      bot.acpModel?.trim() ||
      t('common.auto');

    const matchedOverride =
      modelValue && !providerMismatch
        ? matchAcpModel(acpModels, modelValue, modelName || undefined)
        : undefined;
    const isUnavailable =
      providerMismatch ||
      (Boolean(modelValue) && acpModels.length > 0 && (!matchedOverride || !matchedOverride.exact));
    const unavailableDisplay = providerMismatch ? modelValue : modelName || modelValue;

    const effectiveModelId = modelValue && !providerMismatch ? (matchedOverride?.id ?? modelValue) : botBaseModelId;
    const effectiveModelName = modelValue && !providerMismatch ? (modelName || undefined) : botPinnedName;
    const { levels: thinkingOptions, knownEmpty } = acpThinkingOptionsOf(
      effectiveModelId,
      effectiveModelName,
      acpModels,
      agentThinkingLevels,
    );

    const botThinkingLabel = bot.acpThinkingLevel?.trim() || t('common.auto');
    const selectedSelectValue = modelValue
      ? !providerMismatch && matchedOverride?.exact
        ? matchedOverride.id
        : modelValue
      : '';

    const handleAcpModelSelect = (nextId: string) => {
      const picked = nextId ? acpModels.find((m) => m.id === nextId) : undefined;
      const nextName = picked?.name?.trim() || '';
      onModelChange(nextId, nextName);
      const nextThinking = reconcileAcpThinkingOnModelChange(
        nextId,
        nextName,
        thinkingValue,
        botBaseModelId,
        botPinnedName,
        acpModels,
        agentThinkingLevels,
      );
      if (nextThinking !== thinkingValue) onThinkingChange(nextThinking);
    };

    const describedBy = isUnavailable ? `${warningId} ${hintId}` : hintId;

    return (
      <fieldset className="space-y-2.5 rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
        <legend className="sr-only">{t('ws.schedForm.modelLegend')}</legend>
        <div className="flex items-center justify-between gap-2">
          <span aria-hidden="true" className="text-xs font-medium text-[var(--text-secondary)]">
            {t('ws.schedForm.modelLegend')}
          </span>
          {hasOverride && (
            <button
              type="button"
              disabled={disabled}
              onClick={handleReset}
              className="text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:underline cursor-pointer disabled:opacity-50"
            >
              {t('ws.schedForm.modelResetBtn')}
            </button>
          )}
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
          <div>
            <label htmlFor={modelInputId} className="block text-[11px] font-medium text-[var(--text-secondary)] mb-1">
              {t('ws.schedForm.modelLabel')}
            </label>
            <div className="relative">
              <select
                id={modelInputId}
                name="model"
                value={selectedSelectValue}
                disabled={disabled}
                aria-invalid={isUnavailable ? 'true' : undefined}
                aria-describedby={describedBy}
                onChange={(e) => handleAcpModelSelect(e.target.value)}
                className={SELECT_CLASS}
              >
                <option value="">{t('ws.schedForm.followBotWith', { value: botBaseLabel })}</option>
                {modelValue && isUnavailable && (
                  <option value={modelValue}>
                    {t('ws.schedForm.modelUnavailableOpt', { model: unavailableDisplay })}
                  </option>
                )}
                {modelValue && !providerMismatch && !matchedOverride && acpModels.length === 0 && (
                  <option value={modelValue}>{unavailableDisplay}</option>
                )}
                {acpModels.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name && m.name !== m.id ? `${m.name} (${m.id})` : m.id}
                  </option>
                ))}
              </select>
              <ChevronDown aria-hidden="true" className="w-3.5 h-3.5 text-[var(--text-muted)] absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            </div>
          </div>

          <div>
            <label htmlFor={thinkingInputId} className="block text-[11px] font-medium text-[var(--text-secondary)] mb-1">
              {t('ws.schedForm.thinkingLabel')}
            </label>
            <div className="relative">
              <select
                id={thinkingInputId}
                name="thinkingLevel"
                value={knownEmpty ? '' : thinkingValue}
                disabled={disabled || knownEmpty}
                aria-describedby={hintId}
                onChange={(e) => onThinkingChange(e.target.value as ThinkingLevel | '')}
                className={SELECT_CLASS}
              >
                <option value="">
                  {knownEmpty
                    ? t('ws.schedForm.thinkingUnsupported')
                    : t('ws.schedForm.followBotWith', { value: botThinkingLabel })}
                </option>
                {!knownEmpty &&
                  thinkingOptions.map((opt) => (
                    <option key={opt.id} value={opt.id}>
                      {opt.label}
                    </option>
                  ))}
              </select>
              <ChevronDown aria-hidden="true" className="w-3.5 h-3.5 text-[var(--text-muted)] absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            </div>
          </div>
        </div>

        {acpModels.length === 0 && !modelValue && (
          <p className="text-[10.5px] text-[var(--text-muted)] leading-relaxed">{t('ws.schedForm.acpNoModels')}</p>
        )}

        {isUnavailable && (
          <div
            id={warningId}
            role="status"
            className="flex items-start gap-1.5 rounded-[var(--radius-md)] border border-amber-500/30 bg-amber-500/10 px-2.5 py-2 text-[11px] text-amber-800 dark:text-amber-300 leading-snug"
          >
            <AlertTriangle aria-hidden="true" className="w-3.5 h-3.5 shrink-0 mt-0.5" />
            <span>{t('ws.schedForm.modelUnavailable', { model: unavailableDisplay })}</span>
          </div>
        )}

        <p id={hintId} className="text-[10.5px] text-[var(--text-muted)] leading-relaxed">
          {t('ws.schedForm.modelHint')}
        </p>
      </fieldset>
    );
  }

  // Native Bot
  const botModelRef = bot.model ? `${bot.model.provider}/${bot.model.modelId}` : '';
  const botModelInfo = botModelRef
    ? availableModels.find((m) => `${m.provider}/${m.id}` === botModelRef)
    : undefined;
  const botModelLabel = botModelInfo
    ? `${botModelInfo.name || botModelInfo.id} · ${botModelInfo.provider}`
    : botModelRef || t('common.auto');

  const selectedModelInfo = modelValue
    ? availableModels.find((m) => `${m.provider}/${m.id}` === modelValue)
    : undefined;
  const isUnavailable = Boolean(modelValue) && !selectedModelInfo;
  const effectiveModelInfo = modelValue ? selectedModelInfo : botModelInfo;
  const supportedLevels = thinkingLevelsOf(effectiveModelInfo);
  const thinkingUnsupported = isUnsupportedNativeThinking(effectiveModelInfo);

  const botThinkingLabel = bot.thinkingLevel
    ? formatThinkingLabel(bot.thinkingLevel)
    : t('common.auto');

  const describedBy = isUnavailable ? `${warningId} ${hintId}` : hintId;

  const handleNativeModelChange = (nextRef: string) => {
    onModelChange(nextRef, '');
    const nextThinking = reconcileNativeThinkingOnModelChange(
      nextRef,
      thinkingValue,
      botModelInfo,
      availableModels,
    );
    if (nextThinking !== thinkingValue) onThinkingChange(nextThinking);
  };

  return (
    <fieldset className="space-y-2.5 rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
      <legend className="sr-only">{t('ws.schedForm.modelLegend')}</legend>
      <div className="flex items-center justify-between gap-2">
        <span aria-hidden="true" className="text-xs font-medium text-[var(--text-secondary)]">
          {t('ws.schedForm.modelLegend')}
        </span>
        {hasOverride && (
          <button
            type="button"
            disabled={disabled}
            onClick={handleReset}
            className="text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:underline cursor-pointer disabled:opacity-50"
          >
            {t('ws.schedForm.modelResetBtn')}
          </button>
        )}
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
        <div>
          <label htmlFor={modelInputId} className="block text-[11px] font-medium text-[var(--text-secondary)] mb-1">
            {t('ws.schedForm.modelLabel')}
          </label>
          <SettingsModelPicker
            id={modelInputId}
            label={t('ws.schedForm.modelLabel')}
            value={modelValue}
            models={[...availableModels]}
            disabled={disabled}
            autoLabel={t('ws.schedForm.followBotWith', { value: botModelLabel })}
            autoHint={t('ws.schedForm.followBotAutoHint')}
            ariaInvalid={isUnavailable}
            ariaDescribedBy={describedBy}
            onChange={handleNativeModelChange}
          />
        </div>

        <div>
          <label htmlFor={thinkingInputId} className="block text-[11px] font-medium text-[var(--text-secondary)] mb-1">
            {t('ws.schedForm.thinkingLabel')}
          </label>
          <div className="relative">
            <select
              id={thinkingInputId}
              name="thinkingLevel"
              value={thinkingUnsupported ? '' : thinkingValue}
              disabled={disabled || thinkingUnsupported}
              aria-describedby={hintId}
              onChange={(e) => onThinkingChange(e.target.value as ThinkingLevel | '')}
              className={SELECT_CLASS}
            >
              <option value="">
                {thinkingUnsupported
                  ? t('ws.schedForm.thinkingUnsupported')
                  : t('ws.schedForm.followBotWith', { value: botThinkingLabel })}
              </option>
              {!thinkingUnsupported &&
                supportedLevels.map((lvl) => (
                  <option key={lvl} value={lvl}>
                    {getThinkingLabel(lvl)}
                  </option>
                ))}
            </select>
            <ChevronDown aria-hidden="true" className="w-3.5 h-3.5 text-[var(--text-muted)] absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          </div>
        </div>
      </div>

      {isUnavailable && (
        <div
          id={warningId}
          role="status"
          className="flex items-start gap-1.5 rounded-[var(--radius-md)] border border-amber-500/30 bg-amber-500/10 px-2.5 py-2 text-[11px] text-amber-800 dark:text-amber-300 leading-snug"
        >
          <AlertTriangle aria-hidden="true" className="w-3.5 h-3.5 shrink-0 mt-0.5" />
          <span>{t('ws.schedForm.modelUnavailable', { model: modelValue })}</span>
        </div>
      )}

      <p id={hintId} className="text-[10.5px] text-[var(--text-muted)] leading-relaxed">
        {t('ws.schedForm.modelHint')}
      </p>
    </fieldset>
  );
};
