import type { Context } from '@earendil-works/chord/context';
import { clampThinkingLevel } from '@earendil-works/pi-ai';
import type { Api, AssistantMessage, Message, Model } from '@earendil-works/pi-ai';
import { defineTask } from '@earendil-works/pi-durable';
import type { Conversation, Cursor, EntryRecord, Harness } from '@earendil-works/pi-durable';
import type { BotDb } from '../db.js';
import { resolvePluginIds } from '../domain/plugins.js';
import type { DomainStore } from '../domain/store.js';
import type { BoardTask, BotConfig, ModelRef, ThinkingLevel } from '../domain/types.js';
import { createLogger } from '../log.js';
import { PLUGIN_META } from '../plugins/index.js';
import { renderPrompt } from '../prompts/render.js';
import { conversationIdOf, conversationKey } from '../domain/conversation-id.js';
import type { ModelManager } from '../runtime/models.js';
import { resolveMemoryConfig } from './config.js';
import type { MemoryDb } from './db.js';
import { CAPACITY_REPLACE_ONLY_PCT } from '../contracts/memory.js';
import { CAPACITY_REPLACE_ONLY_RATIO, entryMeta, extractTopicsSection } from './store.js';
import type { MemoryStore, MemoryView } from './store.js';

const log = createLogger('memory-distill');

/** Hard ceiling on a single distilled entry so background review never dumps bloated prose into `MEMORY.md`. */
export const MAX_DISTILLED_ENTRY_CHARS = 300;

/** Optional 1-line summary left in `MEMORY.md` when archiving multiple entries into `topics/*.md`. */
export const MAX_DISTILLED_SUMMARY_CHARS = 180;

/** Ceiling on one distilled L3 topic body chunk (`MemoryStore.writeTopic` further enforces `limits.topicFile`). */
export const MAX_DISTILLED_TOPIC_CHARS = 4000;

/** Once `MEMORY.md` reaches 80% of its character limit, distillation may only `replace`, `archive_to_topic`, or skip. */
export { CAPACITY_REPLACE_ONLY_RATIO };

export const DISTILL_MAX_OUTPUT_TOKENS = 1536;
const ENTRY_PAGE_SIZE = 200;
const MAX_DM_SCAN_PAGES = 8;
const MAX_WORKER_SCAN_PAGES = 6;
const MAX_SPEC_CHARS = 1200;
const MAX_ANSWER_CHARS = 1500;
const MAX_TRACE_CHARS = 5000;
const MAX_TRACE_STEPS = 28;

/**
 * Orchestration/bookkeeping tools that hand work around or edit memory itself. A task whose only calls are in this
 * set performed no substantive investigation or execution of its own, so distillation skips it (`no_tools`).
 */
const NON_SUBSTANTIVE_TOOLS = new Set([
  'spawn_subagent',
  'cancel_subagent',
  'report_to_user',
  'memory',
  'memory_files',
]);

// 固定句在 `prompts/memory/distill-system.md`（T-d §1.3 #32）；逐字搬运，措辞不改。
const DISTILL_SYSTEM_PROMPT = renderPrompt('memory/distill-system', { memory: { replaceOnlyPct: CAPACITY_REPLACE_ONLY_PCT } });
// 固定句在 `prompts/memory/distill-dm-system.md`（提示词抽离收尾）；逐字搬运，措辞不改。
const DM_DISTILL_SYSTEM_PROMPT = renderPrompt('memory/distill-dm-system');

export interface TraceToolStep {
  callId: string;
  name: string;
  args: Record<string, unknown>;
  output: string;
  isError: boolean;
}

export interface ExtractedTaskTrace {
  steps: TraceToolStep[];
  substantiveSteps: TraceToolStep[];
  /** True when the bot already wrote (`add`/`replace`/`remove`) its own `bot` `MEMORY.md` during this task. */
  botWroteOwnMemory: boolean;
}

export type DistillOutcome = {
  status: 'applied' | 'none' | 'skipped';
  action?: 'add' | 'replace' | 'archive_to_topic' | 'journal' | 'consolidate';
  reason?: string;
};

export interface DistillModelUsageReport {
  readonly botId: string;
  readonly provider: string;
  readonly modelId: string;
  readonly usage: AssistantMessage['usage'];
}

