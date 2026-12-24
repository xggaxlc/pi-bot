import type { FeishuInboundMessage } from './transport.js';

/**
 * The fields of the SDK's `normalize()` result that step 1 uses (`NormalizedMessage` in `@larksuiteoapi/node-sdk`).
 * Declared structurally so this file, and its tests, never load the SDK.
 */
export interface NormalizedLike {
  messageId: string;
  chatId: string;
  chatType: string;
  content: string;
  rawContentType: string;
  resources: ReadonlyArray<{ type: string; fileKey: string }>;
  mentionedBot: boolean;
}

/** The raw event's sender. `normalize()` falls back to user_id when open_id is missing; the binding needs open_id. */
export interface RawSenderLike {
  sender: { sender_type?: string; sender_id?: { open_id?: string } };
}

/** Types whose text step 1 reads. Everything else is answered with "only text for now". */
const READABLE_TYPES = new Set(['text', 'post']);

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * `normalize()` already strips this bot's @, renders other mentions as `@name` and flattens rich text. What is left
 * is the difference for step 1: drop the placeholders it leaves for images and files (`![image](key)`,
 * `<file key="key" .../>`), count them, and mark types we do not read. Only placeholders whose key is a listed
 * resource are removed, so text a person typed is never touched.
 */
export function fromNormalized(raw: RawSenderLike, msg: NormalizedLike): FeishuInboundMessage {
  const base = {
    messageId: msg.messageId,
    chatId: msg.chatId,
    chatType: msg.chatType,
    senderType: raw.sender.sender_type ?? '',
    senderOpenId: raw.sender.sender_id?.open_id ?? '',
    mentionedBot: msg.mentionedBot,
  };
  if (!READABLE_TYPES.has(msg.rawContentType)) return { ...base, text: '', attachments: 0, unsupported: true };
  let text = msg.content;
  for (const resource of msg.resources) {
    const key = escapeRegExp(resource.fileKey);
    text = text.replace(new RegExp(`!\\[image\\]\\(${key}\\)|<(?:file|sticker)\\s+key="${key}"[^>]*/>`, 'g'), '');
  }
  // An empty rich text message comes back as this placeholder.
  if (msg.rawContentType === 'post' && text.trim() === '[rich text message]') text = '';
  text = text
    .split('\n')
    .map((line) => line.trimEnd())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { ...base, text, attachments: msg.resources.length, unsupported: false };
}
