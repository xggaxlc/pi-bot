import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { BotConfig } from '../domain/types.js';
import { createLogger } from '../log.js';
import { readText } from '../util/files.js';
import type { MemoryActor, MemoryEvent } from '../contracts/memory.js';
import type { MemoryDb } from './db.js';
import type { ConsolidateBriefing } from './consolidate-state.js';
import { stripLeadingH1, MAX_BRIEFING_ITEM_CHARS } from './consolidate-prompt.js';
import type { ConsolidateOp, ConsolidatePlan } from './consolidate-prompt.js';
import { collapseOneLine } from './distill-trace.js';
import { entryBody } from './store.js';
import type { MemoryStore } from './store.js';
import { nextTopicTextWithBlock, topicHasExactBlock } from './topic-archive.js';
import {
  isUndoableMemoryOp,
  stripTopicsSection,
  undoRefusal,
  writeTargetKey,
  type UndoExpectation,
} from './undo-guard.js';

const log = createLogger('memory-consolidate');

class BatchAbortError extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

export interface RollbackBatchResult {
  ok: boolean;
  batchId: string;
  undoneEventIds: number[];
  message: string;
}

export interface ApplyConsolidateResult {
  ok: boolean;
  batchId: string;
  briefing?: ConsolidateBriefing;
  appliedCount: number;
  skippedPinnedCount: number;
  skippedStaleCount: number;
  reason?: string;
}

function makeBatchId(): string {
  return `consolidate-${crypto.randomBytes(6).toString('hex')}`;
}

function isOpPinned(op: ConsolidateOp, pinnedIndices: ReadonlySet<number>): number[] {
  if (op.action === 'add') return [];
  if (op.action === 'archive_to_topic') return op.indices.filter((idx) => pinnedIndices.has(idx));
  return pinnedIndices.has(op.index) ? [op.index] : [];
}

function eventFilePath(memory: MemoryStore, event: MemoryEvent, bot?: BotConfig): string {
  const effectiveBot = bot ?? ({ id: event.scope === 'bot' ? event.owner : '' } as BotConfig);
  const baseFile = memory.fileFor(event.scope, effectiveBot);
  const topicMatch = /^topic(?:-delete)?:(.*)$/.exec(event.op);
  if (!topicMatch) return baseFile;
  const safeName = path.basename(topicMatch[1]!).replace(/[^A-Za-z0-9\u4e00-\u9fa5._-]/g, '-');
  return path.join(path.dirname(baseFile), 'topics', safeName.endsWith('.md') ? safeName : `${safeName}.md`);
}

function targetTextMatches(target: string | undefined, current: string, expected: string): boolean {
  return target === 'l1' ? stripTopicsSection(current) === stripTopicsSection(expected) : current === expected;
}

/**
 * Roll back every mutation recorded under `batchId` atomically (pre-flight guarded, then reversed `store.undo`).
 * Refuses the whole batch if any target file was mutated afterwards or already undone, preventing partial rollback.
 */
