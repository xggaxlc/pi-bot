import { t } from './i18n';
import { useSyncExternalStore } from 'react';

export interface AuthClientState {
  /** 当前是否需要用户输入密码才能继续访问工作区。 */
  required: boolean;
  /** 服务端是否启用了密码鉴权。 */
  enabled: boolean;
}

const INITIAL_AUTH_STATE: AuthClientState = Object.freeze({
  required: false,
  enabled: false,
});

let currentState: AuthClientState = INITIAL_AUTH_STATE;
const listeners = new Set<() => void>();
/** 锁屏 / 退出登录时必须清空的内存缓存（由各缓存模块在初始化时注册）。 */
const lockCleanups = new Set<() => void>();

function emitChange(): void {
  for (const listener of listeners) {
    listener();
  }
}

export function getAuthState(): AuthClientState {
  return currentState;
}

export function resetAuthState(): void {
  if (currentState === INITIAL_AUTH_STATE) return;
  currentState = INITIAL_AUTH_STATE;
  emitChange();
}

/**
 * 注册「锁屏 / 退出登录时要清空的内存缓存」（观察者，`markAuthRequired()` 时逐个调用）。
 *
 * 为什么反着注册：缓存模块（会话正文 LRU、DM cid、分身去重在途池）都要在锁屏时清空，但它们自己又间接依赖
 * `lib/api`，而 `lib/api/client` 需要本模块的 `markAuthRequired()`。本模块直接 import 那三个清理函数会形成
 * `auth ↔ subagentsFetch ↔ api/client` 的运行期环（初始化顺序一变就拿到半截模块）。改成各缓存模块注册后，
 * 依赖方向只剩「缓存 → auth」这一条边，环消失。
 *
 * 返回注销函数（测试用；业务代码在模块初始化时调一次即可）。
 */
export function onAuthRequired(cleanup: () => void): () => void {
  lockCleanups.add(cleanup);
  return () => {
    lockCleanups.delete(cleanup);
  };
}

function clearCachedWorkspaceData(): void {
  for (const cleanup of lockCleanups) {
    cleanup();
  }
}

export function markAuthRequired(): void {
  // 先清缓存再看状态：即使已经处于锁定态，重复的 401 也要把这一轮缓存清掉。
  clearCachedWorkspaceData();
  if (currentState.required && currentState.enabled) return;
  currentState = Object.freeze({
    required: true,
    enabled: true,
  });
  emitChange();
}

export function markAuthAuthenticated(enabled = currentState.enabled): void {
  if (!currentState.required && currentState.enabled === enabled) return;
  currentState = Object.freeze({
    required: false,
    enabled,
  });
  emitChange();
}

function subscribeAuth(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getServerAuthSnapshot(): AuthClientState {
  return INITIAL_AUTH_STATE;
}

export function useAuthState(): AuthClientState {
  return useSyncExternalStore(subscribeAuth, getAuthState, getServerAuthSnapshot);
}

export function isUnauthorizedError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const record = err as { code?: unknown; status?: unknown };
  return record.code === 'unauthorized' || record.status === 401;
}

export async function loginWithPassword(
  password: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: true } | { ok: false; error: string; code?: string }> {
  const trimmed = password.trim();
  if (!trimmed) {
    return { ok: false, error: t('auth.required'), code: 'password_required' };
  }
  try {
    const res = await fetchImpl('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: trimmed }),
    });
    let data: { ok?: boolean; enabled?: boolean; error?: string; code?: string } = {};
    try {
      data = (await res.json()) as typeof data;
    } catch {
      // Ignore malformed body
    }
    if (!res.ok) {
      return {
        ok: false,
        error: data.error || (res.status === 429 ? t('auth.tooManyAttempts') : t('auth.wrongPassword')),
        code: data.code,
      };
    }
    markAuthAuthenticated(data.enabled ?? true);
    return { ok: true };
  } catch {
    return { ok: false, error: t('auth.networkError') };
  }
}

export async function logoutSession(fetchImpl: typeof fetch = fetch): Promise<void> {
  try {
    await fetchImpl('/api/auth/logout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
  } catch {
    // Ignore logout network error and still lock local view
  }
  markAuthRequired();
}

/** Probe `/api/auth/status` after transport errors (e.g. EventSource) so expired sessions lock instead of looping. */
export async function probeAuthRequired(fetchImpl: typeof fetch = fetch): Promise<boolean> {
  try {
    const res = await fetchImpl('/api/auth/status', { cache: 'no-store' });
    if (!res.ok) return false;
    const data = (await res.json()) as { enabled?: boolean; authenticated?: boolean };
    if (data?.enabled === true && data?.authenticated === false) {
      markAuthRequired();
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function resolveSafeOAuthReturnPath(search: string): string | null {
  const raw = new URLSearchParams(search).get('next');
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith('/oauth/authorize') || trimmed.startsWith('//') || trimmed.includes('\\')) {
    return null;
  }
  try {
    const url = new URL(trimmed, 'http://localhost');
    if (url.origin !== 'http://localhost' || url.pathname !== '/oauth/authorize') return null;
    return `${url.pathname}${url.search}`;
  } catch {
    return null;
  }
}

export function redirectPendingOAuthReturn(): boolean {
  if (typeof window === 'undefined') return false;
  const nextPath = resolveSafeOAuthReturnPath(window.location.search);
  if (!nextPath) return false;
  window.location.replace(nextPath);
  return true;
}
