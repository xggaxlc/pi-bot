import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PATHS, botDir, botHome, botMemoryDir, botSkillsDir, ensureDir } from '../config.js';
import { createLogger } from '../log.js';
import { ensureFile, readJson, readText, readYaml, writeJson, writeTextAtomic, writeYaml } from '../util/files.js';
import {
  REPO_TEMPLATES_DIR,
  readBotTemplate,
  templateIdsIn,
  validateTemplateId,
  type BotTemplate,
  type BotTemplateSummary,
} from './templates.js';
import { DEFAULT_SECURITY } from './security.js';
import { moveBotToTrash } from './trash.js';
import type { BotConfig, BotGroup, BotShape, GlobalChange, ThinkingLevel, WorkspaceConfig } from './types.js';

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

export class BotIdInvalidError extends Error {
  constructor(readonly botId: string) {
    super(`Bot ID「${botId}」不合法：只允许小写字母、数字、连字符，且以字母或数字开头，长度 1-40 字符`);
    this.name = 'BotIdInvalidError';
  }
}

export class BotIdExistsError extends Error {
  constructor(readonly botId: string) {
    super(`Bot ID「${botId}」已被占用`);
    this.name = 'BotIdExistsError';
  }
}

/**
 * A request tried to mount a workspace that does not exist — neither an id nor the directory of one. Routes answer
 * 400 instead of storing it: an unknown value in `bot.yaml` is exactly the bug this refusal replaces.
 */
export class WorkspaceRefInvalidError extends Error {
  constructor(readonly workspaceRef: string) {
    super(`请选择已有工作目录：「${workspaceRef}」既不是工作目录 id，也不是任何工作目录的路径`);
    this.name = 'WorkspaceRefInvalidError';
  }
}

const BOT_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

const log = createLogger('store');

export function assertBotIdAvailable(id: string, taken: Set<string>): void {
  if (!BOT_ID_RE.test(id)) {
    throw new BotIdInvalidError(id);
  }
  if (taken.has(id) || fs.existsSync(botDir(id))) {
    throw new BotIdExistsError(id);
  }
}

const BOT_FIELDS = ['id', 'name', 'title', 'avatar', 'model', 'fallbackModel', 'thinkingLevel', 'group', 'workspace', 'plugins', 'security', 'approvalMode', 'overrides', 'defaultEnv', 'maxDepth', 'pinned', 'createdAt', 'updatedAt'];

function slug(value: string, prefix = 'bot'): string {
  const cleaned = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '');

  if (cleaned) {
    return cleaned.slice(0, 40);
  }

  // 纯中文或过滤后为空：自动生成基于短指纹的纯英数规范 ID（如 bot-k8x2 或基于模板如 dev-7a3b）
  const safePrefix =
    prefix
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'bot';

  const fingerprint = Math.random().toString(36).slice(2, 6);
  return `${safePrefix}-${fingerprint}`;
}

export function uniqueId(base: string, taken: Set<string>): string {
  if (!taken.has(base)) return base;
  let n = 2;
  while (taken.has(`${base}-${n}`)) n += 1;
  return `${base}-${n}`;
}

/**
 * Absolute, symlink-free form of a path: `realpath` when it exists, a normalised absolute path otherwise. Both sides
 * of a workspace comparison go through here, so `~/repos/x/`, a symlink to it and its target compare equal.
 */
