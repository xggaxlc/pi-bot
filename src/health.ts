import { readFileSync } from 'node:fs';
import { Hono } from 'hono';
import type { Context } from 'hono';
import { HEALTH_STALE_WORK_ITEMS, STALE_RUNNING_MIN_AGE_MS } from './runtime/stale-work.js';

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
 * 一张「卡住但占着名额」的运行行，只放到 `/health` 里（G-31）。字段是给人看的最小集合：不包含路径 / 栈。
 */
export interface HealthStaleWorkItem {
  kind: string;
  id: string;
  title: string;
  botName: string | null;
  /** 多久没动过（毫秒）。 */
  ageMs: number;
  /** `no_runtime_task` / `runtime_missing` / `runtime_blocked` / `sleep_overdue`。 */
  reason: string;
}

/**
 * `staleWork` 段：看板上写着 `running`、但 harness 那边已经没人能推进它的行（G-31）。
 *
 * 判据与阈值在 `src/runtime/stale-work.ts`（那是唯一一份，不在 `/health` 里重算）。这一段的职责只有「看得见」：
 * 卡住的行不报错、不静默占着 `runtime.concurrency`，而是出现在这里、出现在 `/api/system/stale-work`、并写进日志。
 *
 * **`ok: false` 与 `total: 0` 不是一回事**：前者是「这次没查成」（harness 读不出来），后者才是「确实没有」。
 */
export interface HealthStaleWork {
  ok: boolean;
  /** 这一轮的时钟；`null` = 进程刚起来、第一轮还没跑过（「还没查」）。 */
  checkedAt: number | null;
  /** 候选行的年龄下界（`STALE_RUNNING_MIN_AGE_MS`）。 */
  minAgeMs: number;
  total: number;
  items: HealthStaleWorkItem[];
  error?: string;
}

/** 没有任何扫描时的默认值：没查过 ≠ 没有。 */
export const UNPROBED_STALE_WORK: HealthStaleWork = {
  ok: true,
  checkedAt: null,
  minAgeMs: STALE_RUNNING_MIN_AGE_MS,
  total: 0,
  items: [],
};

/** 一只「启用着、下次时间在未来、却没有活着的闹钟」的计划（S-d 收尾）。最小集合：没有路径 / 栈。 */
export interface HealthScheduleAlarmGap {
  id: string;
  botId: string;
  title: string;
  /** 它本该被叫醒的时刻（`next_run_at`）。 */
  nextRunAt: number;
}

/**
 * `schedules` 段（S-d 收尾 / D175 的补完）：定时不再由进程定时器驱动，而是每只启用的计划一只 `app.routine`；
 * 那只任务没了，计划就会「启用着但永不触发」——`enabled=1` + `next_run_at` 在未来 + 没有 `skipped` 行，
 * 中间每一档全漏，只有下一次进程启动才认领回来。这里把它变成看得见的。
 *
 * 判据本身在 `SchedulerService.auditAlarms()`（`src/runtime/scheduler.ts`），这一段的职责只有「看得见」。
 *
 * **`unknown` 与 `withoutAlarm: 0` 不是一回事**：前者是「这一轮 `inspect()` 读不到，判不了」，后者才是「确实都有人叫醒」。
 * 读不到不能被折成「没有」——那是把故障变成误报。
 */
export interface HealthSchedules {
  /** 这一轮的时钟；`null` = 进程刚起来、第一轮还没跑过（「还没查」）。 */
  checkedAt: number | null;
  /** 分母：`enabled=1` 且 `next_run_at` 非空的计划数。 */
  total: number;
  /** 启用了、下次时间在未来、却没有任何活着的 `app.routine` 的计划数：它们接下来的每一档都不会被叫醒。 */
  withoutAlarm: number;
  /** 这一轮判不了的数量（`inspect()` 读不到 / 抛错）。**不是** 0：不知道不等于没有。 */
  unknown: number;
  items: HealthScheduleAlarmGap[];
}

/** 没有任何一轮自检时的默认值：没查过 ≠ 都有人叫醒。 */
export const UNPROBED_SCHEDULES: HealthSchedules = {
  checkedAt: null,
  total: 0,
  withoutAlarm: 0,
  unknown: 0,
  items: [],
};

/** `/health` 正文里最多列几条（其余只报 `withoutAlarm`）：健康检查的正文要小。 */
export const HEALTH_SCHEDULES_ITEMS = 5;
/**
 * Structured payload returned by the health check endpoints.
 */
export interface HealthStatus {
  /** Last Codex send-time credential preflight, not an account/network probe. No secrets. */
  subscription?: { preflight: 'unchecked' | 'ready' | 'unavailable' };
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
  /** 看板说在跑、但已经没人能推进的行（G-31）。 */
  staleWork: HealthStaleWork;
  /** 启用了、下次时间在未来、却没有活着的闹钟的计划（S-d 收尾）。 */
  schedules: HealthSchedules;
  backup: HealthBackupState;
  migrations: HealthMigrationState;
  checks: { db: HealthDbCheck; scheduler: 'up' | 'down' };
  /** How long building this response took, in ms. Present so "is /health still cheap" needs no profiling. */
  probeMs: number;
}

