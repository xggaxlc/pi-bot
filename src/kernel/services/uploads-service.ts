import fs from 'node:fs';
import path from 'node:path';
import type { Context } from '@earendil-works/chord/context';
import type { ExecutionEnv } from '@earendil-works/pi-durable/env';
import { botHome } from '../../config.js';
import { isSafeBotId } from '../../domain/trash.js';
import { moveUploadsToTrash, type MoveUploadsToTrashResult, type UploadForTrash } from '../../domain/uploads-trash.js';
import { detectExtendedImageMimeType } from '../../media/image-process.js';
import {
  modelContent,
  resolveUpload,
  storeAttachments,
  type IncomingFile,
  type SavedAttachment,
  type StoreAttachmentOptions,
  type UserContent,
} from '../../media/inbound-attachments.js';
import {
  DEFAULT_OUTBOUND_MAX_FILE_BYTES,
  OutboundFileError,
  classifyOutboundExt,
  readRemoteOutboundSource,
  resolveOutboundSource,
  validateOutboundContent,
  type OutboundKind,
} from '../../media/outbound-files/index.js';
import { resolveRemoteOutboundTarget } from '../../media/outbound-files/resolve.js';
import { listBotUploads as listBotUploadsImpl, type UploadEntry } from '../../media/uploads-gc.js';

export { OutboundFileError };

const REMOTE_READ_CHUNK_BYTES = 1024 * 1024;
const LOCAL_READ_CHUNK_BYTES = 1024 * 1024;

export interface DetectedImageMime {
  mime: string;
  ext: string;
}

export interface KernelReadOutboundFileInput {
  botId: string;
  rawPath: string;
  root?: string;
  remote?: {
    env: ExecutionEnv;
    root: string;
    context: Context;
  };
  maxBytes?: number;
  allowedKinds?: readonly OutboundKind[];
}

export interface KernelOutboundFileResult {
  name: string;
  ext: string;
  mime: string;
  kind: OutboundKind;
  bytes: Buffer;
}

function asBuffer(bytes: Uint8Array): Buffer {
  return Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function asciiAt(bytes: Uint8Array, from: number, text: string): boolean {
  if (bytes.length < from + text.length) return false;
  for (let i = 0; i < text.length; i += 1) {
    if (bytes[from + i] !== text.charCodeAt(i)) return false;
  }
  return true;
}

function assertAllowedKind(kind: OutboundKind, allowedKinds: readonly OutboundKind[] | undefined, displayName: string): void {
  if (allowedKinds && !allowedKinds.includes(kind)) {
    throw new OutboundFileError(
      'type_not_allowed',
      `不允许的文件类别「${kind}」（${displayName}），允许：${allowedKinds.join(', ')}`,
    );
  }
}

async function readLocalOutboundFile(
  root: string,
  rawPath: string,
  maxBytes: number,
  allowedKinds?: readonly OutboundKind[],
): Promise<KernelOutboundFileResult> {
  const source = resolveOutboundSource(root, rawPath);
  const spec = classifyOutboundExt(source.ext, source.name, maxBytes);
  assertAllowedKind(spec.kind, allowedKinds, source.name);
  if (source.size > maxBytes) {
    throw new OutboundFileError('too_large', `「${source.name}」超过大小上限（${maxBytes} 字节），不能读取。`);
  }

  let handle: fs.promises.FileHandle;
  try {
    handle = await fs.promises.open(source.path, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ELOOP') throw new OutboundFileError('symlink', `「${source.name}」是符号链接，不能投递。`);
    if (code === 'ENOENT') throw new OutboundFileError('not_found', `文件不存在：${source.name}`);
    throw new OutboundFileError('not_regular', `打不开文件「${source.name}」，不能读取。`);
  }

  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new OutboundFileError('not_regular', `「${source.name}」不是普通文件，不能投递。`);
    if (stat.size === 0) throw new OutboundFileError('empty_file', `「${source.name}」是空文件，不能投递。`);
    if (stat.size > maxBytes) {
      throw new OutboundFileError('too_large', `「${source.name}」超过大小上限（${maxBytes} 字节），不能读取。`);
    }

    const chunks: Buffer[] = [];
    let total = 0;
    while (true) {
      const toRead = Math.min(LOCAL_READ_CHUNK_BYTES, maxBytes - total + 1);
      const chunk = Buffer.allocUnsafe(toRead);
      const { bytesRead } = await handle.read(chunk, 0, toRead, total);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) {
        throw new OutboundFileError('too_large', `「${source.name}」超过大小上限（${maxBytes} 字节），不能读取。`);
      }
      chunks.push(bytesRead === chunk.length ? chunk : chunk.subarray(0, bytesRead));
    }
    if (total === 0) throw new OutboundFileError('empty_file', `「${source.name}」是空文件，不能投递。`);
    const bytes = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
    validateOutboundContent(spec, bytes, source.name);
    return {
      name: source.name,
      ext: spec.ext,
      mime: spec.mime,
      kind: spec.kind,
      bytes,
    };
  } finally {
    await handle.close();
  }
}

