import fs from 'node:fs';
import path from 'node:path';
import { PATHS, botMemoryDir, teamMemoryDir } from '../config.js';
import { readText, writeTextAtomic } from '../util/files.js';
import type { MemoryDb } from './db.js';
import type { BotConfig, TeamConfig } from '../domain/types.js';
import type { MemoryProvider } from './provider.js';

export type MemoryScope = 'user' | 'bot' | 'team';

export interface MemoryEvent {
  id: number;
  ts: number;
  scope: MemoryScope;
  owner: string;
  op: string;
  before: string;
  after: string;
  actor: string;
  source: string;
  conversationId: string | null;
}

export interface MemoryView {
  scope: MemoryScope;
  owner: string;
  file: string;
  text: string;
  entries: string[];
  used: number;
  limit: number;
  rev: number;
  topics: string[];
}

export type MemoryOp =
  | { action: 'add'; content: string }
  | { action: 'replace'; oldText: string; content: string }
  | { action: 'remove'; oldText: string }
  | { action: 'view' };

export interface MemoryActor {
  botId: string;
  conversationId?: string | null;
  /** `tool` (the model wrote it), `ui` (the user edited), `review` / `flush` (background consolidation). */
  source: 'tool' | 'ui' | 'review' | 'flush';
}

export interface MemoryResult {
  ok: boolean;
  message: string;
  view: MemoryView;
  /** When the write became a pending proposal instead of reaching the team file. */
  proposalId?: string;
}

export interface MemoryLimits {
  user: number;
  bot: number;
  team: number;
  topicFile: number;
  maxTopics: number;
}

/** Defaults from the design doc; a plugin config may override them per bot. */
export const MEMORY_LIMITS: MemoryLimits = {
  user: 1500,
  bot: 2500,
  team: 4000,
  topicFile: 8000,
  maxTopics: 50,
};

const ENTRY_SEPARATOR = '\n§\n';
const TOPICS_MARKER = '<!-- topics -->';

/** Keys that must never reach a memory file. */
const SECRET_PATTERNS: { name: string; pattern: RegExp }[] = [
  { name: 'OpenAI/Anthropic key', pattern: /\b(sk|sk-ant|sk-proj)-[A-Za-z0-9_-]{16,}/ },
  { name: 'GitHub token', pattern: /\bgh[pousr]_[A-Za-z0-9]{20,}/ },
  { name: 'AWS key', pattern: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: 'private key block', pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: 'bearer token', pattern: /\bBearer\s+[A-Za-z0-9._-]{20,}/ },
  { name: 'assigned secret', pattern: /\b(api[_-]?key|secret|password|token)\s*[:=]\s*\S{8,}/i },
];

export interface Proposal {
  id: string;
  ts: number;
  teamId: string;
  botId: string;
  scope: MemoryScope;
  action: 'add' | 'replace' | 'remove';
  content: string;
  oldText: string;
  status: 'pending' | 'accepted' | 'rejected';
  conversationId: string | null;
}

/**
 * The single write path for memory.
 *
 * Files are the source of truth (`USER.md`, `bots/<id>/memory/MEMORY.md`,
 * `teams/<id>/memory/MEMORY.md`, plus `topics/*.md`). This class adds the parts a file cannot carry:
 * the size limit (a write past it *fails*, so the model must merge or delete), the secret scan, the
 * audit trail, team proposals, and the FTS mirror in `memory.db`.
 */
export class MemoryStore {
  constructor(
    private readonly db: MemoryDb,
    private providerImpl: MemoryProvider | null = null,
    /**
     * Limits are resolved per bot, not fixed at construction: the plugin config is per bot
     * (`data/plugins.json` + `bot.yaml`), while this store is a single process-wide instance.
     */
    private resolveLimits: (bot: BotConfig) => MemoryLimits = () => MEMORY_LIMITS,
  ) {}

  setProvider(provider: MemoryProvider | null): void {
    this.providerImpl = provider;
  }

  setLimitResolver(resolveLimits: (bot: BotConfig) => MemoryLimits): void {
    this.resolveLimits = resolveLimits;
  }

  /** Called after a team-memory proposal is written, so the platform can tell the lead. */
  setProposalHook(hook: ((proposal: Proposal, team: TeamConfig) => void) | null): void {
    this.proposalHook = hook;
  }

  private proposalHook: ((proposal: Proposal, team: TeamConfig) => void) | null = null;

  limitsFor(bot: BotConfig): MemoryLimits {
    try {
      return this.resolveLimits(bot);
    } catch {
      return MEMORY_LIMITS;
    }
  }

