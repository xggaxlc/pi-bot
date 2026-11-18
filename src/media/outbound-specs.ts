/**
 * Outbound file specification, extension whitelist, and magic-byte validation (`send_file`).
 */

/** Same ceiling as the inbound image path: one file per call, but a round may add up. */
export const MAX_ROUND_FILES = 8;
export const MAX_ROUND_BYTES = 40 * 1024 * 1024;

export const IMAGE_MAX_BYTES = 15 * 1024 * 1024;
export const TEXT_MAX_BYTES = 8 * 1024 * 1024;
export const ARCHIVE_MAX_BYTES = 30 * 1024 * 1024;

/** Previewable inline (and openable in the lightbox). Everything else is a download card. */
export const OUTBOUND_IMAGE_EXTS = ['.png', '.jpg', '.jpeg', '.gif', '.webp'] as const;
/** Plain text / source code / markup: stored as `text/plain; charset=utf-8` (download card; sandboxed preview in UI). */
export const OUTBOUND_TEXT_EXTS = [
  '.md', '.markdown', '.txt', '.log', '.csv', '.tsv', '.json', '.jsonl', '.yaml', '.yml', '.xml', '.toml',
  '.html', '.htm', '.svg',
  '.py', '.ts', '.tsx', '.js', '.jsx', '.go', '.rs', '.java', '.c', '.h', '.cpp', '.hpp', '.sql', '.css',
  '.diff', '.patch',
] as const;
/** Archives and office/rich documents: a download card like any other file. */
export const OUTBOUND_ARCHIVE_EXTS = [
  '.zip', '.pdf',
  '.docx', '.xlsx', '.pptx', '.rtf',
  '.tar', '.gz', '.tgz', '.7z', '.bz2', '.xz',
] as const;

/**
 * Extensions that are refused *and* worth a sentence of their own: legacy binary formats without magic-free
 * validation, shell/script files, executables, and secrets.
 */
export const OUTBOUND_REJECTED_EXTS = [
  '.ppt', '.doc', '.xls',
  '.rar',
  '.sh', '.bash', '.zsh', '.fish', '.bat', '.cmd', '.ps1',
  '.exe', '.dll', '.so', '.dylib', '.bin', '.app', '.dmg', '.msi', '.deb', '.rpm', '.com', '.scr', '.jar',
  '.env', '.pem', '.key', '.p12', '.pfx', '.kdbx',
] as const;

/** Secrets have no extension at all (`path.extname('.env')` is `''`), so they are matched by file name. */
const SECRET_BASENAMES = new Set(['.env', '.pem', '.key', '.p12', '.pfx', '.kdbx']);

/** Why a delivery attempt ended. Logged and echoed back to the model, so the codes are stable strings. */
export type OutboundCode =
  | 'ok'
  | 'empty_path'
  | 'not_found'
  | 'outside_root'
  | 'symlink'
  | 'not_regular'
  | 'type_not_allowed'
  | 'magic_mismatch'
  | 'empty_file'
  | 'too_large'
  | 'round_limit'
  | 'round_bytes'
  | 'archived'
  | 'disk_error'
  | 'conversation_error';

export class OutboundFileError extends Error {
  constructor(
    readonly code: OutboundCode,
    message: string,
  ) {
    super(message);
    this.name = 'OutboundFileError';
  }
}

export type OutboundKind = 'image' | 'file';

export type OutboundMagic =
  | 'png'
  | 'jpeg'
  | 'gif'
  | 'webp'
  | 'pdf'
  | 'zip'
  | 'gzip'
  | '7z'
  | 'bz2'
  | 'xz'
  | 'tar'
  | 'rtf';

export interface OutboundSpec {
  kind: OutboundKind;
  maxBytes: number;
  /** Mime of the stored copy; taken from the whitelist, never from the caller. */
  mime: string;
  /** Magic-number family that has to match the extension. Text has none: it is validated as UTF-8 instead. */
  magic?: OutboundMagic;
}

interface FileSpecEntry {
  ext: string;
  spec: OutboundSpec;
  label: string;
}

