import React, { Suspense, lazy } from 'react';
import { ChevronDown } from 'lucide-react';
import type { SettingSpec, SettingsPayload } from '../../../types';
import { SettingControl, displayValue, triggerSummary } from '../SettingControl';
import { useI18n } from '../../../lib/i18n';
import { TabSkeleton } from './TabSkeleton';

const ModelCompactionTable = lazy(() =>
  import('../ModelCompactionTable').then((m) => ({ default: m.ModelCompactionTable })),
);

interface ContextTabProps {
  specByKey: Map<string, SettingSpec>;
  advancedSpecs: SettingSpec[];
  drafts: Record<string, string | boolean>;
  sources?: SettingsPayload['sources'];
  overrideModels: string[];
  overrideDrafts: Record<string, string>;
  savedModelCompaction: Record<string, number>;
  triggerTokens: number;
  activeWindow: number | undefined;
  disabled: boolean;
  onDraftChange: (key: string, next: string | boolean) => void;
  onOverrideChange: (modelKey: string, next: string) => void;
}

export const ContextTab: React.FC<ContextTabProps> = ({
  specByKey,
  advancedSpecs,
  drafts,
  sources,
  overrideModels,
  overrideDrafts,
  savedModelCompaction,
  triggerTokens,
  activeWindow,
  disabled,
  onDraftChange,
  onOverrideChange,
}) => {
  const { t } = useI18n();
  const renderSetting = (spec: SettingSpec) => (
    <SettingControl
      key={spec.key}
      spec={spec}
      draft={drafts[spec.key] ?? displayValue(spec, spec.default)}
      overridden={sources?.[spec.key] === 'global'}
      disabled={disabled}
      onChange={(next) => onDraftChange(spec.key, next)}
    />
  );

  return (
    <div className="divide-y divide-[var(--border-subtle)]">
      <section className="py-5 first:pt-0 space-y-3.5">
        <div>
          <h3 className="text-[13px] font-semibold text-[var(--text-primary)]">{t('settings.context.title')}</h3>
          <p className="mt-1 text-[11.5px] text-[var(--text-muted)] leading-relaxed">
            {t('settings.context.desc')}
          </p>
        </div>

        {specByKey.has('compaction.enabled') && renderSetting(specByKey.get('compaction.enabled')!)}

        {specByKey.has('compaction.triggerTokens') && (
          <div className="space-y-1.5">
            {renderSetting(specByKey.get('compaction.triggerTokens')!)}
            <p className="rounded-[var(--radius-md)] bg-[var(--bg-surface)] border border-[var(--border-subtle)] px-2.5 py-1.5 text-[10.5px] text-[var(--text-secondary)] leading-relaxed">
              {triggerSummary(triggerTokens, activeWindow)}
            </p>
          </div>
        )}

        {advancedSpecs.length > 0 && (
          <details className="group rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
            <summary className="flex items-center gap-1.5 px-3 py-2 text-[11.5px] font-medium text-[var(--text-secondary)] cursor-pointer select-none list-none">
              <ChevronDown className="w-3.5 h-3.5 transition-transform group-open:rotate-180" />
              {t('settings.context.advanced')}
            </summary>
            <div className="px-3 pb-3 pt-1 space-y-3">
              {advancedSpecs.map(renderSetting)}
            </div>
          </details>
        )}
      </section>

      <section className="py-5 last:pb-0 space-y-3">
        <div>
          <h3 className="text-[13px] font-semibold text-[var(--text-primary)]">{t('settings.context.perModelTitle')}</h3>
          <p className="mt-1 text-[11.5px] text-[var(--text-muted)] leading-relaxed">
            {t('settings.context.perModelDesc')}
          </p>
        </div>
        <Suspense fallback={<TabSkeleton label={t('settings.skeleton.models')} />}>
          <ModelCompactionTable
            models={overrideModels}
            drafts={overrideDrafts}
            saved={savedModelCompaction}
            globalTokens={triggerTokens}
            disabled={disabled}
            onChange={onOverrideChange}
          />
        </Suspense>
      </section>
    </div>
  );
};
