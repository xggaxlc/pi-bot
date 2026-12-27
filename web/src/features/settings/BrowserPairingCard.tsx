import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AlertCircle, CheckCircle2, Globe, Loader2, RefreshCw } from 'lucide-react';
import { api } from '../../lib/api/client';
import { formatShortDateTime, useI18n } from '../../lib/i18n';
import { BrowserExtensionPackageCard } from './BrowserExtensionPackageCard';
import {
  becameVisible,
  browserAssetTitle,
  normalizeBrowserNameInput,
  renameBrowserAsset,
  shouldAutoRefresh,
  sortBrowserAssets,
  type BrowserAsset,
  type BrowserExtVersionState,
} from './browserAssets';

/**
 * 设置 → 浏览器：安装包下载 + 已连接浏览器管理。
 *
 * 连接入口只有扩展弹窗里的「登录 pi-bot」（名称 + 地址 + 登录密码）；本页展示全部未撤销的
 * 浏览器（名称、连接状态、来源、上次连接时间），支持改名、手动/回到页面时刷新、撤销与清理未连接记录。
 * 列表只显示浏览器名称，不展示 assetId 片段。
 */

interface BrowserStatusResponse {
  ok: boolean;
  /** 当前平台内置的扩展版本（设置页显示「最新版本」，跟每条连接上报的版本比）。 */
  builtinVersion?: string;
  assets: BrowserAsset[];
}

const btnClass =
  'px-3 py-1.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-xs text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-default';

const iconBtnClass =
  'inline-flex items-center justify-center size-7 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-default';

const statusDot = 'w-2.5 h-2.5 rounded-full shrink-0';

/** 版本提示行的配色：需要更新用琥珀色（显眼但不等同于错误），已最新用绿色，未知用静默灰。 */
function versionHintClass(state: BrowserExtVersionState): string {
  const base = 'pl-[18px] flex items-start gap-1 text-[11px] leading-relaxed';
  if (state === 'outdated') return `${base} font-medium text-amber-700 dark:text-amber-400`;
  if (state === 'upToDate') return `${base} text-emerald-600 dark:text-emerald-400`;
  return `${base} text-[var(--text-muted)]`;
}

