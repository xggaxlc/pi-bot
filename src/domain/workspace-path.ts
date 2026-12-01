/**
 * `share_workspace` 的路径与备注校验：纯函数，不碰文件系统（存在性检查在 `runtime/workspace-share.ts`，
 * 远程路径一律不 stat）。
 *
 * 为什么只认绝对路径：这张卡片是给用户「一键在 VS Code 里打开」用的，链接由后端拼成
 * `vscode://vscode-remote/ssh-remote+<目标>/<路径>`。相对路径在拼链接时会被按「当前工作目录」猜一次，
 * 猜错了用户拿到的是一个打开到别处的链接，而且没有任何报错 —— 宁可让模型改成绝对路径。
 */
import path from 'node:path';

/** 备注上限（Unicode 码点）。超出的部分直接截掉：卡片上多一行省略号比一张写不出的卡好。 */
export const WORKSPACE_NOTE_MAX = 200;

export type SharePathCheck = { ok: true; path: string } | { ok: false; message: string };

/** `/…` 或 Windows `C:\…`（远程机器可能是 Windows，D 盘路径也合法）。 */
export function isAbsoluteMachinePath(value: string): boolean {
  return path.posix.isAbsolute(value) || path.win32.isAbsolute(value);
}

/**
 * 校验 `path` 参数：非空、不是 `~`、必须是目标机器上的绝对路径。
 *
 * 错误文案会直接进模型上下文，所以每句都带「该怎么改」：模型看到「必须是绝对路径」才知道要换一个参数重试。
 */
export function checkSharePath(raw: unknown): SharePathCheck {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value) return { ok: false, message: '路径不能为空：要给目标机器上的绝对路径。' };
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
