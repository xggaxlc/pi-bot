import fs from 'node:fs';
import path from 'node:path';
import { PATHS } from '../config.js';
import { readText, readYaml } from '../util/files.js';
import type { SecurityOverride } from './security.js';
import type { BotAvatar, PluginOverride, ThinkingLevel } from './types.js';

/**
 * A bot template is a `bot.yaml` + `SOUL.md` pair.
 *
 * The **repo directory is the single source**: `templates/bots/<id>/{bot.yaml,SOUL.md}`. `DomainStore` copies them
 * into `<data>/templates/builtin/bots/<id>/` on startup (`syncBuiltinTemplates`, D49) and everything at runtime
 * reads that copy — so a user can edit a built-in template without touching the repo, and an upgrade never
 * silently overwrites that edit.
 */
export interface BotTemplate {
  id: string;
  name: string;
  title: string;
  description: string;
  avatar: BotAvatar;
  thinkingLevel?: ThinkingLevel;
  plugins?: PluginOverride;
  security?: SecurityOverride;
  soul: string;
}

/**
 * The shipped templates in the repo. From `src/domain/` and from `dist/domain/` this resolves to the same repo
 * root, so a build does not need to copy anything.
 */
export const REPO_TEMPLATES_DIR = path.resolve(import.meta.dirname, '..', '..', 'templates', 'bots');

/** The seeded copy the runtime reads: `<data>/templates/builtin/bots/<id>/`. */
export const SEEDED_TEMPLATES_DIR = path.join(PATHS.builtinTemplates, 'bots');

/** Template ids in one directory, sorted so seeding is deterministic. Only a `bot.yaml` makes a directory one. */
export function templateIdsIn(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(dir, entry.name, 'bot.yaml')))
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

/** Read `<dir>/<id>/{bot.yaml,SOUL.md}`. `undefined` when the bot.yaml is missing (deleted or never shipped). */
export function readBotTemplate(dir: string, id: string): BotTemplate | undefined {
  const file = path.join(dir, id, 'bot.yaml');
  if (!fs.existsSync(file)) return undefined;
  const raw = readYaml<Partial<BotTemplate>>(file, {});
  return {
    id,
    // A hand-edited file must not crash the list: fall back per field rather than throwing.
    name: typeof raw.name === 'string' && raw.name.trim() ? raw.name : id,
    title: typeof raw.title === 'string' ? raw.title : '',
    description: typeof raw.description === 'string' ? raw.description : '',
    avatar: raw.avatar ?? { shape: 'circle', color: '#64748b' },
    thinkingLevel: raw.thinkingLevel,
    plugins: raw.plugins,
    security: raw.security,
    soul: readText(path.join(dir, id, 'SOUL.md')),
  };
}

/** Ids the repo ships, in seeding order. */
export function repoBuiltinIds(): string[] {
  return templateIdsIn(REPO_TEMPLATES_DIR);
}

/** A built-in template as it exists in the data dir. A tombstoned or deleted id is simply not found. */
export function findBotTemplate(templateId: string): BotTemplate | undefined {
  return readBotTemplate(SEEDED_TEMPLATES_DIR, templateId);
}
