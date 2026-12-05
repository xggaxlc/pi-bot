import fs from 'node:fs';
import path from 'node:path';
import type { Context } from '@earendil-works/chord/context';
import type { ExecutionEnv } from '@earendil-works/pi-durable/env';
import { PATHS } from '../../config.js';
import { isInside, isPathInside, realpathOf } from '../../domain/path-normalize.js';
import {
  DEFAULT_OUTBOUND_MAX_FILE_BYTES,
  OutboundFileError,
  classifyOutboundExt,
  type OutboundSpec,
} from '../outbound-specs.js';
import { asBuffer, assertFileSizeWithinLimit, echoPath } from './internal.js';

// `realpathOf` comes from `domain/path-normalize.ts`: `.native` is what resolves 8.3 short names and real case on
// Windows, so a short-name spelling of the workspace root and its long-name spelling agree here.
export interface ResolvedSource {
  /** Absolute path of the file on disk (never handed to the model, never logged). */
  path: string;
  /** Basename, used as the display name. */
  name: string;
  ext: string;
  size: number;
}

/**
 * Resolve the model's `path` against the bot's single root.
 *
 * Relative paths are relative to the root; an absolute path is accepted only when it is inside it. Containment is
 * decided on `realpath` (`isInside`), so `..` and symlinks are judged by where they actually land rather than by
 * string shape. The lstat pass then refuses a symlink even when it points *inside*: the caller asked to send a
 * file, not to send whatever a link happens to point at later.
 */
export function resolveOutboundSource(root: string, rawPath: string): ResolvedSource {
  const raw = rawPath.trim();
  if (!raw) throw new OutboundFileError('empty_path', 'path 不能为空：给出工作区内的文件路径。');
  const target = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(root, raw);
  const shown = echoPath(raw);
  const secretsRoot = path.resolve(PATHS.secrets);
  // Raw containment first (covers the not-yet-existing / not-yet-resolvable case), then `realpath` containment, which
  // is what catches an 8.3 short name or an upper-case spelling of the same secrets directory.
  if (
    isPathInside(secretsRoot, target) ||
    (fs.existsSync(secretsRoot) && isInside(secretsRoot, target, realpathOf))
  ) {
    throw new OutboundFileError('outside_root', '策略禁止投递隔离凭据目录中的文件。');
  }
  if (!isInside(root, target, realpathOf)) {
    throw new OutboundFileError(
      'outside_root',
      `只能投递工作区内的文件（${shown} 不在工作区里，或经由 .. / 软链接跳出去了）。`,
    );
  }
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(target);
  } catch {
    throw new OutboundFileError('not_found', `文件不存在：${shown}`);
  }
  if (stat.isSymbolicLink()) throw new OutboundFileError('symlink', `「${shown}」是符号链接，不能投递。用真实文件路径。`);
  if (!stat.isFile()) throw new OutboundFileError('not_regular', `「${shown}」不是普通文件（目录 / 设备 / FIFO 都不行）。`);
  if (stat.size === 0) throw new OutboundFileError('empty_file', `「${shown}」是空文件，不能投递。`);
  return {
    path: target,
    name: path.basename(target) || 'file',
    ext: path.extname(target).toLowerCase(),
    size: stat.size,
  };
}

export interface RemoteOutboundSourceInput {
  /** The conversation's execution environment — the machine the bytes must come from (R-f). */
  env: ExecutionEnv;
  /** That machine's working directory for this conversation (`api.env.cwd`); the root files must stay inside. */
  root: string;
  rawPath: string;
  context: Context;
  /** Configured single-file limit in bytes; defaults to 1 GB (`DEFAULT_OUTBOUND_MAX_FILE_BYTES`). */
  maxFileBytes?: number;
}

