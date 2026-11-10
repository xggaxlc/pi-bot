import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { AgentDoc, configure } from '@earendil-works/pi-durable';
import type { AgentChange, Conversation, ConversationId, Extension, Tx } from '@earendil-works/pi-durable';
import type { Harness } from '@earendil-works/pi-durable';
import { DEFAULTS, PATHS } from '../config.js';
import { createLogger } from '../log.js';
import type { DomainStore } from '../domain/store.js';
import { resolvePluginIds } from '../domain/plugins.js';
import { resolveSettings } from '../domain/settings.js';
import type { PluginMeta } from '../domain/plugins.js';
import type { MemoryStore } from '../memory/store.js';
import type { BotConfig, ModelRef, ThinkingLevel, ThreadKind } from '../domain/types.js';
import { AppMemory, AppThread, AppThreadIndex } from './docs.js';
import { conversationIdOf, conversationKey } from './ids.js';
import { renderCapabilityPrompt, rigidBehaviorGuidelines } from './capabilities.js';
import { loadEnvironments, type RemoteEnvironmentConfig } from '../domain/environments.js';
import { listMcpServersStatus, sanitizeMcpToolName, type McpServerStatus } from '../plugins/mcp.js';

const log = createLogger('threads');

/** 提示词里描述「本机」时用真实平台，不要写死某个 OS：pi-bot 在 macOS / Linux 上都跑。 */
function platformLabel(): string {
  const map: Record<string, string> = { darwin: 'macOS', linux: 'Linux', win32: 'Windows' };
  return map[process.platform] ?? process.platform;
}

export function renderRemoteEnvironmentsPrompt(environments: Record<string, RemoteEnvironmentConfig>): string {
  const envList = Object.values(environments).filter((env) => env.enabled !== false);
  if (envList.length === 0) return '';

  const machineLines = envList.map((env) => {
    const desc = env.description?.trim() ? `${env.description.trim()} ` : '';
    return `- ${env.id} (${env.name}): ${desc}(默认工作目录: ${env.cwd})`;
  });

  return [
    '<remote-environments>',
    '## 远程服务器环境（Remote Environments）',
    '当前系统已接入以下全局远程机器资产。要在指定远程机器上执行操作，必须使用对应的 `remote_*` 工具并传入明确的 `machine` 参数：',
    ...machineLines,
    '',
    '指引准则：',
    `- 本地工具（bash, read, write, edit, list_dir 等）只在 pi-bot 服务所在的本机运行（当前平台：${platformLabel()}），不是远程机；要操作远程机器必须用 remote_* 工具；`,
    '- 当且仅当用户明确指示在某台远程服务器执行操作，或上下文明确要求远端时，使用对应的 remote_* 工具；',
    '- 调用 remote_* 工具必须提供明确的 machine 标识（例如 machine="dev-vps"）；',
    '- 若用户指示模糊且未指明具体机器，严禁自行猜测，先向用户提问澄清。',
    '</remote-environments>',
  ].join('\n');
}

