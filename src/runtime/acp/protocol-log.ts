/**
 * ACP 协议帧可观测性（A4）与 stderr 保尾（A6 的落点）。
 *
 * 为什么要自己包一层：SDK 的 `AppOptions` 只有 `name`，没有 logger hook（`bindings.d.ts:293`），协议帧唯一的
 * 落点就是 `ndJsonStream` 的两端。这里在**字节层** tee 一份出去，按行切（跨 chunk 的半行自己攒，不靠「一个
 * chunk 正好一帧」的假设），再按三档打日志：
 *
 * - `raw`：截断后的原始行（超长行截断并标注 `truncated`，不把 32MB 的 session/update 全文写进日志）；
 * - `decoded`：`JSON.parse` 之后只打摘要（type / method / id / sessionId / 关键字段名），不 dump 整个对象；
 * - `decode_failed`：解析失败打截断原文 + 错误信息（半行被截断时必然落这一档，这是预期内的）。
 *
 * 进站（agent → 我们：notification / request）与出站（我们 → agent：request / response / notification）各自
 * 独立开关，**默认全关**：全关时 `createProtocolTap()` 直接返回原流，不解码、不解析、不多一次 pipe，热路径
 * 上一个字节都不多拷贝。
 *
 * 开关走 env（不用 bot.yaml：可观测性是运维现场开关，改一行环境变量重启比改配置快）：
 *
 * ```
 * PI_BOT_ACP_PROTOCOL_LOG=raw,decoded           # 两个方向都开这两档
 * PI_BOT_ACP_PROTOCOL_LOG=in:raw,out:decoded    # 带方向的单独指定（覆盖下面的 DIR）
 * PI_BOT_ACP_PROTOCOL_LOG_DIR=in                # 只看出站/进站的其中一个方向（默认 in,out）
 * ```
 *
 * 所有输出（含 stderr 保尾）都过 `redactSecretsInText`：协议帧里重发的 token、登录链接、`Bearer` / `x-api-key`、
 * ACP MCP `env`/`headers` 的 `{name,value}` 数组形态以及 `--<敏感参数>`（含 JSON 字符串数组形态）等**认得出形态**的凭据
 * 不会原样落进日志文件。
 *
 * **`raw` 是原文，不是摘要**：它会带会话正文、提示词、工具入参（按单行上限截断）。脱敏只覆盖认得出的密钥
 * 形态 —— 用户贴进对话的内容、文件正文、任意环境变量值照样会进日志。看时序优先用 `decoded`，`raw` 只在
 * 真要逐字节对帧时短时打开。
 */
import { StringDecoder } from 'node:string_decoder';
import { createLogger } from '../../log.js';
import {
  MAX_STDERR_TAIL_CHARS,
  REDACT_TRUNCATION_MARGIN_CHARS,
  redactSecretsInText,
  sanitizeStderrTail,
  sliceRedactedHead,
} from './output-sanitize.js';

const log = createLogger('acp-protocol');

export type ProtocolLogLevel = 'raw' | 'decoded' | 'decode_failed';
export type ProtocolDirection = 'in' | 'out';

export const PROTOCOL_LOG_ENV = 'PI_BOT_ACP_PROTOCOL_LOG';
export const PROTOCOL_LOG_DIR_ENV = 'PI_BOT_ACP_PROTOCOL_LOG_DIR';
/** 单行上限：正常 ACP 帧都在几 KB 内，超出几乎必然是正文/附件被塞进了 params。 */
export const DEFAULT_MAX_PROTOCOL_LINE_CHARS = 4096;

const LEVELS: readonly ProtocolLogLevel[] = ['raw', 'decoded', 'decode_failed'];
const DIRECTIONS: readonly ProtocolDirection[] = ['in', 'out'];
const TRUNCATED_MARK = ' …[truncated]';

export interface ProtocolLogSettings {
  readonly in: ReadonlySet<ProtocolLogLevel>;
  readonly out: ReadonlySet<ProtocolLogLevel>;
  readonly maxLineChars: number;
}

function toLevel(token: string): ProtocolLogLevel | undefined {
  const normalized = token.trim().toLowerCase().replace(/-/g, '_');
  return (LEVELS as readonly string[]).includes(normalized) ? (normalized as ProtocolLogLevel) : undefined;
}

function toDirection(token: string): ProtocolDirection | undefined {
  const normalized = token.trim().toLowerCase();
  if (normalized === 'in' || normalized === 'inbound' || normalized === 'read' || normalized === 'recv') return 'in';
  if (normalized === 'out' || normalized === 'outbound' || normalized === 'write' || normalized === 'send') return 'out';
  return undefined;
}

