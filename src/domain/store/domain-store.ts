import fs from 'node:fs';
import path from 'node:path';
import { PATHS, botDir, botHome, botMemoryDir, botSkillsDir, ensureDir } from '../../config.js';
import { ensureFile, readText, readYaml, writeTextAtomic, writeYaml } from '../../util/files.js';
import { FileStampCache } from '../file-cache.js';
import {
  TemplateNotFoundError,
  createBotTemplate,
  deleteBotTemplate,
  getBotTemplate,
  listBotTemplates,
  migrateAndInitTemplates,
  saveBotAsTemplate,
  saveBotTemplate,
  validateTemplateId,
  type BotTemplate,
  type BotTemplateInput,
  type BotTemplateSummary,
} from '../templates.js';
import { slug, uniqueId } from '../ids.js';
import { migrateLegacyApprovalMode } from '../migrate-approval-mode.js';
import { invalidateBotOverridesCache } from '../settings.js';
import { DEFAULT_SECURITY } from '../security.js';
import { deleteBotSecrets } from '../secrets.js';
import { createLogger } from '../../log.js';
import { moveBotToTrash, readTrashedBotIdsWithStamp, type TrashBotIdSnapshot } from '../trash.js';
import { normalizeBotConfig, prepareSaveBotConfig, serializeBotConfig } from '../bot-schema.js';
import type {
  BotConfig,
  BotGroup,
  GlobalChange,
  PluginOverride,
  ReorderBotsRequest,
  ReorderGroupsRequest,
  ThinkingLevel,
} from '../types.js';
import {
  assertBotIdAvailable,
  assertBotNotLocked,
  assertUniqueNonEmptyIds,
  BotDeletionConflictError,
  BotIdExistsError,
  BotIdInvalidError,
  compareOrderNumbers,
  isValidBotId,
  ReorderBotNotFoundError,
  ReorderGroupNotFoundError,
  ReorderInvalidError,
} from './errors.js';

/**
 * Single source of truth for the domain model, stored as readable files:
 *
 *   <data>/bots/<id>/{bot.yaml, SOUL.md, memory/MEMORY.md, skills/, home/}
 *
 * A bot's working directory is always its own `home/` (D-own-dir): the `workspaces/` registry is gone, and an old
 * `workspace:` key left in `bot.yaml` is not read by anything.
 *
 * `<data>` is `~/.pi-bot` unless `PI_BOT_DATA` overrides it (see config.ts).
 *
 * Reads are cached per instance by each file's own stamp (`file-cache.ts`), and every write below invalidates the
 * entry it just replaced. The contract is unchanged and load-bearing: a hand edit of `bot.yaml` is picked up by the
 * very next read, without a restart.
 */
export class DomainStore {
  /**
   * Called after every write another window should see (D45). Injected by `Platform`, and the notification
   * lives **inside** the store on purpose: the HTTP routes are not the only writers — `Approvals.rememberAllow`
   * calls `saveBot` straight from the runtime, and `deleteGroup` rewrites every member bot.
   */
  private onChange?: (what: GlobalChange) => void;
  private readonly deletingBots = new Set<string>();
  /** Parsed `bot.yaml` per bot, keyed by the file's stamp. Cloned before normalizing, so callers never share one. */
  private readonly botYaml = new FileStampCache<Partial<BotConfig>>((file) =>
    readYaml<Partial<BotConfig>>(file, {}),
  );
  /** The `bots/` listing, keyed by the directory's stamp: adding or removing a directory changes it. */
  private readonly botIds = new FileStampCache<string[]>(() => readBotIdEntries());
  /** Cached bot IDs reserved in `trash/` (strict: non-ENOENT errors propagate instead of looking empty). */
  private trashedIds?: TrashBotIdSnapshot;

  constructor() {
    // Before `ensureSeeded`: the very first bot is created *from* a template, so the seeded copy has to exist.
    migrateAndInitTemplates();
    migrateLegacyApprovalMode();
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
    const live = new Set(this.readBotIds());
    if (explicitId !== undefined) {
      if (!isValidBotId(explicitId)) throw new BotIdInvalidError(explicitId);
      if (live.has(explicitId) || fs.existsSync(botDir(explicitId))) throw new BotIdExistsError(explicitId);
      assertBotIdAvailable(explicitId, live, this.readTrashedBotIds());
      return explicitId;
    }
    const taken = new Set([...live, ...this.readTrashedBotIds()]);
    return uniqueId(baseSlug, taken);
  }

