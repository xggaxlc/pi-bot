/**
 * Regression tests for #784 and #782.
 *
 * Everything here is simulated: a fake clock drives the grace timer, and a fake process group records the
 * signals instead of touching a real host process. No test in this file sends a signal to a real PID.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { resetGitExecutableCache } from '../src/cli/git-executable.js';
import { BotDb } from '../src/db.js';
import {
  WINDOWS_ENV_COMMAND_RUNNER,
  executeLocalBackgroundCommand,
  killOrphanProcessTree,
  resolveLocalBackgroundShell,
  type LocalBackgroundShellProbe,
  type LocalProcessHooks,
  type LocalTimerHandle,
} from '../src/runtime/background-jobs/local-exec.js';
import { reconcileStaleBackgroundJobs } from '../src/runtime/background-jobs/reconcile.js';
import { createEmptyLedger } from './helpers/workitems-ledger.js';

// Injected-probe cases can write a fake git path into resolveGitExecutable's
// process-lifetime cache (cachedWin32Git); reset it so per-test win32
// simulations stay isolated from each other.
test.beforeEach(() => resetGitExecutableCache());

const ABORT_GRACE_MS = 2000;
const KILL_POLL_MS = 25;

/** Virtual clock: only fires timers when the test advances it. */
class FakeClock {
  now = 0;
  private nextId = 1;
  private readonly timers = new Map<number, { at: number; fn: () => void }>();

  setTimeout = (fn: () => void, ms: number): LocalTimerHandle => {
    const id = this.nextId++;
    this.timers.set(id, { at: this.now + Math.max(0, ms), fn });
    return { id, unref: () => {} } as LocalTimerHandle & { id: number };
  };

  clearTimeout = (handle: LocalTimerHandle): void => {
    const id = (handle as LocalTimerHandle & { id?: number }).id;
    if (typeof id === 'number') this.timers.delete(id);
  };

  tick(ms: number): void {
    const target = this.now + ms;
    for (;;) {
      let nextId: number | undefined;
      let nextAt = Number.POSITIVE_INFINITY;
      for (const [id, timer] of this.timers) {
        if (timer.at <= target && timer.at < nextAt) {
          nextAt = timer.at;
          nextId = id;
        }
      }
      if (nextId === undefined) break;
      const timer = this.timers.get(nextId)!;
      this.timers.delete(nextId);
      this.now = timer.at;
      timer.fn();
    }
    this.now = target;
  }
}

interface FakeChild extends EventEmitter {
  pid: number;
  stdout: PassThrough;
  stderr: PassThrough;
  kill: (signal?: NodeJS.Signals) => boolean;
}

function fakeChild(pid: number): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.pid = pid;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => true;
  return child;
}

/** Simulated process group: alive until the test says otherwise; records every signal. */
function fakeGroup() {
  const state = { alive: true };
  const signals: Array<{ pid: number; signal: NodeJS.Signals }> = [];
  return {
    state,
    signals,
    hooks: {
      platform: 'linux' as const,
      isAlive: () => state.alive,
      signalTree: (pid: number, signal: NodeJS.Signals) => {
        signals.push({ pid, signal });
        if (signal === 'SIGKILL') state.alive = false;
      },
    },
  };
}

test('#784 取消：根进程 close 不撤销进程组清理，宽限后仍向组发 SIGKILL', async () => {
  const clock = new FakeClock();
  const group = fakeGroup();
  const child = fakeChild(4242);
  const abort = new AbortController();
  const hooks: LocalProcessHooks = {
    ...group.hooks,
    spawnProcess: (() => child) as unknown as NonNullable<LocalProcessHooks['spawnProcess']>,
    readIdentity: () => 'identity-1',
    now: () => clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  };

  const result = executeLocalBackgroundCommand(
    { command: 'sleep 10', cwd: '/tmp', timeoutMs: 60_000, signal: abort.signal },
    hooks,
  );

  abort.abort();
  assert.deepEqual(group.signals.map((entry) => entry.signal), ['SIGTERM']);

  // The root shell exits on SIGTERM while its group (simulated) is still alive.
  child.emit('close', 143, 'SIGTERM');
  let settled = false;
  void result.then(() => {
    settled = true;
  });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(settled, false, 'root close must not finish the promise before the group is gone');

  clock.tick(ABORT_GRACE_MS);
  assert.deepEqual(
    group.signals.map((entry) => entry.signal),
    ['SIGTERM', 'SIGKILL'],
    'SIGKILL must still be sent after the grace window even though the root already closed',
  );

  clock.tick(KILL_POLL_MS);
  const settledResult = await result;
  assert.equal(settledResult.ok, false);
  if (!settledResult.ok) assert.equal(settledResult.error.code, 'aborted');
});

