export type MemoryScope = 'user' | 'bot';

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
  target?: string | null;
  undoesEventId?: number | null;
  /**
   * 主题写入（`topic:*`）时，写之前那个主题文件**是否已经存在**。撤销要靠它区分「首次创建」与
   * 「覆盖一个已存在的空主题」—— 两者的 `before` 都是空串，但只有前者该把文件删掉。
   * `null` / 缺省 = 旧账本没记这个字段（撤销按原语义走）。
   */
  beforeExisted?: boolean | null;
  /**
   * 自动整合（Phase 1 consolidate）的一次批次标识：同一批变更共享一个 `batchId`，用于按批回滚
   * （`MemoryDb.eventsByBatch`）。`null` / 缺省 = 不是批次写入。
   */
  batchId?: string | null;
}

/** `recall_signals.kind`：命中的是记忆文档（doc）还是历史会话块（chunk）。 */
export type RecallSignalKind = 'doc' | 'chunk';

/**
 * 一次检索命中的召回账本输入行（`MemoryDb.recordRecallSignals` 批量 upsert）。
 * 只带查询的短哈希指纹，**绝不带原查询文本**（与 `search` 审计行同一条红线）。
 */
export interface RecallSignalInput {
  scope: string;
  owner: string;
  kind: RecallSignalKind;
  /** doc = 记忆文件路径；chunk = `conversationId#entryId`。 */
  key: string;
  /** 查询文本的短哈希指纹（不可逆）。 */
  queryHash: string;
  /** 命中时刻（epoch ms）。 */
  at: number;
}

/** `MemoryDb.topRecallSignals` 返回的一行（整合消费：哪些记忆被反复检索）。 */
export interface RecallSignalSummary {
  kind: string;
  key: string;
  hits: number;
  distinctQueries: number;
  lastHitAt: number;
}

/** `MemoryDb.searchDocs` 的候选行：service 层据此做 BM25/衰减/层级融合排序。 */
export interface DocSearchHit {
  path: string;
  text: string;
  scope: string;
  /** FTS5 `bm25()` 原始分（越负越相关）；LIKE 回退行为 `null`。 */
  bm25: number | null;
  /** `memory_docs.updated_at`（epoch ms）——时间衰减的输入。 */
  updatedAt: number;
}

/** `MemoryDb.searchChunks` 的候选行。 */
export interface ChunkSearchHit {
  text: string;
  ts: number;
  conversationId: string;
  entryId: string;
  /** FTS5 `bm25()` 原始分（越负越相关）；LIKE 回退行为 `null`。 */
  bm25: number | null;
}

/**
 * 一次**成功**的记忆写入（`MemoryStore` 落盘之后回调一次）。
 *
 * `user` 是共享记忆（`owner === 'global'`），所以**不带** `botId`：`server.ts` 的 SSE 转发规则是
 * 「连接声明了 `?botId=` 且事件的 `botId` 与之不同才丢弃」，不带 `botId` 的事件因此不会被任何连接过滤掉
 * —— 所有 Bot 的窗口都该重取。`bot` scope 带上写它的 Bot id，供需要按 Bot 过滤的客户端使用（浏览器端的
 * `web/src/app/useAppEvents.ts` 不声明 `botId`，它靠 `session.memoryRev` 按 Bot 记账，只有正在看的那个 Bot
 * 会真的重取）。
 */
export type MemoryWriteNotice = { scope: 'user' } | { scope: 'bot'; botId: string };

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
  | { action: 'view' }
  /** 看最近的写入账本（`memory_events`）：谁写的、什么时候、改了哪一条。只读，不改文件。 */
  | { action: 'history'; limit?: number }
  /**
   * 撤销账本里的**一条**变更。`undo` 自己也会被记成一条新事件（`op: 'undo'`），所以可重复审计；
   * 只能撤 `isUndoableMemoryOp` 允许的 op（写入类），`search` 这类只读审计行故意不可撤销。
   * 撤销**落到**哪个文件由那条事件自己的 scope/owner 决定（撤销的对象是既成事实）；工具侧另有四道早拒：
   * 作用域必须与调用方一致（否则先按 `user` 过审批）、归属必须是当前 Bot、且那条之后不能再有写入
   * （整篇快照回滚会连带抹掉更新的条目）—— 见 `MemoryStore.undo`。
   */
  | { action: 'undo'; eventId: number };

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

/**
 * Single source of truth for per-entry metadata comment matching, shared by `src/memory/store.ts` and
 * `web/src/lib/memoryMeta.ts`.
 */
export const ENTRY_META_SOURCE = String.raw`[ \t]*<!--\s*m:(\d{4}-\d{2}-\d{2})\s+src:([^\s>]+)(?:\s+(pin))?\s*-->`;

/** The user asked to remember this — the only way a `source=tool` write earns a pin. */
export const PIN_REQUEST = /记住|记一下|以后都|别忘了|请记得|remember that|don't forget/i;

/** `≥80%` blocks a non-UI `add` (02-spec §6); `distill.ts` uses the same ratio for its own choice. */
export const CAPACITY_REPLACE_ONLY_RATIO = 0.8;

/** 同一个阈值的百分数，提示词里的 `{{memory.replaceOnlyPct}}` 只从这里取（D228：md 里不写死 80）。口径是「达到」（`>=`）。 */
export const CAPACITY_REPLACE_ONLY_PCT = Math.round(CAPACITY_REPLACE_ONLY_RATIO * 100);

/** Frontend-facing parsed memory entry metadata. */
export interface MemoryEntryMeta {
  /** 写入日，原样返回：`YYYY-MM-DD`，UTC 口径由写入方决定。 */
  day?: string;
  /** 谁写的，原样返回：`ui` / `tool` / `review` / `dm` / `task/<id>` / … */
  src?: string;
  /** 用户明确要求记住 —— 自动蒸馏不许改这条。**存在即真**，没有 `pin` 时这个键不存在。 */
  pinned?: boolean;
}

export interface ParsedMemoryEntry {
  /** 一项都拿不到时是 `undefined`（不是 `{}`）。 */
  meta?: MemoryEntryMeta;
  /** 剥掉注释后的正文，与后端 `bodyLength` 同一口径；不 trim。 */
  body: string;
}
