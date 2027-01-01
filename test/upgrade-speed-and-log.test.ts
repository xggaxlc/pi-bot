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
  formatLogDuration,
  isValidUpgradeLogName,
  readUpgradeLogTail,
  runUpgrade,
} = await import('../src/cli/update.js');
const {
  backupDatabases,
  backupStamp,
  readUpgradeReport,
  verifyBackupFile,
  verifyBackupInChild,
  writeUpgradeReport,
} = await import('../src/ops/upgrade-guard.js');
const { main: runCliMain } = await import('../src/cli/index.js');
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
  fs.writeFileSync(path.join(seed, '.gitignore'), '/scratch/\nnode_modules\n.tmp-*/\n', 'utf8');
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
  assert.equal(/\(\d+ms\)/.test(logText), false, `日志不得含原始毫秒耗时:\n${logText}`);
  assert.match(logText, /total=(?:\d+\.\ds|\d+m \d+s)/);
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
    assert.equal(res.backup, undefined, '校验被取消的备份不得挂到 report.backup');
    assert.deepEqual(
      fs.readdirSync(path.join(dataDir, 'backups')),
      [path.basename(oldBackup)],
      '校验被取消时只应删除本次复制的新文件，旧的好备份必须保留',
    );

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
    assert.match(logText, /removed 1\/1 unverified backup file/);
    assert.equal(/\(\d+ms\)/.test(logText), false, `日志不得含原始毫秒耗时:\n${logText}`);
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
  const src = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'src/ops/backup/sqlite-child.ts'), 'utf8');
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

test('提前失败但校验已通过: 按 keepBackups 清理旧备份，保留最新 keep 份并更新 verify 步骤文案', async () => {
  const repo = makeRepoWithUpdate();
  const dataDir = makeDbDataDir('early-fail-verified');
  const oldestBackup = seedOldBackup(dataDir, Date.parse('2026-11-01T00:00:00.000Z'));
  const newerOldBackup = seedOldBackup(dataDir, Date.parse('2026-12-01T00:00:00.000Z'));

  let verifyDone = false;
  const res = await runUpgrade({
    targetDir: repo.target,
    branch: 'master',
    dataDir,
    keepBackups: 2,
    verifyBackupChild: async () => {
      verifyDone = true;
      return { ok: true };
    },
    runCommand: async (cmd, args) => {
      if (cmd === 'npm' && args[0] === 'run' && args[1] === 'typecheck') {
        for (let i = 0; i < 40 && !verifyDone; i += 1) {
          await new Promise((r) => setTimeout(r, 5));
        }
        assert.equal(verifyDone, true, '测试前提：typecheck 失败前校验必须已经通过');
        return { code: 1, stdout: '', stderr: 'TS2345: early fail after verify ok' };
      }
      return { code: 0, stdout: 'ok', stderr: '' };
    },
    writeStatus: true,
  });

  assert.equal(res.ok, false);
  assert.equal(fs.existsSync(oldestBackup), false, '超过 keepBackups 的最旧备份应被清理');
  assert.equal(fs.existsSync(newerOldBackup), true, 'keepBackups 范围内的旧好备份必须保留');
  assert.equal(res.backup?.removed.length, 1);
  assert.equal(res.backup?.files.length, 1);
  assert.equal(fs.existsSync(res.backup!.files[0]!.file), true, '已通过校验的新备份必须保留');
  const remaining = fs.readdirSync(path.join(dataDir, 'backups')).filter((name) => name.endsWith('.db')).sort();
  assert.deepEqual(
    remaining,
    [path.basename(newerOldBackup), path.basename(res.backup!.files[0]!.file)].sort(),
    '最终剩余备份数必须等于 keepBackups',
  );
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(dataDir, 'backups', 'upgrade-verified.json'), 'utf8')).stamp,
    res.backup!.stamp,
    '提前失败但校验通过的分支也应写入指向新集的已校验标记',
  );
  const verifyStep = res.steps.find((s) => s.step === 'verify');
  assert.equal(verifyStep?.ok, true);
  assert.match(verifyStep?.message ?? '', /保留最近 2 份/);
  assert.match(verifyStep?.message ?? '', /清理旧备份 1 个/);
});

