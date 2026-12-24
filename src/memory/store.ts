import fs from 'node:fs';
import path from 'node:path';
import { PATHS, botMemoryDir } from '../config.js';
import { readText, writeTextAtomic } from '../util/files.js';
import { applyLedgerOp } from './ledger.js';
import { undoRefusal } from './undo-guard.js';
import type { MemoryDb } from './db.js';
import type { BotConfig } from '../domain/types.js';
import type { MemoryProvider } from './provider.js';
import { appendJournalLine, utcDay } from './journal.js';
import {
  CAPACITY_REPLACE_ONLY_PCT,
  CAPACITY_REPLACE_ONLY_RATIO,
  ENTRY_META_SOURCE,
  MEMORY_LIMITS,
  PIN_REQUEST,
  type EntryMeta,
  type MemoryActor,
  type MemoryEvent,
  type MemoryLimits,
  type MemoryOp,
  type MemoryResult,
  type MemoryScope,
  type MemoryView,
  type MemoryWriteNotice,
} from '../contracts/memory.js';

export {
  CAPACITY_REPLACE_ONLY_RATIO,
  ENTRY_META_SOURCE,
  MEMORY_LIMITS,
  PIN_REQUEST,
  type EntryMeta,
  type MemoryActor,
  type MemoryEvent,
  type MemoryLimits,
  type MemoryOp,
  type MemoryResult,
  type MemoryScope,
  type MemoryView,
  type MemoryWriteNotice,
};

/**
 * Ops that carry a before/after pair and may be undone. `edit` is the whole-file save (`replaceAll`, what
 * `PUT /memory` and the UI write); `topic:*` / `topic-delete:*` mutate L3 topic files; `search` is an audit row
 * (D46) with empty before/after, so undoing it would blank the file it points at (D47 keeps it out).
 */
const UNDOABLE_OPS = new Set(['add', 'replace', 'remove', 'edit']);

export function isUndoableMemoryOp(op: string): boolean {
  return UNDOABLE_OPS.has(op) || op.startsWith('topic:') || op.startsWith('topic-delete:');
}

