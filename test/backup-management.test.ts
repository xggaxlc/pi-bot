import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { after } from 'node:test';
import { Hono } from 'hono';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-backup-mgmt-'));
process.env.PI_BOT_DATA = ROOT;
process.env.PI_BOT_TEST = '1';
process.env.PI_BOT_NO_SERVE = '1';

const {
  DEFAULT_DAILY_BACKUP_KEEP,
  DEFAULT_UPGRADE_BACKUP_KEEP,
  BACKUP_DAILY_KEEP_SPEC,
  BACKUP_UPGRADE_KEEP_SPEC,
} = await import('../src/contracts/backup.js');
const { coerceIntSettingValue } = await import('../src/contracts/settings.js');
const { prepareUpgradeBackupGate } = await import('../src/ops/backup/gate.js');
const { getSpec, readBackupRetentionCounts, writeGlobalSettings, resolveSettings, invalidateSettingsCache } = await import(
  '../src/domain/settings.js'
);
const { writeYaml } = await import('../src/util/files.js');
const {
  ONE_GB_BYTES,
  estimateDatabaseBytes,
  prepareDailyBackupSpace,
  prepareUpgradeBackupSpace,
  cleanupUpgradeStampFiles,
  safetyMarginBytes,
  formatSpaceBytes,
} = await import('../src/runtime/backup-space.js');
const { activeImportBackupCount, runWithImportBackupActivity } = await import('../src/runtime/backup-activity.js');
const { MaintenanceService } = await import('../src/runtime/maintenance/index.js');
const { runTar } = await import('../src/runtime/maintenance/tar.js');
const { registerBackups } = await import('../src/routes/backups.js');
const { registerSettings } = await import('../src/routes/settings.js');
const { backupDatabases } = await import('../src/ops/backup/index.js');
const { PATHS } = await import('../src/config.js');

after(() => fs.rmSync(ROOT, { recursive: true, force: true }));

const MB = 1024 * 1024;
const GB = ONE_GB_BYTES;
const BASE_MS = Date.parse('2026-11-01T00:00:00.000Z');

