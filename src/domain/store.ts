import fs from 'node:fs';
import path from 'node:path';
import { PATHS, botDir, botHome, botMemoryDir, botSkillsDir, ensureDir, teamDir, teamMemoryDir } from '../config.js';
import { ensureFile, readText, readYaml, writeTextAtomic, writeYaml } from '../util/files.js';
import { readCompactionOverride } from './compaction.js';
import { BUILTIN_BOTS, findBotTemplate, findTeamTemplate } from './templates.js';
import { DEFAULT_SECURITY } from './security.js';
import type { BotConfig, BotGroup, BotShape, TeamConfig, ThinkingLevel, WorkspaceConfig } from './types.js';

const BOT_FIELDS = ['id', 'name', 'title', 'avatar', 'model', 'thinkingLevel', 'team', 'group', 'workspace', 'plugins', 'security', 'approvalMode', 'compaction', 'maxTurns', 'concurrency', 'maxDepth', 'createdAt', 'updatedAt', 'template'];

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
 *   data/bots/<id>/{bot.yaml, SOUL.md, memory/MEMORY.md, skills/, home/}
 *   data/teams/<id>/{team.yaml, TEAM.md, memory/MEMORY.md}
 *   data/workspaces/<id>.yaml
 *
 * Nothing is cached, so a hand edit is picked up without a restart.
 */
export class DomainStore {
  constructor() {
    this.ensureSeeded();
    this.ensureGroups();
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
      team: raw.team ?? null,
      group: raw.group ?? null,
      workspace: raw.workspace ?? null,
      plugins: raw.plugins,
      security: raw.security,
      approvalMode: raw.approvalMode === 'off' ? 'off' : undefined,
      compaction: readCompactionOverride(raw.compaction),
      maxTurns: raw.maxTurns,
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
    // Explicit nulls must survive the round trip: they detach the bot from a team, a group, or a workspace.
    persisted.team = next.team ?? null;
    persisted.group = next.group ?? null;
    persisted.workspace = next.workspace ?? null;
    writeYaml(path.join(botDir(bot.id), 'bot.yaml'), persisted);
    this.syncTeamMembership(next);
    return next;
  }

  /** The bot's team membership is stored on the bot only; teams derive their member list. */
  private syncTeamMembership(_bot: BotConfig): void {
    /* nothing to do: `botsInTeam` scans bots */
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
    const team = bot.team ? this.getTeam(bot.team) : undefined;
    if (team && team.lead === botId) {
      // Promote another member so the team never ends up without a lead.
      const rest = this.botsInTeam(team.id).filter((member) => member.id !== botId);
      if (rest.length > 0) this.saveTeam({ ...team, lead: rest[0].id, members: rest.map((m) => m.id) });
    }
  }

