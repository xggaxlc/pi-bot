import React from 'react';
import { ChevronDown } from 'lucide-react';
import { getFallbackModelHints } from '../lib/fallbackModel';
import { groupModelOptions } from '../lib/modelGroups';
import { disambiguateModelItems, modelKey, modelLabel, modelTag } from '../lib/modelIdentity';
import { useI18n } from '../lib/i18n';
import type { ModelInfo } from '../types';

interface FallbackModelFieldProps {
  value: string;
  /** 模型目录（来自全局 `session.models`）；未传或为空时保留当前值并给出温和提示。 */
  models?: readonly ModelInfo[];
  /** 校验失败的提示；空表示这一格没问题。 */
  error?: string;
  onChange: (value: string) => void;
}

const EMPTY_MODELS: readonly ModelInfo[] = [];

function formatOptionLabel(item: {
  label: string;
  meta?: string;
  model: Pick<ModelInfo, 'provider'>;
}): string {
  return item.meta
    ? `${item.label} · ${item.meta} · ${item.model.provider}`
    : `${item.label} · ${item.model.provider}`;
}

/**
 * 「备用模型」下拉选择 + 三句说明（R-14 段 3 / G-8）。只做展示：
 * 校验与提交在 `lib/fallbackModel.ts`，弹窗负责传入当前值与模型目录、把错误传回来。
 *
 * 单独成文件是为了让根测试能直接渲染**错误态 / 未知值 / 空目录态**（`renderUi` 不跑 effect、不点按钮，
 * 弹窗里那份状态在服务端渲染时永远是初始值）。
 */
export const FallbackModelField: React.FC<FallbackModelFieldProps> = ({
  value,
  models = EMPTY_MODELS,
  error,
  onChange,
}) => {
  const { t } = useI18n();
  const trimmedValue = value.trim();
  const hasValue = trimmedValue.length > 0;
  const catalogOptions = models.map((model) => ({ ...model, name: model.name || model.id }));
  const catalogRefs = new Set(catalogOptions.map((model) => `${model.provider}/${model.id}`));
  const isUnknown = hasValue && !catalogRefs.has(trimmedValue);
  const groups = groupModelOptions(catalogOptions, '');

  return (
    <div>
      <label htmlFor="edit-bot-fallback-model" className="block font-medium text-[var(--text-primary)] mb-1">
        {t('dialogs.fallback.label')}
      </label>
      <div className="relative">
        <select
          id="edit-bot-fallback-model"
          name="fallbackModel"
          value={trimmedValue}
          onChange={(e) => onChange(e.target.value)}
          aria-invalid={error ? true : undefined}
          aria-describedby="edit-bot-fallback-model-hint"
          className="w-full min-w-0 max-w-full min-h-9 appearance-none px-3 py-1.5 pr-8 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)] outline-none focus-visible:border-[var(--border-strong)] focus-visible:ring-2 focus-visible:ring-[var(--border-subtle)] cursor-pointer hover:border-[var(--border-strong)] transition-colors"
        >
          <option value="">{t('dialogs.fallback.noneOption')}</option>
          {isUnknown && (
            <option value={trimmedValue} title={trimmedValue}>
              {t('dialogs.fallback.notInCatalogOption', { value: trimmedValue })}
            </option>
          )}
          {groups.map((group) => {
            const items = disambiguateModelItems(
              group.models.map((model) => ({
                key: modelKey(model),
                label: modelLabel(model),
                meta: modelTag(model),
                model,
              })),
              (item) => item.model.id,
            );
            return (
              <optgroup key={group.provider} label={group.label}>
                {items.map((item) => {
                  const ref = `${item.model.provider}/${item.model.id}`;
                  return (
                    <option key={item.key} value={ref} title={ref}>
                      {formatOptionLabel(item)}
                    </option>
                  );
                })}
              </optgroup>
            );
          })}
        </select>
        <ChevronDown
          aria-hidden="true"
          className="w-3.5 h-3.5 text-[var(--text-muted)] absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
        />
      </div>
      {models.length === 0 ? (
        <p role="status" className="mt-1 text-[11px] text-[var(--text-muted)] leading-relaxed">
          {t(hasValue ? 'dialogs.fallback.catalogEmptyKeepValue' : 'dialogs.fallback.catalogEmpty')}
        </p>
      ) : isUnknown ? (
        <p role="status" className="mt-1 text-[11px] text-amber-600 dark:text-amber-400 leading-relaxed">
          {t('dialogs.fallback.notInCatalogHint')}
        </p>
      ) : null}
      <ul id="edit-bot-fallback-model-hint" className="mt-1 space-y-0.5 text-[11px] text-[var(--text-muted)] leading-relaxed">
        {getFallbackModelHints().map((hint) => (
          <li key={hint}>{hint}</li>
        ))}
      </ul>
      {error && (
        <p role="alert" className="mt-1 text-[11px] text-rose-600 dark:text-rose-400 leading-relaxed">
          {error}
        </p>
      )}
    </div>
  );
};
