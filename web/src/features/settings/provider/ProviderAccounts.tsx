import React, { useEffect, useRef, useState } from 'react';
import { api } from '../../../lib/api';
import { useAuthState } from '../../../lib/auth';
import { authPollDelay, authStateText, otherProviderMethods, ProviderAuthAttempt, providerAuth, safeAuthorizationUrl } from '../../../lib/providerAuth';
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

/**
 * 「其他厂商授权」折叠区：没有专属卡片的厂商（`anthropic`、`github-copilot`、`openrouter`、`xai` 等）的
 * OAuth/订阅登录与实例凭据登出入口。ChatGPT 订阅卡与 OpenAI API key 卡已在上面，不在此重复。
 *
 * 独立成展示组件是为了能单独渲染断言：`ProviderAccounts` 自己取状态，SSR 下只有无密码分支可见。
 */
export function OtherProviderAuth({ methods, busy, onStart, onLogout }: {
  methods: ProviderAuthMethod[];
  busy: boolean;
  onStart(providerId: string, type: 'oauth' | 'api_key'): void;
  onLogout(providerId: string): void;
}) {
  const providers = otherProviderMethods(methods);
  if (providers.length === 0) return null;
  return <section aria-label="其他厂商授权" className="rounded-xl border border-[var(--border-subtle)] p-3 space-y-3 text-xs text-[var(--text-primary)] min-w-0">
    <details>
      <summary className="cursor-pointer py-1 font-semibold text-sm">其他厂商授权</summary>
      <p className="pt-1 text-[var(--text-muted)]">基于实例凭据的厂商授权入口，凭据保存于当前实例、所有 Bot 共用；已由上方专属卡管理的连接不在此重复。</p>
      <div className="space-y-3 pt-2">
        {providers.map((provider) => <div key={provider.providerId} className="flex flex-wrap items-center gap-2">
          <span className="break-all font-medium">{provider.providerId}</span>
          <span className="text-[var(--text-muted)]">{provider.credentialType === 'oauth' ? '已连接（账号授权）' : provider.credentialType === 'api_key' ? '已连接（API key）' : '未连接'}</span>
          {provider.methods.map((method) => <button type="button" key={method.type} className={button} disabled={busy}
            onClick={() => { if (window.confirm(`开始 ${provider.providerId} 的${method.type === 'oauth' ? '账号登录' : ' API key 登录'}？仅替换该厂商的实例凭据，所有使用该厂商的 Bot 都会受影响。`)) onStart(provider.providerId, method.type); }}>
            {method.type === 'oauth' ? '账号登录' : 'API key'} · {method.name}
          </button>)}
          <button type="button" className={button} disabled={busy} onClick={() => onLogout(provider.providerId)}>登出 {provider.providerId}</button>
        </div>)}
      </div>
    </details>
  </section>;
}

