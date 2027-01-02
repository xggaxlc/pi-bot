import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Context } from '@earendil-works/chord/context';
import type { Harness } from '@earendil-works/pi-durable';
import type { BotDb } from '../db.js';
import { threadIndexRows } from '../db/thread-index.js';
import { conversationIdOf } from '../domain/conversation-id.js';
import { resolvePluginIds } from '../domain/plugins.js';
import type { DomainStore } from '../domain/store.js';
import { createLogger } from '../log.js';
import { PLUGIN_META } from '../plugins/index.js';
import { resolveMemoryConfig } from './config.js';
import type { MemoryDb } from './db.js';
import {
  defineDistillTask,
  invokeDistillModel,
  resolveReviewChatModel,
  runSingleFlightDistill,
} from './distill-trace.js';
import type { DistillDeps, DistillOutcome } from './distill-trace.js';
import {
  CONSOLIDATE_COOLDOWN_MS,
  CONSOLIDATE_FAILURE_BACKOFF_MS,
  CONSOLIDATE_PENDING_TTL_MS,
  bumpConsolidationActivity,
  canConsolidateForBot,
  clearConsolidatePending,
  clearLastConsolidateFailureAt,
  consolidateActivityKey,
  consolidateBriefingKey,
  consolidateFailureAtKey,
  consolidateLastAtKey,
  consolidatePendingKey,
  formatBriefingJournalLine,
  formatConsolidateBriefing,
  isConsolidateEnabled,
  isConsolidatePending,
  persistConsolidateBriefing,
  readConsolidationActivity,
  readLastConsolidateAt,
  readLastConsolidateBriefing,
  readLastConsolidateFailureAt,
  reduceConsolidationActivity,
  setConsolidatePendingAt,
  setLastConsolidateAt,
  setLastConsolidateFailureAt,
} from './consolidate-state.js';
import type { ConsolidateBriefing } from './consolidate-state.js';
import {
  CONSOLIDATE_MAX_OUTPUT_TOKENS,
  buildConsolidateMessages,
  displayedEntryCount,
  gatherConsolidateInputs,
  parseConsolidatePlan,
} from './consolidate-prompt.js';
import type { ConsolidateOp, ConsolidatePlan, ParsedConsolidateBriefing } from './consolidate-prompt.js';
import { applyConsolidatePlan, rollbackConsolidationBatch } from './consolidate-apply.js';
import type { ApplyConsolidateResult, RollbackBatchResult } from './consolidate-apply.js';

export {
  CONSOLIDATE_COOLDOWN_MS,
  CONSOLIDATE_FAILURE_BACKOFF_MS,
  CONSOLIDATE_MAX_OUTPUT_TOKENS,
  CONSOLIDATE_PENDING_TTL_MS,
  bumpConsolidationActivity,
  canConsolidateForBot,
  clearConsolidatePending,
  consolidateActivityKey,
  consolidateBriefingKey,
  consolidateFailureAtKey,
  consolidateLastAtKey,
  consolidatePendingKey,
  displayedEntryCount,
  formatBriefingJournalLine,
  formatConsolidateBriefing,
  gatherConsolidateInputs,
  isConsolidateEnabled,
  parseConsolidatePlan,
  persistConsolidateBriefing,
  readConsolidationActivity,
  readLastConsolidateAt,
  readLastConsolidateBriefing,
  readLastConsolidateFailureAt,
  reduceConsolidationActivity,
  rollbackConsolidationBatch,
};
export type {
  ApplyConsolidateResult,
  ConsolidateBriefing,
  ConsolidateOp,
  ConsolidatePlan,
  ParsedConsolidateBriefing,
  RollbackBatchResult,
};

const log = createLogger('memory-consolidate');

export const MEMORY_CONSOLIDATE_TASK_NAME = 'app.memory.consolidate';

export interface ConsolidateDeps extends DistillDeps {
  readonly now?: () => number;
}

export interface ConsolidateScheduleDeps {
  readonly db: BotDb;
  readonly store: DomainStore;
  readonly memoryDb: MemoryDb;
  readonly harness: () => Harness;
  readonly memoryConsolidateTask: () => ReturnType<typeof createMemoryConsolidateTask>;
  readonly now?: () => number;
}

const inFlightConsolidations = new Map<string, Promise<DistillOutcome>>();
const schedulingBots = new Set<string>();

function resolveDmConversationId(db: BotDb, botId: string, explicit?: string): string | undefined {
  if (explicit) return explicit;
  const active = threadIndexRows(db.db, { botId, kind: 'dm', archived: false })[0];
  if (active) return active.conversationId;
  return threadIndexRows(db.db, { botId, kind: 'dm' })[0]?.conversationId;
}

