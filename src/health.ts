import { readFileSync } from 'node:fs';
import { Hono } from 'hono';
import type { Context } from 'hono';

/**
 * One database probe result. `issue` is a category, never SQLite's own message: a raw error can contain the
 * data directory, and `/health` is reachable without authentication (G-6, D152).
 */
export interface HealthDbCheck {
  ok: boolean;
  /** Whether a write transaction could be taken and rolled back. `false` on a read-only or full disk. */
  writable: boolean;
  /** How long the probe took. Cached between calls (see `HEALTH_DB_PROBE_TTL_MS`), so this is the cost paid. */
  ms: number;
  /** `missing` / `readonly` / `busy` / `io` / `unknown` — a category, with no path in it. */
  issue?: string;
  /** `PRAGMA user_version` of `bot.db`, read by the same probe. `/health` reports it as the migration state. */
  schemaVersion: number;
}

export interface HealthBackupState {
  /** Epoch ms of the last successful backup, `null` when none ever succeeded. */
  at: number | null;
  /** Result of the most recent attempt; `null` when nothing has run in this data directory yet. */
  ok: boolean | null;
  /** Short line about the last attempt (e.g. why `uploads/` was left out). Never a path. */
  note?: string;
}

export interface HealthMigrationState {
  ok: boolean;
  /** `PRAGMA user_version` of `bot.db` — bumped by `BotDb.migrate()` when a column is added. */
  version: number;
  /** Startup migrations that have not recorded a result yet (empty once the platform is up). */
  pending: string[];
  /** Startup migrations that threw. Their stack is in the log; here it is countable. */
  failed: string[];
}

/**
 * Structured payload returned by the health check endpoints.
 */
export interface HealthStatus {
  /** `degraded` when a deep check failed; the plain endpoint still answers 200 (see the router). */
  status: 'ok' | 'degraded';
  /** Service uptime in seconds (process.uptime()). */
  uptime: number;
  /** Current time as an ISO-8601 string. */
  timestamp: string;
  /** Service version, derived from package.json when available. */
  version: string;
  /** Board tasks + subagents + scheduled runs that are queued or running right now. */
  tasks: { inFlight: number };
  backup: HealthBackupState;
  migrations: HealthMigrationState;
  checks: { db: HealthDbCheck; scheduler: 'up' | 'down' };
  /** How long building this response took, in ms. Present so "is /health still cheap" needs no profiling. */
  probeMs: number;
}

/** Where the numbers come from. Every hook is optional: a bare `getHealthStatus()` still answers. */
export interface HealthProbes {
  inFlight?: () => number;
  backup?: () => HealthBackupState | null;
  migrations?: () => HealthMigrationState;
  /**
   * Called at most once per `dbProbeTtlMs`. Must be bounded: `BotDb.probeHealth()` opens its own connection with a
   * 250 ms `busy_timeout` and a 300 ms budget (G-34), because `node:sqlite` is synchronous and this runs on the
   * request path — borrowing the app's 5000 ms connection made one outside writer stretch `/health` to 5028 ms.
   */
  db?: () => HealthDbCheck;
  scheduler?: () => 'up' | 'down';
}

/**
 * Optional overrides, mainly useful for tests or custom deployments.
 */
export interface HealthOptions {
  version?: string;
  /** Injectable clock, defaults to Date.now. */
  now?: () => number;
  /** Deep mode adds nothing to this object (the fields are always present) but turns a failed check into 503. */
  deep?: boolean;
  probes?: HealthProbes;
  /** How long a database probe result is reused. Defaults to `HEALTH_DB_PROBE_TTL_MS`. */
  dbProbeTtlMs?: number;
}

const FALLBACK_VERSION = '0.0.0';

/**
 * A database probe result is reused for this long.
 *
 * `/health` is the endpoint an upgrade polls and a load balancer probes; it must not open a transaction per
 * request. Five seconds keeps a failure visible within one scrape interval at a cost of one probe per 5s.
 */
export const HEALTH_DB_PROBE_TTL_MS = 5000;

// Resolve package.json relative to this module so it works from both src/ and dist/.
let cachedVersion: string | undefined;

