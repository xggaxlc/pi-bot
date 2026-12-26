import type { DatabaseSync } from 'node:sqlite';
import { sanitizeSwarmInlineText, type SwarmMessageView } from '../../contracts/swarm.js';
import { listSteeredSwarmSeqs, listSwarmMessageRows } from '../../db/swarms.js';
import { renderPrompt } from '../../prompts/render.js';
import { clipSummaryChars } from './member-summary.js';
import { DM_RELAY_MARKER, isDmRelayMessage, neutralizeSwarmBoardBody, stripLeadingMentions } from './mentions.js';
import { MAX_DELIVERY_BYTES, MAX_DELIVERY_SCAN_MESSAGES } from './types.js';
import { formatVerdictHeaderTag } from './verdict.js';

export const DELIVERY_LATEST_RULE_LINE = '以序号最新的要求为准，旧要求可能已被取代。';
export const SUMMARY_LINE_CHARS_MEMBER = 120;
export const SUMMARY_LINE_CHARS_COORDINATOR = 240;
const DOWNGRADED_MENTION_SUFFIX = '（@我，全文请用 swarm_read 查看）';
const PAGE_LIMIT = 200;

export interface DeliverySkippedHead {
  fromSeq: number;
  toSeq: number;
}

export interface DeliveryOmittedRange {
  fromSeq: number;
  toSeq: number;
  count: number;
  mentionCount: number;
}

export interface FormatBoardDeliveryOptions {
  maxBytes?: number;
  skippedHead?: DeliverySkippedHead;
}

export interface FormattedBoardDelivery {
  content: string;
  deliveredToSeq: number;
  authors: string[];
  preview: string;
  fullSeqs: number[];
  summarySeqs: number[];
  omittedRanges: DeliveryOmittedRange[];
}

export type DeliveryCandidateMessage = Pick<SwarmMessageView, 'seq' | 'author' | 'kind' | 'mentions' | 'body'> & {
  verdict?: SwarmMessageView['verdict'];
  reviewed?: SwarmMessageView['reviewed'];
};

/**
 * Determine whether a board message is addressed to `memberName`:
 * - Coordinator: member/user/system messages mentioning `coordinator`, plus main-chat `[主对话转达]` relays.
 * - Worker/verifier: non-self messages mentioning `memberName`, or broadcasting `@all` from coordinator/user.
 */
export function isAddressedToMe(
  msg: Pick<SwarmMessageView, 'author' | 'kind' | 'mentions'>,
  memberName: string,
): boolean {
  const me = memberName.trim().toLowerCase();
  if (!me) return false;
  const author = msg.author.trim().toLowerCase();
  if (me === 'coordinator') {
    if (isDmRelayMessage(msg)) return true;
    if (author === 'coordinator') return false;
    return msg.mentions.some((m) => m.trim().toLowerCase() === 'coordinator');
  }
  if (author === me) return false;
  const canBroadcast = author === 'coordinator' || author === 'user';
  return msg.mentions.some((m) => {
    const target = m.trim().toLowerCase();
    return target === me || (target === 'all' && canBroadcast);
  });
}

/** True when at least one message in the delivered batch addresses `memberName` after its own latest post. */
export function hasNewAddressedSinceLastPost(
  delivery: ReadonlyArray<Pick<SwarmMessageView, 'seq' | 'author' | 'kind' | 'mentions'>>,
  memberName: string,
  lastOwnPostSeq: number,
): boolean {
  return delivery.some((msg) => msg.seq > lastOwnPostSeq && isAddressedToMe(msg, memberName));
}

/**
 * Load all unread messages in `(afterSeq, upToSeq]` in ascending seq order.
 * If the backlog exceeds `maxScan`, switches to the newest `maxScan` messages and reports `skippedHead`
 * so the latest directives are never starved by old messages.
 */
