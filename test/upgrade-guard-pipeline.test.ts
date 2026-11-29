import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { after } from 'node:test';
import { Hono } from 'hono';

import type { UpgradeReport } from '../src/cli/upgrade-guard.js';
import {
  cleanupUpgradeGuardTemps,
  fakeCommand,
  fakeGit,
  fakeProbe,
  fakeService,
  headOf,
  makeDataDir,
  makePlainDir,
  makeRepo,
  pushChange,
  readMarkers,
  tempDir,
  tempDirs,
} from './helpers/upgrade-guard-harness.js';

/**
 * 升级保险（P-h / G-3 / G-10a）的测试。
 *
 * 这里跑的是**真流水线**：`runUpgrade()` 从在途检查一路走到探活与回滚。所有会伤到真实环境的东西都是
 * 注入的假实现——`execGit`（在拒绝/中止类用例里完全不该被调用）、`runCommand`（不装依赖）、
 * `restartService` / `stopService`（不碰 systemd）、`probeHealth`（不占端口）。唯独「git 快进」和
 * 「VACUUM INTO 备份」用真东西：一个本地 bare remote、一个真的 SQLite 文件，因为这两处正是被测的对象。
 *
 * 为什么不用 `runUpgrade({ skipPull: true })` 把 git 也省掉：`d` 组要断言「代码真的退回了旧 commit」，
 * 假 git 只能证明「我调用过 reset」，真 git 才能证明「树确实回去了」。
 */

// `src/config.ts` 在 `PI_BOT_TEST=1` 下拒绝以 `~/.pi-bot` 为数据目录，所以先给它一个自己的临时目录，
// 再动态 import 任何会走到 `PATHS` 的模块（静态 import 会被提升到这一行之前）。
const envDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-upgrade-guard-env-'));
process.env.PI_BOT_DATA = envDataDir;
tempDirs.push(envDataDir);

after(cleanupUpgradeGuardTemps);

const { runUpgrade } = await import('../src/cli/update.js');
const {
  BACKUP_KEEP,
  backupDatabases,
  changedLockfiles,
  checkInFlightWork,
  formatInFlightReport,
  lockfileFingerprints,
  pruneBackups,
  readUpgradeNotes,
  verifyBackupFile,
} = await import('../src/cli/upgrade-guard.js');
const { registerSystemUpgrade } = await import('../src/routes/system-upgrade.js');

// ---------------------------------------------------------------- a. 拒绝升级

test('a-① runUpgrade: 有在途工作时拒绝升级，清单带工作项，且不 merge、不重启', async () => {
  const dataDir = await makeDataDir({
    bots: [{ id: 'b-doujian', name: '豆见' }],
    boardTasks: [{ id: 't-night', title: '夜间巡检', status: 'running', botId: 'b-doujian', runtimeTaskId: '7' }],
    tasks: [{ id: 7, status: 'sleeping' }],
  });
  const targetDir = makePlainDir();

  const git = fakeGit();
  const command = fakeCommand();
  const restart = fakeService();
  const stop = fakeService();

  const res = await runUpgrade({
    targetDir,
    dataDir,
    execGit: git.fn,
    runCommand: command.fn,
    restartService: restart.fn,
    stopService: stop.fn,
    writeStatus: false,
  });

  assert.equal(res.ok, false);
  assert.equal(res.finished, true);
  assert.ok(res.message.startsWith('拒绝升级'), `应当是拒绝而不是失败: ${res.message}`);
  assert.ok(res.message.includes('夜间巡检'), `清单里要有工作项标题: ${res.message}`);
  assert.ok(res.message.includes('sleeping'), `清单里要写清 harness 状态: ${res.message}`);
  assert.ok(res.message.includes('豆见'), `清单里要用 Bot 名字: ${res.message}`);

  assert.equal(res.inFlight?.blocked, true);
  assert.equal(res.inFlight?.total, 1);
  assert.equal(res.inFlight?.items[0]?.id, 't-night');

  // 闸门必须早于一切副作用。
  assert.deepEqual(git.calls, [], '拒绝时不该执行任何 git 命令（尤其不能 merge）');
  assert.equal(command.calls.length, 0, '拒绝时不该跑 npm');
  assert.equal(restart.calls, 0, '拒绝时不该重启服务');
  assert.equal(stop.calls, 0, '拒绝时不该停服务');

  assert.equal(res.steps[0]?.step, 'preflight');
  assert.equal(res.steps[0]?.ok, false, '「拒绝」这一步要标失败，对话框才解释得清为什么没升级');
});