test('#784 超时：同一套进程组清理在根进程先关闭时仍然完成', async () => {
  const clock = new FakeClock();
  const group = fakeGroup();
  const child = fakeChild(4343);
  const hooks: LocalProcessHooks = {
    ...group.hooks,
    spawnProcess: (() => child) as unknown as NonNullable<LocalProcessHooks['spawnProcess']>,
    readIdentity: () => 'identity-2',
    now: () => clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  };

  const result = executeLocalBackgroundCommand(
    { command: 'sleep 10', cwd: '/tmp', timeoutMs: 1000, signal: new AbortController().signal },
    hooks,
  );

  clock.tick(1000);
  assert.deepEqual(group.signals.map((entry) => entry.signal), ['SIGTERM']);

  child.emit('close', 143, 'SIGTERM');
  let settled = false;
  void result.then(() => {
    settled = true;
  });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(settled, false);

  clock.tick(ABORT_GRACE_MS);
  assert.deepEqual(group.signals.map((entry) => entry.signal), ['SIGTERM', 'SIGKILL']);

  clock.tick(KILL_POLL_MS);
  const settledResult = await result;
  assert.equal(settledResult.ok, false);
  if (!settledResult.ok) assert.equal(settledResult.error.code, 'timeout');
});

test('#782 孤儿清理：身份不匹配或无法确认时不发任何信号', async () => {
  const group = fakeGroup();
  const hooks: LocalProcessHooks = {
    ...group.hooks,
    readIdentity: () => 'reused-pid-identity',
    now: () => 0,
    sleep: async () => {},
  };

  assert.equal(await killOrphanProcessTree(4242, 'original-identity', hooks), false);
  assert.equal(await killOrphanProcessTree(4242, null, hooks), false);
  assert.deepEqual(group.signals, []);
});

test('#782 孤儿清理：身份匹配时 SIGTERM 不退再 SIGKILL', async () => {
  let now = 0;
  const state = { alive: true };
  const signals: string[] = [];
  const hooks: LocalProcessHooks = {
    platform: 'linux',
    isAlive: () => state.alive,
    signalTree: (_pid, signal) => {
      signals.push(signal);
      if (signal === 'SIGKILL') state.alive = false;
    },
    readIdentity: () => 'original-identity',
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
  };

  assert.equal(await killOrphanProcessTree(4242, 'original-identity', hooks), true);
  assert.deepEqual(signals, ['SIGTERM', 'SIGKILL']);
  assert.equal(state.alive, false);
});

