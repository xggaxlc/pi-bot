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

const { DEFAULT_DAILY_KEEP, MaintenanceService, pruneDailyDir } = await import(
  '../src/runtime/maintenance.js'
);
const { backupDatabases, backupStamp, discoverPluginDataTargets, verifyBackupFile } = await import(
  '../src/ops/upgrade-guard.js'
);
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
  // 和 botsTarArgs 同一个道理：GNU tar 把绝对路径的盘符当远程主机，所以列成员也走相对名 + cwd。
  const out = spawnSync('tar', ['-tf', path.basename(file)], { cwd: path.dirname(file), encoding: 'utf8' });
  assert.equal(out.status, 0, `tar -tf 失败: ${out.stderr}`);
  return out.stdout.split('\n').filter((line) => line.length > 0);
}

function dailyDir(dataDir: string): string {
  return path.join(dataDir, 'backups', 'daily');
}

test('跑一轮：三个库能通过 integrity_check，bots 归档里有 SOUL.md，daily-state.json 记下成功', async () => {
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

  const state = JSON.parse(fs.readFileSync(path.join(dataDir, 'backups', 'daily-state.json'), 'utf8'));
  assert.equal(state.ok, true);
  assert.equal(typeof state.at, 'number');
  assert.equal(service.lastBackup()?.ok, true);
  assert.ok(result.durationMs >= 0);
});

test('O1：plugin-data 下的插件数据库纳入每日与升级备份，文件名扁平、file.target 保持相对路径', async () => {
  const dataDir = makeDataDir('plugin-data');
  makeDb(path.join(dataDir, 'plugin-data', 'feishu', 'feishu.db'), 3);
  const service = new MaintenanceService({ dataDir, botIds: () => ['b1'], quotaMb: () => 2048 });
  const result = await service.runOnce({ force: true });

  assert.equal(result.ok, true, result.error);
  assert.equal(result.databases.length, 4, result.databases.map((file) => file.target).join(','));
  const daily = result.databases.find((file) => file.target === 'plugin-data/feishu/feishu.db');
  assert.ok(daily, '每日备份必须包含 plugin-data/feishu/feishu.db');
  assert.equal(path.dirname(daily.file), dailyDir(dataDir), '备份文件要直接落在 daily/ 下（扁平文件名）');
  assert.match(path.basename(daily.file), /^plugin-data-feishu-feishu-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.db$/);
  assert.equal(verifyBackupFile(daily.file).ok, true);
  const db = new DatabaseSync(daily.file, { readOnly: true });
  try {
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM t').get() as { n: number }).n, 3);
  } finally {
    db.close();
  }

  // 升级备份同样覆盖，且 file.target 仍是相对 dataDir 的路径（回滚靠 path.join(dataDir, target) 还原）。
  const upgrade = await backupDatabases({ dataDir, now: () => Date.parse('2026-11-11T10:20:30.123Z') });
  const upgradePluginDb = upgrade.files.find((file) => file.target === 'plugin-data/feishu/feishu.db');
  assert.ok(upgradePluginDb, '升级备份必须包含 plugin-data/feishu/feishu.db');
  assert.equal(path.dirname(upgradePluginDb.file), path.join(dataDir, 'backups'));
  assert.equal(verifyBackupFile(upgradePluginDb.file).ok, true);
});

test('O1：plugin-data 下的 .sqlite / .sqlite3 插件库也纳入备份（副本仍输出 .db，文件名扁平）', async () => {
  const dataDir = makeDataDir('plugin-data-ext');
  makeDb(path.join(dataDir, 'plugin-data', 'analytics', 'store.sqlite'), 2);
  makeDb(path.join(dataDir, 'plugin-data', 'misc', 'cache.sqlite3'), 4);
  const service = new MaintenanceService({ dataDir, botIds: () => ['b1'], quotaMb: () => 2048 });
  const result = await service.runOnce({ force: true });
  assert.equal(result.ok, true, result.error);

  for (const [target, base, rows] of [
    ['plugin-data/analytics/store.sqlite', 'plugin-data-analytics-store', 2],
    ['plugin-data/misc/cache.sqlite3', 'plugin-data-misc-cache', 4],
  ] as const) {
    const file = result.databases.find((entry) => entry.target === target);
    assert.ok(file, `每日备份必须包含 ${target}`);
    assert.equal(path.dirname(file.file), dailyDir(dataDir));
    assert.match(path.basename(file.file), new RegExp(`^${base}-\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-\\d{3}Z\\.db$`));
    assert.equal(verifyBackupFile(file.file).ok, true);
    const db = new DatabaseSync(file.file, { readOnly: true });
    try {
      assert.equal((db.prepare('SELECT COUNT(*) AS n FROM t').get() as { n: number }).n, rows);
    } finally {
      db.close();
    }
  }

  const upgrade = await backupDatabases({ dataDir, now: () => Date.parse('2026-11-11T10:20:30.123Z') });
  for (const target of ['plugin-data/analytics/store.sqlite', 'plugin-data/misc/cache.sqlite3']) {
    const file = upgrade.files.find((entry) => entry.target === target);
    assert.ok(file, `升级备份必须包含 ${target}`);
    assert.equal(path.dirname(file.file), path.join(dataDir, 'backups'));
    assert.ok(file.file.endsWith('.db'), `副本统一输出 .db: ${file.file}`);
    assert.equal(verifyBackupFile(file.file).ok, true);
  }
});

