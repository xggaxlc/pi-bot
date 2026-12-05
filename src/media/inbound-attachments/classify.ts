import fs from 'node:fs';
import path from 'node:path';
import {
  INBOUND_IMAGE_LIMITS,
  ImageProcessError,
  MAX_IMAGE_BYTES,
  MAX_IMAGE_EDGE,
  processImageBytes,
} from '../image-process.js';
import {
  BINARY_EXT,
  DOCUMENT_EXT,
  DOCUMENT_MIME,
  DOCUMENT_MIME_TO_EXT,
  IMAGE_EXT,
  IMAGE_MIME,
  MAX_TEXT_BYTES,
  TEXT_APPLICATION_MIME,
  TEXT_EXT,
  TEXT_PROBE_BYTES,
} from './constants.js';
import { AttachmentError } from './errors.js';
import type { IncomingFile } from './types.js';

type PreKind = 'image' | 'text' | 'file' | 'sniff-text';

export function preClassify(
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

export function classify(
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

export function uniqueName(dir: string, rawName: string, fallbackExt: string): string {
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

export function imageFileName(name: string, kind: { kind: 'image' | 'text' | 'file'; mime: string; ext: string }): string {
  if (kind.kind !== 'image') return name;
  const current = path.extname(name).toLowerCase();
  if (IMAGE_EXT.get(current) === kind.mime) return name;
  const stem = path.basename(name, path.extname(name)) || 'image';
  return `${stem}${extForMime(kind.mime)}`;
}

export async function processInboundImage(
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
