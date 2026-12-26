import React from 'react';
import { ChevronDown, Code2, Gauge } from 'lucide-react';
import type { SettingSpec, SettingsPayload } from '../../../types';
import { useI18n } from '../../../lib/i18n';
import { SettingControl, displayValue } from '../SettingControl';
import { SettingsPageStack, SettingsSection } from './SettingsSection';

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
    <SettingsPageStack>
      <SettingsSection icon={Gauge} title={t('settings.limits.title')} description={t('settings.limits.desc')}>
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
      </SettingsSection>

      {onCodemodeScopeChange && (
        <SettingsSection
          icon={Code2}
          title={t('settings.limits.codemodeTitle')}
          description={t('settings.limits.codemodeDesc')}
          action={
            <div className="relative w-full sm:w-52">
              <select
                id="settings-codemode-scope"
                aria-label={t('settings.limits.codemodeTitle')}
                value={codemodeScope}
                disabled={disabled || pluginsDisabled}
                onChange={(e) => onCodemodeScopeChange(e.target.value as 'global' | 'selected' | 'off')}
                className="w-full h-9 appearance-none px-3 pr-8 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[13px] text-[var(--text-primary)] outline-none transition-colors duration-150 hover:border-[var(--border-strong)] focus-visible:border-[var(--border-strong)] focus-visible:ring-2 focus-visible:ring-[color-mix(in_srgb,var(--accent-brand)_30%,transparent)] disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
              >
                <option value="off">{t('settings.limits.codemodeOff')}</option>
                <option value="global">{t('settings.limits.codemodeGlobal')}</option>
                {codemodeScope === 'selected' && <option value="selected">{t('settings.limits.codemodeSelected')}</option>}
              </select>
              <ChevronDown className="w-3.5 h-3.5 text-[var(--text-muted)] absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            </div>
          }
        />
      )}
    </SettingsPageStack>
  );
};
