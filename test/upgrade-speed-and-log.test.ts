import assert from 'node:assert/strict';
import child_process from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { after } from 'node:test';
import { Hono } from 'hono';
import { h, installSsrDialogPortal, importWeb, renderUi } from './helpers/web.js';

installSsrDialogPortal();

const envDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-upgrade-speed-env-'));
process.env.PI_BOT_DATA = envDataDir;
process.env.PI_BOT_TEST = '1';

const {
  isValidUpgradeLogName,
  readUpgradeLogTail,
  runUpgrade,
} = await import('../src/cli/update.js');
const {
  backupDatabases,
  backupStamp,
  verifyBackupFile,
  verifyBackupInChild,
  writeUpgradeReport,
} = await import('../src/cli/upgrade-guard.js');
const { registerSystemUpgrade } = await import('../src/routes/system-upgrade.js');

const tempDirs: string[] = [envDataDir];
after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function mkTemp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return child_process
    .execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, LC_ALL: 'C', LANG: 'C' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    .trim();
}

function makeRepoWithUpdate(): { target: string; headBefore: string; headAfter: string } {
  const root = mkTemp('pi-bot-upg-repo-');
  const remote = path.join(root, 'remote.git');
  const seed = path.join(root, 'seed');
  const target = path.join(root, 'target');
  git(root, ['init', '--bare', remote]);
  fs.mkdirSync(seed);
  git(seed, ['init', '-b', 'master']);
  git(seed, ['config', 'user.name', 'Test']);
  git(seed, ['config', 'user.email', 'test@example.com']);
  fs.writeFileSync(path.join(seed, 'package.json'), JSON.stringify({ name: 'pi-bot', version: '0.1.0' }), 'utf8');
  fs.writeFileSync(path.join(seed, 'package-lock.json'), '{"lockfileVersion":3}\n', 'utf8');
  fs.writeFileSync(path.join(seed, 'code.txt'), 'old\n', 'utf8');
  git(seed, ['add', '.']);
  git(seed, ['commit', '-m', 'init']);
  git(seed, ['remote', 'add', 'origin', remote]);
  git(seed, ['push', 'origin', 'master']);
  const headBefore = git(seed, ['rev-parse', 'HEAD']);

  git(root, ['clone', `file://${remote}`, target]);
  git(target, ['config', 'user.name', 'Test']);
  git(target, ['config', 'user.email', 'test@example.com']);

  fs.writeFileSync(path.join(seed, 'package.json'), JSON.stringify({ name: 'pi-bot', version: '0.2.0' }), 'utf8');
  fs.writeFileSync(path.join(seed, 'code.txt'), 'new\n', 'utf8');
  git(seed, ['add', '.']);
  git(seed, ['commit', '-m', 'update']);
  git(seed, ['push', 'origin', 'master']);
  const headAfter = git(seed, ['rev-parse', 'HEAD']);

  return { target, headBefore, headAfter };
}

function makeDbDataDir(markerValue: string): string {
  const dataDir = mkTemp('pi-bot-upg-data-');
  const botDb = new DatabaseSync(path.join(dataDir, 'bot.db'));
  botDb.exec('PRAGMA journal_mode = WAL');
  botDb.exec('CREATE TABLE marker (v TEXT NOT NULL)');
  botDb.prepare('INSERT INTO marker (v) VALUES (?)').run(markerValue);
  botDb.close();
  return dataDir;
}

