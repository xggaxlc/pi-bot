import React from 'react';
import { ChevronDown } from 'lucide-react';
import type { SettingSpec, SettingsPayload } from '../../../types';
import { useI18n } from '../../../lib/i18n';
import { SettingControl, displayValue } from '../SettingControl';

interface LimitsTabProps {
  specs: SettingSpec[];
  drafts: Record<string, string | boolean>;
  sources?: SettingsPayload['sources'];
  disabled: boolean;
  onDraftChange: (key: string, next: string | boolean) => void;
  codemodeScope?: 'global' | 'selected' | 'off';
  pluginsDisabled?: boolean;
  onCodemodeScopeChange?: (scope: 'global' | 'selected' | 'off') => void;
}

export const LimitsTab: React.FC<LimitsTabProps> = ({
  specs,
  drafts,
  sources,
  disabled,
  onDraftChange,
  codemodeScope = 'off',
  pluginsDisabled = false,
  onCodemodeScopeChange,
}) => {
  const { t } = useI18n();
  return (
  <div className="divide-y divide-[var(--border-subtle)]">
    <div className="py-5 first:pt-0 space-y-4">
      <div>
        <h3 className="text-[13px] font-semibold text-[var(--text-primary)]">{t('settings.limits.title')}</h3>
        <p className="mt-1 text-[11.5px] text-[var(--text-muted)] leading-relaxed">
          {t('settings.limits.desc')}
        </p>
      </div>
      <div className="space-y-4">
        {specs.map((spec) => (
          <SettingControl
            key={spec.key}
            spec={spec}
            draft={drafts[spec.key] ?? displayValue(spec, spec.default)}
            overridden={sources?.[spec.key] === 'global'}
            disabled={disabled}
            onChange={(next) => onDraftChange(spec.key, next)}
          />
        ))}
      </div>
      {specs.length === 0 && (
        <p className="text-[11px] text-[var(--text-muted)]">{t('settings.limits.empty')}</p>
      )}
    </div>

    {onCodemodeScopeChange && (
      <div className="py-5 last:pb-0 space-y-3">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
          <div>
            <label htmlFor="settings-codemode-scope" className="text-[13px] font-semibold text-[var(--text-primary)]">
              {t('settings.limits.codemodeTitle')}
            </label>
            <p className="mt-1 text-[11.5px] text-[var(--text-muted)] leading-relaxed">
              {t('settings.limits.codemodeDesc')}
            </p>
          </div>
          <div className="relative flex-shrink-0 sm:w-52">
            <select
              id="settings-codemode-scope"
              value={codemodeScope}
              disabled={disabled || pluginsDisabled}
              onChange={(e) => onCodemodeScopeChange(e.target.value as 'global' | 'selected' | 'off')}
              className="w-full h-8 appearance-none px-3 pr-8 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)] outline-none transition-colors hover:border-[var(--border-strong)] focus-visible:border-[var(--border-strong)] focus-visible:ring-2 focus-visible:ring-[var(--border-subtle)] disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
            >
              <option value="off">{t('settings.limits.codemodeOff')}</option>
              <option value="global">{t('settings.limits.codemodeGlobal')}</option>
              {codemodeScope === 'selected' && <option value="selected">{t('settings.limits.codemodeSelected')}</option>}
            </select>
            <ChevronDown className="w-3.5 h-3.5 text-[var(--text-muted)] absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          </div>
        </div>
      </div>
    )}
  </div>
  );
};
