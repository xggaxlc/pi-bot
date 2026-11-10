/**
 * G-5 每日备份 + 回收站（D152）。
 *
 * 这一轮测的是「备份能不能恢复」而不是「文件存不存在」：每个 `daily/*.db` 都用 `integrity_check` 验一遍，
 * `bots` 归档用 `tar -tf` 列出来看 `SOUL.md`。保留策略、超配额只备元数据、以及**失败路径**各有独立用例——
 * 失败不能静默，也不能把上一轮的好文件带走。
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { after } from 'node:test';

// `src/config.ts` 在第一次 import 时读数据目录，所以两个开关先设。
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-daily-backup-'));
process.env.PI_BOT_DATA = ROOT;
process.env.PI_BOT_NO_SERVE = '1';

const { DAILY_KEEP, DAILY_KEEP_DAYS, MaintenanceService, pruneDailyDir } = await import(
  '../src/runtime/maintenance.js'
);
const { backupDatabases, backupStamp, verifyBackupFile } = await import('../src/cli/upgrade-guard.js');
const { TRASH_RETENTION_DAYS } = await import('../src/domain/trash.js');

after(() => fs.rmSync(ROOT, { recursive: true, force: true }));

const DAY = 24 * 60 * 60 * 1000;

/** 一个能通过 `integrity_check` 的真库（WAL 下 `cp` 会拷坏文件，所以备份真的走 SQLite）。 */
function makeDb(file: string, rows = 5): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('CREATE TABLE IF NOT EXISTS t (id INTEGER PRIMARY KEY, note TEXT NOT NULL)');
    for (let index = 0; index < rows; index += 1) {
      db.prepare('INSERT INTO t (note) VALUES (?)').run(`row-${index}`);
    }
  } finally {
    db.close();
  }
}

/** 一套完整的数据目录：三个库 + 一个 Bot（含 SOUL.md 和一个上传文件）。 */
function makeDataDir(name: string, uploadsBytes = 0): string {
  const dir = path.join(ROOT, name);
  makeDb(path.join(dir, 'bot.db'));
  makeDb(path.join(dir, 'memory.db'));
  makeDb(path.join(dir, 'runtime.db'));
  const botDir = path.join(dir, 'bots', 'b1');
  fs.mkdirSync(path.join(botDir, 'uploads'), { recursive: true });
  fs.writeFileSync(path.join(botDir, 'SOUL.md'), '# 灵魂\n');
  if (uploadsBytes > 0) fs.writeFileSync(path.join(botDir, 'uploads', 'a.bin'), Buffer.alloc(uploadsBytes, 7));
  return dir;
}

function tarMembers(file: string): string[] {
  const out = spawnSync('tar', ['-tf', file], { encoding: 'utf8' });
  assert.equal(out.status, 0, `tar -tf 失败: ${out.stderr}`);
  return out.stdout.split('\n').filter((line) => line.length > 0);
}

function dailyDir(dataDir: string): string {
  return path.join(dataDir, 'backups', 'daily');
}

test('跑一轮：三个库能通过 integrity_check，bots 归档里有 SOUL.md，last.json 记下成功', async () => {
  const dataDir = makeDataDir('happy');
  const service = new MaintenanceService({ dataDir, botIds: () => ['b1'], quotaMb: () => 2048 });
  const result = await service.runOnce({ force: true });

  assert.equal(result.ok, true, result.error);
  assert.equal(result.outcome, 'done');
  assert.equal(result.databases.length, 3);

  for (const file of result.databases) {
    assert.equal(verifyBackupFile(file.file).ok, true, `${file.file} 没通过 integrity_check`);
    // 真的能打开并读到行，不只是「文件存在」。
    const db = new DatabaseSync(file.file, { readOnly: true });
    try {
      const row = db.prepare('SELECT COUNT(*) AS n FROM t').get() as { n: number };
      assert.equal(row.n, 5);
    } finally {
      db.close();
    }
  }

  const archFile = path.join(dailyDir(dataDir), `bots-${result.stamp}.tar`);
  assert.ok(fs.existsSync(archFile));
  const members = tarMembers(archFile);
  assert.ok(members.includes('bots/b1/SOUL.md'), `归档里没有 SOUL.md: ${members.join(',')}`);
  assert.equal(result.bots?.includesUploads, true);

  const state = JSON.parse(fs.readFileSync(path.join(dailyDir(dataDir), 'last.json'), 'utf8'));
  assert.equal(state.ok, true);
  assert.equal(typeof state.at, 'number');
  assert.equal(service.lastBackup()?.ok, true);
  assert.ok(result.durationMs >= 0);
});

