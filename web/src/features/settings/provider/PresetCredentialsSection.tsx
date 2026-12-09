import React from 'react';
import { ChevronDown } from 'lucide-react';
import type { ProviderSummary } from '../../../types';
import type { PresetProviderMeta } from '../presetProviders';
import { useI18n } from '../../../lib/i18n';
import { ApiKeyField } from './ApiKeyField';

interface PresetCredentialsSectionProps {
  id: string;
  provider?: ProviderSummary | null;
  selectedPreset: PresetProviderMeta | null;
  apiKey: string;
  onApiKeyChange: (value: string) => void;
  showApiKey: boolean;
  onToggleShowApiKey: () => void;
  baseUrl: string;
  onBaseUrlChange: (value: string) => void;
  showAdvancedUrl: boolean;
  onShowAdvancedUrlChange: (show: boolean) => void;
}

export const PresetCredentialsSection: React.FC<PresetCredentialsSectionProps> = ({
  id,
  provider,
  selectedPreset,
  apiKey,
  onApiKeyChange,
  showApiKey,
  onToggleShowApiKey,
  baseUrl,
  onBaseUrlChange,
  showAdvancedUrl,
  onShowAdvancedUrlChange,
}) => {
  const { t } = useI18n();
  const baseUrlInputId = React.useId();
  return (
  <div className="space-y-3 pt-1">
    <ApiKeyField
      label={
        <>
          {t('prov.cred.keyLabel')}<span className="text-red-500">*</span>
        </>
      }
      apiKey={apiKey}
      onApiKeyChange={onApiKeyChange}
      showApiKey={showApiKey}
      onToggleShowApiKey={onToggleShowApiKey}
      placeholder={
        provider?.hasKey
          ? t('prov.custom.keyPhKeep')
          : t('prov.cred.keyPhNew', { name: selectedPreset?.name || id, env: selectedPreset?.envKeyHint || 'ENV_KEY' })
      }
      provider={provider}
    />

    <div className="pt-0.5">
      {!showAdvancedUrl && !baseUrl ? (
        <button
          type="button"
          onClick={() => onShowAdvancedUrlChange(true)}
          className="text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer inline-flex items-center gap-1 transition-colors"
        >
          <span>{t('prov.cred.customUrlBtn')}</span>
          <ChevronDown className="w-3 h-3" />
        </button>
      ) : (
        <div className="space-y-1 animate-in fade-in">
          <div className="flex items-center justify-between text-[11px] text-[var(--text-muted)]">
            <label htmlFor={baseUrlInputId}>{t('prov.cred.baseUrlOpt')}</label>
            <button
              type="button"
              onClick={() => {
                onShowAdvancedUrlChange(false);
                onBaseUrlChange('');
              }}
              className="text-[var(--text-muted)] hover:text-[var(--text-primary)] text-[10.5px] cursor-pointer"
            >
              {t('prov.cred.resetUrlBtn')}
            </button>
          </div>
          <input
            id={baseUrlInputId}
            name="provider-base-url"
            type="text"
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            value={baseUrl}
            onChange={(e) => onBaseUrlChange(e.target.value)}
            placeholder={selectedPreset?.defaultBaseUrl || 'https://...'}
            className="w-full h-8 px-2.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] placeholder:font-sans placeholder:text-[11px] focus:outline-none focus:border-[var(--border-strong)] font-mono"
          />
        </div>
      )}
    </div>
  </div>
  );
};
