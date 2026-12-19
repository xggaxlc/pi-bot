import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { botSkillsDir, PATHS } from '../config.js';
import type { UserSlashCommand } from '../contracts/thread.js';
import { isPathInside, realpathOf } from './path-normalize.js';

/**
 * Skill discovery. One resolver for the tools, the prompt index and anything added later — the three used
 * to read the bot's own directory with three slightly different regexes, which is why a standard
 * `description: >` block lost its text.
 *
 * Exactly four sources, fixed and not configurable, in priority order (an earlier root wins a name clash; D219
 * extended with repo `builtin`):
 *   bot     `{data-dir}/bots/<botId>/skills` — this bot's own; only `skill_save` writes here
 *   shared  `{data-dir}/skills`              — instance-shared; only `skill_promote` (approved) or the user writes here
 *   agents  `~/.agents/skills`               — the standard user-level location; read-only, pi-bot never writes it
 *   builtin `<repo>/skills`                  — repo-shipped shared skills visible to every bot; read-only
 */
export type SkillSource = 'bot' | 'shared' | 'agents' | 'builtin';

/** Repository-shipped built-in skills directory. */
export const REPO_BUILTIN_SKILLS_DIR = path.resolve(import.meta.dirname, '..', '..', 'skills');

export interface SkillRoot {
  source: SkillSource;
  dir: string;
}

export interface Skill {
  /** frontmatter `name`, else the directory name. What `skill_read` and the prompt index use. */
  name: string;
  /** Frontmatter description folded onto one line; empty when there is none. */
  description: string;
  source: SkillSource;
  /** Directory the skill was found in. */
  dir: string;
  file: string;
  /**
   * Frontmatter `hidden: true` or its upstream spelling `disable-model-invocation: true` (K-c): the skill is
   * deliberately left out of the prompt index, but stays listable and readable — "do not advertise it", not
   * "unavailable".
   */
  hidden: boolean;
  /** Frontmatter `origin` — who wrote this file. `skill_save` writes `bot:<id>`; absent on hand-written skills. */
  origin?: string;
  /** Frontmatter `updated` (`YYYY-MM-DD`). Shown in the settings UI only: never in the prompt index. */
  updated?: string;
}

/** The four roots as plain paths, for display. `skillRoots` may drop one of them when two point at the same place. */
export function skillRootPaths(botId: string): { private: string; shared: string; agents: string; builtin: string } {
  return { private: botSkillsDir(botId), shared: PATHS.skills, agents: agentsSkillsDir(), builtin: builtinSkillsDir() };
}

/** `~/.agents/skills`, read at call time (tests point `HOME` at a temp dir). pi-bot only ever reads it. */
export function agentsSkillsDir(): string {
  return path.join(os.homedir(), '.agents', 'skills');
}

/** Built-in skills shipped in repo `skills/` (overridable via `PI_BOT_BUILTIN_SKILLS_DIR` for isolated tests). */
export function builtinSkillsDir(): string {
  const raw = process.env.PI_BOT_BUILTIN_SKILLS_DIR?.trim();
  return raw ? path.resolve(raw) : REPO_BUILTIN_SKILLS_DIR;
}

