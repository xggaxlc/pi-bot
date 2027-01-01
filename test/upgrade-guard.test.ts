import assert from 'node:assert/strict';
import child_process from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { after } from 'node:test';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { Hono } from 'hono';

import type { execGit } from '../src/cli/update.js';
import type { UpgradeReport } from '../src/ops/upgrade-guard.js';
import type { BoardTask } from '../src/domain/types.js';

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

const { runUpgrade } = await import('../src/cli/update.js');
import { createEmptyLedger } from './helpers/workitems-ledger.js';
const {
  BACKUP_KEEP,
  IN_FLIGHT_STATUSES,
  backupDatabases,
  changedLockfiles,
  checkInFlightWork,
  formatInFlightReport,
  isFollowUpAlarm,
  isRoutineAlarm,
  lockfileFingerprints,
  normalizeTaskKind,
  pruneBackups,
  readUpgradeNotes,
  verifyBackupFile,
} = await import('../src/ops/upgrade-guard.js');
const { BotDb } = await import('../src/db.js');
const { registerSystemUpgrade } = await import('../src/routes/system-upgrade.js');

/** Every temp directory a test creates; removed once at the end instead of in each `finally`. */
const tempDirs: string[] = [envDataDir];

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------- fixtures

interface HarnessTaskSeed {
  id: number;
  /** Real harness statuses only: the `tasks.status` CHECK constraint rejects anything else. */
  status: 'pending' | 'running' | 'waiting' | 'sleeping' | 'completing' | 'terminal';
  /** 解码后的任务 kind（pi-bot 传给 durable 的那个值，如 `app.routine`）。默认按 durable 的写法存成 JSON 编码。 */
  kind?: string;
  /** 直接写进 `tasks.kind` 列的原文：老库 / 最小形状，以及不是合法 JSON 的怪值。 */
  rawKind?: string;
  /** 任务的 `record` 单元格，默认 `{ id }`。`app.routine` 的相位在 `state.checkpoint.phase` 里。 */
  record?: unknown;
  conversationId?: number;
}

interface BoardTaskSeed {
  id: string;
  title: string;
  /** The board's own view; the harness status is what decides, this is just what the user sees. */
  status: string;
  botId: string;
  runtimeTaskId: string | null;
  createdAt?: number;
}

interface DataDirSeed {
  /** Written as `bots/<id>/bot.yaml`, the way the platform stores it. */
  bots?: { id: string; name: string }[];
  boardTasks?: BoardTaskSeed[];
  tasks?: HarnessTaskSeed[];
  /** Rows in a throwaway `marker` table, so a test can tell the live file from the restored copy. */
  markers?: string[];
  /** Skip creating `bot.db` at all (a fresh data directory). */
  withoutBotDb?: boolean;
  /** Skip creating `runtime.db` at all (a data directory that never ran the harness). */
  withoutRuntimeDb?: boolean;
}

/**
 * A data directory shaped like a real one: `bot.db` through the real store (so the queries the guard
 * issues are the ones production sees) and `runtime.db` through pi-durable's own migrations.
 */
async function makeDataDir(seed: DataDirSeed = {}): Promise<string> {
  const dataDir = tempDir('pi-bot-upgrade-guard-data-');

  if (!seed.withoutBotDb) {
    const store = new BotDb(path.join(dataDir, 'bot.db'));
    try {
      store.db.exec('CREATE TABLE IF NOT EXISTS marker (v TEXT NOT NULL)');
      for (const value of seed.markers ?? []) store.db.prepare('INSERT INTO marker (v) VALUES (?)').run(value);
      // 看板行写 `work_items`（C1-f2 工单 D；`upgrade-guard.readLedger` 读的就是这张表）。走真实的
      // `upsertTask`，列映射与产品一致；`work_items` 的 schema 由 `createEmptyLedger()` 补齐。
      createEmptyLedger(store.db);
      for (const task of seed.boardTasks ?? []) {
        store.upsertTask({
          id: task.id,
          title: task.title,
          spec: 'spec',
          priority: 'normal',
          status: task.status as BoardTask['status'],
          fromBotId: 'b-from',
          fromConversationId: 'c-from',
          toBotId: task.botId,
          conversationId: null,
          runtimeTaskId: task.runtimeTaskId,
          depth: 1,
          progress: '',
          result: '',
          error: '',
          createdAt: task.createdAt ?? 1_700_000_000_000,
          updatedAt: task.createdAt ?? 1_700_000_000_000,
          completedAt: null,
        });
      }
    } finally {
      store.close();
    }
  }

  for (const bot of seed.bots ?? []) {
    fs.mkdirSync(path.join(dataDir, 'bots', bot.id), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'bots', bot.id, 'bot.yaml'), `id: ${bot.id}\nname: ${bot.name}\n`, 'utf8');
  }

  if (!seed.withoutRuntimeDb) {
    const runtimeDb = path.join(dataDir, 'runtime.db');
    // Migrations are durable's; inserting after closing its storage keeps the file byte-identical to one
    // the harness wrote (WAL + STRICT tables + the status CHECK constraint).
    const storage = await openNodeSqliteStorage(runtimeDb);
    await storage.close();
    if ((seed.tasks ?? []).length > 0) {
      const db = new DatabaseSync(runtimeDb);
      try {
        const insert = db.prepare(
          `INSERT INTO tasks (id, conversation_id, kind, status, abort_requested, background, record)
           VALUES (?, ?, ?, ?, 0, 0, ?)`,
        );
        for (const task of seed.tasks ?? []) {
          insert.run(
            task.id,
            task.conversationId ?? 1,
            // pi-durable 的 `tasks.kind` 是 **JSON 编码**过的字符串（`"app.routine"`，前后带引号；见 durable 的
            // `dist/storage/store/tables.js`）。夹具按它的写法来 —— 存裸值等于测一种真库里不存在的形状，
            // G-alarm 那个 `row.kind === 'app.routine'` 恒假就是这么漏过去的。
            task.rawKind ?? JSON.stringify(task.kind ?? 'pi.agent'),
            task.status,
            JSON.stringify(task.record ?? { id: task.id }),
          );
        }
      } finally {
        db.close();
      }
    }
  }

  return dataDir;
}

/** Rows of the `marker` table as they are on disk right now. */
function readMarkers(dataDir: string): string[] {
  const db = new DatabaseSync(path.join(dataDir, 'bot.db'));
  try {
    return (db.prepare('SELECT v FROM marker ORDER BY rowid').all() as { v: string }[]).map((row) => row.v);
  } finally {
    db.close();
  }
}

interface FakeGit {
  calls: string[][];
  fn: typeof execGit;
}

/** Records every git invocation and pretends it worked; used where the pipeline must not touch git at all. */
function fakeGit(): FakeGit {
  const calls: string[][] = [];
  const fn = ((args: string[]) => {
    calls.push(args);
    return { code: 0, stdout: '', stderr: '' };
  }) as typeof execGit;
  return { calls, fn };
}

interface FakeCommand {
  calls: { cmd: string; args: string[]; cwd: string }[];
  fn: (cmd: string, args: string[], cwd: string) => Promise<{ code: number; stdout: string; stderr: string }>;
}

/** Records `npm ci` / `npm run typecheck` / `npm run build:web` without spawning anything. */
function fakeCommand(): FakeCommand {
  const calls: FakeCommand['calls'] = [];
  const fn: FakeCommand['fn'] = async (cmd, args, cwd) => {
    calls.push({ cmd, args, cwd });
    return { code: 0, stdout: '', stderr: '' };
  };
  return { calls, fn };
}

interface FakeService {
  calls: number;
  /** What the fake does on each call, in order; `undefined` means "just succeed". */
  onCall?: (call: number) => void;
  fn: (config: { dataDir: string }) => Promise<{ ok: boolean; message: string }>;
}

function fakeService(onCall?: (call: number) => void): FakeService {
  const state: FakeService = {
    calls: 0,
    onCall,
    fn: async () => {
      state.calls += 1;
      state.onCall?.(state.calls);
      return { ok: true, message: `假重启 #${state.calls}` };
    },
  };
  return state;
}

interface FakeProbe {
  calls: number;
  fn: (port: number, timeoutMs?: number) => Promise<{ ok: boolean; error?: string }>;
}

