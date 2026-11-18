import { randomUUID } from 'node:crypto';
import type { AuthType, LoginOptions } from '@earendil-works/pi-ai';
import { AuthInteractionBridge, type AuthInteractionSnapshot } from './auth-interaction.js';
import type { ModelManager } from './models.js';

export type AuthSessionState = 'running' | 'succeeded' | 'failed' | 'cancelled' | 'expired';
export interface AuthSessionSnapshot {
  id: string;
  state: AuthSessionState;
  settled: boolean;
  errorCode?: 'callback_port_unavailable' | 'authorization_failed';
  interaction: AuthInteractionSnapshot;
}

/** In-process capability, NOT a browser session id. Only a trusted transport may mint and retain
 * owners after authenticating its caller. Never deserialize an owner from a client-supplied id.
 * The HTTP adapter maps a verified browserSessionOwner into a stable capability,
 * rejects passwordless/Bearer callers and cancels on logout/expiry.
 */
export type AuthSessionOwner = object;

/** One ephemeral authorization at a time. No history/logging/persistence, raw errors or credentials.
 * The transport must cancel on owner disconnect/logout and must not expose snapshots publicly.
 */
export class AuthSessionService {
  private attempt?: {
    owner: AuthSessionOwner;
    id: string;
    state: AuthSessionState;
    bridge: AuthInteractionBridge;
    settled: boolean;
    errorCode?: AuthSessionSnapshot['errorCode'];
    stop(): void;
  };

  constructor(private readonly manager: ModelManager, private readonly timeoutMs = 5 * 60_000) {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new Error('Invalid authorization timeout');
  }

  start(owner: AuthSessionOwner, providerId: string, type: AuthType, options?: LoginOptions): string {
    if (!owner || typeof owner !== 'object') throw new Error('Trusted authorization owner required');
    if (this.attempt && !this.attempt.settled) throw new Error('Authorization already in progress');
    // Replacing a completed attempt discards its handle; at most one attempt is retained.
    const bridge = new AuthInteractionBridge();
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const attempt = {
      owner, id: randomUUID(), state: 'running' as AuthSessionState, bridge, settled: false,
      errorCode: undefined as AuthSessionSnapshot['errorCode'],
      stop: () => timeout.removeEventListener('abort', expire),
    };
    const expire = () => {
      if (attempt.state !== 'running') return;
      attempt.state = 'expired';
      bridge.close();
    };
    timeout.addEventListener('abort', expire, { once: true });
    this.attempt = attempt;
    // ModelManager resolves runtime at execution time and owns login/reload ordering. Do not cache it.
    void this.manager.login(providerId, type, bridge, options).then(
      () => { if (attempt.state === 'running') attempt.state = 'succeeded'; },
      (error: unknown) => { if (attempt.state === 'running') {
        attempt.state = 'failed';
        attempt.errorCode = error instanceof Error && /Port 1455 is in use|EADDRINUSE/.test(error.message)
          ? 'callback_port_unavailable' : 'authorization_failed';
      } },
    ).finally(() => {
      attempt.settled = true;
      attempt.stop();
      bridge.close();
    });
    return attempt.id;
  }

  snapshot(owner: AuthSessionOwner, id: string): AuthSessionSnapshot | undefined {
    const attempt = this.owned(owner, id);
    if (!attempt) return undefined;
    return { id: attempt.id, state: attempt.state, settled: attempt.settled, ...(attempt.errorCode ? { errorCode: attempt.errorCode } : {}), interaction: attempt.bridge.snapshot() };
  }

  answer(owner: AuthSessionOwner, id: string, stepId: string, value: string): boolean {
    const attempt = this.owned(owner, id);
    return attempt?.state === 'running' && attempt.bridge.answer(stepId, value);
  }

  cancel(owner: AuthSessionOwner, id: string): boolean {
    const attempt = this.owned(owner, id);
    if (!attempt || attempt.state !== 'running') return false;
    attempt.state = 'cancelled';
    attempt.stop();
    attempt.bridge.close();
    return true;
  }

  private owned(owner: AuthSessionOwner, id: string) {
    const attempt = this.attempt;
    return attempt?.owner === owner && attempt.id === id ? attempt : undefined;
  }
}
