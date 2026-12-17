import type { Context } from '@earendil-works/chord/context';
import type { BinaryReader, ExecutionEnv, FileInfo, LineScan } from '@earendil-works/pi-durable/env';
import { FileError } from '@earendil-works/pi-durable/env';
import { normalizeToolPath, samePath } from '../../domain/path-normalize.js';
import {
  bomEncoding,
  decodeTextBytes,
  encodeTextVerified,
  legacyEncoding,
  type DecodedText,
} from '../../domain/text-encoding.js';
import { withToolDiagnostic } from './tool-park.js';

/**
 * The bridge between the upstream file tools (UTF-8 only) and `domain/text-encoding.ts`.
 *
 * `read` and `edit` are not rewritten: they are handed a *view* of the execution environment that speaks UTF-8 while
 * the file on disk is GBK/Big5/… — `read` gets a memory reader over the transcoded text, `edit` reads and writes the
 * transcoded text and the adapter encodes the result back. Every upstream semantic therefore stays byte-for-byte what
 * it was: offset/limit, truncation diagnostics, line endings, BOM handling, `oldText` uniqueness, the diff it reports.
 *
 * Files that are valid UTF-8 never reach this code (`pureUtf8`), which is the zero-regression guarantee for the
 * normal case.
 */

/** Files larger than this are left to the upstream tool; a mixed/large file is reported in the docs, not guessed. */
const MAX_READ_BYTES = 8 * 1024 * 1024;
const MAX_EDIT_BYTES = 64 * 1024 * 1024;

/** What probing a path found. `skip` means "the upstream tool handles it" (UTF-8, binary, too large, not a file). */
type LegacyProbe =
  | { kind: 'text'; abs: string; decoded: DecodedText }
  | { kind: 'binary' }
  | { kind: 'lossy' }
  | { kind: 'skip' };

/** Four bytes: the longest BOM (`EF BB BF`) still fits, and nothing else is needed to decide. */
const BOM_PROBE_BYTES = 4;

/**
 * The first bytes of a file, for BOM detection only — never the whole file.
 *
 * `undefined` when the environment cannot read it (no binary reader, not a file, an I/O error): the caller then has no
 * BOM and decides from the code page alone, which is the pre-probe behaviour and never wrong for a POSIX UTF-8 file.
 */
async function headBytes(env: ExecutionEnv, target: string, context: Context): Promise<Uint8Array | undefined> {
  if (typeof env.openBinaryReader !== 'function') return undefined;
  const opened = await env.openBinaryReader(target, undefined, context);
  if (opened.ok === false) return undefined;
  try {
    const head = await opened.value.read(0, BOM_PROBE_BYTES, context);
    return head.ok === false ? undefined : head.value;
  } finally {
    await opened.value.close(context);
  }
}

/** Read the file and decide whether it is legacy text the tools cannot read on their own. */
/**
 * Test hook: pin the legacy code page instead of asking the OS. Production callers never pass it, so the default is
 * still `legacyEncoding()`; tests use it to exercise the GBK/gb18030 path on Linux, where there is no code page.
 */
export interface LegacyTextOptions {
  legacy?: string | null;
}

async function probeLegacyText(
  env: ExecutionEnv | undefined,
  rawPath: string,
  context: Context,
  maxBytes: number,
  options: LegacyTextOptions = {},
): Promise<LegacyProbe> {
  if (!env || typeof env.readBinaryFile !== 'function') return { kind: 'skip' };
  // The upstream tool runs `normalizeToolPath` (strip a leading `@`, NBSP → space) before it touches the file, so the
  // probe must look at the same path. Without this, `edit @e.txt` probed a file named `@e.txt` (not found → `skip`), the
  // tool then rewrote the real `e.txt` through the UTF-8 path, and every GBK byte became U+FFFD.
  const target = normalizeToolPath(rawPath);
  // Only two kinds of file can need this module: one whose decode may fall back to the legacy code page (Windows), and
  // one that declares UTF-16 with a BOM. Four bytes answer the second question, and on POSIX they are all an ordinary
  // UTF-8 file ever costs — `read`/`edit` are hot paths, and the whole-file probe used to read every file twice.
  const legacy = options.legacy === undefined ? legacyEncoding() : (options.legacy ?? undefined);
  const bom = bomEncoding((await headBytes(env, target, context)) ?? new Uint8Array());
  if (legacy === undefined && (bom === undefined || bom.encoding === 'utf-8')) return { kind: 'skip' };
  const info = await env.fileInfo(target, context);
  if (info.ok === false || info.value.kind !== 'file') return { kind: 'skip' };
  if (info.value.size === 0 || info.value.size > maxBytes) return { kind: 'skip' };
  const abs = await env.absolutePath(target, context);
  if (abs.ok === false) return { kind: 'skip' };
  const bytes = await env.readBinaryFile(target, context);
  if (bytes.ok === false) return { kind: 'skip' };
  const decoded = decodeTextBytes(bytes.value, { legacy: legacy ?? null });
  if (!decoded) return { kind: 'binary' };
  if (decoded.lossy) return { kind: 'lossy' };
  if (decoded.pureUtf8) return { kind: 'skip' };
  return { kind: 'text', abs: abs.value, decoded };
}