export interface DistillDeps {
  readonly db: BotDb;
  readonly store: DomainStore;
  readonly memory: MemoryStore;
  readonly memoryDb: MemoryDb;
  readonly models: ModelManager;
  readonly harness: () => Harness;
  readonly onModelUsage?: (report: DistillModelUsageReport) => void;
  /** Optional callback fired after distillation records new consolidation activity for `botId`. */
  readonly onConsolidationActivity?: (botId: string) => void;
}

/**
 * Walk ascending DM records and keep only intervals belonging to `boardTaskId` (the initial hand-off plus any later
 * `worker-done` turns for the same task, while skipping interleaved user turns or other tasks in the shared DM).
 */
export function collectDmTaskEntries(
  records: readonly EntryRecord[],
  boardTaskId: string,
  runtimeTaskId?: string | null,
): EntryRecord[] {
  const collected: EntryRecord[] = [];
  const runtimeKey = runtimeTaskId ? String(runtimeTaskId) : '';
  let anchoredOnce = false;
  let inInterval = false;

  for (const record of records) {
    const data = (record.data ?? {}) as { taskId?: string; direction?: string };
    const isBotMessage = record.kind === 'app.bot-message';
    const isRequest = isBotMessage && data.direction === 'request';
    const isReply = isBotMessage && data.direction === 'reply';

    if (isRequest && data.taskId === boardTaskId) {
      anchoredOnce = true;
      inInterval = true;
    } else if (!anchoredOnce && runtimeKey && record.byTaskId !== undefined && String(record.byTaskId) === runtimeKey) {
      anchoredOnce = true;
      inInterval = true;
    } else if (record.kind === 'app.chat') {
      inInterval = false;
    } else if (isRequest && data.taskId !== boardTaskId) {
      inInterval = false;
    } else if (isReply && data.taskId === boardTaskId) {
      inInterval = false;
      continue;
    }

    if (inInterval) collected.push(record);
  }

  return collected;
}

function collectAssistantToolCalls(
  content: unknown,
  callsById: Map<string, { name: string; args: Record<string, unknown> }>,
): void {
  if (!Array.isArray(content)) return;
  for (const part of content) {
    if (!part || typeof part !== 'object') continue;
    const call = part as { type?: string; id?: string; name?: string; arguments?: unknown };
    if (call.type !== 'toolCall' || typeof call.id !== 'string' || typeof call.name !== 'string') continue;
    const args =
      call.arguments && typeof call.arguments === 'object' && !Array.isArray(call.arguments)
        ? (call.arguments as Record<string, unknown>)
        : {};
    callsById.set(call.id, { name: call.name, args });
  }
}

function asPlainRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function unwrapAcpToolInput(raw: unknown): Record<string, unknown> {
  const initial = asPlainRecord(raw);
  if (!initial) return {};
  let cur: Record<string, unknown> = initial;
  // Unwrap DeferExecuteTool (`params`) and/or `call_mcp_tool` (`Arguments`/`arguments`/`args`), up to 2 hops.
  for (let depth = 0; depth < 2; depth += 1) {
    const hasWrapperToolName =
      typeof cur.ToolName === 'string' ||
      typeof cur.toolName === 'string' ||
      typeof cur.tool_name === 'string';
    if (!hasWrapperToolName) break;
    const nested: Record<string, unknown> | undefined =
      asPlainRecord(cur.Arguments) ??
      asPlainRecord(cur.arguments) ??
      asPlainRecord(cur.args) ??
      asPlainRecord(cur.params);
    if (!nested) break;
    cur = nested;
  }
  return cur;
}

/**
 * Pair `assistant` tool calls with their `toolResult` verdicts across the task's execution entries.
 */