  readTrashedBotIds(): ReadonlySet<string> {
    try {
      const next = readTrashedBotIdsWithStamp(undefined, this.trashedIds);
      this.trashedIds = next.stamp === undefined ? undefined : next;
      return new Set(next.ids);
    } catch (error) {
      this.trashedIds = undefined;
      throw error;
    }
  }

  // ------------------------------------------------------------------ bots
  listBots(): BotConfig[] {
    return this.readBotIds()
      .map((id) => this.getBot(id))
      .filter((bot): bot is BotConfig => bot !== undefined)
      .sort(
        (a, b) =>
          compareOrderNumbers(a.sortOrder, b.sortOrder) ||
          a.createdAt - b.createdAt ||
          a.id.localeCompare(b.id),
      );
  }

  readBotIds(): string[] {
    // A copy: callers sort / splice this, the cache must keep its own array.
    return [...(this.botIds.get(PATHS.bots) ?? [])];
  }

  /**
   * One bot's config, cached until its `bot.yaml` changes.
   *
   * The parsed YAML is what is cached; `normalizeBotConfig` still runs per call on a private copy of it, so every
   * caller gets the same freshly-built object it always did (no shared `avatar` / `plugins` / `overrides` sub-objects
   * to mutate). `createdAt`/`updatedAt` fall back to `Date.now()` exactly as before.
   */
  getBot(botId: string): BotConfig | undefined {
    const file = path.join(botDir(botId), 'bot.yaml');
    const raw = this.botYaml.get(file);
    if (!raw) return undefined;
    return normalizeBotConfig(botId, file, structuredClone(raw));
  }

  /** How many times `bot.yaml` was actually read and parsed. Benchmarks and tests print it as proof of a hit. */
  botYamlParseCount(): number {
    return this.botYaml.parseCount();
  }

  /** How many times the `bots/` directory was actually listed. */
  botIdScanCount(): number {
    return this.botIds.parseCount();
  }

  requireBot(botId: string): BotConfig {
    const bot = this.getBot(botId);
    if (!bot) throw new Error(`未知 Bot: ${botId}`);
    return bot;
  }

  private writeBotConfig(bot: BotConfig, now: number): BotConfig {
    if (bot.locked && this.deletingBots.has(bot.id)) {
      throw new BotDeletionConflictError('智能体正在删除，无法设为锁定');
    }
    ensureDir(botDir(bot.id));
    ensureDir(botMemoryDir(bot.id));
    ensureDir(botSkillsDir(bot.id));
    ensureDir(botHome(bot.id));
    ensureFile(path.join(botMemoryDir(bot.id), 'MEMORY.md'), '');
    const next = prepareSaveBotConfig(bot, now);
    const file = path.join(botDir(bot.id), 'bot.yaml');
    writeYaml(file, serializeBotConfig(next, now));
    // Explicit, not just "the stamp changed": two saves inside the same millisecond must be visible to the next read.
    this.botYaml.invalidate(file);
    invalidateBotOverridesCache(bot.id);
    this.botIds.invalidate(PATHS.bots);
    return next;
  }

  saveBot(bot: BotConfig): BotConfig {
    const next = this.writeBotConfig(bot, Date.now());
    // Every bot write lands here — create, clone, template, rename, model change, security rules — so one hook
    // covers them all (D45).
    this.notify('bots');
    return next;
  }

