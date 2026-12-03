import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import type { ImageContent, TextContent } from '@earendil-works/pi-ai';
import { botUploadsDir, ensureDir } from '../config.js';
import { moveUploadsToTrash, type UploadForTrash } from '../domain/uploads-trash.js';
import {
  STAGING_UPLOAD_STALE_MS,
  invalidateUploadsIndex,
  isReservedUploadName,
  parseUploadUrl,
  stagingDirOf,
  uploadsGcPolicy,
  uploadsUsage,
} from './uploads-gc.js';
import {
  INBOUND_IMAGE_LIMITS,
  ImageProcessError,
  MAX_IMAGE_BYTES,
  MAX_IMAGE_EDGE,
  processImageBytes,
} from './image-process.js';

export { MAX_IMAGE_BYTES, MAX_IMAGE_EDGE };

/** A pasted block longer than this is stored as a file. The model reads it by path. */
export const PASTE_FILE_CHARS = 4000;
export const MAX_ATTACHMENTS = 8;
export const MAX_IMAGE_INPUT_BYTES = 20 * 1024 * 1024;
export const MAX_TEXT_BYTES = 500 * 1024 * 1024;
export const MAX_DOCUMENT_BYTES = 500 * 1024 * 1024;
export const MAX_TOTAL_ATTACHMENTS_BYTES = 1024 * 1024 * 1024;
export const TEXT_PROBE_BYTES = 64 * 1024;
/** Splits the short bubble text from the path note the model sees. */
export const ATTACHMENT_NOTE_MARK = '\n\n这些文件已经在磁盘上。';
export const ATTACHMENT_GUIDE_TEXT =
  '文本和图片可用 read 按路径读取。PDF/PPT/Word/Excel 等各类文档在磁盘上，可使用 bash 工具配合 python3（已内置 pdfplumber、pptx、docx）读取；扫描版 PDF 可用 pdftoppm 转为 PNG 后用 read 查看。';

const IMAGE_MIME = new Map<string, string>([
  ['image/png', 'image/png'],
  ['image/jpeg', 'image/jpeg'],
  ['image/jpg', 'image/jpeg'],
  ['image/gif', 'image/gif'],
  ['image/webp', 'image/webp'],
  ['image/heic', 'image/heic'],
  ['image/heif', 'image/heif'],
  ['image/bmp', 'image/bmp'],
  ['image/x-ms-bmp', 'image/bmp'],
  ['image/x-bmp', 'image/bmp'],
  ['image/tiff', 'image/tiff'],
  ['image/avif', 'image/avif'],
]);

const IMAGE_EXT = new Map<string, string>([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'],
  ['.webp', 'image/webp'],
  ['.heic', 'image/heic'],
  ['.heif', 'image/heif'],
  ['.bmp', 'image/bmp'],
  ['.tiff', 'image/tiff'],
  ['.tif', 'image/tiff'],
  ['.avif', 'image/avif'],
]);

const TEXT_EXT = new Set([
  '.txt', '.md', '.markdown', '.json', '.jsonl', '.csv', '.tsv', '.yaml', '.yml', '.xml',
  '.html', '.htm', '.css', '.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.py', '.go', '.rs',
  '.java', '.rb', '.php', '.sh', '.bash', '.zsh', '.sql', '.log', '.toml', '.ini', '.env',
  '.vue', '.svelte', '.c', '.h', '.cpp', '.hpp', '.cc', '.cs', '.kt', '.swift', '.lua',
  '.diff', '.patch', '.tex', '.rst', '.svg', '.graphql', '.prisma',
]);

