import type { Context } from '@earendil-works/chord/context';
import type { EntryRecord } from '@earendil-works/pi-durable';
import type { BotConfig } from '../domain/types.js';
import { createLogger } from '../log.js';
import { AppThread } from '../domain/docs.js';
import { conversationIdOf } from '../domain/conversation-id.js';
import { appendJournalLine } from './journal.js';
import { PIN_REQUEST } from './store.js';
import type { MemoryStore } from './store.js';
import { bumpConsolidationActivity } from './consolidate-state.js';
import {
  MAX_DISTILLED_ENTRY_CHARS,
  buildDmDistillMessages,
  collectPinnedIndices,
  createSettledMarker,
  defineDistillTask,
  extractPlainText,
  invokeDistillModel,
  isNearMemoryCap,
  normalizeEntryText,
  parseJsonObjectRecord,
  readRecentDmEntriesAscending,
  resolveDistillBot,
  resolveReviewChatModel,
  runSingleFlightDistill,
} from './distill-trace.js';
import type { DistillDeps, DistillOutcome } from './distill-trace.js';

const log = createLogger('memory-distill');

/**
 * DM distillation (02-spec-memory §5). A DM's compaction and reset throw away the transcript — that is exactly the
 * moment its reusable conclusions should be distilled, while the transcript still exists. Separate task name from
 * `app.memory.distill` because the state key there is the task id and there is no task here: the unit is
 * `(conversation, headEntryId)`.
 */
export const DM_DISTILL_TASK_NAME = 'app.memory.distill-dm';

/** How many of the dm's newest entries the window holds — one compaction interval, bounded. */
const DM_WINDOW_ENTRIES = 200;

/** Idempotency key: the same head of the same conversation distils once. */
export function dmDistillStateKey(conversationId: string, headEntryId: string): string {
  return `distilled:dm:${conversationId}:${headEntryId}`;
}

export interface DmProfileDecision {
  action: 'none' | 'add' | 'replace';
  index?: number;
  content?: string;
}

export interface DmDistillDecision {
  /** One journal line, or `''`. Journal is the default sink: it never consumes L1. */
  journal: string;
  profile: DmProfileDecision;
}

export interface DmDistillInput {
  conversationId: string;
  reason: 'compact' | 'reset';
  headEntryId: string;
}

type DmWindowEntry = { role: 'user' | 'assistant'; text: string };

/** One user/assistant turn of the window, as the model sees it. Tool noise and bookkeeping are dropped. */
export function dmEntryOf(record: EntryRecord): DmWindowEntry | undefined {
  if (record.kind === 'pi.compaction' || record.kind === 'pi.reset') return undefined;
  if (record.kind === 'app.chat' && (!record.model || record.model.length === 0)) {
    const data = (record.data ?? {}) as { author?: unknown; text?: unknown };
    if (data.author !== 'user') return undefined;
    const text = typeof data.text === 'string' ? data.text.trim() : '';
    return text ? { role: 'user', text } : undefined;
  }
  if (record.kind === 'app.acp-reply') {
    const data = (record.data ?? {}) as { text?: unknown; error?: unknown };
    if (typeof data.error === 'string' && data.error.trim()) return undefined;
    const text = typeof data.text === 'string' ? data.text.trim() : '';
    return text ? { role: 'assistant', text } : undefined;
  }
  const message = record.model?.[0] as { role?: string; content?: unknown } | undefined;
  if (!message || (message.role !== 'user' && message.role !== 'assistant')) return undefined;
  const text = extractPlainText(message.content).trim();
  if (!text) return undefined;
  return { role: message.role, text };
}

function extractDmWindow(
  ascending: readonly EntryRecord[],
  headEntryId: string,
): { window: DmWindowEntry[]; windowUserText: string } {
  // The window is «up to the head this run was enqueued for»: on a reset the run starts after the reset entry exists,
  // and reading past the head would distil the new empty topic instead of the one that was thrown away.
  const headId = Number(headEntryId);
  const upto = Number.isFinite(headId) ? ascending.filter((record) => Number(record.id) <= headId) : ascending;

  // And only the current topic: a reset or compaction already put everything before its own marker out of the model's
  // context, so distilling it again would re-learn what was distilled last time (and duplicate journal lines).
  let boundary = -1;
  for (let i = upto.length - 1; i >= 0; i -= 1) {
    const kind = upto[i]!.kind;
    if (kind === 'pi.reset' || kind === 'pi.compaction') {
      boundary = i;
      break;
    }
  }

  const window = (boundary >= 0 ? upto.slice(boundary + 1) : upto)
    .map(dmEntryOf)
    .filter((entry): entry is DmWindowEntry => entry !== undefined)
    .slice(-DM_WINDOW_ENTRIES);

  const windowUserText = window
    .filter((entry) => entry.role === 'user')
    .map((entry) => entry.text)
    .join('\n');

  return { window, windowUserText };
}

