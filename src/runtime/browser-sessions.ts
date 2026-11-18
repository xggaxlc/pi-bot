import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PATHS } from '../config.js';
import { openDb } from '../util/db.js';

/** Persist only opaque owner hashes and expiry, never cookies, passwords or provider credentials. */
export class BrowserSessions {
  private readonly db;
  private readonly changes = new EventTarget();

  /** Trusted transports use registry liveness, not client-provided identities. */
  expires(owner: string): number | undefined {
    return (this.db.prepare('SELECT expires FROM browser_sessions WHERE owner = ?').get(owner) as { expires: number } | undefined)?.expires;
  }

  onChange(listener: () => void): () => void {
    this.changes.addEventListener('change', listener);
    return () => this.changes.removeEventListener('change', listener);
  }

  constructor(file: string) {
    this.db = openDb(file);
    this.db.exec('CREATE TABLE IF NOT EXISTS browser_sessions (owner TEXT PRIMARY KEY, expires INTEGER NOT NULL)');
  }

  owner(sessionId: string): string {
    return `browser:${crypto.createHash('sha256').update(sessionId).digest('hex')}`;
  }

  register(sessionId: string, expiresAtSec: number, nowSec: number): void {
    this.db.prepare('DELETE FROM browser_sessions WHERE expires <= ?').run(nowSec);
    this.db.prepare('INSERT INTO browser_sessions (owner, expires) VALUES (?, ?)').run(this.owner(sessionId), expiresAtSec);
  }

  active(sessionId: string, nowSec: number): boolean {
    return Boolean(this.db.prepare('SELECT 1 FROM browser_sessions WHERE owner = ? AND expires > ?')
      .get(this.owner(sessionId), nowSec));
  }

  /** UPDATE only: a renewal racing with logout must never resurrect a revoked owner. */
  renew(sessionId: string, expiresAtSec: number, nowSec: number): boolean {
    return this.db.prepare('UPDATE browser_sessions SET expires = MAX(expires, ?) WHERE owner = ? AND expires > ?')
      .run(expiresAtSec, this.owner(sessionId), nowSec).changes === 1;
  }

  revoke(sessionId: string): void {
    this.db.prepare('DELETE FROM browser_sessions WHERE owner = ?').run(this.owner(sessionId));
    this.changes.dispatchEvent(new Event('change'));
  }

  close(): void { this.db.close(); }
}

const stores = new Map<string, BrowserSessions>();
export function defaultBrowserSessions(): BrowserSessions {
  const dir = path.resolve(PATHS.secrets);
  let store = stores.get(dir);
  if (!store) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
    const file = path.join(dir, '.browser-sessions.db');
    store = new BrowserSessions(file);
    fs.chmodSync(file, 0o600);
    stores.set(dir, store);
  }
  return store;
}
