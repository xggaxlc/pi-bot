import React, { useId, useRef, useState } from 'react';
import { ArrowUpRight, KeyRound } from 'lucide-react';
import { SUBSCRIPTION_NAME, type ProviderAuthAttempt } from '../../../../../src/contracts/provider-auth';
import { Button } from '../../../ui/Button';
import { ConfirmDialog } from '../../dialogs/ConfirmDialog';
import { subscriptionErrorText, useSubscriptionAuth } from './useSubscriptionAuth';

function CallbackForm({ attempt, busy, onSubmit, onCancel }: {
  attempt: ProviderAuthAttempt;
  busy: boolean;
  onSubmit: (url: string) => Promise<void>;
  onCancel: () => Promise<void>;
}) {
  const inputId = useId();
  const instructionsId = useId();
  const input = useRef<HTMLInputElement>(null);
  const [canSubmit, setCanSubmit] = useState(false);

  function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const field = input.current;
    if (!field || busy) return;
    const url = field.value.trim();
    field.value = '';
    setCanSubmit(false);
    if (url) void onSubmit(url);
  }

  return (
    <form className="space-y-3 border-t border-[var(--border-subtle)] pt-3" onSubmit={submit} autoComplete="off">
      <div id={instructionsId} className="space-y-1.5 text-[var(--text-secondary)]">
        <p className="font-medium text-[var(--text-primary)]">等待浏览器授权</p>
        <ol className="list-decimal space-y-1 pl-5 leading-relaxed">
          <li>打开 ChatGPT 登录页，选择要使用的账号并同意使用 ChatGPT 套餐。</li>
          <li>
            登录后会跳到以 <code className="break-all text-[var(--text-primary)]">{attempt.callbackBase}</code> 开头的地址。
            如果页面显示无法连接，也可以从浏览器地址栏复制完整地址。
          </li>
          <li>回到这里粘贴完整地址，然后确认授权。</li>
        </ol>
      </div>
      <a
        href={attempt.authorizationUrl}
        target="_blank"
        rel="noopener noreferrer"
        className="inline-flex min-h-8 items-center gap-1.5 rounded-lg border border-[var(--border-strong)] px-3 font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
      >
        打开 ChatGPT 登录页 <ArrowUpRight className="size-3.5" aria-hidden="true" />
      </a>
      <div className="space-y-1.5">
        <label className="block font-medium text-[var(--text-primary)]" htmlFor={inputId}>完整回调地址</label>
        <input
          id={inputId}
          ref={input}
          type="password"
          autoComplete="off"
          spellCheck={false}
          disabled={busy}
          placeholder="在此粘贴浏览器地址栏中的完整地址"
          aria-describedby={instructionsId}
          onChange={(event) => setCanSubmit(Boolean(event.currentTarget.value.trim()))}
          className="w-full min-w-0 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2 text-sm text-[var(--text-primary)] placeholder:text-xs placeholder:text-[var(--text-muted)] focus:border-[var(--border-strong)] focus:outline-none"
        />
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" variant="primary" loading={busy} disabled={!canSubmit}>确认授权</Button>
        <Button variant="ghost" disabled={busy} onClick={() => void onCancel()}>取消登录</Button>
      </div>
    </form>
  );
}