export function rollbackConsolidationBatch(
  memory: MemoryStore,
  memoryDb: MemoryDb,
  batchId: string,
  actor: MemoryActor,
  options?: { expect?: UndoExpectation; bot?: BotConfig },
): RollbackBatchResult {
  const rawEvents = memoryDb
    .eventsByBatch(batchId)
    .filter((event) => isUndoableMemoryOp(event.op))
    .sort((a, b) => a.id - b.id);

  if (rawEvents.length === 0) {
    return { ok: false, batchId, undoneEventIds: [], message: `未找到批次 ${batchId} 的可回滚写入记录。` };
  }

  // Scope / owner verification before touching anything.
  for (const event of rawEvents) {
    if (options?.expect?.scope !== undefined && event.scope !== options.expect.scope) {
      return {
        ok: false,
        batchId,
        undoneEventIds: [],
        message: `批次 ${batchId} 包含 ${event.scope} 作用域记录，拒绝跨作用域回滚。`,
      };
    }
    if (options?.expect?.owner !== undefined && event.owner !== options.expect.owner) {
      return {
        ok: false,
        batchId,
        undoneEventIds: [],
        message: `批次 ${batchId} 不属于当前 Bot，拒绝跨 Bot 回滚。`,
      };
    }
  }

  // Group batch events by (scope, owner) to fetch the full forward ledger once per owner.
  const batchIds = new Set(rawEvents.map((e) => e.id));
  const ledgers = new Map<string, MemoryEvent[]>();
  const latestBatchByTarget = new Map<string, MemoryEvent>();
  const eventsByTarget = new Map<string, MemoryEvent[]>();

  for (const event of rawEvents) {
    const ownerKey = `${event.scope}\u0000${event.owner}`;
    if (!ledgers.has(ownerKey)) {
      ledgers.set(ownerKey, memoryDb.writeEventsSince(event.scope, event.owner, event.id));
    }
    const ledger = ledgers.get(ownerKey)!;
    const alreadyUndone = undoRefusal(event, ledger);
    if (alreadyUndone) {
      return { ok: false, batchId, undoneEventIds: [], message: alreadyUndone };
    }
    const target = writeTargetKey(event);
    if (!target) {
      return { ok: false, batchId, undoneEventIds: [], message: `事件 #${event.id} 缺少可回滚目标。` };
    }
    const targetKey = `${ownerKey}\u0000${target}`;
    latestBatchByTarget.set(targetKey, event);
    const list = eventsByTarget.get(targetKey) ?? [];
    list.push(event);
    eventsByTarget.set(targetKey, list);
  }

  // Build active-write state per target from the full forward ledger and verify no non-batch write landed after.
  for (const [targetKey, list] of eventsByTarget) {
    const [scope, owner, target] = targetKey.split('\u0000') as [MemoryEvent['scope'], string, string];
    const ownerKey = `${scope}\u0000${owner}`;
    const ledger = ledgers.get(ownerKey)!;
    const latestInBatch = latestBatchByTarget.get(targetKey)!;

    // Track undone ids inside the ledger to ignore previously undone post-batch writes.
    const undoneIds = new Set<number>();
    for (const row of ledger) {
      if (row.op === 'undo' && typeof row.undoesEventId === 'number' && row.undoesEventId > 0) {
        undoneIds.add(row.undoesEventId);
      }
    }
    const laterActive = ledger.find(
      (row) =>
        row.op !== 'undo' &&
        !undoneIds.has(row.id) &&
        !batchIds.has(row.id) &&
        row.id > latestInBatch.id &&
        writeTargetKey(row) === target,
    );
    if (laterActive) {
      return {
        ok: false,
        batchId,
        undoneEventIds: [],
        message: `批次 ${batchId} 之后目标 ${target} 又有新写入（#${laterActive.id}），拒绝整批回滚。`,
      };
    }

    // Verify disk state matches the latest batch event's `after`.
    const file = eventFilePath(memory, latestInBatch, options?.bot);
    const diskText = fs.existsSync(file) ? readText(file) : '';
    if (!targetTextMatches(target, diskText, latestInBatch.after)) {
      return {
        ok: false,
        batchId,
        undoneEventIds: [],
        message: `批次 ${batchId} 之后文件 ${target} 已被外部修改，拒绝整批回滚。`,
      };
    }

    // Verify chain continuity across consecutive batch events on the same target.
    for (let i = 1; i < list.length; i += 1) {
      const prev = list[i - 1]!;
      const curr = list[i]!;
      if (!targetTextMatches(target, curr.before, prev.after)) {
        return {
          ok: false,
          batchId,
          undoneEventIds: [],
          message: `批次 ${batchId} 内部事件链路断裂（#${prev.id} → #${curr.id}），拒绝整批回滚。`,
        };
      }
    }
  }

  // All pre-flight checks passed: undo strictly newest-first via `MemoryStore.undo`.
  const reversed = [...rawEvents].sort((a, b) => b.id - a.id);
  const undoneEventIds: number[] = [];
  for (const event of reversed) {
    const res = memory.undo(event.id, actor, { scope: event.scope, owner: event.owner }, options?.bot);
    if (!res.ok) {
      return {
        ok: false,
        batchId,
        undoneEventIds,
        message: `整批回滚在 #${event.id} 处失败（已撤销 ${undoneEventIds.length} 条）：${res.message}`,
      };
    }
    undoneEventIds.push(event.id);
  }

  return {
    ok: true,
    batchId,
    undoneEventIds,
    message: `已整批回滚 ${batchId}（共撤销 ${undoneEventIds.length} 条变更）。`,
  };
}

