import assert from 'node:assert/strict';
import child_process from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { after } from 'node:test';
import { Hono } from 'hono';
import type { RunUpgradeOptions } from '../src/ops/upgrade/options.js';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-upg-bk-mgr-'));
const DEFAULT_DATA_DIR = path.join(ROOT, 'process-default-data');
process.env.PI_BOT_DATA = DEFAULT_DATA_DIR;
process.env.PI_BOT_TEST = '1';
process.env.PI_BOT_NO_SERVE = '1';
delete process.env.PI_BOT_LIVE_DIR;
delete process.env.PI_BOT_UPGRADE_LOG_FILE;

const { DEFAULT_UPGRADE_BACKUP_KEEP } = await import('../src/contracts/backup.js');
const { getSpec } = await import('../src/domain/settings.js');
const { writeYaml } = await import('../src/util/files.js');
const { BACKUP_KEEP, backupDatabases, backupDatabasesSync, backupStamp } = await import('../src/ops/upgrade-guard.js');
const { runUpgrade } = await import('../src/cli/update.js');
const { estimateDatabasesBytes, safetyMarginBytes, formatSpaceBytes, cleanupUpgradeStampFiles } = await import(
  '../src/runtime/backup-space.js'
);
const { registerBackups } = await import('../src/routes/backups.js');
const { writeFailedUpgradeBackupStamp, writeVerifiedUpgradeBackupMarker } = await import('../src/runtime/backup-inventory.js');

after(() => {
  fs.rmSync(ROOT, { recursive: true, force: true });
});

const MB = 1024 * 1024;
const GB = 1024 * 1024 * 1024;
const BASE_MS = Date.parse('2026-12-20T00:00:00.000Z');
const FAKE_SHA = '0123456789abcdef0123456789abcdef01234567';

function makeDir(name: string): string {
  return fs.mkdtempSync(path.join(ROOT, `${name}-`));
}

function stampAt(ms: number): string {
  return backupStamp(ms);
}

function makeTargetDir(name: string): string {
  const dir = makeDir(name);
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'pi-bot', version: '0.2.0' }), 'utf8');
  return dir;
}

function makeDb(file: string, rows = 3): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  try {
    db.exec('CREATE TABLE IF NOT EXISTS t (id INTEGER PRIMARY KEY, note TEXT)');
    for (let i = 0; i < rows; i += 1) db.prepare('INSERT INTO t (note) VALUES (?)').run(`row-${i}`);
  } finally {
    db.close();
  }
}

function writeSparse(file: string, bytes: number): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '');
  fs.truncateSync(file, bytes);
}

function seedFlatSet(dataDir: string, stamp: string, bytes = 1024, withRuntime = false): string[] {
  const dir = path.join(dataDir, 'backups');
  const names = [`bot-${stamp}.db`];
  if (withRuntime) names.push(`runtime-${stamp}.db`);
  for (const name of names) writeSparse(path.join(dir, name), bytes);
  return names;
}

function flatDbFiles(dataDir: string): string[] {
  const dir = path.join(dataDir, 'backups');
  return fs
    .readdirSync(dir)
    .filter((name) => name.endsWith('.db') && fs.lstatSync(path.join(dir, name)).isFile())
    .sort();
}

function distinctStampsOf(files: readonly string[]): string[] {
  return [...new Set(files.map((name) => /-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)/.exec(name)?.[1] ?? name))].sort();
}

function readUpgradeStatus(dataDir: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(path.join(dataDir, 'upgrade-status.json'), 'utf8')) as Record<string, unknown>;
}

function makeBackupsRoute(dataDir: string) {
  const app = new Hono();
  registerBackups(app, { dataDir, statfs: () => ({ bavail: 10, bsize: GB }) });
  return (type: string, timestamp: string) =>
    app.request('/api/system/backups', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type, timestamp }),
    });
}

function baseOptions(targetDir: string, dataDir: string, over: Partial<RunUpgradeOptions> = {}): RunUpgradeOptions {
  return {
    targetDir,
    dataDir,
    skipPull: true,
    skipTypecheck: true,
    skipBuild: true,
    skipRestart: false,
    skipHealthProbe: true,
    execGit: () => ({ code: 0, stdout: FAKE_SHA, stderr: '' }),
    runCommand: async () => ({ code: 0, stdout: 'ok', stderr: '' }),
    restartService: async () => ({ ok: true, message: 'restarted' }),
    verifyBackupChild: async () => ({ ok: true }),
    writeStatus: true,
    writeLog: true,
    ...over,
  };
}

// ---------------------------------------------------------------- 1. BACKUP_KEEP 常量共用与非升级调用方

