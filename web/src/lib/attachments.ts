import { t } from './i18n';
/** Keep these in step with src/media/inbound-attachments.ts. The server checks again. */
export const PASTE_FILE_CHARS = 4000;
export const MAX_ATTACHMENTS = 8;
/** Raw bytes whose base64 still fits the 4.5MB inline image cap. */
export const MAX_IMAGE_BYTES = Math.floor(Math.floor(4.5 * 1024 * 1024) / 4) * 3;
/** 入站原图（压缩/转码前）文件大小上限：20MB。 */
export const MAX_IMAGE_INPUT_BYTES = 20 * 1024 * 1024;
/**
 * 边长上限（px）。放在这里而不是 `lib/imageShrink.ts`：输入框的「已压缩到 1568px 以内」提示要用它，
 * 而 `imageShrink` 现在只在**真的选了图片**时动态 import（`ChatInputBar`），常量留在那个模块里就会把
 * 整个 canvas 编码器留在首屏闭包里（perf/web-headroom，见 07-spec-web-batch2 §4.4）。
 */
export const MAX_IMAGE_EDGE = 1568;

/**
 * 解码超时的专属文案（#548 review A2）。
 *
 * 必须和「超过 3.4MB，请缩小后再发」分开：超时的原因是这台设备/这张图**解不出来**，
 * 让用户去缩图是错的建议，正确动作是重试或换一张。放这里（而不是 `imageShrink`）是因为
 * `prepareAttachments` 要静态引用它，而 `imageShrink` 是按需动态 import 的。
 */
export const DECODE_TIMEOUT_NOTE = '图片解码超时，请重试或换一张。';
export const getDecodeTimeoutNote = (): string => t('chat.attach.decodeTimeout');
export const MAX_TEXT_BYTES = 500 * 1024 * 1024;
export const MAX_DOCUMENT_BYTES = 500 * 1024 * 1024;
/** 小文件转内存快照的上限阈值（8MB），大于此阈值改走 64 字节切片探查，避免多附件常驻导致内存暴涨。 */
export const MAX_MATERIALIZE_BYTES = 8 * 1024 * 1024;
/** 未知扩展名大文件的 UTF-8 头部嗅探上限（64KB）。 */
export const TEXT_PROBE_BYTES = 64 * 1024;
/** 待发附件总量上限（1GB），防止多份大文件叠加打爆磁盘配额或单批超限。 */
export const MAX_TOTAL_ATTACHMENTS_BYTES = 1024 * 1024 * 1024;