/** Order safe ops so space-freeing ops (`archive_to_topic`, `remove`) run before `replace` and `add`. */
function orderOps(ops: readonly ConsolidateOp[]): ConsolidateOp[] {
  const rank = (op: ConsolidateOp): number => {
    if (op.action === 'archive_to_topic') return 0;
    if (op.action === 'remove') return 1;
    if (op.action === 'replace') return 2;
    return 3;
  };
  return [...ops].sort((a, b) => rank(a) - rank(b));
}

/** Verbatim comparison of raw entries (metadata comments included): any difference means the snapshot is stale. */
function sameRawEntries(snapshot: readonly string[], current: readonly string[]): boolean {
  return snapshot.length === current.length && snapshot.every((entry, index) => entry === current[index]);
}

/**
 * Resolve a 1-based snapshot index to its verbatim raw entry. The target must still exist **exactly** in the
 * verified snapshot, so `MemoryStore.matchEntries` can only take its exact-match branch and never falls back to a
 * substring hit on an entry the model never saw.
 */
function snapshotTarget(snapshotEntries: readonly string[], verified: readonly string[], index: number): string {
  const target = snapshotEntries[index - 1];
  if (!target) throw new BatchAbortError('index_out_of_range');
  if (!verified.includes(target)) throw new BatchAbortError('stale_snapshot_target');
  return target;
}

function applyOneOp(
  op: ConsolidateOp,
  snapshotEntries: readonly string[],
  verifiedEntries: readonly string[],
  memory: MemoryStore,
  bot: BotConfig,
  actor: MemoryActor,
): 'applied' | 'noop' {
  if (op.action === 'add') {
    const before = memory.read('bot', bot);
    const res = memory.apply('bot', { action: 'add', content: op.content }, bot, actor);
    if (!res.ok) throw new BatchAbortError(`store_rejected:${res.message}`);
    // Duplicate add: the store answers ok without writing a file or an event — nothing landed.
    return res.view.text === before.text ? 'noop' : 'applied';
  }

  if (op.action === 'remove') {
    const target = snapshotTarget(snapshotEntries, verifiedEntries, op.index);
    const res = memory.apply('bot', { action: 'remove', oldText: target }, bot, actor);
    if (!res.ok) throw new BatchAbortError(`store_rejected:${res.message}`);
    return 'applied';
  }

  if (op.action === 'replace') {
    const target = snapshotTarget(snapshotEntries, verifiedEntries, op.index);
    if (entryBody(target) === op.content.trim()) return 'noop';
    const res = memory.apply('bot', { action: 'replace', oldText: target, content: op.content }, bot, actor);
    if (!res.ok) throw new BatchAbortError(`store_rejected:${res.message}`);
    return 'applied';
  }

  const cleanBody = stripLeadingH1(op.content);
  if (!cleanBody) throw new BatchAbortError('empty_content');
  const targetEntries = op.indices.map((idx) => snapshotTarget(snapshotEntries, verifiedEntries, idx));

  const existingTopic = memory.readTopic('bot', op.topic, bot);
  // Dedupe only on a whole archive block: a substring match would treat a longer block
  // (`- 超时设为 3 秒时发生误报`) as holding a shorter fact (`- 超时设为 3 秒`) and then drop the L1 original (#1290).
  const nextTopicText = nextTopicTextWithBlock(existingTopic, op.title, cleanBody);

  // Topic already holds this exact block: skip the write so no `before === after` no-op event is recorded.
  if (nextTopicText !== existingTopic) {
    const topicRes = memory.writeTopic('bot', op.topic, nextTopicText, bot, actor);
    if (!topicRes.ok) throw new BatchAbortError(`store_rejected:${topicRes.message}`);
  }

  // The L1 originals may only go once the topic is confirmed to hold this exact block: an unconfirmed write
  // aborts the batch (rolling everything back) instead of losing the only complete copy.
  if (!topicHasExactBlock(memory.readTopic('bot', op.topic, bot), cleanBody)) {
    throw new BatchAbortError('topic_archive_unconfirmed');
  }

  for (const oldText of targetEntries) {
    const rmRes = memory.apply('bot', { action: 'remove', oldText }, bot, actor);
    if (!rmRes.ok) throw new BatchAbortError(`store_rejected:${rmRes.message}`);
  }

  if (op.summary) {
    const sumRes = memory.apply('bot', { action: 'add', content: op.summary }, bot, actor);
    if (!sumRes.ok) throw new BatchAbortError(`store_rejected:${sumRes.message}`);
  }
  return 'applied';
}

