import React, { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronDown,
  Copy,
  ExternalLink,
  KeyRound,
  Loader2,
  LogOut,
  Plus,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  X,
} from 'lucide-react';
import { api } from '../../../lib/api';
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
  safeAuthorizationUrl,
  subscriptionDisplay,
} from '../../../lib/providerAuth';
import type { AuthEvent, AuthStep, ProviderAuthMethod, ProviderAuthSnapshot } from '../../../lib/providerAuth';

const actionBtn =
  'inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed whitespace-nowrap';

const primaryBtn =
  'inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[var(--accent-brand)] text-[var(--accent-brand-fg)] text-xs font-medium hover:opacity-90 transition-opacity cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed whitespace-nowrap';

/** Kept separate so each server-issued step remounts and clears all previous answers. */
export function ProviderAuthPrompt({ step, disabled, onAnswer }: { step: AuthStep; disabled: boolean; onAnswer(value: string): void }) {
  const [value, setValue] = useState('');
  const id = React.useId();
  if (step.type === 'select') {
    return (
      <fieldset disabled={disabled} className="space-y-2">
        <legend className="text-xs font-medium text-[var(--text-primary)] mb-1">{step.message}</legend>
        <div className="space-y-1.5">
          {step.options.map((option) => (
            <button
              className={`${actionBtn} w-full justify-between text-left py-2`}
              key={option.id}
              type="button"
              onClick={() => onAnswer(option.id)}
            >
              <span className="min-w-0">
                <span className="block font-medium">{option.label}</span>
                {option.description && (
                  <span className="block text-[11px] font-normal text-[var(--text-muted)] mt-0.5">{option.description}</span>
                )}
              </span>
            </button>
          ))}
        </div>
      </fieldset>
    );
  }
  return (
    <form
      className="space-y-2"
      onSubmit={(event) => {
        event.preventDefault();
        const answer = value;
        setValue('');
        onAnswer(answer);
      }}
    >
      <label htmlFor={id} className="block text-xs font-medium text-[var(--text-primary)] break-words">
        {step.message}
      </label>
      <div className="flex items-center gap-2">
        <input
          id={id}
          type="password"
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          maxLength={16384}
          placeholder={step.placeholder}
          value={value}
          disabled={disabled}
          onChange={(event) => setValue(event.target.value)}
          className="flex-1 min-w-0 h-8 rounded-lg px-2.5 border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)] focus:outline-none focus:border-[var(--border-strong)]"
        />
        <button type="submit" className={primaryBtn} disabled={disabled || !value}>
          提交
        </button>
      </div>
    </form>
  );
}

export function ProviderAuthEvent({ event }: { event: AuthEvent }) {
  const [copied, setCopied] = useState(false);

  if (event.type === 'auth_url') {
    const url = safeAuthorizationUrl(event.url);
    return (
      <div className="space-y-1.5">
        {url ? (
          <a
            href={url}
            target="_blank"
            rel="noopener noreferrer"
            referrerPolicy="no-referrer"
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[var(--accent-brand)] text-[var(--accent-brand-fg)] text-xs font-medium hover:opacity-90 transition-opacity"
          >
            <span>打开官方授权页面</span>
            <ExternalLink className="w-3.5 h-3.5" />
          </a>
        ) : (
          <p role="alert" className="text-red-600 dark:text-red-400">
            授权链接不安全，请取消并核查厂商配置。
          </p>
        )}
        {event.instructions && <p className="text-[11px] text-[var(--text-secondary)] break-words">{event.instructions}</p>}
      </div>
    );
  }

  if (event.type === 'device_code') {
    const url = safeAuthorizationUrl(event.verificationUri);
    const copyCode = () => {
      try {
        void navigator.clipboard?.writeText(event.userCode);
        setCopied(true);
        setTimeout(() => setCopied(false), 1800);
      } catch {
        // ignore clipboard failure
      }
    };
    return (
      <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5 space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="text-[11px] text-[var(--text-muted)]">用户验证码：</span>
            <strong className="px-2 py-0.5 rounded bg-[var(--bg-surface-2)] border border-[var(--border-subtle)] font-mono text-sm tracking-wider text-[var(--text-primary)]">
              {event.userCode}
            </strong>
            <button
              type="button"
              onClick={copyCode}
              className="inline-flex items-center gap-1 px-2 py-1 rounded text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
              title="复制验证码"
            >
              {copied ? <Check className="w-3 h-3 text-emerald-500" /> : <Copy className="w-3 h-3" />}
              <span>{copied ? '已复制' : '复制'}</span>
            </button>
          </div>
          {url && (
            <a
              href={url}
              target="_blank"
              rel="noopener noreferrer"
              referrerPolicy="no-referrer"
              className="inline-flex items-center gap-1 text-xs font-medium text-[var(--accent-brand)] underline"
            >
              <span>打开官方设备验证页面</span>
              <ExternalLink className="w-3 h-3" />
            </a>
          )}
        </div>
      </div>
    );
  }

  return <p className="text-[11px] text-[var(--text-secondary)] break-words">{event.message}</p>;
}

