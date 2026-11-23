import fs from 'node:fs';
import path from 'node:path';
import type { ImageContent, TextContent } from '@earendil-works/pi-ai';
import { botUploadsDir, ensureDir } from '../config.js';
import { isReservedUploadName } from './uploads-gc.js';
import {
  ImageProcessError,
  MAX_IMAGE_BYTES,
  MAX_IMAGE_EDGE,
  processImageBytes,
} from './image-process.js';

export { MAX_IMAGE_BYTES, MAX_IMAGE_EDGE };

/** A pasted block longer than this is stored as a file. The model reads it by path. */
export const PASTE_FILE_CHARS = 4000;
export const MAX_ATTACHMENTS = 8;
export const MAX_TEXT_BYTES = 8 * 1024 * 1024;
export const MAX_DOCUMENT_BYTES = 30 * 1024 * 1024;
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

/**
 * Save attachments under the bot's uploads directory and build the model message.
 * Images are downsampled/compressed via sharp if needed and inlined. Text is only a path, so a long paste does not stay in context.
 */
export async function storeAttachments(botId: string, files: IncomingFile[]): Promise<SavedAttachment[]> {
  if (files.length > MAX_ATTACHMENTS) {
    throw new AttachmentError(`一次最多 ${MAX_ATTACHMENTS} 个文件。`);
  }
  const dir = ensureDir(botUploadsDir(botId));
  const saved: SavedAttachment[] = [];

  for (const file of files) {
    const kind = classify(file);
    if (!kind) {
      throw new AttachmentError(`不支持「${file.name || '未命名文件'}」。可以添加图片（png、jpeg、gif、webp、heic、bmp、tiff、avif）、文本文件和常用文档（PDF、PPT、Word、Excel、压缩包等）。`);
    }
    if (file.bytes.length === 0) throw new AttachmentError(`「${file.name}」没有读到内容。如果你是从微信、邮件等应用里直接拖进来的，请先复制到本机（比如桌面），再拖一次。`);

    let finalBytes = file.bytes;
    let finalMime = kind.mime;

    if (kind.kind === 'text') {
      if (file.bytes.length > MAX_TEXT_BYTES) {
        const mb = Math.round((MAX_TEXT_BYTES / (1024 * 1024)) * 10) / 10;
        throw new AttachmentError(`「${file.name}」超过 ${mb}MB，请缩小后再发。`);
      }
      if (!isUtf8Text(file.bytes)) {
        throw new AttachmentError(`「${file.name}」不是文本文件。`);
      }
    } else if (kind.kind === 'image') {
      if (file.bytes.length > MAX_TEXT_BYTES) {
        const mb = Math.round((MAX_TEXT_BYTES / (1024 * 1024)) * 10) / 10;
        throw new AttachmentError(`「${file.name}」超过 ${mb}MB，请缩小后再发。`);
      }
      const processed = await processInboundImage(file.name, kind.mime, file.bytes);
      finalBytes = processed.bytes;
      finalMime = processed.mime;
      if (finalBytes.length > MAX_IMAGE_BYTES) {
        const mb = Math.round((MAX_IMAGE_BYTES / (1024 * 1024)) * 10) / 10;
        throw new AttachmentError(`「${file.name}」压缩后仍超过 ${mb}MB，请缩小后再发。`);
      }
    } else if (kind.kind === 'file') {
      if (file.bytes.length > MAX_DOCUMENT_BYTES) {
        const mb = Math.round((MAX_DOCUMENT_BYTES / (1024 * 1024)) * 10) / 10;
        throw new AttachmentError(`「${file.name}」超过 ${mb}MB，请缩小后再发。`);
      }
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

  return saved;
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

function classify(file: IncomingFile): { kind: 'image' | 'text' | 'file'; mime: string; ext: string } | undefined {
  const name = file.name || 'file';
  const ext = path.extname(name).toLowerCase();
  const mime = file.mime.toLowerCase().split(';')[0]?.trim() ?? '';
  const imageMime = IMAGE_MIME.get(mime) ?? (mime === '' || mime === 'application/octet-stream' ? IMAGE_EXT.get(ext) : undefined);
  if (imageMime) return { kind: 'image', mime: imageMime, ext: ext || extForMime(imageMime) };
  if (
    (mime.startsWith('text/') && mime !== 'text/rtf') ||
    TEXT_EXT.has(ext) ||
    TEXT_APPLICATION_MIME.has(mime)
  ) {
    return { kind: 'text', mime: mime.startsWith('text/') ? mime : 'text/plain', ext: ext || '.txt' };
  }
  const docMime = DOCUMENT_EXT.get(ext) ?? (DOCUMENT_MIME.has(mime) ? mime : undefined);
  if (docMime || DOCUMENT_EXT.has(ext)) {
    const finalMime = docMime ?? (mime && mime !== 'application/octet-stream' ? mime : 'application/octet-stream');
    return { kind: 'file', mime: finalMime, ext: ext || extForDocMime(finalMime) };
  }
  if (!BINARY_EXT.has(ext) && file.bytes.length <= MAX_TEXT_BYTES && isUtf8Text(file.bytes)) {
    return { kind: 'text', mime: 'text/plain', ext: ext || '.txt' };
  }
  return undefined;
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

function isUtf8Text(bytes: Buffer): boolean {
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]!;
    if (b === 0) return false;
    // Reject non-whitespace C0 control bytes (allow \t, \n, \v, \f, \r, and ESC for ANSI logs).
    if (b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0b && b !== 0x0c && b !== 0x0d && b !== 0x1b) {
      return false;
    }
  }
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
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
    const res = await processImageBytes(bytes, mime);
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
