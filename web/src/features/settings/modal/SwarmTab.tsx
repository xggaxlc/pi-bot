import React from 'react';
import type { SettingSpec, SettingsPayload } from '../../../types';
import { useI18n } from '../../../lib/i18n';
import { SettingControl, displayValue } from '../SettingControl';

interface SwarmTabProps {
  specs: SettingSpec[];
  drafts: Record<string, string | boolean>;
  sources?: SettingsPayload['sources'];
  disabled: boolean;
  onDraftChange: (key: string, next: string | boolean) => void;
}

export const SwarmTab: React.FC<SwarmTabProps> = ({
  specs,
  drafts,
  sources,
  disabled,
  onDraftChange,
}) => {
  const { t } = useI18n();
  return (
    <div className="divide-y divide-[var(--border-subtle)]">
      <div className="py-5 first:pt-0 space-y-4">
        <div>
          <h3 className="text-[13px] font-semibold text-[var(--text-primary)]">{t('settings.swarm.title')}</h3>
          <p className="mt-1 text-[11.5px] text-[var(--text-muted)] leading-relaxed">
            {t('settings.swarm.desc')}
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
          <p className="text-[11px] text-[var(--text-muted)]">{t('settings.swarm.empty')}</p>
        )}
      </div>
    </div>
  );
};