test('提前失败且校验已明确失败: 保留本次副本供排查，不清理旧备份，不挂 report.backup', async () => {
  const repo = makeRepoWithUpdate();
  const dataDir = makeDbDataDir('early-fail-verify-failed');
  const oldBackup = seedOldBackup(dataDir, Date.parse('2026-12-01T00:00:00.000Z'));

  let verifyDone = false;
  const res = await runUpgrade({
    targetDir: repo.target,
    branch: 'master',
    dataDir,
    keepBackups: 1,
    verifyBackupChild: async () => {
      verifyDone = true;
      return { ok: false, error: 'corrupted btree leaf' };
    },
    runCommand: async (cmd, args) => {
      if (cmd === 'npm' && args[0] === 'run' && args[1] === 'typecheck') {
        for (let i = 0; i < 40 && !verifyDone; i += 1) {
          await new Promise((r) => setTimeout(r, 5));
        }
        assert.equal(verifyDone, true, '测试前提：typecheck 失败前校验必须已经结束');
        return { code: 1, stdout: '', stderr: 'TS2322: early fail after verify fail' };
      }
      return { code: 0, stdout: 'ok', stderr: '' };
    },
    writeStatus: true,
  });

  assert.equal(res.ok, false);
  assert.equal(res.backup, undefined, '校验失败的备份不得挂到 report.backup');
  assert.equal(fs.existsSync(oldBackup), true, '旧好备份不得被清理');
  const remaining = fs.readdirSync(path.join(dataDir, 'backups')).filter((name) => name.endsWith('.db'));
  assert.equal(remaining.length, 2, `校验明确失败时应保留本次副本供排查，实际: ${remaining.join(', ')}`);
  const failedList = JSON.parse(
    fs.readFileSync(path.join(dataDir, 'backups', 'upgrade-failed.json'), 'utf8'),
  ) as { stamps: string[] };
  assert.equal(failedList.stamps.length, 1, '校验明确失败时应将本次 stamp 记入 upgrade-failed.json');
  assert.equal(res.steps.find((s) => s.step === 'verify')?.ok, false);
});

test('无备份且探活失败: 回滚先 stop 再 restart，且提示不含「从未起来过」', async () => {
  const repo = makeRepoWithUpdate();
  const dataDir = makeDbDataDir('no-backup-probe-fail');
  const callOrder: string[] = [];

  const res = await runUpgrade({
    targetDir: repo.target,
    branch: 'master',
    dataDir,
    skipBackup: true,
    skipTypecheck: true,
    skipBuild: true,
    probeTimeoutMs: 40,
    probeIntervalMs: 5,
    stopService: async () => {
      callOrder.push('stop');
      return { ok: true, message: 'stopped' };
    },
    restartService: async () => {
      callOrder.push('restart');
      return { ok: true, message: 'restarted' };
    },
    probeHealth: async () => {
      // Fail the first probe (new version), succeed after rollback restart.
      const restartCount = callOrder.filter((c) => c === 'restart').length;
      if (restartCount === 1) return { ok: false, error: 'connection refused' };
      return { ok: true, status: 200, uptime: 1 };
    },
    writeStatus: false,
  });

  assert.equal(res.ok, false);
  assert.deepEqual(callOrder, ['restart', 'stop', 'restart'], '无备份探活失败回滚须先 stop 再 restart');
  assert.equal(res.rollback?.ok, true, res.rollback?.message);
  assert.equal(res.message.includes('从未起来过'), false, `提示不得误称从未起来过: ${res.message}`);
  assert.equal(
    (res.rollback?.message ?? '').includes('从未起来过'),
    false,
    `回滚消息不得误称从未起来过: ${res.rollback?.message}`,
  );
  assert.match(res.rollback?.message ?? '', /本次升级没有生成备份，数据库未改动/);
});

