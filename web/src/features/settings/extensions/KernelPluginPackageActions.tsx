import React, { useRef, useState } from 'react';
import { AlertCircle, AlertTriangle, ChevronDown, ChevronRight, Download, Upload } from 'lucide-react';
import { DialogShell } from '../../../ui/DialogShell';
import {
  applyKernelPluginDraft,
  exportKernelPluginZip,
  fetchKernelPluginDraftPreview,
  importKernelPluginFromGitHub,
  importKernelPluginZip,
  installKernelPluginDeps,
  testKernelPluginDraft,
} from '../../../lib/api';
import { useI18n } from '../../../lib/i18n';
import type { KernelCreatorImportPackageResult } from '../../../types';
import { kernelClientPluginLoader } from '../../../plugins/clientLoader';
import {
  canApplyPackage,
  canDryRunPackage,
  dependencyEntries,
  describeInstallDepsError,
  describePackageError,
  formatPackageSource,
  hasApplyBackup,
  isApplyLiveLoadFailure,
  isPackageBusy,
  sanitizeZipDownloadName,
  saveBlobAsFile,
  shouldOfferDepsInstall,
  testResultSummary,
  type PackageModalPhase,
} from './kernelPluginPackage';

function syncClientPlugins(): void {
  try {
    void Promise.resolve(kernelClientPluginLoader.sync()).catch(() => {
      // Never mask primary install/error feedback if client bundle sync fails.
    });
  } catch {
    // Ignore synchronous mock/loader throws.
  }
}

export const KernelPluginExportButton: React.FC<{ id: string; disabled?: boolean }> = ({ id, disabled }) => {
  const { t } = useI18n();
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleExport = async () => {
    if (exporting) return;
    setExporting(true);
    setError(null);
    try {
      const { blob, filename } = await exportKernelPluginZip(id);
      saveBlobAsFile(blob, sanitizeZipDownloadName(filename, id));
    } catch (err) {
      setError(describePackageError(err, t('kplug.pkg.exportFail'))[0] ?? t('kplug.pkg.exportFail'));
    } finally {
      setExporting(false);
    }
  };

  return (
    <span className="inline-flex items-center gap-1.5">
      <button
        type="button"
        disabled={Boolean(disabled) || exporting}
        onClick={() => void handleExport()}
        data-kernel-plugin-export={id}
        className="inline-flex items-center gap-1 px-2 py-1 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50 cursor-pointer"
      >
        <Download className="w-3 h-3" />
        <span>{exporting ? t('kplug.pkg.exporting') : t('kplug.pkg.export')}</span>
      </button>
      {error && <span className="text-[10.5px] text-rose-700 dark:text-rose-300">{error}</span>}
    </span>
  );
};

