import React, { useCallback, useEffect, useState } from 'react';
import { AlertCircle, CheckCircle2, Globe, Loader2, Plus, RefreshCw, Server, Trash2 } from 'lucide-react';
import { api } from '../../lib/api/client';
import { useI18n } from '../../lib/i18n';
import { BrowserExtensionPackageCard } from './BrowserExtensionPackageCard';

/**
 * 设置 → 功能扩展 页里的「浏览器扩展」卡片。
 *
 * 资产/token 绑浏览器资产（不绑单个 Bot）：这里管一键配对（页面授权后把一次性
 * 配对凭证发给扩展）、手动连接、资产列表与撤销。远程浏览器资产额外绑定一台
 * 已登记的远程机器，由平台建立 SSH 反向隧道后再从目标机完成配对。
 */

type TunnelStatus = 'disabled' | 'connecting' | 'established' | 'failed';
type PairingState = 'pending' | 'pairing' | 'paired' | 'failed';

interface BrowserAsset {
  assetId: string;
  label: string;
  connected: boolean;
  createdAt: number;
  lastSeenAt: number;
  revoked: boolean;
  machineId?: string;
  machineName?: string;
  tag?: string;
  enabled?: boolean;
  pairingState?: PairingState;
  tunnelPort?: number;
  tunnelStatus?: TunnelStatus;
  remoteUrl?: string;
  lastError?: string;
}

interface MachineOption {
  id: string;
  name: string;
  enabled: boolean;
}


interface PairResponse {
  ok: boolean;
  error?: string;
}

interface ChromeRuntimeLike {
  sendMessage: (extensionId: string, message: unknown, callback: (resp: PairResponse | undefined) => void) => void;
  lastError?: { message?: string };
}

function chromeRuntime(): ChromeRuntimeLike | undefined {
  const w = window as unknown as { chrome?: { runtime?: ChromeRuntimeLike } };
  return w.chrome?.runtime;
}

async function fetchAssets(): Promise<BrowserAsset[]> {
  const data = await api<{ ok: boolean; assets: BrowserAsset[] }>('/api/ext/status', { cache: 'no-store' });
  return Array.isArray(data.assets) ? data.assets : [];
}

const btnClass =
  'px-3 py-1.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-xs text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-default';

const badgeBase = 'px-1.5 py-0.5 rounded-full text-[10px] font-medium shrink-0';
const badgeTone = {
  ok: 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300',
  info: 'bg-sky-500/10 text-sky-700 dark:text-sky-300',
  warn: 'bg-amber-500/10 text-amber-700 dark:text-amber-300',
  err: 'bg-rose-500/10 text-rose-700 dark:text-rose-300',
  idle: 'bg-[var(--bg-subtle)] text-[var(--text-muted)]',
} as const;

