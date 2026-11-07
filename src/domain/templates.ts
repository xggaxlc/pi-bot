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

/** Which namespace a template lives in. Two directories on disk, one flat id space in the API (D50). */
export type TemplateSource = 'builtin' | 'user';

const TEMPLATE_SOURCES: readonly TemplateSource[] = ['builtin', 'user'];

/** `builtin:<id>` / `user:<id>` — the only form the API and the UI use. */
export function compositeTemplateId(source: TemplateSource, id: string): string {
  return `${source}:${id}`;
}

/**
 * Parse a composite template id. Strict on purpose (D24: no compatibility layer):
 *
 * - a **bare id is rejected** — `dev` used to mean "built-in if there is one, else user", which made a user
 *   template unreachable whenever a built-in of the same name existed;
 * - an unknown prefix, a missing colon or an empty id is an error, never a silent fallback.
 */
export function parseTemplateId(raw: string): { source: TemplateSource; id: string } {
  const at = raw.indexOf(':');
  if (at <= 0 || at === raw.length - 1) {
    throw new Error(`模板 id 必须是「builtin:<id>」或「user:<id>」：${raw}`);
  }
  const source = raw.slice(0, at);
  const id = raw.slice(at + 1);
  if (!TEMPLATE_SOURCES.includes(source as TemplateSource)) {
    throw new Error(`未知的模板来源「${source}」，只支持 builtin / user：${raw}`);
  }
  if (id.includes(':')) throw new Error(`模板 id 里不许再出现冒号：${raw}`);
  return { source: source as TemplateSource, id };
}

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
