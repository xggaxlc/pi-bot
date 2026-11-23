import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Context } from '@earendil-works/chord/context';
import type { JsonValue } from '@earendil-works/chord/json';
import type { ExecutionEnv } from '@earendil-works/pi-durable/env';
import { PATHS, botUploadsDir, ensureDir } from '../config.js';
import { isInside } from '../domain/security.js';
import {
  DEFAULT_OUTBOUND_MAX_FILE_BYTES,
  MAX_ROUND_FILES,
  OutboundFileError,
  TYPE_LABELS,
  classifyOutboundExt,
  formatBytes,
  roundMaxBytesFor,
  validateOutboundContent,
  validateOutboundHeader,
  type OutboundCode,
  type OutboundKind,
  type OutboundSpec,
} from './outbound-specs.js';
import { STAGING_DIRNAME, STAGING_UPLOAD_SUFFIX, invalidateUploadsIndex } from './uploads-gc.js';

export * from './outbound-specs.js';

/** Chunk size for streaming local copies (1 MB) so 1 GB+ videos never buffer whole-file in RAM. */
const COPY_CHUNK_BYTES = 1024 * 1024;
/** Header bytes read before copying; 512 bytes covers every magic signature (including tar at offset 257). */
const HEADER_PROBE_BYTES = 512;

/**
 * Bot → conversation file delivery (`send_file`), the opposite direction of `inbound-attachments.ts`.
 *
 * What makes this direction different, and the reason it is a module of its own rather than a flag on
 * `storeAttachments`:
 *
 * - **Nothing goes into the model context.** The entry we write is display-only (`isDisplayOnly` in pi-durable:
 *   no `model`, no `head`), so the bytes never become base64 messages and the conversation is not re-run for it.
 *   `storeAttachments` / `modelContent` exist for the *inbound* direction (user upload → model) and are never
 *   called here.
 * - **The caller is untrusted.** The path comes from the model, so it is resolved against the bot's single root,
 *   containment is decided by `realpath` (`isInside`), symlinks are refused, and the bytes are read from an
 *   `O_NOFOLLOW` fd — never re-opened by path (no check-then-copy window).
 * - **The stored name must not be guessable.** `GET /api/bots/:id/uploads/:name` has no per-file authorization
 *   (the optional access-password gate of D236 guards the whole `/api/*` surface, not individual files), so a
 *   stored name derived from the original one would turn "can read the workspace" into "guess a URL and download
 *   it". Every delivered file therefore lands under a random 128-bit prefix, and the original name is only kept
 *   for display.
 */

/** Same shape as the realpath helper in `approvals.ts`: an absent target resolves through its nearest ancestor. */
function realpathOf(target: string): string | undefined {
  try {
    return fs.realpathSync(target);
  } catch {
    const parent = path.dirname(target);
    if (parent === target) return undefined;
    return realpathOf(parent);
  }
}

export interface ResolvedSource {
  /** Absolute path of the file on disk (never handed to the model, never logged). */
  path: string;
  /** Basename, used as the display name. */
  name: string;
  ext: string;
  size: number;
}

/**
 * What a failure message may repeat back: a relative path the caller typed, or just the basename when it handed in an
 * absolute one. The tool result never carries a resolved absolute path.
 */
function echoPath(raw: string): string {
  return path.isAbsolute(raw) ? path.basename(raw) : raw;
}

function mapOpenSourceError(name: string, error: unknown): OutboundFileError {
  const code = (error as NodeJS.ErrnoException)?.code;
  if (code === 'ELOOP') return new OutboundFileError('symlink', `「${name}」是符号链接，不能投递。`);
  if (code === 'ENOENT') return new OutboundFileError('not_found', `文件已不存在：${name}`);
  if (code === 'EACCES' || code === 'EPERM') return new OutboundFileError('not_regular', `没有读取「${name}」的权限。`);
  return new OutboundFileError('not_found', `打不开「${name}」（${code ?? 'unknown'}）。`);
}

function mapCopyDiskError(name: string, error: unknown): OutboundFileError {
  if (error instanceof OutboundFileError) return error;
  const code = (error as NodeJS.ErrnoException)?.code;
  if (code === 'ENOSPC') return new OutboundFileError('disk_error', `磁盘空间不足，复制「${name}」失败，没有投递。`);
  return new OutboundFileError('disk_error', `复制「${name}」失败（${code ?? 'unknown'}），没有投递。`);
}

function validateTextChunk(decoder: TextDecoder, chunk: Buffer, displayName: string): void {
  if (chunk.includes(0)) {
    throw new OutboundFileError('magic_mismatch', `「${displayName}」不是 UTF-8 文本，不能投递。`);
  }
  try {
    decoder.decode(chunk, { stream: true });
  } catch {
    throw new OutboundFileError('magic_mismatch', `「${displayName}」不是 UTF-8 文本，不能投递。`);
  }
}