  // ------------------------------------------------------------------ paths
  fileFor(scope: MemoryScope, bot: BotConfig, team?: TeamConfig): string {
    if (scope === 'user') return PATHS.user;
    if (scope === 'bot') return path.join(botMemoryDir(bot.id), 'MEMORY.md');
    if (!team) throw new Error('该 Bot 不在任何 Team 中，无法读写 team 记忆');
    return path.join(teamMemoryDir(team.id), 'MEMORY.md');
  }

  ownerFor(scope: MemoryScope, bot: BotConfig, team?: TeamConfig): string {
    if (scope === 'user') return 'global';
    if (scope === 'bot') return bot.id;
    return team?.id ?? 'none';
  }

  private topicsDir(scope: MemoryScope, bot: BotConfig, team?: TeamConfig): string {
    return path.join(path.dirname(this.fileFor(scope, bot, team)), 'topics');
  }

  /** Scope the caller may write. Each bot keeps its own memory; there is no shared team memory. */
  canWrite(scope: MemoryScope, _bot: BotConfig, _team?: TeamConfig): { ok: boolean; reason: string; propose?: boolean } {
    if (scope === 'user' || scope === 'bot') return { ok: true, reason: '' };
    return { ok: false, reason: '没有团队记忆。要记的内容写到 bot。' };
  }

  // ------------------------------------------------------------------- read
  read(scope: MemoryScope, bot: BotConfig, team?: TeamConfig): MemoryView {
    const file = this.fileFor(scope, bot, team);
    const owner = this.ownerFor(scope, bot, team);
    const text = readText(file);
    return {
      scope,
      owner,
      file,
      text,
      entries: splitEntries(text),
      used: bodyLength(text),
      limit: this.limitsFor(bot)[scope],
      rev: this.db.docRev(scope, owner, file),
      topics: this.listTopicFiles(scope, bot, team),
    };
  }

  /** Frozen snapshot injected into a conversation's system prompt. Team text is not injected. */
  snapshot(bot: BotConfig, _team?: TeamConfig): { user: string; bot: string; team: string; takenAt: number } {
    return {
      user: this.read('user', bot).text,
      bot: this.read('bot', bot).text,
      team: '',
      takenAt: Date.now(),
    };
  }

  // ------------------------------------------------------------------ write
  apply(
    scope: MemoryScope,
    op: MemoryOp,
    bot: BotConfig,
    team: TeamConfig | undefined,
    actor: MemoryActor,
  ): MemoryResult {
    if (op.action === 'view') {
      const view = this.read(scope, bot, team);
      return { ok: true, message: renderUsage(view), view };
    }

    const permission = this.canWrite(scope, bot, team);
    if (!permission.ok && permission.propose && team && (op.action === 'add' || op.action === 'replace')) {
      const proposal = this.addProposal(team, bot, scope, op, actor);
      this.proposalHook?.(proposal, team);
      return {
        ok: true,
        message: `${permission.reason}（提议 #${proposal.id}）`,
        view: this.read(scope, bot, team),
        proposalId: proposal.id,
      };
    }
    if (!permission.ok) {
      return { ok: false, message: permission.reason, view: this.read(scope, bot, team) };
    }

    const current = this.read(scope, bot, team);
    const content = 'content' in op ? op.content : '';
    if (content) {
      const secret = SECRET_PATTERNS.find(({ pattern }) => pattern.test(content));
      if (secret) {
        return { ok: false, message: `拒绝写入：内容看起来包含 ${secret.name}。密钥不要写进记忆。`, view: current };
      }
    }

    let entries = [...current.entries];
    if (op.action === 'add') {
      const next = content.trim();
      if (!next) return { ok: false, message: '内容为空', view: current };
      if (entries.includes(next)) return { ok: true, message: '这条记忆已存在，未重复写入。', view: current };
      entries.push(next);
    } else if (op.action === 'replace') {
      const matches = entries.filter((entry) => entry.includes(op.oldText));
      if (matches.length === 0) {
        return { ok: false, message: `没有找到包含「${op.oldText}」的条目。现有条目：\n${entries.map((entry, i) => `${i + 1}. ${entry}`).join('\n')}`, view: current };
      }
      if (matches.length > 1) {
        return { ok: false, message: `「${op.oldText}」匹配到 ${matches.length} 条，请给更长的唯一片段：\n${matches.map((entry) => `- ${entry}`).join('\n')}`, view: current };
      }
      entries = entries.map((entry) => (entry === matches[0] ? content.trim() : entry));
    } else {
      const matches = entries.filter((entry) => entry.includes(op.oldText));
      if (matches.length !== 1) {
        return {
          ok: false,
          message: matches.length === 0 ? `没有找到包含「${op.oldText}」的条目。` : `「${op.oldText}」匹配到多条，请更具体。`,
          view: current,
        };
      }
      entries = entries.filter((entry) => entry !== matches[0]);
    }

    const nextText = composeText(entries, extractTopicsSection(current.text));
    if (nextText.length > current.limit) {
      return {
        ok: false,
        message: `超过上限：当前 ${current.used}/${current.limit}，这次会变成 ${nextText.length}。请先合并或删除条目（或把细节写进主题文件）后重试。`,
        view: current,
      };
    }

    this.persist(scope, bot, team, current.text, nextText, op.action, actor);
    const view = this.read(scope, bot, team);
    return { ok: true, message: `${op.action} 已写入（${view.used}/${view.limit} 字符）。`, view };
  }

