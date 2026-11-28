import fs from 'node:fs';
import path from 'node:path';

/** A single `## ` section from CHANGELOG.md. Version is extracted from the heading for range filtering only. */
export interface ChangelogSection {
  /** Strict MAJOR.MINOR.PATCH from the heading, if any. Not used for display. */
  version: string | null;
  /** The section exactly as written, including the `## ` heading and body. */
  raw: string;
}

/** Post-upgrade report notes: the raw CHANGELOG section for that version, if present. */
export interface UpgradeNotes {
  version: string;
  /** False when CHANGELOG.md has no `## ` section for that version. */
  found: boolean;
  /** Raw section text (heading + body). Empty when not found. */
  text: string;
}

export const MISSING_CHANGELOG_MESSAGE = '该版本没有更新说明';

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

/** Newest first. Non-semver values keep their relative order at the end. */
export function sortStableReleaseTagsNewestFirst(tags: string[]): string[] {
  return tags
    .map((tag, index) => ({ tag, index }))
    .sort((a, b) => {
      const cmp = compareSemver(a.tag, b.tag);
      if (cmp === null) return a.index - b.index;
      if (cmp !== 0) return -cmp;
      return a.index - b.index;
    })
    .map((entry) => entry.tag);
}

/**
 * Extract MAJOR.MINOR.PATCH from a `## ` heading for range filtering only.
 * Stops after the third numeric component so `## v1.2.0（2026-11-20）` and
 * `## v0.38.15 — 2026-11-27` both yield `1.2.0` / `0.38.15`.
 */
export function versionFromChangelogHeading(line: string): string | null {
  const heading = /^##\s+(.+)$/.exec(line)?.[1]?.trim();
  if (!heading) return null;
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(heading);
  if (!match) return null;
  return `${match[1]}.${match[2]}.${match[3]}`;
}

/**
 * Split markdown into `## ` sections. Preamble before the first heading is ignored.
 *
 * ``` 围栏里的行一律当正文：段落里贴一段代码、代码注释又是 `## ` 开头的行很常见，
 * 不跟踪围栏状态就会在那里切段，把该段后面的正文全丢掉。
 */
export function splitChangelogSections(markdown: string): ChangelogSection[] {
  const sections: ChangelogSection[] = [];
  let current: { version: string | null; lines: string[] } | null = null;
  let inFence = false;
  const flush = () => {
    if (!current) return;
    sections.push({ version: current.version, raw: current.lines.join('\n') });
    current = null;
  };
  for (const line of markdown.split('\n')) {
    const isFence = line.trimStart().startsWith('```');
    if (!inFence && /^##\s/.test(line)) {
      flush();
      current = { version: versionFromChangelogHeading(line), lines: [line] };
      continue;
    }
    if (isFence) inFence = !inFence;
    if (current) current.lines.push(line);
  }
  flush();
  return sections;
}

/**
 * Sections after `fromVersion` up to and including `toVersion` (left-open, right-closed),
 * in ascending semver order. Headings that are not strict MAJOR.MINOR.PATCH are skipped.
 */
export function selectChangelogRange(
  markdown: string,
  fromVersion: string,
  toVersion: string,
): ChangelogSection[] {
  const from = normalizeVersion(fromVersion);
  const to = normalizeVersion(toVersion);
  const selected = splitChangelogSections(markdown).filter((section) => {
    if (!section.version) return false;
    const afterFrom = compareSemver(from, section.version);
    const upToTo = compareSemver(section.version, to);
    if (afterFrom === null || upToTo === null) return false;
    return afterFrom < 0 && upToTo <= 0;
  });
  selected.sort((a, b) => compareSemver(a.version ?? '', b.version ?? '') ?? 0);
  return selected;
}

/** Join selected sections in order, preserving each section's original text. Empty when none match. */
export function joinChangelogRange(markdown: string, fromVersion: string, toVersion: string): string {
  return selectChangelogRange(markdown, fromVersion, toVersion)
    .map((section) => section.raw)
    .join('\n')
    .replace(/^\n+/, '')
    .replace(/\n+$/, '\n');
}

export function readUpgradeNotesFromText(markdown: string, version: string): UpgradeNotes {
  const wanted = normalizeVersion(version);
  const found = splitChangelogSections(markdown).find((section) => section.version === wanted);
  return found
    ? { version: wanted, found: true, text: found.raw }
    : { version: wanted, found: false, text: '' };
}

export function readUpgradeNotes(repoDir: string, version: string): UpgradeNotes {
  const file = path.join(repoDir, 'CHANGELOG.md');
  const wanted = normalizeVersion(version);
  const empty: UpgradeNotes = { version: wanted, found: false, text: '' };
  if (!fs.existsSync(file)) return empty;
  return readUpgradeNotesFromText(fs.readFileSync(file, 'utf8'), version);
}
