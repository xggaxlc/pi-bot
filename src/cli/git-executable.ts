import child_process from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { findExecutableOnPath } from './spawn-command.js';

/**
 * Windows 上「进程找不到 git」的兜底解析。
 *
 * 起因：服务进程启动后，PATH 是**启动那一刻**的快照。Git 装在系统级但安装/改路径发生在服务启动之后
 * （或服务由登录时的计划任务拉起），进程里就没有 git.exe 所在目录——`spawnSync('git')` 只回一句
 * `spawnSync git ENOENT`，「检查更新」直接显示这串 Node 内部错误，用户不知道是要装 Git 还是重启服务。
 *
 * 解析顺序（只在 win32 生效，POSIX 一律返回 `git`，行为与以前完全一致）：
 *   1. `PI_BOT_GIT`：显式指定 git.exe，排障/特殊安装用；
 *   2. 当前进程 PATH + PATHEXT（与 cmd.exe 的解析规则一致，复用 `findExecutableOnPath`）；
 *   3. 注册表里的 PATH（HKLM 机器级 + HKCU 用户级）：**恢复「启动后改过 PATH」这一最常见的情况**；
 *   4. Git for Windows / Scoop / Chocolatey 的默认安装目录。
 *
 * 都没找到就返回 `git`，让 spawn 照旧报 `spawnSync git ENOENT`——由
 * `describeFetchFailure()` 翻成人话，调用方不做平台分支。
 */

/** 显式覆盖：值可以是绝对路径，也可以是命令名。 */
export const GIT_ENV_OVERRIDE = 'PI_BOT_GIT';

export interface ResolveGitOptions {
  /** 默认 `process.platform`；测试注入，让 win32 规则能在任何机器上跑。 */
  platform?: NodeJS.Platform;
  /** 默认 `process.env`。 */
  env?: NodeJS.ProcessEnv;
  /** 文件探测，默认 `fs.existsSync`；测试注入。 */
  exists?: (file: string) => boolean;
  /** 注册表 PATH 读取，默认 `reg query`；测试注入。返回已展开的目录列表。 */
  readRegistryPath?: (env: NodeJS.ProcessEnv) => string[];
}

/** 命中一次就固化：git 位置在进程生命周期内不会变，别每次都去摸注册表。 */
let cachedWin32Git: string | undefined;

/** 测试用：清掉缓存，避免用例之间互相污染。 */
export function resetGitExecutableCache(): void {
  cachedWin32Git = undefined;
}

export function resolveGitExecutable(options: ResolveGitOptions = {}): string {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const exists = options.exists ?? ((file: string) => fs.existsSync(file));

  const override = (env[GIT_ENV_OVERRIDE] ?? '').trim();
  if (override) return override;

  // POSIX：`git` 就在 PATH 的常规位置上，不引入任何新行为。
  if (platform !== 'win32') return 'git';

  if (cachedWin32Git) return cachedWin32Git;

  const fromPath = findExecutableOnPath('git', env, exists);
  if (fromPath) {
    cachedWin32Git = fromPath.file;
    return cachedWin32Git;
  }

  const readRegistryPath = options.readRegistryPath ?? readWindowsPathFromRegistry;
  const directories = [
    ...(safeRead(() => readRegistryPath(env)) ?? []),
    ...wellKnownGitDirectories(env),
  ];
  for (const directory of directories) {
    for (const candidate of gitCandidates(directory)) {
      if (exists(candidate)) {
        cachedWin32Git = candidate;
        return cachedWin32Git;
      }
    }
  }
  return 'git';
}

function gitCandidates(directory: string): string[] {
  const trimmed = directory.trim().replace(/^"(.*)"$/, '$1');
  if (!trimmed) return [];
  return ['git.exe', 'git.cmd', 'git'].map((name) => path.win32.join(trimmed, name));
}

function wellKnownGitDirectories(env: NodeJS.ProcessEnv): string[] {
  const programFiles = env.ProgramFiles ?? 'C:\\Program Files';
  const programFilesX86 = env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)';
  const localAppData = env.LOCALAPPDATA ?? '';
  const userProfile = env.USERPROFILE ?? '';
  const programData = env.ProgramData ?? 'C:\\ProgramData';
  return [
    path.win32.join(programFiles, 'Git', 'cmd'),
    path.win32.join(programFilesX86, 'Git', 'cmd'),
    localAppData ? path.win32.join(localAppData, 'Programs', 'Git', 'cmd') : '',
    userProfile ? path.win32.join(userProfile, 'scoop', 'apps', 'git', 'current', 'cmd') : '',
    path.win32.join(programData, 'chocolatey', 'bin'),
  ].filter(Boolean);
}

