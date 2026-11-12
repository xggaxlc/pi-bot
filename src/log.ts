/**
 * Minimal logging. `console.log` in library code makes output hard to route, so everything goes
 * through here: `info` on stdout, `warn`/`error` on stderr.
 *
 * Two additions on top of that (R-15 / G-11):
 *
 * - **Correlation ids.** `botId` / `conversationId` / `taskId` / `traceId` ride along on every line
 *   written while a `runWithLogContext()` scope is open, as a key-value object after the message:
 *   `[time] INFO scope: message {"botId":"…","conversationId":"42"}`. Nothing is written for an id
 *   the scope does not know, and the `[time] LEVEL scope: message` prefix is unchanged.
 * - **`PI_BOT_LOG_FORMAT=json`** turns the whole line into one object instead. Unset (or any other
 *   value) keeps the human format, so nothing about an existing deployment changes.
 *
 * The context travels in an `AsyncLocalStorage`, which is why the services re-enter it at their own
 * entry points: the durable base resumes phases on fresh ticks, and a store installed by an HTTP
 * middleware would not survive into them. Callers that know more keys nest another scope — the
 * inner one is **merged over** the outer one, never replaces it.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

type Level = 'info' | 'warn' | 'error';

/** Correlation ids. Absent keys stay absent: an empty string is never written. */
export interface LogContext {
  botId?: string;
  conversationId?: string;
  taskId?: string;
  traceId?: string;
}

const CONTEXT_KEYS = ['botId', 'conversationId', 'taskId', 'traceId'] as const;

/** The output shape of a whole line. Read per line so a test (or a restart) can flip it. */
export type LogFormat = 'text' | 'json';

const storage = new AsyncLocalStorage<Readonly<LogContext>>();

/** The ids in scope right now. `{}` outside every `runWithLogContext()` scope. */
export function currentLogContext(): Readonly<LogContext> {
  return storage.getStore() ?? EMPTY_CONTEXT;
}

const EMPTY_CONTEXT: Readonly<LogContext> = Object.freeze({});

/**
 * Run `fn` with `context` merged over the enclosing scope and return its result (sync or async).
 *
 * Merging is the point: an entry point that only knows `botId` opens a scope, then opens a nested one
 * once it has resolved the conversation, and the inner line still carries the outer `botId`. Keys
 * passed as `undefined` / `''` are ignored rather than erasing what the outer scope set.
 */
export function runWithLogContext<T>(context: LogContext, fn: () => T): T {
  const merged: LogContext = { ...storage.getStore() };
  for (const key of CONTEXT_KEYS) {
    const value = context[key];
    if (typeof value === 'string' && value !== '') merged[key] = value;
  }
  return storage.run(Object.freeze(merged), fn);
}

/** `PI_BOT_LOG_FORMAT=json` only; anything else (including unset) is the human format. */
export function logFormat(): LogFormat {
  return process.env.PI_BOT_LOG_FORMAT === 'json' ? 'json' : 'text';
}

function emit(level: Level, scope: string, message: string, extra?: unknown): void {
  const time = new Date().toISOString();
  const write = level === 'info' ? process.stdout : process.stderr;
  write.write(`${renderLine(level, scope, message, extra, time, currentLogContext(), logFormat())}\n`);
}

/** One line, without the trailing newline. */
function renderLine(
  level: Level,
  scope: string,
  message: string,
  extra: unknown,
  time: string,
  ids: Readonly<LogContext>,
  format: LogFormat,
): string {
  const hasIds = CONTEXT_KEYS.some((key) => ids[key] !== undefined);
  if (format === 'json') {
    const line: Record<string, unknown> = { time, level, scope, message };
    if (hasIds) Object.assign(line, ids);
    if (extra !== undefined) line.extra = extraForJson(extra);
    try {
      return JSON.stringify(line);
    } catch {
      // A value that cannot be serialised must not swallow the line: fall back to the message alone.
      return JSON.stringify({ time, level, scope, message });
    }
  }

  const line = `[${time}] ${level.toUpperCase()} ${scope}: ${message}`;
  const tail = tailOf(extra, ids, hasIds);
  return tail === '' ? line : `${line} ${tail}`;
}

/**
 * What follows the `[time] LEVEL scope: message` prefix.
 *
 * An `Error` (or a string, or anything that is not a plain object) is appended **after** the id
 * object, never folded into it: an error carries whatever the caller hung on it (a request config
 * with credentials, a provider payload), and the ids have to stay a fixed set of keys. A plain
 * object is the caller's own structured extra — ids go first, and a same-named key from the caller
 * wins, which is the one place the two are allowed to share a JSON object.
 */
function tailOf(extra: unknown, ids: Readonly<LogContext>, hasIds: boolean): string {
  const idJson = hasIds ? format(ids) : '';
  if (extra === undefined) return idJson;
  if (!hasIds) return format(extra);
  if (isPlainObject(extra)) return format({ ...ids, ...extra });
  return `${idJson} ${format(extra)}`;
}

function extraForJson(value: unknown): unknown {
  if (value instanceof Error) return { name: value.name, message: value.message, stack: value.stack };
  if (isPlainObject(value) || typeof value === 'string') return value;
  return format(value);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Error);
}

function format(value: unknown): string {
  if (value instanceof Error) return value.stack ?? value.message;
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export function createLogger(scope: string) {
  return {
    info: (message: string, extra?: unknown) => emit('info', scope, message, extra),
    warn: (message: string, extra?: unknown) => emit('warn', scope, message, extra),
    error: (message: string, extra?: unknown) => emit('error', scope, message, extra),
  };
}

export type Logger = ReturnType<typeof createLogger>;