/** Where the numbers come from. Every hook is optional: a bare `getHealthStatus()` still answers. */
export interface HealthProbes {
  subscription?: () => NonNullable<HealthStatus['subscription']>;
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
  /** 最近一轮「卡住的行」扫描（G-31）。必须是**内存快照**：请求路径上不开库、不 await harness。 */
  staleWork?: () => HealthStaleWork;
  /** 最近一轮「有启用的计划却没闹钟」自检（S-d 收尾）。同样是内存快照。 */
  schedules?: () => HealthSchedules;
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
  /**
   * Optional predicate controlling whether the caller receives full diagnostic details.
   * When it returns `false`, `/health` and `/healthz` return `{ status: "ok" }` (HTTP 200) without
   * version, migrations, tasks, schedules, or backup metadata.
   */
  canViewDetails?: (c: Context) => boolean;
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
  const staleWork = probes.staleWork?.() ?? UNPROBED_STALE_WORK;
  const schedules = probes.schedules?.() ?? UNPROBED_SCHEDULES;
  const subscription = probes.subscription?.();
  // A deep check that failed is a degraded service; the plain endpoint only reports it (see the router).
  //
  // 卡住的行也算 degraded（G-31）：它永久占着 `runtime.concurrency`，永远不会有进展，只是**曾经**没人看得见。
  // 注意这不会影响发布：`pi-bot update` 的 `waitForHealth()` 只读 HTTP 状态码，而 `/health` 默认永远 200
  // （见 `createHealthRouter` 的注释）；`?deep=1` 才会 503，那是给人 / 监控看的。
  const degraded =
    subscription?.preflight === 'unavailable' ||
    !db.ok ||
    scheduler === 'down' ||
    !migrations.ok ||
    !staleWork.ok ||
    staleWork.total > 0 ||
    // 有启用的计划却没闹钟：它不会报错、只是永远不触发（S-d 收尾）。
    schedules.withoutAlarm > 0;
  return {
    status: degraded ? 'degraded' : 'ok',
    ...(subscription ? { subscription } : {}),
    uptime: Math.round(process.uptime() * 1000) / 1000,
    timestamp: new Date(now()).toISOString(),
    version: options.version ?? getPackageVersion(),
    tasks: { inFlight },
    staleWork,
    schedules,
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
 * 把一轮扫描报告剪成 `/health` 的段落（G-31）：保留前几条 + 总数，正文不变大。
 *
 * 参数是结构类型，不是 `StaleRunningReport`：这里只借 `stale-work.ts` 的常量与阈值，不依赖平台对象，
 * 也不在 `/health` 里重算判据。
 */
export function staleWorkSection(
  report: {
    ok: boolean;
    checkedAt: number | null;
    minAgeMs: number;
    total: number;
    items: readonly { kind: string; id: string; title: string; botName?: string | null; ageMs: number; reason: string }[];
    error?: string;
  },
  limit: number = HEALTH_STALE_WORK_ITEMS,
): HealthStaleWork {
  return {
    ok: report.ok,
    checkedAt: report.checkedAt,
    minAgeMs: report.minAgeMs,
    total: report.total,
    items: report.items.slice(0, Math.max(1, limit)).map((item) => ({
      kind: item.kind,
      id: item.id,
      title: item.title,
      botName: item.botName ?? null,
      ageMs: item.ageMs,
      reason: item.reason,
    })),
    ...(report.error === undefined ? {} : { error: report.error }),
  };
}

/**
 * 把一轮闹钟自检的报告剪成 `/health` 的段落（S-d 收尾）：保留前几条 + 总数，正文不变大。
 *
 * 参数是结构类型，不是 `AlarmAuditReport`：这里不依赖 `scheduler.ts`，判据也不在这里重算。
 */
export function schedulesSection(
  report: { checkedAt: number | null; total: number; items: readonly HealthScheduleAlarmGap[]; unknown: number },
  limit: number = HEALTH_SCHEDULES_ITEMS,
): HealthSchedules {
  return {
    checkedAt: report.checkedAt,
    total: report.total,
    withoutAlarm: report.items.length,
    unknown: report.unknown,
    items: report.items.slice(0, Math.max(1, limit)).map((item) => ({
      id: item.id,
      botId: item.botId,
      title: item.title,
      nextRunAt: item.nextRunAt,
    })),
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
function isLoopbackIp(raw: string): boolean {
  const normalized = raw.toLowerCase();
  if (normalized === '::1' || normalized === 'localhost') return true;
  if (normalized.startsWith('::ffff:')) return isLoopbackIp(normalized.slice('::ffff:'.length));
  return normalized.startsWith('127.');
}

function defaultCanViewDetails(c: Context): boolean {
  const env = c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined;
  const remote = env?.incoming?.socket?.remoteAddress;
  if (!remote) return true;
  if (!isLoopbackIp(remote)) return false;
  const forwarded = c.req.header('x-forwarded-for')?.split(',')[0]?.trim();
  return !forwarded || isLoopbackIp(forwarded);
}

export function createHealthRouter(options: HealthOptions = {}): Hono {
  const router = new Hono();
  const now = options.now ?? Date.now;
  const db = options.probes?.db
    ? cachedDbProbe(options.probes.db, options.dbProbeTtlMs ?? HEALTH_DB_PROBE_TTL_MS, now)
    : undefined;
  const probes: HealthProbes = { ...options.probes, db };
  const allowDetails = options.canViewDetails ?? defaultCanViewDetails;

  const handler = async (c: Context, deep: boolean) => {
    if (!allowDetails(c)) {
      return c.json({ status: 'ok' }, 200);
    }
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
