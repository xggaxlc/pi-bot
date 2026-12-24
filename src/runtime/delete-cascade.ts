/**
 * R-17 段 2（D204）：「删 Bot 时连同对话一起删」到底删什么。规格见
 * remaining-work-plan §10.2，拍板见 D195 第 3 条。
 *
 * **两种口径，按「这张表是不是账本」分**：
 *
 * 1. **`bot.db` 的账本侧（`thread_index` / `work_items`）= 标记位，不物理删**。这两张表记的是「谁在什么时候
 *    跟谁干了什么」，是审计与用量归因的源；删行等于把历史抹掉，而它们的正文（对话）在 `runtime.db` 里。
 *    `purged_at` 是唯一判据：`0` = 没清过，非零 = 清理时间（epoch ms）。
 * 2. **`runtime.db` 的正文侧 = 物理删**。理由写在 {@link purgeRuntimeConversations} 的头注里：依赖库没有
 *    `deleteConversation`，也没有任何「可见性」列，标记位在那一侧表达不了「已删」。
 *
 * **哪些会话算「这个 Bot 的」**（§10.2 的实测坑，写错就会漏删或删错）：
 *
 * - `bot.db` 的 `thread_index.bot_id = ?`（dm + 工单会话 + routine 会话都在里面）；
 * - `bot.db` 的 `work_items.session_conversation_id` / `executor_dm_id`，条件是 `executor_bot_id = ?`；
 * - 再向 `runtime.db` 的 `conversations.owner_conversation_id` 求一次闭包（派单方的 dm 拥有一只工单会话，
 *   但那只工单会话的 owner 是**派单方**，所以闭包只会往下长，不会牵走别人的 dm）。
 *
 * **不能**在 `conversations` 上找 `bot_id`：那张表只有 `id / owner_conversation_id / owner_task_id / record`
 * ——`WHERE bot_id = ?` 会直接报 `no such column`。这是本段最贵的一条实测结论。
 */
import { DatabaseSync } from 'node:sqlite';
import { createLogger } from '../log.js';
import { THREAD_INDEX_TABLE } from '../db/thread-index.js';

const log = createLogger('delete-cascade');

/**
 * 「这个会话不在库里」——pi-durable 对已删会话的读给的是 `StorageRequestError: Unknown conversation: N`。
 *
 * 删掉行之后，**本进程**还可能踩到它：`CachedStorage` 缓存 conversation 记录，而依赖库既没有删除 API、
 * 缓存也没有失效入口，所以 `conversation(id)` 先还给得出手，读到 entries / live 才「不认识」。重启之后
 * 连 `conversation()` 都拿不到。两条路要给同一个答案：这个会话没有正文 —— 所以读路径在拿到这个错时
 * 返回「空」，**别的**错误（库打不开、超时）继续抛。
 *
 * 按 `name` 判而不是 `instanceof`：这个类不在包根导出里，`name` 是它在 dist 里稳定的身份。
 */
export function isUnknownConversation(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.name === 'StorageRequestError' &&
    error.message.startsWith('Unknown conversation')
  );
}

/** 一页 `IN (...)` 的参数上限。SQLite 的上限是 32766，取小值让语句文本与计划都稳定。 */
const ID_CHUNK = 400;

/** 一次 `IN (...)` 里最多绑多少个值。 */
function chunkIds(ids: readonly number[]): number[][] {
  const pages: number[][] = [];
  for (let index = 0; index < ids.length; index += ID_CHUNK) pages.push(ids.slice(index, index + ID_CHUNK));
  return pages;
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => '?').join(', ');
}

type SqlValue = string | number;

/**
 * 跑一条带 `{ids}` 占位的语句（可以出现多次，每处绑同一批 id），按页绑定，返回累加的 `changes`。
 *
 * `prefix` / `suffix` 是 SQL 文本里排在这批 id 之前 / 之后的其他参数：占位符顺序就是绑定顺序，
 * 所以调用方必须让它们的位置与这里一致。
 */
function runWithIds(
  db: DatabaseSync,
  sql: string,
  ids: readonly number[],
  params: { prefix?: readonly SqlValue[]; suffix?: readonly SqlValue[] } = {},
): number {
  const occurrences = sql.split('{ids}').length - 1;
  if (occurrences === 0) throw new Error('runWithIds 的语句里没有 {ids} 占位符');
  let changes = 0;
  for (const page of chunkIds(ids)) {
    const text = sql.split('{ids}').join(placeholders(page.length));
    const bound: SqlValue[] = [...(params.prefix ?? [])];
    for (let index = 0; index < occurrences; index += 1) bound.push(...page);
    bound.push(...(params.suffix ?? []));
    changes += Number(db.prepare(text).run(...bound).changes ?? 0);
  }
  return changes;
}