test('BACKUP_KEEP 默认 1 与设置默认值共用常量；未传 keep 的同步/异步调用只清 backups/ 扁平旧集，不动导入前/每日/retention 子目录', async () => {
  assert.equal(DEFAULT_UPGRADE_BACKUP_KEEP, 1);
  assert.equal(BACKUP_KEEP, DEFAULT_UPGRADE_BACKUP_KEEP, 'BACKUP_KEEP 必须直接等于 DEFAULT_UPGRADE_BACKUP_KEEP');
  assert.equal(getSpec('backup.upgradeKeep')?.default, BACKUP_KEEP, '设置默认值与 BACKUP_KEEP 同源');

  const dataDir = makeDir('no-explicit-keep-callers');
  makeDb(path.join(dataDir, 'bot.db'));
  makeDb(path.join(dataDir, 'runtime.db'));

  const oldStamp = stampAt(BASE_MS);
  seedFlatSet(dataDir, oldStamp, 1024, true); // 同一 backups/ 下的旧扁平升级集（会被默认 keep=1 清掉）

  // 同目录下的导入前备份（唯一一份好备份）与 daily/retention 子目录：绝不能被 pruneBackups 误删。
  const importStamp = stampAt(BASE_MS - 3600_000);
  const importDir = path.join(dataDir, 'backups', `import-${importStamp}`);
  fs.mkdirSync(importDir, { recursive: true });
  fs.writeFileSync(path.join(importDir, 'manifest.json'), '{"version":1}', 'utf8');
  makeDb(path.join(importDir, 'bot.db'), 7);
  const dailyDir = path.join(dataDir, 'backups', 'daily');
  const retentionDir = path.join(dataDir, 'backups', 'retention');
  fs.mkdirSync(dailyDir, { recursive: true });
  fs.mkdirSync(retentionDir, { recursive: true });
  fs.writeFileSync(path.join(dailyDir, `bot-${oldStamp}.db`), 'daily-keep');
  fs.writeFileSync(path.join(retentionDir, `bot-${oldStamp}.db`), 'retention-keep');

  // 1) 同步调用（注释中的迁移 CLI 形态）不传 keep：keep 变成 1，但导入前目录分毫不动。
  const syncReport = backupDatabasesSync({ dataDir, now: () => BASE_MS + 10 * 3600_000 });
  assert.equal(syncReport.kept, 1);
  assert.deepEqual(syncReport.removed.map((f) => path.basename(f)).sort(), [`bot-${oldStamp}.db`, `runtime-${oldStamp}.db`].sort());
  assert.equal(fs.existsSync(importDir), true, '导入前备份目录绝不能被误删');
  assert.equal(fs.readFileSync(path.join(importDir, 'manifest.json'), 'utf8'), '{"version":1}');
  assert.equal(fs.readFileSync(path.join(dailyDir, `bot-${oldStamp}.db`), 'utf8'), 'daily-keep');
  assert.equal(fs.readFileSync(path.join(retentionDir, `bot-${oldStamp}.db`), 'utf8'), 'retention-keep');

  // 2) 异步 backupDatabases 不传 keep：同样只留最新 1 份扁平集，导入前目录依然完好。
  const asyncReport = await backupDatabases({ dataDir, now: () => BASE_MS + 11 * 3600_000 });
  assert.equal(asyncReport.kept, 1);
  assert.deepEqual(flatDbFiles(dataDir), asyncReport.files.map((f) => path.basename(f.file)).sort());
  assert.equal(distinctStampsOf(flatDbFiles(dataDir)).length, 1);
  assert.deepEqual(distinctStampsOf(flatDbFiles(dataDir)), [asyncReport.stamp]);
  assert.equal(fs.existsSync(importDir), true);
  assert.equal(fs.existsSync(path.join(importDir, 'bot.db')), true);
});

// ---------------------------------------------------------------- 2. 空间不够：零 git、不重启、GB/MB 提示

