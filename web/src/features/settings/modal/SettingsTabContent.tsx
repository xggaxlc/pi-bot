import React, { Suspense, lazy } from 'react';
import { AlertCircle } from 'lucide-react';
import type { BotConfig, BotTemplateSummary } from '../../../types';
import { useI18n } from '../../../lib/i18n';
import { KeyedSlot } from '../../../plugins';
import { TabSkeleton } from './TabSkeleton';
import { GeneralTab } from './GeneralTab';
import { ContextTab } from './ContextTab';
import { LimitsTab } from './LimitsTab';
import { SwarmTab } from './SwarmTab';
import { DataTab } from './DataTab';
import type { useSettingsForm } from './useSettingsForm';

const ProvidersTab = lazy(() => import('../ProvidersTab').then((m) => ({ default: m.ProvidersTab })));
const EnvironmentsTab = lazy(() => import('../EnvironmentsTab').then((m) => ({ default: m.EnvironmentsTab })));
const McpTab = lazy(() => import('../McpTab').then((m) => ({ default: m.McpTab })));
const AcpTab = lazy(() => import('../AcpTab').then((m) => ({ default: m.AcpTab })));
const BrowserTab = lazy(() => import('../BrowserTab').then((m) => ({ default: m.BrowserTab })));
const ExtensionsTab = lazy(() => import('../ExtensionsTab').then((m) => ({ default: m.ExtensionsTab })));
const SecurityTab = lazy(() => import('../SecurityTab').then((m) => ({ default: m.SecurityTab })));
const SkillsTab = lazy(() => import('../SkillsTab').then((m) => ({ default: m.SkillsTab })));
const TemplatesPanel = lazy(() => import('../TemplatesPanel').then((m) => ({ default: m.TemplatesPanel })));
const AboutTab = lazy(() => import('../AboutTab').then((m) => ({ default: m.AboutTab })));
const ScheduleTab = lazy(() => import('../ScheduleTab').then((m) => ({ default: m.ScheduleTab })));
const UsageTab = lazy(() => import('../UsageTab').then((m) => ({ default: m.UsageTab })));
const TransferTab = lazy(() => import('../../transfer/TransferTab').then((m) => ({ default: m.TransferTab })));

interface SettingsTabContentProps {
  form: ReturnType<typeof useSettingsForm>;
  activeBot?: BotConfig | null;
  activePluginTabId?: string | null;
  templates: BotTemplateSummary[];
  onTemplatesChanged?: () => void | Promise<void>;
  onProvidersChanged?: () => void | Promise<void>;
  onUseTemplate?: (template: BotTemplateSummary) => void;
}

