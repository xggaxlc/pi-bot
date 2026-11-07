import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { AgentDoc, configure } from '@earendil-works/pi-durable';
import type { AgentChange, Conversation, ConversationId, Extension, Tx } from '@earendil-works/pi-durable';
import type { Harness } from '@earendil-works/pi-durable';
import { DEFAULTS } from '../config.js';
import { createLogger } from '../log.js';
import type { DomainStore } from '../domain/store.js';
import { resolvePluginIds } from '../domain/plugins.js';
import { resolveSettings } from '../domain/settings.js';
import type { PluginMeta } from '../domain/plugins.js';
import type { MemoryStore } from '../memory/store.js';
import type { BotConfig, ModelRef, ThinkingLevel, ThreadKind } from '../domain/types.js';
import { AppMemory, AppThread, AppThreadIndex } from './docs.js';
import { conversationIdOf, conversationKey } from './ids.js';
import { renderCapabilityPrompt } from './capabilities.js';

const log = createLogger('threads');

/**
 * Closing instruction for every run (D46). The `memory-guide` section already says "任务收尾最多写 1 条", but it
 * is a generic section the model skips: measured on 2026-11-07, the architect wrote 0 entries in its whole life
 * and dev wrote nothing for 13.6h while hitting new problems. So the rule is repeated here, right next to
 * "收尾给结论" — one line of prompt, no extra model round (D41: rounds are expensive).
 *
 * Deliberately not in the `kind: 'task'` branch: since M1 every task runs in the target bot's own DM
 * (`ensureDmThread`), so legacy task threads are the only ones that ever see that branch.
 */
export const CLOSING_MEMORY_INSTRUCTION =
  '- 收尾时若这次有跨任务可复用的经验（踩过的坑、硬约定、环境事实/命令），先看 `<bot-memory>` 现有条目：同主题优先用 `memory` 工具 **replace** 合并（同模块积累多条细节时归档进 `memory_files` 主题文件并删旧条），确属全新主题再 **add 1 条**；没有就跳过，不要抄交付报告。';