/**
 * A health probe that answers `healthy()` on every attempt.
 *
 * `probeTimeoutMs` is set to tens of milliseconds in these tests: `waitForHealth()` waits on the real
 * clock on purpose, so a short window is what keeps the rollback test fast.
 */
function fakeProbe(healthy: () => boolean): FakeProbe {
  const state: FakeProbe = {
    calls: 0,
    fn: async () => {
      state.calls += 1;
      return healthy() ? { ok: true } : { ok: false, error: '连接被拒绝 (测试注入)' };
    },
  };
  return state;
}

/** A repo the pipeline can really fetch into: a local bare remote plus a clone acting as the live tree. */
interface FakeRepo {
  seed: string;
  remote: string;
  target: string;
}

function gitExec(args: string, cwd: string): string {
  return child_process.execSync(`git ${args}`, { cwd, stdio: 'ignore', encoding: 'utf8' });
}

function makeRepo(files: Record<string, string>): FakeRepo {
  const base = tempDir('pi-bot-upgrade-guard-git-');
  const remote = path.join(base, 'remote.git');
  const seed = path.join(base, 'seed');
  const target = path.join(base, 'target');

  child_process.execSync(`git init --bare "${remote}"`, { stdio: 'ignore' });
  fs.mkdirSync(seed);
  gitExec('init', seed);
  gitExec('config user.email "test@example.com"', seed);
  gitExec('config user.name "Test Runner"', seed);
  writeFiles(seed, files);
  gitExec('add -A', seed);
  gitExec('commit -m "init"', seed);
  gitExec(`remote add origin "${remote}"`, seed);
  gitExec('push origin master', seed);

  child_process.execSync(`git clone "${remote}" "${target}"`, { stdio: 'ignore' });
  gitExec('config user.email "test@example.com"', target);
  gitExec('config user.name "Test Runner"', target);
  return { seed, remote, target };
}

function writeFiles(dir: string, files: Record<string, string>): void {
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content, 'utf8');
  }
}

/** Commit on top of the seed and push it, i.e. "a new version is available". */
function pushChange(repo: FakeRepo, files: Record<string, string>, message: string): void {
  writeFiles(repo.seed, files);
  gitExec('add -A', repo.seed);
  gitExec(`commit -m "${message}"`, repo.seed);
  gitExec('push origin master', repo.seed);
}

function headOf(dir: string): string {
  return child_process.execSync('git rev-parse HEAD', { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
}

/** A target directory that is not a git repo: enough for the cases that must stop before git. */
function makePlainDir(): string {
  const dir = tempDir('pi-bot-upgrade-guard-plain-');
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'pi-bot', version: '0.2.0' }), 'utf8');
  return dir;
}

// ---------------------------------------------------------------- 在途检查

test('在途检查: sleeping / waiting 都算在途，并用工单标题和 Bot 名字命名（不是一串 id）', async () => {
  const dataDir = await makeDataDir({
    bots: [{ id: 'b-doujian', name: '豆见' }],
    boardTasks: [
      // 板上还写着 running，harness 已经睡了：判定必须跟 harness 走。
      { id: 't-night', title: '夜间巡检', status: 'running', botId: 'b-doujian', runtimeTaskId: '7' },
      { id: 't-done', title: '早就完事的工单', status: 'completed', botId: 'b-doujian', runtimeTaskId: '8' },
    ],
    tasks: [
      { id: 7, status: 'sleeping', kind: 'pi.agent' },
      { id: 8, status: 'terminal', kind: 'pi.agent' },
      { id: 9, status: 'waiting', kind: 'tool' },
    ],
  });

  const report = checkInFlightWork({ dataDir });
  assert.equal(report.blocked, true);
  assert.equal(report.total, 2, 'terminal 的不算在途');
  assert.equal(report.items.length, 2);

  const named = report.items.find((item) => item.runtimeTaskId === '7');
  assert.ok(named, '在途清单里要有 7 号任务');
  assert.equal(named.type, 'task');
  assert.equal(named.label, '任务');
  assert.equal(named.title, '夜间巡检');
  assert.equal(named.botName, '豆见');
  assert.equal(named.status, 'sleeping');

  // 板上没有的 harness 任务照样算在途，只是叫不出名字。
  const unnamed = report.items.find((item) => item.runtimeTaskId === '9');
  assert.ok(unnamed);
  assert.equal(unnamed.type, 'runtime');
  assert.equal(unnamed.status, 'waiting');

  const lines = formatInFlightReport(report);
  assert.ok(lines[0]!.includes('有 2 项工作还在途'));
  assert.ok(lines.some((line) => line.includes('夜间巡检') && line.includes('豆见') && line.includes('sleeping')));

  // 清单过长时只列前 N 条，剩下的只报数量（对话框不能因为 100 个工单而刷屏）。
  const truncated = formatInFlightReport(report, { limit: 1 });
  assert.ok(truncated.some((line) => line.includes('另有 1 项未列出')));

  // 数据目录里根本没有 runtime.db：没有在途工作，不该拦。
  const fresh = await makeDataDir({ withoutRuntimeDb: true });
  assert.equal(checkInFlightWork({ dataDir: fresh }).blocked, false);
});

test('在途检查: 状态清单与 durable 的 tasks.status 约束一致（sleeping 必须在，blocked 不存在）', () => {
  const statuses: readonly string[] = IN_FLIGHT_STATUSES;
  for (const status of ['pending', 'running', 'waiting', 'sleeping', 'completing']) {
    assert.ok(statuses.includes(status), `${status} 必须算在途`);
  }
  assert.equal(statuses.includes('terminal'), false, 'terminal 是唯一结算状态，不能算在途');
  assert.equal(statuses.includes('blocked'), false, 'runtime.db 的 CHECK 约束里没有 blocked 这个状态');
});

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

test('d-② restart 失败 (stage=start): 只退代码，不把窗口内旧服务写的数据换回备份（review §2-5）', async () => {
  const repo = makeRepo({ 'package.json': JSON.stringify({ name: 'pi-bot', version: '0.2.0' }) });
  const headBefore = headOf(repo.target);
  pushChange(repo, { 'package.json': JSON.stringify({ name: 'pi-bot', version: '0.3.0' }), 'v2.txt': '新版本\n' }, 'feat: 新版本');

  const dataDir = await makeDataDir({ markers: ['升级前的数据'] });
  // 第一次重启（升级后拉起新版本）失败；回滚里的那次重启成功。
  // `stage: 'start'` 的现场：新实例从未起来过，而升级窗口内**旧服务**一直在正常写库 —— 这里用一行「窗口内写入」
  // 代表它。回滚如果拿升级前的备份覆盖 bot.db，那一行就没了。
  const restart = {
    calls: 0,
    fn: async (_config: { dataDir: string }) => {
      restart.calls += 1;
      if (restart.calls !== 1) return { ok: true, message: `假重启 #${restart.calls}` };
      const db = new DatabaseSync(path.join(dataDir, 'bot.db'));
      try {
        db.prepare('INSERT INTO marker (v) VALUES (?)').run('窗口内旧服务写入');
      } finally {
        db.close();
      }
      return {
        ok: false,
        stage: 'start' as const,
        message: '假重启 #1: 旧实例已停止，但新实例没有起来（/health 超时）',
      };
    },
  };
  const stop = fakeService();
  const probe = fakeProbe(() => true);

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

  assert.equal(res.ok, false, '新版本起不来，整体就是失败');
  assert.equal(res.rollback?.attempted, true, '重启失败必须进回滚，而不是直接收尾');
  assert.equal(res.rollback?.ok, true, `回滚应当成功: ${res.rollback?.message}`);
  assert.equal(res.rollback?.commit, headBefore);

  const restartStep = res.steps.find((step) => step.step === 'restart');
  assert.equal(restartStep?.ok, false, 'restart 这一步要标失败');
  assert.ok(res.steps.some((step) => step.step === 'rollback' && step.ok), '报告里要有成功的 rollback 步骤');

  // 代码真的退回去了：HEAD 回到升级前，新版本的文件不见了。
  assert.equal(headOf(repo.target), headBefore, 'HEAD 必须回到升级前的 commit');
  assert.equal(fs.existsSync(path.join(repo.target, 'v2.txt')), false, '新版本的文件应当被 reset 掉');

  // 数据库**没被**备份覆盖：窗口里旧服务写的那行还在（这正是拿备份覆盖会丢掉的数据）。
  assert.equal(res.rollback?.restored.length, 0, 'stage=start 不该恢复任何数据库文件');
  assert.deepEqual(readMarkers(dataDir), ['升级前的数据', '窗口内旧服务写入'], '窗口内的写入不能被备份覆盖');

  // 重启两次（升级一次失败 + 回滚后一次成功）；不换库 => 不需要停服务。
  assert.equal(restart.calls, 2);
  assert.equal(stop.calls, 0, '不换库就不该停服务');
  assert.ok(res.message.includes('回滚'), `报告要写清走了回滚: ${res.message}`);
  assert.ok(res.message.includes('只退了代码'), `报告要写明没换数据库: ${res.message}`);
});

