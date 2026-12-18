/**
 * 路径归属判定：`isPathInside(dir, target)` = target 是 dir 自己或 dir 里的东西。
 *
 * 为什么不用 `path.relative` 一把梭：Windows 的路径有两处它不看而磁盘不认的字面差异 —— **大小写**
 * （`C:\Users\X` 与 `c:\users\x` 是同一个目录）与 **分隔符**（`/` 与 `\`）。少判一个就会让「这个会话的 cwd
 * 在 Bot 目录里」变成 false，于是删 Bot 时那个进程被漏掉，用户看到的还是那句 EPERM。
 *
 * 还有一处**必须先归一化**才能比：`.` 与 `..` 段。`C:\bots\demo\..\demo2` 的字符串前缀看着像在 `demo`
 * 里，磁盘上却是它的兄弟目录 —— 不归一化就会把目录外的进程算成占用者（P2-7）。
 *
 * 平台**显式**传入（默认 `process.platform`）：这两条差异要在 Linux 的 CI 上被单测钉住，而 Linux 上没有
 * `node:path.win32` 之外的 win32 语义 —— 用参数把平台钉死比假装在 Windows 上跑便宜得多。
 */
import path from 'node:path';

/** Windows extended-length / NT object prefixes (`\\?\`, `\??\`, `\\??\`) normalized away for comparison. */
function stripWindowsNamespacePrefix(input: string): string {
  const unified = input.replace(/\//g, '\\');
  let rest: string | undefined;
  if (unified.startsWith('\\\\?\\')) rest = unified.slice(4);
  else if (unified.startsWith('\\\\??\\')) rest = unified.slice(5);
  else if (unified.startsWith('\\??\\')) rest = unified.slice(4);
  if (rest === undefined) return unified;
  // `\\?\UNC\server\share` is the extended spelling of `\\server\share`.
  if (rest.slice(0, 4).toLowerCase() === 'unc\\') return `\\\\${rest.slice(4)}`;
  return rest;
}

/**
 * 比较用的归一化：win32 先去掉 `\\?\` / `\??\` 前缀、`path.win32.normalize`（吃掉 `.` / `..` / 重复分隔符）、
 * 统一 `\`、去掉末尾分隔符、转小写；posix 统一 `/`、去掉末尾分隔符（大小写敏感，不动）。
 */
export function normalizeComparePath(input: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== 'win32') {
    const normalized = path.posix.normalize(input.replace(/\\/g, '/'));
    // `/` 自己就是根：去掉末尾分隔符会变成一个空串。
    return normalized.length > 1 ? normalized.replace(/\/+$/, '') : normalized;
  }
  const unified = stripWindowsNamespacePrefix(input);
  const normalized = path.win32.normalize(unified);
  // `C:\` 本身是根：把末尾的 `\` 去掉会写成一个盘符 + 冒号，`startsWith` 就再也不成立了。
  const trimmed = normalized.length > 3 ? normalized.replace(/\\+$/, '') : normalized;
  return trimmed.toLowerCase();
}

/**
 * target 在 dir 里（**含 dir 相等**）。
 *
 * 相等也算「被这个目录占着」是刻意的：ACP 子进程的 cwd 就是 `bots/<id>/home`，而用户从终端 `cd` 进去停在
 * `bots/<id>` 本身同样会让 `rename` 失败 —— 这两者都该被列出来。
 *
 * 判据是「按分隔符对齐的前缀」而不是裸 `startsWith`：`bots/x` 与 `bots/x2` 只差一个字符，裸前缀会把后者
 * 也算进前者。
 */
export function isPathInside(dir: string, target: string, platform: NodeJS.Platform = process.platform): boolean {
  if (!dir || !target) return false;
  const parent = normalizeComparePath(dir, platform);
  const child = normalizeComparePath(target, platform);
  if (parent === child) return true;
  if (platform === 'win32') {
    const prefix = parent.endsWith('\\') ? parent : `${parent}\\`;
    return child.startsWith(prefix);
  }
  const rel = path.posix.relative(parent, child);
  return rel !== '' && rel !== '..' && !rel.startsWith('../') && !path.posix.isAbsolute(rel);
}

/**
 * `files` 进前端时只给相对 bot 目录的路径（绝对路径会泄露用户名与安装位置）。
 *
 * 三种输入、三种出口：
 *
 * - **目录里的绝对路径** → 相对路径（分隔符统一 `/`）；目录本身回 `''`。
 * - **已经是相对路径**（`scan.ps1` 自己就把命中的文件裁成相对路径）→ 归一化后原样给；`..` 逃出目录的回 `''`。
 * - **目录外的绝对路径** → `''`，调用方 `buildLockers` 用 `filter(Boolean)` 丢掉：那是别的目录里的文件，
 *   不该出现在这个 Bot 的占用列表里，更不该带着用户名回给前端（P2-6）。
 */
export function relativeToDir(dir: string, target: string, platform: NodeJS.Platform = process.platform): string {
  if (!dir || !target) return '';
  if (!isPathInside(dir, target, platform)) {
    if (isAbsolutePath(target, platform)) return '';
    return safeRelativePath(target, platform);
  }
  const parent = platform === 'win32' ? stripWindowsNamespacePrefix(dir) : dir.replace(/\\/g, '/');
  const child = platform === 'win32' ? stripWindowsNamespacePrefix(target) : target.replace(/\\/g, '/');
  const relative = platform === 'win32' ? path.win32.relative(parent, child) : path.posix.relative(parent, child);
  return safeRelativePath(relative, platform);
}

/** 这个平台认不认「绝对路径」：win32 是盘符（`C:\`）与 UNC（`\\srv\share`），posix 只认 `/` 开头。 */
function isAbsolutePath(input: string, platform: NodeJS.Platform): boolean {
  return platform === 'win32' ? path.win32.isAbsolute(input.replace(/\//g, '\\')) : path.posix.isAbsolute(input);
}

/** 相对路径的安全出口：`.` / `..` 归一化、分隔符统一 `/`，落到目录外（`..` 开头或绝对）的一律回 `''`。 */
function safeRelativePath(input: string, platform: NodeJS.Platform): string {
  const unified = platform === 'win32' ? input.replace(/\//g, '\\') : input.replace(/\\/g, '/');
  const normalized = platform === 'win32' ? path.win32.normalize(unified) : path.posix.normalize(unified);
  if (!normalized || normalized === '.') return '';
  if (isAbsolutePath(normalized, platform)) return '';
  const separator = platform === 'win32' ? '\\' : '/';
  if (normalized === '..' || normalized.startsWith(`..${separator}`)) return '';
  return normalized.split(separator).join('/');
}
