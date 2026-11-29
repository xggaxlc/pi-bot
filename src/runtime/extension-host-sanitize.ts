import type { Message, TextContent, ToolResultMessage, UserMessage } from '@earendil-works/pi-ai';
import type { ExtCardStatus, UiBlock } from '../contracts/extensions.js';
import {
  neutralizeIdentityPrefixes,
  neutralizeProtocolTags,
  sanitizeXmlAttr,
  wrapExternal,
  wrapLlmBlocks,
  type LlmBlock,
} from '../plugins/external-content.js';

export {
  neutralizeIdentityPrefixes,
  neutralizeProtocolTags,
  sanitizeXmlAttr,
  wrapExternal,
  wrapLlmBlocks,
  type LlmBlock,
};

const EXTENSION_REMINDER_TAG_RE = /<(\/?)\s*(extension-reminder|system-reminder)\b/gi;
const VALID_CARD_STATUSES = new Set<ExtCardStatus>(['active', 'resolved', 'closed', 'expired']);
const FORBIDDEN_CONFIG_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function sanitizeConfigValue(value: unknown, depth = 0): unknown {
  if (depth > 12) return undefined;
  if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeConfigValue(item, depth + 1)).filter((item) => item !== undefined);
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_CONFIG_KEYS.has(k)) continue;
      const clean = sanitizeConfigValue(v, depth + 1);
      if (clean !== undefined) out[k] = clean;
    }
    return out;
  }
  return undefined;
}

export function sanitizeConfigObject(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (FORBIDDEN_CONFIG_KEYS.has(k)) continue;
    const clean = sanitizeConfigValue(v, 0);
    if (clean !== undefined) out[k] = clean;
  }
  return out;
}

/**
 * Caps the total text handed to the model at `maxBytes`, appending a truncation marker to the last
 * partially-kept text block. Image blocks are kept as-is (the body itself is capped by the response read).
 */
export function truncateLlmBlocksToBytes(blocks: LlmBlock[], maxBytes: number): LlmBlock[] {
  const out: LlmBlock[] = [];
  let used = 0;
  for (const block of blocks) {
    if (block.type !== 'text') {
      out.push(block);
      continue;
    }
    const bytes = Buffer.byteLength(block.text, 'utf8');
    if (used + bytes <= maxBytes) {
      out.push(block);
      used += bytes;
      continue;
    }
    const room = maxBytes - used;
    if (room > 0) {
      const cut = Buffer.from(block.text, 'utf8').subarray(0, room).toString('utf8');
      out.push({ type: 'text', text: `${cut}\n\n（输出已截断）` });
    } else {
      out.push({ type: 'text', text: '（输出已截断）' });
    }
    break;
  }
  return out;
}

export function appendReminderToMessage(message: Message, reminder: string): Message {
  if (message.role === 'user') {
    if (typeof message.content === 'string') {
      const prefix = message.content.length > 0 ? `${message.content}\n\n` : '';
      return { ...message, content: `${prefix}${reminder}` } satisfies UserMessage;
    }
    const nextContent: UserMessage['content'] = [
      ...message.content,
      { type: 'text', text: `\n\n${reminder}` } satisfies TextContent,
    ];
    return { ...message, content: nextContent } satisfies UserMessage;
  }
  if (message.role === 'toolResult') {
    const nextContent: ToolResultMessage['content'] = [
      ...message.content,
      { type: 'text', text: `\n\n${reminder}` } satisfies TextContent,
    ];
    return { ...message, content: nextContent } satisfies ToolResultMessage;
  }
  return message;
}

export function sanitizeReminderText(text: string): string {
  return neutralizeIdentityPrefixes(neutralizeProtocolTags(text)).replace(
    EXTENSION_REMINDER_TAG_RE,
    (_m, slash: string, tag: string) => `< ${slash}${tag.toLowerCase()}`,
  );
}

export function sanitizeLlmBlocks(raw: unknown): LlmBlock[] {
  if (!Array.isArray(raw)) return [];
  const out: LlmBlock[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    if (obj.type === 'text' && typeof obj.text === 'string') {
      out.push({ type: 'text', text: obj.text });
    } else if (obj.type === 'image' && typeof obj.data === 'string' && typeof obj.mimeType === 'string') {
      out.push({ type: 'image', data: obj.data, mimeType: obj.mimeType });
    }
  }
  return out;
}

export function extractBlocksFromPanelState(value: unknown): UiBlock[] {
  if (Array.isArray(value)) return value as UiBlock[];
  if (value && typeof value === 'object' && Array.isArray((value as { blocks?: unknown }).blocks)) {
    return (value as { blocks: UiBlock[] }).blocks;
  }
  return [];
}

export function isValidCardStatus(raw: unknown): raw is ExtCardStatus {
  return typeof raw === 'string' && VALID_CARD_STATUSES.has(raw as ExtCardStatus);
}
