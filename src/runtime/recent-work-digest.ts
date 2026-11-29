import type { DatabaseSync } from 'node:sqlite';
import { listRecentWorkDigestLines } from '../db/work-board.js';
import { renderPrompt } from '../prompts/render.js';

/**
 * The last few work orders this bot executed, as a prompt digest (D131).
 * SQL and line format stay in db; this module only assembles the prompt title.
 * Kept (08-spec) even though it has no production call sites after D134.
 */
export function recentWorkDigest(db: DatabaseSync, botId: string, limit = 5): string {
  const lines = listRecentWorkDigestLines(db, botId, limit);
  if (lines.length === 0) return '';
  return [renderPrompt('kernel/recent-work'), ...lines].join('\n');
}
