/** 线程：谁拥有哪段会话。liveFacts 与 ensureAgentChange 留在类里，供源码闸门核对易变来源只从这一处读。 */

import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { AgentDoc, configure } from '@earendil-works/pi-durable';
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
import { AppSkills, AppThread } from '../../domain/docs.js';
import { conversationIdOf } from '../../domain/conversation-id.js';
import { loadAcpConfig } from '../../domain/acp-config.js';
import { loadEnvironments } from '../../domain/environments.js';
import { loadMcpConfig } from '../../domain/mcp-config.js';
import { renderPrompt } from '../../prompts/render.js';
import { FallbackMarks, fallbackNoteText } from '../model-fallback.js';
import {
  renderAcpAgentsPrompt,
  renderMcpServersPrompt,
  renderRemoteEnvironmentsPrompt,
  type PromptFacts,
  type ThreadInstructionContext,
} from '../thread-instructions.js';
import { log } from './shared.js';
import { toThreadModelRef, sameModel } from './types.js';
import type { ThreadInit, ThreadSummary } from './types.js';
import type { ThreadServiceState } from './internal.js';

import {
  fallbackActive as fallbackActiveImpl,
  fallbackRef as fallbackRefImpl,
  lastModelError as lastModelErrorImpl,
  hasSuccessfulAssistant as hasSuccessfulAssistantImpl,
  modelChoiceFor as modelChoiceForImpl,
} from './fallback.js';
import {
  extensionsFor as extensionsForImpl,
  extensionsForThread as extensionsForThreadImpl,
} from './extensions.js';
import {
  agentChangeFor as agentChangeForImpl,
  instructionsFor as instructionsForImpl,
} from './prompt.js';
import {
  applyThread as applyThreadImpl,
  ensureDmThread as ensureDmThreadImpl,
  openDmThread as openDmThreadImpl,
  archiveDuplicateDmThreads as archiveDuplicateDmThreadsImpl,
} from './create.js';
import {
  recordThread as recordThreadImpl,
  forgetThreads as forgetThreadsImpl,
  reconcileThreadIndex as reconcileThreadIndexImpl,
  threads as threadsImpl,
  thread as threadImpl,
  dmThread as dmThreadImpl,
  botIdOf as botIdOfImpl,
  backfillThreadDocs as backfillThreadDocsImpl,
  markArchived as markArchivedImpl,
  hideLegacyTaskThreads as hideLegacyTaskThreadsImpl,
} from './records.js';
import {
  refreshMemory as refreshMemoryImpl,
  freezeSkillIndex as freezeSkillIndexImpl,
} from './freeze.js';
import { clearLoadedDeferredTools as clearLoadedDeferredToolsImpl } from './deferred-tools.js';
import { setThreadAgentOverrides as setThreadAgentOverridesImpl } from './overrides.js';

/**
 * Conversations are the unit of work; a thread is a conversation plus the identity of the bot that
 * owns it. This service creates them, resolves their plugin set and working directory, and keeps
 * the `app.thread` document in sync so prompt sections and tools know who is speaking.
 */
export class ThreadService {
  private readonly state: ThreadServiceState;

  constructor(
    private readonly harness: Harness,
    private readonly store: DomainStore,
    private readonly memory: MemoryStore,
    private readonly extensions: Map<string, Extension>,
    private readonly known: PluginMeta[],
    /** Fallback when a bot has no model of its own (`bot.yaml` may omit it). */
    private readonly defaultModel: () => ModelRef | undefined,
    /** Thinking levels the ref's model accepts (all levels when it cannot be resolved). */
    private readonly supportedThinkingLevels: (ref: ModelRef | string | undefined) => ThinkingLevel[],
    /** Snap a level onto what the ref's model supports; unchanged when it cannot be resolved. */
    private readonly clampThinkingLevel: (ref: ModelRef | string | undefined, level: ThinkingLevel) => ThinkingLevel,
    /** `<provider>/<modelId>`（或目录里的裸 id）→ 目录里的引用；不在目录里就是 `undefined`（G-8 备用模型）。 */
    private readonly resolveModel: (ref: string) => ModelRef | undefined,
    /**
     * Conversation ids some board row, subagent run, or cron worker still points at. A `kind: 'task'` thread in
     * that set is live work, not legacy junk (D131).
     */
    private readonly referencedTaskConversations: () => Set<string>,
    /**
     * `bot.db` 的连接：`thread_index` 表在这里（P-b / D178）。读路径全部走它，写路径在文档提交之后同步。
     */
    private readonly db: DatabaseSync,
    /** Optional Feature Extensions & Kernel Plugins provider for per-Bot/per-Thread runtime extensions and frozen prompt summary. */
    private readonly userExtensions?: {
      runtimeExtensionsForBot(botId: string): Extension[];
      runtimeExtensionsForThread?(bot: BotConfig, thread: { kind: ThreadKind; taskId?: string }): Extension[];
      renderFrozenPromptForBot(botId: string): string;
    },
  ) {
    this.state = {
      harness: this.harness,
      store: this.store,
      memory: this.memory,
      extensions: this.extensions,
      known: this.known,
      defaultModel: this.defaultModel,
      supportedThinkingLevels: this.supportedThinkingLevels,
      clampThinkingLevel: this.clampThinkingLevel,
      resolveModel: this.resolveModel,
      referencedTaskConversations: this.referencedTaskConversations,
      db: this.db,
      userExtensions: this.userExtensions,
      botIds: this.botIds,
      fallbackMarks: this.fallbackMarks,
      warnedFallback: this.warnedFallback,
      dmInflight: this.dmInflight,
      background: this.background,
      // Thunks kept on the class: call through `this` so an instance monkey patch still takes effect.
      liveFacts: (bot) => this.liveFacts(bot),
      ensureAgentChange: (conversationId) => this.ensureAgentChange(conversationId),
    };
  }