export function loadUnreadSwarmMessages(
  db: DatabaseSync,
  swarmId: string,
  afterSeq: number,
  upToSeq: number,
  maxScan = MAX_DELIVERY_SCAN_MESSAGES,
): { rows: SwarmMessageView[]; skippedHead?: DeliverySkippedHead } {
  if (upToSeq <= afterSeq) return { rows: [] };
  const cap = Math.max(1, maxScan);
  const rows: SwarmMessageView[] = [];
  let cursor = afterSeq;
  let overflowed = false;

  while (cursor < upToSeq) {
    const remaining = cap - rows.length;
    if (remaining <= 0) {
      const probe = listSwarmMessageRows(db, swarmId, { afterSeq: cursor, upToSeq, limit: 1 });
      if (probe.length > 0) overflowed = true;
      break;
    }
    const limit = Math.min(PAGE_LIMIT, remaining);
    const batch = listSwarmMessageRows(db, swarmId, { afterSeq: cursor, upToSeq, limit });
    if (batch.length === 0) break;
    rows.push(...batch);
    cursor = batch[batch.length - 1]!.seq;
    if (batch.length < limit) break;
  }

  if (!overflowed) return { rows };

  const tailChunks: SwarmMessageView[][] = [];
  let collected = 0;
  let beforeSeq = upToSeq + 1;
  while (collected < cap && beforeSeq > afterSeq + 1) {
    const limit = Math.min(PAGE_LIMIT, cap - collected);
    const batch = listSwarmMessageRows(db, swarmId, {
      afterSeq,
      beforeSeq,
      tail: true,
      limit,
    });
    if (batch.length === 0) break;
    tailChunks.push(batch);
    collected += batch.length;
    beforeSeq = batch[0]!.seq;
    if (batch.length < limit) break;
  }
  const newest = tailChunks.reverse().flat();
  const firstSeq = newest[0]?.seq;
  const skippedHead =
    firstSeq !== undefined && firstSeq > afterSeq + 1
      ? { fromSeq: afterSeq + 1, toSeq: firstSeq - 1 }
      : undefined;
  return { rows: newest, ...(skippedHead ? { skippedHead } : {}) };
}

/** Check whether any un-steered message in `(afterSeq, upToSeq]` addresses `memberName`. */
export function hasUnreadMentionInRange(
  db: DatabaseSync,
  swarmId: string,
  memberName: string,
  afterSeq: number,
  upToSeq: number,
): boolean {
  if (upToSeq <= afterSeq) return false;
  const steered = memberName === 'coordinator'
    ? new Set<number>()
    : listSteeredSwarmSeqs(db, swarmId, memberName, afterSeq, upToSeq);
  let cursor = afterSeq;
  while (cursor < upToSeq) {
    const batch = listSwarmMessageRows(db, swarmId, { afterSeq: cursor, upToSeq, limit: PAGE_LIMIT });
    if (batch.length === 0) break;
    for (const msg of batch) {
      if (!steered.has(msg.seq) && isAddressedToMe(msg, memberName)) return true;
    }
    cursor = batch[batch.length - 1]!.seq;
    if (batch.length < PAGE_LIMIT) break;
  }
  return false;
}

function buildSummaryText(safeBody: string, maxChars: number): string {
  const lines = safeBody
    .split(/[\r\n\v\f\u0085\u2028\u2029]+/)
    .map((line) => line.trim())
    .filter(Boolean);
  const meaningful = lines.map((line) => stripLeadingMentions(line)).find(Boolean) ?? lines[0] ?? '';
  const collapsed = sanitizeSwarmInlineText(meaningful.replace(/\s+/g, ' '), maxChars * 2);
  return clipSummaryChars(collapsed, maxChars);
}

function formatOmittedNotice(range: DeliveryOmittedRange): string {
  const afterSeq = Math.max(0, range.fromSeq - 1);
  const mentionNote = range.mentionCount > 0 ? `，含 ${range.mentionCount} 条 @我` : '';
  if (range.fromSeq === range.toSeq) {
    return `（已省略 #${range.fromSeq}，共 1 条${mentionNote}；请用 swarm_read({ afterSeq: ${afterSeq} }) 查看。）`;
  }
  return `（已省略 #${range.fromSeq}–#${range.toSeq}，共 ${range.count} 条${mentionNote}；请用 swarm_read({ afterSeq: ${afterSeq} }) 查看。）`;
}