/** Describe one landed op when the model's briefing list cannot be trusted positionally. */
function describeExecutedOp(op: ConsolidateOp, snapshotEntries: readonly string[]): string {
  if (op.action === 'remove') {
    const target = snapshotEntries[op.index - 1];
    return collapseOneLine(target ? entryBody(target) : `条目[${op.index}]`, MAX_BRIEFING_ITEM_CHARS);
  }
  if (op.action === 'archive_to_topic') {
    return collapseOneLine(`${op.title}（${op.topic}）`, MAX_BRIEFING_ITEM_CHARS);
  }
  return collapseOneLine(op.content, MAX_BRIEFING_ITEM_CHARS);
}

/**
 * Build one briefing stat list from the ops that actually landed. Model descriptions are positional to the ops
 * of that action in plan order, so they are only trusted when the model listed exactly one item per op; a
 * missing/partial/oversized list falls back to describing each landed op from its own data (issue #1292).
 */
function briefingItemsFor(input: {
  planOps: readonly ConsolidateOp[];
  modelItems: readonly string[];
  executedOps: ReadonlySet<ConsolidateOp>;
  snapshotEntries: readonly string[];
}): string[] {
  const { planOps, modelItems, executedOps, snapshotEntries } = input;
  const aligned = modelItems.length === planOps.length ? modelItems : [];
  const items: string[] = [];
  planOps.forEach((op, ordinal) => {
    if (!executedOps.has(op)) return;
    items.push(aligned[ordinal] ?? describeExecutedOp(op, snapshotEntries));
  });
  return items;
}

/**
 * Apply a validated `ConsolidatePlan` to `bot` scope only via `MemoryStore` (`source: 'flush'`, one shared `batchId`).
 * Before writing, the live raw entries are re-read and compared verbatim with `snapshotEntries`: if the snapshot went
 * stale (user edit/pin/add/delete during the model wait), every op is skipped with zero writes and the conflict lands
 * in `briefing.pendingConflicts` (`skippedStaleCount`). Targets only ever match their verbatim snapshot entry, never a
 * substring. Pinned entries are skipped and recorded in `briefing.pendingConflicts`; unchanged `replace` ops and
 * duplicate `add` ops are no-ops (no write, no event, not counted). Briefing stats are derived from the ops that
 * actually landed, so a missing model description can never hide or invent work. Any write failure triggers a full
 * rollback.
 */
