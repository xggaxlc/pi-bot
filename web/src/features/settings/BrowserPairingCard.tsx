import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AlertCircle, Globe, Loader2, RefreshCw } from 'lucide-react';
import { api } from '../../lib/api/client';
import { formatShortDateTime, useI18n } from '../../lib/i18n';
import { BrowserExtensionPackageCard } from './BrowserExtensionPackageCard';
import {
  becameVisible,
  browserAssetShortCode,
  shouldAutoRefresh,
  sortBrowserAssets,
  type BrowserAsset,
} from './browserAssets';

/**
 * 设置 → 浏览器：安装包下载 + 已连接浏览器管理。
 *
 * 连接入口只有扩展弹窗里的「登录 pi-bot」（地址 + 登录密码）；本页展示全部未撤销的
 * 浏览器（连接状态、来源、上次连接时间），支持手动/回到页面时刷新、撤销与清理未连接记录。
 */

interface BrowserStatusResponse {
  ok: boolean;
  assets: BrowserAsset[];
}

const btnClass =
  'px-3 py-1.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-xs text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-default';

const iconBtnClass =
  'inline-flex items-center justify-center size-7 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-default';

const statusDot = 'w-2.5 h-2.5 rounded-full shrink-0';

export function BrowserPairingCard() {
  const { t, locale } = useI18n();
  const [assets, setAssets] = useState<BrowserAsset[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [revokingId, setRevokingId] = useState('');
  const [cleanupOpen, setCleanupOpen] = useState(false);
  const [cleanupBusy, setCleanupBusy] = useState(false);
  const [cleanupError, setCleanupError] = useState('');
  const lastAutoRefreshAt = useRef(0);

  const reload = useCallback(async () => {
    setLoading(true);
    setLoadError('');
    try {
      const data = await api<BrowserStatusResponse>('/api/ext/status', { cache: 'no-store' });
      setAssets(Array.isArray(data.assets) ? data.assets : []);
    } catch {
      setLoadError(t('settings.browser.loadFailed'));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    lastAutoRefreshAt.current = Date.now();
    void reload();
  }, [reload]);

  useEffect(() => {
    if (typeof document === 'undefined' || typeof window === 'undefined') return;
    let visibility = document.visibilityState;
    const autoRefresh = () => {
      const now = Date.now();
      if (!shouldAutoRefresh(lastAutoRefreshAt.current, now)) return;
      lastAutoRefreshAt.current = now;
      void reload();
    };
    const onVisibilityChange = () => {
      const next = document.visibilityState;
      if (becameVisible(visibility, next)) autoRefresh();
      visibility = next;
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('focus', autoRefresh);
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('focus', autoRefresh);
    };
  }, [reload]);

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

  const cleanupDisconnected = useCallback(async () => {
    setCleanupBusy(true);
    setCleanupError('');
    try {
      await api('/api/ext/assets/cleanup-disconnected', { method: 'POST' });
      setCleanupOpen(false);
      await reload();
    } catch {
      setCleanupError(t('settings.browser.cleanupFailed'));
    } finally {
      setCleanupBusy(false);
    }
  }, [reload, t]);

  const visibleAssets = sortBrowserAssets(assets.filter((a) => !a.revoked));
  const disconnectedCount = visibleAssets.filter((a) => !a.connected).length;

  const sourceLabel = (asset: BrowserAsset): string => {
    if (!asset.connected || !asset.origin) return '';
    if (asset.origin === 'local') return t('settings.browser.sourceLocal');
    if (asset.remoteMachineName && asset.remoteAddress) {
      return t('settings.browser.sourceRemoteMachine', {
        name: asset.remoteMachineName,
        ip: asset.remoteAddress,
      });
    }
    return asset.remoteAddress ?? '';
  };

  return (
    <section className="space-y-5" data-testid="browser-pairing-card">
      <div>
        <h3 className="text-[13px] font-semibold text-[var(--text-primary)] flex items-center gap-1.5">
          <Globe className="size-4 text-[var(--text-muted)] shrink-0" />
          <span>{t('settings.browser.title')}</span>
        </h3>
        <p className="mt-1 text-xs text-[var(--text-secondary)] leading-relaxed">{t('settings.browser.desc')}</p>
      </div>

      <BrowserExtensionPackageCard />

      <div className="space-y-2.5 rounded-[var(--radius-lg)] border border-[var(--border-subtle)] p-3">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <h4 className="text-xs font-semibold text-[var(--text-primary)]">{t('settings.browser.listTitle')}</h4>
            <p className="mt-1 text-xs text-[var(--text-muted)] leading-relaxed">{t('settings.browser.listDesc')}</p>
          </div>
          <button
            type="button"
            onClick={() => void reload()}
            disabled={loading}
            className={`${iconBtnClass} shrink-0`}
            aria-label={t('settings.browser.refresh')}
            title={t('settings.browser.refresh')}
            data-testid="browser-refresh"
          >
            {loading ? <Loader2 className="size-3.5 animate-spin" /> : <RefreshCw className="size-3.5" />}
          </button>
        </div>

        {loadError && (
          <div className="flex items-center gap-2 text-xs" data-testid="browser-load-error">
            <span className="flex items-center gap-1.5 text-rose-600 dark:text-rose-400">
              <AlertCircle className="size-3.5" />
              {loadError}
            </span>
            <button type="button" onClick={() => void reload()} className={btnClass}>
              {t('settings.reload')}
            </button>
          </div>
        )}

        {loading && visibleAssets.length === 0 ? (
          <div className="flex items-center gap-2 text-xs text-[var(--text-muted)]">
            <Loader2 className="size-3.5 animate-spin" />
          </div>
        ) : visibleAssets.length === 0 ? (
          <p className="text-xs text-[var(--text-muted)]">{t('settings.browser.noAssets')}</p>
        ) : (
          <ul className="space-y-1.5">
            {visibleAssets.map((a) => {
              const source = sourceLabel(a);
              return (
                <li
                  key={a.assetId}
                  className="text-xs rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-2 space-y-1"
                  data-testid={`browser-asset-${a.assetId}`}
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <span
                      className={a.connected ? `${statusDot} bg-emerald-500` : `${statusDot} bg-[var(--border-strong)]`}
                      aria-hidden="true"
                    />
                    <span className="font-medium text-[var(--text-primary)] truncate">{a.label}</span>
                    <span
                      className="text-[11px] font-mono text-[var(--text-muted)] shrink-0"
                      data-testid={`browser-asset-code-${a.assetId}`}
                    >
                      {browserAssetShortCode(a.assetId)}
                    </span>
                    <span
                      className={
                        a.connected
                          ? 'text-emerald-600 dark:text-emerald-400 shrink-0'
                          : 'text-[var(--text-muted)] shrink-0'
                      }
                    >
                      {a.connected ? t('settings.browser.connected') : t('settings.browser.disconnected')}
                    </span>
                    <button
                      type="button"
                      disabled={revokingId === a.assetId}
                      onClick={() => void revokeAsset(a.assetId)}
                      className={`${btnClass} ml-auto shrink-0`}
                    >
                      {t('settings.browser.revoke')}
                    </button>
                  </div>
                  <p className="text-[11px] text-[var(--text-muted)] pl-[18px] flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
                    <span>
                      {t('settings.browser.lastSeen', {
                        time: formatShortDateTime(new Date(a.lastSeenAt), false, locale),
                      })}
                    </span>
                    {source && (
                      <span data-testid={`browser-asset-source-${a.assetId}`}>
                        · {t('settings.browser.source', { source })}
                      </span>
                    )}
                  </p>
                </li>
              );
            })}
          </ul>
        )}

        {!loading && !loadError && disconnectedCount > 0 && (
          <div className="flex items-center gap-2 flex-wrap" data-testid="browser-cleanup">
            {cleanupOpen ? (
              <>
                <span className="text-[11px] text-[var(--text-muted)]">{t('settings.browser.cleanupHint')}</span>
                <button
                  type="button"
                  disabled={cleanupBusy}
                  onClick={() => void cleanupDisconnected()}
                  className={btnClass}
                  data-testid="browser-cleanup-confirm"
                >
                  {cleanupBusy ? t('settings.browser.working') : t('settings.browser.cleanupConfirm')}
                </button>
                <button type="button" disabled={cleanupBusy} onClick={() => setCleanupOpen(false)} className={btnClass}>
                  {t('settings.browser.cancel')}
                </button>
              </>
            ) : (
              <button
                type="button"
                onClick={() => {
                  setCleanupError('');
                  setCleanupOpen(true);
                }}
                className={btnClass}
                data-testid="browser-cleanup-open"
              >
                {t('settings.browser.cleanupDisconnected')}
              </button>
            )}
            {cleanupError && (
              <span className="flex items-center gap-1.5 text-[11px] text-rose-600 dark:text-rose-400">
                <AlertCircle className="size-3" />
                {cleanupError}
              </span>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
