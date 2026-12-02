import assert from 'node:assert/strict';
import child_process from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

import {
  forwardedExecArgv,
  resolveWin32LaunchCommand,
  restartDaemon,
  startDaemon,
  stopDaemon,
} from '../src/cli/daemon.js';
import type { DaemonRuntime, SelfProcessInfo } from '../src/cli/daemon.js';
import { getRuntimeLock } from '../src/cli/status.js';
import type { LockStatus } from '../src/cli/status.js';

// Windows 的启动/停止分支：只验命令构造与升级顺序，不起任何真进程（spawn / taskkill / 探活全都是注入的假实现）。

interface ExecCall {
  cmd: string;
  args: string[];
}

interface SpawnCall {
  cmd: string;
  args: string[];
  options: child_process.SpawnOptions;
}

interface Recorder {
  execs: ExecCall[];
  spawns: SpawnCall[];
  kills: { pid: number; signal?: NodeJS.Signals }[];
  unrefed: boolean;
  closedFds: number[];
  logFiles: string[];
}

const FAKE_PID = 4242;
const PARENT_PID = 1000;

/** 一个默认「什么都不成功」的假运行时：每条分支都自己决定返回什么，记录器留下调用顺序。 */
function fakeRuntime(overrides: Partial<DaemonRuntime> = {}): { runtime: Partial<DaemonRuntime>; rec: Recorder } {
  const rec: Recorder = { execs: [], spawns: [], kills: [], unrefed: false, closedFds: [], logFiles: [] };
  const runtime: Partial<DaemonRuntime> = {
    platform: 'win32',
    ppid: PARENT_PID,
    self: {
      execPath: 'C:/node/node.exe',
      argv: ['C:/node/node.exe'],
      execArgv: [],
      env: {},
      cwd: process.cwd(),
    },
    exec: (cmd, args) => {
      rec.execs.push({ cmd, args });
      return { code: 1, stdout: '', stderr: '' };
    },
    spawn: (cmd, args, options) => {
      rec.spawns.push({ cmd, args, options });
      return {
        pid: FAKE_PID,
        unref: () => {
          rec.unrefed = true;
        },
      } as unknown as child_process.ChildProcess;
    },
    kill: (pid, signal) => {
      rec.kills.push({ pid, ...(signal === undefined ? {} : { signal }) });
    },
    readLock: (dataDir) => getRuntimeLock(dataDir),
    waitLock: async () => true,
    probeHealth: async () => ({ ok: true }),
    sleep: async () => {},
    now: Date.now,
    openLogFd: (file) => {
      rec.logFiles.push(file);
      return 99;
    },
    closeFd: (fd) => {
      rec.closedFds.push(fd);
    },
    ...overrides,
  };
  return { runtime, rec };
}

/** 一个带 `package.json` 的临时仓库，用来给入口推断提供真实存在的 `src/server.ts` / `dist/server.js`。 */
function makeRepo(options: { spacedDir?: boolean; dist?: boolean; tsx?: boolean } = {}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), options.spacedDir ? 'pi bot win32 ' : 'pi-bot-win32-'));
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'server.ts'), '// entry\n');
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: 'pi-bot', scripts: { start: 'tsx src/server.ts' } }),
  );
  if (options.dist) {
    fs.mkdirSync(path.join(dir, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'dist', 'server.js'), '// built entry\n');
  }
  if (options.tsx) {
    const dist = path.join(dir, 'node_modules', 'tsx', 'dist');
    fs.mkdirSync(dist, { recursive: true });
    fs.writeFileSync(path.join(dist, 'preflight.cjs'), '// tsx preflight');
    fs.writeFileSync(path.join(dist, 'loader.mjs'), '// tsx loader');
  }
  fs.mkdirSync(path.join(dir, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'bin', 'pi-bot.mjs'), '// cli entry\n');
  return dir;
}

function makeDataDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-win32-data-'));
}

/** 锁文件里放一个活着的 pid（本进程），`getRuntimeLock` 才会认为服务在运行。 */
function writeLiveLock(dataDir: string, pid: number = process.pid): void {
  fs.writeFileSync(path.join(dataDir, '.runtime.lock'), String(pid));
}

// ------------------------------------------------------------ 启动命令推断

test('resolveWin32LaunchCommand: 复现当前 tsx 实例（tsx src/server.ts）', () => {
  const repo = makeRepo();
  const self: SelfProcessInfo = {
    execPath: 'C:/node/node.exe',
    argv: ['C:/node/node.exe', path.join(repo, 'src', 'server.ts')],
    execArgv: [
      '--require',
      path.join(repo, 'node_modules', 'tsx', 'dist', 'preflight.cjs'),
      '--import',
      'file:///C:/repo/node_modules/tsx/dist/loader.mjs',
    ],
    env: {},
    cwd: repo,
  };

  const launch = resolveWin32LaunchCommand(self, { repoRoot: repo });

  assert.equal(launch.kind, 'tsx');
  assert.equal(launch.command, 'C:/node/node.exe');
  assert.deepEqual(launch.args, [...self.execArgv, path.join(repo, 'src', 'server.ts')]);
  assert.equal(launch.verbatim, false, '直接启动 node 时不能经 shell，参数会再过一遍 cmd 解析');
  assert.equal(launch.detached, true, 'node 直接起不需要 shell，detached 起来也看不到窗口');
  assert.equal(launch.cwd, repo);
  assert.match(launch.description, /tsx/);
});

