import fs from 'node:fs';
import path from 'node:path';
import { PATHS, botDir, botHome, botMemoryDir, botSkillsDir, ensureDir } from '../config.js';
import { ensureFile, readText, readYaml, writeTextAtomic, writeYaml } from '../util/files.js';
import {
  REPO_TEMPLATES_DIR,
  TemplateExistsError,
  TemplateNotFoundError,
  createBotTemplate,
  deleteBotTemplate,
  getBotTemplate,
  listBotTemplates,
  migrateAndInitTemplates,
  readBotTemplate,
  repoTemplateIds,
  saveBotAsTemplate,
  saveBotTemplate,
  templateIdsIn,
  validateTemplateId,
  type BotTemplate,
  type BotTemplateInput,
  type BotTemplateSummary,
} from './templates.js';
import {
  WorkspaceRefInvalidError,
  buildWorkspaceConfig,
  canonicalPath,
  getStoredWorkspace,
  listStoredWorkspaces,
  matchWorkspaceByPath,
  resetWorkspaceRefWarnings,
  resolveBotCwd,
  resolveBotWorkspace,
  resolveWorkspaceRef,
  saveStoredWorkspace,
  slug,
  uniqueId,
  type WorkspaceLookup,
} from './workspaces.js';
import { DEFAULT_SECURITY } from './security.js';
import { deleteBotSecrets } from './secrets.js';
import { moveBotToTrash } from './trash.js';
import type { BotConfig, BotGroup, BotShape, GlobalChange, PluginOverride, ThinkingLevel, WorkspaceConfig } from './types.js';

export {
  REPO_TEMPLATES_DIR,
  TemplateExistsError,
  TemplateNotFoundError,
  WorkspaceRefInvalidError,
  canonicalPath,
  matchWorkspaceByPath,
  readBotTemplate,
  repoTemplateIds,
  resetWorkspaceRefWarnings,
  resolveBotWorkspace,
  templateIdsIn,
  uniqueId,
  validateTemplateId,
  type BotTemplate,
  type BotTemplateInput,
  type BotTemplateSummary,
  type WorkspaceLookup,
};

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

const BOT_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

export function assertBotIdAvailable(id: string, taken: Set<string>): void {
  if (!BOT_ID_RE.test(id)) {
    throw new BotIdInvalidError(id);
  }
  if (taken.has(id) || fs.existsSync(botDir(id))) {
    throw new BotIdExistsError(id);
  }
}