test('runUpgrade 空间不够（有可删旧备份但仍不够）：addStep(backup,false) 后 finish(false)，零 git 调用、不重启，提示 GB/MB', async () => {
  const targetDir = makeTargetDir('space-abort-target');
  const dataDir = makeDir('space-abort-data');
  makeDb(path.join(dataDir, 'bot.db'));

  // 仅 s0 标记为校验失败可删（150 MiB），s1/s2 无已校验标记来历不明受保护；当前剩余 100 MiB → 最多可清理到 250 MiB。
  const s0 = stampAt(BASE_MS);
  const s1 = stampAt(BASE_MS + 3600_000);
  const s2 = stampAt(BASE_MS + 2 * 3600_000);
  seedFlatSet(dataDir, s0, 150 * MB);
  seedFlatSet(dataDir, s1, 150 * MB);
  seedFlatSet(dataDir, s2, 50 * MB);
  writeFailedUpgradeBackupStamp(dataDir, s0);
  const backupsDir = path.join(dataDir, 'backups');
  const before = fs.readdirSync(backupsDir).sort();

  const expectedNeeded = (() => {
    const est = estimateDatabasesBytes(dataDir, ['bot.db']);
    return est + safetyMarginBytes(est);
  })();
  const expectedShortfallText = formatSpaceBytes(expectedNeeded - 250 * MB);

  const gitCalls: string[] = [];
  const commandCalls: string[] = [];
  let restarts = 0;
  let stops = 0;
  let probes = 0;

  const res = await runUpgrade(
    baseOptions(targetDir, dataDir, {
      skipPreflight: false,
      skipPull: false, // 故意不 skipPull：证明空间门失败在任何 git pull/fetch 之前
      skipTypecheck: false,
      skipBuild: false,
      skipRestart: false,
      statfs: () => ({ bavail: 100, bsize: MB }),
      execGit: (args) => {
        gitCalls.push(args.join(' '));
        return { code: 0, stdout: FAKE_SHA, stderr: '' };
      },
      runCommand: async (cmd, args) => {
        commandCalls.push(`${cmd} ${args.join(' ')}`);
        return { code: 0, stdout: 'ok', stderr: '' };
      },
      restartService: async () => {
        restarts += 1;
        return { ok: true, message: 'restarted' };
      },
      stopService: async () => {
        stops += 1;
        return { ok: true, message: 'stopped' };
      },
      probeHealth: async () => {
        probes += 1;
        return { ok: true, status: 200, waitedMs: 0 } as never;
      },
    }),
  );

  assert.equal(res.ok, false);
  assert.equal(res.finished, true);
  assert.deepEqual(gitCalls, [], '空间不够中止时不得执行任何 git 命令（连 rev-parse / fetch 都不行）');
  assert.equal(restarts, 0, '不得重启服务');
  assert.equal(stops, 0);
  assert.deepEqual(commandCalls, [], '不得执行 npm ci / typecheck / build 等外部命令');
  assert.equal(probes, 0);

  const backupSteps = res.steps.filter((s) => s.step === 'backup');
  assert.equal(backupSteps.length, 1);
  assert.equal(backupSteps[0]!.ok, false, '必须 addStep("backup", false, …)');
  assert.equal(res.message, backupSteps[0]!.message);
  assert.match(backupSteps[0]!.message, /代码未改动/);
  assert.match(backupSteps[0]!.message, /需要 [\d.]+ GB（含安全余量 1 GB）/);
  assert.match(backupSteps[0]!.message, /当前磁盘剩余 100 MB/);
  assert.match(backupSteps[0]!.message, /最多可清理到 250 MB/);
  assert.ok(
    backupSteps[0]!.message.includes(`还差 ${expectedShortfallText}`),
    `还差多少应与缺口一致：期望 ${expectedShortfallText}，实际 ${backupSteps[0]!.message}`,
  );
  assert.doesNotMatch(backupSteps[0]!.message, /\d+\s*字节/, '提示不得使用原始字节数');
  assert.ok(!res.steps.some((s) => ['pull', 'verify', 'deps', 'restart'].includes(s.step)), '不得进入 pull/verify/deps/restart');

  assert.deepEqual(fs.readdirSync(backupsDir).sort(), before, '空间门一份旧备份都不该删');
  const status = readUpgradeStatus(dataDir);
  assert.equal(status.finished, true);
  assert.equal(status.ok, false);
  const logText = fs.readFileSync(path.join(targetDir, 'scratch', String(status.logFile)), 'utf8');
  assert.match(logText, /\[backup\] FAIL/);
  assert.match(logText, /最多可清理到 250 MB/);
});

// ---------------------------------------------------------------- 3. 空间门删旧腾空间写日志与步骤说明；设置 2 / 显式覆盖