test('O1：plugin-data 下不是 SQLite 的 .db 被跳过（warn 不抛，不卡死升级/每日备份）', async () => {
  const dataDir = makeDataDir('plugin-data-nonsqlite');
  makeDb(path.join(dataDir, 'plugin-data', 'feishu', 'feishu.db'), 3);
  fs.mkdirSync(path.join(dataDir, 'plugin-data', 'notes'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'plugin-data', 'notes', 'readme.db'), 'not a sqlite database at all');
  fs.writeFileSync(path.join(dataDir, 'plugin-data', 'feishu', 'empty.db'), '');
  assert.deepEqual(discoverPluginDataTargets(dataDir), ['plugin-data/feishu/feishu.db']);

  const service = new MaintenanceService({ dataDir, botIds: () => ['b1'], quotaMb: () => 2048 });
  const result = await service.runOnce({ force: true });
  assert.equal(result.ok, true, result.error);
  assert.ok(result.databases.some((file) => file.target === 'plugin-data/feishu/feishu.db'));
  for (const skipped of ['plugin-data/notes/readme.db', 'plugin-data/feishu/empty.db']) {
    assert.equal(
      result.databases.some((file) => file.target === skipped),
      false,
      `非 SQLite 文件不该被备份: ${skipped}`,
    );
  }

  const upgrade = await backupDatabases({ dataDir, now: () => Date.parse('2026-11-11T10:20:30.123Z') });
  assert.ok(upgrade.files.some((file) => file.target === 'plugin-data/feishu/feishu.db'));
  assert.equal(
    upgrade.files.some((file) => file.target === 'plugin-data/notes/readme.db' || file.target === 'plugin-data/feishu/empty.db'),
    false,
  );
});

test('O1：每日剪枝认扁平化的 plugin-data 备份名（按套一起删，不误剪新份）', () => {
  const dir = path.join(ROOT, 'daily-plugin-prune');
  fs.mkdirSync(dir, { recursive: true });
  const now = Date.parse('2026-11-20T00:00:00.000Z');
  const oldStamp = backupStamp(now - 8 * DAY);
  const freshStamp = backupStamp(now - 1 * DAY);
  for (const stamp of [oldStamp, freshStamp]) {
    for (const base of ['plugin-data-feishu-feishu', 'bot']) {
      fs.writeFileSync(path.join(dir, `${base}-${stamp}.db`), 'x');
    }
    fs.writeFileSync(path.join(dir, `bots-${stamp}.tar`), 'x');
  }
  const result = pruneDailyDir({ dir, keep: 1 });
  assert.equal(result.keptSets, 1);
  assert.deepEqual(
    result.removed.map((entry) => entry.file).sort(),
    [`bot-${oldStamp}.db`, `bots-${oldStamp}.tar`, `plugin-data-feishu-feishu-${oldStamp}.db`].sort(),
  );
  assert.equal(fs.existsSync(path.join(dir, `plugin-data-feishu-feishu-${freshStamp}.db`)), true);
});

test('保留策略：默认按份数删最旧，删了什么、为什么都写在结果里', async () => {
  const dataDir = makeDataDir('by-count');
  const base = Date.parse('2026-11-01T03:00:00.000Z');
  assert.equal(DEFAULT_DAILY_KEEP, 3);
  // 时钟通过依赖注入推进：不需要给 `runOnce` 加一个只给测试用的参数。
  let clock = base;
  const service = new MaintenanceService({ dataDir, botIds: () => ['b1'], quotaMb: () => 2048, now: () => clock });
  let last;
  for (let day = 0; day < DEFAULT_DAILY_KEEP + 3; day += 1) {
    clock = base + day * DAY;
    last = await service.runOnce({ force: true });
  }
  const files = fs.readdirSync(dailyDir(dataDir)).filter((name) => name.endsWith('.db'));
  assert.equal(files.length, DEFAULT_DAILY_KEEP * 3, files.join(','));
  const tarFiles = fs.readdirSync(dailyDir(dataDir)).filter((name) => name.endsWith('.tar'));
  assert.equal(tarFiles.length, DEFAULT_DAILY_KEEP, tarFiles.join(','));
  assert.ok(last && last.removed.length > 0, '没有删任何东西，保留份数没生效');
  assert.ok(
    last.removed.every((entry) => entry.reason.includes('保留份数')),
    JSON.stringify(last.removed.slice(0, 3)),
  );
  // 最旧的那一天必须已经不在。
  const oldest = path.join(dailyDir(dataDir), `bot-${backupStamp(base)}.db`);
  assert.equal(fs.existsSync(oldest), false);
});

