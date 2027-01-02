import fs from 'node:fs';
import path from 'node:path';
import type { Message } from '@earendil-works/pi-ai';
import { botMemoryDir } from '../config.js';
import { CAPACITY_REPLACE_ONLY_PCT } from '../contracts/memory.js';
import type { BotConfig } from '../domain/types.js';
import { renderPrompt } from '../prompts/render.js';
import type { MemoryDb } from './db.js';
import {
  MAX_DISTILLED_ENTRY_CHARS,
  MAX_DISTILLED_SUMMARY_CHARS,
  MAX_DISTILLED_TOPIC_CHARS,
  clipBlock,
  collapseOneLine,
  isNearMemoryCap,
  normalizeEntryText,
  parseJsonObjectRecord,
} from './distill-trace.js';
import { JOURNAL_DIR, journalDay } from './journal.js';
import { entryBody, entryMeta } from './store.js';
import type { MemoryStore, MemoryView } from './store.js';

export const CONSOLIDATE_MAX_OUTPUT_TOKENS = 4096;
export const MAX_CONSOLIDATE_OPS = 20;
export const MAX_ENTRIES_INPUT_CHARS = 8000;
export const MAX_TOPICS_INPUT_CHARS = 3000;
export const MAX_JOURNAL_INPUT_CHARS = 6000;
export const MAX_TOTAL_INPUT_CHARS = 18000;
export const MAX_RECALL_SIGNALS = 15;
const MAX_JOURNAL_LOOKBACK_DAYS = 14;
const DEFAULT_FIRST_RUN_LOOKBACK_DAYS = 7;
const MAX_BRIEFING_ITEMS = 20;
export const MAX_BRIEFING_ITEM_CHARS = 200;