const ENTRY_SEPARATOR = '\n§\n';
/** 判「这条撤销过没有」时往回看多少条账本（`undo` 只可能出现在被撤销事件之后）。 */
const UNDO_LEDGER_SCAN = 500;
const TOPICS_MARKER = '<!-- topics -->';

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

  /** Injected by `Platform`; absent in bare `new MemoryStore(db)` constructions (tests, reindex tools). */
  private writeListener: ((notice: MemoryWriteNotice) => void) | null = null;

  /**
   * 正在进行的写入：谁写的（`writeStack` 栈顶），以及这次写入到底动没动过记忆文件（`writeDirty`）。
   *
   * #643：`memory` 事件不再由每个写入口手写 `notifyWrite` —— 漏一处不会编译失败，只是那个入口写完记忆后
   * 界面不刷新（静默退化）。现在 `withWriteNotice` 是唯一的发布点，它问的是 `writeMemoryFile` /
   * `removeMemoryFile`（仅有的两个改记忆文件的地方）留下的这笔账。
   */
  private writeStack: { scope: MemoryScope; owner: string }[] = [];

  /** 只用最外层写入持有它：收敛成「一次调用 = 每个 (scope, owner) 最多一条」。 */
  private writeDirty: Map<string, { scope: MemoryScope; owner: string }> | null = null;

  setProvider(provider: MemoryProvider | null): void {
    this.providerImpl = provider;
  }

  setLimitResolver(resolveLimits: (bot: BotConfig) => MemoryLimits): void {
    this.resolveLimits = resolveLimits;
  }

  /**
   * 一次**成功**写入之后回调一次（注入方是 `Platform`，它把回调变成 SSE 上的 `memory` 事件）。
   * 失败 / 超上限 / 重复 add 都不回调 —— 那些写入没有落盘，读侧重取也只会拿到同一份。
   * 未注入时是 no-op（`new MemoryStore(db)` 的裸用法不受影响），回调里抛错也不会让写入失败。
   */
  setWriteListener(listener: ((notice: MemoryWriteNotice) => void) | null): void {
    this.writeListener = listener;
  }

  /**
   * One memory write in flight — and the **only** place a `memory` notice is published (#643).
   *
   * 每个写入口（`apply` / `replaceAll` / `undo` / `writeTopic` / `deleteTopic`）都把正文交给它，于是通知不再
   * 依赖「记得调一下」：`fn` 正常返回时，凡是真的动过记忆文件的 (scope, owner) 各发**恰好一条**；被拒绝、早退、
   * 抛错都是零条 —— 这与重构前「通知是写路径的最后一句」逐字同口径（没落盘就没有可重取的新内容）。
   *
   * 嵌套共用最外层的发布时机、按 (scope, owner) 去重，所以：
   * - `persist` 的 provider 回调里再写同一份记忆，不会变成两条（外层的写已经算作这条通知）；
   * - 换个 scope 再写（比如整理记忆时先写 topic 再改 L1）按各自的 scope 各一条，语义与手写时一致。
   *
   * `owner` 与 `ownerFor()` 同口径：bot scope 是 bot id，共享记忆是 `'global'`。
   */
  private withWriteNotice<T>(scope: MemoryScope, owner: string, fn: () => T): T {
    const outermost = this.writeDirty === null;
    if (outermost) this.writeDirty = new Map();
    this.writeStack.push({ scope, owner });
    try {
      const result = fn();
      // 只在**正常返回**时发布：重构前通知是各个写路径的最后一句，中途抛错就发不出去，这里保持同一口径。
      if (outermost) this.publishWriteNotices();
      return result;
    } finally {
      this.writeStack.pop();
      if (outermost) this.writeDirty = null;
    }
  }

  /**
   * 最外层写入收尾：每个真的动过记忆文件的 (scope, owner) 各一条。
   *
   * 遍历前先把账本**交出去**（`writeDirty = null`），于是监听器回调里再写记忆时，那次写入会看到「没有在途
   * 写入」而自己成为最外层、自己发布 —— 这正是重构前的行为（通知是每个写路径的最后一句，重入写入照发一条）。
   * 本函数继续遍历交出去的这份快照，不会漏发。今天没有这种接法（`writeListener` 只发 SSE），但少了这一步
   * 重入写入的通知会被静默吞掉，属于重构不该改变的行为。
   */
  private publishWriteNotices(): void {
    const dirty = this.writeDirty;
    if (!dirty) return;
    // 交账本：异步回调 / 重入写入从这里开始算「最外层」，自己的写入自己发。
    this.writeDirty = null;
    for (const written of dirty.values()) this.notifyWrite(written.scope, written.owner);
  }

  /** The only way a memory file is written — and it also books the enclosing write as landed. */
  private writeMemoryFile(file: string, text: string): void {
    writeTextAtomic(file, text);
    this.markLanded();
  }

  /** The only way a memory file is removed (a topic file, and undoing its creation). */
  private removeMemoryFile(file: string): void {
    fs.rmSync(file);
    this.markLanded();
  }

  private markLanded(): void {
    if (!this.writeDirty) return;
    const current = this.writeStack[this.writeStack.length - 1];
    if (!current) return;
    this.writeDirty.set(`${current.scope}\u0000${current.owner}`, current);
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
    return this.withWriteNotice(scope, this.ownerFor(scope, bot), () => this.applyInner(scope, op, bot, actor));
  }

  private applyInner(scope: MemoryScope, op: MemoryOp, bot: BotConfig, actor: MemoryActor): MemoryResult {
    // `history` / `undo` 不是「写一条记忆」：前者一个字节都不改（`withWriteNotice` 只在真写过文件时才发通知，
    // 所以它自然不发），后者只撤本作用域的记录（换了作用域直接报错，见 `store.undo`）。调度细节在 `ledger.ts`。
    if (op.action === 'history' || op.action === 'undo') return applyLedgerOp(this, op, scope, bot, actor);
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
        const candidates = topLongestEntriesSummary(entries);
        return {
          ok: false,
          message:
            `已用 ${current.used}/${current.limit}（≥${CAPACITY_REPLACE_ONLY_PCT}%）：` +
            '新增被拒绝。请先用 replace 合并同主题的已有条目，或先把细节写进主题文件（memory_files）再删掉被合并的条目。' +
            (candidates ? `\n可优先合并/精简的最长条目：\n${candidates}` : ''),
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
    return this.withWriteNotice(scope, this.ownerFor(scope, bot), () => this.replaceAllInner(scope, text, bot, actor));
  }

  private replaceAllInner(scope: MemoryScope, text: string, bot: BotConfig, actor: MemoryActor): MemoryResult {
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
    this.writeMemoryFile(file, after);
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

  /**
   * Tell whoever listens (SSE) that this scope's memory moved. Never lets a listener break the write itself.
   * `botId` is only passed for `bot` scope: shared memory (`owner === 'global'`) concerns every connection.
   *
   * 只有 `withWriteNotice` 调它。写入口里手写一句 `this.notifyWrite(...)` 就是 #643 要防的静默退化：
   * 漏掉不会编译失败，只是那个入口写完记忆后界面不刷新。
   */
  private notifyWrite(scope: MemoryScope, owner: string): void {
    const listener = this.writeListener;
    if (!listener) return;
    const notice: MemoryWriteNotice = scope === 'user' ? { scope } : { scope, botId: owner };
    if (notice.scope === 'bot' && !notice.botId) return;
    try {
      listener(notice);
    } catch {
      /* a broken listener must not turn a successful write into a failed one */
    }
  }

  history(scope: MemoryScope, bot: BotConfig, limit = 30): MemoryEvent[] {
    return this.db.events(scope, this.ownerFor(scope, bot), limit);
  }

  /** Restore the value a change replaced. The undo itself is recorded as a new event. */
  undo(eventId: number, actor: MemoryActor, expectScope?: MemoryScope): { ok: boolean; message: string } {
    const event = this.db.event(eventId);
    // 撤销别的作用域要先按那个作用域过审批（`memory.write.user`）：审批按调用方传的 scope 判。UI 路由不传。
    if (expectScope !== undefined && event !== undefined && event.scope !== expectScope) {
      return { ok: false, message: `#${eventId} 属于 ${event.scope} 作用域，请显式传 scope="${event.scope}" 再撤销` };
    }
    if (!event) return { ok: false, message: `没有找到 #${eventId} 这条变更记录（用 action="history" 看最近的 eventId）` };
    // Only a write can be undone. A read (`op: 'search'`, D46) carries empty before/after by design, so
    // restoring it would blank the file it points at.
    if (!isUndoableMemoryOp(event.op)) {
      return { ok: false, message: `#${eventId} 是 ${event.op} 记录，不能撤销（只有写入类可撤销：add / replace / remove / edit / 主题文件）` };
    }
    const refusal = undoRefusal(event, this.db.events(event.scope, event.owner, UNDO_LEDGER_SCAN));
    if (refusal) return { ok: false, message: refusal };
    return this.withWriteNotice(event.scope, event.owner, () => this.undoInner(eventId, event, actor));
  }

  private undoInner(eventId: number, event: MemoryEvent, actor: MemoryActor): { ok: boolean; message: string } {
    if (event.op.startsWith('topic:') || event.op.startsWith('topic-delete:')) {
      const target = safeTopicName(event.op.replace(/^topic(?:-delete)?:/, ''));
      const topicDir = path.join(path.dirname(this.scopeFile(event.scope, event.owner)), 'topics');
      const topicFile = path.join(topicDir, target);
      if (event.before === '') {
        if (fs.existsSync(topicFile)) this.removeMemoryFile(topicFile);
        // 撤销已经成功了：文件被人先删掉也照样发一条（重构前就是如此，重取一次是幂等的）。
        else this.markLanded();
        this.db.deleteMemoryDoc({ scope: event.scope, owner: event.owner, path: topicFile });
      } else {
        this.writeMemoryFile(topicFile, event.before);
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
    this.writeMemoryFile(file, event.before);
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
    return this.withWriteNotice(scope, this.ownerFor(scope, bot), () =>
      this.writeTopicInner(scope, name, text, bot, actor),
    );
  }

  private writeTopicInner(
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
      return {
        ok: false,
        message: `主题文件单篇上限 ${limits.topicFile} 字符，当前 ${text.length}（超出 ${text.length - limits.topicFile} 字符）。请拆分为两个主题文件，或先精简后再写。`,
      };
    }
    const files = this.listTopicFiles(scope, bot);
    const target = safeTopicName(name);
    if (!files.includes(target) && files.length >= limits.maxTopics) {
      return { ok: false, message: `主题文件数量已达上限 ${limits.maxTopics}，请先合并或删除。` };
    }
    const owner = this.ownerFor(scope, bot);
    const file = path.join(this.topicsDir(scope, bot), target);
    const before = readText(file);
    this.writeMemoryFile(file, text);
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
    return this.withWriteNotice(scope, this.ownerFor(scope, bot), () => this.deleteTopicInner(scope, name, bot, actor));
  }

  private deleteTopicInner(
    scope: MemoryScope,
    name: string,
    bot: BotConfig,
    actor: MemoryActor,
  ): { ok: boolean; message: string } {
    const target = safeTopicName(name);
    const file = path.join(this.topicsDir(scope, bot), target);
    if (!fs.existsSync(file)) return { ok: false, message: '主题文件不存在' };
    const owner = this.ownerFor(scope, bot);
    const before = readText(file);
    this.removeMemoryFile(file);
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
    this.writeMemoryFile(file, next);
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
        this.db.upsertMemoryDoc({ scope, owner, path: full, text: readText(full) }, { skipIfUnchanged: true });
        count += 1;
      }
    };

    if (fs.existsSync(PATHS.user)) {
      this.db.upsertMemoryDoc(
        { scope: 'user', owner: 'global', path: PATHS.user, text: readText(PATHS.user) },
        { skipIfUnchanged: true },
      );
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

function topLongestEntriesSummary(entries: readonly string[], maxCount = 2): string {
  const parsed = entries.map((raw) => {
    const body = entryBody(raw);
    const pinned = entryMeta(raw)?.pin === true;
    return { body, length: body.length, pinned };
  });
  const nonPinned = parsed.filter((item) => !item.pinned);
  const candidates = nonPinned.length > 0 ? nonPinned : parsed;
  const top = [...candidates].sort((a, b) => b.length - a.length).slice(0, maxCount);
  return top
    .map((item, idx) => {
      const normalized = item.body.replace(/\s+/g, ' ');
      const preview = normalized.length > 40 ? `${normalized.slice(0, 40)}…` : normalized;
      return `${idx + 1}. (${item.length} 字${item.pinned ? ', pin' : ''}) ${preview}`;
    })
    .join('\n');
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