function formatSkippedHeadNotice(skippedHead: DeliverySkippedHead): string {
  const afterSeq = Math.max(0, skippedHead.fromSeq - 1);
  if (skippedHead.fromSeq === skippedHead.toSeq) {
    return `（已省略 #${skippedHead.fromSeq}（较早消息未全部加载）；请用 swarm_read({ afterSeq: ${afterSeq} }) 查看。）`;
  }
  return `（已省略 #${skippedHead.fromSeq}–#${skippedHead.toSeq}（较早消息未全部加载）；请用 swarm_read({ afterSeq: ${afterSeq} }) 查看。）`;
}

type RenderMode = 'full' | 'summary' | 'omitted';

interface PreparedItem {
  msg: DeliveryCandidateMessage;
  addressed: boolean;
  fullBlock: string;
  fullBytes: number;
  summaryLine: string;
  summaryBytes: number;
}

function measureDeliveryBodyBytes(
  items: readonly PreparedItem[],
  modes: readonly RenderMode[],
  skippedHead?: DeliverySkippedHead,
): number {
  let total = Buffer.byteLength(DELIVERY_LATEST_RULE_LINE, 'utf8');
  let parts = 1;
  if (skippedHead) {
    total += Buffer.byteLength(formatSkippedHeadNotice(skippedHead), 'utf8');
    parts += 1;
  }
  let i = 0;
  while (i < items.length) {
    const mode = modes[i]!;
    const item = items[i]!;
    if (mode === 'omitted') {
      const start = item.msg.seq;
      let end = start;
      let count = 0;
      let mentionCount = 0;
      while (i < items.length && modes[i] === 'omitted') {
        const cur = items[i]!;
        end = cur.msg.seq;
        count += 1;
        if (cur.addressed) mentionCount += 1;
        i += 1;
      }
      total += Buffer.byteLength(formatOmittedNotice({ fromSeq: start, toSeq: end, count, mentionCount }), 'utf8');
      parts += 1;
      continue;
    }
    total += mode === 'full' ? item.fullBytes : item.summaryBytes;
    parts += 1;
    i += 1;
  }
  return total + Math.max(0, parts - 1) * 2;
}

function assembleDeliveryBody(
  items: readonly PreparedItem[],
  modes: readonly RenderMode[],
  skippedHead?: DeliverySkippedHead,
): { body: string; omittedRanges: DeliveryOmittedRange[] } {
  const parts: string[] = [DELIVERY_LATEST_RULE_LINE];
  if (skippedHead) {
    parts.push(formatSkippedHeadNotice(skippedHead));
  }
  const omittedRanges: DeliveryOmittedRange[] = [];
  let i = 0;
  while (i < items.length) {
    const mode = modes[i]!;
    const item = items[i]!;
    if (mode === 'omitted') {
      const start = item.msg.seq;
      let end = start;
      let count = 0;
      let mentionCount = 0;
      while (i < items.length && modes[i] === 'omitted') {
        const cur = items[i]!;
        end = cur.msg.seq;
        count += 1;
        if (cur.addressed) mentionCount += 1;
        i += 1;
      }
      const range: DeliveryOmittedRange = { fromSeq: start, toSeq: end, count, mentionCount };
      omittedRanges.push(range);
      parts.push(formatOmittedNotice(range));
      continue;
    }
    if (mode === 'full') {
      parts.push(item.fullBlock);
    } else {
      parts.push(item.summaryLine);
    }
    i += 1;
  }
  return { body: parts.join('\n\n'), omittedRanges };
}

/**
 * Format unread board messages in ascending seq order using two-tier delivery:
 * - Addressed to `memberName` (`@me`, expanded `@all`, direct user/coordinator, `[主对话转达]`): full text.
 * - All other messages: single-line summary (`#seq author (kind) first-line`).
 * Over budget, keeps newest `@me` messages in full, downgrades older `@me` messages to 1-line summaries
 * pointing to `swarm_read`, and discloses exact omitted seq ranges if even summaries do not fit.
 */
