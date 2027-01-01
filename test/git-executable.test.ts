/**
 * 「进程找不到 git」的两个可感知面：
 *
 *   1. 解析：Windows 上服务进程的 PATH 是启动快照，Git 装了但不在快照里时（装完没重启 / 登录时拉起的服务），
 *      `spawnSync('git')` 只会得到 `spawnSync git ENOENT`。`resolveGitExecutable()` 依次试 PATH、注册表 PATH、
 *      默认安装目录，POSIX 保持原样。
 *   2. 文案：真找不到时，「检查更新」不能把 Node 的 `spawnSync git ENOENT` 原样摊给用户。
 */
import assert from 'node:assert/strict';
import child_process from 'node:child_process';
import test from 'node:test';

import {
  decodeConsoleOutput,
  readWindowsPathFromRegistry,
  registryPathValue,
  resetGitExecutableCache,
  resolveGitExecutable,
} from '../src/ops/git-executable.js';
import { describeFetchFailure } from '../src/ops/update-git/index.js';

const winEnv = (pathValue: string): NodeJS.ProcessEnv => ({
  PATH: pathValue,
  PATHEXT: '.COM;.EXE;.BAT;.CMD',
  ProgramFiles: 'C:\\Program Files',
  'ProgramFiles(x86)': 'C:\\Program Files (x86)',
  LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local',
  USERPROFILE: 'C:\\Users\\me',
  ProgramData: 'C:\\ProgramData',
  SystemRoot: 'C:\\WINDOWS',
});

function fileSet(files: string[]): (file: string) => boolean {
  const normalized = new Set(files.map((file) => file.toLowerCase()));
  return (file) => normalized.has(file.toLowerCase());
}

test('POSIX 一律返回 `git`，不改变原有行为', () => {
  resetGitExecutableCache();
  assert.equal(resolveGitExecutable({ platform: 'linux', env: {} }), 'git');
  assert.equal(resolveGitExecutable({ platform: 'darwin', env: {} }), 'git');
});

test('PI_BOT_GIT 优先于任何探测', () => {
  resetGitExecutableCache();
  const env = { ...winEnv(''), PI_BOT_GIT: 'D:\\tools\\git.exe' };
  assert.equal(resolveGitExecutable({ platform: 'win32', env }), 'D:\\tools\\git.exe');
});

test('win32：PATH 里有 git 时用绝对路径（复用 PATH + PATHEXT 规则）', () => {
  resetGitExecutableCache();
  const env = winEnv('C:\\Windows\\System32;C:\\tools\\Git\\cmd');
  const resolved = resolveGitExecutable({
    platform: 'win32',
    env,
    exists: fileSet(['C:\\tools\\Git\\cmd\\git.exe']),
    readRegistryPath: () => [],
  });
  assert.equal(resolved, 'C:\\tools\\Git\\cmd\\git.exe');
});

test('win32：PATH 快照里没有，但注册表 PATH 里有 → 不重启也能用', () => {
  resetGitExecutableCache();
  const resolved = resolveGitExecutable({
    platform: 'win32',
    env: winEnv('C:\\Windows\\System32'),
    exists: fileSet(['D:\\Programs\\Git\\cmd\\git.exe']),
    readRegistryPath: () => ['C:\\Windows\\System32', 'D:\\Programs\\Git\\cmd'],
  });
  assert.equal(resolved, 'D:\\Programs\\Git\\cmd\\git.exe');
});

test('win32：PATH 与注册表都没有，退回默认安装目录', () => {
  resetGitExecutableCache();
  const resolved = resolveGitExecutable({
    platform: 'win32',
    env: winEnv('C:\\Windows\\System32'),
    exists: fileSet(['C:\\Users\\me\\AppData\\Local\\Programs\\Git\\cmd\\git.exe']),
    readRegistryPath: () => [],
  });
  assert.equal(resolved, 'C:\\Users\\me\\AppData\\Local\\Programs\\Git\\cmd\\git.exe');
});

test('win32：哪里都没有就返回 `git`，让 spawn 照旧报 ENOENT', () => {
  resetGitExecutableCache();
  const resolved = resolveGitExecutable({
    platform: 'win32',
    env: winEnv('C:\\Windows\\System32'),
    exists: () => false,
    readRegistryPath: () => [],
  });
  assert.equal(resolved, 'git');
});

test('注册表 PATH 解析：类型标记后整段拼接（值会折行），并展开 %VAR%', () => {
  const stdout = [
    '',
    'HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment',
    '    Path    REG_EXPAND_SZ    %SystemRoot%\\system32;D:\\Programs\\Git\\cmd;',
    'C:\\tools',
    '',
  ].join('\r\n');
  const value = registryPathValue(stdout);
  assert.equal(value, '%SystemRoot%\\system32;D:\\Programs\\Git\\cmd;C:\\tools');
  const directories = value!.replace(/%([^%]+)%/g, (whole, name: string) =>
    name === 'SystemRoot' ? 'C:\\WINDOWS' : whole,
  );
  assert.equal(directories, 'C:\\WINDOWS\\system32;D:\\Programs\\Git\\cmd;C:\\tools');
});

const HKLM_KEY = 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment';
const HKCU_KEY = 'HKCU\\Environment';

