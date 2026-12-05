import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { botUploadsDir, ensureDir } from '../../config.js';
import { moveUploadsToTrash, type UploadForTrash } from '../../domain/uploads-trash.js';
import { MAX_IMAGE_BYTES } from '../image-process.js';
import {
  STAGING_UPLOAD_STALE_MS,
  invalidateUploadsIndex,
  stagingDirOf,
  uploadsGcPolicy,
  uploadsUsage,
} from '../uploads-gc.js';
import { MAX_ATTACHMENTS, MAX_TOTAL_ATTACHMENTS_BYTES, TEXT_PROBE_BYTES } from './constants.js';
import { classify, imageFileName, isUtf8TextProbe, preClassify, processInboundImage, uniqueName } from './classify.js';
import { AttachmentError, AttachmentQuotaError } from './errors.js';
import {
  batchTotalLimitMessage,
  emptyAttachmentMessage,
  formatLimitLabel,
  oversizedAttachmentMessage,
  resolveFileLimits,
  unsupportedAttachmentMessage,
} from './internal.js';
import type { IncomingFile, SavedAttachment, StagedUploadMeta, StoreAttachmentOptions } from './types.js';
import { isValidStageId } from './uploads.js';

/**
 * Save attachments under the bot's uploads directory and build the model message.
 * Images are downsampled/compressed via sharp if needed and inlined. Text and documents are only paths, so large files do not stay in context.
 */
export async function storeAttachments(
  botId: string,
  files: IncomingFile[],
  options?: StoreAttachmentOptions,
): Promise<SavedAttachment[]> {
  if (files.length > MAX_ATTACHMENTS) {
    throw new AttachmentError(`一次最多 ${MAX_ATTACHMENTS} 个文件。`);
  }
  const limits = resolveFileLimits(options);
  const dir = ensureDir(botUploadsDir(botId));
  const saved: SavedAttachment[] = [];
  let totalBytes = 0;

  try {
    for (const file of files) {
      const kind = classify(file, limits.maxTextBytes);
      if (!kind) {
        throw new AttachmentError(unsupportedAttachmentMessage(file.name));
      }
      if (file.bytes.length === 0) throw new AttachmentError(emptyAttachmentMessage(file.name));

      let finalBytes = file.bytes;
      let finalMime = kind.mime;

      if (kind.kind === 'text') {
        if (file.bytes.length > limits.maxTextBytes) {
          throw new AttachmentError(oversizedAttachmentMessage(file.name, limits.maxTextBytes));
        }
        if (!isUtf8TextProbe(file.bytes, TEXT_PROBE_BYTES, file.bytes.length)) {
          throw new AttachmentError(`「${file.name}」不是文本文件。`);
        }
      } else if (kind.kind === 'image') {
        if (file.bytes.length > limits.maxImageInputBytes) {
          throw new AttachmentError(oversizedAttachmentMessage(file.name, limits.maxImageInputBytes));
        }
        const processed = await processInboundImage(file.name, kind.mime, file.bytes);
        finalBytes = processed.bytes;
        finalMime = processed.mime;
        if (finalBytes.length > MAX_IMAGE_BYTES) {
          throw new AttachmentError(`「${file.name}」压缩后仍超过 ${formatLimitLabel(MAX_IMAGE_BYTES)}，请缩小后再发。`);
        }
      } else if (kind.kind === 'file') {
        if (file.bytes.length > limits.maxDocumentBytes) {
          throw new AttachmentError(oversizedAttachmentMessage(file.name, limits.maxDocumentBytes));
        }
      }

      totalBytes += finalBytes.length;
      if (totalBytes > limits.maxTotalBytes) {
        throw new AttachmentError(batchTotalLimitMessage(limits.maxTotalBytes));
      }

      const storedName = uniqueName(dir, imageFileName(file.name, { ...kind, mime: finalMime }), kind.ext);
      const full = path.join(dir, storedName);
      fs.writeFileSync(full, finalBytes);
      saved.push({
        name: file.name || storedName,
        storedName,
        kind: kind.kind,
        mime: finalMime,
        bytes: finalBytes.length,
        path: full,
        data: kind.kind === 'image' ? finalBytes.toString('base64') : undefined,
      });
    }
  } catch (error) {
    for (const item of saved) {
      fs.rmSync(item.path, { force: true });
    }
    throw error;
  }

  if (saved.length > 0) {
    storageGeneration += 1;
    invalidateUploadsIndex(botId);
  }
  return saved;
}