export interface ThreadInit {
  botId: string;
  kind: ThreadKind;
  title: string;
  taskId?: string;
  depth?: number;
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
    /**
     * Conversation ids some board row still points at (`conversationId` or `workerConversationId`). A `kind: 'task'`
     * thread in that set is live work, not legacy junk — P1 makes the worker one of those (D53).
     */
    private readonly referencedTaskConversations: () => Set<string>,
  ) {}

  /**
   * `conversationId → botId`, filled by every `threads()` read so a synchronous caller can resolve a
   * conversation's bot without waiting on the index. `liveFrom()` needs exactly that: it must stay sync.
   */
  private readonly botIds = new Map<string, string>();

  /** Plugins for this bot, resolved through global → bot. */
  extensionsFor(bot: BotConfig): Extension[] {
    const ids = resolvePluginIds({ bot, known: this.known });
    return ids
      .map((id) => this.extensions.get(id))
      .filter((extension): extension is Extension => extension !== undefined);
  }

  /** The stored agent choices for one thread. */
  agentChangeFor(bot: BotConfig, thread: { kind: ThreadKind; title: string; depth: number; taskId?: string }): AgentChange {
    const extensions = this.extensionsFor(bot);
    const model = bot.model ?? this.defaultModel();
    // 所有 Bot 拿到同一套工具：派活/改口/中止对每个 Bot 都一样。
    return {
      model,
      thinkingLevel: this.effectiveThinkingLevel(bot, model),
      extensions,
      cwd: this.store.resolveCwd(bot),
      maxTurns: this.maxTurnsFor(bot),
      instructions: this.instructionsFor(bot, thread, extensions),
    };
  }

  /**
   * The thinking level that actually reaches the model.
   *
   * A bot with no explicit level used to get a hard-coded `medium`, which models without a `medium` mapping
   * silently dropped. Now it gets the **middle** of what that model supports (so `medium` whenever it
   * exists), and every value — stored or defaulted — is clamped, so the agent doc records what the model
   * will really run at rather than what `bot.yaml` says.
   */
  private effectiveThinkingLevel(bot: BotConfig, ref: ModelRef | undefined): ThinkingLevel {
    const levels = this.supportedThinkingLevels(ref);
    const middle = levels[Math.floor((levels.length - 1) / 2)] ?? 'medium';
    return this.clampThinkingLevel(ref, bot.thinkingLevel ?? middle);
  }

  /**
   * Tool-round cap for a bot: `runtime.maxTurns` from the settings registry (global value with the bot's own
   * override on top), falling back to the built-in default only when the stored value is unusable.
   *
   * Read on every call rather than cached: `resolveSettings` is a synchronous yaml read, and a saved change
   * must apply on the next thread create/refresh without a restart. `agentChangeFor` runs only there, not
   * per request, so the two small reads are cheap.
   */
  private maxTurnsFor(bot: BotConfig): number {
    const resolved = Number(resolveSettings(bot.id).values['runtime.maxTurns']);
    return Number.isFinite(resolved) && resolved > 0 ? Math.floor(resolved) : DEFAULTS.maxTurns;
  }

  /** Everything the prompt needs beyond SOUL and memory: who you are and who your peers are. */
  /**
   * Prompt facts: who this bot is, who else exists, where it works, and what this thread is. Identity and
   * tone come from SOUL. Every bot is a peer of every other bot (see DECISIONS D21/D22).
   */
  instructionsFor(
    bot: BotConfig,
    thread: { kind: ThreadKind; title: string; depth: number; taskId?: string },
    extensions?: readonly Extension[],
  ): string {
    const exts = extensions ?? this.extensionsFor(bot);
    // 名单是全部 Bot，不按归属过滤 —— 任意两个 Bot 之间都能直接派活/发消息，列出来才看得见对方。
    const peers = this.store
      .listBots()
      .filter((member) => member.id !== bot.id)
      .map((member) => `- ${member.id}（${member.name}）`)
      .join('\n');
    const workspace = this.store.resolveCwd(bot);
    const lines = [
      `你是 ${bot.name}（id: ${bot.id}）。你的定位与说话风格由 SOUL 决定，不要假设自己是某个固定职位。`,
    ];
    if (peers) lines.push(`其他 Bot：\n${peers}`);
    lines.push(`当前工作目录：${workspace}`);
    if (thread.kind === 'task') {
      if (thread.taskId?.startsWith('sched:')) {
        lines.push(`这是一条定时任务的独立后台执行会话（${thread.taskId}，标题「${thread.title}」）。`);
        lines.push('请独立完成任务指令，并在最终回复中给出清晰、完整的结果摘要 —— 你的最终回复会自动送达主对话并唤醒你自己，不要在此会话里套娃创建或触发新的定时任务。');
      } else {
        lines.push(`这是一条任务线程（任务 #${thread.taskId ?? '?'}，标题「${thread.title}」，委派深度 ${thread.depth}）。`);
        lines.push('把这件事做完：改动前先读清楚，完成后给出可验收的结论（改了什么 / 怎么验证 / 剩余风险）。需要更多信息时说明你需要什么，不要凭空假设。');
        lines.push('后台子 Agent 优先纪律（Background-First Rule）：绝不长时间卡死主对话。凡涉及多步代码修改、运行构建与全量测试套件、深层检索或预期耗时较长的复杂工作，必须第一时间通过 continue_in_background 将剩余工作移入后台独立 worker 运行，并在前台立刻简短告知派活方（如「已转入后台执行…」）后立即结束当前轮次，严禁在前台长循环假死。');
        // 方向变更（D55）：没有版本号，靠"最新那条"和说话人身份判断。
        lines.push('如果收到新的方向变更（发起方改了要求），按最新那条执行：停掉旧方向，磁盘上已经改的部分自己判断保留还是回退，不要把废弃的旧方案做完。');
      }
    } else if (thread.kind === 'dm') {
      lines.push('这是你与用户的直接对话线程。');
      lines.push('所有 Bot 都是平级协作关系：你可以把工作分派给任何 Bot（assign_task）、给进行中的任务追加指示（message_task）、中止任务（cancel_task），也可以随时用 send_message 直接联系对方，用 report_to_user 向用户汇报。');
      lines.push('快速响应与异步委派：需要真正的工程操作（编写代码、运行命令、执行测试）时，优先通过 assign_task 拆解派发给工程 Bot 异步执行；派活后立刻给用户一个短反馈（任务编号 + 派给了谁 + 在等什么），不要在前台空转等待。');
      lines.push('你可以用 schedule_task 管理属于你自己的定时任务（支持 cron 表达式、固定间隔 every、单次定时 at，以及列表、暂停/恢复、立即执行、修改、删除）。每次定时任务在独立后台会话中运行，结束后都会自动发通知回到当前主对话唤醒你；收到「[定时任务…]」回执后，按任务目标向用户简要汇报关键结果或继续跟进，不要重复触发刚跑完的同一轮任务。');
      lines.push('后台子 Agent 优先纪律（Background-First Rule）：绝不长时间卡死主对话。多步改代码、运行测试、构建或深层检索等耗时任务，在第一轮必须直接调用 continue_in_background 转入后台子 Agent 执行（主对话已完全支持直接转后台），并在前台立刻简短告知派活方或用户（如「已转入后台执行…」）后立即结束当前轮次，严禁在前台长循环假死；不要先在前台连续读取大量代码文件，也不要为了能转后台而把本 Bot 能做的活派给同伴。短回答和反问仍然当场做完。');
      // 后台执行归执行方自己管（D54/D57/D59）。这些提示住在 dm 这一支，因为 M1 起每个任务都跑在目标 Bot 自己的 dm 里
      // —— 放在 `kind: 'task'` 那一支只有 worker 会话看得见，而 worker 既收不到 worker-done，也不需要宣布结论。
      lines.push('你自己转出去的后台执行（continue_in_background）由你负责验收：收到以「[任务 #… 后台一轮结束]」开头的消息，表示那一轮结束了、不是整个任务完成 —— 满意就 finish_task 把结论发回派活方（summary 就是对方读到的正文），不满意可以继续迭代、用 message_worker 给同一个 worker 补话。转过后台的任务只有 finish_task 会真正收尾。');
      // 转达（D60）：派活方的追加只到你的 dm，转给后台是你的事，不是重做一遍。
      lines.push('收到针对某个后台任务的追加要求（「任务 #x 的追加要求」那段话、或 message_task 的 bot 卡片）时：用 message_worker 把它转给那个任务的后台执行（连续两条只会留最新一条），不要在这个会话里把活重做一遍；只有当你自己就能结论、不需要后台继续时，才直接 finish_task。');
      lines.push('后台方向错了、或没必要让它跑完时：先 cancel_worker 停掉那一轮（任务本身不停，也不通知别人），再决定下一步 —— 换方案重开一轮、回到前台自己做、或者 finish_task 宣布失败。不要等它跑完再说。');
    }
    const capabilityPrompt = renderCapabilityPrompt(exts);
    if (capabilityPrompt) {
      lines.push(capabilityPrompt);
    }

    // 沟通风格：默认建议，写在这里而不是每个前台文案里，Bot 才能自己说出「收到了什么任务、在做什么」。
    lines.push(
      '## 沟通风格',
      '以下为默认建议，若与你的 SOUL 冲突，以 SOUL 为准。',
      '- 明确对话主体：当消息带有 `[来自系统真实用户本人]` 时，对话对象是用户本人，直接向用户交差交流，严禁对用户说“请向用户汇报”；只有收到 `[来自同伴智能体 XX 的委派任务]` 时，才作为子任务协作者输出供其向用户汇报的技术回执。',
      '- 开工先说明：接到任务或消息后，建议先用一行（不超过 30 字）说清「我理解的任务 + 第一步做什么」，再开始调用工具。不要用「好的」「收到」「正在处理」「我明白了」这类空话开场。',
      '- 收尾给结论：完成任务时直接给结果与验证方式（改了什么 / 怎么验证 / 剩余风险），不要复述「我收到了 XX 的消息」。',
      CLOSING_MEMORY_INSTRUCTION,
      '- 给同伴发消息：写结论和依据，不发确认语（「收到」「好的」）；需要对方决策时，把选项和你的推荐写清楚。',
      '- 不要复述请求：用户或同伴已经知道的上下文不必再粘贴一遍。',
      '- 语气：结论先行，少铺垫；不确定就说不确定，别用场面话填空。',
    );
    return lines.join('\n');
  }

  /** Write the thread identity (and freeze the memory snapshot) in the caller's commit. */
  async applyThread(tx: Tx, conversationId: ConversationId, init: ThreadInit): Promise<void> {
    const bot = this.store.requireBot(init.botId);
    const snapshot = this.memory.snapshot(bot);
    // 历史字段：派活深度现在由看板任务链算（D36），DM 的文档深度恒为 0，不再参与任何计算。
    const depth = init.depth ?? 0;

    const doc = await tx.doc(AppThread, conversationId);
    doc.botId = bot.id;
    doc.kind = init.kind;
    doc.taskId = init.taskId ?? '';
    doc.title = init.title;
    doc.depth = depth;
    doc.createdAt = Date.now();
    doc.archived = false;

    // Freeze the memory snapshot now: the system prompt stays stable for the whole conversation.
    const memory = await tx.doc(AppMemory, conversationId);
    memory.user = snapshot.user;
    memory.bot = snapshot.bot;
    memory.takenAt = snapshot.takenAt;

    // The stored agent choices: model, thinking level, plugins, cwd, turn cap, tool filter.
    await configure(tx, conversationId, this.agentChangeFor(bot, { ...init, depth }));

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
  }

  /**
   * Keep `pi.agent.maxTurns` in step with `runtime.maxTurns` before a run starts.
   *
   * The cap is frozen into the agent doc when a thread is created/refreshed, so a saved settings change never
   * reached an existing conversation ("改了没反应"). The check is the idempotency: `configure(tx, cid, change)`
   * takes no key, so an equal stored value means no commit at all — one doc read is the whole cost otherwise.
   * Best-effort: a failed reconfigure only warns, it must never block the run.
   */
  async ensureMaxTurns(conversationId: string): Promise<boolean> {
    try {
      const botId = this.botIdOf(conversationId) ?? (await this.thread(conversationId))?.botId;
      if (!botId) return false;
      const bot = this.store.getBot(botId);
      if (!bot) return false;
      const expected = this.maxTurnsFor(bot);
      const current = await this.harness.snapshot(AgentDoc, conversationIdOf(conversationId), this.background);
      if (current?.maxTurns === expected) return false;
      await this.harness.commit(async (tx) => {
        await configure(tx, conversationIdOf(conversationId), { maxTurns: expected });
      }, this.background);
      return true;
    } catch (error) {
      log.warn('syncing maxTurns failed', error);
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
    const index = await this.harness.snapshot(AppThreadIndex, this.background);
    const existing = Object.values(index?.threads ?? {}).find(
      (entry) => entry.botId === botId && entry.kind === 'dm' && !entry.archived,
    );
    if (existing) {
      const conversation = await this.harness.conversation(conversationIdOf(existing.conversationId), this.background);
      if (conversation) {
        // Every run starts from a dm handed out here (user send, bot message, task assignment), so this is
        // the one place that covers them all.
        await this.ensureMaxTurns(existing.conversationId);
        return conversation;
      }
    }
    return this.harness.createConversation(
      {
        ownership: { kind: 'ownerless' },
        init: (tx, id) => this.applyThread(tx, id, { botId, kind: 'dm', title: bot.name }),
      },
      this.background,
    );
  }

  /**
   * One-time cleanup for the race above (B3): a bot that ended up with more than one `kind: 'dm'` thread keeps
   * the oldest one that is not archived, and every other dm is archived — never deleted, the conversation data
   * stays readable. Idempotent: nothing is written when a bot has at most one live dm.
   */
  async archiveDuplicateDmThreads(): Promise<{ archived: number }> {
    const index = await this.harness.snapshot(AppThreadIndex, this.background);
    const entries = Object.values(index?.threads ?? {});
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
    return { archived: duplicates.length };
  }

  async threads(): Promise<ThreadSummary[]> {
    const index = await this.harness.snapshot(AppThreadIndex, this.background);
    const entries = Object.values(index?.threads ?? {});
    this.botIds.clear();
    for (const entry of entries) this.botIds.set(entry.conversationId, entry.botId);
    return entries.map((entry) => ({ ...entry, kind: entry.kind as ThreadKind })).sort((a, b) => b.createdAt - a.createdAt);
  }

  async thread(conversationId: string): Promise<ThreadSummary | undefined> {
    return (await this.threads()).find((entry) => entry.conversationId === conversationId);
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
  }

  /**
   * Hide the **unreferenced** legacy task-owned threads plus everything archived: M1 moved work into each bot's dm,
   * so an old `kind: 'task'` thread is dead weight in every list and picker.
   *
   * A task thread a board row still points at is not legacy: P1 creates one per task (`workerConversationId`) and the
   * assignment writes into it, so archiving those would break the task on the first restart — the index entry is what
   * `botIdOf()` and the task-detail view resolve through (D53).
   *
   * pi-durable has no conversation delete, only archive, so "hide" means: drop the index entry (nothing can
   * list or resolve it any more) and best-effort mark its thread doc archived. The runtime rows stay in
   * storage — they cannot be removed safely, and without an index entry nothing reaches them.
   *
   * Idempotent: the second call finds no archivable `kind: 'task'` entry and returns `{ hidden: 0 }`.
   */
  async hideLegacyTaskThreads(): Promise<{ hidden: number }> {
    const index = await this.harness.snapshot(AppThreadIndex, this.background);
    const referenced = this.referencedTaskConversations();
    const legacy = Object.values(index?.threads ?? {}).filter(
      (entry) => entry.kind === 'task' && !referenced.has(entry.conversationId),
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
   * Re-freeze the memory snapshot. Called only from the moments the prompt changes anyway (reset, compaction,
   * a settings/persona change, a user memory edit) plus just before a dispatch (D37) — never per user message (D47).
   */
  async refreshMemory(conversationId: string): Promise<void> {
    const index = await this.harness.snapshot(AppThreadIndex, this.background);
    const entry = index?.threads[conversationId];
    if (!entry) return;
    const bot = this.store.requireBot(entry.botId);
    const snapshot = this.memory.snapshot(bot);
    const thread = index?.threads[conversationId];
    const agent = this.agentChangeFor(bot, {
      kind: (thread?.kind ?? 'dm') as ThreadKind,
      title: thread?.title ?? bot.name,
      depth: thread?.depth ?? 0,
      taskId: thread?.taskId,
    });
    await this.harness.commit(async (tx) => {
      await configure(tx, conversationIdOf(conversationId), agent);
      const memoryDoc = await tx.doc(AppMemory, conversationIdOf(conversationId));
      memoryDoc.user = snapshot.user;
      memoryDoc.bot = snapshot.bot;
      memoryDoc.takenAt = snapshot.takenAt;
    }, this.background);
  }

  /** `BACKGROUND_CONTEXT`: nothing we open is cancellable by a request. */
  private readonly background = BACKGROUND_CONTEXT;
}