/**
 * 浏览器不支持内联展示、需要服务端 sharp 转码的图片格式。
 * 它们在送达服务端之前可以放宽到 `MAX_IMAGE_INPUT_BYTES`（20MB），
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
  const label = name || t('chat.attach.unnamedFile');
  return t('chat.attach.emptyFileError', { name: label });
}

const BINARY_EXT = new Set([
  'exe', 'dll', 'so', 'dylib', 'bin', 'o', 'a', 'lib', 'obj',
  'class', 'pyc', 'pyo', 'wasm', 'msi', 'dmg', 'iso', 'img',
  'pkg', 'deb', 'rpm', 'apk', 'ipa', 'com', 'scr',
]);

function formatLimitLabel(limitBytes: number): string {
  const gib = 1024 * 1024 * 1024;
  if (limitBytes >= gib && limitBytes % gib === 0) {
    return `${limitBytes / gib}GB`;
  }
  return `${Math.round((limitBytes / (1024 * 1024)) * 10) / 10}MB`;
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
  return len - leadIdx < expectedLen ? bytes.subarray(0, leadIdx) : bytes;
}

function isUtf8Buffer(bytes: Uint8Array, truncated: boolean): boolean {
  const slice = truncated ? trimIncompleteTrailingUtf8(bytes) : bytes;
  for (let i = 0; i < slice.length; i++) {
    const b = slice[i]!;
    if (b === 0) return false;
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

export function totalAttachmentBytesError(name: string, maxBytes = MAX_TOTAL_ATTACHMENTS_BYTES): string {
  const label = name || t('chat.attach.unnamedFile');
  return t('chat.attach.exceedsTotalError', { name: label, limit: formatLimitLabel(maxBytes) });
}

export function unreadableFileError(name: string): string {
  const label = name || t('chat.attach.unnamedFile');
  return t('chat.attach.unreadableNamed', { name: label });
}

export const EMPTY_DROP_ERROR =
  '没有读到拖入的文件。如果你是从微信、邮件等应用或受保护容器目录直接拖进来的，请先复制到桌面或下载目录后再拖入，或点击左下角「+」按钮选择文件。';
export const getEmptyDropError = (): string => t('chat.attach.unreadableGeneric');

export function directoryDropError(name?: string): string {
  const label = name ? `「${name}」` : '';
  return t('chat.attach.folderUnsupported', { name: label });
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
  if (BINARY_EXT.has(fileExtension(file.name))) return { kind: null };
  if (file.size > MAX_TEXT_BYTES) return { kind: null };

  // 大文件走头部 64KB 切片探查，避免全量读入浏览器内存。
  if (file.size > MAX_MATERIALIZE_BYTES) {
    if (typeof file.slice !== 'function') return { kind: null };
    try {
      const slice = file.slice(0, Math.min(file.size, TEXT_PROBE_BYTES));
      if (typeof slice.arrayBuffer !== 'function') return { kind: null };
      const buf = await slice.arrayBuffer();
      if (buf.byteLength === 0) return { kind: null, readError: unreadableFileError(file.name) };
      const bytes = new Uint8Array(buf);
      return isUtf8Buffer(bytes, file.size > TEXT_PROBE_BYTES) ? { kind: 'text' } : { kind: null };
    } catch {
      return { kind: null, readError: unreadableFileError(file.name) };
    }
  }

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

  const bytes = new Uint8Array(buffer);
  if (isUtf8Buffer(bytes, false)) {
    return { kind: 'text', materialized: cloneMemoryFile(file, buffer) };
  }
  return { kind: null };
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

function attachmentFileKey(file: File): string {
  const type = mimeOf(file);
  if (type.startsWith('image/')) {
    return `image\u0000${type}\u0000${file.size}`;
  }
  return `file\u0000${file.name}\u0000${file.size}\u0000${type}`;
}

/**
 * Merge pasted files from `clipboardData.items` and `clipboardData.files` without dropping items-only entries.
 *
 * In real browsers the two lists are views over the same clipboard data, yet `item.getAsFile()` and `files[i]`
 * can disagree on `lastModified` (and generated image `name`, e.g. `image.png` vs `blob`), so deduplication
 * never relies on `lastModified`: images match by `type + size`, while non-image files match by
 * `name + size + type`. Per-key occurrence counts are preserved so extra entries present only in `files` remain.
 */