/** `reg query` 的两个键：机器级在前，用户级的同名目录不重复。 */
const REGISTRY_PATH_KEYS = [
  'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment',
  'HKCU\\Environment',
];

/**
 * 读注册表里的 PATH（机器级 + 用户级），展开 `%VAR%` 后按 `;` 拆开。
 *
 * 两个键都读，不因为机器级非空就收工：机器级 PATH 几乎总是非空（`%SystemRoot%\system32` 之类），
 * 在它那儿停下等于永远读不到用户级；而「Git 装在用户目录下、只有用户级 PATH 有它」是很常见的情况。
 * 两段合并后去重，到底哪个目录里有 git.exe 由调用方逐个探。
 *
 * 用 `reg.exe` 而不是 PowerShell：System32 里一定有，启动快，且不会碰到执行策略。
 * 读失败（键不存在、权限不足、reg 不在）一律当空——这是兜底路径，不能因为它把检查更新弄挂。
 */
export function readWindowsPathFromRegistry(env: NodeJS.ProcessEnv = process.env): string[] {
  const systemRoot = env.SystemRoot ?? 'C:\\WINDOWS';
  const regExe = path.win32.join(systemRoot, 'System32', 'reg.exe');
  const directories: string[] = [];
  for (const key of REGISTRY_PATH_KEYS) {
    const output = safeRead(() => queryRegistryPath(regExe, key));
    if (!output) continue;
    for (const entry of expandPercentVariables(output, env).split(';')) {
      const directory = entry.trim();
      if (directory && !directories.includes(directory)) directories.push(directory);
    }
  }
  return directories;
}

function queryRegistryPath(regExe: string, key: string): string | undefined {
  // 不要 `encoding: 'utf8'`：reg.exe 写的是控制台代码页（中文 Windows 是 936/GBK），
  // 非 ASCII 的目录（`C:\Users\<中文名>\…`）按 utf8 读会变成 U+FFFD，路径拼出来不存在，兜底静默失效。
  const res = child_process.spawnSync(regExe, ['query', key, '/v', 'Path'], {
    timeout: 2000,
    windowsHide: true,
  });
  if (res.status !== 0 || !res.stdout) return undefined;
  return registryPathValue(decodeConsoleOutput(res.stdout));
}

/**
 * 解码 `reg.exe` / `cmd.exe` 这类控制台程序的输出：先按 UTF-8 试，出现替换字符再按 GBK 重解。
 *
 * 不硬编码 936：英文系统上可能是 437 / 1252，而那些编码下纯 ASCII 输出本来就能被 UTF-8 正确处理，
 * 只有非 ASCII 才会走到 GBK 分支。Node 官方构建带 full-icu，`TextDecoder('gbk')` 可用；
 * 万一环境不支持（small-icu）就退回 UTF-8 结果——路径匹配失败也只是继续找下一个候选。
 */
export function decodeConsoleOutput(buffer: Buffer): string {
  const utf8 = buffer.toString('utf8');
  if (!utf8.includes('\uFFFD')) return utf8;
  try {
    return new TextDecoder('gbk').decode(buffer);
  } catch {
    return utf8;
  }
}

/**
 * 从 `reg query` 输出里取 Path 的值。
 *
 * 形状是「列名 类型 值」，值本身可能很长并被折行，所以按类型标记切一刀、把后半段整段拼回去，
 * 而不是逐列取值。类型是 `REG_EXPAND_SZ` 时值里带 `%VAR%`，交给 `expandPercentVariables` 展开。
 */
export function registryPathValue(stdout: string): string | undefined {
  const match = /REG_(?:EXPAND_)?SZ[ \t]+([\s\S]*)$/.exec(stdout);
  if (!match) return undefined;
  const value = match[1].replace(/\r?\n/g, '').trim();
  return value || undefined;
}

function expandPercentVariables(value: string, env: NodeJS.ProcessEnv): string {
  return value.replace(/%([^%]+)%/g, (whole, name: string) => {
    const key = Object.keys(env).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
    return key ? env[key] ?? whole : whole;
  });
}

function safeRead<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}
