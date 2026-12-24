import { randomUUID } from 'node:crypto';
import { McpError } from '@earendil-works/pi-mcp';
import type {
  McpElicitationAction,
  McpElicitationDecisionInput,
  McpElicitationEnumOption,
  McpElicitationPropertySchema,
  McpElicitationRequest,
  McpElicitationRequestedSchema,
  McpElicitationResult,
  McpElicitationValue,
} from '../contracts/mcp.js';
import type { EventBus } from './events.js';
import { createLogger } from '../log.js';

const log = createLogger('mcp-elicitation');

export const MCP_ELICITATION_TIMEOUT_MS = 5 * 60 * 1000;
export const MAX_PENDING_ELICITATIONS_PER_SERVER = 20;
const MAX_ACP_ELICITATION_MESSAGE_CHARS = 4_000;
const MAX_ACP_ELICITATION_PROPERTIES = 64;
const MAX_ACP_ELICITATION_SCHEMA_BYTES = 32_768;

interface PendingElicitation {
  request: McpElicitationRequest;
  resolve: (result: McpElicitationResult) => void;
  timer: ReturnType<typeof setTimeout>;
  cleanupAbort?: () => void;
  /**
   * ACP 侧 `elicitation/complete` 用这个 id 认领并清掉对应 pending。
   *
   * ACP schema 里只有 **url 模式**带 `elicitationId`（form 模式没有，见 SDK 的 `CreateElicitationRequest`），
   * 而 url 模式在 `elicitation-handler.ts` 里已经被拒，所以这条只能靠 agent 自己写在 `_meta.elicitationId`
   * 里才会生效（测试 fixture `fake-acp-agent.mjs` 就是这么发的）。没有就当没有，不影响表单流程。
   */
  acpElicitationId?: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isElicitationScalar(value: unknown): value is McpElicitationValue {
  return typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value));
}

function normalizeEnumOptions(raw: unknown): McpElicitationEnumOption[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const options = raw
    .filter((item): item is Record<string, unknown> => isPlainObject(item))
    .flatMap((item) => {
      const val = item.const;
      if (!isElicitationScalar(val)) return [];
      return [typeof item.title === 'string' ? { const: val, title: item.title } : { const: val }];
    });
  return options.length > 0 ? options : undefined;
}

function normalizeArrayItemsSchema(raw: unknown): McpElicitationPropertySchema | undefined {
  if (!isPlainObject(raw)) return undefined;
  const items: McpElicitationPropertySchema = {};
  if (raw.type === 'string' || raw.type === 'boolean' || raw.type === 'number' || raw.type === 'integer') {
    items.type = raw.type;
  }
  if (typeof raw.title === 'string') items.title = raw.title;
  if (typeof raw.description === 'string') items.description = raw.description;
  if (Array.isArray(raw.enum)) {
    items.enum = raw.enum.filter(isElicitationScalar);
  }
  if (Array.isArray(raw.enumNames)) {
    items.enumNames = raw.enumNames.filter((item): item is string => typeof item === 'string');
  }
  const oneOf = normalizeEnumOptions(raw.oneOf);
  if (oneOf) items.oneOf = oneOf;
  const anyOf = normalizeEnumOptions(raw.anyOf);
  if (anyOf) items.anyOf = anyOf;
  return items;
}

function normalizeRequestedSchema(raw: unknown): McpElicitationRequestedSchema | undefined {
  if (!isPlainObject(raw)) return undefined;
  const rawProps = isPlainObject(raw.properties) ? raw.properties : {};
  const properties: Record<string, McpElicitationPropertySchema> = {};

  for (const [key, prop] of Object.entries(rawProps)) {
    if (!isPlainObject(prop)) continue;
    const normalized: McpElicitationPropertySchema = {};
    if (
      prop.type === 'string' ||
      prop.type === 'boolean' ||
      prop.type === 'number' ||
      prop.type === 'integer' ||
      prop.type === 'array'
    ) {
      normalized.type = prop.type;
    }
    if (typeof prop.title === 'string') normalized.title = prop.title;
    if (typeof prop.description === 'string') normalized.description = prop.description;
    if (Array.isArray(prop.default)) {
      const values = prop.default.filter(isElicitationScalar);
      if (values.length === prop.default.length) normalized.default = values;
    } else if (isElicitationScalar(prop.default)) {
      normalized.default = prop.default;
    }
    if (Array.isArray(prop.enum)) {
      normalized.enum = prop.enum.filter(isElicitationScalar);
    }
    if (Array.isArray(prop.enumNames)) {
      normalized.enumNames = prop.enumNames.filter((item): item is string => typeof item === 'string');
    }
    const oneOf = normalizeEnumOptions(prop.oneOf);
    if (oneOf) normalized.oneOf = oneOf;
    const anyOf = normalizeEnumOptions(prop.anyOf);
    if (anyOf) normalized.anyOf = anyOf;
    if (normalized.type === 'array') {
      const items = normalizeArrayItemsSchema(prop.items);
      if (items) normalized.items = items;
      if (typeof prop.minItems === 'number') normalized.minItems = prop.minItems;
      if (typeof prop.maxItems === 'number') normalized.maxItems = prop.maxItems;
    }
    if (typeof prop.format === 'string') normalized.format = prop.format;
    if (typeof prop.minLength === 'number') normalized.minLength = prop.minLength;
    if (typeof prop.maxLength === 'number') normalized.maxLength = prop.maxLength;
    if (typeof prop.minimum === 'number') normalized.minimum = prop.minimum;
    if (typeof prop.maximum === 'number') normalized.maximum = prop.maximum;
    properties[key] = normalized;
  }

  const required = Array.isArray(raw.required)
    ? raw.required.filter((item): item is string => typeof item === 'string' && item in properties)
    : undefined;

  return {
    type: 'object',
    properties,
    ...(required && required.length > 0 ? { required } : {}),
  };
}

