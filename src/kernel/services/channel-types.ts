import type { JsonValue } from '@earendil-works/chord/json';
import type { Conversation, EntryRecord, SubmissionRecord } from '@earendil-works/pi-durable';
import { EXTENSION_ID_RE } from '../../domain/plugin-scope.js';
import type { DomainStore } from '../../domain/store.js';
import type { BotConfig } from '../../domain/types.js';
import type { UserContent } from '../../media/inbound-attachments.js';
import type { KernelPendingApprovalLike } from './channel-outcome.js';

export const KERNEL_CHANNEL_ENTRY_KIND = 'app.kernel-channel-message' as const;

export const MAX_DEDUP_KEYS = 5_000;
export const MAX_PENDING_INGESTS = 1_000;
export const MAX_SUMMARY_CHARS = 180;
export const MAX_CHANNEL_ID_CHARS = 80;

export const BUILTIN_WAKE_SOURCE_KINDS = new Set(['followup', 'secret_answer', 'bg_job']);
export const PROTECTED_ENTRY_KINDS = new Set(['app.chat', KERNEL_CHANNEL_ENTRY_KIND]);

export interface KernelChannelMessageEntryData {
  pluginId: string;
  channelId: string;
  senderName: string;
  senderId?: string;
  externalMessageId?: string;
  summary: string;
  at: number;
  attachments?: unknown;
}

export interface KernelChannelIngestInput {
  pluginId: string;
  channelId: string;
  botId: string;
  text: string;
  senderName?: string;
  senderId?: string;
  externalMessageId?: string;
  summary?: string;
  at?: number;
  entryKind?: string;
  entryData?: Record<string, unknown>;
  attachments?: unknown;
  immutable?: boolean;
}

export interface KernelChannelIngestResult {
  ok: boolean;
  deduplicated?: boolean;
  route?: 'native' | 'acp';
  conversationId?: string;
  requestId?: string;
  error?: string;
  code?:
    | 'invalid_plugin_id'
    | 'invalid_channel_id'
    | 'invalid_entry_kind'
    | 'empty_text'
    | 'runtime_unbound'
    | 'plugin_disabled'
    | 'bot_not_found'
    | 'acp_not_accepted';
}

export interface KernelChannelDelivery {
  botId: string;
  conversationId: string;
  text: string;
  channelId?: string;
  externalMessageId?: string;
  replyToMessageId?: string;
  metadata?: Record<string, unknown>;
  at?: number;
}

export interface KernelChannelAdapter {
  channelId: string;
  onDeliver?: (reply: KernelChannelDelivery) => Promise<void> | void;
}

export interface KernelChannelAdapterInfo {
  pluginId: string;
  channelId: string;
  hasOnDeliver: boolean;
}

export interface KernelChannelDeliveryResult {
  delivered: number;
  errors: Array<{ pluginId: string; error: string }>;
}

export interface KernelWakeSourceHandler {
  isActionable(sourceId: string): boolean;
  onComplete?(sourceId: string, at: number): boolean | void;
  onSettle(sourceId: string, disposition: 'cancel' | 'fail', at: number): boolean | void;
  onSwitchToNative?(sourceId: string): void;
  defaultDiscardDisposition?: 'cancel' | 'fail';
  immutable?: boolean;
}

export interface KernelReceiptHandler {
  matchRequestId(requestId: string): boolean;
  markWithdrawn(requestId: string): void;
  clearWithdrawn(requestId: string): void;
  recoverWithdrawn(requestId: string): Promise<'handled' | 'not_receipt'>;
}

export interface KernelEntryKindProjection {
  text?: string;
  pluginData?: Record<string, unknown>;
  attachments?: unknown;
  standalone?: boolean;
}

export interface KernelEntryKindSpec {
  immutable?: boolean;
  standalone?: boolean;
  project?: (record: EntryRecord) => KernelEntryKindProjection | undefined;
}

export interface KernelPersistedAcpWakeInput {
  conversation: Conversation;
  conversationId: string;
  bot: BotConfig;
  sourceKind: string;
  sourceId: string;
  modelPrompt: string;
  displayText: string;
  deferredEntry: { kind: string; requestId: string; data: JsonValue };
  sessionKind?: 'dm' | 'assignment' | 'subagent' | 'routine' | 'swarm' | 'swarm_coordinator';
}

export interface KernelSubmitNativeInput {
  conversation: Conversation;
  conversationId: string;
  requestId: string;
  content: UserContent;
  whenBusy?: 'steer' | 'followUp';
  entry: { kind: string; data: JsonValue };
}

export interface KernelChannelNativeSendInput {
  conversation: Conversation;
  conversationId: string;
  bot: BotConfig;
  content: string;
  requestId: string;
  whenBusy: 'followUp';
  entry: { kind: string; data: Record<string, unknown> };
}

export interface KernelChannelAcpSendInput {
  conversation: Conversation;
  conversationId: string;
  bot: BotConfig;
  modelPrompt: string;
  displayText: string;
  requestId: string;
  deferredEntry: { kind: string; requestId: string; data: Record<string, unknown> };
}

export interface KernelChannelRuntimeDeps {
  store: Pick<DomainStore, 'getBot'>;
  ensureDmThread: (botId: string) => Promise<Conversation>;
  sendNative: (input: KernelChannelNativeSendInput) => Promise<unknown>;
  sendAcp?: (input: KernelChannelAcpSendInput) => Promise<unknown>;
  enqueuePersistedAcpWake?: (input: KernelPersistedAcpWakeInput) => Promise<unknown>;
  hasPersistedAcpWake?: (sourceKind: string, sourceId: string) => boolean;
  submitNativeInput?: (input: KernelSubmitNativeInput) => Promise<unknown>;
  inspectSubmission?: (
    conversationId: string,
    requestId: string,
  ) => Promise<{ conversation: Conversation; rec: SubmissionRecord | undefined } | undefined>;
  abortSubmission?: (submissionId: SubmissionRecord['id']) => Promise<string>;
  listPendingApprovals?: (conversationId: string) => readonly KernelPendingApprovalLike[];
  extractAssistantText?: (record: EntryRecord) => string;
  isEnabledForBot: (pluginId: string, botId: string) => boolean;
  now?: () => number;
}

export interface StoredAdapter {
  pluginId: string;
  channelId: string;
  onDeliver?: (reply: KernelChannelDelivery) => Promise<void> | void;
}
export interface StoredWakeSource { pluginId: string; sourceKind: string; handler: KernelWakeSourceHandler }
export interface StoredReceiptHandler { pluginId: string; handler: KernelReceiptHandler }
export interface StoredEntryKind { pluginId: string; kind: string; spec: KernelEntryKindSpec }

export interface PendingIngestRecord {
  pluginId: string;
  channelId: string;
  botId: string;
  conversationId: string;
  requestId: string;
  route: 'native' | 'acp';
  externalMessageId?: string;
}

export const DEFAULT_CHANNEL_ENTRY_SPEC: KernelEntryKindSpec = { immutable: true, standalone: true };

export function sanitizeInline(raw: string | undefined, maxChars: number): string {
  const cleaned = (raw ?? '').replace(/[\r\n\v\f\0\u0085\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  const chars = Array.from(cleaned);
  return (chars.length > maxChars ? chars.slice(0, maxChars).join('') : cleaned).trim();
}

export function assertPluginId(pluginId: string, context: string): void {
  if (!EXTENSION_ID_RE.test(pluginId)) {
    throw new Error(`Invalid kernel plugin id for ${context}: '${pluginId}'`);
  }
}
