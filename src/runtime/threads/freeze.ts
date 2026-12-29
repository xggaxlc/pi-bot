/** 在冻结点重写记忆快照和易变的 prompt 事实。 */

import { AgentDoc, configure } from '@earendil-works/pi-durable';
import type { ConversationId, Tx } from '@earendil-works/pi-durable';
import { AppMemory, AppSkills, AppThread } from '../../domain/docs.js';
import { conversationIdOf } from '../../domain/conversation-id.js';
import { renderSkillIndex } from '../../domain/skills-index.js';
import { log } from './shared.js';
import { toThreadModelRef, sameModel } from './types.js';
import { fallbackRef } from './fallback.js';
import { removedToolNamesForThread } from '../capabilities.js';
import { agentChangeFor } from './prompt.js';
import { thread } from './records.js';
import type { ThreadServiceState } from './internal.js';

/**
 * Re-freeze the memory snapshot — **and the volatile prompt facts** — for this thread.
 *
 * One of the freeze points (P-c / T-j, D168): reset, compaction after a run, a saved bot change, a user memory edit,
 * and the moment before a dispatch (D37) — never per user message (D47). It is the only path besides thread creation
 * that makes a *new* peer / machine / MCP status visible, which is exactly why the spec puts those reads here.
 */
export async function refreshMemory(state: ThreadServiceState, conversationId: string): Promise<void> {
  // P-b（D178）：身份从 `thread_index` 点条查，不再快照整份索引。
  const row = await thread(state, conversationId);
  if (!row) return;
  const bot = state.store.requireBot(row.botId);
  const snapshot = state.memory.snapshot(bot);
  const facts = state.liveFacts(bot);
  const doc = await state.harness.snapshot(AppThread, conversationIdOf(conversationId), state.background);
  const threadModel = doc?.model?.provider && doc.model.modelId ? toThreadModelRef(doc.model) : undefined;
  // 一个冻结点不能把已经切到备用模型的会话改回主模型（G-8）：它写的是整个 `AgentChange`，包括模型。
  const fallback = threadModel ? undefined : fallbackRef(state, bot);
  const current = fallback
    ? await state.harness.snapshot(AgentDoc, conversationIdOf(conversationId), state.background)
    : undefined;
  const keepFallback = fallback && sameModel(current?.model, fallback) ? fallback : undefined;
  const agent = agentChangeFor(
    state,
    bot,
    {
      kind: row.kind ?? 'dm',
      title: row.title ?? bot.name,
      depth: row.depth ?? 0,
      taskId: row.taskId,
      ...(typeof doc?.parentName === 'string' ? { parentName: doc.parentName.trim().toLowerCase() } : {}),
    },
    facts,
    threadModel ?? keepFallback,
    doc?.thinkingLevel,
    doc?.cwd?.trim() || undefined,
  );
  await state.harness.commit(async (tx) => {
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
    // A reset / compaction / settings change is one of the moments the prompt changes anyway, so
    // this is where a skill added to the disk reaches the prompt (K-f). Nothing else re-renders it.
    await freezeSkillIndex(state, tx, conversationIdOf(conversationId), bot.id);
  }, state.background);
}

/**
 * Render the skills index once and write it onto this conversation's `app.skills.snapshot` (K-f).
 *
 * A directory that exists but cannot be listed keeps the **previous** text: writing `''` would drop the whole
 * section and tell the model its skills were removed, which is worse than a stale index.
 */
export async function freezeSkillIndex(state: ThreadServiceState, tx: Tx, conversationId: ConversationId, botId: string): Promise<void> {
  const rendered = renderSkillIndex(botId);
  if (rendered.ok === false) {
    log.warn(`skills index for ${botId} could not be rendered, keeping the previous snapshot: ${rendered.reason}`);
    return;
  }
  const threadDoc = await tx.doc(AppThread, conversationId);
  const withoutSpawnSubagent = removedToolNamesForThread(threadDoc).includes('spawn_subagent');
  const text = withoutSpawnSubagent
    ? rendered.index.text
        .split('\n')
        .filter((line) => !line.startsWith('- subagent-coding ('))
        .join('\n')
    : rendered.index.text;
  const doc = await tx.doc(AppSkills, conversationId);
  doc.text = text;
  // 去掉 subagent-coding 整行时同步重算技能条数（前两行是固定说明，不是 `- ` 技能行）。
  doc.count = withoutSpawnSubagent && text !== rendered.index.text
    ? text.split('\n').filter((line) => line.startsWith('- ')).length
    : rendered.index.count;
  doc.namesOnly = rendered.index.namesOnly;
  doc.takenAt = Date.now();
}