test('resolveWin32LaunchCommand: dist 构建产物用 node 直接起', () => {
  const repo = makeRepo({ dist: true });
  const self: SelfProcessInfo = {
    execPath: 'C:/node/node.exe',
    argv: ['C:/node/node.exe', path.join(repo, 'dist', 'server.js')],
    execArgv: [],
    env: {},
    cwd: repo,
  };

  const launch = resolveWin32LaunchCommand(self, { repoRoot: repo });

  assert.equal(launch.kind, 'node');
  assert.deepEqual(launch.args, [path.join(repo, 'dist', 'server.js')]);
  assert.equal(launch.verbatim, false);
  assert.equal(launch.detached, true);
});

test('resolveWin32LaunchCommand: 认不出入口、也没有 tsx / npm-cli 时，才回退 cmd.exe 跑 npm start', () => {
  const repo = makeRepo();
  const self: SelfProcessInfo = {
    execPath: 'C:/node/node.exe',
    // 升级子进程就是这么起来的：入口是 CLI，不是 server。按它去 spawn 只会打印帮助并退出。
    argv: ['C:/node/node.exe', path.join(repo, 'bin', 'pi-bot.mjs'), 'upgrade', '--foreground'],
    execArgv: [],
    // npm 在 PATH 上（Windows 上就是 npm.cmd）；没有 ComSpec 时退回 cmd.exe。
    env: { PATH: 'C:/node', PATHEXT: '.CMD' },
    cwd: repo,
  };

  const npmCmd = path.win32.join('C:/node', 'npm.cmd');
  const launch = resolveWin32LaunchCommand(self, {
    repoRoot: repo,
    // 只让 npm.cmd 存在：仓库里没有 tsx，node 旁边也没有 npm-cli.js。
    exists: (file) => file === npmCmd,
  });

  assert.equal(launch.kind, 'cmd');
  assert.equal(launch.command, 'cmd.exe');
  assert.deepEqual(launch.args, ['/d', '/s', '/c', '"' + npmCmd + ' start"']);
  assert.equal(launch.verbatim, true, 'args 里已经是 cmd.exe 的命令行，不能再让 Node 引一遍');
  assert.equal(launch.detached, false, 'detached 的 cmd.exe 会自己分配一个可见控制台窗口 —— 弹窗就是这么来的');
  assert.equal(launch.cwd, repo);
});