test('d-③ restart 在「停不下来」阶段失败: 不回滚，不在活服务上 reset 代码 / 换数据库', async () => {
  const repo = makeRepo({ 'package.json': JSON.stringify({ name: 'pi-bot', version: '0.2.0' }) });
  const headBefore = headOf(repo.target);
  pushChange(repo, { 'package.json': JSON.stringify({ name: 'pi-bot', version: '0.3.0' }), 'v2.txt': '新版本\n' }, 'feat: 新版本');
  const newHead = headOf(repo.seed);

  const dataDir = await makeDataDir({ markers: ['升级前的数据'] });
  // 最坏的真实形态：旧实例还在跑（提权进程 / taskkill 被拒），服务根本没停下来。
  const restart = {
    calls: 0,
    fn: async (_config: { dataDir: string }) => {
      restart.calls += 1;
      return {
        ok: false,
        stage: 'stop' as const,
        message: '重启失败: 停止旧实例超时 (服务停止超时 (10000ms)，锁文件仍未释放)',
      };
    },
  };
  const stop = fakeService();
  const probe = fakeProbe(() => true);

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

  assert.equal(res.ok, false, '停不下来就是失败，不能报成功');
  assert.equal(res.rollback, undefined, '报「已回滚」是谎报：活服务上根本没动过代码和数据库');
  assert.ok(!res.steps.some((step) => step.step === 'rollback'), 'steps 里不该出现 rollback 步骤');
  const restartStep = res.steps.find((step) => step.step === 'restart');
  assert.equal(restartStep?.ok, false, 'restart 这一步要标失败');
  assert.match(restartStep?.message ?? '', /停止旧实例超时/, '报告要保留 stage 的原文');

  // 代码停在升级后的 commit（没有 reset），新版本的文件还在。
  assert.equal(headOf(repo.target), newHead, '不回滚：HEAD 停在升级后的 commit');
  assert.notEqual(headOf(repo.target), headBefore);
  assert.equal(fs.existsSync(path.join(repo.target, 'v2.txt')), true, '没有 reset 就不该把新版本的文件删掉');

  // 数据库没被覆写（换库是回滚里唯一的停服务理由，这里连停都没停过）。
  assert.deepEqual(readMarkers(dataDir), ['升级前的数据']);
  assert.equal(restart.calls, 1, '只尝试过一次重启');
  assert.equal(stop.calls, 0, '回滚没跑，就不该有任何「停服务」动作');

  assert.match(res.message, /停止失败/);
  assert.match(res.message, /没有执行自动回滚/, `报告要写明为什么没回滚: ${res.message}`);
  assert.match(res.message, /pi-bot start/, '要给出人工排查后的下一步');
});

test('e 备份校验失败: 并行校验在 restart 前拦住，不重启、不清理旧备份、不暴露未校验备份', async () => {
  const dataDir = await makeDataDir({ markers: ['升级前的数据'] });
  const targetDir = makePlainDir();
  fs.mkdirSync(path.join(targetDir, 'public'), { recursive: true });
  fs.writeFileSync(path.join(targetDir, 'public/index.html'), '<html>ok</html>', 'utf8');

  const git = fakeGit();
  const command = fakeCommand();
  const restart = fakeService();
  const stop = fakeService();

  const res = await runUpgrade({
    targetDir,
    dataDir,
    skipPull: true,
    execGit: git.fn,
    runCommand: command.fn,
    restartService: restart.fn,
    stopService: stop.fn,
    verifyBackup: () => ({ ok: false, error: '故意让校验失败' }),
    writeStatus: false,
  });

  assert.equal(res.ok, false);
  assert.ok(res.message.includes('备份校验失败'), res.message);
  assert.ok(res.message.includes('故意让校验失败'), '要把校验失败的原因带出来');
  assert.ok(res.message.includes('中止升级'), res.message);

  // 关键顺序：备份复制在 merge 前完成；校验在 restart 前拦截，绝不重启服务。
  assert.equal(restart.calls, 0);
  assert.equal(stop.calls, 0);
  assert.equal(res.steps.find((step) => step.step === 'backup')?.ok, true);
  assert.equal(res.steps.find((step) => step.step === 'verify')?.ok, false);
  assert.equal(res.backup, undefined, '未通过校验的备份不得挂到 report.backup 供回滚恢复');

  // 数据没被动过，服务照旧跑着旧版本。
  assert.deepEqual(readMarkers(dataDir), ['升级前的数据']);
  const backups = fs.existsSync(path.join(dataDir, 'backups'))
    ? fs.readdirSync(path.join(dataDir, 'backups')).filter((name) => name.endsWith('.db'))
    : [];
  assert.ok(backups.length >= 1, '校验失败的那份文件留在原地，方便人去看它坏在哪');
});

// ---------------------------------------------------------------- G-10a. 更新内容

