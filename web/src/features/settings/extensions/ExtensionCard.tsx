import React, { useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { useI18n } from '../../../lib/i18n';
import { EXTENSION_LOGS_POLL_MS, extensionLogsPollMs } from '../../../lib/pollSchedule';
import type { ExtensionBackupEntry } from '../../../lib/api';
import type { BotConfig, ExtensionScope, ExtensionView } from '../../../types';
import { ExtensionActionBar } from './ExtensionActionBar';
import { ExtensionBackupsPanel } from './ExtensionBackupsPanel';
import { ExtensionConfigEditor } from './ExtensionConfigEditor';
import { ExtensionLogsPanel } from './ExtensionLogsPanel';
import { ExtensionScopeEditor } from './ExtensionScopeEditor';
import { ExtensionToolsList } from './ExtensionToolsList';
import { getExtensionStatusBadge, mergeConfigWithSchema, runtimeLabel, scopeSummary } from './shared';

interface ExtensionCardProps {
  ext: ExtensionView;
  bots: BotConfig[];
  busy: boolean;
  expanded: boolean;
  logs: string[] | undefined;
  logsLoading: boolean;
  backups: ExtensionBackupEntry[] | undefined;
  backupsLoading: boolean;
  confirmingDelete: boolean;
  onToggleExpand: () => void;
  onToggleEnabled: () => void;
  onSaveScope: (scope: ExtensionScope) => void;
  onSaveConfig: (config: Record<string, unknown>) => void;
  onLoadLogs: () => void;
  onLoadBackups: () => void;
  onRollback: (stamp?: string) => void;
  onRequestDelete: (confirm: boolean) => void;
  onConfirmDelete: () => void;
}

export const ExtensionCard: React.FC<ExtensionCardProps> = ({
  ext,
  bots,
  busy,
  expanded,
  logs,
  logsLoading,
  backups,
  backupsLoading,
  confirmingDelete,
  onToggleExpand,
  onToggleEnabled,
  onSaveScope,
  onSaveConfig,
  onLoadLogs,
  onLoadBackups,
  onRollback,
  onRequestDelete,
  onConfirmDelete,
}) => {
  const { t } = useI18n();
  const [scopeDraft, setScopeDraft] = useState<ExtensionScope>(() => ({
    scope: ext.scope.scope,
    bots: [...(ext.scope.bots ?? [])],
    deny: [...(ext.scope.deny ?? [])],
  }));
  const [configDraft, setConfigDraft] = useState<Record<string, unknown>>(() =>
    mergeConfigWithSchema(ext.configSchema, ext.config),
  );
  const [showLogs, setShowLogs] = useState(false);
  const [showBackups, setShowBackups] = useState(false);

  useEffect(() => {
    setScopeDraft({
      scope: ext.scope.scope,
      bots: [...(ext.scope.bots ?? [])],
      deny: [...(ext.scope.deny ?? [])],
    });
  }, [ext.scope]);

  useEffect(() => {
    setConfigDraft(mergeConfigWithSchema(ext.configSchema, ext.config));
  }, [ext.config, ext.configSchema]);

  // 「运行日志」不是一次性快照：面板展开期间按 EXTENSION_LOGS_POLL_MS 轮询，收起即停。
  // 回调用 ref 转一手 —— 上层传下来的是内联箭头（`() => onLoadLogs(ext.id)`），把它当依赖会让定时器
  // 在每次父组件重渲染时重建，轮询就变成「每渲染一次打一次」。
  const onLoadLogsRef = useRef(onLoadLogs);
  onLoadLogsRef.current = onLoadLogs;
  useEffect(() => {
    const visible = typeof document === 'undefined' ? undefined : document.visibilityState === 'visible';
    if (extensionLogsPollMs({ open: showLogs, visible }) === 0) return;
    onLoadLogsRef.current();
    const timer = window.setInterval(() => {
      const stillVisible = typeof document === 'undefined' ? undefined : document.visibilityState === 'visible';
      if (extensionLogsPollMs({ open: true, visible: stillVisible }) === 0) return;
      onLoadLogsRef.current();
    }, EXTENSION_LOGS_POLL_MS);
    return () => window.clearInterval(timer);
  }, [showLogs]);

  const statusMeta = getExtensionStatusBadge(ext.status, t);
  const handleToggleLogs = () => {
    setShowLogs((prev) => !prev);
  };

  const handleToggleBackups = () => {
    const next = !showBackups;
    setShowBackups(next);
    if (next && backups === undefined) onLoadBackups();
  };

  return (
    <div
      data-extension-card={ext.id}
      className="rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden"
    >
      {/* Summary row */}
      <div className="p-3 flex flex-col sm:flex-row sm:items-start justify-between gap-2.5">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={onToggleExpand}
              className="flex items-center gap-1 text-left font-medium text-[13px] text-[var(--text-primary)] hover:underline cursor-pointer"
              aria-expanded={expanded}
            >
              {expanded ? (
                <ChevronDown className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
              ) : (
                <ChevronRight className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
              )}
              <span>{ext.name}</span>
            </button>
            <span className="font-mono text-[10.5px] px-1.5 py-0.5 rounded bg-[var(--bg-elevated)] border border-[var(--border-subtle)] text-[var(--text-muted)]">
              {ext.id}@{ext.version}
            </span>
            {ext.builtin && (
              <span className="text-[10.5px] px-1.5 py-0.5 rounded border bg-sky-500/10 text-sky-700 dark:text-sky-300 border-sky-500/25">
                {t('ext.card.builtin')}
              </span>
            )}
            <span className="text-[10.5px] px-1.5 py-0.5 rounded bg-[var(--bg-elevated)] border border-[var(--border-subtle)] text-[var(--text-secondary)]">
              {runtimeLabel(ext, t)}
            </span>
            <span className={`text-[10.5px] px-1.5 py-0.5 rounded border ${statusMeta.cls}`}>
              {statusMeta.label}
            </span>
          </div>

          {ext.description && (
            <p className="text-[11.5px] text-[var(--text-secondary)] leading-relaxed">{ext.description}</p>
          )}

          {/* Capability chips */}
          <div className="flex flex-wrap items-center gap-1.5 pt-0.5 text-[10.5px] text-[var(--text-muted)]">
            <span>{t('ext.card.scopePrefix')}{scopeSummary(ext.scope, t)}</span>
            {ext.tools.length > 0 && (
              <span className="px-1.5 py-0.5 rounded bg-[var(--bg-elevated)] border border-[var(--border-subtle)]">
                {t('ext.card.toolsCount', { count: ext.tools.length })}
              </span>
            )}
            {ext.ui?.runtimeMetrics && (
              <span className="px-1.5 py-0.5 rounded bg-[var(--bg-elevated)] border border-[var(--border-subtle)]">
                {t('ext.card.metricCard')}
              </span>
            )}
            {ext.ui?.messageFooter && (
              <span className="px-1.5 py-0.5 rounded bg-[var(--bg-elevated)] border border-[var(--border-subtle)]">
                {t('ext.card.footerBar')}
              </span>
            )}
            {ext.ui?.inspectorPanel && (
              <span className="px-1.5 py-0.5 rounded bg-[var(--bg-elevated)] border border-[var(--border-subtle)]">
                {t('ext.card.inspPanel', { title: ext.ui.inspectorPanel.title })}
              </span>
            )}
          </div>

          {ext.error && (
            <div
              role="alert"
              className="mt-1.5 px-2.5 py-1.5 rounded-md bg-rose-500/10 border border-rose-500/25 text-[11px] text-rose-700 dark:text-rose-300 font-mono break-all"
            >
              {ext.error}
            </div>
          )}
        </div>

        {/* Right controls */}
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            disabled={busy}
            onClick={onToggleEnabled}
            className={`px-2.5 py-1 rounded-md border text-[11.5px] font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50 ${
              ext.enabled
                ? 'border-[color-mix(in_srgb,var(--accent-brand)_40%,transparent)] bg-[var(--accent-brand-soft)] text-[var(--text-primary)] hover:bg-[color-mix(in_srgb,var(--accent-brand)_18%,transparent)]'
                : 'border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'
            }`}
          >
            {ext.enabled ? t('ext.card.enabled') : t('ext.card.enable')}
          </button>
          <button
            type="button"
            onClick={onToggleExpand}
            className="px-2.5 py-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[11.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] whitespace-nowrap shrink-0 cursor-pointer transition-colors"
          >
            {expanded ? t('ext.card.collapse') : t('ext.card.cfgLogs')}
          </button>
        </div>
      </div>

      {/* Expanded management panel */}
      {expanded && (
        <div className="border-t border-[var(--border-subtle)] bg-[color-mix(in_srgb,var(--bg-elevated)_40%,transparent)] p-3 space-y-3.5 text-xs">
          <ExtensionToolsList ext={ext} />
          <ExtensionScopeEditor
            ext={ext}
            bots={bots}
            busy={busy}
            scopeDraft={scopeDraft}
            setScopeDraft={setScopeDraft}
            onSaveScope={onSaveScope}
          />
          <ExtensionConfigEditor
            ext={ext}
            busy={busy}
            configDraft={configDraft}
            setConfigDraft={setConfigDraft}
            onSaveConfig={onSaveConfig}
          />
          <ExtensionActionBar
            ext={ext}
            busy={busy}
            showLogs={showLogs}
            showBackups={showBackups}
            confirmingDelete={confirmingDelete}
            onToggleLogs={handleToggleLogs}
            onToggleBackups={handleToggleBackups}
            onRequestDelete={onRequestDelete}
            onConfirmDelete={onConfirmDelete}
          />
          <ExtensionLogsPanel
            showLogs={showLogs}
            logs={logs}
            logsLoading={logsLoading}
            onLoadLogs={onLoadLogs}
          />
          <ExtensionBackupsPanel
            showBackups={showBackups}
            backups={backups}
            backupsLoading={backupsLoading}
            busy={busy}
            onLoadBackups={onLoadBackups}
            onRollback={onRollback}
          />
        </div>
      )}
    </div>
  );
};
