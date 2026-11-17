/** The provider ID is reserved for an instance-managed ChatGPT plan connection. */
export const SUBSCRIPTION_PROVIDER = 'chatgpt-subscription';
export const SUBSCRIPTION_NAME = 'ChatGPT / Codex 订阅';

export const PROVIDER_AUTH_PATH = '/api/provider-auth';
export const PROVIDER_AUTH_HEADER = 'X-Pi-Bot-Subscription';

export type ProviderAuthErrorCode =
  | 'forbidden_origin'
  | 'session_required'
  | 'attempt_busy'
  | 'attempt_missing'
  | 'attempt_expired'
  | 'callback_invalid'
  | 'consent_denied'
  | 'permission_missing'
  | 'identity_invalid'
  | 'reauthorization_required'
  | 'port_unavailable'
  | 'authorization_failed'
  | 'catalog_unavailable'
  | 'release_maintenance'
  | 'subscription_disabled'
  | 'service_unavailable';

export interface SubscriptionModel {
  id: string;
  name: string;
}

export interface ProviderAuthStatus {
  provider: typeof SUBSCRIPTION_PROVIDER;
  enabled: boolean;
  connection: 'disconnected' | 'connected' | 'reauthorization_required';
  /** Masked identifier from the verified ID token. */
  account: string | null;
  catalog: 'empty' | 'available' | 'unavailable';
  models: SubscriptionModel[];
  attempt: ProviderAuthAttempt | null;
}

export interface ProviderAuthAttempt {
  id: string;
  phase: 'waiting' | 'exchanging' | 'failed';
  expiresAt: number;
  /** Present only while waiting, and only in the initiating browser session. */
  authorizationUrl?: string;
  callbackBase?: string;
  error?: ProviderAuthErrorCode;
}

export interface ProviderAuthFailure {
  code: ProviderAuthErrorCode;
  error: string;
}

export interface ProviderAuthDisconnect {
  status: ProviderAuthStatus;
  revoked: boolean;
}
