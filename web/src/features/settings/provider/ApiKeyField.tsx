import React from 'react';
import { SecretInput } from '../../../components/SecretInput';
import { useI18n } from '../../../lib/i18n';
import type { ProviderSummary } from '../../../types';

interface ApiKeyFieldProps {
  label: React.ReactNode;
  apiKey: string;
  onApiKeyChange: (value: string) => void;
  showApiKey: boolean;
  onToggleShowApiKey: () => void;
  placeholder: string;
  provider?: ProviderSummary | null;
  badgeClassName?: string;
}

export const ApiKeyField: React.FC<ApiKeyFieldProps> = ({
  label,
  apiKey,
  onApiKeyChange,
  showApiKey,
  onToggleShowApiKey,
  placeholder,
  provider,
  badgeClassName = 'text-[10.5px]',
}) => {
  const { t } = useI18n();
  const inputId = React.useId();
  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-1 mb-1">
        <label htmlFor={inputId} className="text-xs font-medium text-[var(--text-secondary)]">
          {label}
        </label>
        {provider?.hasKey && (
          <span
            className={`${badgeClassName} text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/50 px-2 py-0.5 rounded-full border border-emerald-200/60 dark:border-emerald-800/60 font-medium whitespace-nowrap shrink-0`}
          >
            {provider.apiKeyEnv ? t('prov.key.envBadge', { env: provider.apiKeyEnv }) : t('prov.key.maskBadge', { mask: provider.apiKeyMask ?? '' })}
          </span>
        )}
      </div>
      <SecretInput
        id={inputId}
        name="provider-api-key"
        value={apiKey}
        onChange={onApiKeyChange}
        placeholder={placeholder}
        toggleLabel=" API Key"
        revealed={showApiKey}
        onRevealedChange={onToggleShowApiKey}
        className="w-full h-8 pl-2.5 pr-8 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] placeholder:font-sans placeholder:text-[11px] focus:outline-none focus:border-[var(--border-strong)] transition-all font-mono"
      />
    </div>
  );
};
