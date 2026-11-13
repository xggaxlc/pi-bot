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