test('G-10a 更新内容: 从 CHANGELOG 里读出本版本的「更新内容」', () => {
  const repoRoot = path.resolve(import.meta.dirname, '..');
  // 版本从 package.json 读：发版 bump 之后不用再改这条用例（以前写死 0.3.0，一 bump 就假红）。
  const current = (JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as { version: string }).version;
  const notes = readUpgradeNotes(repoRoot, current);

  assert.equal(notes.found, true, `v${current} 段落必须存在（本批次合入的条目写在里面）`);
  assert.ok(notes.text.includes('更新内容'), '当前版本段落应仍按约定写「更新内容」');

  // 升级前必须知道的事（有在途工作不能升级、超过 10 分钟的命令会被杀）由升级流程自己保证，
  // 对应本文件 a-① / a-② 等用例；CHANGELOG 不再要求写「升级须知」/「技术细节」，也不从说明里找这两句话。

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

// ---------------------------------------------------------------- G-alarm：`tasks.kind` 是 JSON 编码的

/** 生产 runtime.db 里一只 `app.routine` 的 `record`（190523 那一行的形状，逐字段照抄）。 */
function alarmRecord(phase: string, dueAt = 1_794_459_600_000): Record<string, unknown> {
  return {
    id: 1,
    conversationId: 1,
    kind: 'app.routine',
    version: 1,
    input: { scheduleId: 'st_72b13060' },
    background: true,
    abortRequested: false,
    state: { status: 'sleeping', checkpoint: { phase, dueAt }, until: dueAt },
    startedAt: 1_794_455_331_726,
  };
}

test('在途检查: 真库的 kind 是 JSON 编码的 `"app.routine"` —— 睡着的闹钟不拦升级（S-d 回归）', async () => {
  // 生产实测：`tasks.kind` 存的是 `"app.routine"`（前后各一个双引号，length 13、hex 226170702E726F7574696E6522）。
  // 拿它跟 `'app.routine'` 等值比较恒为假，于是每只启用的定时计划都把升级永久拒掉。
  const dataDir = await makeDataDir({
    tasks: [
      { id: 21, status: 'sleeping', kind: 'app.routine', record: alarmRecord('wait') },
      { id: 22, status: 'sleeping', kind: 'app.routine', record: alarmRecord('wait') },
    ],
  });

  const raw = new DatabaseSync(path.join(dataDir, 'runtime.db'));
  try {
    const stored = raw.prepare('SELECT kind FROM tasks WHERE id = 21').get() as { kind: string };
    assert.equal(stored.kind, '"app.routine"', '夹具必须写 durable 的真实形状：JSON 编码的字符串');
    assert.equal(stored.kind.length, 13, '生产那一列的长度就是 13（含两个引号）');
  } finally {
    raw.close();
  }

  const report = checkInFlightWork({ dataDir });
  assert.equal(report.blocked, false, '只有睡着的闹钟时不该拦升级');
  assert.equal(report.total, 0);
  assert.equal(report.items.length, 0);
  assert.equal(report.message, '没有在途工作（harness 任务只有睡着的定时闹钟）');
});

test('在途检查: 归一化只放行 app.routine + wait —— 别的相位 / 别的 kind / 解不出来的照旧算在途', async () => {
  const dataDir = await makeDataDir({
    tasks: [
      // 同一个任务换到 run 相位：正在建 routine_run，照旧拒绝。
      { id: 31, status: 'sleeping', kind: 'app.routine', record: alarmRecord('run') },
      // 别的 kind 的 sleeping（工单 drain 之类）照旧算在途。
      { id: 32, status: 'sleeping', kind: 'app.assignment' },
      // 解不出来的 kind（老库 / 最小形状的怪值）：不能因为「不像闹钟」就当它没事。
      { id: 33, status: 'sleeping', rawKind: '{not json', record: alarmRecord('wait') },
      // 没有相位可读的 app.routine（record 里没有 checkpoint）：照旧算在途。
      { id: 34, status: 'sleeping', kind: 'app.routine' },
    ],
  });

  const report = checkInFlightWork({ dataDir });
  assert.equal(report.blocked, true);
  assert.equal(report.total, 4);
  assert.deepEqual(
    report.items.map((item) => item.runtimeTaskId),
    ['31', '32', '33', '34'],
  );
});

test('在途检查: durable 1.8.0 schema v3 迁移将 `"app.routine"` 转为纯文本后仍不拦升级', async () => {
  const dataDir = await makeDataDir({
    tasks: [{ id: 25, status: 'sleeping', kind: 'app.routine', record: alarmRecord('wait') }],
  });
  const runtimeDb = path.join(dataDir, 'runtime.db');

  // 模拟从 1.5.2（durable_schema v2，kind 为 JSON 编码 `"app.routine"`）升级并由 1.8.0 重新打开 runtime.db。
  const pre = new DatabaseSync(runtimeDb);
  try {
    pre.exec('UPDATE durable_schema SET version = 2 WHERE singleton = 1');
  } finally {
    pre.close();
  }

  const migrated = await openNodeSqliteStorage(runtimeDb);
  await migrated.close();

  const post = new DatabaseSync(runtimeDb);
  try {
    const schemaRow = post.prepare('SELECT version FROM durable_schema WHERE singleton = 1').get() as { version: number };
    const taskRow = post.prepare('SELECT kind FROM tasks WHERE id = 25').get() as { kind: string };
    assert.equal(schemaRow.version, 3);
    assert.equal(taskRow.kind, 'app.routine', 'schema v3 迁移应把 tasks.kind 去引号为纯文本');
  } finally {
    post.close();
  }

  const report = checkInFlightWork({ dataDir });
  assert.equal(report.blocked, false, 'v3 纯文本 app.routine + wait 仍不拦升级');
  assert.equal(report.total, 0);
});

test('normalizeTaskKind: 解 durable 的 JSON 编码；解不出字符串就原样返回（不丢、也不放行）', () => {
  assert.equal(normalizeTaskKind('"app.routine"'), 'app.routine');
  assert.equal(normalizeTaskKind('"pi.tool"'), 'pi.tool');
  assert.equal(normalizeTaskKind('app.routine'), 'app.routine', '老库 / 最小形状的裸值照旧认');
  assert.equal(normalizeTaskKind('{not json'), '{not json', '解析失败原样返回：它不等于任何已知 kind，因此算在途');
  assert.equal(normalizeTaskKind('123'), '123', '能解析但不是字符串：原样返回');
  assert.equal(normalizeTaskKind('null'), 'null');
  assert.equal(normalizeTaskKind(''), '');
});

test('isRoutineAlarm: 两种编码都认，并且只认 wait 相位', () => {
  assert.equal(isRoutineAlarm({ kind: '"app.routine"', phase: 'wait' }), true, '真库形状');
  assert.equal(isRoutineAlarm({ kind: 'app.routine', phase: 'wait' }), true, '老库 / 最小形状');
  assert.equal(isRoutineAlarm({ kind: '"app.routine"', phase: 'run' }), false, 'run / check 相位是在干活');
  assert.equal(isRoutineAlarm({ kind: '"app.routine"', phase: 'check' }), false);
  assert.equal(isRoutineAlarm({ kind: '"app.routine"', phase: null }), false, '读不到相位 = 不知道，算在途');
  assert.equal(isRoutineAlarm({ kind: '"app.assignment"', phase: 'wait' }), false);
  assert.equal(isRoutineAlarm({ kind: '{not json', phase: 'wait' }), false);
});

test('在途检查: 拒绝清单里展示的 kind 是解码后的（用户不该看到 `"pi.tool"` 的引号）', async () => {
  const dataDir = await makeDataDir({ tasks: [{ id: 41, status: 'running', kind: 'pi.tool' }] });
  const report = checkInFlightWork({ dataDir });
  assert.equal(report.blocked, true);
  const item = report.items[0]!;
  assert.equal(item.type, 'runtime');
  assert.equal(item.label, '运行时任务');
  assert.equal(item.title, '会话 1 · pi.tool');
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

// ---------------------------------------------------------------- app.followup：睡着的跟进提醒不拦升级

function followUpRecord(phase: string, fireAt = 1_794_459_600_000): Record<string, unknown> {
  return {
    id: 1,
    conversationId: 1,
    kind: 'app.followup',
    version: 1,
    input: { followUpId: 'fu_test1' },
    background: true,
    abortRequested: false,
    state: { status: 'sleeping', checkpoint: { phase, fireAt }, until: fireAt },
    startedAt: 1_794_455_331_726,
  };
}

test('isFollowUpAlarm: 仅放行 app.followup + sleeping + wait', () => {
  assert.equal(isFollowUpAlarm({ kind: '"app.followup"', status: 'sleeping', phase: 'wait' }), true);
  assert.equal(isFollowUpAlarm({ kind: 'app.followup', status: 'sleeping', phase: 'wait' }), true);
  assert.equal(isFollowUpAlarm({ kind: '"app.followup"', status: 'running', phase: 'wait' }), false, '正在投递中算在途');
  assert.equal(isFollowUpAlarm({ kind: '"app.followup"', status: 'pending', phase: 'wait' }), false);
  assert.equal(isFollowUpAlarm({ kind: '"app.followup"', status: 'completing', phase: 'wait' }), false);
  assert.equal(isFollowUpAlarm({ kind: '"app.followup"', status: 'sleeping', phase: null }), false, '读不到相位算在途');
  assert.equal(isFollowUpAlarm({ kind: '"app.followup"', status: 'sleeping', phase: 'other' }), false);
  assert.equal(isFollowUpAlarm({ kind: '"app.assignment"', status: 'sleeping', phase: 'wait' }), false);
});

test('在途检查: 睡着的 app.followup 不拦升级，与 app.routine 共存也不拦', async () => {
  const onlyFollowUpDir = await makeDataDir({
    tasks: [
      { id: 51, status: 'sleeping', kind: 'app.followup', record: followUpRecord('wait') },
      { id: 52, status: 'sleeping', kind: 'app.followup', record: followUpRecord('wait') },
    ],
  });
  const onlyReport = checkInFlightWork({ dataDir: onlyFollowUpDir });
  assert.equal(onlyReport.blocked, false, '只有睡着的 app.followup 不该拦升级');
  assert.equal(onlyReport.total, 0);
  assert.equal(onlyReport.items.length, 0);
  assert.equal(onlyReport.message, '没有在途工作（harness 任务只有睡着的跟进提醒）');

  const mixedDir = await makeDataDir({
    tasks: [
      { id: 61, status: 'sleeping', kind: 'app.routine', record: alarmRecord('wait') },
      { id: 62, status: 'sleeping', kind: 'app.followup', record: followUpRecord('wait') },
    ],
  });
  const mixedReport = checkInFlightWork({ dataDir: mixedDir });
  assert.equal(mixedReport.blocked, false, '睡着的定时闹钟与跟进提醒共存时不该拦升级');
  assert.equal(mixedReport.total, 0);
  assert.equal(mixedReport.message, '没有在途工作（harness 任务只有睡着的定时闹钟与跟进提醒）');
});

test('在途检查: running 态或无相位的 app.followup 照旧算在途，并从 follow_ups 账本命可读标题', async () => {
  const dataDir = await makeDataDir({
    bots: [{ id: 'b-fu', name: '小跟' }],
    tasks: [
      { id: 71, status: 'running', kind: 'app.followup', record: followUpRecord('wait') },
      { id: 72, status: 'sleeping', kind: 'app.followup' },
    ],
  });
  const db = new BotDb(path.join(dataDir, 'bot.db'));
  try {
    db.insertFollowUp({
      id: 'fu_active',
      botId: 'b-fu',
      conversationId: '1',
      reason: '检查发布流水线状态',
      fireAt: Date.now() + 60_000,
      createdAt: 1_700_000_000_000,
    });
    db.setFollowUpRuntimeTaskId('fu_active', '71');
  } finally {
    db.close();
  }

  const report = checkInFlightWork({ dataDir });
  assert.equal(report.blocked, true);
  assert.equal(report.total, 2);
  const runningItem = report.items.find((item) => item.runtimeTaskId === '71');
  assert.ok(runningItem);
  assert.equal(runningItem.id, 'fu_active');
  assert.equal(runningItem.label, '跟进提醒');
  assert.equal(runningItem.botName, '小跟');
  assert.equal(runningItem.title, '检查发布流水线状态');
  assert.equal(runningItem.status, 'running');
});


// ---------------------------------------------------------------- f. Windows：依赖挪开（EPERM 现场）

/** 造一棵「服务进程正加载着」的依赖树：里面有一个原生库文件。 */
function seedDeps(dir: string, marker: string): void {
  fs.mkdirSync(path.join(dir, 'node_modules', '@img', 'sharp-win32-x64', 'lib'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'node_modules', '@img', 'sharp-win32-x64', 'lib', 'libvips-42.dll'), marker, 'utf8');
  fs.writeFileSync(path.join(dir, 'node_modules', 'marker.txt'), marker, 'utf8');
}

function depsMarker(dir: string): string | null {
  const file = path.join(dir, 'node_modules', 'marker.txt');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
}

/** `fakeCommand()` 的带行为版本：按命令决定成功/失败，并能看到 `npm ci` 跑的那一刻目录长什么样。 */
function commandWith(
  handler: (cmd: string, args: string[], cwd: string) => { code: number; stdout: string; stderr: string },
): FakeCommand {
  const calls: FakeCommand['calls'] = [];
  const fn: FakeCommand['fn'] = async (cmd, args, cwd) => {
    calls.push({ cmd, args, cwd });
    return handler(cmd, args, cwd);
  };
  return { calls, fn };
}

const LOCKFILE = JSON.stringify({ lockfileVersion: 3, packages: { '': { name: 'pi-bot', version: '0.2.0' } } });

/** 一个「lockfile 变了」的仓库：升级会真的走 deps 那一步。 */
function repoWithLockfileChange(): FakeRepo {
  const repo = makeRepo({
    'package.json': JSON.stringify({ name: 'pi-bot', version: '0.2.0' }),
    'package-lock.json': LOCKFILE,
    // 真仓库的 .gitignore 忽略这三类目录；没有它，「工作树不干净」闸门会在 pull 之前就把升级拒掉。
    '.gitignore': 'node_modules\n.tmp-*/\n/scratch/\n',
  });
  pushChange(repo, { 'package-lock.json': `${LOCKFILE}\n` }, 'chore(deps): 升级依赖');
  return repo;
}

test('f-① win32 npm ci 失败: 升级前的依赖原样挪回，不停服务、不换数据库、代码退回旧 commit', async () => {
  const { listParkedDirs } = await import('../src/ops/upgrade/deps.js');
  const repo = repoWithLockfileChange();
  const headBefore = headOf(repo.target);
  seedDeps(repo.target, '旧依赖');

  const dataDir = await makeDataDir({ markers: ['升级前的数据'] });
  const restart = fakeService();
  const stop = fakeService();
  let liveDuringCi: boolean | null = null;
  // npm ci 先清空 node_modules，装到一半撞上被进程映射的原生库：树已经删了一半才失败。
  const command = commandWith((cmd, args, cwd) => {
    if (cmd !== 'npm' || args[0] !== 'ci') return { code: 0, stdout: '', stderr: '' };
    liveDuringCi = fs.existsSync(path.join(cwd, 'node_modules'));
    fs.mkdirSync(path.join(cwd, 'node_modules', 'half-installed'), { recursive: true });
    return {
      code: 1,
      stdout: '',
      stderr:
        'npm error code EPERM\nnpm error syscall unlink\n' +
        'npm error path node_modules/@img/sharp-win32-x64/lib/libvips-42.dll',
    };
  });

  const res = await runUpgrade({
    targetDir: repo.target,
    branch: 'master',
    dataDir,
    platform: 'win32',
    runCommand: command.fn,
    restartService: restart.fn,
    stopService: stop.fn,
    skipTypecheck: true,
    skipBuild: true,
    skipRestart: true,
    skipHealthProbe: true,
    writeStatus: false,
  });

  assert.equal(res.ok, false);
  assert.equal(liveDuringCi, false, 'npm ci 必须装进一个空目录：原地那个正被服务进程占着，删不掉');
  assert.equal(headOf(repo.target), headBefore, '代码必须退回升级前的 commit');
  assert.equal(depsMarker(repo.target), '旧依赖', '升级前的依赖树必须原样在位（挪回，不是重装）');
  assert.equal(
    fs.existsSync(path.join(repo.target, 'node_modules', 'half-installed')),
    false,
    '装了一半的新树不能留在原地',
  );
  assert.deepEqual(listParkedDirs(repo.target), [], '挪出来的容器已经挪回并清掉，不该残留');
  assert.equal(command.calls.filter((call) => call.args[0] === 'ci').length, 1, '只跑一次 npm ci：恢复靠挪回，不靠重装');
  assert.equal(restart.calls, 0, '服务全程没被碰过');
  assert.equal(stop.calls, 0, '不该停服务');
  assert.deepEqual(readMarkers(dataDir), ['升级前的数据'], '数据库没被换过');
  assert.equal(res.rollback?.ok, true, `回滚应当成功: ${res.rollback?.message}`);
  assert.match(res.message, /升级前的依赖目录已原样挪回/);
});

test('f-② win32 依赖装好但 typecheck 未过: 回滚把挪走的依赖挪回，不再跑第二次 npm ci，不停服务', async () => {
  const { newestParkedNodeModules } = await import('../src/ops/upgrade/deps.js');
  const repo = repoWithLockfileChange();
  const headBefore = headOf(repo.target);
  seedDeps(repo.target, '旧依赖');

  const dataDir = await makeDataDir({ markers: ['升级前的数据'] });
  const restart = fakeService();
  const stop = fakeService();
  const command = commandWith((cmd, args, cwd) => {
    if (cmd === 'npm' && args[0] === 'ci') {
      seedDeps(cwd, '新依赖');
      return { code: 0, stdout: '', stderr: '' };
    }
    if (cmd === 'npm' && args[0] === 'run' && args[1] === 'typecheck') {
      return { code: 1, stdout: '', stderr: 'src/x.ts(1,1): error TS1005' };
    }
    return { code: 0, stdout: '', stderr: '' };
  });

  const res = await runUpgrade({
    targetDir: repo.target,
    branch: 'master',
    dataDir,
    platform: 'win32',
    runCommand: command.fn,
    restartService: restart.fn,
    stopService: stop.fn,
    skipBuild: true,
    skipRestart: true,
    skipHealthProbe: true,
    writeStatus: false,
  });

  assert.equal(res.ok, false);
  assert.equal(headOf(repo.target), headBefore);
  assert.equal(depsMarker(repo.target), '旧依赖', '回滚后必须是升级前那棵依赖树');
  assert.equal(newestParkedNodeModules(repo.target), undefined, '挪出来的树已经挪回');
  assert.equal(command.calls.filter((call) => call.args[0] === 'ci').length, 1, '不该为了回滚再装一遍依赖');
  assert.equal(restart.calls, 0, '失败发生在重启之前：服务没被停过');
  assert.equal(stop.calls, 0);
  assert.deepEqual(readMarkers(dataDir), ['升级前的数据']);
  assert.equal(res.rollback?.ok, true, `回滚应当成功: ${res.rollback?.message}`);
  assert.match(res.rollback?.message ?? '', /依赖已原样挪回/);
});

test('f-③ win32 升级成功: 挪出来的旧依赖目录在探活通过后被清掉', async () => {
  const { listParkedDirs } = await import('../src/ops/upgrade/deps.js');
  const repo = repoWithLockfileChange();
  seedDeps(repo.target, '旧依赖');

  const dataDir = await makeDataDir({ withoutBotDb: true, withoutRuntimeDb: true });
  const command = commandWith((cmd, args, cwd) => {
    if (cmd === 'npm' && args[0] === 'ci') {
      seedDeps(cwd, '新依赖');
      return { code: 0, stdout: '', stderr: '' };
    }
    return { code: 0, stdout: '', stderr: '' };
  });

  const res = await runUpgrade({
    targetDir: repo.target,
    branch: 'master',
    dataDir,
    platform: 'win32',
    runCommand: command.fn,
    restartService: fakeService().fn,
    stopService: fakeService().fn,
    skipTypecheck: true,
    skipBuild: true,
    skipRestart: true,
    skipHealthProbe: true,
    writeStatus: false,
  });

  assert.equal(res.ok, true, res.message);
  assert.equal(depsMarker(repo.target), '新依赖', '新装的依赖在位');
  assert.deepEqual(listParkedDirs(repo.target), [], '旧依赖目录不能一直留在磁盘上');
});

test('f-④ 非 Windows: 不挪依赖目录（Linux / macOS 就地 npm ci 的行为不变）', async () => {
  const { listParkedDirs } = await import('../src/ops/upgrade/deps.js');
  const repo = repoWithLockfileChange();
  seedDeps(repo.target, '旧依赖');

  const dataDir = await makeDataDir({ withoutBotDb: true, withoutRuntimeDb: true });
  let liveDuringCi: boolean | null = null;
  const command = commandWith((cmd, args, cwd) => {
    if (cmd !== 'npm' || args[0] !== 'ci') return { code: 0, stdout: '', stderr: '' };
    liveDuringCi = fs.existsSync(path.join(cwd, 'node_modules'));
    return { code: 1, stdout: '', stderr: 'npm error code EPERM' };
  });

  const res = await runUpgrade({
    targetDir: repo.target,
    branch: 'master',
    dataDir,
    platform: 'linux',
    runCommand: command.fn,
    restartService: fakeService().fn,
    stopService: fakeService().fn,
    skipTypecheck: true,
    skipBuild: true,
    skipRestart: true,
    skipHealthProbe: true,
    writeStatus: false,
  });

  assert.equal(res.ok, false);
  assert.equal(liveDuringCi, true, 'POSIX 上就地装：node_modules 一直在原位');
  assert.deepEqual(listParkedDirs(repo.target), [], '不该挪走任何东西');
  assert.equal(depsMarker(repo.target), '旧依赖');
});

test('f-⑤ 上一次升级还在跑时拒绝再启动一个（活着的 pid 拦下，死了的 pid 放行）', async () => {
  const { readUpgradeReport, writeUpgradeReport } = await import('../src/ops/upgrade-guard.js');
  const dataDir = await makeDataDir({ withoutBotDb: true, withoutRuntimeDb: true });
  const targetDir = makePlainDir();
  const unfinished = (pid: number): UpgradeReport => ({
    ok: false,
    message: '',
    finished: false,
    startedAt: Date.now(),
    steps: [],
    pid,
  });

  // ① 另一个还活着的进程：拒绝，且不启动第二个子进程。（不能拿本进程：流水线自己的报告不算「上一次」。）
  const alive = child_process.spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20_000)'], { stdio: 'ignore' });
  try {
    writeUpgradeReport(dataDir, unfinished(alive.pid ?? 0));
    // `writeStatus: true`：拒绝时**不能**把盘上的报告改成 finished——否则正在跑的那次升级的进度会被盖掉。
    const refused = await runUpgrade({ targetDir, dataDir, detach: true, skipPreflight: true, writeStatus: true });
    assert.equal(refused.ok, false);
    assert.match(refused.message, /上一次升级还在进行中/);
    const onDisk = readUpgradeReport(dataDir);
    assert.equal(onDisk?.finished, false, '拒绝不能把正在跑的那次报告改成 finished');
    assert.equal(onDisk?.pid, alive.pid, '盘上的 pid 必须还是正在跑的那次');
  } finally {
    alive.kill();
  }

  // ② 已经退出的 pid：放行——不然一次崩掉的升级会永远挡住下一次。
  const dead = child_process.spawnSync(process.execPath, ['-e', 'process.exit(0)']);
  writeUpgradeReport(dataDir, unfinished(dead.pid ?? 0));
  const allowed = await runUpgrade({ targetDir, dataDir, detach: true, skipPreflight: true, writeStatus: false });
  assert.equal(allowed.ok, true, allowed.message);
  assert.doesNotMatch(allowed.message, /上一次升级还在进行中/);

  // ③ 残留的旧报告：pid 已经被系统分配给无关进程时，`kill(pid,0)` 会一直为真。超过 45 分钟按
  // 「上一次已经死了」放行，否则网页上的升级入口会被永久锁死（界面上没有清除入口）。
  const stale = child_process.spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20_000)'], { stdio: 'ignore' });
  try {
    writeUpgradeReport(dataDir, { ...unfinished(stale.pid ?? 0), startedAt: Date.now() - 2 * 60 * 60 * 1000 });
    const staleAllowed = await runUpgrade({ targetDir, dataDir, detach: true, skipPreflight: true, writeStatus: false });
    assert.equal(staleAllowed.ok, true, staleAllowed.message);
    assert.doesNotMatch(staleAllowed.message, /上一次升级还在进行中/);
  } finally {
    stale.kill();
  }
});


test('f-⑤b 生产路径（网页升级 = detach + 跑 preflight）: 并发升级照样拦住，且不覆盖正在跑的那份报告', async () => {
  const { readUpgradeReport, writeUpgradeReport } = await import('../src/ops/upgrade-guard.js');
  const dataDir = await makeDataDir({ withoutBotDb: true, withoutRuntimeDb: true });
  const targetDir = makePlainDir();
  const running = child_process.spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20_000)'], { stdio: 'ignore' });
  try {
    const runningStartedAt = Date.now() - 60_000;
    writeUpgradeReport(dataDir, {
      ok: false,
      message: '正在装依赖',
      finished: false,
      startedAt: runningStartedAt,
      steps: [{ step: 'preflight', ok: true, message: 'ok' }],
      pid: running.pid ?? 0,
      current: 'deps',
      heartbeatAt: runningStartedAt + 30_000,
    });

    // `src/routes/system-upgrade.ts` 走的就是这条路：`detach: true`，不传 `skipPreflight`。
    // 以前 preflight 的 `progress()` 会先把本次的 pid 写盘，守卫随后读到的就是自己 → 拦不住（评审 P1-1）。
    const refused = await runUpgrade({ targetDir, dataDir, detach: true, writeStatus: true });
    assert.equal(refused.ok, false);
    assert.match(refused.message, /上一次升级还在进行中/);

    const onDisk = readUpgradeReport(dataDir);
    assert.equal(onDisk?.pid, running.pid, '盘上的报告必须还属于正在跑的那次升级，不能被本次的 pid 覆盖');
    assert.equal(onDisk?.current, 'deps', '拒绝时不能把正在跑的进度改写成 preflight');
    assert.equal(onDisk?.finished, false);
    assert.equal(onDisk?.heartbeatAt, runningStartedAt + 30_000, '心跳也不能被拒绝请求盖掉');
  } finally {
    running.kill();
  }
});

test('f-⑥ npm ci 跑得久时落心跳: 报告一直在变，前端不会把「还在装依赖」判成卡死', async () => {
  const { readUpgradeReport } = await import('../src/ops/upgrade-guard.js');
  const repo = repoWithLockfileChange();
  seedDeps(repo.target, '旧依赖');
  const dataDir = await makeDataDir({ withoutBotDb: true, withoutRuntimeDb: true });

  const seenDuringCi: Array<number | undefined> = [];
  // `npm ci` 在 Windows 上可能跑十几分钟：这段期间 `current` / `steps` 一个字都不变，只有心跳在动。
  const runCommand = async (
    cmd: string,
    args: string[],
    cwd: string,
  ): Promise<{ code: number; stdout: string; stderr: string }> => {
    void cwd;
    if (cmd !== 'npm' || args[0] !== 'ci') return { code: 0, stdout: '', stderr: '' };
    for (let i = 0; i < 6; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 40));
      seenDuringCi.push(readUpgradeReport(dataDir)?.heartbeatAt);
    }
    return { code: 1, stdout: '', stderr: 'npm error code EPERM' };
  };

  const res = await runUpgrade({
    targetDir: repo.target,
    branch: 'master',
    dataDir,
    platform: 'win32',
    runCommand,
    restartService: fakeService().fn,
    stopService: fakeService().fn,
    skipTypecheck: true,
    skipBuild: true,
    skipRestart: true,
    skipHealthProbe: true,
    heartbeatMs: 25,
    writeStatus: true,
  });

  assert.equal(res.ok, false);
  const beats = seenDuringCi.filter((value): value is number => typeof value === 'number');
  assert.ok(beats.length >= 2, `npm ci 期间应该至少落两次心跳，实际: ${JSON.stringify(seenDuringCi)}`);
  assert.ok(new Set(beats).size >= 2, `心跳时间戳要在往前走，实际: ${JSON.stringify(beats)}`);
  assert.equal(typeof res.heartbeatAt, 'number', '收尾的报告里也要带着最后一次心跳');
});