function countUnicodeCodePoints(value: string): number {
  return Array.from(value).length;
}

function coerceAndValidateScalar(
  schema: McpElicitationPropertySchema,
  rawValue: unknown,
): { valid: true; value: McpElicitationValue } | { valid: false } {
  if (rawValue === undefined || rawValue === null) {
    return { valid: false };
  }

  let value: unknown = rawValue;
  const targetType = schema.type ?? 'string';

  if (targetType === 'string') {
    if (typeof value !== 'string') return { valid: false };
    const length = countUnicodeCodePoints(value);
    if (schema.minLength !== undefined && length < schema.minLength) return { valid: false };
    if (schema.maxLength !== undefined && length > schema.maxLength) return { valid: false };
  } else if (targetType === 'boolean') {
    if (typeof value !== 'boolean') return { valid: false };
  } else if (targetType === 'number' || targetType === 'integer') {
    if (typeof value === 'string' && value.trim() !== '') {
      const parsed = Number(value);
      if (Number.isFinite(parsed)) value = parsed;
    }
    if (typeof value !== 'number' || !Number.isFinite(value)) return { valid: false };
    if (targetType === 'integer' && !Number.isInteger(value)) return { valid: false };
    if (schema.minimum !== undefined && value < schema.minimum) return { valid: false };
    if (schema.maximum !== undefined && value > schema.maximum) return { valid: false };
  } else if (targetType === 'array') {
    return { valid: false };
  }

  if (schema.enum && schema.enum.length > 0) {
    if (!schema.enum.includes(value as McpElicitationValue)) {
      return { valid: false };
    }
  } else if (schema.oneOf && schema.oneOf.length > 0) {
    if (!schema.oneOf.some((item) => item.const === value)) {
      return { valid: false };
    }
  } else if (schema.anyOf && schema.anyOf.length > 0) {
    if (!schema.anyOf.some((item) => item.const === value)) {
      return { valid: false };
    }
  }

  return { valid: true, value: value as McpElicitationValue };
}

function coerceAndValidateField(
  schema: McpElicitationPropertySchema,
  rawValue: unknown,
): { valid: true; value: McpElicitationValue | McpElicitationValue[] } | { valid: false } {
  if (rawValue === undefined || rawValue === null) {
    return { valid: false };
  }

  if ((schema.type ?? 'string') !== 'array') {
    return coerceAndValidateScalar(schema, rawValue);
  }
  if (!Array.isArray(rawValue)) return { valid: false };
  if (schema.minItems !== undefined && rawValue.length < schema.minItems) return { valid: false };
  if (schema.maxItems !== undefined && rawValue.length > schema.maxItems) return { valid: false };

  const values: McpElicitationValue[] = [];
  for (const item of rawValue) {
    if (schema.items) {
      const checked = coerceAndValidateScalar(schema.items, item);
      if (!checked.valid) return { valid: false };
      values.push(checked.value);
    } else if (isElicitationScalar(item)) {
      values.push(item);
    } else {
      return { valid: false };
    }
  }
  return { valid: true, value: values };
}

/**
 * Validate and sanitize user-submitted elicitation content against `requestedSchema`.
 * Returns `null` if any required field is missing/invalid or any provided field fails validation.
 * Only fields declared in `requestedSchema.properties` are included in the returned object.
 */
