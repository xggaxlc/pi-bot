import React from 'react';
import { ChevronDown } from 'lucide-react';
import type { SettingSpec } from '../../types';
import { t, tDynamic, useI18n } from '../../lib/i18n';
import { Switch } from '../../ui/Switch';

/** 千 token 显示：整数就写整数，非整数保留一位（402517 → 402.5）。 */
export function formatTokensAsK(tokens: number): string {
  const k = tokens / 1000;
  return Number.isInteger(k) ? String(k) : k.toFixed(1);
}

/** 带千分位的 k 值：1000000 → `1,000`。 */
function formatGroupedK(tokens: number): string {
  return Number(formatTokensAsK(tokens)).toLocaleString('en-US');
}

/** 服务端值 → 输入框草稿（`unit: 'k'` 的字段换算成 k 显示）。 */
export function displayValue(spec: SettingSpec, stored: unknown): string | boolean {
  if (spec.type === 'boolean') return stored === true;
  // `enum` 与 `string` 一样是文本：选项集合由 `spec.options` 给。
  if (spec.type === 'string' || spec.type === 'enum') {
    return typeof stored === 'string' ? stored : String(spec.default ?? '');
  }
  const value = typeof stored === 'number' ? stored : Number(spec.default);
  if (!Number.isFinite(value)) return '';
  return spec.unit === 'k' ? formatTokensAsK(value) : String(value);
}

/**
 * 输入框草稿 → 服务端值。`unit: 'k'` 的字段在这里乘回 1000（唯一一处换算），
 * 越界/非整数抛中文错误，交给保存逻辑显示。
 */
export function toStoredValue(spec: SettingSpec, draft: string | boolean): number | boolean | string {
  if (spec.type === 'boolean') return draft === true;
  if (spec.type === 'enum') {
    const value = String(draft ?? '').trim();
    const allowed = (spec.options ?? []).map((option) => option.value);
    const label = tDynamic(`spec.${spec.key}.label`, spec.label);
    if (!allowed.includes(value)) throw new Error(t('settings.validation.enumAllowed', { label, allowed: allowed.join(' / ') }));
    return value;
  }
  if (spec.type === 'string') return String(draft ?? '').trim();
  const raw = String(draft).trim();
  const label = tDynamic(`spec.${spec.key}.label`, spec.label);
  if (raw === '') throw new Error(t('settings.validation.required', { label }));
  const shown = Number(raw);
  if (!Number.isFinite(shown)) throw new Error(t('settings.validation.number', { label }));
  const stored = spec.unit === 'k' ? Math.round(shown * 1000) : Math.round(shown);
  if (!Number.isInteger(stored)) throw new Error(t('settings.validation.integer', { label }));
  if (spec.min !== undefined && stored < spec.min) {
    throw new Error(t('settings.validation.min', { label, min: spec.unit === 'k' ? `${formatTokensAsK(spec.min)}k` : spec.min }));
  }
  if (spec.max !== undefined && stored > spec.max) {
    throw new Error(t('settings.validation.max', { label, max: spec.unit === 'k' ? `${formatTokensAsK(spec.max)}k` : spec.max }));
  }
  return stored;
}

/** 阈值输入下方那行实时提示；窗口未知时不给后半句，免得出现 `undefined`。 */
export function triggerSummary(triggerTokens: number, windowTokens: number | undefined): string {
  const head = t('settings.context.triggerHead', { trigger: formatGroupedK(triggerTokens) });
  if (!windowTokens || windowTokens <= 0) return head;
  const capped = Math.min(triggerTokens, Math.floor(windowTokens * 0.9));
  return t('settings.context.triggerCap', { head, window: formatGroupedK(windowTokens), capped: formatGroupedK(capped), max: formatGroupedK(Math.floor(windowTokens * 0.9)) });
}

interface SettingControlProps {
  spec: SettingSpec;
  /** 输入框草稿：`int` 是字符串（已是显示单位），`boolean` 是布尔。 */
  draft: string | boolean;
  /** 该值当前是否被显式设置过（`sources[key] !== 'default'`）。 */
  overridden: boolean;
  disabled?: boolean;
  onChange: (next: string | boolean) => void;
}

const SettingLabelRow: React.FC<{ id: string; label: string; overridden: boolean }> = ({
  id,
  label,
  overridden,
}) => {
  const { t } = useI18n();
  return (
  <div className="flex items-center gap-1.5 flex-wrap">
    <label htmlFor={id} className="text-[12.5px] font-medium text-[var(--text-primary)]">
      {label}
    </label>
    {overridden && (
      <span className="inline-flex items-center gap-1 text-[11px] text-[var(--accent-brand-fill,var(--accent-brand))] font-medium align-middle">
        <span className="w-1.5 h-1.5 rounded-full bg-[var(--accent-brand)]" aria-hidden="true" />
        {t('settings.control.overridden')}
      </span>
    )}
  </div>
  );
};

