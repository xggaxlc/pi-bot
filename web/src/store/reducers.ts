/**
 * store 的纯函数部分（W-f，`docs/archive/refactor/07-spec-web-store.md` §2.1 / §7）。
 *
 * 为什么单独一个文件：规格要求「node（零 jsdom）测 reducer、`updatedAt`、审批终态、`mergeEntries` 与
 * snapshot 的 conversationId 门」。上一版这些判断埋在 `App.tsx` 的 SSE 回调里，只能靠手点验证 —— 删掉一条
 * 分支没有任何测试会红。搬到这里之后 `test/web-polling.test.ts` / `test/web-store-route.test.ts` 直接测。
 *
 * 两条纪律：
 * - **不改入参**：一律返回新数组（正在渲染的那一份不能被就地改写）。
 * - **副作用不进来**：`URL.revokeObjectURL` 这种留给调用方，reducer 返回「丢了哪些」。
 */

import { mergeEntries } from '../lib/entryOrder';
import type { BoardTask, ScheduledTask, ThreadEntry } from '../types';

/** 共享记忆（`memory` 事件的 user scope）在 `session.memoryRev` 里的键：所有 Bot 都看得到它。 */
export const MEMORY_REV_GLOBAL_KEY = '*';

/**
 * `memory` SSE 事件体 → 计数器键。只认两种形状（与 `src/contracts/memory.ts` 的 `MemoryWriteNotice` 同形）：
 * `{ scope: 'user' }` → 全局键；`{ scope: 'bot', botId }` → 那个 Bot。其它一律 `null`（坏事件不该让卡片重取）。
 */
export function memoryRevKeyOf(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const { scope, botId } = payload as { scope?: unknown; botId?: unknown };
  if (scope === 'user') return MEMORY_REV_GLOBAL_KEY;
  if (scope === 'bot' && typeof botId === 'string' && botId.length > 0) return botId;
  return null;
}

/**
 * 事件 → 计数器（纯函数，单测直接测这里）。返回同一个引用表示这条事件不该让任何人重取，
 * store 的 `patch` 因此连订阅者都不会通知。
 */
export function reduceMemoryRev(rev: Record<string, number>, payload: unknown): Record<string, number> {
  const key = memoryRevKeyOf(payload);
  if (!key) return rev;
  return { ...rev, [key]: (rev[key] ?? 0) + 1 };
}

/**
 * 某个 Bot 的记忆用量版本号：自己那份 + 共享那份之和（都是标量，`useSlice` 可以安全返回）。
 * 面板把它放进取数 effect 的依赖里，值一变就重取。
 */
export function memoryRevFor(rev: Record<string, number>, botId: string | null | undefined): number {
  return (botId ? rev[botId] ?? 0 : 0) + (rev[MEMORY_REV_GLOBAL_KEY] ?? 0);
}

/** `memory` 事件的 `data` 可能是 JSON 字符串（真 SSE）或已解析对象（测试桩）；坏数据返回 `null`。 */
export function parseMemoryEventData(raw: unknown): unknown {
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      return null;
    }
  }
  return raw ?? null;
}

/** 乐观气泡的 id 前缀：`temp-<ts>`（条目）与 `temp-queue-<ts>`（排队项）。 */
export const TEMP_ID_PREFIX = 'temp-';

/** 临时气泡超过该时长仍未被真实条目认领就丢弃，避免幽灵气泡永久残留（原样从 `App.tsx` 搬来）。 */
export const TEMP_ENTRY_TTL_MS = 30_000;

/** 服务端存的文本可能带 `\r\n`（浏览器 textarea 只给 `\n`），乐观去重前统一规范化。 */
export function normalizeForCompare(text: string): string {
  return text.replace(/\r\n?/g, '\n').replace(/\s+/g, ' ').trim();
}

/** 乐观去重：双向 + 前缀宽松匹配（服务端可能保留额外的空行 / 尾巴行）。 */
export function textsMatch(incomingText: string, localText: string): boolean {
  const a = normalizeForCompare(incomingText);
  const b = normalizeForCompare(localText);
  if (!a || !b) return a === b;
  return a === b || a.startsWith(b) || b.startsWith(a);
}

