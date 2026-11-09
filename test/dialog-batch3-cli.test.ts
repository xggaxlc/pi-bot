/**
 * CLI 入口，离线可测的那部分（`bin/pi-bot.mjs`）。
 *
 * Each case spawns the real entry point — `node --import tsx bin/pi-bot.mjs …` — because the interesting part is the
 * process contract: what goes to stdout vs stderr, what the exit code is, and whether a command touches the data
 * directory it was pointed at. Nothing here needs a running service or a supervisor:
 *
 *   - `--version`, an unknown command, and the default command (no args ⇒ `status`);
 *   - `status` against an empty data dir, a live lock file and a stale one (it only reads `.runtime.lock` and probes
 *     the port, so an isolated dir plus a closed port is the whole fixture);
 *   - `doctor` on a data directory that does not exist yet — it must report the gap, not create it;
 *   - `logs` with a prepared log file and with none.
 *
 * Deliberately not covered: `start` / `stop` / `restart` (they call launchctl / systemctl and would touch a real
 * supervisor) and `upgrade` (documented elsewhere as the user's own action — see test/cli-update.test.ts, which drives
 * `runUpgrade` directly instead of through the CLI).
 */
import assert from 'node:assert/strict';
import child_process from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const parentData = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-b3cli-parent-'));
process.env.PI_BOT_DATA = parentData;

/** Every temp dir this file creates, removed in `after` so a CI run leaves nothing behind. */
const scratch: string[] = [];
const scratchDir = (prefix: string): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  scratch.push(dir);
  return dir;
};

after(() => {
  for (const dir of scratch) fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(parentData, { recursive: true, force: true });
});

const repoRoot = path.resolve(import.meta.dirname, '..');
const entry = path.join(repoRoot, 'bin', 'pi-bot.mjs');
const { CLI_VERSION } = await import('../src/cli/index.js');

interface Run {
  status: number | null;
  stdout: string;
  stderr: string;
  signal: NodeJS.Signals | null;
}

function runCli(args: string[], env: Record<string, string> = {}): Run {
  const result = child_process.spawnSync(process.execPath, ['--import', 'tsx', entry, ...args], {
    cwd: repoRoot,
    // Never inherit the caller's PI_BOT_DATA: every case names its own isolated directory.
    env: {
      ...process.env,
      PI_BOT_TEST: '1',
      PI_BOT_DATA: env.PI_BOT_DATA ?? scratchDir('pi-bot-b3cli-'),
      ...env,
    },
    encoding: 'utf8',
    timeout: 60_000,
  });
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    signal: result.signal,
  };
}

/** A port nothing listens on: bind it, note the number, close it again. */
async function closedPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

test('--version 打印版本号并以 0 退出；未知子命令以 1 退出并指向 --help', () => {
  const version = runCli(['--version']);
  assert.equal(version.status, 0, version.stderr);
  assert.equal(version.stdout.trim(), `pi-bot v${CLI_VERSION}`);
  assert.equal(version.stderr.trim(), '', 'a successful command says nothing on stderr');

  const unknown = runCli(['definitely-not-a-command']);
  assert.equal(unknown.status, 1, 'an unknown command must fail the exit code');
  assert.match(unknown.stderr, /未知命令: "definitely-not-a-command"/);
  assert.match(unknown.stderr, /pi-bot --help/);
  assert.doesNotMatch(unknown.stdout, /未知命令/, 'the error goes to stderr, not stdout');
});

test('无参数等价于 status：未运行 + 探活失败都如实打印，且不创建数据目录', async () => {
  const dataDir = path.join(scratchDir('pi-bot-b3cli-dir-'), 'not-yet');
  const port = await closedPort();
  const run = runCli([], { PI_BOT_DATA: dataDir, PI_BOT_PORT: String(port) });

  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /--- pi-bot 运行状态 ---/);
  assert.match(run.stdout, /\[运行时锁\] ⚪ 未运行/);
  assert.match(run.stdout, new RegExp(`\\[数据目录\\] ${path.resolve(dataDir)}`));
  assert.match(run.stdout, new RegExp(`\\[HTTP探活\\] 🔴 未响应 \\(端口: ${port}`));
  assert.equal(fs.existsSync(dataDir), false, 'status is a read-only command: it must not create the data dir');
});

