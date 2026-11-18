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
  if (event.type === 'device_code') {
    const url = safeAuthorizationUrl(event.verificationUri);
    return <div><p>用户验证码：<strong>{event.userCode}</strong></p>{url && <a href={url} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer" className="underline">打开官方设备验证页面</a>}</div>;
  }
  return <p className="break-words">{event.message}</p>;
}

export function ProviderAccounts({ onChanged }: { onChanged?: () => void | Promise<void> }) {
  const auth = useAuthState();
  const [methods, setMethods] = useState<ProviderAuthMethod[]>([]);
  const [denied, setDenied] = useState(false);
  const [metadataRevision, setMetadataRevision] = useState(0);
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
  }, [auth.enabled, auth.required, metadataRevision]);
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
          setSnapshot(next); setError('');
          if (next.state !== 'running' && next.settled !== false) { live = false; setRunning(false); setMetadataRevision((value) => value + 1); await changed.current?.(); return; }
        }
      } catch {
        if (live) { setError('连接中断，授权状态未知。可重试取消；服务端最长五分钟后终止交互，已写入的凭据需显式登出。'); setSnapshot(undefined); }
      } finally {
        fetching = false;
        const delay = authPollDelay(document.visibilityState === 'visible', live && running);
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
    try { await attempt.current?.cancel(); setError('已请求取消，等待凭据与模型目录同步完成…'); }
    catch { setError('取消未确认。请重试；即使关闭页面，服务端也可能到五分钟超时才终止。'); }
    finally { setBusy(false); }
  };
  const logout = async (providerId: string) => {
    if (!window.confirm(`登出 ${providerId} 的实例凭据？同一实例的所有 Bot 都会受影响。`)) return;
    setBusy(true); setSnapshot(undefined); setError('');
    try { await providerAuth.logout(providerId); setRunning(false); setMetadataRevision((value) => value + 1); setError('已登出并刷新模型目录。'); await changed.current?.(); }
    catch { setError('登出未确认，请核查实例凭据和目录状态后重试。'); }
    finally { setBusy(false); }
  };

  const renderProvider = (provider: ProviderAuthMethod) => <div key={provider.providerId} className="flex flex-wrap items-center gap-2">
    <span className="break-all font-medium">{provider.providerId === 'openai-codex' ? 'Codex订阅（SDK legacy）' : provider.providerId === 'openai' ? 'OpenAI API key' : provider.providerId}</span>
    <span className="text-[var(--text-muted)]">{provider.credentialType === 'oauth' ? '已登录账号' : provider.credentialType === 'api_key' ? '已保存 API key' : '未保存实例凭据'}</span>
    {provider.methods.map((method) => <button type="button" className={button} key={method.type} disabled={busy || running}
      onClick={() => { if (window.confirm(`开始 ${method.name}？仅替换 ${provider.providerId} 的实例凭据，所有使用该厂商的 Bot 都会受影响。`)) void start(provider.providerId, method.type); }}>{method.type === 'oauth' ? '账号登录' : 'API key'} · {method.name}</button>)}
    <button type="button" className={button} disabled={busy || running} onClick={() => void logout(provider.providerId)}>登出 {provider.providerId}</button>
  </div>;

  return <section aria-label="订阅与账号授权" className="rounded-xl border border-[var(--border-subtle)] p-3 space-y-3 text-xs text-[var(--text-primary)] min-w-0">
    <h4 className="font-semibold text-sm">订阅与账号授权</h4>
    <p className="text-[var(--text-muted)]">Codex订阅（SDK legacy）使用设备验证码登录，不监听回调端口，可与 OpenAI API key 同时存在。Bot 选择 openai-codex 模型使用订阅，选择 openai 模型使用 API key；订阅失效不会自动改用 key。direct ChatGPT 登录不在此提供。</p>
    <p className="text-[var(--text-muted)]">凭据保存于当前实例，供所有 Bot 共用，不写入 Pi CLI。同一厂商重新登录会替换该厂商凭据；登出一个厂商不会登出另一个。已配置或环境中的 API key 可能在登出后重新生效。</p>
    <p className="text-[var(--text-muted)]">模型来自 SDK 静态清单，不代表账号全部可用；未知窗口与成本不作承诺。SDK 标注 Codex 为 legacy，尚未真实账号验收。旧 chatgpt-subscription 引用不会自动迁移或静默替换，升级前需单独核对映射与账号可用性。</p>
    <p className="text-[var(--text-muted)]">关闭设置时仅尽力取消；断网或关闭页面不能保证取消已送达，服务端最长五分钟后结束交互。取消不回滚凭据，需要清除时请登出。</p>
    {!auth.enabled || auth.required || denied ? <p role="status">需要启用访问密码并用当前浏览器重新登录。无密码局域网与 Bearer 模式不能管理账号；普通聊天仍可用。</p> : <>
      {methods.length === 0 && <p role="status">正在读取可用授权方式…</p>}
      {!running && <div className="space-y-3">
        <div className="space-y-3">{['openai-codex', 'openai'].flatMap((id) => methods.filter((provider) => provider.providerId === id)).map(renderProvider)}</div>
        <details><summary className="cursor-pointer py-2">其他厂商授权</summary><div className="space-y-3 pt-2">{methods.filter((provider) => !['openai', 'openai-codex'].includes(provider.providerId)).map(renderProvider)}</div></details>
      </div>}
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
