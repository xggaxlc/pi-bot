import type { DatabaseSync } from 'node:sqlite';
import type { KernelMediaService, KernelUploadsService } from 'pi-bot/kernel';
import type { FeishuBindingRecord, FeishuMessageRecord } from './db.js';
import type { FeishuLimits } from './limits.js';
import type { FeishuTransport } from './transport.js';
import type { FeishuBotLookup, FeishuLogger } from './types.js';

export type FeishuUploadsPort = Pick<
  KernelUploadsService,
  | 'storeInboundAttachments'
  | 'buildNativeContent'
  | 'trashBotUploads'
  | 'uploadPath'
  | 'uploadUrl'
  | 'listBotUploads'
  | 'detectImageMime'
  | 'readOutboundFile'
>;

export type FeishuMediaPort = Pick<KernelMediaService, 'metadata'>;

/**
 * What the service hands to the parts that plug into it (`access.ts`, `media-in.ts`, `quote.ts`, `outbox.ts`).
 * Everything is read when asked for: after an `await`, ask `bindingFor` again before writing.
 */
export interface FeishuHookContext {
  readonly db: DatabaseSync;
  readonly store: FeishuBotLookup;
  readonly uploads: FeishuUploadsPort;
  readonly media: FeishuMediaPort;
  readonly log: FeishuLogger;
  /** Read at the time of use: tests change them. */
  readonly limits: FeishuLimits;
  now(): number;
  /** `undefined` while no adapter is attached yet, e.g. right after a start. */
  transport(): FeishuTransport | undefined;
  stopping(): boolean;
  /** The binding this row may still run and be answered under; `undefined` once it was rebound, suspended or unbound. */
  bindingFor(row: FeishuMessageRecord): FeishuBindingRecord | undefined;
}
