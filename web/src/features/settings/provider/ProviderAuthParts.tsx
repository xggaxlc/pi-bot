import React, { useState } from 'react';
import { ConfirmDialog } from '../../dialogs/ConfirmDialog';
import { Check, Copy, ExternalLink } from 'lucide-react';
import { SecretInput } from '../../../components/SecretInput';
import {
  extraStoredKeyProviders,
  oauthAuthProviders,
  safeAuthorizationUrl,
  subscriptionDisplay,
} from '../../../lib/providerAuth';
import type { AuthEvent, AuthStep, ProviderAuthMethod } from '../../../lib/providerAuth';

export const providerActionBtn =
  'inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed whitespace-nowrap';

export const providerPrimaryBtn =
  'inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[var(--accent-brand)] text-[var(--accent-brand-fg)] text-xs font-medium hover:opacity-90 transition-opacity cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed whitespace-nowrap';

/** Kept separate so each server-issued step remounts and clears all previous answers. */
export function ProviderAuthPrompt({
  step,
  disabled,
  onAnswer,
}: {
  step: AuthStep;
  disabled: boolean;
  onAnswer(value: string): void;
}) {
  const [value, setValue] = useState('');
  const id = React.useId();
  if (step.type === 'select') {
    return (
      <fieldset disabled={disabled} className="space-y-2">
        <legend className="text-xs font-medium text-[var(--text-primary)] mb-1">{step.message}</legend>
        <div className="space-y-1.5">
          {step.options.map((option) => (
            <button
              className={`${providerActionBtn} w-full justify-between text-left py-2`}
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
        <SecretInput
          id={id}
          value={value}
          onChange={setValue}
          disabled={disabled}
          placeholder={step.placeholder}
          maxLength={16384}
          toggleLabel="输入内容"
          wrapperClassName="relative flex-1 flex items-center min-w-0"
          toggleClassName="absolute right-2 top-1/2 -translate-y-1/2 p-0.5 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
          className="w-full h-8 rounded-lg pl-2.5 pr-8 border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)] focus:outline-none focus:border-[var(--border-strong)]"
        />
        <button type="submit" className={providerPrimaryBtn} disabled={disabled || !value}>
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
  const [confirm, setConfirm] = useState<{ description: string; onConfirm: () => void } | null>(null);
  if (!directAvailable && oauthProviders.length === 0 && extraKeys.length === 0) return null;

  return (
    <>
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
              className={directConnected ? providerActionBtn : providerPrimaryBtn}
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
                  className={connectedOAuth ? providerActionBtn : providerPrimaryBtn}
                  disabled={busy}
                  onClick={() => {
                    if (!isConnected) {
                      onStart(provider.providerId, 'oauth');
                      return;
                    }
                    setConfirm({
                      description: `重新授权「${info.title}」将替换当前实例凭据，所有使用该厂商的 Bot 都会受影响。继续？`,
                      onConfirm: () => onStart(provider.providerId, 'oauth'),
                    });
                  }}
                >
                  {connectedOAuth ? '重连' : info.isSubscription ? '登录' : '授权'}
                </button>
                {isConnected && (
                  <button
                    type="button"
                    className={providerActionBtn}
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
    </>
  );
}