/** Delivery-receipt patterns that belong on the task board, never in durable `MEMORY.md`. */
export const TASK_RECEIPT_POLLUTION =
  /\[任务\s*#[A-Za-z0-9_-]+|(?:^|\s)任务\s*#[A-Za-z0-9_-]+|(?:^|[\s(（])#t[a-z0-9]{5,}\b/iu;

const JOURNAL_FILE_RE = /^(\d{4}-\d{2}-\d{2})\.md$/;
const JOURNAL_META_RE = /\s*<!--\s*m:([^\s>]+)\s+src:([^\s>]+)\s*-->\s*$/;

const CONSOLIDATE_SYSTEM_PROMPT = renderPrompt('memory/consolidate-system', {
  memory: { replaceOnlyPct: CAPACITY_REPLACE_ONLY_PCT },
});

export type ConsolidateOp =
  | { action: 'add'; content: string }
  | { action: 'replace'; index: number; content: string }
  | { action: 'remove'; index: number }
  | {
      action: 'archive_to_topic';
      topic: string;
      title: string;
      indices: number[];
      content: string;
      summary?: string;
    };

export interface ParsedConsolidateBriefing {
  summary: string;
  added: string[];
  merged: string[];
  promoted: string[];
  archived: string[];
  removed: string[];
  pendingConflicts: string[];
  skillSuggestions: string[];
}

export interface ConsolidatePlan {
  ops: ConsolidateOp[];
  briefing: ParsedConsolidateBriefing;
}

export interface ConsolidateInputs {
  memoryView: MemoryView;
  rawEntries: string[];
  pinnedIndices: Set<number>;
  nearCap: boolean;
  topicsSummary: string;
  journalLines: string[];
  recallSignals: { kind: string; key: string; hits: number; distinctQueries: number; lastHitAt: number }[];
}

export function normalizeTopicSlug(raw: string): string {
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

export function stripLeadingH1(markdown: string): string {
  return markdown.replace(/^#\s+[^\n]+\n+/, '').trim();
}

/** Collect incremental journal lines since `lastAt` (excluding `src:flush` lines to avoid self-echo). */
export function collectIncrementalJournalLines(botId: string, lastAt: number, now: number): string[] {
  const dir = path.join(botMemoryDir(botId), JOURNAL_DIR);
  let names: string[];
  try {
    names = fs
      .readdirSync(dir)
      .filter((name) => JOURNAL_FILE_RE.test(name))
      .sort();
  } catch {
    return [];
  }

  const lookbackStart = now - MAX_JOURNAL_LOOKBACK_DAYS * 86_400_000;
  const effectiveSince = lastAt > 0 ? Math.max(lastAt, lookbackStart) : now - DEFAULT_FIRST_RUN_LOOKBACK_DAYS * 86_400_000;
  const minDay = journalDay(effectiveSince);
  const maxDay = journalDay(now);

  const collected: string[] = [];
  for (const name of names) {
    const day = JOURNAL_FILE_RE.exec(name)?.[1];
    if (!day || day < minDay || day > maxDay) continue;
    let content: string;
    try {
      content = fs.readFileSync(path.join(dir, name), 'utf-8');
    } catch {
      continue;
    }
    for (const rawLine of content.split('\n')) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      const meta = JOURNAL_META_RE.exec(trimmed);
      if (meta) {
        const src = meta[2]!;
        if (src === 'flush') continue;
        const parsedMs = Date.parse(meta[1]!);
        if (lastAt > 0 && Number.isFinite(parsedMs) && parsedMs <= lastAt) continue;
      }
      const body = trimmed.replace(JOURNAL_META_RE, '').trim();
      if (!body) continue;
      collected.push(`${day} ${collapseOneLine(body, 220)}`);
    }
  }

  // Keep the newest lines when exceeding the journal input character budget.
  const kept: string[] = [];
  let used = 0;
  for (let i = collected.length - 1; i >= 0; i -= 1) {
    const line = collected[i]!;
    if (used + line.length + 1 > MAX_JOURNAL_INPUT_CHARS) break;
    kept.push(line);
    used += line.length + 1;
  }
  return kept.reverse();
}

function summarizeTopics(memory: MemoryStore, bot: BotConfig, topics: readonly string[]): string {
  if (topics.length === 0) return '（当前尚无主题文件）';
  const lines: string[] = [];
  let used = 0;
  for (const name of topics) {
    const text = memory.readTopic('bot', name, bot);
    const title = /^#\s+(.+)$/m.exec(text)?.[1]?.trim() ?? name.replace(/\.md$/, '');
    const preview = collapseOneLine(stripLeadingH1(text), 100);
    const line = `- ${name}（${text.length}字）：${title}${preview ? `｜${preview}` : ''}`;
    if (used + line.length + 1 > MAX_TOPICS_INPUT_CHARS) {
      lines.push(`…（其余 ${topics.length - lines.length} 个主题文件已省略）`);
      break;
    }
    lines.push(line);
    used += line.length + 1;
  }
  return lines.join('\n');
}

export function gatherConsolidateInputs(
  memory: MemoryStore,
  memoryDb: MemoryDb,
  bot: BotConfig,
  lastAt: number,
  now: number,
): ConsolidateInputs {
  const memoryView = memory.read('bot', bot);
  const rawEntries = memory.entriesRaw('bot', bot);
  const pinnedIndices = new Set<number>();
  for (let i = 0; i < rawEntries.length; i += 1) {
    if (entryMeta(rawEntries[i]!)?.pin) pinnedIndices.add(i + 1);
  }
  const nearCap = isNearMemoryCap(memoryView);
  const topicsSummary = summarizeTopics(memory, bot, memoryView.topics);
  const journalLines = collectIncrementalJournalLines(bot.id, lastAt, now);
  const recallSignals = memoryDb.topRecallSignals(bot.id, MAX_RECALL_SIGNALS);
  return { memoryView, rawEntries, pinnedIndices, nearCap, topicsSummary, journalLines, recallSignals };
}

/**
 * Render the entries section of the consolidation prompt.
 * `shown` is the number of entries that actually appear in `text` — the only indices the model can target.
 */
function formatEntriesSection(rawEntries: readonly string[]): { text: string; shown: number } {
  if (rawEntries.length === 0) return { text: '（当前为空）', shown: 0 };
  const blocks: string[] = [];
  let used = 0;
  let shown = 0;
  for (let i = 0; i < rawEntries.length; i += 1) {
    const raw = rawEntries[i]!;
    const meta = entryMeta(raw);
    const tags: string[] = [];
    if (meta?.m) tags.push(`m:${meta.m}`);
    if (meta?.src) tags.push(`src:${meta.src}`);
    if (meta?.pin) tags.push('pin');
    const header = `[${i + 1}]${tags.length > 0 ? ` (${tags.join(' ')})` : ''}`;
    const line = `${header} ${entryBody(raw)}`;
    if (used + line.length + 2 > MAX_ENTRIES_INPUT_CHARS) {
      blocks.push(`…（其余 ${rawEntries.length - i} 条因输入预算已省略）`);
      break;
    }
    blocks.push(line);
    used += line.length + 2;
    shown = i + 1;
  }
  return { text: blocks.join('\n\n'), shown };
}

/**
 * How many entries the consolidation prompt actually displays to the model (the rest are omitted by the input
 * budget). Used as the index upper bound for plan validation so the model cannot target an entry it never saw.
 */
export function displayedEntryCount(rawEntries: readonly string[]): number {
  return formatEntriesSection(rawEntries).shown;
}

function formatSignalsSection(
  signals: readonly { kind: string; key: string; hits: number; distinctQueries: number; lastHitAt: number }[],
): string {
  if (signals.length === 0) return '（暂无检索信号）';
  return signals
    .slice(0, MAX_RECALL_SIGNALS)
    .map((s) => `- [${s.kind}] ${collapseOneLine(s.key, 120)} · 命中 ${s.hits} 次 / 不同查询 ${s.distinctQueries} 个 · 最近 ${journalDay(s.lastHitAt)}`)
    .join('\n');
}

export function buildConsolidateMessages(input: {
  bot: BotConfig;
  inputs: ConsolidateInputs;
  now: number;
}): Message[] {
  const { inputs } = input;
  const limit = Math.max(1, inputs.memoryView.limit);
  const pct = Math.min(100, Math.round((inputs.memoryView.used / limit) * 100));
  const capacityNotice = inputs.nearCap
    ? `当前容量 ${inputs.memoryView.used}/${limit}（${pct}%，已达 ${CAPACITY_REPLACE_ONLY_PCT}% 阈值：禁止 add，优先合并/归档/删除）`
    : `当前容量 ${inputs.memoryView.used}/${limit}（${pct}%）`;

  const entriesSection = formatEntriesSection(inputs.rawEntries).text;
  let journalSection = inputs.journalLines.length > 0 ? inputs.journalLines.join('\n') : '（本次窗口无新增 journal）';
  let topicsSection = inputs.topicsSummary;
  const signalsSection = formatSignalsSection(inputs.recallSignals);

  const renderUser = () =>
    renderPrompt('memory/consolidate-user', {
      bot: { name: input.bot.name, id: input.bot.id },
      today: journalDay(input.now),
      memory: {
        capacity: capacityNotice,
        entries: entriesSection,
        topics: topicsSection,
      },
      journal: journalSection,
      signals: signalsSection,
    });

  let userPrompt = renderUser();
  if (userPrompt.length > MAX_TOTAL_INPUT_CHARS) {
    const excess = userPrompt.length - MAX_TOTAL_INPUT_CHARS;
    if (journalSection.length > excess + 200) {
      journalSection = clipBlock(journalSection, Math.max(200, journalSection.length - excess));
    } else {
      journalSection = clipBlock(journalSection, 200);
      const remaining = renderUser().length - MAX_TOTAL_INPUT_CHARS;
      if (remaining > 0) {
        topicsSection = clipBlock(topicsSection, Math.max(200, topicsSection.length - remaining));
      }
    }
    userPrompt = clipBlock(renderUser(), MAX_TOTAL_INPUT_CHARS - 10);
  }

  return [
    { role: 'system', content: CONSOLIDATE_SYSTEM_PROMPT, timestamp: input.now },
    { role: 'user', content: [{ type: 'text', text: userPrompt }], timestamp: input.now },
  ];
}

function normalizeStringList(raw: unknown): string[] | null {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) return null;
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') return null;
    const clean = collapseOneLine(item, MAX_BRIEFING_ITEM_CHARS);
    if (clean) out.push(clean);
    if (out.length >= MAX_BRIEFING_ITEMS) break;
  }
  return out;
}

