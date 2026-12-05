import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Context } from '@earendil-works/chord/context';
import type { ExecutionEnv } from '@earendil-works/pi-durable/env';
import { botUploadsDir, ensureDir } from '../../config.js';
import {
  DEFAULT_OUTBOUND_MAX_FILE_BYTES,
  OutboundFileError,
  classifyOutboundExt,
  roundMaxBytesFor,
  validateOutboundContent,
  validateOutboundHeader,
  type OutboundKind,
  type OutboundSpec,
} from '../outbound-specs.js';
import { STAGING_DIRNAME, STAGING_UPLOAD_SUFFIX, invalidateUploadsIndex } from '../uploads-gc.js';
import {
  COPY_CHUNK_BYTES,
  HEADER_PROBE_BYTES,
  asBuffer,
  assertFileSizeWithinLimit,
  finalizeTextDecoder,
  mapCopyDiskError,
  mapOpenSourceError,
  validateTextChunk,
} from './internal.js';
import { assertRoundQuota, type RoundUsage } from './quota.js';
import {
  readRemoteOutboundSource,
  resolveOutboundSource,
  resolveRemoteOutboundTarget,
  type OutboundSourceBytes,
} from './resolve.js';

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