test('a-② POST /api/system/upgrade: 同样被拒绝，并把报告写进 upgrade-status.json 供对话框轮询', async () => {
  const dataDir = await makeDataDir({
    bots: [{ id: 'b-doujian', name: '豆见' }],
    boardTasks: [{ id: 't-night', title: '夜间巡检', status: 'running', botId: 'b-doujian', runtimeTaskId: '7' }],
    tasks: [{ id: 7, status: 'sleeping' }],
  });
  const targetDir = makePlainDir();

  const git = fakeGit();
  const restart = fakeService();
  const app = new Hono();
  registerSystemUpgrade(app, {
    // 网页入口传的是 `{ detach: true }`；这里把目录和假实现补上，其余照旧走真 `runUpgrade()`。
    run: (options) =>
      runUpgrade({
        ...options,
        targetDir,
        dataDir,
        execGit: git.fn,
        runCommand: fakeCommand().fn,
        restartService: restart.fn,
        stopService: fakeService().fn,
      }),
    dataDir,
  });

  const res = await app.request('/api/system/upgrade', { method: 'POST' });
  // 拒绝不是服务器错误：4xx 会让前端把「有在途工作」和「接口坏了」混成同一类。
  assert.equal(res.status, 200);
  const body = (await res.json()) as UpgradeReport;
  assert.equal(body.ok, false);
  assert.equal(body.inFlight?.blocked, true);
  assert.ok(body.message.includes('夜间巡检'), body.message);
  assert.deepEqual(git.calls, []);
  assert.equal(restart.calls, 0);
  assert.equal(fs.existsSync(path.join(dataDir, 'upgrade-status.json')), true, '拒绝也要落盘，否则对话框没得显示');

  // 对话框轮询的就是这条。
  const statusRes = await app.request('/api/system/upgrade-status');
  assert.equal(statusRes.status, 200);
  const { report } = (await statusRes.json()) as { report: UpgradeReport | null };
  assert.equal(report?.ok, false);
  assert.equal(report?.inFlight?.total, 1);
  assert.equal(report?.steps[0]?.step, 'preflight');
});

// ---------------------------------------------------------------- b. 备份

test('b 备份: 两份库都经 VACUUM INTO 落盘、能打开、integrity_check ok、文件名带时间戳', async () => {
  const dataDir = await makeDataDir({
    markers: ['升级前的数据'],
    tasks: [{ id: 3, status: 'terminal' }],
  });
  const stampMs = Date.parse('2026-11-11T10:20:30.123Z');

  const report = await backupDatabases({ dataDir, now: () => stampMs });

  assert.equal(report.files.length, 2, 'bot.db 与 runtime.db 都要备份');
  assert.deepEqual(
    report.files.map((file) => file.target),
    ['bot.db', 'runtime.db'],
  );
  assert.equal(report.stamp, '2026-11-11T10-20-30-123Z');
  assert.equal(report.dir, path.join(dataDir, 'backups'));
  assert.equal(report.kept, BACKUP_KEEP);

  for (const file of report.files) {
    assert.match(path.basename(file.file), /^[a-z]+-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.db$/);
    assert.ok(file.bytes > 0);

    // 能打开、SQLite 自己的检查说 ok：这才是「备份」，而不是「复制了一份文件」。
    const db = new DatabaseSync(file.file);
    try {
      const row = db.prepare('PRAGMA integrity_check').get() as { integrity_check?: string };
      assert.equal(row.integrity_check, 'ok');
    } finally {
      db.close();
    }
    assert.deepEqual(verifyBackupFile(file.file), { ok: true });
  }

  // 内容是升级前的样子：VACUUM INTO 复制的是数据，不是文件名。
  const backup = report.files.find((file) => file.target === 'bot.db')!;
  const restored = new DatabaseSync(backup.file);
  try {
    const rows = restored.prepare('SELECT v FROM marker').all() as { v: string }[];
    assert.deepEqual(rows.map((row) => row.v), ['升级前的数据']);
  } finally {
    restored.close();
  }
});