  /**
   * `conversationId → botId`, filled by every `threads()` read so a synchronous caller can resolve a
   * conversation's bot without waiting on the index. `liveFrom()` needs exactly that: it must stay sync.
   */
  private readonly botIds = new Map<string, string>();

  /**
   * 「主模型宕了」的标记（G-8 / R-14 段 2）。按 Bot 一份，只在进程里，重启即没。
   *
   * 它只决定**还没有助手消息的会话**生在哪个模型上；已经在用的会话一个都不改（规格 §3）。写入点是
   * `modelChoiceFor()`，读点是 `applyThread()`。
   */
  private readonly fallbackMarks = new FallbackMarks();

  /** 目录里解析不到的备用模型只警告一次，不每轮刷日志。 */
  private readonly warnedFallback = new Set<string>();

  fallbackActive(botId: string): boolean {
    return fallbackActiveImpl(this.state, botId);
  }

  private fallbackRef(bot: BotConfig): ModelRef | undefined {
    return fallbackRefImpl(this.state, bot);
  }

  private async lastModelError(conversationId: string): Promise<string | undefined> {
    return lastModelErrorImpl(this.state, conversationId);
  }

  private async hasSuccessfulAssistant(conversationId: string): Promise<boolean> {
    return hasSuccessfulAssistantImpl(this.state, conversationId);
  }

  private async modelChoiceFor(
    bot: BotConfig,
    conversationId: string,
    storedModel: ModelRef | undefined,
  ): Promise<{ model: ModelRef | undefined; useFallback: boolean; switched: boolean }> {
    return modelChoiceForImpl(this.state, bot, conversationId, storedModel);
  }

  extensionsFor(bot: BotConfig): Extension[] {
    return extensionsForImpl(this.state, bot);
  }

  extensionsForThread(bot: BotConfig, thread: { kind: ThreadKind; taskId?: string }): Extension[] {
    return extensionsForThreadImpl(this.state, bot, thread);
  }

  /**
   * The prompt facts whose **sources change while the process runs** (P-c / T-j, D168): the peer list, the configured
   * remote machines, and the MCP servers. Stored as the rendered blocks, so a freeze is a string copy and a re-render
   * never has to parse them again. Empty string = that block does not appear in the prompt at all.
   */
  private liveFacts(bot: BotConfig): PromptFacts {
    // 名单是全部 Bot，不按归属过滤 —— 任意两个 Bot 之间都能直接派活/发消息，列出来才看得见对方。
    const peers = this.store
      .listBots()
      .filter((member) => member.id !== bot.id)
      .map((member) => `- ${member.id}（${member.name}）`)
      .join('\n');
    return {
      peers: peers ? [renderPrompt('kernel/peers'), peers].join('\n') : '',
      remote: renderRemoteEnvironmentsPrompt(loadEnvironments()),
      mcp: renderMcpServersPrompt(loadMcpConfig()),
      acp: renderAcpAgentsPrompt(loadAcpConfig()),
      extensions: this.userExtensions?.renderFrozenPromptForBot(bot.id) ?? '',
    };
  }

