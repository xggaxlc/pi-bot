import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Context, JsonValue } from '@earendil-works/chord';
import type { ExecutionEnv } from '@earendil-works/pi-durable/env';
import { PATHS, botUploadsDir, ensureDir } from './config.js';
import { isInside } from './domain/security.js';

/**
 * Bot → conversation file delivery (`send_file`), the opposite direction of `attachments.ts`.
 *
 * What makes this direction different, and the reason it is a module of its own rather than a flag on
 * `storeAttachments`:
 *
 * - **Nothing goes into the model context.** The entry we write is display-only (`isDisplayOnly` in pi-durable:
 *   no `model`, no `head`), so the bytes never become base64 messages and the conversation is not re-run for it.
 *   `storeAttachments` / `modelContent` exist for the *inbound* direction (user upload → model) and are never
 *   called here.
 * - **The caller is untrusted.** The path comes from the model, so it is resolved against the bot's single root,
 *   containment is decided by `realpath` (`isInside`), symlinks are refused, and the bytes are read from an
 *   `O_NOFOLLOW` fd — never re-opened by path (no check-then-copy window).
 * - **The stored name must not be guessable.** `GET /api/bots/:id/uploads/:name` has no per-file authorization
 *   (the optional access-password gate of D236 guards the whole `/api/*` surface, not individual files), so a
 *   stored name derived from the original one would turn "can read the workspace" into "guess a URL and download
 *   it". Every delivered file therefore lands under a random 128-bit prefix, and the original name is only kept
 *   for display.
 */

/** Same ceiling as the inbound image path: one file per call, but a round may add up. */
export const MAX_ROUND_FILES = 8;
export const MAX_ROUND_BYTES = 40 * 1024 * 1024;

export const IMAGE_MAX_BYTES = 15 * 1024 * 1024;
export const TEXT_MAX_BYTES = 8 * 1024 * 1024;
export const ARCHIVE_MAX_BYTES = 30 * 1024 * 1024;

