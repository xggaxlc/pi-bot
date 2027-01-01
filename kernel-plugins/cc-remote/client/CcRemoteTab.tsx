import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button, api, copyText, useI18n } from 'pi-bot/client';
import type { CcRemoteStatusResponse, DoctorResult } from '../shared/types';
import { CcRemoteDialogs } from './CcRemoteDialogs';
import { ConfigSection } from './ConfigSection';
import { DoctorSection } from './DoctorSection';
import { EngineSection } from './EngineSection';
import { extractApiError, isInstallActive, type ApiErrorLike } from './format';
import { ProgramSection } from './ProgramSection';
import { VersionStatusBanner, type SwitchErrorState } from './VersionStatusBanner';
import { getCopy } from './i18n';
import {
  buildConfigPayloadForDraft,
  buildSavedManagedDraft,
  deriveVersionBannerState,
  draftFromStatus,
  EMPTY_DRAFT,
  extractSwitchFailureReason,
  formatDoctorTargetLabel,
  formatTemplate,
  isConfigVersionSwitch,
  isDraftDirty,
  mergeDraftWithStatus,
  normalizeDoctorTarget,
  programBadgeLabel,
  targetsEqual,
  type DraftValues,
} from './versionState';

const API_BASE = '/api/p/cc-remote';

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
  const { source, customCommand, host } = draft;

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
    (snapshot: DraftValues = draftRef.current) => buildConfigPayloadForDraft(snapshot, hasExistingSsh),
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
        setSwitchError({ reason: extractSwitchFailureReason(err, copy), activeVersion: prevActiveVersion });
        await loadStatus('poll');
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
    el?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
    el?.focus?.();
  };

  const handleCopy = async (key: string, text: string) => {
    const ok = await copyText(text);
    if (ok) {
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((prev) => (prev === key ? '' : prev)), 1800);
    }
  };

  const isFormSwitch = status ? isConfigVersionSwitch(status, draft) : true;
  const canRunDraft = !hostValidationError && (source === 'custom' ? Boolean(customCommand.trim()) : managedReady);
  const draftLocked = saving || doctorBusy;
  const authCmd = doctorResult?.authLoginHint || status?.authLoginCmdHint || 'cc-remote --host <host> --cli auth login';
  const currentTarget = normalizeDoctorTarget(draft);
  const doctorStale = Boolean(doctorResult && doctorTarget && !targetsEqual(currentTarget, doctorTarget));
  const doctorTargetLabel = doctorTarget
    ? formatDoctorTargetLabel(doctorTarget, copy.doctorTargetSshSet, copy.doctorTargetSshClear)
    : undefined;
  const programBadgeText = programBadgeLabel(status?.installed ?? null, banner?.kind, copy);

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
          <ProgramSection
            copy={copy}
            status={status}
            bannerKind={banner?.kind}
            isEn={isEn}
            managedReady={managedReady}
            installing={installing}
            saving={saving}
            removingBinary={removingBinary}
            programBadgeText={programBadgeText}
            onInstall={() => void handleInstall()}
            onCancelInstall={() => void handleCancelInstall()}
            onRequestDeleteBinary={() => setDeleteBinaryConfirmOpen(true)}
          />

          <ConfigSection
            copy={copy}
            hasAgent={Boolean(status.agent)}
            hasExistingSsh={hasExistingSsh}
            draft={draft}
            draftLocked={draftLocked}
            hostValidationError={hostValidationError}
            hostInputRef={hostInputRef}
            canRunDraft={canRunDraft}
            doctorBusy={doctorBusy}
            saving={saving}
            isFormSwitch={isFormSwitch}
            onUpdateDraft={updateDraft}
            onDoctor={() => void handleDoctor()}
            onRequestSave={() => setSaveConfirmOpen(true)}
          />

          <DoctorSection
            copy={copy}
            doctorResult={doctorResult}
            doctorTargetLabel={doctorTargetLabel}
            doctorStale={doctorStale}
            authCmd={authCmd}
            copiedKey={copiedKey}
            onCopy={(key, text) => void handleCopy(key, text)}
          />

          <EngineSection
            copy={copy}
            agent={status.agent}
            removingAgent={removingAgent}
            onRequestRemoveAgent={() => setRemoveAgentConfirmOpen(true)}
          />
        </>
      )}

      <CcRemoteDialogs
        copy={copy}
        activeVersion={banner?.activeVersion ?? null}
        pinnedVersion={banner?.pinnedVersion ?? status?.pinnedVersion ?? ''}
        savedHost={status?.agent?.parsedHost ?? ''}
        hasExistingSsh={hasExistingSsh}
        draftDirty={draftDirty}
        isFormSwitch={isFormSwitch}
        saving={saving}
        removingBinary={removingBinary}
        removingAgent={removingAgent}
        switchConfirmOpen={switchConfirmOpen}
        saveConfirmOpen={saveConfirmOpen}
        deleteBinaryConfirmOpen={deleteBinaryConfirmOpen}
        removeAgentConfirmOpen={removeAgentConfirmOpen}
        onSwitchConfirmOpenChange={setSwitchConfirmOpen}
        onSaveConfirmOpenChange={setSaveConfirmOpen}
        onDeleteBinaryConfirmOpenChange={setDeleteBinaryConfirmOpen}
        onRemoveAgentConfirmOpenChange={setRemoveAgentConfirmOpen}
        onSwitchConfirmed={handleSwitchConfirmed}
        onSaveConfirmed={handleSaveConfirmed}
        onDeleteBinaryConfirmed={handleDeleteBinary}
        onRemoveAgentConfirmed={handleRemoveAgentConfirmed}
      />
    </div>
  );
};
