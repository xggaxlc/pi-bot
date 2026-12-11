import React, { useCallback, useEffect, useState } from 'react';
import { AlertCircle, CheckCircle2, Globe, Loader2 } from 'lucide-react';
import { api } from '../../lib/api/client';
import { useI18n } from '../../lib/i18n';

/**
 * 设置 → 功能扩展 页里的「浏览器扩展」卡片。
 *
 * 资产/token 绑浏览器资产（不绑单个 Bot）：这里管一键配对（页面授权后把一次性
 * 配对凭证发给扩展）、手动 token 兜底、资产列表与撤销。写操作审批走平台既有流程。
 */

interface BrowserAsset {
  assetId: string;
  label: string;
  connected: boolean;
  createdAt: number;
  lastSeenAt: number;
  revoked: boolean;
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

  return (
    <section className="pt-5 border-t border-[var(--border-subtle)] space-y-3" data-testid="browser-pairing-card">
      <div>
        <h3 className="text-[13px] font-semibold text-[var(--text-primary)] flex items-center gap-1.5">
          <Globe className="size-4 text-[var(--text-muted)] shrink-0" />
          <span>{t('settings.browser.title')}</span>
        </h3>
        <p className="mt-1 text-xs text-[var(--text-secondary)] leading-relaxed">{t('settings.browser.desc')}</p>
      </div>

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
        ) : assets.length === 0 ? (
          <p className="text-xs text-[var(--text-muted)]">{t('settings.browser.noAssets')}</p>
        ) : (
          <ul className="space-y-1.5">
            {assets.map((a) => (
              <li
                key={a.assetId}
                className="flex items-center gap-2 text-xs rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-2"
              >
                <span className="font-medium text-[var(--text-primary)] truncate">{a.label}</span>
                <span className="text-[var(--text-muted)] shrink-0">
                  {a.revoked
                    ? t('settings.browser.revoked')
                    : a.connected
                      ? t('settings.browser.connected')
                      : t('settings.browser.disconnected')}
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
            ))}
          </ul>
        )}
      </div>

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
        <p className="text-xs text-[var(--text-muted)] leading-relaxed">{t('settings.browser.installHint')}</p>
      </div>
    </section>
  );
}
