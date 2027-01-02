import type { Context } from '@earendil-works/chord/context';
import { executionConversationId } from '../domain/types.js';
import type { BotConfig } from '../domain/types.js';
import { createLogger } from '../log.js';
import type { MemoryStore } from './store.js';
import { bumpConsolidationActivity } from './consolidate-state.js';
import { nextTopicTextWithBlock, topicHasExactBlock } from './topic-archive.js';
import {
  CAPACITY_REPLACE_ONLY_RATIO,
  MAX_DISTILLED_ENTRY_CHARS,
  MAX_DISTILLED_SUMMARY_CHARS,
  MAX_DISTILLED_TOPIC_CHARS,
  buildDistillMessages,
  collapseOneLine,
  collectDmTaskEntries,
  collectPinnedIndices,
  createSettledMarker,
  defineDistillTask,
  extractTaskTrace,
  invokeDistillModel,
  loadTaskExecutionEntries,
  normalizeEntryText,
  parseJsonObjectRecord,
  resolveDistillBot,
  resolveReviewChatModel,
  runSingleFlightDistill,
} from './distill-trace.js';
import type { DistillDeps, DistillModelUsageReport, DistillOutcome, ExtractedTaskTrace, TraceToolStep } from './distill-trace.js';
import {
  DM_DISTILL_TASK_NAME,
  applyDmDistillDecision,
  createDmDistillTask,
  distillDmMemory,
  dmDistillStateKey,
  parseDmDistillDecision,
} from './distill-dm.js';
import type { DmDistillDecision, DmDistillInput, DmProfileDecision } from './distill-dm.js';

export {
  CAPACITY_REPLACE_ONLY_RATIO,
  DM_DISTILL_TASK_NAME,
  MAX_DISTILLED_ENTRY_CHARS,
  MAX_DISTILLED_SUMMARY_CHARS,
  MAX_DISTILLED_TOPIC_CHARS,
  applyDmDistillDecision,
  buildDistillMessages,
  collectDmTaskEntries,
  createDmDistillTask,
  distillDmMemory,
  dmDistillStateKey,
  extractTaskTrace,
  parseDmDistillDecision,
};
export type {
  DistillDeps,
  DistillModelUsageReport,
  DistillOutcome,
  DmDistillDecision,
  DmDistillInput,
  DmProfileDecision,
  ExtractedTaskTrace,
  TraceToolStep,
};

const log = createLogger('memory-distill');

export const DISTILL_TASK_NAME = 'app.memory.distill';

