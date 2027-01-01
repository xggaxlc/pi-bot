import { api } from '../../../lib/api';
import { t } from '../../../lib/i18n';

export interface ProviderAuthMethodOption {
  type: 'oauth' | 'api_key';
  name: string;
  isSubscription?: boolean;
  loginLabel?: string;
}

export interface ProviderAuthMethod {
  providerId: string;
  name?: string;
  modelCount?: number;
  credentialType?: 'oauth' | 'api_key';
  methods: ProviderAuthMethodOption[];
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

/** ChatGPT Direct 卡独立管理，裸 `openai` 不走此 OAuth 入口，避免同一授权出现两个入口。 */
const DIRECT_CARD_EXCLUDED = new Set(['openai', 'chatgpt-subscription']);

const SUBSCRIPTION_META: Record<string, { title: string; order: number }> = {
  anthropic: { title: 'Anthropic (Claude Pro/Max)', order: 0 },
  'openai-codex': { title: 'OpenAI Codex', order: 1 },
  'github-copilot': { title: 'GitHub Copilot', order: 2 },
  'kimi-coding': { title: 'Kimi Code', order: 3 },
  xai: { title: 'xAI (Grok)', order: 4 },
  meta: { title: 'Meta AI', order: 5 },
  openrouter: { title: 'OpenRouter OAuth', order: 6 },
  radius: { title: 'Pi Radius', order: 7 },
};

export interface SubscriptionDisplayInfo {
  title: string;
  subtitle: string;
  isSubscription: boolean;
  actionLabel: string;
  oauthMethod: ProviderAuthMethodOption;
}

export function subscriptionDisplay(provider: ProviderAuthMethod): SubscriptionDisplayInfo | undefined {
  const oauthMethod = provider.methods.find((m) => m.type === 'oauth');
  if (!oauthMethod) return undefined;
  const subKeyMap: Record<string, string> = {
    anthropic: 'lib.auth.sub.anthropic',
    'openai-codex': 'lib.auth.sub.openaiCodex',
    'github-copilot': 'lib.auth.sub.copilot',
    'kimi-coding': 'lib.auth.sub.kimi',
    xai: 'lib.auth.sub.xai',
    meta: 'lib.auth.sub.meta',
    openrouter: 'lib.auth.sub.openrouter',
    radius: 'lib.auth.sub.radius',
  };
  const meta = SUBSCRIPTION_META[provider.providerId];
  const isSubscription = oauthMethod.isSubscription === true;
  const subKey = subKeyMap[provider.providerId];
  return {
    title: meta?.title || provider.name || oauthMethod.name || provider.providerId,
    subtitle: subKey ? t(subKey as Parameters<typeof t>[0]) : (oauthMethod.loginLabel || oauthMethod.name),
    isSubscription,
    actionLabel: provider.credentialType === 'oauth'
      ? t('lib.auth.reauth')
      : (isSubscription ? t('lib.auth.signInSub') : t('lib.auth.signInAcct')),
    oauthMethod,
  };
}

export function authProviderLabel(providerId: string, methods: readonly ProviderAuthMethod[]): string {
  if (providerId === 'chatgpt-subscription') return t('lib.auth.chatgptSub');
  const meta = SUBSCRIPTION_META[providerId];
  if (meta) return meta.title;
  const found = methods.find((m) => m.providerId === providerId);
  return found?.name || providerId;
}

/** 仅保留非 ChatGPT-Direct 的 OAuth/订阅厂商（过滤掉纯 API Key 厂商与重复入口）。 */
export function oauthAuthProviders(methods: readonly ProviderAuthMethod[]): ProviderAuthMethod[] {
  return methods
    .filter((provider) => (
      !DIRECT_CARD_EXCLUDED.has(provider.providerId) &&
      provider.methods.some((m) => m.type === 'oauth')
    ))
    .slice()
    .sort((a, b) => {
      const oa = SUBSCRIPTION_META[a.providerId]?.order ?? 99;
      const ob = SUBSCRIPTION_META[b.providerId]?.order ?? 99;
      if (oa !== ob) return oa - ob;
      return a.providerId.localeCompare(b.providerId);
    });
}

/** 实例 auth.json 中已保存但无 OAuth 入口的 API Key 凭据（用于可见与登出清理）。 */
export function extraStoredKeyProviders(methods: readonly ProviderAuthMethod[]): ProviderAuthMethod[] {
  return methods.filter((provider) => (
    !DIRECT_CARD_EXCLUDED.has(provider.providerId) &&
    !provider.methods.some((m) => m.type === 'oauth') &&
    provider.credentialType === 'api_key'
  ));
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
    if (!this.id || this.disposed) throw new Error(t('lib.auth.flowEnded'));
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
export function getAuthStateText(state: ProviderAuthSnapshot['state']): string {
  switch (state) {
    case 'running': return t('lib.auth.stateRunning');
    case 'succeeded': return t('lib.auth.stateSucceeded');
    case 'failed': return t('lib.auth.stateFailed');
    case 'cancelled': return t('lib.auth.stateCancelled');
    case 'expired': return t('lib.auth.stateExpired');
  }
}