  /** UI edits replace the whole file; everything else (limits, secrets, audit) still applies. */
  replaceAll(scope: MemoryScope, text: string, bot: BotConfig, team: TeamConfig | undefined, actor: MemoryActor): MemoryResult {
    const permission = this.canWrite(scope, bot, team);
    if (!permission.ok) {
      return {
        ok: false,
        message: permission.reason,
        view: { scope, owner: '', file: '', text: '', entries: [], used: 0, limit: 0, rev: 0, topics: [] },
      };
    }
    const current = this.read(scope, bot, team);
    if (text.length > current.limit) {
      return { ok: false, message: `超过上限：${text.length}/${current.limit}`, view: current };
    }
    const secret = SECRET_PATTERNS.find(({ pattern }) => pattern.test(text));
    if (secret) return { ok: false, message: `拒绝写入：内容看起来包含 ${secret.name}。`, view: current };
    this.persist(scope, bot, team, current.text, text, 'edit', actor);
    return { ok: true, message: '已保存。', view: this.read(scope, bot, team) };
  }

  private persist(
    scope: MemoryScope,
    bot: BotConfig,
    team: TeamConfig | undefined,
    before: string,
    after: string,
    op: string,
    actor: MemoryActor,
  ): void {
    const file = this.fileFor(scope, bot, team);
    const owner = this.ownerFor(scope, bot, team);
    writeTextAtomic(file, after);
    this.db.upsertMemoryDoc({ scope, owner, path: file, text: after });
    this.db.recordEvent({
      scope,
      owner,
      op,
      before,
      after,
      actor: actor.botId,
      source: actor.source,
      conversationId: actor.conversationId ?? null,
    });
    this.providerImpl?.onMemoryWrite?.({ scope, owner, before, after, actor }, owner);
  }

  history(scope: MemoryScope, bot: BotConfig, team?: TeamConfig, limit = 30): MemoryEvent[] {
    return this.db.events(scope, this.ownerFor(scope, bot, team), limit);
  }

  /** Restore the value a change replaced. The undo itself is recorded as a new event. */
  undo(eventId: number, actor: MemoryActor): { ok: boolean; message: string } {
    const event = this.db.event(eventId);
    if (!event) return { ok: false, message: `没有变更 ${eventId}` };
    const file = this.scopeFile(event.scope, event.owner);
    if (!file) return { ok: false, message: '该变更的作用域已不存在' };
    if (event.before.length > 0 && !fs.existsSync(file)) return { ok: false, message: '目标文件不存在' };
    writeTextAtomic(file, event.before);
    this.db.upsertMemoryDoc({ scope: event.scope, owner: event.owner, path: file, text: event.before });
    this.db.recordEvent({
      scope: event.scope,
      owner: event.owner,
      op: 'undo',
      before: event.after,
      after: event.before,
      actor: actor.botId,
      source: actor.source,
      conversationId: actor.conversationId ?? null,
    });
    return { ok: true, message: `已撤销变更 #${eventId}` };
  }

  private scopeFile(scope: MemoryScope, owner: string): string | undefined {
    if (scope === 'user') return PATHS.user;
    if (scope === 'bot') return path.join(botMemoryDir(owner), 'MEMORY.md');
    return path.join(teamMemoryDir(owner), 'MEMORY.md');
  }

  // --------------------------------------------------------------- L3 files
  listTopicFiles(scope: MemoryScope, bot: BotConfig, team?: TeamConfig): string[] {
    try {
      return fs
        .readdirSync(this.topicsDir(scope, bot, team))
        .filter((name) => name.endsWith('.md'))
        .sort();
    } catch {
      return [];
    }
  }

