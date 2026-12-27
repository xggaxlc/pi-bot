/**
 * `work_items` / `work_item_events` 的 SQL 与纯 DB 存取原语（D2：从 `src/runtime/work-status.ts` 下沉）。
 *
 * `src/db` 不得依赖 `src/runtime`（check-arch）：本文件只依赖 `node:sqlite` / `../util/db.js` / 同层模块。
 * 状态迁移的校验、合法迁移表与 savepoint 编排保留在 `src/runtime/work-status.ts`。
 */
import type { DatabaseSync } from 'node:sqlite';
import { cachedPrepare } from '../util/db.js';
import type { WorkItemStatus } from './work-items-map.js';
import type { WorkItemRow } from './work-items-read.js';

/** 一条 `work_item_events` 行，字段名与列名一一对应。 */
export interface WorkItemEventRow {
  id: number;
  workId: string;
  eventKey: string;
  fromStatus: WorkItemStatus;
  toStatus: WorkItemStatus;
  at: number;
  detail: string;
}

/**
 * `failed->running` 的进度文案：调用方没传 `progress` 时的兜底（续跑只走 {@link applyWorkStatus}）。
 *
 * `turn_limit` → 「继续中（第 N 轮）」；`provider_error` → 「重试中（第 N 轮）」（D263：同一路由，但用户的心智
 * 模型是「恢复后再试一次」，不是「接着说」）。`provider_error` 走占位符而不是拼字符串：字面量只在
 * `contracts/work.ts`，这里的 SQL 不碰文本。`failure_reason` 在这条迁移里不被写，CASE 读到的就是原来的值。
 */
export const CONTINUE_PROGRESS_SQL =
  "progress = CASE WHEN failure_reason = ? " +
  "THEN '重试中（第 ' || (COALESCE(resume_round, 0) + 1) || ' 轮）' " +
  "ELSE '继续中（第 ' || (COALESCE(resume_round, 0) + 1) || ' 轮）' END";

/**
 * `.get()` 的结果按 `WorkItemRow` 读（列名与字段一一对应）；`undefined` 原样返回。
 *
 * 原 `work-status.ts` 里的两处双重断言（`WorkItemRow`）收在这里（D2 净数 3→2）。
 */
function asWorkItemRow(row: unknown): WorkItemRow | undefined {
  return row as unknown as WorkItemRow | undefined;
}

/** 读一行，字段名与列名一致。不存在返回 `undefined`。 */
export function readWorkItemRow(db: DatabaseSync, workId: string): WorkItemRow | undefined {
  return asWorkItemRow(cachedPrepare(db, 'SELECT * FROM work_items WHERE id = ?').get(workId));
}

/** 读一条事件（只给「唯一约束冲突 = 重放」那一路用）。 */
export function readWorkItemEventRow(db: DatabaseSync, workId: string, eventKey: string): WorkItemEventRow | undefined {
  const row = cachedPrepare(db, 'SELECT * FROM work_item_events WHERE work_id = ? AND event_key = ?').get(
    workId,
    eventKey,
  ) as
    | { id: unknown; work_id: unknown; event_key: unknown; from_status: unknown; to_status: unknown; at: unknown; detail: unknown }
    | undefined;
  if (row === undefined) return undefined;
  return {
    id: Number(row.id),
    workId: String(row.work_id),
    eventKey: String(row.event_key),
    fromStatus: String(row.from_status) as WorkItemStatus,
    toStatus: String(row.to_status) as WorkItemStatus,
    at: Number(row.at),
    detail: String(row.detail ?? ''),
  };
}

/** 插一条 `work_item_events` 并拿回自增 id（UNIQUE 冲突交给调用方判重放）。 */
export function insertWorkItemEvent(
  db: DatabaseSync,
  input: { workId: string; eventKey: string; from: WorkItemStatus; to: WorkItemStatus; now: number; detail: string },
): { id: unknown } | undefined {
  return cachedPrepare(
    db,
    `INSERT INTO work_item_events (work_id, event_key, from_status, to_status, at, detail)
             VALUES (?, ?, ?, ?, ?, ?) RETURNING id`,
  ).get(input.workId, input.eventKey, input.from, input.to, input.now, input.detail) as
    | { id: unknown }
    | undefined;
}

/**
 * 动态状态迁移的 CAS 写：`UPDATE work_items SET … WHERE … RETURNING *`（SQL 文本与参数顺序逐字照搬）。
 * 返回 `undefined` = CAS 0 行（调用方整次丢弃）。
 */
export function updateWorkItemStatusReturning(
  db: DatabaseSync,
  assignments: readonly string[],
  where: readonly string[],
  values: readonly (string | number | null)[],
  whereValues: readonly (string | number)[],
): WorkItemRow | undefined {
  const row = db
    .prepare(`UPDATE work_items SET ${assignments.join(', ')} WHERE ${where.join(' AND ')} RETURNING *`)
    .get(...values, ...whereValues);
  return asWorkItemRow(row);
}

