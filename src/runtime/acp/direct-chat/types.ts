import type { JsonValue } from '@earendil-works/chord/json';
import type {
  Conversation,
  Harness,
} from '@earendil-works/pi-durable';
import type {
  LiveStateView,
  MessageReply,
  ThreadAttachment,
} from '../../../contracts/thread.js';
import type { DomainStore } from '../../../domain/store.js';
import type { BotConfig } from '../../../domain/types.js';
import type { MemoryStore } from '../../../memory/store.js';
import type { AcpBridgeSessionKind } from '../../acp-platform-bridge.js';
import type { RoutineCompletion } from '../../routine-outcome.js';
import type { AcpClientManager, AcpTokenUsageSource, AcpTurnTokenUsage } from '../../acp-manager.js';

export type { AcpTokenUsageSource };

export interface AcpTurnUsageReport {
  botId: string;
  conversationId: string;
  agentId: string;
  /** External ACP session id (`result.sessionId`), used as baseline key for `prompt_response` cumulative usage. */
  sessionId?: string;
  model?: string;
  tokenUsage?: AcpTurnTokenUsage;
  /** Source of `tokenUsage`: `prompt_response` (session-cumulative) vs `usage_update` (per-turn aggregated). */
  tokenUsageSource?: AcpTokenUsageSource;
  stopReason?: string;
}
import type { PluginServices } from '../../services.js';
import type { TrackedDirectTool } from '../stream-projector.js';

export interface AcpSavedAttachment {
  name: string;
  kind: 'image' | 'text' | 'file';
  path: string;
  storedName: string;
  url: string;
  inlineImage?: { data: string; mimeType: string };
}

export interface AcpDeferredEntry {
  kind: string;
  data: JsonValue;
  requestId?: string;
}

export interface PendingDirectMessage {
  id: string;
  clientSubmissionId?: string;
  modelPrompt: string;
  /** ACP v1 does not support mid-turn steer, so queued items are always followUp until executed. */
  mode: 'followUp';
  displayText: string;
  origin: 'user' | 'bot' | 'system';
  fromBotId?: string;
  deferredEntry?: AcpDeferredEntry;
  reply?: MessageReply;
  savedAttachments?: AcpSavedAttachment[];
  attachments?: ThreadAttachment[];
  images?: Array<{ data: string; mimeType: string }>;
  maxWallClockSec?: number;
}

export interface ActiveDirectConversation {
  botId: string;
  conversation: Conversation;
  sessionKind: AcpBridgeSessionKind;
  taskId?: string;
  queue: PendingDirectMessage[];
  currentAbort?: AbortController;
  cancelRequested: boolean;
  partial: string;
  partialThinking: string;
  toolOrder: string[];
  toolsById: Map<string, TrackedDirectTool>;
  contextTokens?: number;
  contextWindow?: number;
  routineCompletion?: RoutineCompletion;
  lastTurnResult?: { ok: boolean; text: string; error?: string; cancelled?: boolean };
  flushTimer?: ReturnType<typeof setTimeout>;
  loopPromise?: Promise<void>;
  turnSettledResolvers: Array<() => void>;
}

export interface AcpDirectChatRunnerDeps {
  harness: () => Harness;
  store: DomainStore;
  memory?: MemoryStore;
  services?: () => PluginServices | undefined;
  manager?: AcpClientManager;
  customAcpPath?: string;
  onLiveUpdate: (conversationId: string, botId: string, live: LiveStateView) => void;
  onConversationContextTokens?: (conversationId: string, contextTokens: number) => void;
  onAcpTurnUsage?: (report: AcpTurnUsageReport) => void;
}

export interface AcpDirectSendInput {
  conversation: Conversation;
  clientSubmissionId?: string;
  conversationId: string;
  bot: BotConfig;
  displayEntry: JsonValue;
  modelPrompt: string;
  displayText: string;
  reply?: MessageReply;
  savedAttachments?: AcpSavedAttachment[];
  attachments?: ThreadAttachment[];
  images?: Array<{ data: string; mimeType: string }>;
  mode?: 'steer' | 'followUp' | 'interrupt';
}

export interface AcpSystemInput {
  conversation: Conversation;
  conversationId: string;
  bot: BotConfig;
  modelPrompt: string;
  displayText: string;
  mode: 'steer' | 'followUp' | 'interrupt';
  origin: 'user' | 'bot' | 'system';
  fromBotId?: string;
  sessionKind?: AcpBridgeSessionKind;
  deferredEntry?: AcpDeferredEntry;
}

export interface AcpWorkerTurnInput {
  conversation: Conversation;
  conversationId: string;
  bot: BotConfig;
  modelPrompt: string;
  displayText: string;
  sessionKind: AcpBridgeSessionKind;
  taskId: string;
  fromBotId?: string;
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface AcpWorkerTurnOutcome {
  status: 'completed' | 'failed' | 'timeout' | 'cancelled';
  text: string;
  error?: string;
  routineCompletion?: RoutineCompletion;
}