export function applyConsolidatePlan(input: {
  plan: ConsolidatePlan;
  snapshotEntries: readonly string[];
  pinnedIndices: ReadonlySet<number>;
  memory: MemoryStore;
  memoryDb: MemoryDb;
  bot: BotConfig;
  now: number;
}): ApplyConsolidateResult {
  const { plan, snapshotEntries, pinnedIndices, memory, memoryDb, bot, now } = input;
  const batchId = makeBatchId();
  const actor: MemoryActor = { botId: bot.id, conversationId: null, source: 'flush' };

  // The model call waited; re-read the live raw entries (metadata comments included) and compare verbatim with
  // the snapshot the plan was computed from. Any edit/pin/add/delete in between means old indices and old
  // targets are no longer trustworthy: skip every op without writing or emitting memory_events, and report it.
  const currentEntries = memory.entriesRaw('bot', bot);
  const snapshotStale = !sameRawEntries(snapshotEntries, currentEntries);
  const pendingConflicts = [...plan.briefing.pendingConflicts];

  if (snapshotStale && plan.ops.length > 0) {
    pendingConflicts.push(
      `快照已过期：模型等待期间记忆已被修改（快照 ${snapshotEntries.length} 条 → 当前 ${currentEntries.length} 条），` +
        `已跳过本次全部 ${plan.ops.length} 个操作，未改动用户最新内容，请人工确认冲突。`,
    );
    log.warn(
      `consolidation snapshot stale for bot ${bot.id} (${snapshotEntries.length} → ${currentEntries.length} entries); ` +
        `skipping ${plan.ops.length} op(s)`,
    );
    const briefing: ConsolidateBriefing = {
      batchId,
      botId: bot.id,
      at: now,
      summary: plan.briefing.summary,
      added: [],
      merged: [],
      promoted: [],
      archived: [],
      removed: [],
      pendingConflicts,
      skillSuggestions: plan.briefing.skillSuggestions,
      eventIds: [],
    };
    return { ok: true, batchId, briefing, appliedCount: 0, skippedPinnedCount: 0, skippedStaleCount: plan.ops.length };
  }

  const safeOps: ConsolidateOp[] = [];

  const planOpsByAction: Record<ConsolidateOp['action'], ConsolidateOp[]> = {
    add: [],
    replace: [],
    remove: [],
    archive_to_topic: [],
  };
  for (const op of plan.ops) planOpsByAction[op.action].push(op);
  const executedOps = new Set<ConsolidateOp>();
  let skippedPinnedCount = 0;

  for (const op of orderOps(plan.ops)) {
    const pinnedHits = isOpPinned(op, pinnedIndices);
    if (pinnedHits.length > 0) {
      skippedPinnedCount += 1;
      pendingConflicts.push(
        `已跳过受保护(pin)条目 [${pinnedHits.join(', ')}] 的 ${op.action} 操作，请人工确认冲突。`,
      );
      continue;
    }
    safeOps.push(op);
  }

  let appliedCount = 0;
  try {
    memory.withBatch(batchId, () => {
      for (const op of safeOps) {
        const outcome = applyOneOp(op, snapshotEntries, currentEntries, memory, bot, actor);
        if (outcome === 'noop') {
          if (op.action === 'replace') {
            pendingConflicts.push(`已跳过内容未变化的 replace 操作（条目 [${op.index}]），记忆未改动。`);
          }
          continue;
        }
        appliedCount += 1;
        executedOps.add(op);
      }
    });
  } catch (error) {
    const reason = error instanceof BatchAbortError ? error.reason : `write_exception:${error instanceof Error ? error.message : String(error)}`;
    try {
      const rollback = rollbackConsolidationBatch(memory, memoryDb, batchId, actor, {
        expect: { scope: 'bot', owner: bot.id },
        bot,
      });
      if (!rollback.ok && memoryDb.eventsByBatch(batchId).length > 0) {
        log.warn(`rollback after failed consolidation ${batchId} incomplete: ${rollback.message}`);
      }
    } catch (rollbackError) {
      log.warn(`rollback after failed consolidation ${batchId} threw`, rollbackError);
    }
    return { ok: false, batchId, appliedCount: 0, skippedPinnedCount, skippedStaleCount: 0, reason };
  }

  const eventIds = memoryDb
    .eventsByBatch(batchId)
    .map((event) => event.id)
    .sort((a, b) => a - b);

  // `promoted` is a free-form list (no per-op correspondence), so it cannot be aligned to ops: keep the
  // model's items whenever an add/replace actually landed, and never claim promotions when none did.
  const promotedAny = [...planOpsByAction.add, ...planOpsByAction.replace].some((op) => executedOps.has(op));

  const briefing: ConsolidateBriefing = {
    batchId,
    botId: bot.id,
    at: now,
    summary: plan.briefing.summary,
    added: briefingItemsFor({
      planOps: planOpsByAction.add,
      modelItems: plan.briefing.added,
      executedOps,
      snapshotEntries,
    }),
    merged: briefingItemsFor({
      planOps: planOpsByAction.replace,
      modelItems: plan.briefing.merged,
      executedOps,
      snapshotEntries,
    }),
    promoted: promotedAny ? plan.briefing.promoted : [],
    archived: briefingItemsFor({
      planOps: planOpsByAction.archive_to_topic,
      modelItems: plan.briefing.archived,
      executedOps,
      snapshotEntries,
    }),
    removed: briefingItemsFor({
      planOps: planOpsByAction.remove,
      modelItems: plan.briefing.removed,
      executedOps,
      snapshotEntries,
    }),
    pendingConflicts,
    skillSuggestions: plan.briefing.skillSuggestions,
    eventIds,
  };

  return { ok: true, batchId, briefing, appliedCount, skippedPinnedCount, skippedStaleCount: 0 };
}
