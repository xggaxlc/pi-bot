import { createHash } from 'node:crypto';

export interface ChannelSource {
  appId: string;
  tenantId: string;
  chatType: 'direct' | 'group';
  chatId: string;
  senderId: string;
}

export type ChannelEvent = ChannelSource & {
  bindingId: string;
  eventId: string;
  messageId: string;
  text: string;
};

export interface ChannelBinding {
  botId: string;
  appId: string;
  tenantId: string;
  directSenders: string[];
  groupSenders: Record<string, string[]>;
  skills: string[];
  collaborators: string[];
  allowProactive: boolean;
  useBotSoul: boolean;
}

export type ChannelRoute = ChannelSource & { extensionId: string; bindingId: string; botId: string; botCreatedAt: number; messageId: string };

export type ChannelDelivery = ChannelSource & {
  bindingId: string;
  deliveryId: string;
  kind: 'reply' | 'collaboration' | 'proactive';
  replyTo?: string;
  text: string;
};

const ID = /^[A-Za-z0-9][A-Za-z0-9_.:@+-]{0,159}$/;
export const validChannelId = (value: unknown): value is string => typeof value === 'string' && ID.test(value);
export const channelKey = (...parts: string[]): string => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const obj = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

export function clipText(text: string): string {
  const bytes = Buffer.from(text);
  if (bytes.length <= 16_000) return text;
  let boundary = 16_000;
  while ((bytes[boundary]! & 0xc0) === 0x80) boundary -= 1;
  return bytes.subarray(0, boundary).toString();
}

export function channelText(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim() || Buffer.byteLength(value, 'utf8') > 16_000) return undefined;
  return value.trim();
}

export function readChannelEvent(raw: Record<string, unknown>): ChannelEvent | undefined {
  const { bindingId, eventId, messageId, chatType, appId, tenantId, chatId, senderId } = raw;
  const text = channelText(raw.text);
  if (!text || !validChannelId(bindingId) || !validChannelId(eventId) || !validChannelId(messageId) ||
    !validChannelId(appId) || !validChannelId(tenantId) || !validChannelId(chatId) || !validChannelId(senderId) ||
    (chatType !== 'direct' && chatType !== 'group')) return undefined;
  return { bindingId, eventId, messageId, chatType, appId, tenantId, chatId, senderId, text };
}

function ids(raw: unknown): string[] {
  return Array.isArray(raw) && raw.every(validChannelId) ? raw : [];
}

export function readChannelBinding(value: unknown, bindingId: string): ChannelBinding | undefined {
  const bindings = obj(value);
  const binding = bindings && validChannelId(bindingId) && Object.hasOwn(bindings, bindingId) ? obj(bindings[bindingId]) : undefined;
  if (!binding || !validChannelId(binding.botId) || !validChannelId(binding.appId) || !validChannelId(binding.tenantId)) return undefined;
  const groups = obj(binding.groupSenders);
  return {
    botId: binding.botId,
    appId: binding.appId,
    tenantId: binding.tenantId,
    directSenders: ids(binding.directSenders),
    groupSenders: Object.fromEntries(Object.entries(groups ?? {}).filter(([key]) => validChannelId(key)).map(([key, list]) => [key, ids(list)])),
    skills: ids(binding.skills),
    collaborators: ids(binding.collaborators),
    allowProactive: binding.allowProactive === true,
    useBotSoul: binding.useBotSoul === true,
  };
}

export function channelAllows(binding: ChannelBinding, source: ChannelSource): boolean {
  if (binding.appId !== source.appId || binding.tenantId !== source.tenantId) return false;
  if (source.chatType === 'direct') return binding.directSenders.includes(source.senderId);
  return Object.hasOwn(binding.groupSenders, source.chatId) && binding.groupSenders[source.chatId]!.includes(source.senderId);
}

export function sourceOf(route: ChannelSource): ChannelSource {
  const { appId, tenantId, chatType, chatId, senderId } = route;
  return { appId, tenantId, chatType, chatId, senderId };
}