/** Parse and validate the JSON decision returned by the DM distillation prompt. */
export function parseDmDistillDecision(rawText: string): DmDistillDecision | { action: 'invalid'; reason: string } {
  const parsed = parseJsonObjectRecord(rawText, { malformedReason: 'bad_json' });
  if ('errorReason' in parsed) return { action: 'invalid', reason: parsed.errorReason };

  const record = parsed.record;
  const journal = typeof record.journal === 'string' ? normalizeEntryText(record.journal) : '';
  const rawProfile = record.profile;
  if (rawProfile === undefined || rawProfile === null) return { journal, profile: { action: 'none' } };
  if (typeof rawProfile !== 'object' || Array.isArray(rawProfile)) return { action: 'invalid', reason: 'bad_profile' };

  const profile = rawProfile as Record<string, unknown>;
  const action = typeof profile.action === 'string' ? profile.action : 'none';
  if (action === 'none') return { journal, profile: { action: 'none' } };

  const content = typeof profile.content === 'string' ? normalizeEntryText(profile.content) : '';
  if (!content) return { action: 'invalid', reason: 'empty_content' };
  if (content.length > MAX_DISTILLED_ENTRY_CHARS) return { action: 'invalid', reason: 'entry_too_long' };
  if (action === 'add') return { journal, profile: { action: 'add', content } };
  if (action === 'replace') {
    const index = Number(profile.index);
    if (!Number.isInteger(index) || index < 1) return { action: 'invalid', reason: 'bad_index' };
    return { journal, profile: { action: 'replace', index, content } };
  }
  return { action: 'invalid', reason: `unknown_action:${action}` };
}

/**
 * Apply a DM decision. Two hard rules the model cannot talk its way around:
 * - `add` needs the user's own words in this window to ask for it (`PIN_REQUEST`), and room below 80%;
 * - `replace` never touches a pinned entry.
 * Everything else lands in the journal, which costs no L1 quota.
 */
export function applyDmDistillDecision(input: {
  decision: DmDistillDecision | { action: 'invalid'; reason: string };
  memoryEntries: readonly string[];
  pinnedIndices: ReadonlySet<number>;
  nearCap: boolean;
  windowUserText: string;
  memory: MemoryStore;
  bot: BotConfig;
  conversationId: string;
}): DistillOutcome {
  const { decision } = input;
  if ('action' in decision) return { status: 'skipped', reason: decision.reason };

  const actor = { botId: input.bot.id, conversationId: input.conversationId, source: 'dm' as const };
  let applied = false;
  let action: DistillOutcome['action'];

  if (decision.journal && appendJournalLine({ botId: input.bot.id, text: decision.journal, src: 'dm' })) {
    applied = true;
    action = 'journal';
  }

  const profile = decision.profile;
  if (profile.action === 'none') {
    return applied ? { status: 'applied', action } : { status: 'none' };
  }

  const fail = (reason: string): DistillOutcome => ({
    status: applied ? 'applied' : 'skipped',
    action,
    reason,
  });

  // Apply that did not change MEMORY.md (duplicate add / unchanged replace) writes no event: report it as a
  // no-op instead of `applied`, so it neither bumps consolidation activity nor notifies the scheduler (#1292).
  const notLanded = (reason: string): DistillOutcome =>
    applied ? { status: 'applied', action, reason } : { status: 'none', reason };

  if (profile.action === 'replace') {
    const index = profile.index ?? 0;
    const target = input.memoryEntries[index - 1];
    if (!target) return fail('index_out_of_range');
    if (input.pinnedIndices.has(index)) return fail('pinned');

    const before = input.memory.read('bot', input.bot);
    const result = input.memory.apply(
      'bot',
      { action: 'replace', oldText: target, content: profile.content ?? '' },
      input.bot,
      actor,
    );
    if (!result.ok) return fail(`store_rejected:${result.message}`);
    if (result.view.text === before.text) return notLanded('unchanged');
    return { status: 'applied', action: 'replace' };
  }

  if (!PIN_REQUEST.test(input.windowUserText)) return fail('add_requires_user_request');
  if (input.nearCap) return fail('over_capacity_add_forbidden');

  const before = input.memory.read('bot', input.bot);
  const result = input.memory.apply('bot', { action: 'add', content: profile.content ?? '' }, input.bot, {
    ...actor,
    userText: input.windowUserText,
    // Verified above: the user asked for it in this window, so this entry is a pinned fact.
    pin: true,
  });
  if (!result.ok) return fail(`store_rejected:${result.message}`);
  if (result.view.text === before.text) return notLanded('duplicate');
  return { status: 'applied', action: 'add' };
}