function readMarkers(dataDir: string): string[] {
  const db = new DatabaseSync(path.join(dataDir, 'bot.db'), { readOnly: true });
  try {
    return (db.prepare('SELECT v FROM marker').all() as { v: string }[]).map((row) => row.v);
  } finally {
    db.close();
  }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function seedOldBackup(dataDir: string, tsMs: number): string {
  const backupsDir = path.join(dataDir, 'backups');
  fs.mkdirSync(backupsDir, { recursive: true });
  const file = path.join(backupsDir, `bot-${backupStamp(tsMs)}.db`);
  fs.writeFileSync(file, 'old-backup-placeholder');
  return file;
}

test('校验失败: 不重启、代码退回 headBefore、旧备份仍在、不覆盖数据库、记录 verify 与 rollback 耗时', async () => {
  const repo = makeRepoWithUpdate();
  const dataDir = makeDbDataDir('before-upgrade');
  const oldBackup = seedOldBackup(dataDir, Date.parse('2026-12-01T00:00:00.000Z'));

  const commands: string[] = [];
  let restarts = 0;
  let stops = 0;

  const res = await runUpgrade({
    targetDir: repo.target,
    branch: 'master',
    dataDir,
    keepBackups: 1,
    runCommand: async (cmd, args) => {
      commands.push(`${cmd} ${args.join(' ')}`);
      // Simulate a write to the live DB while upgrade runs (must NOT be overwritten by unverified backup).
      if (args.includes('build:web') && commands.filter((c) => c.includes('build:web')).length === 1) {
        fs.mkdirSync(path.join(repo.target, 'public'), { recursive: true });
        fs.writeFileSync(path.join(repo.target, 'public/index.html'), '<html>built</html>', 'utf8');
        const db = new DatabaseSync(path.join(dataDir, 'bot.db'));
        db.prepare('INSERT INTO marker (v) VALUES (?)').run('live-window-write');
        db.close();
      }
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
    verifyBackup: () => ({ ok: false, error: 'corrupted page 7' }),
    writeStatus: true,
  });

  assert.equal(res.ok, false);
  assert.match(res.message, /备份校验失败/);
  assert.match(res.message, /corrupted page 7/);
  assert.equal(restarts, 0, '校验失败绝不能重启服务');
  assert.equal(stops, 0, '校验失败绝不能停服务');
  assert.equal(git(repo.target, ['rev-parse', 'HEAD']), repo.headBefore, '代码必须退回升级前 commit');
  assert.equal(fs.readFileSync(path.join(repo.target, 'code.txt'), 'utf8'), 'old\n');
  assert.equal(commands.filter((c) => c.includes('build:web')).length, 2, 'build 跑过后回滚须重建旧前端');
  assert.equal(fs.existsSync(oldBackup), true, '校验失败时旧备份必须保留');
  assert.equal(res.backup, undefined, '未校验通过的备份不得挂到 report.backup');
  assert.deepEqual(readMarkers(dataDir), ['before-upgrade', 'live-window-write']);

  const verifyStep = res.steps.find((s) => s.step === 'verify');
  const rollbackStep = res.steps.find((s) => s.step === 'rollback');
  assert.equal(verifyStep?.ok, false);
  assert.equal(typeof verifyStep?.startedAt, 'number');
  assert.equal(typeof verifyStep?.finishedAt, 'number');
  assert.equal(typeof verifyStep?.durationMs, 'number');
  assert.equal(rollbackStep?.ok, true);
  assert.equal(typeof rollbackStep?.durationMs, 'number');
  assert.ok(isValidUpgradeLogName(res.logFile), `logFile 应为 basename: ${res.logFile}`);
  const logText = fs.readFileSync(path.join(repo.target, 'scratch', res.logFile!), 'utf8');
  assert.match(logText, /^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}\]/m);
  assert.match(logText, /\[verify\] FAIL/);
  assert.match(logText, /summary:/);
  assert.match(logText, /verify: FAIL .* \(parallel\)/);
  assert.match(logText, /FAIL step=verify/);
});