  createBot(input: {
    name: string;
    title?: string;
    avatar?: BotConfig['avatar'];
    soul?: string;
    model?: BotConfig['model'];
    thinkingLevel?: ThinkingLevel;
    team?: string | null;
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
      team: input.team ?? null,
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

  /** Create a bot from a shipped template (read-only, versioned with the code). */
  createBotFromTemplate(templateId: string, options: { name?: string; team?: string | null; group?: string | null; workspace?: string | null } = {}): BotConfig {
    const template = findBotTemplate(templateId) ?? this.findUserTemplate(templateId);
    if (!template) throw new Error(`未知模板: ${templateId}`);
    const taken = new Set(this.readBotIds());
    const id = uniqueId(slug(options.name ?? template.id), taken);
    const bot: BotConfig = {
      id,
      name: options.name ?? template.name,
      title: template.title,
      avatar: template.avatar,
      thinkingLevel: template.thinkingLevel,
      team: options.team ?? null,
      group: options.group ?? null,
      workspace: options.workspace ?? null,
      plugins: template.plugins,
      security: template.security,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      template: template.id,
    };
    const saved = this.saveBot(bot);
    const soulFile = path.join(PATHS.builtinTemplates, 'bots', template.id, 'SOUL.md');
    const soul = fs.existsSync(soulFile) ? readText(soulFile) : template.soul;
    writeTextAtomic(path.join(botDir(id), 'SOUL.md'), soul);
    this.saveUserTemplateCopy(template);
    return saved;
  }

  /**
   * Clone a bot: config and persona, optionally personal memory and skills. Conversations and
   * tasks are never copied.
   */
  cloneBot(
    sourceId: string,
    options: { name: string; team?: string | null; copyMemory?: boolean; copySkills?: boolean },
  ): BotConfig {
    const source = this.requireBot(sourceId);
    const taken = new Set(this.readBotIds());
    const id = uniqueId(slug(options.name), taken);
    const bot: BotConfig = {
      ...source,
      id,
      name: options.name,
      team: options.team ?? source.team ?? null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      template: source.template,
    };
    this.saveBot(bot);
    writeTextAtomic(path.join(botDir(id), 'SOUL.md'), this.readSoul(sourceId));
    if (options.copyMemory && source.team) {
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

  saveAsTemplate(botId: string, templateId?: string): string {
    const bot = this.requireBot(botId);
    const id = templateId ?? slug(bot.name);
    const dir = path.join(PATHS.templates, 'bots', id);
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
    return id;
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

  private saveUserTemplateCopy(template: {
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
    if (findBotTemplate(template.id)) return;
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

  listTemplates() {
    const builtin = BUILTIN_BOTS.map((template) => ({ ...template, builtin: true }));
    let user: ReturnType<DomainStore['findUserTemplate']>[] = [];
    try {
      const dirs = fs
        .readdirSync(path.join(PATHS.templates, 'bots'), { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name);
      user = dirs.map((id) => this.findUserTemplate(id));
    } catch {
      user = [];
    }
    return [...builtin, ...user.filter((template) => template !== undefined).map((template) => ({ ...template, builtin: false }))];
  }

  botsInTeam(teamId: string): BotConfig[] {
    return this.listBots().filter((bot) => bot.team === teamId);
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
    if (groups.some((group) => group.name === trimmed)) throw new Error('已有同名组');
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
    if (groups.some((group) => group.id !== groupId && group.name === trimmed)) throw new Error('已有同名组');
    const next = { ...current, name: trimmed, updatedAt: Date.now() };
    this.writeGroups(groups.map((group) => (group.id === groupId ? next : group)));
    return next;
  }

  /**
   * Remove the folder only. Bots that were in it become ungrouped; nothing else is deleted,
   * including the team a bot may still belong to.
   */
  deleteGroup(groupId: string): number {
    if (!this.getGroup(groupId)) throw new Error('组不存在');
    const members = this.listBots().filter((bot) => bot.group === groupId);
    for (const bot of members) this.saveBot({ ...bot, group: null });
    this.writeGroups(this.listGroups().filter((group) => group.id !== groupId));
    return members.length;
  }

  private writeGroups(groups: BotGroup[]): void {
    writeYaml(
      PATHS.groups,
      groups.map((group) => ({
        id: group.id,
        name: group.name,
        createdAt: group.createdAt,
        updatedAt: group.updatedAt,
      })),
    );
  }

  /**
   * First launch after groups existed only as teams: copy each team name into a folder and
   * place those bots in it, so the list does not collapse into "ungrouped". Later edits are
   * independent — moving a bot does not change its team.
   */
  private ensureGroups(): void {
    if (fs.existsSync(PATHS.groups)) return;
    const now = Date.now();
    const groups: BotGroup[] = this.listTeams().map((team) => ({
      id: team.id,
      name: team.name,
      createdAt: team.createdAt || now,
      updatedAt: now,
    }));
    const ids = new Set(groups.map((group) => group.id));
    for (const bot of this.listBots()) {
      if (bot.team && ids.has(bot.team)) this.saveBot({ ...bot, group: bot.team });
    }
    this.writeGroups(groups);
  }

  // ----------------------------------------------------------------- teams
  listTeams(): TeamConfig[] {
    let ids: string[] = [];
    try {
      ids = fs
        .readdirSync(PATHS.teams, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name);
    } catch {
      ids = [];
    }
    return ids
      .map((id) => this.getTeam(id))
      .filter((team): team is TeamConfig => team !== undefined)
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  getTeam(teamId: string): TeamConfig | undefined {
    const file = path.join(teamDir(teamId), 'team.yaml');
    if (!fs.existsSync(file)) return undefined;
    const raw = readYaml<Partial<TeamConfig>>(file, {});
    const members = this.botsInTeam(teamId).map((bot) => bot.id);
    return {
      id: teamId,
      name: raw.name ?? teamId,
      lead: raw.lead ?? members[0] ?? '',
      members,
      workspace: raw.workspace ?? null,
      plugins: raw.plugins,
      memoryProposals: raw.memoryProposals ?? 'review',
      createdAt: raw.createdAt ?? Date.now(),
      updatedAt: raw.updatedAt ?? Date.now(),
    };
  }

  requireTeam(teamId: string): TeamConfig {
    const team = this.getTeam(teamId);
    if (!team) throw new Error(`未知 Team: ${teamId}`);
    return team;
  }

  saveTeam(team: TeamConfig): TeamConfig {
    ensureDir(teamDir(team.id));
    ensureDir(teamMemoryDir(team.id));
    ensureFile(path.join(teamMemoryDir(team.id), 'MEMORY.md'), '');
    ensureFile(path.join(teamDir(team.id), 'TEAM.md'), `# ${team.name}\n`);
    const next = { ...team, updatedAt: Date.now() };
    writeYaml(path.join(teamDir(team.id), 'team.yaml'), {
      name: next.name,
      lead: next.lead,
      workspace: next.workspace ?? null,
      plugins: next.plugins,
      memoryProposals: next.memoryProposals,
      createdAt: next.createdAt,
      updatedAt: next.updatedAt,
    });
    return next;
  }

  deleteTeam(teamId: string): void {
    for (const bot of this.botsInTeam(teamId)) {
      this.saveBot({ ...bot, team: null });
    }
    fs.rmSync(teamDir(teamId), { recursive: true, force: true });
  }

  readTeamBrief(teamId: string): string {
    return readText(path.join(teamDir(teamId), 'TEAM.md'));
  }

  writeTeamBrief(teamId: string, brief: string): void {
    writeTextAtomic(path.join(teamDir(teamId), 'TEAM.md'), brief);
  }

  createTeamFromTemplate(
    templateId: string,
    options: { name?: string; workspace?: string | null; model?: BotConfig['model'] } = {},
  ): TeamConfig {
    const template = findTeamTemplate(templateId);
    if (!template) throw new Error(`未知团队模板: ${templateId}`);
    const taken = new Set(this.listTeams().map((team) => team.id));
    const teamId = uniqueId(slug(options.name ?? template.id), taken);
    const team: TeamConfig = {
      id: teamId,
      name: options.name ?? template.name,
      lead: '',
      members: [],
      workspace: options.workspace ?? null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    this.saveTeam(team);
    writeTextAtomic(path.join(teamDir(teamId), 'TEAM.md'), template.brief);
    const created: BotConfig[] = [];
    for (const memberTemplate of template.members) {
      const bot = this.createBotFromTemplate(memberTemplate, {
        team: teamId,
        workspace: options.workspace ?? null,
      });
      if (options.model) this.saveBot({ ...bot, model: options.model });
      created.push(bot);
    }
    const lead = created[0]?.id ?? '';
    return this.saveTeam({ ...team, lead, members: created.map((bot) => bot.id) });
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
   * A bot's working directory: its workspace when mounted, otherwise its own home directory.
   * A team's workspace wins over the bot's when the bot has none of its own.
   */
  resolveCwd(bot: BotConfig): string {
    const workspaceId = bot.workspace ?? (bot.team ? this.getTeam(bot.team)?.workspace : undefined);
    const workspace = workspaceId ? this.getWorkspace(workspaceId) : this.listWorkspaces()[0];
    if (workspace && fs.existsSync(workspace.path)) return workspace.path;
    // A bot in a team defaults to the project root
    if (bot.team && fs.existsSync(process.cwd())) return process.cwd();
    ensureDir(botHome(bot.id));
    return botHome(bot.id);
  }

  // -------------------------------------------------------------- user file
  readUserProfile(): string {
    return readText(PATHS.user);
  }

  writeUserProfile(text: string): void {
    writeTextAtomic(PATHS.user, text);
  }

  // ------------------------------------------------------------------ seed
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

    // First run: create default workspace, a software team, and an assistant.
    const workspace = this.createWorkspace({
      name: 'pi-bot',
      path: process.cwd(),
      description: '当前项目仓库',
    });
    this.createTeamFromTemplate('software-project', { name: 'A 项目', workspace: workspace.id });
    this.createBotFromTemplate('assistant', { name: '助理' });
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
  'team-comm': { scope: 'global' },
  memory: { scope: 'global' },
  skills: { scope: 'global' },
};
