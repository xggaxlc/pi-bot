import crypto from 'node:crypto';
import { DEFAULT_SECRET_REF_TTL_MS } from './constants.js';

interface SecretRefEntry {
  value: string;
  botId: string;
  extId: string;
  cardId: string;
  expiresAt: number;
}

/**
 * Pure in-memory, short-TTL, single-use vault handoff store for card `type: 'secret'` fields.
 * Plaintext secrets stay strictly in the main process and are bound to `(botId, extId, cardId)`.
 */
export class SecretRefStore {
  private readonly refs = new Map<string, SecretRefEntry>();

  constructor(private readonly now: () => number = Date.now) {}

  create(input: { value: string; botId: string; extId: string; cardId: string; ttlMs?: number }): string {
    this.sweepExpired();
    const ref = `sec_${crypto.randomBytes(24).toString('hex')}`;
    this.refs.set(ref, {
      value: input.value,
      botId: input.botId,
      extId: input.extId,
      cardId: input.cardId,
      expiresAt: this.now() + (input.ttlMs ?? DEFAULT_SECRET_REF_TTL_MS),
    });
    return ref;
  }

  consume(ref: string, expectedExtId: string): { value: string; botId: string; cardId: string } | undefined {
    const entry = this.refs.get(ref);
    if (!entry) return undefined;
    if (entry.expiresAt <= this.now()) {
      this.refs.delete(ref);
      return undefined;
    }
    if (entry.extId !== expectedExtId) return undefined;
    this.refs.delete(ref);
    return { value: entry.value, botId: entry.botId, cardId: entry.cardId };
  }

  revoke(ref: string): void {
    this.refs.delete(ref);
  }

  has(ref: string): boolean {
    const entry = this.refs.get(ref);
    if (!entry) return false;
    if (entry.expiresAt <= this.now()) {
      this.refs.delete(ref);
      return false;
    }
    return true;
  }

  clear(): void {
    this.refs.clear();
  }

  private sweepExpired(): void {
    const now = this.now();
    for (const [ref, entry] of this.refs) {
      if (entry.expiresAt <= now) this.refs.delete(ref);
    }
  }
}