const DOCUMENT_EXT = new Map<string, string>([
  ['.pdf', 'application/pdf'],
  ['.ppt', 'application/vnd.ms-powerpoint'],
  ['.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
  ['.doc', 'application/msword'],
  ['.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  ['.xls', 'application/vnd.ms-excel'],
  ['.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  ['.rtf', 'application/rtf'],
  ['.odt', 'application/vnd.oasis.opendocument.text'],
  ['.ods', 'application/vnd.oasis.opendocument.spreadsheet'],
  ['.odp', 'application/vnd.oasis.opendocument.presentation'],
  ['.epub', 'application/epub+zip'],
  ['.zip', 'application/zip'],
  ['.tar', 'application/x-tar'],
  ['.gz', 'application/gzip'],
  ['.tgz', 'application/gzip'],
  ['.7z', 'application/x-7z-compressed'],
  ['.rar', 'application/vnd.rar'],
  ['.bz2', 'application/x-bzip2'],
  ['.xz', 'application/x-xz'],
  ['.eml', 'message/rfc822'],
  ['.sqlite', 'application/vnd.sqlite3'],
  ['.db', 'application/vnd.sqlite3'],
  ['.parquet', 'application/vnd.apache.parquet'],
]);

const DOCUMENT_MIME_ALIASES = new Map<string, string>([
  ['application/x-mspowerpoint', '.ppt'],
  ['application/x-zip-compressed', '.zip'],
  ['application/x-gzip', '.gz'],
  ['text/rtf', '.rtf'],
  ['application/x-rar-compressed', '.rar'],
  ['application/x-sqlite3', '.sqlite'],
  ['application/x-parquet', '.parquet'],
]);

const DOCUMENT_MIME_TO_EXT = (() => {
  const map = new Map<string, string>();
  for (const [ext, mime] of DOCUMENT_EXT) {
    if (!map.has(mime)) map.set(mime, ext);
  }
  for (const [mime, ext] of DOCUMENT_MIME_ALIASES) {
    if (!map.has(mime)) map.set(mime, ext);
  }
  return map;
})();

const DOCUMENT_MIME = new Set<string>([
  ...DOCUMENT_EXT.values(),
  ...DOCUMENT_MIME_ALIASES.keys(),
]);

export class AttachmentError extends Error {}

export class AttachmentQuotaError extends AttachmentError {
  readonly status = 507 as const;
  readonly code = 'quota_exceeded' as const;
}

export interface IncomingFile {
  name: string;
  mime: string;
  bytes: Buffer;
}

export interface SavedAttachment {
  name: string;
  storedName: string;
  kind: 'image' | 'text' | 'file';
  mime: string;
  bytes: number;
  path: string;
  /** Set for images the model can see inline. */
  data?: string;
}

export type UserContent = string | Array<TextContent | ImageContent>;

export function displayMessage(text: string, _files?: Array<{ name: string; kind: 'image' | 'text' | 'file' }>): string {
  return text.trim();
}

export interface StoreAttachmentOptions {
  maxImageInputBytes?: number;
  maxTextBytes?: number;
  maxDocumentBytes?: number;
  maxTotalBytes?: number;
  quotaBytes?: number;
}

export interface ExistingAttachmentRef {
  name: string;
  kind: 'image' | 'video' | 'text' | 'file';
  url: string;
}

export interface StagedUploadMeta {
  stageId: string;
  botId: string;
  name: string;
  kind: 'image' | 'text' | 'file';
  mime: string;
  ext: string;
  bytes: number;
  createdAt: number;
}

const STAGE_ID_RE = /^in-[0-9a-f]{32}$/;

export function isValidStageId(stageId: string): boolean {
  return STAGE_ID_RE.test(stageId);
}

function emptyAttachmentMessage(name: string): string {
  return `「${name || 'file'}」没有读到内容。如果你是从微信、邮件等应用里直接拖进来的，请先复制到本机（比如桌面），再拖一次。`;
}

function unsupportedAttachmentMessage(name: string): string {
  return `不支持「${name || '未命名文件'}」。可以添加图片（png、jpeg、gif、webp、heic、bmp、tiff、avif）、文本文件和常用文档（PDF、PPT、Word、Excel、压缩包等）。`;
}

function formatLimitLabel(limitBytes: number): string {
  const gib = 1024 * 1024 * 1024;
  if (limitBytes >= gib && limitBytes % gib === 0) {
    return `${limitBytes / gib}GB`;
  }
  const mb = Math.round((limitBytes / (1024 * 1024)) * 10) / 10;
  return `${mb}MB`;
}

function oversizedAttachmentMessage(name: string, limitBytes: number): string {
  return `「${name || 'file'}」超过 ${formatLimitLabel(limitBytes)}，请缩小后再发。`;
}

function batchTotalLimitMessage(maxTotalBytes: number): string {
  return `全部待发文件总计不能超过 ${formatLimitLabel(maxTotalBytes)}，请分批发送。`;
}

function resolveFileLimits(limits?: StoreAttachmentOptions): {
  maxImageInputBytes: number;
  maxTextBytes: number;
  maxDocumentBytes: number;
  maxTotalBytes: number;
} {
  return {
    maxImageInputBytes: limits?.maxImageInputBytes ?? MAX_IMAGE_INPUT_BYTES,
    maxTextBytes: limits?.maxTextBytes ?? MAX_TEXT_BYTES,
    maxDocumentBytes: limits?.maxDocumentBytes ?? MAX_DOCUMENT_BYTES,
    maxTotalBytes: limits?.maxTotalBytes ?? MAX_TOTAL_ATTACHMENTS_BYTES,
  };
}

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

/**
 * Resolve already-stored uploads (`/api/bots/:id/uploads/:name`) owned by `botId` back into `SavedAttachment[]`,
 * used when re-submitting a queued message edited in the composer (or keeping its existing files).
 */
export function resolveExistingAttachments(
  botId: string,
  refs: readonly ExistingAttachmentRef[],
  options?: StoreAttachmentOptions & { extraCount?: number; extraBytes?: number },
): SavedAttachment[] {
  if (refs.length === 0) return [];
  const totalCount = refs.length + (options?.extraCount ?? 0);
  if (totalCount > MAX_ATTACHMENTS) {
    throw new AttachmentError(`一次最多 ${MAX_ATTACHMENTS} 个文件。`);
  }
  const limits = resolveFileLimits(options);
  let totalBytes = options?.extraBytes ?? 0;
  const resolved: SavedAttachment[] = [];

  for (const ref of refs) {
    const parsed = parseUploadUrl(ref.url);
    if (!parsed || parsed.botId !== botId) {
      throw new AttachmentError('包含无效或不属于当前 Bot 的既有附件，请移除后重试。');
    }
    const full = resolveUpload(botId, parsed.storedName);
    if (!full) {
      throw new AttachmentError(`附件「${ref.name || parsed.storedName}」路径无效，请移除后重试。`);
    }
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(full);
    } catch {
      throw new AttachmentError(`附件「${ref.name || parsed.storedName}」已过期或不存在，请移除后重试。`);
    }
    if (!stat.isFile() || stat.size <= 0) {
      throw new AttachmentError(`附件「${ref.name || parsed.storedName}」已过期或不可读取，请移除后重试。`);
    }
    totalBytes += stat.size;
    if (totalBytes > limits.maxTotalBytes) {
      throw new AttachmentError(batchTotalLimitMessage(limits.maxTotalBytes));
    }
    const rawMime = uploadContentType(parsed.storedName);
    const mime = rawMime.split(';')[0]?.trim() || 'application/octet-stream';
    const kind: 'image' | 'text' | 'file' = mime.startsWith('image/')
      ? 'image'
      : ref.kind === 'text' || mime.startsWith('text/')
        ? 'text'
        : 'file';
    let data: string | undefined;
    if (kind === 'image' && stat.size <= MAX_IMAGE_BYTES) {
      data = fs.readFileSync(full).toString('base64');
    }
    resolved.push({
      name: (ref.name || '').trim() || parsed.storedName,
      storedName: parsed.storedName,
      kind,
      mime,
      bytes: stat.size,
      path: full,
      data,
    });
  }
  return resolved;
}

/**
 * Basename only: no separators, no `.`/`..`, nothing that escapes the uploads dir, and never the reserved staging
 * directory name.
 *
 * There is deliberately **no "unfinished" name rule here** (#486). Outbound deliveries stage under
 * `<uploadsDir>/.staging/` — a directory, so an unfinished copy is unreachable by name and no published attachment
 * can be named like one — while an inbound upload keeps the user's own file name (`uniqueName`) and is therefore free
 * to legitimately be `<32 hex>.part`, `.env.txt` or `notes.part`. #481/#484 guarded that with a name-shaped pattern,
 * which could only guess: a user's `<32 hex>.part` came back 404 and was eventually swept as a stale leftover.
 */
export function resolveUpload(botId: string, rawName: string): string | undefined {
  if (!rawName || rawName === '.' || rawName === '..' || rawName !== path.basename(rawName)) return undefined;
  if (isReservedUploadName(rawName)) return undefined;
  const root = path.resolve(botUploadsDir(botId));
  const file = path.resolve(root, rawName);
  if (file !== path.join(root, rawName)) return undefined;
  return file;
}

export function modelContent(text: string, saved: SavedAttachment[]): { display: string; content: UserContent } {
  const display = displayMessage(text, saved);
  if (saved.length === 0) return { display, content: text };
  const lines = saved.map((file) => {
    const size = formatSize(file.bytes);
    if (file.kind === 'image') return `- 图片 ${file.name}（${file.mime}，${size}）：${file.path}`;
    return `- 文件 ${file.name}（${file.mime}，${size}）：${file.path}`;
  });
  const note = `${display}${ATTACHMENT_NOTE_MARK}${ATTACHMENT_GUIDE_TEXT}\n${lines.join('\n')}`;
  const images = saved.filter((file) => file.kind === 'image' && file.data);
  if (images.length === 0) return { display, content: note };
  const content: Array<TextContent | ImageContent> = [
    { type: 'text', text: note },
    ...images.map((file) => ({ type: 'image' as const, data: file.data!, mimeType: file.mime })),
  ];
  return { display, content };
}

const VIDEO_EXT = new Map<string, string>([
  ['.mp4', 'video/mp4'],
  ['.m4v', 'video/mp4'],
  ['.mov', 'video/quicktime'],
  ['.webm', 'video/webm'],
  ['.mkv', 'video/x-matroska'],
  ['.ogv', 'video/ogg'],
  ['.avi', 'video/x-msvideo'],
]);

export function uploadContentType(storedName: string): string {
  const ext = path.extname(storedName).toLowerCase();
  const imgMime = IMAGE_EXT.get(ext);
  if (imgMime) return imgMime;
  const videoMime = VIDEO_EXT.get(ext);
  if (videoMime) return videoMime;
  const docMime = DOCUMENT_EXT.get(ext);
  if (docMime) return docMime;
  if (TEXT_EXT.has(ext)) return 'text/plain; charset=utf-8';
  return 'application/octet-stream';
}

export type ParsedByteRange =
  | { kind: 'full' }
  | { kind: 'partial'; start: number; end: number }
  | { kind: 'unsatisfiable' };

/**
 * Parse a single HTTP `Range: bytes=...` header against a file of `totalSize` bytes.
 * Multi-range headers fall back to `full` (RFC 9110 §14.1.2 allows serving 200), while malformed or
 * out-of-bounds single ranges return `unsatisfiable` (416).
 */
export function parseByteRange(rangeHeader: string | undefined, totalSize: number): ParsedByteRange {
  if (!rangeHeader) return { kind: 'full' };
  const trimmed = rangeHeader.trim();
  if (!trimmed.toLowerCase().startsWith('bytes=')) return { kind: 'full' };
  const spec = trimmed.slice('bytes='.length).trim();
  if (!spec || spec.includes(',')) return { kind: 'full' };
  if (totalSize <= 0) return { kind: 'unsatisfiable' };

  const dash = spec.indexOf('-');
  if (dash < 0) return { kind: 'unsatisfiable' };
  const startRaw = spec.slice(0, dash).trim();
  const endRaw = spec.slice(dash + 1).trim();

  if (startRaw === '') {
    // Suffix range: `bytes=-500` → last 500 bytes.
    if (!/^\d+$/.test(endRaw)) return { kind: 'unsatisfiable' };
    const suffix = Number(endRaw);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { kind: 'unsatisfiable' };
    const start = Math.max(0, totalSize - suffix);
    return { kind: 'partial', start, end: totalSize - 1 };
  }

  if (!/^\d+$/.test(startRaw)) return { kind: 'unsatisfiable' };
  const start = Number(startRaw);
  if (!Number.isSafeInteger(start) || start >= totalSize) return { kind: 'unsatisfiable' };

  if (endRaw === '') {
    return { kind: 'partial', start, end: totalSize - 1 };
  }
  if (!/^\d+$/.test(endRaw)) return { kind: 'unsatisfiable' };
  const parsedEnd = Number(endRaw);
  if (!Number.isSafeInteger(parsedEnd) || parsedEnd < start) return { kind: 'unsatisfiable' };
  return { kind: 'partial', start, end: Math.min(parsedEnd, totalSize - 1) };
}

/**
 * Pick the download filename for `GET /api/bots/:id/uploads/:name`.
 *
 * Stored names on disk are random hashes (D113), while the UI knows the original display name and
 * passes it via `?filename=`. Because HTTP `Content-Disposition`'s `filename` parameter overrides
 * `<a download="...">` in browsers, the server must emit the validated display name here.
 */
function hasDisallowedFilenameChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || code === 0x2f /* / */ || code === 0x5c /* \ */) {
      return true;
    }
  }
  return false;
}