const activeStagingBytes = new Map<string, number>();
const activeStagingCountByBot = new Map<string, number>();
let storageGeneration = 0;

function sumActiveStagingBytes(): number {
  let total = 0;
  for (const bytes of activeStagingBytes.values()) total += bytes;
  return total;
}

function measureStoredBytesExcludingActive(botIds: readonly string[]): number {
  let total = uploadsUsage(botIds).totalBytes;
  for (const id of botIds) {
    const stageDir = stagingDirOf(botUploadsDir(id));
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(stageDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const full = path.resolve(stageDir, entry.name);
      if (activeStagingBytes.has(full)) continue;
      try {
        const stat = fs.lstatSync(full);
        if (stat.isFile()) total += stat.size;
      } catch {
        // ignore concurrent deletion
      }
    }
  }
  return total;
}

/**
 * 清扫各 Bot `.staging/` 里超时的入站暂存（`.part` / `.meta.json`）。
 * 统一经 {@link moveUploadsToTrash}（`origin: 'staging'`）移入两级回收站，避免与 `UploadsGc` 出现一删一移两条口径（D180 / D261）。
 */
export function reapExpiredInboundStaging(botIds: readonly string[], now = Date.now()): number {
  const batch: UploadForTrash[] = [];
  for (const id of botIds) {
    const stageDir = stagingDirOf(botUploadsDir(id));
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(stageDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.startsWith('in-')) continue;
      const full = path.resolve(stageDir, entry.name);
      if (activeStagingBytes.has(full)) continue;
      try {
        const stat = fs.lstatSync(full);
        if (!stat.isFile() || now - stat.mtimeMs <= STAGING_UPLOAD_STALE_MS) continue;
        batch.push({
          botId: id,
          storedName: entry.name,
          path: full,
          bytes: stat.size,
          origin: 'staging',
        });
      } catch {
        // ignore
      }
    }
  }
  if (batch.length === 0) return 0;
  const { moved } = moveUploadsToTrash(batch, { now });
  if (moved.length > 0) {
    storageGeneration += 1;
  }
  return moved.length;
}

function countBotStagedMeta(botId: string): number {
  const stageDir = stagingDirOf(botUploadsDir(botId));
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(stageDir, { withFileTypes: true });
  } catch {
    return 0;
  }
  let count = 0;
  for (const entry of entries) {
    if (entry.isFile() && entry.name.startsWith('in-') && entry.name.endsWith('.meta.json')) {
      count += 1;
    }
  }
  return count;
}

function stagedPaths(botId: string, stageId: string): { partPath: string; metaPath: string } {
  const stageDir = stagingDirOf(botUploadsDir(botId));
  return {
    partPath: path.join(stageDir, `${stageId}.part`),
    metaPath: path.join(stageDir, `${stageId}.meta.json`),
  };
}

async function closeWriteStream(ws: fs.WriteStream): Promise<void> {
  if (ws.destroyed || ws.closed) return;
  await new Promise<void>((resolve) => {
    ws.once('close', () => resolve());
    ws.destroy();
  });
}

function removeStagedFilesQuietly(partPath: string, metaPath: string): void {
  try {
    fs.rmSync(partPath, { force: true });
  } catch {
    // best effort cleanup
  }
  try {
    fs.rmSync(metaPath, { force: true });
  } catch {
    // best effort cleanup
  }
}