export function renderMcpEnvironmentsPrompt(servers?: McpServerStatus[]): string {
  const list = servers ?? listMcpServersStatus();
  if (list.length === 0) return '';

  const serverLines = list.map((server) => {
    const toolList =
      server.tools.length > 0
        ? server.tools.map((t) => sanitizeMcpToolName(server.name, t.name)).join(', ')
        : '无可用工具';
    const statusNote = server.connected
      ? '已连接'
      : server.error
        ? `连接失败: ${server.error}`
        : '未连接';
    return `- ${server.name} (${server.type}, ${statusNote}): 包含工具 ${toolList}`;
  });

  return [
    '<mcp-environments>',
    '## 模型上下文协议（MCP 环境与工具）',
    '当前系统支持 Model Context Protocol (MCP)。配置文件为 `~/.pi-bot/mcp.json`，或在平台设置「MCP 服务」中图形化管理。',
    '',
    '当前可用 MCP 服务与挂载工具：',
    ...serverLines,
    '',
    '代配与维护指引：',
    '- 当用户希望接入新的 MCP 服务时，你可以直接通过读取/编辑 `~/.pi-bot/mcp.json` 协助添加，或指导用户在设置界面配置标准 command/args 或 url。',
    '</mcp-environments>',
  ].join('\n');
}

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
     * Conversation ids some board row, subagent run, or cron worker still points at. A `kind: 'task'` thread in
     * that set is live work, not legacy junk (D131).
     */
    private readonly referencedTaskConversations: () => Set<string>,
    /** Recent work-order digest for a bot's dm prompt (D131). Empty when the caller has nothing to inject. */
    private readonly recentWorkDigest: (botId: string) => string = () => '',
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
    // Resolve the working directory **once** and feed the same string to both the agent and its prompt (T-b, 08
    // §1.3): the cwd the tools run in and the "当前工作目录" line the model reads cannot disagree, because there is
    // only one lookup behind them. `workspace-rules` reads `input.agent.cwd`, so it follows the same value.
    const cwd = this.store.resolveCwd(bot);
    // 所有 Bot 拿到同一套工具：派活/改口/中止对每个 Bot 都一样。
    return {
      model,
      thinkingLevel: this.effectiveThinkingLevel(bot, model),
      extensions,
      cwd,
      maxTurns: this.maxTurnsFor(bot),
      instructions: this.instructionsFor(bot, thread, extensions, cwd),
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
    /** The cwd already resolved for this same change; recomputed only when a caller has none. */
    cwd?: string,
  ): string {
    const exts = extensions ?? this.extensionsFor(bot);
    // 名单是全部 Bot，不按归属过滤 —— 任意两个 Bot 之间都能直接派活/发消息，列出来才看得见对方。
    const peers = this.store
      .listBots()
      .filter((member) => member.id !== bot.id)
      .map((member) => `- ${member.id}（${member.name}）`)
      .join('\n');
    const workspace = cwd ?? this.store.resolveCwd(bot);
    const lines = [
      `你是 ${bot.name}（id: ${bot.id}）。你的定位与说话风格由 SOUL 决定，不要假设自己是某个固定职位。`,
    ];
    if (peers) lines.push(`其他 Bot：\n${peers}`);
    lines.push(`当前工作目录：${workspace}`);
    if (thread.kind === 'task') {
      if (thread.taskId?.startsWith('sched:')) {
        lines.push(`这是一条定时任务的独立后台执行会话（${thread.taskId}，标题「${thread.title}」）。`);
        lines.push('请独立完成任务指令；需要汇报时把结论写进最终回复——它会自动送达主对话并唤醒你自己。不要在此会话里套娃创建或触发新的定时任务，也不要开分身。');
        // 静默语义（C3/D122）：以前模型只能用占位文字表达“没事”，平台又把占位文字当正文投递出去。
        lines.push('结果汇报约定：没有需要人处理的事、一切正常时，**不要输出任何内容**（空回复即静默，平台不会投递任何消息）；一定要显式声明时，整条回复只写 `[SILENT]`。不要写“（无内容）”“按约定静默”这类占位文字。');
      } else if (thread.taskId?.startsWith('sa')) {
        lines.push(`这是你自己的私有分身（#${thread.taskId}，标题「${thread.title}」）。`);
        lines.push('按指令做完，把结论写在最后一条回复里。不要再开分身，也不要把任务派给自己。');
      } else {
        lines.push(`这是工单 #${thread.taskId ?? '?'} 的专属会话（标题「${thread.title}」，委派深度 ${thread.depth}）。`);
        lines.push('你就是接单的 Bot，在这里执行这张工单。回合结束即交付：把结论写在最后一条回复里，不要另调结束工具。');
        lines.push('耗时或可并行的子工作用 spawn_subagent 交给私有分身；分身跑完会回到这个会话。不要把任务派给自己。');
      }
    } else if (thread.kind === 'dm') {
      lines.push('这是你与用户的直接对话线程。');
      lines.push('所有 Bot 都是平级协作关系。');
      lines.push('三件事不要混：send_message 是单向传话，对方的回复不会自动回来；assign_task 派正式工单，对方在工单会话里做完会自动把结果送回这里；spawn_subagent 是你自己的私有分身，用来并行或脱身，跑完自动回到这个会话，别的 Bot 看不见也指挥不了。');
      lines.push('短问答当场答复。多步、写代码、跑测试这类会卡住主窗口的活，用 spawn_subagent 转到后台，对用户说一句「已转到后台，完成后会回来」，然后停止。');
      const digest = this.recentWorkDigest(bot.id);
      if (digest) lines.push(digest);
    }
    const capabilityPrompt = renderCapabilityPrompt(exts);
    if (capabilityPrompt) {
      lines.push(capabilityPrompt);
      lines.push(rigidBehaviorGuidelines(PATHS.data));
    }
    // Only shown when the tool is actually registered: a bot without `bot-comm` must not be told to use it.
    if (exts.some((ext) => (ext.tools ?? []).some((tool) => tool?.name === 'send_file'))) {
      lines.push(
        '## 投递文件',
        '- 要让用户看到图或文件（截图、生成的报告、日志、压缩包），用 send_file 投递；一次一个，只写进当前会话（用户 DM 或任务 / 定时任务的 worker 会话）。',
        '- 投递成功后才能在回复里说「上图 / 附件 / 截图见上」；工具报错就是没发出去（会话里什么都没有），先解决原因或如实告诉用户，不要说已经发了。',
      );
    }

    const envs = loadEnvironments();
    const remoteEnvPrompt = renderRemoteEnvironmentsPrompt(envs);
    if (remoteEnvPrompt) {
      lines.push(remoteEnvPrompt);
    }

    const mcpPrompt = renderMcpEnvironmentsPrompt();
    if (mcpPrompt) {
      lines.push(mcpPrompt);
    }

    // 沟通风格：默认建议，写在这里而不是每个前台文案里，Bot 才能自己说出「收到了什么任务、在做什么」。
    lines.push(
      '## 对话对象',
      '- 消息带 `[来自系统真实用户本人]` = 用户本人在跟你说话，直接向他交差；带 `[来自同伴智能体 XX 的委派任务]` = 同伴派的活，输出可供其转述的技术回执。',
      '说话方式、汇报格式、工作流程都由 SOUL 决定，这里不预设。',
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
   * Keep the stored agent choices in step with the bot's **current** configuration before a run starts.
   *
   * Three values freeze into the agent doc when a thread is created/refreshed, and each of them used to drift:
   * `pi.agent.maxTurns` (a saved `runtime.maxTurns` never reached an existing conversation — "改了没反应"),
   * `pi.agent.cwd` (set once, at create) and `instructions` (recomputed on every call, so its "当前工作目录" line could
   * name a directory the agent was not actually in — 08 §1.3, T-b). They are now compared and reconfigured **together**
   * from one `agentChangeFor` call, so the line the model reads is the cwd its tools run in, and `workspace-rules`
   * (which reads `input.agent.cwd`) reads the same directory.
   *
   * When a change takes effect: mounting or changing a bot's workspace (or its maxTurns, or anything else inside
   * instructions) applies at the **next run start** — the next `ensureDmThread`, the next message on a thread opened
   * by id, the next work-order message — never mid-run, and without recreating the conversation or restarting the
   * process. That is the contract `runtime.maxTurns` already had, now extended to the cwd.
   *
   * The check is the idempotency: `configure(tx, cid, change)` takes no key, so equal stored values mean no commit
   * at all — one doc read is the whole cost otherwise. Best-effort: a failed reconfigure only warns, it must never
   * block the run.
   */
  async ensureAgentChange(conversationId: string): Promise<boolean> {
    try {
      const botId = this.botIdOf(conversationId) ?? (await this.thread(conversationId))?.botId;
      if (!botId) return false;
      const bot = this.store.getBot(botId);
      if (!bot) return false;
      const thread = (await this.harness.snapshot(AppThreadIndex, this.background))?.threads[conversationId];
      const change = this.agentChangeFor(bot, {
        kind: (thread?.kind ?? 'dm') as ThreadKind,
        title: thread?.title ?? bot.name,
        depth: thread?.depth ?? 0,
        taskId: thread?.taskId,
      });
      const expected = { cwd: change.cwd, maxTurns: change.maxTurns, instructions: change.instructions };
      const current = await this.harness.snapshot(AgentDoc, conversationIdOf(conversationId), this.background);
      const stale = current?.cwd !== expected.cwd;
      const turnsStale = current?.maxTurns !== expected.maxTurns;
      const instructionsStale = current?.instructions !== expected.instructions;
      if (!stale && !turnsStale && !instructionsStale) return false;
      await this.harness.commit(async (tx) => {
        await configure(tx, conversationIdOf(conversationId), expected);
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
    const index = await this.harness.snapshot(AppThreadIndex, this.background);
    const existing = Object.values(index?.threads ?? {}).find(
      (entry) => entry.botId === botId && entry.kind === 'dm' && !entry.archived,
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
