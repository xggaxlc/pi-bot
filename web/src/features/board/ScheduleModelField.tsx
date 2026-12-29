import React from 'react';
import { AlertTriangle, ChevronDown } from 'lucide-react';
import { matchAcpModel, pinnedAcpModelName } from '../../../../src/contracts/acp-model-identity.js';
import type { AcpAgentStatus, AcpOptionChoiceView, BotConfig, ModelInfo, ThinkingLevel } from '../../types';
import { SettingsModelPicker } from '../../components/SettingsModelPicker';
import { useSlice } from '../../store/useStore';
import { clampToModel, formatThinkingLabel, getThinkingLabel, thinkingLevelsOf } from '../../lib/modelThinking';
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

export interface ScheduleModelFieldProps {
  bot: BotConfig | null;
  /** 原生为 `provider/modelId`；ACP 为 `modelId`；空串表示跟随 Bot 默认。 */
  modelValue: string;
  /** ACP 选定时的显示名；原生为空串。 */
  modelName: string;
  /** 空串表示跟随 Bot 默认。 */
  thinkingValue: ThinkingLevel | '';
  onModelChange: (nextValue: string, nextName: string) => void;
  onThinkingChange: (next: ThinkingLevel | '') => void;
  /** 可选覆盖（供 SSR 单测无 store 时注入）。 */
  availableModels?: readonly ModelInfo[];
  acpAgents?: readonly AcpAgentStatus[];
  disabled?: boolean;
}

const SELECT_CLASS =
  'w-full min-h-9 appearance-none rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 pr-8 text-xs text-[var(--text-primary)] outline-none hover:border-[var(--border-strong)] focus-visible:border-[var(--border-strong)] focus-visible:ring-2 focus-visible:ring-[var(--border-subtle)] cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed transition-colors';

function acpThinkingOptionsOf(
  targetModelId: string,
  targetModelName: string | undefined,
  models: readonly AcpOptionChoiceView[],
  agentThinkingLevels: readonly AcpOptionChoiceView[],
): { levels: readonly AcpOptionChoiceView[]; knownEmpty: boolean } {
  const matched = targetModelId ? matchAcpModel(models, targetModelId, targetModelName) : undefined;
  const entry = matched ? models.find((m) => m.id === matched.id) : undefined;
  if (entry?.thinkingLevels !== undefined) {
    return { levels: entry.thinkingLevels, knownEmpty: entry.thinkingLevels.length === 0 };
  }
  return { levels: agentThinkingLevels, knownEmpty: false };
}