/**
 * Stream one inbound file directly into `<uploads>/.staging/<stageId>.part` without buffering large
 * text/document payloads in RAM, validate type/limits/quota, and write `<stageId>.meta.json`.
 */
export async function stageUploadStream(input: {
  botId: string;
  name: string;
  mime: string;
  contentLength?: number;
  stream: ReadableStream<Uint8Array> | null;
  limits?: StoreAttachmentOptions;
  botIds?: () => readonly string[];
}): Promise<StagedUploadMeta> {
  const name = input.name || 'file';
  const pre = preClassify(name, input.mime);
  if (!pre) {
    throw new AttachmentError(unsupportedAttachmentMessage(name));
  }

  const limits = resolveFileLimits(input.limits);
  const maxBytes =
    pre.preKind === 'image'
      ? limits.maxImageInputBytes
      : pre.preKind === 'file'
        ? limits.maxDocumentBytes
        : limits.maxTextBytes;

  if (input.contentLength !== undefined && Number.isFinite(input.contentLength)) {
    if (input.contentLength <= 0) {
      throw new AttachmentError(emptyAttachmentMessage(name));
    }
    if (input.contentLength > maxBytes) {
      throw new AttachmentError(oversizedAttachmentMessage(name, maxBytes));
    }
  }

  if (!input.stream) {
    throw new AttachmentError(emptyAttachmentMessage(name));
  }

  const allBotIds = (() => {
    const ids = new Set<string>(input.botIds ? input.botIds() : [input.botId]);
    ids.add(input.botId);
    return [...ids];
  })();
  reapExpiredInboundStaging(allBotIds);

  const activeForBot = activeStagingCountByBot.get(input.botId) ?? 0;
  if (countBotStagedMeta(input.botId) + activeForBot >= MAX_ATTACHMENTS) {
    throw new AttachmentError(`暂存附件已达上限（最多 ${MAX_ATTACHMENTS} 个），请先发送或移除已有附件。`);
  }

  const quotaBytes = input.limits?.quotaBytes ?? uploadsGcPolicy().quotaMb * 1024 * 1024;
  const stageDir = ensureDir(stagingDirOf(botUploadsDir(input.botId)));
  const stageId = `in-${randomBytes(16).toString('hex')}`;
  const partPath = path.join(stageDir, `${stageId}.part`);
  const resolvedPartPath = path.resolve(partPath);
  const metaPath = path.join(stageDir, `${stageId}.meta.json`);
  const metaTmpPath = path.join(stageDir, `${stageId}.meta.json.tmp`);

  const declaredReservation =
    input.contentLength !== undefined && Number.isFinite(input.contentLength) ? Math.max(0, input.contentLength) : 0;

  let baseBytes = measureStoredBytesExcludingActive(allBotIds);
  let cachedGen = storageGeneration;
  if (quotaBytes > 0 && baseBytes + sumActiveStagingBytes() + declaredReservation > quotaBytes) {
    throw new AttachmentQuotaError('附件存储空间不足（已达配额上限），请清理旧附件或调大存储上限后再试。');
  }

  activeStagingBytes.set(resolvedPartPath, declaredReservation);
  activeStagingCountByBot.set(input.botId, activeForBot + 1);

  const ws = fs.createWriteStream(partPath);
  let streamError: Error | undefined;
  ws.on('error', (err) => {
    streamError = err;
  });

  const reader = input.stream.getReader();
  let bytesWritten = 0;
  const headChunks: Uint8Array[] = [];
  let headBytes = 0;
  const captureHead = pre.preKind === 'text' || pre.preKind === 'sniff-text';

  try {
    for (;;) {
      if (streamError) throw streamError;
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      bytesWritten += value.byteLength;
      if (bytesWritten > maxBytes) {
        throw new AttachmentError(oversizedAttachmentMessage(name, maxBytes));
      }

      if (cachedGen !== storageGeneration) {
        baseBytes = measureStoredBytesExcludingActive(allBotIds);
        cachedGen = storageGeneration;
      }
      activeStagingBytes.set(resolvedPartPath, Math.max(declaredReservation, bytesWritten));
      if (quotaBytes > 0 && baseBytes + sumActiveStagingBytes() > quotaBytes) {
        throw new AttachmentQuotaError('附件存储空间不足（已达配额上限），请清理旧附件或调大存储上限后再试。');
      }

      if (captureHead && headBytes < TEXT_PROBE_BYTES) {
        const remaining = TEXT_PROBE_BYTES - headBytes;
        const slice = value.byteLength <= remaining ? value : value.subarray(0, remaining);
        headChunks.push(slice);
        headBytes += slice.byteLength;
      }

      if (streamError) throw streamError;
      if (!ws.write(value)) {
        await Promise.race([
          once(ws, 'drain'),
          once(ws, 'error').then(([err]) => {
            throw err;
          }),
        ]);
      }
    }

    if (streamError) throw streamError;
    await new Promise<void>((resolve, reject) => {
      ws.once('error', reject);
      ws.once('finish', () => resolve());
      ws.end();
    });

    if (bytesWritten === 0) {
      throw new AttachmentError(emptyAttachmentMessage(name));
    }

    let finalKind: 'image' | 'text' | 'file';
    let finalMime = pre.mime;
    let finalExt = pre.ext;
    let finalBytes = bytesWritten;

    if (pre.preKind === 'text' || pre.preKind === 'sniff-text') {
      const headBuf = Buffer.concat(headChunks);
      if (!isUtf8TextProbe(headBuf, TEXT_PROBE_BYTES, bytesWritten)) {
        throw new AttachmentError(
          pre.preKind === 'text' ? `「${name}」不是文本文件。` : unsupportedAttachmentMessage(name),
        );
      }
      finalKind = 'text';
    } else if (pre.preKind === 'image') {
      const rawBuf = fs.readFileSync(partPath);
      const processed = await processInboundImage(name, finalMime, rawBuf);
      if (processed.bytes.length > MAX_IMAGE_BYTES) {
        throw new AttachmentError(`「${name}」压缩后仍超过 ${formatLimitLabel(MAX_IMAGE_BYTES)}，请缩小后再发。`);
      }
      finalKind = 'image';
      finalMime = processed.mime;
      finalBytes = processed.bytes.length;
      const processedTmp = `${partPath}.processed`;
      fs.writeFileSync(processedTmp, processed.bytes);
      fs.renameSync(processedTmp, partPath);
    } else {
      finalKind = 'file';
    }

    const meta: StagedUploadMeta = {
      stageId,
      botId: input.botId,
      name,
      kind: finalKind,
      mime: finalMime,
      ext: finalExt,
      bytes: finalBytes,
      createdAt: Date.now(),
    };
    fs.writeFileSync(metaTmpPath, JSON.stringify(meta));
    fs.renameSync(metaTmpPath, metaPath);
    activeStagingBytes.delete(resolvedPartPath);
    const curCount = activeStagingCountByBot.get(input.botId) ?? 1;
    if (curCount <= 1) activeStagingCountByBot.delete(input.botId);
    else activeStagingCountByBot.set(input.botId, curCount - 1);
    storageGeneration += 1;
    return meta;
  } catch (error) {
    // Release quota reservation immediately (0), but keep the key in activeStagingBytes until
    // the file is actually unlinked from disk so concurrent streams never count a dying .part file.
    activeStagingBytes.set(resolvedPartPath, 0);
    await reader.cancel().catch(() => undefined);
    await closeWriteStream(ws);
    removeStagedFilesQuietly(partPath, metaPath);
    activeStagingBytes.delete(resolvedPartPath);
    const curCount = activeStagingCountByBot.get(input.botId) ?? 1;
    if (curCount <= 1) activeStagingCountByBot.delete(input.botId);
    else activeStagingCountByBot.set(input.botId, curCount - 1);
    storageGeneration += 1;
    try {
      fs.rmSync(metaTmpPath, { force: true });
    } catch {
      // ignore
    }
    try {
      fs.rmSync(`${partPath}.processed`, { force: true });
    } catch {
      // ignore
    }
    throw error;
  }
}

