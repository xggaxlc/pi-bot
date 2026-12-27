/** 类方法搬出之后的共享状态，不从入口导出。 */

import type { Context } from '@earendil-works/chord/context';
import type {
  Conversation,
  Extension,
} from '@earendil-works/pi-durable';
import type { Harness } from '@earendil-works/pi-durable';
import type { DatabaseSync } from 'node:sqlite';
import type { DomainStore } from '../../domain/store.js';
import type { PluginMeta } from '../../domain/plugins.js';
import type { MemoryStore } from '../../memory/store.js';
import type { BotConfig, ModelRef, ThinkingLevel, ThreadKind } from '../../domain/types.js';
import { FallbackMarks } from '../model-fallback.js';
import { type PromptFacts } from '../thread-instructions.js';

/**
 * The data the sibling-module functions run against: the deps and maps the
 * `ThreadService` instance holds, passed explicitly as the first argument instead of
 * being smuggled in as `this`. Not part of the public entry (`index.ts` does not re-export this).
 *
 * `liveFacts` 与 `ensureAgentChange` 的方法体留在 `ThreadService` 类里（源码闸门直接读
 * `service.ts` 核对易变来源），这里放的是调用时才查 `this` 的 thunk —— 实例上的
 * monkey-patch 仍然生效。
 */
export interface ThreadServiceState {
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
  /** `ThreadService.liveFacts` 的 thunk：调用时动态取实例上的方法（实例 monkey-patch 仍生效）。 */
  liveFacts(bot: BotConfig): PromptFacts;
  /** `ThreadService.ensureAgentChange` 的 thunk（同上）。 */
  ensureAgentChange(conversationId: string): Promise<boolean>;
}
