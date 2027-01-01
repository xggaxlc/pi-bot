import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PATHS } from '../../config.js';
import { openDb } from '../../util/db.js';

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

  constructor(private readonly file: string) {
    // FULL: `revoke()` is a DELETE. NORMAL can drop that commit on power loss, and the logged-out owner
    // becomes valid again. This file is tiny and written on login/logout, so the extra fsync is not the hot path.
    this.db = openDb(file, { synchronous: 'FULL' });
    this.db.exec('CREATE TABLE IF NOT EXISTS browser_sessions (owner TEXT PRIMARY KEY, expires INTEGER NOT NULL)');
    this.hardenSidecars();
  }

  /** SQLite 以进程 umask 创建 `-wal` / `-shm`（通常 0644），而它们同样装载 owner 哈希。
   * 目录 0700 已经挡住外部用户，这里只是让主库的 0600 在这两个文件上也成立；
   * 文件可能尚未创建（首次写入前会被 checkpoint 删除），因此 chmod 失败一律忽略，绝不影响启动或写入。
   */
  private hardenSidecars(): void {
    for (const suffix of ['-wal', '-shm']) {
      try { fs.chmodSync(`${this.file}${suffix}`, 0o600); } catch { /* 尚未创建，或无 POSIX 权限语义 */ }
    }
  }

  owner(sessionId: string): string {
    return `browser:${crypto.createHash('sha256').update(sessionId).digest('hex')}`;
  }

  register(sessionId: string, expiresAtSec: number, nowSec: number): void {
    this.db.prepare('DELETE FROM browser_sessions WHERE expires <= ?').run(nowSec);
    this.db.prepare('INSERT INTO browser_sessions (owner, expires) VALUES (?, ?)').run(this.owner(sessionId), expiresAtSec);
    this.hardenSidecars();
  }

  active(sessionId: string, nowSec: number): boolean {
    return Boolean(this.db.prepare('SELECT 1 FROM browser_sessions WHERE owner = ? AND expires > ?')
      .get(this.owner(sessionId), nowSec));
  }

  /** UPDATE only: a renewal racing with logout must never resurrect a revoked owner. */
  renew(sessionId: string, expiresAtSec: number, nowSec: number): boolean {
    const renewed = this.db.prepare('UPDATE browser_sessions SET expires = MAX(expires, ?) WHERE owner = ? AND expires > ?')
      .run(expiresAtSec, this.owner(sessionId), nowSec).changes === 1;
    this.hardenSidecars();
    return renewed;
  }

  revoke(sessionId: string): void {
    this.db.prepare('DELETE FROM browser_sessions WHERE owner = ?').run(this.owner(sessionId));
    this.hardenSidecars();
    this.changes.dispatchEvent(new Event('change'));
  }

  /** 改密码：签名密钥已变，所有 Cookie 本来就会校验失败；注册表一并清空，不留过期的 owner 行。 */
  revokeAll(): void {
    this.db.prepare('DELETE FROM browser_sessions').run();
    this.hardenSidecars();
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
