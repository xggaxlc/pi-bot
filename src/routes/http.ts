// 路由层共享的 HTTP 工具（D129）：被多个 src/routes/*.ts 复用的请求/错误处理。
// 单独一个模块，路由文件因此不必 import server.ts（避免循环依赖）。
import type { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { compile, type Schema, type Static, type ValidationError, type Validator } from '@earendil-works/pi-schema';
import {
  ReorderBotNotFoundError,
  ReorderGroupNotFoundError,
  ReorderInvalidError,
  TemplateExistsError,
  TemplateNotFoundError,
} from '../domain/store.js';

export interface ParseJsonOptions<T = unknown> {
  fallback?: T;
  code?: string;
  message?: string | ((errors: ValidationError[]) => string);
}

export class CodedHttpException extends HTTPException {
  readonly code: string;

  constructor(status: ConstructorParameters<typeof HTTPException>[0], message: string, code: string) {
    super(status, { message });
    this.code = code;
  }
}

const SCHEMA_TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']);
const validatorCache = new WeakMap<object, Validator<unknown>>();

function isValidator(value: unknown): value is Validator<unknown> {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as Validator<unknown>).check === 'function' &&
    typeof (value as Validator<unknown>).errors === 'function'
  );
}

function isSchemaObject(value: unknown): value is Schema {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (typeof record.type === 'string' && SCHEMA_TYPES.has(record.type)) return true;
  return (
    'anyOf' in record ||
    'oneOf' in record ||
    'allOf' in record ||
    'const' in record ||
    'enum' in record ||
    '$ref' in record ||
    '$schema' in record
  );
}

function getCachedValidator(schema: Schema): Validator<unknown> {
  const key = schema as unknown as object;
  let validator = validatorCache.get(key);
  if (!validator) {
    validator = compile(schema) as Validator<unknown>;
    validatorCache.set(key, validator);
  }
  return validator;
}

function formatValidationErrors(errors: ValidationError[]): string {
  if (!errors.length) return '请求参数格式无效';
  return errors
    .slice(0, 3)
    .map((e) => (e.path && e.path !== '/' ? `${e.path}: ${e.message}` : e.message))
    .join('; ');
}

/**
 * Safely parse JSON request body, optionally validating against a pi-schema Schema or compiled Validator.
 * Raises a 400 HTTPException (`Malformed JSON: ...` with code `bad_request`) on malformed JSON instead of naked 500.
 */
export async function parseJsonBody<T>(
  c: Context,
  validator: Validator<T>,
  options?: ParseJsonOptions<T>,
): Promise<T>;
export async function parseJsonBody<S extends Schema>(
  c: Context,
  schema: S,
  options: ParseJsonOptions<Static<S>>,
): Promise<Static<S>>;
export async function parseJsonBody<S extends Schema>(
  c: Context,
  schema: S & (unknown extends Static<S> ? never : unknown),
): Promise<Static<S>>;
export async function parseJsonBody<T = any>(c: Context, fallback?: T): Promise<T>;
export async function parseJsonBody(c: Context, arg2?: unknown, options?: ParseJsonOptions<any>): Promise<any> {
  const validatorArg = isValidator(arg2) ? arg2 : null;
  const schemaArg = !validatorArg && (options !== undefined || isSchemaObject(arg2)) ? (arg2 as Schema) : null;
  const hasSchema = validatorArg !== null || schemaArg !== null;

  const hasFallback = hasSchema ? options?.fallback !== undefined : arg2 !== undefined;
  const fallbackValue = hasSchema ? options?.fallback : arg2;

  let parsed: unknown;
  try {
    parsed = await c.req.json();
  } catch (err: any) {
    if (hasFallback) {
      try {
        const text = await c.req.text();
        if (!text || !text.trim()) {
          parsed = fallbackValue;
        } else {
          throw new HTTPException(400, { message: `Malformed JSON: ${err?.message || 'Invalid JSON'}` });
        }
      } catch (inner) {
        if (inner instanceof HTTPException) throw inner;
        parsed = fallbackValue;
      }
    } else {
      throw new HTTPException(400, { message: `Malformed JSON: ${err?.message || 'Invalid JSON'}` });
    }
  }

  if (!hasSchema) {
    return parsed;
  }

  const validator = validatorArg ?? getCachedValidator(schemaArg!);
  if (!validator.check(parsed)) {
    const errors = validator.errors(parsed);
    const message =
      typeof options?.message === 'function'
        ? options.message(errors)
        : options?.message || formatValidationErrors(errors);
    throw new CodedHttpException(400, message, options?.code ?? 'bad_request');
  }
  return parsed;
}