test('b 保留策略: 超过 keepBackups 的旧备份按时间清理，最新一份留着', async () => {
  const dataDir = await makeDataDir({ markers: ['第一份'] });
  const stamps = [1_700_000_000_000, 1_700_000_100_000, 1_700_000_200_000, 1_700_000_300_000];

  const reports = [];
  for (const stamp of stamps) reports.push(await backupDatabases({ dataDir, keep: 2, now: () => stamp }));

  // 第一、二份：还没超；第三份：清掉第一份；第四份：清掉第二份。
  assert.equal(reports[0]!.removed.length, 0);
  assert.equal(reports[1]!.removed.length, 0);
  assert.equal(reports[2]!.removed.length, 2, '一份备份集有两个文件，要一起清');
  assert.equal(reports[3]!.removed.length, 2);

  const left = fs.readdirSync(path.join(dataDir, 'backups')).sort();
  assert.equal(left.length, 4, 'keep=2 就是两份库各一份 × 2');
  const newestStamp = reports[3]!.stamp;
  assert.ok(
    left.every((name) => name.includes(newestStamp) || name.includes(reports[2]!.stamp)),
    `只剩最新两份: ${left.join(', ')}`,
  );

  // pruneBackups 对不存在的目录不抛错（第一次升级前的数据目录）。
  assert.deepEqual(pruneBackups(path.join(dataDir, 'nope'), 1), []);
});

// ---------------------------------------------------------------- c. 依赖

test('c 依赖: lockfile 没变不跑 npm ci，变了才跑（根目录与 web 分开判断）', async () => {
  const lockfile = JSON.stringify({ lockfileVersion: 3, packages: { '': { name: 'pi-bot', version: '0.2.0' } } });
  const webLockfile = JSON.stringify({ lockfileVersion: 3, packages: { '': { name: 'pi-bot-web' } } });

  // ① 只改了一个普通文件：lockfile 指纹不变，不该装依赖。
  const unchanged = makeRepo({ 'package.json': JSON.stringify({ name: 'pi-bot', version: '0.2.0' }), 'package-lock.json': lockfile });
  pushChange(unchanged, { 'README.md': '只是一行文档\n' }, 'docs: 只改文档');
  const quietCommand = fakeCommand();
  const quiet = await runUpgrade({
    targetDir: unchanged.target,
    branch: 'master',
    dataDir: await makeDataDir({ withoutBotDb: true, withoutRuntimeDb: true }),
    runCommand: quietCommand.fn,
    restartService: fakeService().fn,
    stopService: fakeService().fn,
    skipTypecheck: true,
    skipBuild: true,
    skipRestart: true,
    skipHealthProbe: true,
    writeStatus: false,
  });
  assert.equal(quiet.ok, true, quiet.message);
  assert.deepEqual(quietCommand.calls, [], 'lockfile 没变就不该跑任何 npm 命令');
  assert.deepEqual(quiet.dependencies, { reinstalled: false, changed: [], dirs: [] });
  assert.equal(quiet.steps.find((step) => step.step === 'deps')?.message.includes('跳过'), true);

  // ② 根 lockfile 变了：在仓库根跑一次 npm ci。
  const rootChanged = makeRepo({ 'package.json': JSON.stringify({ name: 'pi-bot', version: '0.2.0' }), 'package-lock.json': lockfile });
  pushChange(rootChanged, { 'package-lock.json': `${lockfile}\n` }, 'chore(deps): 升级依赖');
  const rootCommand = fakeCommand();
  const rootRun = await runUpgrade({
    targetDir: rootChanged.target,
    branch: 'master',
    dataDir: await makeDataDir({ withoutBotDb: true, withoutRuntimeDb: true }),
    runCommand: rootCommand.fn,
    restartService: fakeService().fn,
    stopService: fakeService().fn,
    skipTypecheck: true,
    skipBuild: true,
    skipRestart: true,
    skipHealthProbe: true,
    writeStatus: false,
  });
  assert.equal(rootRun.ok, true, rootRun.message);
  assert.equal(rootCommand.calls.length, 1, '只该跑一次 npm ci');
  assert.equal(rootCommand.calls[0]!.cmd, 'npm');
  assert.deepEqual(rootCommand.calls[0]!.args, ['ci']);
  assert.equal(path.resolve(rootCommand.calls[0]!.cwd), path.resolve(rootChanged.target));
  assert.equal(rootRun.dependencies?.reinstalled, true);
  assert.deepEqual(rootRun.dependencies?.changed, ['package-lock.json']);
  assert.deepEqual(rootRun.dependencies?.dirs, ['']);

  // ③ web 的 lockfile 变了：只在前端目录跑，别在根目录白装一遍。
  const webChanged = makeRepo({
    'package.json': JSON.stringify({ name: 'pi-bot', version: '0.2.0' }),
    'package-lock.json': lockfile,
    'web/package-lock.json': webLockfile,
  });
  pushChange(webChanged, { 'web/package-lock.json': `${webLockfile}\n` }, 'chore(web): 升级前端依赖');
  const webCommand = fakeCommand();
  const webRun = await runUpgrade({
    targetDir: webChanged.target,
    branch: 'master',
    dataDir: await makeDataDir({ withoutBotDb: true, withoutRuntimeDb: true }),
    runCommand: webCommand.fn,
    restartService: fakeService().fn,
    stopService: fakeService().fn,
    skipTypecheck: true,
    skipBuild: true,
    skipRestart: true,
    skipHealthProbe: true,
    writeStatus: false,
  });
  assert.equal(webRun.ok, true, webRun.message);
  assert.equal(webCommand.calls.length, 1);
  assert.equal(path.resolve(webCommand.calls[0]!.cwd), path.resolve(webChanged.target, 'web'));
  assert.deepEqual(webRun.dependencies?.changed, ['web/package-lock.json']);
  assert.deepEqual(webRun.dependencies?.dirs, ['web']);
});

