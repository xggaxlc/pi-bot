import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PATHS, botDir, botHome, botMemoryDir, botSkillsDir, ensureDir } from '../config.js';
import { ensureFile, readJson, readText, readYaml, writeJson, writeTextAtomic, writeYaml } from '../util/files.js';
import {
  compositeTemplateId,
  findBotTemplate,
  parseTemplateId,
  readBotTemplate,
  REPO_TEMPLATES_DIR,
  SEEDED_TEMPLATES_DIR,
  templateIdsIn,
  type BotTemplate,
  type TemplateSource,
} from './templates.js';
import { DEFAULT_SECURITY } from './security.js';
import type { BotConfig, BotGroup, BotShape, GlobalChange, ThinkingLevel, WorkspaceConfig } from './types.js';

/** The two files a template directory carries. */
const TEMPLATE_FILES = ['bot.yaml', 'SOUL.md'] as const;

/** `sha256:<hex>` over the file's utf-8 bytes. Template files are text, so a string round trip is exact. */
function fileFingerprint(text: string): string {
  return `sha256:${createHash('sha256').update(text, 'utf-8').digest('hex')}`;
}

/**
 * `<data>/templates/.seed.json`: which built-in templates this revision ships, which the user deleted, and what
 * the seeder wrote (per file), so an untouched copy can be told apart from an edited one (D49).
 */
interface TemplateSeed {
  revision: number;
  ids: string[];
  deleted: string[];
  /** `{ [templateId]: { 'bot.yaml': 'sha256:…', 'SOUL.md': 'sha256:…' } }` — content the seeder wrote. */
  fingerprints: Record<string, Record<string, string>>;
}

/** Bumped when the seeding rules change; 2 added `fingerprints`. Not a template content version (D49). */
const TEMPLATE_SEED_REVISION = 2;

/**
 * The user already has a template at this id. Thrown by `saveAsTemplate` instead of overwriting it: the id comes
 * from `slug(bot.name)`, so two bots with the same name collide, and losing a persona silently is worse than an
 * error (D50).
 */
export class TemplateExistsError extends Error {
  constructor(readonly templateRef: string) {
    super(`同名用户模板已存在：${templateRef}（带 overwrite=1 才覆盖）`);
    this.name = 'TemplateExistsError';
  }
}

/** No template at that composite id (deleted, tombstoned, or never shipped). Routes map it to 404 by type. */
export class TemplateNotFoundError extends Error {
  constructor(readonly templateRef: string) {
    super(`模板不存在：${templateRef}`);
    this.name = 'TemplateNotFoundError';
  }
}

const BOT_FIELDS = ['id', 'name', 'title', 'avatar', 'model', 'thinkingLevel', 'group', 'workspace', 'plugins', 'security', 'approvalMode', 'overrides', 'concurrency', 'maxDepth', 'createdAt', 'updatedAt', 'template'];

function slug(value: string): string {
  return (
    value
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9\u4e00-\u9fa5-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || `bot-${Date.now().toString(36)}`
  );
}