function parseDirections(text: string | undefined): ProtocolDirection[] {
  const found = (text ?? '')
    .split(/[,:|+\s]+/)
    .map(toDirection)
    .filter((dir): dir is ProtocolDirection => dir !== undefined);
  return [...new Set(found)];
}

/**
 * 解析开关。认不出来的档位/方向一律忽略（拼错了就当没开，不抛：可观测性开关不该把 ACP 打挂）。
 * `PI_BOT_ACP_PROTOCOL_LOG` 里不带方向前缀的档位套用 `PI_BOT_ACP_PROTOCOL_LOG_DIR`（默认两个方向）。
 */
export function resolveProtocolLogSettings(env: NodeJS.ProcessEnv = process.env): ProtocolLogSettings {
  const configuredDirs = parseDirections(env[PROTOCOL_LOG_DIR_ENV]);
  const defaultDirs = configuredDirs.length > 0 ? configuredDirs : [...DIRECTIONS];
  const inLevels = new Set<ProtocolLogLevel>();
  const outLevels = new Set<ProtocolLogLevel>();
  for (const token of (env[PROTOCOL_LOG_ENV] ?? '').split(/[,|\s]+/)) {
    if (!token) continue;
    const colon = token.indexOf(':');
    const scoped = colon === -1 ? '' : token.slice(0, colon);
    const level = toLevel(colon === -1 ? token : token.slice(colon + 1));
    if (!level) continue;
    const dirs = scoped ? parseDirections(scoped) : defaultDirs;
    for (const dir of dirs) (dir === 'in' ? inLevels : outLevels).add(level);
  }
  return { in: inLevels, out: outLevels, maxLineChars: DEFAULT_MAX_PROTOCOL_LINE_CHARS };
}

export function protocolLogEnabled(settings: ProtocolLogSettings): boolean {
  return settings.in.size > 0 || settings.out.size > 0;
}

/**
 * 增量切行器：`push` 吃字节，`flush` 把结尾没有换行的半行也交出去（进程被杀时最后一帧就是这种）。
 * 跨 chunk 的半行留在 `pending` 里，凑齐 `\n` 才回调一次；单行超过 `maxLineChars` 后**只记截断标志、
 * 不再追加**（否则一个 32MB 的帧等于把日志写爆，拼接本身也 O(n²)）。UTF-8 多字节字符被切断时由
 * `TextDecoder({ stream: true })` 自己接上，不产出替换字符。
 */
export interface LineSplitter {
  (chunk: Uint8Array): void;
  flush(): void;
}