export function BrowserPairingCard(): React.ReactElement {
  const { t, locale } = useI18n();
  const [assets, setAssets] = useState<BrowserAsset[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [revokingId, setRevokingId] = useState('');
  const [revokeError, setRevokeError] = useState('');
  const [revokeConfirmId, setRevokeConfirmId] = useState('');
  const [renamingId, setRenamingId] = useState('');
  const [renameDraft, setRenameDraft] = useState('');
  const [renameBusy, setRenameBusy] = useState(false);
  const [renameError, setRenameError] = useState('');
  const [cleanupOpen, setCleanupOpen] = useState(false);
  const [cleanupBusy, setCleanupBusy] = useState(false);
  const [cleanupError, setCleanupError] = useState('');
  const [builtinVersion, setBuiltinVersion] = useState('');
  const lastAutoRefreshAt = useRef(0);

  const reload = useCallback(async () => {
    setLoading(true);
    setLoadError('');
    try {
      const data = await api<BrowserStatusResponse>('/api/ext/status', { cache: 'no-store' });
      setAssets(Array.isArray(data.assets) ? data.assets : []);
      setBuiltinVersion(typeof data.builtinVersion === 'string' ? data.builtinVersion : '');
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
      setRevokeError('');
      try {
        await api(`/api/ext/assets/${encodeURIComponent(assetId)}/revoke`, { method: 'POST' });
        setRevokeConfirmId('');
        await reload();
      } catch {
        setRevokeError(t('settings.browser.revokeFailed'));
      } finally {
        setRevokingId('');
      }
    },
    [reload, t],
  );

  const beginRename = useCallback((asset: BrowserAsset) => {
    setRenamingId(asset.assetId);
    setRenameDraft(browserAssetTitle(asset.label));
    setRenameError('');
  }, []);

  const cancelRename = useCallback(() => {
    setRenamingId('');
    setRenameDraft('');
    setRenameError('');
  }, []);

  const saveRename = useCallback(
    async (asset: BrowserAsset) => {
      const normalized = normalizeBrowserNameInput(renameDraft);
      if (!normalized.ok) {
        setRenameError(t('settings.browser.renameRequired'));
        return;
      }
      setRenameBusy(true);
      setRenameError('');
      try {
        const data = await api<{ label?: string }>(
          `/api/ext/assets/${encodeURIComponent(asset.assetId)}/rename`,
          { method: 'POST', body: { label: normalized.label } },
        );
        const label =
          data && typeof data.label === 'string' && data.label.trim() ? data.label.trim() : normalized.label;
        setAssets((prev) => renameBrowserAsset(prev, asset.assetId, label));
        setRenamingId('');
        setRenameDraft('');
      } catch {
        setRenameError(t('settings.browser.renameFailed'));
      } finally {
        setRenameBusy(false);
      }
    },
    [renameDraft, t],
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

      <div className="space-y-2.5 rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-3 shadow-[var(--shadow-xs)]">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <h4 className="text-xs font-semibold text-[var(--text-primary)]">{t('settings.browser.listTitle')}</h4>
            {builtinVersion && (
              <p
                className="mt-0.5 text-[11px] text-[var(--text-muted)]"
                data-testid="browser-builtin-version"
              >
                {t('settings.browser.builtinVersion', { version: builtinVersion })}
              </p>
            )}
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

        {revokeError && (
          <div
            role="alert"
            className="flex items-center gap-1.5 text-xs text-rose-600 dark:text-rose-400"
            data-testid="browser-revoke-error"
          >
            <AlertCircle className="size-3.5" />
            {revokeError}
          </div>
        )}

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
              // 版本只对活着的连接有意义（断开后扩展没在上报），未连接的行不显示版本。
              const versionState: BrowserExtVersionState = a.versionState ?? 'unknown';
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
                    {renamingId === a.assetId ? (
                      <>
                        <input
                          type="text"
                          value={renameDraft}
                          maxLength={30}
                          autoFocus
                          disabled={renameBusy}
                          onChange={(ev) => setRenameDraft(ev.target.value)}
                          onKeyDown={(ev) => {
                            if (ev.key === 'Enter') {
                              ev.preventDefault();
                              void saveRename(a);
                            } else if (ev.key === 'Escape') {
                              ev.preventDefault();
                              cancelRename();
                            }
                          }}
                          className="min-w-0 flex-1 px-2 py-1 rounded-[var(--radius-sm)] border border-[var(--border-strong)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)]"
                          aria-label={t('settings.browser.renamePlaceholder')}
                          data-testid={`browser-asset-rename-input-${a.assetId}`}
                        />
                        <button
                          type="button"
                          disabled={renameBusy}
                          onClick={() => void saveRename(a)}
                          className={`${btnClass} shrink-0`}
                          data-testid={`browser-asset-rename-save-${a.assetId}`}
                        >
                          {renameBusy ? t('settings.browser.working') : t('settings.browser.renameSave')}
                        </button>
                        <button
                          type="button"
                          disabled={renameBusy}
                          onClick={cancelRename}
                          className={`${btnClass} shrink-0`}
                        >
                          {t('settings.browser.cancel')}
                        </button>
                      </>
                    ) : (
                      <>
                        <span
                          className="font-semibold text-[var(--text-primary)] truncate"
                          data-testid={`browser-asset-name-${a.assetId}`}
                        >
                          {browserAssetTitle(a.label)}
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
                          onClick={() => beginRename(a)}
                          className={`${btnClass} ml-auto shrink-0`}
                          data-testid={`browser-asset-rename-${a.assetId}`}
                        >
                          {t('settings.browser.rename')}
                        </button>
                        <button
                          type="button"
                          disabled={Boolean(revokingId)}
                          onClick={() => {
                            setRevokeError('');
                            setRevokeConfirmId(a.assetId);
                          }}
                          className={`${btnClass} shrink-0`}
                          data-testid={`browser-asset-revoke-${a.assetId}`}
                        >
                          {revokingId === a.assetId ? t('settings.browser.working') : t('settings.browser.revoke')}
                        </button>
                      </>
                    )}
                  </div>
                  {revokeConfirmId === a.assetId && renamingId !== a.assetId && (
                    <div
                      className="flex items-center gap-2 flex-wrap pl-[18px]"
                      data-testid={`browser-asset-revoke-confirm-${a.assetId}`}
                    >
                      <span className="text-[11px] text-[var(--text-muted)]">
                        {t('settings.browser.revokeHint', { name: browserAssetTitle(a.label) })}
                      </span>
                      <button
                        type="button"
                        disabled={Boolean(revokingId)}
                        onClick={() => void revokeAsset(a.assetId)}
                        className={btnClass}
                        data-testid={`browser-asset-revoke-confirm-btn-${a.assetId}`}
                      >
                        {revokingId === a.assetId ? t('settings.browser.working') : t('settings.browser.revokeConfirm')}
                      </button>
                      <button
                        type="button"
                        disabled={Boolean(revokingId)}
                        onClick={() => setRevokeConfirmId('')}
                        className={btnClass}
                      >
                        {t('settings.browser.cancel')}
                      </button>
                    </div>
                  )}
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
                    {a.connected && (
                      <span data-testid={`browser-asset-version-${a.assetId}`}>
                        ·{' '}
                        {a.version
                          ? t('settings.browser.currentVersion', { version: a.version })
                          : t('settings.browser.currentVersionUnknown')}
                        {versionState === 'newer' && ` ${t('settings.browser.builtinOlder')}`}
                      </span>
                    )}
                    {renamingId === a.assetId && renameError && (
                      <span
                        className="flex items-center gap-1 text-rose-600 dark:text-rose-400"
                        data-testid={`browser-asset-rename-error-${a.assetId}`}
                      >
                        <AlertCircle className="size-3" />
                        {renameError}
                      </span>
                    )}
                  </p>
                  {a.connected && versionState !== 'newer' && (
                    <p
                      className={versionHintClass(versionState)}
                      data-testid={`browser-asset-version-hint-${a.assetId}`}
                    >
                      {versionState === 'outdated' ? (
                        <AlertCircle className="size-3 shrink-0 mt-px" />
                      ) : versionState === 'upToDate' ? (
                        <CheckCircle2 className="size-3 shrink-0" />
                      ) : null}
                      <span>
                        {versionState === 'outdated'
                          ? t('settings.browser.versionOutdated')
                          : versionState === 'upToDate'
                            ? t('settings.browser.versionUpToDate')
                            : t('settings.browser.versionUnknownHint')}
                      </span>
                    </p>
                  )}
                </li>
              );
            })}
          </ul>
        )}

        {builtinVersion && (
          <p className="text-[11px] text-[var(--text-muted)] leading-relaxed" data-testid="browser-builtin-version-note">
            {t('settings.browser.builtinVersionNote')}
          </p>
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