/** Delivery-receipt patterns that belong on the task board, never in durable `MEMORY.md`. */
const TASK_RECEIPT_POLLUTION = /\[任务\s*#[A-Za-z0-9_-]+|(?:^|\s)任务\s*#[A-Za-z0-9_-]+|(?:^|[\s(（])#t[a-z0-9]{5,}\b/iu;

export type DistillDecision =
  | { action: 'none' }
  | { action: 'add'; content: string }
  | { action: 'replace'; index: number; content: string }
  | {
      action: 'archive_to_topic';
      topic: string;
      title: string;
      indices: number[];
      content: string;
      summary?: string;
    };

/** Idempotency state key in `memoryDb` for one completed work order. */
export function distillStateKey(taskId: string): string {
  return `distilled:${taskId}`;
}

function normalizeTopicSlug(raw: string): string {
  const base = raw
    .trim()
    .replace(/^topics[/\\]+/i, '')
    .replace(/\.md$/i, '')
    .replace(/[^A-Za-z0-9\u4e00-\u9fa5._-]/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[._-]+|[._-]+$/g, '');
  if (!base || !/[A-Za-z0-9\u4e00-\u9fa5]/.test(base)) return '';
  return `${base}.md`;
}

function stripLeadingH1(markdown: string): string {
  return markdown.replace(/^#\s+[^\n]+\n+/, '').trim();
}

function parseArchiveToTopicDecision(
  record: Record<string, unknown>,
): DistillDecision | { action: 'invalid'; reason: string } {
  const topic = typeof record.topic === 'string' ? normalizeTopicSlug(record.topic) : '';
  if (!topic) return { action: 'invalid', reason: 'bad_topic' };

  const title = typeof record.title === 'string' ? collapseOneLine(record.title.replace(/^#+\s*/, ''), 80) : '';
  if (!title) return { action: 'invalid', reason: 'empty_title' };

  if (!Array.isArray(record.indices) || record.indices.length === 0) {
    return { action: 'invalid', reason: 'bad_indices' };
  }
  const indices: number[] = [];
  for (const rawIdx of record.indices) {
    const idx = Number(rawIdx);
    if (!Number.isInteger(idx) || idx < 1) return { action: 'invalid', reason: 'bad_indices' };
    if (!indices.includes(idx)) indices.push(idx);
  }

  const content = typeof record.content === 'string' ? normalizeEntryText(record.content) : '';
  if (!content) return { action: 'invalid', reason: 'empty_content' };

  const summary = typeof record.summary === 'string' ? normalizeEntryText(record.summary) : '';
  return {
    action: 'archive_to_topic',
    topic,
    title,
    indices,
    content,
    ...(summary ? { summary } : {}),
  };
}

/**
 * Parse the one-shot model response into a validated `DistillDecision`. Tolerates optional ```json fences
 * without accepting arbitrary prose-only outputs.
 */
export function parseDistillDecision(
  rawText: string,
): DistillDecision | { action: 'invalid'; reason: string } {
  if (!rawText.trim()) return { action: 'invalid', reason: 'empty_response' };

  const parsed = parseJsonObjectRecord(rawText, { stripFences: true, malformedReason: 'malformed_json' });
  if ('errorReason' in parsed) return { action: 'invalid', reason: parsed.errorReason };

  const record = parsed.record;
  const action = typeof record.action === 'string' ? record.action.trim().toLowerCase() : '';
  if (action === 'none') return { action: 'none' };

  if (action === 'add') {
    const content = typeof record.content === 'string' ? normalizeEntryText(record.content) : '';
    if (!content) return { action: 'invalid', reason: 'empty_content' };
    return { action: 'add', content };
  }

  if (action === 'replace') {
    const index = Number(record.index);
    const content = typeof record.content === 'string' ? normalizeEntryText(record.content) : '';
    if (!Number.isInteger(index) || index < 1) return { action: 'invalid', reason: 'bad_index' };
    if (!content) return { action: 'invalid', reason: 'empty_content' };
    return { action: 'replace', index, content };
  }

  if (action === 'archive_to_topic') {
    return parseArchiveToTopicDecision(record);
  }

  return { action: 'invalid', reason: `unknown_action:${action || 'missing'}` };
}

function applyArchiveToTopicDecision(input: {
  decision: Extract<DistillDecision, { action: 'archive_to_topic' }>;
  snapshotEntries: readonly string[];
  pinnedIndices?: ReadonlySet<number>;
  nearCap: boolean;
  memory: MemoryStore;
  bot: BotConfig;
  actor: { botId: string; conversationId: string | null; source: 'review' };
}): DistillOutcome {
  const { decision, actor } = input;
  if (decision.content.length > MAX_DISTILLED_TOPIC_CHARS) {
    return { status: 'skipped', reason: 'topic_too_long' };
  }
  if (
    TASK_RECEIPT_POLLUTION.test(decision.content) ||
    TASK_RECEIPT_POLLUTION.test(decision.title) ||
    (decision.summary && TASK_RECEIPT_POLLUTION.test(decision.summary))
  ) {
    return { status: 'skipped', reason: 'task_receipt_pollution' };
  }
  if (decision.summary && decision.summary.length > MAX_DISTILLED_SUMMARY_CHARS) {
    return { status: 'skipped', reason: 'summary_too_long' };
  }

  const targetEntries: string[] = [];
  for (const idx of decision.indices) {
    const target = input.snapshotEntries[idx - 1];
    if (!target) return { status: 'skipped', reason: 'index_out_of_range' };
    // A pinned fact stays where the user put it (M-c): archiving moves it to L3, which is still a move.
    if (input.pinnedIndices?.has(idx)) return { status: 'skipped', reason: 'pinned' };
    targetEntries.push(target);
  }

  if (input.nearCap && decision.summary) {
    const removedChars =
      targetEntries.reduce((sum, entry) => sum + entry.length, 0) + Math.max(0, targetEntries.length - 1) * 3;
    if (decision.summary.length > removedChars) {
      return { status: 'skipped', reason: 'over_capacity_archive_grew_l1' };
    }
  }

  const cleanBody = stripLeadingH1(decision.content);
  if (!cleanBody) return { status: 'skipped', reason: 'empty_content' };

  const existingTopic = input.memory.readTopic('bot', decision.topic, input.bot);
  // Whole-block dedupe only: a substring match would swallow a shorter fact inside a longer block (#1290).
  const nextTopicText = nextTopicTextWithBlock(existingTopic, decision.title, cleanBody);
  if (nextTopicText !== existingTopic) {
    const topicWrite = input.memory.writeTopic('bot', decision.topic, nextTopicText, input.bot, actor);
    if (!topicWrite.ok) {
      return { status: 'skipped', reason: `store_rejected:${topicWrite.message}` };
    }
  }
  // Keep the L1 originals until the topic is confirmed to carry this exact block.
  if (!topicHasExactBlock(input.memory.readTopic('bot', decision.topic, input.bot), cleanBody)) {
    return { status: 'skipped', reason: 'topic_archive_unconfirmed' };
  }

  let removedCount = 0;
  for (const oldText of targetEntries) {
    const rm = input.memory.apply('bot', { action: 'remove', oldText }, input.bot, actor);
    if (rm.ok) removedCount += 1;
  }
  if (removedCount === 0) {
    return { status: 'skipped', reason: 'archive_targets_missing' };
  }

  if (decision.summary) {
    input.memory.apply('bot', { action: 'add', content: decision.summary }, input.bot, actor);
  }
  return { status: 'applied', action: 'archive_to_topic' };
}

/**
 * Enforce hard post-LLM invariants (capacity >= 80% blocks `add`, entry length ceiling, no task-receipt IDs,
 * `bot`-only scope, exact target entry resolution, non-destructive L3 topic merging) and persist via `MemoryStore`
 * without re-freezing any conversation's `AppMemory` snapshot.
 */
export function validateAndApplyDistillDecision(input: {
  decision: DistillDecision | { action: 'invalid'; reason: string };
  snapshotEntries: readonly string[];
  /**
   * 1-based indices of entries carrying `pin` (M-c). Automatic distillation must not touch a fact the user asked to
   * remember: `replace` / `archive_to_topic` skip with reason `pinned`. An empty set means "no pins known".
   */
  pinnedIndices?: ReadonlySet<number>;
  nearCap: boolean;
  memory: MemoryStore;
  bot: BotConfig;
  conversationId: string | null;
}): DistillOutcome {
  const { decision } = input;
  if (decision.action === 'invalid') return { status: 'skipped', reason: decision.reason };
  if (decision.action === 'none') return { status: 'none' };

  const actor = {
    botId: input.bot.id,
    conversationId: input.conversationId,
    source: 'review' as const,
  };

  if (decision.action === 'archive_to_topic') {
    return applyArchiveToTopicDecision({
      decision,
      snapshotEntries: input.snapshotEntries,
      pinnedIndices: input.pinnedIndices,
      nearCap: input.nearCap,
      memory: input.memory,
      bot: input.bot,
      actor,
    });
  }

  if (decision.content.length > MAX_DISTILLED_ENTRY_CHARS) {
    return { status: 'skipped', reason: 'entry_too_long' };
  }
  if (TASK_RECEIPT_POLLUTION.test(decision.content)) {
    return { status: 'skipped', reason: 'task_receipt_pollution' };
  }

  if (decision.action === 'add') {
    if (input.nearCap && input.snapshotEntries.length > 0) {
      return { status: 'skipped', reason: 'over_capacity_add_forbidden' };
    }
    const before = input.memory.read('bot', input.bot);
    const result = input.memory.apply('bot', { action: 'add', content: decision.content }, input.bot, actor);
    if (!result.ok) return { status: 'skipped', reason: `store_rejected:${result.message}` };
    // Same body already in MEMORY.md: the store writes nothing (no event) — not a landed distillation.
    if (result.view.text === before.text) return { status: 'none', reason: 'duplicate' };
    return { status: 'applied', action: 'add' };
  }

  const targetOldText = input.snapshotEntries[decision.index - 1];
  if (!targetOldText) return { status: 'skipped', reason: 'index_out_of_range' };
  if (input.pinnedIndices?.has(decision.index)) return { status: 'skipped', reason: 'pinned' };
  if (targetOldText.trim() === decision.content.trim()) return { status: 'none', reason: 'unchanged' };

  const result = input.memory.apply(
    'bot',
    { action: 'replace', oldText: targetOldText, content: decision.content },
    input.bot,
    actor,
  );
  if (!result.ok) return { status: 'skipped', reason: `store_rejected:${result.message}` };
  return { status: 'applied', action: 'replace' };
}

const inFlightDistills = new Map<string, Promise<DistillOutcome>>();

/**
 * Run post-task memory distillation for one settled `BoardTask`. Idempotent across replays via `index_state`.
 * Never throws on bad model responses or missing models, and never re-freezes any conversation's `AppMemory`.
 */
export async function distillTaskMemory(
  taskId: string,
  deps: DistillDeps,
  ctx: Context,
  signal?: AbortSignal,
): Promise<DistillOutcome> {
  return runSingleFlightDistill(inFlightDistills, taskId, () => runDistillTaskMemory(taskId, deps, ctx, signal));
}

async function runDistillTaskMemory(
  taskId: string,
  deps: DistillDeps,
  ctx: Context,
  signal?: AbortSignal,
): Promise<DistillOutcome> {
  const stateKey = distillStateKey(taskId);
  if (deps.memoryDb.state(stateKey)) {
    return { status: 'skipped', reason: 'already_distilled' };
  }
  const markSettled = createSettledMarker(deps.memoryDb, stateKey);

  const board = deps.db.getTask(taskId);
  if (!board || board.status !== 'completed') {
    return { status: 'skipped', reason: 'not_completed' };
  }

  const resolvedBot = resolveDistillBot(deps, board.toBotId);
  if ('skipped' in resolvedBot) return markSettled(resolvedBot.skipped);
  const { bot, reviewModel } = resolvedBot;

  const records = await loadTaskExecutionEntries(deps.harness(), board, ctx, deps.db);
  const trace = extractTaskTrace(records);

  if (trace.botWroteOwnMemory) {
    return markSettled({ status: 'skipped', reason: 'already_written_by_bot' });
  }
  if (trace.substantiveSteps.length === 0) {
    return markSettled({ status: 'skipped', reason: 'no_tools' });
  }

  const model = resolveReviewChatModel(deps.models, bot, reviewModel);
  if (!model) {
    log.warn(`skipping memory distillation for task ${taskId}: no resolvable review model for bot ${bot.id}`);
    return markSettled({ status: 'skipped', reason: 'no_model' });
  }

  const memoryView = deps.memory.read('bot', bot);
  const { messages, nearCap, snapshotEntries } = buildDistillMessages({
    taskTitle: board.title,
    taskSpec: board.spec,
    taskAnswer: board.result,
    botName: bot.name,
    botId: bot.id,
    substantiveSteps: trace.substantiveSteps,
    memoryView,
    now: Date.now(),
  });

  const modelCall = await invokeDistillModel({
    models: deps.models,
    model,
    messages,
    signal,
    logContext: `memory distillation for task ${taskId}`,
    onUsage: (usage, usedModel) =>
      deps.onModelUsage?.({ botId: bot.id, provider: usedModel.provider, modelId: usedModel.id, usage }),
  });
  if ('outcome' in modelCall) {
    return modelCall.settled ? markSettled(modelCall.outcome) : modelCall.outcome;
  }

  const decision = parseDistillDecision(modelCall.rawText);
  const outcome = validateAndApplyDistillDecision({
    decision,
    snapshotEntries,
    nearCap,
    pinnedIndices: collectPinnedIndices(deps.memory, bot),
    memory: deps.memory,
    bot,
    conversationId: executionConversationId(board),
  });

  if (outcome.status === 'applied') {
    log.info(`distilled bot memory (${outcome.action}) for ${bot.id} from task #${taskId}`);
    bumpConsolidationActivity(deps.memoryDb, bot.id);
    try {
      deps.onConsolidationActivity?.(bot.id);
    } catch (error) {
      log.warn(`onConsolidationActivity callback failed for ${bot.id}`, error);
    }
  }
  return markSettled(outcome);
}

/**
 * Durable background task (`app.memory.distill`) owned by the executor's DM conversation.
 * Because `background: true` and its kind is not `pi.generation`, it never marks the DM `running: true` or blocks
 * incoming chat, while `Platform.stop()` still drains/aborts it cleanly before SQLite closes.
 */
export function createMemoryDistillTask(deps: DistillDeps) {
  return defineDistillTask<{ taskId: string }>({
    name: DISTILL_TASK_NAME,
    run: (input, ctx, signal) => distillTaskMemory(input.taskId, deps, ctx, signal),
    errorMessage: (input) => `memory distillation failed for task ${input.taskId}`,
  });
}
