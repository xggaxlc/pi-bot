import fs from 'node:fs';
import path from 'node:path';
import { PATHS, ensureDir } from '../config.js';
import { readJson, readText, readYaml, writeTextAtomic, writeYaml } from '../util/files.js';
import type { BotAvatar, BotConfig, PluginOverride, ThinkingLevel } from './types.js';
import { slug } from './ids.js';

/**
 * A bot template is a `bot.yaml` + `SOUL.md` pair in `<data>/templates/bots/<id>/`.
 *
 * There is only one kind of template: user templates in their own data directory.
 * When a Bot is created from a template, it is a one-off deep copy — editing the
 * template afterwards has no effect on existing Bots.
 *
 * A template carries the persona (SOUL), title, avatar, thinking level and plugins — never a security policy.
 * Security comes from the global `security.yaml` preset plus the bot's own `bot.yaml` override.
 */
export interface BotTemplate {
  id: string;
  name: string;
  title: string;
  description: string;
  avatar: BotAvatar;
  thinkingLevel?: ThinkingLevel;
  plugins?: PluginOverride;
  soul: string;
}

export type BotTemplateSummary = Pick<BotTemplate, 'id' | 'name' | 'title' | 'description' | 'avatar'>;

/** Fields accepted when creating or updating a bot template. */
export interface BotTemplateInput {
  name: string;
  title?: string;
  description?: string;
  avatar?: BotConfig['avatar'];
  thinkingLevel?: ThinkingLevel;
  plugins?: BotConfig['plugins'];
  soul: string;
}

/**
 * The user already has a template at this id. Thrown by `saveAsTemplate` instead of overwriting it: the id comes
 * from `slug(bot.name)`, so two bots with the same name collide, and losing a persona silently is worse than an
 * error.
 */
export class TemplateExistsError extends Error {
  constructor(readonly templateRef: string) {
    super(`同名模板已存在：${templateRef}（带 overwrite=1 才覆盖）`);
    this.name = 'TemplateExistsError';
  }
}

/** No template at that id. Routes map it to 404 by type. */
export class TemplateNotFoundError extends Error {
  constructor(readonly templateRef: string) {
    super(`模板不存在：${templateRef}`);
    this.name = 'TemplateNotFoundError';
  }
}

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
  // The parser returns plain objects and unknown keys are dropped by the shape below, so a legacy template that
  // still has `security:` is read without error and that field is silently ignored (templates no longer carry policy).
  const raw = readYaml<Partial<BotTemplate>>(file, {});
  return {
    id,
    name: typeof raw.name === 'string' && raw.name.trim() ? raw.name : id,
    title: typeof raw.title === 'string' ? raw.title : '',
    description: typeof raw.description === 'string' ? raw.description : '',
    avatar: raw.avatar ?? { icon: 'bot', shape: 'squircle', color: '#64748b' },
    thinkingLevel: raw.thinkingLevel,
    plugins: raw.plugins,
    soul: readText(path.join(dir, id, 'SOUL.md')),
  };
}

/** Ids the repo ships. */
export function repoTemplateIds(): string[] {
  return templateIdsIn(REPO_TEMPLATES_DIR);
}

function templatesBotsDir(): string {
  return path.join(PATHS.templates, 'bots');
}

function writeBotTemplateFiles(dir: string, yamlData: Record<string, unknown>, soul: string): void {
  ensureDir(dir);
  writeYaml(path.join(dir, 'bot.yaml'), yamlData);
  writeTextAtomic(path.join(dir, 'SOUL.md'), soul);
}

/** Read a single user template by id from `<data>/templates/bots/<id>/`. */
export function getBotTemplate(templateId: string): BotTemplate | undefined {
  validateTemplateId(templateId);
  return readBotTemplate(templatesBotsDir(), templateId);
}

/**
 * Save a bot as a template. Refuses to overwrite a template that already exists unless `overwrite: true`.
 */
export function saveBotAsTemplate(
  bot: BotConfig,
  soul: string,
  options: { id?: string; description?: string; overwrite?: boolean } = {},
): string {
  const rawId = options.id ?? bot.name;
  const id = slug(rawId);
  validateTemplateId(id);
  const dir = path.join(templatesBotsDir(), id);
  if (!options.overwrite && fs.existsSync(path.join(dir, 'bot.yaml'))) {
    throw new TemplateExistsError(id);
  }
  writeBotTemplateFiles(
    dir,
    {
      name: bot.name,
      title: bot.title,
      description: options.description ?? '',
      avatar: bot.avatar,
      thinkingLevel: bot.thinkingLevel,
      plugins: bot.plugins,
    },
    soul,
  );
  return id;
}

