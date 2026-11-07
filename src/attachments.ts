import fs from 'node:fs';
import path from 'node:path';
import sharp, { type Metadata } from 'sharp';
import type { ImageContent, TextContent } from '@earendil-works/pi-ai';
import { botUploadsDir, ensureDir } from './config.js';

/** A pasted block longer than this is stored as a file. The model reads it by path. */
export const PASTE_FILE_CHARS = 4000;
export const MAX_ATTACHMENTS = 8;
/**
 * Providers take an inline image only up to 4.5MB of base64, and at most 2000px on a side.
 * The file itself has to stay under the base64 cap.
 */
const MAX_IMAGE_BASE64_CHARS = Math.floor(4.5 * 1024 * 1024);
export const MAX_IMAGE_BYTES = Math.floor(MAX_IMAGE_BASE64_CHARS / 4) * 3;
export const MAX_IMAGE_EDGE = 2000;
export const MAX_TEXT_BYTES = 8 * 1024 * 1024;
export const MAX_DOCUMENT_BYTES = 30 * 1024 * 1024;
/** Splits the short bubble text from the path note the model sees. */
export const ATTACHMENT_NOTE_MARK = '\n\n这些文件已经在磁盘上。';
export const ATTACHMENT_GUIDE_TEXT =
  '文本用 read 按路径读取需要的部分。图片可以直接看。PDF/PPT/Word/Excel 等各类文档在磁盘上，可使用 bash 工具配合 python3（环境中已内置 pdfplumber, pptx, docx 等库）按路径直接解析读取。';

const IMAGE_MIME = new Map<string, string>([
  ['image/png', 'image/png'],
  ['image/jpeg', 'image/jpeg'],
  ['image/jpg', 'image/jpeg'],
  ['image/gif', 'image/gif'],
  ['image/webp', 'image/webp'],
]);

const IMAGE_EXT = new Map<string, string>([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'],
  ['.webp', 'image/webp'],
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
  ['.zip', 'application/zip'],
  ['.tar', 'application/x-tar'],
  ['.gz', 'application/gzip'],
  ['.tgz', 'application/gzip'],
  ['.7z', 'application/x-7z-compressed'],
]);