test('c 依赖: lockfile 指纹只认内容，不认 mtime（git 检出会重写时间戳）', () => {
  const dir = tempDir('pi-bot-upgrade-guard-locks-');
  fs.writeFileSync(path.join(dir, 'package-lock.json'), '{"lockfileVersion":3}', 'utf8');
  const before = lockfileFingerprints(dir);
  fs.utimesSync(path.join(dir, 'package-lock.json'), new Date(), new Date(Date.now() + 60_000));
  assert.deepEqual(changedLockfiles(before, lockfileFingerprints(dir)), [], '只改 mtime 不算变化');
  assert.deepEqual(changedLockfiles(before, { files: { 'package-lock.json': null, 'web/package-lock.json': null } }), [
    'package-lock.json',
  ]);
});

// ---------------------------------------------------------------- d. 探活失败 → 自动回滚

test('d 探活失败: 自动回滚到旧 commit、恢复备份、再次重启，报告写明回滚原因', async () => {
  const repo = makeRepo({ 'package.json': JSON.stringify({ name: 'pi-bot', version: '0.2.0' }) });
  const headBefore = headOf(repo.target);
  pushChange(repo, { 'package.json': JSON.stringify({ name: 'pi-bot', version: '0.3.0' }), 'v2.txt': '新版本\n' }, 'feat: 新版本');

  const dataDir = await makeDataDir({ markers: ['升级前的数据'] });
  // 新版本一启动就往库里写东西，然后探活失败：回滚必须把这一行也退掉。
  const restart = fakeService((call) => {
    if (call !== 1) return;
    const db = new DatabaseSync(path.join(dataDir, 'bot.db'));
    try {
      db.prepare('INSERT INTO marker (v) VALUES (?)').run('坏版本写的数据');
    } finally {
      db.close();
    }
  });
  const stop = fakeService();
  // 新版本起不来；回滚重启之后才健康 —— 这才是真实故障的形状。
  const probe = fakeProbe(() => restart.calls >= 2);

  const res = await runUpgrade({
    targetDir: repo.target,
    branch: 'master',
    dataDir,
    restartService: restart.fn,
    stopService: stop.fn,
    probeHealth: probe.fn,
    probeTimeoutMs: 40,
    probeIntervalMs: 5,
    skipTypecheck: true,
    skipBuild: true,
    writeStatus: false,
  });

  assert.equal(res.ok, false, '新版本没起来，整体就是失败');
  assert.equal(res.fromCommit, headBefore.slice(0, 7));
  assert.equal(res.probe?.ok, false, '新版本的探活结果是失败');
  assert.equal(res.rollback?.attempted, true);
  assert.equal(res.rollback?.ok, true, `回滚应当成功: ${res.rollback?.message}`);
  assert.equal(res.rollback?.probe?.ok, true, '回滚后的探活单独记在 rollback 上，不能盖掉新版本的失败');
  assert.equal(res.rollback?.commit, headBefore);
  assert.equal(res.rollback?.restored.length, 2, 'bot.db 与 runtime.db 都要恢复');

  // 代码真的退回去了：HEAD 回到升级前，新版本的文件不见了。
  assert.equal(headOf(repo.target), headBefore, 'HEAD 必须回到升级前的 commit');
  assert.equal(fs.existsSync(path.join(repo.target, 'v2.txt')), false, '新版本的文件应当被 reset 掉');
  // 数据库也真的退回去了：坏版本写的那行没了，升级前的数据还在。
  assert.deepEqual(readMarkers(dataDir), ['升级前的数据']);

  // 重启两次（升级一次 + 回滚后一次），停一次（换库文件前必须停）。
  assert.equal(restart.calls, 2);
  assert.equal(stop.calls, 1);
  assert.ok(probe.calls >= 2);

  assert.ok(res.message.includes(`已回滚到 ${headBefore.slice(0, 7)}`), res.message);
  assert.ok(res.message.includes('原因'), `报告要写清回滚原因: ${res.message}`);
  assert.ok(res.message.includes('已恢复 bot.db'), res.message);
});

