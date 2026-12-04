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
export const EMPTY_CHANGELOG_MESSAGE = '暂无更新说明';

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
  // Windows 检出（core.autocrlf=true）里每行都以 CR LF 结尾，而 /^##\s+(.+)$/ 里的 . 不匹配回车符：
  // 标题行匹配不上，readUpgradeNotesFromText() 与 mergeChangelogForDisplay() 于是看到空文档 —— 升级说明和
  // 关于页都是空的。先统一换行再切段，段尾也不再带 CR。
  for (const line of markdown.replace(/\r\n/g, '\n').split('\n')) {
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

function joinSections(sections: ChangelogSection[]): string {
  if (sections.length === 0) return '';
  return `${sections.map((section) => section.raw.trimEnd()).join('\n\n')}\n`;
}

/**
 * Extract all `## ` version sections from CHANGELOG.md in original order (newest first),
 * skipping any contributor preamble (`# CHANGELOG`, `> ...`) before the first `## ` heading.
 * Falls back to trimmed raw markdown when there are no `## ` sections.
 */
export function extractAllChangelogText(markdown: string): string {
  const sections = splitChangelogSections(markdown);
  if (sections.length === 0) return markdown.trim();
  // 只展示 `## vX.Y.Z` 版本段落。`## 未发布` 这类没有版本号的标题是发版前的暂存区
  // （见 scripts/changelog-reset-unreleased.mjs），没有任何版本号可言；原样渲染出去，
  // 用户会在「关于 → 更新说明」顶部看到一串光秃秃的标题。
  const versioned = sections.filter((section) => section.version !== null);
  return joinSections(versioned.length > 0 ? versioned : sections);
}

export function resolveRawChangelogText(changelogText?: string, changelog: unknown[] = []): string {
  if (changelogText && changelogText.trim()) return changelogText;
  if (Array.isArray(changelog) && changelog.length > 0) {
    return changelog.map((line) => (typeof line === 'string' ? line : String(line))).join('\n');
  }
  return '';
}

function sortSectionsNewestFirst(sections: ChangelogSection[]): ChangelogSection[] {
  return sections
    .map((section, index) => ({ section, index }))
    .sort((a, b) => {
      if (!a.section.version && !b.section.version) return a.index - b.index;
      if (!a.section.version) return -1;
      if (!b.section.version) return 1;
      const cmp = compareSemver(a.section.version, b.section.version);
      if (cmp !== null && cmp !== 0) return -cmp;
      return a.index - b.index;
    })
    .map((entry) => entry.section);
}

/**
 * Combine pending update notes (from `/api/system/update-status`, ascending range or git log fallback)
 * with the full local `CHANGELOG.md` (newest first), returning a single newest-first markdown document
 * for the About page so users can scroll straight through upcoming and historical releases alike.
 */
export function mergeChangelogForDisplay(input: {
  localText?: string;
  pendingText?: string;
  pendingLines?: unknown[];
  hasUpdate?: boolean;
}): { text: string; pendingMissing: boolean } {
  const localRaw = (input.localText ?? '').trim();
  const localBody = localRaw ? extractAllChangelogText(localRaw) : '';
  if (!input.hasUpdate) {
    return { text: localBody, pendingMissing: false };
  }

  const pending = resolveRawChangelogText(input.pendingText, input.pendingLines).trim();
  if (!pending) {
    return { text: localBody, pendingMissing: true };
  }

  const pendingSections = splitChangelogSections(pending);
  if (pendingSections.length === 0) {
    const combined = localBody ? `${pending}\n\n${localBody.trimEnd()}\n` : `${pending}\n`;
    return { text: combined, pendingMissing: false };
  }

  const versionedPending = pendingSections.filter((section) => section.version !== null);
  if (versionedPending.length === 0) {
    // pending 里全是非版本标题：当作没有 pending，别把本地版本段落整个丢掉。
    return { text: localBody, pendingMissing: true };
  }
  const orderedPending = sortSectionsNewestFirst(versionedPending);
  if (!localRaw) {
    return { text: joinSections(orderedPending), pendingMissing: false };
  }

  const seenVersions = new Set(
    orderedPending
      .map((section) => section.version)
      .filter((version): version is string => version !== null),
  );
  const localSections = splitChangelogSections(localRaw);
  if (localSections.length === 0) {
    return {
      text: `${joinSections(orderedPending).trimEnd()}\n\n${localRaw}\n`,
      pendingMissing: false,
    };
  }
  // 同样剔掉非版本段落（`## 未发布`）：留着它会以空标题形式插在合并结果最前面。
  const remainingLocal = localSections.filter(
    (section) => section.version !== null && !seenVersions.has(section.version),
  );
  return {
    text: joinSections([...orderedPending, ...remainingLocal]),
    pendingMissing: false,
  };
}
