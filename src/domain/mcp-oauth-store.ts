import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { McpRefreshLockBusyError, type McpOAuthServerStore, type McpOAuthState } from '@earendil-works/pi-mcp/oauth';
import { PATHS } from '../config.js';
import { createLogger } from '../log.js';
import { ensureSecretsDir } from './secrets.js';

const log = createLogger('mcp-oauth-store');

const SAFE_MCP_SERVER_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const DEFAULT_LOCK_TIMEOUT_MS = 10_000;
const LOCK_STALE_MS = 60_000;
const LOCK_HARD_TTL_MS = 10 * 60_000;
const LOCK_POLL_MS = 50;

/** Active lock tokens currently held by this process (distinguishes live locks from crashed PID-1 orphans). */
const activeLockTokens = new Set<string>();

export function isValidMcpServerId(serverName: string): boolean {
  return typeof serverName === 'string' && SAFE_MCP_SERVER_ID_RE.test(serverName);
}

function assertSafeServerId(serverName: string): string {
  if (!isValidMcpServerId(serverName)) {
    throw new Error(`Invalid MCP server name for OAuth store: ${String(serverName)}`);
  }
  return serverName;
}

function oauthDir(): string {
  return ensureSecretsDir('_mcp-oauth');
}

export function mcpOAuthStatePath(serverName: string): string {
  const safeId = assertSafeServerId(serverName);
  const root = path.resolve(oauthDir());
  const target = path.resolve(root, `${safeId}.json`);
  if (path.dirname(target) !== root) {
    throw new Error('MCP OAuth state path escapes secrets directory');
  }
  return target;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    return code === 'EPERM';
  }
}

function tryBreakStaleLock(lockPath: string): void {
  try {
    const stat = fs.lstatSync(lockPath);
    if (stat.isSymbolicLink() || !stat.isFile()) return;
    let parsed: { pid?: unknown; host?: unknown; token?: unknown; createdAt?: unknown } | undefined;
    try {
      const raw = fs.readFileSync(lockPath, 'utf8');
      parsed = JSON.parse(raw) as { pid?: unknown; host?: unknown; token?: unknown; createdAt?: unknown };
    } catch {
      // Corrupt or partially written lock file: no `host` to attribute, so keep the conservative LOCK_STALE_MS window.
    }
    const ageMs = Date.now() - stat.mtimeMs;
    // `host` is absent on locks written before the field existed; such a lock cannot be attributed to any host.
    const host = parsed?.host;
    const declaredHost = typeof host === 'string' && host.length > 0 ? host : undefined;
    const sameHost = declaredHost === undefined || declaredHost === os.hostname();
    if (typeof parsed?.pid === 'number') {
      if (!sameHost) {
        // Different container/host sharing the same volume (even if both run as PID 1):
        // never probe local PID table or break immediately; respect LOCK_STALE_MS.
        if (ageMs > LOCK_STALE_MS) {
          fs.rmSync(lockPath, { force: true });
        }
        return;
      }
      if (parsed.pid === process.pid) {
        const heldByThisProcess = typeof parsed.token === 'string' && activeLockTokens.has(parsed.token);
        if (heldByThisProcess) {
          // A lock this process really holds: only a refresh that overstayed LOCK_HARD_TTL_MS may be preempted.
          if (ageMs > LOCK_HARD_TTL_MS) {
            fs.rmSync(lockPath, { force: true });
          }
          return;
        }
        // Same host & same PID but this process holds no such token ⇒ an orphan left behind by a previous
        // incarnation of that PID (e.g. PID 1 after a container restart). PIDs are unique per host, so break it
        // **immediately**: withFileLock only waits DEFAULT_LOCK_TIMEOUT_MS (10s), and a LOCK_STALE_MS (60s) grace
        // period here makes the first OAuth refresh after every restart fail with McpRefreshLockBusyError, which the
        // MCP side swallows into a 401 on an expired token and a forced re-login.
        // Exception: locks without a `host` field may come from a pre-`host` build running in another container that
        // is also PID 1 on this volume, so those keep the old LOCK_STALE_MS grace period.
        const ttlMs = declaredHost === undefined ? LOCK_STALE_MS : 0;
        if (ttlMs === 0 || ageMs > ttlMs) {
          fs.rmSync(lockPath, { force: true });
        }
        return;
      }
      if (!isPidAlive(parsed.pid) || ageMs > LOCK_HARD_TTL_MS) {
        fs.rmSync(lockPath, { force: true });
      }
      // Owner PID is still alive and within hard TTL: do not break its active refresh lock.
      return;
    }
    // Same host (or legacy lock) without a usable PID: fall back to the conservative stale window.
    if (ageMs > LOCK_STALE_MS) {
      fs.rmSync(lockPath, { force: true });
    }
  } catch {
    // lock may already be gone or unreadable
  }
}

/**
 * Durable per-server OAuth credential & state store under `${PATHS.secrets}/_mcp-oauth/<server>.json`
 * (`0o700` directory, `0o600` file, excluded from all Bot file tools).
 */
export class FileMcpOAuthStore implements McpOAuthServerStore {
  private static readonly inProcessQueues = new Map<string, Promise<void>>();
  private readonly serverName: string;
  private readonly lockTimeoutMs: number;

  constructor(serverName: string, lockTimeoutMs = DEFAULT_LOCK_TIMEOUT_MS) {
    this.serverName = assertSafeServerId(serverName);
    this.lockTimeoutMs = lockTimeoutMs;
  }

