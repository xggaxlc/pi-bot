import { ENTRY_META_SOURCE } from '../contracts/memory.js';
import type { MemoryEvent } from '../contracts/memory.js';
import { redactSecretsInText, sliceRedactedHead } from '../runtime/acp/output-sanitize.js';

const PEM_PRIVATE_KEY_HEADER_RE = /-----BEGIN [A-Z ]*PRIVATE KEY-----/g;

function redactPreview(text: string): string {
  return redactSecretsInText(text).replace(PEM_PRIVATE_KEY_HEADER_RE, '[已脱敏]');
}

/**
 * 写入账本（`memory_events`）的一行一条渲染。给 `memory` 工具的 `action="history"` 用，也给 ACP 桥接的同名工具用。
 *
 * 为什么不是 JSON：模型读的是「我刚才写了什么、哪一条、谁写的、能不能撤」，一条一行比 `JSON.stringify` 好读一个
 * 数量级，也不会把整篇记忆正文塞进上下文（长条目只留头部，截断处写 `…`）。
 *
 * 字段顺序固定：`#eventId  时间  [来源]  op · 摘要`。`eventId` 在最前面，因为它是下一步 `undo` 的唯一入参。
 */

/** 摘要里单行最多保留多少字符（长条目只留头部）。 */
const SUMMARY_HEAD_CHARS = 80;

/** 条目元数据注释（`<!-- m:… src:… pin -->`）：平台的账，不是给人读的内容，摘要里先剔掉。 */
const ENTRY_META = new RegExp(ENTRY_META_SOURCE, 'g');

/** 账本里不该被当成「一行内容」的东西：条目分隔符。 */
const ENTRY_SEPARATOR_LINE = '§';

export function renderMemoryHistory(events: readonly MemoryEvent[]): string {
  if (events.length === 0) return '（没有写入记录）';
  return events.map(renderEventLine).join('\n');
}

function renderEventLine(event: MemoryEvent): string {
  return `#${event.id} ${formatEventTime(event.ts)} [${event.source || '?'}] ${event.op} · ${summarizeEvent(event)}`;
}

/** 本地时间 `YYYY-MM-DD HH:mm`。手写而不是 `toLocaleString`：账本要能对齐读，格式不跟系统 locale 变。 */
function formatEventTime(ts: number): string {
  const date = new Date(ts);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * 「改了哪一条」：拿 before / after 的行集合做差。
 *
 * 记忆文件是「一条一行、`§` 分隔」，所以行级差集就是条目级差集 —— 不需要真的做 diff 算法。替换会同时有新增与
 * 删除两行，这里优先显示**新增**（读者关心的是「现在写成了什么」）。
 */
function summarizeEvent(event: MemoryEvent): string {
  if (event.op === 'search') return '检索记录（只读，不可撤销）';
  const before = contentLines(event.before);
  const after = contentLines(event.after);
  const added = multisetDiff(after, before);
  const removed = multisetDiff(before, after);
  if (added.length > 0) return `+ ${head(added[0]!)}${more(added.length)}`;
  if (removed.length > 0) return `− ${head(removed[0]!)}${more(removed.length)}`;
  return event.before === event.after ? '（内容未变）' : '（只调整了顺序或空白）';
}

/** 正文 → 有内容的行，剥掉条目元数据注释（`<!-- m:… src:… pin -->` 是平台的账，不是给人读的内容）。 */
function contentLines(text: string): string[] {
  return text
    .replace(ENTRY_META, '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && line !== ENTRY_SEPARATOR_LINE);
}

function multisetDiff(target: readonly string[], baseline: readonly string[]): string[] {
  const counts = new Map<string, number>();
  for (const line of baseline) counts.set(line, (counts.get(line) ?? 0) + 1);
  const diff: string[] = [];
  for (const line of target) {
    const remaining = counts.get(line) ?? 0;
    if (remaining > 0) counts.set(line, remaining - 1);
    else diff.push(line);
  }
  return diff;
}

function head(line: string): string {
  const safe = redactPreview(line);
  return safe.length > SUMMARY_HEAD_CHARS ? `${sliceRedactedHead(safe, SUMMARY_HEAD_CHARS)}…` : safe;
}

function more(count: number): string {
  return count > 1 ? `（另 ${count - 1} 行）` : '';
}