/** Line geometry of a UTF-8 buffer, in the shape `read`'s `scanLines` reports it. */
function scanLinesOf(buffer: Uint8Array, options: { startLine: number; endLine?: number }): LineScan {
  let newlines = 0;
  for (const byte of buffer) if (byte === 0x0a) newlines += 1;
  const totalLines = newlines + 1;
  const lineStart = (line: number): number => {
    if (line <= 0) return 0;
    let seen = 0;
    for (let index = 0; index < buffer.length; index += 1) {
      if (buffer[index] !== 0x0a) continue;
      seen += 1;
      if (seen === line) return index + 1;
    }
    return buffer.length;
  };
  const startLine = Math.max(0, Math.trunc(options.startLine));
  const start = Math.min(lineStart(startLine), buffer.length);
  const endLine = Math.max(startLine, options.endLine === undefined ? totalLines : Math.trunc(options.endLine));
  const clampedEnd = Math.min(endLine, totalLines);
  const end = clampedEnd >= totalLines ? buffer.length : Math.max(start, lineStart(clampedEnd) - 1);
  let firstLineEnd = start;
  while (firstLineEnd < end && buffer[firstLineEnd] !== 0x0a) firstLineEnd += 1;
  let lastLineStart = start;
  for (let index = end - 1; index >= start; index -= 1) {
    if (buffer[index] === 0x0a) {
      lastLineStart = index + 1;
      break;
    }
  }
  return {
    newlines,
    start,
    end,
    firstLineEnd,
    lastLineStart,
    selectedBytes: Math.max(0, end - start),
    firstLineBytes: Math.max(0, firstLineEnd - start),
  };
}

/** A `BinaryReader` over bytes already in memory; only what `read` needs, with the original file's metadata. */
class MemoryTextReader implements BinaryReader {
  constructor(
    private readonly metadata: FileInfo,
    private readonly bytes: Uint8Array,
  ) {}

  async info(): Promise<{ ok: true; value: FileInfo }> {
    return { ok: true, value: this.metadata };
  }

  async read(offset: number, length: number): Promise<{ ok: true; value: Uint8Array }> {
    const start = Math.max(0, Math.min(Math.trunc(offset), this.bytes.length));
    const end = Math.min(this.bytes.length, start + Math.max(0, Math.trunc(length)));
    return { ok: true, value: this.bytes.subarray(start, end) };
  }

  async scanLines(options: { startLine: number; endLine?: number }): Promise<{ ok: true; value: LineScan }> {
    return { ok: true, value: scanLinesOf(this.bytes, options) };
  }

  async close(): Promise<void> {
    // Nothing to release: the bytes came from `readBinaryFile`.
  }
}