  async load(): Promise<McpOAuthState | undefined> {
    const file = mcpOAuthStatePath(this.serverName);
    if (!fs.existsSync(file)) return undefined;
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error(`Refusing non-regular MCP OAuth state file for "${this.serverName}"`);
    }
    if ((stat.mode & 0o777) !== 0o600) {
      fs.chmodSync(file, 0o600);
    }
    const raw = fs.readFileSync(file, 'utf8').trim();
    if (!raw) return undefined;
    try {
      const parsed = JSON.parse(raw) as McpOAuthState;
      if (!parsed || typeof parsed !== 'object' || typeof parsed.serverUrl !== 'string') {
        return undefined;
      }
      return parsed;
    } catch (error) {
      log.warn(`corrupt MCP OAuth state file for "${this.serverName}":`, error);
      return undefined;
    }
  }

  async save(state: McpOAuthState): Promise<void> {
    const file = mcpOAuthStatePath(this.serverName);
    if (fs.existsSync(file)) {
      const stat = fs.lstatSync(file);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        throw new Error(`Refusing to overwrite non-regular MCP OAuth state file for "${this.serverName}"`);
      }
    }
    const dir = path.dirname(file);
    const tmp = path.join(dir, `.${this.serverName}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
    try {
      fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      fs.chmodSync(tmp, 0o600);
      fs.renameSync(tmp, file);
      fs.chmodSync(file, 0o600);
    } catch (error) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        // ignore cleanup failure
      }
      throw error;
    }
  }

  async withRefreshLock<T>(fn: () => Promise<T>): Promise<T> {
    const prev = FileMcpOAuthStore.inProcessQueues.get(this.serverName) ?? Promise.resolve();
    let releaseQueue!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseQueue = resolve;
    });
    const chained = prev.then(() => gate, () => gate);
    FileMcpOAuthStore.inProcessQueues.set(this.serverName, chained);

    await prev.catch(() => {});
    try {
      return await this.withFileLock(fn);
    } finally {
      releaseQueue();
      if (FileMcpOAuthStore.inProcessQueues.get(this.serverName) === chained) {
        FileMcpOAuthStore.inProcessQueues.delete(this.serverName);
      }
    }
  }

  private async withFileLock<T>(fn: () => Promise<T>): Promise<T> {
    const stateFile = mcpOAuthStatePath(this.serverName);
    const lockPath = `${stateFile}.lock`;
    const token = crypto.randomBytes(8).toString('hex');
    const deadline = Date.now() + this.lockTimeoutMs;
    let acquired = false;

    while (!acquired) {
      try {
        activeLockTokens.add(token);
        const fd = fs.openSync(lockPath, 'wx', 0o600);
        try {
          fs.writeFileSync(
            fd,
            JSON.stringify({ pid: process.pid, host: os.hostname(), token, createdAt: Date.now() }),
            'utf8',
          );
        } finally {
          fs.closeSync(fd);
        }
        acquired = true;
      } catch (error) {
        activeLockTokens.delete(token);
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code !== 'EEXIST') throw error;
        tryBreakStaleLock(lockPath);
        if (Date.now() >= deadline) {
          throw new McpRefreshLockBusyError();
        }
        await new Promise((resolve) => setTimeout(resolve, LOCK_POLL_MS));
      }
    }

    try {
      return await fn();
    } finally {
      try {
        const raw = fs.readFileSync(lockPath, 'utf8');
        const parsed = JSON.parse(raw) as { token?: string };
        if (parsed.token === token) {
          fs.rmSync(lockPath, { force: true });
        }
      } catch {
        // lock already removed or overwritten
      } finally {
        activeLockTokens.delete(token);
      }
    }
  }
}

export function getMcpOAuthStore(serverName: string): FileMcpOAuthStore {
  return new FileMcpOAuthStore(serverName);
}

export function readMcpOAuthStatusSync(
  serverName: string,
  serverUrl?: string,
): {
  authorized: boolean;
  expiresAt?: number;
  hasRefreshToken: boolean;
  scope?: string;
} {
  if (!SAFE_MCP_SERVER_ID_RE.test(serverName)) {
    return { authorized: false, hasRefreshToken: false };
  }
  try {
    const root = path.resolve(PATHS.secrets, '_mcp-oauth');
    const file = path.resolve(root, `${serverName}.json`);
    if (path.dirname(file) !== root || !fs.existsSync(file)) {
      return { authorized: false, hasRefreshToken: false };
    }
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      return { authorized: false, hasRefreshToken: false };
    }
    const raw = fs.readFileSync(file, 'utf8').trim();
    if (!raw) return { authorized: false, hasRefreshToken: false };
    const state = JSON.parse(raw) as McpOAuthState;
    if (!state || typeof state !== 'object') {
      return { authorized: false, hasRefreshToken: false };
    }
    if (serverUrl && state.serverUrl !== serverUrl) {
      return { authorized: false, hasRefreshToken: false };
    }
    return {
      authorized: Boolean(state.tokens?.access_token),
      ...(typeof state.tokensExpireAt === 'number' ? { expiresAt: state.tokensExpireAt } : {}),
      hasRefreshToken: Boolean(state.tokens?.refresh_token),
      ...(typeof state.tokens?.scope === 'string' && state.tokens.scope ? { scope: state.tokens.scope } : {}),
    };
  } catch {
    return { authorized: false, hasRefreshToken: false };
  }
}

export function clearMcpOAuthState(serverName: string): boolean {
  if (!SAFE_MCP_SERVER_ID_RE.test(serverName)) return false;
  const root = path.resolve(PATHS.secrets, '_mcp-oauth');
  const file = path.resolve(root, `${serverName}.json`);
  const lock = `${file}.lock`;
  const existed = fs.existsSync(file);
  try {
    fs.rmSync(file, { force: true });
    tryBreakStaleLock(lock);
  } catch (error) {
    log.warn(`failed to clear OAuth state for "${serverName}":`, error);
  }
  return existed;
}