test('status 区分活锁 / 死锁：活 pid 报运行中，死 pid 报异常锁文件', async () => {
  const port = await closedPort();

  const liveDir = scratchDir('pi-bot-b3cli-live-');
  fs.writeFileSync(path.join(liveDir, '.runtime.lock'), String(process.pid));
  const live = runCli(['status'], { PI_BOT_DATA: liveDir, PI_BOT_PORT: String(port) });
  assert.equal(live.status, 0, live.stderr);
  assert.match(live.stdout, new RegExp(`\\[运行时锁\\] 🟢 运行中 \\(PID: ${process.pid}\\)`));

  const deadDir = scratchDir('pi-bot-b3cli-dead-');
  // A pid that cannot be running: `kill(pid, 0)` throws ESRCH.
  fs.writeFileSync(path.join(deadDir, '.runtime.lock'), '999999');
  const dead = runCli(['status'], { PI_BOT_DATA: deadDir, PI_BOT_PORT: String(port) });
  assert.equal(dead.status, 0, dead.stderr);
  assert.match(dead.stdout, /\[运行时锁\] 🟡 异常锁文件/);
  assert.match(dead.stdout, /999999/, 'the stale pid is part of the message');
});

test('doctor 对尚不存在的数据目录如实报缺口（写 stderr、退出码仍 0、不建目录、不阻止自检通过）', async () => {
  const dataDir = path.join(scratchDir('pi-bot-b3cli-doc-'), 'absent');
  const port = await closedPort();
  const run = runCli(['doctor'], { PI_BOT_DATA: dataDir, PI_BOT_PORT: String(port) });

  assert.equal(run.status, 0, `doctor reports, it does not fail the process: ${run.stderr}`);
  assert.match(run.stdout, /--- pi-bot 系统自检 \(Doctor\) ---/);
  // A missing data dir is a warning on stderr, not a silent pass: `runDoctor` keeps `allOk` true for it on purpose
  // (the directory is created on first start), so the 🎉 line is still printed.
  assert.match(run.stderr, /❌ \[数据目录\] 数据目录不存在: /);
  assert.match(run.stderr, new RegExp(path.resolve(dataDir).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(run.stdout, /✅ \[Node\.js\]/);
  assert.match(run.stdout, /🎉 恭喜！当前环境全部自检项通过/);
  assert.equal(fs.existsSync(dataDir), false, 'doctor inspects the data dir, it does not create it');
});

test('logs 没有日志文件时给出候选路径，有文件时打印末尾 N 行', async () => {
  const port = await closedPort();
  const emptyDir = scratchDir('pi-bot-b3cli-nolog-');
  const none = runCli(['logs'], { PI_BOT_DATA: emptyDir, PI_BOT_PORT: String(port) });
  assert.equal(none.status, 0, none.stderr);
  assert.match(none.stdout, /\[pi-bot\] 未找到日志文件/);

  const logDir = scratchDir('pi-bot-b3cli-log-');
  const logFile = path.join(logDir, 'live.log');
  fs.writeFileSync(logFile, ['one', 'two', 'three', 'four', 'five'].join('\n') + '\n');
  const some = runCli(['logs', '-n', '2'], { PI_BOT_DATA: logDir, PI_BOT_PORT: String(port), PI_BOT_LOG_FILE: logFile });
  assert.equal(some.status, 0, some.stderr);
  assert.match(some.stdout, /--- pi-bot 日志追踪 \[/);
  const printed = some.stdout.trim().split('\n').slice(1);
  assert.deepEqual(printed, ['four', 'five'], 'exactly the requested tail, oldest first');
});