async function readRemoteOutboundFile(
  remote: NonNullable<KernelReadOutboundFileInput['remote']>,
  rawPath: string,
  maxBytes: number,
  allowedKinds?: readonly OutboundKind[],
): Promise<KernelOutboundFileResult> {
  const target = await resolveRemoteOutboundTarget({
    env: remote.env,
    root: remote.root,
    rawPath,
    context: remote.context,
    maxFileBytes: maxBytes,
  });
  assertAllowedKind(target.spec.kind, allowedKinds, target.name);

  if (typeof remote.env.openBinaryReader !== 'function') {
    const source = await readRemoteOutboundSource({
      env: remote.env,
      root: remote.root,
      rawPath,
      context: remote.context,
      maxFileBytes: maxBytes,
    });
    if (source.bytes.length === 0) {
      throw new OutboundFileError('empty_file', `「${source.name}」是空文件，不能投递。`);
    }
    if (source.bytes.length > maxBytes) {
      throw new OutboundFileError('too_large', `「${source.name}」超过大小上限（${maxBytes} 字节），不能读取。`);
    }
    validateOutboundContent(target.spec, source.bytes, source.name);
    return {
      name: source.name,
      ext: target.ext,
      mime: target.spec.mime,
      kind: target.spec.kind,
      bytes: source.bytes,
    };
  }

  const opened = await remote.env.openBinaryReader(target.canonicalPath, { noFollow: true }, remote.context);
  if (opened.ok === false) {
    throw new OutboundFileError('not_found', `读不到「${target.shown}」（${opened.error.message || opened.error.code}）。`);
  }
  const reader = opened.value;
  try {
    const info = await reader.info(remote.context);
    if (info.ok === false) {
      throw new OutboundFileError('not_found', `读不到「${target.shown}」（${info.error.message || info.error.code}）。`);
    }
    if (info.value.kind !== 'file') {
      throw new OutboundFileError('not_regular', `「${target.shown}」不是普通文件，不能投递。`);
    }
    if (info.value.size === 0) {
      throw new OutboundFileError('empty_file', `「${target.name}」是空文件，不能投递。`);
    }
    if (info.value.size > maxBytes) {
      throw new OutboundFileError('too_large', `「${target.name}」超过大小上限（${maxBytes} 字节），不能读取。`);
    }

    const chunks: Buffer[] = [];
    let total = 0;
    while (true) {
      const read = await reader.read(total, REMOTE_READ_CHUNK_BYTES, remote.context);
      if (read.ok === false) {
        throw new OutboundFileError('not_found', `读取「${target.shown}」失败（${read.error.message || read.error.code}）。`);
      }
      if (read.value.byteLength === 0) break;
      const chunk = asBuffer(read.value);
      total += chunk.length;
      if (total > maxBytes) {
        throw new OutboundFileError('too_large', `「${target.name}」超过大小上限（${maxBytes} 字节），不能读取。`);
      }
      chunks.push(chunk);
    }
    if (total === 0) throw new OutboundFileError('empty_file', `「${target.name}」是空文件，不能投递。`);
    const bytes = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
    validateOutboundContent(target.spec, bytes, target.name);
    return {
      name: target.name,
      ext: target.ext,
      mime: target.spec.mime,
      kind: target.spec.kind,
      bytes,
    };
  } finally {
    await reader.close(remote.context);
  }
}

/**
 * Generic uploads & validated outbound-file service for Cordis Kernel Plugins (`ctx.uploads`).
 *
 * Wraps the existing core security modules (`inbound-attachments`, `outbound-files`,
 * `uploads-trash`, `image-process`, `uploads-gc`) so plugins reuse the exact same containment,
 * `O_NOFOLLOW`, `path-normalize`, remote `openBinaryReader`, and magic-byte boundaries.
 */