export function resolveDownloadFilename(storedName: string, requested?: string): string {
  if (!requested) return storedName;
  const trimmed = requested.trim();
  if (!trimmed || trimmed.length > 200 || trimmed === '.' || trimmed === '..') return storedName;
  // Refuse path separators and control characters (prevents path tricks and header injection).
  if (hasDisallowedFilenameChar(trimmed)) return storedName;
  const storedExt = path.extname(storedName).toLowerCase();
  const requestedExt = path.extname(trimmed).toLowerCase();
  if (requestedExt !== storedExt) {
    // Refuse extension spoofing (e.g. `.txt` -> `.exe` or extensionless -> `.exe`).
    // An extensionless display name for a stored file with an extension (e.g. `README` stored as `README.txt`) is safe.
    if (!storedExt || requestedExt !== '') return storedName;
  }
  return trimmed;
}

function encodeRFC5987(value: string): string {
  return encodeURIComponent(value).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function asciiFallbackFilename(downloadName: string, storedName: string): string {
  const ascii = downloadName.replace(/[^\x20-\x7e]|["\\;]/g, '_').trim();
  const ext = path.extname(ascii);
  const stem = ext ? ascii.slice(0, -ext.length) : ascii;
  if (!/[a-zA-Z0-9]/.test(stem)) {
    return storedName.replace(/[^\x20-\x7e]|["\\;]/g, '_') || 'download';
  }
  return ascii;
}

/**
 * Build `Content-Disposition` with an ASCII fallback `filename` and an RFC 5987 `filename*`
 * so non-ASCII names (e.g. Chinese `.docx`) download with their original filename in all browsers.
 */
export function buildUploadContentDisposition(
  storedName: string,
  options: { inline: boolean; requestedFilename?: string },
): string {
  const downloadName = resolveDownloadFilename(storedName, options.requestedFilename);
  const fallback = asciiFallbackFilename(downloadName, storedName);
  const encoded = encodeRFC5987(downloadName);
  const disposition = options.inline ? 'inline' : 'attachment';
  return `${disposition}; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

const BINARY_EXT = new Set([
  '.exe', '.dll', '.so', '.dylib', '.bin', '.o', '.a', '.lib', '.obj',
  '.class', '.pyc', '.pyo', '.wasm', '.msi', '.dmg', '.iso', '.img',
  '.pkg', '.deb', '.rpm', '.apk', '.ipa', '.com', '.scr',
]);

const TEXT_APPLICATION_MIME = new Set([
  'application/json',
  'application/xml',
  'application/javascript',
  'application/typescript',
  'application/x-yaml',
  'application/sql',
  'image/svg+xml',
]);

type PreKind = 'image' | 'text' | 'file' | 'sniff-text';

function preClassify(
  rawName: string,
  rawMime: string,
): { preKind: PreKind; mime: string; ext: string } | undefined {
  const name = rawName || 'file';
  const ext = path.extname(name).toLowerCase();
  const mime = rawMime.toLowerCase().split(';')[0]?.trim() ?? '';
  const imageMime =
    IMAGE_MIME.get(mime) ?? (mime === '' || mime === 'application/octet-stream' ? IMAGE_EXT.get(ext) : undefined);
  if (imageMime) return { preKind: 'image', mime: imageMime, ext: ext || extForMime(imageMime) };
  if (
    (mime.startsWith('text/') && mime !== 'text/rtf') ||
    TEXT_EXT.has(ext) ||
    TEXT_APPLICATION_MIME.has(mime)
  ) {
    return { preKind: 'text', mime: mime.startsWith('text/') ? mime : 'text/plain', ext: ext || '.txt' };
  }
  const docMime = DOCUMENT_EXT.get(ext) ?? (DOCUMENT_MIME.has(mime) ? mime : undefined);
  if (docMime || DOCUMENT_EXT.has(ext)) {
    const finalMime = docMime ?? (mime && mime !== 'application/octet-stream' ? mime : 'application/octet-stream');
    return { preKind: 'file', mime: finalMime, ext: ext || extForDocMime(finalMime) };
  }
  if (!BINARY_EXT.has(ext)) {
    return { preKind: 'sniff-text', mime: 'text/plain', ext: ext || '.txt' };
  }
  return undefined;
}

function classify(
  file: IncomingFile,
  maxTextBytes = MAX_TEXT_BYTES,
): { kind: 'image' | 'text' | 'file'; mime: string; ext: string } | undefined {
  const pre = preClassify(file.name, file.mime);
  if (!pre) return undefined;
  if (pre.preKind === 'sniff-text') {
    if (file.bytes.length <= maxTextBytes && isUtf8TextProbe(file.bytes, TEXT_PROBE_BYTES, file.bytes.length)) {
      return { kind: 'text', mime: pre.mime, ext: pre.ext };
    }
    return undefined;
  }
  return { kind: pre.preKind, mime: pre.mime, ext: pre.ext };
}

function extForDocMime(mime: string): string {
  return DOCUMENT_MIME_TO_EXT.get(mime) ?? '.bin';
}

function extForMime(mime: string): string {
  switch (mime) {
    case 'image/jpeg': return '.jpg';
    case 'image/gif': return '.gif';
    case 'image/webp': return '.webp';
    case 'image/heic': return '.heic';
    case 'image/heif': return '.heif';
    case 'image/bmp': return '.bmp';
    case 'image/tiff': return '.tiff';
    case 'image/avif': return '.avif';
    default: return '.png';
  }
}

function uniqueName(dir: string, rawName: string, fallbackExt: string): string {
  const cleaned = path.basename(rawName).replace(/[^\w.\-\u4e00-\u9fa5]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);
  const base = cleaned && cleaned !== '-' ? cleaned : `file${fallbackExt}`;
  const withExt = path.extname(base) ? base : `${base}${fallbackExt}`;
  let candidate = withExt;
  let n = 2;
  while (fs.existsSync(path.join(dir, candidate))) {
    const ext = path.extname(withExt);
    const stem = ext ? withExt.slice(0, -ext.length) : withExt;
    candidate = `${stem}-${n}${ext}`;
    n += 1;
  }
  return candidate;
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 102.4) / 10} KB`;
  return `${Math.round(bytes / (1024 * 102.4)) / 10} MB`;
}

function trimIncompleteTrailingUtf8(bytes: Uint8Array): Uint8Array {
  const len = bytes.length;
  if (len === 0) return bytes;
  let cont = 0;
  while (cont < 3 && cont < len && (bytes[len - 1 - cont]! & 0xc0) === 0x80) {
    cont += 1;
  }
  const leadIdx = len - 1 - cont;
  if (leadIdx < 0) return bytes;
  const lead = bytes[leadIdx]!;
  let expectedLen = 1;
  if (lead >= 0xc2 && lead <= 0xdf) expectedLen = 2;
  else if (lead >= 0xe0 && lead <= 0xef) expectedLen = 3;
  else if (lead >= 0xf0 && lead <= 0xf4) expectedLen = 4;
  else return bytes;
  if (len - leadIdx < expectedLen) {
    return bytes.subarray(0, leadIdx);
  }
  return bytes;
}

export function isUtf8TextProbe(
  bytes: Uint8Array,
  maxProbeBytes = TEXT_PROBE_BYTES,
  totalBytes = bytes.length,
): boolean {
  const truncated = totalBytes > maxProbeBytes && bytes.length >= maxProbeBytes;
  const rawSlice = bytes.length > maxProbeBytes ? bytes.subarray(0, maxProbeBytes) : bytes;
  const slice = truncated ? trimIncompleteTrailingUtf8(rawSlice) : rawSlice;
  for (let i = 0; i < slice.length; i++) {
    const b = slice[i]!;
    if (b === 0) return false;
    // Reject non-whitespace C0 control bytes (allow \t, \n, \v, \f, \r, and ESC for ANSI logs).
    if (b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0b && b !== 0x0c && b !== 0x0d && b !== 0x1b) {
      return false;
    }
  }
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(slice);
    return true;
  } catch {
    return false;
  }
}

function imageFileName(name: string, kind: { kind: 'image' | 'text' | 'file'; mime: string; ext: string }): string {
  if (kind.kind !== 'image') return name;
  const current = path.extname(name).toLowerCase();
  if (IMAGE_EXT.get(current) === kind.mime) return name;
  const stem = path.basename(name, path.extname(name)) || 'image';
  return `${stem}${extForMime(kind.mime)}`;
}

async function processInboundImage(
  name: string,
  mime: string,
  bytes: Buffer,
): Promise<{ bytes: Buffer; mime: string }> {
  try {
    const res = await processImageBytes(bytes, mime, INBOUND_IMAGE_LIMITS);
    return { bytes: res.bytes, mime: res.mimeType };
  } catch (err) {
    if (err instanceof ImageProcessError) {
      if (err.code === 'invalid') {
        throw new AttachmentError(`「${name}」不是一张有效的图片。`);
      }
      if (err.code === 'gif_too_large') {
        throw new AttachmentError(`「${name}」尺寸超过 ${MAX_IMAGE_EDGE}×${MAX_IMAGE_EDGE}，请缩小后再发。`);
      }
      if (err.code === 'too_large') {
        const mb = Math.round((MAX_IMAGE_BYTES / (1024 * 1024)) * 10) / 10;
        throw new AttachmentError(`「${name}」压缩后仍超过 ${mb}MB，请缩小后再发。`);
      }
    }
    throw new AttachmentError(`处理「${name}」失败: ${err instanceof Error ? err.message : String(err)}`);
  }
}
