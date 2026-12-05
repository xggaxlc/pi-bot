import type { JsonValue } from '@earendil-works/chord/json';
import { TYPE_LABELS, formatBytes, type OutboundCode } from '../outbound-specs.js';
import type { OutboundDelivery } from './prepare.js';

export interface BotFileEntryInput {
  caption?: string;
  delivery: Pick<OutboundDelivery, 'displayName' | 'kind' | 'url' | 'bytes'>;
  at: number;
}

/** The `data` payload of an `app.bot-file` entry, shaped so it is a valid `JsonValue` for the harness. */
export interface BotFileData {
  [key: string]: JsonValue;
}

/**
 * The submission that carries the delivery into the transcript.
 *
 * `type: 'write'` + an entry with **only** `kind` and `data`: pi-durable's `isDisplayOnly` sends such a write
 * straight to storage and settles it `done` without appending a user message, which is what keeps the file out of
 * the model context. No `model`, no `head`, no `edits` — any of those would make it a context entry.
 */
export function botFileSubmission(
  input: BotFileEntryInput,
): { type: 'write'; entry: { kind: string; data: BotFileData } } {
  const caption = input.caption?.trim();
  const data: BotFileData = {
    attachments: [
      {
        name: input.delivery.displayName,
        kind: input.delivery.kind,
        url: input.delivery.url,
        bytes: input.delivery.bytes,
      },
    ],
    at: input.at,
  };
  if (caption) data.text = caption.slice(0, 500);
  return { type: 'write', entry: { kind: 'app.bot-file', data } };
}

/** The tool result. Name, type and size — no base64, no body, no absolute path. */
export function describeDelivery(delivery: Pick<OutboundDelivery, 'displayName' | 'ext' | 'kind' | 'bytes'>): string {
  const label =
    TYPE_LABELS.get(delivery.ext) ??
    (delivery.kind === 'image' ? '图片' : delivery.kind === 'video' ? '视频' : `${delivery.ext.replace('.', '').toUpperCase()} 文件`);
  return `已投递 ${delivery.displayName}（${label}，${formatBytes(delivery.bytes)}）`;
}

/** Audit detail: result code, extension, size, display name. Never the absolute path, never the content. */
export function auditDetail(input: {
  code: OutboundCode;
  ext?: string;
  bytes?: number;
  displayName?: string;
}): string {
  const parts = [`code=${input.code}`];
  if (input.ext) parts.push(`ext=${input.ext}`);
  if (typeof input.bytes === 'number') parts.push(`bytes=${input.bytes}`);
  if (input.displayName) parts.push(`name=${input.displayName}`);
  return parts.join(' ');
}

// --------------------------------------------------------------------- deletion (D115)

/**
 * Entry kind that records "attachment `index` of entry `targetEntryId` was removed by the user".
 *
 * A separate entry rather than an edit of the delivery, because storage does not hand out edits: `EntryRecord`
 * is immutable and `submit()` only appends, so the *only* way to change what a message shows is to append
 * something a reader consults. See D115 for why that is the better shape anyway — history stays append-only.
 */
export const BOT_FILE_REMOVED_KIND = 'app.bot-file-removed';

export interface BotFileRemovedData {
  [key: string]: JsonValue;
}

/** The tombstone's payload: which delivery, which of its attachments, and what it was called. */
export function botFileRemovedSubmission(input: {
  targetEntryId: string;
  index: number;
  name: string;
  storedName: string;
  at: number;
}): { type: 'write'; entry: { kind: string; data: BotFileRemovedData } } {
  // Display-only again (`kind` + `data`): the removal must not enter the model context, and it must not re-run
  // the conversation — it is a UI/audit fact, not something the model has to read.
  return {
    type: 'write',
    entry: {
      kind: BOT_FILE_REMOVED_KIND,
      data: {
        targetEntryId: String(input.targetEntryId),
        index: input.index,
        name: input.name,
        storedName: input.storedName,
        at: input.at,
      },
    },
  };
}

/** Read a tombstone back. Anything malformed is ignored: a hand-written record must not break rendering. */
export function parseBotFileRemoved(data: unknown):
  | { targetEntryId: string; index: number; name: string; storedName: string }
  | undefined {
  if (!data || typeof data !== 'object') return undefined;
  const raw = data as { targetEntryId?: unknown; index?: unknown; name?: unknown; storedName?: unknown };
  const targetEntryId = typeof raw.targetEntryId === 'number' ? String(raw.targetEntryId) : raw.targetEntryId;
  if (typeof targetEntryId !== 'string' || !targetEntryId) return undefined;
  const index = typeof raw.index === 'number' ? raw.index : Number(raw.index);
  if (!Number.isSafeInteger(index) || index < 0) return undefined;
  return {
    targetEntryId,
    index,
    name: typeof raw.name === 'string' ? raw.name : '',
    storedName: typeof raw.storedName === 'string' ? raw.storedName : '',
  };
}
