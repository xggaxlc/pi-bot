import React from 'react';
import { ChevronDown, Palette } from 'lucide-react';
import type { SettingSpec, SettingsPayload } from '../../../types';
import { ThemeSwitcher } from '../../../ui/ThemeSwitcher';
import { SettingControl, displayValue } from '../SettingControl';
import { NotificationSettingsCard } from './NotificationSettingsCard';

interface GeneralTabProps {
  specs: SettingSpec[];
  drafts: Record<string, string | boolean>;
  sources?: SettingsPayload['sources'];
  models: Array<{ id: string; provider: string }>;
  disabled: boolean;
  onDraftChange: (key: string, next: string | boolean) => void;
}

const FALLBACK_TIMEZONES = [
  'Asia/Shanghai',
  'Asia/Hong_Kong',
  'Asia/Taipei',
  'Asia/Tokyo',
  'Asia/Seoul',
  'Asia/Singapore',
  'UTC',
  'America/New_York',
  'America/Chicago',
  'America/Los_Angeles',
  'Europe/London',
  'Europe/Berlin',
  'Europe/Paris',
  'Australia/Sydney',
];

function getTimezoneOptions(): string[] {
  try {
    const intl = Intl as unknown as { supportedValuesOf?: (key: string) => string[] };
    if (typeof intl.supportedValuesOf === 'function') {
      const all = intl.supportedValuesOf('timeZone');
      if (all.length > 0) return all;
    }
  } catch {
    // ignore and use fallback
  }
  return FALLBACK_TIMEZONES;
}

export const GeneralTab: React.FC<GeneralTabProps> = ({
  specs,
  drafts,
  sources,
  models,
  disabled,
  onDraftChange,
}) => {
  const timezoneOptions = React.useMemo(() => getTimezoneOptions(), []);

  const renderTimezone = (spec: SettingSpec) => {
    const value = String(drafts[spec.key] ?? '');
    const known = value === '' || timezoneOptions.includes(value);
    return (
      <div key={spec.key} className="space-y-1.5">
        <label htmlFor="setting-locale-timezone" className="text-xs font-medium text-[var(--text-primary)]">
          {spec.label}
        </label>
        <div className="relative">
          <select
            id="setting-locale-timezone"
            value={value}
            disabled={disabled}
            onChange={(e) => onDraftChange(spec.key, e.target.value)}
            className="w-full h-9 appearance-none px-3 py-1.5 pr-8 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)] outline-none focus:border-[var(--border-strong)] cursor-pointer hover:border-[var(--border-strong)] transition-colors disabled:opacity-60"
          >
            <option value="">跟随服务器系统时区</option>
            {timezoneOptions.map((tz) => (
              <option key={tz} value={tz}>
                {tz}
              </option>
            ))}
            {value && !known && <option value={value}>{value}</option>}
          </select>
          <ChevronDown className="w-3.5 h-3.5 text-[var(--text-muted)] absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
        </div>
        {spec.hint && <p className="text-[11px] text-[var(--text-muted)] leading-relaxed">{spec.hint}</p>}
      </div>
    );
  };
  const renderModelDefault = (spec: SettingSpec) => {
    const value = String(drafts[spec.key] ?? '');
    const known = models.some((model) => `${model.provider}/${model.id}` === value);
    return (
      <div key={spec.key} className="space-y-1.5">
        <label htmlFor="setting-model-default" className="text-xs font-medium text-[var(--text-primary)]">
          {spec.label}
        </label>
        <div className="relative">
          <select
            id="setting-model-default"
            value={value}
            disabled={disabled}
            onChange={(e) => onDraftChange(spec.key, e.target.value)}
            className="w-full h-9 appearance-none px-3 py-1.5 pr-8 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)] outline-none focus:border-[var(--border-strong)] cursor-pointer hover:border-[var(--border-strong)] transition-colors disabled:opacity-60"
          >
            <option value="">自动选择（推荐）</option>
            {models.map((model) => (
              <option key={`${model.provider}/${model.id}`} value={`${model.provider}/${model.id}`}>
                {model.id}（{model.provider}）
              </option>
            ))}
            {value && !known && <option value={value}>{value}（当前不可用）</option>}
          </select>
          <ChevronDown className="w-3.5 h-3.5 text-[var(--text-muted)] absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
        </div>
        {spec.hint && <p className="text-[11px] text-[var(--text-muted)] leading-relaxed">{spec.hint}</p>}
        {sources?.[spec.key] === 'global' && (
          <p className="text-[10.5px] text-[var(--text-muted)]">当前：{value || '自动'}</p>
        )}
      </div>
    );
  };

  return (
    <div className="space-y-6">
      {/* 外观主题 */}
      <section className="rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-4 shadow-[var(--shadow-xs)] space-y-3">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div className="flex items-start gap-2.5">
            <div className="w-8 h-8 rounded-[var(--radius-md)] bg-[var(--accent-brand-soft)] text-[var(--accent-brand)] flex items-center justify-center shrink-0">
              <Palette className="w-4 h-4" />
            </div>
            <div>
              <h3 className="text-xs font-semibold text-[var(--text-primary)]">外观主题</h3>
              <p className="mt-0.5 text-[11px] text-[var(--text-muted)] leading-relaxed">
                在浅色、深色之间切换，或跟随当前系统外观自动适配。
              </p>
            </div>
          </div>
          <div className="shrink-0">
            <ThemeSwitcher size="sm" />
          </div>
        </div>
      </section>

      {/* 浏览器通知 */}
      <NotificationSettingsCard />

      {/* 模型默认配置 */}
      <section className="rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-4 shadow-[var(--shadow-xs)] space-y-4">
        <div>
          <h3 className="text-xs font-semibold text-[var(--text-primary)]">模型与默认行为</h3>
          <p className="mt-0.5 text-[11px] text-[var(--text-muted)] leading-relaxed">
            新对话将使用以下默认配置；你仍可在具体对话窗口中随时切换模型。
          </p>
        </div>
        <div className="space-y-4">
          {specs.map((spec) =>
            spec.key === 'model.default' ? (
              renderModelDefault(spec)
            ) : spec.key === 'locale.timezone' ? (
              renderTimezone(spec)
            ) : (
              <SettingControl
                key={spec.key}
                spec={spec}
                draft={drafts[spec.key] ?? displayValue(spec, spec.default)}
                overridden={sources?.[spec.key] === 'global'}
                disabled={disabled}
                onChange={(next) => onDraftChange(spec.key, next)}
              />
            ),
          )}
        </div>
        {specs.length === 0 && (
          <p className="text-[11px] text-[var(--text-muted)]">暂无可用的通用设置项。</p>
        )}
      </section>
    </div>
  );
};