/** 同 {@link runWithIds}，但读行。 */
function readWithIds<T>(
  db: DatabaseSync,
  sql: string,
  ids: readonly number[],
  params: { prefix?: readonly SqlValue[]; suffix?: readonly SqlValue[] } = {},
): T[] {
  const occurrences = sql.split('{ids}').length - 1;
  if (occurrences === 0) throw new Error('readWithIds 的语句里没有 {ids} 占位符');
  const rows: T[] = [];
  for (const page of chunkIds(ids)) {
    const text = sql.split('{ids}').join(placeholders(page.length));
    const bound: SqlValue[] = [...(params.prefix ?? [])];
    for (let index = 0; index < occurrences; index += 1) bound.push(...page);
    bound.push(...(params.suffix ?? []));
    rows.push(...(db.prepare(text).all(...bound) as unknown as T[]));
  }
  return rows;
}

/** 一个 Bot 的会话集，以及它是从哪几路找来的（日志 / 回执要说清「凭什么删这些」）。 */
export interface BotConversationSet {
  conversationIds: string[];
  fromThreadIndex: number;
  fromWorkItems: number;
}

export interface BotConversationQuery {
  /**
   * 只收 `created_at < before` 的行（回收站过期清理用）。
   *
   * 注意：单靠 `created_at < deletedAt` **不能**保证归属隔离——升级前允许同 ID 在回收站时重建，
   * 新实例会复用创建时间早于旧删除时间的 DM 会话（并往里继续写消息），也可能共用旧的 webhook 等行。
   * 调用方（`RetentionService.applyTrashRetention`）必须在同 ID 不存在存活 Bot 且没有更新的回收站条目时
   * 才允许执行清理；这里保留上界只用于普通单条目 / 末条目过期时的常规边界。
   */
  createdBefore?: number;
}

/**
 * 「这个 Bot 的会话」= `thread_index.bot_id = ?` ∪ `work_items` 里它执行过的会话。
 *
 * 标记过的 `thread_index` 行也算（幂等重跑要能再算一遍）；`work_items` 只看它**执行**的，
 * 不看它**派出去**的——派给别人的工单，会话是别人的，删掉会把另一只 Bot 的历史挖掉。
 */
export function botConversationIds(db: DatabaseSync, botId: string, query: BotConversationQuery = {}): BotConversationSet {
  const cutoff = query.createdBefore;
  const threads = (
    cutoff === undefined
      ? db.prepare(`SELECT conversation_id AS id FROM ${THREAD_INDEX_TABLE} WHERE bot_id = ?`).all(botId)
      : db.prepare(`SELECT conversation_id AS id FROM ${THREAD_INDEX_TABLE} WHERE bot_id = ? AND created_at < ?`).all(botId, cutoff)
  ) as { id?: unknown }[];
  const items = (
    cutoff === undefined
      ? db
          .prepare(
            `SELECT session_conversation_id AS sessionId, executor_dm_id AS dmId FROM work_items
             WHERE executor_bot_id = ?`,
          )
          .all(botId)
      : db
          .prepare(
            `SELECT session_conversation_id AS sessionId, executor_dm_id AS dmId FROM work_items
             WHERE executor_bot_id = ? AND created_at < ?`,
          )
          .all(botId, cutoff)
  ) as { sessionId?: unknown; dmId?: unknown }[];

  const ids = new Set<string>();
  for (const row of threads) {
    const id = String(row.id ?? '').trim();
    if (id) ids.add(id);
  }
  let fromWorkItems = 0;
  for (const row of items) {
    for (const value of [row.sessionId, row.dmId]) {
      const id = String(value ?? '').trim();
      if (!id || ids.has(id)) continue;
      // 空串是「没有工单会话」，NULL / '' 都不算一路来源。
      ids.add(id);
      fromWorkItems += 1;
    }
  }
  return { conversationIds: [...ids].sort((a, b) => Number(a) - Number(b)), fromThreadIndex: threads.length, fromWorkItems };
}