test('f-⑦ build 失败回滚：用旧代码重建前端，不停服务、不换数据库', async () => {
  const repo = makeRepo({
    'package.json': JSON.stringify({ name: 'pi-bot', version: '0.2.0' }),
    'package-lock.json': LOCKFILE,
    '.gitignore': 'node_modules\n.tmp-*/\n',
    'src/a.ts': 'export const a = 1;\n',
  });
  pushChange(repo, { 'src/a.ts': 'export const a = 2;\n' }, 'feat: 改一行源码');

  const dataDir = await makeDataDir({ markers: ['升级前的数据'] });
  const restart = fakeService();
  const stop = fakeService();
  let builds = 0;
  const command = commandWith((cmd, args) => {
    if (cmd === 'npm' && args[0] === 'run' && args[1] === 'build:web') {
      builds += 1;
      // 第一次是升级自己的 build（失败，可能已经把 public/ 清空）；第二次是回滚里用旧代码重建。
      return builds === 1
        ? { code: 1, stdout: '', stderr: 'error during build: Could not resolve entry module' }
        : { code: 0, stdout: '', stderr: '' };
    }
    return { code: 0, stdout: '', stderr: '' };
  });

  const res = await runUpgrade({
    targetDir: repo.target,
    branch: 'master',
    dataDir,
    platform: 'linux',
    runCommand: command.fn,
    restartService: restart.fn,
    stopService: stop.fn,
    skipTypecheck: true,
    skipRestart: true,
    skipHealthProbe: true,
    writeStatus: false,
  });

  assert.equal(res.ok, false);
  assert.equal(builds, 2, 'build 失败后回滚要用旧代码重新编译一次（public/ 未入 git，reset 恢复不了）');
  assert.equal(restart.calls, 0, '失败发生在重启之前：不重启');
  assert.equal(stop.calls, 0, '不停服务');
  assert.deepEqual(readMarkers(dataDir), ['升级前的数据'], '数据库没被换过');
  assert.equal(res.rollback?.ok, true, `回滚应当成功: ${res.rollback?.message}`);
  assert.match(res.rollback?.message ?? '', /重新编译前端/);
});

