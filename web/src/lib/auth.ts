import { useSyncExternalStore } from 'react';
import { clearDmConversationCache } from './dmThreadCache';
import { clearSubagentInflightCache } from './subagentsFetch';
import { clearTranscriptMemoryCache } from './transcriptCache';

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

export function markAuthRequired(): void {
  clearTranscriptMemoryCache();
  clearDmConversationCache();
  clearSubagentInflightCache();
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
    return { ok: false, error: '请输入访问密码', code: 'password_required' };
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
        error: data.error || (res.status === 429 ? '密码尝试次数过多，请稍后再试' : '密码错误，请重试'),
        code: data.code,
      };
    }
    markAuthAuthenticated(data.enabled ?? true);
    return { ok: true };
  } catch {
    return { ok: false, error: '网络请求失败，请检查连接后重试' };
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
