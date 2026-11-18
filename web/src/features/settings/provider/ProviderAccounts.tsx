import React, { useEffect, useRef, useState } from 'react';
import { useAuthState } from '../../../lib/auth';
import { authPollDelay, authStateText, ProviderAuthAttempt, providerAuth, safeAuthorizationUrl } from '../../../lib/providerAuth';
import type { AuthEvent, AuthStep, ProviderAuthMethod, ProviderAuthSnapshot } from '../../../lib/providerAuth';

const button = 'px-3 py-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] disabled:opacity-40';

/** Kept separate so each server-issued step remounts and clears all previous answers. */
export function ProviderAuthPrompt({ step, disabled, onAnswer }: { step: AuthStep; disabled: boolean; onAnswer(value: string): void }) {
  const [value, setValue] = useState('');
  const id = React.useId();
  if (step.type === 'select') return <fieldset disabled={disabled} className="space-y-2">
    <legend>{step.message}</legend>
    {step.options.map((option) => <button className={`${button} block w-full text-left`} key={option.id} type="button" onClick={() => onAnswer(option.id)}>
      {option.label}{option.description && <span className="block text-[var(--text-muted)]">{option.description}</span>}
    </button>)}
  </fieldset>;
  return <form className="space-y-2" onSubmit={(event) => { event.preventDefault(); const answer = value; setValue(''); onAnswer(answer); }}>
    <label htmlFor={id} className="block break-words">{step.message}</label>
    <input id={id} type="password" autoComplete="off" autoCapitalize="off" spellCheck={false} maxLength={16384}
      placeholder={step.placeholder} value={value} disabled={disabled} onChange={(event) => setValue(event.target.value)}
      className="w-full min-w-0 rounded-lg p-2 border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)]" />
    <button type="submit" className={button} disabled={disabled || !value}>提交此步骤</button>
  </form>;
}

