import path from 'node:path';
import type { EntryRecord } from '@earendil-works/pi-durable';
import { ATTACHMENT_NOTE_MARK } from '../../media/inbound-attachments.js';
import type { ThreadAttachment } from '../../contracts/thread.js';
import { BOT_FILE_REMOVED_KIND, parseBotFileRemoved } from '../../media/outbound-files.js';
import { isAttachmentPresent, visibleAttachments } from '../../media/uploads-gc.js';
import { conversationKey } from '../../domain/conversation-id.js';
import { cleanUserMessageText, extractText } from './text.js';

/** Cap for the per-conversation "attachment was deleted" map: this is a cache, not state. */
const HIDDEN_CACHE_MAX = 512;

/**
 * `conversationId → entryId → removed attachment indices`, learned from `app.bot-file-removed` tombstones (D115).
 * It is a cache of what the transcript says, never the source of truth: a cold process simply has not seen a
 * tombstone yet, and the file being gone is the other half of the rule.
 */
export function createAttachmentTombstoneCache() {
  const hiddenAttachments = new Map<string, Map<string, Set<number>>>();

  const markAttachmentHidden = (conversationId: string, entryId: string, index: number): void => {
    if (!conversationId || !entryId || !Number.isSafeInteger(index) || index < 0) return;
    let entries = hiddenAttachments.get(conversationId);
    if (!entries) {
      entries = new Map<string, Set<number>>();
      if (hiddenAttachments.size >= HIDDEN_CACHE_MAX) {
        const oldest = hiddenAttachments.keys().next().value;
        if (oldest !== undefined) hiddenAttachments.delete(oldest);
      }
      hiddenAttachments.set(conversationId, entries);
    }
    const indices = entries.get(entryId) ?? new Set<number>();
    indices.add(index);
    entries.set(entryId, indices);
  };

  const isAttachmentHidden = (conversationId: string, entryId: string, index: number): boolean => {
    return hiddenAttachments.get(conversationId)?.get(entryId)?.has(index) === true;
  };

  /**
   * Learn every deletion a batch carries **before** the batch is mapped (D115).
   *
   * A tombstone is appended after the entry it removes, so a cold process that maps entries in display order
   * filters nothing: the delivery is drawn before its tombstone is read, and only the *next* read hides it —
   * which is exactly what a restart produces (the file is still on disk when another message references it).
   * Reads therefore call this first: same pass, just in the order the facts are needed.
   */
  const warmAttachmentTombstones = (records: readonly EntryRecord[]): void => {
    for (const record of records) {
      if (record.kind !== BOT_FILE_REMOVED_KIND) continue;
      const removed = parseBotFileRemoved(record.data);
      if (removed) {
        markAttachmentHidden(conversationKey(record.conversationId), removed.targetEntryId, removed.index);
      }
    }
  };

  /**
   * What a reader is allowed to see of one entry's attachments:
   *
   * 1. indices a tombstone removed are dropped first — by **original** index, so a later attachment never
   *    shifts into the deleted slot;
   * 2. then anything whose file is no longer on disk (expired by the GC, or deleted). A URL this app does not
   *    own is never dropped: unknown is not the same as gone.
   */
  const attachmentsFor = (
    conversationId: string,
    entryId: string,
    raw: unknown,
  ): ThreadAttachment[] | undefined => {
    if (!Array.isArray(raw) || raw.length === 0) return undefined;
    const hidden = hiddenAttachments.get(conversationId)?.get(entryId);
    const kept = (raw as ThreadAttachment[]).filter(
      (attachment, index) => !(hidden?.has(index) === true) && isAttachmentPresent(attachment),
    );
    return kept.length > 0 ? kept : undefined;
  };

  return {
    hiddenAttachments,
    markAttachmentHidden,
    isAttachmentHidden,
    warmAttachmentTombstones,
    attachmentsFor,
  };
}

export function queuedText(item: { content?: unknown; entry?: { data?: { text?: unknown } } }): string {
  const shown = item.entry?.data?.text;
  if (typeof shown === 'string') return cleanUserMessageText(shown);
  const full = extractText(item.content);
  return cleanUserMessageText(full);
}