test('f-⑧ win32 旧依赖树没挪回：回滚按旧 lockfile 重装一次，不停服务、不换数据库', async () => {
  const { PARKED_DIR_PREFIX } = await import('../src/ops/upgrade/deps.js');
  const repo = repoWithLockfileChange();
  seedDeps(repo.target, '旧依赖');
  const dataDir = await makeDataDir({ markers: ['升级前的数据'] });
  const restart = fakeService();
  const stop = fakeService();
  let ci = 0;
  const command = commandWith((cmd, args, cwd) => {
    if (cmd !== 'npm' || args[0] !== 'ci') return { code: 0, stdout: '', stderr: '' };
    ci += 1;
    if (ci === 1) {
      // npm ci 失败，且挪出来的旧树被外力移走（杀软隔离 / 人工清理）：restore 找不到源，必须走重装兜底。
      for (const entry of fs.readdirSync(cwd)) {
        if (entry.startsWith(PARKED_DIR_PREFIX)) fs.rmSync(path.join(cwd, entry), { recursive: true, force: true });
      }
      return { code: 1, stdout: '', stderr: 'npm error code EPERM' };
    }
    seedDeps(cwd, '重装的旧依赖');
    return { code: 0, stdout: '', stderr: '' };
  });

  const res = await runUpgrade({
    targetDir: repo.target,
    branch: 'master',
    dataDir,
    platform: 'win32',
    runCommand: command.fn,
    restartService: restart.fn,
    stopService: stop.fn,
    skipTypecheck: true,
    skipBuild: true,
    skipRestart: true,
    skipHealthProbe: true,
    writeStatus: false,
  });

  assert.equal(res.ok, false);
  assert.equal(ci, 2, '旧树没挪回来，回滚必须按旧 lockfile 重装一次');
  assert.equal(depsMarker(repo.target), '重装的旧依赖');
  assert.equal(restart.calls, 0);
  assert.equal(stop.calls, 0);
  assert.deepEqual(readMarkers(dataDir), ['升级前的数据']);
  assert.equal(res.rollback?.ok, true, `回滚应当成功: ${res.rollback?.message}`);
  assert.match(res.rollback?.message ?? '', /已按旧 lockfile 重装/);
});