export class KernelUploadsService {
  async storeInboundAttachments(
    botId: string,
    files: IncomingFile[],
    options?: StoreAttachmentOptions,
  ): Promise<SavedAttachment[]> {
    if (!isSafeBotId(botId)) {
      throw new Error(`Invalid botId: '${botId}'`);
    }
    return await storeAttachments(botId, files, options);
  }

  buildNativeContent(text: string, saved: readonly SavedAttachment[]): UserContent {
    return modelContent(text, [...saved]).content;
  }

  trashBotUploads(botId: string, storedNames: readonly string[]): MoveUploadsToTrashResult {
    if (!isSafeBotId(botId)) {
      return { moved: [], missing: [], failed: [{ botId, storedName: '', error: 'Invalid botId' }] };
    }
    const batch: UploadForTrash[] = [];
    const missing: string[] = [];
    const failed: MoveUploadsToTrashResult['failed'] = [];
    for (const rawName of storedNames) {
      const base = path.basename(rawName);
      const resolved = resolveUpload(botId, base);
      if (!resolved || base !== rawName) {
        failed.push({ botId, storedName: rawName, error: '路径段不合法' });
        continue;
      }
      try {
        const stat = fs.lstatSync(resolved);
        if (!stat.isFile()) {
          failed.push({ botId, storedName: base, error: '不是普通文件' });
          continue;
        }
        batch.push({ botId, storedName: base, path: resolved, bytes: stat.size });
      } catch {
        missing.push(base);
      }
    }
    if (batch.length === 0) return { moved: [], missing, failed };
    const res = moveUploadsToTrash(batch);
    return {
      moved: res.moved,
      missing: [...missing, ...res.missing],
      failed: [...failed, ...res.failed],
    };
  }

  uploadPath(botId: string, storedName: string): string | undefined {
    if (!isSafeBotId(botId)) return undefined;
    return resolveUpload(botId, storedName);
  }

  uploadUrl(botId: string, storedName: string): string {
    if (!isSafeBotId(botId)) {
      throw new Error(`Invalid botId: '${botId}'`);
    }
    if (!resolveUpload(botId, storedName)) {
      throw new Error(`Invalid upload storedName: '${storedName}'`);
    }
    return `/api/bots/${encodeURIComponent(botId)}/uploads/${encodeURIComponent(storedName)}`;
  }

  listBotUploads(botId: string): UploadEntry[] {
    if (!isSafeBotId(botId)) return [];
    return listBotUploadsImpl(botId);
  }

  detectImageMime(bytes: Uint8Array): DetectedImageMime | undefined {
    if (
      bytes.length >= 8 &&
      bytes[0] === 0x89 &&
      asciiAt(bytes, 1, 'PNG\r\n') &&
      bytes[6] === 0x1a &&
      bytes[7] === 0x0a
    ) {
      return { mime: 'image/png', ext: '.png' };
    }
    if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
      return { mime: 'image/jpeg', ext: '.jpg' };
    }
    if (asciiAt(bytes, 0, 'GIF87a') || asciiAt(bytes, 0, 'GIF89a')) {
      return { mime: 'image/gif', ext: '.gif' };
    }
    if (asciiAt(bytes, 0, 'RIFF') && asciiAt(bytes, 8, 'WEBP')) {
      return { mime: 'image/webp', ext: '.webp' };
    }
    if (asciiAt(bytes, 0, 'BM') && bytes.length >= 26) {
      return { mime: 'image/bmp', ext: '.bmp' };
    }
    const extended = detectExtendedImageMimeType(bytes.subarray(0, 16));
    return extended ? { mime: extended, ext: `.${extended.slice('image/'.length)}` } : undefined;
  }

  async readOutboundFile(input: KernelReadOutboundFileInput): Promise<KernelOutboundFileResult> {
    if (!isSafeBotId(input.botId)) {
      throw new OutboundFileError('outside_root', `无效的 Bot 标识：${input.botId}`);
    }
    const maxBytes =
      typeof input.maxBytes === 'number' && Number.isFinite(input.maxBytes) && input.maxBytes > 0
        ? Math.floor(input.maxBytes)
        : DEFAULT_OUTBOUND_MAX_FILE_BYTES;
    if (input.remote) {
      return await readRemoteOutboundFile(input.remote, input.rawPath, maxBytes, input.allowedKinds);
    }
    const root = input.root ?? botHome(input.botId);
    return await readLocalOutboundFile(root, input.rawPath, maxBytes, input.allowedKinds);
  }
}
