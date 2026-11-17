import React, { useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { modelVisibilityKey, parseVisibleModels, VISIBLE_MODELS_SETTING } from '../../../../../src/contracts/model-visibility.js';
import { setGlobalSettingsValues } from '../../../app/appStore';
import { api } from '../../../lib/api';
import { providerLabel } from '../../../lib/modelGroups';
import { modelLabel } from '../../../lib/modelIdentity';
import { useSlice } from '../../../store/useStore';
import type { SettingsPayload } from '../../../types';
import { Button } from '../../../ui/Button';
import { ConfirmDialog } from '../../dialogs/ConfirmDialog';

export const CLEAR_ALL_TITLE = '清空全部勾选？';
export const CLEAR_ALL_DESCRIPTION =
  '清空后聊天菜单将不显示任何模型（正在使用的模型仍会出现在菜单顶部），可用「显示全部（含新模型）」恢复。';
export const CLEAR_ALL_CONFIRM_TEXT = '确认清空';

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
}: ClearVisibleModelsProps) {
  return (
    <>
      <Button size="xs" variant="ghost" disabled={disabled} onClick={onRequestClear}>清空勾选</Button>
      <ConfirmDialog
        open={pending}
        onOpenChange={onPendingChange}
        title={CLEAR_ALL_TITLE}
        description={CLEAR_ALL_DESCRIPTION}
        confirmText={CLEAR_ALL_CONFIRM_TEXT}
        variant="warning"
        onConfirm={onConfirmClear}
      />
    </>
  );
}

export function ModelVisibilitySettings() {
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
  const search = query.trim().toLowerCase();
  const groups = [...new Set(models.map((model) => model.provider))].map((provider) => {
    const label = providerLabel(provider);
    return {
      provider, label,
      models: models.filter((model) => model.provider === provider &&
        (!search || [model.id, model.name, provider, label].some((value) => value.toLowerCase().includes(search)))),
    };
  }).filter((group) => group.models.length > 0);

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
      setError(error instanceof Error ? error.message : '保存模型显示设置失败');
    } finally {
      setSaving(false);
    }
  }

  return (
    <details className="group rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5 text-xs sm:p-4">
      <summary className="flex cursor-pointer list-none items-center gap-2 [&::-webkit-details-marker]:hidden">
        <span className="text-sm font-semibold text-[var(--text-primary)]">聊天菜单显示模型</span>
        <span className="ml-auto text-[var(--text-muted)]">显示 {count} / {modelKeys.length}</span>
        <ChevronDown aria-hidden="true" className="size-4 shrink-0 text-[var(--text-muted)] group-open:rotate-180" />
      </summary>
      <div className="mt-3 space-y-3 border-t border-[var(--border-subtle)] pt-3">
        <p className="text-[var(--text-secondary)]">勾选要在聊天菜单中显示的模型。隐藏模型后，正在使用它的对话仍可继续，菜单里也会保留当前在用的那一个。</p>
        <input
          type="search"
          aria-label="搜索显示设置中的模型"
          placeholder="搜索模型或厂商"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          className="h-8 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 text-[var(--text-primary)]"
        />
        <div className="flex flex-wrap gap-2">
          <ClearVisibleModels
            disabled={saving}
            pending={clearPending}
            onRequestClear={requestClear}
            onPendingChange={setClearPending}
            onConfirmClear={confirmClear}
          />
          <Button size="xs" variant="ghost" disabled={saving} onClick={() => edit(null)}>显示全部（含新模型）</Button>
        </div>
        <div className="max-h-64 space-y-2 overflow-y-auto rounded-lg border border-[var(--border-subtle)] p-2">
          {groups.length === 0 && (
            <p className="px-2 py-1 text-[var(--text-muted)]">{models.length ? '未找到匹配的模型' : '暂时没有可勾选的模型'}</p>
          )}
          {groups.map((group) => (
            <fieldset key={group.provider} className="min-w-0">
              <legend title={group.provider} className="px-2 py-1 font-semibold text-[var(--text-muted)]">{group.label}</legend>
              {group.models.map((model) => {
                const key = modelVisibilityKey(model);
                return (
                  <label key={key} className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 hover:bg-[var(--bg-hover)]" title={model.id}>
                    <input
                      type="checkbox"
                      className="size-3.5 shrink-0 accent-[var(--accent-brand)]"
                      checked={selected === null || selected.has(key)}
                      disabled={saving}
                      onChange={(event) => toggle(key, event.target.checked)}
                    />
                    <span className="truncate text-[var(--text-primary)]">{modelLabel(model)}</span>
                  </label>
                );
              })}
            </fieldset>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="primary" loading={saving} disabled={draft === undefined} onClick={() => void save()}>保存显示设置</Button>
          {savedNotice && <span role="status" className="text-[var(--text-muted)]">已保存</span>}
          {error && <span role="alert" className="text-rose-600 dark:text-rose-300">{error}</span>}
        </div>
      </div>
    </details>
  );
}