/**
 * 订阅与 OAuth 账号选择器 / 列表：仅在「连接订阅」选择器展开时列出所有可选厂商，
 * 默认只展示已连接的账号，避免页面堆满未配置的大卡片。
 */
export function SubscriptionAuthGrid({
  methods,
  directAvailable = false,
  directConnected = false,
  busy,
  onStart,
  onLogout,
}: {
  methods: ProviderAuthMethod[];
  directAvailable?: boolean;
  directConnected?: boolean;
  busy: boolean;
  onStart(providerId: string, type: 'oauth' | 'api_key'): void;
  onLogout(providerId: string): void;
}) {
  const oauthProviders = oauthAuthProviders(methods);
  const extraKeys = extraStoredKeyProviders(methods);
  if (!directAvailable && oauthProviders.length === 0 && extraKeys.length === 0) return null;

  return (
    <div className="space-y-2.5">
      <div
        aria-label="选择要连接的订阅或 OAuth 账号"
        className="grid grid-cols-1 sm:grid-cols-2 gap-2"
      >
        {directAvailable && (
          <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5 flex items-center justify-between gap-2 min-w-0">
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 flex-wrap">
                <span className="font-semibold text-xs text-[var(--text-primary)] truncate">
                  ChatGPT 订阅（浏览器）
                </span>
                {directConnected && (
                  <span className="px-1.5 py-0.2 rounded-full text-[10px] bg-emerald-50 text-emerald-700 border border-emerald-200/60 dark:bg-emerald-950/50 dark:text-emerald-300 dark:border-emerald-800/60">
                    已连接
                  </span>
                )}
              </div>
              <p className="text-[11px] text-[var(--text-muted)] truncate mt-0.5">
                官网浏览器授权直连（需 1455 端口）
              </p>
            </div>
            <button
              type="button"
              className={directConnected ? actionBtn : primaryBtn}
              disabled={busy}
              onClick={() => onStart('chatgpt-subscription', 'oauth')}
            >
              {directConnected ? '重连' : '连接'}
            </button>
          </div>
        )}

        {oauthProviders.map((provider) => {
          const info = subscriptionDisplay(provider);
          if (!info) return null;
          const connectedOAuth = provider.credentialType === 'oauth';
          const connectedKey = provider.credentialType === 'api_key';
          const isConnected = connectedOAuth || connectedKey;

          return (
            <div
              key={provider.providerId}
              className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5 flex items-center justify-between gap-2 min-w-0"
            >
              <div className="min-w-0">
                <div className="flex items-center gap-1.5 flex-wrap">
                  <span className="font-semibold text-xs text-[var(--text-primary)] truncate">
                    {info.title}
                  </span>
                  <span className="px-1 py-0.2 rounded text-[9.5px] bg-[var(--bg-surface-2)] text-[var(--text-muted)] font-mono shrink-0">
                    {provider.providerId}
                  </span>
                  {connectedOAuth && (
                    <span className="px-1.5 py-0.2 rounded-full text-[10px] bg-emerald-50 text-emerald-700 border border-emerald-200/60 dark:bg-emerald-950/50 dark:text-emerald-300 dark:border-emerald-800/60">
                      已连接
                    </span>
                  )}
                  {connectedKey && (
                    <span className="px-1.5 py-0.2 rounded-full text-[10px] bg-sky-50 text-sky-700 border border-sky-200/60 dark:bg-sky-950/50 dark:text-sky-300 dark:border-sky-800/60">
                      API Key
                    </span>
                  )}
                </div>
                <p className="text-[11px] text-[var(--text-muted)] truncate mt-0.5" title={info.subtitle}>
                  {info.subtitle}
                  {typeof provider.modelCount === 'number' && provider.modelCount > 0 ? ` · ${provider.modelCount} 模型` : ''}
                </p>
              </div>

              <div className="flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  className={connectedOAuth ? actionBtn : primaryBtn}
                  disabled={busy}
                  onClick={() => {
                    if (
                      !isConnected ||
                      window.confirm(`重新授权「${info.title}」将替换当前实例凭据，所有使用该厂商的 Bot 都会受影响。继续？`)
                    ) {
                      onStart(provider.providerId, 'oauth');
                    }
                  }}
                >
                  {connectedOAuth ? '重连' : info.isSubscription ? '登录' : '授权'}
                </button>
                {isConnected && (
                  <button
                    type="button"
                    className={actionBtn}
                    disabled={busy}
                    onClick={() => onLogout(provider.providerId)}
                    title={`断开 ${info.title}`}
                  >
                    断开
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {extraKeys.length > 0 && (
        <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-[11px]">
          <span className="text-[var(--text-muted)]">其他实例授权凭据：</span>
          <div className="flex flex-wrap items-center gap-2">
            {extraKeys.map((provider) => (
              <span
                key={provider.providerId}
                className="inline-flex items-center gap-1.5 px-2 py-1 rounded-lg bg-[var(--bg-surface)] border border-[var(--border-subtle)]"
              >
                <span className="font-mono text-[var(--text-primary)]">{provider.providerId}</span>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => onLogout(provider.providerId)}
                  className="text-red-600 dark:text-red-400 hover:underline cursor-pointer disabled:opacity-40"
                >
                  断开
                </button>
              </span>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

export function ProviderAccounts({ onChanged }: { onChanged?: () => void | Promise<void> }) {
  const auth = useAuthState();
  const [metadataRevision, setMetadataRevision] = useState(0);
  const [methods, setMethods] = useState<ProviderAuthMethod[]>([]);
  const [direct, setDirect] = useState<{ connected: boolean; catalog: string; models: { id: string; name: string; selectable: boolean }[] }>();
  const [showAllDirectModels, setShowAllDirectModels] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);

  useEffect(() => {
    if (!auth.enabled || auth.required) return;
    let live = true;
    void api<typeof direct>('/api/provider-auth/direct').then(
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
      setError('断开未确认，请核查实例凭据和目录状态后重试。');
    } finally {
      setBusy(false);
    }
  };

  const refreshDirect = async () => {
    setBusy(true);
    setError('');
    setStatusNotice('');
    try {
      setDirect(await api<typeof direct>('/api/provider-auth/direct/refresh', { method: 'POST', body: '{}' }));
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
  const visibleDirectModels = showAllDirectModels ? directModels : directModels.slice(0, 8);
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
            className={pickerOpen ? actionBtn : primaryBtn}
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
                  <button type="button" className={actionBtn} disabled={busy} onClick={() => void cancel()}>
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
            <div className="space-y-2">
              {/* Connected ChatGPT Direct Card */}
              {direct?.connected && (
                <div
                  aria-label="ChatGPT 订阅"
                  className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5 shadow-[var(--shadow-xs)] space-y-2.5"
                >
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                    <div className="min-w-0 space-y-1">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="font-semibold text-xs sm:text-sm text-[var(--text-primary)]">
                          ChatGPT 订阅（浏览器直连）
                        </span>
                        <span className="px-1.5 py-0.2 rounded text-[10px] bg-[var(--bg-surface-2)] text-[var(--text-muted)] font-mono">
                          chatgpt-subscription
                        </span>
                        <span
                          role="status"
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-medium border bg-emerald-50 text-emerald-700 border-emerald-200/60 dark:bg-emerald-950/50 dark:text-emerald-300 dark:border-emerald-800/60"
                        >
                          <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
                          <span>已连接 ChatGPT 账号</span>
                        </span>
                        {direct.catalog === 'stale' && (
                          <span role="alert" className="px-2 py-0.5 rounded-full text-[10px] font-medium bg-amber-50 text-amber-700 border border-amber-200/60 dark:bg-amber-950/50 dark:text-amber-300 dark:border-amber-800/60">
                            目录陈旧，请刷新
                          </span>
                        )}
                      </div>
                      <p className="text-[11px] text-[var(--text-muted)]">
                        直连 OpenAI Responses API（需服务器 1455 回调端口，远端可粘贴回调地址）。
                      </p>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        className={actionBtn}
                        disabled={busy || running}
                        onClick={() => void start('chatgpt-subscription', 'oauth')}
                      >
                        重新登录
                      </button>
                      <button
                        type="button"
                        className={actionBtn}
                        disabled={busy || running}
                        onClick={() => {
                          if (window.confirm('更换账号将清空当前订阅目录，API key 不受影响。继续？')) {
                            void start('chatgpt-subscription', 'oauth');
                          }
                        }}
                      >
                        更换账号
                      </button>
                      <button type="button" className={actionBtn} disabled={busy || running} onClick={() => void refreshDirect()}>
                        <RefreshCw className={`w-3 h-3 text-[var(--text-muted)] ${busy ? 'animate-spin' : ''}`} />
                        <span>刷新模型</span>
                      </button>
                      <button
                        type="button"
                        className={actionBtn}
                        disabled={busy || running}
                        onClick={() =>
                          void logout(
                            'chatgpt-subscription',
                            '断开 ChatGPT 订阅连接？所有使用此订阅的 Bot 都会受影响，API key 不受影响。',
                            '已登出并刷新模型目录。',
                          )
                        }
                      >
                        <LogOut className="w-3 h-3 text-[var(--text-muted)]" />
                        <span>断开</span>
                      </button>
                    </div>
                  </div>

                  {directModels.length > 0 && (
                    <div className="pt-1 flex flex-wrap items-center gap-1.5">
                      <span className="text-[10.5px] text-[var(--text-muted)] mr-0.5">可用模型 ({directModels.length}):</span>
                      {visibleDirectModels.map((model) => (
                        <span
                          key={model.id}
                          className={`px-1.5 py-0.5 rounded border text-[10px] font-mono break-all ${
                            model.selectable
                              ? 'bg-[var(--bg-surface-2)] border-[var(--border-subtle)] text-[var(--text-primary)]'
                              : 'bg-amber-50/50 dark:bg-amber-950/30 border-amber-200/70 dark:border-amber-800/60 text-amber-700 dark:text-amber-300'
                          }`}
                          title={model.selectable ? model.id : '能力未知：需要权威元数据或显式运行配置，暂不可选择'}
                        >
                          {model.name}
                          {!model.selectable && ' · 能力未知'}
                        </span>
                      ))}
                      {directModels.length > 8 && (
                        <button
                          type="button"
                          onClick={() => setShowAllDirectModels((v) => !v)}
                          className="text-[10.5px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] underline cursor-pointer ml-1"
                        >
                          {showAllDirectModels ? '收起' : `查看全部 (${directModels.length})`}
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
                    className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5 shadow-[var(--shadow-xs)] flex flex-col sm:flex-row sm:items-center justify-between gap-2.5"
                  >
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-semibold text-xs sm:text-sm text-[var(--text-primary)]">{info.title}</span>
                        <span className="px-1.5 py-0.2 rounded text-[10px] bg-[var(--bg-surface-2)] text-[var(--text-muted)] font-mono">
                          {provider.providerId}
                        </span>
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-medium border bg-emerald-50 text-emerald-700 border-emerald-200/60 dark:bg-emerald-950/50 dark:text-emerald-300 dark:border-emerald-800/60">
                          <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
                          <span>{info.isSubscription ? '已连接（订阅）' : '已连接（OAuth）'}</span>
                        </span>
                        {typeof provider.modelCount === 'number' && provider.modelCount > 0 && (
                          <span className="inline-flex items-center gap-1 text-[11px] text-[var(--text-muted)]">
                            <Sparkles className="w-3 h-3 text-amber-500" />
                            <span>{provider.modelCount} 个模型可用</span>
                          </span>
                        )}
                      </div>
                      <p className="text-[11px] text-[var(--text-muted)]">{info.subtitle}</p>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        className={actionBtn}
                        disabled={busy || running}
                        onClick={() => {
                          if (window.confirm(`重新授权「${info.title}」将替换当前实例凭据，所有使用该厂商的 Bot 都会受影响。继续？`)) {
                            void start(provider.providerId, 'oauth');
                          }
                        }}
                      >
                        重新授权
                      </button>
                      <button
                        type="button"
                        className={actionBtn}
                        disabled={busy || running}
                        onClick={() =>
                          void logout(
                            provider.providerId,
                            `断开 ${info.title} 的实例凭据？所有使用该厂商的 Bot 都会受影响。`,
                            '已断开连接并刷新模型目录。',
                          )
                        }
                      >
                        <LogOut className="w-3 h-3 text-[var(--text-muted)]" />
                        <span>断开</span>
                      </button>
                    </div>
                  </div>
                );
              })}

              {/* Legacy extra API key credentials stored in auth.json */}
              {extraKeys.length > 0 && (
                <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-[11px]">
                  <span className="inline-flex items-center gap-1.5 text-[var(--text-muted)]">
                    <KeyRound className="w-3 h-3" />
                    <span>实例 auth.json 中的其他凭据：</span>
                  </span>
                  <div className="flex flex-wrap items-center gap-2">
                    {extraKeys.map((provider) => (
                      <span
                        key={provider.providerId}
                        className="inline-flex items-center gap-1.5 px-2 py-1 rounded-lg bg-[var(--bg-surface)] border border-[var(--border-subtle)]"
                      >
                        <span className="font-mono text-[var(--text-primary)]">{provider.providerId}</span>
                        <button
                          type="button"
                          disabled={busy || running}
                          onClick={() =>
                            void logout(
                              provider.providerId,
                              `断开 ${provider.providerId} 的实例凭据？`,
                              '已断开连接并刷新模型目录。',
                            )
                          }
                          className="text-red-600 dark:text-red-400 hover:underline cursor-pointer disabled:opacity-40"
                        >
                          断开
                        </button>
                      </span>
                    ))}
                  </div>
                </div>
              )}
            </div>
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
    </section>
  );
}