// ---------------------------------------------------------------- g. #630：一次升级只回滚了一半

const WEB_LOCKFILE = JSON.stringify({ lockfileVersion: 3, packages: { '': { name: 'pi-bot-web' } } });

/** 根与 web 的 lockfile **同时**变了：deps 步骤会连着跑两个目录，先根后 web。 */
function repoWithBothLockfileChange(): FakeRepo {
  const repo = makeRepo({
    'package.json': JSON.stringify({ name: 'pi-bot', version: '0.2.0' }),
    'package-lock.json': LOCKFILE,
    'web/package.json': JSON.stringify({ name: 'pi-bot-web', version: '0.1.0' }),
    'web/package-lock.json': WEB_LOCKFILE,
    '.gitignore': 'node_modules\n.tmp-*/\n',
  });
  pushChange(
    repo,
    { 'package-lock.json': `${LOCKFILE}\n`, 'web/package-lock.json': `${WEB_LOCKFILE}\n` },
    'chore(deps): 根与 web 一起升级依赖',
  );
  return repo;
}

interface PartialDepsRun {
  res: Awaited<ReturnType<typeof runUpgrade>>;
  repo: FakeRepo;
  dataDir: string;
  headBefore: string;
  /** 每个目录上 `npm ci` 跑了几次（`'.'` = 仓库根，`'web'` = 前端）。 */
  ciByDir: Map<string, number>;
  restart: FakeService;
  stop: FakeService;
}

/**
 * #630 的现场：根与 web 的 lockfile 同时变。
 *
 *  - 根目录的旧树挪不走（改名撞上同名容器 = Windows 上 rename 失败的现场）→ 照旧**就地** `npm ci`，装成新版；
 *  - web 的旧树挪走了 → `npm ci` 失败 → 旧树原样挪回（不联网、不重装）。
 *
 * 于是「根目录已经是新版依赖、web 还是旧版」——回滚必须把根目录退回旧 lockfile，否则就是谎报成功。
 */
