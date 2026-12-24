import {
  MAX_ROUND_FILES,
  OutboundFileError,
  formatBytes,
  roundMaxBytesFor,
} from '../outbound-specs.js';

/** Files already delivered in the round that is still running, plus their total size. */
export interface RoundUsage {
  count: number;
  bytes: number;
  /** The scan reached the input that started this round, so paging can stop. */
  stopped?: boolean;
}

/** The minimum an entry record has to expose for the round scan; `EntryRecord` satisfies it. */
export interface RoundScanEntry {
  kind: string;
  model?: ReadonlyArray<{ role?: string }> | undefined;
  data?: unknown;
}

/**
 * Entry kinds that start a new round when the entry carries **no `model`** — an ACP direct-chat conversation.
 *
 * A native conversation attaches the model-facing prompt to the entry that starts a round as `model[0]` (a user
 * message), so the role alone finds the boundary. An ACP direct chat keeps the model conversation inside the
 * external agent and writes display-only entries with no `model` at all, so there the same "new input" is
 * recognised by its kind: the input kinds that carry a model user message in native conversations, plus the
 * ones only ACP writes (`app.chat` with `author: 'system'` for a routine run).
 *
 * Only kinds that are **always** an input belong here. Several input kinds are also used for display-only
 * writes (`app.note` warnings, `app.scheduled-report` report cards, `app.task-card` cards), and those writes
 * carry no `model` either — matching them by kind would cut the scan in the middle of a round and reset the
 * quota. Wake inputs (`data.wake === true`) are matched by that marker instead, and the sender-side copy of an
 * `app.bot-message` is filtered out by {@link RoundUsageOptions.botId}.
 *
 * Output written by the bot inside its own round — `app.acp-reply`, `app.acp-tool`, `app.work-progress`,
 * `app.bot-file`, `app.bot-file-removed`, … — is deliberately absent: it must never cut the scan.
 */
const ROUND_INPUT_KINDS: ReadonlySet<string> = new Set([
  'app.chat',
  'app.bot-message',
  'app.work-answer',
  'app.swarm-wake',
  'app.swarm-kickoff',
  'app.bg-job-done',
  'app.followup-wake',
  'app.secret-answer',
  'app.webhook-event',
  'app.approval-resume',
  'app.ext-action-reply',
  // Native compactions carry a model user message and stop the scan there; keep that for the no-model shape.
  'pi.compaction',
]);

export interface RoundUsageOptions {
  /** The bot that owns the scanned conversation: used to skip that bot's own display-only message copies. */
  botId?: string;
}

/**
 * How much this round has already delivered.
 *
 * A round is "everything after the input that started it", so the scan walks newest → oldest and stops at the
 * first round boundary: an entry carrying a model-facing **user** message (assistant output and tool results
 * carry model messages too, and must not stop the scan), or — when the entry has no `model` at all, as in
 * ACP direct chats — a wake input or an input kind from {@link ROUND_INPUT_KINDS}. Only `app.bot-file` entries
 * count, and only their own attachment sizes.
 */
export function roundUsage(entries: ReadonlyArray<RoundScanEntry>, options: RoundUsageOptions = {}): RoundUsage {
  const usage: RoundUsage = { count: 0, bytes: 0, stopped: false };
  for (const entry of entries) {
    if (entry.kind === 'app.bot-file') {
      usage.count += 1;
      usage.bytes += attachmentBytes(entry.data);
      continue;
    }
    if (startsRound(entry, options.botId)) {
      usage.stopped = true;
      break;
    }
  }
  return usage;
}

/**
 * The entry that started the round. Native: `model[0].role === 'user'` (as before) — an existing model message
 * of any other role (assistant output, tool result) never stops the scan. ACP (no `model` at all): wake inputs
 * first (`data.wake === true`), then the sender's own display-only `app.bot-message` copy is skipped, and the
 * kind decides for the rest, see {@link ROUND_INPUT_KINDS}.
 */
function startsRound(entry: RoundScanEntry, botId?: string): boolean {
  if (entry.model !== undefined && entry.model.length > 0) return entry.model[0]?.role === 'user';
  const data =
    entry.data !== null && typeof entry.data === 'object' && !Array.isArray(entry.data)
      ? (entry.data as { wake?: unknown; direction?: unknown; from?: unknown; to?: unknown })
      : undefined;
  if (data?.wake === true) return true;
  // Every bot message also gets a display-only copy in the sender's own dm (`direction: 'request'`, from = this
  // bot, to = the peer; see collab-service). It is never an input: `send_message` mid-round must not reset the
  // sender's own quota. Incoming messages have another sender, and a receipt has `direction: 'reply'`.
  if (
    entry.kind === 'app.bot-message' &&
    botId !== undefined &&
    data?.direction === 'request' &&
    data.from === botId &&
    data.to !== botId
  ) {
    return false;
  }
  return ROUND_INPUT_KINDS.has(entry.kind);
}

function attachmentBytes(data: unknown): number {
  const attachments = (data as { attachments?: unknown } | undefined)?.attachments;
  if (!Array.isArray(attachments)) return 0;
  let total = 0;
  for (const attachment of attachments) {
    const bytes = (attachment as { bytes?: unknown } | undefined)?.bytes;
    if (typeof bytes === 'number' && Number.isFinite(bytes) && bytes > 0) total += bytes;
  }
  return total;
}

/** Round quota: 8 files and bounded total bytes. Refused **before** anything is copied, so a refused call leaves no entry. */
export function assertRoundQuota(
  usage: RoundUsage,
  bytes: number,
  maxRoundBytes: number = roundMaxBytesFor(),
): void {
  if (usage.count >= MAX_ROUND_FILES) {
    throw new OutboundFileError(
      'round_limit',
      `同一轮最多投递 ${MAX_ROUND_FILES} 个文件，这一轮已经投递了 ${usage.count} 个。`,
    );
  }
  if (usage.bytes + bytes > maxRoundBytes) {
    throw new OutboundFileError(
      'round_bytes',
      `同一轮合计最多 ${formatBytes(maxRoundBytes)}，这一轮已投递 ${formatBytes(usage.bytes)}，再加上这个文件会超限。`,
    );
  }
}