  readTopic(scope: MemoryScope, name: string, bot: BotConfig, team?: TeamConfig): string {
    return readText(path.join(this.topicsDir(scope, bot, team), safeTopicName(name)));
  }

  writeTopic(
    scope: MemoryScope,
    name: string,
    text: string,
    bot: BotConfig,
    team: TeamConfig | undefined,
    actor: MemoryActor,
  ): { ok: boolean; message: string } {
    const permission = this.canWrite(scope, bot, team);
    if (!permission.ok) return { ok: false, message: permission.reason };
    const limits = this.limitsFor(bot);
    if (text.length > limits.topicFile) {
      return { ok: false, message: `主题文件单篇上限 ${limits.topicFile} 字符，当前 ${text.length}，请拆分。` };
    }
    const files = this.listTopicFiles(scope, bot, team);
    const target = safeTopicName(name);
    if (!files.includes(target) && files.length >= limits.maxTopics) {
      return { ok: false, message: `主题文件数量已达上限 ${limits.maxTopics}，请先合并或删除。` };
    }
    const file = path.join(this.topicsDir(scope, bot, team), target);
    writeTextAtomic(file, text);
    this.db.upsertMemoryDoc({ scope, owner: this.ownerFor(scope, bot, team), path: file, text });
    this.db.recordEvent({
      scope,
      owner: this.ownerFor(scope, bot, team),
      op: `topic:${target}`,
      before: '',
      after: text,
      actor: actor.botId,
      source: actor.source,
      conversationId: actor.conversationId ?? null,
    });
    this.syncTopicIndex(scope, bot, team, actor);
    return { ok: true, message: `已写入 ${target}（${text.length} 字符）` };
  }

  deleteTopic(scope: MemoryScope, name: string, bot: BotConfig, team: TeamConfig | undefined, actor: MemoryActor): { ok: boolean; message: string } {
    const file = path.join(this.topicsDir(scope, bot, team), safeTopicName(name));
    if (!fs.existsSync(file)) return { ok: false, message: '主题文件不存在' };
    const before = readText(file);
    fs.rmSync(file);
    this.db.recordEvent({
      scope,
      owner: this.ownerFor(scope, bot, team),
      op: `topic-delete:${safeTopicName(name)}`,
      before,
      after: '',
      actor: actor.botId,
      source: actor.source,
      conversationId: actor.conversationId ?? null,
    });
    this.syncTopicIndex(scope, bot, team, actor);
    return { ok: true, message: `已删除 ${safeTopicName(name)}` };
  }

  /** Keep the `<!-- topics -->` index inside MEMORY.md in sync with the files on disk. */
  private syncTopicIndex(scope: MemoryScope, bot: BotConfig, team: TeamConfig | undefined, actor: MemoryActor): void {
    const view = this.read(scope, bot, team);
    const lines = this.listTopicFiles(scope, bot, team).map((name) => {
      const text = this.readTopic(scope, name, bot, team);
      const title = /^#\s+(.+)$/m.exec(text)?.[1]?.trim() ?? name.replace(/\.md$/, '');
      return `- [${name}](${path.posix.join('topics', name)}): ${title}`;
    });
    const index = lines.length > 0 ? `${TOPICS_MARKER}\n${lines.join('\n')}` : '';
    const body = splitEntries(view.text).join(ENTRY_SEPARATOR);
    const next = index ? `${body}${body ? '\n\n' : ''}${index}` : body;
    if (next === view.text) return;
    writeTextAtomic(view.file, next);
    this.db.upsertMemoryDoc({ scope, owner: view.owner, path: view.file, text: next });
    void actor;
  }

  // ------------------------------------------------------------- proposals
  private proposalsFile(team: TeamConfig): string {
    return path.join(teamMemoryDir(team.id), 'proposals.jsonl');
  }

