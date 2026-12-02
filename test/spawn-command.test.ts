/**
 * win32 命令解析（`resolveSpawnCommand`）。
 *
 * 复现的是线上那次升级失败：`步骤 typecheck 质量门禁检查失败: npm run typecheck 未通过 / spawn npm ENOENT`。
 * Windows 上 `npm` 是 `npm.cmd`，CreateProcess 不认它；而 Node 从 CVE-2024-27980 起又拒绝直接起 `.cmd`（EINVAL）。
 * 所以「解析成 .cmd + 交给 cmd.exe」这件事只在一个地方做，这里按平台表逐条钉住，不依赖真机。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';

import { resolveSpawnCommand } from '../src/cli/spawn-command.js';

const win = path.win32;

/** 一个只有给定文件的「磁盘」：`exists` 变成集合查询，测试不碰真实文件系统。 */
function disk(...files: string[]): (file: string) => boolean {
  const set = new Set(files);
  return (file) => set.has(file);
}

const NODE_DIR = 'C:/Program Files/nodejs';
const NPM_CMD = win.join(NODE_DIR, 'npm.cmd');
const NODE_EXE = win.join(NODE_DIR, 'node.exe');
const NODE_CMD = win.join(NODE_DIR, 'node.cmd');
const COMSPEC = 'C:/Windows/System32/cmd.exe';

/**
 * cmd.exe 的命令行：整行再包一层引号，路径自己含空格时再加一层（`/s` 会剥掉最外层那一对）。
 * 实测：`""D:	mpprobedir with spaceechoer.cmd" run build:web"` 能被 cmd 正确拆成命令 + 参数。
 */
function cmdLine(...parts: string[]): string {
  return `"${parts.map((part) => (part.includes(' ') ? `"${part}"` : part)).join(' ')}"`;
}
const PATH_ENV = {
  PATH: `${NODE_DIR};C:/Windows/System32`,
  PATHEXT: '.COM;.EXE;.BAT;.CMD',
  ComSpec: COMSPEC,
};

test('resolveSpawnCommand: POSIX 原样返回，一个字节都不改', () => {
  const target = resolveSpawnCommand('npm', ['run', 'typecheck'], {
    platform: 'linux',
    env: { PATH: '/usr/local/bin:/usr/bin' },
    // 这条路根本不该查盘：给了个「一调用就失败」的探针，被调用就说明 win32 分支漏出来了。
    exists: () => assert.fail('POSIX 分支不该探测文件'),
  });

  assert.equal(target.command, 'npm');
  assert.deepEqual(target.args, ['run', 'typecheck']);
  assert.equal(target.verbatim, undefined);
  assert.equal(target.display, 'npm run typecheck');
});

test('resolveSpawnCommand: win32 把 npm 解析成 npm.cmd，并交给 cmd.exe（/d /s /c + 逐字参数）', () => {
  const target = resolveSpawnCommand('npm', ['run', 'typecheck'], {
    platform: 'win32',
    env: PATH_ENV,
    exists: disk(NPM_CMD),
  });

  assert.equal(target.command, COMSPEC, 'ComSpec 从 env 里取，和终端里跑 npm 走的是同一个');
  assert.deepEqual(target.args, ['/d', '/s', '/c', cmdLine(NPM_CMD, 'run', 'typecheck')]);
  assert.equal(target.verbatim, true, 'args 已经是命令行，Node 不能再引一遍');
  assert.equal(target.display, '"' + NPM_CMD + '" run typecheck', '日志里看到的就是真正跑的那行命令');
});

test('resolveSpawnCommand: win32 的 node 优先命中 node.exe，直接 spawn，不经过 shell', () => {
  const target = resolveSpawnCommand('node', ['--version'], {
    platform: 'win32',
    env: PATH_ENV,
    // 同一个目录里既有 node.exe 也有 node.cmd：PATHEXT 顺序（.EXE 在 .CMD 前）说了算，选 .exe。
    exists: disk(NODE_EXE, NODE_CMD),
  });

  assert.equal(target.command, NODE_EXE);
  assert.deepEqual(target.args, ['--version']);
  assert.equal(target.verbatim, undefined);
});

test('resolveSpawnCommand: win32 按 PATHEXT 的声明顺序解析（.CMD 写在 .EXE 前面就选 .cmd）', () => {
  const target = resolveSpawnCommand('node', ['-e', '1'], {
    platform: 'win32',
    env: { ...PATH_ENV, PATHEXT: '.CMD;.EXE' },
    exists: disk(NODE_EXE, NODE_CMD),
  });

  assert.equal(target.command, COMSPEC);
  assert.deepEqual(target.args, ['/d', '/s', '/c', cmdLine(NODE_CMD, '-e', '1')]);
});

test('resolveSpawnCommand: win32 调用点直接写 npm.cmd 时不再查 PATH', () => {
  const target = resolveSpawnCommand('npm.cmd', ['ci'], {
    platform: 'win32',
    env: PATH_ENV,
    exists: () => assert.fail('显式给了 .cmd，不需要再查盘'),
  });

  assert.equal(target.command, COMSPEC);
  assert.deepEqual(target.args, ['/d', '/s', '/c', '"npm.cmd ci"']);
  assert.equal(target.verbatim, true);
});

test('resolveSpawnCommand: win32 查不到就原样交给 spawn，让错误还是那句 spawn npm ENOENT', () => {
  const target = resolveSpawnCommand('npm', ['ci'], {
    platform: 'win32',
    env: PATH_ENV,
    exists: () => false,
  });

  assert.equal(target.command, 'npm');
  assert.deepEqual(target.args, ['ci']);
  assert.equal(target.verbatim, undefined, '不认识的命令不该被塞进 cmd.exe，否则 ENOENT 会变成 cmd 的一句 9009');
});

test('resolveSpawnCommand: win32 无扩展名的绝对路径按 PATHEXT 补全', () => {
  const target = resolveSpawnCommand('C:/tools/runner', ['--go'], {
    platform: 'win32',
    env: PATH_ENV,
    exists: disk('C:/tools/runner.exe'),
  });

  assert.equal(target.command, 'C:/tools/runner.exe');
  assert.deepEqual(target.args, ['--go'], '命中 .exe，直接起，不走 shell');
});

test('resolveSpawnCommand: cmd 命令行只给需要的参数加引号', () => {
  const target = resolveSpawnCommand('npm.cmd', ['run', 'build:web', '--', 'C:/a b/c', 'plain', 'a&b'], {
    platform: 'win32',
    env: PATH_ENV,
    exists: () => true,
  });

  assert.deepEqual(target.args, ['/d', '/s', '/c', '"npm.cmd run build:web -- "C:/a b/c" plain "a&b""']);
});

test('resolveSpawnCommand: env 里没有 ComSpec 时退回 cmd.exe', () => {
  const target = resolveSpawnCommand('npm.cmd', ['ci'], {
    platform: 'win32',
    env: { PATH: NODE_DIR },
    exists: () => false,
  });

  assert.equal(target.command, 'cmd.exe');
});
