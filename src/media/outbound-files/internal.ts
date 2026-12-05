import path from 'node:path';
import { OutboundFileError, formatBytes } from '../outbound-specs.js';

/** Chunk size for streaming local copies (1 MB) so 1 GB+ videos never buffer whole-file in RAM. */
const COPY_CHUNK_BYTES = 1024 * 1024;

/** Header bytes read before copying; 512 bytes covers every magic signature (including tar at offset 257). */
const HEADER_PROBE_BYTES = 512;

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

function asBuffer(bytes: Uint8Array): Buffer {
  return Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

export {
  COPY_CHUNK_BYTES,
  HEADER_PROBE_BYTES,
  asBuffer,
  assertFileSizeWithinLimit,
  echoPath,
  finalizeTextDecoder,
  mapCopyDiskError,
  mapOpenSourceError,
  validateTextChunk,
};