export function skillRoots(input: { botId: string }): SkillRoot[] {
  const dirs = skillRootPaths(input.botId);
  const roots: SkillRoot[] = [
    { source: 'bot', dir: dirs.private },
    { source: 'shared', dir: dirs.shared },
    { source: 'agents', dir: dirs.agents },
    { source: 'builtin', dir: dirs.builtin },
  ];
  // Two roots that resolve to the same directory (a symlinked bot root, or `{data-dir}/skills` linked to
  // ~/.agents/skills) would otherwise be scanned twice; the higher-priority source keeps it.
  const seen = new Set<string>();
  return roots.filter((root) => {
    const key = realpathOf(root.dir) ?? path.resolve(root.dir);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Every skill directly under one root, in directory order, without de-duplicating names.
 * Exported for `domain/skills-cache.ts`, which keeps one of these per root directory.
 */
export function skillsInRoot(root: SkillRoot): Skill[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root.dir, { withFileTypes: true });
  } catch {
    return []; // missing or unreadable root: not an error, just no skills from it
  }
  const skills: Skill[] = [];
  for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const dir = path.join(root.dir, entry.name);
    const file = path.join(dir, 'SKILL.md');
    if (!fs.existsSync(file)) continue;
    const meta = parseFrontmatter(fs.readFileSync(file, 'utf-8'));
    skills.push({
      name: meta.name ?? entry.name,
      description: meta.description ?? '',
      source: root.source,
      dir,
      file,
      hidden: meta.hidden === true,
      ...(meta.origin ? { origin: meta.origin } : {}),
      ...(meta.updated ? { updated: meta.updated } : {}),
    });
  }
  return skills;
}

/**
 * First root wins a name clash. `skills-cache.ts` merges cached per-root scans with the same rule, so a
 * cached index and a freshly scanned one cannot disagree.
 */
export function mergeSkills(groups: readonly (readonly Skill[])[]): Skill[] {
  const byName = new Map<string, Skill>();
  for (const group of groups) {
    for (const skill of group) {
      if (byName.has(skill.name)) continue;
      byName.set(skill.name, skill);
    }
  }
  return [...byName.values()];
}

/** Every skill under `roots`, first root winning. Directories without `SKILL.md` are skipped. */
export function discoverSkills(roots: readonly SkillRoot[]): Skill[] {
  return mergeSkills(roots.map(skillsInRoot));
}

/** One skill as the settings UI lists it: enough to render a row and to copy its directory. */
export interface SkillEntry {
  name: string;
  description: string;
  source: SkillSource;
  hidden: boolean;
  /** Absolute directory of the skill — what the user copies to go and edit it. */
  dir: string;
  /** `skill_save` writer (`bot:<id>`); the settings UI shows it, the prompt index does not. */
  origin?: string;
  /** Last save date (`YYYY-MM-DD`), same rule as `origin`. */
  updated?: string;
  /** Private entry only: a shared (`shared`, `agents`, or `builtin`) skill of this name exists and is shadowed by this one. */
  overridesShared?: boolean;
  /** Shared entry only: the name of the higher-priority skill that shadows it. */
  overriddenBy?: string;
  /**
   * Shared entry only, set together with `overriddenBy`: which source wins — `bot` (a private skill of this bot),
   * `shared` (an instance-shared skill hiding `agents`/`builtin`), or `agents` (`~/.agents` hiding `builtin`).
   */
  overriddenBySource?: 'bot' | 'shared' | 'agents';
}

export interface SkillCatalog {
  private: SkillEntry[];
  /** Shared sources in priority order (`shared` before `agents` before `builtin` for the same name); each entry carries its `source`. */
  shared: SkillEntry[];
  /** `private`/`shared` count every entry; `indexVisible` counts what the prompt index actually renders. */
  counts: { private: number; shared: number; indexVisible: number };
}

const byName = (a: { name: string }, b: { name: string }) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

/**
 * The same discovery as `discoverSkills`, but keeping both sides of a name clash so the UI can show the
 * shadowing in both directions. Bot entries come first, exactly like the prompt index resolves them.
 */
export function skillCatalog(roots: readonly SkillRoot[]): SkillCatalog {
  return skillCatalogFrom(roots.map((root) => ({ source: root.source, skills: skillsInRoot(root) })));
}

