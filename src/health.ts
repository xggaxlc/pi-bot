import { readFileSync } from 'node:fs';
import { Hono } from 'hono';

/**
 * Structured payload returned by the health check endpoints.
 */
export interface HealthStatus {
  status: 'ok';
  /** Service uptime in seconds (process.uptime()). */
  uptime: number;
  /** Current time as an ISO-8601 string. */
  timestamp: string;
  /** Service version, derived from package.json when available. */
  version: string;
}

/**
 * Optional overrides, mainly useful for tests or custom deployments.
 */
export interface HealthOptions {
  version?: string;
  /** Injectable clock, defaults to Date.now. */
  now?: () => number;
}

const FALLBACK_VERSION = '0.0.0';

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

/**
 * Build the current health status. Pure apart from process.uptime()/Date,
 * both of which can be overridden for deterministic tests.
 */
export function getHealthStatus(options: HealthOptions = {}): HealthStatus {
  const now = options.now ?? Date.now;
  return {
    status: 'ok',
    uptime: Math.round(process.uptime() * 1000) / 1000,
    timestamp: new Date(now()).toISOString(),
    version: options.version ?? getPackageVersion(),
  };
}

/**
 * Create a Hono sub-app exposing GET /health and GET /healthz.
 * Mount it in server.ts with: app.route('/', createHealthRouter());
 */
export function createHealthRouter(options: HealthOptions = {}): Hono {
  const router = new Hono();

  router.get('/health', (c) => c.json(getHealthStatus(options)));
  router.get('/healthz', (c) => c.json(getHealthStatus(options)));

  return router;
}

// Convenience alias for callers that prefer the shorter name.
export const healthRoutes = createHealthRouter;