const FILE_SPEC_ENTRIES: readonly FileSpecEntry[] = [
  { ext: '.png', spec: { kind: 'image', maxBytes: IMAGE_MAX_BYTES, mime: 'image/png', magic: 'png' }, label: 'PNG 图片' },
  { ext: '.jpg', spec: { kind: 'image', maxBytes: IMAGE_MAX_BYTES, mime: 'image/jpeg', magic: 'jpeg' }, label: 'JPEG 图片' },
  { ext: '.jpeg', spec: { kind: 'image', maxBytes: IMAGE_MAX_BYTES, mime: 'image/jpeg', magic: 'jpeg' }, label: 'JPEG 图片' },
  { ext: '.gif', spec: { kind: 'image', maxBytes: IMAGE_MAX_BYTES, mime: 'image/gif', magic: 'gif' }, label: 'GIF 图片' },
  { ext: '.webp', spec: { kind: 'image', maxBytes: IMAGE_MAX_BYTES, mime: 'image/webp', magic: 'webp' }, label: 'WebP 图片' },
  { ext: '.pdf', spec: { kind: 'file', maxBytes: ARCHIVE_MAX_BYTES, mime: 'application/pdf', magic: 'pdf' }, label: 'PDF 文档' },
  {
    ext: '.docx',
    spec: {
      kind: 'file',
      maxBytes: ARCHIVE_MAX_BYTES,
      mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      magic: 'zip',
    },
    label: 'Word 文档',
  },
  {
    ext: '.xlsx',
    spec: {
      kind: 'file',
      maxBytes: ARCHIVE_MAX_BYTES,
      mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      magic: 'zip',
    },
    label: 'Excel 表格',
  },
  {
    ext: '.pptx',
    spec: {
      kind: 'file',
      maxBytes: ARCHIVE_MAX_BYTES,
      mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      magic: 'zip',
    },
    label: 'PPT 演示文稿',
  },
  { ext: '.rtf', spec: { kind: 'file', maxBytes: ARCHIVE_MAX_BYTES, mime: 'application/rtf', magic: 'rtf' }, label: 'RTF 文档' },
  { ext: '.zip', spec: { kind: 'file', maxBytes: ARCHIVE_MAX_BYTES, mime: 'application/zip', magic: 'zip' }, label: 'ZIP 压缩包' },
  { ext: '.tar', spec: { kind: 'file', maxBytes: ARCHIVE_MAX_BYTES, mime: 'application/x-tar', magic: 'tar' }, label: 'TAR 归档' },
  { ext: '.gz', spec: { kind: 'file', maxBytes: ARCHIVE_MAX_BYTES, mime: 'application/gzip', magic: 'gzip' }, label: 'GZIP 压缩包' },
  { ext: '.tgz', spec: { kind: 'file', maxBytes: ARCHIVE_MAX_BYTES, mime: 'application/gzip', magic: 'gzip' }, label: 'TGZ 压缩包' },
  { ext: '.7z', spec: { kind: 'file', maxBytes: ARCHIVE_MAX_BYTES, mime: 'application/x-7z-compressed', magic: '7z' }, label: '7Z 压缩包' },
  { ext: '.bz2', spec: { kind: 'file', maxBytes: ARCHIVE_MAX_BYTES, mime: 'application/x-bzip2', magic: 'bz2' }, label: 'BZIP2 压缩包' },
  { ext: '.xz', spec: { kind: 'file', maxBytes: ARCHIVE_MAX_BYTES, mime: 'application/x-xz', magic: 'xz' }, label: 'XZ 压缩包' },
];

const FILE_SPECS = new Map<string, OutboundSpec>(FILE_SPEC_ENTRIES.map((entry) => [entry.ext, entry.spec]));

const TEXT_EXTS = new Set<string>(OUTBOUND_TEXT_EXTS);
const REJECTED_EXTS = new Set<string>(OUTBOUND_REJECTED_EXTS);

/** Human label for a delivered file, e.g. `PNG 图片` / `TXT 文件`. */
export const TYPE_LABELS = new Map<string, string>([
  ...FILE_SPEC_ENTRIES.map((entry): [string, string] => [entry.ext, entry.label]),
  ['.md', 'Markdown 文件'],
  ['.markdown', 'Markdown 文件'],
  ['.json', 'JSON 文件'],
  ['.jsonl', 'JSONL 文件'],
  ['.csv', 'CSV 文件'],
  ['.tsv', 'TSV 文件'],
  ['.yaml', 'YAML 文件'],
  ['.yml', 'YAML 文件'],
  ['.xml', 'XML 文件'],
  ['.toml', 'TOML 文件'],
  ['.html', 'HTML 文件'],
  ['.htm', 'HTML 文件'],
  ['.svg', 'SVG 矢量图'],
  ['.log', '日志文件'],
  ['.diff', 'Diff 文件'],
  ['.patch', '补丁文件'],
]);

/** Executables that a `.txt` / `.json` / `.tar` disguise would otherwise smuggle past validation. */
const BINARY_MAGICS: Array<{ label: string; bytes: readonly number[] }> = [
  { label: 'ELF', bytes: [0x7f, 0x45, 0x4c, 0x46] },
  // Mach-O, both endiannesses, plus the fat/universal headers.
  { label: 'Mach-O', bytes: [0xfe, 0xed, 0xfa, 0xce] },
  { label: 'Mach-O', bytes: [0xfe, 0xed, 0xfa, 0xcf] },
  { label: 'Mach-O', bytes: [0xce, 0xfa, 0xed, 0xfe] },
  { label: 'Mach-O', bytes: [0xcf, 0xfa, 0xed, 0xfe] },
  { label: 'Mach-O', bytes: [0xca, 0xfe, 0xba, 0xbe] },
  { label: 'Mach-O', bytes: [0xbe, 0xba, 0xfe, 0xca] },
  // PE / DOS: every Windows executable starts with `MZ`.
  { label: 'PE', bytes: [0x4d, 0x5a] },
];

