/** Keep these in step with src/attachments.ts. The server checks again. */
export const PASTE_FILE_CHARS = 4000;
export const MAX_ATTACHMENTS = 8;
/** Raw bytes whose base64 still fits the 4.5MB inline image cap. */
export const MAX_IMAGE_BYTES = Math.floor(Math.floor(4.5 * 1024 * 1024) / 4) * 3;
/**
 * 边长上限（px）。放在这里而不是 `lib/imageShrink.ts`：输入框的「已压缩到 2000px 以内」提示要用它，
 * 而 `imageShrink` 现在只在**真的选了图片**时动态 import（`ChatInputBar`），常量留在那个模块里就会把
 * 整个 canvas 编码器留在首屏闭包里（perf/web-headroom，见 `docs/archive/refactor/07-spec-web-batch2.md` §4.4）。
 */
export const MAX_IMAGE_EDGE = 2000;
export const MAX_TEXT_BYTES = 8 * 1024 * 1024;
export const MAX_DOCUMENT_BYTES = 30 * 1024 * 1024;
/** 小文件转内存快照的上限阈值（8MB），大于此阈值改走 64 字节切片探查，避免多附件常驻导致内存暴涨。 */
export const MAX_MATERIALIZE_BYTES = 8 * 1024 * 1024;
/** 待发附件总量上限（64MB），防止多份大文件叠加打爆 renderer 内存或服务端单批超限。 */
export const MAX_TOTAL_ATTACHMENTS_BYTES = 64 * 1024 * 1024;

/**
 * 浏览器不支持内联展示、需要服务端 sharp 转码的图片格式。
 * 它们在送达服务端之前可以放宽到 `MAX_TEXT_BYTES`（8MB，与 `src/attachments.ts` 对齐），
 * 由服务端统一转码压进 4.5MB base64 上限；`gif` 不在其中（服务端保留动图不做转码）。
 */
const TRANSCODABLE_IMAGE_MIME = new Set([
  'image/heic',
  'image/heic-sequence',
  'image/heif',
  'image/heif-sequence',
  'image/bmp',
  'image/x-ms-bmp',
  'image/tiff',
  'image/x-tiff',
  'image/avif',
]);

const TRANSCODABLE_IMAGE_EXT = new Set(['heic', 'heif', 'bmp', 'tiff', 'tif', 'avif']);

/** 浏览器普遍无法直接在 `<img>` 中渲染的图片格式，待发列表跳过预览直接展示图片图标。 */
const NON_PREVIEWABLE_IMAGE_MIME = new Set([
  'image/heic',
  'image/heic-sequence',
  'image/heif',
  'image/heif-sequence',
  'image/tiff',
  'image/x-tiff',
]);

const NON_PREVIEWABLE_IMAGE_EXT = new Set(['heic', 'heif', 'tiff', 'tif']);

const IMAGE_MIME = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/gif',
  'image/webp',
  ...TRANSCODABLE_IMAGE_MIME,
]);

const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', ...TRANSCODABLE_IMAGE_EXT]);

const TEXT_MIME = new Set([
  'application/json',
  'application/xml',
  'application/javascript',
  'application/typescript',
  'application/x-yaml',
  'application/sql',
]);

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
  'application/rtf',
  'text/rtf',
  'application/vnd.oasis.opendocument.text',
  'application/vnd.oasis.opendocument.spreadsheet',
  'application/vnd.oasis.opendocument.presentation',
  'application/epub+zip',
  'application/zip',
  'application/x-zip-compressed',
  'application/x-tar',
  'application/gzip',
  'application/x-gzip',
  'application/x-7z-compressed',
  'application/vnd.rar',
  'application/x-rar-compressed',
  'application/x-rar',
  'application/x-bzip2',
  'application/bzip2',
  'application/x-xz',
  'application/xz',
  'message/rfc822',
  'application/vnd.sqlite3',
  'application/x-sqlite3',
  'application/vnd.apache.parquet',
  'application/x-parquet',
]);