/** `skillCatalog` over scans that were already done — the cached path in `domain/skills-cache.ts` uses this. */
export function skillCatalogFrom(
  groups: readonly { source: SkillSource; skills: readonly Skill[] }[],
): SkillCatalog {
  const own = groups.filter((group) => group.source === 'bot').flatMap((group) => group.skills).sort(byName);
  const instance = groups.filter((group) => group.source === 'shared').flatMap((group) => group.skills);
  const agents = groups.filter((group) => group.source === 'agents').flatMap((group) => group.skills);
  const builtin = groups.filter((group) => group.source === 'builtin').flatMap((group) => group.skills);
  // Stable sort: for one name `shared` stays ahead of `agents`, and `agents` ahead of `builtin`, matching resolution order.
  const shared = [...instance, ...agents, ...builtin].sort(byName);
  const ownNames = new Set(own.map((skill) => skill.name));
  const instanceNames = new Set(instance.map((skill) => skill.name));
  const agentsNames = new Set(agents.map((skill) => skill.name));
  const sharedNames = new Set(shared.map((skill) => skill.name));
  const shadowOf = (skill: Skill): 'bot' | 'shared' | 'agents' | undefined => {
    if (ownNames.has(skill.name)) return 'bot';
    if ((skill.source === 'agents' || skill.source === 'builtin') && instanceNames.has(skill.name)) return 'shared';
    if (skill.source === 'builtin' && agentsNames.has(skill.name)) return 'agents';
    return undefined;
  };

  const privateEntries: SkillEntry[] = own.map((skill) => ({
    name: skill.name,
    description: skill.description,
    source: skill.source,
    hidden: skill.hidden,
    dir: skill.dir,
    ...(skill.origin ? { origin: skill.origin } : {}),
    ...(skill.updated ? { updated: skill.updated } : {}),
    ...(sharedNames.has(skill.name) ? { overridesShared: true } : {}),
  }));
  const sharedEntries: SkillEntry[] = shared.map((skill) => {
    const shadow = shadowOf(skill);
    return {
      name: skill.name,
      description: skill.description,
      source: skill.source,
      hidden: skill.hidden,
      dir: skill.dir,
      ...(skill.origin ? { origin: skill.origin } : {}),
      ...(skill.updated ? { updated: skill.updated } : {}),
      ...(shadow ? { overriddenBy: skill.name, overriddenBySource: shadow } : {}),
    };
  });

  return {
    private: privateEntries,
    shared: sharedEntries,
    counts: {
      private: privateEntries.length,
      shared: sharedEntries.length,
      // What the prompt index renders: every visible private skill, plus visible shared ones not shadowed.
      indexVisible:
        privateEntries.filter((skill) => !skill.hidden).length +
        sharedEntries.filter((skill) => !skill.hidden && !skill.overriddenBy).length,
    },
  };
}

/** One skill resolved by name, or why it was not. Shared by the body reader and the K-b file reader. */
export type SkillLookup = { ok: true; skill: Skill } | { ok: false; reason: 'invalid' | 'missing'; name: string };

/** `invalid` means the caller handed us a path (or a path-like string) where a name belongs. */
export function findSkill(skills: readonly Skill[], rawName: string): SkillLookup {
  const name = (rawName ?? '').trim();
  if (!isPlainName(name)) return { ok: false, reason: 'invalid', name };
  const skill = skills.find((candidate) => candidate.name === name || path.basename(candidate.dir) === name);
  return skill ? { ok: true, skill } : { ok: false, reason: 'missing', name };
}

/**
 * Read one skill by name. `invalid` means the caller handed us a path (or a path-like string): refused
 * before any filesystem call, because `skill_read` must never become a file reader.
 */
export type SkillReadResult = { ok: true; skill: Skill; text: string } | { ok: false; reason: 'invalid' | 'missing'; name: string };

export function readSkill(skills: readonly Skill[], rawName: string): SkillReadResult {
  const found = findSkill(skills, rawName);
  // `=== false` narrows; `!found.ok` does not under this project's `strict: false`.
  if (found.ok === false) return found;
  const { skill } = found;
  // Discovery only ever hands back paths it built itself, but the file is opened here, so check once more
  // that it really lives in the skill's own directory (a `SKILL.md` symlinked to /etc/passwd is refused,
  // while a whole symlinked skill directory stays usable — that is how dotfiles users install skills).
  const realFile = realpathOf(skill.file);
  const realDir = realpathOf(skill.dir);
  if (!realFile || !realDir || !isPathInside(realDir, realFile)) {
    return { ok: false, reason: 'missing', name: skill.name };
  }
  try {
    return { ok: true, skill, text: fs.readFileSync(realFile, 'utf-8') };
  } catch {
    return { ok: false, reason: 'missing', name: skill.name };
  }
}