function getPackageVersion(): string {
  if (cachedVersion !== undefined) return cachedVersion;
  try {
    const pkgUrl = new URL('../package.json', import.meta.url);
    const pkg = JSON.parse(readFileSync(pkgUrl, 'utf-8')) as { version?: string };
    cachedVersion = typeof pkg.version === 'string' ? pkg.version : FALLBACK_VERSION;
  } catch {
    cachedVersion = FALLBACK_VERSION;
  }
  return cachedVersion;
}

/** No probe injected: say "not checked" instead of inventing `ok`. */
const UNPROBED_DB: HealthDbCheck = { ok: true, writable: true, ms: 0, issue: 'unprobed', schemaVersion: 0 };

/**
 * Build the current health status. Pure apart from process.uptime()/Date/performance.now(), all of which can be
 * overridden for deterministic tests.
 */
export function getHealthStatus(options: HealthOptions = {}): HealthStatus {
  const started = performance.now();
  const now = options.now ?? Date.now;
  const probes = options.probes ?? {};
  const db = probes.db ? probes.db() : UNPROBED_DB;
  const scheduler = probes.scheduler ? probes.scheduler() : 'up';
  const backup = probes.backup?.() ?? { at: null, ok: null };
  const migrations = probes.migrations?.() ?? { ok: true, version: 0, pending: [], failed: [] };
  const inFlight = Math.max(0, probes.inFlight?.() ?? 0);
  // A deep check that failed is a degraded service; the plain endpoint only reports it (see the router).
  const degraded = !db.ok || scheduler === 'down' || !migrations.ok;
  return {
    status: degraded ? 'degraded' : 'ok',
    uptime: Math.round(process.uptime() * 1000) / 1000,
    timestamp: new Date(now()).toISOString(),
    version: options.version ?? getPackageVersion(),
    tasks: { inFlight },
    backup,
    migrations,
    checks: { db, scheduler },
    probeMs: Math.round((performance.now() - started) * 10) / 10,
  };
}

/**
 * Wrap a database probe so consecutive requests share one result.
 *
 * The cache is inside the router (one per process), not in `getHealthStatus`, which stays pure and testable.
 */
function cachedDbProbe(probe: (() => HealthDbCheck) | undefined, ttlMs: number, now: () => number) {
  if (!probe) return undefined;
  let cached: { at: number; value: HealthDbCheck } | null = null;
  return (): HealthDbCheck => {
    const at = now();
    if (cached && at - cached.at < ttlMs) return cached.value;
    const value = probe();
    cached = { at, value };
    return value;
  };
}

/**
 * Create a Hono sub-app exposing GET /health and GET /healthz.
 * Mount it in server.ts with: app.route('/', createHealthRouter());
 *
 * Two shapes, on purpose (G-6):
 *   - `/health` always answers 200 as long as the process can answer at all. `pi-bot update` polls exactly this
 *     URL to decide whether to roll back (`waitForHealth`); a slow database must not make it roll back a live
 *     process. A failing check shows up as `status: 'degraded'` and `checks.db.ok = false`.
 *   - `/health?deep=1` is the operator view: the same body, but a failed check is 503 so a load balancer or a
 *     monitoring system sees it without parsing.
 */
export function createHealthRouter(options: HealthOptions = {}): Hono {
  const router = new Hono();
  const now = options.now ?? Date.now;
  const db = options.probes?.db
    ? cachedDbProbe(options.probes.db, options.dbProbeTtlMs ?? HEALTH_DB_PROBE_TTL_MS, now)
    : undefined;
  const probes: HealthProbes = { ...options.probes, db };

  const handler = async (c: Context, deep: boolean) => {
    const status = getHealthStatus({ ...options, deep, probes });
    const httpStatus = deep && status.status !== 'ok' ? 503 : 200;
    return c.json(status, httpStatus as 200 | 503);
  };

  const isDeep = (c: Context): boolean => {
    const raw = (c.req.query('deep') ?? '').trim().toLowerCase();
    return raw === '1' || raw === 'true' || raw === 'yes';
  };

  router.get('/health', (c) => handler(c, isDeep(c)));
  router.get('/healthz', (c) => handler(c, isDeep(c)));

  return router;
}

// Convenience alias for callers that prefer the shorter name.
export const healthRoutes = createHealthRouter;
