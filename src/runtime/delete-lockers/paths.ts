/**
 * 路径归属判定：`isPathInside(dir, target)` = target 是 dir 自己或 dir 里的东西。
 *
 * 为什么不用 `path.relative` 一把梭：Windows 的路径有两处它不看而磁盘不认的字面差异 —— **大小写**
 * （`C:\Users\X` 与 `c:\users\x` 是同一个目录）与 **分隔符**（`/` 与 `\`）。少判一个就会让「这个会话的 cwd
 * 在 Bot 目录里」变成 false，于是删 Bot 时那个进程被漏掉，用户看到的还是那句 EPERM。
 *
 * 平台**显式**传入（默认 `process.platform`）：这两条差异要在 Linux 的 CI 上被单测钉住，而 Linux 上没有
 * `node:path.win32` 之外的 win32 语义 —— 用参数把平台钉死比假装在 Windows 上跑便宜得多。
 */
import path from 'node:path';

/** 比较用的归一化：win32 统一 `\`、去掉末尾分隔符、转小写；posix 统一 `/`。 */
export function normalizeComparePath(input: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== 'win32') return path.posix.normalize(input.replace(/\\/g, '/'));
  const unified = input.replace(/\//g, '\\');
  // `C:\` 本身是根：把末尾的 `\` 去掉会写成一个盘符 + 冒号，`startsWith` 就再也不成立了。
  const trimmed = unified.length > 3 ? unified.replace(/\\+$/, '') : unified;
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

/** `files` 进前端时只给相对 bot 目录的路径（绝对路径会泄露用户名与安装位置）。 */
export function relativeToDir(dir: string, target: string, platform: NodeJS.Platform = process.platform): string {
  if (!isPathInside(dir, target, platform)) return target;
  const unifiedTarget = platform === 'win32' ? target.replace(/\//g, '\\') : target.replace(/\\/g, '/');
  const unifiedDir = platform === 'win32' ? dir.replace(/\//g, '\\') : dir.replace(/\\/g, '/');
  const separator = platform === 'win32' ? '\\' : '/';
  const trimmedDir = unifiedDir.replace(new RegExp(`\\${separator}+$`), '');
  if (unifiedTarget.length <= trimmedDir.length) return '';
  return unifiedTarget.slice(trimmedDir.length).replace(new RegExp(`^\\${separator}+`), '').split(separator).join('/');
}