/** One file that lives next to a `SKILL.md` (K-b). It is not a skill: `scripts/a.sh` is part of `a`'s body. */
export interface SkillFile {
  /** Path relative to the skill directory, `/`-separated, no leading `./`. */
  path: string;
  /** Size in bytes, shown in the listing so the model can tell a script from a paragraph. */
  bytes: number;
}

/** The listing caps at 40 sorted paths (`04-spec-skills.md` §0); `total` counts everything found. */
export const SKILL_FILE_LIST_LIMIT = 40;
/** A helper file above this size is refused with its size, never truncated: half a script is worse than none. */
export const SKILL_FILE_MAX_BYTES = 64 * 1024;
/** `file` paths stop at 8 segments — anything deeper is not a skill helper. Shared by read and save. */
export const SKILL_FILE_MAX_SEGMENTS = 8;
/** Never skill content, at any depth. */
const SKILL_FILE_SKIP = new Set(['.git', 'node_modules']);

export type SkillFileListing =
  | { ok: true; files: SkillFile[]; total: number }
  | { ok: false; reason: 'invalid' | 'missing'; name: string };

/**
 * What else is in the skill's directory, as relative paths + sizes.
 *
 * Read fresh on every call and deliberately not part of `SkillIndexCache`'s key (`skills-cache.ts`): the
 * index has no helper file in it, so editing a script must not invalidate every bot's cached prefix.
 */
export function skillFileListing(skill: Skill): { files: SkillFile[]; total: number } {
  const realDir = realpathOf(skill.dir);
  if (!realDir) return { files: [], total: 0 };
  const files: SkillFile[] = [];
  const walk = (dir: string, prefix: string, depth: number): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return; // unreadable subdirectory: nothing to list, not an error
    }
    for (const entry of entries) {
      if (SKILL_FILE_SKIP.has(entry.name)) continue;
      // A save in another session writes `.kbd-save-*.tmp` then renames (`skill-save.ts`): never advertised.
      if (entry.name.startsWith('.kbd-save-')) continue;
      const absolute = path.join(dir, entry.name);
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      // A symlink is listed only when it resolves inside this skill directory (a helper pointing at
      // /etc/passwd is not a helper). A symlinked directory is listed by name, never walked, so no cycles.
      const real = realpathOf(absolute);
      if (!real || !isPathInside(realDir, real)) continue;
      let stat: fs.Stats;
      try {
        stat = fs.statSync(real);
      } catch {
        continue;
      }
      if (stat.isDirectory()) {
        if (!entry.isSymbolicLink() && depth < SKILL_FILE_MAX_SEGMENTS) walk(absolute, relative, depth + 1);
        continue;
      }
      if (!stat.isFile()) continue;
      if (relative === 'SKILL.md') continue; // the skill's own body, not a helper
      files.push({ path: relative, bytes: stat.size });
    }
  };
  walk(skill.dir, '', 1);
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { files: files.slice(0, SKILL_FILE_LIST_LIMIT), total: files.length };
}

/**
 * A path inside one skill directory: relative, `/`-separated, no `..`, no backslash, no NUL, ≤ 8 segments.
 * Used by `skill_read`'s `file` and by `skill_save`'s `files`, so both sides refuse the same things.
 */
