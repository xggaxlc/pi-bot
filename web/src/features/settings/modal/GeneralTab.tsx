import React from 'react';
import { AlertCircle, ChevronDown, Languages, Monitor, Sparkles } from 'lucide-react';
import type { SettingSpec, SettingsPayload } from '../../../types';
import { SettingsModelPicker, type SettingsModelOption } from '../../../components/SettingsModelPicker';
import { useI18n } from '../../../lib/i18n';
import { LocaleSwitcher } from '../../../ui/LocaleSwitcher';
import { ThemeSwitcher } from '../../../ui/ThemeSwitcher';
import { SettingControl, displayValue } from '../SettingControl';
import { NotificationSettingsCard } from './NotificationSettingsCard';
import { SettingsPageStack, SettingsSection } from './SettingsSection';
import { getSettingsCopy } from './settingsNavigation';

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
  const { t, tDynamic, locale } = useI18n();
  const copy = getSettingsCopy(locale);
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
            className="w-full h-9 appearance-none px-3 py-1.5 pr-8 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[13px] text-[var(--text-primary)] outline-none focus:border-[var(--border-strong)] cursor-pointer hover:border-[var(--border-strong)] transition-colors duration-150 disabled:opacity-60"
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
    <SettingsPageStack>
      <SettingsSection
        icon={Monitor}
        title={copy.modeTitle}
        description={t('settings.general.themeDesc')}
        action={<ThemeSwitcher size="sm" />}
      />

      <SettingsSection
        icon={Languages}
        title={t('settings.general.localeTitle')}
        description={t('settings.general.localeDesc')}
        action={<LocaleSwitcher size="sm" />}
      />

      <NotificationSettingsCard />

      <SettingsSection
        icon={Sparkles}
        title={t('settings.general.modelBehaviorTitle')}
        description={t('settings.general.modelBehaviorDesc')}
      >
        {saveError && (
          <p
            role="alert"
            className="flex items-start gap-1.5 text-[11.5px] text-rose-600 dark:text-rose-400"
          >
            <AlertCircle className="w-3.5 h-3.5 mt-0.5 shrink-0" />
            <span>{saveError}</span>
          </p>
        )}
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
      </SettingsSection>
    </SettingsPageStack>
  );
};
