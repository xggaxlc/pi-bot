import fs from 'node:fs';
import path from 'node:path';
import { botMemoryDir } from '../config.js';
import { createLogger } from '../log.js';

const log = createLogger('memory-journal');

/**
 * The daily journal (M-d, 02-spec-memory §4). One file per Bot per UTC day under `bots/<id>/memory/journal/`,
 * append-only, never injected into a prompt: it is the *timeline* of what happened, not a fact the model must
 * carry in every request. Retrieval (M-b) reads it back through the ordinary document index.
 *
 * Why a file and not a table: memory files are the source of truth, and `reindex()` already walks every `.md`
 * under `memory/` — so the journal is searchable without a new write path in `memory.db`, and deleting the
 * index loses nothing.
 */
export const JOURNAL_DIR = 'journal';

/** Retrieval window (02-spec §4): hits older than this stay on disk, they are just not searched. */
export const JOURNAL_RETENTION_DAYS = 90;

const JOURNAL_FILE = /^(\d{4}-\d{2}-\d{2})\.md$/;

/** `2026-11-10` (UTC) — the day a journal file belongs to. */
export function utcDay(at: Date | number = new Date()): string {
  return new Date(at).toISOString().slice(0, 10);
}

/** The day encoded in a journal file's name, or `undefined` when `file` is not a journal file. */
export function journalDayOfPath(file: string): string | undefined {
  const parent = path.basename(path.dirname(file));
  if (parent !== JOURNAL_DIR) return undefined;
  return JOURNAL_FILE.exec(path.basename(file))?.[1];
}

/** Whether a journal day is still inside the retrieval window; an unparsable day is never searched. */
export function journalWithinWindow(day: string, now: number = Date.now()): boolean {
  const at = Date.parse(`${day}T00:00:00Z`);
  if (!Number.isFinite(at)) return false;
  return at >= now - JOURNAL_RETENTION_DAYS * 86_400_000;
}

/**
 * The one journal line that best answers `query`, stripped of its trailing `<!-- m:… -->` comment. Falls back to
 * the newest line when no single line contains the query (the FTS row matched the file, not one of its lines).
 */
export function journalHitLine(text: string, query: string): string | undefined {
  const lines = text
    .split('\n')
    .map((line) => line.replace(/\s*<!--\s*m:[^>]*-->\s*$/, '').trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) return undefined;
  const needle = query.trim().toLowerCase();
  const matched = needle ? lines.find((line) => line.toLowerCase().includes(needle)) : undefined;
  return (matched ?? lines[lines.length - 1]!).slice(0, 400);
}

/** One line's compressed body (02-spec §4): a journal line is a timeline entry, not a document. */
export const MAX_JOURNAL_LINE_CHARS = 180;

export interface JournalWrite {
  botId: string;
  /** One line, already compressed; truncated to `MAX_JOURNAL_LINE_CHARS`. */
  text: string;
  /** `ui` / `tool` / `review` / `dm` / `task/<id>` / `subagent/<id>` / `routine/<id>`. */
  src: string;
  at?: Date | number;
}

/** `bots/<id>/memory/journal/YYYY-MM-DD.md` (UTC day). */
export function journalFile(botId: string, at: Date | number = new Date()): string {
  return path.join(botMemoryDir(botId), JOURNAL_DIR, `${utcDay(at)}.md`);
}

/**
 * Append one line to a Bot's journal. **Never throws and never rolls anything back**: the caller's L1 write already
 * succeeded, and a journal is a convenience — losing a line costs history, while failing the write would cost memory.
 * Returns `false` when the line was skipped or the append failed (logged).
 */
export function appendJournalLine(input: JournalWrite): boolean {
  const at = new Date(input.at ?? Date.now());
  const body = input.text.replace(/\s+/g, ' ').trim().slice(0, MAX_JOURNAL_LINE_CHARS);
  if (!body || !input.botId) return false;
  const file = journalFile(input.botId, at);
  const src = input.src.replace(/\s+/g, '-') || 'unknown';
  const line = `${at.toISOString().slice(11, 16)} ${body} <!-- m:${at.toISOString()} src:${src} -->`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const existing = fs.existsSync(file) ? fs.readFileSync(file, 'utf-8') : '';
    fs.appendFileSync(file, `${existing && !existing.endsWith('\n') ? '\n' : ''}${line}\n`);
    return true;
  } catch (error) {
    log.warn(`appending to ${file} failed`, error);
    return false;
  }
}

/** The conclusion's first sentence, for a journal line that reads like a timeline entry rather than a dump. */
export function firstSentence(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (!flat) return '';
  const match = /^[^。！？.!?]{1,180}[。！？.!?]?/.exec(flat);
  return (match?.[0] ?? flat.slice(0, 180)).trim();
}