test('typecheck 先失败: 后台校验子进程被收掉、无孤儿、不 prune 旧备份、记录 typecheck 与 rollback 失败步骤', async () => {
  const repo = makeRepoWithUpdate();
  const dataDir = makeDbDataDir('tc-fail');
  const oldBackup = seedOldBackup(dataDir, Date.parse('2026-12-01T00:00:00.000Z'));

  let spawnedPid: number | undefined;
  let unhandled = 0;
  const onUnhandled = () => {
    unhandled += 1;
  };
  process.on('unhandledRejection', onUnhandled);
  try {
    const res = await runUpgrade({
      targetDir: repo.target,
      branch: 'master',
      dataDir,
      keepBackups: 1,
      verifyBackupChild: (_file, opts) =>
        new Promise((resolve) => {
          const child = child_process.spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
            stdio: 'ignore',
          });
          spawnedPid = child.pid;
          const finish = (ok: boolean, error?: string) => resolve({ ok, error });
          opts.signal?.addEventListener(
            'abort',
            () => {
              child.kill('SIGTERM');
              child.once('close', () => finish(false, 'cancelled'));
            },
            { once: true },
          );
          child.once('error', (err) => finish(false, err.message));
        }),
      runCommand: async (cmd, args) => {
        if (cmd === 'npm' && args[0] === 'run' && args[1] === 'typecheck') {
          // Wait until background verify child has actually started.
          for (let i = 0; i < 40 && !spawnedPid; i += 1) {
            await new Promise((r) => setTimeout(r, 10));
          }
          return { code: 1, stdout: '', stderr: 'TS2322: bad type assignment' };
        }
        return { code: 0, stdout: 'ok', stderr: '' };
      },
      writeStatus: true,
    });

    assert.equal(res.ok, false);
    assert.ok(spawnedPid, '后台校验子进程应已启动');
    // Verify child process is actually gone.
    for (let i = 0; i < 30 && isPidAlive(spawnedPid!); i += 1) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(isPidAlive(spawnedPid!), false, `校验子进程 ${spawnedPid} 应已被终止`);
    assert.equal(unhandled, 0, '不得出现 unhandledRejection');
    assert.equal(fs.existsSync(oldBackup), true, 'typecheck 失败时不得 prune 旧备份');

    const tcStep = res.steps.find((s) => s.step === 'typecheck');
    assert.equal(tcStep?.ok, false);
    assert.match(tcStep?.message ?? '', /TS2322/);
    assert.equal(typeof tcStep?.durationMs, 'number');
    assert.equal(res.steps.find((s) => s.step === 'rollback')?.ok, true);
    assert.equal(git(repo.target, ['rev-parse', 'HEAD']), repo.headBefore);

    const logText = fs.readFileSync(path.join(repo.target, 'scratch', res.logFile!), 'utf8');
    assert.match(logText, /\[typecheck\] FAIL/);
    assert.match(logText, /TS2322/);
    assert.match(logText, /cancelled/);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('verifyBackupInChild: AbortSignal 可取消并收掉真实子进程，正常路径通过 mmap_size + integrity_check', async () => {
  const dataDir = mkTemp('pi-bot-verify-child-');
  const dbPath = path.join(dataDir, 'sample.db');
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, txt TEXT)');
  db.prepare('INSERT INTO t (txt) VALUES (?)').run('hello');
  db.close();

  const okRes = await verifyBackupInChild(dbPath);
  assert.deepEqual(okRes, { ok: true });
  assert.deepEqual(verifyBackupFile(dbPath), { ok: true });

  const controller = new AbortController();
  let childPid: number | undefined;
  const abortedPromise = verifyBackupInChild(dbPath, {
    signal: controller.signal,
    onSpawn: (pid) => {
      childPid = pid;
      controller.abort();
    },
  });
  const abortedRes = await abortedPromise;
  assert.equal(abortedRes.ok, false);
  if (childPid) {
    assert.equal(isPidAlive(childPid), false, '被 abort 的真实校验子进程必须已退出');
  }
});