function uniqueId(base: string, taken: Set<string>): string {
  if (!taken.has(base)) return base;
  let n = 2;
  while (taken.has(`${base}-${n}`)) n += 1;
  return `${base}-${n}`;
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

  /**
   * Where the shipped templates live. Almost always the repo directory; tests point it at a copy so they can
   * simulate an upgrade (the repo file changing between two starts) without touching the working tree.
   */
  private readonly templateRepoDir: string;

  constructor(options: { templateRepoDir?: string } = {}) {
    this.templateRepoDir = options.templateRepoDir ?? REPO_TEMPLATES_DIR;
    // Before `ensureSeeded`: the very first bot is created *from* a template, so the seeded copy has to exist.
    this.syncBuiltinTemplates();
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
      avatar: raw.avatar ?? { shape: 'squircle' as BotShape, color: '#10b981' },
      model: raw.model,
      thinkingLevel: raw.thinkingLevel,
      group: raw.group ?? null,
      workspace: raw.workspace ?? null,
      plugins: raw.plugins,
      security: raw.security,
      approvalMode: raw.approvalMode === 'off' ? 'off' : undefined,
      overrides: raw.overrides,
      concurrency: raw.concurrency,
      maxDepth: raw.maxDepth,
      createdAt: raw.createdAt ?? fs.statSync(file).mtimeMs,
      updatedAt: raw.updatedAt ?? raw.createdAt ?? Date.now(),
      template: raw.template,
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
    const next: BotConfig = { ...bot, updatedAt: Date.now() };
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

  deleteBot(botId: string): void {
    const bot = this.getBot(botId);
    if (!bot) return;
    fs.rmSync(botDir(botId), { recursive: true, force: true });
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
    template?: string;
    id?: string;
  }): BotConfig {
    const taken = new Set(this.readBotIds());
    const id = uniqueId(input.id ?? slug(input.name), taken);
    const bot: BotConfig = {
      id,
      name: input.name,
      title: input.title ?? '',
      avatar: input.avatar ?? { shape: 'squircle', color: '#10b981' },
      model: input.model,
      thinkingLevel: input.thinkingLevel,
      group: input.group ?? null,
      workspace: input.workspace ?? null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      template: input.template,
    };
    const saved = this.saveBot(bot);
    writeTextAtomic(path.join(botDir(id), 'SOUL.md'), input.soul ?? `你是 ${input.name}。\n`);
    return saved;
  }

  /**
   * Create a bot from a template, addressed by its **composite id** (`builtin:dev` / `user:dev`).
   *
   * The id must carry its namespace (D50): resolving a bare id built-in-first is what made a user template
   * unreachable whenever a built-in of the same name existed.
   */
  createBotFromTemplate(
    templateRef: string,
    options: { name?: string; group?: string | null; workspace?: string | null } = {},
  ): BotConfig {
    const { source, id: templateId } = parseTemplateId(templateRef);
    const template = source === 'builtin' ? findBotTemplate(templateId) : this.findUserTemplate(templateId);
    if (!template) throw new TemplateNotFoundError(templateRef);
    const taken = new Set(this.readBotIds());
    const id = uniqueId(slug(options.name ?? template.id), taken);
    const bot: BotConfig = {
      id,
      name: options.name ?? template.name,
      title: template.title,
      avatar: template.avatar,
      thinkingLevel: template.thinkingLevel,
      group: options.group ?? null,
      workspace: options.workspace ?? null,
      plugins: template.plugins,
      security: template.security,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      // Composite on purpose: the bot records *which* namespace it came from (`user:dev` ≠ `builtin:dev`).
      template: compositeTemplateId(source, templateId),
    };
    const saved = this.saveBot(bot);
    // `template.soul` is already the copy on disk (seeded for built-ins, saved for user templates).
    writeTextAtomic(path.join(botDir(id), 'SOUL.md'), template.soul);
    this.saveUserTemplateCopy(source, template);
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
      template: source.template,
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
   * Save a bot as a user template. Refuses to overwrite a template that already exists unless the caller says
   * `overwrite: true`: the id is derived from the bot's name, so a second bot with the same name would otherwise
   * replace the first persona without a word (D50).
   */
  saveAsTemplate(botId: string, options: { id?: string; overwrite?: boolean } = {}): string {
    const bot = this.requireBot(botId);
    // `id` is a slug-space handle: an explicit id goes through the same normaliser, otherwise a caller could write
    // `a:b` into the directory name — a template no composite id can ever address (D51).
    const id = slug(options.id ?? bot.name);
    const dir = path.join(PATHS.templates, 'bots', id);
    if (!options.overwrite && fs.existsSync(path.join(dir, 'bot.yaml'))) {
      throw new TemplateExistsError(compositeTemplateId('user', id));
    }
    ensureDir(dir);
    writeYaml(path.join(dir, 'bot.yaml'), {
      name: bot.name,
      title: bot.title,
      avatar: bot.avatar,
      thinkingLevel: bot.thinkingLevel,
      plugins: bot.plugins,
      security: bot.security,
    });
    writeTextAtomic(path.join(dir, 'SOUL.md'), this.readSoul(botId));
    // The template list rides in `/api/bootstrap`, so this is a settings-family change (D45).
    this.notify('settings');
    return compositeTemplateId('user', id);
  }

  findUserTemplate(templateId: string) {
    const dir = path.join(PATHS.templates, 'bots', templateId);
    const yamlFile = path.join(dir, 'bot.yaml');
    if (!fs.existsSync(yamlFile)) return undefined;
    const raw = readYaml<Record<string, unknown>>(yamlFile, {});
    return {
      id: templateId,
      name: String(raw.name ?? templateId),
      title: String(raw.title ?? ''),
      description: String(raw.description ?? '用户模板'),
      avatar: (raw.avatar as BotConfig['avatar']) ?? { shape: 'squircle' as BotShape, color: '#10b981' },
      thinkingLevel: raw.thinkingLevel as ThinkingLevel | undefined,
      plugins: raw.plugins as BotConfig['plugins'],
      security: raw.security as BotConfig['security'],
      soul: readText(path.join(dir, 'SOUL.md')),
    };
  }

  private saveUserTemplateCopy(source: TemplateSource, template: {
    id: string;
    name: string;
    title: string;
    description: string;
    avatar: BotConfig['avatar'];
    thinkingLevel?: ThinkingLevel;
    plugins?: BotConfig['plugins'];
    security?: BotConfig['security'];
    soul?: string;
  }): void {
    // Built-in templates are shipped with the code; a copy on disk is only needed for user templates.
    if (source === 'builtin') return;
    const dir = path.join(PATHS.templates, 'bots', template.id);
    if (fs.existsSync(path.join(dir, 'bot.yaml'))) return;
    ensureDir(dir);
    writeYaml(path.join(dir, 'bot.yaml'), {
      name: template.name,
      title: template.title,
      description: template.description,
      avatar: template.avatar,
      thinkingLevel: template.thinkingLevel,
      plugins: template.plugins,
      security: template.security,
    });
    if (template.soul) writeTextAtomic(path.join(dir, 'SOUL.md'), template.soul);
  }

  /**
   * Both namespaces, each entry addressed by its composite id (`builtin:dev` / `user:dev`, D50).
   *
   * `source` is the same fact as the id prefix; it is returned because the settings UI filters by it and because
   * the prefix is easy to regex wrong (a leading `builtin` in a name, say).
   */
  listTemplates(): Array<BotTemplate & { source: TemplateSource; stale?: boolean; customized?: boolean }> {
    const builtin = this.builtinTemplateIds()
      .map((id) => this.findBotTemplate(id))
      .filter((template) => template !== undefined)
      .map((template) => ({
        ...template!,
        id: compositeTemplateId('builtin', template!.id),
        source: 'builtin' as const,
        // Only built-ins carry these: a user template is by definition the user's content (D49).
        ...this.builtinStatus(template!.id),
      }));
    let user: ReturnType<DomainStore['findUserTemplate']>[] = [];
    try {
      const dirs = fs
        .readdirSync(path.join(PATHS.templates, 'bots'), { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort();
      user = dirs.map((id) => this.findUserTemplate(id));
    } catch {
      user = [];
    }
    return [
      ...builtin,
      ...user
        .filter((template) => template !== undefined)
        .map((template) => ({ ...template!, id: compositeTemplateId('user', template!.id), source: 'user' as const })),
    ];
  }

  /** Delete a template in either namespace: built-in becomes a tombstone (D49), user is a directory removal. */
  deleteTemplate(templateRef: string): void {
    const { source, id } = parseTemplateId(templateRef);
    if (source === 'builtin') {
      if (!this.deleteBuiltinTemplate(id)) throw new TemplateNotFoundError(templateRef);
    } else {
      const dir = path.join(PATHS.templates, 'bots', id);
      if (!fs.existsSync(dir)) throw new TemplateNotFoundError(templateRef);
      fs.rmSync(dir, { recursive: true, force: true });
    }
    this.notify('settings');
  }

  /**
   * Rename a template's **display name** only. The directory id does not move: it is the handle the API takes, and
   * renaming a file on disk would break every `builtin:`/`user:` id a window already holds.
   */
  renameTemplate(templateRef: string, name: string): string {
    const trimmed = name.trim();
    if (!trimmed) throw new Error('模板名不能为空');
    const { source, id } = parseTemplateId(templateRef);
    const dir = source === 'builtin' ? path.join(SEEDED_TEMPLATES_DIR, id) : path.join(PATHS.templates, 'bots', id);
    const file = path.join(dir, 'bot.yaml');
    if (!fs.existsSync(file)) throw new TemplateNotFoundError(templateRef);
    const raw = readYaml<Record<string, unknown>>(file, {});
    writeYaml(file, { ...raw, name: trimmed });
    this.notify('settings');
    return trimmed;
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

  renameGroup(groupId: string, name: string): BotGroup {
    const trimmed = name.trim();
    if (!trimmed) throw new Error('组名不能为空');
    if (trimmed.length > 40) throw new Error('组名最多 40 个字');
    const groups = this.listGroups();
    const current = groups.find((group) => group.id === groupId);
    if (!current) throw new Error('组不存在');
    const next = { ...current, name: trimmed, updatedAt: Date.now() };
    this.writeGroups(groups.map((group) => (group.id === groupId ? next : group)));
    return next;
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
      groups.map((group) => ({
        id: group.id,
        name: group.name,
        createdAt: group.createdAt,
        updatedAt: group.updatedAt,
      })),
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

  /** A bot's working directory: its workspace when mounted, otherwise its own home directory. */
  resolveCwd(bot: BotConfig): string {
    const workspace = bot.workspace ? this.getWorkspace(bot.workspace) : this.listWorkspaces()[0];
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
  // -------------------------------------------------------------- templates
  /**
   * Copy the shipped templates into `<data>/templates/builtin/bots/<id>/` — **missing files only** (D49).
   *
   * The repo directory is the source of truth, the data dir is the working copy: a user may edit a built-in
   * template (persona, avatar) and must keep that edit across restarts and upgrades, so an existing file is never
   * rewritten. Ids in the seed's `deleted` list are skipped: deleting a built-in template is a tombstone, not a
   * one-off cleanup — otherwise every restart would bring it back.
   */
  syncBuiltinTemplates(): void {
    const seed = this.readTemplateSeed();
    const deleted = new Set(seed.deleted);
    const ids = templateIdsIn(this.templateRepoDir);
    const fingerprints: Record<string, Record<string, string>> = { ...seed.fingerprints };
    ensureDir(SEEDED_TEMPLATES_DIR);
    for (const id of ids) {
      if (deleted.has(id)) continue;
      const record: Record<string, string> = { ...(fingerprints[id] ?? {}) };
      for (const file of TEMPLATE_FILES) {
        const repoText = this.repoText(id, file);
        if (repoText === undefined) continue;
        const target = path.join(SEEDED_TEMPLATES_DIR, id, file);
        // Never overwrite: the copy on disk may be the user's edited version.
        if (!fs.existsSync(target)) writeTextAtomic(target, repoText);
        // Record a fingerprint **only the first time** we see this file. On a later start the copy may be an
        // older (or user-edited) version, and overwriting the record would make an edited copy look untouched.
        if (record[file] === undefined) record[file] = fileFingerprint(repoText);
      }
      if (Object.keys(record).length > 0) fingerprints[id] = record;
    }
    // Record what this revision ships. `ids` is the shipped set (tombstones included: they are still shipped,
    // the user just does not want them); `deleted` is the user's intent. Writing only on change keeps the file's
    // mtime stable, which makes "seed twice" observably a no-op.
    this.writeTemplateSeed({ revision: TEMPLATE_SEED_REVISION, ids, deleted: [...deleted].sort(), fingerprints });
  }

  /**
   * Is an untouched copy out of date with the repo (`stale`), or did the user edit it (`customized`)?
   *
   * Compared **at read time**, because the seed never overwrites a copy: after an upgrade the copy still holds the
   * old content, and only comparing it against the repo can tell. Both flags are absent when the copy matches the
   * repo, and `stale` is never set on an edited copy — we do not nag someone to overwrite their own persona.
   */
  private builtinStatus(id: string): { stale?: boolean; customized?: boolean } {
    const recorded = this.readTemplateSeed().fingerprints[id];
    // Seeded before fingerprints existed and not backfilled yet: nothing to compare against, claim nothing.
    if (!recorded) return {};
    let untouched = true;
    let repoMoved = false;
    for (const file of TEMPLATE_FILES) {
      const copy = this.copyText(id, file);
      const expected = recorded[file];
      if (expected === undefined || copy === undefined || fileFingerprint(copy) !== expected) {
        untouched = false;
        continue;
      }
      const repo = this.repoText(id, file);
      if (repo !== undefined && repo !== copy) repoMoved = true;
    }
    if (!untouched) return { customized: true };
    return repoMoved ? { stale: true } : {};
  }

  /** A file in the repo template directory, or `undefined` when this revision does not ship it. */
  private repoText(id: string, file: string): string | undefined {
    const target = path.join(this.templateRepoDir, id, file);
    return fs.existsSync(target) ? readText(target) : undefined;
  }

  /** A file in the seeded copy, or `undefined` when it is not there. */
  private copyText(id: string, file: string): string | undefined {
    const target = path.join(SEEDED_TEMPLATES_DIR, id, file);
    return fs.existsSync(target) ? readText(target) : undefined;
  }

  /** Built-ins the user deleted (tombstoned) that the repo still ships: the "restore factory" list. */
  deletedBuiltinTemplates(): Array<{ id: string; name: string }> {
    return this.readTemplateSeed()
      .deleted.filter((id) => fs.existsSync(path.join(this.templateRepoDir, id, 'bot.yaml')))
      .map((id) => ({
        id: compositeTemplateId('builtin', id),
        name: readBotTemplate(this.templateRepoDir, id)?.name ?? id,
      }))
      .sort((left, right) => left.id.localeCompare(right.id));
  }

  /** Ids of the built-in templates present in the data dir (a tombstone's directory is gone). */
  builtinTemplateIds(): string[] {
    return templateIdsIn(SEEDED_TEMPLATES_DIR);
  }

  /** One built-in template from the data dir, or `undefined` when it was deleted or removed from the repo. */
  findBotTemplate(templateId: string): ReturnType<typeof readBotTemplate> {
    return readBotTemplate(SEEDED_TEMPLATES_DIR, templateId);
  }

  /**
   * Delete a built-in template for this data dir and remember it (`deleted` in `.seed.json`), so a restart does
   * not bring it back. Returns whether there was anything to delete.
   */
  deleteBuiltinTemplate(templateId: string): boolean {
    const seed = this.readTemplateSeed();
    const deleted = new Set(seed.deleted);
    deleted.add(templateId);
    const dir = path.join(SEEDED_TEMPLATES_DIR, templateId);
    const existed = fs.existsSync(dir);
    fs.rmSync(dir, { recursive: true, force: true });
    this.writeTemplateSeed({ ...seed, deleted: [...deleted].sort() });
    return existed;
  }

  /**
   * Restore a built-in template to what the repo ships today: drop the tombstone, **overwrite** the copy (this is
   * the one place that overwrites on purpose) and move the fingerprint to the content we just wrote, so the copy
   * is neither `stale` nor `customized` afterwards.
   */
  restoreBuiltinTemplate(templateId: string): boolean {
    if (!fs.existsSync(path.join(this.templateRepoDir, templateId, 'bot.yaml'))) return false;
    const seed = this.readTemplateSeed();
    const record: Record<string, string> = {};
    for (const file of TEMPLATE_FILES) {
      const text = this.repoText(templateId, file);
      if (text === undefined) continue;
      writeTextAtomic(path.join(SEEDED_TEMPLATES_DIR, templateId, file), text);
      record[file] = fileFingerprint(text);
    }
    this.writeTemplateSeed({
      ...seed,
      deleted: seed.deleted.filter((id) => id !== templateId),
      fingerprints: { ...seed.fingerprints, [templateId]: record },
    });
    // The template list rides in `/api/bootstrap`, so this is a settings-family change (D45).
    this.notify('settings');
    return true;
  }

  private readTemplateSeed(): TemplateSeed {
    const raw = readJson<Partial<TemplateSeed>>(PATHS.templateSeed, {});
    return {
      revision: Number(raw.revision ?? TEMPLATE_SEED_REVISION),
      ids: Array.isArray(raw.ids) ? raw.ids.filter((id): id is string => typeof id === 'string') : [],
      deleted: Array.isArray(raw.deleted) ? raw.deleted.filter((id): id is string => typeof id === 'string') : [],
      // A seed written before revision 2 has no fingerprints: the next `syncBuiltinTemplates` backfills them.
      fingerprints:
        raw.fingerprints && typeof raw.fingerprints === 'object'
          ? (raw.fingerprints as Record<string, Record<string, string>>)
          : {},
    };
  }

  private writeTemplateSeed(seed: TemplateSeed): void {
    const next = {
      revision: seed.revision,
      ids: seed.ids,
      deleted: seed.deleted,
      fingerprints: seed.fingerprints,
    };
    const current = readJson<TemplateSeed | undefined>(PATHS.templateSeed, undefined);
    if (current && JSON.stringify(current) === JSON.stringify(next)) return;
    writeJson(PATHS.templateSeed, next);
  }

  private ensureSeeded(): void {
    ensureFile(PATHS.user, DEFAULT_USER);
    ensureFile(
      PATHS.security,
      `preset: ${DEFAULT_SECURITY.preset}\nrules:\n  fs.read.outside: ask\n  fs.write.outside: deny\n  shell.dangerous: ask\ndangerousPatterns:\n${DEFAULT_SECURITY.dangerousPatterns.map((pattern) => `  - "${pattern}"`).join('\n')}\naskTimeoutSec: ${DEFAULT_SECURITY.askTimeoutSec}\n`,
    );
    if (!fs.existsSync(PATHS.plugins)) {
      fs.writeFileSync(PATHS.plugins, `${JSON.stringify(DEFAULT_PLUGINS, null, 2)}\n`, 'utf-8');
    }
    if (this.readBotIds().length > 0) return;

    // First run: a single assistant. Workspaces and further bots are opt-in.
    this.createBotFromTemplate('builtin:assistant', { name: '助理' });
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