/** 模拟 `reg query`：按键名返回各自的 Path 值，并记下查过哪些键。 */
function fakeRegQuery(values: Record<string, string | undefined>): {
  seen: string[];
  restore: () => void;
} {
  const original = (child_process as any).spawnSync;
  const seen: string[] = [];
  (child_process as any).spawnSync = (_cmd: string, args: string[]) => {
    const key = args[1];
    seen.push(key);
    const value = values[key];
    if (value === undefined) return { status: 1, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
    const stdout = `\r\n${key}\r\n    Path    REG_EXPAND_SZ    ${value}\r\n\r\n`;
    return { status: 0, stdout: Buffer.from(stdout, 'utf8'), stderr: Buffer.alloc(0) };
  };
  return { seen, restore: () => ((child_process as any).spawnSync = original) };
}

test('注册表：机器级 PATH 非空（但没有 git）时仍要读用户级 PATH，两段合并去重（#661）', () => {
  const reg = fakeRegQuery({
    [HKLM_KEY]: '%SystemRoot%\\system32;C:\\tools',
    [HKCU_KEY]: 'C:\\tools;D:\\Programs\\Git\\cmd',
  });
  try {
    assert.deepEqual(readWindowsPathFromRegistry({ SystemRoot: 'C:\\WINDOWS' }), [
      'C:\\WINDOWS\\system32',
      'C:\\tools',
      'D:\\Programs\\Git\\cmd',
    ]);
    assert.deepEqual(reg.seen, [HKLM_KEY, HKCU_KEY], '两个键都要查，不能在机器级有内容时提前收工');
  } finally {
    reg.restore();
  }
});

test('win32：HKLM 非空但无 git，git 仅在 HKCU → 仍能替代到绝对路径（#661 回归）', () => {
  resetGitExecutableCache();
  const reg = fakeRegQuery({
    [HKLM_KEY]: '%SystemRoot%\\system32;C:\\Windows',
    [HKCU_KEY]: 'D:\\Programs\\Git\\cmd',
  });
  try {
    const resolved = resolveGitExecutable({
      platform: 'win32',
      env: winEnv('C:\\Windows\\System32'),
      exists: fileSet(['D:\\Programs\\Git\\cmd\\git.exe']),
    });
    assert.equal(resolved, 'D:\\Programs\\Git\\cmd\\git.exe');
  } finally {
    reg.restore();
    resetGitExecutableCache();
  }
});

test('注册表读取失败时静默返回空列表（兜底路径不能把检查更新弄挂）', () => {
  assert.deepEqual(
    readWindowsPathFromRegistry({ SystemRoot: 'C:\\definitely-missing-root' }),
    [],
  );
});

test('spawnSync git ENOENT 被翻成人话，且归类为 git-missing', () => {
  const failure = describeFetchFailure('spawnSync git ENOENT', 'origin', 'tags');
  assert.equal(failure.reason, 'git-missing');
  assert.match(failure.message, /找不到 git 命令/);
  assert.match(failure.message, /PI_BOT_GIT/);
  assert.doesNotMatch(failure.message, /spawnSync/);
});

test('spawn git ENOENT（异步检查更新）同样被翻成人话，且归类为 git-missing', () => {
  const failure = describeFetchFailure('spawn git ENOENT', 'origin', 'tags');
  assert.equal(failure.reason, 'git-missing');
  assert.match(failure.message, /找不到 git 命令/);
  assert.match(failure.message, /PI_BOT_GIT/);
  assert.doesNotMatch(failure.message, /ENOENT/);
});

test('decodeConsoleOutput：纯 ASCII 输出原样返回（英文系统的 437 / 1252 不受影响）', () => {
  const ascii = Buffer.from('    Path    REG_SZ    C:\\tools\\Git\\cmd\r\n', 'utf8');
  assert.equal(decodeConsoleOutput(ascii), ascii.toString('utf8'));
});

test('decodeConsoleOutput：非 UTF-8 字节按 GBK 重解（中文 Windows 的控制台代码页）', () => {
  const gbk = Buffer.from([0xd6, 0xd0, 0xce, 0xc4]); // 「中文」的 GBK 编码
  assert.ok(gbk.toString('utf8').includes('\uFFFD'), '前提：按 utf8 硬读会变成替换字符');
  assert.equal(decodeConsoleOutput(gbk), '中文');
});

test('decodeConsoleOutput：环境不支持 GBK（small-icu）时退回 UTF-8，不抛错', () => {
  const globals = globalThis as unknown as Record<string, unknown>;
  const original = globals.TextDecoder;
  globals.TextDecoder = class {
    constructor() {
      throw new Error('small-icu');
    }
  };
  try {
    const gbk = Buffer.from([0xd6, 0xd0, 0xce, 0xc4]);
    assert.equal(decodeConsoleOutput(gbk), gbk.toString('utf8'));
  } finally {
    globals.TextDecoder = original;
  }
});

test('注册表读取端到端：reg.exe 的 GBK 输出还原成中文目录，且不按 utf8 硬读', () => {
  const originalSpawnSync = (child_process as any).spawnSync;
  const stdout = Buffer.concat([
    Buffer.from('\r\nHKEY_CURRENT_USER\\Environment\r\n    Path    REG_EXPAND_SZ    C:\\Users\\', 'utf8'),
    Buffer.from([0xd5, 0xc5, 0xc8, 0xfd]), // 「张三」的 GBK 编码
    Buffer.from('\\AppData\\Local\\Programs\\Git\\cmd\r\n\r\n', 'utf8'),
  ]);
  let seenEncoding: unknown = 'unset';
  (child_process as any).spawnSync = (_cmd: string, _args: string[], options: any) => {
    seenEncoding = options?.encoding;
    return { status: 0, stdout, stderr: Buffer.alloc(0) };
  };
  try {
    assert.deepEqual(readWindowsPathFromRegistry({ SystemRoot: 'C:\\WINDOWS' }), [
      'C:\\Users\\张三\\AppData\\Local\\Programs\\Git\\cmd',
    ]);
    assert.equal(seenEncoding, undefined, 'reg.exe 输出必须是 Buffer，交给 decodeConsoleOutput 判代码页');
  } finally {
    (child_process as any).spawnSync = originalSpawnSync;
  }
});