  agentChangeFor(
    bot: BotConfig,
    thread: ThreadInstructionContext,
    /** Omitted at a freeze point, where the volatile facts are read live (see `liveFacts`). */
    facts: PromptFacts = this.liveFacts(bot),
    /** 真正要用的模型；缺省是 Bot 自己的主模型。备用模型（G-8）或分身指定模型会传进来。 */
    model: ModelRef | undefined = bot.model ?? this.defaultModel(),
    /** 可选的会话级思考等级覆写（分身指定 thinkingLevel 时传进来）。 */
    thinkingLevel?: ThinkingLevel,
    /** 可选的会话级工作目录覆写（如 Swarm worktree）。 */
    cwdOverride?: string,
  ): AgentChange {
    return agentChangeForImpl(this.state, bot, thread, facts, model, thinkingLevel, cwdOverride);
  }

  instructionsFor(
    bot: BotConfig,
    thread: ThreadInstructionContext,
    extensions?: readonly Extension[],
    /** The cwd already resolved for this same change; recomputed only when a caller has none. */
    cwd?: string,
    /** The frozen prompt facts; read live only when a caller has none (a freeze point). */
    facts: PromptFacts = this.liveFacts(bot),
  ): string {
    return instructionsForImpl(this.state, bot, thread, extensions, cwd, facts);
  }

  async applyThread(tx: Tx, conversationId: ConversationId, init: ThreadInit): Promise<ThreadSummary> {
    return applyThreadImpl(this.state, tx, conversationId, init);
  }

  recordThread(row: ThreadSummary): void {
    return recordThreadImpl(this.state, row);
  }

  async forgetThreads(conversationKeys: readonly string[], at: number): Promise<{ entries: number; rows: number }> {
    return forgetThreadsImpl(this.state, conversationKeys, at);
  }

  async reconcileThreadIndex(): Promise<{ entries: number; changed: number }> {
    return reconcileThreadIndexImpl(this.state);
  }