test('保留策略：只按份数、不按天数删——设置 14 份时 10 天前的备份也保留', () => {
  const dir = path.join(ROOT, 'daily-no-age-rule');
  fs.mkdirSync(dir, { recursive: true });
  const now = Date.parse('2026-11-20T00:00:00.000Z');
  const stamps: string[] = [];
  for (let i = 0; i < 10; i += 1) {
    const stamp = backupStamp(now - (10 - i) * 10 * DAY); // 10 天到 100 天前
    stamps.push(stamp);
    for (const base of ['bot', 'memory', 'runtime']) fs.writeFileSync(path.join(dir, `${base}-${stamp}.db`), 'x');
    fs.writeFileSync(path.join(dir, `bots-${stamp}.tar`), 'x');
  }
  const keepFourteen = pruneDailyDir({ dir, keep: 14 });
  assert.equal(keepFourteen.removed.length, 0, '份数没超就不该因为天数删任何备份');
  assert.equal(keepFourteen.keptSets, 10);

  const keepSeven = pruneDailyDir({ dir, keep: 7 });
  assert.equal(keepSeven.keptSets, 7);
  assert.equal(keepSeven.removed.length, 3 * 4, JSON.stringify(keepSeven.removed));
  assert.ok(keepSeven.removed.every((entry) => entry.reason.includes('保留份数')));
  for (const old of stamps.slice(0, 3)) assert.equal(fs.existsSync(path.join(dir, `bot-${old}.db`)), false);
  for (const fresh of stamps.slice(3)) assert.equal(fs.existsSync(path.join(dir, `bot-${fresh}.db`)), true);
});