/** Previewable inline (and openable in the lightbox). Everything else is a download card. */
export const OUTBOUND_IMAGE_EXTS = ['.png', '.jpg', '.jpeg', '.gif', '.webp'] as const;
/** Plain text / source code: a card with a download link, never a preview (no markdown / pdf.js rendering). */
export const OUTBOUND_TEXT_EXTS = [
  '.md', '.markdown', '.txt', '.log', '.csv', '.tsv', '.json', '.jsonl', '.yaml', '.yml', '.xml', '.toml',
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
 * Extensions that are refused *and* worth a sentence of their own: they render as markup or run as code in a
 * browser, or they are a container for something executable. `.svg` / `.html` are the two that actually bite — a
 * file card pointing at an unauthenticated endpoint that returns `image/svg+xml` is a stored-XSS shape.
 */
export const OUTBOUND_REJECTED_EXTS = [
  '.svg', '.html', '.htm',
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
const TYPE_LABELS = new Map<string, string>([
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
    throw new OutboundFileError('type_not_allowed', `不允许投递 ${ext} 文件（可执行 / 脚本 / 密钥 / 会被浏览器执行的风险类型）。`);
  }
  throw new OutboundFileError(
    'type_not_allowed',
    `不支持的文件类型 ${ext}。可投递：图片（png/jpg/gif/webp）、纯文本与源码、pdf、office（docx/xlsx/pptx/rtf）、压缩包（zip/tar/gz/tgz/7z/bz2/xz）。`,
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

/** Same shape as the realpath helper in `approvals.ts`: an absent target resolves through its nearest ancestor. */
function realpathOf(target: string): string | undefined {
  try {
    return fs.realpathSync(target);
  } catch {
    const parent = path.dirname(target);
    if (parent === target) return undefined;
    return realpathOf(parent);
  }
}

export interface ResolvedSource {
  /** Absolute path of the file on disk (never handed to the model, never logged). */
  path: string;
  /** Basename, used as the display name. */
  name: string;
  ext: string;
  size: number;
}

/**
 * What a failure message may repeat back: a relative path the caller typed, or just the basename when it handed in an
 * absolute one. The tool result never carries a resolved absolute path.
 */
function echoPath(raw: string): string {
  return path.isAbsolute(raw) ? path.basename(raw) : raw;
}

/**
 * Resolve the model's `path` against the bot's single root.
 *
 * Relative paths are relative to the root; an absolute path is accepted only when it is inside it. Containment is
 * decided on `realpath` (`isInside`), so `..` and symlinks are judged by where they actually land rather than by
 * string shape. The lstat pass then refuses a symlink even when it points *inside*: the caller asked to send a
 * file, not to send whatever a link happens to point at later.
 */
export function resolveOutboundSource(root: string, rawPath: string): ResolvedSource {
  const raw = rawPath.trim();
  if (!raw) throw new OutboundFileError('empty_path', 'path 不能为空：给出工作区内的文件路径。');
  const target = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(root, raw);
  const shown = echoPath(raw);
  const secretsRoot = path.resolve(PATHS.secrets);
  const secretsSep = secretsRoot.endsWith(path.sep) ? secretsRoot : `${secretsRoot}${path.sep}`;
  if (
    target === secretsRoot ||
    target.startsWith(secretsSep) ||
    (fs.existsSync(secretsRoot) && isInside(secretsRoot, target, realpathOf))
  ) {
    throw new OutboundFileError('outside_root', '策略禁止投递隔离凭据目录中的文件。');
  }
  if (!isInside(root, target, realpathOf)) {
    throw new OutboundFileError(
      'outside_root',
      `只能投递工作区内的文件（${shown} 不在工作区里，或经由 .. / 软链接跳出去了）。`,
    );
  }
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(target);
  } catch {
    throw new OutboundFileError('not_found', `文件不存在：${shown}`);
  }
  if (stat.isSymbolicLink()) throw new OutboundFileError('symlink', `「${shown}」是符号链接，不能投递。用真实文件路径。`);
  if (!stat.isFile()) throw new OutboundFileError('not_regular', `「${shown}」不是普通文件（目录 / 设备 / FIFO 都不行）。`);
  if (stat.size === 0) throw new OutboundFileError('empty_file', `「${shown}」是空文件，不能投递。`);
  return {
    path: target,
    name: path.basename(target) || 'file',
    ext: path.extname(target).toLowerCase(),
    size: stat.size,
  };
}

/**
 * Read the bytes through an `O_NOFOLLOW` fd, so the inode we validated is the inode we copy: a symlink swapped in
 * between `lstat` and the read fails to open instead of redirecting the copy.
 */
export function readOutboundSource(source: ResolvedSource, maxBytes: number): Buffer {
  let fd: number;
  try {
    fd = fs.openSync(source.path, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ELOOP') throw new OutboundFileError('symlink', `「${source.name}」是符号链接，不能投递。`);
    if (code === 'ENOENT') throw new OutboundFileError('not_found', `文件已不存在：${source.name}`);
    if (code === 'EACCES' || code === 'EPERM') throw new OutboundFileError('not_regular', `没有读取「${source.name}」的权限。`);
    throw new OutboundFileError('not_found', `打不开「${source.name}」（${code ?? 'unknown'}）。`);
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new OutboundFileError('not_regular', `「${source.name}」不是普通文件，不能投递。`);
    if (stat.size === 0) throw new OutboundFileError('empty_file', `「${source.name}」是空文件，不能投递。`);
    if (stat.size > maxBytes) {
      throw new OutboundFileError(
        'too_large',
        `「${source.name}」${formatBytes(stat.size)}，超过单文件上限 ${formatBytes(maxBytes)}，不能投递。`,
      );
    }
    const bytes = fs.readFileSync(fd);
    if (bytes.length === 0) throw new OutboundFileError('empty_file', `「${source.name}」是空文件，不能投递。`);
    if (bytes.length > maxBytes) {
      throw new OutboundFileError(
        'too_large',
        `「${source.name}」${formatBytes(bytes.length)}，超过单文件上限 ${formatBytes(maxBytes)}，不能投递。`,
      );
    }
    return bytes;
  } finally {
    fs.closeSync(fd);
  }
}

export interface RemoteOutboundSourceInput {
  /** The conversation's execution environment — the machine the bytes must come from (R-f). */
  env: ExecutionEnv;
  /** That machine's working directory for this conversation (`api.env.cwd`); the root files must stay inside. */
  root: string;
  rawPath: string;
  context: Context;
}

/**
 * The bytes of one file **on the conversation's machine** (R-f).
 *
 * Same checks as the local path, with the one operation that cannot be local: the real path is resolved on that
 * machine (`env.canonicalPath`), so a symlink is followed *there* and containment is judged against that machine's
 * working directory with the same `isInside`. A path that leaves the root, names a directory, is empty or is larger
 * than the single-file limit fails here, before anything is copied — and nothing here ever reads this server's
 * filesystem, not even as a fallback: a remote session that cannot reach its machine must fail, not quietly deliver
 * whatever happens to sit at the same path here (docs/archive/refactor/10-spec-phase3.md §5).
 */
export async function readRemoteOutboundSource(input: RemoteOutboundSourceInput): Promise<OutboundSourceBytes> {
  const raw = input.rawPath.trim();
  if (!raw) throw new OutboundFileError('empty_path', 'path 不能为空：给出工作区内的文件路径。');
  // 没有根就不知道该机器的工作区是什么：不能拿本进程的 cwd 去凑一个，那会把路径解析到本机。
  if (!input.root) {
    throw new OutboundFileError('outside_root', '这个会话的执行环境没有工作目录，无法判断文件是否在工作区内，没有投递。');
  }
  const shown = echoPath(raw);
  const target = raw.startsWith('/') ? path.posix.resolve(raw) : path.posix.resolve(input.root, raw);
  const canonical = await input.env.canonicalPath(target, input.context);
  if (canonical.ok === false) {
    const code = canonical.error.code === 'not_found' ? 'not_found' : 'not_regular';
    throw new OutboundFileError(code, `读不到「${shown}」（${canonical.error.message || canonical.error.code}）。`);
  }
  // identity realpath: the path is already the machine's own real path, and this server's `realpath` knows nothing
  // about it. `isInside` still normalises the trailing-separator comparison, so root-vs-target stays one rule.
  if (!isInside(input.root, canonical.value, (value) => value)) {
    throw new OutboundFileError(
      'outside_root',
      `只能投递工作区内的文件（${shown} 不在工作区里，或经由 .. / 软链接跳出去了）。`,
    );
  }
  const name = path.posix.basename(canonical.value) || 'file';
  const ext = path.posix.extname(name).toLowerCase();
  // Refused extensions and the size ceiling go before the read, so a 3GB `.sh` is never pulled across the link.
  const spec = classifyOutboundExt(ext, name);
  const info = await input.env.fileInfo(canonical.value, input.context);
  if (info.ok === false) {
    throw new OutboundFileError('not_found', `读不到「${shown}」（${info.error.message || info.error.code}）。`);
  }
  if (info.value.kind !== 'file') {
    throw new OutboundFileError('not_regular', `「${shown}」不是普通文件（目录 / 设备 / FIFO 都不行）。`);
  }
  if (info.value.size === 0) throw new OutboundFileError('empty_file', `「${shown}」是空文件，不能投递。`);
  if (info.value.size > spec.maxBytes) {
    throw new OutboundFileError(
      'too_large',
      `「${name}」${formatBytes(info.value.size)}，超过单文件上限 ${formatBytes(spec.maxBytes)}，不能投递。`,
    );
  }
  const read = await input.env.readBinaryFile(canonical.value, input.context);
  if (read.ok === false) {
    throw new OutboundFileError('not_found', `读取「${shown}」失败（${read.error.message || read.error.code}），没有投递。`);
  }
  const bytes = Buffer.from(read.value);
  if (bytes.length === 0) throw new OutboundFileError('empty_file', `「${shown}」是空文件，不能投递。`);
  if (bytes.length > spec.maxBytes) {
    throw new OutboundFileError(
      'too_large',
      `「${name}」${formatBytes(bytes.length)}，超过单文件上限 ${formatBytes(spec.maxBytes)}，不能投递。`,
    );
  }
  return { name, ext, bytes };
}

/** Files already delivered in the round that is still running, plus their total size. */
export interface RoundUsage {
  count: number;
  bytes: number;
  /** The scan reached the user input that started this round, so paging can stop. */
  stopped?: boolean;
}

/** The minimum an entry record has to expose for the round scan; `EntryRecord` satisfies it. */
export interface RoundScanEntry {
  kind: string;
  model?: ReadonlyArray<{ role?: string }> | undefined;
  data?: unknown;
}

/**
 * How much this round has already delivered.
 *
 * A round is "everything after the user input that started it", so the scan walks newest → oldest and stops at the
 * first entry that carries a model-facing **user** message (assistant output and tool results carry model messages
 * too, and must not stop the scan). Only `app.bot-file` entries count, and only their own attachment sizes.
 */
export function roundUsage(entries: ReadonlyArray<RoundScanEntry>): RoundUsage {
  const usage: RoundUsage = { count: 0, bytes: 0, stopped: false };
  for (const entry of entries) {
    if (entry.kind === 'app.bot-file') {
      usage.count += 1;
      usage.bytes += attachmentBytes(entry.data);
      continue;
    }
    if (entry.model?.[0]?.role === 'user') {
      usage.stopped = true;
      break;
    }
  }
  return usage;
}

function attachmentBytes(data: unknown): number {
  const attachments = (data as { attachments?: unknown } | undefined)?.attachments;
  if (!Array.isArray(attachments)) return 0;
  let total = 0;
  for (const attachment of attachments) {
    const bytes = (attachment as { bytes?: unknown } | undefined)?.bytes;
    if (typeof bytes === 'number' && Number.isFinite(bytes) && bytes > 0) total += bytes;
  }
  return total;
}

/** Round quota: 8 files / 40MB. Refused **before** anything is copied, so a refused call leaves no entry. */
export function assertRoundQuota(usage: RoundUsage, bytes: number): void {
  if (usage.count >= MAX_ROUND_FILES) {
    throw new OutboundFileError(
      'round_limit',
      `同一轮最多投递 ${MAX_ROUND_FILES} 个文件，这一轮已经投递了 ${usage.count} 个。`,
    );
  }
  if (usage.bytes + bytes > MAX_ROUND_BYTES) {
    throw new OutboundFileError(
      'round_bytes',
      `同一轮合计最多 ${formatBytes(MAX_ROUND_BYTES)}，这一轮已投递 ${formatBytes(usage.bytes)}，再加上这个文件会超限。`,
    );
  }
}

/**
 * 128 random bits + the original extension, and nothing else: the stored name must not be derivable from the
 * original one (the download endpoint has no authentication — see the module header).
 */
export function randomStoredName(ext: string): string {
  const safeExt = /^\.[a-z0-9]{1,8}$/.test(ext.toLowerCase()) ? ext.toLowerCase() : '';
  return `${randomBytes(16).toString('hex')}${safeExt}`;
}

export interface OutboundDelivery {
  /** Original file name, for display only. */
  displayName: string;
  /** Random name the copy lives under. */
  storedName: string;
  kind: OutboundKind;
  mime: string;
  ext: string;
  bytes: number;
  /** Download URL of the copy. */
  url: string;
  /** Absolute path of the copy, kept only so a failed entry write can roll it back. Never logged. */
  path: string;
}

export interface PrepareOutboundFileInput {
  botId: string;
  /** The bot's single root: `resolveCwd`, i.e. its workspace, else `bots/<id>/home`. */
  root: string;
  rawPath: string;
  /** The conversation is archived: refuse before touching the filesystem. */
  archived: boolean;
  /** Files already delivered in this round. */
  round: RoundUsage;
  /** Bot-level override of the uploads directory; production passes nothing. */
  uploadsDir?: string;
}

/** One file already read from the machine it lives on, ready to be validated, counted and stored. */
export interface OutboundSourceBytes {
  /** Basename, for display and for the extension check. */
  name: string;
  ext: string;
  bytes: Buffer;
}

export interface PrepareOutboundBytesInput {
  botId: string;
  archived: boolean;
  round: RoundUsage;
  uploadsDir?: string;
  source: OutboundSourceBytes;
}

/**
 * Everything up to (and including) the copy: resolve, validate, quota, then write the snapshot under uploads.
 *
 * Returns a delivery whose `path` the caller must remove if the conversation write then fails — a copy without an
 * entry is an orphan nobody will ever see.
 */
export function prepareOutboundFile(input: PrepareOutboundFileInput): OutboundDelivery {
  if (input.archived) {
    throw new OutboundFileError('archived', '这个会话已归档，不能再往里投递文件。请回到未归档的会话。');
  }
  const source = resolveOutboundSource(input.root, input.rawPath);
  const spec = classifyOutboundExt(source.ext, source.name);
  const bytes = readOutboundSource(source, spec.maxBytes);
  return prepareOutboundBytes({ ...input, source: { name: source.name, ext: source.ext, bytes } });
}

/**
 * The half after the bytes exist: type check, magic check, round quota, copy into uploads.
 *
 * Split out for R-d/R-f, where the bytes come from the conversation's machine instead of this one: validation and
 * accounting must be the **same** code for both, or a remote delivery could skip the magic check or the quota.
 */
export function prepareOutboundBytes(input: PrepareOutboundBytesInput): OutboundDelivery {
  const { source } = input;
  if (input.archived) {
    throw new OutboundFileError('archived', '这个会话已归档，不能再往里投递文件。请回到未归档的会话。');
  }
  const spec = classifyOutboundExt(source.ext, source.name);
  validateOutboundContent(spec, source.bytes, source.name);
  assertRoundQuota(input.round, source.bytes.length);

  const dir = ensureDir(input.uploadsDir ?? botUploadsDir(input.botId));
  const storedName = randomStoredName(source.ext);
  const destination = path.join(dir, storedName);
  try {
    fs.writeFileSync(destination, source.bytes, { flag: 'wx' });
  } catch (error) {
    // A half-written copy must not stay behind: the caller reports the failure and writes no entry.
    removeQuietly(destination);
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOSPC') throw new OutboundFileError('disk_error', `磁盘空间不足，复制「${source.name}」失败，没有投递。`);
    throw new OutboundFileError('disk_error', `复制「${source.name}」失败（${code ?? 'unknown'}），没有投递。`);
  }
  return {
    displayName: source.name,
    storedName,
    kind: spec.kind,
    mime: spec.mime,
    ext: source.ext,
    bytes: source.bytes.length,
    url: `/api/bots/${encodeURIComponent(input.botId)}/uploads/${encodeURIComponent(storedName)}`,
    path: destination,
  };
}

/** Best-effort rollback of a copy. A failure is logged by the caller and leaves an orphan, never an entry. */
export function removeQuietly(target: string): boolean {
  try {
    fs.unlinkSync(target);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'ENOENT';
  }
}

export interface BotFileEntryInput {
  caption?: string;
  delivery: Pick<OutboundDelivery, 'displayName' | 'kind' | 'url' | 'bytes'>;
  at: number;
}

/** The `data` payload of an `app.bot-file` entry, shaped so it is a valid `JsonValue` for the harness. */
export interface BotFileData {
  [key: string]: JsonValue;
}

/**
 * The submission that carries the delivery into the transcript.
 *
 * `type: 'write'` + an entry with **only** `kind` and `data`: pi-durable's `isDisplayOnly` sends such a write
 * straight to storage and settles it `done` without appending a user message, which is what keeps the file out of
 * the model context. No `model`, no `head`, no `edits` — any of those would make it a context entry.
 */
export function botFileSubmission(
  input: BotFileEntryInput,
): { type: 'write'; entry: { kind: string; data: BotFileData } } {
  const caption = input.caption?.trim();
  const data: BotFileData = {
    attachments: [
      {
        name: input.delivery.displayName,
        kind: input.delivery.kind,
        url: input.delivery.url,
        bytes: input.delivery.bytes,
      },
    ],
    at: input.at,
  };
  if (caption) data.text = caption.slice(0, 500);
  return { type: 'write', entry: { kind: 'app.bot-file', data } };
}

/** The tool result. Name, type and size — no base64, no body, no absolute path. */
export function describeDelivery(delivery: Pick<OutboundDelivery, 'displayName' | 'ext' | 'kind' | 'bytes'>): string {
  const label = TYPE_LABELS.get(delivery.ext) ?? (delivery.kind === 'image' ? '图片' : `${delivery.ext.replace('.', '').toUpperCase()} 文件`);
  return `已投递 ${delivery.displayName}（${label}，${formatBytes(delivery.bytes)}）`;
}

/** Audit detail: result code, extension, size, display name. Never the absolute path, never the content. */
export function auditDetail(input: {
  code: OutboundCode;
  ext?: string;
  bytes?: number;
  displayName?: string;
}): string {
  const parts = [`code=${input.code}`];
  if (input.ext) parts.push(`ext=${input.ext}`);
  if (typeof input.bytes === 'number') parts.push(`bytes=${input.bytes}`);
  if (input.displayName) parts.push(`name=${input.displayName}`);
  return parts.join(' ');
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 102.4) / 10} KB`;
  return `${Math.round(bytes / (1024 * 102.4)) / 10} MB`;
}

// --------------------------------------------------------------------- deletion (D115)

/**
 * Entry kind that records "attachment `index` of entry `targetEntryId` was removed by the user".
 *
 * A separate entry rather than an edit of the delivery, because storage does not hand out edits: `EntryRecord`
 * is immutable and `submit()` only appends, so the *only* way to change what a message shows is to append
 * something a reader consults. See D115 for why that is the better shape anyway — history stays append-only.
 */
export const BOT_FILE_REMOVED_KIND = 'app.bot-file-removed';

export interface BotFileRemovedData {
  [key: string]: JsonValue;
}

/** The tombstone's payload: which delivery, which of its attachments, and what it was called. */
export function botFileRemovedSubmission(input: {
  targetEntryId: string;
  index: number;
  name: string;
  storedName: string;
  at: number;
}): { type: 'write'; entry: { kind: string; data: BotFileRemovedData } } {
  // Display-only again (`kind` + `data`): the removal must not enter the model context, and it must not re-run
  // the conversation — it is a UI/audit fact, not something the model has to read.
  return {
    type: 'write',
    entry: {
      kind: BOT_FILE_REMOVED_KIND,
      data: {
        targetEntryId: String(input.targetEntryId),
        index: input.index,
        name: input.name,
        storedName: input.storedName,
        at: input.at,
      },
    },
  };
}

/** Read a tombstone back. Anything malformed is ignored: a hand-written record must not break rendering. */
export function parseBotFileRemoved(data: unknown):
  | { targetEntryId: string; index: number; name: string; storedName: string }
  | undefined {
  if (!data || typeof data !== 'object') return undefined;
  const raw = data as { targetEntryId?: unknown; index?: unknown; name?: unknown; storedName?: unknown };
  const targetEntryId = typeof raw.targetEntryId === 'number' ? String(raw.targetEntryId) : raw.targetEntryId;
  if (typeof targetEntryId !== 'string' || !targetEntryId) return undefined;
  const index = typeof raw.index === 'number' ? raw.index : Number(raw.index);
  if (!Number.isSafeInteger(index) || index < 0) return undefined;
  return {
    targetEntryId,
    index,
    name: typeof raw.name === 'string' ? raw.name : '',
    storedName: typeof raw.storedName === 'string' ? raw.storedName : '',
  };
}