export function isSkillRelativePath(file: string): boolean {
  if (!file || file.length > 400) return false;
  if (file.includes('\\') || file.includes('\0')) return false;
  if (path.isAbsolute(file) || /^[A-Za-z]:/.test(file)) return false;
  const segments = file.split('/');
  if (segments.length > SKILL_FILE_MAX_SEGMENTS) return false;
  return segments.every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

export type SkillFileReadResult =
  | { ok: true; path: string; bytes: number; text: string }
  | { ok: false; reason: 'invalid' | 'missing' | 'outside' | 'too-large'; path: string; bytes?: number };

/**
 * Read one helper file. `outside` is a path (or symlink) that resolves outside the skill directory and is
 * reported before any read; `too-large` carries the size instead of handing the model half a script.
 */
export function readSkillHelper(skill: Skill, rawFile: string): SkillFileReadResult {
  const file = (rawFile ?? '').trim().replace(/^\.\//, '');
  if (!isSkillRelativePath(file)) return { ok: false, reason: 'invalid', path: file };
  const realDir = realpathOf(skill.dir);
  if (!realDir) return { ok: false, reason: 'missing', path: file };
  const realTarget = realpathOf(path.join(skill.dir, ...file.split('/')));
  if (!realTarget || !isPathInside(realDir, realTarget)) return { ok: false, reason: 'outside', path: file };
  let stat: fs.Stats;
  try {
    stat = fs.statSync(realTarget);
  } catch {
    return { ok: false, reason: 'missing', path: file };
  }
  if (!stat.isFile()) return { ok: false, reason: 'missing', path: file };
  if (stat.size > SKILL_FILE_MAX_BYTES) return { ok: false, reason: 'too-large', path: file, bytes: stat.size };
  try {
    return { ok: true, path: file, bytes: stat.size, text: fs.readFileSync(realTarget, 'utf-8') };
  } catch {
    return { ok: false, reason: 'missing', path: file };
  }
}

/** `name` must be one directory name: no separators, no `..`, not absolute. */
export function isPlainName(name: string): boolean {
  if (!name || name === '.' || name === '..') return false;
  if (name.includes('/') || name.includes('\\') || name.includes('\0')) return false;
  if (path.isAbsolute(name)) return false;
  return true;
}

const FRONTMATTER_BLOCK = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

/**
 * Strip YAML frontmatter from `SKILL.md` when expanding `/skill:<name>` into a prompt block.
 */
export function stripFrontmatter(text: string): string {
  const match = FRONTMATTER_BLOCK.exec(text);
  return match ? text.slice(match[0].length) : text;
}

const SKILL_COMMAND_PATTERN = /^(\/skill:([^\s]+))(?:\s+([\s\S]*))?$/i;

/**
 * Parse an explicit `/skill:<name> [args]` user message. Returns `null` when the message is not a `/skill:` command.
 */
export function parseSkillCommand(text: string): { name: string; args: string } | null {
  const trimmed = text.trim();
  const match = SKILL_COMMAND_PATTERN.exec(trimmed);
  if (!match) return null;
  return { name: match[2]!, args: (match[3] ?? '').trim() };
}

function escapeXmlAttr(value: string): string {
  return value.replace(/["'<>\r\n\t]/g, ' ').replace(/\s+/g, ' ').trim();
}

function neutralizeSkillTag(text: string): string {
  return text.replace(/<(\/?)\s*skill\b/gi, (_match, slash: string) => `< ${slash}skill`);
}

/**
 * Expand `/skill:<name> [args]` to the skill's full content (and helper file listing) for model consumption,
 * returning both the expanded prompt text and structured command metadata when a valid skill matched.
 * The block opens with a short standing line telling the model this was an explicit user invocation and must
 * be followed — the model otherwise tends to treat `<skill>` content as background reference. The open tag keeps
 * the `<skill name="…"` prefix `live-view-entries.ts` matches on.
 * Unknown or invalid skill names pass through unchanged so ordinary text is never dropped or errored.
 */
export function expandSkillCommandWithMeta(
  skills: readonly Skill[],
  text: string,
): { expanded: string; slashCommand?: UserSlashCommand } {
  const trimmed = text.trim();
  const match = SKILL_COMMAND_PATTERN.exec(trimmed);
  if (!match) return { expanded: text };
  const rawToken = match[1]!;
  const name = match[2]!;
  const args = (match[3] ?? '').trim();
  const result = readSkill(skills, name);
  if (result.ok === false) return { expanded: text };

  const body = neutralizeSkillTag(stripFrontmatter(result.text).trim());
  const listing = skillFileListing(result.skill);
  const helperLines =
    listing.total > 0
      ? [
          '',
          '## 同目录文件',
          ...listing.files.map((file) => `- ${file.path} (${file.bytes} 字节)`),
          ...(listing.total > listing.files.length ? [`- 还有 ${listing.total - listing.files.length} 个未列出`] : []),
        ]
      : [];
  const safeName = escapeXmlAttr(result.skill.name);
  const safeLocation = escapeXmlAttr(result.skill.file);
  const safeDir = result.skill.dir.replace(/[<>]/g, ' ').replace(/[\r\n]/g, ' ');
  const block = [
    `<skill name="${safeName}" source="${result.skill.source}" location="${safeLocation}">`,
    'The user explicitly invoked this skill for this turn: follow these instructions.',
    `References are relative to ${safeDir}.`,
    ...(body ? ['', body] : []),
    ...helperLines,
    '</skill>',
  ].join('\n');
  // `args` 是用户手打的内容，直接拼在块外会让 `<skill ...>` 在块外再开一个；与正文一样中和。
  const expanded = args ? `${block}\n\n${neutralizeSkillTag(args)}` : block;
  return {
    expanded,
    slashCommand: {
      kind: 'skill',
      name: result.skill.name,
      raw: rawToken,
    },
  };
}

/**
 * Expand `/skill:<name> [args]` to the skill's full content (and helper file listing) for model consumption.
 * Unknown or invalid skill names pass through unchanged so ordinary text is never dropped or errored.
 */
export function expandSkillCommand(skills: readonly Skill[], text: string): string {
  return expandSkillCommandWithMeta(skills, text).expanded;
}

/**
 * YAML frontmatter between `---` fences. `description: >` / `|` are folded by the YAML parser, so the
 * value arrives as one string; whitespace is collapsed afterwards because a prompt line must stay a line.
 * A missing or broken frontmatter is not an error: the skill still lists, under its directory name.
 *
 * Two spellings switch a skill out of the index (K-c): our own `hidden`, and the upstream
 * `disable-model-invocation` that pi-coding-agent skills already carry. Both mean the same thing here; a
 * skill disabled that way stays out of the system-prompt index while remaining readable via `skill_list` /
 * `skill_read` and explicitly invocable via `/skill:<name>`.
 */
export function parseFrontmatter(text: string): { name?: string; description?: string; hidden?: boolean; origin?: string; updated?: string } {
  const match = FRONTMATTER_BLOCK.exec(text);
  if (!match) return {};
  let data: unknown;
  try {
    data = parseYaml(match[1]);
  } catch {
    return {};
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return {};
  const record = data as Record<string, unknown>;
  const name = typeof record.name === 'string' ? record.name.trim() : '';
  const description = typeof record.description === 'string' ? collapseWhitespace(record.description) : '';
  // pi hides some skills from the index with `hidden: true`; accept the string form too, YAML quoting varies.
  // `disable-model-invocation` is the upstream spelling of the same idea: only a real `true` counts, not the
  // mere presence of the key (`false`, `null`, a typo or a number all leave the skill enabled).
  const hidden = isOn(record.hidden) || isOn(record['disable-model-invocation']);
  // Provenance written by `skill_save` (K-d): displayed in the catalog, never in the prompt index.
  const origin = typeof record.origin === 'string' ? record.origin.trim() : '';
  const updated = typeof record.updated === 'string' ? record.updated.trim() : '';
  return {
    ...(name ? { name } : {}),
    ...(description ? { description } : {}),
    ...(hidden ? { hidden } : {}),
    ...(origin ? { origin } : {}),
    ...(updated ? { updated } : {}),
  };
}

/** A frontmatter switch: `true` or the string `"true"`. Anything else — including a missing key — is off. */
function isOn(value: unknown): boolean {
  return value === true || value === 'true';
}

export function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}