export function formatBoardDelivery(
  swarmId: string,
  memberName: string,
  messages: readonly DeliveryCandidateMessage[],
  options: FormatBoardDeliveryOptions = {},
): FormattedBoardDelivery {
  const isCoordinator = memberName.trim().toLowerCase() === 'coordinator';
  const maxBytes = options.maxBytes ?? MAX_DELIVERY_BYTES;
  const summaryChars = isCoordinator ? SUMMARY_LINE_CHARS_COORDINATOR : SUMMARY_LINE_CHARS_MEMBER;
  const skippedHead = options.skippedHead;

  const items: PreparedItem[] = messages.map((msg) => {
    const addressed = isAddressedToMe(msg, memberName);
    const safeBody = neutralizeSwarmBoardBody(msg.body);
    const relayTag = isDmRelayMessage(msg) ? ` ${DM_RELAY_MARKER}` : '';
    const headerTag = formatVerdictHeaderTag(msg);
    const fullBlock = `[#${msg.seq} ${msg.author} (${headerTag})]${relayTag}\n${safeBody}`;
    const oneLine = buildSummaryText(safeBody, summaryChars);
    const baseSummary = `#${msg.seq} ${msg.author} (${headerTag})${relayTag}${oneLine ? ` ${oneLine}` : ''}`;
    const summaryLine = addressed ? `${baseSummary}${DOWNGRADED_MENTION_SUFFIX}` : baseSummary;
    return {
      msg,
      addressed,
      fullBlock,
      fullBytes: Buffer.byteLength(fullBlock, 'utf8'),
      summaryLine,
      summaryBytes: Buffer.byteLength(summaryLine, 'utf8'),
    };
  });

  const modes: RenderMode[] = items.map(() => 'omitted');
  // Pass 1: prioritize newest @me messages in full text using exact UTF-8 byte length including
  // every scattered omitted-range notice (always keep at least the single newest @me).
  let fullCount = 0;
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i]!;
    if (!item.addressed) continue;
    modes[i] = 'full';
    if (fullCount === 0 || measureDeliveryBodyBytes(items, modes, skippedHead) <= maxBytes) {
      fullCount += 1;
    } else {
      modes[i] = 'omitted';
      break;
    }
  }

  // Pass 2a: downgrade older @me messages to 1-line summaries (newest first) before non-@me summaries.
  let summaryOverflowed = false;
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i]!;
    if (!item.addressed || modes[i] !== 'omitted') continue;
    modes[i] = 'summary';
    if (measureDeliveryBodyBytes(items, modes, skippedHead) > maxBytes) {
      modes[i] = 'omitted';
      summaryOverflowed = true;
      break;
    }
  }

  // Pass 2b: fill remaining budget with 1-line summaries of non-@me messages (newest first).
  if (!summaryOverflowed) {
    for (let i = items.length - 1; i >= 0; i -= 1) {
      const item = items[i]!;
      if (item.addressed || modes[i] !== 'omitted') continue;
      modes[i] = 'summary';
      if (measureDeliveryBodyBytes(items, modes, skippedHead) > maxBytes) {
        modes[i] = 'omitted';
        break;
      }
    }
  }

  const { body, omittedRanges } = assembleDeliveryBody(items, modes, skippedHead);
  const fullSeqs: number[] = [];
  const summarySeqs: number[] = [];
  const authorSet = new Set<string>();
  for (let i = 0; i < items.length; i += 1) {
    const mode = modes[i]!;
    if (mode === 'full') fullSeqs.push(items[i]!.msg.seq);
    else if (mode === 'summary') summarySeqs.push(items[i]!.msg.seq);
    if (mode !== 'omitted') authorSet.add(items[i]!.msg.author);
  }
  const content = renderPrompt('events/swarm-board', {
    swarm: { id: swarmId, member: memberName, body },
  });

  // Preview prioritizes the newest @me directive so wake summaries reflect the latest actionable message.
  let previewMsg: DeliveryCandidateMessage | undefined;
  for (let i = items.length - 1; i >= 0; i -= 1) {
    if (items[i]!.addressed) {
      previewMsg = items[i]!.msg;
      break;
    }
  }
  previewMsg ??= items[items.length - 1]?.msg;
  const previewRaw = previewMsg?.body.replace(/\s+/g, ' ').trim() ?? '';
  const preview = previewRaw.length > 120 ? `${previewRaw.slice(0, 120)}…` : previewRaw;
  const deliveredToSeq = messages.length > 0 ? messages[messages.length - 1]!.seq : 0;

  return {
    content,
    deliveredToSeq,
    authors: [...authorSet],
    preview,
    fullSeqs,
    summarySeqs,
    omittedRanges,
  };
}