const BOT_FIELDS = ['id', 'name', 'title', 'avatar', 'model', 'fallbackModel', 'thinkingLevel', 'group', 'workspace', 'plugins', 'security', 'approvalMode', 'overrides', 'defaultEnv', 'maxDepth', 'pinned', 'createdAt', 'updatedAt'];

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
    migrateAndInitTemplates();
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

  private allocateBotId(explicitId: string | undefined, baseSlug: string): string {
    const taken = new Set(this.readBotIds());
    if (explicitId !== undefined) {
      assertBotIdAvailable(explicitId, taken);
      return explicitId;
    }
    return uniqueId(baseSlug, taken);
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
    deleteBotSecrets(botId);
    this.notify('bots');
  }

  createBot(input: {
    name: string;
    title?: string;
    avatar?: BotConfig['avatar'];
    soul?: string;
    model?: BotConfig['model'];
    fallbackModel?: string;
    thinkingLevel?: ThinkingLevel;
    group?: string | null;
    workspace?: string | null;
    plugins?: PluginOverride;
    defaultEnv?: string;
    maxDepth?: number;
    id?: string;
  }): BotConfig {
    const id = this.allocateBotId(input.id, slug(input.name, 'bot'));
    const bot: BotConfig = {
      id,
      name: input.name,
      title: input.title ?? '',
      avatar: input.avatar ?? { icon: 'bot', color: '#10b981', shape: 'squircle' },
      model: input.model,
      fallbackModel: input.fallbackModel,
      thinkingLevel: input.thinkingLevel,
      group: input.group ?? null,
      workspace: input.workspace ?? null,
      plugins: input.plugins,
      defaultEnv: input.defaultEnv,
      maxDepth: input.maxDepth,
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
      title?: string;
      group?: string | null;
      workspace?: string | null;
      avatar?: BotConfig['avatar'];
      soul?: string;
      model?: BotConfig['model'];
      fallbackModel?: string;
      thinkingLevel?: ThinkingLevel;
      plugins?: PluginOverride;
      defaultEnv?: string;
      maxDepth?: number;
      id?: string;
      /** Bot 工具调用时传 false，避免从自定义模板继承高危安全规则。 */
      inheritSecurity?: boolean;
    } = {},
  ): BotConfig {
    validateTemplateId(templateId);
    const template = this.getTemplate(templateId);
    if (!template) throw new TemplateNotFoundError(templateId);
    const prefix = slug(template.id, 'bot');
    const base = options.name ? slug(options.name, prefix) : prefix;
    const id = this.allocateBotId(options.id, base);
    const bot: BotConfig = {
      id,
      name: options.name ?? template.name,
      title: options.title ?? template.title,
      avatar: options.avatar ?? template.avatar,
      model: options.model,
      fallbackModel: options.fallbackModel,
      thinkingLevel: options.thinkingLevel ?? template.thinkingLevel,
      group: options.group ?? null,
      workspace: options.workspace ?? null,
      plugins: options.plugins ?? template.plugins,
      security: options.inheritSecurity === false ? undefined : template.security,
      defaultEnv: options.defaultEnv,
      maxDepth: options.maxDepth,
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
    options: { name: string; copyMemory?: boolean; copySkills?: boolean; inheritSecurity?: boolean },
  ): BotConfig {
    const source = this.requireBot(sourceId);
    const taken = new Set(this.readBotIds());
    const id = uniqueId(slug(options.name), taken);
    const stripPrivilege = options.inheritSecurity === false;
    const baseSource: BotConfig = stripPrivilege
      ? {
          ...source,
          security: undefined,
          approvalMode: undefined,
          overrides: undefined,
          pinned: undefined,
          hidden: undefined,
        }
      : source;
    const bot: BotConfig = {
      ...baseSource,
      id,
      name: options.name,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const saved = this.saveBot(bot);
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
    return saved;
  }

  // -------------------------------------------------------------- templates
  /** Save a bot as a template. Refuses to overwrite an existing one unless `overwrite: true`. */
  saveAsTemplate(botId: string, options: { id?: string; description?: string; overwrite?: boolean } = {}): string {
    const bot = this.requireBot(botId);
    const id = saveBotAsTemplate(bot, this.readSoul(botId), options);
    // The template list rides in `/api/bootstrap`, so this is a settings-family change (D45).
    this.notify('settings');
    return id;
  }

  getTemplate(templateId: string): BotTemplate | undefined {
    return getBotTemplate(templateId);
  }

  /** Create a new template in `<data>/templates/bots/<id>/` with an auto-generated unique ID. */
  createTemplate(data: BotTemplateInput): BotTemplate {
    const created = createBotTemplate(data);
    this.notify('settings');
    return created;
  }

  /** Update an existing template in `<data>/templates/bots/<id>/`. */
  saveTemplate(templateId: string, data: BotTemplateInput): BotTemplate {
    const updated = saveBotTemplate(templateId, data);
    this.notify('settings');
    return updated;
  }

  /** List all templates in `<data>/templates/bots/`. */
  listTemplates(): BotTemplateSummary[] {
    return listBotTemplates();
  }

  /** Delete a template directory. */
  deleteTemplate(templateId: string): void {
    deleteBotTemplate(templateId);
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
    return listStoredWorkspaces();
  }

  getWorkspace(id: string): WorkspaceConfig | undefined {
    return getStoredWorkspace(id);
  }

  saveWorkspace(workspace: WorkspaceConfig): WorkspaceConfig {
    saveStoredWorkspace(workspace);
    // Workspaces ride in `/api/bootstrap`, so they are a "settings" change for other windows (D45).
    this.notify('settings');
    return workspace;
  }

  createWorkspace(input: { name: string; path: string; description?: string }): WorkspaceConfig {
    const workspace = buildWorkspaceConfig(input, this.listWorkspaces());
    return this.saveWorkspace(workspace);
  }

  /**
   * Validate a `workspace` value that came from a request and return the canonical value to persist: the workspace
   * **id**, or `null` for "no workspace".
   */
  resolveWorkspaceRef(value: string | null | undefined, options: { current?: string | null } = {}): string | null {
    return resolveWorkspaceRef(this, value, options);
  }

  /** A bot's working directory: the workspace it mounted, otherwise **its own** home directory. */
  resolveCwd(bot: BotConfig): string {
    return resolveBotCwd(this, bot);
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
