import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Context } from '@earendil-works/chord';
import type { Api, Message, Model } from '@earendil-works/pi-ai';
import { botMemoryDir } from '../config.js';
import { THINKING_LEVELS } from '../contracts/bot.js';
import { CAPACITY_REPLACE_ONLY_PCT, type MemoryActor } from '../contracts/memory.js';
import type { SettingValue } from '../contracts/settings.js';
import { resolvePluginIds } from '../domain/plugins.js';
import { resolveInstanceTimezone, resolveSettings } from '../domain/settings.js';
import type { BotConfig, ThinkingLevel } from '../domain/types.js';
import type { ModelManager } from '../runtime/models.js';
import { createLogger } from '../log.js';
import { PLUGIN_META } from '../plugins/index.js';
import { renderPrompt } from '../prompts/render.js';
import {
  MAX_DISTILLED_ENTRY_CHARS,
  MAX_DISTILLED_SUMMARY_CHARS,
  MAX_DISTILLED_TOPIC_CHARS,
  clipBlock,
  collapseOneLine,
  collectPinnedIndices,
  defineDistillTask,
  invokeDistillModel,
  isNearMemoryCap,
  normalizeEntryText,
  parseJsonObjectRecord,
  type DistillDeps,
  type DistillOutcome,
} from './distill-trace.js';
import { JOURNAL_DIR, journalDay } from './journal.js';
import { entryMeta } from './store.js';

const log = createLogger('memory-dream');

export const DREAM_TASK_NAME = 'app.memory.dream';
export const DREAM_LOOKBACK_DAYS = 7;
export const MAX_DREAM_OPS = 8;
export const MAX_DREAM_JOURNAL_CHARS = 6000;
export const DEFAULT_DREAM_SWEEP_MS = 60 * 60 * 1000;
export const DREAM_INITIAL_DELAY_MS = 120_000;

const TASK_RECEIPT_POLLUTION = /(?:任务|分身)\s*#[ts][a-z0-9-]+/i;
const TOPIC_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;

const dreamInFlight = new Map<string, Promise<DreamOutcome>>();

export type DreamOp =
  | { action: 'merge'; indices: number[]; content: string }
  | { action: 'replace'; index: number; content: string }
  | { action: 'prune'; indices: number[]; reason?: string }
  | {
      action: 'archive_to_topic';
      topic: string;
      title: string;
      indices: number[];
      content: string;
      summary?: string;
    }
  | { action: 'promote'; content: string };

export interface DreamDecision {
  ops: DreamOp[];
}

export interface DreamInput {
  botId: string;
  now?: number;
  force?: boolean;
  trigger?: 'periodic' | 'manual';
  memoryDir?: string;
}

export interface DreamOutcome {
  status: 'done' | 'skipped';
  reason: string;
  appliedOps: number;
  changed: boolean;
  merged: number;
  replaced: number;
  pruned: number;
  archived: number;
  promoted: number;
  fingerprint?: string;
  day?: string;
}

interface DreamCursorRecord {
  at: number;
  fingerprint: string;
  opsCount: number;
}

export function dreamStateKey(botId: string, day: string): string {
  return `dream:${botId}:${day}`;
}

export function dreamLastKey(botId: string): string {
  return `dream:last:${botId}`;
}

function emptyOutcome(
  status: 'done' | 'skipped',
  reason: string,
  extra?: Partial<DreamOutcome>,
): DreamOutcome {
  return {
    status,
    reason,
    appliedOps: 0,
    changed: false,
    merged: 0,
    replaced: 0,
    pruned: 0,
    archived: 0,
    promoted: 0,
    ...extra,
  };
}

function parseCursor(raw: string | undefined): DreamCursorRecord | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Partial<DreamCursorRecord>;
    if (typeof parsed.at === 'number' && typeof parsed.fingerprint === 'string') {
      return {
        at: parsed.at,
        fingerprint: parsed.fingerprint,
        opsCount: typeof parsed.opsCount === 'number' ? parsed.opsCount : 0,
      };
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function computeDreamFingerprint(parts: string[]): string {
  return crypto.createHash('sha256').update(parts.join('\n===\n')).digest('hex').slice(0, 24);
}

function sanitizeTopicSlug(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/\.md$/i, '')
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
}