export function SubscriptionAuthSection({ onModelsChanged }: {
  onModelsChanged?: () => void | Promise<void>;
}) {
  const headingId = useId();
  const auth = useSubscriptionAuth(onModelsChanged);
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const { status, busy } = auth;
  const attempt = status?.attempt;
  const connection = status?.connection;
  const connected = connection === 'connected';
  const reconnect = connection === 'reauthorization_required';
  const waiting = attempt?.phase === 'waiting' && attempt.authorizationUrl && attempt.callbackBase;
  const exchanging = attempt?.phase === 'exchanging';
  const error = auth.error ?? (attempt?.error ? subscriptionErrorText(attempt.error) : null);

  return (
    <section
      aria-labelledby={headingId}
      className="space-y-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5 text-xs shadow-[var(--shadow-xs)] sm:p-4"
    >
      <div className="flex items-start gap-2.5">
        <div className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-[var(--bg-surface-2)] text-[var(--text-secondary)]">
          <KeyRound className="size-4" aria-hidden="true" />
        </div>
        <div className="min-w-0 space-y-1">
          <h4 id={headingId} className="text-sm font-semibold text-[var(--text-primary)]">{SUBSCRIPTION_NAME}</h4>
          <p role="status" className="break-words leading-relaxed text-[var(--text-secondary)]">
            {connected ? '已连接' : reconnect ? '需要重新登录' : status?.enabled === false ? '当前实例未启用订阅连接'
              : status ? '尚未连接' : busy ? '正在读取授权状态…' : '授权状态暂时不可用'}
            {status?.account && <> · {status.account}</>}
          </p>
        </div>
      </div>

      {error && (
        <p role="alert" className="rounded-lg bg-rose-500/10 px-3 py-2 leading-relaxed text-rose-700 dark:text-rose-300">
          {error}
        </p>
      )}
      {auth.notice && <p role="status" className="leading-relaxed text-[var(--text-secondary)]">{auth.notice}</p>}
      {status?.enabled && (
        <p className="leading-relaxed text-[var(--text-secondary)]">授权由独立服务保存，GEM-Bot 重启或更新后可继续使用。</p>
      )}

      {status?.enabled === false && (
        <p className="leading-relaxed text-[var(--text-secondary)]">{subscriptionErrorText('subscription_disabled')}</p>
      )}

      {waiting && (
        <CallbackForm
          key={attempt.id}
          attempt={attempt}
          busy={busy}
          onSubmit={(url) => auth.submit(attempt.id, url)}
          onCancel={() => auth.cancel(attempt.id)}
        />
      )}
      {exchanging && (
        <div className="flex flex-wrap items-center gap-2">
          <p role="status" className="text-[var(--text-secondary)]">正在确认授权…</p>
          <Button variant="ghost" disabled={busy} onClick={() => void auth.cancel(attempt.id)}>取消登录</Button>
        </div>
      )}

      {status && connected && (
        <div className="space-y-2 border-t border-[var(--border-subtle)] pt-3">
          <p className="font-medium text-[var(--text-primary)]">账号可用模型</p>
          {status.models.length ? (
            <>
              <ul className="flex flex-wrap gap-1.5">
                {status.models.map((model) => (
                  <li key={model.id} title={model.id} className="break-all rounded-md bg-[var(--bg-surface-2)] px-2 py-1 text-[var(--text-primary)]">
                    {model.name}
                  </li>
                ))}
              </ul>
              <p className="leading-relaxed text-[var(--text-secondary)]">在 Bot 对话框的模型菜单选中订阅模型，然后开启新话题。</p>
            </>
          ) : (
            <p className="leading-relaxed text-[var(--text-secondary)]">
              {status.catalog === 'unavailable' ? subscriptionErrorText('catalog_unavailable') : '账号目录暂未列出可用模型。'}
            </p>
          )}
        </div>
      )}

      {!waiting && !exchanging && status?.enabled && (
        <div className="flex flex-wrap gap-2">
          <Button
            variant={connected ? 'outline' : 'primary'}
            loading={busy}
            onClick={() => void auth.start()}
          >
            {connected || reconnect ? '重新登录' : attempt?.phase === 'failed' ? '重试登录' : '使用 ChatGPT 继续'}
          </Button>
          {(connected || reconnect) && (
            <Button variant="ghost" disabled={busy} onClick={() => void auth.start(true)}>更换账号</Button>
          )}
          {connected && <Button variant="ghost" disabled={busy} onClick={() => void auth.refreshModels()}>刷新模型</Button>}
          {(connected || reconnect) && (
            <Button variant="ghost" disabled={busy} onClick={() => setConfirmDisconnect(true)}>断开连接</Button>
          )}
        </div>
      )}
      {!status && !busy && <Button variant="outline" onClick={() => void auth.reload()}>重试读取状态</Button>}

      <ConfirmDialog
        open={confirmDisconnect}
        onOpenChange={setConfirmDisconnect}
        title="断开 ChatGPT 订阅？"
        description="使用此订阅的 Bot 需要重新授权，或改选可用模型后继续。"
        confirmText="断开订阅"
        loading={busy}
        onConfirm={auth.disconnect}
      />
    </section>
  );
}