/**
 * `open` 的四列落列（G4b-wire 的接线口）：**窄写入**，不是状态迁移。
 *
 * 为什么需要它：定时运行的行是 `claimScheduledRunSlot` 插的，生下来就是 `running`——`queued→running`
 * （{@link applyWorkStatus}）那格写不到它。`open` 又必须把「这一轮的会话 / 任务 id / 起点 / 截止」落盘（
 * checkpoint 与数据库里必须是同一组绝对时刻，否则重启后的墙钟就换了基准，S-c 锁着）。
 *
 * 三条口径（与 {@link markStarted} 同一套）：
 *
 * 1. **只填还是 NULL / 空串的列**，之后不覆盖（重放 / 并发不会再改）。`status` / `progress` / `result` /
 *    `error` / `completed_at` 一律不写，事件表也**不写**：没有发生状态迁移。
 * 2. 只在该行 `running` 时写：定时运行的行建出来就是 `running`；工单 / 分身**不**用它（它们那四列由
 *    `apply(queued→running)` 写，写两次就是两个写口）。
 * 3. `deadlineAt` 只有定时运行传（工单 / 分身那套钟不读 `deadline_at`，写了就是假的截止时间）。
 */
export function stampOpenColumns(
  db: DatabaseSync,
  input: {
    workId: string;
    sessionConversationId: string;
    runtimeTaskId: string;
    startedAt: number;
    deadlineAt?: number;
    now: number;
  },
): boolean {
  const result = cachedPrepare(
    db,
    `UPDATE work_items
          SET session_conversation_id = CASE WHEN session_conversation_id IS NULL OR session_conversation_id = ''
                                             THEN ? ELSE session_conversation_id END,
              runtime_task_id = CASE WHEN runtime_task_id IS NULL OR runtime_task_id = ''
                                     THEN ? ELSE runtime_task_id END,
              started_at = COALESCE(started_at, ?),
              deadline_at = COALESCE(deadline_at, ?),
              updated_at = ?
        WHERE id = ? AND status = 'running'`,
  ).run(
      input.sessionConversationId,
      input.runtimeTaskId,
      input.startedAt,
      input.deadlineAt ?? null,
      input.now,
      input.workId,
    );
  return Number(result.changes) > 0;
}

/**
 * 续跑轮的 `runtime_task_id`：**窄写入**，不是状态迁移。
 *
 * 为什么需要它（G4 缺口的第二条）：`failed→running`（{@link applyWorkStatus}）在 harness 新任务 id **还没回来**
 * 的时候就得提交——它是 claim 本身（规格 §2.2 的 `failed→running` 一格）；而同一条 `UPDATE` 的「副作用」列里
 * 没有 `runtime_task_id` 的语义（那格写的是 `resume_round+1`），同态写入也不进 `applyWorkStatus`
 * （同态只改 `progress` / `updated_at`）。所以补这一个窄函数，由接线方在 `createTask` 返回后调用一次，
 * 而**不**给写口加一个相位。
 *
 * 三条口径：
 *
 * 1. **只碰 `runtime_task_id`**（外加 `updated_at` 这个记账列：`now` 只给它用）。`status` / `started_at` /
 *    `deadline_at` / `completed_at` / `failure_reason` / `resume_round` 一律不写，事件表也**不写**——
 *    它没有发生状态迁移。与 G3 的 `WorkTaskDeps.markStarted`（`open` 的四列落列）不是同一个东西，别混。
 * 2. **只在该行还没终态（`queued` / `running`）、且这一列还是空/NULL 时写**：第一次调用赢，之后
 *    `changes === 0` 返回 `false`——幂等、只填一次，重放不会把更晚的 id 盖回旧的。调用方不用分辨「已经填过」
 *    和「行已经终态」。`queued` 也要认（G4b-wire）：派发返回时行还是 `queued`（`queued→running` 是 `open` 的
 *    `apply`），可这一列不写上，`open` 一抛错行就既没终态也没 harness id——`cancel_task` 会当成「还没启动」，
 *    `reconcile` 也认不出该 abort 谁。
 * 3. 空 id 是**调用方 bug**，不是重放：抛错，不静默当 `false`——那等于把「id 没拿到」藏起来。
 */
export function markStarted(db: DatabaseSync, workId: string, runtimeTaskId: string, now: number): boolean {
  const id = typeof runtimeTaskId === 'string' ? runtimeTaskId.trim() : '';
  if (id === '') {
    throw new Error('markStarted: runtimeTaskId 不能为空（空 id 不是「没有」，是调用方没拿到）');
  }
  if (!Number.isFinite(now)) {
    throw new Error(`markStarted: now 不是有限数：${String(now)}`);
  }
  const result = cachedPrepare(
    db,
    `UPDATE work_items
          SET runtime_task_id = ?, updated_at = ?
        WHERE id = ? AND status IN ('queued', 'running') AND (runtime_task_id IS NULL OR runtime_task_id = '')`,
  ).run(id, now, workId);
  return Number(result.changes) > 0;
}