test('resolveWin32LaunchCommand: 认不出入口但仓库里有 tsx 时，node 直起 tsx cli（不经 shell）', () => {
  const repo = makeRepo({ tsx: true });
  const self: SelfProcessInfo = {
    execPath: 'C:/node/node.exe',
    // 升级 runner 就是这么起来的：入口是 CLI，不是 server。
    argv: ['C:/node/node.exe', path.join(repo, 'bin', 'pi-bot.mjs'), 'upgrade', '--foreground'],
    execArgv: [],
    env: {},
    cwd: repo,
  };

  const launch = resolveWin32LaunchCommand(self, { repoRoot: repo });

  assert.equal(launch.kind, 'tsx');
  assert.equal(launch.command, 'C:/node/node.exe');
  // tsx 的 loader 参数逐字拼出来，直接变成 node 的参数：不经 tsx CLI 那一层进程，也就没有它拉起的控制台窗口。
  assert.deepEqual(launch.args, [
    '--require',
    path.join(repo, 'node_modules', 'tsx', 'dist', 'preflight.cjs'),
    '--import',
    pathToFileURL(path.join(repo, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href,
    path.join(repo, 'src', 'server.ts'),
  ]);
  assert.equal(launch.verbatim, false);
  assert.equal(launch.detached, true, 'node 直起 tsx 不需要 shell，也就不会弹控制台窗口');
  assert.equal(launch.cwd, repo);
});

test('resolveWin32LaunchCommand: 连 start 脚本都没有时，node 直起 npm-cli.js（仍然是 node，不弹窗）', () => {
  const repo = makeRepo();
  fs.rmSync(path.join(repo, 'package.json'));
  const nodeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-node-'));
  const npmCli = path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js');
  fs.mkdirSync(path.dirname(npmCli), { recursive: true });
  fs.writeFileSync(npmCli, '// npm cli');
  const execPath = path.join(nodeDir, 'node.exe');
  fs.writeFileSync(execPath, '');
  const self: SelfProcessInfo = {
    execPath,
    argv: [execPath, path.join(repo, 'bin', 'pi-bot.mjs'), 'upgrade', '--foreground'],
    execArgv: [],
    env: {},
    cwd: repo,
  };

  const launch = resolveWin32LaunchCommand(self, { repoRoot: repo });

  assert.equal(launch.kind, 'npm');
  assert.equal(launch.command, execPath, '跑 npm 的 JS 入口而不是 npm.cmd —— 少一层 shell');
  assert.deepEqual(launch.args, [npmCli, 'start']);
  assert.equal(launch.verbatim, false);
  assert.equal(launch.detached, true);
});

test('resolveWin32LaunchCommand: 仓库路径含空格时逐字传参，不做手工引号拼接', () => {
  const repo = makeRepo({ spacedDir: true });
  const loader = path.join(repo, 'node_modules', 'tsx', 'dist', 'loader.mjs');
  const self: SelfProcessInfo = {
    execPath: 'C:/node/node.exe',
    argv: ['C:/node/node.exe', path.join(repo, 'src', 'server.ts')],
    execArgv: ['--import', `file:///${loader.replace(/\\/g, '/')}`],
    env: {},
    cwd: repo,
  };

  const launch = resolveWin32LaunchCommand(self, { repoRoot: repo });

  assert.equal(launch.kind, 'tsx');
  assert.deepEqual(launch.args, [...self.execArgv, path.join(repo, 'src', 'server.ts')]);
  assert.ok(launch.args.includes(path.join(repo, 'src', 'server.ts')));
});

test('resolveWin32LaunchCommand: 入口文件不存在时不敢猜，回退 npm start', () => {
  const repo = makeRepo();
  const self: SelfProcessInfo = {
    execPath: 'C:/node/node.exe',
    argv: ['C:/node/node.exe', path.join(repo, 'dist', 'server.js')],
    execArgv: [],
    env: {},
    cwd: repo,
  };

  const launch = resolveWin32LaunchCommand(self, { repoRoot: repo });

  assert.equal(launch.kind, 'cmd');
});

test('forwardedExecArgv: 只保留 loader 相关参数，丢掉 eval / watch / inspect', () => {
  assert.deepEqual(
    forwardedExecArgv([
      '--inspect=9229',
      '--watch',
      '--require',
      'C:/repo/node_modules/tsx/dist/preflight.cjs',
      '--import',
      'file:///C:/repo/node_modules/tsx/dist/loader.mjs',
      '--eval',
      'console.log(1)',
      '--title',
      'pi-bot',
    ]),
    ['--require', 'C:/repo/node_modules/tsx/dist/preflight.cjs', '--import', 'file:///C:/repo/node_modules/tsx/dist/loader.mjs'],
  );
  assert.deepEqual(forwardedExecArgv(['--import=tsx']), ['--import=tsx']);
  assert.deepEqual(forwardedExecArgv([]), []);
});

// ------------------------------------------------------------ startDaemon (win32)

test('startDaemon(win32): detached + 日志落文件 + 环境继承 + 探活通过', async () => {
  const repo = makeRepo();
  const dataDir = makeDataDir();
  const script = path.join(repo, 'src', 'server.ts');
  // 新实例启动后会写运行时锁；探活应答要带上「刚起来」的 uptime，否则会被判成假绿灯。
  const lock: LockStatus = { exists: false, running: false, message: '未发现运行时锁文件 (.runtime.lock 不存在)' };
  const { runtime, rec } = fakeRuntime({
    self: {
      execPath: 'C:/node/node.exe',
      argv: ['C:/node/node.exe', script],
      execArgv: ['--import', 'file:///C:/repo/node_modules/tsx/dist/loader.mjs'],
      env: { PATH: 'C:/Windows/System32', PI_BOT_TOKEN: 'keep-me', PI_BOT_DATA: 'C:/elsewhere/data' },
      cwd: repo,
    },
    readLock: () => lock,
    spawn: (cmd, args, options) => {
      rec.spawns.push({ cmd, args, options });
      Object.assign(lock, { exists: true, running: true, pid: FAKE_PID, message: `进程正在运行 (PID: ${FAKE_PID})` });
      return {
        pid: FAKE_PID,
        unref: () => {
          rec.unrefed = true;
        },
      } as unknown as child_process.ChildProcess;
    },
    probeHealth: async () => ({ ok: true, uptime: 1.5, version: '0.40.3' }),
  });

  const result = await startDaemon({ dataDir, repoRoot: repo, port: 3401 }, runtime);

  assert.equal(result.ok, true, result.message);
  assert.match(result.message, /PID: 4242/, '①新 PID 要出现在结论里');
  assert.match(result.message, /运行时锁 PID: 4242/, '②结论里的 PID 必须就是运行时锁里的那个');
  assert.match(result.message, /uptime 1.5s/, '③探活要报出 uptime，运维才看得出这是刚起的实例');
  assert.match(result.message, /探活通过/);
  assert.equal(rec.spawns.length, 1);
  const [spawned] = rec.spawns;
  assert.equal(spawned.cmd, 'C:/node/node.exe');
  assert.deepEqual(spawned.args, ['--import', 'file:///C:/repo/node_modules/tsx/dist/loader.mjs', script]);
  assert.equal(spawned.options.detached, true, 'detached 才能活过拉起它的升级进程');
  assert.equal(spawned.options.windowsHide, true);
  assert.equal(spawned.options.shell, undefined, '不能再借 shell 拉起：detached + cmd.exe 会弹出可见控制台窗口');
  assert.equal(spawned.options.cwd, repo);
  assert.deepEqual(spawned.options.stdio, ['ignore', 99, 99], 'stdio 必须落文件，不能继承父进程管道');
  assert.equal(rec.unrefed, true);
  assert.equal(spawned.options.env?.PATH, 'C:/Windows/System32');
  assert.equal(spawned.options.env?.PI_BOT_TOKEN, 'keep-me');
  assert.equal(spawned.options.env?.PI_BOT_DATA, dataDir, '必须显式指向被检查的那把锁所在的数据目录');
  assert.equal(spawned.options.env?.PI_BOT_PORT, '3401');
  assert.deepEqual(rec.logFiles, [path.join(dataDir, 'live.log')], '日志要落在 pi-bot logs 读的位置');
  assert.deepEqual(rec.closedFds, [99], '父进程这一侧的 fd 用完要关，否则句柄泄漏');
  assert.equal(rec.execs.length, 0, '成功路径不该再调 taskkill');
});

test('startDaemon(win32): 已在运行时幂等返回，不重复拉起', async () => {
  const repo = makeRepo();
  const dataDir = makeDataDir();
  writeLiveLock(dataDir);
  const { runtime, rec } = fakeRuntime();

  const result = await startDaemon({ dataDir, repoRoot: repo, port: 3401 }, runtime);

  assert.equal(result.ok, false);
  assert.match(result.message, /已经在运行中/);
  assert.equal(rec.spawns.length, 0);
});

test('startDaemon(win32): 探活只认自己拉起的实例——旧实例还在应答（uptime 很大）判失败，不是假绿灯', async () => {
  const repo = makeRepo();
  const dataDir = makeDataDir();
  const lock: LockStatus = { exists: false, running: false, message: '未发现运行时锁文件' };
  const { runtime, rec } = fakeRuntime({
    readLock: () => lock,
    // 新实例写了锁……
    spawn: () => {
      Object.assign(lock, { exists: true, running: true, pid: FAKE_PID, message: 'running' });
      return { pid: FAKE_PID, unref: () => {} } as unknown as child_process.ChildProcess;
    },
    // ……端口上确实也有 HTTP 200，但应答者已经跑了 3 小时：那是没停干净的旧实例。
    probeHealth: async () => ({ ok: true, uptime: 3 * 3600, version: '0.40.3' }),
  });

  const result = await startDaemon(
    { dataDir, repoRoot: repo, port: 3401, healthTimeoutMs: 200, healthIntervalMs: 10 },
    runtime,
  );

  assert.equal(result.ok, false, '不能因为 HTTP 200 就把「旧实例在应答」当成功');
  assert.match(result.message, /没能确认就是新实例/);
  assert.match(result.message, /uptime 10800s/);
  const cleanup = rec.execs.find((call) => call.args.includes('/F'));
  assert.ok(cleanup, `假绿灯时要收掉这次拉起的进程，实际: ${JSON.stringify(rec.execs)}`);
});

test('startDaemon(win32): 探活通了但运行时锁没指向活实例 → 判失败', async () => {
  const repo = makeRepo();
  const dataDir = makeDataDir();
  const { runtime } = fakeRuntime({
    readLock: () => ({ exists: false, running: false, message: '未发现运行时锁文件 (.runtime.lock 不存在)' }),
    probeHealth: async () => ({ ok: true, uptime: 1, version: '0.40.3' }),
  });

  const result = await startDaemon(
    { dataDir, repoRoot: repo, port: 3401, healthTimeoutMs: 200, healthIntervalMs: 10 },
    runtime,
  );

  assert.equal(result.ok, false);
  assert.match(result.message, /运行时锁没有指向活着的实例/);
});

test('startDaemon(win32): 只探目标端口、只对本实例动手（别的实例的 pid 不碰）', async () => {
  const repo = makeRepo();
  const dataDir = makeDataDir();
  const otherPid = 777; // 生产实例（或任何别的实例）
  const probePorts: number[] = [];
  const lock: LockStatus = { exists: false, running: false, message: '未发现运行时锁文件' };
  const { runtime, rec } = fakeRuntime({
    readLock: () => lock,
    spawn: () => {
      Object.assign(lock, { exists: true, running: true, pid: FAKE_PID, message: 'running' });
      return { pid: FAKE_PID, unref: () => {} } as unknown as child_process.ChildProcess;
    },
    probeHealth: async (port) => {
      probePorts.push(port);
      return { ok: true, uptime: 1, version: '0.40.3' };
    },
  });

  const result = await startDaemon({ dataDir, repoRoot: repo, port: 3401 }, runtime);

  assert.equal(result.ok, true, result.message);
  assert.deepEqual([...new Set(probePorts)], [3401], '探活只许打目标端口');
  const touched = [...rec.execs.map((call) => call.args.at(-1)), ...rec.kills.map((kill) => kill.pid)];
  assert.ok(touched.every((pid) => pid === undefined || Number(pid) !== otherPid), `不许碰别的 pid: ${JSON.stringify(touched)}`);
  assert.ok(touched.every((pid) => pid === undefined || Number(pid) === FAKE_PID));
});

test('startDaemon(win32): 端口来自配置/环境，不写死（DEFAULTS.port 与 PI_BOT_PORT）', async () => {
  const repo = makeRepo();
  const dataDir = makeDataDir();
  const lock: LockStatus = { exists: false, running: false, message: '' };
  const probePorts: number[] = [];
  const { runtime } = fakeRuntime({
    readLock: () => lock,
    probeHealth: async (port) => {
      probePorts.push(port);
      return { ok: true, uptime: 1, version: '0.40.3' };
    },
    spawn: (cmd, args, options) => {
      Object.assign(lock, { exists: true, running: true, pid: FAKE_PID, message: 'running' });
      return { pid: FAKE_PID, unref: () => {}, options } as unknown as child_process.ChildProcess;
    },
  });

  // config.port 优先
  const explicit = await startDaemon({ dataDir, repoRoot: repo, port: 3456 }, runtime);
  assert.equal(explicit.ok, true, explicit.message);
  assert.deepEqual(probePorts, [3456]);

  // 没给 config.port 时用 config.ts 的解析结果（PI_BOT_PORT，缺省 3210），子进程与探活必须同一个值
  Object.assign(lock, { exists: false, running: false, pid: undefined });
  probePorts.length = 0;
  const previous = process.env.PI_BOT_PORT;
  process.env.PI_BOT_PORT = '3457';
  try {
    const fromEnv = await startDaemon({ dataDir, repoRoot: repo }, runtime);
    assert.equal(fromEnv.ok, true, fromEnv.message);
    assert.deepEqual(probePorts, [3457], 'PI_BOT_PORT 要同时喂给探活和子进程');
    assert.match(fromEnv.message, /3457/);
  } finally {
    if (previous === undefined) delete process.env.PI_BOT_PORT;
    else process.env.PI_BOT_PORT = previous;
  }
});

test('startDaemon(win32): 探活超时给出端口与日志，并清掉这次拉起的进程', async () => {
  const repo = makeRepo();
  const dataDir = makeDataDir();
  const { runtime, rec } = fakeRuntime({
    readLock: () => ({ exists: false, running: false, message: '未发现运行时锁文件 (.runtime.lock 不存在)' }),
    probeHealth: async () => ({ ok: false, error: 'connect ECONNREFUSED 127.0.0.1:3402' }),
  });

  const result = await startDaemon(
    { dataDir, repoRoot: repo, port: 3402, healthTimeoutMs: 200, healthIntervalMs: 10 },
    runtime,
  );

  assert.equal(result.ok, false);
  assert.match(result.message, /3402/, '失败信息必须点出探活端口，否则分不清是没起来还是端口配错');
  assert.match(result.message, /ECONNREFUSED/);
  assert.match(result.message, /live\.log/);
  const cleanup = rec.execs.find((call) => call.args.includes('/T') && call.args.includes('/F'));
  assert.ok(cleanup, `半启动的实例要清掉，实际调用: ${JSON.stringify(rec.execs)}`);
  assert.deepEqual(cleanup.args, ['/T', '/F', '/PID', String(FAKE_PID)]);
});

test('startDaemon(win32): 日志文件开不了 → 结构化失败而不是抛异常（否则升级报告停在 finished:false）', async () => {
  const repo = makeRepo();
  const dataDir = makeDataDir();
  const { runtime, rec } = fakeRuntime({
    // Windows 上 live.log 被别的程序独占打开（杀软 / 编辑器 / 另一个实例）就是这样：openSync 抛 EBUSY。
    openLogFd: () => {
      throw Object.assign(new Error('EBUSY: resource busy or locked, open live.log'), { code: 'EBUSY' });
    },
  });

  const result = await startDaemon({ dataDir, repoRoot: repo, port: 3401 }, runtime);

  assert.equal(result.ok, false, '必须返回结构化失败，不能把异常抛给 runUpgrade');
  assert.match(result.message, /启动失败/);
  assert.match(result.message, /EBUSY/);
  assert.match(result.message, /live\.log/);
  assert.equal(rec.spawns.length, 0, 'fd 都没拿到就不该去 spawn');
  assert.deepEqual(rec.closedFds, [], '没开成功的 fd 不允许被 close');
});

// ------------------------------------------------------------ stopDaemon (win32)

test('stopDaemon(win32): taskkill 不带 /F 被拒后升级为强制结束进程树', async () => {
  const dataDir = makeDataDir();
  writeLiveLock(dataDir);
  let forced = false;
  const { runtime, rec } = fakeRuntime({
    exec: (cmd, args) => {
      rec.execs.push({ cmd, args });
      if (cmd !== 'taskkill') return { code: 1, stdout: '', stderr: '' };
      const joined = args.join(' ');
      if (joined === `/PID ${process.pid}`) {
        // 控制台进程的真实回答：只能强制终止（带 /F 选项）。
        return { code: 1, stdout: '', stderr: '只能强制终止该进程(带 /F 选项)。' };
      }
      if (joined === `/T /F /PID ${process.pid}`) {
        forced = true;
        return { code: 0, stdout: '', stderr: '' };
      }
      return { code: 1, stdout: '', stderr: '' };
    },
    waitLock: async () => forced,
  });

  const result = await stopDaemon({ dataDir }, 5000, runtime);

  assert.equal(result.ok, true, result.message);
  assert.match(result.message, /taskkill \/T \/F/);
  assert.deepEqual(rec.execs.map((call) => `${call.cmd} ${call.args.join(' ')}`), [
    `taskkill /PID ${process.pid}`,
    `taskkill /T /F /PID ${process.pid}`,
  ]);
});

test('stopDaemon(win32): 当前进程是目标的子进程时跳过 /T，不把自己一起杀掉', async () => {
  const dataDir = makeDataDir();
  writeLiveLock(dataDir);
  const { runtime, rec } = fakeRuntime({
    // 升级 runner 的父进程就是被替换的服务：/T 会连它自己一起结束。
    ppid: process.pid,
    exec: (cmd, args) => {
      rec.execs.push({ cmd, args });
      // 优雅那一步对控制台进程必然被拒；强制那一步成功。
      return { code: args.includes('/F') ? 0 : 1, stdout: '', stderr: '' };
    },
  });

  const result = await stopDaemon({ dataDir }, 5000, runtime);

  assert.equal(result.ok, true, result.message);
  assert.ok(
    rec.execs.every((call) => !call.args.includes('/T')),
    `不该出现树杀: ${JSON.stringify(rec.execs)}`,
  );
  assert.match(result.message, /子进程/);
});

test('stopDaemon(win32): 锁始终不释放 → 超时错误并列出尝试过的手段', async () => {
  const dataDir = makeDataDir();
  writeLiveLock(dataDir);
  const { runtime, rec } = fakeRuntime({ waitLock: async () => false });

  const result = await stopDaemon({ dataDir }, 300, runtime);

  assert.equal(result.ok, false);
  assert.match(result.message, /服务停止超时 \(300ms\)/);
  assert.match(result.message, /taskkill \/T \/F/, '失败信息要能看出试过什么');
  assert.match(result.message, new RegExp(`PID ${process.pid}`));
  assert.equal(rec.kills.length, 1, 'taskkill 都不管用时最后落到 process.kill');
  assert.equal(rec.kills[0].signal, 'SIGTERM');
});

test('stopDaemon(win32): 僵尸锁不taskkill（Windows 会复用 pid），按加锁状态给结论', async () => {
  const dataDir = makeDataDir();
  // 写一个已经死掉的 pid：不能对着可能被复用的 pid 开枪。
  fs.writeFileSync(path.join(dataDir, '.runtime.lock'), 'not-a-pid');
  const { runtime, rec } = fakeRuntime({ waitLock: async () => true });

  const result = await stopDaemon({ dataDir }, 300, runtime);

  assert.equal(result.ok, true, result.message);
  assert.match(result.message, /服务未在运行/);
  assert.equal(rec.execs.length, 0, '僵尸锁不该调 taskkill');
  assert.equal(rec.kills.length, 0, '僵尸锁不该调 process.kill');
});

test('stopDaemon(win32): 孙进程（服务 → bash → CLI）也跳过 /T，不把自己一起杀掉', async () => {
  const dataDir = makeDataDir();
  const servicePid = process.pid;
  writeLiveLock(dataDir, servicePid);
  const { runtime, rec } = fakeRuntime({
    // 关键：父进程是 bash，不是服务 —— 只靠 ppid 判定会漏掉这一层，/T 就会把调用方一起杀掉，
    // 服务留在停止状态且没有进程再去拉它起来。
    ppid: 1234,
    self: {
      execPath: 'C:/node/node.exe',
      argv: ['C:/node/node.exe'],
      execArgv: [],
      env: { PI_BOT_SERVICE_PID: String(servicePid) },
      cwd: process.cwd(),
    },
    exec: (cmd, args) => {
      rec.execs.push({ cmd, args });
      return { code: args.includes('/F') ? 0 : 1, stdout: '', stderr: '' };
    },
  });

  const result = await stopDaemon({ dataDir }, 5000, runtime);

  assert.equal(result.ok, true, result.message);
  assert.ok(
    rec.execs.every((call) => !call.args.includes('/T')),
    `服务在本进程的祖先链里，不该树杀: ${JSON.stringify(rec.execs)}`,
  );
  assert.match(result.message, /进程树/);
});

test('stopDaemon(win32): 合法但已死的 pid（pid 复用场景）也按僵尸锁处理，不开枪', async () => {
  const dataDir = makeDataDir();
  // 一个「格式合法」的 pid：现起一个进程再让它立刻退出。它可能被系统复用，但此刻一定是死的。
  const exited = child_process.spawnSync(process.execPath, ['-e', '']);
  assert.equal(typeof exited.pid, 'number');
  fs.writeFileSync(path.join(dataDir, '.runtime.lock'), String(exited.pid));
  const { runtime, rec } = fakeRuntime({ waitLock: async () => true });

  const result = await stopDaemon({ dataDir }, 300, runtime);

  assert.equal(result.ok, true, result.message);
  assert.match(result.message, /服务未在运行/);
  assert.match(result.message, new RegExp(String(exited.pid)), '结论里要能看出是哪个 pid 已经死了');
  assert.equal(rec.execs.length, 0, '死 pid 不该调 taskkill');
  assert.equal(rec.kills.length, 0, '死 pid 不该调 process.kill');
});

// ------------------------------------------------------------ restartDaemon (win32)

test('restartDaemon(win32): stop → sleep(500) → start 的顺序，成功后不带 stage', async () => {
  const repo = makeRepo();
  const dataDir = makeDataDir();
  const oldPid = 4001;
  const order: string[] = [];
  // 硬杀之后锁文件会残留（TerminateProcess 没有清理机会），新实例启动前它就是一把僵尸锁。
  const lock: LockStatus = { exists: true, running: true, pid: oldPid, message: `进程正在运行 (PID: ${oldPid})` };
  const { runtime, rec } = fakeRuntime({
    // 当前实例就是 `tsx src/server.ts`：restart 要按同一条 tsx 运行时复现，而不是回退 npm start。
    self: {
      execPath: 'C:/node/node.exe',
      argv: ['C:/node/node.exe', path.join(repo, 'src', 'server.ts')],
      execArgv: ['--import', 'file:///C:/repo/node_modules/tsx/dist/loader.mjs'],
      env: {},
      cwd: repo,
    },
    readLock: () => lock,
    exec: (cmd, args) => {
      rec.execs.push({ cmd, args });
      order.push(`${cmd} ${args.join(' ')}`);
      // 控制台进程的真实回答：不带 /F 只发 WM_CLOSE，会被拒；带 /F 才成功。
      return args.includes('/F')
        ? { code: 0, stdout: '', stderr: '' }
        : { code: 1, stdout: '', stderr: '只能强制终止该进程(带 /F 选项)。' };
    },
    waitLock: async () => {
      Object.assign(lock, { exists: true, running: false, message: `僵尸锁: 进程 PID ${oldPid} 已终止` });
      return true;
    },
    sleep: async (ms) => {
      order.push(`sleep ${ms}`);
    },
    spawn: (cmd, args, options) => {
      rec.spawns.push({ cmd, args, options });
      order.push(`spawn ${cmd}`);
      Object.assign(lock, { exists: true, running: true, pid: FAKE_PID, message: `进程正在运行 (PID: ${FAKE_PID})` });
      return { pid: FAKE_PID, unref: () => {} } as unknown as child_process.ChildProcess;
    },
    probeHealth: async () => ({ ok: true, uptime: 1.2, version: '0.40.3' }),
  });

  const result = await restartDaemon({ dataDir, repoRoot: repo, port: 3401 }, 5000, runtime);

  assert.equal(result.ok, true, result.message);
  assert.equal(result.stage, undefined, '成功的重启没有失败阶段可报');
  assert.match(result.message, /重启完成/);
  assert.match(result.message, /PID: 4242/);
  assert.deepEqual(
    order,
    [`taskkill /PID ${oldPid}`, `taskkill /T /F /PID ${oldPid}`, 'sleep 500', 'spawn C:/node/node.exe'],
    '顺序必须是先停旧实例、等 500ms、再拉起新实例',
  );
});

test('restartDaemon(win32): 停不下来 → stage=stop，且绝不去拉起第二个实例', async () => {
  const repo = makeRepo();
  const dataDir = makeDataDir();
  writeLiveLock(dataDir);
  const { runtime, rec } = fakeRuntime({ waitLock: async () => false });

  const result = await restartDaemon({ dataDir, repoRoot: repo, port: 3401 }, 300, runtime);

  assert.equal(result.ok, false);
  assert.equal(result.stage, 'stop', 'update.ts 靠这个字段决定「不回滚」');
  assert.match(result.message, /停止旧实例超时/);
  assert.equal(rec.spawns.length, 0, '旧实例还占着端口和锁，绝不能拉起第二个');
});

test('restartDaemon(win32): 旧实例已停但新实例没起来 → stage=start', async () => {
  const repo = makeRepo();
  const dataDir = makeDataDir();
  writeLiveLock(dataDir);
  // 硬杀之后的现场：锁文件还在，但里面那个 pid 已经死了（僵尸锁）——start 会照常接管。
  const exited = child_process.spawnSync(process.execPath, ['-e', '']);
  const { runtime } = fakeRuntime({
    waitLock: async (dir) => {
      fs.writeFileSync(path.join(dir, '.runtime.lock'), String(exited.pid));
      return true;
    },
    readLock: (dir) => getRuntimeLock(dir),
    exec: (cmd, args) => ({ code: args.includes('/F') ? 0 : 1, stdout: '', stderr: '' }),
    probeHealth: async () => ({ ok: false, error: 'connect ECONNREFUSED 127.0.0.1:3401' }),
  });

  const result = await restartDaemon(
    { dataDir, repoRoot: repo, port: 3401, healthTimeoutMs: 100, healthIntervalMs: 5 },
    3000,
    runtime,
  );

  assert.equal(result.ok, false);
  assert.equal(result.stage, 'start', '服务已经停了，这种失败必须回滚');
  assert.match(result.message, /旧实例已停止，但新实例没有起来/);
  assert.match(result.message, /ECONNREFUSED/);
});

// ------------------------------------------------------------ 非 win32 行为不变

test('startDaemon(darwin): 仍走 launchctl kickstart，不碰 win32 的 spawn', async () => {
  const dataDir = makeDataDir();
  const { runtime, rec } = fakeRuntime({
    platform: 'darwin',
    exec: (cmd, args) => {
      rec.execs.push({ cmd, args });
      return { code: 0, stdout: '', stderr: '' };
    },
  });

  const result = await startDaemon({ dataDir, serviceNameMac: 'com.pibot.live' }, runtime);

  assert.equal(result.ok, true, result.message);
  assert.match(result.message, /launchctl 启动服务/);
  assert.deepEqual(rec.execs[0], { cmd: 'launchctl', args: ['kickstart', '-k', `gui/${process.getuid?.() ?? 501}/com.pibot.live`] });
  assert.equal(rec.spawns.length, 0);
  assert.equal(rec.closedFds.length, 0);
});

test('startDaemon(linux): 仍走 systemctl --user start', async () => {
  const dataDir = makeDataDir();
  const { runtime, rec } = fakeRuntime({
    platform: 'linux',
    exec: (cmd, args) => {
      rec.execs.push({ cmd, args });
      return { code: 0, stdout: '', stderr: '' };
    },
  });

  const result = await startDaemon({ dataDir, serviceNameLinux: 'pi-bot' }, runtime);

  assert.equal(result.ok, true, result.message);
  assert.match(result.message, /systemctl --user start 启动服务: pi-bot/);
  assert.deepEqual(rec.execs, [{ cmd: 'systemctl', args: ['--user', 'start', 'pi-bot'] }]);
  assert.equal(rec.spawns.length, 0);
});

test('restartDaemon(linux): systemd 托管时仍是原子 restart，不走 stop→start', async () => {
  const dataDir = makeDataDir();
  const calls: string[] = [];
  const { runtime, rec } = fakeRuntime({
    platform: 'linux',
    exec: (cmd, args) => {
      rec.execs.push({ cmd, args });
      calls.push([cmd, ...args].join(' '));
      return { code: 0, stdout: 'active\n', stderr: '' };
    },
  });

  const result = await restartDaemon({ dataDir, serviceNameLinux: 'pi-bot' }, 1000, runtime);

  assert.equal(result.ok, true, result.message);
  assert.match(result.message, /原子化重启服务: pi-bot/);
  assert.deepEqual(calls, ['systemctl --user is-active pi-bot', 'systemctl --user restart pi-bot']);
});

test('stopDaemon(darwin): 仍先 launchctl kill，再用锁释放判定结果', async () => {
  const dataDir = makeDataDir();
  writeLiveLock(dataDir);
  const { runtime, rec } = fakeRuntime({
    platform: 'darwin',
    exec: (cmd, args) => {
      rec.execs.push({ cmd, args });
      return { code: cmd === 'launchctl' ? 0 : 1, stdout: '', stderr: '' };
    },
  });

  const result = await stopDaemon({ dataDir, serviceNameMac: 'com.pibot.live' }, 1000, runtime);

  assert.equal(result.ok, true, result.message);
  assert.match(result.message, /运行时锁已优雅释放/);
  assert.equal(rec.execs[0].cmd, 'launchctl');
  assert.deepEqual(rec.execs[0].args, ['kill', 'SIGTERM', `gui/${process.getuid?.() ?? 501}/com.pibot.live`]);
  assert.ok(
    rec.execs.every((call) => call.cmd === 'launchctl'),
    `darwin 不该出现 taskkill: ${JSON.stringify(rec.execs)}`,
  );
});
