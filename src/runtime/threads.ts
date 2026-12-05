import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { AgentDoc, AssistantEntry, LiveDoc, configure } from '@earendil-works/pi-durable';
import type { AgentChange, Conversation, ConversationId, Cursor, EntryRecord, Extension, Tx } from '@earendil-works/pi-durable';
import type { Harness } from '@earendil-works/pi-durable';
import type { DatabaseSync } from 'node:sqlite';
import { createLogger } from '../log.js';
import type { DomainStore } from '../domain/store.js';
import { resolvePluginIds } from '../domain/plugins.js';
import type { PluginMeta } from '../domain/plugins.js';
import type { MemoryStore } from '../memory/store.js';
import type { BotConfig, ModelRef, ThinkingLevel, ThreadKind } from '../domain/types.js';
import { AppMemory, AppSkills, AppThread, AppThreadIndex, type ThreadModelRef } from '../domain/docs.js';
import { conversationIdOf, conversationKey } from '../domain/conversation-id.js';
import {
  deleteThreadIndexRows,
  markThreadIndexPurged,
  setThreadIndexArchived,
  threadIndexRow,
  threadIndexRows,
  upsertThreadIndexRows,
} from '../db/thread-index.js';
import { renderSkillIndex } from '../domain/skills-index.js';
import { loadAcpConfig } from '../domain/acp-config.js';
import { loadEnvironments } from '../domain/environments.js';
import { loadMcpConfig } from '../domain/mcp-config.js';
import { renderPrompt } from '../prompts/render.js';
import { FIT_IMAGES_EXTENSION } from '../plugins/fit-images.js';
import { ROUTINE_WORKER_EXTENSION } from './routine-outcome.js';
import { isRoutineWorkerSession } from './session-kind.js';
import { FallbackMarks, classifyModelFailure, fallbackNoteText } from './model-fallback.js';
import { MODEL_ERROR_REASON } from './turn-limit.js';
import {
  buildAgentChange,
  buildThreadInstructions,
  renderAcpAgentsPrompt,
  renderMcpServersPrompt,
  renderRemoteEnvironmentsPrompt,
  type PromptFacts,
  type ThreadInstructionContext,
} from './thread-instructions.js';

export { renderAcpAgentsPrompt, renderMcpServersPrompt, renderRemoteEnvironmentsPrompt, type PromptFacts };

const log = createLogger('threads');

/** 翻多少页找「这个会话聊起来过没有」：一页 100 条，两页还全是失败的会话基本不存在。 */
const ASSISTANT_SCAN_PAGES = 2;
const ASSISTANT_SCAN_PAGE = 100;

export interface ThreadInit {
  botId: string;
  kind: ThreadKind;
  title: string;
  taskId?: string;
  depth?: number;
  model?: ModelRef;
  thinkingLevel?: ThinkingLevel;
}

export interface ThreadSummary {
  conversationId: string;
  botId: string;
  kind: ThreadKind;
  taskId: string;
  title: string;
  depth: number;
  createdAt: number;
  archived: boolean;
}

/**
 * Conversations are the unit of work; a thread is a conversation plus the identity of the bot that
 * owns it. This service creates them, resolves their plugin set and working directory, and keeps
 * the `app.thread` document in sync so prompt sections and tools know who is speaking.
 */
