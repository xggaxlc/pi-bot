/** 建会话（写入线程身份）以及每只 Bot 唯一的 dm。 */

import { configure } from '@earendil-works/pi-durable';
import type { Conversation, ConversationId, Tx } from '@earendil-works/pi-durable';
import { AppMemory, AppThread, AppThreadIndex } from '../../domain/docs.js';
import { conversationIdOf, conversationKey } from '../../domain/conversation-id.js';
import { setThreadIndexArchived, threadIndexRows } from '../../db/thread-index.js';
import { fallbackNoteText } from '../model-fallback.js';
import { log } from './shared.js';
import { toThreadModelRef } from './types.js';
import type { ThreadInit, ThreadSummary } from './types.js';
import type { ThreadServiceInternal } from './internal.js';

/** Write the thread identity (and freeze the memory snapshot) in the caller's commit. */
export async function applyThread(
  this: ThreadServiceInternal,
  tx: Tx,
  conversationId: ConversationId,
  init: ThreadInit,
): Promise<ThreadSummary> {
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
    if (init.model) {
      doc.model = toThreadModelRef(init.model);
      const modelName = init.modelName?.trim();
      if (modelName) doc.modelName = modelName;
      else delete doc.modelName;
    }
    if (init.thinkingLevel) doc.thinkingLevel = init.thinkingLevel;
    doc.env = init.env?.trim() ?? '';
    doc.cwd = init.cwd?.trim() ?? '';
    if (init.parentName !== undefined) doc.parentName = init.parentName.trim().toLowerCase();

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
      this.agentChangeFor(
        bot,
        { ...init, depth },
        facts,
        explicitModel ?? useFallback,
        init.thinkingLevel,
        init.cwd?.trim() || undefined,
      ),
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

/** The bot's main thread, created on first use. */
export async function ensureDmThread(this: ThreadServiceInternal, botId: string): Promise<Conversation> {
    const inflight = this.dmInflight.get(botId);
    if (inflight) return inflight;
    const pending = this.openDmThread(botId).finally(() => {
      this.dmInflight.delete(botId);
    });
    this.dmInflight.set(botId, pending);
    return pending;
  }


export async function openDmThread(this: ThreadServiceInternal, botId: string): Promise<Conversation> {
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
export async function archiveDuplicateDmThreads(this: ThreadServiceInternal): Promise<{ archived: number }> {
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
