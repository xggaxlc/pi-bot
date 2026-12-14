import { randomUUID } from 'node:crypto';
import { McpError } from '@earendil-works/pi-mcp';
import type {
  McpElicitationAction,
  McpElicitationDecisionInput,
  McpElicitationPropertySchema,
  McpElicitationRequest,
  McpElicitationRequestedSchema,
  McpElicitationResult,
} from '../contracts/mcp.js';
import type { EventBus } from './events.js';

export const MCP_ELICITATION_TIMEOUT_MS = 5 * 60 * 1000;
export const MAX_PENDING_ELICITATIONS_PER_SERVER = 20;

interface PendingElicitation {
  request: McpElicitationRequest;
  resolve: (result: McpElicitationResult) => void;
  timer: ReturnType<typeof setTimeout>;
  cleanupAbort?: () => void;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeRequestedSchema(raw: unknown): McpElicitationRequestedSchema | undefined {
  if (!isPlainObject(raw)) return undefined;
  const rawProps = isPlainObject(raw.properties) ? raw.properties : {};
  const properties: Record<string, McpElicitationPropertySchema> = {};

  for (const [key, prop] of Object.entries(rawProps)) {
    if (!isPlainObject(prop)) continue;
    const normalized: McpElicitationPropertySchema = {};
    if (prop.type === 'string' || prop.type === 'boolean' || prop.type === 'number' || prop.type === 'integer') {
      normalized.type = prop.type;
    }
    if (typeof prop.title === 'string') normalized.title = prop.title;
    if (typeof prop.description === 'string') normalized.description = prop.description;
    if (
      typeof prop.default === 'string' ||
      typeof prop.default === 'boolean' ||
      (typeof prop.default === 'number' && Number.isFinite(prop.default))
    ) {
      normalized.default = prop.default;
    }
    if (Array.isArray(prop.enum)) {
      normalized.enum = prop.enum.filter(
        (item): item is string | number | boolean =>
          typeof item === 'string' || typeof item === 'boolean' || (typeof item === 'number' && Number.isFinite(item)),
      );
    }
    if (Array.isArray(prop.enumNames)) {
      normalized.enumNames = prop.enumNames.filter((item): item is string => typeof item === 'string');
    }
    if (Array.isArray(prop.oneOf)) {
      const oneOf = prop.oneOf
        .filter((item): item is Record<string, unknown> => isPlainObject(item))
        .flatMap((item) => {
          const val = item.const;
          if (
            typeof val !== 'string' &&
            typeof val !== 'boolean' &&
            !(typeof val === 'number' && Number.isFinite(val))
          ) {
            return [];
          }
          return [
            typeof item.title === 'string'
              ? { const: val, title: item.title }
              : { const: val },
          ];
        });
      if (oneOf.length > 0) {
        normalized.oneOf = oneOf;
      }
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

function coerceAndValidateField(
  schema: McpElicitationPropertySchema,
  rawValue: unknown,
): { valid: true; value: string | boolean | number } | { valid: false } {
  if (rawValue === undefined || rawValue === null) {
    return { valid: false };
  }

  let value: unknown = rawValue;
  const targetType = schema.type ?? 'string';

  if (targetType === 'string') {
    if (typeof value !== 'string') return { valid: false };
    if (schema.minLength !== undefined && value.length < schema.minLength) return { valid: false };
    if (schema.maxLength !== undefined && value.length > schema.maxLength) return { valid: false };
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
  }

  if (schema.enum && schema.enum.length > 0) {
    if (!schema.enum.includes(value as string | number | boolean)) {
      return { valid: false };
    }
  } else if (schema.oneOf && schema.oneOf.length > 0) {
    if (!schema.oneOf.some((item) => item.const === value)) {
      return { valid: false };
    }
  }

  return { valid: true, value: value as string | boolean | number };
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

    if (candidate === undefined || candidate === null || (propSchema.type === 'string' && candidate === '' && requiredSet.has(key))) {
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

  constructor(timeoutMs = MCP_ELICITATION_TIMEOUT_MS) {
    this.timeoutMs = timeoutMs;
  }

  setEventBus(events?: EventBus): void {
    this.events = events;
  }

  listPending(): McpElicitationRequest[] {
    return Array.from(this.pending.values()).map((item) => item.request);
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

    let serverPendingCount = 0;
    for (const item of this.pending.values()) {
      if (item.request.serverName === serverName) {
        serverPendingCount++;
      }
    }
    if (serverPendingCount >= MAX_PENDING_ELICITATIONS_PER_SERVER) {
      throw new McpError(-32600,
        `Too many pending elicitation requests for server "${serverName}"`,
      );
    }

    const message = typeof raw.message === 'string' ? raw.message : '';
    const requestedSchema = normalizeRequestedSchema(raw.requestedSchema);
    const meta = isPlainObject(raw._meta) ? raw._meta : undefined;
    const now = Date.now();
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
}

export const globalMcpElicitationManager = new McpElicitationManager();