test('#782 启动对账：PID 复用或身份未知时只标 interrupted，不调用清理', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-bg-identity-'));
  const db = new BotDb(path.join(dir, 'bot.db'));
  createEmptyLedger(db.db);
  try {
    const now = Date.now();
    const insert = (id: string, pid: number, pidIdentity: string | null) =>
      db.insertBackgroundJob({
        id,
        botId: 'bot-identity',
        conversationId: '800001',
        label: id,
        command: 'sleep 60',
        envId: 'local',
        cwd: dir,
        daemon: true,
        notifyOnExit: false,
        timeoutSec: 3600,
        pid,
        pidIdentity,
        logPath: path.join(dir, `${id}.log`),
        createdAt: now,
        startedAt: now,
      });

    insert('bg_reused_pid', 4101, 'old-identity');
    insert('bg_same_pid', 4102, 'same-identity');
    insert('bg_unknown_identity', 4103, null);

    const killed: Array<[number, string | null]> = [];
    const identities = new Map<number, string | null>([
      [4101, 'reused-pid-identity'],
      [4102, 'same-identity'],
      [4103, 'whatever'],
    ]);

    const interrupted = await reconcileStaleBackgroundJobs({
      db,
      activeIds: new Set(),
      now,
      isProcessAlive: () => true,
      readProcessIdentity: (pid) => identities.get(pid) ?? null,
      killOrphanProcessTree: async (pid, identity) => {
        killed.push([pid, identity]);
      },
    });

    assert.deepEqual(killed, [[4102, 'same-identity']]);
    assert.deepEqual(
      interrupted.map((job) => job.id).sort(),
      ['bg_reused_pid', 'bg_same_pid', 'bg_unknown_identity'],
    );
    for (const id of ['bg_reused_pid', 'bg_same_pid', 'bg_unknown_identity']) {
      assert.equal(db.getBackgroundJob(id)?.status, 'interrupted');
    }
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const NO_HIT_EXEC: LocalBackgroundShellProbe['exec'] = () => ({ stdout: '', status: 1 });

test('win32 解析：SHELL 为 POSIX 形式（/usr/bin/bash）不误用', () => {
  const resolution = resolveLocalBackgroundShell({
    platform: 'win32',
    env: { SHELL: '/usr/bin/bash' },
    exists: (candidate) => candidate === '/usr/bin/bash',
    exec: NO_HIT_EXEC,
  });
  assert.equal(resolution.path, null);
  assert.ok(resolution.reason?.includes('SHELL=/usr/bin/bash'), resolution.reason);
});

test('win32 解析：ProgramFiles 命中 Git\\bin\\bash.exe', () => {
  const expected = 'C:\\Program Files\\Git\\bin\\bash.exe';
  const resolution = resolveLocalBackgroundShell({
    platform: 'win32',
    env: { ProgramFiles: 'C:\\Program Files' },
    exists: (candidate) => candidate === expected,
    exec: NO_HIT_EXEC,
  });
  assert.equal(resolution.path, expected);
  assert.equal(resolution.transport, 'env');
});

test('win32 解析：git var 链命中（D:\\Programs\\Git\\usr\\bin\\sh.exe → D:\\Programs\\Git\\bin\\bash.exe）', () => {
  const expected = 'D:\\Programs\\Git\\bin\\bash.exe';
  const resolution = resolveLocalBackgroundShell({
    platform: 'win32',
    env: {},
    exists: (candidate) => candidate === expected,
    exec: (file, args) => {
      if (file === 'where' && args[0] === 'git.exe') {
        return { stdout: 'D:\\Programs\\Git\\cmd\\git.exe\r\n', status: 0 };
      }
      if (file === 'D:\\Programs\\Git\\cmd\\git.exe' && args.join(' ') === 'var GIT_SHELL_PATH') {
        return { stdout: 'D:\\Programs\\Git\\usr\\bin\\sh.exe\r\n', status: 0 };
      }
      return { stdout: '', status: 1 };
    },
  });
  assert.equal(resolution.path, expected);
  assert.equal(resolution.transport, 'env');
});

test('win32 解析：where 只命中 System32/WindowsApps → null', () => {
  const resolution = resolveLocalBackgroundShell({
    platform: 'win32',
    env: {},
    // Even when every candidate "exists", WSL launchers must never be selected.
    exists: () => true,
    exec: (file, args) => {
      if (file === 'where' && args[0] === 'bash.exe') {
        return {
          stdout: 'C:\\Windows\\System32\\bash.exe\r\nC:\\Users\\x\\AppData\\Local\\Microsoft\\WindowsApps\\bash.exe\r\n',
          status: 0,
        };
      }
      return { stdout: '', status: 1 };
    },
  });
  assert.equal(resolution.path, null);
  assert.ok(resolution.reason && resolution.reason.length > 0);
});

test('win32 解析：全缺失 → null 且 reason 非空', () => {
  const resolution = resolveLocalBackgroundShell({
    platform: 'win32',
    env: { ProgramFiles: 'C:\\Program Files', 'ProgramFiles(x86)': 'C:\\Program Files (x86)' },
    exists: () => false,
    exec: NO_HIT_EXEC,
  });
  assert.equal(resolution.path, null);
  assert.equal(typeof resolution.reason, 'string');
  assert.ok(resolution.reason.length > 0);
  assert.ok(resolution.reason.includes('where bash.exe'), 'reason 必须列出已尝试的探测步骤');
});

interface CapturedSpawn {
  file: string;
  args: string[];
  env: Record<string, string | undefined>;
}

test('spawn（Windows）：args 为 env runner 且 PI_BASH_COMMAND 等于原命令', async () => {
  const child = fakeChild(5151);
  const captured: CapturedSpawn[] = [];
  const callerEnv: Record<string, string> = { MARKER: 'win32' };
  const hooks: LocalProcessHooks = {
    platform: 'win32',
    shellProbe: {
      platform: 'win32',
      env: { ProgramFiles: 'C:\\Program Files' },
      exists: (candidate) => candidate === 'C:\\Program Files\\Git\\bin\\bash.exe',
      exec: NO_HIT_EXEC,
    },
    spawnProcess: ((file: string, args: string[], spawnOptions: { env?: Record<string, string | undefined> }) => {
      captured.push({ file, args, env: spawnOptions.env ?? {} });
      return child;
    }) as unknown as NonNullable<LocalProcessHooks['spawnProcess']>,
    readIdentity: () => 'win32-identity',
    isAlive: () => false,
    signalTree: () => {},
  };
  const command = 'echo win32-env-transport';
  const result = executeLocalBackgroundCommand(
    { command, cwd: 'C:\\work', env: callerEnv, inheritEnv: false, timeoutMs: 60_000, signal: new AbortController().signal },
    hooks,
  );
  assert.equal(captured.length, 1);
  assert.equal(captured[0]!.file, 'C:\\Program Files\\Git\\bin\\bash.exe');
  assert.deepEqual(captured[0]!.args, ['-c', WINDOWS_ENV_COMMAND_RUNNER]);
  assert.equal(captured[0]!.env.PI_BASH_COMMAND, command);
  assert.equal(captured[0]!.env.MARKER, 'win32');
  assert.equal('PI_BASH_COMMAND' in callerEnv, false, 'caller env object must not be mutated');
  child.emit('close', 0, null);
  const settled = await result;
  assert.equal(settled.ok, true);
  if (settled.ok) assert.equal(settled.value.exitCode, 0);
});

test('spawn（POSIX）：args 仍为 [-c, command] 且 env 没有 PI_BASH_COMMAND', async () => {
  const child = fakeChild(5152);
  const captured: CapturedSpawn[] = [];
  const hooks: LocalProcessHooks = {
    platform: 'linux',
    shellProbe: {
      platform: 'linux',
      env: {},
      exists: () => true,
      exec: NO_HIT_EXEC,
    },
    spawnProcess: ((file: string, args: string[], spawnOptions: { env?: Record<string, string | undefined> }) => {
      captured.push({ file, args, env: spawnOptions.env ?? {} });
      return child;
    }) as unknown as NonNullable<LocalProcessHooks['spawnProcess']>,
    readIdentity: () => 'posix-identity',
    isAlive: () => false,
    signalTree: () => {},
  };
  const command = 'echo posix-argv-transport';
  const result = executeLocalBackgroundCommand(
    { command, cwd: '/tmp', env: { MARKER: 'posix' }, inheritEnv: false, timeoutMs: 60_000, signal: new AbortController().signal },
    hooks,
  );
  assert.equal(captured.length, 1);
  assert.equal(captured[0]!.file, '/bin/bash');
  assert.deepEqual(captured[0]!.args, ['-c', command]);
  assert.equal('PI_BASH_COMMAND' in captured[0]!.env, false);
  child.emit('close', 0, null);
  const settled = await result;
  assert.equal(settled.ok, true);
  if (settled.ok) assert.equal(settled.value.exitCode, 0);
});

test('null 分支：不 spawn，返回 code === shell_unavailable', async () => {
  let spawnCalls = 0;
  const child = fakeChild(5153);
  const hooks: LocalProcessHooks = {
    platform: 'win32',
    shellProbe: {
      platform: 'win32',
      env: {},
      exists: () => false,
      exec: NO_HIT_EXEC,
    },
    spawnProcess: (() => {
      spawnCalls += 1;
      return child;
    }) as unknown as NonNullable<LocalProcessHooks['spawnProcess']>,
    readIdentity: () => 'never-spawned',
  };
  const settled = await executeLocalBackgroundCommand(
    { command: 'echo never', cwd: 'C:\\work', timeoutMs: 60_000, signal: new AbortController().signal },
    hooks,
  );
  assert.equal(spawnCalls, 0);
  assert.equal(settled.ok, false);
  if (!settled.ok) assert.equal(settled.error.code, 'shell_unavailable');
});

test('win32 env runner 与真 bash 对照：多行/引号/$var/LINENO/set -e/长输出行为一致', (t) => {
  if (process.platform === 'win32' || !fs.existsSync('/bin/bash')) {
    t.skip('需要 Linux /bin/bash');
    return;
  }
  const CASES = [
    'echo one; echo two',
    `printf '%s\\n' "a b" 'c d'`,
    'X=5; echo $X',
    'echo $LINENO',
    'set -e; false; echo never',
    'echo LONG_START; ' + 'echo ' + 'x'.repeat(5000) + '; echo LONG_END',
    // Real newlines in the command body (not `;`-separated): argv splits at
    // newlines upstream (#12340), the env transport must carry them whole.
    'echo L1\necho L2\necho L3',
    // >8 KB command body: quoted argv is truncated around 8 KB by the
    // Cygwin/MSYS runtime; the env transport must carry it whole.
    'echo LONG_START; ' + 'echo ' + 'x'.repeat(9000) + '; echo LONG_END',
    // The runner unsets PI_BASH_COMMAND before eval, so the command itself
    // must not observe it.
    'echo "PI=${PI_BASH_COMMAND-unset}"',
  ];
  for (const command of CASES) {
    const plain = spawnSync('/bin/bash', ['-c', command], { encoding: 'utf8' });
    const viaEnv = spawnSync('/bin/bash', ['-c', WINDOWS_ENV_COMMAND_RUNNER], {
      encoding: 'utf8',
      env: { ...process.env, PI_BASH_COMMAND: command },
    });
    assert.equal(viaEnv.status, plain.status, command.slice(0, 40));
    assert.equal(viaEnv.stdout, plain.stdout, command.slice(0, 40));
  }
  // Explicitly: neither path lets the evaluated command see PI_BASH_COMMAND.
  // (plain gets a cleaned env so a leaked parent variable cannot mask this.)
  const piCommand = 'echo "PI=${PI_BASH_COMMAND-unset}"';
  const piPlainEnv = { ...process.env };
  delete piPlainEnv.PI_BASH_COMMAND;
  const piPlain = spawnSync('/bin/bash', ['-c', piCommand], { encoding: 'utf8', env: piPlainEnv });
  const piViaEnv = spawnSync('/bin/bash', ['-c', WINDOWS_ENV_COMMAND_RUNNER], {
    encoding: 'utf8',
    env: { ...process.env, PI_BASH_COMMAND: piCommand },
  });
  assert.equal(piViaEnv.status, piPlain.status);
  assert.equal(piViaEnv.stdout, piPlain.stdout);
  assert.ok(piViaEnv.stdout?.includes('PI=unset'), piViaEnv.stdout);
});

test('win32 解析：SHELL 为存在但属 WSL launcher（System32\\bash.exe）→ null', () => {
  const expected = 'C:\\Windows\\System32\\bash.exe';
  const resolution = resolveLocalBackgroundShell({
    platform: 'win32',
    env: { SHELL: expected },
    exists: (candidate) => candidate === expected,
    exec: NO_HIT_EXEC,
  });
  assert.equal(resolution.path, null);
  assert.ok(resolution.reason?.includes(`SHELL=${expected}`), resolution.reason);
});

test('win32 解析：ProgramFiles(x86) 命中 Git\\bin\\bash.exe', () => {
  const expected = 'C:\\Program Files (x86)\\Git\\bin\\bash.exe';
  const resolution = resolveLocalBackgroundShell({
    platform: 'win32',
    env: { 'ProgramFiles(x86)': 'C:\\Program Files (x86)' },
    exists: (candidate) => candidate === expected,
    exec: NO_HIT_EXEC,
  });
  assert.equal(resolution.path, expected);
  assert.equal(resolution.transport, 'env');
});

test('win32 解析：SHELL 为 UNC 路径且存在 → 命中该 UNC bash.exe', () => {
  const expected = '\\\\server\\share\\Git\\bin\\bash.exe';
  const resolution = resolveLocalBackgroundShell({
    platform: 'win32',
    env: { SHELL: expected },
    exists: (candidate) => candidate === expected,
    exec: NO_HIT_EXEC,
  });
  assert.equal(resolution.path, expected);
  assert.equal(resolution.transport, 'env');
});

test('spawn（Windows, inheritEnv:true）：env 带 PI_BASH_COMMAND 且不污染 process.env', async () => {
  const child = fakeChild(5154);
  const captured: CapturedSpawn[] = [];
  const savedPiBashCommand = process.env.PI_BASH_COMMAND;
  delete process.env.PI_BASH_COMMAND;
  try {
    const hooks: LocalProcessHooks = {
      platform: 'win32',
      shellProbe: {
        platform: 'win32',
        env: { ProgramFiles: 'C:\\Program Files' },
        exists: (candidate) => candidate === 'C:\\Program Files\\Git\\bin\\bash.exe',
        exec: NO_HIT_EXEC,
      },
      spawnProcess: ((file: string, args: string[], spawnOptions: { env?: Record<string, string | undefined> }) => {
        captured.push({ file, args, env: spawnOptions.env ?? {} });
        return child;
      }) as unknown as NonNullable<LocalProcessHooks['spawnProcess']>,
      readIdentity: () => null,
      isAlive: () => false,
      signalTree: () => {},
    };
    const command = 'echo inherit-env-win32';
    const result = executeLocalBackgroundCommand(
      { command, cwd: 'C:\\work', inheritEnv: true, timeoutMs: 60_000, signal: new AbortController().signal },
      hooks,
    );
    assert.equal(captured.length, 1);
    assert.equal(captured[0]!.env.PI_BASH_COMMAND, command);
    child.emit('close', 0, null);
    const settled = await result;
    assert.equal(settled.ok, true);
    assert.equal(process.env.PI_BASH_COMMAND, undefined, 'process.env must not be mutated');
  } finally {
    if (savedPiBashCommand !== undefined) process.env.PI_BASH_COMMAND = savedPiBashCommand;
    else delete process.env.PI_BASH_COMMAND;
  }
});

test('spawn（Windows）：readIdentity 返回 null 时 onSpawn 收到 identity === null', async () => {
  const child = fakeChild(5155);
  const seen: Array<{ pid: number; identity: string | null }> = [];
  const hooks: LocalProcessHooks = {
    platform: 'win32',
    shellProbe: {
      platform: 'win32',
      env: { ProgramFiles: 'C:\\Program Files' },
      exists: (candidate) => candidate === 'C:\\Program Files\\Git\\bin\\bash.exe',
      exec: NO_HIT_EXEC,
    },
    spawnProcess: (() => child) as unknown as NonNullable<LocalProcessHooks['spawnProcess']>,
    readIdentity: () => null,
    isAlive: () => false,
    signalTree: () => {},
  };
  const result = executeLocalBackgroundCommand(
    {
      command: 'echo win32-null-identity',
      cwd: 'C:\\work',
      inheritEnv: false,
      env: {},
      timeoutMs: 60_000,
      signal: new AbortController().signal,
      onSpawn: (pid, identity) => {
        seen.push({ pid, identity });
      },
    },
    hooks,
  );
  assert.deepEqual(seen, [{ pid: 5155, identity: null }]);
  child.emit('close', 0, null);
  const settled = await result;
  assert.equal(settled.ok, true);
  assert.deepEqual(seen, [{ pid: 5155, identity: null }]);
});

test('win32 解析：注册表 PATH 命中（reg query → git var → bin\\bash.exe）', () => {
  const gitExe = 'D:\\Portable\\Git\\cmd\\git.exe';
  const expected = 'D:\\Portable\\Git\\bin\\bash.exe';
  const resolution = resolveLocalBackgroundShell({
    platform: 'win32',
    env: { SystemRoot: 'C:\\WINDOWS' },
    exists: (candidate) => candidate === gitExe || candidate === expected,
    exec: (file, args) => {
      if (file === gitExe && args.join(' ') === 'var GIT_SHELL_PATH') {
        return { stdout: 'D:\\Portable\\Git\\usr\\bin\\sh.exe\r\n', status: 0 };
      }
      return { stdout: '', status: 1 };
    },
    readRegistryPath: () => ['D:\\Portable\\Git\\cmd'],
  });
  assert.equal(resolution.path, expected);
  assert.equal(resolution.transport, 'env');
});

test('win32 解析：Scoop 安装目录命中（%USERPROFILE%\\scoop\\apps\\git\\current）', () => {
  const gitExe = 'C:\\Users\\dev\\scoop\\apps\\git\\current\\cmd\\git.exe';
  const expected = 'C:\\Users\\dev\\scoop\\apps\\git\\current\\bin\\bash.exe';
  const resolution = resolveLocalBackgroundShell({
    platform: 'win32',
    env: { USERPROFILE: 'C:\\Users\\dev' },
    exists: (candidate) => candidate === gitExe || candidate === expected,
    exec: (file, args) => {
      if (file === gitExe && args.join(' ') === 'var GIT_SHELL_PATH') {
        return { stdout: 'C:\\Users\\dev\\scoop\\apps\\git\\current\\usr\\bin\\sh.exe\r\n', status: 0 };
      }
      return { stdout: '', status: 1 };
    },
    readRegistryPath: () => [],
  });
  assert.equal(resolution.path, expected);
});

test('win32 解析：git var 的位置没有 bin\\bash.exe（MinGit）时继续到 where bash.exe', () => {
  const gitExe = 'C:\\MinGit\\cmd\\git.exe';
  const fallback = 'C:\\Tools\\bash\\bash.exe';
  const resolution = resolveLocalBackgroundShell({
    platform: 'win32',
    env: {},
    exists: (candidate) => candidate === gitExe || candidate === fallback,
    exec: (file, args) => {
      if (file === 'where' && args[0] === 'git.exe') return { stdout: `${gitExe}\r\n`, status: 0 };
      if (file === gitExe && args.join(' ') === 'var GIT_SHELL_PATH') {
        return { stdout: 'C:\\MinGit\\usr\\bin\\sh.exe\r\n', status: 0 };
      }
      if (file === 'where' && args[0] === 'bash.exe') return { stdout: `${fallback}\r\n`, status: 0 };
      return { stdout: '', status: 1 };
    },
    readRegistryPath: () => [],
  });
  assert.equal(resolution.path, fallback);
  assert.equal(resolution.transport, 'env');
});

test('启动对账：running 超过单页上限时分页扫尽，不漏杀孤儿也不漏标 interrupted', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-bg-reconcile-pages-'));
  const db = new BotDb(path.join(dir, 'bot.db'));
  createEmptyLedger(db.db);
  try {
    const now = Date.now();
    const total = 1237;
    for (let i = 0; i < total; i += 1) {
      const id = 'bg_page_' + String(i).padStart(5, '0');
      db.insertBackgroundJob({
        id,
        botId: 'bot-pages',
        conversationId: '800002',
        label: id,
        command: 'sleep 60',
        envId: 'local',
        cwd: dir,
        daemon: true,
        notifyOnExit: false,
        timeoutSec: 3600,
        pid: 100000 + i,
        pidIdentity: 'identity-' + i,
        logPath: path.join(dir, id + '.log'),
        // 故意让多行共享 created_at，验证同时间戳下按 id 的游标不会漏行或重复
        createdAt: now - Math.floor(i / 7),
        startedAt: now,
      });
    }
    const activeId = 'bg_page_00003';
    const killed: number[] = [];
    const interrupted = await reconcileStaleBackgroundJobs({
      db,
      activeIds: new Set([activeId]),
      now,
      batchSize: 50,
      isProcessAlive: () => true,
      readProcessIdentity: (pid) => 'identity-' + (pid - 100000),
      killOrphanProcessTree: async (pid) => {
        killed.push(pid);
      },
    });
    assert.equal(killed.length, total - 1, '除本进程活跃任务外，每个孤儿进程树都应被清理');
    assert.equal(new Set(killed).size, killed.length, '不得重复清理');
    assert.equal(killed.includes(100000 + 3), false, '活跃任务不清理');
    assert.equal(interrupted.length, total - 1);
    assert.equal(db.getBackgroundJob(activeId)?.status, 'running');
    const remaining = db.listBackgroundJobs({ status: 'running', limit: 500 });
    assert.deepEqual(remaining.map((row) => row.id), [activeId]);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