  addProposal(team: TeamConfig, bot: BotConfig, scope: MemoryScope, op: { action: string; content?: string; oldText?: string }, actor: MemoryActor): Proposal {
    const proposal: Proposal = {
      id: `p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 4)}`,
      ts: Date.now(),
      teamId: team.id,
      botId: bot.id,
      scope,
      action: op.action as Proposal['action'],
      content: op.content ?? '',
      oldText: op.oldText ?? '',
      status: 'pending',
      conversationId: actor.conversationId ?? null,
    };
    const file = this.proposalsFile(team);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify(proposal)}\n`, 'utf-8');
    return proposal;
  }

  listProposals(team: TeamConfig, status?: Proposal['status']): Proposal[] {
    let raw = '';
    try {
      raw = fs.readFileSync(this.proposalsFile(team), 'utf-8');
    } catch {
      return [];
    }
    const proposals: Proposal[] = [];
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try {
        const proposal = JSON.parse(line) as Proposal;
        if (!status || proposal.status === status) proposals.push(proposal);
      } catch {
        /* skip a corrupt line */
      }
    }
    return proposals.reverse();
  }

  private rewriteProposals(team: TeamConfig, proposals: Proposal[]): void {
    writeTextAtomic(this.proposalsFile(team), proposals.map((proposal) => JSON.stringify(proposal)).join('\n') + (proposals.length > 0 ? '\n' : ''));
  }

  decideProposal(team: TeamConfig, proposalId: string, decision: 'accept' | 'reject', leadBot: BotConfig, actor: MemoryActor): { ok: boolean; message: string } {
    const all = this.listProposals(team).reverse();
    const proposal = all.find((entry) => entry.id === proposalId);
    if (!proposal) return { ok: false, message: `没有提议 ${proposalId}` };
    if (proposal.status !== 'pending') return { ok: false, message: `提议 ${proposalId} 已经是 ${proposal.status}` };

    proposal.status = decision === 'accept' ? 'accepted' : 'rejected';
    this.rewriteProposals(team, all);
    if (decision === 'reject') return { ok: true, message: `已拒绝提议 ${proposalId}` };

    const op: MemoryOp =
      proposal.action === 'replace'
        ? { action: 'replace', oldText: proposal.oldText, content: proposal.content }
        : proposal.action === 'remove'
          ? { action: 'remove', oldText: proposal.oldText }
          : { action: 'add', content: proposal.content };
    const result = this.apply(proposal.scope, op, leadBot, team, { ...actor, botId: leadBot.id });
    return {
      ok: result.ok,
      message: result.ok ? `已接受提议 ${proposalId}：${result.message}` : `提议 ${proposalId} 已接受，但写入失败：${result.message}`,
    };
  }

  // --------------------------------------------------------------- rebuild
  /** Rebuild the FTS mirror from the files on disk. */
  reindex(): number {
    let count = 0;
    const walk = (scope: MemoryScope, owner: string, dir: string): void => {
      let entries: fs.Dirent[] = [];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(scope, owner, full);
          continue;
        }
        if (!entry.name.endsWith('.md')) continue;
        this.db.upsertMemoryDoc({ scope, owner, path: full, text: readText(full) });
        count += 1;
      }
    };

    if (fs.existsSync(PATHS.user)) {
      this.db.upsertMemoryDoc({ scope: 'user', owner: 'global', path: PATHS.user, text: readText(PATHS.user) });
      count += 1;
    }
    for (const [scope, root] of [
      ['bot', PATHS.bots],
      ['team', PATHS.teams],
    ] as const) {
      let entries: fs.Dirent[] = [];
      try {
        entries = fs.readdirSync(root, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (entry.isDirectory()) walk(scope, entry.name, path.join(root, entry.name, 'memory'));
      }
    }
    return count;
  }
}

// --------------------------------------------------------------------- utils
export function splitEntries(text: string): string[] {
  return text
    .replace(/\n*<!-- topics -->[\s\S]*$/, '')
    .split(/\n§\n/)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

export function extractTopicsSection(text: string): string {
  const index = text.indexOf(TOPICS_MARKER);
  return index >= 0 ? text.slice(index).trim() : '';
}

function composeText(entries: string[], topics: string): string {
  const body = entries.join(ENTRY_SEPARATOR);
  if (!topics) return body;
  return body ? `${body}\n\n${topics}` : topics;
}

/** The size that counts against the limit: entries only, not the topic index. */
function bodyLength(text: string): number {
  return text.replace(/\n*<!-- topics -->[\s\S]*$/, '').length;
}

export function renderUsage(view: MemoryView): string {
  const bar = `${view.used}/${view.limit} 字符`;
  const topics = view.topics.length > 0 ? `\n主题文件：${view.topics.join(', ')}` : '';
  if (view.entries.length === 0) return `${bar}（空）${topics}`;
  return `${bar}\n${view.entries.map((entry, index) => `${index + 1}. ${entry}`).join('\n')}${topics}`;
}

function safeTopicName(name: string): string {
  const base = path.basename(name).replace(/[^A-Za-z0-9\u4e00-\u9fa5._-]/g, '-');
  return base.endsWith('.md') ? base : `${base}.md`;
}
