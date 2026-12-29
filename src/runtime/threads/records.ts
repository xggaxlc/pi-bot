/** 线程目录：thread_index 与 app.thread-index 的读、补齐、归档和摘除。 */

import type { ThreadKind } from '../../domain/types.js';
import { AppThread, AppThreadIndex } from '../../domain/docs.js';
import { conversationIdOf } from '../../domain/conversation-id.js';
import {
  deleteThreadIndexRows,
  markThreadIndexPurged,
  setThreadIndexArchived,
  threadIndexRow,
  threadIndexRows,
  upsertThreadIndexRows,
} from '../../db/thread-index.js';
import { log } from './shared.js';
import type { ThreadSummary } from './types.js';
import type { ThreadServiceState } from './internal.js';

/**
 * 把刚提交的一条线程写进 `bot.db` 的 `thread_index`（P-b / D178）。**必须在写它的那次 commit 落地之后调**：
 * 文档是权威、表是派生读模型，顺序反过来就会在崩溃时留下一条谁都读不到的行。
 *
 * 失败只 warn：提交已经成功，抛错等于告诉调用方「线程没建成」；表缺行由下一次启动的
 * {@link reconcileThreadIndex} 用文档补。
 */
export function recordThread(state: ThreadServiceState, row: ThreadSummary): void {
  try {
    upsertThreadIndexRows(state.db, [row]);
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
export async function forgetThreads(
  state: ThreadServiceState,
  conversationKeys: readonly string[],
  at: number,
): Promise<{ entries: number; rows: number }> {
  if (conversationKeys.length === 0) return { entries: 0, rows: 0 };
  const keys = new Set(conversationKeys);
  let entries = 0;
  await state.harness.commit(async (tx) => {
    const index = await tx.doc(AppThreadIndex);
    for (const key of keys) {
      if (index.threads[key] === undefined) continue;
      delete index.threads[key];
      entries += 1;
    }
  }, state.background);
  return { entries, rows: markThreadIndexPurged(state.db, [...keys], at) };
}

/**
 * 启动补齐：把 `app.thread-index` 文档（写路径仍然在每次 commit 里更新它）同步进 SQL 表。
 *
 * 一次快照、336 行元数据，**不扫 entries**。表空（老库第一次升上来）就是灌一次全量；表里已经有行时这一步
 * 修的是两步写之间的崩溃窗口（缺行 / `archived` 落后）。见 `thread-index.ts` 文件头第 3 条：这里 upsert、
 * 不删行。
 */
export async function reconcileThreadIndex(state: ThreadServiceState): Promise<{ entries: number; changed: number }> {
  const index = await state.harness.snapshot(AppThreadIndex, state.background);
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
  const changed = upsertThreadIndexRows(state.db, rows);
  return { entries: rows.length, changed };
}

/** Every thread this process knows, newest first. P-b（D178）：读 `bot.db` 的 `thread_index`，不再快照文档。 */
export async function threads(state: ThreadServiceState): Promise<ThreadSummary[]> {
  const entries = threadIndexRows(state.db);
  state.botIds.clear();
  for (const entry of entries) state.botIds.set(entry.conversationId, entry.botId);
  return entries;
}

/** One thread by primary key — the `GET /api/threads/:id` path, once per request. */
export async function thread(state: ThreadServiceState, conversationId: string): Promise<ThreadSummary | undefined> {
  return threadIndexRow(state.db, conversationId);
}

/**
 * The bot's live dm row **without creating one** (R-07 / D198): an `activity` event fired by a work-order status
 * change needs that bot's unread row, and the bot may never have talked. Same pick as {@link openDmThread} — of
 * the live dms, the oldest (duplicates are archived at boot, so in practice there is exactly one).
 */
export async function dmThread(state: ThreadServiceState, botId: string): Promise<ThreadSummary | undefined> {
  const [existing] = threadIndexRows(state.db, { botId, kind: 'dm', archived: false }).sort(
    (a, b) => a.createdAt - b.createdAt,
  );
  return existing;
}

/**
 * The owning bot of a thread, read synchronously from the cache `threads()` fills. `undefined` until the
 * index has been read once (or when the conversation is not in it) — callers must treat that as unknown.
 */
export function botIdOf(state: ThreadServiceState, conversationId: string): string | undefined {
  return state.botIds.get(conversationId) || undefined;
}

/**
 * Conversations created before the `conversationCreated` hook existed have no `app.thread` doc, so
 * `liveFrom()` cannot resolve their bot and the context window stays unknown. Write the identity from the
 * thread index for the ones that are missing it.
 *
 * Idempotent and additive: an existing doc with a `botId` is never touched, and a thread the index does
 * not know is skipped (nothing to write). Conversations that no longer exist in `runtime.db` are skipped
 * (counted in `skipped`) without deleting their `thread_index` rows; real storage errors still throw.
 * The agent state is left alone on purpose — reconfiguring it here would change an old conversation's model at boot.
 */
export async function backfillThreadDocs(
  state: ThreadServiceState,
): Promise<{ written: number; skipped: number }> {
  const rows = await threads(state);
  const missing: ThreadSummary[] = [];
  for (const entry of rows) {
    if (!entry.botId) continue;
    const doc = await state.harness.snapshot(AppThread, conversationIdOf(entry.conversationId), state.background);
    if (doc?.botId) continue;
    missing.push(entry);
  }
  if (missing.length === 0) return { written: 0, skipped: 0 };

  return state.harness.commit(async (tx) => {
    let written = 0;
    let skipped = 0;
    for (const entry of missing) {
      const conversationId = conversationIdOf(entry.conversationId);
      // Check existence inside the commit so missing rows do not roll back the whole batch,
      // while genuine storage errors from `conversation()` / `doc()` propagate untouched.
      if ((await tx.conversation(conversationId)) === undefined) {
        skipped += 1;
        continue;
      }
      const doc = await tx.doc(AppThread, conversationId);
      if (doc.botId) continue;
      const bot = state.store.getBot(entry.botId);
      if (!bot) continue;
      doc.botId = bot.id;
      doc.kind = entry.kind;
      doc.taskId = entry.taskId ?? '';
      doc.title = entry.title || bot.name;
      doc.depth = entry.depth ?? 0;
      doc.createdAt = entry.createdAt || Date.now();
      doc.archived = entry.archived ?? false;
      written += 1;
    }
    return { written, skipped };
  }, state.background);
}


export async function markArchived(state: ThreadServiceState, conversationId: string, archived: boolean): Promise<void> {
  await state.harness.commit(async (tx) => {
    const index = await tx.doc(AppThreadIndex);
    const entry = index.threads[conversationId];
    if (entry) entry.archived = archived;
    const doc = await tx.doc(AppThread, conversationIdOf(conversationId));
    doc.archived = archived;
  }, state.background);
  // 文档提交之后再写表（P-b）：两步之间崩溃，下一次启动的 `reconcileThreadIndex()` 用文档补回来。
  setThreadIndexArchived(state.db, [conversationId], archived);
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
export async function hideLegacyTaskThreads(state: ThreadServiceState): Promise<{ hidden: number }> {
  const referenced = state.referencedTaskConversations();
  // P-b（D178）：候选行从 `thread_index` 里读（`WHERE kind = 'task'`），不再快照整份索引再在 JS 里过滤。
  const legacy = threadIndexRows(state.db, { kind: 'task' }).filter(
    (entry) => !referenced.has(entry.conversationId),
  );
  if (legacy.length === 0) return { hidden: 0 };

  // Removing the entries is the part that must stick, so it gets its own commit. Only `kind: 'task'`
  // reaches this list, never a dm.
  const hidden = await state.harness.commit(async (tx) => {
    const doc = await tx.doc(AppThreadIndex);
    let removed = 0;
    for (const entry of legacy) {
      if (!doc.threads[entry.conversationId]) continue;
      delete doc.threads[entry.conversationId];
      removed += 1;
    }
    return removed;
  }, state.background);
  // 文档提交之后再写表（P-b）：两步之间崩溃，下一次启动的 `hideLegacyTaskThreads()`（先 reconcile）会再
  // 看到这些行并把它们清掉——孤儿行只可能是 `kind = 'task'`，在侧栏与 `botIdOf()` 上都不可见。
  if (hidden > 0) deleteThreadIndexRows(state.db, legacy.map((entry) => entry.conversationId));

  // Archiving is a courtesy for anyone reading the docs directly; a failure here must not undo the
  // index removal, so it is a separate commit with its own guard.
  if (hidden > 0) {
    try {
      await state.harness.commit(async (tx) => {
        for (const entry of legacy) {
          const doc = await tx.doc(AppThread, conversationIdOf(entry.conversationId));
          doc.archived = true;
        }
      }, state.background);
    } catch {
      // Ignored on purpose: the threads are already hidden from every list and lookup.
    }
  }

  return { hidden };
}