/** 还原带结构化 `slashCommand` 的用户消息原始文本，用于乐观气泡与服务端条目的对齐比较。 */
export function userEntryRawText(entry: Pick<ThreadEntry, 'text' | 'slashCommand'>): string {
  if (!entry.slashCommand) return entry.text;
  return entry.text ? `${entry.slashCommand.raw} ${entry.text}` : entry.slashCommand.raw;
}

/** 用户条目乐观去重：任一方剥离了 `slashCommand` 时按还原后的完整输入比较。 */
export function userEntriesMatch(
  candidate: Pick<ThreadEntry, 'text' | 'slashCommand'>,
  local: Pick<ThreadEntry, 'text' | 'slashCommand'>,
): boolean {
  if (candidate.slashCommand || local.slashCommand) {
    return textsMatch(userEntryRawText(candidate), userEntryRawText(local));
  }
  return textsMatch(candidate.text, local.text);
}

/**
 * `entries` 事件 → 时间线。
 *
 * 按 id 合并（`mergeEntries`，`anchorSeq` 让压缩分隔线停在边界上，D39），**不按到达顺序覆盖整表**；本地还没被
 * 服务端认领的乐观气泡跟在后面：
 * - 服务端已经有同一条用户消息（宽松匹配）→ 认领，丢掉临时气泡；
 * - 超过 `TEMP_ENTRY_TTL_MS` 还没被认领 → 丢掉（幽灵气泡）；
 * - 其余留在列表尾（`seq` 是 `MAX_SAFE_INTEGER`，排在所有真实条目之后）。
 *
 * 返回 `dropped`：临时气泡可能挂着 `blob:` 附件的对象 URL，撤销是副作用，交给调用方。
 */
export function mergeThreadEntries(
  previous: readonly ThreadEntry[],
  incoming: readonly ThreadEntry[],
  now: number,
): { entries: ThreadEntry[]; dropped: ThreadEntry[] } {
  const merged = mergeEntries(
    previous.filter((item) => !item.id.startsWith(TEMP_ID_PREFIX)),
    incoming as ThreadEntry[],
  );
  const dropped: ThreadEntry[] = [];
  for (const item of previous) {
    if (!item.id.startsWith(TEMP_ID_PREFIX)) continue;
    const alreadyIncluded = incoming.some(
      (candidate) => candidate.role === 'user' && userEntriesMatch(candidate, item),
    );
    const expired = !alreadyIncluded && now - item.ts > TEMP_ENTRY_TTL_MS;
    if (alreadyIncluded || expired) dropped.push(item);
    else merged.push(item);
  }
  return { entries: merged, dropped };
}

/**
 * SSE payload 的 `conversationId` 门：只接受当前会话的事件。
 *
 * 连接是按 `conversationId` 建的，但切 Bot 的过渡期里旧连接的最后几条事件仍会到（关连接不等于已入队的事件消失），
 * 写进去就是串号。`snapshot` / `entries` 一直有这道门，搬进 reducer 是为了能测。
 */
export function isForConversation(
  payload: { conversationId?: string | null } | null | undefined,
  current: string | null,
): boolean {
  if (!payload || !current) return false;
  return payload.conversationId === current;
}

/**
 * `schedule` 事件（全量行 / 删除）→ 定时任务列表。
 *
 * 这里补上 `updatedAt` 比较：`task` 早就有这条乱序保护（`lib/boardUpsert.ts`），`schedule` 原先按 id 直接覆盖，
 * 一条早发晚到的旧 payload 会把刚改的 cron / 开关盖回去。**这是 W-f 唯一允许的行为差异**（§2.1）。
 */
export function reduceScheduleEvent(
  rows: readonly ScheduledTask[],
  event: { schedule?: ScheduledTask | null; deletedId?: string | null },
): ScheduledTask[] {
  const current = rows as ScheduledTask[];
  if (event.deletedId) {
    const kept = current.filter((row) => row.id !== event.deletedId);
    return kept.length === current.length ? current : kept;
  }
  const next = event.schedule;
  if (!next) return current;
  const index = current.findIndex((row) => row.id === next.id);
  if (index === -1) return [next, ...current];
  if (current[index].updatedAt > next.updatedAt) return current;
  const copy = current.slice();
  copy[index] = next;
  return copy;
}

/** 工作详情用哪个 id 进 hash：`BoardTask` 的主键就是工单 id（合成行的 id 是 `card.taskId`）。 */
export function workIdOf(task: Pick<BoardTask, 'id'> | null | undefined): string | null {
  return task && task.id ? task.id : null;
}