test('uploads 超过配额 80%：只备元数据，并在 daily-state.json / 结果里写明原因', async () => {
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
  const state = JSON.parse(fs.readFileSync(path.join(dataDir, 'backups', 'daily-state.json'), 'utf8'));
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

  const state = JSON.parse(fs.readFileSync(path.join(dataDir, 'backups', 'daily-state.json'), 'utf8'));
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

test('校验失败时（每日路径）backupDatabases 删掉这一轮的坏文件然后再抛（坏文件不占保留名额）', async () => {
  const dataDir = makeDataDir('verify-fail');
  const dir = path.join(dataDir, 'backups', 'daily');
  // 先放一份好文件，证明失败不会连累它。
  const keepMe = path.join(dir, 'bot-2026-11-01T00-00-00-000Z.db');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(keepMe, 'not really a db, but nothing verifies this one');

  await assert.rejects(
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
  assert.equal(DEFAULT_DAILY_KEEP, 3);
});

// ---------------------------------------------------------------- G-35 tar 失败不留半成品

test('G-35：tar 中途失败 → 不留 .tar / .tar.tmp，本轮库副本收掉，旧的好备份一个也不删', async () => {
  const dataDir = makeDataDir('tar-fail');
  const dir = dailyDir(dataDir);
  const now = Date.now();
  fs.mkdirSync(dir, { recursive: true });
  // 一个旧的完整集：失败路径**不得**删旧的好备份（保留清理只在备份成功后按份数跑）。
  const oldStamp = backupStamp(now - 8 * DAY);
  for (const base of ['bot', 'memory', 'runtime']) fs.writeFileSync(path.join(dir, `${base}-${oldStamp}.db`), 'x');
  fs.writeFileSync(path.join(dir, `bots-${oldStamp}.tar`), 'x');
  // 一个被杀的进程留下的半成品（mtime 两小时前，越过 Stale 阀值）。
  const staleTmp = path.join(dir, `bots-${backupStamp(now - 2 * 60 * 60 * 1000)}.tar.tmp`);
  fs.writeFileSync(staleTmp, 'half');
  const twoHoursAgo = (now - 2 * 60 * 60 * 1000) / 1000;
  fs.utimesSync(staleTmp, twoHoursAgo, twoHoursAgo);

  const service = new MaintenanceService({
    dataDir,
    botIds: () => ['b1'],
    quotaMb: () => 2048,
    // QA 实测的那种失败：tar 写到一半就死，留下一个看起来像归档的文件。
    tar: async (args, cwd) => {
      const target = path.join(cwd, args[args.indexOf('-cf') + 1]!);
      fs.writeFileSync(target, Buffer.alloc(4096, 7));
      throw new Error('tar 退出码 2（模拟中途失败）');
    },
  });
  const result = await service.runOnce({ force: true });

  assert.equal(result.ok, false);
  assert.equal(result.outcome, 'failed');
  assert.match(result.error ?? '', /模拟中途失败/);

  const left = fs.readdirSync(dir).sort();
  assert.deepEqual(
    left.filter((name) => (name.endsWith('.tar') || name.endsWith('.tar.tmp')) && name.includes(result.stamp)),
    [],
    `留下了本轮归档半成品: ${left.join(',')}`,
  );
  assert.deepEqual(
    left.filter((name) => /^(bot|memory|runtime)-/.test(name) && name.includes(result.stamp)),
    [],
    `失败的一轮留下了本轮库副本（不完整的一套不算备份）: ${left.join(',')}`,
  );
  // 半成品按“未完成”清掉并写原因；旧的好备份一个都不删。
  assert.ok(
    result.removed.some((entry) => entry.file.endsWith('.tar.tmp')),
    `中断留下的 .tar.tmp 没被清掉: ${JSON.stringify(result.removed)}`,
  );
  assert.equal(fs.existsSync(path.join(dir, `bot-${oldStamp}.db`)), true, '失败路径删掉了旧的好库副本');
  assert.equal(fs.existsSync(path.join(dir, `bots-${oldStamp}.tar`)), true, '失败路径删掉了旧的好归档');
  // daily-state.json 里仍然记着这次失败（面板不能显示上一次的 ok:true）。
  const state = JSON.parse(fs.readFileSync(path.join(path.dirname(dir), 'daily-state.json'), 'utf8'));
  assert.equal(state.ok, false);
  assert.match(state.note ?? '', /备份失败/);
});

test('G-35：archiveBots 只在完整写完时才用最终文件名（rename 原子）', async () => {
  const dataDir = makeDataDir('tar-rename');
  const dir = dailyDir(dataDir);
  const seen: string[][] = [];
  const service = new MaintenanceService({
    dataDir,
    botIds: () => ['b1'],
    quotaMb: () => 2048,
    // 在 tar “正在写” 的那一刻看一眼目录：最终文件名必须还不存在。
    tar: async (args, cwd) => {
      seen.push(fs.readdirSync(dir).filter((name) => name.startsWith('bots-')));
      const { spawnSync } = await import('node:child_process');
      const out = spawnSync('tar', args, { cwd, encoding: 'utf8' });
      if (out.status !== 0) throw new Error(`tar 失败: ${out.stderr}`);
    },
  });
  const result = await service.runOnce({ force: true });

  assert.equal(result.ok, true, result.error);
  assert.equal(seen.length, 1);
  for (const name of seen[0]!) {
    assert.ok(name.endsWith('.tar.tmp'), `tar 写入期间就出现了最终名: ${name}`);
  }
  assert.deepEqual(
    fs.readdirSync(dir).filter((name) => name.endsWith('.tmp')),
    [],
    '完成后还留着 .tmp',
  );
  assert.ok(fs.existsSync(path.join(dir, `bots-${result.stamp}.tar`)));
});

test('G-37：uploads 没超但 bots 整体（含 home）超过配额 80%：home/uploads 都不进包，note 写明', async () => {
  const dataDir = makeDataDir('bots-over');
  const botDir = path.join(dataDir, 'bots', 'b1');
  fs.mkdirSync(path.join(botDir, 'home'), { recursive: true });
  fs.writeFileSync(path.join(botDir, 'home', 'big.bin'), Buffer.alloc(1_200_000, 3));
  fs.writeFileSync(path.join(botDir, 'bot.yaml'), 'name: b1\n');
  const service = new MaintenanceService({ dataDir, botIds: () => ['b1'], quotaMb: () => 1 });
  const result = await service.runOnce({ force: true });

  assert.equal(result.ok, true, result.error);
  assert.equal(result.bots?.includesUploads, false);
  const members = tarMembers(path.join(dailyDir(dataDir), `bots-${result.stamp}.tar`));
  assert.equal(members.some((m) => /\/(home|uploads)(\/|$)/.test(m)), false, members.join(','));
  assert.ok(members.includes('bots/b1/SOUL.md'));
  assert.ok(members.includes('bots/b1/bot.yaml'));
  const state = JSON.parse(fs.readFileSync(path.join(dataDir, 'backups', 'daily-state.json'), 'utf8'));
  assert.match(state.note ?? '', /仅备份元数据/);
});

test('G-37：uploads 50% + home 35% 合计超 80%、去掉 uploads 后没超：只排除 uploads，保留 home，文案不误报 uploads 占比', async () => {
  const dataDir = makeDataDir('mixed-over', 524_288);
  const botDir = path.join(dataDir, 'bots', 'b1');
  fs.mkdirSync(path.join(botDir, 'home'), { recursive: true });
  fs.writeFileSync(path.join(botDir, 'home', 'keep.bin'), Buffer.alloc(366_000, 3));
  fs.writeFileSync(path.join(botDir, 'bot.yaml'), 'name: b1\n');
  const service = new MaintenanceService({
    dataDir,
    botIds: () => ['b1'],
    quotaMb: () => 1,
    statfs: () => ({ bavail: 1_000_000_000, bsize: 4096 }),
  });
  const result = await service.runOnce({ force: true });

  assert.equal(result.ok, true, result.error);
  assert.equal(result.bots?.includesUploads, false);
  const members = tarMembers(path.join(dailyDir(dataDir), `bots-${result.stamp}.tar`));
  assert.equal(members.some((m) => /\/uploads(\/|$)/.test(m)), false, members.join(','));
  assert.ok(members.includes('bots/b1/home/keep.bin'), members.join(','));
  assert.ok(members.includes('bots/b1/SOUL.md'));
  assert.ok(members.includes('bots/b1/bot.yaml'));
  const state = JSON.parse(fs.readFileSync(path.join(dataDir, 'backups', 'daily-state.json'), 'utf8'));
  for (const text of [result.bots?.reason ?? '', state.note ?? '']) {
    assert.match(text, /bots 目录合计/);
    assert.doesNotMatch(text, /uploads 已占配额/);
    assert.doesNotMatch(text, /仅备份元数据/);
  }
});

test('G-37：空间门 statfs 读不到且剩余 < 2×归档体积时，仍按旧规则降级仅元数据并写明原因', async () => {
  const dataDir = makeDataDir('low-disk', 1000);
  const botDir = path.join(dataDir, 'bots', 'b1');
  fs.mkdirSync(path.join(botDir, 'home'), { recursive: true });
  // 3 GiB 稀疏文件：只占几 KB 真实块，但 lstat 体积是 3 GiB。
  const bigFile = path.join(botDir, 'home', 'big.bin');
  fs.writeFileSync(bigFile, '');
  fs.truncateSync(bigFile, 3 * 1024 * 1024 * 1024);
  let statfsCalls = 0;
  const service = new MaintenanceService({
    dataDir,
    botIds: () => ['b1'],
    quotaMb: () => 20 * 1024,
    // 第 1 次（空间门）抛错 → statfsOk:false；之后 archiveBots 的兜底余量检查读到 5 GB（< 2×3 GB）仍降级。
    statfs: () => {
      statfsCalls += 1;
      if (statfsCalls === 1) throw new Error('injected statfs EIO');
      return { bavail: 5_000_000, bsize: 1000 };
    },
  });
  const result = await service.runOnce({ force: true });

  assert.equal(result.ok, true, result.error);
  assert.match(result.bots?.reason ?? '', /磁盘剩余空间不足/);
  const members = tarMembers(path.join(dailyDir(dataDir), `bots-${result.stamp}.tar`));
  assert.equal(members.some((m) => /\/(home|uploads)(\/|$)/.test(m)), false, members.join(','));
  assert.ok(members.includes('bots/b1/SOUL.md'));
  const state = JSON.parse(fs.readFileSync(path.join(dataDir, 'backups', 'daily-state.json'), 'utf8'));
  assert.match(state.note ?? '', /磁盘剩余空间不足/);
});

test('空间门已用有效 statfs 判定够完整备份后：复制完剩余跌破归档×2 也以空间门结论为准，不再降级', async () => {
  const GB = 1024 * 1024 * 1024;
  const MB = 1024 * 1024;
  const dataDir = path.join(ROOT, 'gate-trust-statfs');
  fs.mkdirSync(path.join(dataDir, 'bots', 'b1', 'uploads'), { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'bots', 'b1', 'home'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'bots', 'b1', 'SOUL.md'), '# 灵魂\n');
  // 数据库 5 GiB（稀疏，非 SQLite 头 → estimateDatabaseBytes 回退按文件体积 5 GiB 估算）；bots 归档约 4 GiB。
  const bigDb = path.join(dataDir, 'bot.db');
  fs.writeFileSync(bigDb, '');
  fs.truncateSync(bigDb, 5 * GB);
  for (const rel of ['home/big.bin', 'uploads/a.bin']) {
    const full = path.join(dataDir, 'bots', 'b1', rel);
    fs.writeFileSync(full, '');
    fs.truncateSync(full, 2 * GB);
  }

  // 旧集 old1（2 GiB，可删候选）+ old2（最新、受保护）：门前剩 9.5 GiB，门需约 10 GiB → 删 old1 腾到约 11.5 GiB。
  const oldDir = dailyDir(dataDir);
  fs.mkdirSync(oldDir, { recursive: true });
  const old1 = backupStamp(Date.now() - 3 * DAY);
  const old2 = backupStamp(Date.now() - 2 * DAY);
  for (const [stamp, size] of [[old1, GB], [old2, MB]] as const) {
    fs.writeFileSync(path.join(oldDir, `bot-${stamp}.db`), '');
    fs.truncateSync(path.join(oldDir, `bot-${stamp}.db`), size);
    fs.writeFileSync(path.join(oldDir, `bots-${stamp}.tar`), '');
    fs.truncateSync(path.join(oldDir, `bots-${stamp}.tar`), size);
  }

  let copied = false;
  let statfsCalls = 0;
  const seenTarArgs: string[][] = [];
  const service = new MaintenanceService({
    dataDir,
    botIds: () => ['b1'],
    quotaMb: () => 1024 * 1024, // 1 TiB 配额，排除配额干扰
    dailyKeep: () => 3,
    statfs: () => {
      statfsCalls += 1;
      // 门前 9.5 GiB；数据库复制完后磁盘只剩 5 GiB（< 4 GiB 归档 × 2 = 8 GiB）。
      return { bavail: copied ? 5 * 1024 : 9.5 * 1024, bsize: MB };
    },
    backup: async (opts) => {
      fs.mkdirSync(opts.dir, { recursive: true });
      const stamp = backupStamp(opts.now ? opts.now() : Date.now());
      const file = path.join(opts.dir, `bot-${stamp}.db`);
      fs.writeFileSync(file, Buffer.alloc(4096, 1));
      copied = true;
      return { dir: opts.dir, stamp, files: [{ target: 'bot.db', file, bytes: 4096 }], removed: [], kept: 3 };
    },
    tar: async (args, cwd) => {
      seenTarArgs.push([...args]);
      fs.writeFileSync(path.join(cwd, args[args.indexOf('-cf') + 1]!), 'tar-payload');
    },
  });
  const result = await service.runOnce({ force: true });
  assert.equal(result.ok, true, result.error ?? result.note);
  assert.equal(result.outcome, 'done');
  assert.equal(fs.existsSync(path.join(oldDir, `bot-${old1}.db`)), false, '前提：空间门确实删掉 old1 腾出了空间');
  assert.equal(fs.existsSync(path.join(oldDir, `bot-${old2}.db`)), true, '每日最新一份仍受保护');
  assert.equal(seenTarArgs.length, 1);
  assert.equal(seenTarArgs[0]!.includes('-T'), false, '完整归档不传排除清单 -T（home/uploads 都在内）');
  assert.equal(result.bots?.includesUploads, true, '空间门已判够完整备份，复制后剩余变小不得再降级');
  assert.equal(result.bots?.uploadsOmittedReason, undefined);
  assert.equal(result.bots?.reason, undefined);
  assert.equal(statfsCalls, 1, '空间门 statfsOk=true 后 archiveBots 不再重复读 statfs 做 ×2 检查');
});

test('measureBots 是异步遍历：结果与同步口径一致（symlink 只计自身、uploads 只在 Bot 顶层算），遍历期间事件循环不被卡住', async () => {
  const dataDir = makeDataDir('measure-async', 1000);
  const botDir = path.join(dataDir, 'bots', 'b1');
  fs.mkdirSync(path.join(botDir, 'home', 'deep'), { recursive: true });
  fs.mkdirSync(path.join(botDir, 'memory', 'uploads'), { recursive: true });
  fs.writeFileSync(path.join(botDir, 'memory', 'uploads', 'note.md'), Buffer.alloc(300, 1));
  let expectedOther = 300 + fs.statSync(path.join(botDir, 'SOUL.md')).size;
  for (let index = 0; index < 400; index += 1) {
    fs.writeFileSync(path.join(botDir, 'home', 'deep', `f${index}.txt`), Buffer.alloc(10, 2));
    expectedOther += 10;
  }
  fs.symlinkSync('/nonexistent-target-for-measure', path.join(botDir, 'home', 'dangling'));
  expectedOther += fs.lstatSync(path.join(botDir, 'home', 'dangling')).size;

  const service = new MaintenanceService({ dataDir, botIds: () => ['b1'], quotaMb: () => 2048 });
  let ticks = 0;
  const timer = setInterval(() => {
    ticks += 1;
  }, 0);
  let immediates = 0;
  let stop = false;
  const spin = (): void => {
    if (stop) return;
    immediates += 1;
    setImmediate(spin);
  };
  setImmediate(spin);
  const pending = service.measureBots();
  assert.ok(pending instanceof Promise, 'measureBots 必须返回 Promise');
  const sizes = await pending;
  clearInterval(timer);
  stop = true;

  assert.equal(sizes.withoutUploads, expectedOther);
  assert.equal(sizes.total, expectedOther + 1000);
  // 同步遍历时这里是 0：整个遍历都在一个宏任务里跑完。
  assert.ok(immediates > 1, `遍历期间事件循环应当能转起来（immediates=${immediates}, ticks=${ticks}）`);
});

test('G-38：daily 目录只读时失败仍写进 daily-state.json（不残留 ok:true）', async (t) => {
  const dataDir = makeDataDir('ro-daily');
  const service = new MaintenanceService({ dataDir, botIds: () => ['b1'], quotaMb: () => 2048 });
  assert.equal((await service.runOnce({ force: true })).ok, true);
  const stateFile = path.join(dataDir, 'backups', 'daily-state.json');
  assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8')).ok, true);

  const daily = dailyDir(dataDir);
  fs.chmodSync(daily, 0o500);
  t.after(() => fs.chmodSync(daily, 0o700));
  if (process.getuid?.() === 0) return t.skip('root 不受目录权限限制');
  const failed = await new MaintenanceService({ dataDir, botIds: () => ['b1'], quotaMb: () => 2048 }).runOnce({
    force: true,
  });
  assert.equal(failed.ok, false);
  assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8')).ok, false);
  assert.equal(new MaintenanceService({ dataDir }).lastBackup()?.ok, false);
});

/** 嵌套在技能 / 记忆里、恰好叫 home / uploads 的目录（D229）：只有 Bot 顶层那两个才可能被排除。 */
function addNestedLookalikes(botDir: string): void {
  fs.mkdirSync(path.join(botDir, 'skills', 'foo', 'home'), { recursive: true });
  fs.writeFileSync(path.join(botDir, 'skills', 'foo', 'home', 'SKILL.md'), '# nested home\n');
  fs.mkdirSync(path.join(botDir, 'skills', 'foo', 'uploads'), { recursive: true });
  fs.writeFileSync(path.join(botDir, 'skills', 'foo', 'uploads', 'note.md'), 'nested uploads\n');
  fs.mkdirSync(path.join(botDir, 'memory', 'uploads'), { recursive: true });
  fs.writeFileSync(path.join(botDir, 'memory', 'uploads', 'm.md'), 'memory uploads\n');
  fs.mkdirSync(path.join(botDir, 'skills', 'empty'), { recursive: true });
  fs.symlinkSync('foo', path.join(botDir, 'skills', 'link'));
  // `tar -t` 可能把这类名字转义输出（C locale 下中文变八进制、反斜杠成双）：自检不能因此误报缺失。
  fs.mkdirSync(path.join(botDir, 'skills', '技能', 'home'), { recursive: true });
  fs.writeFileSync(path.join(botDir, 'skills', '技能', 'home', 'a.md'), 'zh\n');
  fs.writeFileSync(path.join(botDir, 'skills', 'back\\slash.md'), 'bs\n');
}

test('D229：仅元数据时只排除 Bot 顶层的 home/uploads，技能和记忆里同名的子目录照样进包', async () => {
  const dataDir = makeDataDir('nested-meta', 1000);
  const botDir = path.join(dataDir, 'bots', 'b1');
  fs.mkdirSync(path.join(botDir, 'home'), { recursive: true });
  fs.writeFileSync(path.join(botDir, 'home', 'big.bin'), Buffer.alloc(1_200_000, 3));
  addNestedLookalikes(botDir);
  // 第二个 Bot 只有 SOUL.md，第三个是空目录：都要还在。
  fs.mkdirSync(path.join(dataDir, 'bots', 'b2', 'home'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'bots', 'b2', 'SOUL.md'), '# b2\n');
  fs.mkdirSync(path.join(dataDir, 'bots', 'b3'), { recursive: true });
  const service = new MaintenanceService({ dataDir, botIds: () => ['b1', 'b2', 'b3'], quotaMb: () => 1 });
  const result = await service.runOnce({ force: true });

  assert.equal(result.ok, true, result.error);
  assert.match(result.bots?.reason ?? '', /仅备份元数据/);
  const members = tarMembers(path.join(dailyDir(dataDir), `bots-${result.stamp}.tar`));
  const all = members.join(',');
  assert.equal(members.some((m) => /^bots\/[^/]+\/(home|uploads)(\/|$)/.test(m)), false, all);
  for (const want of [
    'bots/b1/SOUL.md',
    'bots/b1/skills/foo/home/SKILL.md',
    'bots/b1/skills/foo/uploads/note.md',
    'bots/b1/memory/uploads/m.md',
    'bots/b1/skills/link',
    'bots/b2/SOUL.md',
  ]) {
    assert.ok(members.includes(want), `缺 ${want}: ${all}`);
  }
  assert.ok(members.some((m) => m.replace(/\/$/, '') === 'bots/b1/skills/empty'), all);
  assert.ok(members.some((m) => m.replace(/\/$/, '') === 'bots/b3'), all);
});

test('D229：只排除 uploads 时，顶层 home 和 memory/uploads 都保留', async () => {
  const dataDir = makeDataDir('nested-uploads', 524_288);
  const botDir = path.join(dataDir, 'bots', 'b1');
  fs.mkdirSync(path.join(botDir, 'home'), { recursive: true });
  fs.writeFileSync(path.join(botDir, 'home', 'keep.bin'), Buffer.alloc(366_000, 3));
  addNestedLookalikes(botDir);
  const service = new MaintenanceService({
    dataDir,
    botIds: () => ['b1'],
    quotaMb: () => 1,
    statfs: () => ({ bavail: 1_000_000_000, bsize: 4096 }),
  });
  const result = await service.runOnce({ force: true });

  assert.equal(result.ok, true, result.error);
  assert.equal(result.bots?.includesUploads, false);
  assert.doesNotMatch(result.bots?.reason ?? '', /仅备份元数据/);
  const members = tarMembers(path.join(dailyDir(dataDir), `bots-${result.stamp}.tar`));
  const all = members.join(',');
  assert.equal(members.some((m) => /^bots\/b1\/uploads(\/|$)/.test(m)), false, all);
  for (const want of ['bots/b1/home/keep.bin', 'bots/b1/memory/uploads/m.md', 'bots/b1/skills/foo/uploads/note.md']) {
    assert.ok(members.includes(want), `缺 ${want}: ${all}`);
  }
});

test('D229：归档自检能发现嵌套内容缺失（旧的不锚定 --exclude 写法会被判失败，不再报 ok）', async () => {
  const dataDir = makeDataDir('nested-selfcheck', 1000);
  const botDir = path.join(dataDir, 'bots', 'b1');
  fs.mkdirSync(path.join(botDir, 'home'), { recursive: true });
  fs.writeFileSync(path.join(botDir, 'home', 'big.bin'), Buffer.alloc(1_200_000, 3));
  addNestedLookalikes(botDir);
  const service = new MaintenanceService({
    dataDir,
    botIds: () => ['b1'],
    quotaMb: () => 1,
    // 复现修之前的命令行：GNU tar 下 `bots/*/home` 不锚定、`*` 跨 `/`，连 skills/foo/home 一起丢。
    tar: async (args, cwd) => {
      const target = args[args.indexOf('-cf') + 1]!;
      const out = spawnSync(
        'tar',
        ['-cf', target, '--exclude=bots/*/uploads', '--exclude=bots/*/home', '-C', dataDir, 'bots'],
        { cwd, encoding: 'utf8' },
      );
      if (out.status !== 0) throw new Error(`tar 失败: ${out.stderr}`);
    },
  });
  const result = await service.runOnce({ force: true });

  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /缺少本该在里面的内容/);
  assert.deepEqual(
    fs.readdirSync(dailyDir(dataDir)).filter((name) => name.startsWith('bots-')),
    [],
    '自检失败后还留着归档',
  );
});

test('D229：升级后先读旧的 daily/last.json，写出 daily-state.json 后删掉旧文件', async () => {
  const dataDir = makeDataDir('legacy-state');
  const legacy = path.join(dailyDir(dataDir), 'last.json');
  fs.mkdirSync(path.dirname(legacy), { recursive: true });
  const at = Date.now() - 60 * 60 * 1000;
  fs.writeFileSync(legacy, JSON.stringify({ at, ok: true, attemptAt: at, includesUploads: true }));

  const service = new MaintenanceService({ dataDir, botIds: () => ['b1'], quotaMb: () => 2048 });
  assert.equal(service.lastBackup()?.at, at, '升级后第一眼就该看到旧记录，而不是「没有备份」');
  assert.equal(service.lastBackup()?.ok, true);

  const result = await service.runOnce({ force: true });
  assert.equal(result.ok, true, result.error);
  assert.equal(fs.existsSync(legacy), false, '旧的 last.json 没删');
  const state = JSON.parse(fs.readFileSync(path.join(dataDir, 'backups', 'daily-state.json'), 'utf8'));
  assert.equal(state.ok, true);
  assert.ok(state.at > at);
});

test('10GB 默认配额下，uploads 低于 80% 但超过每日归档绝对上限时也跳过归档', async () => {
  const dataDir = makeDataDir('uploads-abs-cap', 10_000_000);
  const uploadsDir = path.join(dataDir, 'bots', 'b1', 'uploads');
  fs.mkdirSync(uploadsDir, { recursive: true });
  // 2 MB upload against 10 GB quota (0.02% << 80%), but exceeding injected 1 MB daily archive cap.
  fs.writeFileSync(path.join(uploadsDir, 'big-attachment.bin'), Buffer.alloc(2 * 1024 * 1024, 5));

  const service = new MaintenanceService({
    dataDir,
    botIds: () => ['b1'],
    quotaMb: () => 10240,
    uploadsArchiveMaxBytes: 1024 * 1024,
    statfs: () => ({ bavail: 1_000_000_000, bsize: 4096 }),
  });
  const result = await service.runOnce({ force: true });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.bots?.includesUploads, false);
  assert.equal(result.bots?.uploadsOmittedReason, 'archive_cap');
  assert.match(result.bots?.reason ?? '', /归档上限/);
  assert.match(result.bots?.reason ?? '', /没有其他备份/);

  const state = JSON.parse(fs.readFileSync(path.join(dataDir, 'backups', 'daily-state.json'), 'utf8'));
  assert.equal(state.includesUploads, false);
  assert.equal(state.uploadsOmittedReason, 'archive_cap');

  const members = tarMembers(path.join(dailyDir(dataDir), `bots-${result.stamp}.tar`));
  assert.equal(members.some((m) => /^bots\/b1\/uploads(\/|$)/.test(m)), false);
  assert.ok(members.includes('bots/b1/SOUL.md'));
});

test('G-35：正常备份成功路径也要保留 sweepArchiveTemps 清理记录，不被 pruneDailyDir 覆盖', async () => {
  const dataDir = makeDataDir('sweep-keep-removed');
  const dir = dailyDir(dataDir);
  fs.mkdirSync(dir, { recursive: true });
  const now = Date.now();
  const staleTmp = path.join(dir, `bots-${backupStamp(now - 2 * 60 * 60 * 1000)}.tar.tmp`);
  fs.writeFileSync(staleTmp, 'half-tar');
  const twoHoursAgo = (now - 2 * 60 * 60 * 1000) / 1000;
  fs.utimesSync(staleTmp, twoHoursAgo, twoHoursAgo);
  const oldStamp = backupStamp(now - 2 * DAY);
  const expiredDb = path.join(dir, `bot-${oldStamp}.db`);
  fs.writeFileSync(expiredDb, 'old-db');
  fs.writeFileSync(path.join(dir, `bots-${oldStamp}.tar`), 'old-tar');

  const service = new MaintenanceService({ dataDir, botIds: () => ['b1'], quotaMb: () => 2048, dailyKeep: () => 1, now: () => now });
  const result = await service.runOnce({ force: true });
  assert.equal(result.ok, true, result.error);
  assert.equal(fs.existsSync(staleTmp), false);
  assert.equal(fs.existsSync(expiredDb), false);
  assert.ok(
    result.removed.some((entry) => entry.file.endsWith('.tar.tmp')),
    `成功路径 result.removed 丢掉了 .tar.tmp 清理记录：${JSON.stringify(result.removed)}`,
  );
  assert.ok(
    result.removed.some((entry) => entry.file === path.basename(expiredDb)),
    `成功路径 result.removed 应当同时保留过期清理记录：${JSON.stringify(result.removed)}`,
  );
});
