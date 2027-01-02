import { isConsolidateAutoReviewEnabled, resolveMemoryConfig } from './config.js';
import type { MemoryDb } from './db.js';
import { appendJournalLine, MAX_JOURNAL_LINE_CHARS } from './journal.js';

/** Cooldown between automatic consolidations for the same bot (and daily cap: at most once per 24h). */
export const CONSOLIDATE_COOLDOWN_MS = 24 * 60 * 60 * 1000;

/** Stale TTL for an in-flight/queued reservation so a hard crash cannot wedge scheduling forever. */
export const CONSOLIDATE_PENDING_TTL_MS = 15 * 60 * 1000;

/** Structured report saved after each successful consolidation run (including valid no-op runs). */
export interface ConsolidateBriefing {
  batchId: string;
  botId: string;
  at: number;
  summary: string;
  added: string[];
  merged: string[];
  promoted: string[];
  archived: string[];
  removed: string[];
  pendingConflicts: string[];
  skillSuggestions: string[];
  eventIds: number[];
}

export function consolidateActivityKey(botId: string): string {
  return `consolidate:activity:${botId}`;
}

export function consolidateLastAtKey(botId: string): string {
  return `consolidate:last_at:${botId}`;
}

export function consolidatePendingKey(botId: string): string {
  return `consolidate:pending:${botId}`;
}

export function consolidateBriefingKey(botId: string): string {
  return `consolidate:briefing:${botId}`;
}

/** `autoReview` = `'flush'` or `'both'` enables background memory consolidation. */
export const isConsolidateEnabled = isConsolidateAutoReviewEnabled;

export function readConsolidationActivity(memoryDb: MemoryDb, botId: string): number {
  const raw = memoryDb.state(consolidateActivityKey(botId));
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0;
}

/** Increment the per-bot consolidation activity counter stored in `memory.db` (`index_state`). */
export function bumpConsolidationActivity(memoryDb: MemoryDb, botId: string, delta = 1): number {
  if (!botId) return 0;
  const step = Number.isFinite(delta) && delta > 0 ? Math.floor(delta) : 0;
  const current = readConsolidationActivity(memoryDb, botId);
  if (step === 0) return current;
  const next = current + step;
  memoryDb.setState(consolidateActivityKey(botId), String(next));
  return next;
}

export function resetConsolidationActivity(memoryDb: MemoryDb, botId: string): void {
  if (!botId) return;
  memoryDb.setState(consolidateActivityKey(botId), '0');
}

export function readLastConsolidateAt(memoryDb: MemoryDb, botId: string): number {
  const raw = memoryDb.state(consolidateLastAtKey(botId));
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0;
}

export function setLastConsolidateAt(memoryDb: MemoryDb, botId: string, at: number): void {
  memoryDb.setState(consolidateLastAtKey(botId), String(Math.floor(at)));
}

export function readConsolidatePendingAt(memoryDb: MemoryDb, botId: string): number {
  const raw = memoryDb.state(consolidatePendingKey(botId));
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0;
}

export function setConsolidatePendingAt(memoryDb: MemoryDb, botId: string, at: number): void {
  memoryDb.setState(consolidatePendingKey(botId), String(Math.floor(at)));
}

export function clearConsolidatePending(memoryDb: MemoryDb, botId: string): void {
  memoryDb.setState(consolidatePendingKey(botId), '0');
}

export function isConsolidatePending(memoryDb: MemoryDb, botId: string, now: number): boolean {
  const pendingAt = readConsolidatePendingAt(memoryDb, botId);
  return pendingAt > 0 && now - pendingAt < CONSOLIDATE_PENDING_TTL_MS;
}

export function saveConsolidateBriefing(memoryDb: MemoryDb, briefing: ConsolidateBriefing): void {
  memoryDb.setState(consolidateBriefingKey(briefing.botId), JSON.stringify(briefing));
}

export function readLastConsolidateBriefing(memoryDb: MemoryDb, botId: string): ConsolidateBriefing | undefined {
  const raw = memoryDb.state(consolidateBriefingKey(botId));
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as ConsolidateBriefing;
    return parsed && typeof parsed === 'object' && parsed.botId === botId ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export function formatBriefingJournalLine(briefing: ConsolidateBriefing): string {
  const stats = [
    briefing.added.length > 0 ? `新增${briefing.added.length}` : '',
    briefing.merged.length > 0 ? `合并${briefing.merged.length}` : '',
    briefing.promoted.length > 0 ? `晋升${briefing.promoted.length}` : '',
    briefing.archived.length > 0 ? `归档${briefing.archived.length}` : '',
    briefing.removed.length > 0 ? `删除${briefing.removed.length}` : '',
    briefing.pendingConflicts.length > 0 ? `待确认冲突${briefing.pendingConflicts.length}` : '',
    briefing.skillSuggestions.length > 0 ? `技能建议${briefing.skillSuggestions.length}` : '',
  ]
    .filter(Boolean)
    .join('/');
  const head = `记忆整合简报(${briefing.batchId})：${stats || '无变更'}`;
  const tail = briefing.summary.trim();
  const text = tail ? `${head}；${tail}` : head;
  return text.slice(0, MAX_JOURNAL_LINE_CHARS);
}

/** Write the latest briefing into `index_state` and append a single timeline line to the bot's journal. */
export function persistConsolidateBriefing(memoryDb: MemoryDb, briefing: ConsolidateBriefing): void {
  saveConsolidateBriefing(memoryDb, briefing);
  appendJournalLine({
    botId: briefing.botId,
    text: formatBriefingJournalLine(briefing),
    src: 'flush',
    at: briefing.at,
  });
}

export function canConsolidateForBot(bot: Parameters<typeof resolveMemoryConfig>[0]): boolean {
  return isConsolidateEnabled(resolveMemoryConfig(bot));
}
