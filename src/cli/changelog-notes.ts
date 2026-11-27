import fs from 'node:fs';
import path from 'node:path';

/** A single version's three CHANGELOG sections (G-10a). */
export interface UpgradeNotes {
  version: string;
  /** False when `CHANGELOG.md` has no section for that version. */
  found: boolean;
  /** 「用户可见」段落原文（Markdown 列表）。 */
  user: string[];
  /** 「升级须知」段落原文，升级对话框与 CLI 输出直接展示这一段。 */
  upgrade: string[];
  /** 「内部」段落原文。 */
  internal: string[];
}

/** Only `vMAJOR.MINOR.PATCH` counts as a stable release tag; pre-release and extra suffixes are ignored. */
export const STABLE_RELEASE_TAG_RE = /^v(\d+)\.(\d+)\.(\d+)$/;

export function isStableReleaseTag(value: string): boolean {
  return STABLE_RELEASE_TAG_RE.test(value);
}

export function normalizeVersion(value: string): string {
  return value.trim().replace(/^v/, '');
}

/** Compare `MAJOR.MINOR.PATCH` (optional `v` prefix). `null` when either side is not strict semver. */
export function compareSemver(a: string, b: string): number | null {
  const left = parseSemver(a);
  const right = parseSemver(b);
  if (!left || !right) return null;
  for (let i = 0; i < 3; i += 1) {
    if (left[i] !== right[i]) return left[i]! - right[i]!;
  }
  return 0;
}

export function parseSemver(value: string): [number, number, number] | null {
  const match = STABLE_RELEASE_TAG_RE.exec(value.startsWith('v') ? value : `v${value}`);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function parseChangelog(markdown: string): UpgradeNotes[] {
  const notes: UpgradeNotes[] = [];
  let current: UpgradeNotes | null = null;
  let section: 'user' | 'upgrade' | 'internal' | null = null;
  for (const line of markdown.split('\n')) {
    const heading = /^##\s+(.+?)\s*$/.exec(line);
    if (heading) {
      const version = /^v?(\d+\.\d+\.\d+[^\s]*)/.exec(heading[1]!)?.[1];
      current = version
        ? { version, found: true, user: [], upgrade: [], internal: [] }
        : null;
      if (current) notes.push(current);
      section = null;
      continue;
    }
    if (!current) continue;
    const sub = /^###\s+(.+?)\s*$/.exec(line);
    if (sub) {
      const title = sub[1]!;
      section = title.includes('用户可见')
        ? 'user'
        : title.includes('升级须知')
          ? 'upgrade'
          : title.includes('内部')
            ? 'internal'
            : null;
      continue;
    }
    if (!section) continue;
    const text = line.trim();
    if (text) current[section].push(text.replace(/^[-*]\s*/, ''));
  }
  return notes;
}

export function readUpgradeNotesFromText(markdown: string, version: string): UpgradeNotes {
  const wanted = normalizeVersion(version);
  const found = parseChangelog(markdown).find((entry) => entry.version === wanted);
  return found ?? { version: wanted, found: false, user: [], upgrade: [], internal: [] };
}

/**
 * Notes for versions after `fromVersion` up to and including `toVersion` (left-open, right-closed).
 * Entries are in ascending semver order. Versions that are not strict `MAJOR.MINOR.PATCH` are skipped.
 */
export function readUpgradeNotesRange(
  markdown: string,
  fromVersion: string,
  toVersion: string,
): UpgradeNotes[] {
  const from = normalizeVersion(fromVersion);
  const to = normalizeVersion(toVersion);
  const selected = parseChangelog(markdown).filter((entry) => {
    const afterFrom = compareSemver(from, entry.version);
    const upToTo = compareSemver(entry.version, to);
    if (afterFrom === null || upToTo === null) return false;
    return afterFrom < 0 && upToTo <= 0;
  });
  selected.sort((a, b) => compareSemver(a.version, b.version) ?? 0);
  return selected;
}

export function readUpgradeNotes(repoDir: string, version: string): UpgradeNotes {
  const file = path.join(repoDir, 'CHANGELOG.md');
  const wanted = normalizeVersion(version);
  const empty: UpgradeNotes = { version: wanted, found: false, user: [], upgrade: [], internal: [] };
  if (!fs.existsSync(file)) return empty;
  return readUpgradeNotesFromText(fs.readFileSync(file, 'utf8'), version);
}

export function flattenUserVisible(notes: UpgradeNotes[]): string[] {
  const lines: string[] = [];
  for (const entry of notes) {
    if (entry.user.length === 0) continue;
    lines.push(`v${normalizeVersion(entry.version)}`);
    for (const item of entry.user) lines.push(item);
  }
  return lines;
}
