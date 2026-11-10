import path from 'node:path';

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
