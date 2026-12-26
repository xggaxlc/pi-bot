import React from 'react';
import { Network } from 'lucide-react';
import type { SettingSpec, SettingsPayload } from '../../../types';
import { useI18n } from '../../../lib/i18n';
import { SettingControl, displayValue } from '../SettingControl';
import { SettingsPageStack, SettingsSection } from './SettingsSection';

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
    <SettingsPageStack>
      <SettingsSection icon={Network} title={t('settings.swarm.title')} description={t('settings.swarm.desc')}>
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
      </SettingsSection>
    </SettingsPageStack>
  );
};
