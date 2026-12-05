/**
 * Bot → conversation file delivery (`send_file`), the opposite direction of `inbound-attachments.ts`.
 *
 * What makes this direction different, and the reason it is a module of its own rather than a flag on
 * `storeAttachments`:
 *
 * - **Nothing goes into the model context.** The entry we write is display-only (`isDisplayOnly` in pi-durable:
 *   no `model`, no `head`), so the bytes never become base64 messages and the conversation is not re-run for it.
 *   `storeAttachments` / `modelContent` exist for the *inbound* direction (user upload → model) and are never
 *   called here.
 * - **The caller is untrusted.** The path comes from the model, so it is resolved against the bot's single root,
 *   containment is decided by `realpath` (`isInside`), symlinks are refused, and the bytes are read from an
 *   `O_NOFOLLOW` fd — never re-opened by path (no check-then-copy window).
 * - **The stored name must not be guessable.** `GET /api/bots/:id/uploads/:name` has no per-file authorization
 *   (the optional access-password gate of D236 guards the whole `/api/*` surface, not individual files), so a
 *   stored name derived from the original one would turn "can read the workspace" into "guess a URL and download
 *   it". Every delivered file therefore lands under a random 128-bit prefix, and the original name is only kept
 *   for display.
 */

export * from '../outbound-specs.js';

export type { OutboundSourceBytes, RemoteOutboundSourceInput, ResolvedSource } from './resolve.js';
export { readRemoteOutboundSource, resolveOutboundSource } from './resolve.js';

export type { RoundScanEntry, RoundUsage } from './quota.js';
export { assertRoundQuota, roundUsage } from './quota.js';

export type {
  OutboundDelivery,
  PrepareOutboundBytesInput,
  PrepareOutboundFileInput,
  PrepareRemoteOutboundFileInput,
} from './prepare.js';
export {
  prepareOutboundBytes,
  prepareOutboundBytesAsync,
  prepareOutboundFile,
  prepareOutboundFileAsync,
  prepareRemoteOutboundFileAsync,
  randomStoredName,
  removeQuietly,
} from './prepare.js';

export type { BotFileData, BotFileEntryInput, BotFileRemovedData } from './entry.js';
export {
  BOT_FILE_REMOVED_KIND,
  auditDetail,
  botFileRemovedSubmission,
  botFileSubmission,
  describeDelivery,
  parseBotFileRemoved,
} from './entry.js';