export interface MarkWorkItemsOptions {
  botId: string;
  conversationIds: readonly string[];
  /** 清理时间（epoch ms），写进 `purged_at`。 */
  at: number;
  /** 只标记 `created_at < createdBefore` 的行（同 {@link BotConversationQuery}）。 */
  createdBefore?: number;
}

/**
 * 给这个 Bot 的 `work_items` 打标记（**不删行**，账本要留）。返回改动的行数。
 *
 * 条件：`executor_bot_id = ?`，或者这一行的会话 / 执行者 dm 落在被清掉的会话集里。已经标记过的行不动
 * （`purged_at = 0`），所以重试不会把清理时间改晚。
 *
 * **不碰 `owner_bot_id = ?` 那一半**：那只工单是派给别人的，会话与看板历史都属于别人；这只 Bot 只是派单方。
 */
export function markWorkItemsPurged(db: DatabaseSync, options: MarkWorkItemsOptions): number {
  const ids = options.conversationIds.map((id) => Number(id)).filter((id) => Number.isFinite(id) && id > 0);
  const cutoffSql = options.createdBefore === undefined ? '' : ' AND created_at < ?';
  const suffix = options.createdBefore === undefined ? [] : [options.createdBefore];
  const prefix: SqlValue[] = [options.at, options.botId];
  const sessionSql = ids.length === 0 ? '' : ' OR session_conversation_id IN ({ids}) OR executor_dm_id IN ({ids})';
  const sql = `UPDATE work_items SET purged_at = ?
     WHERE purged_at = 0
       AND (executor_bot_id = ?${sessionSql})${cutoffSql}`;
  // 一个会话 id 都没有（`work_items` 全是空的、`thread_index` 也没行）时不拼 `IN ()`——那是语法错误。
  if (ids.length === 0) return Number(db.prepare(sql).run(...prefix, ...suffix).changes ?? 0);
  return runWithIds(db, sql, ids, { prefix, suffix });
}

/**
 * 一次「删 Bot 级联」的完整回执。路由把它整个塞进响应的 `purge` 字段，回收站过期清理用它判 `deferred`。
 *
 * 数字都是**真的动了多少行**，不是「扫到多少条」：重试时标记与 DELETE 都会变成 0，这正说明「已经清过了」。
 */
export interface BotPurgeResult {
  botId: string;
  /** 清理时刻（epoch ms）。与 `purged_at` / 日志里的是同一个数。 */
  at: number;
  /** 算出来的会话集（`thread_index` ∪ `work_items`，升序）。 */
  conversationIds: string[];
  /** 其中来自 `thread_index` 的行数。 */
  fromThreadIndex: number;
  /** 其中来自 `work_items` 的会话数。 */
  fromWorkItems: number;
  /** `thread_index` 被标记的行数。 */
  threadIndexRows: number;
  /** 从 `app.thread-index` 文档里摘掉的条目数。 */
  threadIndexEntries: number;
  /** `work_items` 被标记的行数。 */
  workItems: number;
  /** `runtime.db` 那一侧（物理删）的明细。 */
  runtime: RuntimePurgeResult;
}

export interface RuntimePurgeResult {
  /** 真的删掉的会话 id（升序）—— 调用方拿它摘订阅 / 召回索引。 */
  conversationIds: string[];
  /** 有条 durable task 还没到终态的会话：这一轮不删，下一轮再试。 */
  deferred: string[];
  conversations: number;
  entries: number;
  submissions: number;
  tasks: number;
  documents: number;
  documentRevisions: number;
}

export interface RuntimePurgeOptions {
  /** `runtime.db` 的路径（`PATHS.runtimeDb`）。**另开一条连接**：harness 没有删会话的 API。 */
  file: string;
  /** 起点会话 id（{@link botConversationIds} 的结果）。`owner_conversation_id` 的闭包在函数内部求。 */
  conversationIds: readonly string[];
  /**
   * 事务里、真正 DELETE 之前回调一次（拿到**确定要删**的会话 id）。
   *
   * 平台用它把订阅摘掉：同步操作，而且必须在正文消失之前做完（`watch.stop()` 会读会话）。召回索引不在
   * 这里摘——由调用方在 COMMIT 之后处理，事务回滚时不会留下没有正文对应索引的会话。
   */
  beforeDelete?: (victims: readonly string[]) => void;
  /** SQLite 锁等待上限（毫秒），默认 5000。异步入口内部以 0 尝试并让出事件循环重试，避免单线程自死锁。 */
  busyTimeoutMs?: number;
}