export const SettingsTabContent: React.FC<SettingsTabContentProps> = ({
  form,
  activeBot,
  activePluginTabId = null,
  templates,
  onTemplatesChanged,
  onProvidersChanged,
  onUseTemplate,
}) => {
  const { t } = useI18n();
  const { tab } = form;

  if (activePluginTabId) {
    return (
      <KeyedSlot
        name="app.settings.tab"
        slotKey={activePluginTabId}
        slotProps={{ activeBot: activeBot ?? null, bots: form.bots }}
      />
    );
  }

  if (tab === 'providers') {
    return (
      <Suspense fallback={<TabSkeleton label={t('settings.skeleton.providers')} />}>
        <ProvidersTab
          onProvidersChanged={async () => {
            if (onProvidersChanged) await onProvidersChanged();
            form.reloadModels();
          }}
        />
      </Suspense>
    );
  }
  if (tab === 'environments') {
    return (
      <Suspense fallback={<TabSkeleton label={t('settings.skeleton.environments')} />}>
        <EnvironmentsTab />
      </Suspense>
    );
  }
  if (tab === 'mcp') {
    return (
      <Suspense fallback={<TabSkeleton label={t('settings.skeleton.mcp')} />}>
        <McpTab />
      </Suspense>
    );
  }
  if (tab === 'acp') {
    return (
      <Suspense fallback={<TabSkeleton label={t('settings.skeleton.acp')} />}>
        <AcpTab />
      </Suspense>
    );
  }
  if (tab === 'browser') {
    return (
      <Suspense fallback={<TabSkeleton label={t('settings.skeleton.browser')} />}>
        <BrowserTab />
      </Suspense>
    );
  }
  if (tab === 'extensions') {
    return (
      <Suspense fallback={<TabSkeleton label={t('settings.skeleton.extensions')} />}>
        <ExtensionsTab bots={form.bots} />
      </Suspense>
    );
  }
  if (tab === 'skills') {
    return (
      <Suspense fallback={<TabSkeleton label={t('settings.skeleton.skills')} />}>
        <SkillsTab botId={activeBot?.id ?? null} />
      </Suspense>
    );
  }
  if (tab === 'templates') {
    return (
      <Suspense fallback={<TabSkeleton label={t('settings.skeleton.templates')} />}>
        <TemplatesPanel
          templates={templates}
          onUseTemplate={(template) => {
            form.handoffRef.current = true;
            onUseTemplate?.(template);
          }}
          onChanged={() => void onTemplatesChanged?.()}
        />
      </Suspense>
    );
  }
  if (tab === 'schedule') {
    return (
      <Suspense fallback={<TabSkeleton label={t('settings.skeleton.schedule')} />}>
        <ScheduleTab bots={form.bots} />
      </Suspense>
    );
  }
  if (tab === 'usage') {
    return (
      <Suspense fallback={<TabSkeleton label={t('settings.skeleton.usage')} />}>
        <UsageTab bots={form.bots} />
      </Suspense>
    );
  }
  if (tab === 'transfer') {
    return (
      <Suspense fallback={<TabSkeleton label={t('settings.skeleton.transfer')} />}>
        <TransferTab bots={form.bots} onImported={form.reloadBots} />
      </Suspense>
    );
  }
  if (tab === 'about') {
    return (
      <Suspense fallback={<TabSkeleton label={t('settings.skeleton.about')} />}>
        <AboutTab />
      </Suspense>
    );
  }
  if (form.loading && !form.payload) {
    return <div className="h-full flex items-center justify-center text-[var(--text-muted)]">{t('settings.reading')}</div>;
  }
  if (form.loadError) {
    return (
      <div className="h-full flex flex-col items-center justify-center gap-2 text-center">
        <AlertCircle className="w-4 h-4 text-rose-500" />
        <p className="text-[12px] text-rose-600 dark:text-rose-400">{form.loadError}</p>
        <button
          type="button"
          onClick={() => void form.load()}
          className="px-3 py-1.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[11.5px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)] whitespace-nowrap shrink-0 cursor-pointer transition-colors"
        >
          {t('settings.reload')}
        </button>
      </div>
    );
  }
  if (tab === 'context') {
    return (
      <ContextTab
        specByKey={form.specByKey}
        advancedSpecs={form.advancedContextSpecs}
        drafts={form.drafts}
        sources={form.payload?.sources}
        overrideModels={form.overrideModels}
        overrideDrafts={form.overrideDrafts}
        savedModelCompaction={form.payload?.modelCompaction ?? {}}
        triggerTokens={form.triggerTokens}
        activeWindow={form.activeWindow}
        disabled={form.saving || form.loading}
        onDraftChange={form.setDraft}
        onOverrideChange={form.setOverrideDraft}
      />
    );
  }
  if (tab === 'limits') {
    return (
      <LimitsTab
        specs={form.limitSpecs}
        drafts={form.drafts}
        sources={form.payload?.sources}
        disabled={form.saving || form.loading}
        onDraftChange={form.setDraft}
        codemodeScope={form.codemodeScope}
        pluginsDisabled={!form.pluginsLoaded}
        onCodemodeScopeChange={form.setCodemodeScope}
      />
    );
  }
  if (tab === 'swarm') {
    return (
      <SwarmTab
        specs={form.swarmSpecs}
        drafts={form.drafts}
        sources={form.payload?.sources}
        disabled={form.saving || form.loading}
        onDraftChange={form.setDraft}
      />
    );
  }
  if (tab === 'general') {
    return (
      <GeneralTab
        specs={form.generalSpecs}
        drafts={form.drafts}
        sources={form.payload?.sources}
        models={form.models}
        disabled={form.saving || form.loading}
        onDraftChange={form.saveSetting}
        saveError={form.settingSaveError}
      />
    );
  }
  if (tab === 'security') {
    return (
      <Suspense fallback={<TabSkeleton label={t('settings.skeleton.security')} />}>
        <SecurityTab
          policy={form.securityPayload?.policy ?? null}
          presets={form.securityPayload?.presets ?? null}
          loading={form.securityLoading}
          error={form.securityError}
          saving={form.securitySaving}
          saveError={form.securitySaveError}
          disabled={form.securitySaving}
          onSave={(next) => void form.saveSecurity(next)}
          onRetry={() => void form.loadSecurity()}
        />
      </Suspense>
    );
  }
  return (
    <DataTab
      specs={form.dataSpecs}
      drafts={form.drafts}
      sources={form.payload?.sources}
      disabled={form.saving || form.loading}
      onDraftChange={form.setDraft}
      uploadsUsage={form.uploadsUsage}
      uploadsUsageError={form.uploadsUsageError}
      onReloadUploadsUsage={() => void form.loadUploadsUsage()}
      backupState={form.backupState}
      backupError={form.backupError}
      backupList={form.backupList}
      backupListError={form.backupListError}
      onDeleteBackup={form.deleteBackup}
      trash={form.trash}
      trashError={form.trashError}
      restoring={form.restoring}
      onReloadMaintenance={() => void form.loadMaintenance()}
      onRestoreFromTrash={(dirname) => void form.restoreFromTrash(dirname)}
    />
  );
};