/**
 * Double-gate scheduler for background consolidation (`app.memory.consolidate`):
 * - `memory` plugin enabled and `config.autoReview ∈ {'flush', 'both'}`
 * - at least 24h since last successful consolidation (max once per bot per day)
 * - accumulated activity >= `config.reviewEvery` (default 8)
 * - single-flight per bot (in-memory guard + persisted pending reservation)
 */
export async function maybeScheduleMemoryConsolidate(
  deps: ConsolidateScheduleDeps,
  botId: string,
  options?: { conversationId?: string },
): Promise<boolean> {
  if (!botId || schedulingBots.has(botId) || inFlightConsolidations.has(botId)) return false;

  const bot = deps.store.getBot(botId);
  if (!bot) return false;
  if (!resolvePluginIds({ bot, known: PLUGIN_META }).includes('memory')) return false;

  const config = resolveMemoryConfig(bot);
  if (!isConsolidateEnabled(config)) return false;

  const now = (deps.now ?? Date.now)();
  const lastAt = readLastConsolidateAt(deps.memoryDb, botId);
  if (lastAt > 0 && now - lastAt < CONSOLIDATE_COOLDOWN_MS) return false;
  const lastFailureAt = readLastConsolidateFailureAt(deps.memoryDb, botId);
  if (lastFailureAt > 0 && now - lastFailureAt < CONSOLIDATE_FAILURE_BACKOFF_MS) return false;
  if (isConsolidatePending(deps.memoryDb, botId, now)) return false;

  const activity = readConsolidationActivity(deps.memoryDb, botId);
  if (activity < config.reviewEvery) return false;

  const dmConversationId = resolveDmConversationId(deps.db, botId, options?.conversationId);
  if (!dmConversationId) return false;

  schedulingBots.add(botId);
  setConsolidatePendingAt(deps.memoryDb, botId, now);
  try {
    await deps.harness().commit(
      async (tx) => {
        await tx.createTask(
          deps.memoryConsolidateTask(),
          { botId },
          {
            ownership: { kind: 'conversation' },
            conversationId: conversationIdOf(dmConversationId),
            background: true,
          },
        );
      },
      BACKGROUND_CONTEXT,
    );
    return true;
  } catch (error) {
    clearConsolidatePending(deps.memoryDb, botId);
    log.warn(`scheduling memory consolidation for bot ${botId} failed`, error);
    return false;
  } finally {
    schedulingBots.delete(botId);
  }
}

/**
 * Run automatic background consolidation for one bot's `bot`-scope memory (`MEMORY.md` + `topics/*.md`).
 * Fail-closed on invalid model output or write failures: never mutates memory or advances `lastAt` on error.
 */
export async function consolidateBotMemory(
  botId: string,
  deps: ConsolidateDeps,
  _ctx?: Context,
  signal?: AbortSignal,
): Promise<DistillOutcome> {
  return runSingleFlightDistill(inFlightConsolidations, botId, () =>
    runConsolidateBotMemory(botId, deps, signal),
  );
}

