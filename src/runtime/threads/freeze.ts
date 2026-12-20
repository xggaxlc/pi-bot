/** 在冻结点重写记忆快照和易变的 prompt 事实。 */

import { AgentDoc, configure } from '@earendil-works/pi-durable';
import type { ConversationId, Tx } from '@earendil-works/pi-durable';
import { AppMemory, AppSkills, AppThread } from '../../domain/docs.js';
import { conversationIdOf } from '../../domain/conversation-id.js';
import { renderSkillIndex } from '../../domain/skills-index.js';
import { log } from './shared.js';
import { toThreadModelRef, sameModel } from './types.js';
import type { ThreadServiceInternal } from './internal.js';

/**
 * Re-freeze the memory snapshot — **and the volatile prompt facts** — for this thread.
 *
 * One of the freeze points (P-c / T-j, D168): reset, compaction after a run, a saved bot change, a user memory edit,
 * and the moment before a dispatch (D37) — never per user message (D47). It is the only path besides thread creation
 * that makes a *new* peer / machine / MCP status visible, which is exactly why the spec puts those reads here.
 */
export async function refreshMemory(this: ThreadServiceInternal, conversationId: string): Promise<void> {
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
        ...(typeof doc?.parentName === 'string' ? { parentName: doc.parentName.trim().toLowerCase() } : {}),
      },
      facts,
      threadModel ?? keepFallback,
      doc?.thinkingLevel,
      doc?.cwd?.trim() || undefined,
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
export async function freezeSkillIndex(this: ThreadServiceInternal, tx: Tx, conversationId: ConversationId, botId: string): Promise<void> {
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