test('recovery-guard 不放宽脏树检查: 缺 /scratch/ 忽略规则时未跟踪升级日志照旧被拒绝', async () => {
  const repo = makeRepoWithUpdate();
  // Remove .gitignore on both seed/target? Writing directly to target makes .gitignore dirty; instead remove
  // the rule from a clean repo commit so only scratch/upgrade-*.log is untracked.
  fs.writeFileSync(path.join(repo.target, '.gitignore'), 'node_modules\n.tmp-*/\n', 'utf8');
  git(repo.target, ['add', '.gitignore']);
  git(repo.target, ['commit', '-m', 'drop scratch ignore']);
  const dataDir = makeDbDataDir('dirty-guard');

  const res = await runUpgrade({
    targetDir: repo.target,
    branch: 'master',
    dataDir,
    skipBackup: true,
    skipTypecheck: true,
    skipBuild: true,
    skipRestart: true,
    skipHealthProbe: true,
    writeStatus: true,
    writeLog: true,
  });

  assert.equal(res.ok, false);
  assert.match(res.message, /拒绝升级/);
  assert.match(res.message, /scratch\/upgrade-/);
});

test('PI_BOT_UPGRADE_LOG_FILE 读取后立刻删除，不泄漏给后续命令或服务进程', async () => {
  const repo = makeRepoWithUpdate();
  const dataDir = makeDbDataDir('env-leak');
  const inheritedName = 'upgrade-2026-12-30T01-02-03-456Z.log';
  const prev = process.env.PI_BOT_UPGRADE_LOG_FILE;
  process.env.PI_BOT_UPGRADE_LOG_FILE = inheritedName;
  let envDuringCommand: string | undefined = 'unset-check';
  let envDuringRestart: string | undefined = 'unset-check';
  try {
    const res = await runUpgrade({
      targetDir: repo.target,
      branch: 'master',
      dataDir,
      skipBuild: true,
      skipHealthProbe: true,
      runCommand: async () => {
        envDuringCommand = process.env.PI_BOT_UPGRADE_LOG_FILE;
        return { code: 0, stdout: 'ok', stderr: '' };
      },
      restartService: async () => {
        envDuringRestart = process.env.PI_BOT_UPGRADE_LOG_FILE;
        return { ok: true, message: 'restarted' };
      },
      writeStatus: true,
    });
    assert.equal(res.ok, true, res.message);
    assert.equal(res.logFile, inheritedName, '仍应读取并沿用父进程传入的日志文件名');
    assert.equal('PI_BOT_UPGRADE_LOG_FILE' in process.env, false, '读取后必须立刻 delete');
    assert.equal(envDuringCommand, undefined, '子命令期间环境变量应已清除');
    assert.equal(envDuringRestart, undefined, '重启服务期间环境变量应已清除');
  } finally {
    if (prev === undefined) delete process.env.PI_BOT_UPGRADE_LOG_FILE;
    else process.env.PI_BOT_UPGRADE_LOG_FILE = prev;
  }
});

