import { api } from './api';

export interface ProviderAuthMethod {
  providerId: string;
  credentialType?: 'oauth' | 'api_key';
  methods: { type: 'oauth' | 'api_key'; name: string; isSubscription?: boolean }[];
}
export type AuthStep =
  | { type: 'text' | 'secret' | 'manual_code'; message: string; placeholder?: string }
  | { type: 'select'; message: string; options: { id: string; label: string; description?: string }[] };
export type AuthEvent =
  | { type: 'auth_url'; url: string; instructions?: string }
  | { type: 'device_code'; userCode: string; verificationUri: string }
  | { type: 'info' | 'progress'; message: string };
export interface ProviderAuthSnapshot {
  id: string;
  state: 'running' | 'succeeded' | 'failed' | 'cancelled' | 'expired';
  settled?: boolean;
  errorCode?: 'callback_port_unavailable' | 'authorization_failed';
  interaction: { closed: boolean; events: AuthEvent[]; prompt?: { id: string; step: AuthStep } };
}
/**
 * 已有专属入口的厂商：ChatGPT 订阅卡（`chatgpt-subscription`）与各厂商 API key 卡（`openai`）。
 * `openai-codex` 的设备登录在设置页不再单独展示，凭据与 `openai-codex/*` 模型照常可用。
 * 这些厂商绝不出现在「其他厂商授权」折叠区里，避免同一授权出现两个入口。
 */
const CARD_MANAGED_PROVIDERS: readonly string[] = ['openai', 'openai-codex', 'chatgpt-subscription'];

/** 通用授权列表：只保留没有专属卡片的厂商（`anthropic`、`github-copilot`、`openrouter` 等 OAuth/订阅登录靠它）。 */
export function otherProviderMethods(methods: ProviderAuthMethod[]): ProviderAuthMethod[] {
  return methods.filter((provider) => !CARD_MANAGED_PROVIDERS.includes(provider.providerId));
}

const path = (id: string) => `/api/provider-auth/${encodeURIComponent(id)}`;
export const providerAuth = {
  methods: () => api<ProviderAuthMethod[]>('/api/provider-auth/methods'),
  start: (providerId: string, type: 'oauth' | 'api_key') => api<{ id: string }>('/api/provider-auth/start', { method: 'POST', body: { providerId, type } }),
  status: (id: string) => api<ProviderAuthSnapshot>(path(id)),
  answer: (id: string, stepId: string, value: string) => api(`${path(id)}/answer`, { method: 'POST', body: { stepId, value } }),
  cancel: (id: string) => api(`${path(id)}/cancel`, { method: 'POST', body: {}, keepalive: true }),
  logout: (providerId: string) => api('/api/provider-auth/logout', { method: 'POST', body: { providerId } }),
};
export type ProviderAuthClient = typeof providerAuth;

/** Do not persist this controller, its snapshots or user input. One mounted settings section owns it. */
export class ProviderAuthAttempt {
  private id?: string;
  private disposed = false;
  constructor(private readonly client: ProviderAuthClient = providerAuth) {}
  async start(providerId: string, type: 'oauth' | 'api_key'): Promise<void> {
    const { id } = await this.client.start(providerId, type);
    // Closing while start was in flight must still cancel the server-side handle.
    if (this.disposed) { await this.client.cancel(id); return; }
    this.id = id;
  }
  async status(): Promise<ProviderAuthSnapshot | undefined> {
    if (!this.id || this.disposed) return;
    let snapshot: ProviderAuthSnapshot;
    try { snapshot = await this.client.status(this.id); }
    catch (error) {
      if (![401, 403, 404].includes((error as { status?: number }).status ?? 0)) throw error;
      // Revoked/replaced handles cannot be polled or answered again. No stale interaction.
      snapshot = { id: this.id, state: 'expired', settled: true, interaction: { closed: true, events: [] } };
    }
    if (this.disposed) return;
    if (snapshot.state !== 'running' && snapshot.settled !== false) this.id = undefined;
    return snapshot;
  }
  async answer(stepId: string, value: string): Promise<void> {
    if (!this.id || this.disposed) throw new Error('授权已结束');
    await this.client.answer(this.id, stepId, value);
  }
  async cancel(): Promise<void> {
    if (!this.id) return;
    // Retain handle on network failure so the user can retry cancellation.
    await this.client.cancel(this.id);
    // Keep polling until the provider and catalog synchronization actually settle.
  }
  dispose(): void {
    this.disposed = true;
    if (this.id) void this.client.cancel(this.id).catch(() => {});
    this.id = undefined;
  }
}

/** Never render javascript:, data:, URL credentials or plain HTTP external authorization links. */
export function safeAuthorizationUrl(input: string): string | undefined {
  try {
    const url = new URL(input);
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : undefined;
  } catch { return undefined; }
}
export function authPollDelay(visible: boolean, running: boolean): number | undefined {
  return visible && running ? 1500 : undefined;
}
export const authStateText: Record<ProviderAuthSnapshot['state'], string> = {
  running: '授权进行中', succeeded: '授权成功，模型目录已刷新', failed: '授权失败。请重试；凭据可能已写入，必要时登出后重新登录。',
  cancelled: '已请求取消；取消不回滚已写入的凭据，可使用登出清除。', expired: '授权已过期，请重新开始。',
};
