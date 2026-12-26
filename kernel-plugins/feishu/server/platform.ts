/**
 * What the plugin needs from Feishu beyond `FeishuTransport`: creating or picking the app by scanning, identifying the bot and
 * holding the event connection. `lark-platform.ts` implements it over the official SDK; tests pass a fake.
 * Ids and secrets never appear in thrown messages or logs.
 */
import type { FeishuGroupLost } from './binding.js';
import type { FeishuInboundMessage, FeishuTransport } from './transport.js';

export interface FeishuCredentials {
  appId: string;
  appSecret: string;
}

export interface FeishuRegistration extends FeishuCredentials {
  /** The person who scanned, when Feishu returns it. */
  ownerOpenId?: string;
}

/** `failed` covers network errors and anything Feishu did not explain. */
export class FeishuRegisterError extends Error {
  readonly kind: 'expired' | 'denied' | 'aborted' | 'failed';

  constructor(kind: 'expired' | 'denied' | 'aborted' | 'failed') {
    super(`feishu registration ${kind}`);
    this.name = 'FeishuRegisterError';
    this.kind = kind;
  }
}

export interface FeishuConnectionProblem {
  /** True when the SDK has given up and will not reconnect by itself. */
  terminal: boolean;
  /** Numeric Feishu error code, when known. */
  code?: number;
}

export interface FeishuConnectionEvents {
  /**
   * Awaited before the event is acknowledged. When it throws, the event must not be acknowledged, so that Feishu
   * delivers it again.
   */
  onMessage(message: FeishuInboundMessage): Promise<void>;
  onGroupLost(chatId: string, reason: FeishuGroupLost): Promise<void>;
  onState(state: 'connecting' | 'connected' | 'disconnected', problem?: FeishuConnectionProblem): void;
}

export interface FeishuConnection {
  /** Idempotent. No event is delivered after it resolves. */
  close(): Promise<void>;
}

export interface FeishuPlatform extends FeishuTransport {
  /** Resolves after the user confirmed in Feishu (a new app or one they picked); rejects with `FeishuRegisterError`. */
  register(options: {
    signal: AbortSignal;
    onUrl(info: { url: string; expiresAt: number }): void;
  }): Promise<FeishuRegistration>;
  /** Also proves the credentials work. */
  botInfo(credentials: FeishuCredentials): Promise<{ openId: string; name: string }>;
  /** Resolves once the first attempt was started; later progress goes to `onState`. Reconnects by itself. */
  connect(credentials: FeishuCredentials, botOpenId: string, events: FeishuConnectionEvents): Promise<FeishuConnection>;
}

export interface FeishuPlatformDeps {
  /** Looks up stored credentials for the `FeishuTransport` calls, which only carry the app id. */
  credentials(appId: string): FeishuCredentials | undefined;
}