export function extractTaskTrace(records: readonly EntryRecord[]): ExtractedTaskTrace {
  const callsById = new Map<string, { name: string; args: Record<string, unknown> }>();
  const steps: TraceToolStep[] = [];

  for (const record of records) {
    if (record.kind === 'app.acp-tool') {
      const data = asPlainRecord(record.data) ?? {};
      const name =
        typeof data.toolName === 'string' && data.toolName.trim() ? data.toolName.trim() : 'acp_step';
      const title = typeof data.title === 'string' && data.title.trim() ? data.title.trim() : '';
      const unwrapped = unwrapAcpToolInput(data.input);
      const args = Object.keys(unwrapped).length > 0 ? unwrapped : title ? { title } : {};
      steps.push({
        callId: typeof data.callId === 'string' ? data.callId : '',
        name,
        args,
        output: typeof data.output === 'string' ? data.output : '',
        isError: data.isError === true,
      });
      continue;
    }
    for (const rawMessage of record.model ?? []) {
      const message = rawMessage as {
        role?: string;
        content?: unknown;
        toolCallId?: string;
        toolName?: string;
        isError?: boolean;
      };
      if (message.role === 'assistant') {
        collectAssistantToolCalls(message.content, callsById);
        continue;
      }
      if (message.role !== 'toolResult') continue;
      const callId = typeof message.toolCallId === 'string' ? message.toolCallId : '';
      const matched = callId ? callsById.get(callId) : undefined;
      steps.push({
        callId,
        name: matched?.name || (typeof message.toolName === 'string' ? message.toolName : 'unknown'),
        args: matched?.args ?? {},
        output: extractPlainText(message.content),
        isError: message.isError === true,
      });
    }
  }

  const botWroteOwnMemory = steps.some((step) => {
    if (step.name !== 'memory' || step.isError) return false;
    const scope = typeof step.args.scope === 'string' ? step.args.scope : 'bot';
    const action = typeof step.args.action === 'string' ? step.args.action.toLowerCase() : '';
    return scope === 'bot' && (action === 'add' || action === 'replace' || action === 'remove');
  });

  const substantiveSteps = steps.filter((step) => !NON_SUBSTANTIVE_TOOLS.has(step.name));
  return { steps, substantiveSteps, botWroteOwnMemory };
}

/** Extract concatenated plain text from either a string or structured message content blocks. */
export function extractPlainText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) =>
      part && typeof part === 'object' && (part as { type?: unknown }).type === 'text'
        ? String((part as { text?: unknown }).text ?? '')
        : '',
    )
    .filter((text) => text.length > 0)
    .join('\n');
}

/** Collapse whitespace into a single line truncated to `maxChars`. */
export function collapseOneLine(text: string, maxChars: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, maxChars)}…`;
}

/** Trim and clip a multi-line text block to `maxChars`, appending a truncation marker when needed. */
export function clipBlock(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars)}…[已截断]`;
}

/** Extract the outermost `{...}` JSON object substring if present. */
export function extractJsonObject(text: string): string | null {
  if (text.startsWith('{') && text.endsWith('}')) return text;
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start >= 0 && end > start) return text.slice(start, end + 1);
  return null;
}

/** Normalize raw LLM output into a plain JSON object record or return a structured invalid reason. */
export function parseJsonObjectRecord(
  rawText: string,
  options: { stripFences?: boolean; malformedReason: string },
): { record: Record<string, unknown> } | { errorReason: string } {
  const trimmed = rawText.trim();
  const source = options.stripFences
    ? trimmed.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim()
    : trimmed;
  const candidate = extractJsonObject(source);
  if (!candidate) return { errorReason: 'not_json' };

  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    return { errorReason: options.malformedReason };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { errorReason: 'not_object' };
  }
  return { record: parsed as Record<string, unknown> };
}

