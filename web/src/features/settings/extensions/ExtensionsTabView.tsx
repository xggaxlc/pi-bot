import React from 'react';
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  GitBranch,
  Loader2,
  Puzzle,
  RefreshCw,
  Shield,
  Upload,
} from 'lucide-react';
import type { ExtensionsTabViewProps } from './types';
import { useI18n } from '../../../lib/i18n';
import { ExtensionCard } from './ExtensionCard';
import { GitImportForm } from './GitImportForm';

export const ExtensionsTabView: React.FC<ExtensionsTabViewProps> = ({
  extensions,
  bots,
  safeMode,
  loading,
  reloading,
  importing,
  importingSource = null,
  gitImportOpen = false,
  gitImportError = null,
  busyExtId,
  error,
  notice,
  expandedIds,
  logsByExtId,
  logsLoadingId,
  backupsByExtId,
  backupsLoadingId,
  confirmDeleteId,
  onReload,
  onTriggerImport,
  onToggleGitImport,
  onImportGit,
  onDismissGitError,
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
  const anyImporting = importing || importingSource !== null;
  const importingZip = importingSource ? importingSource === 'zip' : importing;
  const importingGit = importingSource ? importingSource === 'git' : importing;

  return (
  <div className="space-y-3" data-extensions-tab>
    {/* Top Description & Action Header */}
    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 pb-2.5 border-b border-[var(--border-subtle)]">
      <div>
        <h2 className="text-sm font-semibold text-[var(--text-primary)] tracking-tight flex items-center gap-1.5">
          <Puzzle className="w-4 h-4 text-[var(--text-secondary)]" />
          <span>{t('ext.tab.title')}</span>
        </h2>
        <p className="text-[11.5px] text-[var(--text-muted)] mt-0.5 leading-relaxed">
          {t('ext.tab.desc')}
        </p>
      </div>

      <div className="flex items-center gap-2 shrink-0">
        <button
          type="button"
          onClick={onReload}
          disabled={reloading || loading}
          className="p-1.5 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          title={t('ext.tab.rescanTitle')}
          aria-label={t('ext.tab.rescanTitle')}
        >
          <RefreshCw className={`w-3.5 h-3.5 ${reloading ? 'animate-spin' : ''}`} />
        </button>
        {onToggleGitImport && (
          <button
            type="button"
            onClick={onToggleGitImport}
            disabled={anyImporting}
            aria-expanded={gitImportOpen}
            className="px-3 py-1.5 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:bg-[var(--bg-hover)] text-[var(--text-primary)] text-xs font-medium flex items-center gap-1.5 transition-colors disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
          >
            {importingGit ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <GitBranch className="w-3.5 h-3.5" />}
            <span>{importingGit ? t('ext.tab.importing') : t('ext.tab.importGit')}</span>
          </button>
        )}
        <button
          type="button"
          onClick={onTriggerImport}
          disabled={anyImporting}
          className="px-3 py-1.5 rounded-[var(--radius-sm)] bg-[var(--accent-brand)] hover:opacity-90 text-[var(--accent-brand-fg)] text-xs font-medium flex items-center gap-1.5 shadow-[var(--shadow-xs)] transition-opacity disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
        >
          {importingZip ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Upload className="w-3.5 h-3.5" />}
          <span>{importingZip ? t('ext.tab.importing') : t('ext.tab.importZip')}</span>
        </button>
      </div>
    </div>

    {/* Collapsible Git URL import form */}
    {gitImportOpen && onImportGit && onToggleGitImport && (
      <GitImportForm
        importing={importingGit}
        error={gitImportError}
        onDismissError={onDismissGitError}
        onSubmit={onImportGit}
        onCancel={onToggleGitImport}
      />
    )}

    {/* Safe mode warning */}
    {safeMode && (
      <div
        role="status"
        data-extensions-safe-mode
        className="p-2.5 rounded-[var(--radius-lg)] bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-900/60 flex items-start gap-2 text-amber-800 dark:text-amber-300 text-xs"
      >
        <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
        <div>
          <div className="font-medium">{t('ext.tab.safeTitle')}</div>
          <div className="text-[11px] opacity-90 mt-0.5">
            {t('ext.tab.safeDesc')}
          </div>
        </div>
      </div>
    )}

    {/* Security & Approval boundary note */}
    <div className="px-3 py-2 rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[color-mix(in_srgb,var(--bg-elevated)_60%,transparent)] flex items-start gap-2 text-[11px] text-[var(--text-muted)] leading-relaxed">
      <Shield className="w-3.5 h-3.5 shrink-0 mt-0.5 text-[var(--text-secondary)]" />
      <span>
        {t('ext.tab.securityNote')}
      </span>
    </div>

    {/* Error & Notice alerts */}
    {error && (
      <div
        role="alert"
        className="p-2.5 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/60 rounded-[var(--radius-lg)] flex items-center justify-between gap-2 text-red-700 dark:text-red-300 text-xs"
      >
        <div className="flex items-center gap-2">
          <AlertCircle className="w-4 h-4 shrink-0" />
          <span>{error}</span>
        </div>
        <button
          type="button"
          onClick={onReload}
          className="underline hover:no-underline font-medium text-xs shrink-0 cursor-pointer"
        >
          {t('common.retry')}
        </button>
      </div>
    )}

    {notice && (
      <div
        role="status"
        className="p-2.5 bg-emerald-50 dark:bg-emerald-950/35 border border-emerald-200 dark:border-emerald-900/60 rounded-[var(--radius-lg)] flex items-center gap-2 text-emerald-700 dark:text-emerald-300 text-xs"
      >
        <CheckCircle2 className="w-4 h-4 shrink-0" />
        <span>{notice}</span>
      </div>
    )}

    {/* List / Loading / Empty */}
    {loading && extensions.length === 0 ? (
      <div className="py-10 flex items-center justify-center gap-2 text-xs text-[var(--text-muted)]">
        <Loader2 className="w-4 h-4 animate-spin" />
        <span>{t('ext.tab.loading')}</span>
      </div>
    ) : extensions.length === 0 ? (
      <div
        data-extensions-empty
        className="py-10 px-4 rounded-[var(--radius-lg)] border border-dashed border-[var(--border-subtle)] bg-[var(--bg-surface)] text-center space-y-2"
      >
        <Puzzle className="w-6 h-6 mx-auto text-[var(--text-muted)] opacity-70" />
        <div className="text-xs font-medium text-[var(--text-primary)]">{t('ext.tab.emptyTitle')}</div>
        <p className="text-[11.5px] text-[var(--text-muted)] max-w-md mx-auto leading-relaxed">
          {t('ext.tab.emptyDesc')}
        </p>
      </div>
    ) : (
      <div className="space-y-2.5">
        {extensions.map((ext) => (
          <ExtensionCard
            key={ext.id}
            ext={ext}
            bots={bots}
            busy={busyExtId === ext.id}
            expanded={Boolean(expandedIds[ext.id])}
            logs={logsByExtId[ext.id]}
            logsLoading={logsLoadingId === ext.id}
            backups={backupsByExtId[ext.id]}
            backupsLoading={backupsLoadingId === ext.id}
            confirmingDelete={confirmDeleteId === ext.id}
            onToggleExpand={() => onToggleExpand(ext.id)}
            onToggleEnabled={() => onToggleEnabled(ext)}
            onSaveScope={(scope) => onSaveScope(ext.id, scope)}
            onSaveConfig={(config) => onSaveConfig(ext.id, config)}
            onLoadLogs={() => onLoadLogs(ext.id)}
            onLoadBackups={() => onLoadBackups(ext.id)}
            onRollback={(stamp) => onRollback(ext.id, stamp)}
            onRequestDelete={(confirm) => onRequestDelete(confirm ? ext.id : null)}
            onConfirmDelete={() => onConfirmDelete(ext.id)}
          />
        ))}
      </div>
    )}
  </div>
  );
};