export function ProviderAuthEvent({ event }: { event: AuthEvent }) {
  if (event.type === 'auth_url') {
    const url = safeAuthorizationUrl(event.url);
    return <div className="space-y-1">{url ? <a href={url} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer" className="underline text-[var(--accent-brand)]">打开官方授权页面</a> : <p role="alert">授权链接不安全，请取消并核查厂商配置。</p>}
      {event.instructions && <p className="break-words">{event.instructions}</p>}</div>;
  }
  // Pending maintainer contract: don't silently turn an unresolved device-code policy into UI support.
  if (event.type === 'device_code') return <p role="alert">设备码展示规则尚待底座维护者确认。此方式暂不可用，请取消并选择其他方式。</p>;
  return <p className="break-words">{event.message}</p>;
}

export function ProviderAccounts({ onChanged }: { onChanged?: () => void | Promise<void> }) {
  const auth = useAuthState();
  const [methods, setMethods] = useState<ProviderAuthMethod[]>([]);
  const [denied, setDenied] = useState(false);
  const [snapshot, setSnapshot] = useState<ProviderAuthSnapshot>();
  const [running, setRunning] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [selected, setSelected] = useState('');
  const attempt = useRef<ProviderAuthAttempt>();
  const changed = useRef(onChanged);
  changed.current = onChanged;

  useEffect(() => {
    if (!auth.enabled || auth.required) return;
    let live = true;
    void providerAuth.methods().then((data) => { if (live) { setMethods(data); setDenied(false); } }, () => { if (live) setDenied(true); });
    return () => { live = false; };
  }, [auth.enabled, auth.required]);
  useEffect(() => () => { attempt.current?.dispose(); }, []);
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
          if (next.state !== 'running') { setRunning(false); await changed.current?.(); return; }
        }
      } catch {
        if (live) { setError('连接中断，授权状态未知。可重试取消；服务端最长五分钟后终止交互，已写入的凭据需显式登出。'); setSnapshot(undefined); }
      } finally {
        fetching = false;
        const delay = authPollDelay(document.visibilityState === 'visible', live);
        if (delay !== undefined) timer = setTimeout(() => void poll(), delay);
      }
    };
    const visibility = () => { if (timer) clearTimeout(timer); void poll(); };
    document.addEventListener('visibilitychange', visibility);
    void poll();
    return () => { live = false; if (timer) clearTimeout(timer); document.removeEventListener('visibilitychange', visibility); };
  }, [running]);

  const start = async (providerId: string, type: 'oauth' | 'api_key') => {
    if (busy || running) return;
    setBusy(true); setError(''); setSnapshot(undefined); setSelected(providerId);
    attempt.current?.dispose();
    const current = new ProviderAuthAttempt();
    attempt.current = current;
    try { await current.start(providerId, type); setRunning(true); }
    catch { setError('无法开始授权。可能已有其他浏览器在操作，或会话已失效。'); }
    finally { setBusy(false); }
  };
  const answer = async (value: string) => {
    if (!snapshot?.interaction.prompt || busy) return;
    setBusy(true); setError('');
    try { await attempt.current?.answer(snapshot.interaction.prompt.id, value); setSnapshot(undefined); }
    catch { setSnapshot(undefined); setError('提交失败或步骤已过期；正在重新读取状态，请勿重复提交旧答案。'); }
    finally { setBusy(false); }
  };
  const cancel = async () => {
    setBusy(true); setSnapshot(undefined);
    try { await attempt.current?.cancel(); setRunning(false); setError(authStateText.cancelled); await changed.current?.(); }
    catch { setError('取消未确认。请重试；即使关闭页面，服务端也可能到五分钟超时才终止。'); }
    finally { setBusy(false); }
  };
  const logout = async (providerId: string) => {
    if (!window.confirm(`登出 ${providerId} 的实例凭据？同一实例的所有 Bot 都会受影响。`)) return;
    setBusy(true); setSnapshot(undefined); setError('');
    try { await providerAuth.logout(providerId); setRunning(false); setError('已登出并刷新模型目录。'); await changed.current?.(); }
    catch { setError('登出未确认，请核查实例凭据和目录状态后重试。'); }
    finally { setBusy(false); }
  };

  return <section aria-label="订阅与账号授权" className="rounded-xl border border-[var(--border-subtle)] p-3 space-y-3 text-xs text-[var(--text-primary)] min-w-0">
    <h4 className="font-semibold text-sm">订阅与账号授权</h4>
    <p className="text-[var(--text-muted)]">订阅登录与 API key 计费不同。凭据保存于当前实例，供所有 Bot 共用，不写入 Pi CLI。每个厂商只保存一种凭据，切换方式会覆盖已有登录；API key 配置不保证被保留。</p>
    <p className="text-[var(--text-muted)]">关闭设置时仅尽力取消；断网或关闭页面不能保证取消已送达，服务端最长五分钟后结束交互。取消不回滚凭据，需要清除时请登出。</p>
    {!auth.enabled || auth.required || denied ? <p role="status">需要启用访问密码并用当前浏览器重新登录。无密码局域网与 Bearer 模式不能管理账号；普通聊天仍可用。</p> : <>
      {methods.length === 0 && <p role="status">正在读取可用授权方式…</p>}
      <div className="space-y-2">{methods.map((provider) => <div key={provider.providerId} className="flex flex-wrap items-center gap-2">
        <span className="break-all font-medium">{provider.providerId}</span>
        {provider.methods.map((method) => <button type="button" className={button} key={method.type} disabled={busy || running}
          onClick={() => { if (window.confirm(`开始 ${method.name}？同厂商已有凭据可能被覆盖。`)) void start(provider.providerId, method.type); }}>{method.type === 'oauth' ? '账号登录' : 'API key'} · {method.name}</button>)}
        <button type="button" className={button} disabled={busy || running} onClick={() => void logout(provider.providerId)}>登出 {provider.providerId}</button>
      </div>)}</div>
      {running && <div className="space-y-3 rounded-lg bg-[var(--bg-surface-2)] p-3" aria-label={`${selected} 授权交互`}>
        <p role="status" aria-live="polite">{selected} · {authStateText.running}</p>
        {snapshot?.interaction.events.map((event, index) => <ProviderAuthEvent key={index} event={event} />)}
        {snapshot?.interaction.prompt && <ProviderAuthPrompt key={snapshot.interaction.prompt.id} step={snapshot.interaction.prompt.step} disabled={busy} onAnswer={(value) => void answer(value)} />}
        <button type="button" className={button} disabled={busy} onClick={() => void cancel()}>取消授权</button>
      </div>}
      {snapshot && snapshot.state !== 'running' && <p role="status" aria-live="polite">{authStateText[snapshot.state]}</p>}
    </>}
    {error && <p role="alert" className="break-words">{error}</p>}
  </section>;
}