function parseBriefing(raw: unknown, requirePresent: boolean): ParsedConsolidateBriefing | { errorReason: string } {
  if (raw === undefined || raw === null) {
    if (requirePresent) return { errorReason: 'missing_briefing' };
    return {
      summary: '',
      added: [],
      merged: [],
      promoted: [],
      archived: [],
      removed: [],
      pendingConflicts: [],
      skillSuggestions: [],
    };
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) return { errorReason: 'invalid_briefing' };
  const record = raw as Record<string, unknown>;
  if (record.summary !== undefined && typeof record.summary !== 'string') {
    return { errorReason: 'invalid_briefing_summary' };
  }
  const added = normalizeStringList(record.added);
  const merged = normalizeStringList(record.merged);
  const promoted = normalizeStringList(record.promoted);
  const archived = normalizeStringList(record.archived);
  const removed = normalizeStringList(record.removed);
  const pendingConflicts = normalizeStringList(record.pendingConflicts);
  const skillSuggestions = normalizeStringList(record.skillSuggestions);
  if (!added || !merged || !promoted || !archived || !removed || !pendingConflicts || !skillSuggestions) {
    return { errorReason: 'invalid_briefing_list' };
  }
  return {
    summary: typeof record.summary === 'string' ? collapseOneLine(record.summary, MAX_BRIEFING_ITEM_CHARS) : '',
    added,
    merged,
    promoted,
    archived,
    removed,
    pendingConflicts,
    skillSuggestions,
  };
}