test('formatLogDuration & CLI 脱钩日志去重: 耗时不用原始毫秒，脱钩 --foreground 不打印无时间戳行，前台保持原样', async () => {
  assert.equal(formatLogDuration(0), '0.0s');
  assert.equal(formatLogDuration(420), '0.4s');
  assert.equal(formatLogDuration(23_100), '23.1s');
  assert.equal(formatLogDuration(59_960), '1m 0s');
  assert.equal(formatLogDuration(88_000), '1m 28s');
  assert.equal(formatLogDuration(119_600), '2m 0s');

  const origLog = console.log;
  const origWarn = console.warn;
  const origError = console.error;
  const prevEnv = process.env.PI_BOT_UPGRADE_LOG_FILE;
  const prevExit = process.exitCode;
  const captured: string[] = [];
  console.log = (...args: unknown[]) => captured.push(args.map(String).join(' '));
  console.warn = (...args: unknown[]) => captured.push(args.map(String).join(' '));
  console.error = (...args: unknown[]) => captured.push(args.map(String).join(' '));

  try {
    // Detached child mode (`--foreground` + valid `PI_BOT_UPGRADE_LOG_FILE`).
    process.env.PI_BOT_UPGRADE_LOG_FILE = 'upgrade-2026-12-30T02-00-00-000Z.log';
    await runCliMain(['upgrade', '--foreground'], {
      runUpgrade: async (opts) => {
        opts.onProgress?.(1, 11, 'should not be printed');
        opts.onChangelog?.('changelog line');
        opts.onWarning?.('bad timeout env');
        return {
          ok: true,
          finished: true,
          startedAt: 1,
          finishedAt: 2,
          version: '0.52.0',
          message: '平滑升级成功',
          steps: [],
          inFlight: { blocked: false, total: 0, items: [], message: 'ok', error: 'locked' },
        };
      },
    });
    assert.equal(captured.length, 1, `脱钩模式仅保留带时间戳告警，实际: ${JSON.stringify(captured)}`);
    assert.match(captured[0]!, /^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}\] WARN bad timeout env$/);

    // Foreground terminal mode (no `PI_BOT_UPGRADE_LOG_FILE`) stays unchanged.
    captured.length = 0;
    delete process.env.PI_BOT_UPGRADE_LOG_FILE;
    await runCliMain(['upgrade'], {
      runUpgrade: async (opts) => {
        opts.onProgress?.(1, 11, '检查在途工作');
        opts.onChangelog?.('## v0.52.0');
        return {
          ok: true,
          finished: true,
          startedAt: 1,
          finishedAt: 2,
          version: '0.52.0',
          message: '平滑升级成功',
          steps: [],
        };
      },
    });
    assert.ok(captured.some((line) => line.includes('--- pi-bot 原生全自动平滑升级 ---')));
    assert.ok(captured.some((line) => line === '[1/11] 检查在途工作'));
    assert.ok(captured.some((line) => line.includes('## v0.52.0')));
    assert.ok(captured.some((line) => line.includes('平滑升级成功')));
    assert.ok(captured.some((line) => line.includes('当前运行版本: v0.52.0')));
  } finally {
    console.log = origLog;
    console.warn = origWarn;
    console.error = origError;
    process.exitCode = prevExit;
    if (prevEnv === undefined) delete process.env.PI_BOT_UPGRADE_LOG_FILE;
    else process.env.PI_BOT_UPGRADE_LOG_FILE = prevEnv;
  }
});

