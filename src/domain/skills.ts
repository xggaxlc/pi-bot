import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { botSkillsDir } from '../config.js';

/**
 * Skill discovery. One resolver for the tools, the prompt index and anything added later — the three used
 * to read the bot's own directory with three slightly different regexes, which is why a standard
 * `description: >` block lost its text.
 *
 * Exactly two sources, in priority order (an earlier root wins a name clash):
 *   bot     `~/.pi-bot/bots/<botId>/skills` — the only writable one
 *   agents  `~/.agents/skills`              — the standard user-level location
 */
export type SkillSource = 'bot' | 'agents';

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
}

/** The two roots as plain paths, for display. `skillRoots` may drop one of them when both point at the same place. */
export function skillRootPaths(botId: string): { private: string; shared: string } {
  return { private: botSkillsDir(botId), shared: path.join(os.homedir(), '.agents', 'skills') };
}

export function skillRoots(input: { botId: string }): SkillRoot[] {
  const dirs = skillRootPaths(input.botId);
  const roots: SkillRoot[] = [
    { source: 'bot', dir: dirs.private },
    { source: 'agents', dir: dirs.shared },
  ];
  // A bot whose skills directory is a symlink to ~/.agents/skills would otherwise be scanned twice.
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
  /** Private entry only: a shared skill of this name exists and is shadowed by this one. */
  overridesShared?: boolean;
  /** Shared entry only: the private skill that shadows it. */
  overriddenBy?: string;
}

export interface SkillCatalog {
  private: SkillEntry[];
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
  const shared = groups.filter((group) => group.source === 'agents').flatMap((group) => group.skills).sort(byName);
  const ownNames = new Set(own.map((skill) => skill.name));
  const sharedNames = new Set(shared.map((skill) => skill.name));

  const privateEntries: SkillEntry[] = own.map((skill) => ({
    name: skill.name,
    description: skill.description,
    source: skill.source,
    hidden: skill.hidden,
    dir: skill.dir,
    ...(sharedNames.has(skill.name) ? { overridesShared: true } : {}),
  }));
  const sharedEntries: SkillEntry[] = shared.map((skill) => ({
    name: skill.name,
    description: skill.description,
    source: skill.source,
    hidden: skill.hidden,
    dir: skill.dir,
    ...(ownNames.has(skill.name) ? { overriddenBy: skill.name } : {}),
  }));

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

/**
 * Read one skill by name. `invalid` means the caller handed us a path (or a path-like string): refused
 * before any filesystem call, because `skill_read` must never become a file reader.
 */
export type SkillReadResult = { ok: true; skill: Skill; text: string } | { ok: false; reason: 'invalid' | 'missing'; name: string };

export function readSkill(skills: readonly Skill[], rawName: string): SkillReadResult {
  const name = (rawName ?? '').trim();
  if (!isPlainName(name)) return { ok: false, reason: 'invalid', name };
  const skill = skills.find((candidate) => candidate.name === name || path.basename(candidate.dir) === name);
  if (!skill) return { ok: false, reason: 'missing', name };
  // Discovery only ever hands back paths it built itself, but the file is opened here, so check once more
  // that it really lives in the skill's own directory (a `SKILL.md` symlinked to /etc/passwd is refused,
  // while a whole symlinked skill directory stays usable — that is how dotfiles users install skills).
  const realFile = realpathOf(skill.file);
  const realDir = realpathOf(skill.dir);
  if (!realFile || !realDir || !isInside(realDir, realFile)) return { ok: false, reason: 'missing', name };
  try {
    return { ok: true, skill, text: fs.readFileSync(realFile, 'utf-8') };
  } catch {
    return { ok: false, reason: 'missing', name };
  }
}

/** `name` must be one directory name: no separators, no `..`, not absolute. */
export function isPlainName(name: string): boolean {
  if (!name || name === '.' || name === '..') return false;
  if (name.includes('/') || name.includes('\\') || name.includes('\0')) return false;
  if (path.isAbsolute(name)) return false;
  return true;
}

/**
 * YAML frontmatter between `---` fences. `description: >` / `|` are folded by the YAML parser, so the
 * value arrives as one string; whitespace is collapsed afterwards because a prompt line must stay a line.
 * A missing or broken frontmatter is not an error: the skill still lists, under its directory name.
 *
 * Two spellings switch a skill out of the index (K-c): our own `hidden`, and the upstream
 * `disable-model-invocation` that pi-coding-agent skills already carry. Both mean the same thing here; a
 * skill disabled that way stays in `skill_list` and readable through `skill_read`, which is the explicit
 * invocation on a platform without the `/skill:` command.
 */
export function parseFrontmatter(text: string): { name?: string; description?: string; hidden?: boolean } {
  const match = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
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
  return { ...(name ? { name } : {}), ...(description ? { description } : {}), ...(hidden ? { hidden } : {}) };
}

/** A frontmatter switch: `true` or the string `"true"`. Anything else — including a missing key — is off. */
function isOn(value: unknown): boolean {
  return value === true || value === 'true';
}

export function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function isInside(root: string, target: string): boolean {
  return target === root || target.startsWith(`${root}${path.sep}`);
}

/** Realpath of the closest existing ancestor, like `approvals.ts` needs it for not-yet-created paths. */
function realpathOf(target: string): string | undefined {
  try {
    return fs.realpathSync(target);
  } catch {
    const parent = path.dirname(target);
    return parent === target ? undefined : realpathOf(parent);
  }
}