test('保留策略：按份数删最旧，删了什么、为什么都写在结果里', async () => {
  const dataDir = makeDataDir('by-count');
  const base = Date.parse('2026-11-01T03:00:00.000Z');
  // 时钟通过依赖注入推进：不需要给 `runOnce` 加一个只给测试用的参数。
  let clock = base;
  const service = new MaintenanceService({ dataDir, botIds: () => ['b1'], quotaMb: () => 2048, now: () => clock });
  let last;
  for (let day = 0; day < DAILY_KEEP + 3; day += 1) {
    clock = base + day * DAY;
    last = await service.runOnce({ force: true });
  }
  const files = fs.readdirSync(dailyDir(dataDir)).filter((name) => name.endsWith('.db'));
  // 每天三个库 × 保留 7 份。
  assert.equal(files.length, DAILY_KEEP * 3, files.join(','));
  const tarFiles = fs.readdirSync(dailyDir(dataDir)).filter((name) => name.endsWith('.tar'));
  assert.equal(tarFiles.length, DAILY_KEEP, tarFiles.join(','));
  assert.ok(last && last.removed.length > 0, '没有删任何东西，保留份数没生效');
  assert.ok(
    last.removed.every((entry) => entry.reason.includes('保留份数')),
    JSON.stringify(last.removed.slice(0, 3)),
  );
  // 最旧的那一天必须已经不在。
  const oldest = path.join(dailyDir(dataDir), `bot-${backupStamp(base)}.db`);
  assert.equal(fs.existsSync(oldest), false);
});

test('保留策略：按天数删（即使份数没超），stamp 来自文件名而不是 mtime', () => {
  const dir = path.join(ROOT, 'daily-by-age');
  fs.mkdirSync(dir, { recursive: true });
  const now = Date.parse('2026-11-20T00:00:00.000Z');
  const oldStamp = backupStamp(now - 8 * DAY);
  const freshStamp = backupStamp(now - 1 * DAY);
  for (const stamp of [oldStamp, freshStamp]) {
    for (const base of ['bot', 'memory', 'runtime']) {
      fs.writeFileSync(path.join(dir, `${base}-${stamp}.db`), 'x');
    }
    fs.writeFileSync(path.join(dir, `bots-${stamp}.tar`), 'x');
  }
  const result = pruneDailyDir({ dir, keep: 7, keepDays: 7, now: () => now });
  assert.equal(result.keptSets, 1);
  assert.equal(result.removed.length, 4, JSON.stringify(result.removed));
  assert.ok(result.removed.every((entry) => entry.reason.includes('保留天数')));
  assert.equal(fs.existsSync(path.join(dir, `bot-${oldStamp}.db`)), false);
  assert.equal(fs.existsSync(path.join(dir, `bots-${freshStamp}.tar`)), true);
});

test('uploads 超过配额 80%：只备元数据，并在 last.json / 结果里写明原因', async () => {
  // 配额 1 MB， uploads 1.2 MB → 超过 80%（0.8 MB）。
  const dataDir = makeDataDir('over-quota', 1_200_000);
  const service = new MaintenanceService({ dataDir, botIds: () => ['b1'], quotaMb: () => 1 });
  const result = await service.runOnce({ force: true });

  assert.equal(result.ok, true, result.error);
  assert.equal(result.bots?.includesUploads, false);
  assert.match(result.bots?.reason ?? '', /不含上传文件/);
  const members = tarMembers(path.join(dailyDir(dataDir), `bots-${result.stamp}.tar`));
  assert.equal(
    members.some((member) => member.includes('/uploads')),
    false,
    `归档里不该有 uploads: ${members.join(',')}`,
  );
  // 元数据还在：SOUL.md 必须在。
  assert.ok(members.includes('bots/b1/SOUL.md'));
  const state = JSON.parse(fs.readFileSync(path.join(dailyDir(dataDir), 'last.json'), 'utf8'));
  assert.equal(state.includesUploads, false);
  assert.match(state.note ?? '', /不含上传文件/);
});

test('失败路径（磁盘满/校验失败）：不抛异常、记 ok:false、上一轮的好文件还在', async () => {
  const dataDir = makeDataDir('failure');
  const service = new MaintenanceService({ dataDir, botIds: () => ['b1'], quotaMb: () => 2048 });
  const good = await service.runOnce({ force: true });
  assert.equal(good.ok, true);
  const goodFiles = fs.readdirSync(dailyDir(dataDir)).filter((name) => name.endsWith('.db')).sort();

  // 下一轮的 VACUUM INTO 写不进去（相当于磁盘满 / 目录只读）。
  const service2 = new MaintenanceService({
    dataDir,
    botIds: () => ['b1'],
    quotaMb: () => 2048,
    backup: () => {
      throw new Error('SQLITE_IOERR: disk I/O error（磁盘满或只读）');
    },
  });
  const failed = await service2.runOnce({ force: true });
  assert.equal(failed.ok, false);
  assert.equal(failed.outcome, 'failed');
  assert.match(failed.error ?? '', /disk I\/O/);

  const state = JSON.parse(fs.readFileSync(path.join(dailyDir(dataDir), 'last.json'), 'utf8'));
  assert.equal(state.ok, false);
  assert.match(state.note ?? '', /备份失败/);
  // `at` 仍然是最后一次成功的时间，不是失败时间。
  assert.equal(state.at, good.at);

  const after = fs.readdirSync(dailyDir(dataDir)).filter((name) => name.endsWith('.db')).sort();
  assert.deepEqual(after, goodFiles, '失败那一轮改动了好文件的集合');
});

