import React from 'react';
import { KeyRound, LogOut, RefreshCw, Sparkles } from 'lucide-react';
import { useI18n } from '../../../lib/i18n';
import { subscriptionDisplay, type ProviderAuthMethod } from '../../../lib/providerAuth';
import { providerActionBtn } from './ProviderAuthParts';

export interface DirectAccountState {
  connected: boolean;
  catalog: string;
  models: { id: string; name: string; selectable: boolean }[];
}

export interface DirectModelDisplayItem {
  id: string;
  name: string;
  selectable: boolean;
  provider: string;
}

export function ConnectedProviderAccountsList({
  direct,
  directModels,
  showAllDirectModels,
  onToggleShowAllDirectModels,
  connectedOAuthProviders,
  extraKeys,
  busy,
  running,
  onStart,
  onRefreshDirect,
  onLogout,
}: {
  direct?: DirectAccountState;
  directModels: DirectModelDisplayItem[];
  showAllDirectModels: boolean;
  onToggleShowAllDirectModels: () => void;
  connectedOAuthProviders: ProviderAuthMethod[];
  extraKeys: ProviderAuthMethod[];
  busy: boolean;
  running: boolean;
  onStart: (providerId: string, type: 'oauth' | 'api_key') => void;
  onRefreshDirect: () => void;
  onLogout: (providerId: string, confirmText: string, doneText: string) => void;
}): React.ReactElement {
  const { t } = useI18n();
  const visibleDirectModels = showAllDirectModels ? directModels : directModels.slice(0, 8);

  return (
    <div className="space-y-2">
      {/* Connected ChatGPT Direct Card */}
      {direct?.connected && (
        <div
          aria-label={t('prov.conn.chatgptAria')}
          className="rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-3.5 shadow-[var(--shadow-xs)] space-y-2.5"
        >
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
            <div className="min-w-0 space-y-1">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="font-semibold text-xs sm:text-sm text-[var(--text-primary)]">
                  {t('prov.conn.chatgptTitle')}
                </span>
                <span className="px-1.5 py-0.2 rounded text-[10px] bg-[var(--bg-surface-2)] text-[var(--text-muted)] font-mono">
                  chatgpt-subscription
                </span>
                <span
                  role="status"
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-medium border bg-emerald-50 text-emerald-700 border-emerald-200/60 dark:bg-emerald-950/50 dark:text-emerald-300 dark:border-emerald-800/60"
                >
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
                  <span>{t('prov.conn.chatgptBadge')}</span>
                </span>
                {direct.catalog === 'stale' && (
                  <span role="alert" className="px-2 py-0.5 rounded-full text-[10px] font-medium bg-amber-50 text-amber-700 border border-amber-200/60 dark:bg-amber-950/50 dark:text-amber-300 dark:border-amber-800/60">
                    {t('prov.conn.staleCatalog')}
                  </span>
                )}
              </div>
              <p className="text-[11px] text-[var(--text-muted)]">
                {t('prov.conn.chatgptDesc')}
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-1.5 shrink-0">
              <button
                type="button"
                className={providerActionBtn}
                disabled={busy || running}
                onClick={() => onStart('chatgpt-subscription', 'oauth')}
              >
                {t('prov.conn.relogin')}
              </button>
              <button
                type="button"
                className={providerActionBtn}
                disabled={busy || running}
                onClick={() => {
                  if (window.confirm(t('prov.conn.switchConfirm'))) {
                    onStart('chatgpt-subscription', 'oauth');
                  }
                }}
              >
                {t('prov.conn.switchAcct')}
              </button>
              <button type="button" className={providerActionBtn} disabled={busy || running} onClick={onRefreshDirect}>
                <RefreshCw className={`w-3 h-3 text-[var(--text-muted)] ${busy ? 'animate-spin' : ''}`} />
                <span>{t('prov.tab.refreshBtn')}</span>
              </button>
              <button
                type="button"
                className={providerActionBtn}
                disabled={busy || running}
                onClick={() =>
                  onLogout(
                    'chatgpt-subscription',
                    t('prov.conn.disconnDirectConfirm'),
                    t('prov.conn.disconnDirectDone'),
                  )
                }
              >
                <LogOut className="w-3 h-3 text-[var(--text-muted)]" />
                <span>{t('prov.conn.disconnect')}</span>
              </button>
            </div>
          </div>

          {directModels.length > 0 && (
            <div className="pt-1 flex flex-wrap items-center gap-1.5">
              <span className="text-[10.5px] text-[var(--text-muted)] mr-0.5">{t('prov.conn.availModels', { count: directModels.length })}</span>
              {visibleDirectModels.map((model) => (
                <span
                  key={model.id}
                  className={`px-1.5 py-0.5 rounded border text-[10px] font-mono break-all ${
                    model.selectable
                      ? 'bg-[var(--bg-surface-2)] border-[var(--border-subtle)] text-[var(--text-primary)]'
                      : 'bg-amber-50/50 dark:bg-amber-950/30 border-amber-200/70 dark:border-amber-800/60 text-amber-700 dark:text-amber-300'
                  }`}
                  title={model.selectable ? model.id : t('prov.conn.unknownCapsTip')}
                >
                  {model.name}
                  {!model.selectable && t('prov.conn.unknownCapsTag')}
                </span>
              ))}
              {directModels.length > 8 && (
                <button
                  type="button"
                  onClick={onToggleShowAllDirectModels}
                  className="text-[10.5px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] underline cursor-pointer ml-1"
                >
                  {showAllDirectModels ? t('prov.conn.collapse') : t('prov.conn.showAllModels', { count: directModels.length })}
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {/* Connected OAuth / Subscription Cards */}
      {connectedOAuthProviders.map((provider) => {
        const info = subscriptionDisplay(provider);
        if (!info) return null;
        return (
          <div
            key={provider.providerId}
            className="rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-3.5 shadow-[var(--shadow-xs)] flex flex-col sm:flex-row sm:items-center justify-between gap-2.5"
          >
            <div className="min-w-0 space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-semibold text-xs sm:text-sm text-[var(--text-primary)]">{info.title}</span>
                <span className="px-1.5 py-0.2 rounded text-[10px] bg-[var(--bg-surface-2)] text-[var(--text-muted)] font-mono">
                  {provider.providerId}
                </span>
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-medium border bg-emerald-50 text-emerald-700 border-emerald-200/60 dark:bg-emerald-950/50 dark:text-emerald-300 dark:border-emerald-800/60">
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
                  <span>{t(info.isSubscription ? 'prov.conn.subConnected' : 'prov.conn.oauthConnected')}</span>
                </span>
                {typeof provider.modelCount === 'number' && provider.modelCount > 0 && (
                  <span className="inline-flex items-center gap-1 text-[11px] text-[var(--text-muted)]">
                    <Sparkles className="w-3 h-3 text-amber-500" />
                    <span>{t('prov.conn.modelsCount', { count: provider.modelCount })}</span>
                  </span>
                )}
              </div>
              <p className="text-[11px] text-[var(--text-muted)]">{info.subtitle}</p>
            </div>

            <div className="flex flex-wrap items-center gap-1.5 shrink-0">
              <button
                type="button"
                className={providerActionBtn}
                disabled={busy || running}
                onClick={() => {
                  if (window.confirm(t('prov.conn.reauthConfirm', { title: info.title }))) {
                    onStart(provider.providerId, 'oauth');
                  }
                }}
              >
                {t('prov.conn.reauthBtn')}
              </button>
              <button
                type="button"
                className={providerActionBtn}
                disabled={busy || running}
                onClick={() =>
                  onLogout(
                    provider.providerId,
                    t('prov.conn.disconnProviderConfirm', { title: info.title }),
                    t('prov.conn.disconnDone'),
                  )
                }
              >
                <LogOut className="w-3 h-3 text-[var(--text-muted)]" />
                <span>{t('prov.conn.disconnect')}</span>
              </button>
            </div>
          </div>
        );
      })}

      {/* Legacy extra API key credentials stored in auth.json */}
      {extraKeys.length > 0 && (
        <div className="rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-[11px]">
          <span className="inline-flex items-center gap-1.5 text-[var(--text-muted)]">
            <KeyRound className="w-3 h-3" />
            <span>{t('prov.conn.extraTitle')}</span>
          </span>
          <div className="flex flex-wrap items-center gap-2">
            {extraKeys.map((provider) => (
              <span
                key={provider.providerId}
                className="inline-flex items-center gap-1.5 px-2 py-1 rounded-[var(--radius-sm)] bg-[var(--bg-surface)] border border-[var(--border-subtle)]"
              >
                <span className="font-mono text-[var(--text-primary)]">{provider.providerId}</span>
                <button
                  type="button"
                  disabled={busy || running}
                  onClick={() =>
                    onLogout(
                      provider.providerId,
                      t('prov.conn.extraConfirm', { id: provider.providerId }),
                      t('prov.conn.disconnDone'),
                    )
                  }
                  className="text-red-600 dark:text-red-400 hover:underline cursor-pointer disabled:opacity-40"
                >
                  {t('prov.conn.disconnect')}
                </button>
              </span>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
