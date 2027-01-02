import React, { useEffect, useId, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { Check, ChevronDown, Search, X } from 'lucide-react';
import { groupModelOptions } from '../lib/modelGroups';
import { DIALOG_EXIT_MS, usePresence } from '../lib/usePresence';
import { useI18n } from '../lib/i18n';

/**
 * 选择器要的模型形状：`name` 可以缺省（目录里不是每个模型都有名字），组件内部用 id 兜底。
 * 所有调用方（`GeneralTab` 等）都用这一个类型 —— 半宽半窄的重复声明迟早会漂。
 */
export interface SettingsModelOption {
  id: string;
  provider: string;
  name?: string;
}

/** 「自动选择」那一行的 React key。必须非空：空 key 的兄弟选项会互相顶替（React 只拿 key 认身份）。 */
export const AUTO_MODEL_OPTION_KEY = '__auto__';
/** 选中「自动选择」写回设置的值：空串 = 跟随系统默认。key 与 value 是两件事，见 `option()` 的第四参。 */
export const AUTO_MODEL_OPTION_VALUE = '';

interface Props {
  id: string;
  label: string;
  value: string;
  models: SettingsModelOption[];
  disabled?: boolean;
  autoLabel?: string;
  autoHint?: string;
  ariaInvalid?: boolean;
  ariaDescribedBy?: string;
  onChange: (value: string) => void;
}

/** Settings intentionally offers the full catalog, independent of chat-menu visibility. */
export function SettingsModelPicker({
  id,
  label,
  value,
  models,
  disabled,
  autoLabel,
  autoHint,
  ariaInvalid,
  ariaDescribedBy,
  onChange,
}: Props) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const { present, visible } = usePresence(open, DIALOG_EXIT_MS);
  const radioName = useId();
  const searchRef = React.useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!present) setQuery('');
  }, [present]);
  const options = models.map((model) => ({ ...model, name: model.name || model.id }));
  const groups = groupModelOptions(options, query);
  const selected = options.find((model) => `${model.provider}/${model.id}` === value);
  const resolvedAutoLabel = autoLabel ?? t('dialogs.settingsModelPicker.auto');
  const resolvedAutoHint = autoHint ?? t('dialogs.settingsModelPicker.autoHint');
  const summary = !value ? resolvedAutoLabel : selected
    ? `${selected.name} · ${selected.provider}` : `${value}${t('dialogs.settingsModelPicker.unavailableSuffix')}`;
  const select = (next: string) => { onChange(next); setOpen(false); };
  /**
   * `optionKey` 是 React key（必须非空，`''` 会让相邻空 key 的选项打架），`optionValue` 才是写回设置的值。
   * 「自动选择」正好是 key 与 value 不同的一行：key 是 `__auto__`，值必须是空串。
   */
  const option = (optionKey: string, title: string, detail?: string, optionValue: string = optionKey) => (
    <label key={optionKey} className="flex items-center gap-3 rounded-[var(--radius-md)] px-3 py-3 cursor-pointer hover:bg-[var(--bg-hover)] transition-colors duration-75 focus-within:ring-2 focus-within:ring-[var(--border-strong)]">
      <input type="radio" name={radioName} value={optionValue} checked={value === optionValue}
        onChange={() => select(optionValue)} className="shrink-0 accent-[var(--accent-brand)]" />
      <span className="min-w-0 flex-1"><span className="block text-xs font-medium break-words">{title}</span>
        {detail && <span className="block text-[11px] text-[var(--text-muted)] break-all mt-1">{detail}</span>}
      </span>
      {value === optionValue && <Check aria-hidden="true" className="w-4 h-4 shrink-0 text-[var(--accent-brand)]" />}
    </label>
  );
  return <Dialog.Root open={visible} onOpenChange={setOpen}>
    <Dialog.Trigger asChild>
      <button id={id} type="button" disabled={disabled} aria-label={`${label}：${summary}`}
        aria-invalid={ariaInvalid ? 'true' : undefined} aria-describedby={ariaDescribedBy}
        className="w-full min-h-9 flex items-center gap-2 text-left px-3 py-2 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)] hover:border-[var(--border-strong)] focus-visible:outline focus-visible:outline-2 disabled:opacity-60">
        <span className="truncate flex-1">{summary}</span><ChevronDown aria-hidden="true" className={`w-3.5 h-3.5 shrink-0 transition-transform duration-150 ${open ? 'rotate-180' : ''}`} />
      </button>
    </Dialog.Trigger>
    {present ? (
      <Dialog.Portal forceMount>
        <Dialog.Overlay
          forceMount
          className="fixed inset-0 bg-black/40 z-[100] data-[state=open]:animate-in data-[state=open]:fade-in data-[state=closed]:animate-out data-[state=closed]:fade-out data-[state=closed]:!pointer-events-none"
        />
        <Dialog.Content
          forceMount
          onOpenAutoFocus={(event) => { event.preventDefault(); searchRef.current?.focus(); }}
          className="fixed left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 w-[calc(100vw-24px)] max-w-lg max-h-[calc(100dvh-32px)] flex flex-col rounded-[var(--radius-xl)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-primary)] shadow-[var(--shadow-lg)] z-[101] p-4 outline-none data-[state=open]:animate-dialog-in data-[state=closed]:animate-dialog-out data-[state=closed]:pointer-events-none"
        >
          <div className="flex items-center justify-between gap-3">
            <Dialog.Title className="text-sm font-semibold">{label}</Dialog.Title>
            <Dialog.Close aria-label={t('dialogs.settingsModelPicker.closeAria')} className="p-2 rounded-[var(--radius-sm)] hover:bg-[var(--bg-hover)]"><X className="w-4 h-4" /></Dialog.Close>
          </div>
          <Dialog.Description className="text-xs text-[var(--text-muted)] mt-1 mb-3">{t('dialogs.settingsModelPicker.desc')}</Dialog.Description>
          <div className="relative mb-3 shrink-0">
            <Search aria-hidden="true" className="absolute left-3 top-3 w-4 h-4 text-[var(--text-muted)]" />
            <input ref={searchRef} type="search" aria-label={t('dialogs.settingsModelPicker.searchAria')} placeholder={t('dialogs.settingsModelPicker.searchPlaceholder')} value={query} onChange={(e) => setQuery(e.target.value)}
              className="w-full h-10 pl-9 pr-3 rounded-[var(--radius-md)] bg-[var(--bg-surface)] border border-[var(--border-subtle)] text-xs outline-none focus:border-[var(--border-strong)]" />
          </div>
          <div role="radiogroup" aria-label={label} className="overflow-y-auto overscroll-contain min-h-0 max-h-[55dvh] space-y-2">
            {option(AUTO_MODEL_OPTION_KEY, resolvedAutoLabel, resolvedAutoHint, AUTO_MODEL_OPTION_VALUE)}
            {value && !selected && option(value, value, t('dialogs.settingsModelPicker.unavailableHint'))}
            {groups.map((group) => <fieldset key={group.provider} className="border-t border-[var(--border-subtle)] pt-2">
              <legend title={group.provider} className="px-2 text-[11px] font-semibold text-[var(--text-muted)]">{group.label} · {group.models.length}</legend>
              {group.models.map((model) => option(`${model.provider}/${model.id}`, model.name, `${model.provider} / ${model.id}`))}
            </fieldset>)}
            {groups.length === 0 && <p role="status" className="py-6 text-center text-xs text-[var(--text-muted)]">{models.length ? t('dialogs.modelPicker.empty') : t('dialogs.settingsModelPicker.noModels')}</p>}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    ) : null}
  </Dialog.Root>;
}
