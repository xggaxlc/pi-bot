/**
 * 记忆条目的机器可读注释：解析 + 剥离（W-l 段 1 / R-10）。
 *
 * 记忆文件里的每条记忆末尾跟着一个注释，模型看不见（M-c，02-spec-memory §3）：
 *
 *     偏好中文回复，时间用 UTC+8。 <!-- m:2026-11-10 src:ui pin -->
 *
 * `m` 是写入日（UTC，`YYYY-MM-DD`）、`src` 是谁写的（`ui` / `tool` / `review` / `dm` / `task/<id>` /
 * `subagent/<id>` / `routine/<id>`）、`pin` 只表示「用户明确要求记住这条」。M-c 之前的条目没有注释。
 *
 * **与后端同口径是硬要求**：这里剥完剩下的正文，长度必须与 `src/memory/store.ts` 的 `bodyLength(text)`
 * 一模一样 —— 否则前端显示的「多大」与后端的配额 / 淘汰判断会各说一套。所以：
 *
 * 1. 规则只有一条，就是 {@link MEMORY_META_SOURCE}，**逐字**复刻后端 `ENTRY_META_SOURCE`（同一字符串，
 *    `test/memory-meta-parse.test.ts` 里把两边的字面量直接比）。改这里必须同时改后端那位。
 * 2. `body` 走后端同一条流水线：先切掉末尾的 `<!-- topics -->` 索引段，再全局剥注释，**不 trim** ——
 *    正文里的换行、缩进、行尾空格都照留，`bodyLength` 就是这么数的。
 * 3. 一个注释只有长成 `m:<day> src:<src> [pin]` 才算注释。`<!-- note -->`、`<!---->`、只有 `m:` 没有
 *    `src:` 的都不是（后端 `ENTRY_META_SOURCE` 要求 day 与 src 同时出现），它们原样留在正文里 ——
 *    与 `bodyLength` 一致：**没被剥掉的字符照样计数**。
 *
 * 真实数据里不会出现第 3 条那种「半截注释」：写入时 `sanitizeEntryContent` 会把正文里所有 `<!-- … -->`
 * 都清掉，然后由 `composeEntry` 追加唯一一个完整的注释。这里的宽松只是「别崩、别吞字」。
 */

/** 后端 `src/memory/store.ts` 的 `ENTRY_META_SOURCE`，逐字相同（见文件头第 1 条）。 */
export const MEMORY_META_SOURCE = String.raw`[ \t]*<!--\s*m:(\d{4}-\d{2}-\d{2})\s+src:([^\s>]+)(?:\s+(pin))?\s*-->`;

/** 末尾的主题索引段：后端 `bodyLength` 在计长度之前先把它切掉（不占 L1 配额）。 */
const TOPICS_SECTION_RE = /\n*<!-- topics -->[\s\S]*$/;

/** 每次新建一个 `/g` 正则：共享一个带 `lastIndex` 的实例，`exec` 与 `replace` 混用时结果会飘。 */
const metaMatcher = (): RegExp => new RegExp(MEMORY_META_SOURCE, 'g');

/** 一条记忆的元数据。日期与来源**原样**返回，格式化（「11月8日 · 来自和你的对话」）是展示层的事。 */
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

/** 只剥元数据注释（不动主题索引段）—— 与后端 `stripEntryMeta` 同义。 */
export function stripMemoryMeta(text: string): string {
  return text.replace(metaMatcher(), '');
}

/** 后端 `bodyLength(text)` 的前端副本：切主题索引段 → 剥注释 → 数字符。段 2 的用量条用它。 */
export function memoryBodyLength(text: string): number {
  return stripMemoryMeta(text.replace(TOPICS_SECTION_RE, '')).length;
}

/**
 * 解析一条（或一整份）记忆文本：`meta` 是可选的元数据，`body` 是模型看到的正文。
 *
 * `parseMemoryMeta(text).body.length === bodyLength(text)` 对任意输入成立（两边同一条流水线），
 * 这不是巧合，`test/memory-meta-parse.test.ts` 用 4 条夹具对拍。
 */
export function parseMemoryMeta(text: string): ParsedMemoryEntry {
  const body = stripMemoryMeta(text.replace(TOPICS_SECTION_RE, ''));
  const match = metaMatcher().exec(text);
  if (!match) return { body };
  const meta: MemoryEntryMeta = {};
  // 两个分组都按「可能缺」处理：宽松规则或被放松时只是少一项，不抛、不崩。
  if (match[1]) meta.day = match[1];
  if (match[2]) meta.src = match[2];
  if (match[3] === 'pin') meta.pinned = true;
  return Object.keys(meta).length > 0 ? { meta, body } : { body };
}