function hasBytes(head: Buffer, expected: readonly number[], offset = 0): boolean {
  if (head.length < offset + expected.length) return false;
  for (let i = 0; i < expected.length; i += 1) {
    if (head[offset + i] !== expected[i]) return false;
  }
  return true;
}

function magicPrefix(expected: readonly number[], offset = 0): (head: Buffer) => boolean {
  return (head) => hasBytes(head, expected, offset);
}

const MAGIC_CHECKS: Record<OutboundMagic, (head: Buffer) => boolean> = {
  png: magicPrefix([0x89, 0x50, 0x4e, 0x47]),
  jpeg: magicPrefix([0xff, 0xd8, 0xff]),
  gif: magicPrefix([0x47, 0x49, 0x46, 0x38]),
  webp: (head) => hasBytes(head, [0x52, 0x49, 0x46, 0x46], 0) && hasBytes(head, [0x57, 0x45, 0x42, 0x50], 8),
  pdf: magicPrefix([0x25, 0x50, 0x44, 0x46, 0x2d]),
  zip: magicPrefix([0x50, 0x4b]),
  gzip: magicPrefix([0x1f, 0x8b]),
  '7z': magicPrefix([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]),
  bz2: magicPrefix([0x42, 0x5a, 0x68]),
  xz: magicPrefix([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00]),
  tar: (head) => head.length >= 265 && hasBytes(head, [0x75, 0x73, 0x74, 0x61, 0x72], 257),
  rtf: magicPrefix([0x7b, 0x5c, 0x72, 0x74, 0x66]),
};

/**
 * The whitelist, as a decision. Extension only — the caller supplies no MIME, and none is trusted.
 * Throws `type_not_allowed` for everything outside the three tables above.
 */
export function classifyOutboundExt(rawExt: string, rawName?: string): OutboundSpec & { ext: string } {
  const ext = rawExt.toLowerCase();
  const base = (rawName ?? '').toLowerCase();
  if (base && (SECRET_BASENAMES.has(base) || base.startsWith('.env.'))) {
    throw new OutboundFileError('type_not_allowed', `不允许投递密钥 / 环境变量文件（${base}）。`);
  }
  if (!ext) {
    throw new OutboundFileError('type_not_allowed', '没有扩展名的文件不能投递：先确认它是什么类型。');
  }
  const spec = FILE_SPECS.get(ext);
  if (spec) return { ...spec, ext };
  if (TEXT_EXTS.has(ext)) {
    return { kind: 'file', maxBytes: TEXT_MAX_BYTES, mime: 'text/plain; charset=utf-8', ext };
  }
  if (REJECTED_EXTS.has(ext)) {
    throw new OutboundFileError('type_not_allowed', `不允许投递 ${ext} 文件（可执行文件 / 脚本 / 密钥 / 旧版二进制容器）。`);
  }
  throw new OutboundFileError(
    'type_not_allowed',
    `不支持的文件类型 ${ext}。可投递：图片（png/jpg/gif/webp）、纯文本与源码（含 html/svg）、pdf、office（docx/xlsx/pptx/rtf）、压缩包（zip/tar/gz/tgz/7z/bz2/xz）。`,
  );
}

/** Magic-number check for the types where the extension alone is not evidence enough. */
export function matchesMagic(magic: OutboundMagic, head: Buffer): boolean {
  const check = MAGIC_CHECKS[magic];
  return check ? check(head) : false;
}

/** The label of the executable a buffer starts with, if any. Used to keep binaries out of outbound deliveries. */
export function executableMagic(bytes: Buffer): string | undefined {
  return BINARY_MAGICS.find((magic) => hasBytes(bytes, magic.bytes))?.label;
}

/** Text is accepted only when it decodes as UTF-8 and holds no NUL — the same rule `attachments.ts` uses. */
export function isUtf8Text(bytes: Buffer): boolean {
  if (bytes.includes(0)) return false;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

/**
 * Content check, after the bytes are in hand. Images / documents / archives must carry their own magic (and never
 * start with executable headers); text must be UTF-8 and must not be an executable wearing a `.txt` hat.
 */
export function validateOutboundContent(spec: OutboundSpec, bytes: Buffer, displayName: string): void {
  if (bytes.length === 0) throw new OutboundFileError('empty_file', `「${displayName}」是空文件，不能投递。`);
  const executable = executableMagic(bytes);
  if (executable) {
    throw new OutboundFileError('magic_mismatch', `「${displayName}」是 ${executable} 可执行文件，不能投递。`);
  }
  if (spec.magic) {
    if (!matchesMagic(spec.magic, bytes)) {
      throw new OutboundFileError(
        'magic_mismatch',
        `「${displayName}」的内容和扩展名不一致（不是 ${spec.magic.toUpperCase()}），不能投递。`,
      );
    }
    return;
  }
  if (!isUtf8Text(bytes)) {
    throw new OutboundFileError('magic_mismatch', `「${displayName}」不是 UTF-8 文本，不能投递。`);
  }
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 102.4) / 10} KB`;
  return `${Math.round(bytes / (1024 * 102.4)) / 10} MB`;
}