const DOCUMENT_EXT = new Set([
  'pdf', 'ppt', 'pptx', 'doc', 'docx', 'xls', 'xlsx', 'rtf',
  'odt', 'ods', 'odp', 'epub',
  'zip', 'tar', 'gz', 'tgz', '7z', 'rar', 'bz2', 'xz',
  'eml', 'sqlite', 'db', 'parquet',
]);

export type AttachmentKind = 'image' | 'text' | 'file';

function mimeOf(file: File): string {
  return (file.type || '').toLowerCase().split(';')[0]?.trim() ?? '';
}

function fileExtension(name: string): string {
  const dot = name.lastIndexOf('.');
  if (dot < 0 || dot === name.length - 1) return '';
  return name.slice(dot + 1).toLowerCase();
}

function matchesImageSet(file: File, mimes: Set<string>, exts: Set<string>): boolean {
  const mime = mimeOf(file);
  const ext = fileExtension(file.name);
  if (mimes.has(mime)) return true;
  if ((mime === '' || mime === 'application/octet-stream') && exts.has(ext)) return true;
  return !IMAGE_MIME.has(mime) && exts.has(ext);
}

/** Whether the image requires/supports server sharp transcoding (can be up to MAX_TEXT_BYTES before transcode). */
export function isServerTranscodedImage(file: File): boolean {
  return matchesImageSet(file, TRANSCODABLE_IMAGE_MIME, TRANSCODABLE_IMAGE_EXT);
}

/** Whether browsers can generally render this image inline via `<img>`. */
export function canBrowserPreviewImage(file: File): boolean {
  return !matchesImageSet(file, NON_PREVIEWABLE_IMAGE_MIME, NON_PREVIEWABLE_IMAGE_EXT);
}

export function classifyFile(file: File): AttachmentKind | null {
  const mime = mimeOf(file);
  const ext = fileExtension(file.name);
  if (IMAGE_MIME.has(mime) || ((mime === '' || mime === 'application/octet-stream') && IMAGE_EXT.has(ext))) return 'image';
  if (DOCUMENT_MIME.has(mime)) return 'file';
  if (mime.startsWith('text/') || TEXT_EXT.has(ext) || TEXT_MIME.has(mime)) return 'text';
  if (DOCUMENT_EXT.has(ext)) return 'file';
  return null;
}

export function emptyFileError(name?: string): string {
  const label = name || '未命名文件';
  return `「${label}」没有读到内容。如果你是从微信、邮件等应用里直接拖进来的，请先复制到本机（比如桌面），再拖一次。`;
}

export function totalAttachmentBytesError(name: string, maxBytes = MAX_TOTAL_ATTACHMENTS_BYTES): string {
  const maxMb = Math.round(maxBytes / (1024 * 1024));
  const label = name || '未命名文件';
  return `「${label}」无法添加：全部待发文件总计不能超过 ${maxMb}MB，请分批发送。`;
}

export function unreadableFileError(name: string): string {
  const label = name || '未命名文件';
  return `「${label}」无法读取（常见于从微信等应用或 macOS 受保护容器目录直接拖入的文件）。请先复制到桌面或下载目录后再拖入，或点击左下角「+」按钮选择文件。`;
}

export const EMPTY_DROP_ERROR =
  '没有读到拖入的文件。如果你是从微信、邮件等应用或受保护容器目录直接拖进来的，请先复制到桌面或下载目录后再拖入，或点击左下角「+」按钮选择文件。';

export function directoryDropError(name?: string): string {
  const label = name ? `「${name}」` : '';
  return `不支持直接发送文件夹${label}，请压缩成 ZIP 后再发送，或选择里面的具体文件。`;
}

function cloneMemoryFile(file: File, buffer: ArrayBuffer): File {
  return new File([buffer], file.name, {
    type: file.type,
    lastModified: Number.isFinite(file.lastModified) ? file.lastModified : Date.now(),
  });
}

export interface AttachmentClassification {
  kind: AttachmentKind | null;
  /** 嗅探过程中读取字节失败时返回可操作的错误提示，避免误判为「不支持的文件类型」。 */
  readError?: string;
  /** 未知扩展名走 UTF-8 嗅探时已把内容读入内存，可直接复用，避免重复读取磁盘句柄。 */
  materialized?: File;
}

