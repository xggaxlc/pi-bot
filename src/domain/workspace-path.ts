/**
 * `share_workspace` 的路径与备注校验，以及「这个本机目录能不能分享」的判定：路由（`GET /api/editor/target`）
 * 与运行时服务（`runtime/workspace-share.ts`）共用这一份 —— 同一句错误文案只写一遍。
 *
 * 为什么只认绝对路径：这张卡片是给用户「一键在 VS Code 里打开」用的，链接由后端拼成
 * `vscode://vscode-remote/ssh-remote+<目标>/<路径>`。相对路径在拼链接时会被按「当前工作目录」猜一次，
 * 猜错了用户拿到的是一个打开到别处的链接，而且没有任何报错 —— 宁可让模型改成绝对路径。
 *
 * 远程路径**只做形状校验**（绝对、无控制字符），存在性由那台机器自己说了算：本机 stat 远程路径会把
 * 「远程有、本机没有」判成失败。
 */
import fs from 'node:fs';
import path from 'node:path';

/** 备注上限（Unicode 码点）。超出的部分直接截掉：卡片上多一行省略号比一张写不出的卡好。 */
export const WORKSPACE_NOTE_MAX = 200;

/** 控制字符（含 NUL）：会截断 URI / 参数解析，远程机器上也一样危险，一律拒。 */
function hasControlChar(value: string): boolean {
  for (const char of value) {
    const code = char.codePointAt(0);
    if (code !== undefined && (code <= 0x1f || code === 0x7f)) return true;
  }
  return false;
}

export type SharePathCheck = { ok: true; path: string } | { ok: false; message: string };

/** `/…` 或 Windows `C:\…`（远程机器可能是 Windows，D 盘路径也合法）。 */
export function isAbsoluteMachinePath(value: string): boolean {
  return path.posix.isAbsolute(value) || path.win32.isAbsolute(value);
}

/**
 * 校验 `path` 参数：非空、不是 `~`、不含控制字符、必须是目标机器上的绝对路径。
 *
 * 错误文案会直接进模型上下文，所以每句都带「该怎么改」：模型看到「必须是绝对路径」才知道要换一个参数重试。
 */
export function checkSharePath(raw: unknown): SharePathCheck {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value) return { ok: false, message: '路径不能为空：要给目标机器上的绝对路径。' };
  if (hasControlChar(value)) return { ok: false, message: '路径里有控制字符（换行 / NUL 之类），这条路径没法打开。' };
  if (value === '~' || value.startsWith('~/') || value.startsWith('~\\')) {
    return { ok: false, message: `不要用 ~（收到「${value}」）：~ 只在你自己那台机器上有意义，请写完整绝对路径。` };
  }
  if (!isAbsoluteMachinePath(value)) {
    return { ok: false, message: `必须是绝对路径（收到「${value}」）：相对路径不知道该从哪台机器的哪个目录算起。` };
  }
  return { ok: true, path: value };
}

/** 备注按 Unicode 码点截断（一个 emoji 不算两个字）；空 / 缺省返回空串。 */
export function clipShareNote(raw: unknown): string {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value) return '';
  const points = Array.from(value);
  return points.length > WORKSPACE_NOTE_MAX ? points.slice(0, WORKSPACE_NOTE_MAX).join('') : value;
}

/** 本机目录用不了的原因；`message` 是不带句号后缀的完整一句，调用方按需要补「这次没有写出。」。 */
export type LocalDirectoryProblem = { reason: 'missing' | 'unreadable' | 'not-dir'; message: string };

/**
 * 本机分享路径的检查：不存在、读不到（权限 / `ENOTDIR`）、是文件不是目录，三种各有各的话。
 *
 * `ENOENT` 才算「不存在」—— 其它 errno 是「这个路径读不了」，把它们都说成「目录不存在」会让用户去建一个
 * 已经存在（只是没权限）的目录。路由与服务共用这一个判定，文案不会两处漂。
 */
export function inspectLocalDirectory(absPath: string): LocalDirectoryProblem | undefined {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(absPath);
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (code === 'ENOENT') return { reason: 'missing', message: `目录不存在：${absPath}` };
    const detail = error instanceof Error ? error.message : String(error);
    return { reason: 'unreadable', message: `读不到这个目录：${absPath}（${detail}）` };
  }
  if (!stat.isDirectory()) return { reason: 'not-dir', message: `这个路径不是目录：${absPath}` };
  return undefined;
}