function isSqliteBusyError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const e = error as { errcode?: unknown; message?: unknown };
  if (e.errcode === 5 || e.errcode === 6) return true;
  return typeof e.message === 'string' && /database is locked|database table is locked/i.test(e.message);
}

/**
 * 物理删掉这些会话在 `runtime.db` 里的全部行：`conversations` / `entries` / `submissions` / `tasks` /
 * `documents`（+ `documentRevisions`）。
 *
 * **为什么是物理删而不是标记位**：`runtime.db` 是 pi-durable 的私有 schema，读路径（`storage.conversation()`、
 * `scanConversations`、entries 扫描、`usage()`）全部按 id 直读，没有任何一列参与「可见性」；我们在这张表上
 * 加一列，只有我们自己的代码会读它，而正文的读者是依赖库。所以「标记」在那一侧等于「没删」——
 * `GET /api/threads/<id>` 照旧返回正文。勾了这个参数的语义就是正文消失，只能真删。
 *
 * 三道闸，都是为了「在活着的进程里删依赖库的行」这件事不闯祸：
 *
 * 1. **只删没有未终态 durable task 的会话**（`tasks.status <> 'terminal'`）：还在跑的轮次不受影响，
 *    它们连同行一起进 `deferred`，下一次清理再试。
 * 2. **一条连接、一个 `BEGIN IMMEDIATE` 事务**：删一半崩掉不会留下「entries 没了但 conversations 还在」。
 *    连接自带 5s `busy_timeout`，与 `bot.db` 的 `BUSY_TIMEOUT_MS` 同口径。
 * 3. **不动 `record_ids` / `durable_metadata.next_id`**：那是依赖库的 id 分配账本，`next_id` 单调递增，
 *    留着孤儿行只会让它继续往前发号（不会重用 id）；删它反而是在替依赖库改内部状态。
 *
 * **已知的残余（本进程内）**：pi-durable 的 `CachedStorage` 会缓存 conversation 记录，而它没有删除 API、
 * 缓存也没有失效入口。所以行删掉之后，**当前进程**的 `conversation(id)` 可能还返回旧记录，直到重启。
 * 这不影响结论：磁盘上没有正文了（另开连接 / 重启后都验过），侧栏与 dm 查找都走我们自己的
 * `thread_index`（已标记），重建也不会接回旧对话。读路径拿到 `Unknown conversation` 时按「没有正文」
 * 处理（{@link isUnknownConversation}），所以也不会 500。
 */
