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
import { ConfirmDialog } from '../../dialogs/ConfirmDialog';
import { useAuthState } from '../../../lib/auth';
import { sortModelOptions } from '../../../lib/modelOrder';
import {
  authPollDelay,
  authProviderLabel,
  authStateText,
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

export function ProviderAccounts({ onChanged }: { onChanged?: () => void | Promise<void> }) {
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
          setError('连接中断，授权状态未知。可重试取消；服务端最长五分钟后终止交互，已写入的凭据需显式断开。');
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
      setError('无法开始授权。可能已有其他浏览器在操作，或当前会话已失效。');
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
      setError('提交失败或步骤已过期；正在重新读取状态，请勿重复提交旧答案。');
    } finally {
      setBusy(false);
    }
  };

  const cancel = async () => {
    setBusy(true);
    setSnapshot(undefined);
    try {
      await attempt.current?.cancel();
      setError('已请求取消，等待凭据与模型目录同步完成…');
    } catch {
      setError('取消未确认。请重试；即使关闭页面，服务端也可能到五分钟超时才终止。');
    } finally {
      setBusy(false);
    }
  };

  const [confirm, setConfirm] = useState<{ description: string; onConfirm: () => void } | null>(null);

  const logout = async (providerId: string, confirmText: string, doneText: string) => {
    const proceed = async () => {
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
      setError('断开未确认，请核查实例凭据和目录状态后重试。');
    } finally {
      setBusy(false);
    }
    };
    setConfirm({
      description: confirmText,
      onConfirm: () => void proceed(),
    });
  };

  const refreshDirect = async () => {
    setBusy(true);
    setError('');
    setStatusNotice('');
    try {
      setDirect(await api<DirectAccountState>('/api/provider-auth/direct/refresh', { method: 'POST', body: '{}' }));
      await changed.current?.();
    } catch {
      setError('无法刷新账号模型，已保留原目录，请重试。');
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
    <section aria-label="订阅与账号授权" className="space-y-3 text-xs text-[var(--text-primary)] min-w-0">
      {/* Section Header */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h4 className="text-xs font-semibold uppercase tracking-wider text-[var(--text-secondary)] flex items-center gap-1.5">
              <ShieldCheck className="w-3.5 h-3.5 text-emerald-500 shrink-0" />
              <span>订阅账号 (OAuth)</span>
            </h4>
            {canManageAuth && (
              <span className="px-2 py-0.5 rounded-full text-[10.5px] font-medium bg-[var(--bg-surface-2)] text-[var(--text-secondary)]">
                {connectedCount} 个已连接
              </span>
            )}
          </div>
          <p className="mt-0.5 text-[11px] text-[var(--text-muted)]">
            直接登录 ChatGPT、Claude Pro/Max、Codex、GitHub Copilot、Kimi Code 等订阅账号；凭据独立保存，不覆盖下方 API Key。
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
                <span>收起列表</span>
              </>
            ) : (
              <>
                <Plus className="w-3.5 h-3.5 shrink-0" />
                <span>连接订阅账号</span>
              </>
            )}
          </button>
        )}
      </div>

      {!canManageAuth ? (
        <div
          role="status"
          className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] px-3.5 py-2.5 text-[11.5px] text-[var(--text-secondary)]"
        >
          需要启用访问密码并用当前浏览器登录后才可管理订阅与 OAuth 账号；无密码局域网与 Bearer 模式不能管理账号（普通聊天仍可用）。
        </div>
      ) : (
        <>
          {/* Active / Recent Interactive Authorization Panel */}
          {(running || (snapshot && snapshot.state !== 'running')) && (
            <div
              className={`rounded-xl border p-3.5 space-y-2.5 ${
                running
                  ? 'border-[var(--accent-brand)]/50 bg-[var(--bg-surface-2)]'
                  : snapshot?.state === 'succeeded'
                  ? 'border-emerald-200 dark:border-emerald-800/60 bg-emerald-50/70 dark:bg-emerald-950/30'
                  : 'border-amber-200 dark:border-amber-800/60 bg-amber-50/70 dark:bg-amber-950/30'
              }`}
              aria-label={running ? `${selectedLabel} 授权交互` : '授权结果'}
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
                      ? `${selectedLabel} · ${authStateText.running}`
                      : snapshot?.errorCode === 'callback_port_unavailable'
                      ? '1455 回调端口被占用。请结束其他未完成登录后重试；粘贴回调不能绕过端口占用。'
                      : `${selectedLabel} · ${authStateText[snapshot!.state]}`}
                  </p>
                </div>

                {running ? (
                  <button type="button" className={providerActionBtn} disabled={busy} onClick={() => void cancel()}>
                    取消授权
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => setSnapshot(undefined)}
                    className="p-1 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                    aria-label="关闭授权提示"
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
            <div role="status" className="rounded-xl border border-emerald-200 dark:border-emerald-800/60 bg-emerald-50/70 dark:bg-emerald-950/30 px-3 py-2 text-[11.5px] text-emerald-700 dark:text-emerald-300 break-words">
              {statusNotice}
            </div>
          )}

          {error && (
            <div role="alert" className="rounded-xl border border-red-200 dark:border-red-900/60 bg-red-50/70 dark:bg-red-950/30 px-3 py-2 text-[11.5px] text-red-700 dark:text-red-300 break-words">
              {error}
            </div>
          )}

          {/* Expandable Picker: shown only on user click */}
          {pickerOpen && (
            <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-2)]/70 p-3 space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-[var(--text-secondary)]">
                  选择要授权连接的订阅或 OAuth 账号：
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
                    `断开 ${authProviderLabel(providerId, methods)} 的实例凭据？所有使用该厂商的 Bot 都会受影响。`,
                    '已断开连接并刷新模型目录。',
                  )
                }
              />
            </div>
          )}

          {/* Connected Accounts List (only connected items!) */}
          {connectedCount === 0 && extraKeys.length === 0 ? (
            !pickerOpen && (
              <div className="rounded-xl border border-dashed border-[var(--border-subtle)] bg-[var(--bg-surface-2)]/60 px-3.5 py-3 flex flex-wrap items-center justify-between gap-2.5">
                <div className="min-w-0">
                  <p className="text-xs font-medium text-[var(--text-secondary)]">尚未连接订阅账号</p>
                  <p className="text-[11px] text-[var(--text-muted)] mt-0.5">
                    支持 ChatGPT、Claude Pro/Max、OpenAI Codex、GitHub Copilot、Kimi Code、xAI 等
                  </p>
                </div>
                {methods.length === 0 && (
                  <span role="status" className="text-[11px] text-[var(--text-muted)]">
                    正在读取可用方式…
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
              <span>授权行为与安全说明</span>
              <ChevronDown className="w-3 h-3" />
            </summary>
            <p className="mt-1.5 pl-2 border-l-2 border-[var(--border-subtle)] leading-relaxed">
              关闭设置时仅尽力取消；断网或关闭页面不能保证取消已送达，服务端最长五分钟后结束交互。取消不回滚凭据，需要清除时请点击「断开」。订阅失效时不会自动回退到 API Key 或其他收费模型。
            </p>
          </details>
        </>
      )}
      <ConfirmDialog
        open={Boolean(confirm)}
        onOpenChange={(open) => {
          if (!open) setConfirm(null);
        }}
        title="请确认"
        description={confirm?.description ?? ''}
        confirmText="继续"
        cancelText="取消"
        variant="warning"
        onConfirm={() => confirm?.onConfirm()}
      />
    </section>
  );
}