  /**
   * 批量持久化侧栏 Bot 顺序（可选同时跨分组或移出分组）。
   * 置顶区（`pinned`）与非置顶区（`group` / `ungrouped`）严格隔离；仅写实际变更的文件并触发一次 `bots` 通知。
   */
  reorderBots(input: ReorderBotsRequest): BotConfig[] {
    const botIds = assertUniqueNonEmptyIds(input.botIds, 'botIds');
    if (input.section !== 'pinned' && input.section !== 'group' && input.section !== 'ungrouped') {
      throw new ReorderInvalidError(`不支持的排序区域: ${String((input as { section?: unknown }).section)}`);
    }

    let targetGroupId: string | null = null;
    if (input.section === 'group') {
      const gid = typeof input.groupId === 'string' ? input.groupId.trim() : '';
      if (!gid) throw new ReorderInvalidError('分组排序必须提供有效的 groupId');
      if (!this.getGroup(gid)) throw new ReorderGroupNotFoundError(gid);
      targetGroupId = gid;
    } else if (input.groupId !== undefined && input.groupId !== null && input.groupId !== '') {
      throw new ReorderInvalidError(
        input.section === 'pinned' ? '置顶区排序不能指定分组' : '全部智能体排序不能指定分组',
      );
    }

    const allBots = this.listBots();
    const byId = new Map(allBots.map((bot) => [bot.id, bot]));
    for (const id of botIds) {
      if (!byId.has(id)) throw new ReorderBotNotFoundError(id);
    }

    const isPinnedSection = input.section === 'pinned';
    for (const id of botIds) {
      const isPinnedBot = byId.get(id)?.pinned === true;
      if (isPinnedSection && !isPinnedBot) {
        throw new ReorderInvalidError('置顶区排序只能包含已置顶的智能体');
      }
      if (!isPinnedSection && isPinnedBot) {
        throw new ReorderInvalidError(
          input.section === 'group' ? '置顶智能体只能保留在置顶区，不能移入分组' : '置顶智能体只能保留在置顶区，不能移入全部智能体',
        );
      }
    }

    const orderField = isPinnedSection ? 'pinnedOrder' : 'sortOrder';
    const idSet = new Set(botIds);
    const now = Date.now();
    let changed = false;

    botIds.forEach((id, index) => {
      const bot = byId.get(id)!;
      const groupChanged = !isPinnedSection && (bot.group ?? null) !== targetGroupId;
      if (groupChanged || bot[orderField] !== index) {
        this.writeBotConfig(
          {
            ...bot,
            ...(isPinnedSection ? {} : { group: targetGroupId }),
            [orderField]: index,
          },
          now,
        );
        changed = true;
      }
    });

    // 若同区段内存在未出现在本次列表里的成员（如隐藏 Bot 或并发新建）且带既有序号，顺延到末尾避免撞号
    const allGroups = this.listGroups();
    const groupsById = new Map(allGroups.map((g) => [g.id, g]));
    const firstGroupByName = new Map<string, BotGroup>();
    for (const g of allGroups) {
      if (!firstGroupByName.has(g.name)) firstGroupByName.set(g.name, g);
    }
    const sameBucket = (bot: BotConfig): boolean => {
      if (isPinnedSection) return bot.pinned === true;
      if (bot.pinned === true) return false;
      if (targetGroupId === null) return !bot.group;
      if (!bot.group) return false;
      const byId = groupsById.get(bot.group);
      if (byId) return byId.id === targetGroupId;
      return firstGroupByName.get(bot.group)?.id === targetGroupId;
    };

    const remaining = allBots
      .filter((bot) => sameBucket(bot) && !idSet.has(bot.id) && bot[orderField] !== undefined)
      .sort(
        (a, b) =>
          compareOrderNumbers(a[orderField], b[orderField]) ||
          compareOrderNumbers(a.sortOrder, b.sortOrder) ||
          a.createdAt - b.createdAt ||
          a.id.localeCompare(b.id),
      );
    remaining.forEach((bot, offset) => {
      const targetOrder = botIds.length + offset;
      if (bot[orderField] !== targetOrder) {
        this.writeBotConfig({ ...bot, [orderField]: targetOrder }, now);
        changed = true;
      }
    });

    if (changed) this.notify('bots');
    return this.listBots();
  }

  readSoul(botId: string): string {
    return readText(path.join(botDir(botId), 'SOUL.md'));
  }

  writeSoul(botId: string, soul: string): void {
    writeTextAtomic(path.join(botDir(botId), 'SOUL.md'), soul);
  }

  /** Both deletion callers must check before settling work or purging conversations. */
  async withBotDeletion<T>(bot: BotConfig, remove: () => Promise<T>): Promise<T> {
    assertBotNotLocked(bot);
    if (this.deletingBots.has(bot.id)) throw new BotDeletionConflictError('智能体正在删除');
    this.deletingBots.add(bot.id);
    try {
      return await remove();
    } finally {
      this.deletingBots.delete(bot.id);
    }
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
    assertBotNotLocked(bot);
    moveBotToTrash(botId);
    this.invalidateBotCache(botId);
    this.invalidateBotsListing();
    this.invalidateTrashListing();
    deleteBotSecrets(botId);
    this.notify('bots');
  }

  /** Drop cached `bot.yaml` views (both DomainStore and settings overrides) after external rewrites. */
  invalidateBotCache(botId: string): void {
    this.botYaml.invalidate(path.join(botDir(botId), 'bot.yaml'));
    invalidateBotOverridesCache(botId);
  }