export function BrowserPairingCard() {
  const { t } = useI18n();
  const [assets, setAssets] = useState<BrowserAsset[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [pairing, setPairing] = useState(false);
  const [pairDone, setPairDone] = useState(false);
  const [pairError, setPairError] = useState('');
  const [manualToken, setManualToken] = useState('');
  const [manualBusy, setManualBusy] = useState(false);
  const [revokingId, setRevokingId] = useState('');

  const [machines, setMachines] = useState<MachineOption[]>([]);
  const [machinesLoading, setMachinesLoading] = useState(false);
  const [machinesError, setMachinesError] = useState('');
  const [addOpen, setAddOpen] = useState(false);
  const [addLabel, setAddLabel] = useState('');
  const [addTag, setAddTag] = useState('');
  const [addMachineId, setAddMachineId] = useState('');
  const [addBusy, setAddBusy] = useState(false);
  const [addError, setAddError] = useState('');
  const [remoteError, setRemoteError] = useState('');
  const [busyId, setBusyId] = useState('');
  const [deleteId, setDeleteId] = useState('');
  const [pairAssetId, setPairAssetId] = useState('');
  const [pairMaterial, setPairMaterial] = useState<
    { token: string; wsUrl: string; remoteUrl: string; expiresAt: number } | undefined
  >(undefined);
  const [materialBusy, setMaterialBusy] = useState(false);
  const [materialError, setMaterialError] = useState('');

  const reload = useCallback(async () => {
    setLoading(true);
    setLoadError('');
    try {
      setAssets(await fetchAssets());
    } catch {
      setLoadError(t('settings.browser.loadFailed'));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void reload();
  }, [reload]);

  // 只轮询平台状态（不探测远端机器）；全部远程资产已连接/未在建立中时停止。
  const shouldPollStatus = assets.some(
    (a) => a.machineId && (!a.connected || a.tunnelStatus === 'connecting'),
  );
  useEffect(() => {
    if (!shouldPollStatus) return;
    const timer = window.setInterval(() => {
      void fetchAssets()
        .then(setAssets)
        .catch(() => {});
    }, 3000);
    return () => window.clearInterval(timer);
  }, [shouldPollStatus]);

  const doPair = useCallback(async () => {
    setConfirmOpen(false);
    setPairing(true);
    setPairDone(false);
    setPairError('');
    try {
      const minted = await api<{ ok: boolean; token: string; assetId?: string; extId: string; wsPath: string }>(
        '/api/ext/pairing',
        { method: 'POST', body: { label: '网页一键配对' } },
      );
      const runtime = chromeRuntime();
      if (!runtime) {
        throw new Error('extension not found');
      }
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const wsUrl = `${proto}//${window.location.host}${minted.wsPath}`;
      const resp = await new Promise<PairResponse | undefined>((resolve) => {
        runtime.sendMessage(minted.extId, { type: 'pibext:pair', token: minted.token, wsUrl }, (r) => resolve(r));
      });
      if (!resp?.ok) {
        throw new Error(resp?.error || 'pair rejected');
      }
      for (let i = 0; i < 12; i += 1) {
        await new Promise((r) => setTimeout(r, 500));
        const list = await fetchAssets();
        setAssets(list);
        const target = minted.assetId ? list.find((a) => a.assetId === minted.assetId) : list.find((a) => a.connected);
        if (target?.connected) {
          setPairDone(true);
          return;
        }
      }
      throw new Error('pair timeout');
    } catch {
      setPairError(t('settings.browser.pairFailed'));
    } finally {
      setPairing(false);
    }
  }, [t]);

  const generateManual = useCallback(async () => {
    setManualBusy(true);
    try {
      const minted = await api<{ ok: boolean; token: string }>('/api/ext/pairing-token', {
        method: 'POST',
        body: { label: '手动 token' },
      });
      setManualToken(minted.token);
    } catch {
      setPairError(t('settings.browser.pairFailed'));
    } finally {
      setManualBusy(false);
    }
  }, [t]);

  const revokeAsset = useCallback(
    async (assetId: string) => {
      setRevokingId(assetId);
      try {
        await api(`/api/ext/assets/${encodeURIComponent(assetId)}/revoke`, { method: 'POST' });
        await reload();
      } catch {
        setLoadError(t('settings.browser.loadFailed'));
      } finally {
        setRevokingId('');
      }
    },
    [reload, t],
  );

  const loadMachines = useCallback(async () => {
    setMachinesLoading(true);
    setMachinesError('');
    try {
      const list = await api<MachineOption[]>('/api/environments');
      setMachines(list.filter((m) => m.enabled));
    } catch {
      setMachinesError(t('settings.browser.remoteMachinesFailed'));
    } finally {
      setMachinesLoading(false);
    }
  }, [t]);

  const openAdd = useCallback(() => {
    setAddOpen(true);
    setAddError('');
    setAddLabel('');
    setAddTag('');
    setAddMachineId('');
    void loadMachines();
  }, [loadMachines]);

  const createRemote = useCallback(async () => {
    if (!addLabel.trim()) {
      setAddError(t('settings.browser.remoteNameRequired'));
      return;
    }
    if (!addMachineId) {
      setAddError(t('settings.browser.remoteMachineRequired'));
      return;
    }
    setAddBusy(true);
    setAddError('');
    try {
      await api('/api/ext/assets', {
        method: 'POST',
        body: { label: addLabel.trim(), tag: addTag.trim() || undefined, machineId: addMachineId },
      });
      setAddOpen(false);
      await reload();
    } catch (err) {
      setAddError(err instanceof Error ? err.message : t('settings.browser.remoteAddFailed'));
    } finally {
      setAddBusy(false);
    }
  }, [addLabel, addMachineId, addTag, reload, t]);

  const toggleRemote = useCallback(
    async (asset: BrowserAsset) => {
      setBusyId(asset.assetId);
      setRemoteError('');
      try {
        const action = asset.enabled === false ? 'enable' : 'disable';
        await api(`/api/ext/assets/${encodeURIComponent(asset.assetId)}/${action}`, { method: 'POST' });
        await reload();
      } catch (err) {
        setRemoteError(err instanceof Error ? err.message : t('settings.browser.remoteActionFailed'));
      } finally {
        setBusyId('');
      }
    },
    [reload, t],
  );

  const deleteRemote = useCallback(
    async (asset: BrowserAsset) => {
      setBusyId(asset.assetId);
      setRemoteError('');
      try {
        await api(`/api/ext/assets/${encodeURIComponent(asset.assetId)}`, { method: 'DELETE' });
        if (pairAssetId === asset.assetId) {
          setPairAssetId('');
          setPairMaterial(undefined);
        }
        setDeleteId('');
        await reload();
      } catch (err) {
        setRemoteError(err instanceof Error ? err.message : t('settings.browser.remoteActionFailed'));
      } finally {
        setBusyId('');
      }
    },
    [pairAssetId, reload, t],
  );

  const generateMaterial = useCallback(
    async (assetId: string) => {
      setMaterialBusy(true);
      setMaterialError('');
      setPairMaterial(undefined);
      try {
        const minted = await api<{
          ok: boolean;
          token: string;
          wsUrl: string;
          remoteUrl: string;
          expiresAt: number;
        }>(`/api/ext/assets/${encodeURIComponent(assetId)}/pairing`, { method: 'POST' });
        setPairMaterial({
          token: minted.token,
          wsUrl: minted.wsUrl,
          remoteUrl: minted.remoteUrl,
          expiresAt: minted.expiresAt,
        });
      } catch (err) {
        setMaterialError(err instanceof Error ? err.message : t('settings.browser.remotePairFailed'));
      } finally {
        setMaterialBusy(false);
      }
    },
    [t],
  );

  const tunnelBadge = (status: TunnelStatus | undefined) => {
    switch (status) {
      case 'established':
        return { text: t('settings.browser.remoteTunnelEstablished'), tone: badgeTone.ok };
      case 'connecting':
        return { text: t('settings.browser.remoteTunnelConnecting'), tone: badgeTone.info };
      case 'failed':
        return { text: t('settings.browser.remoteTunnelFailed'), tone: badgeTone.err };
      default:
        return { text: t('settings.browser.remoteTunnelDisabled'), tone: badgeTone.idle };
    }
  };

  const pairingBadge = (state: PairingState | undefined) => {
    switch (state) {
      case 'paired':
        return { text: t('settings.browser.remotePairPaired'), tone: badgeTone.ok };
      case 'pairing':
        return { text: t('settings.browser.remotePairPairing'), tone: badgeTone.info };
      case 'failed':
        return { text: t('settings.browser.remotePairFailed'), tone: badgeTone.err };
      default:
        return { text: t('settings.browser.remotePairPending'), tone: badgeTone.warn };
    }
  };

  const visibleAssets = assets.filter((a) => !a.revoked);
  const pairAsset = assets.find((a) => a.assetId === pairAssetId);
  const pairRemoteUrl = pairAsset?.remoteUrl ?? (pairAsset?.tunnelPort ? `http://127.0.0.1:${pairAsset.tunnelPort}` : '');

  return (
    <section className="pt-5 border-t border-[var(--border-subtle)] space-y-3" data-testid="browser-pairing-card">
      <div>
        <h3 className="text-[13px] font-semibold text-[var(--text-primary)] flex items-center gap-1.5">
          <Globe className="size-4 text-[var(--text-muted)] shrink-0" />
          <span>{t('settings.browser.title')}</span>
        </h3>
        <p className="mt-1 text-xs text-[var(--text-secondary)] leading-relaxed">{t('settings.browser.desc')}</p>
      </div>

      <BrowserExtensionPackageCard />

      <div className="space-y-1.5">
        <div className="text-xs font-medium text-[var(--text-secondary)]">{t('settings.browser.assets')}</div>
        {loading ? (
          <div className="flex items-center gap-2 text-xs text-[var(--text-muted)]">
            <Loader2 className="size-3.5 animate-spin" />
          </div>
        ) : loadError ? (
          <div className="flex items-center gap-2 text-xs">
            <span className="flex items-center gap-1.5 text-rose-600 dark:text-rose-400">
              <AlertCircle className="size-3.5" />
              {loadError}
            </span>
            <button type="button" onClick={() => void reload()} className={btnClass}>
              {t('settings.reload')}
            </button>
          </div>
        ) : visibleAssets.length === 0 ? (
          <p className="text-xs text-[var(--text-muted)]">{t('settings.browser.noAssets')}</p>
        ) : (
          <ul className="space-y-1.5">
            {visibleAssets.map((a) => {
              if (!a.machineId) {
                return (
                  <li
                    key={a.assetId}
                    className="flex items-center gap-2 text-xs rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-2"
                  >
                    <span className="font-medium text-[var(--text-primary)] truncate">{a.label}</span>
                    <span className="text-[var(--text-muted)] shrink-0">
                      {a.connected ? t('settings.browser.connected') : t('settings.browser.disconnected')}
                    </span>
                    {!a.revoked && (
                      <button
                        type="button"
                        disabled={revokingId === a.assetId}
                        onClick={() => void revokeAsset(a.assetId)}
                        className={`${btnClass} ml-auto shrink-0`}
                      >
                        {t('settings.browser.revoke')}
                      </button>
                    )}
                  </li>
                );
              }

              const tunnel = tunnelBadge(a.tunnelStatus);
              const pairingState = pairingBadge(a.pairingState);
              const busy = busyId === a.assetId;
              return (
                <li
                  key={a.assetId}
                  className="text-xs rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-2 space-y-1.5"
                  data-testid={`browser-remote-asset-${a.assetId}`}
                >
                  <div className="flex items-center gap-2 flex-wrap">
                    <Server className="size-3.5 text-[var(--text-muted)] shrink-0" />
                    <span className="font-medium text-[var(--text-primary)] truncate">{a.label}</span>
                    {a.tag && (
                      <span className="px-1.5 py-0.5 rounded-full text-[10px] bg-[var(--bg-subtle)] text-[var(--text-muted)] shrink-0">
                        {a.tag}
                      </span>
                    )}
                    <span className={`${badgeBase} ${a.connected ? badgeTone.ok : badgeTone.idle}`}>
                      {a.connected ? t('settings.browser.remoteConnected') : t('settings.browser.remoteDisconnected')}
                    </span>
                    <span className={`${badgeBase} ${tunnel.tone}`}>{tunnel.text}</span>
                    <span className={`${badgeBase} ${pairingState.tone}`}>{pairingState.text}</span>
                    <div className="ml-auto flex items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void toggleRemote(a)}
                        className={btnClass}
                        data-testid={`browser-remote-toggle-${a.assetId}`}
                      >
                        {a.enabled === false ? t('settings.browser.remoteEnable') : t('settings.browser.remoteDisable')}
                      </button>
                      <button
                        type="button"
                        disabled={busy || a.enabled === false}
                        onClick={() => {
                          setPairAssetId(a.assetId);
                          setPairMaterial(undefined);
                          setMaterialError('');
                        }}
                        className={btnClass}
                        data-testid={`browser-remote-repair-${a.assetId}`}
                      >
                        <RefreshCw className="size-3 inline mr-1" />
                        {t('settings.browser.remoteRepair')}
                      </button>
                      {deleteId === a.assetId ? (
                        <>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void deleteRemote(a)}
                            className={btnClass}
                            data-testid={`browser-remote-delete-confirm-${a.assetId}`}
                          >
                            {t('settings.browser.remoteDeleteConfirm')}
                          </button>
                          <button type="button" disabled={busy} onClick={() => setDeleteId('')} className={btnClass}>
                            {t('settings.browser.cancel')}
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => setDeleteId(a.assetId)}
                          className={btnClass}
                          data-testid={`browser-remote-delete-${a.assetId}`}
                        >
                          <Trash2 className="size-3 inline mr-1" />
                          {t('settings.browser.remoteDelete')}
                        </button>
                      )}
                    </div>
                  </div>
                  <div className="text-[11px] text-[var(--text-muted)] leading-relaxed">
                    {t('settings.browser.remoteMachineLabel')}：{a.machineName || a.machineId}
                    <span className="mx-1.5">·</span>
                    {t('settings.browser.remotePortLabel')}：{a.tunnelPort ?? '—'}
                  </div>
                  {a.lastError && (
                    <p className="flex items-start gap-1.5 text-[11px] text-rose-600 dark:text-rose-400">
                      <AlertCircle className="size-3 mt-0.5 shrink-0" />
                      <span>{a.lastError}</span>
                    </p>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        {remoteError && (
          <p className="flex items-center gap-1.5 text-xs text-rose-600 dark:text-rose-400" data-testid="browser-remote-error">
            <AlertCircle className="size-3.5" />
            {remoteError}
          </p>
        )}
      </div>

      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <div className="text-xs font-medium text-[var(--text-secondary)]">{t('settings.browser.remoteTitle')}</div>
          {!addOpen && (
            <button type="button" onClick={openAdd} className={btnClass} data-testid="browser-remote-add">
              <Plus className="size-3 inline mr-1" />
              {t('settings.browser.addRemote')}
            </button>
          )}
        </div>
        <p className="text-xs text-[var(--text-muted)] leading-relaxed">{t('settings.browser.remoteDesc')}</p>
        {addOpen && (
          <div
            className="rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-3 space-y-2.5"
            data-testid="browser-remote-add-form"
          >
            <div className="grid gap-2 sm:grid-cols-2">
              <label className="space-y-1">
                <span className="block text-[11px] text-[var(--text-secondary)]">{t('settings.browser.remoteName')}</span>
                <input
                  type="text"
                  value={addLabel}
                  onChange={(e) => setAddLabel(e.target.value)}
                  maxLength={60}
                  placeholder={t('settings.browser.remoteNamePlaceholder')}
                  className="w-full px-2.5 py-1.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)]"
                  data-testid="browser-remote-name"
                />
              </label>
              <label className="space-y-1">
                <span className="block text-[11px] text-[var(--text-secondary)]">{t('settings.browser.remoteTag')}</span>
                <input
                  type="text"
                  value={addTag}
                  onChange={(e) => setAddTag(e.target.value)}
                  maxLength={40}
                  placeholder={t('settings.browser.remoteTagPlaceholder')}
                  className="w-full px-2.5 py-1.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)]"
                  data-testid="browser-remote-tag"
                />
              </label>
            </div>
            <label className="space-y-1 block">
              <span className="block text-[11px] text-[var(--text-secondary)]">{t('settings.browser.remoteMachine')}</span>
              <select
                value={addMachineId}
                onChange={(e) => setAddMachineId(e.target.value)}
                className="w-full px-2.5 py-1.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)]"
                data-testid="browser-remote-machine"
                disabled={machinesLoading}
              >
                <option value="">{t('settings.browser.remoteMachinePlaceholder')}</option>
                {machines.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name}
                  </option>
                ))}
              </select>
            </label>
            {machinesLoading && (
              <p className="flex items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
                <Loader2 className="size-3 animate-spin" />
                {t('settings.browser.remoteMachinesLoading')}
              </p>
            )}
            {!machinesLoading && machinesError && (
              <p className="text-[11px] text-rose-600 dark:text-rose-400">{machinesError}</p>
            )}
            {!machinesLoading && !machinesError && machines.length === 0 && (
              <p className="text-[11px] text-[var(--text-muted)]">{t('settings.browser.remoteNoMachines')}</p>
            )}
            {addError && (
              <p className="flex items-center gap-1.5 text-[11px] text-rose-600 dark:text-rose-400">
                <AlertCircle className="size-3.5" />
                {addError}
              </p>
            )}
            <div className="flex gap-2">
              <button
                type="button"
                disabled={addBusy || machinesLoading || machines.length === 0}
                onClick={() => void createRemote()}
                className={btnClass}
                data-testid="browser-remote-save"
              >
                {addBusy ? t('settings.browser.remoteSaving') : t('settings.browser.remoteSave')}
              </button>
              <button type="button" disabled={addBusy} onClick={() => setAddOpen(false)} className={btnClass}>
                {t('settings.browser.cancel')}
              </button>
            </div>
          </div>
        )}
      </div>

      {pairAsset && (
        <div
          className="rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-3 space-y-2.5"
          data-testid="browser-remote-pair-panel"
        >
          <div className="flex items-center justify-between gap-2">
            <p className="text-xs font-medium text-[var(--text-primary)]">
              {t('settings.browser.remotePairTitle')}「{pairAsset.label}」
            </p>
            <button type="button" onClick={() => setPairAssetId('')} className={btnClass}>
              {t('settings.browser.remotePairClose')}
            </button>
          </div>
          {pairRemoteUrl ? (
            <p className="text-xs text-[var(--text-secondary)] leading-relaxed">
              {t('settings.browser.remotePairHint', { url: pairRemoteUrl })}
            </p>
          ) : (
            <p className="text-xs text-[var(--text-muted)]">{t('settings.browser.remoteNoPort')}</p>
          )}
          <div className="space-y-1.5">
            <p className="text-xs text-[var(--text-secondary)]">{t('settings.browser.remotePairManual')}</p>
            <button
              type="button"
              disabled={materialBusy || pairAsset.enabled === false || !pairAsset.tunnelPort}
              onClick={() => void generateMaterial(pairAsset.assetId)}
              className={btnClass}
              data-testid="browser-remote-generate-material"
            >
              {materialBusy ? t('settings.browser.remotePairGenerating') : t('settings.browser.remotePairGenerate')}
            </button>
            {pairMaterial && (
              <div className="space-y-1.5" data-testid="browser-remote-pair-material">
                <input
                  type="text"
                  readOnly
                  value={pairMaterial.wsUrl}
                  className="w-full px-2.5 py-1.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[11px] text-[var(--text-primary)] font-mono"
                  data-testid="browser-remote-ws-url"
                />
                <input
                  type="text"
                  readOnly
                  value={pairMaterial.token}
                  autoComplete="off"
                  className="w-full px-2.5 py-1.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[11px] text-[var(--text-primary)] font-mono"
                  data-testid="browser-remote-pair-token"
                />
                <p className="text-[11px] text-[var(--text-muted)]">{t('settings.browser.remotePairExpires')}</p>
              </div>
            )}
            {materialError && (
              <p className="flex items-center gap-1.5 text-[11px] text-rose-600 dark:text-rose-400">
                <AlertCircle className="size-3.5" />
                {materialError}
              </p>
            )}
          </div>
        </div>
      )}

      {confirmOpen ? (
        <div className="rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-3 space-y-2.5" data-testid="browser-pair-confirm">
          <p className="text-xs text-[var(--text-primary)]">{t('settings.browser.confirmTitle')}</p>
          <div className="flex gap-2">
            <button type="button" disabled={pairing} onClick={() => void doPair()} className={btnClass} data-testid="browser-pair-allow">
              {t('settings.browser.allow')}
            </button>
            <button type="button" disabled={pairing} onClick={() => setConfirmOpen(false)} className={btnClass}>
              {t('settings.browser.cancel')}
            </button>
          </div>
        </div>
      ) : (
        <button
          type="button"
          disabled={pairing}
          onClick={() => {
            setPairDone(false);
            setPairError('');
            setConfirmOpen(true);
          }}
          className={btnClass}
          data-testid="browser-pair-connect"
        >
          {pairing ? t('settings.browser.working') : t('settings.browser.connectThis')}
        </button>
      )}

      {pairDone && (
        <p className="flex items-center gap-1.5 text-xs text-emerald-600 dark:text-emerald-400" data-testid="browser-pair-done">
          <CheckCircle2 className="size-3.5" />
          {t('settings.browser.paired')}
        </p>
      )}
      {pairError && (
        <p className="flex items-center gap-1.5 text-xs text-rose-600 dark:text-rose-400" data-testid="browser-pair-error">
          <AlertCircle className="size-3.5" />
          {pairError}
        </p>
      )}

      <div className="space-y-1.5 pt-1">
        <div className="text-xs font-medium text-[var(--text-secondary)]">{t('settings.browser.manualTitle')}</div>
        <p className="text-xs text-[var(--text-muted)] leading-relaxed">{t('settings.browser.manualDesc')}</p>
        <div className="flex items-center gap-2">
          <input
            type="text"
            readOnly
            value={manualToken}
            placeholder="pbt_…"
            className="flex-1 min-w-0 px-2.5 py-1.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-xs text-[var(--text-primary)] font-mono"
            data-testid="browser-manual-token"
          />
          <button type="button" disabled={manualBusy} onClick={() => void generateManual()} className={btnClass}>
            {t('settings.browser.generate')}
          </button>
        </div>
      </div>
    </section>
  );
}
