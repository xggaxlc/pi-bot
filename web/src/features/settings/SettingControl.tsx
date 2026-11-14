import React from 'react';
import type { SettingSpec } from '../../types';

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
  if (spec.type === 'string') return typeof stored === 'string' ? stored : String(spec.default ?? '');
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
  if (spec.type === 'string') return String(draft ?? '').trim();
  const raw = String(draft).trim();
  if (raw === '') throw new Error(`${spec.label}不能为空`);
  const shown = Number(raw);
  if (!Number.isFinite(shown)) throw new Error(`${spec.label}需要是数字`);
  const stored = spec.unit === 'k' ? Math.round(shown * 1000) : Math.round(shown);
  if (!Number.isInteger(stored)) throw new Error(`${spec.label}需要是整数`);
  if (spec.min !== undefined && stored < spec.min) {
    throw new Error(`${spec.label}不能小于 ${spec.unit === 'k' ? `${formatTokensAsK(spec.min)}k` : spec.min}`);
  }
  if (spec.max !== undefined && stored > spec.max) {
    throw new Error(`${spec.label}不能大于 ${spec.unit === 'k' ? `${formatTokensAsK(spec.max)}k` : spec.max}`);
  }
  return stored;
}

/** 阈值输入下方那行实时提示；窗口未知时不给后半句，免得出现 `undefined`。 */
export function triggerSummary(triggerTokens: number, windowTokens: number | undefined): string {
  const head = `当前生效：累计约 ${formatGroupedK(triggerTokens)}k 字符时触发整理`;
  if (!windowTokens || windowTokens <= 0) return head;
  const capped = Math.min(triggerTokens, Math.floor(windowTokens * 0.9));
  return `${head}；当前模型容量 ${formatGroupedK(windowTokens)}k → 超过 ${formatGroupedK(capped)}k 时自动整理（最多不超过容量的 90%，即 ${formatGroupedK(Math.floor(windowTokens * 0.9))}k）`;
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

/** 一个 schema 驱动的设置项：`boolean` → 开关，`int` → 数字输入（带单位与范围）。 */
export const SettingControl: React.FC<SettingControlProps> = ({
  spec,
  draft,
  overridden,
  disabled,
  onChange,
}) => {
  const id = `setting-${spec.key.replace(/[^\w-]/g, '-')}`;
  const isText = spec.type === 'string';
  const min = spec.min !== undefined ? (spec.unit === 'k' ? spec.min / 1000 : spec.min) : undefined;
  const max = spec.max !== undefined ? (spec.unit === 'k' ? spec.max / 1000 : spec.max) : undefined;

  return (
    <div className="flex items-start justify-between gap-3 py-0.5">
      <div className="min-w-0 flex-1 pr-2">
        <div className="flex items-center gap-1.5 flex-wrap">
          <label htmlFor={id} className="text-xs font-medium text-[var(--text-primary)]">
            {spec.label}
          </label>
          {overridden && (
            <span className="rounded bg-[var(--accent-brand-soft)] px-1.5 py-0.5 text-[10px] text-[var(--accent-brand)] font-medium align-middle">已自定义</span>
          )}
        </div>
        {spec.hint && <p className="mt-0.5 text-[11px] text-[var(--text-muted)] leading-snug">{spec.hint}</p>}
        {!spec.overridable && <p className="mt-0.5 text-[10.5px] text-[var(--text-muted)]">全局生效（不支持按 Bot 单独设置）</p>}
      </div>

      {spec.type === 'boolean' ? (
        <button
          id={id}
          type="button"
          role="switch"
          aria-checked={draft === true}
          disabled={disabled}
          onClick={() => onChange(draft !== true)}
          className={`relative flex-shrink-0 w-9 h-5 rounded-full transition-colors cursor-pointer disabled:cursor-not-allowed mt-0.5 ${
            draft === true ? 'bg-emerald-500' : 'bg-[var(--border-strong)]'
          }`}
        >
          <span
            className={`absolute top-0.5 left-0.5 w-4 h-4 rounded-full bg-white shadow-2xs transition-transform ${
              draft === true ? 'translate-x-4' : ''
            }`}
          />
        </button>
      ) : isText ? (
        <input
          id={id}
          type="text"
          value={String(draft ?? '')}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value)}
          className="h-8 w-44 flex-shrink-0 px-2.5 py-1.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)] outline-none transition-colors focus:border-[var(--border-strong)] disabled:opacity-60"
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
            className={`h-8 w-28 px-2.5 py-1.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)] outline-none text-right tabular-nums transition-colors focus:border-[var(--border-strong)] disabled:opacity-60 ${
              spec.unit ? 'pr-8' : ''
            }`}
          />
          {spec.unit && (
            <span className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[10.5px] text-[var(--text-muted)] pointer-events-none select-none">
              {spec.unit}
            </span>
          )}
        </div>
      )}
    </div>
  );
};
