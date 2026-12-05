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
  /** The scan reached the user input that started this round, so paging can stop. */
  stopped?: boolean;
}

/** The minimum an entry record has to expose for the round scan; `EntryRecord` satisfies it. */
export interface RoundScanEntry {
  kind: string;
  model?: ReadonlyArray<{ role?: string }> | undefined;
  data?: unknown;
}

/**
 * How much this round has already delivered.
 *
 * A round is "everything after the user input that started it", so the scan walks newest → oldest and stops at the
 * first entry that carries a model-facing **user** message (assistant output and tool results carry model messages
 * too, and must not stop the scan). Only `app.bot-file` entries count, and only their own attachment sizes.
 */
export function roundUsage(entries: ReadonlyArray<RoundScanEntry>): RoundUsage {
  const usage: RoundUsage = { count: 0, bytes: 0, stopped: false };
  for (const entry of entries) {
    if (entry.kind === 'app.bot-file') {
      usage.count += 1;
      usage.bytes += attachmentBytes(entry.data);
      continue;
    }
    if (entry.model?.[0]?.role === 'user') {
      usage.stopped = true;
      break;
    }
  }
  return usage;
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