test('空间门为腾空间删除旧备份：backup 步骤说明与升级日志都写明删了哪些；设置为 2 时升级后保留 2 份且按升级 dataDir 读取', async () => {
  // 进程默认目录放一份相反设置（upgradeKeep=5），验证读的是升级 dataDir 而非进程默认目录。
  writeYaml(path.join(DEFAULT_DATA_DIR, 'settings.yaml'), { keys: { 'backup.upgradeKeep': 5 } });

  const targetDir = makeTargetDir('space-clean-step-target');
  const dataDir = makeDir('space-clean-step-data');
  makeDb(path.join(dataDir, 'bot.db'));
  writeYaml(path.join(dataDir, 'settings.yaml'), { keys: { 'backup.upgradeKeep': 2 } });

  // u3 有已校验标记受保护，u1 最旧 800 MiB（可删），u2 20 MiB（可删但本次不用删它就够了）。
  // 当前剩余 300 MiB：删 u1 后 1100 MiB ≥ 需求（约 1 GiB），随即停手。
  const u1 = stampAt(BASE_MS);
  const u2 = stampAt(BASE_MS + 3600_000);
  const u3 = stampAt(BASE_MS + 2 * 3600_000);
  seedFlatSet(dataDir, u1, 800 * MB);
  seedFlatSet(dataDir, u2, 20 * MB);
  seedFlatSet(dataDir, u3, 20 * MB);
  writeVerifiedUpgradeBackupMarker(dataDir, u3);

  let seenDuringVerify: Record<string, boolean> | null = null;
  const res = await runUpgrade(
    baseOptions(targetDir, dataDir, {
      skipRestart: true,
      statfs: () => ({ bavail: 300, bsize: MB }),
      verifyBackupChild: async () => {
        // 后台校验开始时（尚未 prune 旧份数）：空间门应已删掉 u1，而 u2、u3 仍在。
        seenDuringVerify = {
          u1: fs.existsSync(path.join(dataDir, 'backups', `bot-${u1}.db`)),
          u2: fs.existsSync(path.join(dataDir, 'backups', `bot-${u2}.db`)),
          u3: fs.existsSync(path.join(dataDir, 'backups', `bot-${u3}.db`)),
        };
        return { ok: true };
      },
    }),
  );

  assert.equal(res.ok, true, res.message);
  assert.deepEqual(seenDuringVerify, { u1: false, u2: true, u3: true }, '空间门应只删 u1 腾空间，u2/u3 在校验前未被空间门删');

  const backupStep = res.steps.find((s) => s.step === 'backup');
  assert.ok(backupStep?.ok);
  assert.match(backupStep!.message, /为腾出磁盘空间已先删除 1 份旧备份/);
  assert.ok(backupStep!.message.includes(u1), 'backup 步骤说明必须写明被空间门删掉的旧备份时间戳');
  assert.ok(backupStep!.message.includes(`bot-${u1}.db`), 'backup 步骤说明必须写明删除的文件名');

  const logText = fs.readFileSync(path.join(targetDir, 'scratch', String(res.logFile)), 'utf8');
  assert.ok(logText.includes(`bot-${u1}.db`), '升级日志必须写明空间门删了哪些文件');
  assert.match(logText, /为腾出磁盘空间先删除 1 份旧备份/);
  assert.match(logText, /腾出磁盘空间/);

  // 空间门删了 u1 后剩 u2、u3 两份旧集 + 新集 = 3 份；设置 upgradeKeep=2 → 校验通过后保留最新 2 份（新集 + u3）。
  assert.equal(res.backup?.kept, 2, 'keep 必须来自升级 dataDir 的 backup.upgradeKeep=2（而不是默认目录的 5）');
  assert.deepEqual(distinctStampsOf(flatDbFiles(dataDir)), [u3, res.backup!.stamp].sort());
  assert.match(res.steps.find((s) => s.step === 'verify')?.message ?? '', /保留最近 2 份/);

  // options.keepBackups 有值时优先于设置：显式传 3 → 再跑一轮后保留 3 份。
  seedFlatSet(dataDir, stampAt(BASE_MS - 7200_000), 1024); // 再补一份更老备份，配合新集共 4 份验证 keep=3
  const resOverride = await runUpgrade(
    baseOptions(targetDir, dataDir, {
      keepBackups: 3,
      skipRestart: true,
      statfs: () => ({ bavail: 50, bsize: GB }), // 空间充足，不再触发空间门删旧
    }),
  );
  assert.equal(resOverride.ok, true, resOverride.message);
  assert.equal(resOverride.backup?.kept, 3, 'options.keepBackups 显式传值优先于设置');
  assert.equal(distinctStampsOf(flatDbFiles(dataDir)).length, 3);
});