/** The caller's `api` with only `env` swapped; every other member (diagnostic, output, snapshot, …) passes through. */
function withEnv<T extends { env?: ExecutionEnv }>(api: T, env: ExecutionEnv): T {
  return new Proxy(api, {
    get(target, prop, receiver) {
      if (prop === 'env') return env;
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

/** `read` sees the transcoded text as a file: same offsets, same line scan, same truncation, no byte of GBK. */
function withReader(env: ExecutionEnv, abs: string, buffer: Uint8Array): ExecutionEnv {
  return new Proxy(env, {
    get(target, prop, receiver) {
      if (prop === 'openBinaryReader') {
        return async (pathArg: string, options: { noFollow?: boolean } | undefined, context: Context) => {
          if (!samePath(pathArg, abs)) return target.openBinaryReader(pathArg, options, context);
          const info = await target.fileInfo(pathArg, context);
          if (info.ok === false) return info;
          return { ok: true as const, value: new MemoryTextReader({ ...info.value, size: buffer.length }, buffer) };
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as ExecutionEnv;
}

/** `head` followed by `body` in one buffer (no spread: a 64 MB edit must not build an intermediate array). */
function concatBytes(head: Uint8Array, body: Uint8Array): Uint8Array {
  const out = new Uint8Array(head.length + body.length);
  out.set(head, 0);
  out.set(body, head.length);
  return out;
}

/** `edit` reads and writes a string; the file on disk stays in its own encoding, verified before it is written. */
function withEncodingWriter(
  env: ExecutionEnv,
  abs: string,
  text: string,
  encoding: string,
  bom: Uint8Array | undefined,
): ExecutionEnv {
  return new Proxy(env, {
    get(target, prop, receiver) {
      if (prop === 'readTextFile') {
        return async (pathArg: string, context: Context) => {
          if (!samePath(pathArg, abs)) return target.readTextFile(pathArg, context);
          return { ok: true as const, value: text };
        };
      }
      if (prop === 'writeFile') {
        return async (pathArg: string, content: string | Uint8Array, context: Context) => {
          if (!samePath(pathArg, abs) || typeof content !== 'string') return target.writeFile(pathArg, content, context);
          const body = encodeTextVerified(content, encoding);
          if (body === undefined) {
            return {
              ok: false as const,
              error: new FileError(
                'invalid',
                `the edited text has characters that ${encoding} cannot represent; the file was left unchanged`,
                pathArg,
              ),
            };
          }
          // A UTF-16 file keeps its BOM: the decoder strips it to make the text editable, and writing the text back
          // without it would leave a file that no longer announces its endianness (notepad guesses, other tools sniff).
          return target.writeFile(pathArg, bom === undefined ? body : concatBytes(bom, body), context);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as ExecutionEnv;
}

type ToolApi = { env?: ExecutionEnv };
type UpstreamTool<Args> = { execute: (args: Args, api: never, ctx: Context) => Promise<unknown> };

/**
 * `read` on a non-UTF-8 text file: run the upstream tool against the transcoded text and add a diagnostic saying which
 * encoding was used. Returns `undefined` when the file is ordinary UTF-8 / binary / too large, so the caller runs the
 * untouched upstream tool — that is the case that must not change at all.
 */
export async function executeReadWithLegacyText<Args extends { path: string }>(
  upstream: UpstreamTool<Args>,
  args: Args,
  api: ToolApi,
  ctx: Context,
  options: LegacyTextOptions = {},
): Promise<unknown | undefined> {
  const probe = await probeLegacyText(api.env, args.path, ctx, MAX_READ_BYTES, options);
  if (probe.kind !== 'text') return undefined;
  const buffer = new TextEncoder().encode(probe.decoded.text);
  const env = withReader(api.env!, probe.abs, buffer);
  const result = await upstream.execute(args, withEnv(api, env) as never, ctx);
  const mixed = probe.decoded.mixed ? '（混合编码：UTF-8 行仍是 UTF-8）' : '';
  // A BOM is not "the system code page": saying so on a Linux box that met a UTF-16 file would be wrong.
  const how = probe.decoded.bom === undefined ? '按系统代码页读取' : '按字节序标记（BOM）识别';
  return withToolDiagnostic(result, {
    severity: 'info',
    code: 'decoded_legacy',
    message: `Decoded as ${probe.decoded.encoding}${mixed}：文件不是合法 UTF-8，${how}。`,
  });
}

/**
 * `edit` on a non-UTF-8 text file: the upstream tool edits the decoded text, and the adapter encodes the result back
 * with the same code page — but only when re-decoding the bytes reproduces the text exactly. Binary files, files with
 * no legacy code page, and mixed-encoding files are refused with an explicit error; the pre-fix behaviour rewrote every
 * non-ASCII character as U+FFFD as soon as an ASCII-only `oldText` matched.
 */
export async function executeEditWithLegacyText<Args extends { path: string }>(
  upstream: UpstreamTool<Args>,
  args: Args,
  api: ToolApi,
  ctx: Context,
  options: LegacyTextOptions = {},
): Promise<unknown | undefined> {
  const probe = await probeLegacyText(api.env, args.path, ctx, MAX_EDIT_BYTES, options);
  if (probe.kind === 'skip') return undefined;
  if (probe.kind === 'binary') {
    throw new Error(`Could not edit file: ${args.path}. It is a binary file, and edit will not rewrite it as text.`);
  }
  if (probe.kind === 'lossy') {
    throw new Error(
      `Could not edit file: ${args.path}. It is not valid UTF-8 and this machine has no legacy code page to write it back; convert it to UTF-8 first.`,
    );
  }
  if (probe.decoded.mixed) {
    throw new Error(
      `Could not edit file: ${args.path}. It mixes UTF-8 and ${probe.decoded.encoding} lines; rewriting it would corrupt one of them. Convert it to a single encoding first.`,
    );
  }
  const env = withEncodingWriter(api.env!, probe.abs, probe.decoded.text, probe.decoded.encoding, probe.decoded.bom);
  const result = await upstream.execute(args, withEnv(api, env) as never, ctx);
  return withToolDiagnostic(result, {
    severity: 'info',
    code: 'written_legacy',
    message: `Written back as ${probe.decoded.encoding}（文件不是 UTF-8，按原编码写回）。`,
  });
}