export function purgeRuntimeConversations(options: RuntimePurgeOptions): RuntimePurgeResult {
  const result: RuntimePurgeResult = {
    conversationIds: [],
    deferred: [],
    conversations: 0,
    entries: 0,
    submissions: 0,
    tasks: 0,
    documents: 0,
    documentRevisions: 0,
  };
  const seeds = options.conversationIds
    .map((id) => Number(id))
    .filter((id) => Number.isFinite(id) && id > 0);
  if (seeds.length === 0) return result;

  const busyTimeoutMs =
    typeof options.busyTimeoutMs === 'number' && Number.isFinite(options.busyTimeoutMs)
      ? Math.max(0, Math.floor(options.busyTimeoutMs))
      : 5000;
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(options.file);
  } catch (error) {
    // 打不开就抛：调用方要能看见「正文没删」，不能默默当成功。
    throw new Error(`打不开 runtime.db（${options.file}）：${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
    db.exec('BEGIN IMMEDIATE');
    try {
      const closure = expandOwnedConversations(db, [...new Set(seeds)]);
      const busy = new Set(
        readWithIds<{ id: unknown }>(
          db,
          "SELECT DISTINCT conversation_id AS id FROM tasks WHERE status <> 'terminal' AND conversation_id IN ({ids})",
          closure,
        ).map((row) => Number(row.id)),
      );
      const victims = closure.filter((id) => !busy.has(id));
      result.deferred = [...busy].sort((a, b) => a - b).map(String);
      if (victims.length > 0) {
        options.beforeDelete?.(victims.map(String));
        // 任务作用域的文档按 task id 收，会话作用域的按会话 id 收；两个 scope 的 owner_id 是两种 id。
        const taskIds = readWithIds<{ id: unknown }>(db, 'SELECT id FROM tasks WHERE conversation_id IN ({ids})', victims).map(
          (row) => Number(row.id),
        );
        if (taskIds.length > 0) {
          result.documentRevisions += runWithIds(
            db,
            "DELETE FROM document_revisions WHERE document_id IN (SELECT id FROM documents WHERE scope_kind = 'task' AND owner_id IN ({ids}))",
            taskIds,
          );
          result.documents += runWithIds(
            db,
            "DELETE FROM documents WHERE scope_kind = 'task' AND owner_id IN ({ids})",
            taskIds,
          );
        }
        result.documentRevisions += runWithIds(
          db,
          "DELETE FROM document_revisions WHERE document_id IN (SELECT id FROM documents WHERE scope_kind = 'conversation' AND owner_id IN ({ids}))",
          victims,
        );
        result.documents += runWithIds(
          db,
          "DELETE FROM documents WHERE scope_kind = 'conversation' AND owner_id IN ({ids})",
          victims,
        );
        result.entries += runWithIds(db, 'DELETE FROM entries WHERE conversation_id IN ({ids})', victims);
        result.submissions += runWithIds(db, 'DELETE FROM submissions WHERE conversation_id IN ({ids})', victims);
        result.tasks += runWithIds(db, 'DELETE FROM tasks WHERE conversation_id IN ({ids})', victims);
        result.conversations += runWithIds(db, 'DELETE FROM conversations WHERE id IN ({ids})', victims);
        result.conversationIds = victims.map(String);
      }
      db.exec('COMMIT');
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        /* 事务已经不在 */
      }
      throw error;
    }
  } finally {
    try {
      db.close();
    } catch (error) {
      log.warn('runtime.db 清理连接关闭失败', error);
    }
  }
  if (result.conversationIds.length > 0) {
    log.info(
      `清理 runtime.db：${result.conversationIds.length} 个会话、${result.entries} 条正文、` +
        `${result.documents} 份文档、${result.tasks} 个任务、${result.submissions} 个提交` +
        (result.deferred.length > 0 ? `；${result.deferred.length} 个会话还有轮次在跑，留到下一轮` : ''),
    );
  }
  return result;
}

/**
 * 异步版 {@link purgeRuntimeConversations}：在同进程与 `pi-durable` 的异步 `NodeSqliteDatabase.transaction()`
 * 共享 `runtime.db` 时，不能靠同步 `PRAGMA busy_timeout` 阻塞事件循环（会卡住同线程正在 `await` 的 durable 事务
 * 导致单线程自死锁）。这里每次以 `busyTimeoutMs: 0` 尝试 `BEGIN IMMEDIATE`，遇锁立刻让出事件循环退避重试。
 */
export async function purgeRuntimeConversationsAsync(options: RuntimePurgeOptions): Promise<RuntimePurgeResult> {
  const maxWaitMs =
    typeof options.busyTimeoutMs === 'number' && Number.isFinite(options.busyTimeoutMs)
      ? Math.max(0, Math.floor(options.busyTimeoutMs))
      : 5000;
  const deadline = Date.now() + maxWaitMs;
  let delayMs = 5;
  for (;;) {
    try {
      return purgeRuntimeConversations({ ...options, busyTimeoutMs: 0 });
    } catch (error) {
      if (!isSqliteBusyError(error) || Date.now() >= deadline) {
        throw error;
      }
      const remaining = deadline - Date.now();
      await new Promise<void>((resolve) => setTimeout(resolve, Math.min(delayMs, Math.max(1, remaining))));
      delayMs = Math.min(delayMs * 2, 50);
    }
  }
}

/**
 * 起点会话 + 它们拥有的会话（`owner_conversation_id`），升序。
 *
 * 深度上限 8：实际只有「dm → 工单会话」这一层，给上限是防数据坏了成环时无限跑。
 */
function expandOwnedConversations(db: DatabaseSync, seeds: readonly number[]): number[] {
  const seen = new Set<number>(seeds);
  let frontier = [...seeds];
  for (let depth = 0; frontier.length > 0 && depth < 8; depth += 1) {
    const rows = readWithIds<{ id: unknown }>(
      db,
      'SELECT id FROM conversations WHERE owner_conversation_id IN ({ids})',
      frontier,
    );
    const next: number[] = [];
    for (const row of rows) {
      const id = Number(row.id);
      if (!Number.isFinite(id) || seen.has(id)) continue;
      seen.add(id);
      next.push(id);
    }
    frontier = next;
  }
  return [...seen].sort((a, b) => a - b);
}