/** Strip entry delimiter artifacts (`§`) and collapse excessive blank lines in distilled memory text. */
export function normalizeEntryText(text: string): string {
  return text.replace(/\n+§\n+/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

function formatStepArgs(name: string, args: Record<string, unknown>): string {
  const cmdArg = args.command ?? args.CommandLine ?? args.cmd;
  if (name === 'bash' && typeof cmdArg === 'string') {
    return `cmd=${JSON.stringify(collapseOneLine(cmdArg, 180))}`;
  }
  const pathArg =
    args.path ?? args.file_path ?? args.filePath ?? args.Path ?? args.TargetFile ?? args.AbsolutePath;
  if ((name === 'read' || name === 'write' || name === 'edit') && typeof pathArg === 'string') {
    return `path=${JSON.stringify(collapseOneLine(pathArg, 140))}`;
  }
  if ((name === 'grep' || name === 'find' || name === 'memory_search') && Object.keys(args).length > 0) {
    return collapseOneLine(JSON.stringify(args), 160);
  }
  if (Object.keys(args).length === 0) return '';
  return collapseOneLine(JSON.stringify(args), 150);
}

/**
 * Select the most informative tool steps when a task ran dozens of calls: keep every error (`isError: true`),
 * the initial discovery steps, and the final verification/fix steps.
 */
function selectRepresentativeSteps(steps: readonly TraceToolStep[]): TraceToolStep[] {
  if (steps.length <= MAX_TRACE_STEPS) return [...steps];
  const chosen = new Set<number>();
  for (let i = 0; i < Math.min(6, steps.length); i += 1) chosen.add(i);
  for (let i = 0; i < steps.length; i += 1) {
    if (steps[i]!.isError && chosen.size < MAX_TRACE_STEPS - 8) chosen.add(i);
  }
  for (let i = Math.max(0, steps.length - 12); i < steps.length; i += 1) {
    if (chosen.size >= MAX_TRACE_STEPS) break;
    chosen.add(i);
  }
  return [...chosen].sort((a, b) => a - b).map((index) => steps[index]!);
}

function formatTraceSummary(steps: readonly TraceToolStep[]): string {
  const selected = selectRepresentativeSteps(steps);
  const lines: string[] = [];
  let used = 0;
  for (let i = 0; i < selected.length; i += 1) {
    const step = selected[i]!;
    const argText = formatStepArgs(step.name, step.args);
    const status = step.isError ? 'ERROR' : 'OK';
    const preview = collapseOneLine(step.output, step.isError ? 340 : 130);
    const line = `${i + 1}. [${status}] ${step.name}(${argText})${preview ? ` -> ${preview}` : ''}`;
    if (used + line.length > MAX_TRACE_CHARS) {
      lines.push(`…（其余 ${steps.length - i} 次工具调用已省略）`);
      break;
    }
    lines.push(line);
    used += line.length + 1;
  }
  return lines.join('\n');
}

/** Check whether the bot's L1 `MEMORY.md` has reached the 80% replace-only threshold. */
export function isNearMemoryCap(memoryView: MemoryView): boolean {
  const limit = Math.max(1, memoryView.limit);
  return memoryView.entries.length > 0 && memoryView.used >= Math.floor(limit * CAPACITY_REPLACE_ONLY_RATIO);
}

function buildSingleTurnMessages(systemPrompt: string, userPrompt: string, now: number): Message[] {
  return [
    { role: 'system', content: systemPrompt, timestamp: now },
    { role: 'user', content: [{ type: 'text', text: userPrompt }], timestamp: now },
  ];
}

/** Build the one-shot prompt messages and snapshot metadata for post-task memory distillation. */
export function buildDistillMessages(input: {
  taskTitle: string;
  taskSpec: string;
  taskAnswer: string;
  botName: string;
  botId: string;
  substantiveSteps: readonly TraceToolStep[];
  memoryView: MemoryView;
  now: number;
}): { messages: Message[]; nearCap: boolean; snapshotEntries: string[] } {
  const snapshotEntries = [...input.memoryView.entries];
  const limit = Math.max(1, input.memoryView.limit);
  const nearCap = isNearMemoryCap(input.memoryView);
  const pct = Math.min(100, Math.round((input.memoryView.used / limit) * 100));

  const existingSection =
    snapshotEntries.length === 0
      ? '（当前为空）'
      : snapshotEntries.map((entry, idx) => `[${idx + 1}] ${entry}`).join('\n\n');

  const rawTopicsIndex = extractTopicsSection(input.memoryView.text)
    .replace(/^<!--\s*topics\s*-->\s*/i, '')
    .trim();
  const topicsSection = rawTopicsIndex
    ? rawTopicsIndex
    : input.memoryView.topics.length > 0
      ? input.memoryView.topics.map((name) => `- ${name}`).join('\n')
      : '（当前尚无主题文件）';

  const memoryNumbers = { used: input.memoryView.used, limit, pct, replaceOnlyPct: CAPACITY_REPLACE_ONLY_PCT };
  const capacityNotice = nearCap
    ? renderPrompt('memory/distill-capacity-near', { memory: memoryNumbers })
    : renderPrompt('memory/distill-capacity-normal', { memory: memoryNumbers });

  const errorCount = input.substantiveSteps.filter((step) => step.isError).length;
  // 固定句在 `prompts/memory/distill-user.md`；这里只算变量（标题压一行、正文按上限截断）。
  const userPrompt = renderPrompt('memory/distill-user', {
    bot: { name: input.botName, id: input.botId },
    task: {
      title: collapseOneLine(input.taskTitle, 200),
      spec: clipBlock(input.taskSpec, MAX_SPEC_CHARS),
      answer: clipBlock(input.taskAnswer || '（无）', MAX_ANSWER_CHARS),
    },
    trace: {
      count: input.substantiveSteps.length,
      errors: errorCount,
      summary: formatTraceSummary(input.substantiveSteps),
    },
    memory: { capacity: capacityNotice, entries: existingSection, topics: topicsSection },
  });

  return {
    messages: buildSingleTurnMessages(DISTILL_SYSTEM_PROMPT, userPrompt, input.now),
    nearCap,
    snapshotEntries,
  };
}

/** Build the one-shot prompt messages for DM compaction/reset memory distillation. */
export function buildDmDistillMessages(input: {
  botName: string;
  reason: 'compact' | 'reset';
  memoryView: MemoryView;
  nearCap: boolean;
  window: readonly { role: 'user' | 'assistant'; text: string }[];
  now: number;
}): Message[] {
  const memoryNumbers = {
    used: input.memoryView.used,
    limit: input.memoryView.limit,
    replaceOnlyPct: CAPACITY_REPLACE_ONLY_PCT,
  };
  // 固定句在 `prompts/memory/distill-dm-user.md`；条目与正文窗口在这里拼好再代入。
  const userPrompt = renderPrompt('memory/distill-dm-user', {
    bot: { name: input.botName },
    reason: input.reason === 'compact' ? '上下文压缩' : '上下文重置',
    memory: {
      entries:
        input.memoryView.entries.length > 0
          ? input.memoryView.entries.map((entry, index) => `[${index + 1}] ${entry}`).join('\n')
          : '（空）',
      capacity: input.nearCap
        ? renderPrompt('memory/distill-dm-capacity-near', { memory: memoryNumbers })
        : renderPrompt('memory/distill-dm-capacity-normal', { memory: memoryNumbers }),
    },
    window: {
      count: input.window.length,
      lines: input.window
        .map((entry) => `${entry.role === 'user' ? '用户' : 'Bot'}：${clipBlock(entry.text, 400)}`)
        .join('\n'),
    },
  });

  return buildSingleTurnMessages(DM_DISTILL_SYSTEM_PROMPT, userPrompt, input.now);
}

async function readWorkerEntries(conversation: Conversation, ctx: Context): Promise<EntryRecord[]> {
  const items: EntryRecord[] = [];
  let cursor: Cursor | undefined;
  for (let page = 0; page < MAX_WORKER_SCAN_PAGES; page += 1) {
    const chunk = await conversation.entries({ order: 'ascending' }, ENTRY_PAGE_SIZE, cursor, ctx);
    items.push(...chunk.items);
    cursor = chunk.next;
    if (!cursor) break;
  }
  return items;
}

/** Read up to `MAX_DM_SCAN_PAGES` recent DM entry pages and return them in ascending chronological order. */
export async function readRecentDmEntriesAscending(conversation: Conversation, ctx: Context): Promise<EntryRecord[]> {
  const pagesNewestFirst: EntryRecord[][] = [];
  let cursor: Cursor | undefined;
  for (let page = 0; page < MAX_DM_SCAN_PAGES; page += 1) {
    const chunk = await conversation.entries({ order: 'descending' }, ENTRY_PAGE_SIZE, cursor, ctx);
    if (chunk.items.length > 0) pagesNewestFirst.push([...chunk.items]);
    cursor = chunk.next;
    if (!cursor) break;
  }
  const chronological: EntryRecord[] = [];
  for (let p = pagesNewestFirst.length - 1; p >= 0; p -= 1) {
    const page = pagesNewestFirst[p]!;
    for (let i = page.length - 1; i >= 0; i -= 1) {
      chronological.push(page[i]!);
    }
  }
  return chronological;
}

/**
 * Gather the entries this work order actually produced (D131).
 *
 * A dedicated work-order session is read whole. A historical row whose session id is still the executor dm
 * is read as that dm's task interval, so unrelated chat stays out. Conversations the harness task owns, and
 * private subagents whose parent is the work-order session, are included: their conclusions are part of the work.
 */
export async function loadTaskExecutionEntries(
  harness: Harness,
  board: BoardTask,
  ctx: Context,
  db: { listSubagents(filter: { parentConversationId?: string; limit?: number }): { subagentConversationId: string | null }[] },
): Promise<EntryRecord[]> {
  const combined: EntryRecord[] = [];
  const sessionIds = new Set<string>();

  if (board.runtimeTaskId) {
    const numericOwner = Number(board.runtimeTaskId);
    if (Number.isFinite(numericOwner) && numericOwner > 0) {
      const owned = await harness.commit(
        async (tx) => (await tx.scanConversations({ ownerTaskId: numericOwner as never }, 20)).items,
        ctx,
      );
      for (const item of owned) sessionIds.add(conversationKey(item.id));
    }
  }
  if (board.taskConversationId) {
    sessionIds.add(board.taskConversationId);
    for (const run of db.listSubagents({ parentConversationId: board.taskConversationId, limit: 50 })) {
      if (run.subagentConversationId) sessionIds.add(run.subagentConversationId);
    }
  }

  const dedicated = Boolean(board.taskConversationId) && board.taskConversationId !== board.conversationId;
  if (!dedicated && board.conversationId) {
    const dm = await harness.conversation(conversationIdOf(board.conversationId), ctx);
    if (dm) {
      const dmEntries = await readRecentDmEntriesAscending(dm, ctx);
      combined.push(...collectDmTaskEntries(dmEntries, board.id, board.runtimeTaskId));
    }
  }

  for (const sessionId of sessionIds) {
    if (!dedicated && sessionId === board.conversationId) continue;
    const session = await harness.conversation(conversationIdOf(sessionId), ctx);
    if (session) combined.push(...(await readWorkerEntries(session, ctx)));
  }

  return combined;
}

/** Collect 1-based indices of `MEMORY.md` entries carrying a `pin` marker (M-c). */
export function collectPinnedIndices(memory: MemoryStore, bot: BotConfig): Set<number> {
  return new Set(
    memory
      .entriesRaw('bot', bot)
      .flatMap((entry, index) => (entryMeta(entry)?.pin ? [index + 1] : [])),
  );
}

/** Build a state recorder that persists distillation settlement status into `memoryDb`. */
export function createSettledMarker(
  memoryDb: MemoryDb,
  stateKey: string,
): (outcome: DistillOutcome) => DistillOutcome {
  return (outcome: DistillOutcome): DistillOutcome => {
    memoryDb.setState(
      stateKey,
      JSON.stringify({ at: Date.now(), status: outcome.status, action: outcome.action, reason: outcome.reason }),
    );
    return outcome;
  };
}

/** Verify the bot exists, has the memory plugin enabled, and permits automatic review distillation. */
export function resolveDistillBot(
  deps: DistillDeps,
  botId: string,
): { bot: BotConfig; reviewModel: ModelRef | null } | { skipped: DistillOutcome } {
  const bot = deps.store.getBot(botId);
  if (!bot) return { skipped: { status: 'skipped', reason: 'missing_bot' } };

  if (!resolvePluginIds({ bot, known: PLUGIN_META }).includes('memory')) {
    return { skipped: { status: 'skipped', reason: 'plugin_disabled' } };
  }

  const config = resolveMemoryConfig(bot);
  if (config.autoReview !== 'review' && config.autoReview !== 'both') {
    return { skipped: { status: 'skipped', reason: 'auto_review_off' } };
  }

  return { bot, reviewModel: config.reviewModel };
}

/** Resolve the chat model used for background memory distillation. */
export function resolveReviewChatModel(
  models: ModelManager,
  bot: BotConfig,
  reviewModel: ModelRef | null,
): Model<Api> | undefined {
  const ref = reviewModel ?? bot.model ?? models.defaultModelRef();
  return models.findModel(ref);
}

function assistantResponseText(message: AssistantMessage): string {
  return message.content
    .flatMap((part) => (part.type === 'text' ? [part.text] : []))
    .join('\n')
    .trim();
}

/**
 * Invoke the distillation review model once and normalize abort/error outcomes.
 *
 * `thinking` defaults to `'off'` (trace / dm / risk review never pay for reasoning); a caller may pass an
 * explicit level instead. Either way the request carries
 * `clampThinkingLevel(model, level)`, i.e. only a level this model really accepts. A model without
 * reasoning collapses to `'off'` here, and the substitution is logged so an operator can tell which
 * level actually ran.
 */
export async function invokeDistillModel(input: {
  models: ModelManager;
  model: Model<Api>;
  messages: Message[];
  signal?: AbortSignal;
  logContext: string;
  thinking?: ThinkingLevel;
  maxTokens?: number;
  onUsage?: (usage: AssistantMessage['usage'], model: Model<Api>) => void;
}): Promise<{ rawText: string; thinking: ThinkingLevel } | { settled: boolean; outcome: DistillOutcome }> {
  const requested = input.thinking ?? 'off';
  const thinking = clampThinkingLevel(input.model, requested) as ThinkingLevel;
  if (thinking !== requested) {
    log.info(`${input.logContext} 模型 ${input.model.id} 不支持 thinking=${requested}，实际使用 ${thinking}`);
  }
  const response = await input.models.models.completeSimple(
    input.model,
    { messages: input.messages },
    {
      cacheRetention: 'none',
      maxTokens: input.maxTokens ?? DISTILL_MAX_OUTPUT_TOKENS,
      signal: input.signal,
      ...(thinking === 'off' ? {} : { reasoning: thinking }),
    },
  );

  try {
    input.onUsage?.(response.usage, input.model);
  } catch (error) {
    log.warn(`${input.logContext} recording model usage failed:`, error);
  }

  if (input.signal?.aborted) {
    return { settled: false, outcome: { status: 'skipped', reason: 'aborted' } };
  }
  if (response.stopReason === 'error' || response.stopReason === 'aborted') {
    log.warn(
      `${input.logContext} model call ended with ${response.stopReason}${
        response.errorMessage ? `: ${response.errorMessage}` : ''
      }`,
    );
    return { settled: true, outcome: { status: 'skipped', reason: `model_${response.stopReason}` } };
  }

  return { rawText: assistantResponseText(response), thinking };
}

/** Deduplicate concurrent in-flight distillation runs sharing the same idempotency key. */
export function runSingleFlightDistill(
  inFlight: Map<string, Promise<DistillOutcome>>,
  key: string,
  runner: () => Promise<DistillOutcome>,
): Promise<DistillOutcome> {
  const existing = inFlight.get(key);
  if (existing) return existing;
  const run = runner().finally(() => {
    if (inFlight.get(key) === run) inFlight.delete(key);
  });
  inFlight.set(key, run);
  return run;
}

/** Build a durable background distillation task definition (`app.memory.distill*`). */
export function defineDistillTask<TInput>(options: {
  name: string;
  run: (input: TInput, ctx: Context, signal: AbortSignal) => Promise<DistillOutcome>;
  errorMessage: (input: TInput) => string;
}) {
  return defineTask<TInput, { phase: 'distill' }, DistillOutcome, object>({
    name: options.name,
    version: 1,
    initial: () => ({ phase: 'distill' }),
    phases: {
      distill: async (task, runtime, ctx) => {
        let result: DistillOutcome;
        try {
          result = await options.run(task.input, ctx, runtime.signal);
        } catch (error) {
          if (runtime.signal.aborted) return;
          log.warn(options.errorMessage(task.input), error);
          result = { status: 'skipped', reason: 'exception' };
        }
        if (runtime.signal.aborted) return;

        await runtime.commit(
          () => ({ status: 'terminal', outcome: { status: 'completed', result } }),
          ctx,
        );
      },
    },
    abort: async (_task, runtime, ctx) => {
      await runtime.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), ctx);
    },
  });
}