  /**
   * Keep the stored agent choices in step with the bot's **current** configuration before a run starts.
   *
   * Three values freeze into the agent doc when a thread is created/refreshed, and each of them used to drift:
   * `pi.agent.maxTurns` (a saved `runtime.maxTurns` never reached an existing conversation — "改了没反应"),
   * `pi.agent.cwd` (set once, at create) and `instructions` (recomputed on every call, so its "当前工作目录" line could
   * name a directory the agent was not actually in — 08 §1.3, T-b). They are now compared and reconfigured **together**
   * from one `agentChangeFor` call, so the line the model reads is the cwd its tools run in, and `workspace-rules`
   * (which reads `input.agent.cwd`) reads the same directory.
   *
   * **What the prompt is rendered from here** (P-c / T-j, D168): the facts frozen on the thread doc, never the live
   * sources. This runs before *every* run, so reading them here meant a new bot, a completed work order or a dropped
   * MCP connection rewrote the system prompt mid-conversation and threw away the provider's prefix cache. With the
   * frozen copy the comparison is stable because the inputs are stable — a peer joining, `environments.yaml` changing
   * and an MCP server dropping all leave the string alone. A cwd or `maxTurns` change still moves (that is a saved bot
   * change, and the cwd line has to name the directory the tools run in).
   *
   * When a change takes effect: mounting or changing a bot's workspace (or its maxTurns, or anything else inside
   * instructions) applies at the **next run start** — the next `ensureDmThread`, the next message on a thread opened
   * by id, the next work-order message — never mid-run, and without recreating the conversation or restarting the
   * process. That is the contract `runtime.maxTurns` already had, now extended to the cwd.
   *
   * The check is the idempotency: `configure(tx, cid, change)` takes no key, so equal stored values mean no commit
   * at all — a few doc reads are the whole cost otherwise. Best-effort: a failed reconfigure only warns, it must never
   * block the run.
   */
  async ensureAgentChange(conversationId: string): Promise<boolean> {
    try {
      // P-b（D178）：身份从 `thread_index` 点条查——这条路每轮 run 都跑一次，以前每次快照整份索引只为拿
      // kind / title / depth / taskId 四个字段。
      const thread = await this.thread(conversationId);
      const botId = this.botIdOf(conversationId) ?? thread?.botId;
      if (!botId) return false;
      const bot = this.store.getBot(botId);
      if (!bot) return false;
      const identity = {
        kind: thread?.kind ?? 'dm',
        title: thread?.title ?? bot.name,
        depth: thread?.depth ?? 0,
        taskId: thread?.taskId,
      };
      // `frozenAt == 0` means this thread's prompt was written by a build that still read the live sources (or by
      // `backfillThreadDocs`, which deliberately leaves the agent alone): freeze it once, here, with the facts read
      // live for that one time. Every later run reads the copy.
      const doc = await this.harness.snapshot(AppThread, conversationIdOf(conversationId), this.background);
      const frozen: PromptFacts | undefined =
        doc?.frozenAt && doc.frozenAcp !== undefined
          ? {
              peers: doc.frozenPeers ?? '',
              remote: doc.frozenRemote ?? '',
              mcp: doc.frozenMcp ?? '',
              extensions: doc.frozenExtensions ?? '',
              acp: doc.frozenAcp ?? '',
            }
          : undefined;
      const facts = frozen ?? this.liveFacts(bot);
      const current = await this.harness.snapshot(AgentDoc, conversationIdOf(conversationId), this.background);
      const threadModel =
        doc?.model?.provider && doc.model.modelId ? toThreadModelRef(doc.model) : undefined;
      const threadThinking = doc?.thinkingLevel;
      const threadCwd = typeof doc?.cwd === 'string' && doc.cwd.trim() ? doc.cwd.trim() : undefined;
      if (typeof doc?.parentName === 'string') {
        (identity as { parentName?: string }).parentName = doc.parentName.trim().toLowerCase();
      }
      // G-8 备用模型（R-14 段 2）：只在**这个会话还没有助手消息**、而且主模型确实宕了（上一轮是可切的服务不可用类
      // 错误）时，把它换到备用模型上。换过就留在备用上，不因为后面的成功又改回主模型。
      // 没配（或目录里解析不到）备用模型的 Bot 走的是同一行代码，一个额外读都不做：反控 A 就是这条。
      // 若会话显式覆写了模型（分身），不落回备用模型。
      const choice = threadModel
        ? { model: threadModel, useFallback: false, switched: false }
        : await this.modelChoiceFor(bot, conversationId, current?.model);
      const change = this.agentChangeFor(bot, identity, facts, choice.model, threadThinking, threadCwd);
      const nextExtensionNames = (Array.isArray(change.extensions) ? change.extensions : []).map((ext) => ext.name);
      const currentExtensionNames = Array.isArray(current?.extensions) ? current.extensions : [];
      const extensionsStale =
        nextExtensionNames.length !== currentExtensionNames.length ||
        nextExtensionNames.some((name, idx) => currentExtensionNames[idx] !== name);
      const modelStale = threadModel
        ? !sameModel(current?.model, threadModel)
        : current?.model !== undefined && !sameModel(current.model, change.model);
      const thinkingStale = threadThinking !== undefined && current?.thinkingLevel !== change.thinkingLevel;
      // AgentChange.tools 落盘后存为 `{ remove: string[] }`。只比规范化排序后的名单：
      // - 目标没有移除集（主对话）时 change.tools 为 undefined，永不判 toolsStale、绝不写 `{ remove: [] }`；
      // - 存量非主对话 tools 缺失或名单不一致时补写一次，第二轮相等即不再写。
      const storedRemove = current?.tools && !Array.isArray(current.tools) ? [...current.tools.remove].sort() : undefined;
      const nextRemove =
        change.tools != null && 'remove' in change.tools
          ? change.tools.remove.map((tool) => tool.name).sort()
          : undefined;
      const toolsStale =
        nextRemove !== undefined &&
        (storedRemove === undefined ||
          storedRemove.length !== nextRemove.length ||
          storedRemove.some((name, idx) => name !== nextRemove[idx]));
      const expected = {
        cwd: change.cwd,
        maxTurns: change.maxTurns,
        instructions: change.instructions,
        ...(toolsStale && change.tools !== undefined ? { tools: change.tools } : {}),
        ...(extensionsStale ? { extensions: change.extensions } : {}),
        ...(threadModel && modelStale ? { model: threadModel } : {}),
        ...(threadThinking !== undefined && thinkingStale ? { thinkingLevel: change.thinkingLevel } : {}),
      };
      const stale = current?.cwd !== expected.cwd;
      const turnsStale = current?.maxTurns !== expected.maxTurns;
      const instructionsStale = current?.instructions !== expected.instructions;
      // A conversation created before K-f carries no skills snapshot either, and its section would render nothing at
      // all. Freeze it once here — the one place every run passes through — instead of on each turn: after this write
      // `takenAt` is non-zero and the section never touches the disk again.
      const skills = await this.harness.snapshot(AppSkills, conversationIdOf(conversationId), this.background);
      const skillsMissing = !skills?.takenAt;
      if (
        !stale &&
        !turnsStale &&
        !instructionsStale &&
        !extensionsStale &&
        !modelStale &&
        !thinkingStale &&
        !toolsStale &&
        !choice.switched &&
        frozen &&
        !skillsMissing
      ) {
        return false;
      }
      // 没走备用模型的会话交的仍是 expected：一个字节都不变，模型不碰（change 全量本身已带 tools）。
      const write = choice.useFallback ? change : expected;
      await this.harness.commit(async (tx) => {
        await configure(tx, conversationIdOf(conversationId), write);
        // 真换了模型才留那句话：每次 run 都写一条会把时间线刷成广告。
        if (choice.switched) {
          await tx.appendEntry(conversationIdOf(conversationId), {
            kind: 'app.note',
            data: { text: fallbackNoteText(choice.model as ModelRef), level: 'warn', at: Date.now() },
          });
        }
        if (!frozen) {
          const threadDoc = await tx.doc(AppThread, conversationIdOf(conversationId));
          threadDoc.frozenPeers = facts.peers;
          threadDoc.frozenRemote = facts.remote;
          threadDoc.frozenMcp = facts.mcp ?? '';
          threadDoc.frozenAcp = facts.acp ?? '';
          threadDoc.frozenExtensions = facts.extensions ?? '';
          threadDoc.frozenAt = Date.now();
        }
        // 与首次补写非空 tools.remove 在同一次提交里重冻技能索引一次（让 subagent-coding 行同步消失）；
        // 移除集为空的会话（如主对话）不因此触发重冻。第二轮起 toolsStale=false，不再重冻。
        const hasNonEmptyRemoval =
          toolsStale && change.tools != null && 'remove' in change.tools && change.tools.remove.length > 0;
        if (skillsMissing || hasNonEmptyRemoval) await this.freezeSkillIndex(tx, conversationIdOf(conversationId), botId);
      }, this.background);
      return true;
    } catch (error) {
      log.warn('syncing the agent change failed', error);
      return false;
    }
  }