test('失败路径（权限）：目录不可写时失败可见，且不会留下半个备份', async () => {
  const dataDir = makeDataDir('readonly');
  const service = new MaintenanceService({ dataDir, botIds: () => ['b1'], quotaMb: () => 2048 });
  const dir = dailyDir(dataDir);
  fs.mkdirSync(dir, { recursive: true });
  fs.chmodSync(dir, 0o500);
  try {
    const result = await service.runOnce({ force: true });
    assert.equal(result.ok, false);
    assert.equal(result.outcome, 'failed');
    assert.match(result.error ?? '', /EACCES|permission|read-only|unable to open/i);
    assert.deepEqual(fs.readdirSync(dir), [], '目录不可写却写进了东西');
  } finally {
    fs.chmodSync(dir, 0o700);
  }
});

test('校验失败时（每日路径）backupDatabases 删掉这一轮的坏文件再抛（坏文件不占保留名额）', () => {
  const dataDir = makeDataDir('verify-fail');
  const dir = path.join(dataDir, 'backups', 'daily');
  // 先放一份好文件，证明失败不会连累它。
  const keepMe = path.join(dir, 'bot-2026-11-01T00-00-00-000Z.db');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(keepMe, 'not really a db, but nothing verifies this one');

  assert.throws(
    () =>
      backupDatabases({
        dataDir,
        dir,
        cleanupOnFailure: true,
        now: () => Date.parse('2026-11-02T00:00:00.000Z'),
        verify: () => ({ ok: false, error: 'injected' }),
      }),
    /备份校验失败/,
  );
  const names = fs.readdirSync(dir);
  assert.deepEqual(names, ['bot-2026-11-01T00-00-00-000Z.db'], `失败的一轮留下了文件: ${names.join(',')}`);
});

test('24 小时内成功过就跳过（skip 也是可观测的结果），上一轮还在跑也跳过', async () => {
  const dataDir = makeDataDir('skip');
  const service = new MaintenanceService({ dataDir, botIds: () => ['b1'], quotaMb: () => 2048 });
  assert.equal((await service.runOnce()).outcome, 'done');
  const second = await service.runOnce();
  assert.equal(second.outcome, 'skipped');
  assert.match(second.note ?? '', /24 小时/);

  // 同一个服务实例上并发两轮：第二轮拿到 skipped，不会写坏目录。
  const dir = makeDataDir('skip-concurrent');
  const concurrent = new MaintenanceService({ dataDir: dir, botIds: () => ['b1'], quotaMb: () => 2048 });
  const [a, b] = await Promise.all([concurrent.runOnce({ force: true }), concurrent.runOnce({ force: true })]);
  assert.deepEqual([a.outcome, b.outcome].sort(), ['done', 'skipped']);
});

test('每日任务同一轮顺带清回收站：超过保留期的删掉，新的留着', async () => {
  const dataDir = makeDataDir('trash');
  const trash = path.join(dataDir, 'trash');
  const now = Date.parse('2026-11-20T00:00:00.000Z');
  const expired = backupStamp(now - (TRASH_RETENTION_DAYS + 1) * DAY);
  const fresh = backupStamp(now - 1 * DAY);
  for (const name of [`old--${expired}`, `new--${fresh}`]) {
    fs.mkdirSync(path.join(trash, name), { recursive: true });
    fs.writeFileSync(path.join(trash, name, 'SOUL.md'), '# 被删掉的 Bot\n');
  }
  const service = new MaintenanceService({
    dataDir,
    botIds: () => ['b1'],
    quotaMb: () => 2048,
    now: () => now,
  });
  const result = await service.runOnce({ force: true });

  assert.equal(result.ok, true, result.error);
  assert.deepEqual(result.trashRemoved, [`old--${expired}`]);
  assert.equal(fs.existsSync(path.join(trash, `old--${expired}`)), false);
  assert.equal(fs.existsSync(path.join(trash, `new--${fresh}`, 'SOUL.md')), true);
  assert.equal(DAILY_KEEP_DAYS, 7);
});
