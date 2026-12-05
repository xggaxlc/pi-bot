/**
 * P-b（D178）：线程索引从「一份 `app.thread-index` 文档 + 每次快照后 JS 过滤」改成 `bot.db` 的 `thread_index` 表。
 *
 * 规格 [03-spec-phase2-rest.md](../../docs/archive/refactor/03-spec-phase2-rest.md) §5。**这一模块只碰 `bot.db` 的
 * `thread_index`**：不碰 `runtime.db` 里的文档（写路径仍然在 harness 的 commit 里更新 `app.thread-index` 与
 * `app.thread`，见 `ThreadService`），也不碰订阅（`reindexThreads` 的 `subscribe` 那一刀归 M-f）。
 *
 * 为什么是表不是「按 Bot 切文档」（规格 §5 的取舍，结论照抄在这里，免得以后有人再提一次）：未读、重复 DM、
 * `chunks.bot_id` 回填都要跨 Bot 扫，切文档就变成 N 次快照，写放大只是从全局挪到最忙的那只 Bot。70 KiB 的
 * 索引不是瓶颈，330 路 UI 订阅才是——那件事不在这里。
 *
 * 三条口径：
 *
 * 1. **建表是幂等的**。旧代码不读这张表，`IF NOT EXISTS` 让每次 open 都是 no-op，回滚不会读错。
 *    （以后再改这张表的结构要 bump `BOT_DB_SCHEMA_VERSION`，规则见 `src/db.ts` 的同名常量注释。）
 *    老库第一次启动就在 `migrate()` 里补上，与 `work_items_trash` 同一条口径（D176）。
 * 2. **文档仍是权威，表是它的派生读模型**。写路径先提交文档，再写这张表；两次之间崩溃留下的差异由
 *    `ThreadService.reconcileThreadIndex()`（启动时一次）用文档补齐——**不扫 entries**，那是 336 行元数据
 *    而不是几十万条正文。
 * 3. **补齐用 upsert，不是 `INSERT OR IGNORE`**。差异只可能有两个方向：缺行，或者 `archived` 停在前一个值。
 *    后者会出事：一条已归档的旧 dm 在表里还是 `archived = 0`，`archiveDuplicateDmThreads()` 就会以为这只 Bot
 *    有两个活着的 dm，于是留下**最旧的那条**、归档**真正在用的那条**——侧栏少一个窗口。所以启动补齐要把文档
 *    的值写回去，而不是撞主键就跳过。反过来，**这里不删行**：文档读失败 / 被回滚时按「文档少了几条」删表，
 *    会把整个侧栏删空；孤儿行（只可能是 `kind = 'task'`，`hideLegacyTaskThreads()` 的崩溃窗口）在任何读路径
 *    上都看不见，下一次启动的 `hideLegacyTaskThreads()` 会顺手清掉。
 *
 * 4. **`purged_at`（R-17 段 2 / D204）不是「归档」**。删 Bot 时勾了「连同对话一起删」，行**留着但打标记**
 *    （`purged_at`，epoch ms，`0` = 没清过）：账本要留、可审计，而所有读路径一律当它不存在。
 *    它不能复用 `archived`：`archived` 是文档的派生值，启动补齐（第 3 条）会把文档里的值写回来，
 *    标记会被抹掉、那一行会「复活」。`purged_at` 故意不在 `UPSERT_SQL` 的赋值列表里——文档重写多少次
 *    都抹不掉它，这也是「同 id 重建不接回旧对话」在重启之后仍然成立的原因。
 */
import type { DatabaseSync } from 'node:sqlite';
import type { ThreadKind } from '../domain/types.js';
import { cachedPrepare } from '../util/db.js';

/** 表名。同库 `bot.db`：备份 / 恢复是一次 SQLite 事务，不是一次跨文件的搬目录。 */
export const THREAD_INDEX_TABLE = 'thread_index';

/** 一条线程索引行（列名与 `ThreadSummary` 一一对应，转换在 `ThreadService` 里）。 */
export interface ThreadIndexRow {
  conversationId: string;
  botId: string;
  kind: ThreadKind;
  taskId: string;
  title: string;
  depth: number;
  createdAt: number;
  archived: boolean;
}

/** 读条件。每个字段都可选，且都下推到 `WHERE`（D136 的同一条口径：不要在 JS 里滤）。 */
export interface ThreadIndexQuery {
  kind?: ThreadKind;
  botId?: string;
  archived?: boolean;
  /**
   * 文档上写的看板任务 id（S-e / D181 加的）。定时运行的 routine 会话用 `sched:<scheduleId>` 作 key，
   * “上一轮那个会话”就是靠这一列找回来的——不是一个新表、也没写进 DM。
   */
  taskId?: string;
}

/**
 * 列清单。`created_at DESC` 之后再加 `conversation_id` 做 tie-break：同一毫秒建的两条线程在旧实现里按文档
 * 的插入顺序（≈ 会话 id 升序）排，SQL 不写 tie-break 的话顺序由 SQLite 自己定，侧栏顺序会在重启之间跳。
 */
