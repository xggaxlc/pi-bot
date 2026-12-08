import fs from 'node:fs';
import path from 'node:path';
import { createStreamRedactor } from '../../domain/secrets.js';
import { ensureDir } from '../../config.js';

export const MAX_BG_JOB_LOG_BYTES = 20 * 1024 * 1024;
export const TAIL_PREVIEW_MAX_BYTES = 2048;
export const DEFAULT_LOG_READ_BYTES = 16 * 1024;
export const MAX_LOG_READ_BYTES = 64 * 1024;

const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const CAP_NOTICE = '\n[日志已达 20MB 上限，后续输出仅保留尾部摘要]\n';

/** Advance past UTF-8 continuation bytes (`10xxxxxx`) after slicing the start of a Buffer. */
function sliceBufferUtf8Tail(buf: Buffer, maxBytes: number): Buffer {
  if (buf.length <= maxBytes) return buf;
  let start = buf.length - maxBytes;
  while (start < buf.length && (buf[start]! & 0xc0) === 0x80) {
    start += 1;
  }
  return buf.subarray(start);
}

/** Trim incomplete leading UTF-8 continuation bytes when reading from a mid-file byte offset. */
function decodeUtf8FromOffset(buf: Buffer, offset: number): { text: string; byteShift: number } {
  if (offset <= 0 || buf.length === 0) {
    return { text: buf.toString('utf8'), byteShift: 0 };
  }
  let shift = 0;
  while (shift < buf.length && (buf[shift]! & 0xc0) === 0x80) {
    shift += 1;
  }
  return { text: buf.subarray(shift).toString('utf8'), byteShift: shift };
}

/** Return length excluding an incomplete trailing UTF-8 sequence when a read stops mid-file. */
function trimIncompleteUtf8TailLen(buf: Buffer): number {
  const len = buf.length;
  if (len === 0 || (buf[len - 1]! & 0x80) === 0) return len;
  let i = len - 1;
  let continuations = 0;
  while (i >= 0 && continuations < 3 && (buf[i]! & 0xc0) === 0x80) {
    continuations += 1;
    i -= 1;
  }
  if (i < 0) return len;
  const lead = buf[i]!;
  let expected = 0;
  if ((lead & 0xe0) === 0xc0) expected = 2;
  else if ((lead & 0xf0) === 0xe0) expected = 3;
  else if ((lead & 0xf8) === 0xf0) expected = 4;
  else return len;
  return len - i < expected && i > 0 ? i : len;
}

export interface JobLogWriter {
  push(chunk: string): void;
  tailPreview(): string;
  stats(): { outputBytes: number; truncated: boolean };
  close(): void;
}

export function createJobLogWriter(logPath: string, needles: readonly string[]): JobLogWriter {
  ensureDir(path.dirname(logPath));
  let fd: number | undefined = fs.openSync(
    logPath,
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | O_NOFOLLOW,
    0o600,
  );
  let outputBytes = 0;
  let writtenBytes = 0;
  let capped = false;
  let closed = false;
  let tailBuf = Buffer.alloc(0);

  const appendTail = (chunkBuf: Buffer) => {
    if (chunkBuf.length === 0) return;
    if (chunkBuf.length >= TAIL_PREVIEW_MAX_BYTES) {
      tailBuf = Buffer.from(sliceBufferUtf8Tail(chunkBuf, TAIL_PREVIEW_MAX_BYTES));
      return;
    }
    const merged = Buffer.concat([tailBuf, chunkBuf]);
    tailBuf = merged.length > TAIL_PREVIEW_MAX_BYTES ? Buffer.from(sliceBufferUtf8Tail(merged, TAIL_PREVIEW_MAX_BYTES)) : merged;
  };

  const writeSafe = (buf: Buffer) => {
    if (fd === undefined || buf.length === 0) return;
    try {
      let written = 0;
      while (written < buf.length) {
        written += fs.writeSync(fd, buf, written, buf.length - written, null);
      }
    } catch {
      // Best-effort log persistence: never crash the job or server on disk write error.
    }
  };

  const redactor = createStreamRedactor(needles, (clean) => {
    if (!clean) return;
    const buf = Buffer.from(clean, 'utf8');
    outputBytes += buf.length;
    appendTail(buf);
    if (capped || fd === undefined) return;
    const remaining = MAX_BG_JOB_LOG_BYTES - writtenBytes;
    if (remaining <= 0) {
      capped = true;
      writeSafe(Buffer.from(CAP_NOTICE, 'utf8'));
      return;
    }
    if (buf.length <= remaining) {
      writeSafe(buf);
      writtenBytes += buf.length;
    } else {
      let cut = remaining;
      while (cut > 0 && (buf[cut]! & 0xc0) === 0x80) {
        cut -= 1;
      }
      if (cut > 0) {
        writeSafe(buf.subarray(0, cut));
        writtenBytes += cut;
      }
      capped = true;
      writeSafe(Buffer.from(CAP_NOTICE, 'utf8'));
    }
  });

  return {
    push(chunk: string) {
      if (closed || !chunk) return;
      redactor.push(chunk);
    },
    tailPreview() {
      return tailBuf.toString('utf8');
    },
    stats() {
      return { outputBytes, truncated: capped };
    },
    close() {
      if (closed) return;
      closed = true;
      try {
        redactor.flush();
      } catch {
        // ignore
      }
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore
        }
        fd = undefined;
      }
    },
  };
}