async function resolveRemoteOutboundTarget(input: RemoteOutboundSourceInput): Promise<{
  shown: string;
  canonicalPath: string;
  name: string;
  ext: string;
  spec: OutboundSpec & { ext: string };
}> {
  const raw = input.rawPath.trim();
  if (!raw) throw new OutboundFileError('empty_path', 'path 不能为空：给出工作区内的文件路径。');
  // 没有根就不知道该机器的工作区是什么：不能拿本进程的 cwd 去凑一个，那会把路径解析到本机。
  if (!input.root) {
    throw new OutboundFileError('outside_root', '这个会话的执行环境没有工作目录，无法判断文件是否在工作区内，没有投递。');
  }
  const shown = echoPath(raw);
  const target = raw.startsWith('/') ? path.posix.resolve(raw) : path.posix.resolve(input.root, raw);
  const canonical = await input.env.canonicalPath(target, input.context);
  if (canonical.ok === false) {
    const code = canonical.error.code === 'not_found' ? 'not_found' : 'not_regular';
    throw new OutboundFileError(code, `读不到「${shown}」（${canonical.error.message || canonical.error.code}）。`);
  }
  // identity realpath: the path is already the machine's own real path, and this server's `realpath` knows nothing
  // about it. `isInside` still normalises the trailing-separator comparison, so root-vs-target stays one rule.
  if (!isInside(input.root, canonical.value, (value) => value)) {
    throw new OutboundFileError(
      'outside_root',
      `只能投递工作区内的文件（${shown} 不在工作区里，或经由 .. / 软链接跳出去了）。`,
    );
  }
  const name = path.posix.basename(canonical.value) || 'file';
  const ext = path.posix.extname(name).toLowerCase();
  const maxFileBytes = input.maxFileBytes ?? DEFAULT_OUTBOUND_MAX_FILE_BYTES;
  // Refused extensions and the size ceiling go before the read, so a 3GB `.sh` is never pulled across the link.
  const spec = classifyOutboundExt(ext, name, maxFileBytes);
  return { shown, canonicalPath: canonical.value, name, ext, spec };
}

/**
 * The bytes of one file **on the conversation's machine** (R-f).
 *
 * Same checks as the local path, with the one operation that cannot be local: the real path is resolved on that
 * machine (`env.canonicalPath`), so a symlink is followed *there* and containment is judged against that machine's
 * working directory with the same `isInside`. A path that leaves the root, names a directory, is empty or is larger
 * than the single-file limit fails here, before anything is copied — and nothing here ever reads this server's
 * filesystem, not even as a fallback: a remote session that cannot reach its machine must fail, not quietly deliver
 * whatever happens to sit at the same path here (docs/archive/refactor/10-spec-phase3.md §5).
 */
export async function readRemoteOutboundSource(input: RemoteOutboundSourceInput): Promise<OutboundSourceBytes> {
  const { shown, canonicalPath, name, ext, spec } = await resolveRemoteOutboundTarget(input);
  const info = await input.env.fileInfo(canonicalPath, input.context);
  if (info.ok === false) {
    throw new OutboundFileError('not_found', `读不到「${shown}」（${info.error.message || info.error.code}）。`);
  }
  if (info.value.kind !== 'file') {
    throw new OutboundFileError('not_regular', `「${shown}」不是普通文件（目录 / 设备 / FIFO 都不行）。`);
  }
  assertFileSizeWithinLimit(name, info.value.size, spec.maxBytes);
  const read = await input.env.readBinaryFile(canonicalPath, input.context);
  if (read.ok === false) {
    throw new OutboundFileError('not_found', `读取「${shown}」失败（${read.error.message || read.error.code}），没有投递。`);
  }
  const bytes = asBuffer(read.value);
  assertFileSizeWithinLimit(name, bytes.length, spec.maxBytes);
  return { name, ext, bytes };
}

/** One file already read from the machine it lives on, ready to be validated, counted and stored. */
export interface OutboundSourceBytes {
  /** Basename, for display and for the extension check. */
  name: string;
  ext: string;
  bytes: Buffer;
}

export { resolveRemoteOutboundTarget };