test('prune 发生在校验之后: 校验通过才清理旧备份，且非升级 backupDatabases 保持同步校验语义', async () => {
  const repo = makeRepoWithUpdate();
  const dataDir = makeDbDataDir('prune-order');
  const oldBackup = seedOldBackup(dataDir, Date.parse('2026-12-01T00:00:00.000Z'));

  let oldExistedDuringVerify = false;
  let oldExistedDuringBuild = false;
  let verifyStarted = false;
  let verifyFinished = false;
  let restartSawVerifyDone = false;

  const res = await runUpgrade({
    targetDir: repo.target,
    branch: 'master',
    dataDir,
    keepBackups: 1,
    verifyBackupChild: async () => {
      verifyStarted = true;
      await new Promise((r) => setTimeout(r, 40));
      oldExistedDuringVerify = fs.existsSync(oldBackup);
      verifyFinished = true;
      return { ok: true };
    },
    runCommand: async (cmd, args) => {
      if (cmd === 'npm' && args[0] === 'run' && args[1] === 'build:web') {
        oldExistedDuringBuild = fs.existsSync(oldBackup);
        fs.mkdirSync(path.join(repo.target, 'public'), { recursive: true });
        fs.writeFileSync(path.join(repo.target, 'public/index.html'), '<html>built</html>', 'utf8');
      }
      return { code: 0, stdout: 'ok', stderr: '' };
    },
    restartService: async () => {
      restartSawVerifyDone = verifyFinished;
      return { ok: true, message: 'restarted' };
    },
    probeHealth: async () => ({ ok: true, status: 200, uptime: 1 }),
    writeStatus: true,
  });

  assert.equal(res.ok, true);
  assert.equal(verifyStarted, true);
  assert.equal(oldExistedDuringVerify, true, '校验完成前旧备份必须仍在');
  assert.equal(oldExistedDuringBuild, true, 'build 阶段尚未 prune 旧备份');
  assert.equal(restartSawVerifyDone, true, 'restart 前必须等待后台校验完成');
  assert.equal(fs.existsSync(oldBackup), false, '校验通过后旧备份才被清理');
  assert.equal(res.backup?.removed.length, 1);

  // Confirm copy connection does NOT set mmap_size while verify connections do.
  const src = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'src/cli/upgrade-backup.ts'), 'utf8');
  const fromBlock = src.slice(src.indexOf('const from = new DatabaseSync'), src.indexOf('from.close()'));
  assert.equal(fromBlock.includes('mmap_size'), false, 'VACUUM INTO 复制连接不要加 mmap_size');
  assert.match(src, /copy\.exec\('PRAGMA mmap_size =/);
  assert.match(src, /db\.exec\(`PRAGMA mmap_size =/);

  // Non-upgrade caller still verifies + prunes before returning.
  const dailyData = makeDbDataDir('daily-semantic');
  const dailyOld = seedOldBackup(dailyData, Date.parse('2026-12-01T00:00:00.000Z'));
  const report = await backupDatabases({ dataDir: dailyData, keep: 1, now: () => Date.parse('2026-12-02T00:00:00.000Z') });
  assert.equal(report.removed.length, 1);
  assert.equal(fs.existsSync(dailyOld), false);
});

test('GET /api/system/upgrade-log: 只读报告里的合法 basename、截断 64KB 尾部、拒绝路径穿越与符号链接、脱敏绝对路径', async () => {
  const repoDir = mkTemp('pi-bot-log-repo-');
  const dataDir = mkTemp('pi-bot-log-data-');
  const scratchDir = path.join(repoDir, 'scratch');
  fs.mkdirSync(scratchDir, { recursive: true });

  const validName = 'upgrade-2026-12-30T09-00-00-000Z.log';
  const bigLine = `line with ${dataDir}/backups/bot.db and ${repoDir}/src/cli.ts\n`;
  const repeated = bigLine.repeat(Math.ceil((80 * 1024) / bigLine.length));
  fs.writeFileSync(path.join(scratchDir, validName), repeated, 'utf8');
  writeUpgradeReport(dataDir, {
    ok: true,
    finished: true,
    startedAt: 1000,
    finishedAt: 2000,
    message: 'ok',
    logFile: validName,
    steps: [],
  });

  const app = new Hono();
  registerSystemUpgrade(app, { dataDir, repoDir });

  // Ignores client query param attempt.
  const res = await app.request('/api/system/upgrade-log?file=../../etc/passwd&path=/etc/passwd');
  assert.equal(res.status, 200);
  const body = (await res.json()) as {
    ok: boolean;
    logFile: string | null;
    content: string;
    truncated: boolean;
    bytes: number;
  };
  assert.equal(body.ok, true);
  assert.equal(body.logFile, validName);
  assert.equal(body.truncated, true);
  assert.ok(Buffer.byteLength(body.content, 'utf8') <= 64 * 1024);
  assert.equal(body.content.includes(dataDir), false, '响应不得包含 dataDir 绝对路径');
  assert.equal(body.content.includes(repoDir), false, '响应不得包含 repoDir 绝对路径');
  assert.ok(body.content.includes('<data>/backups/bot.db'));

  // Rejects traversal filename in report.
  const bad = readUpgradeLogTail(repoDir, dataDir, {
    report: { ok: false, finished: true, startedAt: 1, message: 'x', steps: [], logFile: '../evil.log' },
  });
  assert.equal(bad.ok, false);
  assert.equal(bad.logFile, null);

  // Rejects symlink in scratch/.
  const secretFile = path.join(repoDir, 'secret.txt');
  fs.writeFileSync(secretFile, 'TOP_SECRET', 'utf8');
  const linkName = 'upgrade-symlink.log';
  fs.symlinkSync(secretFile, path.join(scratchDir, linkName));
  const symRes = readUpgradeLogTail(repoDir, dataDir, {
    report: { ok: false, finished: true, startedAt: 1, message: 'x', steps: [], logFile: linkName },
  });
  assert.equal(symRes.ok, false);
  assert.equal(symRes.content, '');
});

test('旧格式报告前端兼容 & 新格式失败态默认展开失败步骤 & verify 文案三语完整', async () => {
  const {
    buildUpgradeStepRows,
    evaluateUpgradePoll,
    formatUpgradeDuration,
    getUpgradePhaseText,
    getUpgradeTotalDurationMs,
  } = await importWeb('features/settings/about/upgradePoll');
  const { LastUpgradeDialog } = await importWeb('features/settings/about/LastUpgradeDialog');
  const { setLocalePreference } = await importWeb('lib/i18n');

  // Legacy report without startedAt/finishedAt/durationMs/runningSteps/logFile.
  const legacyReport = {
    ok: true,
    finished: true,
    message: '平滑升级成功 (v0.51.0)',
    steps: [{ step: 'preflight', ok: true, message: '检查通过' }],
  };
  assert.equal(getUpgradeTotalDurationMs(legacyReport), undefined);
  assert.equal(formatUpgradeDuration(undefined), '—');
  const legacyRows = buildUpgradeStepRows(legacyReport);
  assert.equal(legacyRows.length, 1);
  assert.equal(legacyRows[0]!.durationMs, undefined);

  const legacyHtml = await renderUi(
    h(LastUpgradeDialog, {
      open: true,
      onOpenChange: () => {},
      report: legacyReport,
      initialLog: { ok: true, logFile: null, content: '', truncated: false, bytes: 0 },
    }),
  );
  assert.ok(legacyHtml.includes('上次升级记录'));
  assert.ok(legacyHtml.includes('—'));
  assert.ok(legacyHtml.includes('role="dialog"'));

  // New failed report: failed step expanded by default & verify shows parallel note.
  const failedReport = {
    ok: false,
    finished: true,
    startedAt: 1_700_000_000_000,
    finishedAt: 1_700_000_012_000,
    version: '0.52.0',
    logFile: 'upgrade-2026-12-30T09-00-00-000Z.log',
    message: '备份校验失败',
    steps: [
      { step: 'backup', ok: true, message: 'copied', startedAt: 1_700_000_000_000, finishedAt: 1_700_000_003_000, durationMs: 3000 },
      { step: 'verify', ok: false, message: 'corrupted-page-marker', startedAt: 1_700_000_003_000, finishedAt: 1_700_000_012_000, durationMs: 9000 },
    ],
  };
  const failedHtml = await renderUi(
    h(LastUpgradeDialog, {
      open: true,
      onOpenChange: () => {},
      report: failedReport,
      initialLog: {
        ok: true,
        logFile: failedReport.logFile,
        content: '[2026-12-30 09:00:00.000] FAIL step=verify',
        truncated: false,
        bytes: 42,
      },
    }),
  );
  assert.ok(failedHtml.includes('corrupted-page-marker'), '失败时默认展开失败步骤详情');
  assert.ok(failedHtml.includes('与其它步骤同时进行'), 'verify 行须注明与其它步骤同时进行');
  assert.ok(failedHtml.includes('12.0s'), '应展示总耗时');
  assert.ok(failedHtml.includes('FAIL step=verify'), '应展示原始日志');

  // Offline poll returns report: null so UI preserves last known list.
  const offline = await evaluateUpgradePoll(
    {
      preIdentity: { pid: 1, commit: 'a', uptime: 10, startedAt: 100 },
      upgradeStartedAt: 200,
      fetchUpgradeStatus: async () => {
        throw new Error('ECONNREFUSED');
      },
      probeHealth: async () => false,
      fetchVersion: async () => null,
    },
    { sawRestart: true },
  );
  assert.equal(offline.status, 'pending');
  assert.equal(offline.report, null);

  // Verify phase text exists in zh-Hans, zh-Hant, and en.
  setLocalePreference('zh-Hans');
  assert.equal(getUpgradePhaseText('verify'), '正在校验备份…');
  setLocalePreference('zh-Hant');
  assert.equal(getUpgradePhaseText('verify'), '正在校驗備份…');
  setLocalePreference('en');
  assert.equal(getUpgradePhaseText('verify'), 'Verifying backup…');
  setLocalePreference('zh-Hans');
});