export function extractPastedFiles(data: MinimalDataTransfer | null | undefined): File[] {
  if (!data) return [];
  const files: File[] = [];
  const seenCounts = new Map<string, number>();
  const items = data.items ? Array.from(data.items) : [];
  for (const item of items) {
    if (item.kind !== 'file') continue;
    const file = typeof item.getAsFile === 'function' ? item.getAsFile() : null;
    if (file) {
      files.push(file);
      const key = attachmentFileKey(file);
      seenCounts.set(key, (seenCounts.get(key) ?? 0) + 1);
    }
  }
  const dtFiles = data.files ? Array.from(data.files) : [];
  for (const file of dtFiles) {
    const key = attachmentFileKey(file);
    const seen = seenCounts.get(key) ?? 0;
    if (seen > 0) {
      seenCounts.set(key, seen - 1);
      continue;
    }
    files.push(file);
  }
  return files;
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
  const dtFiles = dataTransfer.files ? Array.from(dataTransfer.files) : [];
  if (directories.length === 0 && dtFiles.length > files.length) {
    return { files: dtFiles, directories, hasFileTransfer: hasTransfer };
  }
  if (directories.length > 0 && dtFiles.length > files.length + directories.length) {
    // Reuse attachmentFileKey so items/files disagreements on lastModified (or image name) do not duplicate entries.
    const seenFiles = new Map<string, number>();
    for (const f of files) {
      const key = attachmentFileKey(f);
      seenFiles.set(key, (seenFiles.get(key) ?? 0) + 1);
    }
    const dirCounts = new Map<string, number>();
    for (const dirName of directories) {
      if (dirName) dirCounts.set(dirName, (dirCounts.get(dirName) ?? 0) + 1);
    }
    for (const candidate of dtFiles) {
      const dirRemaining = dirCounts.get(candidate.name) ?? 0;
      if (dirRemaining > 0 && (candidate.size === 0 || !candidate.type)) {
        dirCounts.set(candidate.name, dirRemaining - 1);
        continue;
      }
      const key = attachmentFileKey(candidate);
      const seenRemaining = seenFiles.get(key) ?? 0;
      if (seenRemaining > 0) {
        seenFiles.set(key, seenRemaining - 1);
        continue;
      }
      files.push(candidate);
    }
  }
  return { files, directories, hasFileTransfer: hasTransfer };
}

export function attachmentError(file: File, kind: AttachmentKind | null): string | null {
  if (file.size <= 0) return emptyFileError(file.name);
  if (!kind) {
    return t('chat.attach.unsupportedType', { name: file.name || t('chat.attach.unnamedFile') });
  }
  const limit =
    kind === 'image'
      ? isServerTranscodedImage(file)
        ? MAX_IMAGE_INPUT_BYTES
        : MAX_IMAGE_BYTES
      : kind === 'file'
        ? MAX_DOCUMENT_BYTES
        : MAX_TEXT_BYTES;
  if (file.size > limit) {
    return t('chat.attach.exceedsSingle', { name: file.name, limit: formatLimitLabel(limit) });
  }
  return null;
}

/**
 * 同步就能断定「`prepareAttachments` 会拒收」的文件 —— 只用来算**名额**，不产出文案。
 *
 * 为什么需要它：待发列表是「先入列、后准备」（`stageIncomingFiles` 同步出卡片，异步才校验）。
 * 如果名额按用户选择顺序截 8 个，一个注定会被拒的文件（21MB 的图、空壳、.exe）就会先占掉一格，
 * 第 9 个合法文件反而被挤掉——老实现「只有通过校验的才算一个名额」因此被打破。
 * 所以入列前先过这一道：被点名的文件**不占名额、不出卡片**，但调用方仍把原始 `list` 交给
 * `prepareAttachments`，提示文案照旧由那边产出（文案只有一处，这里不复制第二份）。
 *
 * 只判同步能确定的：
 * 1. 空壳（`size <= 0`，微信/受保护容器直接拖入的常见形态）；
 * 2. 图片超过压缩前的输入上限 `MAX_IMAGE_INPUT_BYTES`（`prepareAttachments` 图片分支的第一道闸门）；
 * 3. 明确的二进制/可执行扩展名（与 `classifyAttachmentWithReadCheck` 里那条同步短路同一张 `BINARY_EXT` 表）；
 * 4. 已知类型的单文件 500MB 上限（`attachmentError` 本来就同步判得出来）。
 *
 * **不判**未知扩展名：`classifyFile` 判不出来的一律先算合法 —— 它是文本还是二进制要靠
 * `classifyAttachmentWithReadCheck` 的 UTF-8 内容嗅探，同步猜错就会把 `Dockerfile`、`.proto`
 * 这类文件挡在名额之外，又变成新的倒退。
 */