export function validateAndSanitizeElicitationContent(
  requestedSchema: McpElicitationRequestedSchema | undefined,
  rawContent: Record<string, unknown> | undefined,
): Record<string, unknown> | null {
  if (!requestedSchema) {
    return {};
  }

  const properties = requestedSchema.properties;
  const requiredSet = new Set(requestedSchema.required ?? []);
  const input = rawContent ?? {};
  const sanitized: Record<string, unknown> = {};

  for (const [key, propSchema] of Object.entries(properties)) {
    const hasProvided = Object.prototype.hasOwnProperty.call(input, key) && input[key] !== undefined;
    const candidate = hasProvided ? input[key] : propSchema.default;

    // `required` only requires the key to be present. An empty array is a valid value unless
    // `minItems` rejects it; empty strings keep their existing missing-value semantics.
    const isEmptyRequired =
      requiredSet.has(key) &&
      propSchema.type === 'string' &&
      candidate === '';
    if (candidate === undefined || candidate === null || isEmptyRequired) {
      if (requiredSet.has(key)) {
        return null;
      }
      continue;
    }

    const checked = coerceAndValidateField(propSchema, candidate);
    if (!checked.valid) {
      if (requiredSet.has(key) || hasProvided) {
        return null;
      }
      continue;
    }
    sanitized[key] = checked.value;
  }

  return sanitized;
}

export class McpElicitationManager {
  private readonly pending = new Map<string, PendingElicitation>();
  private events?: EventBus;
  private readonly timeoutMs: number;
  private readonly now: () => number;

  constructor(timeoutMs = MCP_ELICITATION_TIMEOUT_MS, now: () => number = () => Date.now()) {
    this.timeoutMs = timeoutMs;
    this.now = now;
  }

  setEventBus(events?: EventBus): void {
    this.events = events;
  }

  listPending(): McpElicitationRequest[] {
    const serverNow = this.now();
    return Array.from(this.pending.values()).map((item) => ({ ...item.request, serverNow }));
  }

  async handleCreate(
    serverName: string,
    params: unknown,
    signal?: AbortSignal,
  ): Promise<McpElicitationResult> {
    if (signal?.aborted) {
      return { action: 'cancel' };
    }

    const raw = isPlainObject(params) ? params : {};
    if (raw.mode !== undefined && raw.mode !== 'form') {
      throw new McpError(-32602,
        `Unsupported elicitation mode: ${String(raw.mode)}`,
      );
    }

    return this.createPending(serverName, raw, signal, true);
  }

  /**
   * ACP `elicitation/create`（form 模式）入口：复用 `mcp_elicitation` 事件与 `decide` 通道，
   * 但不像 MCP server 那样抛 `McpError`——不支持的形态或超限一律体面 decline，避免 agent 侧整次工具调用失败。
   */
  async handleAcpCreate(
    serverName: string,
    params: unknown,
    signal?: AbortSignal,
  ): Promise<McpElicitationResult> {
    if (signal?.aborted) {
      return { action: 'cancel' };
    }

    const raw = isPlainObject(params) ? params : {};
    if (raw.mode !== undefined && raw.mode !== 'form') {
      log.warn(`ACP agent "${serverName}" 请求了 ${String(raw.mode)} 模式的 elicitation，本平台未支持，已自动拒绝`);
      return { action: 'decline' };
    }

    return this.createPending(serverName, raw, signal, false);
  }