/**
 * Entry indices must be raw JSON numbers that are integers: `Number(true) === 1` and `Number("1") === 1` would
 * otherwise silently accept booleans/strings instead of failing the plan closed.
 */
function readEntryIndex(raw: unknown): number | null {
  return typeof raw === 'number' && Number.isInteger(raw) ? raw : null;
}

function parseOneOp(
  raw: unknown,
  entryCount: number,
  claimedIndices: Set<number>,
): ConsolidateOp | { errorReason: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { errorReason: 'invalid_op' };
  const record = raw as Record<string, unknown>;
  if (record.scope !== undefined && record.scope !== 'bot') {
    return { errorReason: 'invalid_scope' };
  }
  const action = typeof record.action === 'string' ? record.action.trim().toLowerCase() : '';

  if (action === 'add') {
    const content = typeof record.content === 'string' ? normalizeEntryText(record.content) : '';
    if (!content) return { errorReason: 'empty_content' };
    if (content.length > MAX_DISTILLED_ENTRY_CHARS) return { errorReason: 'entry_too_long' };
    if (TASK_RECEIPT_POLLUTION.test(content)) return { errorReason: 'task_receipt_pollution' };
    return { action: 'add', content };
  }

  if (action === 'replace') {
    const index = readEntryIndex(record.index);
    if (index === null) return { errorReason: 'invalid_index' };
    if (index < 1 || index > entryCount) return { errorReason: 'index_out_of_range' };
    if (claimedIndices.has(index)) return { errorReason: 'duplicate_target_index' };
    const content = typeof record.content === 'string' ? normalizeEntryText(record.content) : '';
    if (!content) return { errorReason: 'empty_content' };
    if (content.length > MAX_DISTILLED_ENTRY_CHARS) return { errorReason: 'entry_too_long' };
    if (TASK_RECEIPT_POLLUTION.test(content)) return { errorReason: 'task_receipt_pollution' };
    claimedIndices.add(index);
    return { action: 'replace', index, content };
  }

  if (action === 'remove') {
    const index = readEntryIndex(record.index);
    if (index === null) return { errorReason: 'invalid_index' };
    if (index < 1 || index > entryCount) return { errorReason: 'index_out_of_range' };
    if (claimedIndices.has(index)) return { errorReason: 'duplicate_target_index' };
    claimedIndices.add(index);
    return { action: 'remove', index };
  }

  if (action === 'archive_to_topic') {
    const topic = typeof record.topic === 'string' ? normalizeTopicSlug(record.topic) : '';
    if (!topic) return { errorReason: 'bad_topic' };
    const title = typeof record.title === 'string' ? collapseOneLine(record.title.replace(/^#+\s*/, ''), 80) : '';
    if (!title) return { errorReason: 'empty_title' };
    if (!Array.isArray(record.indices) || record.indices.length === 0) return { errorReason: 'bad_indices' };
    const indices: number[] = [];
    for (const rawIdx of record.indices) {
      const idx = readEntryIndex(rawIdx);
      if (idx === null) return { errorReason: 'invalid_index' };
      if (idx < 1 || idx > entryCount) return { errorReason: 'index_out_of_range' };
      if (claimedIndices.has(idx) || indices.includes(idx)) return { errorReason: 'duplicate_target_index' };
      indices.push(idx);
    }
    const content = typeof record.content === 'string' ? normalizeEntryText(record.content) : '';
    if (!content) return { errorReason: 'empty_content' };
    if (content.length > MAX_DISTILLED_TOPIC_CHARS) return { errorReason: 'topic_too_long' };
    const summary = typeof record.summary === 'string' ? normalizeEntryText(record.summary) : '';
    if (summary.length > MAX_DISTILLED_SUMMARY_CHARS) return { errorReason: 'summary_too_long' };
    if (
      TASK_RECEIPT_POLLUTION.test(content) ||
      TASK_RECEIPT_POLLUTION.test(title) ||
      (summary && TASK_RECEIPT_POLLUTION.test(summary))
    ) {
      return { errorReason: 'task_receipt_pollution' };
    }
    for (const idx of indices) claimedIndices.add(idx);
    return {
      action: 'archive_to_topic',
      topic,
      title,
      indices,
      content,
      ...(summary ? { summary } : {}),
    };
  }

  return { errorReason: `unknown_action:${action || 'missing'}` };
}

/**
 * Strictly parse and validate the full consolidation JSON response before touching any file.
 * `entryCount` is the number of entries actually displayed to the model (`displayedEntryCount(rawEntries)`), not the
 * raw entry total — indices beyond the input budget are rejected so the model can only target entries it saw.
 * Any schema violation fails closed (`errorReason`).
 */
export function parseConsolidatePlan(
  rawText: string,
  entryCount: number,
): ConsolidatePlan | { errorReason: string } {
  if (!rawText.trim()) return { errorReason: 'empty_response' };
  const parsed = parseJsonObjectRecord(rawText, { stripFences: true, malformedReason: 'malformed_json' });
  if ('errorReason' in parsed) return parsed;

  const { record } = parsed;
  if (!Array.isArray(record.ops)) return { errorReason: 'missing_ops' };
  if (record.ops.length > MAX_CONSOLIDATE_OPS) return { errorReason: 'too_many_ops' };

  const claimedIndices = new Set<number>();
  const ops: ConsolidateOp[] = [];
  for (const rawOp of record.ops) {
    const op = parseOneOp(rawOp, entryCount, claimedIndices);
    if ('errorReason' in op) return op;
    ops.push(op);
  }

  const briefing = parseBriefing(record.briefing, ops.length > 0);
  if ('errorReason' in briefing) return briefing;

  return { ops, briefing };
}