test('默认 upgradeKeep=1（未配置时）：旧备份在新备份校验通过前仍在，校验通过后才清理到 1 份', async () => {
  const targetDir = makeTargetDir('default-one-target');
  const dataDir = makeDir('default-one-data');
  makeDb(path.join(dataDir, 'bot.db'));

  const old1 = stampAt(BASE_MS);
  const old2 = stampAt(BASE_MS + 3600_000);
  seedFlatSet(dataDir, old1, 1024);
  seedFlatSet(dataDir, old2, 1024);

  let verifyStarted = false;
  let verifyResolved = false;
  let releaseVerify!: () => void;
  const verifyGate = new Promise<void>((resolve) => {
    releaseVerify = resolve;
  });
  let checkedDuringVerify = false;
  let restartSawOnlyNew = false;

  const res = await runUpgrade(
    baseOptions(targetDir, dataDir, {
      skipTypecheck: false,
      verifyBackupChild: async () => {
        verifyStarted = true;
        await verifyGate;
        verifyResolved = true;
        return { ok: true };
      },
      runCommand: async () => {
        // typecheck 在后台 verify 尚未放行时执行：此刻校验未完成、未通过，prune 绝不能已发生。
        assert.equal(verifyStarted, true, '后台校验已启动');
        assert.equal(verifyResolved, false, '测试前提：此刻后台校验仍在进行、尚未通过');
        assert.equal(fs.existsSync(path.join(dataDir, 'backups', `bot-${old1}.db`)), true, '校验通过前旧备份 old1 必须还在');
        assert.equal(fs.existsSync(path.join(dataDir, 'backups', `bot-${old2}.db`)), true, '校验通过前旧备份 old2 必须还在');
        checkedDuringVerify = true;
        releaseVerify();
        return { code: 0, stdout: 'ok', stderr: '' };
      },
      restartService: async () => {
        // restart 前已等校验通过并完成 prune（默认 1 → 只剩本次新集一份）。
        restartSawOnlyNew = distinctStampsOf(flatDbFiles(dataDir)).length === 1 && verifyResolved;
        return { ok: true, message: 'restarted' };
      },
    }),
  );

  assert.equal(res.ok, true, res.message);
  assert.equal(checkedDuringVerify, true);
  assert.equal(restartSawOnlyNew, true, 'restart 前校验已通过且旧份数已按 1 清理');
  assert.equal(res.backup?.kept, 1);
  assert.equal(res.backup?.removed.length, 2, '两份旧升级备份都应在校验通过后被 prune');
  assert.deepEqual(distinctStampsOf(flatDbFiles(dataDir)), [res.backup!.stamp]);
});

// ---------------------------------------------------------------- 4. 复制中途失败：真实 stamp 清理、旧备份不动、零 git/重启

test('复制中途 ENOSPC 失败：按本轮真实 stamp（时钟递增不串轮）清理半截与部分副本，旧备份全留，零 git/重启', async () => {
  const targetDir = makeTargetDir('copy-fail-target');
  const dataDir = makeDir('copy-fail-data');
  makeDb(path.join(dataDir, 'bot.db'));
  makeDb(path.join(dataDir, 'runtime.db'));

  const old1 = stampAt(BASE_MS);
  const old2 = stampAt(BASE_MS + 3600_000);
  seedFlatSet(dataDir, old1, 2048, true);
  seedFlatSet(dataDir, old2, 2048, true);
  const oldFilesBefore = flatDbFiles(dataDir);
  assert.equal(oldFilesBefore.length, 4);

  // 每次调用 now() 都前进 1 秒：若清理逻辑在 catch 里重新取 now() 生成 stamp，必然算错 stamp 删不掉半截文件。
  let tick = 0;
  const now = () => BASE_MS + 10 * 3600_000 + (tick++) * 1000;
  let vacuumCalls = 0;
  const gitCalls: string[] = [];
  let restarts = 0;

  const res = await runUpgrade(
    baseOptions(targetDir, dataDir, {
      skipPull: false,
      now,
      vacuum: async (_source, target) => {
        vacuumCalls += 1;
        if (vacuumCalls === 1) {
          // 第一个库已写完（但整轮未完成，失败时不应留下半截套）。
          fs.writeFileSync(target, Buffer.alloc(4096, 1));
          return { bytes: 4096 };
        }
        // 第二个库写到一半 ENOSPC（子进程被杀时留下的半截文件，vacuum promise 直接 reject）。
        fs.writeFileSync(target, Buffer.alloc(777, 2));
        throw new Error('ENOSPC: no space left on device, write');
      },
      execGit: (args) => {
        gitCalls.push(args.join(' '));
        return { code: 0, stdout: FAKE_SHA, stderr: '' };
      },
      restartService: async () => {
        restarts += 1;
        return { ok: true, message: 'should not restart' };
      },
    }),
  );

  assert.equal(vacuumCalls, 2, '必须在第二个库复制中途失败');
  assert.equal(res.ok, false);
  assert.equal(res.finished, true);
  assert.match(res.message, /备份失败，已中止升级/);
  assert.match(res.message, /ENOSPC/);
  assert.deepEqual(gitCalls, [], '复制失败早于任何 git 调用');
  assert.equal(restarts, 0);

  // 本轮所有文件（第一个库完整副本 + 第二个库半截文件）全部清掉；两份旧备份（即使默认 keep=1）一个不动。
  assert.deepEqual(flatDbFiles(dataDir), oldFilesBefore, '失败后不得残留本轮任何文件，也不得删掉旧的好备份');
  assert.match(res.message, /已按本轮 stamp \d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z 清理残留\/未完成备份文件 2 个/);
  assert.equal(res.steps.filter((s) => s.step === 'backup' && !s.ok).length, 1);
  assert.ok(!res.steps.some((s) => ['pull', 'verify'].includes(s.step)), '复制失败后不得启动后台校验或 git pull');
});