export class ThreadService {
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
    /** Optional Feature Extensions provider for per-Bot runtime extensions and frozen prompt summary. */
    private readonly userExtensions?: {
      runtimeExtensionsForBot(botId: string): Extension[];
      renderFrozenPromptForBot(botId: string): string;
    },
  ) {}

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

  /** 这个 Bot 的主模型现在算不算「宕了」（用例读它来断言「额度类不置标记」）。 */
  fallbackActive(botId: string): boolean {
    return this.fallbackMarks.active(botId);
  }

  /**
   * `bot.fallbackModel` → 目录里的引用。没配、或配了但目录里没有 → `undefined`（= 不启用）。
   *
   * 解析不了不能当「切过去」：`configure` 会写进一个模型目录里不存在的模型，之后每一轮都报错，比不切更糟。
   */
  private fallbackRef(bot: BotConfig): ModelRef | undefined {
    const raw = bot.fallbackModel?.trim();
    if (!raw) return undefined;
    const ref = this.resolveModel(raw);
    if (ref) return ref;
    const key = `${bot.id}\u0000${raw}`;
    if (!this.warnedFallback.has(key)) {
      this.warnedFallback.add(key);
      log.warn(`bot ${bot.id} 的备用模型「${raw}」不在模型目录里，按没配备用模型处理`);
    }
    return undefined;
  }

  /**
   * 上一次 run 是怎么结束的（只有 `model_error` 才带得动判据）。
   *
   * `pi.live.runFailure` 会一直留到下一次 run 开始（底座的 `startRun` 才清它），所以 run 开始前读到的正是
   * 「上一轮为什么失败」——这就是「再试一次」要用的那个信号，不需要我们包一层自己的重试循环。
   */
  private async lastModelError(conversationId: string): Promise<string | undefined> {
    const live = await this.harness.snapshot(LiveDoc, conversationIdOf(conversationId), this.background);
    const failure = live?.runFailure;
    if (!failure || failure.reason !== MODEL_ERROR_REASON) return undefined;
    return typeof failure.detail === 'string' ? failure.detail : '';
  }

  /**
   * 这个会话「聊起来」过没有：有没有一条真正产出了内容的助手消息。
   *
   * 判据与界面一致（`live-view` 的 `isError`）：`stopReason === 'error'` 或带 `errorMessage` 的助手条目**不算**。
   * 一次失败也会往转录里写一条助手条目（底座先 `appendAssistant` 再标 `model_error`），把它算成「已有助手消息」
   * 会让备用模型永远切不上去 —— 而它恰恰就是我们要救的那种会话。
   *
   * 翻到上限还没找到，按「聊起来过」算：宁可这次不切，也不去动一个真在用的会话。
   */
  private async hasSuccessfulAssistant(conversationId: string): Promise<boolean> {
    const conversation = await this.harness.conversation(conversationIdOf(conversationId), this.background);
    if (!conversation) return false;
    let cursor: Cursor | undefined;
    for (let page = 0; page < ASSISTANT_SCAN_PAGES; page += 1) {
      const chunk = await conversation.entries({ order: 'ascending' }, ASSISTANT_SCAN_PAGE, cursor, this.background);
      if (chunk.items.some(isSuccessfulAssistant)) return true;
      cursor = chunk.next;
      if (!cursor) return false;
    }
    return true;
  }

  /**
   * 这个会话这一轮该用哪个模型（G-8）。`model: undefined` = 主模型（Bot 自己的 / 目录默认）。
   *
   * 三条判据，顺序就是这个顺序：
   * 1. 没配（或目录里解析不到）`fallbackModel` → 主模型，**一个额外读都不做**；
   * 2. 这个会话已经在备用模型上 → 还是备用（切过就留着，不换回主模型）；
   * 3. 主模型宕了（上一轮是可切的服务不可用类 `model_error`）**而且**这个会话还没有助手消息 → 备用，否则主模型。
   *
   * 「主模型宕了」这个标记只在这一处写：上一轮是**可切的**错误才置（额度 / 鉴权 / 窗口溢出不置）；仍绑在
   * 主模型上的会话正常跑完一轮且没有 `runFailure` 就清（主模型回来了，新会话该回到主模型上）。
   */
  private async modelChoiceFor(
    bot: BotConfig,
    conversationId: string,
    storedModel: ModelRef | undefined,
  ): Promise<{ model: ModelRef | undefined; useFallback: boolean; switched: boolean }> {
    // A subscription connection is an explicit billing/auth choice. Never silently
    // switch its conversations to API-key/default credentials, even for network errors.
    const primary = bot.model ?? this.defaultModel();
    if (primary?.provider === 'openai-codex' || primary?.provider === 'chatgpt-subscription') {
      return { model: undefined, useFallback: false, switched: false };
    }
    const fallback = this.fallbackRef(bot);
    if (!fallback) return { model: undefined, useFallback: false, switched: false };
    if (sameModel(storedModel, fallback)) return { model: fallback, useFallback: true, switched: false };
    const detail = await this.lastModelError(conversationId);
    const switchable = detail !== undefined && classifyModelFailure(detail) === 'switchable';
    if (switchable) this.fallbackMarks.mark(bot.id);
    if (!this.fallbackMarks.active(bot.id)) return { model: undefined, useFallback: false, switched: false };
    if (!(await this.hasSuccessfulAssistant(conversationId))) {
      return { model: fallback, useFallback: true, switched: true };
    }
    // 已经聊起来了：不换。但它正常跑完一轮就说明主模型回来了。
    const onMain = storedModel === undefined || sameModel(storedModel, bot.model ?? this.defaultModel());
    if (detail === undefined && onMain) this.fallbackMarks.clear(bot.id);
    return { model: undefined, useFallback: false, switched: false };
  }

  /**
   * Plugins for this bot, resolved through global → bot, plus enabled user feature extensions.
   *
   * 顺序有意义：`fit-images` 必须排在**所有**其他扩展之后。它的 `afterTool` 在图片落库前按模型上限压缩 / 转码 / 剔除坏图，
   * 靠的就是 `runtime.hooks.each` 按 `agent.extensions` 数组顺序执行；排在它前面的扩展仍能看到原始图片。
   * 用户功能扩展（`ext_*`）的 `afterTool` 也会追加 / 改写图片，所以它不能只排在内置插件末尾。
   */
  extensionsFor(bot: BotConfig): Extension[] {
    const ids = resolvePluginIds({ bot, known: this.known });
    const builtIn = ids
      .map((id) => this.extensions.get(id))
      .filter((extension): extension is Extension => extension !== undefined);
    const userExts = this.userExtensions?.runtimeExtensionsForBot(bot.id) ?? [];
    const all = userExts.length > 0 ? [...builtIn, ...userExts] : builtIn;
    const fitImages = this.extensions.get(FIT_IMAGES_EXTENSION);
    if (!fitImages) return all;
    // 已在末尾就原样返回（避免每次都重建数组）。
    return all[all.length - 1] === fitImages ? all : [...all.filter((ext) => ext !== fitImages), fitImages];
  }

  /**
   * 某一只会话的扩展（D220）：Bot 的插件选择，`sched:` 会话（定时运行 / 检查）再加上 `routine-worker`
   * （`routine_complete`，结构化收尾）。别的会话没有它：DM / 工单 / 分身的请求体与快照一个字不变。
   */
  extensionsForThread(bot: BotConfig, thread: { kind: ThreadKind; taskId?: string }): Extension[] {
    const extensions = this.extensionsFor(bot);
    if (thread.kind !== 'task' || !isRoutineWorkerSession(thread)) return extensions;
    const routineWorker = this.extensions.get(ROUTINE_WORKER_EXTENSION);
    return routineWorker ? [...extensions, routineWorker] : extensions;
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

  /** The stored agent choices for one thread. */
  agentChangeFor(
    bot: BotConfig,
    thread: ThreadInstructionContext,
    /** Omitted at a freeze point, where the volatile facts are read live (see `liveFacts`). */
    facts: PromptFacts = this.liveFacts(bot),
    /** 真正要用的模型；缺省是 Bot 自己的主模型。备用模型（G-8）或分身指定模型会传进来。 */
    model: ModelRef | undefined = bot.model ?? this.defaultModel(),
    /** 可选的会话级思考等级覆写（分身指定 thinkingLevel 时传进来）。 */
    thinkingLevel?: ThinkingLevel,
  ): AgentChange {
    const extensions = this.extensionsForThread(bot, thread);
    // Resolve the working directory **once** and feed the same string to both the agent and its prompt (T-b, 08
    // §1.3): the cwd the tools run in and the "当前工作目录" line the model reads cannot disagree, because there is
    // only one lookup behind them. `workspace-rules` reads `input.agent.cwd`, so it follows the same value.
    const cwd = this.store.resolveCwd(bot);
    return buildAgentChange({
      bot,
      thread,
      extensions,
      cwd,
      facts,
      model,
      thinkingLevel,
      supportedThinkingLevels: this.supportedThinkingLevels,
      clampThinkingLevel: this.clampThinkingLevel,
    });
  }

  /**
   * Prompt facts: who this bot is, who else exists, where it works, and what this thread is. Identity and
   * tone come from SOUL. Every bot is a peer of every other bot (see DECISIONS D21/D22).
   */
  instructionsFor(
    bot: BotConfig,
    thread: ThreadInstructionContext,
    extensions?: readonly Extension[],
    /** The cwd already resolved for this same change; recomputed only when a caller has none. */
    cwd?: string,
    /** The frozen prompt facts; read live only when a caller has none (a freeze point). */
    facts: PromptFacts = this.liveFacts(bot),
  ): string {
    return buildThreadInstructions({
      bot,
      thread,
      extensions: extensions ?? this.extensionsForThread(bot, thread),
      cwd: cwd ?? this.store.resolveCwd(bot),
      facts,
    });
  }

  /** Write the thread identity (and freeze the memory snapshot) in the caller's commit. */
  async applyThread(tx: Tx, conversationId: ConversationId, init: ThreadInit): Promise<ThreadSummary> {
    const bot = this.store.requireBot(init.botId);
    const snapshot = this.memory.snapshot(bot);
    // 历史字段：派活深度现在由看板任务链算（D36），DM 的文档深度恒为 0，不再参与任何计算。
    const depth = init.depth ?? 0;

    // A freeze point: read the volatile prompt facts once, render them into the instructions, and keep a copy on the
    // thread doc so `ensureAgentChange` can re-render without ever reading those sources again (D168).
    const facts = this.liveFacts(bot);

    const doc = await tx.doc(AppThread, conversationId);
    doc.botId = bot.id;
    doc.kind = init.kind;
    doc.taskId = init.taskId ?? '';
    doc.title = init.title;
    doc.depth = depth;
    doc.createdAt = Date.now();
    doc.archived = false;
    doc.frozenPeers = facts.peers;
    doc.frozenRemote = facts.remote;
    doc.frozenMcp = facts.mcp ?? '';
    doc.frozenAcp = facts.acp ?? '';
    doc.frozenExtensions = facts.extensions ?? '';
    doc.frozenAt = Date.now();
    if (init.model) doc.model = toThreadModelRef(init.model);
    if (init.thinkingLevel) doc.thinkingLevel = init.thinkingLevel;

    // Freeze the memory snapshot now: the system prompt stays stable for the whole conversation.
    const memory = await tx.doc(AppMemory, conversationId);
    memory.user = snapshot.user;
    memory.bot = snapshot.bot;
    memory.takenAt = snapshot.takenAt;

    // Same freeze for the skills index (K-f): the `skills` section reads this doc and never lists the skill
    // directories itself, so two turns in a row send byte-identical text.
    await this.freezeSkillIndex(tx, conversationId, bot.id);

    // The stored agent choices: model, thinking level, plugins, cwd, turn cap, tool filter.
    // G-8：主模型宕了（标记有效）时，新建的会话直接生在备用模型上，并留一句话说明为什么 —— 新会话没有助手消息，
    // 换模型不会造成前后错位，这正是标记唯一的用处。若会话显式指定了模型（分身），不落回备用模型。
    const explicitModel = init.model ? toThreadModelRef(init.model) : undefined;
    const fallback = explicitModel ? undefined : this.fallbackRef(bot);
    const useFallback = fallback && this.fallbackMarks.active(bot.id) ? fallback : undefined;
    await configure(
      tx,
      conversationId,
      this.agentChangeFor(bot, { ...init, depth }, facts, explicitModel ?? useFallback, init.thinkingLevel),
    );
    if (useFallback) {
      await tx.appendEntry(conversationId, {
        kind: 'app.note',
        data: { text: fallbackNoteText(useFallback), level: 'warn', at: Date.now() },
      });
    }

    // Seed the sync cache too: a conversation created in this process is resolvable immediately.
    this.botIds.set(conversationKey(conversationId), bot.id);

    const index = await tx.doc(AppThreadIndex);
    index.threads[conversationKey(conversationId)] = {
      conversationId: conversationKey(conversationId),
      botId: bot.id,
      kind: init.kind,
      taskId: init.taskId ?? '',
      title: init.title,
      depth,
      createdAt: doc.createdAt,
      archived: false,
    };
    // 返回刚写进文档的那一行，让调用方在自己的 commit 落地之后把它写进 `thread_index`（P-b / D178）。
    return {
      conversationId: conversationKey(conversationId),
      botId: bot.id,
      kind: init.kind,
      taskId: init.taskId ?? '',
      title: init.title,
      depth,
      createdAt: doc.createdAt,
      archived: false,
    };
  }

  /**
   * 把刚提交的一条线程写进 `bot.db` 的 `thread_index`（P-b / D178）。**必须在写它的那次 commit 落地之后调**：
   * 文档是权威、表是派生读模型，顺序反过来就会在崩溃时留下一条谁都读不到的行。
   *
   * 失败只 warn：提交已经成功，抛错等于告诉调用方「线程没建成」；表缺行由下一次启动的
   * {@link reconcileThreadIndex} 用文档补。
   */
  recordThread(row: ThreadSummary): void {
    try {
      upsertThreadIndexRows(this.db, [row]);
    } catch (error) {
      log.warn(`writing thread ${row.conversationId} to thread_index failed`, error);
    }
  }

  /**
   * R-17 段 2（D204）：删 Bot 时勾了「连同对话一起删」，把这几条线程从**两份**索引里摘掉。
   *
   * 两步的顺序与写路径同一条（`applyThread` → `recordThread`）：**先文档、后表**。
   *
   * - 文档（`app.thread-index`，权威）里删条目，走 harness 的 commit。它是 session 作用域的**一份**文档，
   *   `runtime.db` 侧按会话删 `documents` 也删不到它（owner 是 session 而不是会话），所以必须单独摘。
   *   不摘的话：标题这些元数据还留着，而且下次启动的 `reconcileThreadIndex()` 会把行补回表里。
   * - 表里**只标记**（`markThreadIndexPurged`），行留着给审计；标记不在 upsert 的赋值列表里，所以
   *   「补回表里」那一步即使发生也抹不掉它——同 id 重建仍然不会接回旧对话（这是本段的核心验收）。
   */
  async forgetThreads(conversationKeys: readonly string[], at: number): Promise<{ entries: number; rows: number }> {
    if (conversationKeys.length === 0) return { entries: 0, rows: 0 };
    const keys = new Set(conversationKeys);
    let entries = 0;
    await this.harness.commit(async (tx) => {
      const index = await tx.doc(AppThreadIndex);
      for (const key of keys) {
        if (index.threads[key] === undefined) continue;
        delete index.threads[key];
        entries += 1;
      }
    }, this.background);
    return { entries, rows: markThreadIndexPurged(this.db, [...keys], at) };
  }

  /**
   * 启动补齐：把 `app.thread-index` 文档（写路径仍然在每次 commit 里更新它）同步进 SQL 表。
   *
   * 一次快照、336 行元数据，**不扫 entries**。表空（老库第一次升上来）就是灌一次全量；表里已经有行时这一步
   * 修的是两步写之间的崩溃窗口（缺行 / `archived` 落后）。见 `thread-index.ts` 文件头第 3 条：这里 upsert、
   * 不删行。
   */
  async reconcileThreadIndex(): Promise<{ entries: number; changed: number }> {
    const index = await this.harness.snapshot(AppThreadIndex, this.background);
    const rows: ThreadSummary[] = Object.values(index?.threads ?? {}).map((entry) => ({
      conversationId: entry.conversationId,
      botId: entry.botId,
      kind: entry.kind as ThreadKind,
      taskId: entry.taskId ?? '',
      title: entry.title ?? '',
      depth: entry.depth ?? 0,
      createdAt: entry.createdAt ?? 0,
      archived: entry.archived === true,
    }));
    const changed = upsertThreadIndexRows(this.db, rows);
    return { entries: rows.length, changed };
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
      // G-8 备用模型（R-14 段 2）：只在**这个会话还没有助手消息**、而且主模型确实宕了（上一轮是可切的服务不可用类
      // 错误）时，把它换到备用模型上。换过就留在备用上，不因为后面的成功又改回主模型。
      // 没配（或目录里解析不到）备用模型的 Bot 走的是同一行代码，一个额外读都不做：反控 A 就是这条。
      // 若会话显式覆写了模型（分身），不落回备用模型。
      const choice = threadModel
        ? { model: threadModel, useFallback: false, switched: false }
        : await this.modelChoiceFor(bot, conversationId, current?.model);
      const change = this.agentChangeFor(bot, identity, facts, choice.model, threadThinking);
      const nextExtensionNames = (Array.isArray(change.extensions) ? change.extensions : []).map((ext) => ext.name);
      const currentExtensionNames = Array.isArray(current?.extensions) ? current.extensions : [];
      const extensionsStale =
        nextExtensionNames.length !== currentExtensionNames.length ||
        nextExtensionNames.some((name, idx) => currentExtensionNames[idx] !== name);
      const modelStale = threadModel
        ? !sameModel(current?.model, threadModel)
        : current?.model !== undefined && !sameModel(current.model, change.model);
      const thinkingStale = threadThinking !== undefined && current?.thinkingLevel !== change.thinkingLevel;
      const expected = {
        cwd: change.cwd,
        maxTurns: change.maxTurns,
        instructions: change.instructions,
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
        !choice.switched &&
        frozen &&
        !skillsMissing
      ) {
        return false;
      }
      // 没走备用模型的会话交的仍是今天的三个字段（`expected`）：一个字节都不变，模型不碰。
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
        if (skillsMissing) await this.freezeSkillIndex(tx, conversationIdOf(conversationId), botId);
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

  /** The bot's main thread, created on first use. */
  async ensureDmThread(botId: string): Promise<Conversation> {
    const inflight = this.dmInflight.get(botId);
    if (inflight) return inflight;
    const pending = this.openDmThread(botId).finally(() => {
      this.dmInflight.delete(botId);
    });
    this.dmInflight.set(botId, pending);
    return pending;
  }

  private async openDmThread(botId: string): Promise<Conversation> {
    const bot = this.store.requireBot(botId);
    // P-b（D178）：活的 dm 从 `thread_index` 点条查（`bot_id + kind + archived` 走 `idx_thread_index_bot`）。
    // 这条路每发一条消息就跑一次，以前每次快照整份索引（生产上 64 KiB / 330 条）再在 JS 里 find。
    // 旧行为是「文档里第一条活着的 dm」（重复 dm 在启动时已被归档，剩下多条时取文档插入顺序第一条 = 最早那条），
    // 所以这里按 `createdAt` 升序取第一条。
    const [existing] = threadIndexRows(this.db, { botId, kind: 'dm', archived: false }).sort(
      (a, b) => a.createdAt - b.createdAt,
    );
    if (existing) {
      const conversation = await this.harness.conversation(conversationIdOf(existing.conversationId), this.background);
      if (conversation) {
        // Every run starts from a dm handed out here (user send, bot message, task assignment), so this is
        // the one place that covers them all.
        await this.ensureAgentChange(existing.conversationId);
        return conversation;
      }
    }
    let written: ThreadSummary | undefined;
    const conversation = await this.harness.createConversation(
      {
        ownership: { kind: 'ownerless' },
        init: async (tx, id) => {
          written = await this.applyThread(tx, id, { botId, kind: 'dm', title: bot.name });
        },
      },
      this.background,
    );
    // 文档提交成功之后才写表（P-b）：顺序反过来会在崩溃时留下一条谁都读不到的行。
    if (written) this.recordThread(written);
    return conversation;
  }

  /**
   * One-time cleanup for the race above (B3): a bot that ended up with more than one `kind: 'dm'` thread keeps
   * the oldest one that is not archived, and every other dm is archived — never deleted, the conversation data
   * stays readable. Idempotent: nothing is written when a bot has at most one live dm.
   *
   * P-b（D178）：候选行从 `thread_index` 里读（`WHERE kind = 'dm'`），不再快照整份索引再在 JS 里分组；
   * 「扫得到全部 Bot」从来就不是“每只 Bot 一次快照”，是一张表一次扫描。
   */
  async archiveDuplicateDmThreads(): Promise<{ archived: number }> {
    const entries = threadIndexRows(this.db, { kind: 'dm' });
    const byBot = new Map<string, typeof entries>();
    for (const entry of entries) {
      if (entry.kind !== 'dm') continue;
      const list = byBot.get(entry.botId);
      if (list) list.push(entry);
      else byBot.set(entry.botId, [entry]);
    }
    const duplicates: { botId: string; conversationId: string }[] = [];
    for (const [botId, list] of byBot) {
      // Already-archived dms are history: only live ones are the race's leftovers, so they are all this can fix.
      const live = list.filter((entry) => !entry.archived);
      if (live.length < 2) continue;
      const [keep, ...rest] = [...live].sort((a, b) => a.createdAt - b.createdAt);
      if (!keep) continue;
      for (const entry of rest) duplicates.push({ botId, conversationId: entry.conversationId });
      log.warn(`archived ${rest.length} duplicate dm thread(s) for bot ${botId} (kept ${keep.conversationId})`);
    }
    if (duplicates.length === 0) return { archived: 0 };
    await this.harness.commit(async (tx) => {
      // The index is what `threads()` (and every picker) reads, so it has to carry the flag too — same as
      // `markArchived`. Without it the next start would see the duplicates again and never converge.
      const index = await tx.doc(AppThreadIndex);
      for (const duplicate of duplicates) {
        const entry = index.threads[duplicate.conversationId];
        if (entry) entry.archived = true;
        const doc = await tx.doc(AppThread, conversationIdOf(duplicate.conversationId));
        doc.archived = true;
      }
    }, this.background);
    // 文档提交之后再写表（P-b）：两步之间崩溃，下一次启动的 `reconcileThreadIndex()` 用文档补回来。
    setThreadIndexArchived(
      this.db,
      duplicates.map((duplicate) => duplicate.conversationId),
      true,
    );
    return { archived: duplicates.length };
  }

  /** Every thread this process knows, newest first. P-b（D178）：读 `bot.db` 的 `thread_index`，不再快照文档。 */
  async threads(): Promise<ThreadSummary[]> {
    const entries = threadIndexRows(this.db);
    this.botIds.clear();
    for (const entry of entries) this.botIds.set(entry.conversationId, entry.botId);
    return entries;
  }

  /** One thread by primary key — the `GET /api/threads/:id` path, once per request. */
  async thread(conversationId: string): Promise<ThreadSummary | undefined> {
    return threadIndexRow(this.db, conversationId);
  }

  /**
   * The bot's live dm row **without creating one** (R-07 / D198): an `activity` event fired by a work-order status
   * change needs that bot's unread row, and the bot may never have talked. Same pick as {@link openDmThread} — of
   * the live dms, the oldest (duplicates are archived at boot, so in practice there is exactly one).
   */
  async dmThread(botId: string): Promise<ThreadSummary | undefined> {
    const [existing] = threadIndexRows(this.db, { botId, kind: 'dm', archived: false }).sort(
      (a, b) => a.createdAt - b.createdAt,
    );
    return existing;
  }

  /**
   * The owning bot of a thread, read synchronously from the cache `threads()` fills. `undefined` until the
   * index has been read once (or when the conversation is not in it) — callers must treat that as unknown.
   */
  botIdOf(conversationId: string): string | undefined {
    return this.botIds.get(conversationId) || undefined;
  }

  /**
   * Conversations created before the `conversationCreated` hook existed have no `app.thread` doc, so
   * `liveFrom()` cannot resolve their bot and the context window stays unknown. Write the identity from the
   * thread index for the ones that are missing it.
   *
   * Idempotent and additive: an existing doc with a `botId` is never touched, and a thread the index does
   * not know is skipped (nothing to write). The agent state is left alone on purpose — reconfiguring it here
   * would change an old conversation's model at boot.
   */
  async backfillThreadDocs(): Promise<{ written: number }> {
    const threads = await this.threads();
    const missing: ThreadSummary[] = [];
    for (const entry of threads) {
      if (!entry.botId) continue;
      const doc = await this.harness.snapshot(AppThread, conversationIdOf(entry.conversationId), this.background);
      if (doc?.botId) continue;
      missing.push(entry);
    }
    if (missing.length === 0) return { written: 0 };

    const written = await this.harness.commit(async (tx) => {
      let count = 0;
      for (const entry of missing) {
        const doc = await tx.doc(AppThread, conversationIdOf(entry.conversationId));
        if (doc.botId) continue;
        const bot = this.store.getBot(entry.botId);
        if (!bot) continue;
        doc.botId = bot.id;
        doc.kind = entry.kind;
        doc.taskId = entry.taskId ?? '';
        doc.title = entry.title || bot.name;
        doc.depth = entry.depth ?? 0;
        doc.createdAt = entry.createdAt || Date.now();
        doc.archived = entry.archived ?? false;
        count += 1;
      }
      return count;
    }, this.background);
    return { written };
  }

  async markArchived(conversationId: string, archived: boolean): Promise<void> {
    await this.harness.commit(async (tx) => {
      const index = await tx.doc(AppThreadIndex);
      const entry = index.threads[conversationId];
      if (entry) entry.archived = archived;
      const doc = await tx.doc(AppThread, conversationIdOf(conversationId));
      doc.archived = archived;
    }, this.background);
    // 文档提交之后再写表（P-b）：两步之间崩溃，下一次启动的 `reconcileThreadIndex()` 用文档补回来。
    setThreadIndexArchived(this.db, [conversationId], archived);
  }

  /**
   * Hide the **unreferenced** legacy task-owned threads plus everything archived: M1 moved work into each bot's dm,
   * so an old `kind: 'task'` thread is dead weight in every list and picker.
   *
   * A task thread a board row, a subagent run, or a cron worker still points at is not legacy (D131). Archiving
   * those would break the work on the first restart — the index entry is what `botIdOf()` and the detail view
   * resolve through.
   *
   * pi-durable has no conversation delete, only archive, so "hide" means: drop the index entry (nothing can
   * list or resolve it any more) and best-effort mark its thread doc archived. The runtime rows stay in
   * storage — they cannot be removed safely, and without an index entry nothing reaches them.
   *
   * Idempotent: the second call finds no archivable `kind: 'task'` entry and returns `{ hidden: 0 }`.
   */
  async hideLegacyTaskThreads(): Promise<{ hidden: number }> {
    const referenced = this.referencedTaskConversations();
    // P-b（D178）：候选行从 `thread_index` 里读（`WHERE kind = 'task'`），不再快照整份索引再在 JS 里过滤。
    const legacy = threadIndexRows(this.db, { kind: 'task' }).filter(
      (entry) => !referenced.has(entry.conversationId),
    );
    if (legacy.length === 0) return { hidden: 0 };

    // Removing the entries is the part that must stick, so it gets its own commit. Only `kind: 'task'`
    // reaches this list, never a dm.
    const hidden = await this.harness.commit(async (tx) => {
      const doc = await tx.doc(AppThreadIndex);
      let removed = 0;
      for (const entry of legacy) {
        if (!doc.threads[entry.conversationId]) continue;
        delete doc.threads[entry.conversationId];
        removed += 1;
      }
      return removed;
    }, this.background);
    // 文档提交之后再写表（P-b）：两步之间崩溃，下一次启动的 `hideLegacyTaskThreads()`（先 reconcile）会再
    // 看到这些行并把它们清掉——孤儿行只可能是 `kind = 'task'`，在侧栏与 `botIdOf()` 上都不可见。
    if (hidden > 0) deleteThreadIndexRows(this.db, legacy.map((entry) => entry.conversationId));

    // Archiving is a courtesy for anyone reading the docs directly; a failure here must not undo the
    // index removal, so it is a separate commit with its own guard.
    if (hidden > 0) {
      try {
        await this.harness.commit(async (tx) => {
          for (const entry of legacy) {
            const doc = await tx.doc(AppThread, conversationIdOf(entry.conversationId));
            doc.archived = true;
          }
        }, this.background);
      } catch {
        // Ignored on purpose: the threads are already hidden from every list and lookup.
      }
    }

    return { hidden };
  }

  /**
   * Re-freeze the memory snapshot — **and the volatile prompt facts** — for this thread.
   *
   * One of the freeze points (P-c / T-j, D168): reset, compaction after a run, a saved bot change, a user memory edit,
   * and the moment before a dispatch (D37) — never per user message (D47). It is the only path besides thread creation
   * that makes a *new* peer / machine / MCP status visible, which is exactly why the spec puts those reads here.
   */
  async refreshMemory(conversationId: string): Promise<void> {
    // P-b（D178）：身份从 `thread_index` 点条查，不再快照整份索引。
    const thread = await this.thread(conversationId);
    if (!thread) return;
    const bot = this.store.requireBot(thread.botId);
    const snapshot = this.memory.snapshot(bot);
    const facts = this.liveFacts(bot);
    const doc = await this.harness.snapshot(AppThread, conversationIdOf(conversationId), this.background);
    const threadModel = doc?.model?.provider && doc.model.modelId ? toThreadModelRef(doc.model) : undefined;
    // 一个冻结点不能把已经切到备用模型的会话改回主模型（G-8）：它写的是整个 `AgentChange`，包括模型。
    const fallback = threadModel ? undefined : this.fallbackRef(bot);
    const current = fallback
      ? await this.harness.snapshot(AgentDoc, conversationIdOf(conversationId), this.background)
      : undefined;
    const keepFallback = fallback && sameModel(current?.model, fallback) ? fallback : undefined;
    const agent = this.agentChangeFor(
      bot,
      {
        kind: thread.kind ?? 'dm',
        title: thread.title ?? bot.name,
        depth: thread.depth ?? 0,
        taskId: thread.taskId,
      },
      facts,
      threadModel ?? keepFallback,
      doc?.thinkingLevel,
    );
    await this.harness.commit(async (tx) => {
      await configure(tx, conversationIdOf(conversationId), agent);
      const memoryDoc = await tx.doc(AppMemory, conversationIdOf(conversationId));
      memoryDoc.user = snapshot.user;
      memoryDoc.bot = snapshot.bot;
      memoryDoc.takenAt = snapshot.takenAt;
      const threadDoc = await tx.doc(AppThread, conversationIdOf(conversationId));
      threadDoc.frozenPeers = facts.peers;
      threadDoc.frozenRemote = facts.remote;
      threadDoc.frozenMcp = facts.mcp ?? '';
      threadDoc.frozenAcp = facts.acp ?? '';
      threadDoc.frozenExtensions = facts.extensions ?? '';
      threadDoc.frozenAt = Date.now();
      // A reset / compaction / settings change is one of the moments the prompt changes anyway (design §4.1), so
      // this is where a skill added to the disk reaches the prompt (K-f). Nothing else re-renders it.
      await this.freezeSkillIndex(tx, conversationIdOf(conversationId), bot.id);
    }, this.background);
  }

  /**
   * Render the skills index once and write it onto this conversation's `app.skills.snapshot` (K-f).
   *
   * A directory that exists but cannot be listed keeps the **previous** text: writing `''` would drop the whole
   * section and tell the model its skills were removed, which is worse than a stale index.
   */
  private async freezeSkillIndex(tx: Tx, conversationId: ConversationId, botId: string): Promise<void> {
    const rendered = renderSkillIndex(botId);
    if (rendered.ok === false) {
      log.warn(`skills index for ${botId} could not be rendered, keeping the previous snapshot: ${rendered.reason}`);
      return;
    }
    const doc = await tx.doc(AppSkills, conversationId);
    doc.text = rendered.index.text;
    doc.count = rendered.index.count;
    doc.namesOnly = rendered.index.namesOnly;
    doc.takenAt = Date.now();
  }

  /**
   * 覆写已有会话的 `app.thread` 与 `pi.agent` 模型 / 思考等级（分身 `continueId` 续用且换模或换档，以及聊天窗口
   * 里切换模型 —— `PATCH /api/threads/:cid/agent`）。
   *
   * 返回**真正写进去**的值，不是请求值：思考档按新模型重钳（G-8），只换模型不换档时沿用会话当前的档并同样重钳。
   * 界面靠它回执「实际生效的模型 / 档位」，否则会出现「底部写着 A、`pi.agent` 里其实是 B」的错位。
   * 写 `app.thread.model` 是必须的：`refreshMemory()` 以它为准，只有它落盘了这次切换才不会被下一次冻结改回 Bot 默认。
   */
  async setThreadAgentOverrides(
    conversationId: string,
    overrides: { model?: ModelRef; thinkingLevel?: ThinkingLevel },
  ): Promise<{ model?: ModelRef; thinkingLevel?: ThinkingLevel }> {
    if (!overrides.model && overrides.thinkingLevel === undefined) return {};
    const cid = conversationIdOf(conversationId);
    const currentAgent = await this.harness.snapshot(AgentDoc, cid, this.background);
    const nextModel = overrides.model ? toThreadModelRef(overrides.model) : currentAgent?.model;
    // 没传档位时沿用会话当前档：换到一个档位更少的模型时它必须被重钳，否则 `pi.agent.thinkingLevel`
    // 写着这个模型根本不支持的档，界面上「实际用的档」又得靠第二套推算。
    const requestedThinking = overrides.thinkingLevel ?? currentAgent?.thinkingLevel;
    const nextThinking =
      requestedThinking !== undefined ? this.clampThinkingLevel(nextModel, requestedThinking) : undefined;
    await this.harness.commit(async (tx) => {
      const doc = await tx.doc(AppThread, cid);
      if (overrides.model) doc.model = toThreadModelRef(overrides.model);
      if (nextThinking !== undefined) doc.thinkingLevel = nextThinking;
      await configure(tx, cid, {
        ...(overrides.model ? { model: toThreadModelRef(overrides.model) } : {}),
        ...(nextThinking !== undefined ? { thinkingLevel: nextThinking } : {}),
      });
    }, this.background);
    const written: { model?: ModelRef; thinkingLevel?: ThinkingLevel } = {};
    if (overrides.model) written.model = { provider: overrides.model.provider, modelId: overrides.model.modelId };
    if (nextThinking !== undefined) written.thinkingLevel = nextThinking;
    return written;
  }

  /** `BACKGROUND_CONTEXT`: nothing we open is cancellable by a request. */
  private readonly background = BACKGROUND_CONTEXT;
}

function toThreadModelRef(ref: ModelRef): ThreadModelRef {
  return { provider: ref.provider, modelId: ref.modelId };
}

/** 两个模型引用指向同一个模型？（任一方缺省 = 不是。） */
function sameModel(a: ModelRef | null | undefined, b: ModelRef | null | undefined): boolean {
  if (!a || !b) return false;
  return a.provider === b.provider && a.modelId === b.modelId;
}

/**
 * 一条助手条目算不算「真正产出了内容」。
 *
 * 与界面一个口径（`live-view` 的 `isError`）：`stopReason === 'error'` 或带 `errorMessage` 的都不算 —— 一次失败
 * 也会写一条助手条目（底座先 `appendAssistant` 再标 `model_error`），把它算成「已有助手消息」会让备用模型永远切不上。
 */
function isSuccessfulAssistant(entry: EntryRecord): boolean {
  if (!AssistantEntry.is(entry)) return false;
  const messages = (entry.model ?? []) as readonly { role?: string; stopReason?: string; errorMessage?: string }[];
  return messages.some(
    (message) => message.role === 'assistant' && message.stopReason !== 'error' && !(message.errorMessage ?? '').trim(),
  );
}