export function canonicalPath(value: string): string {
  const expanded = value.trim().replace(/^~(?=$|\/)/, process.env.HOME ?? '');
  const resolved = path.resolve(expanded);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

/** The workspace whose directory is the one `value` names, if any. */
export function matchWorkspaceByPath(
  workspaces: readonly WorkspaceConfig[],
  value: string,
): WorkspaceConfig | undefined {
  const target = canonicalPath(value);
  return workspaces.find((workspace) => canonicalPath(workspace.path) === target);
}

/** Bot id + `workspace` value already complained about: one line per bad value, not one per turn. */
const warnedWorkspaceRefs = new Set<string>();

/** Test hook: forget the warnings, so a case can assert "warned exactly once" on a fresh bot. */
export function resetWorkspaceRefWarnings(): void {
  warnedWorkspaceRefs.clear();
}

/**
 * The workspace a bot mounted, tolerating a `bot.yaml` that stores a **path** where an id belongs.
 *
 * `bot.yaml`'s `workspace` is the id of a file in `<data>/workspaces/`. Nine production bots had a path written there
 * instead (hand-edited files; the API used to accept anything), so `getWorkspace` found nothing and they silently ran
 * in their own home — no `AGENTS.md` from their repo, approvals judged against the wrong root, `send_file` rooted in
 * the wrong directory. Resolution is now id → path → nothing:
 *
 *   1. `workspace` is an existing workspace id → that workspace (the normal case);
 *   2. otherwise it names the directory of an existing workspace (realpath compare, so symlinks and a trailing slash
 *      still match) → that workspace;
 *   3. otherwise `undefined`: the caller falls back to the bot's own home and we warn **once** per bot+value, so a
 *      broken `bot.yaml` does not spam a line per turn.
 *
 * `resolveCwd` is the only caller, and every consumer of a working directory goes through it (T-b), so the agent cwd,
 * the instructions line, the approval root and `send_file` cannot disagree.
 */
export function resolveBotWorkspace(
  store: Pick<DomainStore, 'getWorkspace' | 'listWorkspaces'>,
  bot: Pick<BotConfig, 'id' | 'workspace'>,
): WorkspaceConfig | undefined {
  const ref = typeof bot.workspace === 'string' ? bot.workspace.trim() : '';
  if (!ref) return undefined;
  const byId = store.getWorkspace(ref);
  if (byId) return byId;
  const byPath = matchWorkspaceByPath(store.listWorkspaces(), ref);
  if (byPath) return byPath;
  const key = `${bot.id}\u0000${ref}`;
  if (!warnedWorkspaceRefs.has(key)) {
    warnedWorkspaceRefs.add(key);
    log.warn(
      `bot ${bot.id}: workspace「${ref}」不是已有工作目录的 id，也不是它的路径，回退到 Bot 自己的 home` +
        '（bot.yaml 应存工作目录 id；迁移：npm run migrate:workspace-refs）',
    );
  }
  return undefined;
}

/**
 * Single source of truth for the domain model, stored as readable files:
 *
 *   <data>/bots/<id>/{bot.yaml, SOUL.md, memory/MEMORY.md, skills/, home/}
 *   <data>/workspaces/<id>.yaml
 *
 * `<data>` is `~/.pi-bot` unless `PI_BOT_DATA` overrides it (see config.ts).
 *
 * Nothing is cached, so a hand edit is picked up without a restart.
 */
export class DomainStore {
  /**
   * Called after every write another window should see (D45). Injected by `Platform`, and the notification
   * lives **inside** the store on purpose: the HTTP routes are not the only writers — `Approvals.rememberAllow`
   * calls `saveBot` straight from the runtime, and `deleteGroup` rewrites every member bot.
   */
  private onChange?: (what: GlobalChange) => void;

  constructor() {
    // Before `ensureSeeded`: the very first bot is created *from* a template, so the seeded copy has to exist.
    this.migrateAndInitTemplates();
    this.ensureSeeded();
    this.ensureGroups();
  }

  setChangeListener(listener: (what: GlobalChange) => void): void {
    this.onChange = listener;
  }

  /** Never throws: a listener failure must not fail the write it was told about. */
  private notify(what: GlobalChange): void {
    try {
      this.onChange?.(what);
    } catch {
      /* best effort — the write already happened */
    }
  }

  // ------------------------------------------------------------------ bots
  listBots(): BotConfig[] {
    return this.readBotIds()
      .map((id) => this.getBot(id))
      .filter((bot): bot is BotConfig => bot !== undefined)
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  readBotIds(): string[] {
    try {
      return fs
        .readdirSync(PATHS.bots, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name);
    } catch {
      return [];
    }
  }

  getBot(botId: string): BotConfig | undefined {
    const file = path.join(botDir(botId), 'bot.yaml');
    if (!fs.existsSync(file)) return undefined;
    const raw = readYaml<Partial<BotConfig>>(file, {});
    return {
      id: botId,
      name: raw.name ?? botId,
      title: raw.title ?? '',
      avatar: raw.avatar ?? { icon: 'bot', color: '#10b981', shape: 'squircle' as BotShape },
      model: raw.model,
      // R-14 / G-8：备用模型可选。没配、空串、或不是字符串（手写坏的 yaml）都算「没配」—— 不造默认值，
      // 也不在读取时修文件，与 `defaultEnv` 同一口径。
      fallbackModel:
        typeof raw.fallbackModel === 'string' && raw.fallbackModel.trim() ? raw.fallbackModel.trim() : undefined,
      thinkingLevel: raw.thinkingLevel,
      group: raw.group ?? null,
      workspace: raw.workspace ?? null,
      plugins: raw.plugins,
      // Bot-level security override and approval mode. Note that when the global security policy
      // is set to 'open' (YOLO mode), the global policy takes absolute precedence and completely overrides these.
      security: raw.security,
      approvalMode: raw.approvalMode === 'off' ? 'off' : undefined,
      overrides: raw.overrides,
      // R-d：缺省（老 bot.yaml 没有这个键）读作 `undefined`，与今天的 `local` 完全一致。空串也当缺省，
      // 与 `app.thread.env` 同一口径（trim 之后为空即没有选择）。
      defaultEnv: typeof raw.defaultEnv === 'string' && raw.defaultEnv.trim() ? raw.defaultEnv.trim() : undefined,
      maxDepth: raw.maxDepth,
      pinned: raw.pinned === true ? true : undefined,
      createdAt: raw.createdAt ?? fs.statSync(file).mtimeMs,
      updatedAt: raw.updatedAt ?? raw.createdAt ?? Date.now(),
    };
  }

  requireBot(botId: string): BotConfig {
    const bot = this.getBot(botId);
    if (!bot) throw new Error(`未知 Bot: ${botId}`);
    return bot;
  }

  saveBot(bot: BotConfig): BotConfig {
    ensureDir(botDir(bot.id));
    ensureDir(botMemoryDir(bot.id));
    ensureDir(botSkillsDir(bot.id));
    ensureDir(botHome(bot.id));
    ensureFile(path.join(botMemoryDir(bot.id), 'MEMORY.md'), '');
    const next: BotConfig = {
      ...bot,
      pinned: bot.pinned === true ? true : undefined,
      // 写口收口一次（同 `pinned`）：路由把请求体直接摊进 `BotConfig`，非字符串的脏值不许落到 `bot.yaml`。
      fallbackModel:
        typeof bot.fallbackModel === 'string' && bot.fallbackModel.trim() ? bot.fallbackModel.trim() : undefined,
      updatedAt: Date.now(),
    };
    const persisted: Record<string, unknown> = {};
    for (const field of BOT_FIELDS) {
      // SAFETY: BOT_FIELDS is a hand-maintained list of BotConfig keys, so every read yields a field of `next`.
      const value = (next as unknown as Record<string, unknown>)[field];
      if (value !== undefined && value !== null) persisted[field] = value;
    }
    // Explicit nulls must survive the round trip: they detach the bot from a group or a workspace.
    persisted.group = next.group ?? null;
    persisted.workspace = next.workspace ?? null;
    writeYaml(path.join(botDir(bot.id), 'bot.yaml'), persisted);
    // Every bot write lands here — create, clone, template, rename, model change, security rules — so one hook
    // covers them all (D45).
    this.notify('bots');
    return next;
  }

  readSoul(botId: string): string {
    return readText(path.join(botDir(botId), 'SOUL.md'));
  }

  writeSoul(botId: string, soul: string): void {
    writeTextAtomic(path.join(botDir(botId), 'SOUL.md'), soul);
  }

  /**
   * Delete a bot by moving its directory into `<data>/trash/` (G-5, D152).
   *
   * Not `rm -rf`: a bot directory is a persona plus its uploads, and the only undo a user has is the bytes still
   * being on disk. The move throws when it fails — the route turns that into a 500 and the bot stays where it is,
   * which is the only honest answer (a copy-then-delete fallback can leave two half-bots). Retention is someone
   * else's job: `MaintenanceService` deletes what outlives `TRASH_RETENTION_DAYS`.
   */
  deleteBot(botId: string): void {
    const bot = this.getBot(botId);
    if (!bot) return;
    moveBotToTrash(botId);
    this.notify('bots');
  }

  createBot(input: {
    name: string;
    title?: string;
    avatar?: BotConfig['avatar'];
    soul?: string;
    model?: BotConfig['model'];
    thinkingLevel?: ThinkingLevel;
    group?: string | null;
    workspace?: string | null;
    id?: string;
  }): BotConfig {
    const taken = new Set(this.readBotIds());
    let id: string;
    if (input.id !== undefined) {
      assertBotIdAvailable(input.id, taken);
      id = input.id;
    } else {
      const base = slug(input.name, 'bot');
      id = uniqueId(base, taken);
    }
    const bot: BotConfig = {
      id,
      name: input.name,
      title: input.title ?? '',
      avatar: input.avatar ?? { icon: 'bot', color: '#10b981', shape: 'squircle' },
      model: input.model,
      thinkingLevel: input.thinkingLevel,
      group: input.group ?? null,
      workspace: input.workspace ?? null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const saved = this.saveBot(bot);
    writeTextAtomic(path.join(botDir(id), 'SOUL.md'), input.soul ?? `你是 ${input.name}。\n`);
    return saved;
  }

  /**
   * Create a bot from a template, addressed by its id.
   *
   * A template is a **one-off copy** of title / avatar / thinkingLevel / plugins / security / soul. The bot
   * does not record where it came from: afterwards the two are unrelated, and editing the template does not
   * affect the bot.
   */
  createBotFromTemplate(
    templateId: string,
    options: {
      name?: string;
      group?: string | null;
      workspace?: string | null;
      avatar?: BotConfig['avatar'];
      soul?: string;
      id?: string;
    } = {},
  ): BotConfig {
    validateTemplateId(templateId);
    const template = this.getTemplate(templateId);
    if (!template) throw new TemplateNotFoundError(templateId);
    const taken = new Set(this.readBotIds());
    let id: string;
    if (options.id !== undefined) {
      assertBotIdAvailable(options.id, taken);
      id = options.id;
    } else {
      const prefix = slug(template.id, 'bot');
      const base = options.name ? slug(options.name, prefix) : prefix;
      id = uniqueId(base, taken);
    }
    const bot: BotConfig = {
      id,
      name: options.name ?? template.name,
      title: template.title,
      avatar: options.avatar ?? template.avatar,
      thinkingLevel: template.thinkingLevel,
      group: options.group ?? null,
      workspace: options.workspace ?? null,
      plugins: template.plugins,
      security: template.security,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const saved = this.saveBot(bot);
    writeTextAtomic(path.join(botDir(id), 'SOUL.md'), options.soul !== undefined ? options.soul : template.soul);
    return saved;
  }

  /**
   * Clone a bot: config and persona, optionally personal memory and skills. Conversations and
   * tasks are never copied.
   */
  cloneBot(
    sourceId: string,
    options: { name: string; copyMemory?: boolean; copySkills?: boolean },
  ): BotConfig {
    const source = this.requireBot(sourceId);
    const taken = new Set(this.readBotIds());
    const id = uniqueId(slug(options.name), taken);
    const bot: BotConfig = {
      ...source,
      id,
      name: options.name,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    this.saveBot(bot);
    writeTextAtomic(path.join(botDir(id), 'SOUL.md'), this.readSoul(sourceId));
    if (options.copyMemory) {
      const memory = readText(path.join(botMemoryDir(sourceId), 'MEMORY.md'));
      writeTextAtomic(path.join(botMemoryDir(id), 'MEMORY.md'), memory);
    }
    if (options.copySkills) {
      const skillsRoot = botSkillsDir(sourceId);
      if (fs.existsSync(skillsRoot)) {
        fs.cpSync(skillsRoot, botSkillsDir(id), { recursive: true });
      }
    }
    return bot;
  }

  /**
   * Save a bot as a template. Refuses to overwrite a template that already exists unless the caller says
   * `overwrite: true`.
   */
  saveAsTemplate(botId: string, options: { id?: string; description?: string; overwrite?: boolean } = {}): string {
    const bot = this.requireBot(botId);
    const rawId = options.id ?? bot.name;
    const id = slug(rawId);
    validateTemplateId(id);
    const dir = path.join(PATHS.templates, 'bots', id);
    if (!options.overwrite && fs.existsSync(path.join(dir, 'bot.yaml'))) {
      throw new TemplateExistsError(id);
    }
    ensureDir(dir);
    writeYaml(path.join(dir, 'bot.yaml'), {
      name: bot.name,
      title: bot.title,
      description: options.description ?? '',
      avatar: bot.avatar,
      thinkingLevel: bot.thinkingLevel,
      plugins: bot.plugins,
      security: bot.security,
    });
    writeTextAtomic(path.join(dir, 'SOUL.md'), this.readSoul(botId));
    // The template list rides in `/api/bootstrap`, so this is a settings-family change (D45).
    this.notify('settings');
    return id;
  }

  getTemplate(templateId: string): BotTemplate | undefined {
    validateTemplateId(templateId);
    return readBotTemplate(path.join(PATHS.templates, 'bots'), templateId);
  }

  /**
   * Create a new template in `<data>/templates/bots/<id>/` with an auto-generated unique ID.
   */
  createTemplate(data: {
    name: string;
    title?: string;
    description?: string;
    avatar?: BotConfig['avatar'];
    thinkingLevel?: ThinkingLevel;
    plugins?: BotConfig['plugins'];
    security?: BotConfig['security'];
    soul: string;
  }): BotTemplate {
    const botsDir = path.join(PATHS.templates, 'bots');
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

    ensureDir(dir);
    const avatar: BotConfig['avatar'] = data.avatar ?? { icon: 'bot', color: '#6366f1', shape: 'squircle' };
    writeYaml(path.join(dir, 'bot.yaml'), {
      name: data.name,
      title: data.title,
      description: data.description,
      avatar,
      thinkingLevel: data.thinkingLevel,
      plugins: data.plugins,
      security: data.security,
    });
    writeTextAtomic(path.join(dir, 'SOUL.md'), data.soul);
    this.notify('settings');

    const created = this.getTemplate(id);
    if (!created) throw new Error('创建模板后读取失败');
    return created;
  }

  /**
   * Update an existing template in `<data>/templates/bots/<id>/`.
   */
  saveTemplate(
    templateId: string,
    data: {
      name: string;
      title?: string;
      description?: string;
      avatar?: BotConfig['avatar'];
      thinkingLevel?: ThinkingLevel;
      plugins?: BotConfig['plugins'];
      security?: BotConfig['security'];
      soul: string;
    },
  ): BotTemplate {
    validateTemplateId(templateId);
    const existing = this.getTemplate(templateId);
    if (!existing) throw new TemplateNotFoundError(templateId);
    const dir = path.join(PATHS.templates, 'bots', templateId);
    ensureDir(dir);
    writeYaml(path.join(dir, 'bot.yaml'), {
      name: data.name,
      title: data.title !== undefined ? data.title : existing.title,
      description: data.description !== undefined ? data.description : existing.description,
      avatar: data.avatar !== undefined ? data.avatar : existing.avatar,
      thinkingLevel: data.thinkingLevel !== undefined ? data.thinkingLevel : existing.thinkingLevel,
      plugins: data.plugins !== undefined ? data.plugins : existing.plugins,
      security: data.security !== undefined ? data.security : existing.security,
    });
    writeTextAtomic(path.join(dir, 'SOUL.md'), data.soul);
    this.notify('settings');
    const updated = this.getTemplate(templateId);
    if (!updated) throw new Error('保存模板后读取失败');
    return updated;
  }

  /**
   * List all templates in `<data>/templates/bots/`.
   */
  listTemplates(): BotTemplateSummary[] {
    const botsDir = path.join(PATHS.templates, 'bots');
    if (!fs.existsSync(botsDir)) return [];
    try {
      return fs
        .readdirSync(botsDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => this.getTemplate(entry.name))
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
  deleteTemplate(templateId: string): void {
    validateTemplateId(templateId);
    const dir = path.join(PATHS.templates, 'bots', templateId);
    if (!fs.existsSync(dir)) throw new TemplateNotFoundError(templateId);
    fs.rmSync(dir, { recursive: true, force: true });
    this.notify('settings');
  }

  // ---------------------------------------------------------------- groups
  /** Folders in the bot list. A group is a name; deleting one never deletes a bot. */
  listGroups(): BotGroup[] {
    const raw = readYaml<unknown>(PATHS.groups, []);
    if (!Array.isArray(raw)) return [];
    return raw
      .filter((item): item is Partial<BotGroup> => !!item && typeof item === 'object')
      .map((item) => ({
        id: String(item.id ?? ''),
        name: typeof item.name === 'string' && item.name.trim() ? item.name.trim() : String(item.id ?? ''),
        pinned: item.pinned === true ? true : undefined,
        createdAt: Number(item.createdAt ?? 0),
        updatedAt: Number(item.updatedAt ?? item.createdAt ?? 0),
      }))
      .filter((group) => group.id.length > 0)
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  getGroup(groupId: string): BotGroup | undefined {
    return this.listGroups().find((group) => group.id === groupId);
  }

  createGroup(name: string): BotGroup {
    const trimmed = name.trim();
    if (!trimmed) throw new Error('组名不能为空');
    if (trimmed.length > 40) throw new Error('组名最多 40 个字');
    const groups = this.listGroups();
    const taken = new Set(groups.map((group) => group.id));
    const now = Date.now();
    const group: BotGroup = { id: uniqueId(slug(trimmed), taken), name: trimmed, createdAt: now, updatedAt: now };
    this.writeGroups([...groups, group]);
    return group;
  }

  updateGroup(groupId: string, patch: { name?: string; pinned?: boolean }): BotGroup {
    const trimmed = patch.name !== undefined ? patch.name.trim() : undefined;
    if (trimmed !== undefined) {
      if (!trimmed) throw new Error('组名不能为空');
      if (trimmed.length > 40) throw new Error('组名最多 40 个字');
    }
    const groups = this.listGroups();
    const current = groups.find((group) => group.id === groupId);
    if (!current) throw new Error('组不存在');
    const name = trimmed !== undefined ? trimmed : current.name;
    const pinned = patch.pinned !== undefined ? (patch.pinned === true ? true : undefined) : current.pinned;
    const next: BotGroup = { ...current, name, pinned, updatedAt: Date.now() };
    this.writeGroups(groups.map((group) => (group.id === groupId ? next : group)));
    return next;
  }

  renameGroup(groupId: string, name: string): BotGroup {
    return this.updateGroup(groupId, { name });
  }

  /**
   * Remove the folder only. Bots that were in it become ungrouped; nothing else is deleted,
   * including the group it may still belong to.
   */
  deleteGroup(groupId: string): number {
    if (!this.getGroup(groupId)) throw new Error('组不存在');
    const members = this.listBots().filter((bot) => bot.group === groupId);
    for (const bot of members) this.saveBot({ ...bot, group: null });
    this.writeGroups(this.listGroups().filter((group) => group.id !== groupId));
    return members.length;
  }

  private writeGroups(groups: BotGroup[]): void {
    // create / rename / delete all end up here, so a group change is announced once per write.
    writeYaml(
      PATHS.groups,
      groups.map((group) => {
        const item: Record<string, unknown> = {
          id: group.id,
          name: group.name,
          createdAt: group.createdAt,
          updatedAt: group.updatedAt,
        };
        if (group.pinned === true) item.pinned = true;
        return item;
      }),
    );
    this.notify('groups');
  }

  private ensureGroups(): void {
    if (fs.existsSync(PATHS.groups)) return;
    this.writeGroups([]);
  }

  // ------------------------------------------------------------ workspaces
  listWorkspaces(): WorkspaceConfig[] {
    let files: string[] = [];
    try {
      files = fs.readdirSync(PATHS.workspaces).filter((name) => name.endsWith('.yaml'));
    } catch {
      files = [];
    }
    return files
      .map((name) => readYaml<WorkspaceConfig | undefined>(path.join(PATHS.workspaces, name), undefined))
      .filter((workspace): workspace is WorkspaceConfig => workspace !== undefined && !!workspace.id);
  }

  getWorkspace(id: string): WorkspaceConfig | undefined {
    return this.listWorkspaces().find((workspace) => workspace.id === id);
  }

  saveWorkspace(workspace: WorkspaceConfig): WorkspaceConfig {
    writeYaml(path.join(PATHS.workspaces, `${workspace.id}.yaml`), workspace);
    // Workspaces ride in `/api/bootstrap`, so they are a "settings" change for other windows (D45).
    this.notify('settings');
    return workspace;
  }

  createWorkspace(input: { name: string; path: string; description?: string }): WorkspaceConfig {
    const resolved = path.resolve(input.path.replace(/^~(?=$|\/)/, process.env.HOME ?? ''));
    if (!fs.existsSync(resolved)) throw new Error(`目录不存在: ${resolved}`);
    const taken = new Set(this.listWorkspaces().map((workspace) => workspace.id));
    const workspace: WorkspaceConfig = {
      id: uniqueId(slug(input.name), taken),
      name: input.name,
      path: resolved,
      description: input.description ?? '',
      createdAt: Date.now(),
    };
    return this.saveWorkspace(workspace);
  }

  /**
   * Validate a `workspace` value that came from a request and return the canonical value to persist: the workspace
   * **id**, or `null` for "no workspace".
   *
   * Writing used to accept anything, which is how a path ended up in `bot.yaml` and the bot silently kept working in
   * its own home. Both an id and a path are accepted on the way in — a path is rewritten to the id it names, so an old
   * client or a hand-made curl keeps working — and anything else is refused instead of stored.
   *
   * `current` is the value already in `bot.yaml`: sending that back unchanged is not an error, so editing an unrelated
   * field of a bot that still carries a legacy path does not fail (the migration fixes those; the editor is not a
   * cliff).
   */
  resolveWorkspaceRef(value: string | null | undefined, options: { current?: string | null } = {}): string | null {
    const ref = typeof value === 'string' ? value.trim() : '';
    if (!ref) return null;
    if (ref === (options.current ?? '').trim()) return ref;
    if (this.getWorkspace(ref)) return ref;
    const byPath = matchWorkspaceByPath(this.listWorkspaces(), ref);
    if (byPath) return byPath.id;
    throw new WorkspaceRefInvalidError(ref);
  }

  /**
   * A bot's working directory: the workspace it mounted, otherwise **its own** home directory.
   *
   * Never a workspace it did not mount (C8-7 / G-2). Falling back to `listWorkspaces()[0]` meant that creating the
   * first workspace silently moved every bot without one into that directory — the agent cwd, the AGENTS.md it read,
   * the root its approvals were judged against and the root `send_file` resolved paths from all changed at once, and
   * under the default policy `fs.write.inside: allow` that made other people's repos writable without approval. A
   * mounted workspace whose directory is gone still falls back to the bot's own home, as before.
   *
   * The four consumers all call this one method, so they cannot disagree (T-b): `ThreadService.agentChangeFor` and
   * the instructions line (threads.ts), the approval root (`ApprovalService.evaluateCall`), `send_file`
   * (`Platform.sendFile`).
   *
   * The lookup itself lives in `resolveBotWorkspace`: id first, then a path match (a `bot.yaml` that stores a path
   * still resolves to the right directory), then this bot's own home.
   */
  resolveCwd(bot: BotConfig): string {
    const workspace = resolveBotWorkspace(this, bot);
    if (workspace && fs.existsSync(workspace.path)) return workspace.path;
    ensureDir(botHome(bot.id));
    return botHome(bot.id);
  }

  // -------------------------------------------------------------- user file
  readUserProfile(): string {
    return readText(PATHS.user);
  }

  writeUserProfile(text: string): void {
    writeTextAtomic(PATHS.user, text);
    this.notify('settings');
  }

  // ------------------------------------------------------------------ seed
  /**
   * One-time migration from the legacy dual-tier template system (builtin + seed) into `<data>/templates/bots/<id>/`.
   *
   * Migration rules:
   * 1. Read `.seed.json` deleted list (empty set if no seed file).
   * 2. Move `templates/builtin/bots/<id>` to `templates/bots/<id>` if not deleted and target does not exist.
   *    If target already exists, keep user version and discard builtin.
   * 3. Remove `templates/builtin/` directory and `.seed.json`.
   * 4. If `templates/bots/` did not exist at all before this migration and there was no legacy system, copy the
   *    7 templates from `REPO_TEMPLATES_DIR`. If the directory already existed (even if empty), do not copy.
   */
  private migrateAndInitTemplates(): void {
    const templatesBotsDir = path.join(PATHS.templates, 'bots');
    const builtinDir = path.join(PATHS.templates, 'builtin');
    const builtinBotsDir = path.join(builtinDir, 'bots');
    const seedPath = path.join(PATHS.templates, '.seed.json');

    const hadLegacy = fs.existsSync(builtinDir) || fs.existsSync(seedPath);
    const userBotsExistedBefore = fs.existsSync(templatesBotsDir);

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
      ensureDir(templatesBotsDir);
      try {
        const entries = fs.readdirSync(builtinBotsDir, { withFileTypes: true });
        for (const entry of entries) {
          if (!entry.isDirectory()) continue;
          const id = entry.name;
          if (deleted.has(id)) continue;
          const targetDir = path.join(templatesBotsDir, id);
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
      ensureDir(templatesBotsDir);
      if (fs.existsSync(REPO_TEMPLATES_DIR)) {
        const shippedIds = templateIdsIn(REPO_TEMPLATES_DIR);
        for (const id of shippedIds) {
          const targetDir = path.join(templatesBotsDir, id);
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

  private ensureSeeded(): void {
    ensureFile(PATHS.user, DEFAULT_USER);
    ensureFile(
      PATHS.security,
      `preset: ${DEFAULT_SECURITY.preset}\n`,
    );
    if (!fs.existsSync(PATHS.plugins)) {
      fs.writeFileSync(PATHS.plugins, `${JSON.stringify(DEFAULT_PLUGINS, null, 2)}\n`, 'utf-8');
    }
    if (this.readBotIds().length > 0) return;

    // First run: a single assistant. Workspaces and further bots are opt-in.
    if (this.getTemplate('assistant')) {
      this.createBotFromTemplate('assistant', { name: '助理' });
    } else {
      this.createBot({ name: '助理' });
    }
  }
}

const DEFAULT_USER = `# 关于我

- 中文交流，代码与命令保持英文。
- 汇报先给结论，再给依据；不喜欢长篇铺垫。
`;

export const DEFAULT_PLUGINS = {
  coding: { scope: 'global' },
  shell: { scope: 'global' },
  web: { scope: 'global' },
  todo: { scope: 'global' },
  'bot-comm': { scope: 'global' },
  memory: { scope: 'global' },
  skills: { scope: 'global' },
};
