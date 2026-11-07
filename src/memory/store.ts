import fs from 'node:fs';
import path from 'node:path';
import { PATHS, botMemoryDir } from '../config.js';
import { readText, writeTextAtomic } from '../util/files.js';
import type { MemoryDb } from './db.js';
import type { BotConfig } from '../domain/types.js';
import type { MemoryProvider } from './provider.js';

export type MemoryScope = 'user' | 'bot';

/**
 * Ops that carry a before/after pair and may be undone. `edit` is the whole-file save (`replaceAll`, what
 * `PUT /memory` and the UI write); `topic:*` / `topic-delete:*` mutate L3 topic files; `search` is an audit row
 * (D46) with empty before/after, so undoing it would blank the file it points at (D47 keeps it out).
 */
const UNDOABLE_OPS = new Set(['add', 'replace', 'remove', 'edit']);

export function isUndoableMemoryOp(op: string): boolean {
  return UNDOABLE_OPS.has(op) || op.startsWith('topic:') || op.startsWith('topic-delete:');
}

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
}

export interface MemoryLimits {
  user: number;
  bot: number;
  topicFile: number;
  maxTopics: number;
}

/** Defaults (D64); a plugin config may override them globally or per bot. */
export const MEMORY_LIMITS: MemoryLimits = {
  user: 2500,
  bot: 4500,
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


/**
 * The single write path for memory.
 *
 * Files are the source of truth (`USER.md`, `bots/<id>/memory/MEMORY.md`, plus `topics/*.md`). This class
 * adds the parts a file cannot carry: the size limit (a write past it *fails*, so the model must merge or
 * delete), the secret scan, the audit trail, and the FTS mirror in `memory.db`.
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

  limitsFor(bot: BotConfig): MemoryLimits {
    try {
      return this.resolveLimits(bot);
    } catch {
      return MEMORY_LIMITS;
    }
  }

  // ------------------------------------------------------------------ paths
  fileFor(scope: MemoryScope, bot: BotConfig): string {
    return scope === 'user' ? PATHS.user : path.join(botMemoryDir(bot.id), 'MEMORY.md');
  }

  ownerFor(scope: MemoryScope, bot: BotConfig): string {
    return scope === 'user' ? 'global' : bot.id;
  }

  private topicsDir(scope: MemoryScope, bot: BotConfig): string {
    return path.join(path.dirname(this.fileFor(scope, bot)), 'topics');
  }

  // ------------------------------------------------------------------- read
  read(scope: MemoryScope, bot: BotConfig): MemoryView {
    const file = this.fileFor(scope, bot);
    const owner = this.ownerFor(scope, bot);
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
      topics: this.listTopicFiles(scope, bot),
    };
  }

  /** Frozen snapshot injected into a conversation's system prompt. */
  snapshot(bot: BotConfig): { user: string; bot: string; takenAt: number } {
    return {
      user: this.read('user', bot).text,
      bot: this.read('bot', bot).text,
      takenAt: Date.now(),
    };
  }

  // ------------------------------------------------------------------ write
  apply(scope: MemoryScope, op: MemoryOp, bot: BotConfig, actor: MemoryActor): MemoryResult {
    if (op.action === 'view') {
      const view = this.read(scope, bot);
      return { ok: true, message: renderUsage(view), view };
    }

    const current = this.read(scope, bot);
    const content = 'content' in op ? op.content : '';
    if (content) {
      const secret = SECRET_PATTERNS.find(({ pattern }) => pattern.test(content));
      if (secret) {
        return { ok: false, message: `拒绝写入：内容看起来包含 ${secret.name}。密钥不要写进记忆。`, view: current };
      }
    }

    let entries = [...current.entries];
    if (op.action === 'add') {
      const next = sanitizeEntryContent(content);
      if (!next) return { ok: false, message: '内容为空', view: current };
      if (entries.includes(next)) return { ok: true, message: '这条记忆已存在，未重复写入。', view: current };
      entries.push(next);
    } else if (op.action === 'replace') {
      const next = sanitizeEntryContent(content);
      if (!next) return { ok: false, message: '内容为空', view: current };
      const matches = matchEntries(entries, op.oldText);
      if (matches.length === 0) {
        return { ok: false, message: `没有找到包含「${op.oldText}」的条目。现有条目：\n${entries.map((entry, i) => `${i + 1}. ${entry}`).join('\n')}`, view: current };
      }
      if (matches.length > 1) {
        return { ok: false, message: `「${op.oldText}」匹配到 ${matches.length} 条，请给更长的唯一片段：\n${matches.map((entry) => `- ${entry}`).join('\n')}`, view: current };
      }
      if (matches[0] === next) {
        return { ok: true, message: '这条记忆内容未变化，未重复写入。', view: current };
      }
      entries = entries
        .map((entry) => (entry === matches[0] ? next : entry))
        .filter((entry, index, list) => list.indexOf(entry) === index);
    } else {
      const matches = matchEntries(entries, op.oldText);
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
    const nextUsed = bodyLength(nextText);
    if (nextUsed > current.limit) {
      return {
        ok: false,
        message: `超过上限：当前 ${current.used}/${current.limit}，这次会变成 ${nextUsed}。请先合并或删除条目（或把细节写进主题文件）后重试。`,
        view: current,
      };
    }

    this.persist(scope, bot, current.text, nextText, op.action, actor);
    const view = this.read(scope, bot);
    return { ok: true, message: `${op.action} 已写入（${view.used}/${view.limit} 字符）。`, view };
  }

  /** UI edits replace the whole file; everything else (limits, secrets, audit) still applies. */
  replaceAll(scope: MemoryScope, text: string, bot: BotConfig, actor: MemoryActor): MemoryResult {
    const current = this.read(scope, bot);
    const nextUsed = bodyLength(text);
    if (nextUsed > current.limit) {
      return { ok: false, message: `超过上限：${nextUsed}/${current.limit}`, view: current };
    }
    const secret = SECRET_PATTERNS.find(({ pattern }) => pattern.test(text));
    if (secret) return { ok: false, message: `拒绝写入：内容看起来包含 ${secret.name}。`, view: current };
    this.persist(scope, bot, current.text, text, 'edit', actor);
    this.syncTopicIndexByOwner(scope, this.ownerFor(scope, bot));
    return { ok: true, message: '已保存。', view: this.read(scope, bot) };
  }

  private persist(
    scope: MemoryScope,
    bot: BotConfig,
    before: string,
    after: string,
    op: string,
    actor: MemoryActor,
  ): void {
    const file = this.fileFor(scope, bot);
    const owner = this.ownerFor(scope, bot);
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

  history(scope: MemoryScope, bot: BotConfig, limit = 30): MemoryEvent[] {
    return this.db.events(scope, this.ownerFor(scope, bot), limit);
  }

  /** Restore the value a change replaced. The undo itself is recorded as a new event. */
  undo(eventId: number, actor: MemoryActor): { ok: boolean; message: string } {
    const event = this.db.event(eventId);
    if (!event) return { ok: false, message: `没有变更 ${eventId}` };
    // Only a write can be undone. A read (`op: 'search'`, D46) carries empty before/after by design, so
    // restoring it would blank the file it points at.
    if (!isUndoableMemoryOp(event.op)) {
      return { ok: false, message: `#${eventId} 是 ${event.op}，不是可撤销的变更` };
    }

    if (event.op.startsWith('topic:') || event.op.startsWith('topic-delete:')) {
      const target = safeTopicName(event.op.replace(/^topic(?:-delete)?:/, ''));
      const topicDir = path.join(path.dirname(this.scopeFile(event.scope, event.owner)), 'topics');
      const topicFile = path.join(topicDir, target);
      if (event.before === '') {
        if (fs.existsSync(topicFile)) fs.rmSync(topicFile);
        this.db.deleteMemoryDoc({ scope: event.scope, owner: event.owner, path: topicFile });
      } else {
        writeTextAtomic(topicFile, event.before);
        this.db.upsertMemoryDoc({ scope: event.scope, owner: event.owner, path: topicFile, text: event.before });
      }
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
      this.syncTopicIndexByOwner(event.scope, event.owner);
      return { ok: true, message: `已撤销变更 #${eventId}` };
    }

    const file = this.scopeFile(event.scope, event.owner);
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
    this.syncTopicIndexByOwner(event.scope, event.owner);
    return { ok: true, message: `已撤销变更 #${eventId}` };
  }

  private scopeFile(scope: MemoryScope, owner: string): string {
    return scope === 'user' ? PATHS.user : path.join(botMemoryDir(owner), 'MEMORY.md');
  }

  // --------------------------------------------------------------- L3 files
  listTopicFiles(scope: MemoryScope, bot: BotConfig): string[] {
    return this.listTopicFilesByDir(this.topicsDir(scope, bot));
  }

  private listTopicFilesByDir(dir: string): string[] {
    try {
      return fs
        .readdirSync(dir)
        .filter((name) => name.endsWith('.md'))
        .sort();
    } catch {
      return [];
    }
  }

  readTopic(scope: MemoryScope, name: string, bot: BotConfig): string {
    return readText(path.join(this.topicsDir(scope, bot), safeTopicName(name)));
  }

  writeTopic(
    scope: MemoryScope,
    name: string,
    text: string,
    bot: BotConfig,
    actor: MemoryActor,
  ): { ok: boolean; message: string } {
    const secret = SECRET_PATTERNS.find(({ pattern }) => pattern.test(text));
    if (secret) {
      return { ok: false, message: `拒绝写入：内容看起来包含 ${secret.name}。密钥不要写进记忆。` };
    }
    const limits = this.limitsFor(bot);
    if (text.length > limits.topicFile) {
      return { ok: false, message: `主题文件单篇上限 ${limits.topicFile} 字符，当前 ${text.length}，请拆分。` };
    }
    const files = this.listTopicFiles(scope, bot);
    const target = safeTopicName(name);
    if (!files.includes(target) && files.length >= limits.maxTopics) {
      return { ok: false, message: `主题文件数量已达上限 ${limits.maxTopics}，请先合并或删除。` };
    }
    const owner = this.ownerFor(scope, bot);
    const file = path.join(this.topicsDir(scope, bot), target);
    const before = readText(file);
    writeTextAtomic(file, text);
    this.db.upsertMemoryDoc({ scope, owner, path: file, text });
    this.db.recordEvent({
      scope,
      owner,
      op: `topic:${target}`,
      before,
      after: text,
      actor: actor.botId,
      source: actor.source,
      conversationId: actor.conversationId ?? null,
    });
    this.syncTopicIndexByOwner(scope, owner);
    return { ok: true, message: `已写入 ${target}（${text.length} 字符）` };
  }

  deleteTopic(scope: MemoryScope, name: string, bot: BotConfig, actor: MemoryActor): { ok: boolean; message: string } {
    const target = safeTopicName(name);
    const file = path.join(this.topicsDir(scope, bot), target);
    if (!fs.existsSync(file)) return { ok: false, message: '主题文件不存在' };
    const owner = this.ownerFor(scope, bot);
    const before = readText(file);
    fs.rmSync(file);
    this.db.deleteMemoryDoc({ scope, owner, path: file });
    this.db.recordEvent({
      scope,
      owner,
      op: `topic-delete:${target}`,
      before,
      after: '',
      actor: actor.botId,
      source: actor.source,
      conversationId: actor.conversationId ?? null,
    });
    this.syncTopicIndexByOwner(scope, owner);
    return { ok: true, message: `已删除 ${target}` };
  }

  /** Keep the `<!-- topics -->` index inside MEMORY.md / USER.md in sync with the files on disk. */
  private syncTopicIndexByOwner(scope: MemoryScope, owner: string): void {
    const file = this.scopeFile(scope, owner);
    const currentText = readText(file);
    const topicDir = path.join(path.dirname(file), 'topics');
    const topicFiles = this.listTopicFilesByDir(topicDir);
    if (!currentText && topicFiles.length === 0 && !fs.existsSync(file)) return;
    const lines = topicFiles.map((name) => {
      const text = readText(path.join(topicDir, name));
      const title = /^#\s+(.+)$/m.exec(text)?.[1]?.trim() ?? name.replace(/\.md$/, '');
      return `- [${name}](${path.posix.join('topics', name)}): ${title}`;
    });
    const index = lines.length > 0 ? `${TOPICS_MARKER}\n${lines.join('\n')}` : '';
    const body = splitEntries(currentText).join(ENTRY_SEPARATOR);
    const next = index ? `${body}${body ? '\n\n' : ''}${index}` : body;
    if (next === currentText) return;
    writeTextAtomic(file, next);
    this.db.upsertMemoryDoc({ scope, owner, path: file, text: next });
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
    for (const [scope, root] of [['bot', PATHS.bots]] as const) {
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
function sanitizeEntryContent(text: string): string {
  return text.replace(/\n+§\n+/g, '\n').trim();
}

/**
 * Exact full-entry match wins over substring `includes`: when an existing entry happens to be a substring of a
 * longer entry, passing its verbatim text (e.g. mapped from a 1-based review index) still targets it uniquely.
 */
function matchEntries(entries: readonly string[], oldText: string): string[] {
  const needle = oldText.trim();
  if (!needle) return [];
  const exact = entries.filter((entry) => entry === oldText || entry === needle);
  if (exact.length === 1) return exact;
  return entries.filter((entry) => entry.includes(opNeedle(oldText, needle)));
}

function opNeedle(raw: string, trimmed: string): string {
  return raw.length > 0 ? raw : trimmed;
}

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
export function bodyLength(text: string): number {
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