/**
 * 在分类的同时检查未知扩展名文件的可读性：
 * 若底层文件位于 macOS 沙盒容器目录（如微信 `Library/Containers/...`）导致浏览器拒读，
 * 区分「无权读取」与「不支持的二进制格式」。
 */
export async function classifyAttachmentWithReadCheck(file: File): Promise<AttachmentClassification> {
  if (file.size <= 0) {
    return { kind: null, readError: emptyFileError(file.name) };
  }
  const syncKind = classifyFile(file);
  if (syncKind) return { kind: syncKind };
  if (file.size > MAX_TEXT_BYTES) return { kind: null };
  if (typeof file.arrayBuffer !== 'function') return { kind: null };

  let buffer: ArrayBuffer;
  try {
    buffer = await file.arrayBuffer();
  } catch {
    return { kind: null, readError: unreadableFileError(file.name) };
  }
  if (buffer.byteLength === 0) {
    return { kind: null, readError: unreadableFileError(file.name) };
  }

  try {
    const bytes = new Uint8Array(buffer);
    if (bytes.includes(0)) return { kind: null };
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return { kind: 'text', materialized: cloneMemoryFile(file, buffer) };
  } catch {
    return { kind: null };
  }
}

/**
 * Synchronous classification with an async UTF-8 content sniff fallback so
 * extensionless or uncommon text files (Dockerfile, Makefile, .conf, .proto)
 * are accepted just like the server does.
 */
export async function classifyFileWithSniff(file: File): Promise<AttachmentKind | null> {
  const { kind } = await classifyAttachmentWithReadCheck(file);
  return kind;
}

/**
 * 立刻把已通过大小校验的文件读入内存快照：
 * 1. 若文件不可读（macOS TCC / 微信沙盒容器目录直接拖入时常见的 `NotReadableError`），在拖入当下立即报错并指明解决办法，
 *    而不是放进待发列表、等到点发送时才以 `Failed to fetch` 失败；
 * 2. 若此刻可读，转为内存 `File` 后不再依赖磁盘句柄，彻底避免发送时因文件被微信改动或沙盒授权失效导致的 `ERR_UPLOAD_FILE_CHANGED`。
 */
export async function materializeReadableFile(
  file: File,
  maxMaterializeBytes = MAX_MATERIALIZE_BYTES,
): Promise<{ ok: true; file: File } | { ok: false; error: string }> {
  if (typeof file.arrayBuffer !== 'function') return { ok: true, file };

  // 超过快照阈值的文件不全量分配内存，改为只探查前 64 字节的可读性
  if (file.size > maxMaterializeBytes) {
    const probeError = await probeFileReadable(file);
    if (probeError) {
      return { ok: false, error: probeError };
    }
    return { ok: true, file };
  }

  try {
    const buffer = await file.arrayBuffer();
    if (file.size > 0 && buffer.byteLength === 0) {
      return { ok: false, error: unreadableFileError(file.name) };
    }
    return { ok: true, file: cloneMemoryFile(file, buffer) };
  } catch {
    return { ok: false, error: unreadableFileError(file.name) };
  }
}

/** 超大图（压缩前可能高于文档上限）先做极小切片探测，只验证可读性、避免提前分配大内存。 */
export async function probeFileReadable(file: File): Promise<string | null> {
  if (file.size <= 0 || typeof file.slice !== 'function') return null;
  try {
    const slice = file.slice(0, Math.min(file.size, 64));
    if (typeof slice.arrayBuffer !== 'function') return null;
    const buf = await slice.arrayBuffer();
    if (buf.byteLength === 0) return unreadableFileError(file.name);
    return null;
  } catch {
    return unreadableFileError(file.name);
  }
}

export type MinimalDataTransfer = {
  types?: Iterable<string> | ArrayLike<string> | null;
  files?: ArrayLike<File> | null;
  items?: ArrayLike<{
    kind?: string;
    getAsFile?: () => File | null;
    webkitGetAsEntry?: () => { isDirectory?: boolean; name?: string } | null;
  }> | null;
};