test('d 兜底: 回滚后探活仍失败 → 不谎报成功，给出可照做的手动步骤', async () => {
  const repo = makeRepo({ 'package.json': JSON.stringify({ name: 'pi-bot', version: '0.2.0' }) });
  const headBefore = headOf(repo.target);
  pushChange(repo, { 'v2.txt': '新版本\n' }, 'feat: 新版本');

  const dataDir = await makeDataDir({ markers: ['升级前的数据'] });
  const restart = fakeService();
  const probe = fakeProbe(() => false); // 新旧版本都起不来：最坏的情况

  const res = await runUpgrade({
    targetDir: repo.target,
    branch: 'master',
    dataDir,
    restartService: restart.fn,
    stopService: fakeService().fn,
    probeHealth: probe.fn,
    probeTimeoutMs: 30,
    probeIntervalMs: 5,
    skipTypecheck: true,
    skipBuild: true,
    writeStatus: false,
  });

  assert.equal(res.ok, false);
  assert.equal(res.rollback?.attempted, true);
  assert.equal(res.rollback?.ok, false, '探活仍然失败就不能说回滚成功');
  assert.ok(res.message.includes('自动回滚未完全成功'), res.message);
  assert.ok(res.message.includes('手动步骤'), `要给出能照着做的手动步骤: ${res.message}`);
  assert.ok(res.message.includes(headBefore), '手动步骤里要有目标 commit');
  assert.ok(res.message.includes(path.join(dataDir, 'backups')), '手动步骤里要有备份路径');

  // 即便回滚不完整，代码也已经退回去了：这是「能救回来一点就救一点」。
  assert.equal(headOf(repo.target), headBefore);
  assert.deepEqual(readMarkers(dataDir), ['升级前的数据'], '数据库仍然换回了备份');
});

// ---------------------------------------------------------------- e. 备份校验失败 → 中止