export function ProviderAccounts({ onChanged }: { onChanged?: () => void | Promise<void> }) {
  const auth = useAuthState();
  const [metadataRevision, setMetadataRevision] = useState(0);
  const [methods, setMethods] = useState<ProviderAuthMethod[]>([]);
  const [direct, setDirect] = useState<{ connected: boolean; catalog: string; models: { id: string; name: string; selectable: boolean }[] }>();
  useEffect(() => {
    if (!auth.enabled || auth.required) return;
    let live = true;
    void api<typeof direct>('/api/provider-auth/direct').then(value => { if (live) setDirect(value); }, () => {});
    return () => { live = false; };
  }, [auth.enabled, auth.required, metadataRevision]);
  const [denied, setDenied] = useState(false);
  const [snapshot, setSnapshot] = useState<ProviderAuthSnapshot>();
  const [running, setRunning] = useState(false);
  const [busy, setBusy] = useState(false);
  const [selected, setSelected] = useState('');
  const [error, setError] = useState('');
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
  const logout = async (providerId: string, confirmText: string, doneText: string) => {
    if (!window.confirm(confirmText)) return;
    setBusy(true); setSnapshot(undefined); setError('');
    try { await providerAuth.logout(providerId); setRunning(false); setMetadataRevision((value) => value + 1); setError(doneText); await changed.current?.(); }
    catch { setError('登出未确认，请核查实例凭据和目录状态后重试。'); }
    finally { setBusy(false); }
  };

  const refresh = async () => {
    setBusy(true); setError('');
    try { setDirect(await api<typeof direct>('/api/provider-auth/direct/refresh', { method: 'POST', body: '{}' })); await changed.current?.(); }
    catch { setError('无法刷新账号模型，已保留原目录，请重试。'); }
    finally { setBusy(false); }
  };

  return <>
    <section aria-label="ChatGPT 订阅" className="rounded-xl border border-[var(--border-subtle)] p-3 space-y-3 text-xs text-[var(--text-primary)] min-w-0">
    <h4 className="font-semibold text-sm">ChatGPT 订阅</h4>
    <p role="status">{direct?.connected ? '已连接 ChatGPT 账号' : '尚未连接'}</p>
    <p className="text-[var(--text-muted)]">通过官方浏览器授权连接 Pi-bot。凭据独立保存在当前 Pi-bot 实例，不覆盖下方厂商的 API key，订阅失效不会改用 key。</p>
    <p className="text-[var(--text-muted)]">登录需要服务器 1455 回调端口可用；端口被占用时请结束其他登录后重试。远端浏览器可按步骤粘贴完整回调地址。官网应用名称与额度管理由 OpenAI 提供。</p>
    {direct?.catalog === 'stale' && <p role="alert">账号模型目录已陈旧或暂不可用，请刷新或重新授权。</p>}
    <div className="flex flex-wrap gap-2">{direct?.models.map(model => <span key={model.id} className="rounded-lg border border-[var(--border-subtle)] px-2 py-1 break-all" title={model.selectable ? model.id : '能力未知：需要权威元数据或显式运行配置，暂不可选择'}>{model.name}{!model.selectable && ' · 能力未知（暂不可选）'}</span>)}</div>
    <p className="text-[var(--text-muted)]">关闭设置时仅尽力取消；断网或关闭页面不能保证取消已送达，服务端最长五分钟后结束交互。取消不回滚凭据，需要清除时请登出。</p>
    {!auth.enabled || auth.required || denied ? <p role="status">需要启用访问密码并用当前浏览器重新登录。无密码局域网与 Bearer 模式不能管理账号；普通聊天仍可用。</p> : <>
      {methods.length === 0 && <p role="status">正在读取可用授权方式…</p>}
      {!running && <div className="space-y-3">
        <div className="flex flex-wrap gap-2">
          <button type="button" className={button} disabled={busy || !methods.some(m => m.providerId === 'chatgpt-subscription')} onClick={() => void start('chatgpt-subscription', 'oauth')}>{direct?.connected ? '重新登录' : '连接 ChatGPT 账号'}</button>
          {direct?.connected && <>
            <button type="button" className={button} disabled={busy} onClick={() => { if (window.confirm('更换账号将清空当前订阅目录，API key 不受影响。继续？')) void start('chatgpt-subscription', 'oauth'); }}>更换账号</button>
            <button type="button" className={button} disabled={busy} onClick={() => void refresh()}>刷新模型</button>
            <button type="button" className={button} disabled={busy}
              onClick={() => void logout('chatgpt-subscription', '断开 ChatGPT 订阅连接？所有使用此订阅的 Bot 都会受影响，API key 不受影响。', '已登出并刷新模型目录。')}>断开连接</button>
          </>}
        </div>
      </div>}
      {running && <div className="space-y-3 rounded-lg bg-[var(--bg-surface-2)] p-3" aria-label={`${selected === 'chatgpt-subscription' ? 'ChatGPT' : selected} 授权交互`}>
        <p role="status" aria-live="polite">{selected === 'chatgpt-subscription' ? 'ChatGPT' : selected} · {authStateText.running}</p>
        {snapshot?.interaction.events.map((event, index) => <ProviderAuthEvent key={index} event={event} />)}
        {snapshot?.interaction.prompt && <ProviderAuthPrompt key={snapshot.interaction.prompt.id} step={snapshot.interaction.prompt.step} disabled={busy} onAnswer={(value) => void answer(value)} />}
        <button type="button" className={button} disabled={busy} onClick={() => void cancel()}>取消授权</button>
      </div>}
      {snapshot && snapshot.state !== 'running' && <p role="status" aria-live="polite">{snapshot.errorCode === 'callback_port_unavailable' ? '1455 回调端口被占用。请结束其他未完成登录后点击重新登录重试；粘贴回调不能绕过端口占用。' : authStateText[snapshot.state]}</p>}
    </>}
  </section>
  {!auth.enabled || auth.required || denied ? null : <OtherProviderAuth methods={methods} busy={busy || running}
    onStart={(providerId, type) => void start(providerId, type)}
    onLogout={(providerId) => void logout(providerId, `登出 ${providerId} 的实例凭据？所有使用该厂商的 Bot 都会受影响。`, '已登出并刷新模型目录。')} />}
  {error && <p role="alert" className="break-words">{error}</p>}
  </>;
}