const inFlightDmDistills = new Map<string, Promise<DistillOutcome>>();

/**
 * Distil one DM. Idempotent across replays through `index_state`; never throws on a bad model answer, a missing model
 * or a missing conversation, and **never** re-freezes a snapshot (the memory reaches the prompt at the next
 * compaction, reset or dispatch, exactly like the work-order distillation).
 */
export async function distillDmMemory(
  input: DmDistillInput,
  deps: DistillDeps,
  ctx: Context,
  signal?: AbortSignal,
): Promise<DistillOutcome> {
  const key = dmDistillStateKey(input.conversationId, input.headEntryId);
  return runSingleFlightDistill(inFlightDmDistills, key, () => runDistillDmMemory(input, deps, ctx, signal));
}

async function runDistillDmMemory(
  input: DmDistillInput,
  deps: DistillDeps,
  ctx: Context,
  signal?: AbortSignal,
): Promise<DistillOutcome> {
  const stateKey = dmDistillStateKey(input.conversationId, input.headEntryId);
  if (deps.memoryDb.state(stateKey)) return { status: 'skipped', reason: 'already_distilled' };
  const markSettled = createSettledMarker(deps.memoryDb, stateKey);

  const thread = await deps.harness().commit(
    async (tx) => {
      const doc = await tx.doc(AppThread, conversationIdOf(input.conversationId));
      // Copy the two fields out inside the transaction: a doc read is bound to the overlay, which is settled (and
      // unusable) the moment `commit` returns.
      return doc ? { botId: String(doc.botId), kind: String(doc.kind) } : undefined;
    },
    ctx,
  );
  if (!thread || thread.kind !== 'dm') return { status: 'skipped', reason: 'not_a_dm' };

  const resolvedBot = resolveDistillBot(deps, thread.botId);
  if ('skipped' in resolvedBot) return markSettled(resolvedBot.skipped);
  const { bot, reviewModel } = resolvedBot;

  const conversation = await deps.harness().conversation(conversationIdOf(input.conversationId), ctx);
  if (!conversation) return markSettled({ status: 'skipped', reason: 'missing_conversation' });

  const ascending = await readRecentDmEntriesAscending(conversation, ctx);
  const { window, windowUserText } = extractDmWindow(ascending, input.headEntryId);
  if (!windowUserText.trim()) {
    // Nothing the user said: there is no fact to distil, and calling a model would only burn tokens (02-spec §5).
    return markSettled({ status: 'none', reason: 'no_user_message' });
  }

  const model = resolveReviewChatModel(deps.models, bot, reviewModel);
  if (!model) {
    log.warn(`skipping dm distillation for ${input.conversationId}: no resolvable review model for bot ${bot.id}`);
    return markSettled({ status: 'skipped', reason: 'no_model' });
  }

  const memoryView = deps.memory.read('bot', bot);
  const nearCap = isNearMemoryCap(memoryView);
  const messages = buildDmDistillMessages({
    botName: bot.name,
    reason: input.reason,
    memoryView,
    nearCap,
    window,
    now: Date.now(),
  });

  const modelCall = await invokeDistillModel({
    models: deps.models,
    model,
    messages,
    signal,
    logContext: `dm distillation for ${input.conversationId}`,
    onUsage: (usage, usedModel) =>
      deps.onModelUsage?.({ botId: bot.id, provider: usedModel.provider, modelId: usedModel.id, usage }),
  });
  if ('outcome' in modelCall) {
    return modelCall.settled ? markSettled(modelCall.outcome) : modelCall.outcome;
  }

  const decision = parseDmDistillDecision(modelCall.rawText);
  const outcome = applyDmDistillDecision({
    decision,
    memoryEntries: memoryView.entries,
    pinnedIndices: collectPinnedIndices(deps.memory, bot),
    nearCap,
    windowUserText,
    memory: deps.memory,
    bot,
    conversationId: input.conversationId,
  });
  if (outcome.status === 'applied') {
    log.info(`distilled dm memory (${outcome.action}) for ${bot.id} in ${input.conversationId}`);
    bumpConsolidationActivity(deps.memoryDb, bot.id);
    try {
      deps.onConsolidationActivity?.(bot.id);
    } catch (error) {
      log.warn(`onConsolidationActivity callback failed for ${bot.id}`, error);
    }
  }
  return markSettled(outcome);
}

/** Durable background task (`app.memory.distill-dm`), owned by the dm it reads. */
export function createDmDistillTask(deps: DistillDeps) {
  return defineDistillTask<DmDistillInput>({
    name: DM_DISTILL_TASK_NAME,
    run: (input, ctx, signal) => distillDmMemory(input, deps, ctx, signal),
    errorMessage: (input) => `dm memory distillation failed for ${input.conversationId}`,
  });
}