test('cleanupUpgradeStampFiles：匹配 stamp（含 -1 后缀），不动其它 stamp 与符号链接目标', () => {
  const dataDir = makeDir('stamp-clean-unit');
  const dir = path.join(dataDir, 'backups');
  const stamp = '2026-12-20T08-00-00-000Z';
  writeSparse(path.join(dir, `bot-${stamp}.db`), 100);
  writeSparse(path.join(dir, `bot-${stamp}-1.db`), 100);
  writeSparse(path.join(dir, `bot-${stamp}-suffix-not-db.txt`), 100);
  writeSparse(path.join(dir, 'bot-2026-12-20T07-00-00-000Z.db'), 100);
  const victim = path.join(dataDir, 'victim.txt');
  fs.writeFileSync(victim, 'do-not-touch');
  fs.symlinkSync(victim, path.join(dir, `extra-${stamp}.db`));

  const removed = cleanupUpgradeStampFiles(dir, stamp).sort();
  assert.deepEqual(removed, [`bot-${stamp}-1.db`, `bot-${stamp}.db`].sort());
  assert.deepEqual(fs.readdirSync(dir).sort(), [`bot-2026-12-20T07-00-00-000Z.db`, `bot-${stamp}-suffix-not-db.txt`, `extra-${stamp}.db`].sort());
  assert.equal(fs.readFileSync(victim, 'utf8'), 'do-not-touch');
});

// ---------------------------------------------------------------- 5. 升级进行中判断与 #1225 后 upgrade-status.json 一致

test('删除接口升级忙态：真实 tracker 写出的 upgrade-status.json 运行中 409、finished:true 后放行', async () => {
  const targetDir = makeTargetDir('status-live-target');
  const dataDir = makeDir('status-live-data');
  makeDb(path.join(dataDir, 'bot.db'));
  const oldStamp = stampAt(BASE_MS);
  seedFlatSet(dataDir, oldStamp, 1024);
  const del = makeBackupsRoute(dataDir);

  let restartStarted!: () => void;
  const atRestart = new Promise<void>((resolve) => {
    restartStarted = resolve;
  });
  let releaseRestart!: () => void;
  const restartGate = new Promise<void>((resolve) => {
    releaseRestart = resolve;
  });

  const upgradePromise = runUpgrade(
    baseOptions(targetDir, dataDir, {
      skipBackup: true, // 本用例专测状态文件格式与忙态判断
      restartService: async () => {
        restartStarted();
        await restartGate;
        return { ok: true, message: 'restarted' };
      },
    }),
  );

  try {
    await atRestart;
    // 读盘上真实由 #1225 tracker 写出的文件。
    const runningStatus = readUpgradeStatus(dataDir);
    assert.equal(runningStatus.finished, false);
    assert.equal(runningStatus.pid, process.pid);
    assert.equal(typeof runningStatus.startedAt, 'number');

    const during = await del('upgrade', oldStamp);
    assert.equal(during.status, 409);
    assert.equal(((await during.json()) as { code?: string }).code, 'upgrade_in_progress');

    releaseRestart();
    const finished = await upgradePromise;
    assert.equal(finished.ok, true, finished.message);
    assert.equal(readUpgradeStatus(dataDir).finished, true);

    const afterRun = await del('upgrade', oldStamp);
    assert.equal(afterRun.status, 200, '升级结束后应立即恢复允许删除');
  } finally {
    releaseRestart();
    await upgradePromise.catch(() => {});
  }
});