export const KernelPluginUploadButton: React.FC<{
  safeMode: boolean;
  onInstalled: (pluginId?: string) => Promise<void> | void;
}> = ({ safeMode, onInstalled }) => {
  const { t } = useI18n();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [open, setOpen] = useState(false);
  const [phase, setPhase] = useState<PackageModalPhase>('idle');
  const [preview, setPreview] = useState<KernelCreatorImportPackageResult | null>(null);
  const [errorMessages, setErrorMessages] = useState<string[]>([]);
  const [testOutcome, setTestOutcome] = useState<{ ok: boolean; detail: string } | null>(null);
  const [filesOpen, setFilesOpen] = useState(false);
  const [applyNotice, setApplyNotice] = useState<string | null>(null);
  const [applyDone, setApplyDone] = useState(false);
  const [applyNeedsRestart, setApplyNeedsRestart] = useState(false);
  const [depsPromptPhase, setDepsPromptPhase] = useState<'applied_need_deps' | 'apply_failed_deps'>('applied_need_deps');
  const [githubUrl, setGithubUrl] = useState('');

  const resetPreviewState = () => {
    setPreview(null);
    setErrorMessages([]);
    setTestOutcome(null);
    setFilesOpen(false);
    setApplyNotice(null);
    setApplyDone(false);
    setApplyNeedsRestart(false);
    setDepsPromptPhase('applied_need_deps');
  };

  const resetAndOpen = () => {
    setPhase('idle');
    setGithubUrl('');
    resetPreviewState();
    setOpen(true);
  };

  const handleFileChange = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file || isPackageBusy(phase)) return;
    setPhase('uploading');
    resetPreviewState();
    try {
      const result = await importKernelPluginZip(file);
      const { source: _ignoreSource, ...zipPreview } = result;
      setPreview(zipPreview);
      if (!result.ok && result.errors.length > 0) setErrorMessages([]);
      setPhase('preview');
    } catch (err) {
      setErrorMessages(describePackageError(err, t('kplug.pkg.uploadFail')));
      setPhase('idle');
    }
  };

  const handleFetchGitHub = async () => {
    const trimmed = githubUrl.trim();
    if (!trimmed || isPackageBusy(phase)) return;
    setPhase('fetching');
    resetPreviewState();
    try {
      const result = await importKernelPluginFromGitHub(trimmed);
      setPreview(result);
      if (!result.ok && result.errors.length > 0) setErrorMessages([]);
      setPhase('preview');
    } catch (err) {
      setErrorMessages(describePackageError(err, t('kplug.pkg.githubFetchFail')));
      setPhase('idle');
    }
  };

  const extractPayloadCode = (payload: unknown): string | undefined => {
    const body =
      payload && typeof payload === 'object' && 'body' in payload
        ? (payload as { body?: unknown }).body
        : payload;
    return (
      (payload && typeof payload === 'object' && 'code' in payload && typeof (payload as { code?: unknown }).code === 'string'
        ? (payload as { code: string }).code
        : undefined)
      ?? (body && typeof body === 'object' && 'code' in body && typeof (body as { code?: unknown }).code === 'string'
        ? (body as { code: string }).code
        : undefined)
    );
  };

  const handleDraftChanged = async (targetId: string) => {
    setTestOutcome(null);
    setFilesOpen(false);
    setApplyNotice(null);
    setApplyDone(false);
    setApplyNeedsRestart(false);
    try {
      const refreshed = await fetchKernelPluginDraftPreview(targetId);
      const { source: _staleSource, ...withoutStaleSource } = refreshed;
      setPreview(withoutStaleSource);
      setErrorMessages([t('kplug.pkg.draftChangedRefreshed')]);
      setPhase('preview');
    } catch {
      setPreview(null);
      setErrorMessages([t('kplug.pkg.draftChanged')]);
      setPhase('idle');
    }
  };

  const handleTest = async () => {
    if (!preview || !canDryRunPackage(preview, phase, safeMode)) return;
    setPhase('testing');
    setTestOutcome(null);
    try {
      const res = await testKernelPluginDraft({
        id: preview.id,
        dryRunMount: true,
        ...(preview.draftHash ? { draftHash: preview.draftHash } : {}),
      });
      if (res.code === 'draft_changed') {
        await handleDraftChanged(preview.id);
        return;
      }
      setTestOutcome(testResultSummary(res));
      setPhase('preview');
    } catch (err) {
      if (extractPayloadCode(err) === 'draft_changed') {
        await handleDraftChanged(preview.id);
        return;
      }
      setTestOutcome({ ok: false, detail: describePackageError(err, t('kplug.pkg.testFail')).join('; ') });
      setPhase('preview');
    }
  };

  const handleApplyFailure = async (
    targetId: string,
    payload: unknown,
    messages: string[],
  ) => {
    const applyBody =
      payload && typeof payload === 'object' && 'body' in payload
        ? (payload as { body?: unknown }).body
        : payload;
    const applyCode = extractPayloadCode(payload);
    if (applyCode === 'draft_changed') {
      await handleDraftChanged(targetId);
      return;
    }
    // Always resync client bundles on failure so stale UI bundles from an overwritten plugin are cleared.
    syncClientPlugins();
    const msgs = [...messages];
    if (hasApplyBackup(payload)) {
      msgs.push(t('kplug.pkg.applyRollbackHint'));
    }
    setErrorMessages(msgs);
    if (
      isApplyLiveLoadFailure(payload) &&
      shouldOfferDepsInstall((applyBody ?? null) as Parameters<typeof shouldOfferDepsInstall>[0], preview)
    ) {
      setApplyNotice(t('kplug.pkg.appliedLoadFailedNeedDeps', { id: targetId }));
      setDepsPromptPhase('apply_failed_deps');
      setPhase('apply_failed_deps');
    } else {
      setPhase('preview');
    }
    await onInstalled(targetId);
  };

  const handleApply = async () => {
    if (!preview || !canApplyPackage(preview, phase)) return;
    setPhase('applying');
    setErrorMessages([]);
    setApplyNotice(null);
    setApplyNeedsRestart(false);
    try {
      const res = await applyKernelPluginDraft({
        id: preview.id,
        enable: true,
        discardDraft: true,
        ...(preview.draftHash ? { draftHash: preview.draftHash } : {}),
      });
      if (!res.ok) {
        await handleApplyFailure(
          preview.id,
          res,
          res.errors?.length ? res.errors : [t('kplug.pkg.applyFail')],
        );
        return;
      }
      syncClientPlugins();
      await onInstalled(preview.id);
      const inSafeMode = Boolean(res.safeMode || res.reloaded === false);
      if (shouldOfferDepsInstall(res, preview)) {
        setApplyNeedsRestart(inSafeMode);
        setApplyNotice(
          t(inSafeMode ? 'kplug.pkg.appliedNeedDepsSafeMode' : 'kplug.pkg.appliedNeedDeps', {
            id: preview.id,
          }),
        );
        setDepsPromptPhase('applied_need_deps');
        setPhase('applied_need_deps');
      } else {
        setApplyNeedsRestart(inSafeMode);
        if (inSafeMode) {
          setApplyNotice(
            res.backupId
              ? t('kplug.pkg.appliedSafeModeWithBackup', { id: preview.id, backup: res.backupId })
              : t('kplug.pkg.appliedSafeMode', { id: preview.id }),
          );
        } else {
          setApplyNotice(
            res.backupId
              ? t('kplug.pkg.appliedWithBackup', { id: preview.id, backup: res.backupId })
              : t('kplug.pkg.applied', { id: preview.id }),
          );
        }
        setApplyDone(true);
      }
    } catch (err) {
      await handleApplyFailure(preview.id, err, describePackageError(err, t('kplug.pkg.applyFail')));
    }
  };

  const handleInstallDeps = async () => {
    if (!preview || (phase !== 'applied_need_deps' && phase !== 'apply_failed_deps')) return;
    const returnPhase = phase;
    setDepsPromptPhase(returnPhase);
    setPhase('installing_deps');
    setErrorMessages([]);
    setApplyNeedsRestart(false);
    try {
      const res = await installKernelPluginDeps(preview.id, { allowScripts: false });
      syncClientPlugins();
      if (!res.ok || res.plugin?.status === 'error') {
        const fallback = res.plugin?.error?.trim() || t('kplug.depsInstallFail');
        setErrorMessages(describeInstallDepsError(res, fallback));
        setPhase(returnPhase);
        await onInstalled(preview.id);
        return;
      }
      await onInstalled(preview.id);
      const inSafeMode = Boolean(res.safeMode || res.reloaded === false || safeMode);
      const needsRestart = Boolean(res.restartRequired) && !inSafeMode;
      setApplyNeedsRestart(needsRestart || inSafeMode);
      setApplyNotice(
        t(
          inSafeMode
            ? 'kplug.pkg.depsInstalledSafeMode'
            : needsRestart
              ? 'kplug.depsInstalledRestart'
              : 'kplug.pkg.depsReadyAfterInstall',
          { id: preview.id },
        ),
      );
      setApplyDone(true);
    } catch (err) {
      syncClientPlugins();
      setErrorMessages(describeInstallDepsError(err, t('kplug.depsInstallFail')));
      setPhase(returnPhase);
      await onInstalled(preview.id);
    }
  };

  const busy = isPackageBusy(phase);
  const applying = phase === 'applying';
  const testing = phase === 'testing';
  const installingDeps = phase === 'installing_deps';
  const deps = preview ? dependencyEntries(preview) : [];
  const sourceInfo = formatPackageSource(preview?.source);
  const showApplyFooter = phase === 'preview' || phase === 'testing';
  const showDepsFooter = phase === 'applied_need_deps' || phase === 'apply_failed_deps' || phase === 'installing_deps';

  return (
    <>
      <button
        type="button"
        onClick={resetAndOpen}
        data-kernel-plugin-upload-open=""
        className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] transition-colors shrink-0 cursor-pointer"
      >
        <Upload className="w-3.5 h-3.5" />
        <span>{t('kplug.pkg.uploadBtn')}</span>
      </button>
      {open && (
        <DialogShell
          open={open}
          onOpenChange={(next) => {
            if (!next && busy) return;
            if (!next) setOpen(false);
          }}
          title={t('kplug.pkg.modalTitle')}
          description={t('kplug.pkg.modalDesc')}
          maxWidthClassName="max-w-xl"
          hideCloseButton={busy}
          footer={
            <div className="flex items-center justify-end gap-2 flex-wrap w-full">
              {applyDone ? (
                <button
                  type="button"
                  onClick={() => setOpen(false)}
                  className="px-3 py-1.5 rounded-[var(--radius-sm)] bg-[var(--accent-brand)] text-[var(--accent-brand-fg)] text-xs font-medium cursor-pointer"
                >
                  {t('kplug.pkg.done')}
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => setOpen(false)}
                    className="px-3 py-1.5 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] disabled:opacity-50 cursor-pointer"
                  >
                    {showDepsFooter ? t('kplug.pkg.closeForNow') : t('kplug.cancel')}
                  </button>
                  {showDepsFooter && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleInstallDeps()}
                      data-kernel-plugin-upload-install-deps=""
                      className="px-3 py-1.5 rounded-[var(--radius-sm)] bg-[var(--accent-brand)] text-[var(--accent-brand-fg)] text-xs font-medium disabled:opacity-50 cursor-pointer"
                    >
                      {installingDeps
                        ? t('kplug.installingDeps')
                        : depsPromptPhase === 'apply_failed_deps'
                          ? t('kplug.pkg.installDepsAndReload')
                          : t('kplug.pkg.installDepsNow')}
                    </button>
                  )}
                  {showApplyFooter && (
                    <>
                      <button
                        type="button"
                        disabled={busy || !canDryRunPackage(preview, phase, safeMode)}
                        onClick={() => void handleTest()}
                        data-kernel-plugin-upload-test=""
                        title={safeMode ? t('kplug.pkg.safeModeDryRunBlocked') : undefined}
                        className="px-3 py-1.5 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] disabled:opacity-50 cursor-pointer"
                      >
                        {testing ? t('kplug.pkg.testing') : t('kplug.pkg.testBtn')}
                      </button>
                      <button
                        type="button"
                        disabled={!canApplyPackage(preview, phase)}
                        onClick={() => void handleApply()}
                        data-kernel-plugin-upload-apply=""
                        className="px-3 py-1.5 rounded-[var(--radius-sm)] bg-[var(--accent-brand)] text-[var(--accent-brand-fg)] text-xs font-medium disabled:opacity-50 cursor-pointer"
                      >
                        {applying ? t('kplug.pkg.applying') : t('kplug.pkg.applyBtn')}
                      </button>
                    </>
                  )}
                </>
              )}
            </div>
          }
        >
          <div className="space-y-3 text-xs" data-kernel-plugin-upload-modal="">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5 space-y-1.5">
                <div className="font-medium text-[var(--text-primary)]">{t('kplug.pkg.zipSourceTitle')}</div>
                <input
                  ref={inputRef}
                  type="file"
                  accept=".zip,application/zip"
                  disabled={busy}
                  onChange={(e) => void handleFileChange(e)}
                  data-kernel-plugin-upload-input=""
                  className="block w-full text-xs text-[var(--text-secondary)] file:mr-2.5 file:rounded-[var(--radius-sm)] file:border file:border-[var(--border-subtle)] file:bg-[var(--bg-surface-2)] file:px-2.5 file:py-1 file:text-xs file:text-[var(--text-primary)] file:cursor-pointer disabled:opacity-50"
                />
                <p className="text-[11px] text-[var(--text-muted)] leading-relaxed">{t('kplug.pkg.pickHint')}</p>
              </div>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void handleFetchGitHub();
                }}
                data-kernel-plugin-github-form=""
                className="rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5 space-y-1.5"
              >
                <div className="font-medium text-[var(--text-primary)]">{t('kplug.pkg.githubSourceTitle')}</div>
                <div className="flex items-center gap-1.5">
                  <input
                    type="text"
                    inputMode="url"
                    value={githubUrl}
                    disabled={busy}
                    onChange={(e) => setGithubUrl(e.target.value)}
                    placeholder={t('kplug.pkg.githubPlaceholder')}
                    data-kernel-plugin-github-input=""
                    className="min-w-0 flex-1 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] px-2 py-1 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] disabled:opacity-50"
                  />
                  <button
                    type="submit"
                    disabled={busy || !githubUrl.trim()}
                    data-kernel-plugin-github-fetch=""
                    className="shrink-0 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] px-2.5 py-1 text-xs text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-50 cursor-pointer"
                  >
                    {t('kplug.pkg.githubFetchBtn')}
                  </button>
                </div>
                <p className="text-[11px] text-[var(--text-muted)] leading-relaxed">{t('kplug.pkg.githubHint')}</p>
              </form>
            </div>

            {(phase === 'uploading' || phase === 'fetching') && (
              <div role="status" className="rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-[var(--text-secondary)]">
                {phase === 'fetching' ? t('kplug.pkg.githubFetching') : t('kplug.pkg.uploading')}
              </div>
            )}

            {errorMessages.length > 0 && (
              <div role="alert" className="rounded-[var(--radius-md)] border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-rose-700 dark:text-rose-300 space-y-1">
                <div className="flex items-center gap-1.5 font-medium">
                  <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                  <span>{t('kplug.pkg.errorTitle')}</span>
                </div>
                <ul className="list-disc pl-5 space-y-0.5 break-words font-mono text-[11px]">
                  {errorMessages.map((msg, idx) => <li key={idx}>{msg}</li>)}
                </ul>
              </div>
            )}

            {preview && (
              <div className="rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 space-y-2" data-kernel-plugin-upload-preview="">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="font-semibold text-[var(--text-primary)]">{preview.manifest?.name ?? preview.id}</span>
                  <span className="font-mono text-[11px] text-[var(--text-muted)]">
                    {preview.id}@{preview.manifest?.version ?? '?'}
                  </span>
                </div>
                {preview.manifest?.description && (
                  <p className="text-[11.5px] text-[var(--text-secondary)]">{preview.manifest.description}</p>
                )}
                {preview.alreadyInstalled && (
                  <div className="rounded-[var(--radius-sm)] border border-amber-500/35 bg-amber-500/10 px-2.5 py-2 text-[11px] text-amber-800 dark:text-amber-200 space-y-0.5" data-kernel-plugin-upload-overwrite="">
                    <div className="font-medium">
                      {t('kplug.pkg.overwriteWarn', {
                        from: preview.installedVersion ?? '?',
                        to: preview.manifest?.version ?? '?',
                      })}
                    </div>
                    <div>{t('kplug.pkg.overwriteBackupHint')}</div>
                  </div>
                )}
                <div className="text-[11px] text-[var(--text-muted)] space-y-0.5 font-mono">
                  {sourceInfo && (
                    <div data-kernel-plugin-upload-source="" className="break-all">
                      {t('kplug.pkg.sourceLabel')}: {sourceInfo.repo} @ {sourceInfo.ref} ({sourceInfo.shortCommit})
                      {sourceInfo.subdir ? ` · ${t('kplug.pkg.sourceSubdir')}: ${sourceInfo.subdir}` : ''}
                    </div>
                  )}
                  <div>{t('kplug.pkg.entryLabel')}: {preview.manifest?.entry ?? '—'}</div>
                  {preview.manifest?.clientEntry && (
                    <div>{t('kplug.pkg.clientLabel')}: {preview.manifest.clientEntry}</div>
                  )}
                </div>

                {preview.warnings.length > 0 && (
                  <div className="rounded-[var(--radius-sm)] border border-amber-500/30 bg-amber-500/10 px-2.5 py-2 text-[11px] text-amber-800 dark:text-amber-200 space-y-0.5">
                    {preview.warnings.map((w, i) => (
                      <div key={i} className="flex items-start gap-1.5">
                        <AlertTriangle className="w-3 h-3 mt-0.5 shrink-0" />
                        <span>{w}</span>
                      </div>
                    ))}
                  </div>
                )}

                {preview.missingServices && preview.missingServices.length > 0 && (
                  <p className="text-[11px] text-amber-700 dark:text-amber-300">
                    {t('kplug.pkg.missingServicesHint', { services: preview.missingServices.join(', ') })}
                  </p>
                )}

                {deps.length > 0 && (
                  <div className="rounded-[var(--radius-sm)] border border-amber-500/25 bg-amber-500/8 px-2.5 py-2 text-[11px] text-[var(--text-secondary)] space-y-1">
                    <div className="font-medium text-amber-800 dark:text-amber-200">{t('kplug.pkg.depsHint')}</div>
                    <div className="font-mono text-[10.5px]">
                      {deps.map(([name, ver]) => `${name}@${ver}`).join(', ')}
                    </div>
                  </div>
                )}

                {preview && !preview.ok && (
                  <div role="alert" className="rounded-[var(--radius-sm)] border border-rose-500/30 bg-rose-500/10 px-2.5 py-2 text-[11px] text-rose-700 dark:text-rose-300 space-y-0.5">
                    <div className="font-medium">{t('kplug.pkg.staticErrorsTitle')}</div>
                    {preview.errors.map((m, i) => <div key={i} className="font-mono break-words">{m}</div>)}
                  </div>
                )}

                <div>
                  <button
                    type="button"
                    onClick={() => setFilesOpen((v) => !v)}
                    className="inline-flex items-center gap-1 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
                  >
                    {filesOpen ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
                    <span>{t('kplug.pkg.filesToggle', { count: preview.files.length })}</span>
                  </button>
                  {filesOpen && (
                    <ul className="mt-1 max-h-36 overflow-y-auto rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] p-2 font-mono text-[10.5px] text-[var(--text-muted)] space-y-0.5">
                      {preview.files.map((f) => <li key={f}>{f}</li>)}
                    </ul>
                  )}
                </div>
              </div>
            )}

            {testOutcome && (
              <div
                role="status"
                className={`rounded-[var(--radius-md)] border px-3 py-2 text-[11px] ${
                  testOutcome.ok
                    ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                    : 'border-amber-500/35 bg-amber-500/10 text-amber-800 dark:text-amber-200'
                }`}
              >
                <div className="font-medium">
                  {testOutcome.ok
                    ? t('kplug.pkg.testPassed')
                    : t('kplug.pkg.testFailedWarn')}
                </div>
                <div className="font-mono mt-0.5 break-words">{testOutcome.detail}</div>
              </div>
            )}

            {safeMode && (
              <p className="text-[11px] text-amber-700 dark:text-amber-300">{t('kplug.pkg.safeModeApplyHint')}</p>
            )}
            {applyNotice && (
              <div
                role="status"
                className={`rounded-[var(--radius-md)] border px-3 py-2 ${
                  applyDone && !applyNeedsRestart
                    ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                    : 'border-amber-500/35 bg-amber-500/10 text-amber-800 dark:text-amber-200'
                }`}
              >
                {applyNotice}
              </div>
            )}
          </div>
        </DialogShell>
      )}
    </>
  );
};