export function createLineSplitter(
  onLine: (line: string, truncated: boolean) => void,
  maxLineChars: number = DEFAULT_MAX_PROTOCOL_LINE_CHARS,
): LineSplitter {
  const limit = Math.max(1, Math.floor(maxLineChars));
  const decoder = new TextDecoder();
  let pending = '';
  let truncated = false;

  const emit = (): void => {
    const line = pending.endsWith('\r') ? pending.slice(0, -1) : pending;
    const wasTruncated = truncated;
    pending = '';
    truncated = false;
    if (line.trim() !== '') onLine(line, wasTruncated);
  };

  const append = (piece: string): void => {
    if (piece === '' || truncated) return;
    const room = limit - pending.length;
    if (piece.length <= room) {
      pending += piece;
      return;
    }
    pending += piece.slice(0, room);
    truncated = true;
  };

  const splitter = ((chunk: Uint8Array): void => {
    let text = decoder.decode(chunk, { stream: true });
    while (text !== '') {
      const index = text.indexOf('\n');
      if (index === -1) {
        append(text);
        return;
      }
      append(text.slice(0, index));
      emit();
      text = text.slice(index + 1);
    }
  }) as LineSplitter;
  // 结尾没有换行的半行同样要报：`ndJsonStream` 每帧都以 `\n` 收尾，没有换行的帧 = 对端写一半就死了。
  splitter.flush = (): void => {
    append(decoder.decode());
    if (pending !== '') emit();
  };
  return splitter;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function pickSessionId(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined;
  const direct = value.sessionId ?? value.session_id;
  return typeof direct === 'string' && direct !== '' ? direct : undefined;
}

function shortText(value: unknown, max = 120): string | undefined {
  if (typeof value !== 'string') return undefined;
  const flat = value.replace(/[\u0000-\u001f\u007f\s]+/g, ' ').trim();
  if (flat === '') return undefined;
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

function summarizeError(error: unknown): string {
  if (!isRecord(error)) return shortText(typeof error === 'string' ? error : String(error), 80) ?? typeof error;
  const code =
    typeof error.code === 'number' || typeof error.code === 'string'
      ? shortText(String(error.code), 32)
      : undefined;
  const message = shortText(error.message, 120);
  return [code ? `code=${code}` : '', message ? `message=${message}` : ''].filter(Boolean).join(' ') || 'unknown';
}

/**
 * 一帧的摘要：只报**有身份意义的字段**，不 dump 正文。`session/update` 的 `params.update` 可能是整段回答或
 * 图片，落日志等于把会话内容复制一份到日志文件里。所有外部字符串统一做空白/控制字符归一与截断，防日志行注入。
 */
export function summarizeMessage(message: unknown): string {
  if (!isRecord(message)) return `type=${Array.isArray(message) ? 'array' : typeof message}`;
  const hasMethod = typeof message.method === 'string';
  const parts: string[] = [];
  const kind = hasMethod
    ? (message.id !== undefined && message.id !== null ? 'request' : 'notification')
    : (message.error !== undefined ? 'error-response' : 'response');
  parts.push(`type=${kind}`);
  if (hasMethod) parts.push(`method=${shortText(message.method, 64) ?? '?'}`);
  if (message.id !== undefined && message.id !== null) {
    parts.push(`id=${typeof message.id === 'number' ? String(message.id) : shortText(message.id, 48) ?? '?'}`);
  }
  // 会话 id 在三种帧里的位置不同：request/notification 在 params，response 在 result。
  const sessionId = shortText(
    pickSessionId(message.params) ?? pickSessionId(message.result) ?? pickSessionId(message),
    64,
  );
  if (sessionId) parts.push(`session=${sessionId}`);
  if (message.error !== undefined) parts.push(`error=${summarizeError(message.error)}`);
  const keysOf = (value: unknown): string[] => (isRecord(value) ? Object.keys(value) : []);
  const keys = keysOf(message.params).length > 0 ? keysOf(message.params) : keysOf(message.result);
  if (keys.length > 0) {
    const safeKeys = keys.slice(0, 12).map((key) => shortText(key, 40) ?? '?');
    parts.push(`keys={${safeKeys.join(',')}${keys.length > 12 ? ',…' : ''}}`);
  }
  if (isRecord(message.params) && isRecord(message.params.update)) {
    const variant = shortText(message.params.update.sessionUpdate, 64);
    if (variant) parts.push(`update=${variant}`);
  }
  return parts.join(' ').replace(/[\u0000-\u001f\u007f\r\n]+/g, ' ');
}

function logFrame(
  dir: ProtocolDirection,
  levels: ReadonlySet<ProtocolLogLevel>,
  line: string,
  truncated: boolean,
  maxLineChars: number,
  label?: string,
): void {
  try {
    const prefix = `${label ? `${label} ` : ''}${dir}`;
    const wasTruncated = truncated || line.length > maxLineChars;
    const mark = wasTruncated ? TRUNCATED_MARK : '';
    // 先在带余量的行上脱敏，再按 maxLineChars 截尾，避免把边界处的密钥前缀/尾部截断而漏脱敏。
    const safe =
      levels.has('raw') || levels.has('decode_failed')
        ? (wasTruncated
            ? sliceRedactedHead(redactSecretsInText(line), maxLineChars)
            : redactSecretsInText(line))
        : '';
    if (levels.has('raw')) log.info(`${prefix} raw: ${safe}${mark}`);
    if (!levels.has('decoded') && !levels.has('decode_failed')) return;
    try {
      const parsed: unknown = JSON.parse(line);
      if (levels.has('decoded')) log.info(`${prefix} decoded: ${redactSecretsInText(summarizeMessage(parsed))}`);
    } catch (error) {
      if (!levels.has('decode_failed')) return;
      const message = error instanceof Error ? error.message : String(error);
      log.warn(`${prefix} decode_failed: ${safe}${mark} :: ${redactSecretsInText(message)}`);
    }
  } catch {
    // 可观测性故障绝不能打挂 ACP 协议流。
  }
}

function safeFlushSplitter(splitter: LineSplitter): void {
  try {
    splitter.flush();
  } catch {
    // 可观测性故障绝不能打挂 ACP 协议流。
  }
}

function safeReleaseLock(writer: WritableStreamDefaultWriter<Uint8Array> | undefined): void {
  try {
    writer?.releaseLock?.();
  } catch {
    // ignore
  }
}

/** 单向 tee：字节原样往下走，副本按行进日志。 */
function tappedTransform(splitter: LineSplitter): TransformStream<Uint8Array, Uint8Array> {
  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      try {
        splitter(chunk);
      } catch {
        // 可观测性故障绝不能打挂 ACP 协议流。
      }
      controller.enqueue(chunk);
    },
    flush() {
      safeFlushSplitter(splitter);
    },
  });
}