  /** Drop the cached `bots/` directory listing after external moves (e.g. restore from trash). */
  invalidateBotsListing(): void {
    this.botIds.invalidate(PATHS.bots);
  }

  /** Drop the cached `trash/` bot ID set after moves into or out of trash. */
  invalidateTrashListing(): void {
    this.trashedIds = undefined;
  }

  createBot(input: {
    name: string;
    title?: string;
    avatar?: BotConfig['avatar'];
    soul?: string;
    model?: BotConfig['model'];
    fallbackModel?: string;
    thinkingLevel?: ThinkingLevel;
    acpAgentId?: string;
    acpModel?: string;
    acpModelPin?: BotConfig['acpModelPin'];
    acpThinkingLevel?: string;
    group?: string | null;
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
      acpAgentId: input.acpAgentId,
      acpModel: input.acpModel,
      acpModelPin: input.acpModelPin,
      acpThinkingLevel: input.acpThinkingLevel,
      group: input.group ?? null,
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
   * A template is a **one-off copy** of title / avatar / thinkingLevel / plugins / soul. Templates never carry
   * a security policy: security comes from the global preset plus the bot's own override. The bot does not
   * record where it came from: afterwards the two are unrelated, and editing the template does not affect the bot.
   */
  createBotFromTemplate(
    templateId: string,
    options: {
      name?: string;
      title?: string;
      group?: string | null;
      avatar?: BotConfig['avatar'];
      soul?: string;
      model?: BotConfig['model'];
      fallbackModel?: string;
      thinkingLevel?: ThinkingLevel;
      acpAgentId?: string;
      acpModel?: string;
      acpModelPin?: BotConfig['acpModelPin'];
      acpThinkingLevel?: string;
      plugins?: PluginOverride;
      defaultEnv?: string;
      maxDepth?: number;
      id?: string;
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
      acpAgentId: options.acpAgentId,
      acpModel: options.acpModel,
      acpModelPin: options.acpModelPin,
      acpThinkingLevel: options.acpThinkingLevel,
      group: options.group ?? null,
      plugins: options.plugins ?? template.plugins,
      security: undefined,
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
    const id = this.allocateBotId(undefined, slug(options.name));
    const stripPrivilege = options.inheritSecurity === false;
    const baseSource: BotConfig = stripPrivilege
      ? {
          ...source,
          security: undefined,
          overrides: undefined,
          pinned: undefined,
          hidden: undefined,
        }
      : source;
    const bot: BotConfig = {
      ...baseSource,
      id,
      name: options.name,
      // A clone is a **new** bot. Silent inheriting the external-agent binding would give it the same personal
      // authorization (one Antigravity entitlement = one user) and its own conversations against that agent's session,
      // so the binding is deliberately dropped; re-bind it explicitly if that is really wanted.
      acpAgentId: undefined,
      acpModel: undefined,
      acpThinkingLevel: undefined,
      // `defaultEnv` is deprecated and defaults to `local`; do not inherit the source bot's setting.
      defaultEnv: undefined,
      locked: undefined,
      sortOrder: undefined,
      pinnedOrder: undefined,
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
        sortOrder:
          typeof item.sortOrder === 'number' && Number.isFinite(item.sortOrder) ? item.sortOrder : undefined,
        pinnedOrder:
          typeof item.pinnedOrder === 'number' && Number.isFinite(item.pinnedOrder) ? item.pinnedOrder : undefined,
        createdAt: Number(item.createdAt ?? 0),
        updatedAt: Number(item.updatedAt ?? item.createdAt ?? 0),
      }))
      .filter((group) => group.id.length > 0)
      .sort(
        (a, b) =>
          compareOrderNumbers(a.sortOrder, b.sortOrder) ||
          a.createdAt - b.createdAt ||
          a.id.localeCompare(b.id),
      );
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
    const pinnedOrder = pinned === true ? current.pinnedOrder : undefined;
    const next: BotGroup = { ...current, name, pinned, pinnedOrder, updatedAt: Date.now() };
    this.writeGroups(groups.map((group) => (group.id === groupId ? next : group)));
    return next;
  }

  renameGroup(groupId: string, name: string): BotGroup {
    return this.updateGroup(groupId, { name });
  }

  /**
   * 批量调整分组顺序：置顶分组（`pinned: true`）与未置顶分组分别在各自区段内排序。
   */
  reorderGroups(input: ReorderGroupsRequest): BotGroup[] {
    const groupIds = assertUniqueNonEmptyIds(input.groupIds, 'groupIds');
    const groups = this.listGroups();
    const byId = new Map(groups.map((group) => [group.id, group]));
    for (const id of groupIds) {
      if (!byId.has(id)) throw new ReorderGroupNotFoundError(id);
    }

    const targetPinned = input.pinned === true;
    for (const id of groupIds) {
      const group = byId.get(id)!;
      if (Boolean(group.pinned) !== targetPinned) {
        throw new ReorderInvalidError(
          targetPinned ? '置顶分组列表不能包含未置顶分组' : '未置顶分组列表不能包含置顶分组',
        );
      }
    }

    const orderField = targetPinned ? 'pinnedOrder' : 'sortOrder';
    const orderById = new Map<string, number>();
    groupIds.forEach((id, index) => orderById.set(id, index));

    const remainingSamePartition = groups
      .filter((group) => Boolean(group.pinned) === targetPinned && !orderById.has(group.id) && group[orderField] !== undefined)
      .sort(
        (a, b) =>
          compareOrderNumbers(a[orderField], b[orderField]) ||
          a.createdAt - b.createdAt ||
          a.id.localeCompare(b.id),
      );
    remainingSamePartition.forEach((group, offset) => {
      orderById.set(group.id, groupIds.length + offset);
    });

    const now = Date.now();
    let changed = false;
    const nextGroups = groups.map((group) => {
      const nextOrder = orderById.get(group.id);
      if (nextOrder === undefined || group[orderField] === nextOrder) return group;
      changed = true;
      return { ...group, [orderField]: nextOrder, updatedAt: now };
    });

    if (changed) this.writeGroups(nextGroups);
    return this.listGroups();
  }

  /**
   * Remove the folder only. Bots that were in it become ungrouped; nothing else is deleted,
   * including the group it may still belong to.
   */
  deleteGroup(groupId: string): number {
    if (!this.getGroup(groupId)) throw new Error('组不存在');
    const members = this.listBots().filter((bot) => bot.group === groupId);
    const now = Date.now();
    for (const bot of members) this.writeBotConfig({ ...bot, group: null, sortOrder: undefined }, now);
    if (members.length > 0) this.notify('bots');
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
        if (typeof group.sortOrder === 'number' && Number.isFinite(group.sortOrder)) item.sortOrder = group.sortOrder;
        if (typeof group.pinnedOrder === 'number' && Number.isFinite(group.pinnedOrder)) {
          item.pinnedOrder = group.pinnedOrder;
        }
        return item;
      }),
    );
    this.notify('groups');
  }

  private ensureGroups(): void {
    if (fs.existsSync(PATHS.groups)) return;
    this.writeGroups([]);
  }

  /**
   * A bot's working directory: **always** its own `bots/<id>/home`.
   *
   * Nothing may redirect it. `bot.yaml` could once name a registered workspace (or, in hand-edited files, a bare
   * path); that mount is retired, and a leftover `workspace:` value in an old file is deliberately ignored here —
   * a stale key must never turn into a cwd, an approval root or a `send_file` root again.
   */
  resolveCwd(bot: BotConfig): string {
    ensureDir(botHome(bot.id));
    return botHome(bot.id);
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
    let trashed: ReadonlySet<string>;
    try {
      trashed = this.readTrashedBotIds();
    } catch (error) {
      log.warn('启动初始化：无法读取回收站目录，跳过默认 Bot 创建以免误占已删除的 ID', error);
      return;
    }
    if (trashed.has('pi-bot')) {
      log.info('启动初始化：默认 Bot「pi-bot」仍在回收站中，跳过自动重建');
      return;
    }

    // First run: a single default bot ("Pi Bot", id "pi-bot") with normal platform capabilities.
    // Workspaces and further bots are opt-in.
    if (this.getTemplate('assistant')) {
      this.createBotFromTemplate('assistant', { id: 'pi-bot', name: 'Pi Bot' });
    } else {
      this.createBot({ id: 'pi-bot', name: 'Pi Bot', title: '日常事务' });
    }
  }
}

const log = createLogger('domain-store');

/** `bots/` sub-directories, in `readdirSync` order. Missing or unreadable directory = no bots. */
function readBotIdEntries(): string[] {
  try {
    return fs
      .readdirSync(PATHS.bots, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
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