  private createPending(
    serverName: string,
    raw: Record<string, unknown>,
    signal: AbortSignal | undefined,
    strict: boolean,
  ): Promise<McpElicitationResult> {
    let serverPendingCount = 0;
    for (const item of this.pending.values()) {
      if (item.request.serverName === serverName) {
        serverPendingCount++;
      }
    }
    if (serverPendingCount >= MAX_PENDING_ELICITATIONS_PER_SERVER) {
      if (strict) {
        throw new McpError(-32600,
          `Too many pending elicitation requests for server "${serverName}"`,
        );
      }
      log.warn(`ACP agent "${serverName}" 的待回答 elicitation 已达上限 ${MAX_PENDING_ELICITATIONS_PER_SERVER}，已自动拒绝`);
      return Promise.resolve({ action: 'decline' });
    }

    const message = typeof raw.message === 'string' ? raw.message : '';
    if (!strict) {
      if (message.length > MAX_ACP_ELICITATION_MESSAGE_CHARS) {
        log.warn(
          `ACP agent "${serverName}" 的 elicitation message 超过上限 ${MAX_ACP_ELICITATION_MESSAGE_CHARS} 字符（实际 ${message.length}），已自动拒绝`,
        );
        return Promise.resolve({ action: 'decline' });
      }
      if (isPlainObject(raw.requestedSchema)) {
        const rawProps = isPlainObject(raw.requestedSchema.properties) ? raw.requestedSchema.properties : undefined;
        const propCount = rawProps ? Object.keys(rawProps).length : 0;
        if (propCount > MAX_ACP_ELICITATION_PROPERTIES) {
          log.warn(
            `ACP agent "${serverName}" 的 elicitation schema 属性数超过上限 ${MAX_ACP_ELICITATION_PROPERTIES}（实际 ${propCount}），已自动拒绝`,
          );
          return Promise.resolve({ action: 'decline' });
        }
        let schemaBytes = -1;
        try {
          schemaBytes = Buffer.byteLength(JSON.stringify(raw.requestedSchema) ?? '', 'utf8');
        } catch {
          schemaBytes = -1;
        }
        if (schemaBytes < 0 || schemaBytes > MAX_ACP_ELICITATION_SCHEMA_BYTES) {
          log.warn(
            `ACP agent "${serverName}" 的 elicitation schema 超过上限 ${MAX_ACP_ELICITATION_SCHEMA_BYTES} 字节，已自动拒绝`,
          );
          return Promise.resolve({ action: 'decline' });
        }
      }
    }
    const requestedSchema = normalizeRequestedSchema(raw.requestedSchema);
    const meta = isPlainObject(raw._meta) ? raw._meta : undefined;
    const acpElicitationId =
      typeof raw.elicitationId === 'string'
        ? raw.elicitationId
        : typeof meta?.elicitationId === 'string'
          ? meta.elicitationId
          : undefined;
    const now = this.now();
    const id = randomUUID();

    const request: McpElicitationRequest = {
      id,
      serverName,
      message,
      ...(requestedSchema ? { requestedSchema } : {}),
      ...(meta ? { _meta: meta } : {}),
      createdAt: now,
      expiresAt: now + this.timeoutMs,
    };

    return new Promise<McpElicitationResult>((resolve) => {
      const finish = (result: McpElicitationResult) => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        clearTimeout(entry.timer);
        entry.cleanupAbort?.();
        resolve(result);
        try {
          this.events?.publish({
            type: 'mcp_elicitation_resolved',
            data: { id, action: result.action },
          });
        } catch {
          // Ignore subscriber errors so the elicitation promise still settles cleanly.
        }
      };

      const timer = setTimeout(() => {
        finish({ action: 'cancel' });
      }, this.timeoutMs);

      let cleanupAbort: (() => void) | undefined;
      if (signal) {
        const onAbort = () => {
          finish({ action: 'cancel' });
        };
        signal.addEventListener('abort', onAbort, { once: true });
        cleanupAbort = () => signal.removeEventListener('abort', onAbort);
      }

      this.pending.set(id, {
        request,
        resolve: finish,
        timer,
        cleanupAbort,
        acpElicitationId,
      });

      this.events?.publish({
        type: 'mcp_elicitation',
        data: request,
      });
    });
  }

  decide(id: string, input: McpElicitationDecisionInput): { ok: true; action: McpElicitationAction } | { ok: false; error: string } {
    const entry = this.pending.get(id);
    if (!entry) {
      return { ok: false, error: 'Elicitation request not found or already resolved' };
    }

    if (input.action === 'cancel') {
      entry.resolve({ action: 'cancel' });
      return { ok: true, action: 'cancel' };
    }

    if (input.action === 'decline') {
      entry.resolve({ action: 'decline' });
      return { ok: true, action: 'decline' };
    }

    const sanitized = validateAndSanitizeElicitationContent(entry.request.requestedSchema, input.content);
    if (sanitized === null) {
      entry.resolve({ action: 'decline' });
      return { ok: true, action: 'decline' };
    }

    entry.resolve({ action: 'accept', content: sanitized });
    return { ok: true, action: 'accept' };
  }

  clearServer(serverName: string): void {
    for (const entry of this.pending.values()) {
      if (entry.request.serverName === serverName) {
        entry.resolve({ action: 'cancel' });
      }
    }
  }

  clearAll(): void {
    for (const entry of this.pending.values()) {
      entry.resolve({ action: 'cancel' });
    }
  }

  /**
   * ACP `elicitation/complete`：对应 pending 视为已完成，立刻清掉，不挂到超时。
   *
   * 注意 `elicitation/complete` 的语义是「agent 那边这个 elicitation 已经结束了」（比如它自己超时/
   * 或者在别处完成），所以这里回它一个 `cancel` 而不是继续等用户。
   */
  clearAcpElicitation(elicitationId: string | undefined): void {
    if (!elicitationId) return;
    for (const entry of this.pending.values()) {
      if (entry.acpElicitationId === elicitationId) {
        entry.resolve({ action: 'cancel' });
      }
    }
  }
}

export const globalMcpElicitationManager = new McpElicitationManager();
