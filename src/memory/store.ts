import fs from 'node:fs';
import path from 'node:path';
import { PATHS, botMemoryDir } from '../config.js';
import { readText, writeTextAtomic } from '../util/files.js';
import type { MemoryDb } from './db.js';
import type { BotConfig } from '../domain/types.js';
import type { MemoryProvider } from './provider.js';
import { appendJournalLine, utcDay } from './journal.js';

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
  /** `tool` (the model wrote it), `ui` (the user edited), `review` / `flush` (background consolidation), `dm` (M-e). */
  source: 'tool' | 'ui' | 'review' | 'flush' | 'dm';
  /**
   * The user message this write answers, for `memory add`/`replace` from the tool (M-c). Only used to decide whether
   * the entry earns a `pin`: the user asked to remember it. Absent for every background writer.
   */
  userText?: string;
  /**
   * The caller already decided this write must be pinned (the dm path verifies the user's words itself, M-e). Only
   * `apply` reads it; nothing else can set it.
   */
  pin?: boolean;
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

/**
 * Per-entry metadata (M-c, 02-spec-memory §3). One trailing HTML comment per entry, invisible to the model:
 *
 * `偏好中文回复。 <!-- m:2026-11-10 src:tool pin -->`
 *
 * `m` is the write day (UTC), `src` who wrote it, `pin` marks a fact the user explicitly asked to remember —
 * automatic distillation may not touch a pinned entry. Old entries without a comment simply have no metadata.
 */
export interface EntryMeta {
  m: string;
  src: string;
  pin: boolean;
}

const ENTRY_META_SOURCE = String.raw`[ \t]*<!--\s*m:(\d{4}-\d{2}-\d{2})\s+src:([^\s>]+)(?:\s+(pin))?\s*-->`;

/** The user asked to remember this — the only way a `source=tool` write earns a pin. */
export const PIN_REQUEST = /记住|记一下|以后都|别忘了|请记得|remember that|don't forget/i;

/** Anything with a `<!-- m:… -->` comment stripped: what the model reads and what counts against the limit. */
export function stripEntryMeta(text: string): string {
  return text.replace(new RegExp(ENTRY_META_SOURCE, 'g'), '');
}

export function entryMeta(entry: string): EntryMeta | undefined {
  const match = new RegExp(ENTRY_META_SOURCE).exec(entry);
  if (!match) return undefined;
  return { m: match[1]!, src: match[2]!, pin: match[3] === 'pin' };
}

/** One entry's body: no metadata comment, no surrounding whitespace. `oldText` matching is done on this. */
export function entryBody(entry: string): string {
  return stripEntryMeta(entry).trim();
}

