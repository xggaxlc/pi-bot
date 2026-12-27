import React, { useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { modelVisibilityKey, parseVisibleModels, VISIBLE_MODELS_SETTING } from '../../../../../src/contracts/model-visibility.js';
import { setGlobalSettingsValues } from '../../../app/appStore';
import { api } from '../../../lib/api';
import { t as translate, useI18n } from '../../../lib/i18n';
import { groupModelOptions } from '../../../lib/modelGroups';
import { disambiguateModelItems, modelLabel, modelTag } from '../../../lib/modelIdentity';
import { useSlice } from '../../../store/useStore';
import type { ModelInfo, SettingsPayload } from '../../../types';
import { Button } from '../../../ui/Button';
import { ConfirmDialog } from '../../dialogs/ConfirmDialog';

export const CLEAR_ALL_TITLE = translate('prov.vis.clearAllTitle');
export const CLEAR_ALL_DESCRIPTION = translate('prov.vis.clearAllDesc');
export const CLEAR_ALL_CONFIRM_TEXT = translate('prov.vis.clearAllConfirm');

interface ClearVisibleModelsProps {
  disabled?: boolean;
  pending: boolean;
  onRequestClear: () => void;
  onPendingChange: (open: boolean) => void;
  onConfirmClear: () => void;
}

/**
 * 「清空勾选」+ 二次确认。
 *
 * 清空写的是**全局**设置：点错一下，聊天菜单里的模型就全没了（只剩当前在用那一个），恢复还得另点一个按钮。
 * 「清空」这个动作本身就意味着剩下 0 个，所以不是“禁止清空”而是“点之前把后果说清楚”。
 * 单独拆成受控组件，是为了让根测试能直接渲染「确认框开着」这一态 —— `renderUi` 不跑 effect、不处理点击。
 */
export function ClearVisibleModels({
  disabled,
  pending,
  onRequestClear,
  onPendingChange,
  onConfirmClear,
}: ClearVisibleModelsProps): React.ReactElement {
  const { t } = useI18n();
  return (
    <>
      <Button size="xs" variant="ghost" disabled={disabled} onClick={onRequestClear}>{t('prov.vis.clearBtn')}</Button>
      <ConfirmDialog
        open={pending}
        onOpenChange={onPendingChange}
        title={t('prov.vis.clearAllTitle')}
        description={t('prov.vis.clearAllDesc')}
        confirmText={t('prov.vis.clearAllConfirm')}
        variant="warning"
        onConfirm={onConfirmClear}
      />
    </>
  );
}

interface VisibleModelRowProps {
  model: Pick<ModelInfo, 'id' | 'name'>;
  label?: string;
  tag?: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}

/**
 * Build per-group display items for the visibility checklist using the same collision
 * disambiguation as `ModelSelector`, while preserving the full `modelVisibilityKey` for saving.
 */
export function buildVisibleModelItems(groupModels: readonly ModelInfo[]) {
  const modelByKey = new Map<string, ModelInfo>();
  const items = disambiguateModelItems(
    groupModels.map((model) => {
      const key = modelVisibilityKey(model);
      modelByKey.set(key, model);
      return {
        key,
        label: modelLabel(model),
        meta: modelTag(model),
      };
    }),
    (item) => modelByKey.get(item.key)?.id ?? '',
  );
  return items.map((item) => ({
    key: item.key,
    model: modelByKey.get(item.key)!,
    label: item.label,
    tag: item.meta,
  }));
}

/**
 * 勾选列表中的单个模型行。
 *
 * 与聊天窗口 ModelSelector 保持一致：主文本用去前缀后的 `modelLabel`，
 * 右侧仅在 `modelTag` 或组内消歧结果有值时显示徽标，
 * 避免同一自定义厂商下不同渠道前缀或裸 ID 的同名模型无法区分。
 */
export function VisibleModelRow({ model, label, tag: tagOverride, checked, disabled, onChange }: VisibleModelRowProps): React.ReactElement {
  const tag = modelTag(model);
  const displayTag = tagOverride ?? tag;
  const displayLabel = label ?? modelLabel(model);
  return (
    <label className="flex min-w-0 cursor-pointer items-center gap-2 rounded px-2 py-1.5 hover:bg-[var(--bg-hover)]" title={model.id}>
      <input
        type="checkbox"
        className="size-3.5 shrink-0 accent-[var(--accent-brand)]"
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
      />
      <span className="min-w-0 flex-1 truncate text-[var(--text-primary)]">{displayLabel}</span>
      {displayTag && (
        <span
          title={displayTag}
          className="ml-auto max-w-[120px] shrink-0 truncate whitespace-nowrap rounded bg-[var(--bg-surface-2)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]"
        >
          {displayTag}
        </span>
      )}
    </label>
  );
}

export function ModelVisibilitySettings(): React.ReactElement {
  const { t } = useI18n();
  const models = useSlice((state) => state.session.models);
  const saved = useSlice((state) => state.session.globalSettings[VISIBLE_MODELS_SETTING]);
  const [draft, setDraft] = useState<Set<string> | null>();
  const [query, setQuery] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [savedNotice, setSavedNotice] = useState(false);
  const [clearPending, setClearPending] = useState(false);

  const selected = draft === undefined ? parseVisibleModels(saved) : draft;
  const modelKeys = models.map(modelVisibilityKey);
  const count = selected ? modelKeys.filter((key) => selected.has(key)).length : modelKeys.length;
  const groups = groupModelOptions(models, query);

  function edit(next: Set<string> | null) {
    setDraft(next);
    setSavedNotice(false);
    setError('');
  }

  function toggle(key: string, checked: boolean) {
    const next = new Set(selected ?? modelKeys);
    if (checked) next.add(key);
    else next.delete(key);
    edit(next);
  }

  // 「清空勾选」不再直接改草稿：先弹确认，点确认才写 0 个（P0-2）。
  function requestClear() {
    setClearPending(true);
  }

  function confirmClear() {
    setClearPending(false);
    edit(new Set());
  }

  async function save() {
    setSaving(true);
    setError('');
    try {
      const settings = await api<SettingsPayload>('/api/settings', {
        method: 'PUT',
        body: { values: { [VISIBLE_MODELS_SETTING]: selected ? JSON.stringify([...selected]) : '' } },
      });
      setGlobalSettingsValues(settings.values);
      setDraft(undefined);
      setSavedNotice(true);
    } catch (error) {
      setError(error instanceof Error ? error.message : t('prov.vis.saveErr'));
    } finally {
      setSaving(false);
    }
  }

  return (
    <details className="group rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-3.5 text-xs shadow-[var(--shadow-xs)] sm:p-4">
      <summary className="flex cursor-pointer list-none items-center gap-2 [&::-webkit-details-marker]:hidden">
        <span className="text-sm font-semibold text-[var(--text-primary)]">{t('prov.vis.summaryTitle')}</span>
        <span className="ml-auto text-[var(--text-muted)]">{t('prov.vis.summaryCount', { count, total: modelKeys.length })}</span>
        <ChevronDown aria-hidden="true" className="size-4 shrink-0 text-[var(--text-muted)] group-open:rotate-180" />
      </summary>
      <div className="mt-3 space-y-3 border-t border-[var(--border-subtle)] pt-3">
        <p className="text-[var(--text-secondary)]">{t('prov.vis.intro')}</p>
        <search>
          <input
            type="search"
            name="visible-models-search"
            aria-label={t('prov.vis.searchAria')}
            placeholder={t('prov.vis.searchPh')}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            enterKeyHint="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            className="h-8 w-full rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 text-[var(--text-primary)]"
          />
        </search>
        <div className="flex flex-wrap gap-2">
          <ClearVisibleModels
            disabled={saving}
            pending={clearPending}
            onRequestClear={requestClear}
            onPendingChange={setClearPending}
            onConfirmClear={confirmClear}
          />
          <Button size="xs" variant="ghost" disabled={saving} onClick={() => edit(null)}>{t('prov.vis.showAllBtn')}</Button>
        </div>
        <div className="max-h-64 space-y-2 overflow-y-auto rounded-[var(--radius-md)] border border-[var(--border-subtle)] p-2">
          {groups.length === 0 && (
            <p className="px-2 py-1 text-[var(--text-muted)]">{models.length ? t('prov.vis.noMatch') : t('prov.vis.noModels')}</p>
          )}
          {groups.map((group) => (
            <fieldset key={group.provider} className="min-w-0">
              <legend title={group.provider} className="px-2 py-1 font-semibold text-[var(--text-muted)]">{group.label}</legend>
              {buildVisibleModelItems(group.models).map(({ key, model, label, tag }) => (
                <VisibleModelRow
                  key={key}
                  model={model}
                  label={label}
                  tag={tag}
                  checked={selected === null || selected.has(key)}
                  disabled={saving}
                  onChange={(checked) => toggle(key, checked)}
                />
              ))}
            </fieldset>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="primary" loading={saving} disabled={draft === undefined} onClick={() => void save()}>{t('prov.vis.saveBtn')}</Button>
          {savedNotice && <span role="status" className="text-[var(--text-muted)]">{t('prov.vis.saved')}</span>}
          {error && <span role="alert" className="text-rose-600 dark:text-rose-300">{error}</span>}
        </div>
      </div>
    </details>
  );
}
