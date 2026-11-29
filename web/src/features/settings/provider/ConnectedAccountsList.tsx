import React, { useState } from 'react';
import { KeyRound, LogOut, RefreshCw, Sparkles } from 'lucide-react';
import { subscriptionDisplay, type ProviderAuthMethod } from '../../../lib/providerAuth';
import { providerActionBtn } from './ProviderAuthParts';
import { ConfirmDialog } from '../../dialogs/ConfirmDialog';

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
}) {
  const visibleDirectModels = showAllDirectModels ? directModels : directModels.slice(0, 8);
  const [confirm, setConfirm] = useState<{ description: string; onConfirm: () => void } | null>(null);

  return (
    <>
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
                className={providerActionBtn}
                disabled={busy || running}
                onClick={() => onStart('chatgpt-subscription', 'oauth')}
              >
                重新登录
              </button>
              <button
                type="button"
                className={providerActionBtn}
                disabled={busy || running}
                onClick={() => {
                  setConfirm({
                    description: '更换账号将清空当前订阅目录，API key 不受影响。继续？',
                    onConfirm: () => onStart('chatgpt-subscription', 'oauth'),
                  });
                }}
              >
                更换账号
              </button>
              <button type="button" className={providerActionBtn} disabled={busy || running} onClick={onRefreshDirect}>
                <RefreshCw className={`w-3 h-3 text-[var(--text-muted)] ${busy ? 'animate-spin' : ''}`} />
                <span>刷新模型</span>
              </button>
              <button
                type="button"
                className={providerActionBtn}
                disabled={busy || running}
                onClick={() =>
                  onLogout(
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
                  onClick={onToggleShowAllDirectModels}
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
                className={providerActionBtn}
                disabled={busy || running}
                onClick={() => {
                  setConfirm({
                    description: `重新授权「${info.title}」将替换当前实例凭据，所有使用该厂商的 Bot 都会受影响。继续？`,
                    onConfirm: () => onStart(provider.providerId, 'oauth'),
                  });
                }}
              >
                重新授权
              </button>
              <button
                type="button"
                className={providerActionBtn}
                disabled={busy || running}
                onClick={() =>
                  onLogout(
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
                    onLogout(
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