/** `≥80%` blocks a non-UI `add` (02-spec §6); `distill.ts` uses the same ratio for its own choice. */
export const CAPACITY_REPLACE_ONLY_RATIO = 0.8;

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
      entries: splitEntries(text).map(entryBody),
      used: bodyLength(text),
      limit: this.limitsFor(bot)[scope],
      rev: this.db.docRev(scope, owner, file),
      topics: this.listTopicFiles(scope, bot),
    };
  }

  /**
   * Raw entries, metadata comments included — for callers that must see `pin` (M-c). `read().entries` is the
   * stripped view everything else (prompt, tool output, distillation prompt) uses.
   */
  entriesRaw(scope: MemoryScope, bot: BotConfig): string[] {
    return splitEntries(this.read(scope, bot).text);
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

    // Work on the raw entries: they carry the metadata comment (M-c), which must survive every write.
    let entries = splitEntries(current.text);
    if (op.action === 'add') {
      const next = sanitizeEntryContent(content);
      if (!next) return { ok: false, message: '内容为空', view: current };
      if (entries.some((entry) => entryBody(entry) === next)) {
        return { ok: true, message: '这条记忆已存在，未重复写入。', view: current };
      }
      // 02-spec §6: past 80%, a non-UI `add` merges instead of growing the file. `ui` may add up to the hard limit.
      if (actor.source !== 'ui' && entries.length > 0 && current.used >= Math.floor(current.limit * CAPACITY_REPLACE_ONLY_RATIO)) {
        return {
          ok: false,
          message:
            `已用 ${current.used}/${current.limit}（≥${Math.round(CAPACITY_REPLACE_ONLY_RATIO * 100)}%）：` +
            '新增被拒绝。请先用 replace 合并同主题的已有条目，或先把细节写进主题文件（memory_files）再删掉被合并的条目。',
          view: current,
        };
      }
      entries.push(composeEntry(next, metaForWrite({ source: actor.source, userText: actor.userText, pin: actor.pin })));
    } else if (op.action === 'replace') {
      const next = sanitizeEntryContent(content);
      if (!next) return { ok: false, message: '内容为空', view: current };
      const matches = matchEntries(entries, op.oldText);
      if (matches.length === 0) {
        return { ok: false, message: `没有找到包含「${op.oldText}」的条目。现有条目：\n${listedBodies(entries)}`, view: current };
      }
      if (matches.length > 1) {
        return { ok: false, message: `「${op.oldText}」匹配到 ${matches.length} 条，请给更长的唯一片段：\n${listedBodies(matches)}`, view: current };
      }
      const target = matches[0]!;
      if (entryBody(target) === next) {
        return { ok: true, message: '这条记忆内容未变化，未重复写入。', view: current };
      }
      // A rewrite keeps its pin: the fact is the same fact, and only the user can lift that (M-c).
      const replacement = composeEntry(next, metaForWrite({ source: actor.source, userText: actor.userText, existing: entryMeta(target) }));
      entries = dedupeByBody(entries.map((entry) => (entry === target ? replacement : entry)));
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

    this.persist(scope, bot, current.text, nextText, op.action, actor, journalNote(op, entries));
    const view = this.read(scope, bot);
    return { ok: true, message: `${op.action} 已写入（${view.used}/${view.limit} 字符）。`, view };
  }

  /**
   * UI edits replace the whole file. Metadata (M-c) is carried over per entry: an entry whose *body* is unchanged
   * keeps its old comment — above all its `pin` — so one save in the UI cannot silently unpin a fact. New or
   * edited entries are written as `src:ui pin`, because the person editing is the user.
   */
  replaceAll(scope: MemoryScope, text: string, bot: BotConfig, actor: MemoryActor): MemoryResult {
    const current = this.read(scope, bot);
    const nextText = composeText(this.carryOverMeta(current.text, text), extractTopicsSection(text));
    const nextUsed = bodyLength(nextText);
    if (nextUsed > current.limit) {
      return { ok: false, message: `超过上限：${nextUsed}/${current.limit}`, view: current };
    }
    const secret = SECRET_PATTERNS.find(({ pattern }) => pattern.test(text));
    if (secret) return { ok: false, message: `拒绝写入：内容看起来包含 ${secret.name}。`, view: current };
    this.persist(scope, bot, current.text, nextText, 'edit', actor, `记忆 edit：整篇保存（${splitEntries(nextText).length} 条）`);
    this.syncTopicIndexByOwner(scope, this.ownerFor(scope, bot));
    return { ok: true, message: '已保存。', view: this.read(scope, bot) };
  }

  /**
   * Pair each submitted entry with the raw entry it came from, by body. Unchanged bodies keep their comment; the rest
   * get a fresh `src:ui pin` one. Bodies are de-duplicated only when the old file had no duplicate either.
   */
  private carryOverMeta(currentText: string, nextText: string): string[] {
    const available = splitEntries(currentText);
    const out: string[] = [];
    for (const raw of splitEntries(nextText)) {
      const body = entryBody(raw);
      if (!body) continue;
      const index = available.findIndex((entry) => entryBody(entry) === body);
      if (index >= 0) {
        out.push(available.splice(index, 1)[0]!);
        continue;
      }
      out.push(composeEntry(body, metaForWrite({ source: 'ui' })));
    }
    return out;
  }

  private persist(
    scope: MemoryScope,
    bot: BotConfig,
    before: string,
    after: string,
    op: string,
    actor: MemoryActor,
    note = '',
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
    // M-d: the journal line rides on a *successful* L1 write — never on a rejected one, never a second time for an
    // "already exists" add (that path returns before `persist`). A failed append logs and changes nothing here.
    if (note) appendJournalLine({ botId: bot.id, text: note, src: actor.source });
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
/**
 * Entry content as written by a person or a model: no comments at all. A `<!-- … -->` in the body would either
 * disappear from the prompt (metadata stripping) or survive as markup, so the writer removes them all and then adds
 * exactly one of its own.
 */
function sanitizeEntryContent(text: string): string {
  return text.replace(/<!--[\s\S]*?-->/g, '').replace(/\n+§\n+/g, '\n').trim();
}

/** Today's metadata for one write: `m` is the UTC day, `src` who wrote it, `pin` the "do not touch" flag (M-c). */
function metaForWrite(input: {
  source: MemoryActor['source'];
  userText?: string;
  pin?: boolean;
  existing?: EntryMeta;
}): EntryMeta {
  const asked =
    input.pin === true || input.source === 'ui' || (input.source === 'tool' && PIN_REQUEST.test(input.userText ?? ''));
  return { m: utcDay(), src: input.source, pin: asked || input.existing?.pin === true };
}

function composeEntry(body: string, meta: EntryMeta): string {
  const flags = [`m:${meta.m}`, `src:${meta.src}`];
  if (meta.pin) flags.push('pin');
  return `${body} <!-- ${flags.join(' ')} -->`;
}

function listedBodies(entries: readonly string[]): string {
  return entries.map((entry, index) => `${index + 1}. ${entryBody(entry)}`).join('\n');
}

/** The one line a successful L1 write contributes to the Bot's journal (M-d). */
function journalNote(op: MemoryOp, entries: readonly string[]): string {
  if (op.action === 'remove') return `记忆 remove：${entryBody(op.oldText)}`;
  if (op.action === 'replace') return `记忆 replace：${entryBody(op.content)}`;
  if (op.action === 'add') return `记忆 add：${entryBody(entries[entries.length - 1] ?? op.content)}`;
  return '';
}

function dedupeByBody(entries: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of entries) {
    const body = entryBody(entry);
    if (seen.has(body)) continue;
    seen.add(body);
    out.push(entry);
  }
  return out;
}

/**
 * Exact full-entry match wins over substring `includes`: when an existing entry happens to be a substring of a
 * longer entry, passing its verbatim text (e.g. mapped from a 1-based review index) still targets it uniquely.
 * Matching is on the **body**: a caller quoting the entry never has to know about the metadata comment (M-c).
 */
function matchEntries(entries: readonly string[], oldText: string): string[] {
  const needle = entryBody(oldText);
  if (!needle) return [];
  const exact = entries.filter((entry) => entry === oldText || entryBody(entry) === needle);
  if (exact.length === 1) return exact;
  return entries.filter((entry) => entryBody(entry).includes(needle));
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

/**
 * The size that counts against the limit: entries only — not the topic index, not the metadata comment (M-c).
 * Adding a comment therefore never moves a bot closer to its ceiling, and `(used/limit)` stays comparable.
 */
export function bodyLength(text: string): number {
  return stripEntryMeta(text.replace(/\n*<!-- topics -->[\s\S]*$/, '')).length;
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