export function isSyncRejectedAttachment(file: File): boolean {
  if (!file || file.size <= 0) return true;
  const kind = classifyFile(file);
  if (kind === 'image') {
    // 图片只判压缩前的 20MB 闸门：`attachmentError` 的 3.4MB 是**压缩后**的判据，
    // 5MB 的 jpeg 压完能过，同步按 3.4MB 判会把能发的照片挤掉名额。
    return file.size > MAX_IMAGE_INPUT_BYTES;
  }
  if (kind) return attachmentError(file, kind) !== null;
  return BINARY_EXT.has(fileExtension(file.name));
}

/** What the user sees in the bubble. The server stores the same text. */
export function displayMessage(text: string, _files?: Array<{ name: string; kind: AttachmentKind }>): string {
  return text.trim();
}

export function pasteFileName(date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `paste-${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}-${String(date.getMilliseconds()).padStart(3, '0')}.txt`;
}

// Kept for backward compatibility and tests; mobile file picking uses showOpenFilePicker + omitted accept fallback.
export const FILE_ACCEPT = '*/*';
export const IMAGE_ACCEPT = 'image/*';

const UPLOAD_URL_RE = /^\/api\/bots\/[^/]+\/uploads\/[^/?#]+(?:[?#].*)?$/;

/**
 * `href` 里绝不允许出现的 scheme（B1 的渲染层闸门）。导入端已经只收本实例 upload 路径，这里是兑底：
 * 历史里已经存在的条目、旧版本写的包、手改过的数据都不该能把 `javascript:` 变成一个可点链接。
 */
// oxlint-disable-next-line eslint/no-control-regex -- 前缀里的控制字符是 ` javascript:` 这类绕过的形状
const EXECUTABLE_URL_SCHEME_RE = /^[\u0000-\u0020]*(?:javascript|data|vbscript|file):/i;

/**
 * 为 `/api/bots/:id/uploads/:storedName` 拼上 `?filename=<原名>`，让服务端在
 * `Content-Disposition` 里回传原始文件名（浏览器会优先采用响应头里的文件名，覆盖 `<a download>`）。
 * 对 `blob:` 或外链保持原样不动；可执行 / 不可信 scheme（见 {@link EXECUTABLE_URL_SCHEME_RE}）返回 `undefined`
 * ——`<a href={undefined}>` 不渲染链接，也不可点。
 */
export function attachmentDownloadHref(url: string | undefined, name?: string): string | undefined {
  if (!url) return undefined;
  if (EXECUTABLE_URL_SCHEME_RE.test(url)) return undefined;
  if (!name || !UPLOAD_URL_RE.test(url)) return url;
  const hashIdx = url.indexOf('#');
  const base = hashIdx >= 0 ? url.slice(0, hashIdx) : url;
  const hash = hashIdx >= 0 ? url.slice(hashIdx) : '';
  const sep = base.includes('?') ? '&' : '?';
  return `${base}${sep}filename=${encodeURIComponent(name)}${hash}`;
}

/**
 * 判断 `<a download>` 在这个 URL 上是否真的会下载，而不是把当前页导航走。
 *
 * 浏览器会忽略**跨域** http(s) 链接上的 `download` 属性，直接在当前页打开资源 —— 灯箱/弹窗的上下文
 * 就丢了。相对路径（`/` 开头，但排除 `//host` 协议相对地址）与 `blob:` 一定可下载；绝对 http(s)
 * 必须与当前站点同源。SSR / 无 `window` 时按 URL 形态保守判断：绝对地址一律当作跨域。
 */
export function isDirectDownloadable(url: string | undefined): boolean {
  if (!url) return false;
  if (EXECUTABLE_URL_SCHEME_RE.test(url)) return false;
  if (url.startsWith('blob:')) return true;
  if (url.startsWith('/') && !url.startsWith('//')) return true;
  const origin = typeof window !== 'undefined' ? window.location?.origin : undefined;
  if (!origin) return false;
  try {
    return new URL(url, origin).origin === origin;
  } catch {
    return false;
  }
}