async function runPartialDepsUpgrade(options: { rootReinstallFails: boolean }): Promise<PartialDepsRun> {
  const { PARKED_DIR_PREFIX, parkStamp } = await import('../src/ops/upgrade/deps.js');
  const repo = repoWithBothLockfileChange();
  const headBefore = headOf(repo.target);
  seedDeps(repo.target, 'old root');
  seedDeps(path.join(repo.target, 'web'), 'old web');

  // 与本次升级同名的容器已经存在（且非空）：`rename` 挪不进去，`parkNodeModules()` 返回 note。
  // 时间戳用注入的 `now` 固定，cleanup 的「6 小时内不动」闸门（now 是过去的时间）也不会顺手删掉它。
  const fixedNow = 1_794_459_600_000;
  const clashing = path.join(repo.target, `${PARKED_DIR_PREFIX}${parkStamp(fixedNow)}`, 'node_modules');
  fs.mkdirSync(clashing, { recursive: true });
  fs.writeFileSync(path.join(clashing, 'stale.txt'), '上一次升级留下的同名容器\n', 'utf8');

  const dataDir = await makeDataDir({ markers: ['升级前的数据'] });
  const restart = fakeService();
  const stop = fakeService();
  const ciByDir = new Map<string, number>();
  const command = commandWith((cmd, args, cwd) => {
    if (cmd !== 'npm' || args[0] !== 'ci') return { code: 0, stdout: '', stderr: '' };
    const key = path.relative(repo.target, cwd) || '.';
    const count = (ciByDir.get(key) ?? 0) + 1;
    ciByDir.set(key, count);
    if (key === 'web') return { code: 1, stdout: '', stderr: 'npm error code EPERM' };
    // 根目录：第一次是升级就地装新版（树被换成新版）；后来那次是回滚按旧 lockfile 兜底重装。
    if (count > 1 && options.rootReinstallFails) {
      return { code: 1, stdout: '', stderr: 'npm error code EAI_AGAIN' };
    }
    seedDeps(cwd, count === 1 ? 'new root' : 'old root');
    return { code: 0, stdout: '', stderr: '' };
  });

  const res = await runUpgrade({
    targetDir: repo.target,
    branch: 'master',
    dataDir,
    platform: 'win32',
    now: () => fixedNow,
    runCommand: command.fn,
    restartService: restart.fn,
    stopService: stop.fn,
    skipTypecheck: true,
    skipBuild: true,
    skipRestart: true,
    skipHealthProbe: true,
    writeStatus: false,
  });

  return { res, repo, dataDir, headBefore, ciByDir, restart, stop };
}

test('f-⑨ #630 win32 只回滚了一半: 根目录依赖必须退回旧版，不许谎报回滚成功', async () => {
  const { res, repo, dataDir, headBefore, ciByDir, restart, stop } = await runPartialDepsUpgrade({
    rootReinstallFails: false,
  });

  assert.equal(res.ok, false, '升级本身必须失败（前端 npm ci 没通过）');
  assert.equal(headOf(repo.target), headBefore, '代码退回升级前的 commit');
  // #630 的核心：根目录在 deps 步骤里被就地换成了新版依赖，回滚就必须把它退回升级前那套。
  // 修之前这里是 'new root'，而 `rollback.ok` 依然是 true —— 报「回滚成功」，其实根目录是升级后的依赖。
  assert.equal(depsMarker(repo.target), 'old root', '回滚后根目录必须是升级前那套依赖，不许留着新版');
  assert.equal(depsMarker(path.join(repo.target, 'web')), 'old web', '前端旧树原样挪回，不该是新树也不该是空的');
  assert.equal(ciByDir.get('.') ?? 0, 2, '根目录：升级就地装一次 + 回滚按旧 lockfile 兜底重装一次');
  assert.equal(ciByDir.get('web') ?? 0, 1, '前端旧树已经挪回，回滚不该再装一遍');
  assert.equal(res.rollback?.ok, true, `回滚应当成功: ${res.rollback?.message}`);
  assert.match(res.rollback?.message ?? '', /已按旧 lockfile 重装依赖 \(\.\)/, '回滚要把「根目录重装过」说清楚');
  assert.equal(restart.calls, 0, '失败发生在重启之前：服务没被停过');
  assert.equal(stop.calls, 0, '不该停服务');
  assert.deepEqual(readMarkers(dataDir), ['升级前的数据'], '数据库没被换过');
});

test('f-⑩ #630 兜底重装也失败: 根目录还是新版依赖时，回滚必须报 ok:false（不许报成功）', async () => {
  const { res, repo, ciByDir, restart, stop } = await runPartialDepsUpgrade({ rootReinstallFails: true });

  assert.equal(res.ok, false);
  assert.equal(ciByDir.get('.') ?? 0, 2, '回滚确实试过按旧 lockfile 重装');
  assert.equal(depsMarker(repo.target), 'new root', '重装失败，盘上仍是升级后的那棵树');
  assert.equal(
    res.rollback?.ok,
    false,
    `根目录没能恢复成升级前的依赖，回滚就不能报成功: ${res.rollback?.message}`,
  );
  assert.match(res.rollback?.message ?? '', /重装旧依赖失败 \(\.\)/, '失败原因要落在回滚结论里');
  assert.equal(restart.calls, 0);
  assert.equal(stop.calls, 0);
});

test('ops 层 runUpgrade 缺必需安全回调时 fail-closed 抛错：零落盘，ops 桶文件不导出裸入口', async () => {
  const { runUpgrade: runOpsUpgrade } = await import('../src/ops/upgrade/run.js');
  const { REQUIRED_UPGRADE_HOOKS } = await import('../src/ops/upgrade/options.js');
  const opsBarrel = await import('../src/ops/upgrade/index.js');
  assert.equal('runUpgrade' in opsBarrel, false, 'src/ops/upgrade/index.ts 不应再公开导出裸 runUpgrade');

  const baseHooks: Record<string, unknown> = {
    probeHealth: async () => ({ ok: true }),
    restartService: async () => ({ ok: true, message: 'ok' }),
    stopService: async () => ({ ok: true, message: 'ok' }),
    prepareBackupGate: async () => ({ ok: true, keep: 1, stepNote: '', logLines: [] }),
    cleanupStampFiles: () => [],
    markVerifiedBackup: () => {},
    markFailedBackup: () => {},
  };

  for (const hookName of REQUIRED_UPGRADE_HOOKS) {
    for (const detach of [false, true]) {
      const dataDir = tempDir('pi-bot-ops-fail-closed-');
      const targetDir = makePlainDir();
      const partial: Record<string, unknown> = { ...baseHooks, targetDir, dataDir, detach };
      delete partial[hookName];

      await assert.rejects(
        runOpsUpgrade(partial as never),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /缺少必需回调注入/);
          assert.ok(err.message.includes(hookName), `错误信息应点名缺失的 ${hookName}：${err.message}`);
          return true;
        },
        `detach=${detach} 缺 ${hookName} 时必须直接拒绝`,
      );
      assert.deepEqual(fs.readdirSync(dataDir), [], `缺 ${hookName} 时不得写 upgrade-status.json 或建备份目录`);
    }
  }
});

test('路由默认 run 绑定完整注入的 CLI runUpgrade：默认 POST /api/system/upgrade 走真 preflight 而不抛缺回调错', async () => {
  const { runUpgrade: cliRunUpgrade } = await import('../src/cli/update.js');
  const { defaultUpgradeRunner } = await import('../src/routes/system-upgrade.js');
  assert.equal(defaultUpgradeRunner, cliRunUpgrade, '路由默认 runner 必须就是 src/cli/update.js 完整注入的 runUpgrade');

  const dataDir = await makeDataDir({
    bots: [{ id: 'b-doujian', name: '豆见' }],
    boardTasks: [{ id: 't-night', title: '夜间巡检', status: 'running', botId: 'b-doujian', runtimeTaskId: '7' }],
    tasks: [{ id: 7, status: 'sleeping' }],
  });
  const prevData = process.env.PI_BOT_DATA;
  process.env.PI_BOT_DATA = dataDir;
  try {
    const app = new Hono();
    // 不传 options.run：走 createUpgradeHandler 的默认 runner。
    registerSystemUpgrade(app, { dataDir });
    const res = await app.request('/api/system/upgrade', { method: 'POST' });
    assert.equal(res.status, 200, '在途拒绝应返回 200 + ok:false，而不是裸 ops 缺回调抛错导致的 500');
    const body = (await res.json()) as UpgradeReport;
    assert.equal(body.ok, false);
    assert.equal(body.inFlight?.blocked, true);
    assert.match(body.message, /拒绝升级/);
  } finally {
    if (prevData === undefined) delete process.env.PI_BOT_DATA;
    else process.env.PI_BOT_DATA = prevData;
  }
});