const COLUMNS = `conversation_id AS conversationId, bot_id AS botId, kind, task_id AS taskId, title, depth,
  created_at AS createdAt, archived`;

const ORDER = 'ORDER BY created_at DESC, conversation_id ASC';

/** 建表 + 建索引，幂等。老库第一次启动时由 `BotDb.migrate()` 调；测试夹具可以直接调它。 */
export function createThreadIndexSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS thread_index (
      conversation_id TEXT PRIMARY KEY,
      bot_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      task_id TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL DEFAULT '',
      depth INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      archived INTEGER NOT NULL DEFAULT 0,
      -- R-17 段 2（D204）：被「连同对话一起删」清理掉的时间，0 = 没清过。旧代码不读这一列，留着无害。
      purged_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_thread_index_bot
      ON thread_index (bot_id, kind, archived, created_at);
  `);
  ensureThreadIndexPurgedColumn(db);
}

/**
 * 老库补 `purged_at`（R-17 段 2 / D204）。`CREATE TABLE IF NOT EXISTS` 对已经存在的表是 no-op，所以新列
 * 只能靠 `ALTER`。同 `work_items` 那五列的口径：`PRAGMA table_info` 缺了才加，加过就是空操作；旧代码不 SELECT
 * 这一列，读到多一列不会读错。
 */
export function ensureThreadIndexPurgedColumn(db: DatabaseSync): void {
  const columns = new Set(
    (db.prepare(`PRAGMA table_info(${THREAD_INDEX_TABLE})`).all() as unknown as { name: unknown }[]).map((row) =>
      String(row.name),
    ),
  );
  if (!columns.has('purged_at')) {
    db.exec(`ALTER TABLE ${THREAD_INDEX_TABLE} ADD COLUMN purged_at INTEGER NOT NULL DEFAULT 0`);
  }
}

/** `sqlite_master` 里有没有这张表（老库、还没跑 `migrate()` 的夹具按「没有」处理）。 */
export function threadIndexExists(db: DatabaseSync): boolean {
  return (
    cachedPrepare(db, "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?").get(THREAD_INDEX_TABLE) !==
    undefined
  );
}

function mapRow(row: Record<string, unknown>): ThreadIndexRow {
  return {
    conversationId: String(row.conversationId),
    botId: String(row.botId),
    kind: String(row.kind) as ThreadKind,
    taskId: String(row.taskId ?? ''),
    title: String(row.title ?? ''),
    depth: Number(row.depth ?? 0),
    createdAt: Number(row.createdAt ?? 0),
    archived: Number(row.archived ?? 0) !== 0,
  };
}

/** 满足条件的行，按侧栏顺序（`created_at DESC` + id tie-break）。条件全部下推。 */
export function threadIndexRows(db: DatabaseSync, query: ThreadIndexQuery = {}): ThreadIndexRow[] {
  // R-17 段 2（D204）：标记过的行不在任何读路径上——侧栏、`ensureDmThread` 的「活着的 dm」、`whoIs`、
  // 重复 dm 清理都不该再看见它。要审计走 SQL（`purged_at <> 0`），那是另一种读法。
  const where: string[] = ['purged_at = 0'];
  const params: Array<string | number> = [];
  if (query.kind !== undefined) {
    where.push('kind = ?');
    params.push(query.kind);
  }
  if (query.botId !== undefined) {
    where.push('bot_id = ?');
    params.push(query.botId);
  }
  if (query.archived !== undefined) {
    where.push('archived = ?');
    params.push(query.archived ? 1 : 0);
  }
  if (query.taskId !== undefined) {
    where.push('task_id = ?');
    params.push(query.taskId);
  }
  const sql = `SELECT ${COLUMNS} FROM thread_index ${where.length ? `WHERE ${where.join(' AND ')} ` : ''}${ORDER}`;
  return (db.prepare(sql).all(...params) as Record<string, unknown>[]).map(mapRow);
}

/** 一条线程（主键点查）——`GET /api/threads/:id` 与 `botIdOf` 的那条路，不再快照整份索引。 */
export function threadIndexRow(db: DatabaseSync, conversationId: string): ThreadIndexRow | undefined {
  // 标记过的行按「没有」处理：`GET /api/threads/<id>` 之类拿不到它，与侧栏的可见性同一条口径（D204）。
  const row = cachedPrepare(
    db,
    `SELECT ${COLUMNS} FROM thread_index WHERE conversation_id = ? AND purged_at = 0`,
  ).get(conversationId) as
    | Record<string, unknown>
    | undefined;
  return row ? mapRow(row) : undefined;
}

/** 只要 botId 的版本（`chunks.bot_id` 回填用）：少解一半列。 */
export function threadIndexBotId(db: DatabaseSync, conversationId: string): string | undefined {
  const row = cachedPrepare(
    db,
    'SELECT bot_id AS botId FROM thread_index WHERE conversation_id = ? AND purged_at = 0',
  ).get(conversationId) as
    | { botId?: string | null }
    | undefined;
  return row?.botId ? String(row.botId) : undefined;
}

/** 表里有几行（启动自检 / 测试断言用）。 */
export function countThreadIndexRows(db: DatabaseSync): number {
  const row = cachedPrepare(db, 'SELECT COUNT(*) AS n FROM thread_index').get() as { n?: number } | undefined;
  return Number(row?.n ?? 0);
}

/**
 * `purged_at` **不在 `ThreadIndexRow` 里**（R-17 段 2 / D204）：它是账本上的审计标记，不是「一行线程」的字段。
 * 读路径一律在 SQL 里带 `WHERE purged_at = 0`（见 {@link threadIndexRows}），写路径（{@link upsertThreadIndexRows}）
 * 的赋值列表也不含它 —— 所以文档重写抹不掉「已清」，而 `GET /api/threads` 的 JSON 形状一个字段都没变。
 * 要审计/断言走 {@link countPurgedThreadIndexRows} 或直接 SQL。
 */
export type ThreadIndexWriteRow = ThreadIndexRow;

/**
 * 写一行（upsert）。**`purged_at` 故意不在赋值列表里**（R-17 段 2 / D204）：文档重写（启动补齐、
 * 崩溃窗口修复）多少次都不能把「已清」抹回「没清」，否则同 id 重建就会接回旧对话。
 */
const UPSERT_SQL = `INSERT INTO thread_index
  (conversation_id, bot_id, kind, task_id, title, depth, created_at, archived)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(conversation_id) DO UPDATE SET
    bot_id = excluded.bot_id,
    kind = excluded.kind,
    task_id = excluded.task_id,
    title = excluded.title,
    depth = excluded.depth,
    created_at = excluded.created_at,
    archived = excluded.archived`;

/**
 * 写一行（或一批）。幂等：同一条线程的重复写只会覆盖成同样的值，所以「先写文档、再写表」的两步之间重跑一次
 * 是安全的。返回真正改动的行数（`changes`）。
 *
 * 一批时走一个事务：启动补齐 336 行不要 336 次提交。**不要在别的事务里调它**——SQLite 不支持嵌套 `BEGIN`。
 */
export function upsertThreadIndexRows(db: DatabaseSync, rows: readonly ThreadIndexWriteRow[]): number {
  if (rows.length === 0) return 0;
  if (rows.length === 1) return runUpsert(db, rows[0]!);
  db.exec('BEGIN IMMEDIATE');
  try {
    let changed = 0;
    for (const row of rows) changed += runUpsert(db, row);
    db.exec('COMMIT');
    return changed;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function runUpsert(db: DatabaseSync, row: ThreadIndexWriteRow): number {
  const result = cachedPrepare(db, UPSERT_SQL).run(
    row.conversationId,
    row.botId,
    row.kind,
    row.taskId,
    row.title,
    row.depth,
    row.createdAt,
    row.archived ? 1 : 0,
  );
  return Number(result.changes ?? 0);
}

/** 改归档标记（`markArchived` / 重复 DM 清理的第二步）。 */
export function setThreadIndexArchived(db: DatabaseSync, conversationIds: readonly string[], archived: boolean): number {
  const stmt = cachedPrepare(db, 'UPDATE thread_index SET archived = ? WHERE conversation_id = ?');
  let changed = 0;
  for (const conversationId of conversationIds) changed += Number(stmt.run(archived ? 1 : 0, conversationId).changes ?? 0);
  return changed;
}

/**
 * 标记（R-17 段 2 / D204）：删 Bot 时勾了「连同对话一起删」，`thread_index` 的行**不删**，只写下清理时间。
 *
 * 幂等：`WHERE purged_at = 0` 让第二次、第三次重试都不改动（清理时间不会被改晚）；`changes` 只在第一次为真。
 * **不做物理删**：这行是审计与用量归因的一部分（D195 第 3 条），而它的正文（对话）在 `runtime.db`，
 * 已由 `delete-cascade.ts` 那一侧真删。
 */
export function markThreadIndexPurged(db: DatabaseSync, conversationIds: readonly string[], at: number): number {
  const stmt = cachedPrepare(db, 'UPDATE thread_index SET purged_at = ? WHERE conversation_id = ? AND purged_at = 0');
  let changed = 0;
  for (const conversationId of conversationIds) changed += Number(stmt.run(at, conversationId).changes ?? 0);
  return changed;
}

/** 标记过的行数。正常的读路径看不见它们，所以审计 / 用例只能这么数。 */
export function countPurgedThreadIndexRows(db: DatabaseSync): number {
  const row = cachedPrepare(db, 'SELECT COUNT(*) AS n FROM thread_index WHERE purged_at <> 0').get() as
    | { n?: number }
    | undefined;
  return Number(row?.n ?? 0);
}

/** 删行（`hideLegacyTaskThreads` 的第二步：文档里已经删掉的条目，表里也删掉）。 */
export function deleteThreadIndexRows(db: DatabaseSync, conversationIds: readonly string[]): number {
  const stmt = cachedPrepare(db, 'DELETE FROM thread_index WHERE conversation_id = ?');
  let changed = 0;
  for (const conversationId of conversationIds) changed += Number(stmt.run(conversationId).changes ?? 0);
  return changed;
}
