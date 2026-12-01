import fs from 'node:fs';
import path from 'node:path';
import {
  extractAllChangelogText,
  normalizeVersion,
  readUpgradeNotesFromText,
  type UpgradeNotes,
} from '../contracts/changelog.js';

export * from '../contracts/changelog.js';

export function readUpgradeNotes(repoDir: string, version: string): UpgradeNotes {
  const file = path.join(repoDir, 'CHANGELOG.md');
  const wanted = normalizeVersion(version);
  const empty: UpgradeNotes = { version: wanted, found: false, text: '' };
  if (!fs.existsSync(file)) return empty;
  return readUpgradeNotesFromText(fs.readFileSync(file, 'utf8'), version);
}

export function readAllChangelog(repoDir: string): string {
  const file = path.join(repoDir, 'CHANGELOG.md');
  if (!fs.existsSync(file)) return '';
  return extractAllChangelogText(fs.readFileSync(file, 'utf8'));
}