  /**
   * One in-flight `ensureDmThread` per bot. Two callers that arrive while the first is still reading the index
   * would both find no dm and both create one; sharing the promise makes them get the same conversation. Single
   * process only, which is how the app is deployed: a cross-process race would need a uniqueness guarantee the
   * harness documents cannot give us.
   */
  private readonly dmInflight = new Map<string, Promise<Conversation>>();

  async ensureDmThread(botId: string): Promise<Conversation> {
    return ensureDmThreadImpl(this.state, botId);
  }

  private async openDmThread(botId: string): Promise<Conversation> {
    return openDmThreadImpl(this.state, botId);
  }

  async archiveDuplicateDmThreads(): Promise<{ archived: number }> {
    return archiveDuplicateDmThreadsImpl(this.state);
  }

  async threads(): Promise<ThreadSummary[]> {
    return threadsImpl(this.state);
  }

  async thread(conversationId: string): Promise<ThreadSummary | undefined> {
    return threadImpl(this.state, conversationId);
  }

  async dmThread(botId: string): Promise<ThreadSummary | undefined> {
    return dmThreadImpl(this.state, botId);
  }

  botIdOf(conversationId: string): string | undefined {
    return botIdOfImpl(this.state, conversationId);
  }

  async backfillThreadDocs(): Promise<{ written: number; skipped: number }> {
    return backfillThreadDocsImpl(this.state);
  }

  async markArchived(conversationId: string, archived: boolean): Promise<void> {
    return markArchivedImpl(this.state, conversationId, archived);
  }

  async hideLegacyTaskThreads(): Promise<{ hidden: number }> {
    return hideLegacyTaskThreadsImpl(this.state);
  }

  async refreshMemory(conversationId: string): Promise<void> {
    return refreshMemoryImpl(this.state, conversationId);
  }

  async clearLoadedDeferredTools(conversationId: string, names: readonly string[]): Promise<void> {
    return clearLoadedDeferredToolsImpl(this.state, conversationId, names);
  }

  private async freezeSkillIndex(tx: Tx, conversationId: ConversationId, botId: string): Promise<void> {
    return freezeSkillIndexImpl(this.state, tx, conversationId, botId);
  }

  async setThreadAgentOverrides(
    conversationId: string,
    overrides: {
      model?: ModelRef;
      modelName?: string;
      clearModel?: boolean;
      thinkingLevel?: ThinkingLevel;
      clearThinkingLevel?: boolean;
      inheritBotThinking?: boolean;
    },
  ): Promise<{ model?: ModelRef; thinkingLevel?: ThinkingLevel }> {
    return setThreadAgentOverridesImpl(this.state, conversationId, overrides);
  }

  /** `BACKGROUND_CONTEXT`: nothing we open is cancellable by a request. */
  private readonly background = BACKGROUND_CONTEXT;
}
