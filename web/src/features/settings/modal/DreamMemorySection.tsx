import React from 'react';
import { ChevronDown } from 'lucide-react';
import type { ModelInfo, ModelRef, SettingSpec, SettingsPayload, ThinkingLevel } from '../../../types';
import { modelLabel } from '../../../lib/modelIdentity';
import { THINKING_LABELS, THINKING_ORDER, clampToModel } from '../../../lib/modelThinking';
import { SettingControl, displayValue } from '../SettingControl';

/** `memory.dreamModel` 存的就是 `<provider>/<modelId>`，和 `model.default` / `modelCompaction` 同一种写法。 */
const refKey = (ref?: { provider: string; modelId: string } | null): string =>
  ref ? `${ref.provider}/${ref.modelId}` : '';

interface DreamMemorySectionProps {
  /** 本组的设置项，来自服务端 schema；缺哪个就不渲染那一行。 */
  specs: SettingSpec[];
  drafts: Record<string, string | boolean>;
  sources?: SettingsPayload['sources'];
  models: ModelInfo[];
  /** 实际生效的全局默认模型（`GET /api/settings` 的 `defaultModel`）；`null` = 一个可用模型都没有。 */
  defaultModel?: ModelRef | null;
  disabled: boolean;
  onDraftChange: (key: string, next: string | boolean) => void;
}

const ROW = 'flex items-start justify-between gap-3 py-0.5';
const LABEL = 'text-xs font-medium text-[var(--text-primary)]';
const HINT = 'mt-0.5 text-[11px] text-[var(--text-muted)] leading-snug';
const SELECT =
  'h-8 w-52 appearance-none px-2.5 pr-8 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)] outline-none text-left transition-colors hover:border-[var(--border-strong)] focus:border-[var(--border-strong)] cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed';

/**
 * 「上下文」里的跨会话记忆整理（D238）：开关 / 周期 / 模型 / 思考级别放在一块。
 *
 * - 模型留空 = 跟随全局默认模型，但下拉第一项显示的是**真实生效**的模型名，不是空占位；
 * - 思考级别的可选项来自**当前选中模型的 `thinkingLevels`**（`src/contracts/bot.ts`：界面必须渲染这个列表，
 *   不能写死一个固定列表），所以换模型时选项要跟着变；
 * - 模型不支持思考（只报 `off`）时整行置灰，并写明「该模型不支持思考」。
 */