function finalizeTextDecoder(decoder: TextDecoder, displayName: string): void {
  try {
    decoder.decode();
  } catch {
    throw new OutboundFileError('magic_mismatch', `「${displayName}」不是 UTF-8 文本，不能投递。`);
  }
}

function assertFileSizeWithinLimit(displayName: string, size: number, maxBytes: number): void {
  if (size === 0) throw new OutboundFileError('empty_file', `「${displayName}」是空文件，不能投递。`);
  if (size > maxBytes) {
    throw new OutboundFileError(
      'too_large',
      `「${displayName}」${formatBytes(size)}，超过单文件上限 ${formatBytes(maxBytes)}，不能投递。`,
    );
  }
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
  const secretsSep = secretsRoot.endsWith(path.sep) ? secretsRoot : `${secretsRoot}${path.sep}`;
  if (
    target === secretsRoot ||
    target.startsWith(secretsSep) ||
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

function asBuffer(bytes: Uint8Array): Buffer {
  return Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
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

/** Files already delivered in the round that is still running, plus their total size. */
export interface RoundUsage {
  count: number;
  bytes: number;
  /** The scan reached the user input that started this round, so paging can stop. */
  stopped?: boolean;
}

/** The minimum an entry record has to expose for the round scan; `EntryRecord` satisfies it. */
export interface RoundScanEntry {
  kind: string;
  model?: ReadonlyArray<{ role?: string }> | undefined;
  data?: unknown;
}

/**
 * How much this round has already delivered.
 *
 * A round is "everything after the user input that started it", so the scan walks newest → oldest and stops at the
 * first entry that carries a model-facing **user** message (assistant output and tool results carry model messages
 * too, and must not stop the scan). Only `app.bot-file` entries count, and only their own attachment sizes.
 */
export function roundUsage(entries: ReadonlyArray<RoundScanEntry>): RoundUsage {
  const usage: RoundUsage = { count: 0, bytes: 0, stopped: false };
  for (const entry of entries) {
    if (entry.kind === 'app.bot-file') {
      usage.count += 1;
      usage.bytes += attachmentBytes(entry.data);
      continue;
    }
    if (entry.model?.[0]?.role === 'user') {
      usage.stopped = true;
      break;
    }
  }
  return usage;
}

function attachmentBytes(data: unknown): number {
  const attachments = (data as { attachments?: unknown } | undefined)?.attachments;
  if (!Array.isArray(attachments)) return 0;
  let total = 0;
  for (const attachment of attachments) {
    const bytes = (attachment as { bytes?: unknown } | undefined)?.bytes;
    if (typeof bytes === 'number' && Number.isFinite(bytes) && bytes > 0) total += bytes;
  }
  return total;
}

/** Round quota: 8 files and bounded total bytes. Refused **before** anything is copied, so a refused call leaves no entry. */
export function assertRoundQuota(
  usage: RoundUsage,
  bytes: number,
  maxRoundBytes: number = roundMaxBytesFor(),
): void {
  if (usage.count >= MAX_ROUND_FILES) {
    throw new OutboundFileError(
      'round_limit',
      `同一轮最多投递 ${MAX_ROUND_FILES} 个文件，这一轮已经投递了 ${usage.count} 个。`,
    );
  }
  if (usage.bytes + bytes > maxRoundBytes) {
    throw new OutboundFileError(
      'round_bytes',
      `同一轮合计最多 ${formatBytes(maxRoundBytes)}，这一轮已投递 ${formatBytes(usage.bytes)}，再加上这个文件会超限。`,
    );
  }
}

/**
 * 128 random bits + the original extension, and nothing else: the stored name must not be derivable from the
 * original one (the download endpoint has no authentication — see the module header).
 */
export function randomStoredName(ext: string): string {
  const safeExt = /^\.[a-z0-9]{1,8}$/.test(ext.toLowerCase()) ? ext.toLowerCase() : '';
  return `${randomBytes(16).toString('hex')}${safeExt}`;
}

export interface OutboundDelivery {
  /** Original file name, for display only. */
  displayName: string;
  /** Random name the copy lives under. */
  storedName: string;
  kind: OutboundKind;
  mime: string;
  ext: string;
  bytes: number;
  /** Download URL of the copy. */
  url: string;
  /** Absolute path of the copy, kept only so a failed entry write can roll it back. Never logged. */
  path: string;
}

export interface PrepareOutboundFileInput {
  botId: string;
  /** The bot's single root: `resolveCwd`, i.e. its workspace, else `bots/<id>/home`. */
  root: string;
  rawPath: string;
  /** The conversation is archived: refuse before touching the filesystem. */
  archived: boolean;
  /** Files already delivered in this round. */
  round: RoundUsage;
  /** Bot-level override of the uploads directory; production passes nothing. */
  uploadsDir?: string;
  /** Single-file ceiling in bytes; defaults to 1 GB (`DEFAULT_OUTBOUND_MAX_FILE_BYTES`). */
  maxFileBytes?: number;
  /** Round total ceiling in bytes; defaults to `roundMaxBytesFor(maxFileBytes)`. */
  maxRoundBytes?: number;
}

export interface PrepareRemoteOutboundFileInput {
  botId: string;
  env: ExecutionEnv;
  root: string;
  rawPath: string;
  context: Context;
  archived: boolean;
  round: RoundUsage;
  uploadsDir?: string;
  maxFileBytes?: number;
  maxRoundBytes?: number;
}

/** One file already read from the machine it lives on, ready to be validated, counted and stored. */
export interface OutboundSourceBytes {
  /** Basename, for display and for the extension check. */
  name: string;
  ext: string;
  bytes: Buffer;
}

export interface PrepareOutboundBytesInput {
  botId: string;
  archived: boolean;
  round: RoundUsage;
  uploadsDir?: string;
  source: OutboundSourceBytes;
  /** Single-file ceiling in bytes; defaults to 1 GB (`DEFAULT_OUTBOUND_MAX_FILE_BYTES`). */
  maxFileBytes?: number;
  /** Round total ceiling in bytes; defaults to `roundMaxBytesFor(maxFileBytes)`. */
  maxRoundBytes?: number;
}

function buildDeliveryResult(
  botId: string,
  displayName: string,
  storedName: string,
  spec: OutboundSpec & { ext: string },
  bytes: number,
  destination: string,
): OutboundDelivery {
  return {
    displayName,
    storedName,
    kind: spec.kind,
    mime: spec.mime,
    ext: spec.ext,
    bytes,
    url: `/api/bots/${encodeURIComponent(botId)}/uploads/${encodeURIComponent(storedName)}`,
    path: destination,
  };
}

function writeAllSync(fd: number, buf: Buffer, length: number): void {
  let offset = 0;
  while (offset < length) {
    const written = fs.writeSync(fd, buf, offset, length - offset);
    offset += written;
  }
}

async function writeAllAsync(handle: fs.promises.FileHandle, buf: Buffer, length: number): Promise<void> {
  let offset = 0;
  while (offset < length) {
    const { bytesWritten } = await handle.write(buf, offset, length - offset);
    offset += bytesWritten;
  }
}

/**
 * Read the initial chunk once from offset 0, looping against short reads until at least `HEADER_PROBE_BYTES`
 * (or EOF) are in hand so magic validation never sees a truncated header and those exact validated bytes are
 * written straight to the destination without a second read (no header TOCTOU).
 */
function readInitialChunkSync(fd: number, buf: Buffer): number {
  const minInitial = Math.min(HEADER_PROBE_BYTES, buf.length);
  let filled = 0;
  while (filled < minInitial) {
    const bytesRead = fs.readSync(fd, buf, filled, buf.length - filled, filled);
    if (bytesRead === 0) break;
    filled += bytesRead;
  }
  return filled;
}

async function readInitialChunkAsync(handle: fs.promises.FileHandle, buf: Buffer): Promise<number> {
  const minInitial = Math.min(HEADER_PROBE_BYTES, buf.length);
  let filled = 0;
  while (filled < minInitial) {
    const { bytesRead } = await handle.read(buf, filled, buf.length - filled, filled);
    if (bytesRead === 0) break;
    filled += bytesRead;
  }
  return filled;
}

/**
 * Where an unfinished copy lives while it streams: `<uploadsDir>/.staging/<storedName>.part` (#486).
 *
 * The **directory** is what keeps an in-progress copy out of the published set, not the name: an inbound upload may
 * legitimately be called `<32 hex>.part`, so no name-shaped rule is sound (#484 follow-up). `destination` is always
 * the parent of this path's parent, so publishing stays a single `rename` inside one filesystem.
 */
function stagingUploadPath(destination: string): string {
  return path.join(path.dirname(destination), STAGING_DIRNAME, `${path.basename(destination)}${STAGING_UPLOAD_SUFFIX}`);
}

/** The published path and the staging path for one delivery, with `.staging/` created before the first write. */
function stagingTargets(uploadsDir: string, storedName: string): { destination: string; stagingPath: string } {
  const destination = path.join(uploadsDir, storedName);
  const stagingPath = stagingUploadPath(destination);
  ensureDir(path.dirname(stagingPath));
  return { destination, stagingPath };
}

function publishStagedUploadSync(
  botId: string,
  displayName: string,
  stagingPath: string,
  destination: string,
  expectedBytes: number,
): void {
  try {
    fs.renameSync(stagingPath, destination);
    const stat = fs.lstatSync(destination);
    if (!stat.isFile() || stat.size !== expectedBytes) {
      throw new OutboundFileError('disk_error', `投递「${displayName}」落盘校验失败，没有投递。`);
    }
    invalidateUploadsIndex(botId);
  } catch (error) {
    throw mapCopyDiskError(displayName, error);
  }
}

async function publishStagedUploadAsync(
  botId: string,
  displayName: string,
  stagingPath: string,
  destination: string,
  expectedBytes: number,
): Promise<void> {
  try {
    await fs.promises.rename(stagingPath, destination);
    const stat = await fs.promises.lstat(destination);
    if (!stat.isFile() || stat.size !== expectedBytes) {
      throw new OutboundFileError('disk_error', `投递「${displayName}」落盘校验失败，没有投递。`);
    }
    invalidateUploadsIndex(botId);
  } catch (error) {
    throw mapCopyDiskError(displayName, error);
  }
}

/**
 * Everything up to (and including) the copy: resolve, validate, quota, then stream-copy the snapshot under uploads
 * through an `O_NOFOLLOW` fd in fixed 1 MB chunks so 1 GB+ files never buffer whole-file in RAM.
 *
 * Chunks stream into `<uploadsDir>/.staging/<storedName>.part` first and only atomically rename to `<storedName>` after
 * all chunks and integrity checks finish, so a concurrent `UploadsGc` quota sweep never sweeps an in-progress delivery
 * (#466). The subdirectory is what marks the copy as unfinished — a published attachment can never be named like one
 * (#486).
 *
 * Returns a delivery whose `path` the caller must remove if the conversation write then fails — a copy without an
 * entry is an orphan nobody will ever see.
 */
export function prepareOutboundFile(input: PrepareOutboundFileInput): OutboundDelivery {
  if (input.archived) {
    throw new OutboundFileError('archived', '这个会话已归档，不能再往里投递文件。请回到未归档的会话。');
  }
  const source = resolveOutboundSource(input.root, input.rawPath);
  const maxFileBytes = input.maxFileBytes ?? DEFAULT_OUTBOUND_MAX_FILE_BYTES;
  const maxRoundBytes = input.maxRoundBytes ?? roundMaxBytesFor(maxFileBytes);
  const spec = classifyOutboundExt(source.ext, source.name, maxFileBytes);

  let srcFd: number;
  try {
    srcFd = fs.openSync(source.path, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  } catch (error) {
    throw mapOpenSourceError(source.name, error);
  }

  let dstFd: number | undefined;
  let destination = '';
  let stagingPath = '';
  try {
    const stat = fs.fstatSync(srcFd);
    if (!stat.isFile()) throw new OutboundFileError('not_regular', `「${source.name}」不是普通文件，不能投递。`);
    assertFileSizeWithinLimit(source.name, stat.size, spec.maxBytes);
    assertRoundQuota(input.round, stat.size, maxRoundBytes);

    const chunk = Buffer.allocUnsafe(Math.min(COPY_CHUNK_BYTES, Math.max(stat.size, HEADER_PROBE_BYTES)));
    const textDecoder = spec.magic ? undefined : new TextDecoder('utf-8', { fatal: true });

    // Read and validate the first chunk once BEFORE creating the staging file, then write those exact bytes.
    const firstLen = readInitialChunkSync(srcFd, chunk);
    assertFileSizeWithinLimit(source.name, firstLen, spec.maxBytes);
    assertRoundQuota(input.round, firstLen, maxRoundBytes);
    validateOutboundHeader(spec, chunk.subarray(0, Math.min(firstLen, HEADER_PROBE_BYTES)), source.name);
    if (textDecoder) {
      validateTextChunk(textDecoder, chunk.subarray(0, firstLen), source.name);
    }

    const dir = ensureDir(input.uploadsDir ?? botUploadsDir(input.botId));
    const storedName = randomStoredName(source.ext);
    const staged = stagingTargets(dir, storedName);
    destination = staged.destination;
    stagingPath = staged.stagingPath;
    try {
      dstFd = fs.openSync(stagingPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL);
      writeAllSync(dstFd, chunk, firstLen);
    } catch (error) {
      throw mapCopyDiskError(source.name, error);
    }

    let totalCopied = firstLen;
    let position = firstLen;

    while (true) {
      const bytesRead = fs.readSync(srcFd, chunk, 0, chunk.length, position);
      if (bytesRead === 0) break;
      position += bytesRead;
      totalCopied += bytesRead;
      if (totalCopied > spec.maxBytes) {
        assertFileSizeWithinLimit(source.name, totalCopied, spec.maxBytes);
      }
      assertRoundQuota(input.round, totalCopied, maxRoundBytes);
      if (textDecoder) {
        validateTextChunk(textDecoder, chunk.subarray(0, bytesRead), source.name);
      }
      try {
        writeAllSync(dstFd, chunk, bytesRead);
      } catch (error) {
        throw mapCopyDiskError(source.name, error);
      }
    }

    if (textDecoder) finalizeTextDecoder(textDecoder, source.name);

    fs.closeSync(dstFd);
    dstFd = undefined;
    publishStagedUploadSync(input.botId, source.name, stagingPath, destination, totalCopied);
    return buildDeliveryResult(input.botId, source.name, storedName, spec, totalCopied, destination);
  } catch (error) {
    if (dstFd !== undefined) {
      try {
        fs.closeSync(dstFd);
      } catch {
        /* ignore */
      }
    }
    if (stagingPath) removeQuietly(stagingPath);
    if (destination) removeQuietly(destination);
    throw error;
  } finally {
    fs.closeSync(srcFd);
  }
}

/**
 * Async counterpart of {@link prepareOutboundFile} used on the live server path so streaming a 1 GB video
 * into `uploads/` never blocks the Node event loop.
 */
export async function prepareOutboundFileAsync(input: PrepareOutboundFileInput): Promise<OutboundDelivery> {
  if (input.archived) {
    throw new OutboundFileError('archived', '这个会话已归档，不能再往里投递文件。请回到未归档的会话。');
  }
  const source = resolveOutboundSource(input.root, input.rawPath);
  const maxFileBytes = input.maxFileBytes ?? DEFAULT_OUTBOUND_MAX_FILE_BYTES;
  const maxRoundBytes = input.maxRoundBytes ?? roundMaxBytesFor(maxFileBytes);
  const spec = classifyOutboundExt(source.ext, source.name, maxFileBytes);

  let srcHandle: fs.promises.FileHandle;
  try {
    srcHandle = await fs.promises.open(source.path, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  } catch (error) {
    throw mapOpenSourceError(source.name, error);
  }

  let dstHandle: fs.promises.FileHandle | undefined;
  let destination = '';
  let stagingPath = '';
  try {
    const stat = await srcHandle.stat();
    if (!stat.isFile()) throw new OutboundFileError('not_regular', `「${source.name}」不是普通文件，不能投递。`);
    assertFileSizeWithinLimit(source.name, stat.size, spec.maxBytes);
    assertRoundQuota(input.round, stat.size, maxRoundBytes);

    const chunk = Buffer.allocUnsafe(Math.min(COPY_CHUNK_BYTES, Math.max(stat.size, HEADER_PROBE_BYTES)));
    const textDecoder = spec.magic ? undefined : new TextDecoder('utf-8', { fatal: true });

    const firstLen = await readInitialChunkAsync(srcHandle, chunk);
    assertFileSizeWithinLimit(source.name, firstLen, spec.maxBytes);
    assertRoundQuota(input.round, firstLen, maxRoundBytes);
    validateOutboundHeader(spec, chunk.subarray(0, Math.min(firstLen, HEADER_PROBE_BYTES)), source.name);
    if (textDecoder) {
      validateTextChunk(textDecoder, chunk.subarray(0, firstLen), source.name);
    }

    const dir = ensureDir(input.uploadsDir ?? botUploadsDir(input.botId));
    const storedName = randomStoredName(source.ext);
    const staged = stagingTargets(dir, storedName);
    destination = staged.destination;
    stagingPath = staged.stagingPath;
    try {
      dstHandle = await fs.promises.open(stagingPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL);
      await writeAllAsync(dstHandle, chunk, firstLen);
    } catch (error) {
      throw mapCopyDiskError(source.name, error);
    }

    let totalCopied = firstLen;
    let position = firstLen;

    while (true) {
      const { bytesRead } = await srcHandle.read(chunk, 0, chunk.length, position);
      if (bytesRead === 0) break;
      position += bytesRead;
      totalCopied += bytesRead;
      if (totalCopied > spec.maxBytes) {
        assertFileSizeWithinLimit(source.name, totalCopied, spec.maxBytes);
      }
      assertRoundQuota(input.round, totalCopied, maxRoundBytes);
      if (textDecoder) {
        validateTextChunk(textDecoder, chunk.subarray(0, bytesRead), source.name);
      }
      try {
        await writeAllAsync(dstHandle, chunk, bytesRead);
      } catch (error) {
        throw mapCopyDiskError(source.name, error);
      }
    }

    if (textDecoder) finalizeTextDecoder(textDecoder, source.name);

    await dstHandle.close();
    dstHandle = undefined;
    await publishStagedUploadAsync(input.botId, source.name, stagingPath, destination, totalCopied);
    return buildDeliveryResult(input.botId, source.name, storedName, spec, totalCopied, destination);
  } catch (error) {
    if (dstHandle !== undefined) {
      try {
        await dstHandle.close();
      } catch {
        /* ignore */
      }
    }
    if (stagingPath) removeQuietly(stagingPath);
    if (destination) removeQuietly(destination);
    throw error;
  } finally {
    await srcHandle.close();
  }
}

/**
 * Stream a file from a remote execution environment directly into `uploads/` in 1 MB chunks via
 * `env.openBinaryReader` (`noFollow: true`), avoiding multi-GB RAM spikes and the 2 GiB single-call cap of
 * `readBinaryFile`, and checking `archived` + round quota before transferring bytes across SSH.
 */
export async function prepareRemoteOutboundFileAsync(input: PrepareRemoteOutboundFileInput): Promise<OutboundDelivery> {
  if (input.archived) {
    throw new OutboundFileError('archived', '这个会话已归档，不能再往里投递文件。请回到未归档的会话。');
  }
  const maxFileBytes = input.maxFileBytes ?? DEFAULT_OUTBOUND_MAX_FILE_BYTES;
  const maxRoundBytes = input.maxRoundBytes ?? roundMaxBytesFor(maxFileBytes);
  const { shown, canonicalPath, name, ext, spec } = await resolveRemoteOutboundTarget({
    env: input.env,
    root: input.root,
    rawPath: input.rawPath,
    context: input.context,
    maxFileBytes,
  });

  if (typeof input.env.openBinaryReader !== 'function') {
    const source = await readRemoteOutboundSource({
      env: input.env,
      root: input.root,
      rawPath: input.rawPath,
      context: input.context,
      maxFileBytes,
    });
    return await prepareOutboundBytesAsync({
      botId: input.botId,
      archived: input.archived,
      round: input.round,
      uploadsDir: input.uploadsDir,
      source,
      maxFileBytes,
      maxRoundBytes,
    });
  }

  const opened = await input.env.openBinaryReader(canonicalPath, { noFollow: true }, input.context);
  if (opened.ok === false) {
    const code =
      opened.error.code === 'not_found'
        ? 'not_found'
        : opened.error.code === 'is_directory' || opened.error.code === 'invalid'
          ? 'not_regular'
          : 'not_found';
    throw new OutboundFileError(code, `读不到「${shown}」（${opened.error.message || opened.error.code}）。`);
  }

  const reader = opened.value;
  let dstHandle: fs.promises.FileHandle | undefined;
  let destination = '';
  let stagingPath = '';
  try {
    const info = await reader.info(input.context);
    if (info.ok === false) {
      throw new OutboundFileError('not_found', `读不到「${shown}」（${info.error.message || info.error.code}）。`);
    }
    if (info.value.kind !== 'file') {
      throw new OutboundFileError('not_regular', `「${shown}」不是普通文件（目录 / 设备 / FIFO 都不行）。`);
    }
    assertFileSizeWithinLimit(name, info.value.size, spec.maxBytes);
    assertRoundQuota(input.round, info.value.size, maxRoundBytes);

    const textDecoder = spec.magic ? undefined : new TextDecoder('utf-8', { fatal: true });
    const firstParts: Buffer[] = [];
    let firstLen = 0;
    let position = 0;
    const minInitial = Math.min(HEADER_PROBE_BYTES, info.value.size);

    while (firstLen < minInitial) {
      const want = Math.min(COPY_CHUNK_BYTES, Math.max(info.value.size - position, HEADER_PROBE_BYTES - firstLen));
      const read = await reader.read(position, want, input.context);
      if (read.ok === false) {
        throw new OutboundFileError('not_found', `读取「${shown}」失败（${read.error.message || read.error.code}），没有投递。`);
      }
      if (read.value.byteLength === 0) break;
      const piece = asBuffer(read.value);
      firstParts.push(piece);
      firstLen += piece.length;
      position += piece.length;
      if (firstLen > spec.maxBytes) {
        assertFileSizeWithinLimit(name, firstLen, spec.maxBytes);
      }
      assertRoundQuota(input.round, firstLen, maxRoundBytes);
    }

    assertFileSizeWithinLimit(name, firstLen, spec.maxBytes);
    const firstChunk = firstParts.length === 1 ? firstParts[0]! : Buffer.concat(firstParts, firstLen);
    validateOutboundHeader(spec, firstChunk.subarray(0, Math.min(firstLen, HEADER_PROBE_BYTES)), name);
    if (textDecoder) {
      validateTextChunk(textDecoder, firstChunk, name);
    }

    const dir = ensureDir(input.uploadsDir ?? botUploadsDir(input.botId));
    const storedName = randomStoredName(ext);
    const staged = stagingTargets(dir, storedName);
    destination = staged.destination;
    stagingPath = staged.stagingPath;
    try {
      dstHandle = await fs.promises.open(stagingPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL);
      await writeAllAsync(dstHandle, firstChunk, firstChunk.length);
    } catch (error) {
      throw mapCopyDiskError(name, error);
    }

    let totalCopied = firstLen;
    while (true) {
      const read = await reader.read(position, COPY_CHUNK_BYTES, input.context);
      if (read.ok === false) {
        throw new OutboundFileError('not_found', `读取「${shown}」失败（${read.error.message || read.error.code}），没有投递。`);
      }
      if (read.value.byteLength === 0) break;
      const piece = asBuffer(read.value);
      position += piece.length;
      totalCopied += piece.length;
      if (totalCopied > spec.maxBytes) {
        assertFileSizeWithinLimit(name, totalCopied, spec.maxBytes);
      }
      assertRoundQuota(input.round, totalCopied, maxRoundBytes);
      if (textDecoder) {
        validateTextChunk(textDecoder, piece, name);
      }
      try {
        await writeAllAsync(dstHandle, piece, piece.length);
      } catch (error) {
        throw mapCopyDiskError(name, error);
      }
    }

    if (textDecoder) finalizeTextDecoder(textDecoder, name);

    await dstHandle.close();
    dstHandle = undefined;
    await publishStagedUploadAsync(input.botId, name, stagingPath, destination, totalCopied);
    return buildDeliveryResult(input.botId, name, storedName, spec, totalCopied, destination);
  } catch (error) {
    if (dstHandle !== undefined) {
      try {
        await dstHandle.close();
      } catch {
        /* ignore */
      }
    }
    if (stagingPath) removeQuietly(stagingPath);
    if (destination) removeQuietly(destination);
    throw error;
  } finally {
    await reader.close(input.context);
  }
}

/**
 * The half after the bytes exist: type check, size check, magic check, round quota, copy into uploads.
 *
 * Split out for R-d/R-f, where the bytes come from the conversation's machine instead of this one: validation and
 * accounting must be the **same** code for both, or a remote delivery could skip the magic check or the quota.
 */
export function prepareOutboundBytes(input: PrepareOutboundBytesInput): OutboundDelivery {
  const { source } = input;
  if (input.archived) {
    throw new OutboundFileError('archived', '这个会话已归档，不能再往里投递文件。请回到未归档的会话。');
  }
  const maxFileBytes = input.maxFileBytes ?? DEFAULT_OUTBOUND_MAX_FILE_BYTES;
  const maxRoundBytes = input.maxRoundBytes ?? roundMaxBytesFor(maxFileBytes);
  const spec = classifyOutboundExt(source.ext, source.name, maxFileBytes);
  assertFileSizeWithinLimit(source.name, source.bytes.length, spec.maxBytes);
  validateOutboundContent(spec, source.bytes, source.name);
  assertRoundQuota(input.round, source.bytes.length, maxRoundBytes);

  const dir = ensureDir(input.uploadsDir ?? botUploadsDir(input.botId));
  const storedName = randomStoredName(source.ext);
  const { destination, stagingPath } = stagingTargets(dir, storedName);
  try {
    fs.writeFileSync(stagingPath, source.bytes, { flag: 'wx' });
    publishStagedUploadSync(input.botId, source.name, stagingPath, destination, source.bytes.length);
  } catch (error) {
    // A half-written copy must not stay behind: the caller reports the failure and writes no entry.
    removeQuietly(stagingPath);
    removeQuietly(destination);
    throw mapCopyDiskError(source.name, error);
  }
  return buildDeliveryResult(input.botId, source.name, storedName, spec, source.bytes.length, destination);
}

/** Async counterpart of {@link prepareOutboundBytes} so large in-memory writes do not block the event loop. */
export async function prepareOutboundBytesAsync(input: PrepareOutboundBytesInput): Promise<OutboundDelivery> {
  const { source } = input;
  if (input.archived) {
    throw new OutboundFileError('archived', '这个会话已归档，不能再往里投递文件。请回到未归档的会话。');
  }
  const maxFileBytes = input.maxFileBytes ?? DEFAULT_OUTBOUND_MAX_FILE_BYTES;
  const maxRoundBytes = input.maxRoundBytes ?? roundMaxBytesFor(maxFileBytes);
  const spec = classifyOutboundExt(source.ext, source.name, maxFileBytes);
  assertFileSizeWithinLimit(source.name, source.bytes.length, spec.maxBytes);
  validateOutboundContent(spec, source.bytes, source.name);
  assertRoundQuota(input.round, source.bytes.length, maxRoundBytes);

  const dir = ensureDir(input.uploadsDir ?? botUploadsDir(input.botId));
  const storedName = randomStoredName(source.ext);
  const { destination, stagingPath } = stagingTargets(dir, storedName);
  try {
    await fs.promises.writeFile(stagingPath, source.bytes, { flag: 'wx' });
    await publishStagedUploadAsync(input.botId, source.name, stagingPath, destination, source.bytes.length);
  } catch (error) {
    removeQuietly(stagingPath);
    removeQuietly(destination);
    throw mapCopyDiskError(source.name, error);
  }
  return buildDeliveryResult(input.botId, source.name, storedName, spec, source.bytes.length, destination);
}

/** Best-effort rollback of a copy. A failure is logged by the caller and leaves an orphan, never an entry. */
export function removeQuietly(target: string): boolean {
  try {
    fs.unlinkSync(target);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'ENOENT';
  }
}

export interface BotFileEntryInput {
  caption?: string;
  delivery: Pick<OutboundDelivery, 'displayName' | 'kind' | 'url' | 'bytes'>;
  at: number;
}

/** The `data` payload of an `app.bot-file` entry, shaped so it is a valid `JsonValue` for the harness. */
export interface BotFileData {
  [key: string]: JsonValue;
}

/**
 * The submission that carries the delivery into the transcript.
 *
 * `type: 'write'` + an entry with **only** `kind` and `data`: pi-durable's `isDisplayOnly` sends such a write
 * straight to storage and settles it `done` without appending a user message, which is what keeps the file out of
 * the model context. No `model`, no `head`, no `edits` — any of those would make it a context entry.
 */
export function botFileSubmission(
  input: BotFileEntryInput,
): { type: 'write'; entry: { kind: string; data: BotFileData } } {
  const caption = input.caption?.trim();
  const data: BotFileData = {
    attachments: [
      {
        name: input.delivery.displayName,
        kind: input.delivery.kind,
        url: input.delivery.url,
        bytes: input.delivery.bytes,
      },
    ],
    at: input.at,
  };
  if (caption) data.text = caption.slice(0, 500);
  return { type: 'write', entry: { kind: 'app.bot-file', data } };
}

/** The tool result. Name, type and size — no base64, no body, no absolute path. */
export function describeDelivery(delivery: Pick<OutboundDelivery, 'displayName' | 'ext' | 'kind' | 'bytes'>): string {
  const label =
    TYPE_LABELS.get(delivery.ext) ??
    (delivery.kind === 'image' ? '图片' : delivery.kind === 'video' ? '视频' : `${delivery.ext.replace('.', '').toUpperCase()} 文件`);
  return `已投递 ${delivery.displayName}（${label}，${formatBytes(delivery.bytes)}）`;
}

/** Audit detail: result code, extension, size, display name. Never the absolute path, never the content. */
export function auditDetail(input: {
  code: OutboundCode;
  ext?: string;
  bytes?: number;
  displayName?: string;
}): string {
  const parts = [`code=${input.code}`];
  if (input.ext) parts.push(`ext=${input.ext}`);
  if (typeof input.bytes === 'number') parts.push(`bytes=${input.bytes}`);
  if (input.displayName) parts.push(`name=${input.displayName}`);
  return parts.join(' ');
}

// --------------------------------------------------------------------- deletion (D115)

/**
 * Entry kind that records "attachment `index` of entry `targetEntryId` was removed by the user".
 *
 * A separate entry rather than an edit of the delivery, because storage does not hand out edits: `EntryRecord`
 * is immutable and `submit()` only appends, so the *only* way to change what a message shows is to append
 * something a reader consults. See D115 for why that is the better shape anyway — history stays append-only.
 */
export const BOT_FILE_REMOVED_KIND = 'app.bot-file-removed';

export interface BotFileRemovedData {
  [key: string]: JsonValue;
}

/** The tombstone's payload: which delivery, which of its attachments, and what it was called. */
export function botFileRemovedSubmission(input: {
  targetEntryId: string;
  index: number;
  name: string;
  storedName: string;
  at: number;
}): { type: 'write'; entry: { kind: string; data: BotFileRemovedData } } {
  // Display-only again (`kind` + `data`): the removal must not enter the model context, and it must not re-run
  // the conversation — it is a UI/audit fact, not something the model has to read.
  return {
    type: 'write',
    entry: {
      kind: BOT_FILE_REMOVED_KIND,
      data: {
        targetEntryId: String(input.targetEntryId),
        index: input.index,
        name: input.name,
        storedName: input.storedName,
        at: input.at,
      },
    },
  };
}

/** Read a tombstone back. Anything malformed is ignored: a hand-written record must not break rendering. */
export function parseBotFileRemoved(data: unknown):
  | { targetEntryId: string; index: number; name: string; storedName: string }
  | undefined {
  if (!data || typeof data !== 'object') return undefined;
  const raw = data as { targetEntryId?: unknown; index?: unknown; name?: unknown; storedName?: unknown };
  const targetEntryId = typeof raw.targetEntryId === 'number' ? String(raw.targetEntryId) : raw.targetEntryId;
  if (typeof targetEntryId !== 'string' || !targetEntryId) return undefined;
  const index = typeof raw.index === 'number' ? raw.index : Number(raw.index);
  if (!Number.isSafeInteger(index) || index < 0) return undefined;
  return {
    targetEntryId,
    index,
    name: typeof raw.name === 'string' ? raw.name : '',
    storedName: typeof raw.storedName === 'string' ? raw.storedName : '',
  };
}