test('e 备份校验失败: 中止升级，不 fetch、不 merge、不重启', async () => {
  const dataDir = await makeDataDir({ markers: ['升级前的数据'] });
  const targetDir = makePlainDir();

  const git = fakeGit();
  const command = fakeCommand();
  const restart = fakeService();
  const stop = fakeService();

  const res = await runUpgrade({
    targetDir,
    dataDir,
    execGit: git.fn,
    runCommand: command.fn,
    restartService: restart.fn,
    stopService: stop.fn,
    verifyBackup: () => ({ ok: false, error: '故意让校验失败' }),
    writeStatus: false,
  });

  assert.equal(res.ok, false);
  assert.ok(res.message.includes('备份失败'), res.message);
  assert.ok(res.message.includes('故意让校验失败'), '要把校验失败的原因带出来');
  assert.ok(res.message.includes('中止升级'), res.message);

  // 关键顺序：备份失败时 git 一次都没动过（不是先 merge 再发现备份坏了）。
  assert.deepEqual(git.calls, [], '备份失败不该执行任何 git 命令');
  assert.equal(command.calls.length, 0);
  assert.equal(restart.calls, 0);
  assert.equal(stop.calls, 0);
  assert.equal(res.steps.find((step) => step.step === 'backup')?.ok, false);

  // 数据没被动过，服务照旧跑着旧版本。
  assert.deepEqual(readMarkers(dataDir), ['升级前的数据']);
  const backups = fs.existsSync(path.join(dataDir, 'backups'))
    ? fs.readdirSync(path.join(dataDir, 'backups')).filter((name) => name.endsWith('.db'))
    : [];
  assert.ok(backups.length >= 1, '校验失败的那份文件留在原地，方便人去看它坏在哪');
});

// ---------------------------------------------------------------- G-10a. 升级须知

test('G-10a 升级须知: 从 CHANGELOG 里读出本版本的「升级须知」，R-a 的 10 分钟超时必须在里面', () => {
  const repoRoot = path.resolve(import.meta.dirname, '..');
  // 版本从 package.json 读：发版 bump 之后不用再改这条用例（以前写死 0.3.0，一 bump 就假红）。
  const current = (JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as { version: string }).version;
  const notes = readUpgradeNotes(repoRoot, current);

  assert.equal(notes.found, true, `v${current} 段落必须存在（本批次合入的条目写在里面）`);
  assert.ok(notes.text.includes('用户可见'), '当前版本段落应仍按约定写「用户可见」');
  assert.ok(notes.text.includes('升级须知'), '当前版本段落应仍按约定写「升级须知」');
  assert.ok(notes.text.includes('内部'), '当前版本段落应仍按约定写「内部」');

  // R-a 默认超时 600s：用户升级前必须知道超过 10 分钟的命令会被杀，否则会把长活丢进去然后被截断。
  assert.ok(
    notes.text.includes('10 分钟') && notes.text.includes('杀'),
    `「升级须知」要写明超过 10 分钟的命令会被杀: ${notes.text}`,
  );
  // P-h 的核心承诺：有在途工作就不升级。
  assert.ok(notes.text.includes('在途'), '「升级须知」要写明有在途工作时不能升级');

  // 没有这一段时不能瞎编：found=false 且原文为空。
  const missing = readUpgradeNotes(repoRoot, '99.99.99');
  assert.equal(missing.found, false);
  assert.equal(missing.text, '');
});

// ---------------------------------------------------------------- 旧调用方兼容

test('旧调用方兼容: UpgradeReport 仍然带 ok / message / version，CLI 与网页按老字段读不会坏', async () => {
  const repo = makeRepo({ 'package.json': JSON.stringify({ name: 'pi-bot', version: '0.3.0' }) });
  const res: UpgradeReport = await runUpgrade({
    targetDir: repo.target,
    branch: 'master',
    dataDir: await makeDataDir({ withoutBotDb: true, withoutRuntimeDb: true }),
    runCommand: fakeCommand().fn,
    restartService: fakeService().fn,
    stopService: fakeService().fn,
    probeHealth: fakeProbe(() => true).fn,
    skipTypecheck: true,
    skipBuild: true,
    skipHealthProbe: true,
    writeStatus: false,
  });

  assert.equal(res.ok, true, res.message);
  assert.equal(typeof res.message, 'string');
  assert.ok(res.message.length > 0);
  // `pi-bot upgrade` 打印 `当前运行版本: v<version>`，关于页也读这个字段。
  assert.equal(res.version, '0.3.0');
  assert.equal(res.finished, true);
  assert.ok(res.steps.length > 0);
});