export function readJobLogSlice(
  logPath: string,
  options: {
    offsetBytes?: number;
    maxBytes?: number;
    tail?: boolean;
    tailLines?: number;
  } = {},
): { content: string; totalBytes: number; offsetBytes: number; truncated: boolean } {
  if (!logPath) {
    return { content: '', totalBytes: 0, offsetBytes: 0, truncated: false };
  }
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(logPath);
  } catch {
    return { content: '', totalBytes: 0, offsetBytes: 0, truncated: false };
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    return { content: '', totalBytes: 0, offsetBytes: 0, truncated: false };
  }
  const totalBytes = stat.size;
  if (totalBytes <= 0) {
    return { content: '', totalBytes: 0, offsetBytes: 0, truncated: false };
  }

  const maxBytes = Math.max(
    256,
    Math.min(
      MAX_LOG_READ_BYTES,
      typeof options.maxBytes === 'number' && Number.isFinite(options.maxBytes)
        ? Math.trunc(options.maxBytes)
        : DEFAULT_LOG_READ_BYTES,
    ),
  );

  const useOffset =
    options.tail !== true &&
    typeof options.offsetBytes === 'number' &&
    Number.isFinite(options.offsetBytes) &&
    options.offsetBytes >= 0;

  let readOffset = useOffset ? Math.min(totalBytes, Math.trunc(options.offsetBytes!)) : Math.max(0, totalBytes - maxBytes);
  const toRead = Math.min(maxBytes, totalBytes - readOffset);
  if (toRead <= 0) {
    return { content: '', totalBytes, offsetBytes: readOffset, truncated: false };
  }

  let fd: number | undefined;
  try {
    fd = fs.openSync(logPath, fs.constants.O_RDONLY | O_NOFOLLOW);
    const buf = Buffer.allocUnsafe(toRead);
    let bytesRead = 0;
    while (bytesRead < toRead) {
      const n = fs.readSync(fd, buf, bytesRead, toRead - bytesRead, readOffset + bytesRead);
      if (n <= 0) break;
      bytesRead += n;
    }
    const slice = buf.subarray(0, bytesRead);
    const decoded = decodeUtf8FromOffset(slice, readOffset);
    readOffset += decoded.byteShift;
    let body = slice.subarray(decoded.byteShift);
    let truncated = useOffset ? readOffset + body.length < totalBytes : readOffset > 0;
    if (useOffset && truncated && body.length > 0) {
      const cleanLen = trimIncompleteUtf8TailLen(body);
      if (cleanLen < body.length) {
        body = body.subarray(0, cleanLen);
        truncated = readOffset + body.length < totalBytes;
      }
    }
    let content = body.toString('utf8');

    if (!useOffset && typeof options.tailLines === 'number' && Number.isFinite(options.tailLines) && options.tailLines > 0) {
      const limitLines = Math.trunc(options.tailLines);
      const lines = content.split(/\r?\n/);
      // Preserve trailing newline semantics cleanly: if last element is '', drop only when > limitLines + 1.
      const hasTrailingEmpty = lines.length > 1 && lines[lines.length - 1] === '';
      const effectiveLines = hasTrailingEmpty ? lines.slice(0, -1) : lines;
      if (effectiveLines.length > limitLines) {
        const sliced = effectiveLines.slice(-limitLines);
        content = hasTrailingEmpty ? `${sliced.join('\n')}\n` : sliced.join('\n');
        truncated = true;
      }
    }

    return { content, totalBytes, offsetBytes: readOffset, truncated };
  } catch {
    return { content: '', totalBytes, offsetBytes: 0, truncated: false };
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

export function safeUnlinkJobLog(logPath: string): void {
  if (!logPath) return;
  try {
    fs.rmSync(logPath, { force: true });
  } catch {
    // ignore
  }
}