test('等待后台校验期间持续落 heartbeatAt，且备份复制包在 withHeartbeat 内', async () => {
  const repo = makeRepoWithUpdate();
  const dataDir = makeDbDataDir('verify-heartbeat');
  const seenHeartbeats: Array<number | undefined> = [];

  const res = await runUpgrade({
    targetDir: repo.target,
    branch: 'master',
    dataDir,
    heartbeatMs: 15,
    skipTypecheck: true,
    skipBuild: true,
    skipRestart: true,
    skipHealthProbe: true,
    verifyBackupChild: async () => {
      // Wait for the pipeline to reach the sync gate and tick heartbeats while awaiting verify.
      for (let i = 0; i < 6; i += 1) {
        await new Promise((r) => setTimeout(r, 25));
        seenHeartbeats.push(readUpgradeReport(dataDir)?.heartbeatAt);
      }
      return { ok: true };
    },
    writeStatus: true,
  });

  assert.equal(res.ok, true, res.message);
  const defined = seenHeartbeats.filter((v): v is number => typeof v === 'number');
  assert.ok(defined.length >= 2, `等待后台校验期间应持续刷新 heartbeatAt，实际: ${JSON.stringify(seenHeartbeats)}`);
  assert.ok(defined[defined.length - 1]! > defined[0]!, `heartbeatAt 应递增，实际: ${JSON.stringify(defined)}`);

  const runSrc = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'src/ops/upgrade/run.ts'), 'utf8');
  assert.match(runSrc, /withHeartbeat\(\(\) =>\s*copyDatabasesForUpgrade\(/, '备份复制必须包在 withHeartbeat 内');
  assert.match(runSrc, /withHeartbeat\(\(\) => verifyDonePromise/, '等待后台校验必须包在 withHeartbeat 内');
});

test('双目录升级：后台备份校验失败后回滚并把旧版前端同步回 liveDir，同步失败不能报回滚成功（#1230）', async () => {
  const makeFixture = (tag: string) => {
    const repo = makeRepoWithUpdate();
    const remoteUrl = git(repo.target, ['remote', 'get-url', 'origin']);
    const oldSha = repo.headBefore;
    const liveDir = path.join(mkTemp(`pi-bot-dual-${tag}-`), 'live');
    git(path.dirname(liveDir), ['clone', remoteUrl, liveDir]);
    git(liveDir, ['checkout', oldSha]);
    for (const dir of [repo.target, liveDir]) {
      fs.appendFileSync(path.join(dir, '.git/info/exclude'), '\npublic/\n', 'utf8');
      fs.mkdirSync(path.join(dir, 'public/assets'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'public/index.html'), '<html>old-v1</html>', 'utf8');
      fs.writeFileSync(path.join(dir, 'public/assets/old.js'), '/* old */', 'utf8');
    }
    const dataDir = makeDbDataDir(`dual-${tag}`);
    return { repo, oldSha, liveDir, dataDir };
  };

  const mockBuild = (targetDir: string, oldSha: string) => async (cmd: string, args: string[]) => {
    if (cmd === 'npm' && args[0] === 'run' && args[1] === 'build:web') {
      const head = git(targetDir, ['rev-parse', 'HEAD']);
      const isOld = head === oldSha;
      const assetsDir = path.join(targetDir, 'public/assets');
      fs.rmSync(assetsDir, { recursive: true, force: true });
      fs.mkdirSync(assetsDir, { recursive: true });
      fs.writeFileSync(path.join(targetDir, 'public/index.html'), isOld ? '<html>old-v1</html>' : '<html>new-v2</html>', 'utf8');
      fs.writeFileSync(path.join(assetsDir, isOld ? 'old.js' : 'new.js'), isOld ? '/* old */' : '/* new */', 'utf8');
    }
    return { code: 0, stdout: 'ok', stderr: '' };
  };

  // Case A: 普通目录 liveDir/public，后台 verify 失败 → targetDir 与 liveDir 两处前端都回到 old-v1。
  const a = makeFixture('ok');
  const resA = await runUpgrade({
    targetDir: a.repo.target,
    liveDir: a.liveDir,
    branch: 'master',
    dataDir: a.dataDir,
    skipTypecheck: true,
    skipRestart: true,
    skipHealthProbe: true,
    verifyBackupChild: async () => ({ ok: false, error: 'corrupted backup copy' }),
    runCommand: mockBuild(a.repo.target, a.oldSha),
    writeStatus: true,
  });
  assert.equal(resA.ok, false);
  assert.equal(resA.rollback?.ok, true, resA.rollback?.message);
  assert.equal(fs.readFileSync(path.join(a.repo.target, 'public/index.html'), 'utf8'), '<html>old-v1</html>');
  assert.equal(fs.readFileSync(path.join(a.liveDir, 'public/index.html'), 'utf8'), '<html>old-v1</html>');
  assert.equal(fs.existsSync(path.join(a.repo.target, 'public/assets/old.js')), true);
  assert.equal(fs.existsSync(path.join(a.liveDir, 'public/assets/old.js')), true);
  assert.equal(fs.existsSync(path.join(a.repo.target, 'public/assets/new.js')), false);
  assert.equal(fs.existsSync(path.join(a.liveDir, 'public/assets/new.js')), false);
  const failedList = JSON.parse(
    fs.readFileSync(path.join(a.dataDir, 'backups', 'upgrade-failed.json'), 'utf8'),
  ) as { stamps: string[] };
  assert.equal(failedList.stamps.length, 1, 'verify 失败须写入坏备份名单');

  // Case B: liveDir/public/index.html 在回滚重建后变成目录，导致同步写回失败 → rollback.ok 必须为 false。
  const b = makeFixture('sync-fail');
  let bBuildCount = 0;
  const bBuildBase = mockBuild(b.repo.target, b.oldSha);
  const resB = await runUpgrade({
    targetDir: b.repo.target,
    liveDir: b.liveDir,
    branch: 'master',
    dataDir: b.dataDir,
    skipTypecheck: true,
    skipRestart: true,
    skipHealthProbe: true,
    verifyBackupChild: async () => ({ ok: false, error: 'corrupted backup copy' }),
    runCommand: async (cmd, args) => {
      const out = await bBuildBase(cmd, args);
      if (cmd === 'npm' && args[0] === 'run' && args[1] === 'build:web') {
        bBuildCount += 1;
        if (bBuildCount === 2) {
          const idxPath = path.join(b.liveDir, 'public/index.html');
          fs.rmSync(idxPath, { force: true });
          fs.mkdirSync(idxPath, { recursive: true });
        }
      }
      return out;
    },
    writeStatus: true,
  });
  assert.equal(resB.ok, false);
  assert.equal(resB.rollback?.ok, false, '静态资源同步回 liveDir 失败时回滚不能报成功');
  assert.match(resB.rollback?.message ?? '', /同步前端静态资源到部署目录/);
  assert.match(resB.rollback?.message ?? '', /git reset 不会恢复/, '手动步骤须说明 git reset 恢复不了 public/');
  assert.match(resB.rollback?.message ?? '', /npm run build:web/);

  // Case C: liveDir/public 是指向 targetDir/public 的符号链接 → 回滚跳过同步且 ok:true。
  const c = makeFixture('symlink');
  fs.rmSync(path.join(c.liveDir, 'public'), { recursive: true, force: true });
  fs.symlinkSync(path.join(c.repo.target, 'public'), path.join(c.liveDir, 'public'));
  const resC = await runUpgrade({
    targetDir: c.repo.target,
    liveDir: c.liveDir,
    branch: 'master',
    dataDir: c.dataDir,
    skipTypecheck: true,
    skipRestart: true,
    skipHealthProbe: true,
    verifyBackupChild: async () => ({ ok: false, error: 'corrupted backup copy' }),
    runCommand: mockBuild(c.repo.target, c.oldSha),
    writeStatus: true,
  });
  assert.equal(resC.ok, false);
  assert.equal(resC.rollback?.ok, true, resC.rollback?.message);
  assert.equal(fs.lstatSync(path.join(c.liveDir, 'public')).isSymbolicLink(), true);
  assert.equal(fs.readFileSync(path.join(c.liveDir, 'public/index.html'), 'utf8'), '<html>old-v1</html>');
});

test('升级时间轴：根与 web 两次 npm ci 时，第二次未返回前 deps 保持 running（#1231）', async () => {
  const { createUpgradeTracker } = await import('../src/ops/upgrade/step-log.js');
  const { runDepsStep } = await import('../src/ops/upgrade/steps-build.js');
  const { buildUpgradeStepRows } = await importWeb<typeof import('../web/src/features/settings/about/upgradePoll')>(
    'features/settings/about/upgradePoll',
  );

  const targetDir = mkTemp('pi-bot-deps-timeline-target-');
  const dataDir = mkTemp('pi-bot-deps-timeline-data-');
  fs.mkdirSync(path.join(targetDir, 'web'), { recursive: true });
  fs.writeFileSync(path.join(targetDir, 'package-lock.json'), '{"v":2}', 'utf8');
  fs.writeFileSync(path.join(targetDir, 'web/package-lock.json'), '{"v":2}', 'utf8');

  let clock = 1_000;
  const tracker = createUpgradeTracker({
    targetDir,
    dataDir,
    now: () => clock,
    writeStatus: false,
    writeLog: false,
    heartbeatMs: 0,
    notify: () => {},
  });

  const depsRow = () => buildUpgradeStepRows(tracker.report, clock).find((r) => r.step === 'deps')!;

  let rootStartedResolve!: () => void;
  const rootStarted = new Promise<void>((r) => (rootStartedResolve = r));
  let releaseRoot!: () => void;
  const rootGate = new Promise<void>((r) => (releaseRoot = r));

  let webStartedResolve!: () => void;
  const webStarted = new Promise<void>((r) => (webStartedResolve = r));
  let releaseWeb!: () => void;
  const webGate = new Promise<void>((r) => (releaseWeb = r));

  const promise = runDepsStep({
    targetDir,
    dataDir,
    headBefore: 'abcdef1234567890',
    platform: 'linux',
    stamp: '2026-12-31T00-00-00-000Z',
    locksBefore: { files: { 'package-lock.json': 'old-root', 'web/package-lock.json': 'old-web' } },
    effectiveCheckpoint: { phase: 'deps', pid: 1, startedAt: 500, dirs: ['', 'web'], stage: 'post-merge' },
    parkedDirs: {},
    command: async (_cmd, args, cwd) => {
      assert.deepEqual(args, ['ci']);
      if (path.resolve(cwd) === path.resolve(targetDir)) {
        rootStartedResolve();
        await rootGate;
        return { code: 0, stdout: 'root ok', stderr: '' };
      }
      webStartedResolve();
      await webGate;
      return { code: 0, stdout: 'web ok', stderr: '' };
    },
    now: () => clock,
    tracker,
    runRollback: async () => ({ attempted: false, ok: false, commit: '', restored: [], message: '' }),
  });

  // 1) 中断恢复说明 addStep 之后、根 npm ci 尚未返回前：deps 必须仍为 running 且明细可见。
  await rootStarted;
  clock = 2_000;
  const rowDuringRoot = depsRow();
  assert.equal(rowDuringRoot.status, 'running', '中断恢复说明后、根 npm ci 运行期间 deps 必须保持 running');
  assert.equal(rowDuringRoot.elapsedMs, 1_000);
  assert.ok(rowDuringRoot.details.some((d) => d.includes('强制重装')));

  // 2) 根 npm ci 完成、web npm ci 仍在运行期间：deps 必须仍为 running，明细包含「npm ci 完成 (.)」。
  clock = 5_000;
  releaseRoot();
  await webStarted;
  clock = 8_000;
  const rowDuringWeb = depsRow();
  assert.equal(rowDuringWeb.status, 'running', 'web npm ci 尚未返回时 deps 必须保持 running');
  assert.equal(rowDuringWeb.elapsedMs, 7_000, '阶段计时应从阶段开始持续累计');
  assert.ok(rowDuringWeb.details.some((d) => d.includes('npm ci 完成 (.)')));

  // 3) 全部完成后：deps 变为 ok 且包含两条完成明细。
  clock = 12_000;
  releaseWeb();
  const outcome = await promise;
  assert.equal(outcome.ok, true);
  const rowDone = depsRow();
  assert.equal(rowDone.status, 'ok');
  assert.ok(rowDone.details.some((d) => d.includes('npm ci 完成 (.)')));
  assert.ok(rowDone.details.some((d) => d.includes('npm ci 完成 (web)')));
});

test('syncPublicAssets：requireIndex 缺 index 不动目标、无 assets 清旧 assets、悬挂软链跳过（#1230）', async () => {
  const { syncPublicAssets } = await import('../src/ops/upgrade/runner.js');
  const targetDir = mkTemp('pi-bot-sync-pub-target-');
  const liveDir = mkTemp('pi-bot-sync-pub-live-');
  fs.mkdirSync(path.join(liveDir, 'public/assets'), { recursive: true });
  fs.writeFileSync(path.join(liveDir, 'public/index.html'), '<html>live-old</html>', 'utf8');
  fs.writeFileSync(path.join(liveDir, 'public/assets/live-old.js'), 'live-old', 'utf8');

  // 1) requireIndex: true 且源无 index.html：抛错且在删改 liveDir 之前中止。
  assert.throws(() => syncPublicAssets(targetDir, liveDir, { requireIndex: true }), /public\/index\.html 不存在/);
  assert.equal(fs.readFileSync(path.join(liveDir, 'public/index.html'), 'utf8'), '<html>live-old</html>');
  assert.equal(fs.existsSync(path.join(liveDir, 'public/assets/live-old.js')), true);

  // 2) 源有 index.html 无 assets：清掉目标旧 assets 并覆盖 index.html（升级同步与回滚共用）。
  fs.mkdirSync(path.join(targetDir, 'public'), { recursive: true });
  fs.writeFileSync(path.join(targetDir, 'public/index.html'), '<html>restored</html>', 'utf8');
  const synced = syncPublicAssets(targetDir, liveDir, { requireIndex: true });
  assert.equal(synced.skippedSymlink, false);
  assert.equal(fs.readFileSync(path.join(liveDir, 'public/index.html'), 'utf8'), '<html>restored</html>');
  assert.equal(fs.existsSync(path.join(liveDir, 'public/assets')), false, '源无 assets 时不得残留旧 assets');

  // 3) liveDir/public 是指向不存在目录的悬挂软链：跳过且不写穿软链目标。
  const danglingLive = mkTemp('pi-bot-sync-pub-dangling-');
  const missingTarget = path.join(danglingLive, 'nonexistent-public');
  fs.symlinkSync(missingTarget, path.join(danglingLive, 'public'));
  const skipped = syncPublicAssets(targetDir, danglingLive, { requireIndex: true });
  assert.equal(skipped.skippedSymlink, true);
  assert.equal(fs.lstatSync(path.join(danglingLive, 'public')).isSymbolicLink(), true);
  assert.equal(fs.existsSync(missingTarget), false, '悬挂软链目标不得被创建');
});

test('升级时间轴：两次 npm ci 中第二次失败时 deps 立即清除 running 并显示 failed（#1231）', async () => {
  const { createUpgradeTracker } = await import('../src/ops/upgrade/step-log.js');
  const { runDepsStep } = await import('../src/ops/upgrade/steps-build.js');
  const { buildUpgradeStepRows } = await importWeb<typeof import('../web/src/features/settings/about/upgradePoll')>(
    'features/settings/about/upgradePoll',
  );

  const targetDir = mkTemp('pi-bot-deps-fail-target-');
  const dataDir = mkTemp('pi-bot-deps-fail-data-');
  fs.mkdirSync(path.join(targetDir, 'web'), { recursive: true });
  fs.writeFileSync(path.join(targetDir, 'package-lock.json'), '{"v":2}', 'utf8');
  fs.writeFileSync(path.join(targetDir, 'web/package-lock.json'), '{"v":2}', 'utf8');

  let clock = 1_000;
  const tracker = createUpgradeTracker({
    targetDir,
    dataDir,
    now: () => clock,
    writeStatus: false,
    writeLog: false,
    heartbeatMs: 0,
    notify: () => {},
  });

  let ciCalls = 0;
  let runningDepsAtRollback: boolean | undefined;
  const outcome = await runDepsStep({
    targetDir,
    dataDir,
    headBefore: 'abcdef1234567890',
    platform: 'linux',
    stamp: '2026-12-31T00-00-00-000Z',
    locksBefore: { files: { 'package-lock.json': '0'.repeat(64), 'web/package-lock.json': '0'.repeat(64) } },
    effectiveCheckpoint: { phase: 'deps', pid: 1, startedAt: 500, dirs: ['web'], stage: 'install' },
    parkedDirs: {},
    command: async (_cmd, args) => {
      assert.deepEqual(args, ['ci']);
      ciCalls += 1;
      if (ciCalls === 1) {
        clock += 2_000;
        return { code: 0, stdout: 'first ok', stderr: '' };
      }
      clock += 3_000;
      return { code: 1, stdout: '', stderr: 'second npm ci exploded' };
    },
    now: () => clock,
    tracker,
    runRollback: async () => {
      runningDepsAtRollback = (tracker.report.runningSteps ?? []).some((item) => item.step === 'deps');
      return { attempted: true, ok: true, commit: 'abcdef1234567890', restored: [], message: 'rolled back' };
    },
  });

  assert.equal(outcome.ok, false);
  assert.equal(ciCalls, 2, '第二次 npm ci 失败即中止，不再装第三个');
  assert.equal(runningDepsAtRollback, false, '失败 addStep 后、回滚开始前就必须清掉 deps 运行态');
  assert.equal((tracker.report.runningSteps ?? []).some((item) => item.step === 'deps'), false);

  const row = buildUpgradeStepRows(tracker.report, clock).find((r) => r.step === 'deps')!;
  assert.equal(row.status, 'failed');
  assert.equal(row.durationMs, 5_000, '中断说明条目 durationMs=0 不虚增阶段总耗时');
  assert.ok(row.details.some((d) => d.includes('npm ci 完成')));
  assert.ok(row.details.some((d) => d.includes('npm ci 失败') && d.includes('second npm ci exploded')));
});