/**
 * Template routes share one error mapping. A bad id is the caller's mistake (400), a missing template is 404, and
 * a collision is 409 — the three cases the UI has to tell apart.
 */
export function templateFailure(c: Context, error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof TemplateExistsError) return c.json({ error: message, code: 'template_exists' as const }, 409);
  // By type, not by message: the wording is not an API contract (D51).
  if (error instanceof TemplateNotFoundError) return c.json({ error: message, code: 'template_not_found' as const }, 404);
  return c.json({ error: message, code: 'template_invalid' as const }, 400);
}

/**
 * 排序接口共用错误映射：不存在的 Bot / 分组返回 404，非法区段或重复 ID 返回 400。
 */
export function reorderFailure(c: Context, error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof ReorderBotNotFoundError) {
    return c.json({ error: message, code: 'bot_not_found' as const }, 404);
  }
  if (error instanceof ReorderGroupNotFoundError) {
    return c.json({ error: message, code: 'group_not_found' as const }, 404);
  }
  if (error instanceof ReorderInvalidError) {
    return c.json({ error: message, code: 'reorder_invalid' as const }, 400);
  }
  return c.json({ error: message, code: 'bad_request' as const }, 400);
}

/** Raised when a streamed request body exceeds its configured byte limit. */
export class BodyTooLargeError extends Error {
  readonly limitBytes: number;

  constructor(limitBytes: number) {
    super(`Request body exceeds ${limitBytes} bytes`);
    this.name = 'BodyTooLargeError';
    this.limitBytes = limitBytes;
  }
}

/**
 * Read a Web `ReadableStream` while counting bytes, cancelling the remaining stream as soon as `maxBytes` is exceeded.
 */
export async function readStreamWithLimit(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<Buffer> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        throw new BodyTooLargeError(maxBytes);
      }
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return Buffer.concat(chunks);
}

/**
 * Read a request body into a `Buffer` bounded by `maxBytes`, rejecting declared oversized `Content-Length` upfront
 * and enforcing the same limit while streaming chunked requests.
 */
export async function readRequestBufferWithLimit(c: Context, maxBytes: number): Promise<Buffer> {
  const declared = Number(c.req.header('content-length') ?? '');
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new BodyTooLargeError(maxBytes);
  }
  const body = c.req.raw.body;
  if (!body) return Buffer.alloc(0);
  return await readStreamWithLimit(body, maxBytes);
}

/** UTF-8 text wrapper around {@link readRequestBufferWithLimit}. */
export async function readRequestTextWithLimit(c: Context, maxBytes: number): Promise<string> {
  return (await readRequestBufferWithLimit(c, maxBytes)).toString('utf8');
}

/**
 * Parse `multipart/form-data` only after reading raw bytes within `maxBytes`, so chunked uploads cannot buffer
 * unbounded payloads before `formData()` checks size.
 */
export async function readMultipartFormWithLimit(c: Context, maxBytes: number): Promise<FormData> {
  const buffer = await readRequestBufferWithLimit(c, maxBytes);
  const headers = new Headers();
  const contentType = c.req.header('content-type');
  if (contentType) headers.set('content-type', contentType);
  return await new Response(new Uint8Array(buffer), { headers }).formData();
}
