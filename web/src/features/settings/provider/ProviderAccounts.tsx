import React, { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  Loader2,
  Plus,
  ShieldCheck,
  X,
} from 'lucide-react';
import { api } from '../../../lib/api';
import { useAuthState } from '../../../lib/auth';
import { useI18n } from '../../../lib/i18n';
import { sortModelOptions } from '../../../lib/modelOrder';
import {
  authPollDelay,
  authProviderLabel,
  getAuthStateText,
  extraStoredKeyProviders,
  oauthAuthProviders,
  ProviderAuthAttempt,
  providerAuth,
} from '../../../lib/providerAuth';
import type { ProviderAuthMethod, ProviderAuthSnapshot } from '../../../lib/providerAuth';
import {
  ProviderAuthEvent,
  ProviderAuthPrompt,
  SubscriptionAuthGrid,
  providerActionBtn,
  providerPrimaryBtn,
} from './ProviderAuthParts';
import {
  ConnectedProviderAccountsList,
  type DirectAccountState,
} from './ConnectedAccountsList';

export { ProviderAuthEvent, ProviderAuthPrompt, SubscriptionAuthGrid };

export function ProviderAccounts({ onChanged }: { onChanged?: () => void | Promise<void> }): React.ReactElement {
  const { t } = useI18n();
  const auth = useAuthState();
  const [metadataRevision, setMetadataRevision] = useState(0);
  const [methods, setMethods] = useState<ProviderAuthMethod[]>([]);
  const [direct, setDirect] = useState<DirectAccountState>();
  const [showAllDirectModels, setShowAllDirectModels] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);

  useEffect(() => {
    if (!auth.enabled || auth.required) return;
    let live = true;
    void api<DirectAccountState>('/api/provider-auth/direct').then(
      (value) => {
        if (live) setDirect(value);
      },
      () => {},
    );
    return () => {
      live = false;
    };
  }, [auth.enabled, auth.required, metadataRevision]);

  const [denied, setDenied] = useState(false);
  const [snapshot, setSnapshot] = useState<ProviderAuthSnapshot>();
  const [running, setRunning] = useState(false);
  const [busy, setBusy] = useState(false);
  const [selected, setSelected] = useState('');
  const [error, setError] = useState('');
  const [statusNotice, setStatusNotice] = useState('');
  const attempt = useRef<ProviderAuthAttempt>();
  const changed = useRef(onChanged);
  changed.current = onChanged;

  useEffect(() => {
    if (!auth.enabled || auth.required) return;
    let live = true;
    void providerAuth.methods().then(
      (data) => {
        if (live) {
          setMethods(data);
          setDenied(false);
        }
      },
      () => {
        if (live) setDenied(true);
      },
    );
    return () => {
      live = false;
    };
  }, [auth.enabled, auth.required, metadataRevision]);

  useEffect(() => () => {
    attempt.current?.dispose();
  }, []);

  useEffect(() => {
    if (!running) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let fetching = false;
    const poll = async () => {
      if (!live || fetching || document.visibilityState !== 'visible') return;
      fetching = true;
      try {
        const next = await attempt.current?.status();
        if (!live) return;
        if (next) {
          setSnapshot(next);
          setError('');
          if (next.state !== 'running' && next.settled !== false) {
            live = false;
            setRunning(false);
            setMetadataRevision((value) => value + 1);
            await changed.current?.();
            return;
          }
        }
      } catch {
        if (live) {
          setError(t('prov.acct.errDisconnect'));
          setSnapshot(undefined);
        }
      } finally {
        fetching = false;
        const delay = authPollDelay(document.visibilityState === 'visible', live && running);
        if (delay !== undefined) timer = setTimeout(() => void poll(), delay);
      }
    };
    const visibility = () => {
      if (timer) clearTimeout(timer);
      void poll();
    };
    document.addEventListener('visibilitychange', visibility);
    void poll();
    return () => {
      live = false;
      if (timer) clearTimeout(timer);
      document.removeEventListener('visibilitychange', visibility);
    };
  }, [running]);

  const start = async (providerId: string, type: 'oauth' | 'api_key') => {
    if (busy || running) return;
    setBusy(true);
    setError('');
    setStatusNotice('');
    setSnapshot(undefined);
    setPickerOpen(false);
    setSelected(providerId);
    attempt.current?.dispose();
    const current = new ProviderAuthAttempt();
    attempt.current = current;
    try {
      await current.start(providerId, type);
      setRunning(true);
    } catch {
      setError(t('prov.acct.errStart'));
    } finally {
      setBusy(false);
    }
  };

  const answer = async (value: string) => {
    if (!snapshot?.interaction.prompt || busy) return;
    setBusy(true);
    setError('');
    try {
      await attempt.current?.answer(snapshot.interaction.prompt.id, value);
      setSnapshot(undefined);
    } catch {
      setSnapshot(undefined);
      setError(t('prov.acct.errAnswer'));
    } finally {
      setBusy(false);
    }
  };

  const cancel = async () => {
    setBusy(true);
    setSnapshot(undefined);
    try {
      await attempt.current?.cancel();
      setError(t('prov.acct.cancelPending'));
    } catch {
      setError(t('prov.acct.cancelUnconfirmed'));
    } finally {
      setBusy(false);
    }
  };

  const logout = async (providerId: string, confirmText: string, doneText: string) => {
    if (!window.confirm(confirmText)) return;
    setBusy(true);
    setSnapshot(undefined);
    setError('');
    setStatusNotice('');
    try {
      await providerAuth.logout(providerId);
      setRunning(false);
      setMetadataRevision((value) => value + 1);
      setStatusNotice(doneText);
      await changed.current?.();
    } catch {
      setError(t('prov.acct.disconnUnconfirmed'));
    } finally {
      setBusy(false);
    }
  };

  const refreshDirect = async () => {
    setBusy(true);
    setError('');
    setStatusNotice('');
    try {
      setDirect(await api<DirectAccountState>('/api/provider-auth/direct/refresh', { method: 'POST', body: '{}' }));
      await changed.current?.();
    } catch {
      setError(t('prov.acct.refreshDirectErr'));
    } finally {
      setBusy(false);
    }
  };

  const canManageAuth = auth.enabled && !auth.required && !denied;
  const oauthList = oauthAuthProviders(methods);
  const connectedOAuthProviders = oauthList.filter((m) => m.credentialType === 'oauth');
  const extraKeys = extraStoredKeyProviders(methods);
  const directAvailable = methods.some((m) => m.providerId === 'chatgpt-subscription');
  const connectedCount = (direct?.connected ? 1 : 0) + connectedOAuthProviders.length;
  const directModels = sortModelOptions(
    (direct?.models ?? []).map((model) => ({ ...model, provider: 'chatgpt-subscription' })),
  );
  const selectedLabel = authProviderLabel(selected, methods);

  return (
    <section aria-label={t('prov.acct.sectionAria')} className="space-y-3 text-xs text-[var(--text-primary)] min-w-0">
      {/* Section Header */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h4 className="text-xs font-semibold uppercase tracking-wider text-[var(--text-secondary)] flex items-center gap-1.5">
              <ShieldCheck className="w-3.5 h-3.5 text-[var(--accent-brand)] shrink-0" />
              <span>{t('prov.acct.title')}</span>
            </h4>
            {canManageAuth && (
              <span className="px-2 py-0.5 rounded-full text-[10.5px] font-medium bg-[var(--bg-surface-2)] text-[var(--text-secondary)]">
                {t('prov.acct.connectedCount', { count: connectedCount })}
              </span>
            )}
          </div>
          <p className="mt-0.5 text-[11px] text-[var(--text-muted)]">
            {t('prov.acct.subtitle')}
          </p>
        </div>

        {canManageAuth && (
          <button
            type="button"
            disabled={busy || running || methods.length === 0}
            onClick={() => setPickerOpen((prev) => !prev)}
            className={pickerOpen ? providerActionBtn : providerPrimaryBtn}
          >
            {pickerOpen ? (
              <>
                <X className="w-3.5 h-3.5 shrink-0" />
                <span>{t('prov.acct.collapsePicker')}</span>
              </>
            ) : (
              <>
                <Plus className="w-3.5 h-3.5 shrink-0" />
                <span>{t('prov.acct.connectBtn')}</span>
              </>
            )}
          </button>
        )}
      </div>

      {!canManageAuth ? (
        <div
          role="status"
          className="rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] px-3.5 py-2.5 text-[11.5px] text-[var(--text-secondary)]"
        >
          {t('prov.acct.authRequiredNote')}
        </div>
      ) : (
        <>
          {/* Active / Recent Interactive Authorization Panel */}
          {(running || (snapshot && snapshot.state !== 'running')) && (
            <div
              className={`rounded-[var(--radius-md)] border p-3.5 space-y-2.5 ${
                running
                  ? 'border-[color-mix(in_srgb,var(--accent-brand)_50%,transparent)] bg-[var(--bg-surface-2)]'
                  : snapshot?.state === 'succeeded'
                  ? 'border-emerald-200 dark:border-emerald-800/60 bg-emerald-50/70 dark:bg-emerald-950/30'
                  : 'border-amber-200 dark:border-amber-800/60 bg-amber-50/70 dark:bg-amber-950/30'
              }`}
              aria-label={running ? t('prov.acct.flowAria', { label: selectedLabel }) : t('prov.acct.resultAria')}
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  {running ? (
                    <Loader2 className="w-4 h-4 animate-spin text-[var(--accent-brand)] shrink-0" />
                  ) : snapshot?.state === 'succeeded' ? (
                    <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                  ) : (
                    <AlertCircle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
                  )}
                  <p role="status" aria-live="polite" className="font-medium text-xs truncate">
                    {running
                      ? `${selectedLabel} · ${getAuthStateText('running')}`
                      : snapshot?.errorCode === 'callback_port_unavailable'
                      ? t('prov.acct.port1455Busy')
                      : `${selectedLabel} · ${getAuthStateText(snapshot!.state)}`}
                  </p>
                </div>

                {running ? (
                  <button type="button" className={providerActionBtn} disabled={busy} onClick={() => void cancel()}>
                    {t('prov.acct.cancelAuth')}
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => setSnapshot(undefined)}
                    className="p-1 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                    aria-label={t('prov.acct.dismissResultAria')}
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>

              {running && (
                <div className="space-y-2 pt-1">
                  {snapshot?.interaction.events.map((event, index) => (
                    <ProviderAuthEvent key={index} event={event} />
                  ))}
                  {snapshot?.interaction.prompt && (
                    <ProviderAuthPrompt
                      key={snapshot.interaction.prompt.id}
                      step={snapshot.interaction.prompt.step}
                      disabled={busy}
                      onAnswer={(value) => void answer(value)}
                    />
                  )}
                </div>
              )}
            </div>
          )}

          {statusNotice && (
            <div role="status" className="rounded-[var(--radius-md)] border border-emerald-200 dark:border-emerald-800/60 bg-emerald-50/70 dark:bg-emerald-950/30 px-3 py-2 text-[11.5px] text-emerald-700 dark:text-emerald-300 break-words">
              {statusNotice}
            </div>
          )}

          {error && (
            <div role="alert" className="rounded-[var(--radius-md)] border border-red-200 dark:border-red-900/60 bg-red-50/70 dark:bg-red-950/30 px-3 py-2 text-[11.5px] text-red-700 dark:text-red-300 break-words">
              {error}
            </div>
          )}

          {/* Expandable Picker: shown only on user click */}
          {pickerOpen && (
            <div className="rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[color-mix(in_srgb,var(--bg-surface-2)_70%,transparent)] p-3 space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-[var(--text-secondary)]">
                  {t('prov.acct.chooseTitle')}
                </span>
              </div>
              <SubscriptionAuthGrid
                methods={methods}
                directAvailable={directAvailable}
                directConnected={Boolean(direct?.connected)}
                busy={busy || running}
                onStart={(providerId, type) => void start(providerId, type)}
                onLogout={(providerId) =>
                  void logout(
                    providerId,
                    t('prov.conn.disconnProviderConfirm', { title: authProviderLabel(providerId, methods) }),
                    t('prov.conn.disconnDone'),
                  )
                }
              />
            </div>
          )}

          {/* Connected Accounts List (only connected items!) */}
          {connectedCount === 0 && extraKeys.length === 0 ? (
            !pickerOpen && (
              <div className="rounded-[var(--radius-md)] border border-dashed border-[var(--border-subtle)] bg-[color-mix(in_srgb,var(--bg-surface-2)_60%,transparent)] px-3.5 py-3 flex flex-wrap items-center justify-between gap-2.5">
                <div className="min-w-0">
                  <p className="text-xs font-medium text-[var(--text-secondary)]">{t('prov.acct.emptyTitle')}</p>
                  <p className="text-[11px] text-[var(--text-muted)] mt-0.5">
                    {t('prov.acct.emptyDesc')}
                  </p>
                </div>
                {methods.length === 0 && (
                  <span role="status" className="text-[11px] text-[var(--text-muted)]">
                    {t('prov.acct.loadingMethods')}
                  </span>
                )}
              </div>
            )
          ) : (
            <ConnectedProviderAccountsList
              direct={direct}
              directModels={directModels}
              showAllDirectModels={showAllDirectModels}
              onToggleShowAllDirectModels={() => setShowAllDirectModels((v) => !v)}
              connectedOAuthProviders={connectedOAuthProviders}
              extraKeys={extraKeys}
              busy={busy}
              running={running}
              onStart={(providerId, type) => void start(providerId, type)}
              onRefreshDirect={() => void refreshDirect()}
              onLogout={(providerId, confirmText, doneText) => void logout(providerId, confirmText, doneText)}
            />
          )}

          {/* Concise collapsible details for edge-case policies */}
          <details className="text-[11px] text-[var(--text-muted)]">
            <summary className="cursor-pointer inline-flex items-center gap-1 hover:text-[var(--text-secondary)] select-none">
              <span>{t('prov.acct.footerTitle')}</span>
              <ChevronDown className="w-3 h-3" />
            </summary>
            <p className="mt-1.5 pl-2 border-l-2 border-[var(--border-subtle)] leading-relaxed">
              {t('prov.acct.footerDesc')}
            </p>
          </details>
        </>
      )}
    </section>
  );
}
