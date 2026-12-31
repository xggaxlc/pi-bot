import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button, ConfirmDialog, api, copyText, useI18n } from 'pi-bot/client';
import type {
  CcRemoteStatusResponse,
  DoctorResult,
  SshCommandAction,
} from '../shared/types';
import { DoctorSection } from './DoctorSection';
import { VersionStatusBanner, type SwitchErrorState } from './VersionStatusBanner';
import { getCopy } from './i18n';
import {
  buildSavedManagedDraft,
  deriveVersionBannerState,
  draftFromStatus,
  EMPTY_DRAFT,
  formatDoctorTargetLabel,
  formatTemplate,
  isConfigVersionSwitch,
  isDraftDirty,
  mergeDraftWithStatus,
  normalizeDoctorTarget,
  targetsEqual,
  type DraftValues,
} from './versionState';

const API_BASE = '/api/p/cc-remote';

function formatBytes(bytes: number | undefined): string {
  if (!bytes || !Number.isFinite(bytes)) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function isInstallActive(status: CcRemoteStatusResponse | null): boolean {
  const phase = status?.installJob.phase;
  return phase === 'downloading' || phase === 'verifying' || phase === 'installing';
}

interface ApiErrorLike {
  message?: string;
  body?: { error?: string; doctor?: DoctorResult; bots?: Array<{ id: string; name: string }> };
}

function extractApiError(err: unknown, fallback: string): string {
  const e = err as ApiErrorLike | null;
  if (e?.body?.error) return e.body.error;
  if (typeof e?.message === 'string' && e.message) return e.message;
  return fallback;
}

type StatusLoadMode = 'init' | 'poll' | 'manual' | 'sync';
type SaveMode = 'save' | 'switch';

export const CcRemoteTab: React.FC = () => {
  const { locale } = useI18n();
  const copy = useMemo(() => getCopy(locale), [locale]);
  const copyRef = useRef(copy);
  copyRef.current = copy;
  const isEn = locale === 'en';

  const [status, setStatus] = useState<CcRemoteStatusResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [notice, setNotice] = useState<{ kind: 'ok' | 'warn' | 'err'; text: string } | null>(null);
  const [switchError, setSwitchError] = useState<SwitchErrorState | null>(null);
  const [boundBots, setBoundBots] = useState<Array<{ id: string; name: string }>>([]);

  // Draft form state (draftRef stays synchronously up to date for async callbacks).
  const draftRef = useRef<DraftValues>(EMPTY_DRAFT);
  const baselineRef = useRef<DraftValues | null>(null);
  const initializedRef = useRef(false);
  const statusReqSeqRef = useRef(0);
  const draftSyncSeqRef = useRef(0);
  const doctorReqSeqRef = useRef(0);
  const hostInputRef = useRef<HTMLInputElement | null>(null);
  const [draft, setDraft] = useState<DraftValues>(EMPTY_DRAFT);
  const { source, customCommand, host, sshCommand, clearSsh } = draft;

  const replaceDraft = useCallback((next: DraftValues) => {
    draftRef.current = next;
    setDraft(next);
  }, []);

  const updateDraft = useCallback((patch: Partial<DraftValues>) => {
    const next = { ...draftRef.current, ...patch };
    draftRef.current = next;
    setDraft(next);
  }, []);

  // Operations
  const [doctorBusy, setDoctorBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveMode, setSaveMode] = useState<SaveMode | null>(null);
  const [removingBinary, setRemovingBinary] = useState(false);
  const [removingAgent, setRemovingAgent] = useState(false);
  const [doctorResult, setDoctorResult] = useState<DoctorResult | null>(null);
  const [doctorTarget, setDoctorTarget] = useState<DraftValues | null>(null);
  const [copiedKey, setCopiedKey] = useState('');

  // Confirm dialogs
  const [saveConfirmOpen, setSaveConfirmOpen] = useState(false);
  const [switchConfirmOpen, setSwitchConfirmOpen] = useState(false);
  const [deleteBinaryConfirmOpen, setDeleteBinaryConfirmOpen] = useState(false);
  const [removeAgentConfirmOpen, setRemoveAgentConfirmOpen] = useState(false);

  const syncDraftFromStatus = useCallback(
    (res: CcRemoteStatusResponse, prevBase?: DraftValues): boolean => {
      if (!initializedRef.current || !baselineRef.current) {
        const nextBaseline = draftFromStatus(res);
        initializedRef.current = true;
        baselineRef.current = nextBaseline;
        replaceDraft(nextBaseline);
        return false;
      }
      const { merged, nextBaseline, keptDirty } = mergeDraftWithStatus(
        res,
        draftRef.current,
        prevBase ?? baselineRef.current,
      );
      baselineRef.current = nextBaseline;
      replaceDraft(merged);
      return keptDirty;
    },
    [replaceDraft],
  );

  const applyLatestStatus = useCallback((res: CcRemoteStatusResponse) => {
    setStatus(res);
    setLoadError('');
    if (deriveVersionBannerState(res).kind !== 'needs_switch') {
      setSwitchError(null);
    }
  }, []);

  const loadStatus = useCallback(
    async (mode: StatusLoadMode = 'init', syncBase?: DraftValues) => {
      const reqSeq = ++statusReqSeqRef.current;
      const shouldSyncDraft =
        mode === 'manual' ||
        mode === 'sync' ||
        (mode === 'init' && !initializedRef.current);
      const draftSeq = shouldSyncDraft ? ++draftSyncSeqRef.current : null;
      try {
        const res = await api<CcRemoteStatusResponse>(`${API_BASE}/status`, { cache: 'no-store' });
        const isLatestStatus = reqSeq === statusReqSeqRef.current;
        const isLatestDraft = draftSeq !== null && draftSeq === draftSyncSeqRef.current;
        if (!isLatestStatus && !isLatestDraft) return null;
        if (isLatestStatus) {
          applyLatestStatus(res);
        }
        if (isLatestDraft) {
          if (mode === 'init') {
            if (!initializedRef.current) syncDraftFromStatus(res);
            return { res, keptDirty: false };
          }
          const keptDirty = syncDraftFromStatus(res, syncBase);
          if (mode === 'manual') {
            setBoundBots((prev) => (prev.length > 0 ? [] : prev));
            if (keptDirty) {
              setNotice({ kind: 'warn', text: copyRef.current.refreshKeptDraft });
            } else {
              setNotice((prev) => (prev?.kind === 'err' ? null : prev));
            }
          }
          return { res, keptDirty };
        }
        return { res, keptDirty: false };
      } catch (err) {
        if (reqSeq === statusReqSeqRef.current) {
          setLoadError(extractApiError(err, copyRef.current.loadError));
        }
        return null;
      } finally {
        if (reqSeq === statusReqSeqRef.current) setLoading(false);
      }
    },
    [applyLatestStatus, syncDraftFromStatus],
  );

  useEffect(() => {
    void loadStatus('init');
  }, [loadStatus]);

  // Poll install progress while a download/verify/install job is active.
  const installing = isInstallActive(status);
  useEffect(() => {
    if (!installing) return;
    const timer = setInterval(() => {
      void loadStatus('poll');
    }, 500);
    return () => clearInterval(timer);
  }, [installing, loadStatus]);

  const hasExistingSsh = Boolean(status?.agent?.hasSshCommand);
  const draftDirty = isDraftDirty(draft, baselineRef.current, hasExistingSsh);
  const banner = useMemo(() => (status ? deriveVersionBannerState(status) : null), [status]);

  const hostValidationError = useMemo(() => {
    if (!host) return copy.hostErrorEmpty;
    if (host.startsWith('-')) return copy.hostErrorDash;
    if (/\s/.test(host)) return copy.hostErrorWhitespace;
    return '';
  }, [copy.hostErrorDash, copy.hostErrorEmpty, copy.hostErrorWhitespace, host]);

  const managedReady = Boolean(banner?.managedReady);

  const buildConfigPayload = useCallback(
    (snapshot: DraftValues = draftRef.current) => {
      let sshCommandAction: SshCommandAction;
      if (snapshot.clearSsh) {
        sshCommandAction = 'clear';
      } else if (snapshot.sshCommand.trim()) {
        sshCommandAction = 'set';
      } else if (hasExistingSsh) {
        sshCommandAction = 'keep';
      } else {
        sshCommandAction = 'clear';
      }
      return {
        host: snapshot.host,
        source: snapshot.source,
        ...(snapshot.source === 'custom' ? { customCommand: snapshot.customCommand.trim() } : {}),
        sshCommandAction,
        ...(sshCommandAction === 'set' ? { sshCommand: snapshot.sshCommand.trim() } : {}),
      };
    },
    [hasExistingSsh],
  );

  const handleInstall = async () => {
    setNotice(null);
    try {
      await api(`${API_BASE}/install`, { method: 'POST' });
      await loadStatus('poll');
    } catch (err) {
      setNotice({ kind: 'err', text: extractApiError(err, copy.installPhases.error) });
    }
  };

  const handleCancelInstall = async () => {
    try {
      await api(`${API_BASE}/install/cancel`, { method: 'POST' });
      await loadStatus('poll');
    } catch (err) {
      setNotice({ kind: 'err', text: extractApiError(err, copy.loadError) });
    }
  };

  const handleDeleteBinary = async () => {
    if (!status?.installed) return;
    setRemovingBinary(true);
    setNotice(null);
    try {
      const data = await api<{ ok?: boolean; status?: CcRemoteStatusResponse }>(
        `${API_BASE}/binary?version=${encodeURIComponent(status.installed.version)}`,
        { method: 'DELETE' },
      );
      if (data.status) {
        statusReqSeqRef.current += 1;
        applyLatestStatus(data.status);
      } else {
        await loadStatus('poll');
      }
    } catch (err) {
      setNotice({ kind: 'err', text: extractApiError(err, copy.deleteBinaryFailed) });
    } finally {
      setRemovingBinary(false);
      setDeleteBinaryConfirmOpen(false);
    }
  };

  const handleDoctor = async () => {
    if (hostValidationError) return;
    const submittedDraft: DraftValues = { ...draftRef.current };
    const submittedTarget = normalizeDoctorTarget(submittedDraft);
    if (submittedDraft.source === 'managed' && !managedReady) {
      setNotice({ kind: 'err', text: copy.managedNotReady });
      return;
    }
    const doctorSeq = ++doctorReqSeqRef.current;
    setDoctorBusy(true);
    setNotice(null);
    try {
      const data = await api<{ ok?: boolean; doctor?: DoctorResult }>(`${API_BASE}/doctor`, {
        method: 'POST',
        body: buildConfigPayload(submittedDraft),
      });
      if (data.doctor && doctorSeq === doctorReqSeqRef.current) {
        setDoctorResult(data.doctor);
        setDoctorTarget(submittedTarget);
      }
    } catch (err) {
      const body = (err as ApiErrorLike | null)?.body;
      if (body?.doctor && doctorSeq === doctorReqSeqRef.current) {
        setDoctorResult(body.doctor);
        setDoctorTarget(submittedTarget);
      }
      setNotice({ kind: 'err', text: extractApiError(err, copy.doctorFailed) });
    } finally {
      setDoctorBusy(false);
    }
  };

  const executeConfigSave = async (submittedDraft: DraftValues, mode: SaveMode) => {
    const submittedTarget = normalizeDoctorTarget(submittedDraft);
    const savedDoctorTarget: DraftValues = { ...submittedTarget, sshCommand: '', clearSsh: false };
    const wasConfigSwitch = status ? isConfigVersionSwitch(status, submittedDraft) : true;
    const prevActiveVersion = banner?.activeVersion ?? null;
    const pinnedVersion = status?.pinnedVersion ?? '';
    const doctorSeq = ++doctorReqSeqRef.current;
    draftSyncSeqRef.current += 1;
    setSaveConfirmOpen(false);
    setSwitchConfirmOpen(false);
    setSaving(true);
    setSaveMode(mode);
    setNotice(null);
    setSwitchError(null);
    setBoundBots([]);
    try {
      const data = await api<{
        ok?: boolean;
        doctor?: DoctorResult;
        status?: CcRemoteStatusResponse;
      }>(`${API_BASE}/config`, {
        method: 'PUT',
        body: buildConfigPayload(submittedDraft),
      });
      if (data.doctor && doctorSeq === doctorReqSeqRef.current) {
        setDoctorResult(data.doctor);
        setDoctorTarget(savedDoctorTarget);
      }
      let keptDirty = false;
      if (data.status) {
        statusReqSeqRef.current += 1;
        draftSyncSeqRef.current += 1;
        applyLatestStatus(data.status);
        keptDirty = syncDraftFromStatus(data.status, submittedDraft);
      } else {
        const loaded = await loadStatus('sync', submittedDraft);
        keptDirty = loaded?.keptDirty ?? false;
      }
      const savedHost = data.status?.agent?.parsedHost ?? submittedDraft.host;
      const nextPinned = data.status?.pinnedVersion ?? pinnedVersion;
      if (mode === 'switch') {
        setNotice(
          keptDirty
            ? {
                kind: 'warn',
                text: formatTemplate(copy.switchSuccessKeptDraft, { pinned: nextPinned, host: savedHost }),
              }
            : { kind: 'ok', text: formatTemplate(copy.switchSuccess, { pinned: nextPinned }) },
        );
      } else if (keptDirty) {
        setNotice({
          kind: 'warn',
          text: formatTemplate(copy.saveSuccessKeptDraft, { host: savedHost }),
        });
      } else {
        setNotice({
          kind: 'ok',
          text: wasConfigSwitch ? copy.saveSuccess : copy.saveConfigSuccess,
        });
      }
    } catch (err) {
      const body = (err as ApiErrorLike | null)?.body;
      if (body?.doctor && doctorSeq === doctorReqSeqRef.current) {
        setDoctorResult(body.doctor);
        setDoctorTarget(submittedTarget);
      }
      const reason = extractApiError(err, copy.saveFailed);
      if (mode === 'switch') {
        setSwitchError({ reason, activeVersion: prevActiveVersion });
      } else {
        setNotice({ kind: 'err', text: reason });
      }
    } finally {
      setSaving(false);
      setSaveMode(null);
    }
  };

  const handleSaveConfirmed = async () => {
    await executeConfigSave({ ...draftRef.current }, 'save');
  };

  const handleSwitchConfirmed = async () => {
    if (!status || !banner?.canSwitch || !status.agent) return;
    await executeConfigSave(buildSavedManagedDraft(status), 'switch');
  };

  const handleRemoveAgentConfirmed = async () => {
    setRemoveAgentConfirmOpen(false);
    setRemovingAgent(true);
    setNotice(null);
    setSwitchError(null);
    setBoundBots([]);
    try {
      const data = await api<{ ok?: boolean; status?: CcRemoteStatusResponse }>(`${API_BASE}/agent`, {
        method: 'DELETE',
      });
      if (data.status) {
        statusReqSeqRef.current += 1;
        draftSyncSeqRef.current += 1;
        applyLatestStatus(data.status);
        syncDraftFromStatus(data.status);
      } else {
        await loadStatus('sync');
      }
      setNotice({ kind: 'ok', text: copy.engineRemoved });
    } catch (err) {
      const body = (err as ApiErrorLike | null)?.body;
      if (body?.bots) setBoundBots(body.bots);
      setNotice({ kind: 'err', text: extractApiError(err, copy.engineRemoveFailed) });
    } finally {
      setRemovingAgent(false);
    }
  };

  const handleFocusHost = () => {
    const el = hostInputRef.current;
    if (!el) return;
    if (typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
    if (typeof el.focus === 'function') {
      el.focus();
    }
  };

  const handleCopy = async (key: string, text: string) => {
    const ok = await copyText(text);
    if (ok) {
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((prev) => (prev === key ? '' : prev)), 1800);
    }
  };

  const installed = status?.installed ?? null;
  const job = status?.installJob;
  const percent =
    job && job.totalBytes && job.totalBytes > 0
      ? Math.min(100, Math.round((job.bytesDownloaded / job.totalBytes) * 100))
      : 0;

  const isFormSwitch = status ? isConfigVersionSwitch(status, draft) : true;
  const canRunDraft = !hostValidationError && (source === 'custom' ? Boolean(customCommand.trim()) : managedReady);
  const draftLocked = saving || doctorBusy;
  const authCmd = doctorResult?.authLoginHint || status?.authLoginCmdHint || 'cc-remote --host <host> --cli auth login';
  const currentTarget = normalizeDoctorTarget(draft);
  const doctorStale = Boolean(doctorResult && doctorTarget && !targetsEqual(currentTarget, doctorTarget));
  const doctorTargetLabel = doctorTarget
    ? formatDoctorTargetLabel(doctorTarget, copy.doctorTargetSshSet, copy.doctorTargetSshClear)
    : undefined;

  const savedHost = status?.agent?.parsedHost ?? '';
  const switchSshNote = hasExistingSsh ? copy.switchConfirmSshKept : copy.switchConfirmSshDefault;
  const switchConfirmTitle = banner?.activeVersion
    ? formatTemplate(copy.switchConfirmTitle, {
        active: banner.activeVersion,
        pinned: banner.pinnedVersion,
      })
    : formatTemplate(copy.switchConfirmTitleUnknown, { pinned: banner?.pinnedVersion ?? '' });

  const switchConfirmDescription = banner ? (
    <div className="pibot-cc-remote-confirm-body">
      <div>
        {formatTemplate(
          banner.activeVersion ? copy.switchConfirmDesc : copy.switchConfirmDescUnknown,
          {
            active: banner.activeVersion ?? '',
            pinned: banner.pinnedVersion,
            host: savedHost,
            sshNote: switchSshNote,
          },
        )}
      </div>
      {draftDirty && (
        <div
          className="pibot-cc-remote-alert pibot-cc-remote-alert-warn"
          data-testid="cc-remote-switch-dirty-warn"
        >
          {formatTemplate(copy.switchConfirmDirtyWarn, { host: savedHost })}
        </div>
      )}
    </div>
  ) : '';

  const programBadgeText = !installed
    ? copy.notInstalled
    : !installed.exists
      ? copy.statusMissing
      : !installed.executable
        ? copy.statusNotExec
        : installed.platformMismatch
          ? copy.statusMismatch
          : banner?.kind === 'needs_switch'
            ? copy.statusInstalledNotSwitched
            : banner?.kind === 'up_to_date'
              ? copy.statusInUse
              : copy.statusReady;

  return (
    <div className="pibot-cc-remote" data-testid="cc-remote-tab">
      <div className="pibot-cc-remote-header">
        <div>
          <h2 className="pibot-cc-remote-title">{copy.title}</h2>
          <p className="pibot-cc-remote-subtitle">{copy.subtitle}</p>
        </div>
        <Button size="sm" variant="secondary" disabled={loading || saving} onClick={() => void loadStatus('manual')}>
          {copy.refresh}
        </Button>
      </div>

      {loadError && (
        <div className="pibot-cc-remote-alert pibot-cc-remote-alert-err" role="alert">
          {loadError}
        </div>
      )}

      {status && banner && (
        <VersionStatusBanner
          copy={copy}
          status={status}
          banner={banner}
          installing={installing}
          switching={saving && saveMode === 'switch'}
          busy={saving || doctorBusy}
          switchError={switchError}
          onInstall={() => void handleInstall()}
          onRequestSwitch={() => setSwitchConfirmOpen(true)}
          onFocusHost={handleFocusHost}
        />
      )}

      {notice && (
        <div
          className={`pibot-cc-remote-alert ${
            notice.kind === 'ok'
              ? 'pibot-cc-remote-alert-ok'
              : notice.kind === 'warn'
                ? 'pibot-cc-remote-alert-warn'
                : 'pibot-cc-remote-alert-err'
          }`}
          role={notice.kind === 'err' ? 'alert' : 'status'}
        >
          <div>{notice.text}</div>
          {boundBots.length > 0 && (
            <div style={{ marginTop: 6 }}>
              <strong>{copy.boundBotsTitle}</strong>
              <ul className="pibot-cc-remote-bot-list">
                {boundBots.map((bot) => (
                  <li key={bot.id}>{bot.name}</li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}

      {loading && !status && <p className="pibot-cc-remote-muted">{copy.loading}</p>}

      {status && (
        <>
          {/* Section 1: Program status & install */}
          <section className="pibot-cc-remote-card" data-testid="cc-remote-section-program">
            <div className="pibot-cc-remote-section-head">
              <div>
                <h3 className="pibot-cc-remote-section-title">{copy.programTitle}</h3>
                <p className="pibot-cc-remote-muted">{copy.programDesc}</p>
              </div>
              <span
                className={`pibot-cc-remote-badge ${
                  managedReady
                    ? banner?.kind === 'needs_switch'
                      ? 'pibot-cc-remote-badge-warn'
                      : 'pibot-cc-remote-badge-ok'
                    : installed
                      ? 'pibot-cc-remote-badge-err'
                      : 'pibot-cc-remote-badge-warn'
                }`}
              >
                {programBadgeText}
              </span>
            </div>

            {status.warnings.map((w) => (
              <div
                key={`${w.code}-${w.messageEn}`}
                className={`pibot-cc-remote-alert ${w.severity === 'error' ? 'pibot-cc-remote-alert-err' : 'pibot-cc-remote-alert-warn'}`}
              >
                {isEn ? w.messageEn : w.messageZh}
              </div>
            ))}

            {status.platform.translatedFromRosetta && (
              <div className="pibot-cc-remote-alert pibot-cc-remote-alert-info">{copy.rosettaNote}</div>
            )}

            {!status.platform.supported && (
              <div className="pibot-cc-remote-alert pibot-cc-remote-alert-warn">{copy.unsupportedPlatform}</div>
            )}

            <div className="pibot-cc-remote-kv">
              <span className="pibot-cc-remote-kv-label">{copy.platformLabel}</span>
              <span className="pibot-cc-remote-kv-value pibot-cc-remote-mono">
                {status.platform.os}-{status.platform.arch}
                {status.platform.assetName ? ` (${status.platform.assetName})` : ''}
              </span>

              <span className="pibot-cc-remote-kv-label">{copy.pinnedVersionLabel}</span>
              <span className="pibot-cc-remote-kv-value pibot-cc-remote-mono">{status.pinnedVersion}</span>

              <span className="pibot-cc-remote-kv-label">{copy.installedLabel}</span>
              <span className="pibot-cc-remote-kv-value">
                {installed ? `${installed.version} (${installed.os}-${installed.arch})` : copy.notInstalled}
              </span>

              {installed && (
                <>
                  <span className="pibot-cc-remote-kv-label">{copy.pathLabel}</span>
                  <span className="pibot-cc-remote-kv-value pibot-cc-remote-mono">{installed.binaryPath}</span>
                  <span className="pibot-cc-remote-kv-label">{copy.sizeLabel}</span>
                  <span className="pibot-cc-remote-kv-value">{formatBytes(installed.sizeBytes)}</span>
                  <span className="pibot-cc-remote-kv-label">{copy.shaLabel}</span>
                  <span className="pibot-cc-remote-kv-value pibot-cc-remote-mono">
                    {installed.sha256 ? `${installed.sha256.slice(0, 16)}…` : '—'}
                  </span>
                </>
              )}
            </div>

            {job && job.phase !== 'idle' && (
              <div className="pibot-cc-remote-field">
                <div className="pibot-cc-remote-row">
                  <span className="pibot-cc-remote-muted">{copy.installPhases[job.phase]}</span>
                  <span className="pibot-cc-remote-muted pibot-cc-remote-mono">
                    {formatBytes(job.bytesDownloaded)}
                    {job.totalBytes ? ` / ${formatBytes(job.totalBytes)} (${percent}%)` : ''}
                  </span>
                </div>
                {installing && (
                  <div className="pibot-cc-remote-progress-track">
                    <div className="pibot-cc-remote-progress-bar" style={{ width: `${percent}%` }} />
                  </div>
                )}
                {job.error && (
                  <div className={`pibot-cc-remote-alert ${job.phase === 'cancelled' ? 'pibot-cc-remote-alert-warn' : 'pibot-cc-remote-alert-err'}`}>
                    {job.error}
                  </div>
                )}
              </div>
            )}

            <div className="pibot-cc-remote-actions">
              <Button
                size="sm"
                variant="primary"
                disabled={!status.platform.supported || installing || saving}
                onClick={() => void handleInstall()}
              >
                {installing ? copy.installingBtn : installed ? copy.reinstallBtn : copy.installBtn}
              </Button>
              {installing && (
                <Button size="sm" variant="secondary" onClick={() => void handleCancelInstall()}>
                  {copy.cancelInstallBtn}
                </Button>
              )}
              {installed && (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={installing || removingBinary || saving || installed.inUseByAgent}
                  onClick={() => setDeleteBinaryConfirmOpen(true)}
                >
                  {copy.deleteBinaryBtn}
                </Button>
              )}
            </div>
            {installed?.inUseByAgent && (
              <p className="pibot-cc-remote-muted">{copy.deleteBinaryInUse}</p>
            )}
          </section>

          {/* Section 2: Connection config */}
          <section className="pibot-cc-remote-card" data-testid="cc-remote-section-config">
            <div>
              <h3 className="pibot-cc-remote-section-title">{copy.configTitle}</h3>
              <p className="pibot-cc-remote-muted">{copy.configDesc}</p>
            </div>

            {status.agent && (
              <div className="pibot-cc-remote-alert pibot-cc-remote-alert-info">{copy.preserveNote}</div>
            )}

            <div className="pibot-cc-remote-field">
              <span className="pibot-cc-remote-label">{copy.sourceLabel}</span>
              <div className="pibot-cc-remote-source-group" role="radiogroup" aria-label={copy.sourceLabel}>
                <button
                  type="button"
                  role="radio"
                  aria-checked={source === 'managed'}
                  disabled={draftLocked}
                  className={`pibot-cc-remote-source-btn ${source === 'managed' ? 'pibot-cc-remote-source-btn-active' : ''}`}
                  onClick={() => updateDraft({ source: 'managed' })}
                >
                  {copy.sourceManaged}
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={source === 'custom'}
                  disabled={draftLocked}
                  className={`pibot-cc-remote-source-btn ${source === 'custom' ? 'pibot-cc-remote-source-btn-active' : ''}`}
                  onClick={() => updateDraft({ source: 'custom' })}
                >
                  {copy.sourceCustom}
                </button>
              </div>
            </div>

            {source === 'custom' && (
              <div className="pibot-cc-remote-field">
                <label className="pibot-cc-remote-label" htmlFor="cc-remote-custom-path">
                  {copy.customPathLabel}
                </label>
                <input
                  id="cc-remote-custom-path"
                  type="text"
                  className="pibot-cc-remote-input pibot-cc-remote-mono"
                  disabled={draftLocked}
                  placeholder={copy.customPathPlaceholder}
                  value={customCommand}
                  onChange={(e) => updateDraft({ customCommand: e.target.value })}
                />
                <span className="pibot-cc-remote-muted">{copy.customPathHint}</span>
              </div>
            )}

            <div className="pibot-cc-remote-field">
              <label className="pibot-cc-remote-label" htmlFor="cc-remote-host">
                {copy.hostLabel}
              </label>
              <input
                ref={hostInputRef}
                id="cc-remote-host"
                type="text"
                className="pibot-cc-remote-input pibot-cc-remote-mono"
                disabled={draftLocked}
                placeholder={copy.hostPlaceholder}
                value={host}
                onChange={(e) => updateDraft({ host: e.target.value })}
              />
              {host && hostValidationError ? (
                <span className="pibot-cc-remote-alert pibot-cc-remote-alert-err">{hostValidationError}</span>
              ) : (
                <span className="pibot-cc-remote-muted">{copy.hostHint}</span>
              )}
            </div>

            <div className="pibot-cc-remote-field">
              <div className="pibot-cc-remote-row">
                <label className="pibot-cc-remote-label" htmlFor="cc-remote-ssh-cmd">
                  {copy.sshCmdLabel}
                </label>
                {hasExistingSsh && !clearSsh && (
                  <span className="pibot-cc-remote-badge pibot-cc-remote-badge-ok">{copy.sshCmdSetBadge}</span>
                )}
              </div>
              <input
                id="cc-remote-ssh-cmd"
                type="text"
                className="pibot-cc-remote-input pibot-cc-remote-mono"
                disabled={clearSsh || draftLocked}
                placeholder={hasExistingSsh ? copy.sshCmdPlaceholderKeep : copy.sshCmdPlaceholderNew}
                value={sshCommand}
                onChange={(e) => updateDraft({ sshCommand: e.target.value })}
              />
              <span className="pibot-cc-remote-muted">
                {hasExistingSsh ? copy.sshCmdHintExisting : copy.sshCmdHintNew}
              </span>
              {hasExistingSsh && (
                <label className="pibot-cc-remote-check">
                  <input
                    type="checkbox"
                    disabled={draftLocked}
                    checked={clearSsh}
                    onChange={(e) => {
                      updateDraft(
                        e.target.checked
                          ? { clearSsh: true, sshCommand: '' }
                          : { clearSsh: false },
                      );
                    }}
                  />
                  <span>
                    <strong>{copy.sshCmdClearLabel}</strong>
                    <span className="pibot-cc-remote-muted" style={{ display: 'block' }}>{copy.sshCmdClearDesc}</span>
                  </span>
                </label>
              )}
            </div>

            <div className="pibot-cc-remote-actions">
              <Button
                size="sm"
                variant="secondary"
                disabled={!canRunDraft || doctorBusy || saving}
                onClick={() => void handleDoctor()}
              >
                {doctorBusy ? copy.doctorRunning : copy.doctorBtn}
              </Button>
              <Button
                size="sm"
                variant="primary"
                disabled={!canRunDraft || saving || doctorBusy}
                onClick={() => setSaveConfirmOpen(true)}
                data-testid="cc-remote-save-btn"
              >
                {saving ? copy.savingBtn : isFormSwitch ? copy.saveBtn : copy.saveConfigBtn}
              </Button>
            </div>
          </section>

          {/* Section 3: Doctor result */}
          <DoctorSection
            copy={copy}
            doctorResult={doctorResult}
            doctorTargetLabel={doctorTargetLabel}
            doctorStale={doctorStale}
            authCmd={authCmd}
            copiedKey={copiedKey}
            onCopy={(key, text) => void handleCopy(key, text)}
          />

          {/* Section 4: Engine status */}
          <section className="pibot-cc-remote-card" data-testid="cc-remote-section-engine">
            <div className="pibot-cc-remote-section-head">
              <div>
                <h3 className="pibot-cc-remote-section-title">{copy.engineTitle}</h3>
                <p className="pibot-cc-remote-muted">{copy.engineDesc}</p>
              </div>
              {status.agent && (
                <div className="pibot-cc-remote-actions">
                  <span
                    className={`pibot-cc-remote-badge ${status.agent.enabled ? 'pibot-cc-remote-badge-ok' : 'pibot-cc-remote-badge-warn'}`}
                  >
                    {status.agent.enabled ? copy.engineEnabled : copy.engineDisabled}
                  </span>
                  <span className="pibot-cc-remote-badge">
                    {status.agent.connected ? copy.engineConnected : copy.engineDisconnected}
                  </span>
                </div>
              )}
            </div>

            {!status.agent ? (
              <p className="pibot-cc-remote-muted">{copy.engineAbsent}</p>
            ) : (
              <>
                <div className="pibot-cc-remote-kv">
                  <span className="pibot-cc-remote-kv-label">{copy.engineIdLabel}</span>
                  <span className="pibot-cc-remote-kv-value pibot-cc-remote-mono">{status.agent.id}</span>
                  <span className="pibot-cc-remote-kv-label">{copy.engineCommandLabel}</span>
                  <span className="pibot-cc-remote-kv-value pibot-cc-remote-mono">{status.agent.command}</span>
                  <span className="pibot-cc-remote-kv-label">{copy.engineArgsLabel}</span>
                  <span className="pibot-cc-remote-kv-value pibot-cc-remote-mono">
                    {status.agent.args.join(' ') || '—'}
                  </span>
                  <span className="pibot-cc-remote-kv-label">{copy.engineEnvKeysLabel}</span>
                  <span className="pibot-cc-remote-kv-value pibot-cc-remote-mono">
                    {status.agent.envKeys.length > 0 ? status.agent.envKeys.join(', ') : copy.engineEnvEmpty}
                  </span>
                  <span className="pibot-cc-remote-kv-label">{copy.enginePermLabel}</span>
                  <span className="pibot-cc-remote-kv-value pibot-cc-remote-mono">{status.agent.permissionMode}</span>
                  <span className="pibot-cc-remote-kv-label">{copy.engineTimeoutLabel}</span>
                  <span className="pibot-cc-remote-kv-value">{status.agent.timeoutSec}</span>
                  {status.agent.defaultModel && (
                    <>
                      <span className="pibot-cc-remote-kv-label">{copy.engineModelLabel}</span>
                      <span className="pibot-cc-remote-kv-value pibot-cc-remote-mono">{status.agent.defaultModel}</span>
                    </>
                  )}
                  {status.agent.cwd && (
                    <>
                      <span className="pibot-cc-remote-kv-label">{copy.engineCwdLabel}</span>
                      <span className="pibot-cc-remote-kv-value pibot-cc-remote-mono">{status.agent.cwd}</span>
                    </>
                  )}
                </div>

                <div className="pibot-cc-remote-actions">
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={removingAgent}
                    onClick={() => setRemoveAgentConfirmOpen(true)}
                  >
                    {copy.engineRemoveBtn}
                  </Button>
                </div>
              </>
            )}
          </section>
        </>
      )}

      <ConfirmDialog
        open={switchConfirmOpen}
        onOpenChange={setSwitchConfirmOpen}
        title={switchConfirmTitle}
        description={switchConfirmDescription}
        confirmText={copy.switchConfirmBtn}
        cancelText={copy.cancelBtn}
        variant="warning"
        loading={saving}
        onConfirm={() => void handleSwitchConfirmed()}
      />

      <ConfirmDialog
        open={saveConfirmOpen}
        onOpenChange={setSaveConfirmOpen}
        title={isFormSwitch ? copy.saveConfirmTitle : copy.saveConfigConfirmTitle}
        description={isFormSwitch ? copy.saveConfirmDesc : copy.saveConfigConfirmDesc}
        confirmText={copy.saveConfirmBtn}
        cancelText={copy.cancelBtn}
        variant="warning"
        loading={saving}
        onConfirm={() => void handleSaveConfirmed()}
      />

      <ConfirmDialog
        open={deleteBinaryConfirmOpen}
        onOpenChange={setDeleteBinaryConfirmOpen}
        title={copy.deleteBinaryConfirmTitle}
        description={copy.deleteBinaryConfirmDesc}
        confirmText={copy.deleteBinaryConfirmBtn}
        cancelText={copy.cancelBtn}
        variant="danger"
        loading={removingBinary}
        onConfirm={() => void handleDeleteBinary()}
      />

      <ConfirmDialog
        open={removeAgentConfirmOpen}
        onOpenChange={setRemoveAgentConfirmOpen}
        title={copy.engineRemoveConfirmTitle}
        description={copy.engineRemoveConfirmDesc}
        confirmText={copy.engineRemoveConfirmBtn}
        cancelText={copy.cancelBtn}
        variant="danger"
        loading={removingAgent}
        onConfirm={() => void handleRemoveAgentConfirmed()}
      />
    </div>
  );
};
