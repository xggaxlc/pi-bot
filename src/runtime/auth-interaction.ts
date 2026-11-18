import { randomUUID } from 'node:crypto';
import type { AuthEvent, AuthInteraction, AuthPrompt } from '@earendil-works/pi-ai';

/** Transport-neutral steps. Never contains answers, credentials, or AbortSignals. */
type WithoutSignal<T> = T extends unknown ? Omit<T, 'signal'> : never;
export type AuthStep = WithoutSignal<AuthPrompt>;
export interface AuthInteractionSnapshot {
  closed: boolean;
  events: AuthEvent[];
  prompt?: { id: string; step: AuthStep };
}

/**
 * One login attempt, owned by its caller (not a global service).
 * HTTP adapters must bind access to their authenticated session, enforce expiry,
 * and keep snapshots/answers out of logs and persistent conversation entries.
 * Auth URLs and device codes are deliberately ephemeral sensitive UI data.
 */
export class AuthInteractionBridge implements AuthInteraction {
  private readonly controller = new AbortController();
  readonly signal = this.controller.signal;
  private closed = false;
  private events: AuthEvent[] = [];
  private pending?: {
    id: string;
    step: AuthStep;
    resolve(value: string): void;
    reject(error: Error): void;
    cleanup(): void;
  };

  // Own callback properties: ModelRuntime.login spreads AuthInteraction.
  notify = (event: AuthEvent): void => {
    if (this.closed) return;
    // Own the data: callers and snapshot consumers must not mutate live state.
    // Whitelist runtime fields: TypeScript types do not strip extra device polling secrets.
    let safe: AuthEvent;
    switch (event.type) {
      case 'device_code': safe = { type: event.type, userCode: event.userCode, verificationUri: event.verificationUri }; break;
      case 'auth_url': safe = { type: event.type, url: event.url, instructions: event.instructions }; break;
      case 'info': case 'progress': safe = { type: event.type, message: event.message }; break;
      default: this.close(); return;
    }
    this.events = [...this.events.slice(-31), safe];
  }

  snapshot(): AuthInteractionSnapshot {
    return structuredClone({
      closed: this.closed,
      events: this.events,
      ...(this.pending ? { prompt: { id: this.pending.id, step: this.pending.step } } : {}),
    });
  }

  prompt = (prompt: AuthPrompt): Promise<string> => {
    if (this.closed || this.signal.aborted || prompt.signal?.aborted) {
      return Promise.reject(new DOMException('Authorization cancelled', 'AbortError'));
    }
    if (this.pending) return Promise.reject(new Error('Authorization prompt already pending'));
    const { signal, ...step } = prompt;
    return new Promise<string>((resolve, reject) => {
      const abort = () => {
        const pending = this.pending;
        if (!pending) return;
        this.pending = undefined;
        pending.cleanup();
        reject(new DOMException('Authorization cancelled', 'AbortError'));
      };
      this.pending = {
        id: randomUUID(), step: structuredClone(step), resolve, reject,
        cleanup: () => {
          signal?.removeEventListener('abort', abort);
          this.signal.removeEventListener('abort', abort);
        },
      };
      signal?.addEventListener('abort', abort, { once: true });
      this.signal.addEventListener('abort', abort, { once: true });
    });
  }

  /** Single-use prompt id rejects replay/late answers. The value is never retained. */
  answer(id: string, value: string): boolean {
    const pending = this.pending;
    if (this.closed || !pending || pending.id !== id || typeof value !== 'string') return false;
    if (pending.step.type === 'select' && !pending.step.options.some((option) => option.id === value)) return false;
    this.pending = undefined;
    pending.cleanup();
    pending.resolve(value);
    return true;
  }

  /** Call in login's finally block, on expiry, or on owner disconnect/cancel. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.controller.abort();
    this.events = [];
  }
}
