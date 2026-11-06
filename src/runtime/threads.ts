import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { AgentDoc, configure } from '@earendil-works/pi-durable';
import type { AgentChange, Conversation, ConversationId, Extension, ToolRegistration, Tx } from '@earendil-works/pi-durable';
import type { Harness } from '@earendil-works/pi-durable';
import { DEFAULTS } from '../config.js';
import { createLogger } from '../log.js';
import type { DomainStore } from '../domain/store.js';
import { resolvePluginIds } from '../domain/plugins.js';
import { resolveSettings } from '../domain/settings.js';
import type { PluginMeta } from '../domain/plugins.js';
import type { MemoryStore } from '../memory/store.js';
import type { BotConfig, ModelRef, TeamConfig, ThreadKind } from '../domain/types.js';
import { AppMemory, AppThread, AppThreadIndex } from './docs.js';
import { conversationIdOf, conversationKey } from './ids.js';
import { LEAD_ONLY_TOOLS } from '../plugins/index.js';

const log = createLogger('threads');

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
  teamId: string;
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
  ) {}

  /**
   * `conversationId → botId`, filled by every `threads()` read so a synchronous caller can resolve a
   * conversation's bot without waiting on the index. `liveFrom()` needs exactly that: it must stay sync.
   */
  private readonly botIds = new Map<string, string>();

  /** Plugins for this bot, resolved through global → team → bot. */
  extensionsFor(bot: BotConfig, team?: TeamConfig): Extension[] {
    const ids = resolvePluginIds({ bot, team, known: this.known });
    return ids
      .map((id) => this.extensions.get(id))
      .filter((extension): extension is Extension => extension !== undefined);
  }

  /** The stored agent choices for one thread. */
  agentChangeFor(bot: BotConfig, team: TeamConfig | undefined, thread: { kind: ThreadKind; title: string; depth: number; taskId?: string }): AgentChange {
    const extensions = this.extensionsFor(bot, team);
    const isLead = team ? team.lead === bot.id : true;
    const memberTools: ToolRegistration[] = [];
    if (!isLead) {
      const teamComm = this.extensions.get('team-comm');
      for (const tool of teamComm?.tools ?? []) {
        if (LEAD_ONLY_TOOLS.includes(tool.name)) memberTools.push(tool);
      }
    }
    return {
      model: bot.model ?? this.defaultModel(),
      thinkingLevel: bot.thinkingLevel ?? 'medium',
      extensions,
      cwd: this.store.resolveCwd(bot),
      maxTurns: this.maxTurnsFor(bot),
      modelTools: memberTools.length > 0 ? { remove: memberTools } : undefined,
      instructions: this.instructionsFor(bot, team, thread),
    };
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

  /** Everything the prompt needs beyond SOUL/team brief/memory: who you are and who your peers are. */
  private instructionsFor(bot: BotConfig, team: TeamConfig | undefined, thread: { kind: ThreadKind; title: string; depth: number; taskId?: string }): string {
    const members = team ? this.store.botsInTeam(team.id) : [];
    const peers = members
      .filter((member) => member.id !== bot.id)
      // 成员只列事实（id / 名字）：职位由用户自己设定，「可把工作分派给你」是能力说明，不是称呼。
      .map((member) => `- ${member.id}（${member.name}）${team?.lead === member.id ? '（可把工作分派给你）' : ''}`)
      .join('\n');
    const dispatcher = team && team.lead !== bot.id ? members.find((member) => member.id === team.lead) : undefined;
    const workspace = this.store.resolveCwd(bot);
    const lines = [
      `你是 ${bot.name}（id: ${bot.id}）。你的定位与说话风格由 SOUL 决定，不要假设自己是某个固定职位。`,
      team ? `你属于团队「${team.name}」（id: ${team.id}）。` : '你是一个独立 Bot，不属于任何 Team。',
    ];
    if (peers) lines.push(`团队其他成员：\n${peers}`);
    lines.push(`当前工作目录：${workspace}`);
    if (thread.kind === 'task') {
      lines.push(`这是一条任务线程（任务 #${thread.taskId ?? '?'}，标题「${thread.title}」，委派深度 ${thread.depth}）。`);
      lines.push('把这件事做完：改动前先读清楚，完成后给出可验收的结论（改了什么 / 怎么验证 / 剩余风险）。需要更多信息时说明你需要什么，不要凭空假设。');
    } else if (thread.kind === 'dm') {
      lines.push('这是你与用户的直接对话线程。');
      if (team && team.lead === bot.id) {
        lines.push('你可以把工作分派给团队里的其他 Bot（assign_task）、给进行中的任务追加指示（message_task）、中止任务（cancel_task）。派活后先给用户一句简短反馈，不要空等；对方完成后结果会以 followUp 回到这里。');
      } else if (team) {
        lines.push(`分派工作的权限在 ${dispatcher?.name ?? '另一位 Bot'}（id: ${team.lead}）手里；需要协调时用 send_message 发给它。`);
      }
      if (team) {
        lines.push('你可以用 send_message 给任何 Bot 发消息，用 report_to_user 向用户汇报。');
      }
    }
    // 沟通风格：默认建议，写在这里而不是每个前台文案里，Bot 才能自己说出「收到了什么任务、在做什么」。
    lines.push(
      '## 沟通风格',
      '以下为默认建议，若与你的 SOUL 冲突，以 SOUL 为准。',
      '- 开工先说明：接到任务或消息后，建议先用一行（不超过 30 字）说清「我理解的任务 + 第一步做什么」，再开始调用工具。不要用「好的」「收到」「正在处理」「我明白了」这类空话开场。',
      '- 收尾给结论：完成任务时直接给结果与验证方式（改了什么 / 怎么验证 / 剩余风险），不要复述「我收到了 XX 的消息」。',
      '- 给同伴发消息：写结论和依据，不发确认语（「收到」「好的」）；需要对方决策时，把选项和你的推荐写清楚。',
      '- 不要复述请求：用户或同伴已经知道的上下文不必再粘贴一遍。',
      '- 语气：结论先行，少铺垫；不确定就说不确定，别用场面话填空。',
    );
    return lines.join('\n');
  }

  /** Write the thread identity (and freeze the memory snapshot) in the caller's commit. */
  async applyThread(tx: Tx, conversationId: ConversationId, init: ThreadInit): Promise<void> {
    const bot = this.store.requireBot(init.botId);
    const team = bot.team ? this.store.getTeam(bot.team) : undefined;
    const snapshot = this.memory.snapshot(bot, team);
    const depth = init.depth ?? 0;

    const doc = await tx.doc(AppThread, conversationId);
    doc.botId = bot.id;
    doc.teamId = team?.id ?? '';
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
    memory.team = snapshot.team;
    memory.takenAt = snapshot.takenAt;

    // The stored agent choices: model, thinking level, plugins, cwd, turn cap, tool filter.
    await configure(tx, conversationId, this.agentChangeFor(bot, team, { ...init, depth }));

    // Seed the sync cache too: a conversation created in this process is resolvable immediately.
    this.botIds.set(conversationKey(conversationId), bot.id);

    const index = await tx.doc(AppThreadIndex);
    index.threads[conversationKey(conversationId)] = {
      conversationId: conversationKey(conversationId),
      botId: bot.id,
      teamId: team?.id ?? '',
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

  /** The bot's main thread, created on first use. */
  async ensureDmThread(botId: string): Promise<Conversation> {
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
        const team = bot.team ? this.store.getTeam(bot.team) : undefined;
        doc.botId = bot.id;
        doc.teamId = team?.id ?? '';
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
   * Hide the legacy task-owned threads plus everything archived: M1 moved work into each bot's dm, so a
   * `kind: 'task'` thread is dead weight in every list and picker.
   *
   * pi-durable has no conversation delete, only archive, so "hide" means: drop the index entry (nothing can
   * list or resolve it any more) and best-effort mark its thread doc archived. The runtime rows stay in
   * storage — they cannot be removed safely, and without an index entry nothing reaches them.
   *
   * Idempotent: the second call finds no `kind: 'task'` entry and returns `{ hidden: 0 }`.
   */
  async hideLegacyTaskThreads(): Promise<{ hidden: number }> {
    const index = await this.harness.snapshot(AppThreadIndex, this.background);
    const legacy = Object.values(index?.threads ?? {}).filter((entry) => entry.kind === 'task');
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

  /** Re-apply the agent (model, plugins, cwd, caps) and the memory snapshot to an existing thread. */
  async refresh(conversationId: string): Promise<void> {
    await this.refreshMemory(conversationId);
  }

  /** Refresh the frozen memory snapshot, so the next request sees newer memory. */
  async refreshMemory(conversationId: string): Promise<void> {
    const index = await this.harness.snapshot(AppThreadIndex, this.background);
    const entry = index?.threads[conversationId];
    if (!entry) return;
    const bot = this.store.requireBot(entry.botId);
    const team = bot.team ? this.store.getTeam(bot.team) : undefined;
    const snapshot = this.memory.snapshot(bot, team);
    const thread = index?.threads[conversationId];
    const agent = this.agentChangeFor(bot, team, {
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
      memoryDoc.team = snapshot.team;
      memoryDoc.takenAt = snapshot.takenAt;
    }, this.background);
  }

  /** `BACKGROUND_CONTEXT`: nothing we open is cancellable by a request. */
  private readonly background = BACKGROUND_CONTEXT;
}
