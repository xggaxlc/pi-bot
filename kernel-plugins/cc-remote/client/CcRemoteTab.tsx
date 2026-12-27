import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button, ConfirmDialog, api, copyText, useI18n } from 'pi-bot/client';
import type {
  CcRemoteStatusResponse,
  DoctorResult,
  ProgramSource,
  SshCommandAction,
} from '../shared/types';
import { getCopy } from './i18n';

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

export const CcRemoteTab: React.FC = () => {
  const { locale } = useI18n();
  const copy = useMemo(() => getCopy(locale), [locale]);
  const isEn = locale === 'en';

  const [status, setStatus] = useState<CcRemoteStatusResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [notice, setNotice] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [boundBots, setBoundBots] = useState<Array<{ id: string; name: string }>>([]);

  // Draft form state
  const [source, setSource] = useState<ProgramSource>('managed');
  const [customCommand, setCustomCommand] = useState('');
  const [host, setHost] = useState('');
  const [sshCommand, setSshCommand] = useState('');
  const [clearSsh, setClearSsh] = useState(false);
  const initializedRef = useRef(false);

  // Operations
  const [doctorBusy, setDoctorBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [removingBinary, setRemovingBinary] = useState(false);
  const [removingAgent, setRemovingAgent] = useState(false);
  const [doctorResult, setDoctorResult] = useState<DoctorResult | null>(null);
  const [copiedKey, setCopiedKey] = useState('');

  // Confirm dialogs
  const [saveConfirmOpen, setSaveConfirmOpen] = useState(false);
  const [deleteBinaryConfirmOpen, setDeleteBinaryConfirmOpen] = useState(false);
  const [removeAgentConfirmOpen, setRemoveAgentConfirmOpen] = useState(false);

  const hydrateDraft = useCallback((res: CcRemoteStatusResponse) => {
    if (res.agent) {
      setSource(res.agent.source);
      setCustomCommand(res.agent.source === 'custom' ? res.agent.command : '');
      setHost(res.agent.parsedHost);
    } else {
      setSource(res.platform.supported ? 'managed' : 'custom');
    }
    setSshCommand('');
    setClearSsh(false);
  }, []);

  const loadStatus = useCallback(async (syncDraft = false) => {
    try {
      const res = await api<CcRemoteStatusResponse>(`${API_BASE}/status`, { cache: 'no-store' });
      setStatus(res);
      setLoadError('');
      if (!initializedRef.current || syncDraft) {
        initializedRef.current = true;
        hydrateDraft(res);
      }
      return res;
    } catch (err) {
      setLoadError(extractApiError(err, copy.loadError));
      return null;
    } finally {
      setLoading(false);
    }
  }, [copy.loadError, hydrateDraft]);

  useEffect(() => {
    void loadStatus(false);
  }, [loadStatus]);

  // Poll install progress while a download/verify/install job is active.
  const installing = isInstallActive(status);
  useEffect(() => {
    if (!installing) return;
    const timer = setInterval(() => {
      void loadStatus(false);
    }, 500);
    return () => clearInterval(timer);
  }, [installing, loadStatus]);

  const hasExistingSsh = Boolean(status?.agent?.hasSshCommand);

  const hostValidationError = useMemo(() => {
    if (!host) return copy.hostErrorEmpty;
    if (host.startsWith('-')) return copy.hostErrorDash;
    if (/\s/.test(host)) return copy.hostErrorWhitespace;
    return '';
  }, [copy.hostErrorDash, copy.hostErrorEmpty, copy.hostErrorWhitespace, host]);

  const managedReady = Boolean(
    status?.installed?.exists && status.installed.executable && !status.installed.platformMismatch,
  );

  const buildConfigPayload = useCallback(() => {
    let sshCommandAction: SshCommandAction;
    if (clearSsh) {
      sshCommandAction = 'clear';
    } else if (sshCommand.trim()) {
      sshCommandAction = 'set';
    } else if (hasExistingSsh) {
      sshCommandAction = 'keep';
    } else {
      sshCommandAction = 'clear';
    }
    return {
      host,
      source,
      ...(source === 'custom' ? { customCommand: customCommand.trim() } : {}),
      sshCommandAction,
      ...(sshCommandAction === 'set' ? { sshCommand: sshCommand.trim() } : {}),
    };
  }, [clearSsh, customCommand, hasExistingSsh, host, source, sshCommand]);

  const handleInstall = async () => {
    setNotice(null);
    try {
      await api(`${API_BASE}/install`, { method: 'POST' });
      await loadStatus(false);
    } catch (err) {
      setNotice({ kind: 'err', text: extractApiError(err, copy.installPhases.error) });
    }
  };

  const handleCancelInstall = async () => {
    try {
      await api(`${API_BASE}/install/cancel`, { method: 'POST' });
      await loadStatus(false);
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
      if (data.status) setStatus(data.status);
      else await loadStatus(false);
    } catch (err) {
      setNotice({ kind: 'err', text: extractApiError(err, copy.deleteBinaryFailed) });
    } finally {
      setRemovingBinary(false);
      setDeleteBinaryConfirmOpen(false);
    }
  };

  const handleDoctor = async () => {
    if (hostValidationError) return;
    if (source === 'managed' && !managedReady) {
      setNotice({ kind: 'err', text: copy.managedNotReady });
      return;
    }
    setDoctorBusy(true);
    setNotice(null);
    try {
      const data = await api<{ ok?: boolean; doctor?: DoctorResult }>(`${API_BASE}/doctor`, {
        method: 'POST',
        body: buildConfigPayload(),
      });
      if (data.doctor) setDoctorResult(data.doctor);
    } catch (err) {
      const body = (err as ApiErrorLike | null)?.body;
      if (body?.doctor) setDoctorResult(body.doctor);
      setNotice({ kind: 'err', text: extractApiError(err, copy.doctorFailed) });
    } finally {
      setDoctorBusy(false);
    }
  };

  const handleSaveConfirmed = async () => {
    setSaveConfirmOpen(false);
    setSaving(true);
    setNotice(null);
    setBoundBots([]);
    try {
      const data = await api<{
        ok?: boolean;
        doctor?: DoctorResult;
        status?: CcRemoteStatusResponse;
      }>(`${API_BASE}/config`, {
        method: 'PUT',
        body: buildConfigPayload(),
      });
      if (data.doctor) setDoctorResult(data.doctor);
      if (data.status) setStatus(data.status);
      else await loadStatus(false);
      setSshCommand('');
      setClearSsh(false);
      setNotice({ kind: 'ok', text: copy.saveSuccess });
    } catch (err) {
      const body = (err as ApiErrorLike | null)?.body;
      if (body?.doctor) setDoctorResult(body.doctor);
      setNotice({ kind: 'err', text: extractApiError(err, copy.saveFailed) });
    } finally {
      setSaving(false);
    }
  };

  const handleRemoveAgentConfirmed = async () => {
    setRemoveAgentConfirmOpen(false);
    setRemovingAgent(true);
    setNotice(null);
    setBoundBots([]);
    try {
      const data = await api<{ ok?: boolean; status?: CcRemoteStatusResponse }>(`${API_BASE}/agent`, {
        method: 'DELETE',
      });
      if (data.status) setStatus(data.status);
      else await loadStatus(false);
      setNotice({ kind: 'ok', text: copy.engineRemoved });
    } catch (err) {
      const body = (err as ApiErrorLike | null)?.body;
      if (body?.bots) setBoundBots(body.bots);
      setNotice({ kind: 'err', text: extractApiError(err, copy.engineRemoveFailed) });
    } finally {
      setRemovingAgent(false);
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

  const canRunDraft = !hostValidationError && (source === 'custom' ? Boolean(customCommand.trim()) : managedReady);
  const authCmd = doctorResult?.authLoginHint || status?.authLoginCmdHint || 'cc-remote --host <host> --cli auth login';

  return (
    <div className="pibot-cc-remote" data-testid="cc-remote-tab">
      <div className="pibot-cc-remote-header">
        <div>
          <h2 className="pibot-cc-remote-title">{copy.title}</h2>
          <p className="pibot-cc-remote-subtitle">{copy.subtitle}</p>
        </div>
        <Button size="sm" variant="secondary" disabled={loading} onClick={() => void loadStatus(false)}>
          {copy.refresh}
        </Button>
      </div>

      {loadError && (
        <div className="pibot-cc-remote-alert pibot-cc-remote-alert-err" role="alert">
          {loadError}
        </div>
      )}

      {notice && (
        <div
          className={`pibot-cc-remote-alert ${notice.kind === 'ok' ? 'pibot-cc-remote-alert-ok' : 'pibot-cc-remote-alert-err'}`}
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
                    ? 'pibot-cc-remote-badge-ok'
                    : installed
                      ? 'pibot-cc-remote-badge-err'
                      : 'pibot-cc-remote-badge-warn'
                }`}
              >
                {!installed
                  ? copy.notInstalled
                  : !installed.exists
                    ? copy.statusMissing
                    : !installed.executable
                      ? copy.statusNotExec
                      : installed.platformMismatch
                        ? copy.statusMismatch
                        : copy.statusReady}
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
                disabled={!status.platform.supported || installing}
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
                  disabled={installing || removingBinary || installed.inUseByAgent}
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
                  className={`pibot-cc-remote-source-btn ${source === 'managed' ? 'pibot-cc-remote-source-btn-active' : ''}`}
                  onClick={() => setSource('managed')}
                >
                  {copy.sourceManaged}
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={source === 'custom'}
                  className={`pibot-cc-remote-source-btn ${source === 'custom' ? 'pibot-cc-remote-source-btn-active' : ''}`}
                  onClick={() => setSource('custom')}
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
                  placeholder={copy.customPathPlaceholder}
                  value={customCommand}
                  onChange={(e) => setCustomCommand(e.target.value)}
                />
                <span className="pibot-cc-remote-muted">{copy.customPathHint}</span>
              </div>
            )}

            <div className="pibot-cc-remote-field">
              <label className="pibot-cc-remote-label" htmlFor="cc-remote-host">
                {copy.hostLabel}
              </label>
              <input
                id="cc-remote-host"
                type="text"
                className="pibot-cc-remote-input pibot-cc-remote-mono"
                placeholder={copy.hostPlaceholder}
                value={host}
                onChange={(e) => setHost(e.target.value)}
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
                disabled={clearSsh}
                placeholder={hasExistingSsh ? copy.sshCmdPlaceholderKeep : copy.sshCmdPlaceholderNew}
                value={sshCommand}
                onChange={(e) => setSshCommand(e.target.value)}
              />
              <span className="pibot-cc-remote-muted">
                {hasExistingSsh ? copy.sshCmdHintExisting : copy.sshCmdHintNew}
              </span>
              {hasExistingSsh && (
                <label className="pibot-cc-remote-check">
                  <input
                    type="checkbox"
                    checked={clearSsh}
                    onChange={(e) => {
                      setClearSsh(e.target.checked);
                      if (e.target.checked) setSshCommand('');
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
              >
                {saving ? copy.savingBtn : copy.saveBtn}
              </Button>
            </div>
          </section>

          {/* Section 3: Doctor result */}
          <section className="pibot-cc-remote-card" data-testid="cc-remote-section-doctor">
            <div className="pibot-cc-remote-section-head">
              <div>
                <h3 className="pibot-cc-remote-section-title">{copy.doctorTitle}</h3>
                <p className="pibot-cc-remote-muted">{copy.doctorDesc}</p>
              </div>
              {doctorResult && (
                <span
                  className={`pibot-cc-remote-badge ${doctorResult.ok ? 'pibot-cc-remote-badge-ok' : 'pibot-cc-remote-badge-err'}`}
                >
                  {doctorResult.ok ? copy.doctorOk : copy.doctorFail}
                </span>
              )}
            </div>

            {!doctorResult ? (
              <p className="pibot-cc-remote-muted">{copy.doctorEmpty}</p>
            ) : (
              <>
                <div
                  className={`pibot-cc-remote-alert ${doctorResult.ok ? 'pibot-cc-remote-alert-ok' : 'pibot-cc-remote-alert-err'}`}
                >
                  {copy.doctorCategories[doctorResult.category]} ({doctorResult.durationMs}ms)
                </div>
                {doctorResult.sshCommandKeepNote && (
                  <div className="pibot-cc-remote-alert pibot-cc-remote-alert-warn">
                    {copy.doctorKeepSshNote}
                  </div>
                )}
                <div className="pibot-cc-remote-muted pibot-cc-remote-mono">{doctorResult.commandSummary}</div>
                <pre className="pibot-cc-remote-pre">{doctorResult.output}</pre>
              </>
            )}

            <div className="pibot-cc-remote-field">
              <p className="pibot-cc-remote-muted">{copy.authNotePrefix}</p>
              <div className="pibot-cc-remote-cmd-box">
                <span className="pibot-cc-remote-cmd-text">{authCmd}</span>
                <Button size="xs" variant="outline" onClick={() => void handleCopy('auth', authCmd)}>
                  {copiedKey === 'auth' ? copy.copied : copy.copy}
                </Button>
              </div>
            </div>
          </section>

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
        open={saveConfirmOpen}
        onOpenChange={setSaveConfirmOpen}
        title={copy.saveConfirmTitle}
        description={copy.saveConfirmDesc}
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