/** 一个 schema 驱动的设置项：`boolean` → 开关，`int` → 数字输入，`string` → 通栏输入，`enum` → 响应式下拉。 */
export const SettingControl: React.FC<SettingControlProps> = ({
  spec,
  draft,
  overridden,
  disabled,
  onChange,
}) => {
  const { t, tDynamic } = useI18n();
  const id = `setting-${spec.key.replace(/[^\w-]/g, '-')}`;
  const specLabel = tDynamic(`spec.${spec.key}.label`, spec.label);
  const specHint = spec.hint ? tDynamic(`spec.${spec.key}.hint`, spec.hint) : '';
  // 只有真的带单位的才写后缀：`unit: 'count'` 是「计数」，渲染成字面量 count 是噪音（记忆整理周期以前在
  // 「高级选项」里，挪成单独一块后一眼就能看到）。
  const unitLabel = spec.unit === 'k' || spec.unit === 'min' ? spec.unit : '';
  const min = spec.min !== undefined ? (spec.unit === 'k' ? spec.min / 1000 : spec.min) : undefined;
  const max = spec.max !== undefined ? (spec.unit === 'k' ? spec.max / 1000 : spec.max) : undefined;

  // 文本输入在窄屏下如果和右侧固定宽度控件同行，会把左侧说明挤成十多行的竖条；改成上下通栏布局。
  if (spec.type === 'string') {
    return (
      <div className="space-y-1.5 py-0.5">
        <SettingLabelRow id={id} label={specLabel} overridden={overridden} />
        <input
          id={id}
          type="text"
          value={String(draft ?? '')}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value)}
          className="w-full h-9 px-3 py-1.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[13px] text-[var(--text-primary)] outline-none transition-colors duration-150 hover:border-[var(--border-strong)] focus:border-[var(--accent-brand)] focus:ring-2 focus:ring-[color-mix(in_srgb,var(--accent-brand)_18%,transparent)] disabled:opacity-60"
        />
        {specHint && <p className="text-[11.5px] text-[var(--text-muted)] leading-relaxed">{specHint}</p>}
        {!spec.overridable && (
          <p className="text-[10.5px] text-[var(--text-muted)]">{t('settings.control.globalOnly')}</p>
        )}
      </div>
    );
  }

  if (spec.type === 'enum') {
    return (
      <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-2 sm:gap-3 py-0.5">
        <div className="min-w-0 flex-1 sm:pr-2">
          <SettingLabelRow id={id} label={specLabel} overridden={overridden} />
          {specHint && <p className="mt-0.5 text-[11.5px] text-[var(--text-muted)] leading-relaxed">{specHint}</p>}
          {!spec.overridable && (
            <p className="mt-0.5 text-[10.5px] text-[var(--text-muted)]">{t('settings.control.globalOnly')}</p>
          )}
        </div>
        <div className="relative flex-shrink-0 w-full sm:w-44">
          <select
            id={id}
            value={String(draft ?? '')}
            disabled={disabled}
            onChange={(e) => onChange(e.target.value)}
            className="h-9 w-full appearance-none px-3 pr-8 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[13px] text-[var(--text-primary)] outline-none cursor-pointer transition-colors duration-150 hover:border-[var(--border-strong)] focus:border-[var(--accent-brand)] focus:ring-2 focus:ring-[color-mix(in_srgb,var(--accent-brand)_18%,transparent)] disabled:opacity-60"
          >
            {(spec.options ?? []).map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
          <ChevronDown className="w-3.5 h-3.5 text-[var(--text-muted)] absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
        </div>
      </div>
    );
  }

  return (
    <div className="flex items-start justify-between gap-3 py-0.5">
      <div className="min-w-0 flex-1 pr-2">
        <SettingLabelRow id={id} label={specLabel} overridden={overridden} />
        {specHint && <p className="mt-0.5 text-[11.5px] text-[var(--text-muted)] leading-relaxed">{specHint}</p>}
        {!spec.overridable && <p className="mt-0.5 text-[10.5px] text-[var(--text-muted)]">{t('settings.control.globalOnly')}</p>}
      </div>

      {spec.type === 'boolean' ? (
        <Switch
          id={id}
          checked={draft === true}
          disabled={disabled}
          onClick={() => onChange(draft !== true)}
          className="mt-0.5"
        />
      ) : (
        <div className="relative flex-shrink-0">
          <input
            id={id}
            type="number"
            inputMode="numeric"
            value={String(draft ?? '')}
            min={min}
            max={max}
            step={1}
            disabled={disabled}
            onChange={(e) => onChange(e.target.value)}
            className={`h-9 w-28 px-2.5 py-1.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[13px] text-[var(--text-primary)] outline-none text-right tabular-nums transition-colors duration-150 hover:border-[var(--border-strong)] focus:border-[var(--accent-brand)] focus:ring-2 focus:ring-[color-mix(in_srgb,var(--accent-brand)_18%,transparent)] disabled:opacity-60 ${
              unitLabel ? 'pr-8' : ''
            }`}
          />
          {unitLabel && (
            <span className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[10.5px] text-[var(--text-muted)] pointer-events-none select-none">
              {unitLabel}
            </span>
          )}
        </div>
      )}
    </div>
  );
};