export const ScheduleModelField: React.FC<ScheduleModelFieldProps> = ({
  bot,
  modelValue,
  modelName,
  thinkingValue,
  onModelChange,
  onThinkingChange,
  availableModels: modelsProp,
  acpAgents: acpAgentsProp,
  disabled = false,
}) => {
  const { t } = useI18n();
  const storeModels = useSlice((state) => state.session.models);
  const storeAcpAgents = useSlice((state) => state.session.acpAgents);
  const availableModels = modelsProp ?? storeModels;
  const acpAgents = acpAgentsProp ?? storeAcpAgents;

  if (!bot) return null;

  const hasOverride = Boolean(modelValue || thinkingValue);
  const acpAgentId = bot.acpAgentId?.trim() || '';
  const hintId = 'sched-model-hint';
  const warningId = 'sched-model-warning';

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

    const matchedOverride = modelValue ? matchAcpModel(acpModels, modelValue, modelName || undefined) : undefined;
    const isUnavailable = Boolean(modelValue) && acpModels.length > 0 && (!matchedOverride || !matchedOverride.exact);
    const unavailableDisplay = modelName || modelValue;

    const effectiveModelId = modelValue ? (matchedOverride?.id ?? modelValue) : botBaseModelId;
    const effectiveModelName = modelValue ? (modelName || undefined) : botPinnedName;
    const { levels: thinkingOptions, knownEmpty } = acpThinkingOptionsOf(
      effectiveModelId,
      effectiveModelName,
      acpModels,
      agentThinkingLevels,
    );

    const botThinkingLabel = bot.acpThinkingLevel?.trim() || t('common.auto');
    const selectedSelectValue = modelValue ? (matchedOverride?.exact ? matchedOverride.id : modelValue) : '';

    const handleAcpModelSelect = (nextId: string) => {
      if (!nextId) {
        onModelChange('', '');
        const nextThinkingMeta = acpThinkingOptionsOf(botBaseModelId, botPinnedName, acpModels, agentThinkingLevels);
        if (nextThinkingMeta.knownEmpty && thinkingValue) {
          onThinkingChange('');
        }
        return;
      }
      const picked = acpModels.find((m) => m.id === nextId);
      const nextName = picked?.name?.trim() || '';
      onModelChange(nextId, nextName);
      const nextThinkingMeta = acpThinkingOptionsOf(nextId, nextName || undefined, acpModels, agentThinkingLevels);
      if (nextThinkingMeta.knownEmpty && thinkingValue) {
        onThinkingChange('');
      } else if (
        thinkingValue &&
        nextThinkingMeta.levels.length > 0 &&
        !nextThinkingMeta.levels.some((opt) => opt.id.toLowerCase() === thinkingValue.toLowerCase())
      ) {
        onThinkingChange('');
      }
    };

    const describedBy = isUnavailable ? `${warningId} ${hintId}` : hintId;

    return (
      <fieldset className="space-y-2.5 rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
        <div className="flex items-center justify-between gap-2">
          <legend className="text-xs font-medium text-[var(--text-secondary)]">
            {t('ws.schedForm.modelLegend')}
          </legend>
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
            <label htmlFor="sched-model-acp" className="block text-[11px] font-medium text-[var(--text-secondary)] mb-1">
              {t('ws.schedForm.modelLabel')}
            </label>
            <div className="relative">
              <select
                id="sched-model-acp"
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
                {modelValue && !matchedOverride && acpModels.length === 0 && (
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
            <label htmlFor="sched-thinking-acp" className="block text-[11px] font-medium text-[var(--text-secondary)] mb-1">
              {t('ws.schedForm.thinkingLabel')}
            </label>
            <div className="relative">
              <select
                id="sched-thinking-acp"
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
                      {opt.name && opt.name !== opt.id ? opt.name : opt.id}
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
  const thinkingUnsupported =
    effectiveModelInfo !== undefined &&
    supportedLevels.length <= 1 &&
    (supportedLevels.length === 0 || supportedLevels[0] === 'off');

  const botThinkingLabel = bot.thinkingLevel
    ? formatThinkingLabel(bot.thinkingLevel)
    : t('common.auto');

  const handleNativeModelChange = (nextRef: string) => {
    onModelChange(nextRef, '');
    if (!nextRef) return;
    const nextInfo = availableModels.find((m) => `${m.provider}/${m.id}` === nextRef);
    const nextLevels = thinkingLevelsOf(nextInfo);
    const nextUnsupported =
      nextInfo !== undefined &&
      nextLevels.length <= 1 &&
      (nextLevels.length === 0 || nextLevels[0] === 'off');
    if (nextUnsupported && thinkingValue) {
      onThinkingChange('');
    } else if (thinkingValue && nextLevels.length > 0 && !nextLevels.includes(thinkingValue)) {
      onThinkingChange(clampToModel(thinkingValue, nextLevels));
    }
  };

  return (
    <fieldset className="space-y-2.5 rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
      <div className="flex items-center justify-between gap-2">
        <legend className="text-xs font-medium text-[var(--text-secondary)]">
          {t('ws.schedForm.modelLegend')}
        </legend>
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
          <label htmlFor="sched-model-native" className="block text-[11px] font-medium text-[var(--text-secondary)] mb-1">
            {t('ws.schedForm.modelLabel')}
          </label>
          <SettingsModelPicker
            id="sched-model-native"
            label={t('ws.schedForm.modelLabel')}
            value={modelValue}
            models={[...availableModels]}
            disabled={disabled}
            autoLabel={t('ws.schedForm.followBotWith', { value: botModelLabel })}
            autoHint={t('ws.schedForm.followBotAutoHint')}
            onChange={handleNativeModelChange}
          />
        </div>

        <div>
          <label htmlFor="sched-thinking-native" className="block text-[11px] font-medium text-[var(--text-secondary)] mb-1">
            {t('ws.schedForm.thinkingLabel')}
          </label>
          <div className="relative">
            <select
              id="sched-thinking-native"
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
