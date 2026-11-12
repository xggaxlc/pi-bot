import fs from 'node:fs';
import path from 'node:path';
import { botMemoryDir } from '../config.js';
import { isValidTimezone, resolveDefaultTimezone } from '../domain/cron.js';
import { resolveInstanceTimezone } from '../domain/settings.js';
import { createLogger } from '../log.js';

const log = createLogger('memory-journal');

/**
 * The daily journal (M-d, 02-spec-memory §4). One file per Bot per day under `bots/<id>/memory/journal/`, where
 * "day" is the calendar day in the **instance timezone** (`locale.timezone`, empty = system timezone) — so a user
 * east of UTC no longer sees the day roll over at UTC midnight (08:00 local in UTC+8). The line's `m:` comment stays
 * a UTC ISO instant, so the exact moment is unambiguous whatever the file name says.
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

/** `2026-11-10` (UTC). Still the entry-metadata day (`m:` on L1 entries, M-c); journal files use `journalDay`. */
export function utcDay(at: Date | number = new Date()): string {
  return new Date(at).toISOString().slice(0, 10);
}

/** Cache one formatter per timezone: a journal append is a hot path next to every L1 write. */
const zonedFormatters = new Map<string, Intl.DateTimeFormat>();

function zonedFormatter(timeZone: string): Intl.DateTimeFormat {
  const tz = isValidTimezone(timeZone) ? timeZone.trim() : resolveDefaultTimezone();
  let formatter = zonedFormatters.get(tz);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    zonedFormatters.set(tz, formatter);
  }
  return formatter;
}

/** Wall-clock `YYYY-MM-DD` and `HH:MM` of `at` in `timeZone` (a bad zone falls back to the system timezone). */
function zonedStamp(at: Date | number, timeZone: string): { day: string; time: string } {
  const parts: Record<string, string> = {};
  for (const part of zonedFormatter(timeZone).formatToParts(new Date(at))) parts[part.type] = part.value;
  return { day: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` };
}

/**
 * The day a journal file belongs to: the calendar day of `at` in `timeZone`, which defaults to the instance
 * timezone (`resolveInstanceTimezone()`, read per call so a settings change applies to the next line).
 */
export function journalDay(at: Date | number = new Date(), timeZone: string = resolveInstanceTimezone()): string {
  return zonedStamp(at, timeZone).day;
}

/** The day encoded in a journal file's name, or `undefined` when `file` is not a journal file. */
export function journalDayOfPath(file: string): string | undefined {
  const parent = path.basename(path.dirname(file));
  if (parent !== JOURNAL_DIR) return undefined;
  return JOURNAL_FILE.exec(path.basename(file))?.[1];
}

/**
 * Whether a journal day is inside the retrieval window (D218.5). Compared as **calendar days in the instance
 * timezone** — the same calendar the file names are written in: lower bound `journalDay(now - 90d)`, upper bound
 * `journalDay(now)`, both inclusive. (Parsing the name as UTC midnight was wrong once names became local days: in
 * UTC+8 between local 00:00 and 07:59 "today" is one day ahead of the UTC date.) Files outside the window stay on
 * disk; they are just not searched. An unparsable day is never searched.
 */
export function journalWithinWindow(
  day: string,
  now: number = Date.now(),
  timeZone: string = resolveInstanceTimezone(),
): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(Date.parse(`${day}T00:00:00Z`))) return false;
  const oldest = journalDay(now - JOURNAL_RETENTION_DAYS * 86_400_000, timeZone);
  const newest = journalDay(now, timeZone);
  return day >= oldest && day <= newest;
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
  /** IANA timezone for the file's day and the `HH:MM` prefix; defaults to the instance timezone. */
  timeZone?: string;
}

/** `bots/<id>/memory/journal/YYYY-MM-DD.md` (day in the instance timezone, see `journalDay`). */
export function journalFile(
  botId: string,
  at: Date | number = new Date(),
  timeZone: string = resolveInstanceTimezone(),
): string {
  return path.join(botMemoryDir(botId), JOURNAL_DIR, `${journalDay(at, timeZone)}.md`);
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
  // One timezone read per line, so the file name and the `HH:MM` prefix can never disagree mid-change.
  const timeZone = input.timeZone ?? resolveInstanceTimezone();
  const stamp = zonedStamp(at, timeZone);
  const file = path.join(botMemoryDir(input.botId), JOURNAL_DIR, `${stamp.day}.md`);
  const src = input.src.replace(/\s+/g, '-') || 'unknown';
  const line = `${stamp.time} ${body} <!-- m:${at.toISOString()} src:${src} -->`;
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
