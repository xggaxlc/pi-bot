import type { EntryRecord } from '@earendil-works/pi-durable';
import type { ThreadAttachment, ThreadEntry } from '../../contracts/thread.js';

export interface EntryKindProjectionView {
  text?: string;
  pluginData?: Record<string, unknown>;
  attachments?: unknown;
  standalone?: boolean;
}

export interface EntryKindSpecView {
  immutable?: boolean;
  standalone?: boolean;
  project?: (record: EntryRecord) => EntryKindProjectionView | undefined;
}

export function formatRegisteredPluginEntry(
  base: { id: string; conversationId: string; kind: string; ts: number; seq: number; taskId?: string },
  id: string,
  record: EntryRecord,
  attachmentsFor: (conversationId: string, entryId: string, raw: unknown) => ThreadAttachment[] | undefined,
  spec: EntryKindSpecView | undefined,
  isChannelDefault: boolean,
): ThreadEntry | undefined {
  const data =
    record.data && typeof record.data === 'object' && !Array.isArray(record.data)
      ? (record.data as Record<string, unknown>)
      : {};
  let projected: EntryKindProjectionView | undefined;
  if (spec?.project) {
    try {
      projected = spec.project(record);
    } catch {
      projected = undefined;
    }
    if (!projected && !isChannelDefault) return undefined;
  }
  const fallbackSender =
    typeof data.senderName === 'string' && data.senderName.trim()
      ? data.senderName.trim()
      : typeof data.sender === 'string' && data.sender.trim()
        ? data.sender.trim()
        : 'external';
  const text =
    projected?.text !== undefined
      ? projected.text
      : typeof data.summary === 'string' && data.summary.trim()
        ? data.summary.trim()
        : typeof data.text === 'string' && data.text.trim()
          ? data.text
          : isChannelDefault
            ? `[${String(data.channelId ?? 'channel')}] ${fallbackSender}`
            : '';
  const rawAttachments = projected && projected.attachments !== undefined ? projected.attachments : data.attachments;
  const attachments = attachmentsFor(base.conversationId, id, rawAttachments);
  const pluginData =
    projected?.pluginData ??
    (data.pluginData && typeof data.pluginData === 'object' && !Array.isArray(data.pluginData)
      ? (data.pluginData as Record<string, unknown>)
      : undefined);
  const standalone = projected?.standalone ?? spec?.standalone ?? true;
  if (!isChannelDefault && !text && !attachments && !pluginData) return undefined;
  return {
    ...base,
    role: 'note',
    text,
    ...(standalone ? { standalone: true as const } : {}),
    ...(attachments ? { attachments } : {}),
    ...(pluginData ? { pluginData } : {}),
  };
}
