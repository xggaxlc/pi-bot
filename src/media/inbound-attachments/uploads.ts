import fs from 'node:fs';
import path from 'node:path';
import { botUploadsDir } from '../../config.js';
import { MAX_IMAGE_BYTES } from '../image-process.js';
import { isReservedUploadName, parseUploadUrl } from '../uploads-gc.js';
import { DOCUMENT_EXT, IMAGE_EXT, MAX_ATTACHMENTS, TEXT_EXT, VIDEO_EXT } from './constants.js';
import { AttachmentError } from './errors.js';
import { batchTotalLimitMessage, resolveFileLimits } from './internal.js';
import type { ExistingAttachmentRef, SavedAttachment, StoreAttachmentOptions } from './types.js';

const STAGE_ID_RE = /^in-[0-9a-f]{32}$/;

export function isValidStageId(stageId: string): boolean {
  return STAGE_ID_RE.test(stageId);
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