function makeDir(name: string): string {
  const dir = path.join(ROOT, `${name}-${Math.random().toString(36).slice(2, 8)}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function stampAt(ms: number): string {
  return new Date(ms).toISOString().replace(/[:.]/g, '-');
}

/** Write a file of exact apparent `size` bytes (sparse for large sizes: does not fill the real disk). */
function writeSizedFile(file: string, size: number): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (size <= 4096) {
    fs.writeFileSync(file, Buffer.alloc(size, 7));
  } else {
    fs.writeFileSync(file, '');
    fs.truncateSync(file, size);
  }
}

function makeDb(file: string, rows = 10): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  try {
    db.exec('CREATE TABLE IF NOT EXISTS t (id INTEGER PRIMARY KEY, note TEXT)');
    for (let i = 0; i < rows; i += 1) db.prepare('INSERT INTO t (note) VALUES (?)').run(`n-${i}`);
  } finally {
    db.close();
  }
}

function seedDailySet(dataDir: string, stamp: string, dbBytes = 2048, tarBytes = dbBytes): void {
  const dir = path.join(dataDir, 'backups', 'daily');
  writeSizedFile(path.join(dir, `bot-${stamp}.db`), dbBytes);
  writeSizedFile(path.join(dir, `bots-${stamp}.tar`), tarBytes);
}

function seedUpgradeSet(dataDir: string, stamp: string, botBytes = 2048, runtimeBytes = botBytes): void {
  const dir = path.join(dataDir, 'backups');
  writeSizedFile(path.join(dir, `bot-${stamp}.db`), botBytes);
  writeSizedFile(path.join(dir, `runtime-${stamp}.db`), runtimeBytes);
}

function snapshotTree(root: string): Record<string, number> {
  const out: Record<string, number> = {};
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(root, full);
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink()) out[`L:${rel}`] = st.size;
      else if (st.isDirectory()) {
        out[`D:${rel}`] = 0;
        walk(full);
      } else out[rel] = st.size;
    }
  };
  walk(root);
  return out;
}

function makeBackupsApp(
  dataDir: string,
  extra: Parameters<typeof registerBackups>[1] = {},
) {
  const app = new Hono();
  registerBackups(app, { dataDir, ...extra });
  const del = (payload: unknown) =>
    app.request('/api/system/backups', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  return { app, del };
}

// ------------------------------------------------------------------ 1. 设置项默认值与非法值

test('保留份数设置：默认 3 / 1，只凭 dataDir 读取，非法值回落默认并告警', () => {
  const dailySpec = getSpec('backup.dailyKeep');
  const upgradeSpec = getSpec('backup.upgradeKeep');
  assert.ok(dailySpec && upgradeSpec, '两个备份份数必须注册进 SETTINGS');
  assert.equal(dailySpec!.default, DEFAULT_DAILY_BACKUP_KEEP);
  assert.equal(DEFAULT_DAILY_BACKUP_KEEP, 3);
  assert.equal(upgradeSpec!.default, DEFAULT_UPGRADE_BACKUP_KEEP);
  assert.equal(DEFAULT_UPGRADE_BACKUP_KEEP, 1);
  for (const spec of [dailySpec!, upgradeSpec!]) {
    assert.equal(spec.type, 'int');
    assert.equal(spec.min, 1);
    assert.equal(spec.overridable, false);
    assert.equal(spec.group, 'data');
    assert.equal(spec.outOfRange, 'reject');
    assert.equal(spec.integerOnly, true);
  }

  // 空目录：没有 settings.yaml，回落默认，不告警。注意 dataDir ≠ PATHS.data，证明只凭 dataDir 工作。
  const emptyDir = makeDir('empty-settings');
  assert.notEqual(path.resolve(emptyDir), path.resolve(PATHS.data));
  assert.deepEqual(readBackupRetentionCounts(emptyDir), { dailyKeep: 3, upgradeKeep: 1, warnings: [] });

  // 合法值（平铺键与嵌套键都沿用现有 settings 读取规则）。
  writeYaml(path.join(emptyDir, 'settings.yaml'), { keys: { 'backup.dailyKeep': 14, 'backup.upgradeKeep': 5 } });
  assert.deepEqual(readBackupRetentionCounts(emptyDir), { dailyKeep: 14, upgradeKeep: 5, warnings: [] });
  writeYaml(path.join(emptyDir, 'settings.yaml'), { keys: { backup: { dailyKeep: 8 } } });
  assert.deepEqual(readBackupRetentionCounts(emptyDir), { dailyKeep: 8, upgradeKeep: 1, warnings: [] });

  // 各种非法值：0、负数、小数、非数字字符串、布尔、对象。
  const invalidPairs: Array<[unknown, unknown]> = [
    [0, -2],
    [2.5, 1.2],
    ['abc', 'lots'],
    [true, false],
    [{}, []],
    ['0', '-1'],
  ];
  for (const [d, u] of invalidPairs) {
    writeYaml(path.join(emptyDir, 'settings.yaml'), { keys: { 'backup.dailyKeep': d, 'backup.upgradeKeep': u } });
    const got = readBackupRetentionCounts(emptyDir);
    assert.equal(got.dailyKeep, 3, `daily 非法值 ${JSON.stringify(d)} 应回落 3`);
    assert.equal(got.upgradeKeep, 1, `upgrade 非法值 ${JSON.stringify(u)} 应回落 1`);
    assert.equal(got.warnings.length, 2, '两个非法值都应产生告警');
  }
});

test('升级空间门保留份数：与 SETTINGS spec 同一规则，且恢复 backup.dailyKeep 非法值的升级日志告警', async () => {
  // SETTINGS 注册项与共享 spec 是同一个对象，杜绝 default/min/integerOnly 规则漂移。
  assert.equal(getSpec('backup.dailyKeep'), BACKUP_DAILY_KEEP_SPEC);
  assert.equal(getSpec('backup.upgradeKeep'), BACKUP_UPGRADE_KEEP_SPEC);

  const dir = makeDir('gate-retention-shared');
  const filePath = path.join(dir, 'settings.yaml');
  const plentifulSpace = () => ({ bavail: 10_000, bsize: GB });
  const gateWarnings = (logLines: string[]) =>
    logLines.filter((line) => line.includes('保留份数设置告警'));

  // 专项钉住本次回归：dailyKeep 非法、upgradeKeep 合法时，升级日志必须带 dailyKeep 告警，keep 仍取 upgradeKeep。
  writeYaml(filePath, { keys: { 'backup.dailyKeep': 0, 'backup.upgradeKeep': 2 } });
  const dailyBad = await prepareUpgradeBackupGate({ dataDir: dir, targets: ['bot.db'], statfs: plentifulSpace });
  assert.equal(dailyBad.ok, true);
  assert.equal(dailyBad.keep, 2);
  assert.deepEqual(gateWarnings(dailyBad.logLines), [
    '[backup] 保留份数设置告警：设置项 backup.dailyKeep 的值 0 不合法（需为 ≥ 1 的整数），已回落默认值 3',
  ]);
  assert.deepEqual(readBackupRetentionCounts(dir), {
    dailyKeep: 3,
    upgradeKeep: 2,
    warnings: ['设置项 backup.dailyKeep 的值 0 不合法（需为 ≥ 1 的整数），已回落默认值 3'],
  });

  // 全矩阵对照 SETTINGS spec 驱动的 coerceIntSettingValue：合法、越界、非整数、字符串数字、类型错误、缺省。
  const samples: unknown[] = [1, 4, '5', ' 7 ', 0, -2, 1.5, '0', 'abc', '', true, false, {}, [], null, undefined];
  const expectedFromSpec = (spec: typeof BACKUP_UPGRADE_KEEP_SPEC, raw: unknown) => {
    if (raw === undefined || raw === null) return { value: Number(spec.default), warning: null as string | null };
    try {
      return { value: coerceIntSettingValue(spec, raw), warning: null as string | null };
    } catch {
      return {
        value: Number(spec.default),
        warning: `设置项 ${spec.key} 的值 ${JSON.stringify(raw)} 不合法（需为 ≥ ${spec.min} 的整数），已回落默认值 ${Number(spec.default)}`,
      };
    }
  };

  for (const d of samples) {
    for (const u of [3, 0, '2', 2.3]) {
      writeYaml(filePath, { keys: { 'backup.dailyKeep': d, 'backup.upgradeKeep': u } });
      const expD = expectedFromSpec(getSpec('backup.dailyKeep')!, d);
      const expU = expectedFromSpec(getSpec('backup.upgradeKeep')!, u);

      const counts = readBackupRetentionCounts(dir);
      assert.equal(counts.dailyKeep, expD.value, `dailyKeep 与 spec 不一致：raw=${JSON.stringify(d)}`);
      assert.equal(counts.upgradeKeep, expU.value, `upgradeKeep 与 spec 不一致：raw=${JSON.stringify(u)}`);
      assert.deepEqual(
        counts.warnings,
        [expD.warning, expU.warning].filter((w): w is string => w !== null),
      );

      const gate = await prepareUpgradeBackupGate({ dataDir: dir, targets: ['bot.db'], statfs: plentifulSpace });
      assert.equal(gate.ok, true);
      assert.equal(gate.keep, expU.value);
      const expectedLogWarnings = [expD.warning, expU.warning]
        .filter((w): w is string => w !== null)
        .map((w) => `[backup] 保留份数设置告警：${w}`);
      assert.deepEqual(gateWarnings(gate.logLines), expectedLogWarnings);
    }
  }

  // 嵌套 YAML 键与损坏 YAML 文件同样与 readBackupRetentionCounts 行为一致。
  writeYaml(filePath, { keys: { backup: { dailyKeep: -1, upgradeKeep: 6 } } });
  const nestedGate = await prepareUpgradeBackupGate({ dataDir: dir, targets: ['bot.db'], statfs: plentifulSpace });
  assert.equal(nestedGate.keep, 6);
  assert.equal(gateWarnings(nestedGate.logLines).length, 1);
  assert.match(gateWarnings(nestedGate.logLines)[0], /backup\.dailyKeep/);

  fs.writeFileSync(filePath, 'keys: [\nnot: valid: yaml\n', 'utf8');
  const brokenGate = await prepareUpgradeBackupGate({ dataDir: dir, targets: ['bot.db'], statfs: plentifulSpace });
  assert.equal(brokenGate.ok, true);
  assert.equal(brokenGate.keep, DEFAULT_UPGRADE_BACKUP_KEEP);
  assert.deepEqual(gateWarnings(brokenGate.logLines), []);

  // 显式 keepBackups 参数优先，不读 settings 也不产生设置告警（旧行为保持不变）。
  writeYaml(filePath, { keys: { 'backup.dailyKeep': 0 } });
  const explicitGate = await prepareUpgradeBackupGate({
    dataDir: dir,
    targets: ['bot.db'],
    keepBackups: 4,
    statfs: plentifulSpace,
  });
  assert.equal(explicitGate.ok, true);
  assert.equal(explicitGate.keep, 4);
  assert.deepEqual(gateWarnings(explicitGate.logLines), []);
});

test('PUT /api/settings：两个保留份数合法值落盘，非法值返回 400 且不改文件', async () => {
  const settingsFile = PATHS.settings;
  fs.rmSync(settingsFile, { force: true });
  invalidateSettingsCache();
  try {
    const app = new Hono();
    const fakePlatform = {
      saveGlobalSettings: (values: Record<string, unknown>) => writeGlobalSettings(values),
      store: { listBots: () => [] },
      uploadsUsage: () => ({ totalFiles: 0, totalBytes: 0 }),
    };
    registerSettings(app, fakePlatform as never);
    const put = (values: Record<string, unknown>) =>
      app.request('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ values }),
      });

    const okRes = await put({ 'backup.dailyKeep': 14, 'backup.upgradeKeep': 4 });
    assert.equal(okRes.status, 200);
    assert.equal(resolveSettings().values['backup.dailyKeep'], 14);
    assert.equal(resolveSettings().values['backup.upgradeKeep'], 4);
    assert.deepEqual(readBackupRetentionCounts(ROOT), { dailyKeep: 14, upgradeKeep: 4, warnings: [] });

    const savedText = fs.readFileSync(settingsFile, 'utf8');
    for (const bad of [
      { 'backup.dailyKeep': 0 },
      { 'backup.dailyKeep': -1 },
      { 'backup.dailyKeep': 1.5 },
      { 'backup.dailyKeep': 'abc' },
      { 'backup.upgradeKeep': 0 },
      { 'backup.upgradeKeep': 2.3 },
    ]) {
      const res = await put(bad);
      assert.equal(res.status, 400, `${JSON.stringify(bad)} 应该 400`);
      assert.equal(fs.readFileSync(settingsFile, 'utf8'), savedText, '非法写入不得改动 settings.yaml');
    }
  } finally {
    fs.rmSync(settingsFile, { force: true });
    invalidateSettingsCache();
  }
});

// ------------------------------------------------------------------ 2. 空间估算与空间保护

test('数据库估算按 (page_count - freelist_count) * page_size（排除空闲页），余量取 max(1GB, 10%)', () => {
  const dir = makeDir('db-estimate');
  const file = path.join(dir, 'bot.db');
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA page_size = 4096');
    db.exec('CREATE TABLE big (id INTEGER PRIMARY KEY, payload BLOB)');
    const blob = Buffer.alloc(16 * 1024, 1);
    for (let i = 0; i < 80; i += 1) db.prepare('INSERT INTO big (payload) VALUES (?)').run(blob);
    db.exec('DELETE FROM big WHERE id <= 60'); // 产生大量 freelist 页
    const pc = Number((db.prepare('PRAGMA page_count').get() as { page_count: number }).page_count);
    const fc = Number((db.prepare('PRAGMA freelist_count').get() as { freelist_count: number }).freelist_count);
    const ps = Number((db.prepare('PRAGMA page_size').get() as { page_size: number }).page_size);
    assert.ok(fc > 0, `测试库应当有空闲页，freelist_count=${fc}`);
    const expected = (pc - fc) * ps;
    assert.equal(estimateDatabaseBytes(file), expected);
    assert.ok(expected < fs.statSync(file).size, '估算值应小于含空闲页的物理文件大小');
  } finally {
    db.close();
  }

  assert.equal(safetyMarginBytes(0), GB);
  assert.equal(safetyMarginBytes(GB), GB);
  assert.equal(safetyMarginBytes(30 * GB), 3 * GB);
});

test('空间不够时从最旧完整备份删：各类型至少留最近一份，写原因，不动导入前/未知/不完整项', async () => {
  const dataDir = makeDir('space-cleanup-order');
  fs.mkdirSync(path.join(dataDir, 'bots'), { recursive: true }); // 有 bots/ 目录时仅 .db 无归档算不完整
  // 时间顺序：d0 < u0 < d1 < u1 < d2 < u2 < d3
  const d0 = stampAt(BASE_MS);
  const u0 = stampAt(BASE_MS + 1 * 3600_000);
  const d1 = stampAt(BASE_MS + 2 * 3600_000);
  const u1 = stampAt(BASE_MS + 3 * 3600_000);
  const d2 = stampAt(BASE_MS + 4 * 3600_000);
  const u2 = stampAt(BASE_MS + 5 * 3600_000);
  const d3 = stampAt(BASE_MS + 6 * 3600_000);
  // 每份大小 = 400 MiB（daily: 200+200，upgrade: 200+200）。
  for (const s of [d0, d1, d2, d3]) seedDailySet(dataDir, s, 200 * MB, 200 * MB);
  for (const s of [u0, u1, u2]) seedUpgradeSet(dataDir, s, 200 * MB, 200 * MB);

  // 不完整的孤儿库文件（无 tar）、导入前备份、用户自己的未知文件。
  const orphanStamp = stampAt(BASE_MS - 5 * 3600_000);
  writeSizedFile(path.join(dataDir, 'backups', 'daily', `bot-${orphanStamp}.db`), 600 * MB);
  const importStamp = stampAt(BASE_MS - 4 * 3600_000);
  const importDir = path.join(dataDir, 'backups', `import-${importStamp}`);
  writeSizedFile(path.join(importDir, 'manifest.json'), 100);
  fs.writeFileSync(path.join(dataDir, 'backups', 'my-notes.txt'), 'keep me');

  // 可用 200 MiB，需要 1 GiB（1024 MiB）→ 无已校验标记时 u0/u1/u2 来历不明不自动删；只按最旧顺序删每日备份 d0 → d1 → d2（共 1200 MiB），达 1400 MiB 后停手。
  const decision = await prepareDailyBackupSpace({
    dataDir,
    targets: [],
    bots: { fullBytes: 0, metadataBytes: 0 },
    statfs: () => ({ bavail: 200, bsize: MB }),
  });

  assert.equal(decision.action, 'proceed');
  assert.equal(decision.mode, 'full');
  assert.deepEqual(
    decision.removedSets.map((s) => `${s.type}:${s.timestamp}`),
    [`daily:${d0}`, `daily:${d1}`, `daily:${d2}`],
    '无已校验标记时不自动删来历不明的升级备份，按最旧顺序删每日备份 d0 → d1 → d2，够了就停',
  );
  assert.ok(decision.removedFiles.length >= 6);
  assert.ok(decision.removedFiles.every((f) => f.reason.includes('腾出磁盘空间') && !f.file.startsWith('/')));

  const dailyDir = path.join(dataDir, 'backups', 'daily');
  const backRoot = path.join(dataDir, 'backups');
  for (const gone of [d0, d1, d2]) {
    assert.equal(fs.existsSync(path.join(dailyDir, `bot-${gone}.db`)), false, `daily ${gone} 应被删`);
    assert.equal(fs.existsSync(path.join(dailyDir, `bots-${gone}.tar`)), false, `daily tar ${gone} 应被删`);
  }

  // 每日最新一份、以及无标记来历不明的升级备份全部保留。
  assert.equal(fs.existsSync(path.join(dailyDir, `bot-${d3}.db`)), true, `daily ${d3} 不该被删`);
  for (const keep of [u0, u1, u2]) assert.equal(fs.existsSync(path.join(backRoot, `bot-${keep}.db`)), true, `upgrade ${keep} 不该被删`);
  // 不删孤儿半成品、导入前备份和未知文件。
  assert.equal(fs.existsSync(path.join(dailyDir, `bot-${orphanStamp}.db`)), true);
  assert.equal(fs.existsSync(importDir), true);
  assert.equal(fs.existsSync(path.join(backRoot, 'my-notes.txt')), true);
});

test('全删也不够时：一份都不删，每日跳过并写状态（需要多少、剩多少），升级中止且不动代码前空间', async () => {
  const dataDir = makeDir('space-skip-all');
  for (const offset of [0, 1, 2]) seedDailySet(dataDir, stampAt(BASE_MS + offset * 3600_000));
  for (const offset of [0, 1, 2]) seedUpgradeSet(dataDir, stampAt(BASE_MS + offset * 3600_000));
  writeSizedFile(path.join(dataDir, 'backups', 'import-x'), 10); // 不认识的文件也不动
  const before = snapshotTree(path.join(dataDir, 'backups'));

  const tinyStatfs = () => ({ bavail: 1024, bsize: 1024 }); // 1 MiB 剩余
  const dailyDecision = await prepareDailyBackupSpace({
    dataDir,
    targets: [],
    bots: { fullBytes: 0, metadataBytes: 0 },
    statfs: tinyStatfs,
  });
  assert.equal(dailyDecision.action, 'skip');
  assert.equal(dailyDecision.removedSets.length, 0);
  assert.equal(dailyDecision.removedFiles.length, 0);
  assert.ok(dailyDecision.requiredBytes >= GB, '需要多少要包含 ≥1GB 的安全余量');
  assert.equal(dailyDecision.freeBytes, MB);
  assert.match(dailyDecision.reason ?? '', /磁盘空间不足/);

  const upgradeDecision = await prepareUpgradeBackupSpace({ dataDir, targets: [], statfs: tinyStatfs });
  assert.equal(upgradeDecision.ok, false);
  assert.equal(upgradeDecision.action, 'abort');
  assert.equal(upgradeDecision.code, 'insufficient_space');
  assert.match(upgradeDecision.message, /代码未改动/);
  assert.ok(upgradeDecision.shortfallBytes > 0);
  assert.deepEqual(snapshotTree(path.join(dataDir, 'backups')), before, '全删也不够时连升级门也不得删任何备份');

  // 接入 MaintenanceService：跳过这一轮，写 daily-state.json 且不触发 uploads 物理清理。
  const svcDir = makeDir('space-skip-service');
  makeDb(path.join(svcDir, 'bot.db'));
  writeSizedFile(path.join(svcDir, 'bots', 'b1', 'SOUL.md'), 64);
  seedDailySet(svcDir, stampAt(BASE_MS - 3600_000), 4096);
  const dailyBefore = snapshotTree(path.join(svcDir, 'backups', 'daily'));
  let uploadsRetentionCalls = 0;
  const service = new MaintenanceService({
    dataDir: svcDir,
    botIds: () => ['b1'],
    quotaMb: () => 2048,
    statfs: tinyStatfs,
    uploadsRetention: () => {
      uploadsRetentionCalls += 1;
      return { ok: true, purged: 3 };
    },
  });
  const result = await service.runOnce({ force: true });
  assert.equal(result.ok, false);
  assert.equal(result.outcome, 'skipped');
  assert.equal(uploadsRetentionCalls, 0, '空间跳过的一轮绝不能触发 uploads 物理清理');
  assert.deepEqual(snapshotTree(path.join(svcDir, 'backups', 'daily')), dailyBefore, '跳过的一轮没写新备份也没删旧备份');

  const state = JSON.parse(fs.readFileSync(path.join(svcDir, 'backups', 'daily-state.json'), 'utf8'));
  assert.equal(state.ok, false);
  assert.equal(state.errorCode, 'insufficient_space');
  assert.ok(state.space && typeof state.space.requiredBytes === 'number' && state.space.requiredBytes >= GB);
  assert.equal(state.space.freeBytes, MB);
  const view = service.lastBackup();
  assert.equal(view?.errorCode, 'insufficient_space');
  assert.deepEqual(view?.space, state.space);
});

test('每日空间两级降级：完整不够但仅元数据够时降级元数据备份；statfs 抛错照常备份只告警', async () => {
  const dataDir = makeDir('space-metadata-fallback');
  makeDb(path.join(dataDir, 'bot.db'));
  writeSizedFile(path.join(dataDir, 'bots', 'b1', 'SOUL.md'), 32);
  writeSizedFile(path.join(dataDir, 'bots', 'b1', 'home', 'big.bin'), 3 * GB); // 3 GiB 稀疏 home
  writeSizedFile(path.join(dataDir, 'bots', 'b1', 'uploads', 'a.bin'), 100 * MB);

  const service = new MaintenanceService({
    dataDir,
    botIds: () => ['b1'],
    quotaMb: () => 1024 * 1024, // 1 TiB 配额，避免因配额规则排除 uploads，专测空间降级
    statfs: () => ({ bavail: 2, bsize: GB }), // 2 GiB 剩余：完整需约 4 GiB（含 1 GiB 余量），元数据只需约 1 GiB+
  });
  const result = await service.runOnce({ force: true });
  assert.equal(result.ok, true, result.error ?? result.note);
  assert.equal(result.bots?.includesUploads, false);
  assert.equal(result.bots?.uploadsOmittedReason, 'degraded');
  assert.match(result.bots?.reason ?? '', /磁盘剩余空间不足|无法完整备份/);
  assert.doesNotMatch(result.bots?.reason ?? '', /\d+\s*字节/, '给用户看的降级原因用 GB/MB，不写原始字节数');
  const members = fs
    .readdirSync(path.join(dataDir, 'backups', 'daily'))
    .filter((name) => name.startsWith('bots-') && name.endsWith('.tar'));
  assert.equal(members.length, 1);

  // statfs 直接抛错：照常完成备份，只在 warnings 里说明。
  const warnDir = makeDir('space-statfs-throws');
  makeDb(path.join(warnDir, 'bot.db'));
  writeSizedFile(path.join(warnDir, 'bots', 'b1', 'SOUL.md'), 32);
  const warnSvc = new MaintenanceService({
    dataDir: warnDir,
    botIds: () => ['b1'],
    quotaMb: () => 2048,
    statfs: () => {
      throw new Error('simulated statfs EIO');
    },
  });
  const warnRes = await warnSvc.runOnce({ force: true });
  assert.equal(warnRes.ok, true, `statfs 读不到也应照常备份: ${warnRes.error}`);
  assert.equal(warnRes.outcome, 'done');
});

test('备份中途 ENOSPC / tar 失败：删掉本轮半截文件，不清旧的好备份（即使保留份数设得更小）', async () => {
  const dataDir = makeDir('partial-cleanup');
  makeDb(path.join(dataDir, 'bot.db'));
  writeSizedFile(path.join(dataDir, 'bots', 'b1', 'SOUL.md'), 32);

  let clock = BASE_MS + 10 * 3600_000;
  const first = await new MaintenanceService({
    dataDir,
    botIds: () => ['b1'],
    quotaMb: () => 2048,
    now: () => clock,
  }).runOnce({ force: true });
  assert.equal(first.ok, true, first.error);
  const goodFiles = Object.keys(snapshotTree(path.join(dataDir, 'backups', 'daily'))).sort();
  assert.ok(goodFiles.length >= 2);

  // 1) 真实 backupDatabases 跑在 MaintenanceService 里、vacuum 子进程 ENOSPC 留下半截 .db：服务失败路径按本轮 stamp 兜底清干净。
  const dir = path.join(dataDir, 'backups', 'daily');
  const partialDbSvc = new MaintenanceService({
    dataDir,
    botIds: () => ['b1'],
    quotaMb: () => 2048,
    now: () => clock + 60_000,
    backup: (opts) =>
      backupDatabases({
        ...opts,
        vacuum: async (_source, target) => {
          fs.writeFileSync(target, Buffer.alloc(512, 9)); // VACUUM INTO 失败留下的半截文件
          throw new Error('ENOSPC: no space left on device, write');
        },
      }),
  });
  const partialDbRes = await partialDbSvc.runOnce({ force: true });
  assert.equal(partialDbRes.ok, false);
  assert.match(partialDbRes.error ?? '', /ENOSPC/);
  assert.deepEqual(Object.keys(snapshotTree(dir)).sort(), goodFiles, '半截库副本没删干净');

  // 1b) 升级路径预留的按 stamp 清理半截文件函数：只删本轮 stamp，不删旧升级备份。
  const upDir = path.join(dataDir, 'backups');
  seedUpgradeSet(dataDir, '2026-11-01T00-00-00-000Z', 1024);
  const failStamp = '2026-11-01T11-00-00-000Z';
  writeSizedFile(path.join(upDir, `bot-${failStamp}.db`), 512);
  const cleaned = cleanupUpgradeStampFiles(upDir, failStamp);
  assert.deepEqual(cleaned, [`bot-${failStamp}.db`]);
  assert.equal(fs.existsSync(path.join(upDir, `bot-${failStamp}.db`)), false);
  assert.equal(fs.existsSync(path.join(upDir, 'bot-2026-11-01T00-00-00-000Z.db')), true);

  // 2) MaintenanceService 完整路径：DB 已拷完，tar 写到一半 ENOSPC → 本轮库副本和 tar 半成品都删，旧集全留。
  clock = clock + 2 * 3600_000;
  const failing = new MaintenanceService({
    dataDir,
    botIds: () => ['b1'],
    quotaMb: () => 2048,
    dailyKeep: () => 1, // 若失败路径错误地按新份数清理，旧集会被删；要求失败绝不清旧的好备份
    now: () => clock,
    tar: async (args, cwd) => {
      const target = path.join(cwd, args[args.indexOf('-cf') + 1]!);
      fs.writeFileSync(target, Buffer.alloc(4096, 3));
      throw new Error('ENOSPC: no space left on device, write');
    },
  });
  const failed = await failing.runOnce({ force: true });
  assert.equal(failed.ok, false);
  assert.equal(failed.outcome, 'failed');
  assert.match(failed.error ?? '', /ENOSPC/);
  assert.deepEqual(Object.keys(snapshotTree(dir)).sort(), goodFiles, '失败轮留下的文件或删掉了旧好备份');
  const state = JSON.parse(fs.readFileSync(path.join(dataDir, 'backups', 'daily-state.json'), 'utf8'));
  assert.equal(state.ok, false);
  assert.equal(state.errorCode, 'backup_failed');
  assert.match(state.note ?? '', /ENOSPC/);
});

// ------------------------------------------------------------------ 3. 列表与删除接口

function seedRichBackups(dataDir: string) {
  const dailyOld = stampAt(BASE_MS + 1 * 3600_000);
  const dailyNew = stampAt(BASE_MS + 2 * 3600_000);
  const upgradeOld = stampAt(BASE_MS + 3 * 3600_000);
  const upgradeNew = stampAt(BASE_MS + 4 * 3600_000);
  const importStamp = stampAt(BASE_MS + 5 * 3600_000);
  seedDailySet(dataDir, dailyOld, 3000);
  seedDailySet(dataDir, dailyNew, 4000);
  seedUpgradeSet(dataDir, upgradeOld, 5000);
  seedUpgradeSet(dataDir, upgradeNew, 6000);

  const importDir = path.join(dataDir, 'backups', `import-${importStamp}`);
  writeSizedFile(path.join(importDir, 'bot.db'), 7000);
  writeSizedFile(path.join(importDir, 'manifest.json'), 200);

  // 不认识的内容：根目录散文件、未知目录、daily 下散文件、daily-state.json。
  writeSizedFile(path.join(dataDir, 'backups', 'readme.txt'), 1234);
  writeSizedFile(path.join(dataDir, 'backups', 'custom-dir', 'inner.bin'), 2048);
  writeSizedFile(path.join(dataDir, 'backups', 'daily', 'stray.txt'), 77);
  writeSizedFile(path.join(dataDir, 'backups', 'daily-state.json'), 150);

  return { dailyOld, dailyNew, upgradeOld, upgradeNew, importStamp, importDir };
}

test('GET /api/system/backups：类型/时间/大小/文件清单/最近一份/其它占用/磁盘剩余，且不含绝对路径', async () => {
  const dataDir = makeDir('list-rich');
  const ids = seedRichBackups(dataDir);
  // 再加一个符号链接：计入占用（lstat 自身大小），不列入可删项，也绝不跟随。
  fs.symlinkSync('/nonexistent-target-for-list-test', path.join(dataDir, 'backups', 'daily', 'junk-symlink'));

  const { app } = makeBackupsApp(dataDir, {
    statfs: () => ({ bavail: 5, bsize: GB }),
    isBackupRunning: () => false,
    isUpgradeRunning: () => false,
  });
  const res = await app.request('/api/system/backups');
  assert.equal(res.status, 200);
  const raw = await res.text();
  assert.equal(raw.includes(dataDir), false, '响应里绝不能出现绝对路径');
  const body = JSON.parse(raw) as {
    backups: Array<{ type: string; timestamp: string; at: number; bytes: number; isLatest: boolean; files: Array<{ name: string; bytes: number }> }>;
    totalBytes: number;
    otherBytes: number;
    otherCount: number;
    diskFreeBytes: number | null;
    busy: boolean;
    retention: { dailyKeep: number; upgradeKeep: number };
  };

  assert.equal(body.diskFreeBytes, 5 * GB);
  assert.equal(body.busy, false);
  assert.deepEqual(body.retention, { dailyKeep: 3, upgradeKeep: 1 });

  // 共 4 个 daily/upgrade 集中的 4 份 + 1 份导入前 = 5 份可删备份。
  assert.equal(body.backups.length, 5);
  const byKey = new Map(body.backups.map((b) => [`${b.type}:${b.timestamp}`, b]));
  assert.equal(byKey.get(`daily:${ids.dailyOld}`)?.isLatest, false);
  assert.equal(byKey.get(`daily:${ids.dailyNew}`)?.isLatest, true);
  assert.equal(byKey.get(`upgrade:${ids.upgradeOld}`)?.isLatest, false);
  assert.equal(byKey.get(`upgrade:${ids.upgradeNew}`)?.isLatest, true);
  assert.equal(byKey.get(`import:${ids.importStamp}`)?.isLatest, true);

  for (const item of body.backups) {
    assert.ok(['daily', 'upgrade', 'import'].includes(item.type));
    assert.equal(typeof item.at, 'number');
    assert.ok(item.at > 0);
    assert.equal(item.bytes, item.files.reduce((sum, f) => sum + f.bytes, 0), '单份大小必须等于所含文件大小之和');
    for (const f of item.files) {
      assert.ok(!f.name.includes('/') && !f.name.includes('\\'), `文件名不能带目录: ${f.name}`);
      assert.ok(f.bytes >= 0);
    }
  }

  const sumSets = body.backups.reduce((sum, b) => sum + b.bytes, 0);
  assert.equal(sumSets + body.otherBytes, body.totalBytes, '总占用必须等于各份之和加其它占用');
  assert.ok(body.otherBytes >= 1234 + 2048 + 77 + 150, `不认识的文件字节都要计入其它占用，实际 ${body.otherBytes}`);
  assert.ok(body.otherCount >= 4);
});

test('DELETE /api/system/backups：按类型+时间戳整份删除，其它份与「其它」文件不动', async () => {
  const dataDir = makeDir('delete-happy');
  const ids = seedRichBackups(dataDir);
  const { del } = makeBackupsApp(dataDir);

  const resDaily = await del({ type: 'daily', timestamp: ids.dailyOld });
  assert.equal(resDaily.status, 200);
  const bodyDaily = (await resDaily.json()) as { ok: boolean; removedFiles: number; removedBytes: number };
  assert.equal(bodyDaily.ok, true);
  assert.equal(bodyDaily.removedFiles, 2);
  assert.equal(bodyDaily.removedBytes, 6000);
  const dailyDir = path.join(dataDir, 'backups', 'daily');
  assert.equal(fs.existsSync(path.join(dailyDir, `bot-${ids.dailyOld}.db`)), false);
  assert.equal(fs.existsSync(path.join(dailyDir, `bots-${ids.dailyOld}.tar`)), false);
  assert.equal(fs.existsSync(path.join(dailyDir, `bot-${ids.dailyNew}.db`)), true);

  const resImport = await del({ type: 'import', timestamp: ids.importStamp });
  assert.equal(resImport.status, 200);
  assert.equal(fs.existsSync(ids.importDir), false, '导入前备份整目录删掉');

  const resUpgrade = await del({ type: 'upgrade', timestamp: ids.upgradeOld });
  assert.equal(resUpgrade.status, 200);
  assert.equal(fs.existsSync(path.join(dataDir, 'backups', `bot-${ids.upgradeOld}.db`)), false);
  assert.equal(fs.existsSync(path.join(dataDir, 'backups', `runtime-${ids.upgradeOld}.db`)), false);
  assert.equal(fs.existsSync(path.join(dataDir, 'backups', `bot-${ids.upgradeNew}.db`)), true);

  // 不认识的文件永远留着。
  assert.equal(fs.existsSync(path.join(dataDir, 'backups', 'readme.txt')), true);
  assert.equal(fs.existsSync(path.join(dataDir, 'backups', 'daily', 'stray.txt')), true);
});

test('删除接口拒绝路径穿越、路径参数与未知标识，磁盘文件毫发无损', async () => {
  const dataDir = makeDir('delete-traversal');
  const ids = seedRichBackups(dataDir);
  const before = snapshotTree(path.join(dataDir, 'backups'));
  const { del } = makeBackupsApp(dataDir);

  const payloads: unknown[] = [
    { type: 'daily', timestamp: '../../daily-state' },
    { type: 'daily', timestamp: '..%2f..%2fdaily-state' },
    { type: 'daily', timestamp: '..\\..\\bot.db' },
    { type: 'daily', timestamp: '/etc/passwd' },
    { type: 'daily', timestamp: `${ids.dailyNew}/..` },
    { type: 'daily', timestamp: `${ids.dailyNew}\0` },
    { type: '../daily', timestamp: ids.dailyNew },
    { type: 'other', timestamp: ids.dailyNew },
    { type: 'daily', timestamp: '2026-99-99T99-99-99-999Z' },
    { type: 'daily', timestamp: ids.dailyNew, path: path.join(dataDir, 'backups', 'daily', `bot-${ids.dailyNew}.db`) },
    { type: 'daily', timestamp: ids.dailyNew, file: 'x' },
    // 未知标识：格式合法但磁盘上没有 / 属于不认识文件的目录。
    { type: 'daily', timestamp: '1999-01-01T00-00-00-000Z' },
    { type: 'import', timestamp: stampAt(BASE_MS - 999 * 3600_000) },
  ];

  for (const payload of payloads) {
    const res = await del(payload);
    assert.ok(res.status >= 400 && res.status < 500, `${JSON.stringify(payload)} 应拒绝（4xx），实际 ${res.status}`);
  }
  assert.deepEqual(snapshotTree(path.join(dataDir, 'backups')), before, '非法请求不得删掉或改动任何文件');
});

test('删除接口拒绝符号链接（文件软链、目录软链、目录内藏软链），绝不触碰软链目标', async () => {
  const dataDir = makeDir('delete-symlink');
  const victimDir = makeDir('symlink-victims');
  const victimFile = path.join(victimDir, 'precious.txt');
  fs.writeFileSync(victimFile, 'precious-data');

  // 1) daily 下的 .db 软链指向外部重要文件。
  const linkStamp = stampAt(BASE_MS + 100 * 3600_000);
  const linkFile = path.join(dataDir, 'backups', 'daily', `bot-${linkStamp}.db`);
  fs.mkdirSync(path.dirname(linkFile), { recursive: true });
  fs.symlinkSync(victimFile, linkFile);

  // 2) import-<stamp> 目录软链指向外部目录。
  const extDir = makeDir('symlink-external-dir');
  fs.writeFileSync(path.join(extDir, 'important.txt'), 'do not touch');
  const linkImportStamp = stampAt(BASE_MS + 101 * 3600_000);
  const linkImport = path.join(dataDir, 'backups', `import-${linkImportStamp}`);
  fs.symlinkSync(extDir, linkImport);

  // 3) 真 import 目录里混进一个软链 → 拒绝整份删除，连普通文件也一个不动。
  const mixedStamp = stampAt(BASE_MS + 102 * 3600_000);
  const mixedDir = path.join(dataDir, 'backups', `import-${mixedStamp}`);
  writeSizedFile(path.join(mixedDir, 'bot.db'), 1024);
  writeSizedFile(path.join(mixedDir, 'manifest.json'), 50);
  fs.symlinkSync(victimFile, path.join(mixedDir, 'sneaky-link'));

  const { del } = makeBackupsApp(dataDir);

  for (const payload of [
    { type: 'daily', timestamp: linkStamp },
    { type: 'import', timestamp: linkImportStamp },
    { type: 'import', timestamp: mixedStamp },
  ]) {
    const res = await del(payload);
    assert.ok(res.status >= 400 && res.status < 500, `${JSON.stringify(payload)} 必须拒绝符号链接，实际 ${res.status}`);
    const body = (await res.json()) as { code?: string; error?: string };
    assert.match(`${body.code ?? ''} ${body.error ?? ''}`, /符号链接|symlink/i);
  }

  assert.equal(fs.readFileSync(victimFile, 'utf8'), 'precious-data');
  assert.equal(fs.readFileSync(path.join(extDir, 'important.txt'), 'utf8'), 'do not touch');
  assert.equal(fs.lstatSync(linkFile).isSymbolicLink(), true);
  assert.equal(fs.lstatSync(linkImport).isSymbolicLink(), true);
  assert.equal(fs.existsSync(path.join(mixedDir, 'bot.db')), true);
});

test('备份进行中拒绝删除（含真实并发 runOnce），升级进行中拒绝删除（含真实 upgrade-status.json）', async () => {
  const dataDir = makeDir('delete-busy');
  const ids = seedRichBackups(dataDir);
  const payload = { type: 'daily', timestamp: ids.dailyOld };

  // 注入忙状态：409 且原因明确。
  const runningApp = makeBackupsApp(dataDir, { isBackupRunning: () => true });
  const r1 = await runningApp.del(payload);
  assert.equal(r1.status, 409);
  assert.equal(((await r1.json()) as { code?: string }).code, 'backup_in_progress');

  const upgradingApp = makeBackupsApp(dataDir, { isUpgradeRunning: () => true });
  const r2 = await upgradingApp.del(payload);
  assert.equal(r2.status, 409);
  const r2Body = (await r2.json()) as { code?: string; error?: string };
  assert.equal(r2Body.code, 'upgrade_in_progress');
  assert.match(r2Body.error ?? '', /升级/);

  // 真实 upgrade-status.json 文件判定（默认不注入 isUpgradeRunning）。
  fs.writeFileSync(
    path.join(dataDir, 'upgrade-status.json'),
    JSON.stringify({ finished: false, pid: process.pid, startedAt: Date.now(), steps: [] }),
  );
  const fromFileApp = makeBackupsApp(dataDir);
  const r3 = await fromFileApp.del(payload);
  assert.equal(r3.status, 409);
  assert.equal(((await r3.json()) as { code?: string }).code, 'upgrade_in_progress');
  fs.writeFileSync(
    path.join(dataDir, 'upgrade-status.json'),
    JSON.stringify({ finished: true, ok: true, pid: process.pid, startedAt: Date.now(), finishedAt: Date.now(), steps: [] }),
  );

  // 真实并发每日备份：卡在 tar 写包阶段时删旧备份 → 409；放行跑完后再删 → 200。
  const liveDir = makeDir('delete-live-backup');
  makeDb(path.join(liveDir, 'bot.db'));
  writeSizedFile(path.join(liveDir, 'bots', 'b1', 'SOUL.md'), 32);
  const oldStamp = stampAt(BASE_MS);
  seedDailySet(liveDir, oldStamp, 2048);

  let notifyTarStarted!: () => void;
  const tarStarted = new Promise<void>((resolve) => {
    notifyTarStarted = resolve;
  });
  let releaseTar!: () => void;
  const tarGate = new Promise<void>((resolve) => {
    releaseTar = resolve;
  });

  const service = new MaintenanceService({
    dataDir: liveDir,
    botIds: () => ['b1'],
    quotaMb: () => 2048,
    now: () => BASE_MS + 2 * 3600_000,
    tar: async (args, cwd) => {
      notifyTarStarted();
      await tarGate;
      await runTar(args, cwd);
    },
  });
  const roundPromise = service.runOnce({ force: true });
  await tarStarted;
  assert.equal(service.isRunning(), true);

  const liveApp = makeBackupsApp(liveDir, { isBackupRunning: () => service.isRunning() });
  const during = await liveApp.del({ type: 'daily', timestamp: oldStamp });
  assert.equal(during.status, 409);
  assert.equal(((await during.json()) as { code?: string }).code, 'backup_in_progress');
  assert.equal(fs.existsSync(path.join(liveDir, 'backups', 'daily', `bot-${oldStamp}.db`)), true);

  releaseTar();
  const finished = await roundPromise;
  assert.equal(finished.ok, true, finished.error);
  assert.equal(service.isRunning(), false);

  const afterRun = await liveApp.del({ type: 'daily', timestamp: oldStamp });
  assert.equal(afterRun.status, 200, '备份结束后同一份旧备份应可正常删除');
});

test('空间不够但有可删旧备份：maxFreeAfterCleanup = 剩余 + 可删总量，文案与结构化字段一致且用 GB/MB', async () => {
  const dataDir = makeDir('space-candidates-but-still-short');
  const stamps = [0, 1, 2].map((i) => stampAt(BASE_MS + i * 3600_000));
  // 每份 300 MiB：最新一份受保护，两份旧的可删，可删总量 = 600 MiB；当前剩余 100 MiB → 最多可清理到 700 MiB。
  for (const s of stamps) seedDailySet(dataDir, s, 150 * MB, 150 * MB);
  makeDb(path.join(dataDir, 'bot.db'));
  writeSizedFile(path.join(dataDir, 'bots', 'b1', 'SOUL.md'), 32);
  const backupsBefore = snapshotTree(path.join(dataDir, 'backups'));
  const dailySetsBefore = snapshotTree(path.join(dataDir, 'backups', 'daily'));

  const statfs = () => ({ bavail: 100, bsize: MB });
  const expectedMaxFree = 700 * MB;

  const upgrade = await prepareUpgradeBackupSpace({ dataDir, targets: [], statfs });
  assert.equal(upgrade.ok, false);
  assert.equal(upgrade.action, 'abort');
  assert.equal(upgrade.removedSets.length, 0);
  assert.equal(upgrade.freeBytes, 100 * MB);
  assert.equal(upgrade.maxFreeAfterCleanup, expectedMaxFree, '最多可清理到 = 当前剩余 100 MiB + 可删总量 600 MiB');
  assert.equal(upgrade.availableBytes, expectedMaxFree);
  assert.equal(upgrade.shortfallBytes, ONE_GB_BYTES - expectedMaxFree);
  assert.match(upgrade.message, /当前磁盘剩余 100 MB/);
  assert.match(upgrade.message, /最多可清理到 700 MB/);
  assert.match(upgrade.message, /还差 324 MB/);
  assert.doesNotMatch(upgrade.message, /\d+\s*字节/, '用户提示用 GB/MB，不写原始字节数');
  assert.equal(upgrade.message.includes(String(expectedMaxFree)), false);

  const daily = await prepareDailyBackupSpace({
    dataDir,
    targets: ['bot.db'],
    bots: { fullBytes: 32, metadataBytes: 32 },
    statfs,
  });
  assert.equal(daily.action, 'skip');
  assert.equal(daily.removedSets.length, 0);
  assert.equal(daily.maxFreeAfterCleanup, expectedMaxFree, '每日最多可清理到 = 当前剩余 100 MiB + 可删总量 600 MiB');
  assert.equal(daily.availableBytes, expectedMaxFree);
  assert.equal(daily.shortfallBytes, daily.requiredBytes - expectedMaxFree);
  assert.match(daily.reason ?? '', /当前磁盘剩余 100 MB/);
  assert.match(daily.reason ?? '', /最多可清理到 700 MB/);
  assert.match(daily.reason ?? '', /还差 324 MB/);
  assert.doesNotMatch(daily.reason ?? '', /\d+\s*字节/);
  assert.equal((daily.reason ?? '').includes(String(expectedMaxFree)), false);

  assert.deepEqual(snapshotTree(path.join(dataDir, 'backups')), backupsBefore, '两轮空间门都不得删除任何旧备份');

  const service = new MaintenanceService({
    dataDir,
    botIds: () => ['b1'],
    quotaMb: () => 2048,
    dailyKeep: () => 1, // 即使保留份数已调小，跳过的一轮也不清理旧的好备份
    statfs,
  });
  const skipped = await service.runOnce({ force: true });
  assert.equal(skipped.outcome, 'skipped');
  assert.equal(skipped.removed.length, 0);
  assert.deepEqual(
    snapshotTree(path.join(dataDir, 'backups', 'daily')),
    dailySetsBefore,
    '空间跳过的一轮不得删除任何旧备份（只允许写 daily-state.json）',
  );
  const state = JSON.parse(fs.readFileSync(path.join(dataDir, 'backups', 'daily-state.json'), 'utf8'));
  assert.equal(state.errorCode, 'insufficient_space');
  assert.deepEqual(state.space, {
    requiredBytes: daily.requiredBytes,
    freeBytes: 100 * MB,
    maxFreeAfterCleanup: expectedMaxFree,
  });
  assert.match(state.note, /最多可清理到 700 MB/);
  assert.doesNotMatch(state.note, /\d+\s*字节/);

  assert.equal(formatSpaceBytes(3.5 * GB), '3.5 GB');
  assert.equal(formatSpaceBytes(200 * MB), '200 MB');
});

test('按份数清理只发生在新备份（库 + 归档）全部成功之后；24h 内跳过轮不按新份数删旧', async () => {
  const dataDir = makeDir('prune-after-all-succeed');
  makeDb(path.join(dataDir, 'bot.db'));
  writeSizedFile(path.join(dataDir, 'bots', 'b1', 'SOUL.md'), 32);
  const old1 = stampAt(BASE_MS);
  const old2 = stampAt(BASE_MS + 3600_000);
  seedDailySet(dataDir, old1, 2048);
  seedDailySet(dataDir, old2, 2048);
  const dir = path.join(dataDir, 'backups', 'daily');
  const newAt = BASE_MS + 2 * 3600_000;
  let tarCalls = 0;
  const service = new MaintenanceService({
    dataDir,
    botIds: () => ['b1'],
    quotaMb: () => 2048,
    dailyKeep: () => 2,
    now: () => newAt,
    tar: async (args, cwd) => {
      tarCalls += 1;
      // 新归档写完前：两份旧备份都必须还在（先写新、后按份数清旧）。
      assert.equal(fs.existsSync(path.join(dir, `bot-${old1}.db`)), true);
      assert.equal(fs.existsSync(path.join(dir, `bots-${old1}.tar`)), true);
      assert.equal(fs.existsSync(path.join(dir, `bot-${old2}.db`)), true);
      assert.equal(fs.existsSync(path.join(dir, `bots-${old2}.tar`)), true);
      await runTar(args, cwd);
      assert.equal(fs.existsSync(path.join(dir, `bot-${old1}.db`)), true, 'tar 刚写完返回前尚未按份数清理');
    },
  });
  const done = await service.runOnce({ force: true });
  assert.equal(done.ok, true, done.error);
  assert.equal(tarCalls, 1);
  assert.equal(fs.existsSync(path.join(dir, `bot-${old1}.db`)), false, '超出保留份数的旧集应在新备份成功后清掉');
  assert.equal(fs.existsSync(path.join(dir, `bot-${old2}.db`)), true);
  assert.equal(fs.existsSync(path.join(dir, `bot-${stampAt(newAt)}.db`)), true);

  // 再补两份更旧的集，24h 内非 force 跳过一轮：不触发按份数清理。
  seedDailySet(dataDir, stampAt(BASE_MS - 3600_000), 2048);
  seedDailySet(dataDir, stampAt(BASE_MS - 2 * 3600_000), 2048);
  const beforeSkip = Object.keys(snapshotTree(dir)).sort();
  const skipped = await new MaintenanceService({
    dataDir,
    botIds: () => ['b1'],
    quotaMb: () => 2048,
    dailyKeep: () => 1,
    now: () => newAt + 3600_000,
  }).runOnce();
  assert.equal(skipped.outcome, 'skipped');
  assert.deepEqual(Object.keys(snapshotTree(dir)).sort(), beforeSkip, '跳过的轮次不得按新份数删旧备份');
});

test('删除接口拒绝 backups / daily 目录本身是符号链接，并识别导入前备份进行中', async () => {
  const victim = makeDir('dir-symlink-victim');
  const stamp = stampAt(BASE_MS + 50 * 3600_000);
  writeSizedFile(path.join(victim, `bot-${stamp}.db`), 1024);
  writeSizedFile(path.join(victim, `bots-${stamp}.tar`), 1024);

  const rootLinkData = makeDir('backups-root-symlink');
  fs.symlinkSync(victim, path.join(rootLinkData, 'backups'));
  const r1 = await makeBackupsApp(rootLinkData).del({ type: 'daily', timestamp: stamp });
  assert.equal(r1.status, 400);
  assert.equal(((await r1.json()) as { code?: string }).code, 'backup_symlink');

  const dailyLinkData = makeDir('backups-daily-symlink');
  fs.mkdirSync(path.join(dailyLinkData, 'backups'), { recursive: true });
  fs.symlinkSync(victim, path.join(dailyLinkData, 'backups', 'daily'));
  const r2 = await makeBackupsApp(dailyLinkData).del({ type: 'daily', timestamp: stamp });
  assert.equal(r2.status, 400);
  assert.equal(((await r2.json()) as { code?: string }).code, 'backup_symlink');

  assert.equal(fs.statSync(path.join(victim, `bot-${stamp}.db`)).size, 1024);
  assert.equal(fs.existsSync(path.join(victim, `bots-${stamp}.tar`)), true);

  const importBusyDir = makeDir('import-backup-activity');
  seedDailySet(importBusyDir, stamp, 2048);
  const busyApp = makeBackupsApp(importBusyDir, { isBackupRunning: () => activeImportBackupCount() > 0 });
  await runWithImportBackupActivity(async () => {
    const res = await busyApp.del({ type: 'daily', timestamp: stamp });
    assert.equal(res.status, 409);
    assert.equal(((await res.json()) as { code?: string }).code, 'backup_in_progress');
  });
  assert.equal(activeImportBackupCount(), 0);
  assert.equal((await busyApp.del({ type: 'daily', timestamp: stamp })).status, 200);
});

// ---------------------------------------------------------------- 4. 升级已校验标记与实际上传归档估算

const VERIFIED_MARKER = 'upgrade-verified.json';

function writeVerifiedMarker(dataDir: string, stamp: string): void {
  fs.mkdirSync(path.join(dataDir, 'backups'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'backups', VERIFIED_MARKER), `${JSON.stringify({ stamp })}\n`, 'utf8');
}

function upgradeDbExists(dataDir: string, stamp: string): boolean {
  return fs.existsSync(path.join(dataDir, 'backups', `bot-${stamp}.db`));
}

test('升级空间门：有已校验标记时保护标记的好备份，更新的校验失败/半截残留优先删', async () => {
  // A. 旧的好备份（有标记）+ 更新的校验失败副本（文件非空、旧逻辑 complete=true）+ 空间差一点。
  const dataDir = makeDir('verified-marker-vs-bad');
  const uGood = stampAt(BASE_MS);
  const uBad = stampAt(BASE_MS + 3600_000);
  seedUpgradeSet(dataDir, uGood, 300 * MB, 300 * MB); // 600 MiB
  seedUpgradeSet(dataDir, uBad, 300 * MB, 300 * MB); // 600 MiB
  writeVerifiedMarker(dataDir, uGood);

  const decision = await prepareUpgradeBackupSpace({
    dataDir,
    targets: [],
    statfs: () => ({ bavail: 800, bsize: MB }), // 需 1 GiB：删掉任意一份 600 MiB 就够
  });
  assert.equal(decision.ok, true);
  assert.deepEqual(decision.removedSets.map((s) => `${s.type}:${s.timestamp}`), [`upgrade:${uBad}`], '只能删未验证的 uBad');
  assert.equal(upgradeDbExists(dataDir, uGood), true, '已标记的好备份必须留下');
  assert.equal(upgradeDbExists(dataDir, uBad), false, '未验证的新副本应被删去腾空间');

  // B. 更新的半截残留（0 字节、complete=false）也在候选里，且排在未验证完整副本之前先删，好备份不动。
  const partialDir = makeDir('verified-marker-vs-partial');
  const uOld = stampAt(BASE_MS - 3600_000);
  const uGood2 = stampAt(BASE_MS);
  const uPart = stampAt(BASE_MS + 3600_000);
  seedUpgradeSet(partialDir, uOld, 300 * MB, 300 * MB);
  seedUpgradeSet(partialDir, uGood2, 300 * MB, 300 * MB);
  writeSizedFile(path.join(partialDir, 'backups', `bot-${uPart}.db`), 0); // 被杀进程留下的 0 字节半截
  writeVerifiedMarker(partialDir, uGood2);

  const d2 = await prepareUpgradeBackupSpace({
    dataDir: partialDir,
    targets: [],
    statfs: () => ({ bavail: 800, bsize: MB }),
  });
  assert.equal(d2.ok, true);
  assert.deepEqual(d2.removedSets.map((s) => s.timestamp), [uPart, uOld], '0 字节未验证残留先清，再删 uOld，好备份 uGood2 留下');
  assert.equal(upgradeDbExists(partialDir, uGood2), true);
  assert.equal(fs.existsSync(path.join(partialDir, 'backups', `bot-${uPart}.db`)), false);
  assert.equal(upgradeDbExists(partialDir, uOld), false);
});

test('升级空间门：无标记且无坏名单时保护全部来历不明的升级备份并中止（#1228）', async () => {
  const dataDir = makeDir('no-marker-unknown-all');
  const u0 = stampAt(BASE_MS);
  const u1 = stampAt(BASE_MS + 3600_000);
  const u2 = stampAt(BASE_MS + 2 * 3600_000);
  for (const s of [u0, u1, u2]) seedUpgradeSet(dataDir, s, 300 * MB, 300 * MB); // 各 600 MiB

  const decision = await prepareUpgradeBackupSpace({
    dataDir,
    targets: [],
    statfs: () => ({ bavail: 300, bsize: MB }), // 若盲目按时间删 u0，会删掉来历不明、可能唯一可用的旧备份
  });
  assert.equal(decision.ok, false, '无有效标记且无坏名单时不得自动删来历不明的升级备份');
  assert.equal(decision.action, 'abort');
  assert.equal(decision.code, 'insufficient_space');
  assert.equal(decision.maxFreeAfterCleanup, 300 * MB);
  assert.match(decision.message, /来历不明/);
  assert.match(decision.message, /手动清理/);
  assert.deepEqual(decision.removedSets, []);
  for (const s of [u0, u1, u2]) assert.equal(upgradeDbExists(dataDir, s), true, `无标记时 ${s} 不得被删`);
});

test('升级空间门：无标记 + 连续两次校验失败（#1228）：坏副本不占保护名额且优先删，仅剩来历不明备份且空间不足时中止', async () => {
  const { UPGRADE_FAILED_MARKER_FILE, readFailedUpgradeBackupStamps, scanBackups, writeFailedUpgradeBackupStamp } =
    await import('../src/runtime/backup-inventory.js');

  const dataDir = makeDir('no-marker-two-failed');
  const uA = stampAt(BASE_MS); // 旧的可用升级备份，无 upgrade-verified.json
  const uB = stampAt(BASE_MS + 3600_000); // 第一次校验失败
  const uC = stampAt(BASE_MS + 2 * 3600_000); // 第二次校验失败
  for (const s of [uA, uB, uC]) seedUpgradeSet(dataDir, s, 300 * MB, 300 * MB); // 各 600 MiB
  writeFailedUpgradeBackupStamp(dataDir, uB);
  writeFailedUpgradeBackupStamp(dataDir, uC);
  writeFailedUpgradeBackupStamp(dataDir, uB); // 重复写入应去重

  assert.deepEqual([...readFailedUpgradeBackupStamps(dataDir)].sort(), [uB, uC].sort());

  // 坏名单文件不应计入备份列表或「其它」。
  const scan = scanBackups(dataDir);
  assert.equal(scan.otherCount, 0, 'upgrade-failed.json 不能计入 otherCount');
  assert.equal(scan.otherBytes, 0, 'upgrade-failed.json 不能计入 otherBytes');
  assert.equal(scan.sets.length, 3);
  assert.equal(fs.existsSync(path.join(dataDir, 'backups', UPGRADE_FAILED_MARKER_FILE)), true);

  // 每份 600 MiB，剩余 500 MiB（需 1 GiB 余量）：必须优先删最旧坏副本 uB，保留 uA 与 uC。
  const tight = await prepareUpgradeBackupSpace({ dataDir, targets: [], statfs: () => ({ bavail: 500, bsize: MB }) });
  assert.equal(tight.ok, true, '删掉 uB 腾 600 MB 后 1100 MB >= 1 GB 应放行');
  assert.deepEqual(tight.removedSets.map((s) => `${s.type}:${s.timestamp}`), [`upgrade:${uB}`], '必须优先删最旧坏副本 uB');
  assert.equal(upgradeDbExists(dataDir, uA), true, '来历不明但可能唯一可用的 uA 绝不能被删');
  assert.equal(upgradeDbExists(dataDir, uB), false);
  assert.equal(upgradeDbExists(dataDir, uC), true);

  // 继续紧到 450 MB：删掉第二个坏副本 uC 后 1050 MB >= 1 GB 放行，仍保留 uA。
  const tighter = await prepareUpgradeBackupSpace({ dataDir, targets: [], statfs: () => ({ bavail: 450, bsize: MB }) });
  assert.equal(tighter.ok, true);
  assert.deepEqual(tighter.removedSets.map((s) => `${s.type}:${s.timestamp}`), [`upgrade:${uC}`]);
  assert.equal(upgradeDbExists(dataDir, uA), true, '两次坏副本都删完后 uA 仍完整保留');
  assert.equal(upgradeDbExists(dataDir, uC), false);

  // 只剩来历不明的 uA 且空间不够：中止并报空间不足（提示手动清理），绝不删 uA。
  const onlyUnknown = await prepareUpgradeBackupSpace({ dataDir, targets: [], statfs: () => ({ bavail: 500, bsize: MB }) });
  assert.equal(onlyUnknown.ok, false);
  assert.equal(onlyUnknown.action, 'abort');
  assert.equal(onlyUnknown.code, 'insufficient_space');
  assert.equal(onlyUnknown.maxFreeAfterCleanup, 500 * MB);
  assert.match(onlyUnknown.message, /来历不明/);
  assert.match(onlyUnknown.message, /手动清理/);
  assert.equal(upgradeDbExists(dataDir, uA), true, '仅剩 uA 且空间不足时绝不能删 uA');

  // 坏名单 JSON 损坏时容错为空集合，不抛错。
  fs.writeFileSync(path.join(dataDir, 'backups', UPGRADE_FAILED_MARKER_FILE), '{broken', 'utf8');
  assert.equal(readFailedUpgradeBackupStamps(dataDir).size, 0);
});

test('升级空间门：标记指向的备份已被用户删除或标记损坏时保护全部来历不明升级备份；标记不算「其它」', async () => {
  const dataDir = makeDir('dangling-marker');
  const u0 = stampAt(BASE_MS);
  const deletedU = stampAt(BASE_MS + 3600_000); // 曾被标记、后被用户删除的时间戳
  const u2 = stampAt(BASE_MS + 2 * 3600_000);
  const u3 = stampAt(BASE_MS + 3 * 3600_000);
  for (const s of [u0, u2, u3]) seedUpgradeSet(dataDir, s, 250 * MB, 250 * MB); // 各 500 MiB
  writeVerifiedMarker(dataDir, deletedU);
  const markerPath = path.join(dataDir, 'backups', VERIFIED_MARKER);

  const statfs = () => ({ bavail: 200, bsize: MB });
  const decision = await prepareUpgradeBackupSpace({ dataDir, targets: [], statfs });
  assert.equal(decision.ok, false, '标记失效后全部升级备份来历不明，不可自动删除（maxFree=200 < 1 GiB）');
  assert.equal(decision.maxFreeAfterCleanup, 200 * MB);
  assert.deepEqual(decision.removedSets, []);
  for (const s of [u0, u2, u3]) assert.equal(upgradeDbExists(dataDir, s), true);

  // 损坏的标记内容同样按无标记保守处理。
  fs.writeFileSync(markerPath, '{not valid json', 'utf8');
  const corruptDecision = await prepareUpgradeBackupSpace({ dataDir, targets: [], statfs });
  assert.equal(corruptDecision.ok, false);
  assert.equal(corruptDecision.maxFreeAfterCleanup, 200 * MB);
  assert.deepEqual(corruptDecision.removedSets, []);

  // 标记文件自身不计入「其它（未识别）」。
  fs.writeFileSync(markerPath, `${JSON.stringify({ stamp: u3 })}\n`, 'utf8');
  const { scanBackups } = await import('../src/runtime/backup-inventory.js');
  const scan = scanBackups(dataDir);
  assert.equal(scan.otherCount, 0, '标记文件不能计入 otherCount');
  assert.equal(scan.otherBytes, 0, '标记文件不能计入 otherBytes');
  assert.equal(scan.sets.length, 3, '标记文件也不能被当成一份备份');

  const { app } = makeBackupsApp(dataDir, { statfs, isBackupRunning: () => false, isUpgradeRunning: () => false });
  const body = (await (await app.request('/api/system/backups')).json()) as { otherCount: number; backups: unknown[] };
  assert.equal(body.otherCount, 0);
  assert.equal(body.backups.length, 3);
});

test('每日空间门估算与 archiveBots 同口径：上传文件超归档上限时不按 uploads 体积多删旧备份、也不降级', async () => {
  const dataDir = makeDir('space-estimate-uploads-cap');
  makeDb(path.join(dataDir, 'bot.db'));
  writeSizedFile(path.join(dataDir, 'bots', 'b1', 'SOUL.md'), 64);
  writeSizedFile(path.join(dataDir, 'bots', 'b1', 'home', 'keep.bin'), 1024);
  writeSizedFile(path.join(dataDir, 'bots', 'b1', 'uploads', 'big.bin'), 600 * MB); // 600 MiB 稀疏上传文件，不进归档

  const d0 = stampAt(BASE_MS);
  const d1 = stampAt(BASE_MS + 3600_000);
  seedDailySet(dataDir, d0, 300 * MB, 300 * MB); // 600 MiB 可删旧备份
  seedDailySet(dataDir, d1, 5 * MB, 5 * MB);

  const service = new MaintenanceService({
    dataDir,
    botIds: () => ['b1'],
    quotaMb: () => 1024 * 1024, // 1 TiB 配额：只因绝对上限排除 uploads，不因配额降级元数据
    uploadsArchiveMaxBytes: 100 * MB,
    dailyKeep: () => 3, // d0、d1、本轮共 3 份：份数保留本身不会删 d0
    now: () => BASE_MS + 10 * 3600_000,
    // 1100 MiB：够「不含 uploads」的实际归档（约 1 GiB 余量），但不够把 600 MiB uploads 也算进去的约 1.6 GiB。
    statfs: () => ({ bavail: 1100, bsize: MB }),
  });
  const result = await service.runOnce({ force: true });
  assert.equal(result.ok, true, result.error ?? result.note);
  assert.equal(fs.existsSync(path.join(dataDir, 'backups', 'daily', `bot-${d0}.db`)), true, '不得因 uploads 体积高估而删 d0');
  assert.equal(fs.existsSync(path.join(dataDir, 'backups', 'daily', `bots-${d0}.tar`)), true);
  assert.equal(result.removed.some((r) => r.file.includes(d0)), false, 'd0 不应出现在 removed 里');

  assert.equal(result.bots?.includesUploads, false);
  assert.equal(result.bots?.uploadsOmittedReason, 'archive_cap');
  assert.match(result.bots?.reason ?? '', /归档上限/);
  assert.doesNotMatch(result.bots?.reason ?? '', /仅备份元数据|磁盘剩余空间不足/, '不应降级为仅元数据');

  const dir = path.join(dataDir, 'backups', 'daily');
  const tarFile = path.join(dir, `bots-${result.stamp}.tar`);
  const { spawnSync } = await import('node:child_process');
  const out = spawnSync('tar', ['-tf', path.basename(tarFile)], { cwd: dir, encoding: 'utf8' });
  assert.equal(out.status, 0, out.stderr);
  const members = out.stdout.split('\n').filter(Boolean);
  assert.ok(members.includes('bots/b1/SOUL.md'));
  assert.ok(members.includes('bots/b1/home/keep.bin'), 'archive_cap 只排除 uploads，home 要保留');
  assert.equal(members.some((m) => m.includes('/uploads')), false);
});

test('每日空间门估算与 archiveBots 同口径：配额本就只备元数据时按元数据大小估算，不误删旧备份', async () => {
  const dataDir = makeDir('space-estimate-quota-metadata');
  makeDb(path.join(dataDir, 'bot.db'));
  writeSizedFile(path.join(dataDir, 'bots', 'b1', 'SOUL.md'), 64);
  writeSizedFile(path.join(dataDir, 'bots', 'b1', 'home', 'huge.bin'), 2 * GB); // 2 GiB home：不含 uploads 也超 80% 配额
  writeSizedFile(path.join(dataDir, 'bots', 'b1', 'uploads', 'a.bin'), 10 * MB);

  const d0 = stampAt(BASE_MS);
  const d1 = stampAt(BASE_MS + 3600_000);
  seedDailySet(dataDir, d0, 1024 * MB, 1024 * MB); // 2 GiB 旧备份
  seedDailySet(dataDir, d1, 5 * MB, 5 * MB);

  const service = new MaintenanceService({
    dataDir,
    botIds: () => ['b1'],
    quotaMb: () => 1024, // 1 GiB 配额：limitBytes = 0.8 GiB < withoutUploads (~2 GiB) → 本来就只备元数据
    dailyKeep: () => 3,
    now: () => BASE_MS + 10 * 3600_000,
    statfs: () => ({ bavail: 1536, bsize: MB }), // 1.5 GiB：够「元数据归档 + 1 GiB 余量」，不够「2 GiB 树 + 余量」
  });
  const result = await service.runOnce({ force: true });
  assert.equal(result.ok, true, result.error ?? result.note);
  assert.equal(fs.existsSync(path.join(dataDir, 'backups', 'daily', `bot-${d0}.db`)), true, '不得按未排除的大体积文件多删 d0');
  assert.equal(result.removed.some((r) => r.file.includes(d0)), false);

  assert.equal(result.bots?.includesUploads, false);
  assert.match(result.bots?.reason ?? '', /仅备份元数据/);
  assert.match(result.bots?.reason ?? '', /超过配额/);
  assert.doesNotMatch(result.bots?.reason ?? '', /磁盘剩余空间不足|无法完整备份/, '是配额导致仅元数据，不是空间门降级');
});

test('每日空间门：升级进行中不删任何升级备份（完整档与仅元数据档都只清每日备份）', async () => {
  const writeRunningStatus = (dataDir: string) =>
    fs.writeFileSync(
      path.join(dataDir, 'upgrade-status.json'),
      JSON.stringify({
        finished: false,
        pid: process.pid,
        startedAt: Date.now(),
        heartbeatAt: Date.now(),
        current: 'backup',
        steps: [],
      }),
      'utf8',
    );

  // A. 完整档：标记护住 uVerified，更新的未验证副本 uWriting 正在被升级写入/校验。
  // 仅剩 600 MiB（需 1 GiB 余量）：只清每日候选时删 d0（600 MiB）即够。
  const fullDir = makeDir('daily-space-upgrade-running-full');
  const d0 = stampAt(BASE_MS);
  const d1 = stampAt(BASE_MS + 3600_000);
  const uVerified = stampAt(BASE_MS + 2 * 3600_000);
  const uWriting = stampAt(BASE_MS + 3 * 3600_000);
  seedDailySet(fullDir, d0, 300 * MB, 300 * MB);
  seedDailySet(fullDir, d1, 300 * MB, 300 * MB);
  seedUpgradeSet(fullDir, uVerified, 300 * MB, 300 * MB);
  seedUpgradeSet(fullDir, uWriting, 300 * MB, 300 * MB);
  writeVerifiedMarker(fullDir, uVerified);
  writeRunningStatus(fullDir);

  const fullDecision = await prepareDailyBackupSpace({
    dataDir: fullDir,
    targets: [],
    bots: { fullBytes: 0, metadataBytes: 0 },
    statfs: () => ({ bavail: 600, bsize: MB }),
  });
  assert.equal(fullDecision.action, 'proceed');
  assert.equal(fullDecision.mode, 'full');
  assert.deepEqual(
    fullDecision.removedSets.map((s) => `${s.type}:${s.timestamp}`),
    [`daily:${d0}`],
    '完整档只能删旧每日备份，不能删未验证的升级备份 uWriting',
  );
  assert.equal(upgradeDbExists(fullDir, uWriting), true, '升级进行中不得删正在写入/校验的未验证升级备份');
  assert.equal(upgradeDbExists(fullDir, uVerified), true);
  assert.equal(fs.existsSync(path.join(fullDir, 'backups', 'daily', `bot-${d1}.db`)), true);

  // B. 仅元数据档：完整档需 3 GiB（全删每日候选也只有 1100 MiB，完整尝试不删任何文件），
  // 降级后需 1 GiB（剩 500 MiB + 删 d0 的 600 MiB = 1100 MiB 够用），同样不能碰升级备份。
  const metaDir = makeDir('daily-space-upgrade-running-meta');
  seedDailySet(metaDir, d0, 300 * MB, 300 * MB);
  seedDailySet(metaDir, d1, 300 * MB, 300 * MB);
  seedUpgradeSet(metaDir, uVerified, 300 * MB, 300 * MB);
  seedUpgradeSet(metaDir, uWriting, 300 * MB, 300 * MB);
  writeVerifiedMarker(metaDir, uVerified);
  writeRunningStatus(metaDir);

  const metaDecision = await prepareDailyBackupSpace({
    dataDir: metaDir,
    targets: [],
    bots: { fullBytes: 2 * GB, metadataBytes: 0 },
    statfs: () => ({ bavail: 500, bsize: MB }),
  });
  assert.equal(metaDecision.action, 'proceed');
  assert.equal(metaDecision.mode, 'metadata');
  assert.deepEqual(
    metaDecision.removedSets.map((s) => `${s.type}:${s.timestamp}`),
    [`daily:${d0}`],
    '仅元数据档也只能删旧每日备份，不能删未验证的升级备份 uWriting',
  );
  assert.equal(upgradeDbExists(metaDir, uWriting), true, '仅元数据档尝试同样不得删未验证升级备份');
  assert.equal(upgradeDbExists(metaDir, uVerified), true);
  assert.equal(fs.existsSync(path.join(metaDir, 'backups', 'daily', `bot-${d1}.db`)), true);
});

test('每日空间门：同样布置但升级已结束时，仍优先删未验证的升级备份', async () => {
  const dataDir = makeDir('daily-space-upgrade-finished');
  const d0 = stampAt(BASE_MS);
  const d1 = stampAt(BASE_MS + 3600_000);
  const uVerified = stampAt(BASE_MS + 2 * 3600_000);
  const uBad = stampAt(BASE_MS + 3 * 3600_000);
  seedDailySet(dataDir, d0, 300 * MB, 300 * MB);
  seedDailySet(dataDir, d1, 300 * MB, 300 * MB);
  seedUpgradeSet(dataDir, uVerified, 300 * MB, 300 * MB);
  seedUpgradeSet(dataDir, uBad, 300 * MB, 300 * MB);
  writeVerifiedMarker(dataDir, uVerified);
  const now = Date.now();
  fs.writeFileSync(
    path.join(dataDir, 'upgrade-status.json'),
    JSON.stringify({
      finished: true,
      ok: true,
      pid: process.pid,
      startedAt: now,
      heartbeatAt: now,
      finishedAt: now,
      steps: [],
    }),
    'utf8',
  );

  const decision = await prepareDailyBackupSpace({
    dataDir,
    targets: [],
    bots: { fullBytes: 0, metadataBytes: 0 },
    statfs: () => ({ bavail: 600, bsize: MB }),
  });
  assert.equal(decision.action, 'proceed');
  assert.deepEqual(decision.removedSets.map((s) => `${s.type}:${s.timestamp}`), [`upgrade:${uBad}`]);
  assert.equal(upgradeDbExists(dataDir, uBad), false);
  assert.equal(upgradeDbExists(dataDir, uVerified), true);
  assert.equal(fs.existsSync(path.join(dataDir, 'backups', 'daily', `bot-${d0}.db`)), true);
});

test('升级空间门：升级进行中时仍能清理旧的升级备份', async () => {
  const dataDir = makeDir('upgrade-space-upgrade-running');
  const uOld = stampAt(BASE_MS);
  const d0 = stampAt(BASE_MS + 1800_000);
  const d1 = stampAt(BASE_MS + 2700_000);
  const uVerified = stampAt(BASE_MS + 3600_000);
  seedUpgradeSet(dataDir, uOld, 300 * MB, 300 * MB);
  seedDailySet(dataDir, d0, 300 * MB, 300 * MB);
  seedDailySet(dataDir, d1, 300 * MB, 300 * MB);
  seedUpgradeSet(dataDir, uVerified, 300 * MB, 300 * MB);
  writeVerifiedMarker(dataDir, uVerified);
  const now = Date.now();
  fs.writeFileSync(
    path.join(dataDir, 'upgrade-status.json'),
    JSON.stringify({
      finished: false,
      pid: process.pid,
      startedAt: now,
      heartbeatAt: now,
      current: 'backup',
      steps: [],
    }),
    'utf8',
  );

  const decision = await prepareUpgradeBackupSpace({
    dataDir,
    targets: [],
    statfs: () => ({ bavail: 800, bsize: MB }),
  });
  assert.equal(decision.ok, true);
  assert.deepEqual(decision.removedSets.map((s) => `${s.type}:${s.timestamp}`), [`upgrade:${uOld}`]);
  assert.equal(upgradeDbExists(dataDir, uOld), false);
  assert.equal(upgradeDbExists(dataDir, uVerified), true);
  assert.equal(fs.existsSync(path.join(dataDir, 'backups', 'daily', `bot-${d0}.db`)), true);
});

test('导入前备份目录含未知子目录时拒绝删除（#1229）：内容原样保留并提示手动清理；纯普通文件目录仍可删', async () => {
  const dataDir = makeDir('import-unrecognized-subdir');
  const dirtyStamp = stampAt(BASE_MS + 20 * 3600_000);
  const dirtyDir = path.join(dataDir, 'backups', `import-${dirtyStamp}`);
  writeSizedFile(path.join(dirtyDir, 'bot.db'), 400);
  writeSizedFile(path.join(dirtyDir, 'manifest.json'), 100);
  writeSizedFile(path.join(dirtyDir, 'notes', 'log.txt'), 1000);

  const cleanStamp = stampAt(BASE_MS + 21 * 3600_000);
  const cleanDir = path.join(dataDir, 'backups', `import-${cleanStamp}`);
  writeSizedFile(path.join(cleanDir, 'bot.db'), 300);
  writeSizedFile(path.join(cleanDir, 'manifest.json'), 80);

  const beforeDirty = snapshotTree(dirtyDir);
  const { app, del } = makeBackupsApp(dataDir, {
    statfs: () => ({ bavail: 10, bsize: GB }),
    isBackupRunning: () => false,
    isUpgradeRunning: () => false,
  });

  const listBody = (await (await app.request('/api/system/backups')).json()) as {
    backups: Array<{ type: string; timestamp: string; bytes: number; hasUnrecognized?: boolean }>;
    otherBytes: number;
    otherCount: number;
  };
  const dirtyItem = listBody.backups.find((b) => b.type === 'import' && b.timestamp === dirtyStamp);
  const cleanItem = listBody.backups.find((b) => b.type === 'import' && b.timestamp === cleanStamp);
  assert.ok(dirtyItem);
  assert.ok(cleanItem);
  assert.equal(dirtyItem!.bytes, 500, '顶层普通文件共 500 字节');
  assert.equal(dirtyItem!.hasUnrecognized, true, '含子目录的导入备份须标注 hasUnrecognized');
  assert.equal(cleanItem!.hasUnrecognized, undefined, '纯普通文件导入备份不标注 hasUnrecognized');
  assert.equal(listBody.otherBytes, 1000);
  assert.equal(listBody.otherCount, 1);

  const refuseRes = await del({ type: 'import', timestamp: dirtyStamp });
  assert.equal(refuseRes.status, 409);
  const refuseBody = (await refuseRes.json()) as { code?: string; error?: string };
  assert.equal(refuseBody.code, 'backup_has_unrecognized');
  assert.match(refuseBody.error ?? '', /未识别内容/);
  assert.match(refuseBody.error ?? '', /手动清理/);
  assert.deepEqual(snapshotTree(dirtyDir), beforeDirty, '拒绝删除后目录与所有文件必须原样保留');

  const okRes = await del({ type: 'import', timestamp: cleanStamp });
  assert.equal(okRes.status, 200);
  const okBody = (await okRes.json()) as { ok: boolean; removedFiles: number; removedBytes: number };
  assert.equal(okBody.ok, true);
  assert.equal(okBody.removedFiles, 2);
  assert.equal(okBody.removedBytes, 380);
  assert.equal(fs.existsSync(cleanDir), false, '纯普通文件的导入备份应照常整目录删掉');
});

test('导入前备份含非普通文件（FIFO）或软链时标注 hasUnrecognized 并拒绝删除、零改动（#1229）', async () => {
  const dataDir = makeDir('import-fifo-symlink');
  const victimDir = makeDir('import-fifo-symlink-victim');
  const victimFile = path.join(victimDir, 'precious.txt');
  fs.writeFileSync(victimFile, 'do-not-touch', 'utf8');

  const fifoStamp = stampAt(BASE_MS + 22 * 3600_000);
  const fifoDir = path.join(dataDir, 'backups', `import-${fifoStamp}`);
  writeSizedFile(path.join(fifoDir, 'bot.db'), 400);
  writeSizedFile(path.join(fifoDir, 'manifest.json'), 100);
  const fifoPath = path.join(fifoDir, 'pipe.fifo');
  execFileSync('mkfifo', [fifoPath]);

  const symStamp = stampAt(BASE_MS + 23 * 3600_000);
  const symDir = path.join(dataDir, 'backups', `import-${symStamp}`);
  writeSizedFile(path.join(symDir, 'bot.db'), 200);
  writeSizedFile(path.join(symDir, 'manifest.json'), 50);
  const innerLink = path.join(symDir, 'sneaky-link');
  fs.symlinkSync(victimFile, innerLink);

  const beforeFifo = snapshotTree(fifoDir);
  const beforeSym = snapshotTree(symDir);
  const expectedOtherBytes = fs.lstatSync(fifoPath).size + fs.lstatSync(innerLink).size;

  const { app, del } = makeBackupsApp(dataDir, {
    statfs: () => ({ bavail: 10, bsize: GB }),
    isBackupRunning: () => false,
    isUpgradeRunning: () => false,
  });
  const listBody = (await (await app.request('/api/system/backups')).json()) as {
    backups: Array<{
      type: string;
      timestamp: string;
      bytes: number;
      hasUnrecognized?: boolean;
      files: Array<{ name: string; bytes: number }>;
    }>;
    otherBytes: number;
    otherCount: number;
  };
  for (const [stamp, bytes] of [
    [fifoStamp, 500],
    [symStamp, 250],
  ] as const) {
    const item = listBody.backups.find((b) => b.type === 'import' && b.timestamp === stamp);
    assert.ok(item);
    assert.equal(item!.hasUnrecognized, true);
    assert.equal(item!.bytes, bytes, 'bytes 只统计顶层普通文件');
    assert.deepEqual(
      item!.files.map((f) => f.name).sort(),
      ['bot.db', 'manifest.json'],
    );
  }
  assert.equal(listBody.otherCount, 2, 'FIFO 与软链各占 1 个「其它」条目');
  assert.equal(listBody.otherBytes, expectedOtherBytes);

  const fifoRes = await del({ type: 'import', timestamp: fifoStamp });
  assert.equal(fifoRes.status, 409);
  assert.equal(((await fifoRes.json()) as { code?: string }).code, 'backup_has_unrecognized');

  const symRes = await del({ type: 'import', timestamp: symStamp });
  assert.equal(symRes.status, 400);
  assert.equal(((await symRes.json()) as { code?: string }).code, 'backup_symlink');

  assert.deepEqual(snapshotTree(fifoDir), beforeFifo, '含 FIFO 的目录一个文件都不能动');
  assert.deepEqual(snapshotTree(symDir), beforeSym, '含软链的目录连普通文件都不能动');
  assert.equal(fs.lstatSync(fifoPath).isFIFO(), true);
  assert.equal(fs.lstatSync(innerLink).isSymbolicLink(), true);
  assert.equal(fs.readFileSync(victimFile, 'utf8'), 'do-not-touch', '软链目标绝不受影响');
});

test('坏备份名单：最多保留 200 条、去重、拒绝非法 stamp、损坏 JSON 下次写入自愈且无 .tmp 残留（#1228）', async () => {
  const {
    UPGRADE_FAILED_MARKER_FILE,
    readFailedUpgradeBackupStamps,
    scanBackups,
    writeFailedUpgradeBackupStamp,
  } = await import('../src/runtime/backup-inventory.js');

  const dataDir = makeDir('failed-marker-cap');
  const stamps = Array.from({ length: 205 }, (_, i) => stampAt(BASE_MS + i * 60_000));
  for (const s of stamps) writeFailedUpgradeBackupStamp(dataDir, s);

  const stored = readFailedUpgradeBackupStamps(dataDir);
  assert.equal(stored.size, 200, '最多保留最近 200 条');
  for (const old of stamps.slice(0, 5)) assert.equal(stored.has(old), false, `最早淘汰的 ${old} 不应保留`);
  for (const keep of stamps.slice(5)) assert.equal(stored.has(keep), true, `最近 200 条中的 ${keep} 必须保留`);
  assert.deepEqual(fs.readdirSync(path.join(dataDir, 'backups')), [UPGRADE_FAILED_MARKER_FILE], '原子写不留 .tmp');

  const scan = scanBackups(dataDir);
  assert.equal(scan.otherCount, 0);
  assert.equal(scan.otherBytes, 0);
  assert.equal(scan.sets.length, 0);

  writeFailedUpgradeBackupStamp(dataDir, '../../outside');
  writeFailedUpgradeBackupStamp(dataDir, '2026-13-99T99-99-99-999Z');
  assert.equal(readFailedUpgradeBackupStamps(dataDir).size, 200, '非法 stamp 不写入');

  const markerFile = path.join(dataDir, 'backups', UPGRADE_FAILED_MARKER_FILE);
  fs.writeFileSync(markerFile, '{broken-json', 'utf8');
  assert.equal(readFailedUpgradeBackupStamps(dataDir).size, 0);
  writeFailedUpgradeBackupStamp(dataDir, stamps[100]!);
  assert.deepEqual([...readFailedUpgradeBackupStamps(dataDir)], [stamps[100]], '损坏名单在下次写入时原子重建');
});