/** 出站方向只能包 `WritableStream`（`ndJsonStream` 每次 write 都拿一次 writer）。 */
function tappedWritable(
  target: WritableStream<Uint8Array>,
  splitter: LineSplitter,
): WritableStream<Uint8Array> {
  let writer: WritableStreamDefaultWriter<Uint8Array> | undefined;
  return new WritableStream<Uint8Array>({
    async start() {
      writer = target.getWriter();
    },
    async write(chunk) {
      try {
        splitter(chunk);
      } catch {
        // 可观测性故障绝不能打挂 ACP 协议流。
      }
      await writer?.write(chunk);
    },
    async close() {
      safeFlushSplitter(splitter);
      try {
        await writer?.close();
      } finally {
        safeReleaseLock(writer);
      }
    },
    async abort(reason) {
      safeFlushSplitter(splitter);
      try {
        await writer?.abort(reason);
      } finally {
        safeReleaseLock(writer);
      }
    },
  });
}

export interface ProtocolTap {
  /** false = 没开任何档，`input` / `output` 原样返回传入的流（零开销）。 */
  readonly enabled: boolean;
  readonly settings: ProtocolLogSettings;
  input(stream: ReadableStream<Uint8Array>): ReadableStream<Uint8Array>;
  output(stream: WritableStream<Uint8Array>): WritableStream<Uint8Array>;
}

export interface ProtocolTapOptions {
  /** 日志里标识是哪个 agent（name 或命令），一个进程池里可能同时在跑多个 CLI。 */
  label?: string;
  /** 测试/复用入口；省略时按 env 解析一次。 */
  settings?: ProtocolLogSettings;
}

/**
 * 建一个协议帧 tee。返回的 `input` / `output` 在对应方向没开档时**返回同一个流对象**，调用方不需要分支判断。
 */
export function createProtocolTap(options: ProtocolTapOptions = {}): ProtocolTap {
  const settings = options.settings ?? resolveProtocolLogSettings();
  const label = options.label?.trim() || undefined;
  const makeTap = (dir: ProtocolDirection): LineSplitter | undefined => {
    const levels = settings[dir];
    if (levels.size === 0) return undefined;
    return createLineSplitter(
      (line, truncated) => logFrame(dir, levels, line, truncated, settings.maxLineChars, label),
      settings.maxLineChars + REDACT_TRUNCATION_MARGIN_CHARS,
    );
  };
  const inTap = makeTap('in');
  const outTap = makeTap('out');
  return {
    enabled: inTap !== undefined || outTap !== undefined,
    settings,
    input: (stream) => (inTap ? stream.pipeThrough(tappedTransform(inTap)) : stream),
    output: (stream) => (outTap ? tappedWritable(stream, outTap) : stream),
  };
}

/** stderr 保尾：只留最后 {@link MAX_STDERR_TAIL_CHARS} 字符，读出来时统一脱敏。 */
export interface StderrCapture {
  push(chunk: string | Uint8Array): void;
  /** 已脱敏的尾部（去掉首尾空白）。空 = 子进程没写 stderr。 */
  read(): string;
}

export function createStderrCapture(maxChars: number = MAX_STDERR_TAIL_CHARS): StderrCapture {
  const limit = Math.max(1, Math.floor(maxChars));
  const bufferLimit = limit + REDACT_TRUNCATION_MARGIN_CHARS;
  // stderr 的 chunk 边界会切在多字节字符中间，直接 `toString('utf8')` 会产出替换字符。
  const decoder = new StringDecoder('utf8');
  let buffer = '';
  return {
    push(chunk: string | Uint8Array): void {
      const text = typeof chunk === 'string' ? chunk : decoder.write(Buffer.from(chunk));
      if (text === '') return;
      const next = buffer + text;
      buffer = next.length > bufferLimit ? next.slice(-bufferLimit) : next;
    },
    read(): string {
      return buffer.trim() === '' ? '' : sanitizeStderrTail(buffer, limit);
    },
  };
}
