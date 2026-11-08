import fs from 'node:fs';
import path from 'node:path';
import { readText, readYaml } from '../util/files.js';
import type { SecurityOverride } from './security.js';
import type { BotAvatar, PluginOverride, ThinkingLevel } from './types.js';

/**
 * A bot template is a `bot.yaml` + `SOUL.md` pair in `<data>/templates/bots/<id>/`.
 *
 * There is only one kind of template: user templates in their own data directory.
 * When a Bot is created from a template, it is a one-off deep copy — editing the
 * template afterwards has no effect on existing Bots.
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

export type BotTemplateSummary = Pick<BotTemplate, 'id' | 'name' | 'title' | 'description' | 'avatar'>;

/**
 * The shipped templates in the repo. Used exclusively for initial copying when
 * the user's template directory does not exist at all.
 */
export const REPO_TEMPLATES_DIR = path.resolve(import.meta.dirname, '..', '..', 'templates', 'bots');

/** Template id must be a lowercase slug: 1-63 chars, starts with a-z0-9, alphanumeric, underscore and hyphen. */
const TEMPLATE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;

export function validateTemplateId(raw: string): string {
  if (!raw || !TEMPLATE_ID_RE.test(raw)) {
    throw new Error(`模板 ID 无效：${raw}（必须是 1-63 位小写字母、数字、下划线或连字符，且以字母或数字开头）`);
  }
  return raw;
}

/** Template ids in one directory, sorted. Only a directory with a `bot.yaml` is considered a template. */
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

/** Read `<dir>/<id>/{bot.yaml,SOUL.md}`. `undefined` when the bot.yaml is missing. */
export function readBotTemplate(dir: string, id: string): BotTemplate | undefined {
  const file = path.join(dir, id, 'bot.yaml');
  if (!fs.existsSync(file)) return undefined;
  const raw = readYaml<Partial<BotTemplate>>(file, {});
  return {
    id,
    name: typeof raw.name === 'string' && raw.name.trim() ? raw.name : id,
    title: typeof raw.title === 'string' ? raw.title : '',
    description: typeof raw.description === 'string' ? raw.description : '',
    avatar: raw.avatar ?? { icon: 'bot', shape: 'squircle', color: '#64748b' },
    thinkingLevel: raw.thinkingLevel,
    plugins: raw.plugins,
    security: raw.security,
    soul: readText(path.join(dir, id, 'SOUL.md')),
  };
}

/** Ids the repo ships. */
export function repoTemplateIds(): string[] {
  return templateIdsIn(REPO_TEMPLATES_DIR);
}