export function hasFileDataTransfer(dataTransfer: MinimalDataTransfer | null | undefined): boolean {
  if (!dataTransfer) return false;
  if (dataTransfer.files && dataTransfer.files.length > 0) return true;
  if (dataTransfer.types) {
    for (const type of Array.from(dataTransfer.types)) {
      if (type === 'Files') return true;
    }
  }
  if (dataTransfer.items) {
    for (const item of Array.from(dataTransfer.items)) {
      if (item.kind === 'file') return true;
    }
  }
  return false;
}

export interface DropExtractionResult {
  files: File[];
  directories: string[];
  hasFileTransfer: boolean;
}

export function extractDroppedFiles(dataTransfer: MinimalDataTransfer | null | undefined): DropExtractionResult {
  const hasTransfer = hasFileDataTransfer(dataTransfer);
  if (!dataTransfer) return { files: [], directories: [], hasFileTransfer: false };
  const files: File[] = [];
  const directories: string[] = [];
  const items = dataTransfer.items ? Array.from(dataTransfer.items) : [];
  if (items.length > 0) {
    for (const item of items) {
      if (item.kind !== 'file') continue;
      const entry = typeof item.webkitGetAsEntry === 'function' ? item.webkitGetAsEntry() : null;
      if (entry?.isDirectory) {
        directories.push(entry.name || '');
        continue;
      }
      const file = typeof item.getAsFile === 'function' ? item.getAsFile() : null;
      if (file) files.push(file);
    }
  }
  if (files.length === 0 && directories.length === 0 && dataTransfer.files?.length) {
    files.push(...Array.from(dataTransfer.files));
  }
  return { files, directories, hasFileTransfer: hasTransfer };
}

export function attachmentError(file: File, kind: AttachmentKind | null): string | null {
  if (file.size <= 0) return emptyFileError(file.name);
  if (!kind) {
    return `不支持「${file.name || '未命名文件'}」。可以添加图片（PNG、JPEG、GIF、WebP、HEIC、BMP、TIFF、AVIF 等）、纯文本/代码文件，以及常用文档和压缩包（PDF、Office、EPUB、ZIP 等）。`;
  }
  const limit =
    kind === 'image'
      ? isServerTranscodedImage(file)
        ? MAX_TEXT_BYTES
        : MAX_IMAGE_BYTES
      : kind === 'file'
        ? MAX_DOCUMENT_BYTES
        : MAX_TEXT_BYTES;
  if (file.size > limit) {
    const mb = Math.round((limit / (1024 * 1024)) * 10) / 10;
    return `「${file.name}」超过 ${mb}MB，请缩小后再发。`;
  }
  return null;
}

/** What the user sees in the bubble. The server stores the same text. */
export function displayMessage(text: string, _files?: Array<{ name: string; kind: AttachmentKind }>): string {
  return text.trim();
}

export function pasteFileName(date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `paste-${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}-${String(date.getMilliseconds()).padStart(3, '0')}.txt`;
}

export const FILE_ACCEPT = '*/*';

const UPLOAD_URL_RE = /^\/api\/bots\/[^/]+\/uploads\/[^/?#]+(?:[?#].*)?$/;

/**
 * 为 `/api/bots/:id/uploads/:storedName` 拼上 `?filename=<原名>`，让服务端在
 * `Content-Disposition` 里回传原始文件名（浏览器会优先采用响应头里的文件名，覆盖 `<a download>`）。
 * 对 `blob:` 或外链保持原样不动。
 */
export function attachmentDownloadHref(url: string | undefined, name?: string): string | undefined {
  if (!url || !name || !UPLOAD_URL_RE.test(url)) return url;
  const hashIdx = url.indexOf('#');
  const base = hashIdx >= 0 ? url.slice(0, hashIdx) : url;
  const hash = hashIdx >= 0 ? url.slice(hashIdx) : '';
  const sep = base.includes('?') ? '&' : '?';
  return `${base}${sep}filename=${encodeURIComponent(name)}${hash}`;
}
