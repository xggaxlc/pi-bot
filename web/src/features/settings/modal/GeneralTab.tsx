import React from 'react';
import { AlertCircle, ChevronDown, Languages, Palette } from 'lucide-react';
import type { SettingSpec, SettingsPayload } from '../../../types';
import { SettingsModelPicker, type SettingsModelOption } from '../../../components/SettingsModelPicker';
import { useI18n } from '../../../lib/i18n';
import { LocaleSwitcher } from '../../../ui/LocaleSwitcher';
import { ThemePresetPicker, ThemeSwitcher } from '../../../ui/ThemeSwitcher';
import { SettingControl, displayValue } from '../SettingControl';
import { NotificationSettingsCard } from './NotificationSettingsCard';

interface GeneralTabProps {
  specs: SettingSpec[];
  drafts: Record<string, string | boolean>;
  sources?: SettingsPayload['sources'];
  models: SettingsModelOption[];
  disabled: boolean;
  onDraftChange: (key: string, next: string | boolean) => void;
  /** 即时保存失败时的页内错误（不依赖底栏）。 */
  saveError?: string;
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
  saveError,
}) => {
  const { t, tDynamic } = useI18n();
  const timezoneOptions = React.useMemo(() => getTimezoneOptions(), []);

  const renderTimezone = (spec: SettingSpec) => {
    const value = String(drafts[spec.key] ?? '');
    const known = value === '' || timezoneOptions.includes(value);
    const label = tDynamic(`spec.${spec.key}.label`, spec.label);
    const hint = spec.hint ? tDynamic(`spec.${spec.key}.hint`, spec.hint) : '';
    return (
      <div key={spec.key} className="space-y-1.5">
        <label htmlFor="setting-locale-timezone" className="text-xs font-medium text-[var(--text-primary)]">
          {label}
        </label>
        <div className="relative">
          <select
            id="setting-locale-timezone"
            value={value}
            disabled={disabled}
            onChange={(e) => onDraftChange(spec.key, e.target.value)}
            className="w-full h-9 appearance-none px-3 py-1.5 pr-8 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)] outline-none focus:border-[var(--border-strong)] cursor-pointer hover:border-[var(--border-strong)] transition-colors disabled:opacity-60"
          >
            <option value="">{t('settings.general.timezoneServer')}</option>
            {timezoneOptions.map((tz) => (
              <option key={tz} value={tz}>
                {tz}
              </option>
            ))}
            {value && !known && <option value={value}>{value}</option>}
          </select>
          <ChevronDown className="w-3.5 h-3.5 text-[var(--text-muted)] absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
        </div>
        {hint && <p className="text-[11px] text-[var(--text-muted)] leading-relaxed">{hint}</p>}
      </div>
    );
  };

  const renderModelDefault = (spec: SettingSpec) => {
    const value = String(drafts[spec.key] ?? '');
    const label = tDynamic(`spec.${spec.key}.label`, spec.label);
    const hint = spec.hint ? tDynamic(`spec.${spec.key}.hint`, spec.hint) : '';
    return (
      <div key={spec.key} className="space-y-1.5">
        <label htmlFor="setting-model-default" className="text-xs font-medium text-[var(--text-primary)]">
          {label}
        </label>
        <SettingsModelPicker id="setting-model-default" label={label} value={value}
          models={models} disabled={disabled} onChange={(next) => onDraftChange(spec.key, next)} />
        {hint && <p className="text-[11px] text-[var(--text-muted)] leading-relaxed">{hint}</p>}
        {sources?.[spec.key] === 'global' && (
          <p className="text-[10.5px] text-[var(--text-muted)]">
            {t('settings.general.currentModel', { value: value || t('common.auto') })}
          </p>
        )}
      </div>
    );
  };

  return (
    <div className="divide-y divide-[var(--border-subtle)]">
      {/* 外观主题 */}
      <section className="py-5 first:pt-0 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div>
            <h3 className="text-[13px] font-semibold text-[var(--text-primary)] flex items-center gap-1.5">
              <Palette className="w-4 h-4 text-[var(--text-muted)] shrink-0" />
              <span>{t('settings.general.themeTitle')}</span>
            </h3>
            <p className="mt-1 text-[11.5px] text-[var(--text-muted)] leading-relaxed">
              {t('settings.general.themeDesc')}
            </p>
          </div>
          <div className="shrink-0">
            <ThemeSwitcher size="sm" />
          </div>
        </div>

        <div className="pt-3 border-t border-[var(--border-subtle)] space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-[var(--text-primary)]">
              {t('settings.general.themePresetLabel')}
            </span>
            <span className="text-[11px] text-[var(--text-muted)]">
              {t('settings.general.themePresetHint')}
            </span>
          </div>
          <ThemePresetPicker />
        </div>
      </section>

      {/* 界面语言（本地浏览器保存，切换立即生效） */}
      <section className="py-5 space-y-3">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div className="min-w-0">
            <h3 className="text-[13px] font-semibold text-[var(--text-primary)] flex items-center gap-1.5">
              <Languages className="w-4 h-4 text-[var(--text-muted)] shrink-0" />
              <span>{t('settings.general.localeTitle')}</span>
            </h3>
            <p className="mt-1 text-[11.5px] text-[var(--text-muted)] leading-relaxed">
              {t('settings.general.localeDesc')}
            </p>
          </div>
          <div className="shrink-0 max-w-full">
            <LocaleSwitcher size="sm" />
          </div>
        </div>
      </section>

      {/* 浏览器通知 */}
      <NotificationSettingsCard />

      {/* 模型默认配置 */}
      <section className="py-5 space-y-4">
        <div>
          <h3 className="text-[13px] font-semibold text-[var(--text-primary)]">
            {t('settings.general.modelBehaviorTitle')}
          </h3>
          <p className="mt-1 text-[11.5px] text-[var(--text-muted)] leading-relaxed">
            {t('settings.general.modelBehaviorDesc')}
          </p>
          {saveError && (
            <p
              role="alert"
              className="mt-2 flex items-start gap-1.5 text-[11.5px] text-rose-600 dark:text-rose-400"
            >
              <AlertCircle className="w-3.5 h-3.5 mt-0.5 shrink-0" />
              <span>{saveError}</span>
            </p>
          )}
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
          <p className="text-[11px] text-[var(--text-muted)]">{t('settings.general.empty')}</p>
        )}
      </section>
    </div>
  );
};
