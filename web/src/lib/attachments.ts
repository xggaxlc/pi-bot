/** Keep these in step with src/attachments.ts. The server checks again. */
export const PASTE_FILE_CHARS = 4000;
export const MAX_ATTACHMENTS = 8;
/** Raw bytes whose base64 still fits the 4.5MB inline image cap. */
export const MAX_IMAGE_BYTES = Math.floor(Math.floor(4.5 * 1024 * 1024) / 4) * 3;
export const MAX_TEXT_BYTES = 8 * 1024 * 1024;
export const MAX_DOCUMENT_BYTES = 30 * 1024 * 1024;

const IMAGE_MIME = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp']);
const TEXT_EXT = new Set([
  'txt', 'md', 'markdown', 'json', 'jsonl', 'csv', 'tsv', 'yaml', 'yml', 'xml',
  'html', 'htm', 'css', 'js', 'jsx', 'mjs', 'cjs', 'ts', 'tsx', 'py', 'go', 'rs',
  'java', 'rb', 'php', 'sh', 'bash', 'zsh', 'sql', 'log', 'toml', 'ini', 'env',
  'vue', 'svelte', 'c', 'h', 'cpp', 'hpp', 'cc', 'cs', 'kt', 'swift', 'lua',
  'diff', 'patch', 'tex', 'rst', 'svg', 'graphql', 'prisma',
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

const DOCUMENT_EXT = new Set([
  'pdf', 'ppt', 'pptx', 'doc', 'docx', 'xls', 'xlsx',
  'zip', 'tar', 'gz', 'tgz', '7z',
]);

export type AttachmentKind = 'image' | 'text' | 'file';

export function classifyFile(file: File): AttachmentKind | null {
  const mime = (file.type || '').toLowerCase().split(';')[0]?.trim() ?? '';
  const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
  if (IMAGE_MIME.has(mime) || ((mime === '' || mime === 'application/octet-stream') && IMAGE_EXT.has(ext))) return 'image';
  if (mime.startsWith('text/') || TEXT_EXT.has(ext)) return 'text';
  if (['application/json', 'application/xml', 'application/javascript', 'application/typescript', 'application/x-yaml', 'application/sql'].includes(mime)) {
    return 'text';
  }
  if (DOCUMENT_MIME.has(mime) || DOCUMENT_EXT.has(ext)) return 'file';
  return null;
}

export function attachmentError(file: File, kind: AttachmentKind | null): string | null {
  if (!kind) return `不支持「${file.name || '未命名文件'}」。可以添加图片（png、jpeg、gif、webp）、文本文件和常用文档（PDF、PPT、Word、Excel、压缩包等）。`;
  if (file.size === 0) return `「${file.name}」是空的。`;
  const limit = kind === 'image' ? MAX_IMAGE_BYTES : kind === 'file' ? MAX_DOCUMENT_BYTES : MAX_TEXT_BYTES;
  if (file.size > limit) {
    const mb = Math.round((limit / (1024 * 1024)) * 10) / 10;
    return `「${file.name}」超过 ${mb}MB，请缩小后再发。`;
  }
  return null;
}

/** What the user sees in the bubble. The server stores the same text. */
export function displayMessage(text: string, files: Array<{ name: string; kind: AttachmentKind }>): string {
  const parts: string[] = [];
  const body = text.trim();
  if (body) parts.push(body);
  if (files.length > 0) {
    parts.push(files.map((file) => `${file.kind === 'image' ? '图片' : '文件'}：${file.name}`).join('\n'));
  }
  return parts.join('\n\n');
}

export function pasteFileName(date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `paste-${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}-${String(date.getMilliseconds()).padStart(3, '0')}.txt`;
}

export const FILE_ACCEPT = [
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'text/*',
  ...Array.from(TEXT_EXT).map((ext) => `.${ext}`),
  ...Array.from(DOCUMENT_EXT).map((ext) => `.${ext}`),
].join(',');