const DOCUMENT_MIME = new Set([
  'application/pdf',
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/x-mspowerpoint',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/zip',
  'application/x-zip-compressed',
  'application/x-tar',
  'application/gzip',
  'application/x-gzip',
  'application/x-7z-compressed',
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

export function displayMessage(text: string, files: Array<{ name: string; kind: 'image' | 'text' | 'file' }>): string {
  const parts: string[] = [];
  const body = text.trim();
  if (body) parts.push(body);
  if (files.length > 0) {
    parts.push(files.map((file) => `${file.kind === 'image' ? '图片' : '文件'}：${file.name}`).join('\n'));
  }
  return parts.join('\n\n');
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
      throw new AttachmentError(`不支持「${file.name || '未命名文件'}」。可以添加图片（png、jpeg、gif、webp）、文本文件和常用文档（PDF、PPT、Word、Excel、压缩包等）。`);
    }
    if (file.bytes.length === 0) throw new AttachmentError(`「${file.name}」是空的。`);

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
      const processed = await processImage(file.name, kind.mime, file.bytes);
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

/** Basename only. `..` and nested paths are refused. */
export function resolveUpload(botId: string, rawName: string): string | undefined {
  if (!rawName || rawName === '.' || rawName === '..' || rawName !== path.basename(rawName)) return undefined;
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

export function uploadContentType(storedName: string): string {
  const ext = path.extname(storedName).toLowerCase();
  const imgMime = IMAGE_EXT.get(ext);
  if (imgMime) return imgMime;
  const docMime = DOCUMENT_EXT.get(ext);
  if (docMime) return docMime;
  if (TEXT_EXT.has(ext)) return 'text/plain; charset=utf-8';
  return 'application/octet-stream';
}

function classify(file: IncomingFile): { kind: 'image' | 'text' | 'file'; mime: string; ext: string } | undefined {
  const name = file.name || 'file';
  const ext = path.extname(name).toLowerCase();
  const mime = file.mime.toLowerCase().split(';')[0]?.trim() ?? '';
  const imageMime = IMAGE_MIME.get(mime) ?? (mime === '' || mime === 'application/octet-stream' ? IMAGE_EXT.get(ext) : undefined);
  if (imageMime) return { kind: 'image', mime: imageMime, ext: ext || extForMime(imageMime) };
  if (mime.startsWith('text/') || TEXT_EXT.has(ext) || mime === 'application/json' || mime === 'application/xml' || mime === 'application/javascript' || mime === 'application/typescript' || mime === 'application/x-yaml' || mime === 'application/sql') {
    return { kind: 'text', mime: mime.startsWith('text/') ? mime : 'text/plain', ext: ext || '.txt' };
  }
  const docMime = DOCUMENT_EXT.get(ext) ?? (DOCUMENT_MIME.has(mime) ? mime : undefined);
  if (docMime || DOCUMENT_EXT.has(ext)) {
    const finalMime = docMime ?? (mime && mime !== 'application/octet-stream' ? mime : 'application/octet-stream');
    return { kind: 'file', mime: finalMime, ext: ext || extForDocMime(finalMime) };
  }
  return undefined;
}

function extForDocMime(mime: string): string {
  switch (mime) {
    case 'application/pdf': return '.pdf';
    case 'application/vnd.ms-powerpoint': return '.ppt';
    case 'application/vnd.openxmlformats-officedocument.presentationml.presentation': return '.pptx';
    case 'application/msword': return '.doc';
    case 'application/vnd.openxmlformats-officedocument.wordprocessingml.document': return '.docx';
    case 'application/vnd.ms-excel': return '.xls';
    case 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': return '.xlsx';
    case 'application/zip':
    case 'application/x-zip-compressed': return '.zip';
    case 'application/x-tar': return '.tar';
    case 'application/gzip':
    case 'application/x-gzip': return '.gz';
    case 'application/x-7z-compressed': return '.7z';
    default: return '.bin';
  }
}

function extForMime(mime: string): string {
  if (mime === 'image/jpeg') return '.jpg';
  if (mime === 'image/gif') return '.gif';
  if (mime === 'image/webp') return '.webp';
  return '.png';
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
  if (bytes.includes(0)) return false;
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

async function processImage(
  name: string,
  mime: string,
  bytes: Buffer,
): Promise<{ bytes: Buffer; mime: string }> {
  // 1. GIF 动图：D10 规定「GIF 超限明确阻断不静默丢帧」
  if (mime === 'image/gif') {
    const size = imageEdges(bytes, mime);
    if (!size) throw new AttachmentError(`「${name}」不是一张有效的图片。`);
    if (size.width > MAX_IMAGE_EDGE || size.height > MAX_IMAGE_EDGE) {
      throw new AttachmentError(`「${name}」尺寸超过 ${MAX_IMAGE_EDGE}×${MAX_IMAGE_EDGE}，请缩小后再发。`);
    }
    return { bytes, mime };
  }

  // 2. 静态图片：sharp 读取元数据校验有效性
  let metadata: Metadata;
  try {
    metadata = await sharp(bytes).metadata();
  } catch {
    throw new AttachmentError(`「${name}」不是一张有效的图片。`);
  }

  const width = metadata.width;
  const height = metadata.height;
  if (!width || !height) {
    throw new AttachmentError(`「${name}」不是一张有效的图片。`);
  }

  // 考虑 EXIF 旋转后的有效显示边长（orientation 5..8 会交换宽高）
  const orientation = metadata.orientation ?? 1;
  const isRotated90 = orientation >= 5 && orientation <= 8;
  const effectiveWidth = isRotated90 ? height : width;
  const effectiveHeight = isRotated90 ? width : height;
  const needsResize = effectiveWidth > MAX_IMAGE_EDGE || effectiveHeight > MAX_IMAGE_EDGE;

  try {
    let pipeline = sharp(bytes).rotate(); // 自动按 EXIF 纠偏方向并剥离敏感 EXIF 元数据

    if (needsResize) {
      pipeline = pipeline.resize({
        width: MAX_IMAGE_EDGE,
        height: MAX_IMAGE_EDGE,
        fit: 'inside',
        withoutEnlargement: true,
      });
    }

    if (mime === 'image/jpeg') {
      pipeline = pipeline.jpeg({ quality: 85 });
    } else if (mime === 'image/png') {
      pipeline = pipeline.png({ compressionLevel: 8 });
    } else if (mime === 'image/webp') {
      pipeline = pipeline.webp({ quality: 85 });
    }

    const processed = await pipeline.toBuffer();

    // D10 规则：若尺寸本就在 2000px 盒内，且压缩后体积不小于原图，回退原图
    if (!needsResize && processed.length >= bytes.length) {
      return { bytes, mime };
    }

    return { bytes: processed, mime };
  } catch (err) {
    if (err instanceof AttachmentError) throw err;
    throw new AttachmentError(`处理「${name}」失败: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function imageEdges(bytes: Buffer, mime: string): { width: number; height: number } | undefined {
  if (mime === 'image/png') {
    if (bytes.length < 24 || bytes.toString('hex', 0, 8) !== '89504e470d0a1a0a') return undefined;
    return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  }
  if (mime === 'image/gif') {
    if (bytes.length < 10 || (bytes.toString('ascii', 0, 4) !== 'GIF8')) return undefined;
    return { width: bytes.readUInt16LE(6), height: bytes.readUInt16LE(8) };
  }
  if (mime === 'image/webp') return webpEdges(bytes);
  if (mime === 'image/jpeg') return jpegEdges(bytes);
  return undefined;
}

function webpEdges(bytes: Buffer): { width: number; height: number } | undefined {
  if (bytes.length < 30 || bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WEBP') return undefined;
  const fourcc = bytes.toString('ascii', 12, 16);
  if (fourcc === 'VP8 ') return { width: bytes.readUInt16LE(26) & 0x3fff, height: bytes.readUInt16LE(28) & 0x3fff };
  if (fourcc === 'VP8L') {
    const bits = bytes.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
  }
  if (fourcc === 'VP8X') {
    const uint24 = (offset: number) => bytes.readUInt16LE(offset) + (bytes[offset + 2]! << 16);
    return { width: uint24(24) + 1, height: uint24(27) + 1 };
  }
  return undefined;
}

function jpegEdges(bytes: Buffer): { width: number; height: number } | undefined {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return undefined;
  for (let offset = 2; offset + 9 <= bytes.length;) {
    if (bytes[offset] !== 0xff) return undefined;
    const marker = bytes[offset + 1]!;
    if (marker === 0xff) {
      offset += 1;
      continue;
    }
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { width: bytes.readUInt16BE(offset + 7), height: bytes.readUInt16BE(offset + 5) };
    }
    offset += 2 + bytes.readUInt16BE(offset + 2);
  }
  return undefined;
}