/** Create a new template in `<data>/templates/bots/<id>/` with an auto-generated unique ID. */
export function createBotTemplate(data: BotTemplateInput): BotTemplate {
  const botsDir = templatesBotsDir();
  ensureDir(botsDir);

  let id = '';
  let dir = '';
  for (let i = 0; i < 100; i++) {
    id = `tpl_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    dir = path.join(botsDir, id);
    if (!fs.existsSync(dir)) break;
  }
  if (!id || fs.existsSync(dir)) {
    throw new Error('生成模板唯一 ID 失败，请重试');
  }

  const avatar: BotConfig['avatar'] = data.avatar ?? { icon: 'bot', color: '#6366f1', shape: 'squircle' };
  writeBotTemplateFiles(
    dir,
    {
      name: data.name,
      title: data.title,
      description: data.description,
      avatar,
      thinkingLevel: data.thinkingLevel,
      plugins: data.plugins,
    },
    data.soul,
  );

  const created = getBotTemplate(id);
  if (!created) throw new Error('创建模板后读取失败');
  return created;
}

/** Update an existing template in `<data>/templates/bots/<id>/`. */
export function saveBotTemplate(templateId: string, data: BotTemplateInput): BotTemplate {
  validateTemplateId(templateId);
  const existing = getBotTemplate(templateId);
  if (!existing) throw new TemplateNotFoundError(templateId);
  const dir = path.join(templatesBotsDir(), templateId);
  writeBotTemplateFiles(
    dir,
    {
      name: data.name,
      title: data.title !== undefined ? data.title : existing.title,
      description: data.description !== undefined ? data.description : existing.description,
      avatar: data.avatar !== undefined ? data.avatar : existing.avatar,
      thinkingLevel: data.thinkingLevel !== undefined ? data.thinkingLevel : existing.thinkingLevel,
      plugins: data.plugins !== undefined ? data.plugins : existing.plugins,
    },
    data.soul,
  );
  const updated = getBotTemplate(templateId);
  if (!updated) throw new Error('保存模板后读取失败');
  return updated;
}

/** List all templates in `<data>/templates/bots/`. */
export function listBotTemplates(): BotTemplateSummary[] {
  const botsDir = templatesBotsDir();
  if (!fs.existsSync(botsDir)) return [];
  try {
    return fs
      .readdirSync(botsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => getBotTemplate(entry.name))
      .filter((template): template is BotTemplate => template !== undefined)
      .map((template) => ({
        id: template.id,
        name: template.name,
        title: template.title,
        description: template.description,
        avatar: template.avatar,
      }))
      .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
  } catch {
    return [];
  }
}

/** Delete a template directory. */
export function deleteBotTemplate(templateId: string): void {
  validateTemplateId(templateId);
  const dir = path.join(templatesBotsDir(), templateId);
  if (!fs.existsSync(dir)) throw new TemplateNotFoundError(templateId);
  fs.rmSync(dir, { recursive: true, force: true });
}

/**
 * One-time migration from the legacy dual-tier template system (builtin + seed) into `<data>/templates/bots/<id>/`.
 *
 * Migration rules:
 * 1. Read `.seed.json` deleted list (empty set if no seed file).
 * 2. Move `templates/builtin/bots/<id>` to `templates/bots/<id>` if not deleted and target does not exist.
 *    If target already exists, keep user version and discard builtin.
 * 3. Remove `templates/builtin/` directory and `.seed.json`.
 * 4. If `templates/bots/` did not exist at all before this migration and there was no legacy system, copy the
 *    templates from `REPO_TEMPLATES_DIR`. If the directory already existed (even if empty), do not copy.
 */
export function migrateAndInitTemplates(): void {
  const botsDir = templatesBotsDir();
  const builtinDir = path.join(PATHS.templates, 'builtin');
  const builtinBotsDir = path.join(builtinDir, 'bots');
  const seedPath = path.join(PATHS.templates, '.seed.json');

  const hadLegacy = fs.existsSync(builtinDir) || fs.existsSync(seedPath);
  const userBotsExistedBefore = fs.existsSync(botsDir);

  let deleted = new Set<string>();
  if (fs.existsSync(seedPath)) {
    try {
      const raw = readJson<{ deleted?: string[] }>(seedPath, {});
      if (Array.isArray(raw.deleted)) {
        deleted = new Set(raw.deleted.filter((id): id is string => typeof id === 'string'));
      }
    } catch {
      /* ignore corrupted seed */
    }
  }

  if (fs.existsSync(builtinBotsDir)) {
    ensureDir(botsDir);
    try {
      const entries = fs.readdirSync(builtinBotsDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const id = entry.name;
        if (deleted.has(id)) continue;
        const targetDir = path.join(botsDir, id);
        if (!fs.existsSync(targetDir)) {
          fs.renameSync(path.join(builtinBotsDir, id), targetDir);
        }
      }
    } catch {
      /* best effort */
    }
  }

  if (fs.existsSync(builtinDir)) {
    fs.rmSync(builtinDir, { recursive: true, force: true });
  }
  if (fs.existsSync(seedPath)) {
    fs.rmSync(seedPath, { force: true });
  }

  if (!userBotsExistedBefore && !hadLegacy) {
    ensureDir(botsDir);
    if (fs.existsSync(REPO_TEMPLATES_DIR)) {
      const shippedIds = templateIdsIn(REPO_TEMPLATES_DIR);
      for (const id of shippedIds) {
        const targetDir = path.join(botsDir, id);
        ensureDir(targetDir);
        for (const file of ['bot.yaml', 'SOUL.md']) {
          const src = path.join(REPO_TEMPLATES_DIR, id, file);
          const dst = path.join(targetDir, file);
          if (fs.existsSync(src)) {
            writeTextAtomic(dst, readText(src));
          }
        }
      }
    }
  }
}
