/**
 * G-34：`/health` 的 DB 探针不再借应用连接、等满 `busy_timeout=5000`。
 *
 * QA 实测：外部进程 `BEGIN IMMEDIATE` 占住 `bot.db` → `/health` **5028.4ms**（`db.ms=5023.6`），同时进来的
 * `/api/bots` 等了 4892ms。原因是探针跑在应用自己的连接上（`busy_timeout=5000`），而 `node:sqlite` 是同步的。
 *
 * 这一轮钉住：① 写锁被占时探针在预算内返回 `busy`；② 没锁时仍然很快；③ 独立连接**不能**顺手把缺失的库建出来；
 * ④ HTTP 层口径不变：默认 200 + `checks.db.ok=false`，`?deep=1` 才 503。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

// `src/config.ts` 在第一次 import 时读数据目录，所以开关先设。
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-health-probe-'));
process.env.PI_BOT_DATA = ROOT;
process.env.PI_BOT_NO_SERVE = '1';

const { BOT_DB_SCHEMA_VERSION, BotDb, HEALTH_PROBE_BUDGET_MS, HEALTH_PROBE_BUSY_TIMEOUT_MS } = await import('../src/db.js');
const { createHealthRouter } = await import('../src/health.js');
const { BUSY_TIMEOUT_MS, openDb } = await import('../src/util/db.js');

after(() => fs.rmSync(ROOT, { recursive: true, force: true }));

test('探针的等待是毫秒级，而应用连接仍然是 5 秒（两个数字不能是同一个）', () => {
  assert.equal(BUSY_TIMEOUT_MS, 5000, '应用写入的忙等不该被这条工单改掉');
  assert.ok(HEALTH_PROBE_BUSY_TIMEOUT_MS > 0 && HEALTH_PROBE_BUSY_TIMEOUT_MS <= 250, `${HEALTH_PROBE_BUSY_TIMEOUT_MS}`);
  assert.ok(HEALTH_PROBE_BUDGET_MS <= 300, `${HEALTH_PROBE_BUDGET_MS}`);
  assert.ok(
    HEALTH_PROBE_BUSY_TIMEOUT_MS < BUSY_TIMEOUT_MS,
    '探针必须比应用连接等得短，否则等于没改',
  );
});

test('写锁被占住：探针在预算内回 busy（不是 5 秒），rollback 之后立刻 ok', () => {
  const file = path.join(ROOT, 'locked.db');
  const db = new BotDb(file);
  const holder = openDb(file);
  try {
    holder.exec('BEGIN IMMEDIATE');
    const started = performance.now();
    const probe = db.probeHealth();
    const elapsed = performance.now() - started;

    assert.equal(probe.ok, false);
    assert.equal(probe.writable, false);
    assert.equal(probe.issue, 'busy', 'SQLITE_BUSY 要归类成 busy，而不是故障');
    assert.ok(
      elapsed <= HEALTH_PROBE_BUDGET_MS + 150,
      `探针等了 ${Math.round(elapsed)}ms，预算 ${HEALTH_PROBE_BUDGET_MS}ms（改回 5000ms 时这里会是 5028）`,
    );
    assert.ok(elapsed < 1000, `探针等了 ${Math.round(elapsed)}ms：绝不能等满 busy_timeout`);
  } finally {
    holder.exec('ROLLBACK');
    holder.close();
  }

  const afterRelease = db.probeHealth();
  assert.equal(afterRelease.ok, true, '锁放开后探针要自己恢复，不能记住 busy');
  assert.equal(afterRelease.writable, true);
  db.close();
});

test('没有锁时探针仍然很快（独立连接的开销是微秒级）', () => {
  const file = path.join(ROOT, 'healthy.db');
  const db = new BotDb(file);
  try {
    const started = performance.now();
    const probe = db.probeHealth();
    const elapsed = performance.now() - started;
    assert.equal(probe.ok, true);
    assert.equal(probe.writable, true);
    assert.equal(probe.schemaVersion, BOT_DB_SCHEMA_VERSION);
    assert.ok(elapsed < 100, `无锁探针 ${Math.round(elapsed)}ms：独立连接不该比原来的借用连接更贵`);
  } finally {
    db.close();
  }
});

test('库文件不见了：报 missing，且探针不会把 bot.db 建出来', () => {
  const file = path.join(ROOT, 'gone.db');
  const db = new BotDb(file);
  try {
    fs.rmSync(file);
    const probe = db.probeHealth();
    assert.equal(probe.ok, false);
    assert.equal(probe.issue, 'missing');
    assert.equal(fs.existsSync(file), false, '探针用写连接打开一个不存在的路径会把它建出来');
  } finally {
    try {
      db.close();
    } catch {
      /* the file is gone; closing a database whose file was unlinked may complain */
    }
  }
});

test('/health：写锁占住时 200 + checks.db.ok=false，?deep=1 才是 503', async () => {
  const file = path.join(ROOT, 'route.db');
  const db = new BotDb(file);
  const holder = openDb(file);
  // `dbProbeTtlMs: 0` 关掉路由层缓存，测的是探针本身。
  const router = createHealthRouter({ dbProbeTtlMs: 0, probes: { db: () => db.probeHealth() } });
  try {
    holder.exec('BEGIN IMMEDIATE');

    const started = performance.now();
    const plain = await router.request('http://x/health');
    const elapsed = performance.now() - started;
    assert.equal(plain.status, 200, '升级探活只读状态码，慢库不能让活进程看起来死了');
    const body = (await plain.json()) as { status: string; checks: { db: { ok: boolean; issue?: string } } };
    assert.equal(body.status, 'degraded');
    assert.equal(body.checks.db.ok, false);
    assert.equal(body.checks.db.issue, 'busy');
    assert.ok(elapsed <= HEALTH_PROBE_BUDGET_MS + 200, `/health 用了 ${Math.round(elapsed)}ms`);

    const deep = await router.request('http://x/health?deep=1');
    assert.equal(deep.status, 503);
  } finally {
    holder.exec('ROLLBACK');
    holder.close();
    db.close();
  }
});
