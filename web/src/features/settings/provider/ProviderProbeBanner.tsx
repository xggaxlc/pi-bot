import React from 'react';
import { AlertCircle, CheckCircle2, Loader2, Radio } from 'lucide-react';
import type { ProviderProbeResult } from '../../../types';
import { useI18n } from '../../../lib/i18n';
import { isPresetProvider } from '../presetProviders';

interface ProbeStatusBannerProps {
  probeResult: ProviderProbeResult;
  mode: 'preset' | 'custom';
  providerId: string;
  fetchingModels: boolean;
  onFetchModels: () => void;
}

export const ProbeStatusBanner: React.FC<ProbeStatusBannerProps> = ({
  probeResult,
  mode,
  providerId,
  fetchingModels,
  onFetchModels,
}) => {
  const { t } = useI18n();
  return (
  <div
    className={`flex items-center justify-between px-2.5 py-2 rounded-[var(--radius-md)] text-xs font-medium animate-in fade-in ${
      probeResult.ok
        ? 'bg-emerald-50 text-emerald-800 border border-emerald-200 dark:bg-emerald-950/50 dark:text-emerald-300 dark:border-emerald-800/60'
        : 'bg-red-50 text-red-800 border border-red-200 dark:bg-red-950/40 dark:text-red-300 dark:border-red-900/60'
    }`}
  >
    <div className="flex items-center gap-1.5 truncate">
      {probeResult.ok ? (
        <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 flex-shrink-0" />
      ) : (
        <AlertCircle className="w-3.5 h-3.5 text-red-600 dark:text-red-400 flex-shrink-0" />
      )}
      <span className="truncate">
        {probeResult.ok
          ? t('prov.probe.ok', { status: probeResult.status })
          : t('prov.probe.blocked', { err: probeResult.error || `HTTP ${probeResult.status}` })}
      </span>
    </div>
    {probeResult.ok && (
      <div className="flex items-center gap-2 shrink-0 flex-wrap">
        <span className="text-[11px] text-emerald-700 dark:text-emerald-300 whitespace-nowrap">{t('prov.probe.passed')}</span>
        {(mode === 'custom' || !isPresetProvider(providerId)) && (
          <button
            type="button"
            onClick={onFetchModels}
            disabled={fetchingModels}
            className="underline text-[11px] text-emerald-800 dark:text-emerald-200 hover:opacity-80 font-medium cursor-pointer whitespace-nowrap shrink-0"
          >
            {t('prov.probe.fetchModels')}
          </button>
        )}
      </div>
    )}
  </div>
  );
};

interface ProviderModalFooterProps {
  isCreate: boolean;
  canProbe: boolean;
  probing: boolean;
  saving: boolean;
  onProbe: () => void;
  onCancel: () => void;
}

export const ProviderModalFooter: React.FC<ProviderModalFooterProps> = ({
  isCreate,
  canProbe,
  probing,
  saving,
  onProbe,
  onCancel,
}) => {
  const { t } = useI18n();
  return (
  <div className="pt-2.5 border-t border-[var(--border-subtle)] flex items-center justify-between gap-2 shrink-0">
    <button
      type="button"
      onClick={onProbe}
      disabled={probing || saving || !canProbe}
      className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-40 disabled:cursor-not-allowed transition-colors whitespace-nowrap shrink-0 cursor-pointer"
      title={t('prov.probe.btnTitle')}
    >
      {probing ? (
        <>
          <Loader2 className="w-3.5 h-3.5 animate-spin text-[var(--text-muted)] shrink-0" />
          <span>{t('prov.probe.probing')}</span>
        </>
      ) : (
        <>
          <Radio className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
          <span>{t('prov.probe.testBtn')}</span>
        </>
      )}
    </button>

    <div className="flex items-center gap-2">
      <button
        type="button"
        onClick={onCancel}
        className="px-3 py-1.5 rounded-[var(--radius-sm)] text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] transition-colors whitespace-nowrap shrink-0 cursor-pointer"
      >
        {t('common.cancel')}
      </button>
      <button
        type="submit"
        disabled={saving || probing}
        className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-[var(--radius-sm)] bg-[var(--accent-brand)] text-[var(--accent-brand-fg)] text-xs font-medium hover:opacity-90 disabled:opacity-50 transition-opacity shadow-[var(--shadow-xs)] whitespace-nowrap shrink-0 cursor-pointer"
      >
        {saving && <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />}
        <span>{isCreate ? t('prov.probe.saveAdd') : t('prov.probe.saveEdit')}</span>
      </button>
    </div>
  </div>
  );
};