test('删除接口升级忙态：脱钩/子进程 pid 活着时 409，进程死后即使 finished 仍为 false 也立即放行；陈旧状态不永久挡删', async (t) => {
  const dataDir = makeDir('status-dead-pid-data');
  const s1 = stampAt(BASE_MS);
  seedFlatSet(dataDir, s1, 1024);
  const del = makeBackupsRoute(dataDir);

  // 1) 模拟脱钩子进程写下的运行状态（pid 指向真实存活子进程，finished:false）。
  const child = child_process.spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  });
  await once(child, 'spawn');
  const childPid = child.pid!;
  fs.writeFileSync(
    path.join(dataDir, 'upgrade-status.json'),
    JSON.stringify({ ok: false, message: '', finished: false, startedAt: Date.now(), heartbeatAt: Date.now(), pid: childPid, current: 'backup', steps: [] }),
    'utf8',
  );

  const during = await del('upgrade', s1);
  assert.equal(during.status, 409, '子进程 pid 仍存活时必须拒绝删除');
  assert.equal(fs.existsSync(path.join(dataDir, 'backups', `bot-${s1}.db`)), true);

  // 2) 进程被杀：文件仍是 finished:false 且时间戳很新，但 pid 已死 → 绝不能永久挡住删除。
  child.kill('SIGKILL');
  await once(child, 'exit');
  assert.equal(readUpgradeStatus(dataDir).finished, false);

  const afterDeath = await del('upgrade', s1);
  assert.equal(afterDeath.status, 200, '升级进程已死后不得继续拒绝删除');
  assert.equal(fs.existsSync(path.join(dataDir, 'backups', `bot-${s1}.db`)), false);

  // 3) 即使 pid 恰好存活（如 pid 复用），超过 45 分钟无心跳/未完成的陈旧报告也不永久挡删。
  const s2 = stampAt(BASE_MS + 3600_000);
  seedFlatSet(dataDir, s2, 1024);
  const staleAt = Date.now() - 46 * 60_000;
  fs.writeFileSync(
    path.join(dataDir, 'upgrade-status.json'),
    JSON.stringify({ ok: false, message: '', finished: false, startedAt: staleAt, heartbeatAt: staleAt, pid: process.pid, steps: [] }),
    'utf8',
  );
  const staleRes = await del('upgrade', s2);
  assert.equal(staleRes.status, 200, '超过陈旧窗口的未完成状态不得永久禁止删除');
});

// ---------------------------------------------------------------- 6. 已校验标记：写于 prune 之前（正常与提前失败两条分支）

const VERIFIED_MARKER_NAME = 'upgrade-verified.json';

function readVerifiedMarker(dataDir: string): { stamp?: string } | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(dataDir, 'backups', VERIFIED_MARKER_NAME), 'utf8')) as { stamp?: string };
  } catch {
    return null;
  }
}

function watchBackupsDir(dir: string): { events: string[]; stop: () => Promise<void> } {
  fs.mkdirSync(dir, { recursive: true });
  const events: string[] = [];
  const watcher = fs.watch(dir, (_event, filename) => {
    if (filename) events.push(String(filename));
  });
  return {
    events,
    stop: async () => {
      // Drain queued inotify notifications before closing so ordering assertions see every syscall.
      await new Promise((resolve) => setTimeout(resolve, 50));
      watcher.close();
    },
  };
}

test('已校验标记（正常路径）：校验通过后、prune 之前原子写入本轮 stamp，且不在列表里算「其它」', async () => {
  const targetDir = makeTargetDir('marker-normal-target');
  const dataDir = makeDir('marker-normal-data');
  makeDb(path.join(dataDir, 'bot.db'));
  const oldStamp = stampAt(BASE_MS);
  seedFlatSet(dataDir, oldStamp, 2048, true);

  const fixedNow = BASE_MS + 10 * 3600_000;
  const newStamp = stampAt(fixedNow);
  const watch = watchBackupsDir(path.join(dataDir, 'backups'));
  let markerAtRestart: string | undefined;
  try {
    const res = await runUpgrade(
      baseOptions(targetDir, dataDir, {
        keepBackups: 1,
        now: () => fixedNow,
        restartService: async () => {
          markerAtRestart = readVerifiedMarker(dataDir)?.stamp;
          return { ok: true, message: 'restarted' };
        },
      }),
    );
    assert.equal(res.ok, true, res.message);
    await watch.stop();

    assert.equal(res.backup?.stamp, newStamp);
    assert.equal(markerAtRestart, newStamp, 'restart 时标记已存在且指向本轮已校验的新备份');
    assert.deepEqual(readVerifiedMarker(dataDir), { stamp: newStamp });
    assert.deepEqual(distinctStampsOf(flatDbFiles(dataDir)), [newStamp], 'prune 按 keep=1 只留本轮新集');

    const markerIdx = watch.events.indexOf(VERIFIED_MARKER_NAME);
    const oldUnlinkIdx = watch.events.indexOf(`bot-${oldStamp}.db`);
    assert.ok(markerIdx >= 0, `fs.watch 应看到标记文件落盘，实际事件：${watch.events.join(', ')}`);
    assert.ok(oldUnlinkIdx >= 0, 'fs.watch 应看到旧备份被 prune 删除');
    assert.ok(markerIdx < oldUnlinkIdx, `标记必须在 prune 之前写入（marker=${markerIdx}, prune=${oldUnlinkIdx}）`);

    const app = new Hono();
    registerBackups(app, { dataDir, statfs: () => ({ bavail: 10, bsize: GB }) });
    const body = (await (await app.request('/api/system/backups')).json()) as { otherCount: number; otherBytes: number };
    assert.equal(body.otherCount, 0, '标记文件不能被当成「其它（未识别）」显示');
    assert.equal(body.otherBytes, 0);
  } finally {
    await watch.stop();
  }
});

