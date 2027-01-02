import { ENTRY_META_SOURCE, type EntryMeta } from '../contracts/memory.js';
import { stripTopicsSection } from './undo-guard.js';

/**
 * MEMORY.md 的文本层（M-c）：把一篇原始文本切成条目、剥掉每条末尾的元数据注释（`<!-- m:… src:… pin -->`）。
 *
 * 纯函数、不碰 store 状态 —— 写入、提示词注入、`memory` 工具的输出共用同一套口径，所以它从 `store.ts`
 * 里分出来（那里卡在 800 行棘轮上）。
 *
 * 元数据注释是平台自己的账，模型默认看不到它；需要看 `pin` 的调用方（后台整合、`memory action=view`）
 * 必须走 `entryMeta` / `splitEntries(text)` 去读原始文本，不能指望 `MemoryView.entries`（那已经是正文）。
 */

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

export function splitEntries(text: string): string[] {
  return stripTopicsSection(text)
    .split(/\n§\n/)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

/**
 * The size that counts against the limit: entries only — not the topic index, not the metadata comment (M-c).
 * Adding a comment therefore never moves a bot closer to its ceiling, and `(used/limit)` stays comparable.
 */
export function bodyLength(text: string): number {
  return stripEntryMeta(stripTopicsSection(text)).length;
}
