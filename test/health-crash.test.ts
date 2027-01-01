/**
 * G-6 崩溃可观测 + `/health`（D152）。
 *
 * 三件事分别钉住：
 *   1. `crash.ts` 的两种反应（rejection 留下、exception 以 1 退出）——注入 `exit`，进程不会被真的崩掉；
 *   2. 另起一个子进程真的抛一次未捕获异常，证明退出码是 **1**（这是 `process.exit` 唯一必须真跑一条的断言）；
 *   3. `/health` 的形状与耗时：五类字段齐全、默认永远 200、`?deep=1` 才 503、DB 探针被缓存、响应正文
 *      不泄露数据目录。
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-health-'));
process.env.PI_BOT_DATA = ROOT;
process.env.PI_BOT_NO_SERVE = '1';

const { createHealthRouter, getHealthStatus, HEALTH_DB_PROBE_TTL_MS } = await import('../src/health.js');
const { createCrashHandlers, createGracefulShutdown, describeCrashKind } = await import('../src/runtime/crash.js');
const { BotDb, BOT_DB_SCHEMA_VERSION } = await import('../src/db.js');
import { createEmptyLedger } from './helpers/workitems-ledger.js';
const { migrationStatus, recordMigration, resetMigrationStatus } = await import(
  '../src/runtime/migration-status.js'
);

after(() => fs.rmSync(ROOT, { recursive: true, force: true }));

const OK_DB = { ok: true, writable: true, ms: 0.4, schemaVersion: BOT_DB_SCHEMA_VERSION };
const BAD_DB = { ok: false, writable: false, ms: 0.2, issue: 'readonly', schemaVersion: 0 };

test('unhandledRejection 只记日志：不退出、不吞，栈完整', () => {
  const logs: string[] = [];
  const exits: number[] = [];
  const handlers = createCrashHandlers({
    stop: () => {},
    exit: (code) => exits.push(code),
    logger: { info: () => {}, warn: () => {}, error: (message: string) => logs.push(message) },
  });

  handlers.onUnhandledRejection(new Error('boom-rejection'));
  assert.deepEqual(exits, [], 'rejection 不该让进程退出');
  assert.equal(logs.length, 1);
  assert.match(logs[0]!, /unhandledRejection: Error: boom-rejection/);
  assert.match(logs[0]!, /at /, '日志里应该有栈');
});

test('uncaughtException：先 stop 再以 1 退出（不是 0），第二次异常不递归', async () => {
  const order: string[] = [];
  const exits: number[] = [];
  const handlers = createCrashHandlers({
    stop: async () => {
      order.push('stop');
    },
    exit: (code) => {
      order.push(`exit:${code}`);
      exits.push(code);
    },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    scheduleExit: () => {},
  });

  handlers.onUncaughtException(new Error('boom-fatal'));
  // 停止过程中的第二次异常不能再来一遍退出。
  handlers.onUncaughtException(new Error('boom-again'));
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(order, ['stop', 'exit:1'], `顺序错了: ${order.join(',')}`);
  assert.equal(handlers.isCrashing(), true);
});

test('stop 抛错也要按 1 退出（退出码不能被收尾错误改掉）', async () => {
  const exits: number[] = [];
  const handlers = createCrashHandlers({
    stop: () => {
      throw new Error('stop failed');
    },
    exit: (code) => exits.push(code),
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    scheduleExit: () => {},
  });
  handlers.onUncaughtException(new Error('boom'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(exits, [1]);
});

test('describeCrashKind 不 JSON.stringify 整个 reason（请求配置里可能有密钥）', () => {
  const reason = { message: 'x', apiKey: 'sk-should-not-appear' };
  const line = describeCrashKind('unhandledRejection', reason);
  assert.equal(line.includes('sk-should-not-appear'), false, line);
  assert.match(line, /non-Error reason/);
  // 字符串与数字仍然可读。
  assert.match(describeCrashKind('unhandledRejection', 'plain string'), /plain string/);
});

test('子进程真的抛一次未捕获异常：退出码是 1', () => {
  const script = path.join(ROOT, 'crash-probe.mts');
  fs.writeFileSync(
    script,
    `import { installCrashHandlers } from ${JSON.stringify(path.join(process.cwd(), 'src/runtime/crash.ts'))};
installCrashHandlers({ stop: async () => {} });
setTimeout(() => {
  throw new Error('subprocess-boom');
}, 5);
`,
  );
  const result = spawnSync(process.execPath, ['--import', 'tsx', script], {
    encoding: 'utf8',
    timeout: 60_000,
    env: { ...process.env, PI_BOT_DATA: ROOT },
  });
  assert.equal(result.status, 1, `退出码应当是 1，实际 ${result.status}\n${result.stderr}`);
  assert.match(result.stderr, /uncaughtException: Error: subprocess-boom/);
  assert.match(result.stderr, /at /, '子进程日志里应该有栈');
});

test('/health 默认：五类字段齐全，200，探针耗时可见', async () => {
  const router = createHealthRouter({
    version: '9.9.9',
    probes: {
      inFlight: () => 3,
      db: () => OK_DB,
      scheduler: () => 'up',
      backup: () => ({ at: 1_700_000_000_000, ok: true }),
      migrations: () => ({ ok: true, version: BOT_DB_SCHEMA_VERSION, pending: [], failed: [] }),
    },
  });
  const res = await router.request('http://x/health');
  assert.equal(res.status, 200);
  const body = (await res.json()) as Record<string, any>;

  // 升级探活读的四个老字段必须还在、含义不变。
  assert.equal(body.status, 'ok');
  assert.equal(typeof body.uptime, 'number');
  assert.equal(typeof body.timestamp, 'string');
  assert.equal(body.version, '9.9.9');
  // 新字段：版本 / uptime / DB 可写性 / 在途任务 / 最近备份 / 迁移状态。
  assert.deepEqual(body.tasks, { inFlight: 3 });
  assert.equal(body.checks.db.ok, true);
  assert.equal(body.checks.db.writable, true);
  assert.equal(body.checks.scheduler, 'up');
  assert.equal(body.backup.at, 1_700_000_000_000);
  assert.equal(body.backup.ok, true);
  assert.equal(body.migrations.ok, true);
  assert.equal(body.migrations.version, BOT_DB_SCHEMA_VERSION);
  assert.equal(typeof body.probeMs, 'number');
  // 必须快：本地探针是毫秒级（上限放宽，只挡「顺手做了全表」这种回归）。
  assert.ok(body.probeMs < 50, `probeMs=${body.probeMs}`);
  assert.equal(JSON.stringify(body).includes(ROOT), false, '响应正文泄露了数据目录');
});

test('/health：DB 探针坏了也只是 degraded + 200（不能让升级把活进程回滚）', async () => {
  const router = createHealthRouter({
    probes: { db: () => BAD_DB, scheduler: () => 'up', migrations: () => ({ ok: true, version: 1, pending: [], failed: [] }) },
  });
  const res = await router.request('http://x/health');
  assert.equal(res.status, 200);
  const body = (await res.json()) as Record<string, any>;
  assert.equal(body.status, 'degraded');
  assert.equal(body.checks.db.ok, false);
  assert.equal(body.checks.db.issue, 'readonly');
});

test('/health?deep=1：检查失败 → 503 degraded；全部正常 → 200（/healthz 同）', async () => {
  const bad = createHealthRouter({ probes: { db: () => BAD_DB } });
  const failed = await bad.request('http://x/health?deep=1');
  assert.equal(failed.status, 503);
  const failedBody = (await failed.json()) as Record<string, any>;
  assert.equal(failedBody.status, 'degraded');
  assert.equal(JSON.stringify(failedBody).includes(ROOT), false);

  const schedulerDown = createHealthRouter({ probes: { db: () => OK_DB, scheduler: () => 'down' } });
  assert.equal((await schedulerDown.request('http://x/healthz?deep=1')).status, 503);

  const good = createHealthRouter({ probes: { db: () => OK_DB, scheduler: () => 'up' } });
  assert.equal((await good.request('http://x/health?deep=1')).status, 200);
  assert.equal((await good.request('http://x/healthz?deep=true')).status, 200);
});

test('/health 的 DB 探针被缓存：一秒内多次请求只打一次库', async () => {
  let calls = 0;
  const router = createHealthRouter({
    dbProbeTtlMs: HEALTH_DB_PROBE_TTL_MS,
    probes: {
      db: () => {
        calls += 1;
        return OK_DB;
      },
    },
  });
  for (let index = 0; index < 5; index += 1) await router.request('http://x/health');
  assert.equal(calls, 1, `探针被调了 ${calls} 次`);
});

test('BotDb.probeHealth：能读能写时 ok，库关掉后 ok:false 且只给分类不给路径', async () => {
  const db = new BotDb();
  const healthy = db.probeHealth();
  assert.equal(healthy.ok, true);
  assert.equal(healthy.writable, true);
  assert.equal(healthy.schemaVersion, BOT_DB_SCHEMA_VERSION);
  assert.ok(healthy.ms >= 0);

  db.close();
  const broken = db.probeHealth();
  assert.equal(broken.ok, false);
  assert.equal(broken.writable, false);
  assert.equal(typeof broken.issue, 'string');
  assert.equal(JSON.stringify(broken).includes(ROOT), false, '探针结果里出现了路径');
});

test('BotDb.countInFlightWork：终态不算在途，三条计数各自归位', () => {
  const db = new BotDb();
  // 读写在工单 D 之后都打在 `work_items` 上；直接 `new BotDb()` 的夹具自己补一次空账本（生产的
  // `bootWorkItems()` 做的是同一件事，见 `test/helpers/workitems-ledger.ts`）。
  createEmptyLedger(db.db);
  assert.deepEqual(db.countInFlightWork(), { tasks: 0, subagents: 0, schedules: 0, total: 0 });
  const now = Date.now();
  const insert = db.db.prepare(
    `INSERT INTO work_items (id, kind, owner_bot_id, executor_bot_id, title, spec, status, created_at, updated_at)
     VALUES (?, 'assignment', 'a', 'b', ?, 'x', ?, ?, ?)`,
  );
  for (const [id, status] of [
    ['t-queued', 'queued'],
    ['t-running', 'running'],
    ['t-done', 'completed'],
    ['t-cancelled', 'cancelled'],
  ] as const) {
    insert.run(id, id, status, now, now);
  }
  // 一个在跑的定时任务也算在途。
  db.db
    .prepare(
      `INSERT INTO scheduled_tasks (id, bot_id, title, prompt, schedule_kind, cron_expr, timezone, enabled,
         next_run_at, created_by, created_at, updated_at, running_run_id)
       VALUES ('s1', 'b', 't', 'p', 'cron', '* * * * *', 'UTC', 1, ?, 'user', ?, ?, 'r1')`,
    )
    .run(now, now, now);

  const counts = db.countInFlightWork();
  assert.equal(counts.tasks, 2);
  assert.equal(counts.schedules, 1);
  assert.equal(counts.subagents, 0);
  assert.equal(counts.total, 3);
  db.close();
});

test('迁移状态：启动迁移没报结果就是 pending，schema 版本落后算不 ok', () => {
  resetMigrationStatus();
  const before = migrationStatus(BOT_DB_SCHEMA_VERSION);
  assert.equal(before.ok, false);
  assert.deepEqual(before.pending.sort(), ['legacy-config', 'legacy-teams-dir', 'legacy-workspaces']);

  recordMigration('legacy-config');
  recordMigration('legacy-teams-dir');
  recordMigration('legacy-workspaces');
  const afterRun = migrationStatus(BOT_DB_SCHEMA_VERSION);
  assert.equal(afterRun.ok, true);
  assert.deepEqual(afterRun.pending, []);

  // 比代码旧的库文件：要让 /health 说出来。
  assert.equal(migrationStatus(BOT_DB_SCHEMA_VERSION - 1).ok, false);
  // 失败的迁移计入 failed，不进 pending。
  recordMigration('legacy-config', new Error('nope'));
  const failed = migrationStatus(BOT_DB_SCHEMA_VERSION);
  assert.equal(failed.ok, false);
  assert.deepEqual(failed.failed, ['legacy-config']);
  resetMigrationStatus();
});

test('getHealthStatus 不吃未注入的探针：不假装 ok:false', () => {
  const status = getHealthStatus();
  assert.equal(status.status, 'ok');
  assert.equal(status.checks.db.ok, true);
  assert.equal(status.backup.at, null);
  assert.equal(status.backup.ok, null);
  assert.equal(status.tasks.inFlight, 0);
});

test('createGracefulShutdown: 正常 stop 以 0 退出并取消超时，重复信号被忽略', async () => {
  let stopCalls = 0;
  let cancelled = 0;
  const exits: number[] = [];
  const fakeTimer = { id: 1 } as unknown as ReturnType<typeof setTimeout>;
  const shutdown = createGracefulShutdown({
    stop: async () => {
      stopCalls += 1;
    },
    exit: (code) => exits.push(code),
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    scheduleExit: () => fakeTimer,
    cancelExit: (handle) => {
      if (handle === fakeTimer) cancelled += 1;
    },
  });

  await Promise.all([shutdown.trigger('SIGINT'), shutdown.trigger('SIGTERM')]);
  assert.equal(shutdown.isShuttingDown(), true);
  assert.equal(stopCalls, 1);
  assert.equal(cancelled, 1);
  assert.deepEqual(exits, [0]);
});

test('createGracefulShutdown: stop 抛错时取消超时并以 1 退出', async () => {
  let cancelled = 0;
  const exits: number[] = [];
  const fakeTimer = { id: 2 } as unknown as ReturnType<typeof setTimeout>;
  const shutdown = createGracefulShutdown({
    stop: async () => {
      throw new Error('drain failed');
    },
    exit: (code) => exits.push(code),
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    scheduleExit: () => fakeTimer,
    cancelExit: (handle) => {
      if (handle === fakeTimer) cancelled += 1;
    },
  });

  await shutdown.trigger('SIGTERM');
  assert.equal(cancelled, 1);
  assert.deepEqual(exits, [1]);
});

test('createGracefulShutdown: 超时先触发 exit(1)，后续 stop 完成不再二次退出', async () => {
  const exits: number[] = [];
  let fireTimeout: (() => void) | undefined;
  let resolveStop: (() => void) | undefined;
  const shutdown = createGracefulShutdown({
    stop: () =>
      new Promise<void>((resolve) => {
        resolveStop = resolve;
      }),
    exit: (code) => exits.push(code),
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    timeoutMs: 1234,
    scheduleExit: (fn) => {
      fireTimeout = fn;
      return { id: 3 } as unknown as ReturnType<typeof setTimeout>;
    },
    cancelExit: () => {},
  });

  const pending = shutdown.trigger('SIGTERM');
  assert.ok(fireTimeout, 'scheduleExit should have been called');
  fireTimeout();
  assert.deepEqual(exits, [1]);
  resolveStop?.();
  await pending;
  assert.deepEqual(exits, [1], 'exit must only be invoked once');
});

test('/health 与 /healthz：非回环未认证只返回 { status: "ok" }，回环与已认证保留详情', async () => {
  const { Hono } = await import('hono');
  const { AUTH_COOKIE_NAME, canViewHealthDetails, createSessionToken, registerAuth, verifySessionToken } =
    await import('../src/routes/auth.js');
  const { defaultBrowserSessions } = await import('../src/runtime/browser-ext/sessions.js');

  let dbProbeCalls = 0;
  const password = 'health-secret-password';
  const secret = 'health-test-secret-0123456789';
  const nowMs = Date.now();
  const authOpts = {
    password: () => password,
    secret: () => secret,
    now: () => nowMs,
    rateLimitWindowMs: 60_000,
    rateLimitMaxFailures: 2,
  };
  const token = createSessionToken({ password, secret, nowMs, maxAgeSec: 3600 });
  const verified = verifySessionToken(token, { password, secret, nowMs });
  assert.ok(verified.sessionId && verified.expiresAtSec);
  defaultBrowserSessions().register(verified.sessionId, verified.expiresAtSec, Math.floor(nowMs / 1000));

  const mini = new Hono();
  registerAuth(mini, authOpts);
  mini.route(
    '/',
    createHealthRouter({
      version: '9.9.9',
      probes: {
        db: () => {
          dbProbeCalls += 1;
          return BAD_DB;
        },
        scheduler: () => 'down',
        inFlight: () => 7,
        backup: () => ({ at: 1_700_000_000_000, ok: false }),
        migrations: () => ({ ok: false, version: 1, pending: ['legacy-config'], failed: [] }),
        schedules: () => ({
          checkedAt: nowMs,
          total: 2,
          withoutAlarm: 1,
          unknown: 0,
          items: [{ id: 's-1', botId: 'bot-secret', title: '内部巡检标题', nextRunAt: nowMs + 60_000 }],
        }),
      },
      canViewDetails: (c) => canViewHealthDetails(c, authOpts),
    }),
  );

  // 非回环匿名（含 ?deep=1 与 /healthz）：200 + application/json + 仅 { status: "ok" }，不执行 DB 探针
  for (const url of ['http://x/health', 'http://x/healthz', 'http://x/health?deep=1']) {
    const res = await mini.request(url, {}, { incoming: { socket: { remoteAddress: '203.0.113.10' } } } as never);
    assert.equal(res.status, 200, url);
    assert.match(res.headers.get('content-type') ?? '', /^application\/json\b/i);
    assert.deepEqual(await res.json(), { status: 'ok' }, url);
  }
  assert.equal(dbProbeCalls, 0, '非回环匿名请求不应触发内部 DB 探针');

  // 非回环伪造 x-forwarded-for: 127.0.0.1 依然脱敏
  const spoofedRes = await mini.request(
    'http://x/health',
    { headers: { 'x-forwarded-for': '127.0.0.1' } },
    { incoming: { socket: { remoteAddress: '203.0.113.10' } } } as never,
  );
  assert.deepEqual(await spoofedRes.json(), { status: 'ok' });

  // 本机回环反代转发的公网客户 IP（x-forwarded-for: 203.0.113.10）也脱敏
  const proxiedPublicRes = await mini.request(
    'http://x/health',
    { headers: { 'x-forwarded-for': '203.0.113.10' } },
    { incoming: { socket: { remoteAddress: '127.0.0.1' } } } as never,
  );
  assert.deepEqual(await proxiedPublicRes.json(), { status: 'ok' });

  // 客户端自报 127.0.0.1、反代再追加真实地址：不得冒充本机（自定义与默认判定都要挡住）
  const defaultMini = new Hono();
  defaultMini.route('/', createHealthRouter());
  for (const target of [mini, defaultMini]) {
    for (const xff of ['127.0.0.1, 203.0.113.10', '127.0.0.1, 203.0.113.10, 127.0.0.1']) {
      const res = await target.request(
        'http://x/health',
        { headers: { 'x-forwarded-for': xff } },
        { incoming: { socket: { remoteAddress: '127.0.0.1' } } } as never,
      );
      assert.deepEqual(await res.json(), { status: 'ok' }, xff);
    }
  }

  // 回环直连（127.0.0.1 / ::1 / ::ffff:127.0.0.1）保留完整详情
  for (const addr of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) {
    const res = await mini.request(
      'http://x/health',
      {},
      { incoming: { socket: { remoteAddress: addr } } } as never,
    );
    assert.equal(res.status, 200, addr);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.version, '9.9.9', addr);
    assert.ok(body.migrations && body.tasks && body.schedules && body.backup, addr);
  }

  // 非回环携带有效 Cookie 或 Bearer 保留完整详情
  const cookieRes = await mini.request(
    'http://x/health',
    { headers: { cookie: `${AUTH_COOKIE_NAME}=${token}` } },
    { incoming: { socket: { remoteAddress: '203.0.113.10' } } } as never,
  );
  assert.equal(((await cookieRes.json()) as Record<string, unknown>).version, '9.9.9');

  const bearerRes = await mini.request(
    'http://x/health',
    { headers: { authorization: `Bearer ${password}` } },
    { incoming: { socket: { remoteAddress: '203.0.113.10' } } } as never,
  );
  assert.equal(((await bearerRes.json()) as Record<string, unknown>).version, '9.9.9');

  // 未启用密码时，非回环未认证依然脱敏
  const noAuthRouter = createHealthRouter({
    version: '9.9.9',
    canViewDetails: (c) => canViewHealthDetails(c, { password: () => undefined }),
  });
  const noAuthRemote = await noAuthRouter.request(
    'http://x/health',
    {},
    { incoming: { socket: { remoteAddress: '203.0.113.10' } } } as never,
  );
  assert.deepEqual(await noAuthRemote.json(), { status: 'ok' });

  // 非回环 /health 的错误 Bearer 同样受共享限流器限制（避免成为 scrypt 旁路）
  const wrongConn = { incoming: { socket: { remoteAddress: '203.0.113.99' } } } as never;
  const stderrOrig = process.stderr.write.bind(process.stderr);
  process.stderr.write = (() => true) as typeof process.stderr.write;
  try {
    for (let i = 0; i < 2; i += 1) {
      const bad = await mini.request('http://x/health', { headers: { authorization: 'Bearer wrong' } }, wrongConn);
      assert.deepEqual(await bad.json(), { status: 'ok' });
    }
    const loginBlocked = await mini.request(
      'http://x/api/auth/login',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password }),
      },
      wrongConn,
    );
    assert.equal(loginBlocked.status, 429);
  } finally {
    process.stderr.write = stderrOrig;
  }
});