async function runConsolidateBotMemory(
  botId: string,
  deps: ConsolidateDeps,
  signal?: AbortSignal,
): Promise<DistillOutcome> {
  try {
    const bot = deps.store.getBot(botId);
    if (!bot) return { status: 'skipped', reason: 'missing_bot' };
    if (!resolvePluginIds({ bot, known: PLUGIN_META }).includes('memory')) {
      return { status: 'skipped', reason: 'plugin_disabled' };
    }

    const config = resolveMemoryConfig(bot);
    if (!isConsolidateEnabled(config)) {
      return { status: 'skipped', reason: 'auto_consolidate_off' };
    }

    const now = (deps.now ?? Date.now)();
    const failureAt = (): number => (deps.now ?? Date.now)();
    const startActivity = readConsolidationActivity(deps.memoryDb, botId);
    const lastAt = readLastConsolidateAt(deps.memoryDb, botId);
    if (lastAt > 0 && now - lastAt < CONSOLIDATE_COOLDOWN_MS) {
      return { status: 'skipped', reason: 'cooldown' };
    }
    // Same 1h failure backoff the scheduler enforces, re-checked here for direct re-entry.
    const lastFailureAt = readLastConsolidateFailureAt(deps.memoryDb, botId);
    if (lastFailureAt > 0 && now - lastFailureAt < CONSOLIDATE_FAILURE_BACKOFF_MS) {
      return { status: 'skipped', reason: 'failure_backoff' };
    }

    const inputs = gatherConsolidateInputs(deps.memory, deps.memoryDb, bot, lastAt, now);
    if (
      inputs.rawEntries.length === 0 &&
      inputs.memoryView.topics.length === 0 &&
      inputs.journalLines.length === 0 &&
      inputs.recallSignals.length === 0
    ) {
      setLastConsolidateAt(deps.memoryDb, botId, now);
      clearLastConsolidateFailureAt(deps.memoryDb, botId);
      reduceConsolidationActivity(deps.memoryDb, botId, startActivity);
      return { status: 'none', reason: 'no_inputs' };
    }

    const model = resolveReviewChatModel(deps.models, bot, config.reviewModel);
    if (!model) {
      log.warn(`skipping memory consolidation for bot ${botId}: no resolvable review model`);
      setLastConsolidateFailureAt(deps.memoryDb, botId, failureAt());
      return { status: 'skipped', reason: 'no_model' };
    }

    const messages = buildConsolidateMessages({ bot, inputs, now });
    const modelCall = await invokeDistillModel({
      models: deps.models,
      model,
      messages,
      signal,
      thinking: 'off',
      maxTokens: CONSOLIDATE_MAX_OUTPUT_TOKENS,
      logContext: `memory consolidation for bot ${botId}`,
      onUsage: (usage, usedModel) =>
        deps.onModelUsage?.({ botId: bot.id, provider: usedModel.provider, modelId: usedModel.id, usage }),
    });
    if ('outcome' in modelCall) {
      // 被主动中止（停机/取消）不算失败：重启后不该被无谓地退避 1h。
      if (modelCall.outcome.reason !== 'aborted') setLastConsolidateFailureAt(deps.memoryDb, botId, failureAt());
      return modelCall.outcome;
    }

    // Upper bound is what the prompt actually displayed, not the raw entry total: entries omitted by the
    // input budget were never shown to the model, so indices beyond that must not validate.
    const plan = parseConsolidatePlan(modelCall.rawText, displayedEntryCount(inputs.rawEntries));
    if ('errorReason' in plan) {
      log.warn(`memory consolidation plan rejected (fail-closed) for ${botId}: ${plan.errorReason}`);
      setLastConsolidateFailureAt(deps.memoryDb, botId, failureAt());
      return { status: 'skipped', reason: plan.errorReason };
    }

    const applied = applyConsolidatePlan({
      plan,
      snapshotEntries: inputs.rawEntries,
      pinnedIndices: inputs.pinnedIndices,
      memory: deps.memory,
      memoryDb: deps.memoryDb,
      bot,
      now,
    });
    if (!applied.ok || !applied.briefing) {
      log.warn(`memory consolidation apply failed (rolled back) for ${botId}: ${applied.reason}`);
      setLastConsolidateFailureAt(deps.memoryDb, botId, failureAt());
      return { status: 'skipped', reason: applied.reason ?? 'apply_failed' };
    }

    persistConsolidateBriefing(deps.memoryDb, applied.briefing);
    setLastConsolidateAt(deps.memoryDb, botId, now);
    clearLastConsolidateFailureAt(deps.memoryDb, botId);
    reduceConsolidationActivity(deps.memoryDb, botId, startActivity);

    if (applied.briefing.eventIds.length > 0) {
      log.info(
        `consolidated bot memory for ${botId} (batch=${applied.batchId}, events=${applied.briefing.eventIds.length})`,
      );
      return { status: 'applied', action: 'consolidate' };
    }
    if (applied.skippedStaleCount > 0) return { status: 'none', reason: 'stale_snapshot' };
    return applied.skippedPinnedCount > 0
      ? { status: 'none', reason: 'all_ops_pinned' }
      : { status: 'none' };
  } catch (error) {
    // 被主动中止（停机/取消）导致的 AbortError 不算失败：重启后不该被无谓地退避 1h。
    if (!signal?.aborted) {
      try {
        setLastConsolidateFailureAt(deps.memoryDb, botId, (deps.now ?? Date.now)());
      } catch {
        // Never let bookkeeping mask the original failure.
      }
    }
    throw error;
  } finally {
    clearConsolidatePending(deps.memoryDb, botId);
  }
}

/**
 * Durable background task (`app.memory.consolidate`) owned by the bot's DM conversation.
 * Runs with `background: true`, never blocks chat, and drains cleanly during `Platform.stop()`.
 */
export function createMemoryConsolidateTask(deps: ConsolidateDeps) {
  return defineDistillTask<{ botId: string }>({
    name: MEMORY_CONSOLIDATE_TASK_NAME,
    run: (input, ctx, signal) => consolidateBotMemory(input.botId, deps, ctx, signal),
    errorMessage: (input) => `memory consolidation failed for bot ${input.botId}`,
  });
}