test('已校验标记（提前失败但校验已通过）：写标记后再 prune，标记指向保留的新集', async () => {
  const targetDir = makeTargetDir('marker-early-fail-target');
  const dataDir = makeDir('marker-early-fail-data');
  makeDb(path.join(dataDir, 'bot.db'));
  const oldStamp = stampAt(BASE_MS);
  seedFlatSet(dataDir, oldStamp, 2048, true);

  const fixedNow = BASE_MS + 11 * 3600_000;
  const newStamp = stampAt(fixedNow);
  const watch = watchBackupsDir(path.join(dataDir, 'backups'));
  let verifyRan = false;
  try {
    const res = await runUpgrade(
      baseOptions(targetDir, dataDir, {
        keepBackups: 1,
        now: () => fixedNow,
        skipTypecheck: false,
        skipRestart: true,
        verifyBackupChild: async () => {
          verifyRan = true;
          return { ok: true };
        },
        runCommand: async (_cmd, args) => {
          if (args.includes('typecheck')) {
            // Let the already-resolving background verify settle before the step fails (early-failure branch).
            await new Promise((resolve) => setImmediate(resolve));
            await new Promise((resolve) => setImmediate(resolve));
            return { code: 1, stdout: '', stderr: 'injected typecheck failure' };
          }
          return { code: 0, stdout: 'ok', stderr: '' };
        },
      }),
    );
    await watch.stop();
    assert.equal(res.ok, false);
    assert.match(res.message, /typecheck/);
    assert.equal(verifyRan, true, '后台校验确实已运行并通过');

    assert.deepEqual(readVerifiedMarker(dataDir), { stamp: newStamp }, '提前失败但校验通过的分支也必须写已校验标记');
    assert.deepEqual(distinctStampsOf(flatDbFiles(dataDir)), [newStamp], '提前失败但校验通过仍按 keep=1 prune 旧集');

    const markerIdx = watch.events.indexOf(VERIFIED_MARKER_NAME);
    const oldUnlinkIdx = watch.events.indexOf(`bot-${oldStamp}.db`);
    assert.ok(markerIdx >= 0, '提前失败分支也应在 prune 前落标记');
    assert.ok(oldUnlinkIdx >= 0);
    assert.ok(markerIdx < oldUnlinkIdx, `提前失败分支标记也必须先于 prune（marker=${markerIdx}, prune=${oldUnlinkIdx}）`);
  } finally {
    await watch.stop();
  }
});

test('已校验标记写失败只记日志：不阻塞升级、不影响按份数 prune，也不留 .tmp', async () => {
  const targetDir = makeTargetDir('marker-write-fail-target');
  const dataDir = makeDir('marker-write-fail-data');
  makeDb(path.join(dataDir, 'bot.db'));
  const oldStamp = stampAt(BASE_MS);
  seedFlatSet(dataDir, oldStamp, 2048, true);

  // Occupy the marker path with a non-empty directory so rename atomically fails with EISDIR / ENOTEMPTY.
  const markerPath = path.join(dataDir, 'backups', VERIFIED_MARKER_NAME);
  fs.mkdirSync(markerPath, { recursive: true });
  fs.writeFileSync(path.join(markerPath, 'blocker'), 'x');

  const fixedNow = BASE_MS + 12 * 3600_000;
  const newStamp = stampAt(fixedNow);
  const res = await runUpgrade(baseOptions(targetDir, dataDir, { keepBackups: 1, now: () => fixedNow }));
  assert.equal(res.ok, true, `标记写失败绝不能影响升级结果：${res.message}`);
  assert.deepEqual(distinctStampsOf(flatDbFiles(dataDir)), [newStamp], '标记写失败时 prune 仍正常执行');
  assert.ok(fs.statSync(markerPath).isDirectory(), '失败时不破坏原占位内容');
  assert.equal(
    fs.readdirSync(path.join(dataDir, 'backups')).some((name) => name.endsWith('.tmp')),
    false,
    '标记写失败后不得残留 .tmp 临时文件',
  );
});