export function deleteStagedUpload(botId: string, stageId: string): boolean {
  if (!isValidStageId(stageId)) return false;
  const { partPath, metaPath } = stagedPaths(botId, stageId);
  const existed = fs.existsSync(partPath) || fs.existsSync(metaPath);
  removeStagedFilesQuietly(partPath, metaPath);
  if (existed) storageGeneration += 1;
  return existed;
}

export async function commitStagedUploads(
  botId: string,
  stageIds: readonly string[],
  options?: { maxTotalBytes?: number; extraCount?: number; extraBytes?: number },
): Promise<SavedAttachment[]> {
  if (stageIds.length === 0) return [];
  const totalCount = stageIds.length + (options?.extraCount ?? 0);
  if (totalCount > MAX_ATTACHMENTS) {
    throw new AttachmentError(`一次最多 ${MAX_ATTACHMENTS} 个文件。`);
  }
  const seen = new Set<string>();
  for (const stageId of stageIds) {
    if (!isValidStageId(stageId) || seen.has(stageId)) {
      throw new AttachmentError('附件暂存标识无效或重复，请重新添加。');
    }
    seen.add(stageId);
  }

  const maxTotalBytes = options?.maxTotalBytes ?? MAX_TOTAL_ATTACHMENTS_BYTES;
  let totalBytes = options?.extraBytes ?? 0;
  const stagedItems: Array<{ meta: StagedUploadMeta; partPath: string; metaPath: string }> = [];

  for (const stageId of stageIds) {
    const { partPath, metaPath } = stagedPaths(botId, stageId);
    let meta: StagedUploadMeta;
    let stat: fs.Stats;
    try {
      meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as StagedUploadMeta;
      stat = fs.lstatSync(partPath);
    } catch {
      throw new AttachmentError('附件暂存已过期或不存在，请重新添加。');
    }
    if (
      !meta ||
      meta.botId !== botId ||
      meta.stageId !== stageId ||
      !stat.isFile() ||
      stat.size !== meta.bytes
    ) {
      throw new AttachmentError('附件暂存已过期或已损坏，请重新添加。');
    }
    totalBytes += meta.bytes;
    if (totalBytes > maxTotalBytes) {
      throw new AttachmentError(batchTotalLimitMessage(maxTotalBytes));
    }
    stagedItems.push({ meta, partPath, metaPath });
  }

  const dir = ensureDir(botUploadsDir(botId));
  const committed: Array<{ saved: SavedAttachment; partPath: string }> = [];
  try {
    for (const item of stagedItems) {
      const storedName = uniqueName(
        dir,
        imageFileName(item.meta.name, { kind: item.meta.kind, mime: item.meta.mime, ext: item.meta.ext }),
        item.meta.ext,
      );
      const dest = path.join(dir, storedName);
      fs.renameSync(item.partPath, dest);
      const data = item.meta.kind === 'image' ? fs.readFileSync(dest).toString('base64') : undefined;
      committed.push({
        partPath: item.partPath,
        saved: {
          name: item.meta.name || storedName,
          storedName,
          kind: item.meta.kind,
          mime: item.meta.mime,
          bytes: item.meta.bytes,
          path: dest,
          data,
        },
      });
    }
    for (const item of stagedItems) {
      fs.rmSync(item.metaPath, { force: true });
    }
  } catch (error) {
    for (const entry of committed) {
      try {
        if (fs.existsSync(entry.saved.path)) {
          fs.renameSync(entry.saved.path, entry.partPath);
        }
      } catch {
        fs.rmSync(entry.saved.path, { force: true });
      }
    }
    throw error;
  }

  storageGeneration += 1;
  invalidateUploadsIndex(botId);
  return committed.map((entry) => entry.saved);
}
