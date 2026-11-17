import { useEffect, useRef, useState } from 'react';
import type { ProviderAuthErrorCode, ProviderAuthStatus } from '../../../../../src/contracts/provider-auth';
import { subscriptionAuth } from '../../../lib/api';

const errorMessages: Record<ProviderAuthErrorCode, string> = {
  forbidden_origin: '请从当前 Bot 网页打开订阅设置。',
  session_required: '浏览器授权会话已更新，请重新发起登录。',
  attempt_busy: '有一项授权操作正在进行，请稍后再试。',
  attempt_missing: '找不到这次授权，请重新发起登录。',
  attempt_expired: '这次登录已过期，请重新发起登录。',
  callback_invalid: '登录回调地址无效。请复制本次登录结束后的完整地址。',
  consent_denied: '授权已拒绝。可以重新登录并同意使用 ChatGPT 套餐。',
  permission_missing: '这个账号尚未授予套餐使用权限，请重新登录并检查授权选项。',
  identity_invalid: '无法验证账号身份，请重新登录。',
  reauthorization_required: '订阅授权已失效，请重新登录。',
  port_unavailable: '暂时无法打开授权回调端口，请稍后再试。',
  authorization_failed: '授权失败，请重新登录。',
  catalog_unavailable: '暂时无法读取账号的模型，请刷新模型列表。',
  release_maintenance: '服务正在维护，请在恢复后重试。',
  subscription_disabled: '此实例尚未启用 ChatGPT 订阅连接。',
  service_unavailable: '暂时无法连接订阅服务，请重试。',
};

export function subscriptionErrorText(code: unknown): string {
  return typeof code === 'string' && Object.prototype.hasOwnProperty.call(errorMessages, code)
    ? errorMessages[code as ProviderAuthErrorCode]
    : errorMessages.service_unavailable;
}

function errorCode(error: unknown): unknown {
  return error instanceof Error && 'code' in error ? error.code : undefined;
}

type Operation = (signal: AbortSignal) => Promise<ProviderAuthStatus>;

export function useSubscriptionAuth(onModelsChanged?: () => void | Promise<void>) {
  const [status, setStatus] = useState<ProviderAuthStatus | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const lifetime = useRef<AbortController | null>(null);
  const running = useRef(false);
  const lastModels = useRef<string>();

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    lifetime.current = controller;
    running.current = true;
    void subscriptionAuth.session(signal).then(
      (next) => { if (!signal.aborted) setStatus(next); },
      (failure) => { if (!signal.aborted) setError(subscriptionErrorText(errorCode(failure))); },
    ).finally(() => {
      if (signal.aborted) return;
      running.current = false;
      setBusy(false);
    });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (!status) return;
    const key = JSON.stringify([status.connection, status.models]);
    if (key === lastModels.current) return;
    const previous = lastModels.current;
    lastModels.current = key;
    if (previous !== undefined || status.connection === 'connected') {
      void Promise.resolve().then(() => onModelsChanged?.()).catch(() => {
        setError('订阅状态已更新，暂时无法更新模型选择列表。请刷新页面。');
      });
    }
  }, [status, onModelsChanged]);

  const attemptPhase = status?.attempt?.phase;
  const enabled = status?.enabled;
  useEffect(() => {
    if (busy || !enabled) return;
    const controller = new AbortController();
    const { signal } = controller;
    let refreshing = false;
    const refresh = async () => {
      if (running.current || refreshing) return;
      refreshing = true;
      try {
        let next: ProviderAuthStatus;
        try {
          next = await subscriptionAuth.status(signal);
        } catch (failure) {
          if (signal.aborted || running.current || errorCode(failure) !== 'session_required') return;
          next = await subscriptionAuth.session(signal);
        }
        if (!signal.aborted && !running.current) setStatus(next);
      } catch {
        // Keep the last status during a brief outage; explicit actions report errors.
      } finally {
        refreshing = false;
      }
    };
    const poll = attemptPhase === 'waiting' || attemptPhase === 'exchanging';
    const timer = poll ? window.setInterval(() => void refresh(), 1500) : undefined;
    const onFocus = () => void refresh();
    window.addEventListener('focus', onFocus);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      window.removeEventListener('focus', onFocus);
    };
  }, [attemptPhase, busy, enabled]);

  async function run(operation: Operation, success?: string) {
    const signal = lifetime.current?.signal;
    if (!signal || signal.aborted || running.current) return;
    running.current = true;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const next = await operation(signal);
      if (!signal.aborted) {
        setStatus(next);
        if (success) setNotice(success);
      }
    } catch (failure) {
      if (signal.aborted) return;
      const code = errorCode(failure);
      setError(subscriptionErrorText(code));
      // A failed response can still have changed the attempt. Read it back without retrying the operation.
      try {
        const next = code === 'session_required'
          ? await subscriptionAuth.session(signal) : await subscriptionAuth.status(signal);
        if (!signal.aborted) setStatus(next);
      } catch {
        // Keep the error from the attempted operation.
      }
    } finally {
      if (!signal.aborted) {
        running.current = false;
        setBusy(false);
      }
    }
  }

  return {
    status, busy, error, notice,
    reload: () => run(subscriptionAuth.session),
    start: (newAccount = false) => run((signal) => subscriptionAuth.start(newAccount, signal)),
    submit: (id: string, url: string) => run((signal) => subscriptionAuth.callback(id, url, signal)),
    cancel: (id: string) => run((signal) => subscriptionAuth.cancel(id, signal), '已取消本次登录。'),
    refreshModels: () => run(subscriptionAuth.refreshModels),
    disconnect: () => run(async (signal) => {
      const result = await subscriptionAuth.disconnect(signal);
      if (!signal.aborted) {
        setNotice(result.revoked
          ? '已断开本实例的订阅连接。'
          : '已断开本实例的订阅连接。若需要撤销远端授权，请前往 ChatGPT 设置。');
      }
      return result.status;
    }),
  };
}
