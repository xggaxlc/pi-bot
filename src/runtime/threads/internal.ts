/** 类方法搬出之后的内部视图，不从入口导出。 */

import type { Context } from '@earendil-works/chord/context';
import type {
  AgentChange,
  Conversation,
  ConversationId,
  Extension,
  Tx,
} from '@earendil-works/pi-durable';
import type { Harness } from '@earendil-works/pi-durable';
import type { DatabaseSync } from 'node:sqlite';
import type { DomainStore } from '../../domain/store.js';
import type { PluginMeta } from '../../domain/plugins.js';
import type { MemoryStore } from '../../memory/store.js';
import type { BotConfig, ModelRef, ThinkingLevel, ThreadKind } from '../../domain/types.js';
import { FallbackMarks } from '../model-fallback.js';
import { type PromptFacts, type ThreadInstructionContext } from '../thread-instructions.js';
import type { ThreadInit, ThreadSummary } from './types.js';

/**
 * ThreadService 搬出类体之后的内部视图。实现函数仍以实例为 `this` 运行。
 * 不从入口再导出。
 */
export interface ThreadServiceInternal {
  readonly harness: Harness;
  readonly store: DomainStore;
  readonly memory: MemoryStore;
  readonly extensions: Map<string, Extension>;
  readonly known: PluginMeta[];
  readonly defaultModel: () => ModelRef | undefined;
  readonly supportedThinkingLevels: (ref: ModelRef | string | undefined) => ThinkingLevel[];
  readonly clampThinkingLevel: (ref: ModelRef | string | undefined, level: ThinkingLevel) => ThinkingLevel;
  readonly resolveModel: (ref: string) => ModelRef | undefined;
  readonly referencedTaskConversations: () => Set<string>;
  readonly db: DatabaseSync;
  readonly userExtensions?: {
      runtimeExtensionsForBot(botId: string): Extension[];
      runtimeExtensionsForThread?(bot: BotConfig, thread: { kind: ThreadKind; taskId?: string }): Extension[];
      renderFrozenPromptForBot(botId: string): string;
    };
  readonly botIds: Map<string, string>;
  readonly fallbackMarks: FallbackMarks;
  readonly warnedFallback: Set<string>;
  readonly dmInflight: Map<string, Promise<Conversation>>;
  readonly background: Context;
  fallbackActive(botId: string): boolean;
  fallbackRef(bot: BotConfig): ModelRef | undefined;
  lastModelError(conversationId: string): Promise<string | undefined>;
  hasSuccessfulAssistant(conversationId: string): Promise<boolean>;
  modelChoiceFor(
    bot: BotConfig,
    conversationId: string,
    storedModel: ModelRef | undefined,
  ): Promise<{ model: ModelRef | undefined; useFallback: boolean; switched: boolean }>;
  extensionsFor(bot: BotConfig): Extension[];
  extensionsForThread(bot: BotConfig, thread: { kind: ThreadKind; taskId?: string }): Extension[];
  liveFacts(bot: BotConfig): PromptFacts;
  agentChangeFor(
    bot: BotConfig,
    thread: ThreadInstructionContext,
    /** Omitted at a freeze point, where the volatile facts are read live (see `liveFacts`). */
    facts?: PromptFacts,
    /** 真正要用的模型；缺省是 Bot 自己的主模型。备用模型（G-8）或分身指定模型会传进来。 */
    model?: ModelRef,
    /** 可选的会话级思考等级覆写（分身指定 thinkingLevel 时传进来）。 */
    thinkingLevel?: ThinkingLevel,
    /** 可选的会话级工作目录覆写（如 Swarm worktree）。 */
    cwdOverride?: string,
  ): AgentChange;
  instructionsFor(
    bot: BotConfig,
    thread: ThreadInstructionContext,
    extensions?: readonly Extension[],
    /** The cwd already resolved for this same change; recomputed only when a caller has none. */
    cwd?: string,
    /** The frozen prompt facts; read live only when a caller has none (a freeze point). */
    facts?: PromptFacts,
  ): string;
  applyThread(tx: Tx, conversationId: ConversationId, init: ThreadInit): Promise<ThreadSummary>;
  recordThread(row: ThreadSummary): void;
  forgetThreads(conversationKeys: readonly string[], at: number): Promise<{ entries: number; rows: number }>;
  reconcileThreadIndex(): Promise<{ entries: number; changed: number }>;
  ensureAgentChange(conversationId: string): Promise<boolean>;
  ensureDmThread(botId: string): Promise<Conversation>;
  openDmThread(botId: string): Promise<Conversation>;
  archiveDuplicateDmThreads(): Promise<{ archived: number }>;
  threads(): Promise<ThreadSummary[]>;
  thread(conversationId: string): Promise<ThreadSummary | undefined>;
  dmThread(botId: string): Promise<ThreadSummary | undefined>;
  botIdOf(conversationId: string): string | undefined;
  backfillThreadDocs(): Promise<{ written: number }>;
  markArchived(conversationId: string, archived: boolean): Promise<void>;
  hideLegacyTaskThreads(): Promise<{ hidden: number }>;
  refreshMemory(conversationId: string): Promise<void>;
  clearLoadedDeferredTools(conversationId: string, names: readonly string[]): Promise<void>;
  freezeSkillIndex(tx: Tx, conversationId: ConversationId, botId: string): Promise<void>;
  setThreadAgentOverrides(
    conversationId: string,
    overrides: { model?: ModelRef; modelName?: string; thinkingLevel?: ThinkingLevel; clearThinkingLevel?: boolean },
  ): Promise<{ model?: ModelRef; thinkingLevel?: ThinkingLevel }>;
}
