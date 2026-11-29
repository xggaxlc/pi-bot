import './helpers/hermetic-models.js';
import assert from 'node:assert/strict';
import child_process from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

import { FakeChildProcess, waitFor } from './helpers/desktop-harness.js';

const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-desktop-test-'));
process.env.PI_BOT_DATA = tempDataDir;
process.env.PI_BOT_NO_SERVE = '1';
delete process.env.PI_BOT_PASSWORD;

const {
  DesktopService,
  defaultDetectPrimaryXorgDisplay,
} = await import('../src/runtime/desktop/service.js');
const desktopEnvMod = await import('../src/runtime/desktop/env.js');
const { encodeVncPasswordFile } = await import('../src/runtime/desktop/rfb.js');

after(async () => {
  delete process.env.PI_BOT_PASSWORD;
  fs.rmSync(tempDataDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// 1. DesktopService (Linux & macOS & unsupported via injected test doubles)
// ---------------------------------------------------------------------------

test('DesktopService (simulated Linux): 未安装 -> runSetup -> 已安装 -> start -> stop -> restart 完整闭环', async () => {
  const svcDataDir = fs.mkdtempSync(path.join(tempDataDir, 'svc-linux-'));
  const installedBins = new Set<string>();
  let portUp = false;
  let nextPid = 41000;
  const spawned: Array<{ command: string; args: string[]; env?: NodeJS.ProcessEnv; child: FakeChildProcess }> = [];
  const killed: Array<{ pid: number; signal?: NodeJS.Signals | number }> = [];

  const svc = new DesktopService({
    platform: 'linux',
    dataDir: svcDataDir,
    host: '127.0.0.1',
    port: 5999,
    display: ':99',
    resolution: '1280x800',
    readyTimeoutMs: 1000,
    readyPollIntervalMs: 10,
    stopTimeoutMs: 500,
    whichCommand: (cmd) => installedBins.has(cmd),
    checkPasswordlessSudo: () => true,
    probeTcpPort: async () => portUp,
    spawnProcess: (command, args, opts) => {
      const pid = ++nextPid;
      const child = new FakeChildProcess(pid);
      spawned.push({ command, args, env: opts?.env, child });
      if (command === 'Xvnc') {
        setTimeout(() => {
          portUp = true;
        }, 15);
      }
      return child;
    },
    killProcess: (pid, signal) => {
      killed.push({ pid, signal });
      if (signal === 'SIGTERM') {
        portUp = false;
      }
    },
    runSetupCommand: async (command, onLine) => {
      assert.match(command, /apt-get install -y tigervnc-standalone-server/);
      for (let i = 1; i <= 205; i++) {
        onLine(`setup log line ${i}`);
      }
      installedBins.add('Xvnc');
      installedBins.add('startxfce4');
      installedBins.add('dbus-launch');
      return { ok: true };
    },
  });

  // 1) 未安装状态
  const initial = await svc.status();
  assert.equal(initial.platform, 'linux');
  assert.equal(initial.mode, 'virtual-xvnc');
  assert.equal(initial.supported, true);
  assert.equal(initial.installed, false);
  assert.equal(initial.running, false);
  assert.equal(initial.managed, true);
  assert.equal(initial.passwordlessSudo, true);
  assert.equal(initial.installCommand, 'pi-bot desktop setup');
  assert.equal(initial.dependencies.length, 3);
  assert.equal(initial.dependencies.every((d) => !d.installed), true);

  const startBeforeInstall = await svc.start();
  assert.equal(startBeforeInstall.ok, false);
  assert.equal(spawned.length, 0);

  // 2) 异步安装并截断 200 行日志
  await svc.runSetup();
  const setupDone = await svc.waitForSetup();
  assert.equal(setupDone.state, 'succeeded');
  assert.equal(setupDone.logs.length, 200);
  assert.equal(setupDone.logs[0], 'setup log line 6');
  assert.equal(setupDone.logs[199], 'setup log line 205');

  const afterInstall = await svc.status();
  assert.equal(afterInstall.installed, true);
  assert.equal(afterInstall.running, false);

  // 3) 启动桌面：写入 xstartup (0755)、vnc.key/vnc.passwd (0600)、启动 Xvnc (VncAuth + -nolisten tcp) 与 xstartup、写 xvnc.pid
  const started = await svc.start();
  assert.equal(started.ok, true);
  assert.equal(started.status.running, true);
  assert.equal(started.status.pid, 41001);
  assert.equal(spawned.length, 2);
  assert.equal(spawned[0].command, 'Xvnc');
  assert.ok(spawned[0].args.includes(':99'));
  assert.ok(spawned[0].args.includes('-nolisten'));
  assert.ok(spawned[0].args.includes('tcp'));
  assert.ok(spawned[0].args.includes('VncAuth'));
  assert.ok(spawned[0].args.includes('-rfbauth'));
  assert.ok(spawned[0].args.includes(path.join(svcDataDir, 'desktop', 'vnc.passwd')));
  assert.ok(spawned[0].args.includes('1280x800'));
  assert.ok(spawned[0].args.includes('5999'));
  assert.equal(spawned[1].command, path.join(svcDataDir, 'desktop', 'xstartup'));
  assert.equal(spawned[1].env?.DISPLAY, ':99');

  const xstartupStat = fs.statSync(path.join(svcDataDir, 'desktop', 'xstartup'));
  assert.equal(xstartupStat.mode & 0o777, 0o755);
  const vncKeyStat = fs.statSync(path.join(svcDataDir, 'desktop', 'vnc.key'));
  assert.equal(vncKeyStat.mode & 0o777, 0o600);
  const vncPasswdStat = fs.statSync(path.join(svcDataDir, 'desktop', 'vnc.passwd'));
  assert.equal(vncPasswdStat.mode & 0o777, 0o600);
  assert.equal(vncPasswdStat.size, 8);
  assert.equal(svc.getRfbPassword()?.length, 8);
  assert.equal(fs.readFileSync(path.join(svcDataDir, 'desktop', 'xvnc.pid'), 'utf8').trim(), '41001');

  // 4) 停止桌面：只 SIGTERM 跟踪的 PID，清理 pid 文件
  const stopped = await svc.stop();
  assert.equal(stopped.ok, true);
  assert.equal(stopped.status.running, false);
  assert.equal(fs.existsSync(path.join(svcDataDir, 'desktop', 'xvnc.pid')), false);
  assert.deepEqual(
    killed.map((k) => [k.pid, k.signal]),
    [
      [41002, 'SIGTERM'],
      [41001, 'SIGTERM'],
    ],
  );

  // 4b) 跨进程残留 xvnc.pid 防护：若 pid 不是 Xvnc 进程（或为自身 pid），stop() 仅清理 pidfile 而不发 SIGTERM
  killed.length = 0;
  fs.writeFileSync(path.join(svcDataDir, 'desktop', 'xvnc.pid'), `${process.pid}\n`, 'utf8');
  await svc.stop();
  assert.equal(killed.length, 0);
  assert.equal(fs.existsSync(path.join(svcDataDir, 'desktop', 'xvnc.pid')), false);

  fs.writeFileSync(path.join(svcDataDir, 'desktop', 'xvnc.pid'), '54321\n', 'utf8');
  await svc.stop();
  assert.equal(killed.length, 0);
  assert.equal(fs.existsSync(path.join(svcDataDir, 'desktop', 'xvnc.pid')), false);

  // 5) 重启桌面：起新进程
  const restarted = await svc.restart();
  assert.equal(restarted.ok, true);
  assert.equal(restarted.status.running, true);
  assert.equal(restarted.status.pid, 41003);

  await svc.stop();
});

test('DesktopService: runSetup 失败时记录 failed 状态，且 simulated macOS / unsupported 不越权管理进程', async () => {
  const failSvc = new DesktopService({
    platform: 'linux',
    dataDir: path.join(tempDataDir, 'svc-fail'),
    whichCommand: () => false,
    checkPasswordlessSudo: () => true,
    probeTcpPort: async () => false,
    runSetupCommand: async (_cmd, onLine) => {
      onLine('E: Unable to locate package');
      return { ok: false, error: '安装命令退出码: 100' };
    },
  });

  await failSvc.runSetup();
  const failed = await failSvc.waitForSetup();
  assert.equal(failed.state, 'failed');
  assert.equal(failed.error, '安装命令退出码: 100');
  assert.deepEqual(failed.logs, ['E: Unable to locate package']);

  let macPortUp = false;
  let spawnCount = 0;
  let killCount = 0;
  const macSvc = new DesktopService({
    platform: 'darwin',
    dataDir: path.join(tempDataDir, 'svc-mac'),
    probeTcpPort: async () => macPortUp,
    spawnProcess: () => {
      spawnCount += 1;
      return new FakeChildProcess(99999);
    },
    killProcess: () => {
      killCount += 1;
    },
  });

  const macDown = await macSvc.status();
  assert.equal(macDown.platform, 'darwin');
  assert.equal(macDown.mode, 'darwin');
  assert.equal(macDown.supported, true);
  assert.equal(macDown.installed, true);
  assert.equal(macDown.managed, false);
  assert.equal(macDown.running, false);
  assert.equal(macDown.port, 5900);
  assert.match(macDown.message, /系统设置 → 通用 → 共享 → 屏幕共享/);
  assert.equal((await macSvc.start()).ok, false);

  macPortUp = true;
  const macUp = await macSvc.status();
  assert.equal(macUp.running, true);
  assert.equal((await macSvc.start()).ok, true);
  assert.equal((await macSvc.stop()).ok, true);
  assert.equal(spawnCount, 0);
  assert.equal(killCount, 0);

  const winSvc = new DesktopService({
    platform: 'win32',
    dataDir: path.join(tempDataDir, 'svc-win'),
  });
  const winStatus = await winSvc.status();
  assert.equal(winStatus.platform, 'unsupported');
  assert.equal(winStatus.mode, 'unsupported');
  assert.equal(winStatus.supported, false);
  assert.equal(winStatus.installed, false);
});

test('DesktopService (simulated Linux): 宿主机存在 GNOME Wayland 环境变量时彻底隔离 Xvnc/xstartup 环境与外部 VNC 模式', async () => {
  const svcDataDir = fs.mkdtempSync(path.join(tempDataDir, 'svc-wayland-iso-'));
  const spawned: Array<{ command: string; args: string[]; env?: NodeJS.ProcessEnv; child: FakeChildProcess }> = [];
  let portUp = false;
  let nextPid = 51000;

  const envKeys = [
    'WAYLAND_DISPLAY',
    'XDG_SESSION_TYPE',
    'XDG_RUNTIME_DIR',
    'DBUS_SESSION_BUS_ADDRESS',
    'GDK_BACKEND',
    'GNOME_DESKTOP_SESSION_ID',
    'PI_BOT_DESKTOP_EXTERNAL',
    'PI_BOT_DESKTOP_PORT',
    'PI_BOT_DESKTOP_PASSWORD',
  ] as const;
  const savedEnv = new Map<string, string | undefined>();
  for (const key of envKeys) {
    savedEnv.set(key, process.env[key]);
  }

  try {
    process.env.WAYLAND_DISPLAY = 'wayland-0';
    process.env.XDG_SESSION_TYPE = 'wayland';
    process.env.XDG_RUNTIME_DIR = '/run/user/1000';
    process.env.DBUS_SESSION_BUS_ADDRESS = 'unix:path=/run/user/1000/bus';
    process.env.GDK_BACKEND = 'wayland';
    process.env.GNOME_DESKTOP_SESSION_ID = 'this-is-deprecated';
    delete process.env.PI_BOT_DESKTOP_EXTERNAL;
    delete process.env.PI_BOT_DESKTOP_PORT;
    delete process.env.PI_BOT_DESKTOP_PASSWORD;

    const svc = new DesktopService({
      platform: 'linux',
      dataDir: svcDataDir,
      host: '127.0.0.1',
      port: 5999,
      display: ':99',
      readyTimeoutMs: 1000,
      readyPollIntervalMs: 10,
      stopTimeoutMs: 200,
      whichCommand: (cmd) => cmd === 'Xvnc' || cmd === 'startxfce4' || cmd === 'dbus-launch',
      checkPasswordlessSudo: () => false,
      probeTcpPort: async () => portUp,
      spawnProcess: (command, args, opts) => {
        const pid = ++nextPid;
        const child = new FakeChildProcess(pid);
        spawned.push({ command, args, env: opts?.env, child });
        if (command === 'Xvnc') {
          setTimeout(() => {
            portUp = true;
          }, 15);
        }
        return child;
      },
      killProcess: (_pid, signal) => {
        if (signal === 'SIGTERM') portUp = false;
      },
    });

    const started = await svc.start();
    assert.equal(started.ok, true);
    assert.equal(spawned.length, 2);

    const expectedRuntimeDir = path.join(svcDataDir, 'desktop', 'runtime');
    assert.equal(fs.existsSync(expectedRuntimeDir), true);

    const xstartupEnv = spawned[1].env;
    assert.ok(xstartupEnv, 'expected xstartup env to be passed');
    assert.equal(xstartupEnv.WAYLAND_DISPLAY, undefined);
    assert.equal(xstartupEnv.DBUS_SESSION_BUS_ADDRESS, undefined);
    assert.equal(xstartupEnv.GNOME_DESKTOP_SESSION_ID, undefined);
    assert.equal(xstartupEnv.DISPLAY, ':99');
    assert.equal(xstartupEnv.GDK_BACKEND, 'x11');
    assert.equal(xstartupEnv.XDG_SESSION_TYPE, 'x11');
    assert.equal(xstartupEnv.XDG_CURRENT_DESKTOP, 'XFCE');
    assert.equal(xstartupEnv.XDG_RUNTIME_DIR, expectedRuntimeDir);
    assert.notEqual(xstartupEnv.XDG_RUNTIME_DIR, '/run/user/1000');

    const xvncEnv = spawned[0].env;
    assert.ok(xvncEnv, 'expected Xvnc env to be passed');
    assert.equal(xvncEnv.WAYLAND_DISPLAY, undefined);
    assert.equal(xvncEnv.XDG_RUNTIME_DIR, expectedRuntimeDir);

    const xstartupScript = fs.readFileSync(path.join(svcDataDir, 'desktop', 'xstartup'), 'utf8');
    assert.match(xstartupScript, /^unset WAYLAND_DISPLAY$/m);
    assert.match(xstartupScript, /^unset DBUS_SESSION_BUS_ADDRESS$/m);
    assert.match(xstartupScript, /^export GDK_BACKEND=x11$/m);
    assert.match(xstartupScript, /^export XDG_SESSION_TYPE=x11$/m);
    assert.match(xstartupScript, /\bdbus-run-session\b/);

    await svc.stop();

    // 外部 VNC 模式 (PI_BOT_DESKTOP_EXTERNAL=1)：直连宿主机现有桌面端口（默认 5900），不启动 Xvnc 且不泄露托管 vnc.key
    process.env.PI_BOT_DESKTOP_EXTERNAL = '1';
    let probedPort: number | undefined;
    const extSvc = new DesktopService({
      platform: 'linux',
      dataDir: svcDataDir,
      host: '127.0.0.1',
      whichCommand: () => false,
      probeTcpPort: async (_h, p) => {
        probedPort = p;
        return false;
      },
    });
    const extDown = await extSvc.status();
    assert.equal(extDown.mode, 'external');
    assert.equal(extDown.managed, false);
    assert.equal(extDown.installed, true);
    assert.equal(extDown.running, false);
    assert.equal(extDown.port, 5900);
    assert.equal(probedPort, 5900);
    assert.equal(extSvc.getRfbPassword(), undefined);

    process.env.PI_BOT_DESKTOP_PORT = '5901';
    process.env.PI_BOT_DESKTOP_PASSWORD = 'host-vnc-pw';
    const extUpSvc = new DesktopService({
      platform: 'linux',
      dataDir: svcDataDir,
      probeTcpPort: async (_h, p) => {
        probedPort = p;
        return true;
      },
    });
    const extUp = await extUpSvc.status();
    assert.equal(extUp.mode, 'external');
    assert.equal(extUp.managed, false);
    assert.equal(extUp.running, true);
    assert.equal(extUp.port, 5901);
    assert.equal(probedPort, 5901);
    assert.equal(extUpSvc.getRfbPassword(), 'host-vnc');
  } finally {
    for (const [key, value] of savedEnv) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
});

test('DesktopService (simulated Linux): 检测到主桌面 Xorg 与 x11vnc 时直接共享原桌面，不启动 xstartup', async () => {
  const svcDataDir = fs.mkdtempSync(path.join(tempDataDir, 'svc-primary-x11vnc-'));
  let portUp = false;
  let nextPid = 61000;
  const spawned: Array<{ command: string; args: string[]; env?: NodeJS.ProcessEnv; child: FakeChildProcess }> = [];
  const killed: Array<{ pid: number; signal?: NodeJS.Signals | number }> = [];

  const svc = new DesktopService({
    platform: 'linux',
    dataDir: svcDataDir,
    host: '127.0.0.1',
    port: 5999,
    readyTimeoutMs: 1000,
    readyPollIntervalMs: 10,
    stopTimeoutMs: 300,
    detectPrimaryXorgDisplay: () => ({ display: ':0', authFile: '/run/user/1000/gdm/Xauthority' }),
    whichCommand: (cmd) => cmd === 'x11vnc',
    checkPasswordlessSudo: () => false,
    probeTcpPort: async () => portUp,
    spawnProcess: (command, args, opts) => {
      const pid = ++nextPid;
      const child = new FakeChildProcess(pid);
      spawned.push({ command, args, env: opts?.env, child });
      if (command === 'x11vnc') {
        setTimeout(() => {
          portUp = true;
        }, 15);
      }
      return child;
    },
    killProcess: (pid, signal) => {
      killed.push({ pid, signal });
      if (signal === 'SIGTERM') {
        portUp = false;
      }
    },
  });

  const initial = await svc.status();
  assert.equal(initial.platform, 'linux');
  assert.equal(initial.mode, 'primary-x11vnc');
  assert.equal(initial.supported, true);
  assert.equal(initial.installed, true);
  assert.equal(initial.managed, true);
  assert.equal(initial.running, false);
  assert.equal(initial.display, ':0');
  assert.match(initial.message, /已检测到本机主桌面 \(DISPLAY=:0\)/);

  const started = await svc.start();
  assert.equal(started.ok, true);
  assert.equal(started.status.running, true);
  assert.equal(started.status.display, ':0');
  assert.equal(started.status.pid, 61001);
  assert.match(started.status.message, /主桌面共享运行中/);
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].command, 'x11vnc');
  assert.deepEqual(spawned[0].args, [
    '-display',
    ':0',
    '-auth',
    '/run/user/1000/gdm/Xauthority',
    '-localhost',
    '-rfbauth',
    path.join(svcDataDir, 'desktop', 'vnc.passwd'),
    '-rfbport',
    '5999',
    '-forever',
    '-shared',
    '-noxdamage',
  ]);
  assert.equal(fs.existsSync(path.join(svcDataDir, 'desktop', 'xstartup')), false);
  assert.equal(fs.readFileSync(path.join(svcDataDir, 'desktop', 'xvnc.pid'), 'utf8').trim(), '61001');

  const stopped = await svc.stop();
  assert.equal(stopped.ok, true);
  assert.equal(stopped.status.running, false);
  assert.deepEqual(
    killed.map((k) => [k.pid, k.signal]),
    [[61001, 'SIGTERM']],
  );
  assert.equal(fs.existsSync(path.join(svcDataDir, 'desktop', 'xvnc.pid')), false);
});

// ---------------------------------------------------------------------------
// 5. Phase 1 & Phase 2 regression tests
// ---------------------------------------------------------------------------

test('DesktopService: start()/stop()/restart() 生命周期串行化防止竞态生成孤儿 xstartup', async () => {
  const svcDataDir = fs.mkdtempSync(path.join(tempDataDir, 'svc-race-'));
  let nextPid = 71000;
  let portUp = false;
  const spawned: Array<{ command: string; child: FakeChildProcess }> = [];
  const killed: Array<{ pid: number; signal?: NodeJS.Signals | number }> = [];

  const svc = new DesktopService({
    platform: 'linux',
    dataDir: svcDataDir,
    host: '127.0.0.1',
    port: 5999,
    readyTimeoutMs: 500,
    readyPollIntervalMs: 10,
    stopTimeoutMs: 100,
    whichCommand: (cmd) => cmd === 'Xvnc' || cmd === 'startxfce4' || cmd === 'dbus-launch',
    checkPasswordlessSudo: () => false,
    probeTcpPort: async () => portUp,
    spawnProcess: (command) => {
      const child = new FakeChildProcess(++nextPid);
      spawned.push({ command, child });
      return child;
    },
    killProcess: (pid, signal) => {
      killed.push({ pid, signal });
      if (signal === 'SIGTERM' || signal === 'SIGKILL') {
        portUp = false;
      }
    },
  });

  // 1) start() 在探测就绪前被并发 stop() 中断：绝不继续启动 xstartup
  const pStart = svc.start();
  await waitFor(() => spawned.some((s) => s.command === 'Xvnc'));
  portUp = true; // 模拟刚好此刻端口起来，但 stop() 已被调用
  const pStop = svc.stop();

  const [startRes, stopRes] = await Promise.all([pStart, pStop]);
  assert.equal(startRes.ok, false);
  assert.equal(stopRes.ok, true);
  assert.equal(stopRes.status.running, false);
  assert.equal(
    spawned.some((s) => s.command.endsWith('xstartup')),
    false,
    'stop() called during start() must never spawn xstartup',
  );
  assert.ok(killed.some((k) => k.pid === 71001 && k.signal === 'SIGTERM'));

  // 2) start() 进行中被并发 restart() 中断：前一次中止，随后 restart() 正常拉起新实例
  spawned.length = 0;
  killed.length = 0;
  portUp = false;

  const svc2 = new DesktopService({
    platform: 'linux',
    dataDir: svcDataDir,
    host: '127.0.0.1',
    port: 5999,
    readyTimeoutMs: 500,
    readyPollIntervalMs: 10,
    stopTimeoutMs: 100,
    whichCommand: (cmd) => cmd === 'Xvnc' || cmd === 'startxfce4' || cmd === 'dbus-launch',
    checkPasswordlessSudo: () => false,
    probeTcpPort: async () => portUp,
    spawnProcess: (command) => {
      const child = new FakeChildProcess(++nextPid);
      spawned.push({ command, child });
      if (command === 'Xvnc' && spawned.filter((s) => s.command === 'Xvnc').length >= 2) {
        setTimeout(() => {
          portUp = true;
        }, 15);
      }
      return child;
    },
    killProcess: (pid, signal) => {
      killed.push({ pid, signal });
      if (signal === 'SIGTERM') portUp = false;
    },
  });

  const pStart2 = svc2.start();
  await waitFor(() => spawned.some((s) => s.command === 'Xvnc'));
  const pRestart = svc2.restart();

  const [res2, restartRes] = await Promise.all([pStart2, pRestart]);
  assert.equal(res2.ok, false);
  assert.equal(restartRes.ok, true);
  assert.equal(restartRes.status.running, true);
  assert.equal(spawned.filter((s) => s.command.endsWith('xstartup')).length, 1);

  // 3) restart() 在 doStop() 阶段被并发 stop() 中断：绝不继续拉起新 Xvnc
  spawned.length = 0;
  killed.length = 0;
  let delayedStopResolve: (() => void) | null = null;
  const svc3 = new DesktopService({
    platform: 'linux',
    dataDir: svcDataDir,
    host: '127.0.0.1',
    port: 5999,
    readyTimeoutMs: 500,
    readyPollIntervalMs: 10,
    stopTimeoutMs: 300,
    whichCommand: (cmd) => cmd === 'Xvnc' || cmd === 'startxfce4' || cmd === 'dbus-launch',
    checkPasswordlessSudo: () => false,
    probeTcpPort: async () => portUp,
    spawnProcess: (command) => {
      const child = new FakeChildProcess(++nextPid);
      spawned.push({ command, child });
      if (command === 'Xvnc') {
        setTimeout(() => {
          portUp = true;
        }, 10);
      }
      return child;
    },
    killProcess: (pid, signal) => {
      killed.push({ pid, signal });
      if (signal === 'SIGTERM') {
        if (delayedStopResolve) {
          // 模拟进程收到 SIGTERM 后稍晚释放端口，给并发 stop() 留出打断窗口
          setTimeout(() => {
            portUp = false;
            delayedStopResolve?.();
            delayedStopResolve = null;
          }, 30);
        } else {
          portUp = false;
        }
      }
    },
  });

  portUp = false;
  assert.equal((await svc3.start()).ok, true);
  spawned.length = 0;
  killed.length = 0;

  const sigtermSent = new Promise<void>((resolve) => {
    delayedStopResolve = resolve;
  });
  const pRestart3 = svc3.restart();
  await waitFor(() => killed.some((k) => k.signal === 'SIGTERM'));
  const pStop3 = svc3.stop();
  await sigtermSent;

  const [restartRes3, stopRes3] = await Promise.all([pRestart3, pStop3]);
  assert.equal(restartRes3.ok, false);
  assert.equal(stopRes3.ok, true);
  assert.equal(stopRes3.status.running, false);
  assert.equal(spawned.length, 0, 'restart() interrupted during doStop() must not spawn new Xvnc/xstartup');

  await svc2.stop();
});

test('DesktopService: doStart 超时保留超时报错不被 SIGTERM 覆盖，且失败路径仅调用两次 status()', async () => {
  const svcDataDir = fs.mkdtempSync(path.join(tempDataDir, 'svc-timeout-'));
  let probeCalls = 0;

  const svc = new DesktopService({
    platform: 'linux',
    dataDir: svcDataDir,
    host: '127.0.0.1',
    port: 5999,
    readyTimeoutMs: 40,
    readyPollIntervalMs: 10,
    stopTimeoutMs: 50,
    whichCommand: (cmd) => cmd === 'Xvnc' || cmd === 'startxfce4' || cmd === 'dbus-launch',
    checkPasswordlessSudo: () => false,
    probeTcpPort: async () => {
      probeCalls += 1;
      return false;
    },
    spawnProcess: () => {
      const child = new FakeChildProcess(72001);
      // 模拟 kill('SIGTERM') 同步触发 exit(null, 'SIGTERM')
      child.kill = (sig) => {
        child.killedSignals.push(sig);
        child.emit('exit', null, typeof sig === 'string' ? sig : 'SIGTERM');
        return true;
      };
      return child;
    },
  });

  let statusCalls = 0;
  const origStatus = svc.status.bind(svc);
  svc.status = async () => {
    statusCalls += 1;
    return origStatus();
  };

  const failed = await svc.start();
  assert.equal(failed.ok, false);
  assert.match(failed.status.message, /Xvnc 启动超时（端口 5999 未就绪）/);
  assert.doesNotMatch(failed.status.message, /提前退出/);
  assert.equal(statusCalls, 2);
  assert.ok(probeCalls >= 2);
});

test('DesktopService: stop() 在 SIGTERM 超时后若端口仍由托管进程占用则发送 SIGKILL', async () => {
  const svcDataDir = fs.mkdtempSync(path.join(tempDataDir, 'svc-sigkill-'));
  // 启动真实子进程监听本地端口并忽略 SIGTERM
  const serverPortPromise = new Promise<{ child: child_process.ChildProcess; port: number }>((resolve, reject) => {
    const script = [
      "const net = require('node:net');",
      "process.on('SIGTERM', () => {});",
      'const s = net.createServer();',
      "s.listen(0, '127.0.0.1', () => { process.stdout.write(String(s.address().port) + '\\n'); });",
    ].join(' ');
    const child = child_process.spawn(process.execPath, ['-e', script], {
      detached: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    let out = '';
    child.stdout?.on('data', (chunk) => {
      out += chunk.toString('utf8');
      const m = /^(\d+)\r?\n/.exec(out);
      if (m) resolve({ child, port: Number(m[1]) });
    });
    child.once('error', reject);
  });

  const { child, port } = await serverPortPromise;
  let exitSignal: string | null = null;
  const exited = new Promise<void>((resolve) => {
    child.once('exit', (_code, sig) => {
      exitSignal = sig;
      resolve();
    });
  });

  const svc = new DesktopService({
    platform: 'linux',
    dataDir: svcDataDir,
    host: '127.0.0.1',
    port,
    readyTimeoutMs: 500,
    readyPollIntervalMs: 15,
    stopTimeoutMs: 60,
    whichCommand: (cmd) => cmd === 'Xvnc' || cmd === 'startxfce4' || cmd === 'dbus-launch',
    checkPasswordlessSudo: () => false,
    verifyManagedPid: (pid) => pid === child.pid,
    spawnProcess: () => child as unknown as FakeChildProcess,
  });

  try {
    // 写入托管 pid 文件并验证 stop() 走 SIGTERM -> SIGKILL 闭环（不传入 customKillProcess）
    fs.mkdirSync(path.join(svcDataDir, 'desktop'), { recursive: true });
    fs.writeFileSync(path.join(svcDataDir, 'desktop', 'xvnc.pid'), `${child.pid}\n`, 'utf8');

    const stopped = await svc.stop();
    await exited;
    assert.equal(stopped.ok, true);
    assert.equal(stopped.status.running, false);
    assert.equal(exitSignal, 'SIGKILL');
    assert.equal(fs.existsSync(path.join(svcDataDir, 'desktop', 'xvnc.pid')), false);
  } finally {
    try {
      if (child.exitCode === null && child.signalCode === null && child.pid) {
        process.kill(-child.pid, 'SIGKILL');
      }
    } catch {
      // ignore
    }
  }
});

test('DesktopService: xstartupChild 启动期异常退出时记录日志、清理 Xvnc 并返回失败', async () => {
  const svcDataDir = fs.mkdtempSync(path.join(tempDataDir, 'svc-xstartup-fail-'));
  let portUp = false;
  let nextPid = 73000;
  const warnings: string[] = [];
  const killed: Array<{ pid: number; signal?: NodeJS.Signals | number }> = [];

  const svc = new DesktopService({
    platform: 'linux',
    dataDir: svcDataDir,
    host: '127.0.0.1',
    port: 5999,
    readyTimeoutMs: 500,
    readyPollIntervalMs: 10,
    stopTimeoutMs: 100,
    whichCommand: (cmd) => cmd === 'Xvnc' || cmd === 'startxfce4' || cmd === 'dbus-launch',
    checkPasswordlessSudo: () => false,
    probeTcpPort: async () => portUp,
    spawnProcess: (command) => {
      const child = new FakeChildProcess(++nextPid);
      if (command === 'Xvnc') {
        setTimeout(() => {
          portUp = true;
        }, 10);
      } else if (command.endsWith('xstartup')) {
        setTimeout(() => {
          child.emit('exit', 1, null);
        }, 2);
      }
      return child;
    },
    killProcess: (pid, signal) => {
      killed.push({ pid, signal });
      if (signal === 'SIGTERM') portUp = false;
    },
    logger: {
      debug: () => {},
      info: () => {},
      warn: (msg) => warnings.push(msg),
      error: (msg) => warnings.push(msg),
    },
  });

  const res = await svc.start();
  assert.equal(res.ok, false);
  assert.match(res.status.message, /xstartup 提前退出 \(code=1/);
  assert.ok(warnings.some((w) => w.includes('xstartup 提前退出')));
  assert.ok(killed.some((k) => k.pid === 73001 && k.signal === 'SIGTERM'));
  assert.equal(fs.existsSync(path.join(svcDataDir, 'desktop', 'xvnc.pid')), false);
});

test('defaultDetectPrimaryXorgDisplay 与 status(): 检测 wayland-*、跳过死 X0 套接字及缺少 x11vnc 提示', async () => {
  // Unix socket sun_path 在 macOS 上限为 104 字节，使用短路径 /tmp/pbx-*
  const base = fs.mkdtempSync('/tmp/pbx-');
  const runUserDir = path.join(base, 'ru');
  const x11Dir = path.join(base, 'x11');
  const homeDir = path.join(base, 'hm');
  fs.mkdirSync(path.join(runUserDir, 'gdm'), { recursive: true });
  fs.mkdirSync(x11Dir, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });

  const xauthFile = path.join(runUserDir, 'gdm', 'Xauthority');
  fs.writeFileSync(xauthFile, 'mock-xauth-cookie', 'utf8');

  // 1) wayland-1 存在时返回 null；仅 wayland-0.lock 不应拦截
  fs.writeFileSync(path.join(runUserDir, 'wayland-0.lock'), '123', 'utf8');
  fs.writeFileSync(path.join(runUserDir, 'wayland-1'), '', 'utf8');

  // 建一个真实的 X1 Unix socket（X0 不监听）
  const liveX1Sock = path.join(x11Dir, 'X1');
  const x1Server = net.createServer();
  await new Promise<void>((resolve) => x1Server.listen(liveX1Sock, () => resolve()));

  try {
    const blockedByWayland = await defaultDetectPrimaryXorgDisplay('linux', {
      env: {},
      runUserDir,
      x11SocketDir: x11Dir,
      homedir: homeDir,
      ignoreTestEnv: true,
    });
    assert.equal(blockedByWayland, null);

    // 移除 wayland-1 后（仅保留 wayland-0.lock），应跳过不存在/不可连的 X0，命中真实可连的 :1
    fs.rmSync(path.join(runUserDir, 'wayland-1'));
    const staleX0Sock = path.join(x11Dir, 'X0');
    fs.writeFileSync(staleX0Sock, '', 'utf8');

    const detected = await defaultDetectPrimaryXorgDisplay('linux', {
      env: {},
      runUserDir,
      x11SocketDir: x11Dir,
      homedir: homeDir,
      ignoreTestEnv: true,
      probeUnixSocket: async (sockPath) => {
        if (sockPath === staleX0Sock) return false;
        const { defaultProbeUnixSocket } = desktopEnvMod;
        return defaultProbeUnixSocket(sockPath);
      },
    });
    assert.deepEqual(detected, { display: ':1', authFile: xauthFile });

    // 2) status(): 检测到主桌面但缺少 x11vnc 时，应明确暴露 x11vnc 依赖与提示
    const svcNoX11vnc = new DesktopService({
      platform: 'linux',
      dataDir: path.join(tempDataDir, 'svc-no-x11vnc'),
      detectPrimaryXorgDisplay: () => ({ display: ':0', authFile: xauthFile }),
      whichCommand: (cmd) => cmd === 'Xvnc' || cmd === 'startxfce4' || cmd === 'dbus-launch',
      checkPasswordlessSudo: () => false,
      probeTcpPort: async () => false,
    });

    const st = await svcNoX11vnc.status();
    assert.equal(st.mode, 'virtual-xvnc');
    assert.equal(st.installed, true);
    assert.ok(st.dependencies.some((d) => d.command === 'x11vnc' && !d.installed));
    assert.match(st.message, /DISPLAY=:0/);
    assert.match(st.message, /x11vnc/);
    assert.match(st.message, /pi-bot desktop primary/);
  } finally {
    await new Promise<void>((resolve) => x1Server.close(() => resolve()));
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('DesktopService: PI_BOT_DESKTOP_PASSWORD 规范化与 ensureManagedVncAuth / getRfbPassword 一致性', async () => {
  const svcDataDir = fs.mkdtempSync(path.join(tempDataDir, 'svc-pw-norm-'));
  const savedPw = process.env.PI_BOT_DESKTOP_PASSWORD;
  let portUp = false;
  const warnings: string[] = [];

  try {
    // 1) 前后空格 + 超长 (>8) 一致裁剪并截断为 8 位
    process.env.PI_BOT_DESKTOP_PASSWORD = '  my-long-secret-pw  ';
    const svc = new DesktopService({
      platform: 'linux',
      dataDir: svcDataDir,
      port: 5999,
      readyTimeoutMs: 300,
      readyPollIntervalMs: 10,
      stopTimeoutMs: 50,
      whichCommand: (cmd) => cmd === 'Xvnc' || cmd === 'startxfce4' || cmd === 'dbus-launch',
      checkPasswordlessSudo: () => false,
      probeTcpPort: async () => portUp,
      spawnProcess: (cmd) => {
        if (cmd === 'Xvnc') setTimeout(() => { portUp = true; }, 10);
        return new FakeChildProcess(74001);
      },
      killProcess: (_pid, sig) => {
        if (sig === 'SIGTERM') portUp = false;
      },
      logger: {
        debug: () => {},
        info: () => {},
        warn: (msg) => warnings.push(msg),
        error: () => {},
      },
    });

    assert.equal(svc.getRfbPassword(), 'my-long-');
    const started = await svc.start();
    assert.equal(started.ok, true);
    const writtenPasswd = fs.readFileSync(path.join(svcDataDir, 'desktop', 'vnc.passwd'));
    assert.deepEqual(writtenPasswd, encodeVncPasswordFile('my-long-'));
    assert.ok(warnings.some((w) => w.includes('超过 8 位')));
    await svc.stop();

    // 2) 非 ASCII 密码回退到托管 vnc.key
    process.env.PI_BOT_DESKTOP_PASSWORD = '密码不能用';
    const svc2 = new DesktopService({
      platform: 'linux',
      dataDir: path.join(tempDataDir, 'svc-pw-nonascii'),
      port: 5999,
      readyTimeoutMs: 300,
      readyPollIntervalMs: 10,
      stopTimeoutMs: 50,
      whichCommand: (cmd) => cmd === 'Xvnc' || cmd === 'startxfce4' || cmd === 'dbus-launch',
      checkPasswordlessSudo: () => false,
      probeTcpPort: async () => portUp,
      spawnProcess: (cmd) => {
        if (cmd === 'Xvnc') setTimeout(() => { portUp = true; }, 10);
        return new FakeChildProcess(74002);
      },
      killProcess: (_pid, sig) => {
        if (sig === 'SIGTERM') portUp = false;
      },
      logger: {
        debug: () => {},
        info: () => {},
        warn: (msg) => warnings.push(msg),
        error: () => {},
      },
    });
    assert.equal(svc2.getRfbPassword(), undefined);
    const started2 = await svc2.start();
    assert.equal(started2.ok, true);
    const fallbackPw = svc2.getRfbPassword();
    assert.ok(fallbackPw && fallbackPw.length === 8);
    await svc2.stop();
  } finally {
    if (savedPw === undefined) {
      delete process.env.PI_BOT_DESKTOP_PASSWORD;
    } else {
      process.env.PI_BOT_DESKTOP_PASSWORD = savedPw;
    }
  }
});
