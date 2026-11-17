const TERMINAL_STATUSES: ReadonlySet<string> = new Set(['completed', 'failed', 'cancelled', 'timeout']);

function isTerminalStatus(status: string): boolean {
  return TERMINAL_STATUSES.has(status);
}

import type { ApprovalRequest, BoardTask, SubagentRun } from '../types';

/**
 * SSE 事件 → 本地看板状态（W-d，07-web §1.2 / 07-web-perf P6）。
 *
 * 现在 `task` / `approval` 事件**带着完整的一行**（`work.ts` 13 处 `publish`、`approvals.ts:83`），
 * 前端却把 payload 丢掉，转去全量重拉 `/api/tasks`（最多 500 行）和 `/api/approvals`。这里按 id 合并一行就够了。
 * 全量重拉只留给三种情况：首屏加载、SSE 断线重连后的对齐、删除 Bot 之后的清空。
 *
 * 两条纪律：
 * - **不改入参**：一律返回新数组（`rows` 是 React 正在渲染的那一份）。
 * - **不乱序**：`/api/tasks` 是 `ORDER BY created_at DESC`（`db.ts` 的 `taskQuerySql`），所以新行插到最前面，
 *   已有的行原地替换、位置不动 —— 这样列表顺序不会因为一条事件而重排。
 */

function shallowEqual(a: object, b: object): boolean {
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  if (keys.length !== Object.keys(right).length) return false;
  return keys.every((key) => left[key] === right[key]);
}

/**
 * 把一条 `task` 事件合并进看板。
 *
 * 乱序保护：全量响应可能在一条更新的事件之后才落地（请求早发、响应晚到），所以 `updatedAt` 更旧的 payload
 * 直接丢掉 —— 这个字段由服务端在每次写库时刷成 `Date.now()`，是单调的。
 */
export function upsertTask(rows: BoardTask[], next: BoardTask): BoardTask[] {
  const index = rows.findIndex((row) => row.id === next.id);
  if (index === -1) return [next, ...rows];
  const current = rows[index];
  if (current.updatedAt > next.updatedAt) return rows;
  if (shallowEqual(current, next)) return rows;
  const copy = rows.slice();
  copy[index] = next;
  return copy;
}

/**
 * 把一条 `subagent` 事件合并进本地分身列表（与 `upsertTask` 同口径：新行插最前、已有行按 `updatedAt` 乱序保护并原位替换）。
 */
export function upsertSubagentRun(rows: SubagentRun[], next: SubagentRun): SubagentRun[] {
  const index = rows.findIndex((row) => row.id === next.id);
  if (index === -1) return [next, ...rows];
  const current = rows[index];
  if (current.updatedAt > next.updatedAt) return rows;
  if (current.updatedAt === next.updatedAt && isTerminalStatus(current.status) && !isTerminalStatus(next.status)) {
    // 同 updatedAt 时保留终态，避免同毫秒 running/completed 回退
    return rows;
  }
  if (shallowEqual(current, next)) return rows;
  const copy = rows.slice();
  copy[index] = next;
  return copy;
}

/**
 * 将一次 `/api/subagents` 全量拉取结果与内存缓存对齐：
 * - 若内存里某条已经被更晚到达的 SSE 事件推进到更高的 `updatedAt`，保留内存里更新的那一份；
 * - 若请求在途期间 SSE 推送了服务端快照尚未包含的新分身（`updatedAt >= requestStartedAt`），保留在最前；
 * - 内容完全相同时返回原数组引用，避免触发多余重渲染。
 */
export function mergeSubagentRuns(
  existing: SubagentRun[] | undefined,
  fetched: SubagentRun[],
  requestStartedAt = 0,
): SubagentRun[] {
  if (!existing || existing.length === 0) return fetched;
  const byId = new Map<string, SubagentRun>();
  for (const row of existing) byId.set(row.id, row);
  const fetchedIds = new Set<string>();
  const mergedTail = fetched.map((row) => {
    fetchedIds.add(row.id);
    const current = byId.get(row.id);
    if (current && (current.updatedAt > row.updatedAt || (current.updatedAt === row.updatedAt && isTerminalStatus(current.status) && !isTerminalStatus(row.status)))) return current;
    return row;
  });
  const inFlightNew = existing.filter(
    (row) => !fetchedIds.has(row.id) && row.updatedAt >= requestStartedAt,
  );
  const next = inFlightNew.length > 0 ? [...inFlightNew, ...mergedTail] : mergedTail;
  if (next.length === existing.length && next.every((item, i) => shallowEqual(item, existing[i]))) {
    return existing;
  }
  return next;
}

/**
 * 把一条 `approval` 事件合并进待审批列表。
 *
 * 乱序保护：`approval_resolved` 是另一条事件，可能比一条重复的 `approval` 晚到也可能早到。已经落到终态的行
 * 不允许被一条 `pending` 的 payload 复活 —— 幽灵审批卡点下去只会 404。
 */
export function upsertApproval(rows: ApprovalRequest[], next: ApprovalRequest): ApprovalRequest[] {
  const index = rows.findIndex((row) => row.id === next.id);
  if (index === -1) return [next, ...rows];
  const current = rows[index];
  if (current.status !== 'pending' && next.status === 'pending') return rows;
  if (shallowEqual(current, next)) return rows;
  const copy = rows.slice();
  copy[index] = next;
  return copy;
}

/**
 * `approval_resolved` 只带 `{ id, status }`：把已知的那一行推到终态就够（界面只显示 `pending` 的）。
 * 没见过这个 id 就什么也不做 —— 没有行可撤，凭空补一行全是空字段的审批才是 bug。
 */
export function patchApprovalStatus(
  rows: ApprovalRequest[],
  patch: { id: string; status: ApprovalRequest['status'] },
): ApprovalRequest[] {
  const index = rows.findIndex((row) => row.id === patch.id);
  if (index === -1) return rows;
  const current = rows[index];
  if (current.status === patch.status) return rows;
  const copy = rows.slice();
  copy[index] = { ...current, status: patch.status };
  return copy;
}
