/**
 * 看板快照（`/api/tasks` + `/api/approvals`）× SSE 增量的合并闸门（#657）。
 *
 * ## 病历
 *
 * `writeTasks` / `writeApprovals`（`appStore.ts`）是**无条件整表替换**。`refreshTasksAndApprovals()` 用
 * `boardRefreshSeq`（#653）只解决了「**两份 HTTP 快照**谁是最新」这一个维度，管不到另一件事：
 *
 * 1. `/api/tasks` 发出，快照代表 T0 那一刻的库；
 * 2. SSE `task` 帧到达（T1 > T0），`upsertTask` 把新工单写进 store；
 * 3. HTTP 响应（T0 的内容）到达，`seq === boardRefreshSeq` —— 守卫**通过**，整表替换 → T1 的工单从界面消失。
 *
 * 工单没丢，界面回到了 T0。首屏最容易中：挂载那一发 `/api/tasks` 正是窗口最长的一发，而服务端 `/api/events`
 * 的初始化窗口一结束就会把积压的 `task` / `approval` 帧灌进来。
 *
 * ## 为什么不能「发现有增量就把快照丢掉」
 *
 * 首屏 store 是空的。SSE 先送来一条工单、然后快照到达 —— 丢掉快照的话，列表里永远只有那一条，其余几百条
 * 要等下一次全量刷新。**快照必须落地，作为基底**；要救的不是快照，是快照里没有 / 落后的那几行。
 *
 * ## 所以：快照当基底 + 重放「请求在途期间」的增量
 *
 * 窗口 = 一发 `/api/tasks` + `/api/approvals` 在飞的这段时间（`beginBoardSnapshot` / `endBoardSnapshot`）。
 * 窗口内每条 SSE 增量在写 store 之后，把**这一行写后的样子**记进缓冲（按 id 去重，后到覆盖先到 —— 同一条工单
 * 在窗口里可能被推好几次，只有最后一次是当前真相）。快照落地时先摊开快照，再逐条重放缓冲：里面有、快照里
 * 没有的行插到最前（与 `upsertTask` 同口径）；两边都有的按既有的 `updatedAt` / 「终态不许被 pending 复活」
 * 规则取新的那份（`lib/boardUpsert.ts` 的 guard 一条都不绕过）。
 *
 * 为什么不复用 `mergeSubagentRuns` / `mergeWorkPage1` 那套 `updatedAt >= requestStartedAt` 的水位合并：
 * **`ApprovalRequest` 没有 `updatedAt`**（只有 `createdAt` / `resolvedAt` / `decidedAt`），而
 * `approval_resolved` 帧只带 `{ id, status }` 根本没有时间戳 —— 水位比不了。tasks 与 approvals 永远是一起
 * 刷新的（同一个 `refreshTasksAndApprovals`），给两份数据用两套机制只会多一处走样，所以统一用重放缓冲。
 * 分身 / 协作那边有 `updatedAt` 可用，继续走各自的水位合并，不动。
 *
 * 缓冲的生命周期跟着窗口：`endBoardSnapshot()` 把计数减到 0 时清空。窗口之外 SSE 直接写 store，不记账。
 */
import { upsertApproval, upsertTask } from '../lib/boardUpsert';
import { store } from '../store/state';
import type { ApprovalRequest, BoardTask } from '../types';
import { writeApprovals, writeTasks } from './appStore';

type Increment<T> = (rows: T[]) => T[];

/** 在途快照请求数。> 0 表示有 `writeTasks` / `writeApprovals` 的整表替换马上就要落地。 */
let inFlight = 0;

/** 窗口内被 SSE 改过的行：`null` = 那一行被撤掉了（见 `record` 的注释）。 */
const taskIncrements = new Map<string, BoardTask | null>();
const approvalIncrements = new Map<string, ApprovalRequest | null>();

/** 一发刷新开始：打开记账窗口。必须与 `endBoardSnapshot()` 成对（`finally` 里关）。 */
export function beginBoardSnapshot(): void {
  inFlight += 1;
}

/** 一发刷新结束（无论写没写）：关窗口；最后一发收尾时清空缓冲。 */
export function endBoardSnapshot(): void {
  inFlight = Math.max(0, inFlight - 1);
  if (inFlight === 0) {
    taskIncrements.clear();
    approvalIncrements.clear();
  }
}

/**
 * 记一行「写后真相」。取 store 里的结果而不是 SSE 的 payload：`upsertTask` / `upsertApproval` /
 * `patchApprovalStatus` 自己带乱序保护，帧被 guard 拒掉时 store 里留着的是**更新的那一份**，记 payload 会把
 * 旧内容重放到快照上。
 *
 * 行不在了（`null`）也记：今天的 `approval_resolved` 只把行推到终态、不删行，所以这条分支暂时走不到；但
 * 「窗口内删掉某行 → 快照把它复活」是这套机制里代价最大的一种错，留着这个墓碑比将来踩到便宜。
 */
function record<T extends { id: string }>(buffer: Map<string, T | null>, id: string, rows: readonly T[]): void {
  buffer.set(id, rows.find((row) => row.id === id) ?? null);
}

/**
 * SSE `task` 帧的写入口（替代直接 `writeTasks`）：窗口内顺带记账，窗口外就是普通写入。
 */
export function writeTaskIncrement(id: string, apply: Increment<BoardTask>): void {
  writeTasks(apply);
  if (inFlight > 0) record(taskIncrements, id, store.get().board.tasks);
}

/** SSE `approval` / `approval_resolved` 帧与审批决定的写入口，语义同 `writeTaskIncrement`。 */
export function writeApprovalIncrement(id: string, apply: Increment<ApprovalRequest>): void {
  writeApprovals(apply);
  if (inFlight > 0) record(approvalIncrements, id, store.get().approvals.rows);
}

/**
 * 把窗口内的记账重放到快照上。`upsert` 传 `upsertTask` / `upsertApproval` —— 重放走的是和 `task` 帧同一条
 * 合并规则（新行插最前、按 `updatedAt` 防回退、终态不被 pending 复活），不另立一套。
 */
function replay<T extends { id: string }>(
  snapshot: T[],
  buffer: Map<string, T | null>,
  upsert: (rows: T[], row: T) => T[],
): T[] {
  if (buffer.size === 0) return snapshot;
  let rows = snapshot;
  for (const [id, row] of buffer) {
    if (row === null) rows = rows.filter((item) => item.id !== id);
    else rows = upsert(rows, row);
  }
  return rows;
}

/** `/api/tasks` 响应落地前的最后一次加工：快照为基底，重放窗口内 SSE 改过的行。 */
export function mergeTaskSnapshot(snapshot: BoardTask[]): BoardTask[] {
  return replay(snapshot, taskIncrements, upsertTask);
}

/** `/api/approvals` 同上。 */
export function mergeApprovalSnapshot(snapshot: ApprovalRequest[]): ApprovalRequest[] {
  return replay(snapshot, approvalIncrements, upsertApproval);
}

/** 测试专用：把窗口计数与两个缓冲清回初始态（正常流程靠 `endBoardSnapshot` 归零）。 */
export function resetBoardSnapshotIncrements(): void {
  inFlight = 0;
  taskIncrements.clear();
  approvalIncrements.clear();
}