/** One listing line `modelContent` appends per saved attachment: `- 图片 name（mime，size）：path`. */
export const QUEUED_FILE_LINE = /^-\s*(图片|文件)\s+(.+?)（([^，]+)，([^）]+)）：(.+)$/;

/** Basename only, same rule as `resolveUpload`: no separators, no `.`/`..`, nothing escaping the uploads dir. */
export function storedNameOf(filePath: string): string | undefined {
  const name = path.basename(filePath.trim());
  if (!name || name === '.' || name.includes('/') || name.includes('\\') || name.includes('..')) return undefined;
  return name;
}

/**
 * Text parts only. `extractText` renders image parts as `[image]`, which would be glued onto the last listed
 * path when the content carries the inline base64 parts.
 */
function contentText(content: unknown): string {
  if (!Array.isArray(content)) return extractText(content);
  return content
    .map((part) =>
      part && typeof part === 'object' && (part as { type?: unknown }).type === 'text'
        ? String((part as { text?: unknown }).text ?? '')
        : '',
    )
    .join('');
}

/**
 * Thumbnails of a queued input's images. The paths are read back out of the attachment note in the full model
 * content (`queuedText` is truncated for display and has no paths); the inline base64 parts are never forwarded,
 * because the queue travels over SSE.
 */
export function queuedAttachments(botId: string, item: { content?: unknown }): ThreadAttachment[] | undefined {
  if (!botId) return undefined;
  const full = contentText(item.content);
  const at = full.indexOf(ATTACHMENT_NOTE_MARK);
  if (at < 0) return undefined;
  const found: ThreadAttachment[] = [];
  for (const line of full.slice(at).split('\n')) {
    const match = QUEUED_FILE_LINE.exec(line.trim());
    if (!match || match[1] !== '图片') continue;
    const storedName = storedNameOf(match[5] ?? '');
    if (!storedName) continue;
    found.push({
      name: (match[2] ?? '').trim() || storedName,
      kind: 'image',
      url: `/api/bots/${encodeURIComponent(botId)}/uploads/${encodeURIComponent(storedName)}`,
    });
  }
  // A queued thumbnail whose file the GC took away must not render as a broken image.
  return visibleAttachments(found);
}

/**
 * Full attachment list (images + text/document files) of a queued input, used when pulling a queued message
 * into the main composer for editing without losing non-image attachments.
 */
export function queuedAllAttachments(
  botId: string,
  item: { content?: unknown; entry?: { data?: { attachments?: unknown } } },
): ThreadAttachment[] | undefined {
  if (!botId) return undefined;
  const raw = item.entry?.data?.attachments;
  if (Array.isArray(raw) && raw.length > 0) {
    const normalized: ThreadAttachment[] = [];
    for (const att of raw) {
      if (!att || typeof att !== 'object') continue;
      const rec = att as { name?: unknown; kind?: unknown; url?: unknown };
      if (typeof rec.url !== 'string' || !rec.url) continue;
      const kind: ThreadAttachment['kind'] =
        rec.kind === 'image' || rec.kind === 'video' || rec.kind === 'text' || rec.kind === 'file'
          ? rec.kind
          : 'file';
      normalized.push({
        name: typeof rec.name === 'string' && rec.name ? rec.name : path.basename(rec.url),
        kind,
        url: rec.url,
      });
    }
    return visibleAttachments(normalized);
  }
  const full = contentText(item.content);
  const at = full.indexOf(ATTACHMENT_NOTE_MARK);
  if (at < 0) return undefined;
  const found: ThreadAttachment[] = [];
  for (const line of full.slice(at).split('\n')) {
    const match = QUEUED_FILE_LINE.exec(line.trim());
    if (!match) continue;
    const storedName = storedNameOf(match[5] ?? '');
    if (!storedName) continue;
    const mime = (match[3] ?? '').trim().toLowerCase();
    const kind: ThreadAttachment['kind'] =
      match[1] === '图片' ? 'image' : mime.startsWith('text/') ? 'text' : 'file';
    found.push({
      name: (match[2] ?? '').trim() || storedName,
      kind,
      url: `/api/bots/${encodeURIComponent(botId)}/uploads/${encodeURIComponent(storedName)}`,
    });
  }
  return visibleAttachments(found);
}