export const DreamMemorySection: React.FC<DreamMemorySectionProps> = ({
  specs,
  drafts,
  sources,
  models,
  defaultModel,
  disabled,
  onDraftChange,
}) => {
  const specOf = (key: string) => specs.find((spec) => spec.key === key);
  const enabledSpec = specOf('memory.dreamEnabled');
  const intervalSpec = specOf('memory.dreamIntervalHours');
  const modelSpec = specOf('memory.dreamModel');
  const thinkingSpec = specOf('memory.dreamThinking');

  const badge = (key: string) =>
    sources?.[key] === 'global' ? (
      <span className="rounded bg-[var(--accent-brand-soft)] px-1.5 py-0.5 text-[10px] text-[var(--accent-brand)] font-medium align-middle">
        已自定义
      </span>
    ) : null;

  const renderSetting = (spec: SettingSpec) => (
    <SettingControl
      key={spec.key}
      spec={spec}
      draft={drafts[spec.key] ?? displayValue(spec, spec.default)}
      overridden={sources?.[spec.key] === 'global'}
      disabled={disabled}
      onChange={(next) => onDraftChange(spec.key, next)}
    />
  );

  // 模型：草稿为空 = 跟随全局默认。真实生效的模型可能来自 `model.default`、环境变量或自动挑选，
  // 前端不去复算那套规则，直接读服务端给的 `defaultModel`。
  const modelDraft = String(drafts['memory.dreamModel'] ?? '');
  const defaultKey = refKey(defaultModel);
  const defaultModelInfo = models.find((model) => `${model.provider}/${model.id}` === defaultKey);
  const followLabel = defaultKey
    ? `跟随全局默认：${defaultModelInfo ? modelLabel(defaultModelInfo) : defaultKey}`
    : '跟随全局默认：尚未配置可用模型';
  const selectedKey = modelDraft || defaultKey;
  const selectedModel = models.find((model) => `${model.provider}/${model.id}` === selectedKey);

  // 目录里没有这个模型（手工改过配置 / 模型被删）：按「不知道它支持什么」处理，给全集，交给服务端钳制。
  const levels: ThinkingLevel[] = selectedModel ? selectedModel.thinkingLevels : THINKING_ORDER;
  const supportsThinking = levels.length > 1;
  const storedThinking = String(drafts['memory.dreamThinking'] ?? 'medium') as ThinkingLevel;
  // 存着的级别这个模型可能没有（换过模型）：显示钳制后的实际值，但不偷偷改存储值 —— 保存仍是用户点的那一下。
  const effectiveThinking = clampToModel(storedThinking, levels);
  const thinkingDegraded = supportsThinking && effectiveThinking !== storedThinking;

  return (
    <section className="rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-4 shadow-[var(--shadow-xs)] space-y-3.5">
      <div>
        <h3 className="text-xs font-semibold text-[var(--text-primary)]">跨会话记忆整理</h3>
        <p className="mt-0.5 text-[11px] text-[var(--text-muted)] leading-relaxed">
          定期回顾各 Bot 的每日记录与核心记忆，合并重复条目、归档过时信息。整理是实例级的后台动作，用下面这个模型与思考级别，不占各 Bot 自己的模型。
        </p>
      </div>

      {enabledSpec && renderSetting(enabledSpec)}
      {intervalSpec && renderSetting(intervalSpec)}

      {modelSpec && (
        <div className={ROW}>
          <div className="min-w-0 flex-1 pr-2">
            <div className="flex items-center gap-1.5 flex-wrap">
              <label htmlFor="setting-memory-dream-model" className={LABEL}>
                {modelSpec.label}
              </label>
              {badge(modelSpec.key)}
            </div>
            {modelSpec.hint && <p className={HINT}>{modelSpec.hint}</p>}
          </div>
          <div className="relative flex-shrink-0">
            <select
              id="setting-memory-dream-model"
              value={modelDraft}
              disabled={disabled}
              onChange={(e) => onDraftChange(modelSpec.key, e.target.value)}
              className={SELECT}
            >
              <option value="">{followLabel}</option>
              {models.map((model) => (
                <option key={`${model.provider}/${model.id}`} value={`${model.provider}/${model.id}`}>
                  {modelLabel(model)}
                </option>
              ))}
              {modelDraft && !selectedModel && <option value={modelDraft}>{modelDraft}（当前不可用）</option>}
            </select>
            <ChevronDown className="w-3.5 h-3.5 text-[var(--text-muted)] absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          </div>
        </div>
      )}

      {thinkingSpec && (
        <div className={`${ROW} ${supportsThinking ? '' : 'opacity-60'}`}>
          <div className="min-w-0 flex-1 pr-2">
            <div className="flex items-center gap-1.5 flex-wrap">
              <label htmlFor="setting-memory-dream-thinking" className={LABEL}>
                {thinkingSpec.label}
              </label>
              {badge(thinkingSpec.key)}
            </div>
            {thinkingSpec.hint && <p className={HINT}>{thinkingSpec.hint}</p>}
            {!supportsThinking && (
              <p className="mt-0.5 text-[11px] text-[var(--text-muted)] leading-snug">该模型不支持思考</p>
            )}
            {thinkingDegraded && (
              <p className="mt-0.5 text-[11px] text-[var(--text-muted)] leading-snug">
                当前保存的是 {THINKING_LABELS[storedThinking] ?? storedThinking}，该模型不支持，实际会使用{' '}
                {THINKING_LABELS[effectiveThinking] ?? effectiveThinking}。
              </p>
            )}
          </div>
          <div className="relative flex-shrink-0">
            <select
              id="setting-memory-dream-thinking"
              value={supportsThinking ? effectiveThinking : 'off'}
              disabled={disabled || !supportsThinking}
              onChange={(e) => onDraftChange(thinkingSpec.key, e.target.value)}
              className={SELECT}
            >
              {supportsThinking ? (
                levels.map((level) => (
                  <option key={level} value={level}>
                    {THINKING_LABELS[level] ?? level}
                  </option>
                ))
              ) : (
                <option value="off">该模型不支持思考</option>
              )}
            </select>
            <ChevronDown className="w-3.5 h-3.5 text-[var(--text-muted)] absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          </div>
        </div>
      )}
    </section>
  );
};
