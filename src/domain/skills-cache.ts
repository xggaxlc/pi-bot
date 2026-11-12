import fs from 'node:fs';
import path from 'node:path';
import {
  mergeSkills,
  skillCatalogFrom,
  skillsInRoot,
  skillRoots,
  type Skill,
  type SkillCatalog,
  type SkillRoot,
} from './skills.js';

/**
 * Skill index cache (K-a, `docs/archive/refactor/04-skills.md` §3.3).
 *
 * Every prompt render used to walk both skill roots from disk: `readdirSync` + `existsSync` +
 * `readFileSync` + a YAML parse per skill, synchronously, on the request path. The directories barely ever
 * change, so this keeps the last scan per root directory and decides whether it is still valid with
 * `readdirSync` + `statSync` only — no `readFile`, no YAML.
 *
 * The validation key (`rootSignature`) is built from:
 *   - the root directory's own mtime/size — the root was replaced or removed;
 *   - every entry name in the root — a skill directory was added or removed, and a `SKILL.md` created
 *     inside an existing directory shows up as that entry's stamp going from `absent` to a value;
 *   - each entry's `SKILL.md` mtime + size — the file was edited.
 *
 * Known limits: mtime precision is the filesystem's (`/tmp` and ext4 are ns, network shares are often 1s),
 * so an edit that keeps both mtime and size can be missed — it would only delay one description line in the
 * prompt index, because `skill_read` always reads the file itself. There is no `fs.watch`: its semantics
 * differ per platform, and this cache only has to be right, not instant.
 */
export class SkillIndexCache {
  private readonly byRoot = new Map<string, { signature: string; skills: Skill[] }>();
  private scans = 0;

  /** Cached `discoverSkills(skillRoots({ botId }))`: private root first, name clashes resolved as before. */
  indexFor(botId: string): Skill[] {
    return mergeSkills(skillRoots({ botId }).map((root) => this.skillsForRoot(root)));
  }

  /** Cached `skillCatalog(skillRoots({ botId }))`, for the settings panel and the bot editor. */
  catalogFor(botId: string): SkillCatalog {
    return skillCatalogFrom(
      skillRoots({ botId }).map((root) => ({ source: root.source, skills: this.skillsForRoot(root) })),
    );
  }

  /** Drop every cached scan. Tests use it; there is no production path that needs it (the key self-heals). */
  clear(): void {
    this.byRoot.clear();
  }

  /** How many root scans actually hit the disk. The benchmark script prints it as proof of a cache hit. */
  scanCount(): number {
    return this.scans;
  }

  private skillsForRoot(root: SkillRoot): Skill[] {
    const signature = rootSignature(root.dir);
    const cached = this.byRoot.get(root.dir);
    if (cached && cached.signature === signature) return cached.skills;
    const skills = skillsInRoot(root);
    this.scans += 1;
    this.byRoot.set(root.dir, { signature, skills });
    return skills;
  }
}

/**
 * One shared instance: the plugin (`services.listSkills`), the routes (`GET /api/skills/:botId`) and the
 * platform all resolve skills through the same cache, so a render cannot disagree with the settings panel.
 * Deliberately a module-level singleton in the domain layer, not a field on the `Platform` instance (K-a).
 */
export const skillIndexCache = new SkillIndexCache();

/** `mtimeMs:size`, or `absent` when the path does not exist (or cannot be stat'ed). */
function stamp(target: string): string {
  try {
    const stat = fs.statSync(target, { throwIfNoEntry: false });
    return stat ? `${stat.mtimeMs}:${stat.size}` : 'absent';
  } catch {
    return 'absent';
  }
}

/** Cheap validity check for one root: directory listing + one `statSync` per candidate skill directory. */
function rootSignature(dir: string): string {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return 'absent'; // missing or unreadable root: no skills, exactly like `skillsInRoot`
  }
  const parts = [stamp(dir)];
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    parts.push(`${entry.name}=${stamp(path.join(dir, entry.name, 'SKILL.md'))}`);
  }
  // Directory order is stable per filesystem but not guaranteed; sorting keeps the key comparable.
  parts.sort();
  return parts.join('\n');
}