function parsePositiveIndices(raw: unknown): number[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<number>();
  const out: number[] = [];
  for (const item of raw) {
    if (typeof item === 'number' && Number.isInteger(item) && item > 0 && !seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

function clipAndNormalizeEntry(raw: string, maxChars: number): string {
  const normalized = normalizeEntryText(raw).replace(/\s+/g, ' ').trim();
  if (!normalized) return '';
  return normalized.length <= maxChars ? normalized : normalized.slice(0, maxChars).trimEnd();
}

export function parseDreamDecision(rawText: string): DreamDecision {
  const parsed = parseJsonObjectRecord(rawText, {
    stripFences: true,
    malformedReason: 'malformed_json',
  });
  if ('errorReason' in parsed) return { ops: [] };

  const obj = parsed.record;
  const rawOps = Array.isArray(obj.ops) ? obj.ops : [];
  const ops: DreamOp[] = [];
  for (const item of rawOps) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const action = typeof rec.action === 'string' ? rec.action.trim() : '';

    if (action === 'merge') {
      const indices = parsePositiveIndices(rec.indices);
      const content =
        typeof rec.content === 'string' ? clipAndNormalizeEntry(rec.content, MAX_DISTILLED_ENTRY_CHARS) : '';
      if (indices.length >= 2 && content) {
        ops.push({ action: 'merge', indices, content });
      }
    } else if (action === 'replace') {
      const index = typeof rec.index === 'number' && Number.isInteger(rec.index) && rec.index > 0 ? rec.index : 0;
      const content =
        typeof rec.content === 'string' ? clipAndNormalizeEntry(rec.content, MAX_DISTILLED_ENTRY_CHARS) : '';
      if (index > 0 && content) {
        ops.push({ action: 'replace', index, content });
      }
    } else if (action === 'prune') {
      const indices = parsePositiveIndices(rec.indices);
      const reason = typeof rec.reason === 'string' ? collapseOneLine(rec.reason, 120) : undefined;
      if (indices.length >= 1) {
        ops.push({ action: 'prune', indices, reason });
      }
    } else if (action === 'archive_to_topic') {
      const topic = typeof rec.topic === 'string' ? sanitizeTopicSlug(rec.topic) : '';
      const title = typeof rec.title === 'string' ? collapseOneLine(rec.title, 80) : '';
      const indices = parsePositiveIndices(rec.indices);
      const content = typeof rec.content === 'string' ? clipBlock(rec.content, MAX_DISTILLED_TOPIC_CHARS) : '';
      const summary =
        typeof rec.summary === 'string' ? clipAndNormalizeEntry(rec.summary, MAX_DISTILLED_SUMMARY_CHARS) : undefined;
      if (TOPIC_SLUG_RE.test(topic) && indices.length >= 1 && content) {
        ops.push({
          action: 'archive_to_topic',
          topic,
          title: title || topic,
          indices,
          content,
          summary: summary || undefined,
        });
      }
    } else if (action === 'promote') {
      const content =
        typeof rec.content === 'string' ? clipAndNormalizeEntry(rec.content, MAX_DISTILLED_ENTRY_CHARS) : '';
      if (content) {
        ops.push({ action: 'promote', content });
      }
    }

    if (ops.length >= MAX_DREAM_OPS) break;
  }

  return { ops };
}

export async function collectRecentJournals(
  botId: string,
  options?: { now?: number; lookbackDays?: number; timeZone?: string; memoryDir?: string },
): Promise<{ days: Array<{ day: string; content: string }>; text: string }> {
  const now = options?.now ?? Date.now();
  const lookbackDays = Math.max(1, Math.min(30, options?.lookbackDays ?? DREAM_LOOKBACK_DAYS));
  const memDir = options?.memoryDir ?? botMemoryDir(botId);
  const journalRoot = path.join(memDir, JOURNAL_DIR);

  const dayList: string[] = [];
  const seen = new Set<string>();
  for (let offset = lookbackDays - 1; offset >= 0; offset--) {
    const d = journalDay(now - offset * 86_400_000, options?.timeZone);
    if (!seen.has(d)) {
      seen.add(d);
      dayList.push(d);
    }
  }

  const days: Array<{ day: string; content: string }> = [];
  for (const day of dayList) {
    const file = path.join(journalRoot, `${day}.md`);
    try {
      const raw = (await fs.readFile(file, 'utf8')).trim();
      if (raw) {
        days.push({ day, content: raw });
      }
    } catch {
      // Missing journal day is normal.
    }
  }

  if (days.length === 0) {
    return { days: [], text: '（近期无每日记录）' };
  }

  // Keep newest days in full if we hit MAX_DREAM_JOURNAL_CHARS.
  const chunks: string[] = [];
  let remaining = MAX_DREAM_JOURNAL_CHARS;
  for (let i = days.length - 1; i >= 0; i--) {
    const item = days[i]!;
    const section = `## ${item.day}\n${item.content}`;
    if (section.length <= remaining) {
      chunks.unshift(section);
      remaining -= section.length + 2;
    } else if (remaining > 200) {
      chunks.unshift(clipBlock(section, remaining));
      remaining = 0;
      break;
    } else {
      break;
    }
  }

  return { days, text: chunks.join('\n\n') };
}

function hasInvalidDreamContent(text: string): boolean {
  return !text || TASK_RECEIPT_POLLUTION.test(text);
}

function mergeTopicMarkdown(existing: string, title: string, addition: string): string {
  const cleanAddition = addition.trim();
  if (!existing.trim()) {
    return `# ${title}\n\n${cleanAddition}\n`;
  }
  const trimmed = existing.trimEnd();
  if (trimmed.includes(cleanAddition)) {
    return `${trimmed}\n`;
  }
  return `${trimmed}\n\n---\n\n${cleanAddition}\n`;
}

export function validateAndApplyDreamDecision(
  decision: DreamDecision,
  deps: Pick<DistillDeps, 'memory'>,
  bot: BotConfig,
  actor: MemoryActor,
): DreamOutcome {
  if (decision.ops.length === 0) {
    return emptyOutcome('done', 'no_ops');
  }

  const view = deps.memory.read('bot', bot);
  const pinnedIndices = collectPinnedIndices(deps.memory, bot);
  const usedIndices = new Set<number>();

  // Capture oldText strings upfront so later removes never suffer index drift.
  const replacements: Array<{ oldText: string; content: string; kind: 'merge' | 'replace' | 'archive_summary' }> = [];
  const removals: Array<{ oldText: string; isExplicitPrune: boolean }> = [];
  const topicWrites: Array<{ topic: string; title: string; content: string }> = [];
  const promotes: string[] = [];

  let merged = 0;
  let replaced = 0;
  let pruned = 0;
  let archived = 0;
  let promoted = 0;

  const claimIndex = (idx: number): string | undefined => {
    if (!Number.isInteger(idx) || idx < 1 || idx > view.entries.length) return undefined;
    if (pinnedIndices.has(idx)) return undefined;
    if (usedIndices.has(idx)) return undefined;
    return view.entries[idx - 1];
  };

  for (const op of decision.ops) {
    if (op.action === 'merge') {
      if (hasInvalidDreamContent(op.content)) continue;
      const valid = op.indices.filter((i) => claimIndex(i) !== undefined);
      if (valid.length < 2) continue;
      const sorted = [...valid].sort((a, b) => a - b);
      const firstText = claimIndex(sorted[0]!)!;
      sorted.forEach((i) => usedIndices.add(i));
      replacements.push({ oldText: firstText, content: op.content, kind: 'merge' });
      for (let i = 1; i < sorted.length; i++) {
        removals.push({ oldText: view.entries[sorted[i]! - 1]!, isExplicitPrune: false });
      }
    } else if (op.action === 'replace') {
      if (hasInvalidDreamContent(op.content)) continue;
      const oldText = claimIndex(op.index);
      if (!oldText) continue;
      usedIndices.add(op.index);
      replacements.push({ oldText, content: op.content, kind: 'replace' });
    } else if (op.action === 'prune') {
      const valid = op.indices.filter((i) => claimIndex(i) !== undefined);
      if (valid.length === 0) continue;
      for (const idx of valid) {
        usedIndices.add(idx);
        removals.push({ oldText: view.entries[idx - 1]!, isExplicitPrune: true });
      }
    } else if (op.action === 'archive_to_topic') {
      if (hasInvalidDreamContent(op.content)) continue;
      if (op.summary && hasInvalidDreamContent(op.summary)) continue;
      const valid = op.indices.filter((i) => claimIndex(i) !== undefined);
      if (valid.length === 0) continue;
      const sorted = [...valid].sort((a, b) => a - b);
      sorted.forEach((i) => usedIndices.add(i));
      topicWrites.push({ topic: op.topic, title: op.title, content: op.content });
      if (op.summary) {
        replacements.push({
          oldText: view.entries[sorted[0]! - 1]!,
          content: op.summary,
          kind: 'archive_summary',
        });
        for (let i = 1; i < sorted.length; i++) {
          removals.push({ oldText: view.entries[sorted[i]! - 1]!, isExplicitPrune: false });
        }
      } else {
        for (const idx of sorted) {
          removals.push({ oldText: view.entries[idx - 1]!, isExplicitPrune: false });
        }
      }
    } else if (op.action === 'promote') {
      if (hasInvalidDreamContent(op.content)) continue;
      promotes.push(op.content);
    }
  }

  let appliedOps = 0;

  // 1. Persist topic files first so knowledge is saved before pruning L1 entries.
  let topicWritesOk = 0;
  for (const tw of topicWrites) {
    const existing = deps.memory.readTopic('bot', tw.topic, bot);
    const nextMd = mergeTopicMarkdown(existing, tw.title, tw.content);
    const res = deps.memory.writeTopic('bot', tw.topic, nextMd, bot, actor);
    if (!res.ok) {
      return emptyOutcome('skipped', `topic_write_rejected:${res.message}`);
    }
    topicWritesOk += 1;
    archived += 1;
  }

  // 2. Apply replacements by exact oldText.
  for (const rep of replacements) {
    const res = deps.memory.apply('bot', { action: 'replace', oldText: rep.oldText, content: rep.content }, bot, actor);
    if (res.ok) {
      appliedOps += 1;
      if (rep.kind === 'merge') merged += 1;
      else if (rep.kind === 'replace') replaced += 1;
    }
  }

  // 3. Apply removals by exact oldText.
  for (const item of removals) {
    const res = deps.memory.apply('bot', { action: 'remove', oldText: item.oldText }, bot, actor);
    if (res.ok) {
      appliedOps += 1;
      if (item.isExplicitPrune) pruned += 1;
    }
  }

  // 4. Promote cross-session patterns only when capacity is strictly below replace-only threshold.
  if (promotes.length > 0) {
    let currentView = deps.memory.read('bot', bot);
    const existingNorm = new Set(currentView.entries.map((e) => e.trim().toLowerCase()));

    for (const content of promotes) {
      if (isNearMemoryCap(currentView)) break;
      if (currentView.used + content.length > currentView.limit) continue;
      if (existingNorm.has(content.trim().toLowerCase())) continue;
      const res = deps.memory.apply('bot', { action: 'add', content }, bot, actor);
      if (res.ok) {
        currentView = res.view;
        existingNorm.add(content.trim().toLowerCase());
        promoted += 1;
        appliedOps += 1;
      }
    }
  }

  return {
    status: 'done',
    reason: appliedOps > 0 || topicWritesOk > 0 ? 'applied' : 'no_valid_ops',
    appliedOps,
    changed: appliedOps > 0 || topicWritesOk > 0,
    merged,
    replaced,
    pruned,
    archived,
    promoted,
  };
}

function formatTopicsSummary(topics: string[]): string {
  if (topics.length === 0) return '（无主题文件）';
  return topics.map((t) => `- ${t}`).join('\n');
}

function buildMemorySnapshotText(memory: DistillDeps['memory'], bot: BotConfig): {
  view: ReturnType<DistillDeps['memory']['read']>;
  snapshotText: string;
  topicsText: string;
} {
  const view = memory.read('bot', bot);
  const rawEntries = memory.entriesRaw('bot', bot);
  const snapshotText = rawEntries
    .map((raw, idx) => {
      const meta = entryMeta(raw);
      const clean = view.entries[idx] ?? raw;
      return meta?.pin ? `[${idx + 1}] [pin] ${clean}` : `[${idx + 1}] ${clean}`;
    })
    .join('\n');
  const topicsText = formatTopicsSummary(view.topics);
  return { view, snapshotText, topicsText };
}

/**
 * Model used for the periodic dream (D238): the global `memory.dreamModel`, else the global default model.
 *
 * Deliberately ignores `bot.model` and the memory plugin's per-bot `reviewModel`: 整理是实例级的后台动作，
 * 不该跟着「活跃的 Bot 用什么模型」漂移。A configured model that is no longer in the catalog falls back to
 * the default with a warning instead of silently skipping every sweep.
 */
export function resolveDreamChatModel(
  models: ModelManager,
  settings: Record<string, SettingValue>,
): Model<Api> | undefined {
  const configured = typeof settings['memory.dreamModel'] === 'string' ? settings['memory.dreamModel'].trim() : '';
  if (configured) {
    const found = models.findModel(configured);
    if (found) return found;
    log.warn(`memory.dreamModel「${configured}」不在模型目录里，改用全局默认模型`);
  }
  const fallback = models.defaultModelRef();
  return fallback ? models.findModel(fallback) : undefined;
}

/**
 * Thinking level for the dream: the global `memory.dreamThinking` (default `medium`), narrowed to the
 * contract's list. Whether the chosen model can actually do it is decided later by `clampThinkingLevel`
 * — a stale stored value must not stop the sweep.
 */
export function resolveDreamThinking(settings: Record<string, SettingValue>): ThinkingLevel {
  const raw = settings['memory.dreamThinking'];
  if (typeof raw === 'string' && THINKING_LEVELS.includes(raw as ThinkingLevel)) return raw as ThinkingLevel;
  return 'medium';
}

export type DreamDeps = Omit<DistillDeps, 'harness'> & {
  harness?: DistillDeps['harness'];
};

export async function dreamBotMemory(
  input: DreamInput,
  deps: DreamDeps,
  ctx?: Context,
  signal?: AbortSignal,
): Promise<DreamOutcome> {
  const key = `dream:${input.botId}`;
  const existing = dreamInFlight.get(key);
  if (existing) return existing;

  const run = runDreamBotMemory(input, deps, ctx, signal).finally(() => {
    if (dreamInFlight.get(key) === run) dreamInFlight.delete(key);
  });
  dreamInFlight.set(key, run);
  return run;
}

async function runDreamBotMemory(
  input: DreamInput,
  deps: DreamDeps,
  _ctx?: Context,
  signal?: AbortSignal,
): Promise<DreamOutcome> {
  const bot = deps.store.getBot(input.botId);
  if (!bot) return emptyOutcome('skipped', 'bot_not_found');

  if (!resolvePluginIds({ bot, known: PLUGIN_META }).includes('memory')) {
    return emptyOutcome('skipped', 'plugin_disabled');
  }

  const settings = resolveSettings(bot.id).values;
  if (!input.force && settings['memory.dreamEnabled'] === false) {
    return emptyOutcome('skipped', 'dream_disabled');
  }

  const now = input.now ?? Date.now();
  const intervalHoursRaw = Number(settings['memory.dreamIntervalHours'] ?? 24);
  const intervalHours = Number.isFinite(intervalHoursRaw) && intervalHoursRaw > 0 ? intervalHoursRaw : 24;
  const timeZone = resolveInstanceTimezone();
  const today = journalDay(now, timeZone);

  const { view, snapshotText: memorySnapshotText, topicsText } = buildMemorySnapshotText(deps.memory, bot);
  const journals = await collectRecentJournals(bot.id, {
    now,
    lookbackDays: DREAM_LOOKBACK_DAYS,
    timeZone,
    memoryDir: input.memoryDir,
  });

  if (view.entries.length === 0 && journals.days.length === 0) {
    return emptyOutcome('skipped', 'empty_memory_and_journals', { day: today });
  }

  const fingerprint = computeDreamFingerprint([memorySnapshotText, topicsText, journals.text]);

  if (!input.force) {
    const dayCursor = parseCursor(deps.memoryDb.state(dreamStateKey(bot.id, today)));
    if (dayCursor && dayCursor.fingerprint === fingerprint) {
      return emptyOutcome('skipped', 'already_dreamed_window', { fingerprint, day: today });
    }
    const lastCursor = parseCursor(deps.memoryDb.state(dreamLastKey(bot.id)));
    if (lastCursor && now - lastCursor.at < intervalHours * 3_600_000) {
      return emptyOutcome('skipped', 'interval_not_elapsed', { fingerprint, day: today });
    }
  }

  const model = resolveDreamChatModel(deps.models, settings);
  if (!model) {
    return emptyOutcome('skipped', 'no_model', { fingerprint, day: today });
  }
  const thinking = resolveDreamThinking(settings);

  const pct = Math.round((view.used / Math.max(1, view.limit)) * 100);
  const capacityLine = `当前容量：${view.used} / ${view.limit} 字符（${pct}%，阈值 ${CAPACITY_REPLACE_ONLY_PCT}%）`;

  const systemPrompt = renderPrompt('memory/distill-dream-system', {
    memory: { replaceOnlyPct: CAPACITY_REPLACE_ONLY_PCT },
  });
  const userPrompt = renderPrompt('memory/distill-dream-user', {
    bot: { name: bot.name, id: bot.id },
    dream: {
      lookbackDays: DREAM_LOOKBACK_DAYS,
      today,
      journals: journals.text,
    },
    memory: {
      capacity: capacityLine,
      entries: memorySnapshotText || '（暂无核心记忆条目）',
      topics: topicsText,
    },
  });

  const messages: Message[] = [
    { role: 'system', content: systemPrompt, timestamp: now },
    { role: 'user', content: [{ type: 'text', text: userPrompt }], timestamp: now },
  ];

  const response = await invokeDistillModel({
    models: deps.models,
    model,
    thinking,
    messages,
    signal,
    logContext: `dream:${bot.id}`,
  });

  if (!('rawText' in response)) {
    return emptyOutcome('skipped', response.outcome.reason ?? 'model_skipped', { fingerprint, day: today });
  }

  const decision = parseDreamDecision(response.rawText);
  const actor: MemoryActor = {
    botId: bot.id,
    conversationId: null,
    source: 'review',
  };
  const outcome = validateAndApplyDreamDecision(decision, deps, bot, actor);

  // IMPORTANT: Never re-freeze active live DM snapshots mid-conversation.
  // MemoryStore.apply already persists MEMORY.md, appends journal, and updates memory.db FTS.
  // Store the post-dream fingerprint so subsequent sweeps on an unchanged window short-circuit cleanly.
  const storedFingerprint = outcome.changed
    ? await (async () => {
        const post = buildMemorySnapshotText(deps.memory, bot);
        const postJournals = await collectRecentJournals(bot.id, {
          now,
          lookbackDays: DREAM_LOOKBACK_DAYS,
          timeZone,
          memoryDir: input.memoryDir,
        });
        return computeDreamFingerprint([post.snapshotText, post.topicsText, postJournals.text]);
      })()
    : fingerprint;
  const cursorVal = JSON.stringify({
    at: now,
    fingerprint: storedFingerprint,
    opsCount: outcome.appliedOps,
  } satisfies DreamCursorRecord);
  deps.memoryDb.setState(dreamStateKey(bot.id, today), cursorVal);
  deps.memoryDb.setState(dreamLastKey(bot.id), cursorVal);

  if (outcome.changed) {
    deps.db.audit({
      botId: bot.id,
      tool: DREAM_TASK_NAME,
      capability: 'memory.dream',
      decision: 'allow',
      detail: `applied=${outcome.appliedOps} merge=${outcome.merged} replace=${outcome.replaced} prune=${outcome.pruned} archive=${outcome.archived} promote=${outcome.promoted}`,
    });
    log.info('memory dream applied', {
      botId: bot.id,
      model: `${model.provider}/${model.id}`,
      thinking: response.thinking,
      ...outcome,
    });
  }

  return {
    ...outcome,
    fingerprint,
    day: today,
  };
}

function toDistillOutcome(outcome: DreamOutcome): DistillOutcome {
  if (outcome.status === 'skipped') {
    return { status: 'skipped', reason: outcome.reason };
  }
  return {
    status: outcome.changed ? 'applied' : 'none',
    reason: outcome.reason,
  };
}

export function createMemoryDreamTask(deps: DistillDeps) {
  return defineDistillTask<DreamInput>({
    name: DREAM_TASK_NAME,
    errorMessage: (input) => `memory dream failed for bot ${input.botId}`,
    run: async (input, ctx, signal) => {
      const outcome = await dreamBotMemory(input, deps, ctx, signal);
      return toDistillOutcome(outcome);
    },
  });
}

export interface MemoryDreamerDeps {
  db: DistillDeps['db'];
  store: DistillDeps['store'];
  memory: DistillDeps['memory'];
  memoryDb: DistillDeps['memoryDb'];
  models: DistillDeps['models'];
  harness: DistillDeps['harness'];
  intervalMs?: number;
  initialDelayMs?: number;
}

/**
 * Periodic cross-session memory curator. Sweeps bots on a configurable interval and invokes
 * `dreamBotMemory` while respecting idempotency cursors and keeping live DM prompt caches frozen.
 */
export class MemoryDreamer {
  private readonly intervalMs: number;
  private readonly initialDelayMs: number;
  private initialTimer: ReturnType<typeof setTimeout> | null = null;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  private activeAbort: AbortController | null = null;
  private sweeping: Promise<Record<string, DreamOutcome>> | null = null;
  private stopped = false;

  constructor(private readonly deps: MemoryDreamerDeps) {
    this.intervalMs = deps.intervalMs ?? DEFAULT_DREAM_SWEEP_MS;
    this.initialDelayMs = deps.initialDelayMs ?? DREAM_INITIAL_DELAY_MS;
  }

  start(): void {
    if (this.sweepTimer || this.initialTimer) return;
    this.stopped = false;
    this.initialTimer = setTimeout(() => {
      this.initialTimer = null;
      void this.runSweep().catch((err) => log.warn('initial memory dream sweep failed', err));
    }, this.initialDelayMs);
    this.initialTimer.unref();

    this.sweepTimer = setInterval(() => {
      void this.runSweep().catch((err) => log.warn('periodic memory dream sweep failed', err));
    }, this.intervalMs);
    this.sweepTimer.unref();
  }

  stop(): void {
    this.stopped = true;
    if (this.initialTimer) {
      clearTimeout(this.initialTimer);
      this.initialTimer = null;
    }
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    if (this.activeAbort) {
      this.activeAbort.abort();
      this.activeAbort = null;
    }
  }

  async runSweep(options?: {
    botId?: string;
    force?: boolean;
    now?: number;
  }): Promise<Record<string, DreamOutcome>> {
    if (this.sweeping) return this.sweeping;
    const run = this.executeSweep(options).finally(() => {
      if (this.sweeping === run) this.sweeping = null;
    });
    this.sweeping = run;
    return run;
  }

  private async executeSweep(options?: {
    botId?: string;
    force?: boolean;
    now?: number;
  }): Promise<Record<string, DreamOutcome>> {
    const results: Record<string, DreamOutcome> = {};
    if (this.stopped) return results;

    const ac = new AbortController();
    this.activeAbort = ac;

    try {
      const bots = options?.botId
        ? [this.deps.store.getBot(options.botId)].filter((b): b is BotConfig => Boolean(b))
        : this.deps.store.listBots();

      for (const bot of bots) {
        if (this.stopped || ac.signal.aborted) break;
        try {
          results[bot.id] = await dreamBotMemory(
            {
              botId: bot.id,
              force: options?.force,
              now: options?.now,
              trigger: options?.force ? 'manual' : 'periodic',
            },
            {
              db: this.deps.db,
              store: this.deps.store,
              memory: this.deps.memory,
              memoryDb: this.deps.memoryDb,
              models: this.deps.models,
              harness: this.deps.harness,
            },
            undefined,
            ac.signal,
          );
        } catch (err) {
          results[bot.id] = emptyOutcome(
            'skipped',
            `error:${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      return results;
    } finally {
      if (this.activeAbort === ac) this.activeAbort = null;
    }
  }
}