test('G-15: runtime.db 读失败时保持 fail-open（带 error），不存在时无 error，formatInFlightReport 可读输出原因', async () => {
  const missingDir = await makeDataDir({ withRuntimeDb: false });
  const missingReport = checkInFlightWork({ dataDir: missingDir });
  assert.equal(missingReport.blocked, false);
  assert.equal(missingReport.error, undefined);
  assert.deepEqual(formatInFlightReport(missingReport), [missingReport.message]);

  const corruptDir = await makeDataDir({ withRuntimeDb: false });
  fs.writeFileSync(path.join(corruptDir, 'runtime.db'), 'not a sqlite db', 'utf8');
  const errorReport = checkInFlightWork({ dataDir: corruptDir });
  assert.equal(errorReport.blocked, false);
  assert.ok(errorReport.error && errorReport.error.length > 0, '读失败应带上 error');
  const formatted = formatInFlightReport(errorReport);
  assert.equal(formatted.length, 1);
  assert.ok(formatted[0]!.includes(errorReport.error!), 'formatInFlightReport 应包含失败原因');
});

test('G-15: runUpgrade 在 runtime.db 读失败时放行、保留 inFlight.error，并在 preflight 步骤与进度带警告', async () => {
  const dataDir = await makeDataDir({ withRuntimeDb: false });
  fs.writeFileSync(path.join(dataDir, 'runtime.db'), 'corrupt sqlite bytes', 'utf8');
  const targetDir = makePlainDir();
  const progressMsgs: string[] = [];

  const res = await runUpgrade({
    targetDir,
    dataDir,
    skipPull: true,
    skipDeps: true,
    skipTypecheck: true,
    skipBuild: true,
    skipBackup: true,
    skipRestart: true,
    skipHealthProbe: true,
    onProgress: (_step, _total, msg) => {
      progressMsgs.push(msg);
    },
  });

  assert.equal(res.ok, true, `读失败应按 D138 放行: ${res.message}`);
  assert.equal(res.inFlight?.blocked, false);
  assert.ok(res.inFlight?.error, 'UpgradeReport.inFlight 应保留 error');
  const preflightStep = res.steps.find((s) => s.step === 'preflight');
  assert.ok(preflightStep, '应记录 preflight 步骤');
  assert.equal(preflightStep.ok, true);
  assert.ok(preflightStep.message.includes('⚠️'), 'preflight 步骤应带警告标记');
  assert.ok(preflightStep.message.includes(res.inFlight.error), 'preflight 步骤应包含具体 error');
  assert.ok(
    progressMsgs.some((m) => m.includes('⚠️') && m.includes(res.inFlight!.error!)),
    'onProgress 应收到带具体原因的 preflight 警告',
  );
});

test('G-15: CLI upgrade 在 --detach 与前台模式下均打印 inFlight.error 警告', async () => {
  const { main } = await import('../src/cli/index.js');
  const origWarn = console.warn;
  const origLog = console.log;
  const warnings: string[] = [];
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  };
  console.log = () => {};

  const fakeResult = {
    ok: true,
    message: 'ok',
    finished: true,
    startedAt: Date.now(),
    steps: [{ step: 'preflight', ok: true, message: '⚠️ fail-open' }],
    inFlight: {
      blocked: false,
      total: 0,
      items: [],
      message: '在途检查没能读取 runtime.db，按“没有在途工作”继续；升级前的备份仍然有效',
      error: 'file is not a database',
    },
  };

  try {
    await main(['upgrade', '--detach'], { runUpgrade: async () => fakeResult });
    await main(['upgrade', '--foreground'], { runUpgrade: async () => fakeResult });
  } finally {
    console.warn = origWarn;
    console.log = origLog;
  }

  const inFlightWarnings = warnings.filter(
    (w) => w.includes('runtime.db') && w.includes('file is not a database'),
  );
  assert.equal(inFlightWarnings.length, 2, '两种模式各打印一条 CLI 警告');
});

