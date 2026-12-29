/**
 * `work_items` 的正向写入（C1-f2 工单 C）。
 *
 * 方案：c1f2-plan §4（写路径）与 §7 C（签名块照抄，名字别改）。规格：
 * 01-spec-workitems-migration §1–§2。分工：本模块**只写** `work_items`——不碰旧三表、
 * 不开事务（调用方决定）、不改 `BotDb` 的方法体、不加迁移。接线工单 D 把 `BotDb` 的写方法改成调这里，
 * `work.ts` / `scheduler.ts` / `assignment.ts` / `subagent.ts` 一行不改。
 *
 * 三条口径写歪了就会静默丢数据，先放在这里：
 *
 * 1. **回填的 `ON CONFLICT(id) DO NOTHING` 不是 upsert。** 回填只插一次（已有行永不覆盖，`work-items-write.ts`），
 *    写路径是「同一 id 第二次必须是 **UPDATE**」——继续、改进度、收口全押在这上面。三个 `upsert*` 因此都是
 *    `ON CONFLICT(id) DO UPDATE`，UPDATE 列表覆盖该 kind 的**全部可变列**（含 `status` 与 §3.1 的五列）。
 *    哪些列永不覆盖写在各函数上：`id` / `kind` / `created_at` 这类「这一行是什么」的列由第一次写入定终身；
 *    把整个 `task` 展开重写一遍会让一个过期的副本把来源会话、轮次、改向令牌悄悄改掉。
 * 2. **定时运行的槽位唯一性在部分索引 `idx_work_items_routine_slot` 上**，不是主键
 *    （`(schedule_id, scheduled_at) WHERE kind='routine_run' AND scheduled_at IS NOT NULL`，工单 A 已建）。
 *    `upsertRoutineRow` 返回 `false` = 槽位已被**另一行**占掉、本次一行都没写；`true` = 这一行被写入
 *    （首插或更新）。
 *
 * 类型只从 `work-items-read.ts` **import type**（`WorkItemRow`）：写路径不产生对读模块的运行依赖。
 */
import type { DatabaseSync } from 'node:sqlite';
import type { BoardTask, ModelRef, ScheduledTaskRun, SubagentRun, ThinkingLevel } from '../domain/types.js';
import type { WorkItemStatus } from './work-items-map.js';
import type { WorkItemRow } from './work-items-read.js';
import { cachedPrepare } from '../util/db.js';

/**
 * 父链上限：与 `work-items-read.ts` 的 `DEPTH_LIMIT` 同值（规格 §3.1 / 步骤 5 的环上限都是 100）。
 *
 * 这里另抄一个字面量而不是 import——那个是运行时常量，import 它就让写模块依赖读模块了（见文件头）。
 * 两处不等长的话，写路径挂上一条读路径会判成「超上限」的父链。导出它只为让
 * `test/work-items-mutate.test.ts` 钉住两边相等（`DEPTH_LIMIT` 由测试运行时常量导入，写模块不 import 它）。
 */
export const PARENT_CHAIN_LIMIT = 100;

/** 空串按「没有」处理（`work_items` 的空串会话 id 不是 id，与回填的 `conversationText()` 同一条）。 */
function textOrNull(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

/** 可选数列：`undefined` / `null` / 非数一律写 NULL（`node:sqlite` 不接受 `undefined` 当参数）。 */
function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** `turns` / `resume_round` 这类整数列：同一个口子，顺手截掉小数。 */
function intOrNull(value: unknown): number | null {
  const number = numberOrNull(value);
  return number === null ? null : Math.trunc(number);
}

/**
 * 「来源会话对上唯一一行」的候选：与 `resolveWorkItemParents` / `resolveParent`（`work-items-map.ts`）同一条规则。
 *
 * `LIMIT 2` 就够判断「唯一 / 多候选」——多候选一个都不挂（不挑最新的一行当父）。
 */
function parentCandidates(db: DatabaseSync, sessionConversationId: string, excludeId: string): string[] {
  const rows = cachedPrepare(
    db,
    'SELECT id FROM work_items WHERE session_conversation_id = ? AND id <> ? ORDER BY id LIMIT 2',
  ).all(sessionConversationId, excludeId) as unknown as { id: unknown }[];
  return rows.map((row) => String(row.id));
}

/**
 * 沿 `start` 的父链往上走，绕回 `targetId` 就是环（与 `work-items-map.ts` 的 `chainReturnsTo` 同一条）。
 *
 * 中途 0 / 多候选就停：那边本来就不会挂上父，构不成绕回本行的环。走满 {@link PARENT_CHAIN_LIMIT} 条边仍不收敛
 * 也当环（「不挂」比挂出一条 100 层的链安全）。
 */
function chainReturnsTo(db: DatabaseSync, start: string, targetId: string): boolean {
  const seen = new Set<string>();
  let current: string | null = start;
  for (let step = 0; step <= PARENT_CHAIN_LIMIT; step += 1) {
    if (current === null) return false;
    if (current === targetId) return true;
    if (seen.has(current)) return true;
    seen.add(current);
    const row = cachedPrepare(db, 'SELECT origin_conversation_id FROM work_items WHERE id = ?').get(current) as
      | Pick<WorkItemRow, 'origin_conversation_id'>
      | undefined;
    const up = textOrNull(row?.origin_conversation_id);
    if (up === null) return false;
    const next = parentCandidates(db, up, current);
    current = next.length === 1 ? next[0] : null;
  }
  return true;
}

/**
 * 写入时算父链：`parent_work_id` = 「`session_conversation_id` 等于本行来源会话」的那一行的 id。
 *
 * 与回填（`resolveWorkItemParents`）三条一致：唯一候选才挂、0 / 多候选都不挂（不猜）、候选的父链绕回本行也不挂。
 * 回填只跑一次，而切换之后新派的工单当场就要有父链（看板的 `depth`、`parent-terminal` 都读它），
 * 不能「等下次启动重算」。来源会话与执行会话在插入后不变，所以同一行反复 upsert 得到的父链是稳定的。
 */
function assignmentParent(db: DatabaseSync, id: string, origin: string | null): string | null {
  if (origin === null) return null;
  const candidates = parentCandidates(db, origin, id);
  if (candidates.length !== 1) return null;
  return chainReturnsTo(db, candidates[0], id) ? null : candidates[0];
}

/**
 * 写一张工单（`kind='assignment'`）。同一 id 第二次进来是 **UPDATE**，不是回填的 `DO NOTHING`。
 *
 * **永不覆盖**（UPDATE 列表里没有它们，理由逐条写在这里，免得下次有人「顺手补全」）：
 *
 * - `id` / `kind`：行身份。
 * - `owner_bot_id` / `origin_conversation_id`（`fromBotId` / `fromConversationId`）：派单方与来源会话，
 *   一次派单一个来源；后续每次状态写入都带着同样的值，覆盖只会让「谁派的、父链怎么接」随笔误改。
 * - `executor_bot_id`（`toBotId`）：转派要新 id，不在原行上改（与今天 `db.ts` 的 `upsertTask` UPDATE 列表一致）。
 * - `created_at`：工单的诞生时间；变化由 `updated_at` 表达。
 * - `continue_of`：工单没有「继续」的来源（§4），这一行永远是 NULL。
 * - `pending_change_id`：归 `setPendingChange` 所有（D55 一个会话一个令牌）。upsert 的入参里没有它，
 *   若在这里覆盖就会把用户还没确认的改向令牌抹掉。
 * - 定时运行专有的 `schedule_id` / `started_at` / `deadline_at` / `delivered_at` / `scheduled_at` /
 *   `skip_reason` / `woken_at`：工单这一行不带它们，INSERT 用列默认值（NULL / `'{}'`），UPDATE 不碰。
 * - `meta`：INSERT 写入初始模型/思考等级/上下文窗口，UPDATE 不碰（避免抹掉投递账本与实时修补的用量）。
 */
export function upsertAssignment(db: DatabaseSync, task: BoardTask): void {
  const origin = textOrNull(task.fromConversationId);
  const parent = assignmentParent(db, task.id, origin);
  cachedPrepare(
    db,
    `INSERT INTO work_items (
       id, kind, owner_bot_id, executor_bot_id, parent_work_id, origin_conversation_id, executor_dm_id,
       session_conversation_id, runtime_task_id, status, continue_of, title, spec, progress, result, error,
       turns, cost, priority, created_at, updated_at, completed_at, failure_reason, resume_round, meta
     ) VALUES (
       ?, 'assignment', ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
     )
     ON CONFLICT(id) DO UPDATE SET
       parent_work_id = excluded.parent_work_id,
       executor_dm_id = excluded.executor_dm_id,
       session_conversation_id = excluded.session_conversation_id,
       runtime_task_id = excluded.runtime_task_id,
       status = excluded.status,
       title = excluded.title,
       spec = excluded.spec,
       progress = excluded.progress,
       result = excluded.result,
       error = excluded.error,
       turns = excluded.turns,
       cost = excluded.cost,
       priority = excluded.priority,
       updated_at = excluded.updated_at,
       completed_at = excluded.completed_at,
       failure_reason = excluded.failure_reason,
       resume_round = excluded.resume_round`,
  ).run(
    task.id,
    task.fromBotId,
    task.toBotId,
    parent,
    origin,
    textOrNull(task.conversationId),
    textOrNull(task.taskConversationId),
    textOrNull(task.runtimeTaskId),
    task.status,
    task.title,
    task.spec ?? '',
    task.progress ?? '',
    task.result ?? '',
    task.error ?? '',
    intOrNull(task.turns),
    numberOrNull(task.cost),
    task.priority ?? null,
    intOrNull(task.createdAt),
    intOrNull(task.updatedAt),
    intOrNull(task.completedAt),
    task.failureReason ?? '',
    intOrNull(task.resumeRound) ?? 0,
    workRuntimeMetaJson(task),
  );
}

/**
 * 只改一行的 `progress`（**不改 `status`**）。
 *
 * 存在的理由：终态是 `applyWorkStatus` 的活（G1），而 `progress` 不入那张字段表（`work-status.ts`
 * 的 `WorkStatusField` 里没有它）。旧定义在 report / abort 之后写的那几句人话（「已完成」/「已取消」/
 * 失败文案）要跟着搬，但**不能**再 `upsertTask` 整行写一遍——那会把 `status` 也写回去，成为第二个状态写口。
 * 所以这里只允许一条单列 UPDATE：`WHERE id = ?`，`changes=0` 返回 `false`。
 *
 * `now` 由调用方给，不读墙钟（与 `markStarted` 同一条）。
 */
export function setWorkItemProgress(db: DatabaseSync, workId: string, progress: string, now: number): boolean {
  const result = cachedPrepare(db, 'UPDATE work_items SET progress = ?, updated_at = ? WHERE id = ?').run(
    progress,
    now,
    workId,
  );
  return Number(result.changes ?? 0) > 0;
}

export interface WorkRuntimeMetaPatch {
  model?: ModelRef;
  modelName?: string;
  thinkingLevel?: ThinkingLevel;
  contextTokens?: number;
  contextWindow?: number;
}

function validModelRef(model: ModelRef | undefined): ModelRef | undefined {
  if (
    model &&
    typeof model.provider === 'string' &&
    model.provider &&
    typeof model.modelId === 'string' &&
    model.modelId
  ) {
    return { provider: model.provider, modelId: model.modelId };
  }
  return undefined;
}

/** 工作项行的 `meta` JSON：只在创建时记录 `model` / `modelName` / `thinkingLevel` / `contextTokens` / `contextWindow`；缺席留 `{}`。 */
function workRuntimeMetaJson(item: WorkRuntimeMetaPatch): string {
  const payload: Record<string, unknown> = {};
  const model = validModelRef(item.model);
  if (model) payload.model = model;
  if (typeof item.modelName === 'string' && item.modelName.trim()) payload.modelName = item.modelName.trim();
  if (item.thinkingLevel) payload.thinkingLevel = item.thinkingLevel;
  if (typeof item.contextTokens === 'number' && Number.isFinite(item.contextTokens) && item.contextTokens >= 0) {
    payload.contextTokens = Math.round(item.contextTokens);
  }
  if (typeof item.contextWindow === 'number' && Number.isFinite(item.contextWindow) && item.contextWindow > 0) {
    payload.contextWindow = Math.round(item.contextWindow);
  }
  return JSON.stringify(payload);
}

/**
 * 窄修补工作项 `meta` 里的运行时配置与上下文用量（仅更新显式传入的键，不动 `receipt` / `notify` / `trigger` 等）。
 * 同步用 `MAX(updated_at, now)` 推进更新时间，避免前端 SSE 乱序保护丢弃更新。
 */
export function patchWorkRuntimeMeta(
  db: DatabaseSync,
  workId: string,
  patch: WorkRuntimeMetaPatch,
  now: number,
): boolean {
  const assignments: string[] = [];
  const params: (string | number)[] = [];

  const model = validModelRef(patch.model);
  if (model) {
    assignments.push("'$.model', json(?)");
    params.push(JSON.stringify(model));
  }
  if (typeof patch.modelName === 'string' && patch.modelName.trim()) {
    assignments.push("'$.modelName', ?");
    params.push(patch.modelName.trim());
  }
  if (patch.thinkingLevel) {
    assignments.push("'$.thinkingLevel', ?");
    params.push(patch.thinkingLevel);
  }
  if (typeof patch.contextTokens === 'number' && Number.isFinite(patch.contextTokens) && patch.contextTokens >= 0) {
    assignments.push("'$.contextTokens', ?");
    params.push(Math.round(patch.contextTokens));
  }
  if (typeof patch.contextWindow === 'number' && Number.isFinite(patch.contextWindow) && patch.contextWindow > 0) {
    assignments.push("'$.contextWindow', ?");
    params.push(Math.round(patch.contextWindow));
  }
  if (assignments.length === 0) return false;

  const ts = typeof now === 'number' && Number.isFinite(now) ? Math.trunc(now) : 0;
  params.push(ts, workId);
  const result = db
    .prepare(
      `UPDATE work_items
          SET meta = json_set(
                CASE WHEN json_valid(meta) AND json_type(meta) = 'object' THEN meta ELSE '{}' END,
                ${assignments.join(', ')}
              ),
              updated_at = MAX(updated_at, ?)
        WHERE id = ?`,
    )
    .run(...params);
  return Number(result.changes ?? 0) > 0;
}

/**
 * 写一次分身运行（`kind='subagent'`）。同一 id 第二次进来是 **UPDATE**。
 *
 * **永不覆盖**：`id` / `kind` / `owner_bot_id` / `executor_bot_id`（都是 `botId`）/ `origin_conversation_id`
 * （`parentConversationId`）/ `created_at` / `continue_of` / `round` / `title` / `spec` / `meta`。前六个与今天
 * `db.ts` 的 `upsertSubagent` 的 UPDATE 列表一致；`continue_of` / `round` 是 D149 的链：一次继续只抬一次
 * 轮次，让一个过期的 spread 把链重新指一遍就会出现两条互不承认的链（`subagentContinuedBy` 按
 * `continue_of` 找，重写后旧的那一轮再也找不到它的下一轮）。`meta` 在创建时记录分身模型与思考等级。
 *
 * `continue_of` / `round` 只在 INSERT 写，缺省值与 `db.ts` 同：`continueOf` 空 = 第一轮，`round` 空 = 1。
 */
export function upsertSubagentRow(db: DatabaseSync, run: SubagentRun): void {
  cachedPrepare(
    db,
    `INSERT INTO work_items (
       id, kind, owner_bot_id, executor_bot_id, origin_conversation_id, session_conversation_id,
       runtime_task_id, status, continue_of, round, title, spec, progress, result, error, turns, cost,
       created_at, updated_at, completed_at, meta
     ) VALUES (
       ?, 'subagent', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
     )
     ON CONFLICT(id) DO UPDATE SET
       session_conversation_id = excluded.session_conversation_id,
       runtime_task_id = excluded.runtime_task_id,
       status = excluded.status,
       progress = excluded.progress,
       result = excluded.result,
       error = excluded.error,
       updated_at = excluded.updated_at,
       completed_at = excluded.completed_at,
       turns = excluded.turns,
       cost = excluded.cost`,
  ).run(
    run.id,
    run.botId,
    run.botId,
    textOrNull(run.parentConversationId),
    textOrNull(run.subagentConversationId),
    textOrNull(run.runtimeTaskId),
    run.status,
    textOrNull(run.continueOf),
    intOrNull(run.round) ?? 1,
    run.title,
    run.spec ?? '',
    run.progress ?? '',
    run.result ?? '',
    run.error ?? '',
    intOrNull(run.turns),
    numberOrNull(run.cost),
    intOrNull(run.createdAt),
    intOrNull(run.updatedAt),
    intOrNull(run.completedAt),
    workRuntimeMetaJson(run),
  );
}

/** `meta` 只放 `trigger`（§4）。`'manual'` 之外一律 `'scheduled'`，与 `toScheduledTaskRun()` / `readRoutineRun()` 同。 */
function routineTrigger(trigger: unknown): 'manual' | 'scheduled' {
  return trigger === 'manual' ? 'manual' : 'scheduled';
}

/**
 * 写一行定时运行（`kind='routine_run'`），返回「这一行是否被写入」。
 *
 * **返回值**：`true` = 本次 INSERT 或 UPDATE 真的写了（`changes=1`）；`false` = 槽位
 * `(schedule_id, scheduled_at)` 已经被**另一行**占着，本次一行都没写。两个分支都由同一句 SQL 判：
 * 主键冲突走 `DO UPDATE`（它的 `WHERE NOT EXISTS` 拦住「把这一行搬进别人占着的槽」），
 * 槽位冲突走 `DO NOTHING`。不能拿 `INSERT OR IGNORE`：它会连**主键**撞车也一起吃成 `false`
 * （那是 id 重复，不是槽位重复，必须响）。
 *
 * 与回填的分工就写在这里：回填的 `ON CONFLICT(id) DO NOTHING` 永不覆盖，这里是同一 id 第二次就 UPDATE——
 * 「运行中 → 完成 / 跳过 / 叫醒」全靠它。
 *
 * **永不覆盖**：`id` / `kind` / `owner_bot_id` / `executor_bot_id` / `schedule_id`（一次运行只属于一个计划）/ 
 * `started_at` / `created_at`（首插用 `started_at`，此后不变）/ `meta`（`trigger` 是本次运行怎么起的，
 * 不是可变状态）/ 工单与分身专有的列。`updated_at` 对运行行是**派生的**：
 * `COALESCE(completed_at, started_at)`——用墙钟写的话，同一行「本模块写的」与「回填抄的」会差一个时间，
 * `updated_at` 就不再能当「这一行什么时候变的」用。
 *
 * `scheduled_at` / `skip_reason` / `woken_at` 参加 UPDATE（D151 / §3.1）。三条列的顺序与
 * `db.ts` 的 `upsertScheduledTaskRun` 一致。
 */
export function upsertRoutineRow(db: DatabaseSync, run: ScheduledTaskRun): boolean {
  const result = cachedPrepare(
    db,
    `INSERT INTO work_items (
         id, kind, owner_bot_id, executor_bot_id, session_conversation_id, runtime_task_id,
         status, title, spec, progress, result, error, turns, cost, schedule_id,
         started_at, delivered_at, created_at, updated_at, completed_at, meta, scheduled_at,
         skip_reason, woken_at
       ) VALUES (
         ?, 'routine_run', ?, ?, ?, ?, ?, '', '', '', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
       )
       ON CONFLICT(id) DO UPDATE SET
         status = excluded.status,
         session_conversation_id = excluded.session_conversation_id,
         runtime_task_id = excluded.runtime_task_id,
         completed_at = excluded.completed_at,
         turns = excluded.turns,
         cost = excluded.cost,
         result = excluded.result,
         error = excluded.error,
         delivered_at = excluded.delivered_at,
         scheduled_at = excluded.scheduled_at,
         skip_reason = excluded.skip_reason,
         woken_at = excluded.woken_at,
         updated_at = excluded.updated_at
       WHERE NOT EXISTS (
         SELECT 1 FROM work_items AS other
          WHERE other.kind = 'routine_run'
            AND other.schedule_id = excluded.schedule_id
            AND other.scheduled_at = excluded.scheduled_at
            AND other.id <> excluded.id
       )
       ON CONFLICT(schedule_id, scheduled_at)
         WHERE kind = 'routine_run' AND scheduled_at IS NOT NULL
         DO NOTHING`,
  ).run(...routineRowValues(run));
  return Number(result.changes ?? 0) > 0;
}

/**
 * 定时运行行的 20 个绑定值，{@link upsertRoutineRow} 与 {@link insertRoutineRowIfSlotFree} 共用一份。
 *
 * 两条语句的列顺序必须一致；各拄一遍不会报错，只会把值写错列（如把 `started_at` 写进 `delivered_at`）。
 * `updated_at` 对运行行是**派生的**：`COALESCE(completed_at, started_at)`（见 `upsertRoutineRow`）。
 */
function routineRowMetaJson(run: ScheduledTaskRun): string {
  const payload: Record<string, unknown> = { trigger: routineTrigger(run.trigger) };
  const model = validModelRef(run.model);
  if (model) {
    payload.model = model;
    if (typeof run.modelName === 'string' && run.modelName.trim()) {
      payload.modelName = run.modelName.trim();
    }
  }
  if (run.thinkingLevel) payload.thinkingLevel = run.thinkingLevel;
  return JSON.stringify(payload);
}

function routineRowValues(run: ScheduledTaskRun): (string | number | null)[] {
  const startedAt = intOrNull(run.startedAt);
  const completedAt = intOrNull(run.completedAt);
  return [
    run.id,
    run.botId,
    run.botId,
    textOrNull(run.workerConversationId),
    textOrNull(run.runtimeTaskId),
    run.status,
    run.result ?? '',
    run.error ?? '',
    intOrNull(run.turns),
    numberOrNull(run.cost),
    run.scheduleId,
    // `started_at` / `created_at` 是 NOT NULL：缺了就让约束抛（不编一个「现在」）。
    startedAt,
    intOrNull(run.notifiedAt),
    startedAt,
    completedAt ?? startedAt,
    completedAt,
    routineRowMetaJson(run),
    intOrNull(run.scheduledAt),
    textOrNull(run.skipReason),
    intOrNull(run.wokenAt),
  ];
}

/**
 * 写一行定时运行，**只在槽位（与主键）空着时**才插——`BotDb.insertScheduledTaskRunIfSlotFree` 的语句。
 *
 * `ON CONFLICT DO NOTHING`（不带冲突目标）：主键与部分唯一索引 `idx_work_items_routine_slot` 都归入
 * 「没写进去」，与今天 `INSERT OR IGNORE INTO scheduled_task_runs` 同语义（那是槽位认领的并发闸：两次 tick 只有
 * 一次拿到 `changes=1`）。要「同一 id 第二次是 UPDATE」请用 {@link upsertRoutineRow}。
 */
export function insertRoutineRowIfSlotFree(db: DatabaseSync, run: ScheduledTaskRun): boolean {
  const result = cachedPrepare(
    db,
    `INSERT INTO work_items (
         id, kind, owner_bot_id, executor_bot_id, session_conversation_id, runtime_task_id,
         status, title, spec, progress, result, error, turns, cost, schedule_id,
         started_at, delivered_at, created_at, updated_at, completed_at, meta, scheduled_at,
         skip_reason, woken_at
       ) VALUES (
         ?, 'routine_run', ?, ?, ?, ?, ?, '', '', '', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
       )
       ON CONFLICT DO NOTHING`,
  ).run(...routineRowValues(run));
  return Number(result.changes ?? 0) > 0;
}

/**
 * 删一行定时运行（`claimScheduledRunSlot` 发现计划行已经不在了，把它刚写的孤儿收回）。
 * `kind` 一并限制：同一个 id 不可能是别的 kind。
 */
export function deleteRoutineRow(db: DatabaseSync, id: string): void {
  cachedPrepare(db, "DELETE FROM work_items WHERE id = ? AND kind = 'routine_run'").run(id);
}

/** 删一个计划的全部运行行（`BotDb.deleteScheduledTask` 连带删历史的那一句）。 */
export function deleteRoutineRowsOfSchedule(db: DatabaseSync, scheduleId: string): void {
  cachedPrepare(db, "DELETE FROM work_items WHERE kind = 'routine_run' AND schedule_id = ?").run(scheduleId);
}

/** 删一个 Bot 的全部运行行（`BotDb.deleteScheduledTasksByBot`）。 */
export function deleteRoutineRowsOfBot(db: DatabaseSync, botId: string): void {
  cachedPrepare(db, "DELETE FROM work_items WHERE kind = 'routine_run' AND executor_bot_id = ?").run(botId);
}

/**
 * 改向令牌（D55，一个工单会话一个）。归 `setPendingChange` 所有：`upsertAssignment` 的 UPDATE 不碰这一列，
 * 否则一次带旧值的状态写入会把用户还没确认的令牌抹掉。
 */
export function setPendingChangeId(db: DatabaseSync, taskId: string, token: string | null): void {
  cachedPrepare(db, "UPDATE work_items SET pending_change_id = ? WHERE id = ? AND kind = 'assignment'").run(
    token,
    taskId,
  );
}

/**
 * 保留（D43 / G-46 / D157）：每个计划**两个池各留 `keepPerSchedule` 行**，外加清掉父计划已不存在的孤儿运行。
 * `running` 不进任何池。返回删掉的行数。
 *
 * 两个池，因为「跳过不是结果」：一个每 tick 都撞上自己上一轮的长时间任务会一小时写 60 条 `skipped`，
 * 把真实结果挤出同一个 `started_at` 窗口（G-46 的原报）。所以：
 *
 * - **真实池** = `status NOT IN ('running','skipped')`，按 `started_at DESC`（运行发生的时刻）排序；
 * - **跳过池** = `status = 'skipped'`，按**槽位** `COALESCE(scheduled_at, started_at) DESC` 排：`scheduled_at`
 *   是没跑成的那个 `next_run_at`，`started_at` 只是「什么时候发现的」（overlap 是 tick 时刻，`restart-miss`
 *   是**重启**时刻），一串 skips 可能共享一个 `started_at`。
 *
 * 两条语句不相交（`= 'skipped'` vs `NOT IN ('running','skipped')`），合起来覆盖除 `running` 之外的所有行，
 * 所以同一个窗口再跑一次什么都不删。未知状态落进真实池（安全默认：不能变成永不清理的垃圾）。
 * 语句与 `db.ts` 的 `pruneScheduledTaskRuns` 逐字对应，只多了 `kind = 'routine_run'`。
 */
export function pruneRoutineRows(db: DatabaseSync, keepPerSchedule: number): number {
  if (!Number.isFinite(keepPerSchedule) || keepPerSchedule < 0) return 0;
  const keep = Math.trunc(keepPerSchedule);
  let removed = 0;
  // 孤儿：计划行已经不在了。`schedule_id` 为 NULL 的运行行不会被这句删掉（`NOT IN` 遇 NULL 不成真）——
  // 真实写入永远带 `schedule_id`（`scheduled_tasks.id`），这条只为旧行 / 手写行。
  const orphan = cachedPrepare(
    db,
    `DELETE FROM work_items
        WHERE kind = 'routine_run' AND status <> 'running'
          AND schedule_id NOT IN (SELECT id FROM scheduled_tasks)`,
  ).run();
  removed += Number(orphan.changes ?? 0);

  const realPool = cachedPrepare(
    db,
    `DELETE FROM work_items
      WHERE kind = 'routine_run' AND schedule_id = ?
        AND status NOT IN ('running', 'skipped') AND id NOT IN (
          SELECT id FROM work_items
           WHERE kind = 'routine_run' AND schedule_id = ? AND status NOT IN ('running', 'skipped')
           ORDER BY started_at DESC, id DESC LIMIT ?
        )`,
  );
  const skippedPool = cachedPrepare(
    db,
    `DELETE FROM work_items
      WHERE kind = 'routine_run' AND schedule_id = ? AND status = 'skipped' AND id NOT IN (
          SELECT id FROM work_items
           WHERE kind = 'routine_run' AND schedule_id = ? AND status = 'skipped'
           ORDER BY COALESCE(scheduled_at, started_at) DESC, started_at DESC, id DESC LIMIT ?
        )`,
  );

  const scheduleIds = cachedPrepare(db, 'SELECT id FROM scheduled_tasks').all() as unknown as {
    id: unknown;
  }[];
  for (const schedule of scheduleIds) {
    const id = String(schedule.id);
    removed += Number(realPool.run(id, id, keep).changes ?? 0);
    removed += Number(skippedPool.run(id, id, keep).changes ?? 0);
  }
  return removed;
}

/**
 * 定时运行收尾的窄写：只补 `turns` / `cost` 两列（`applyWorkStatus` 不接受这两列，§2.3 第 7 步）。
 *
 * D2 从 `src/runtime/routine-settle.ts` 搬来：SQL 文本、参数顺序与 plain `db.prepare` 的用法逐字保留；
 * 不 `SET status`（状态是 `apply` 的活）。`deleteAfterRun` 已经把运行行删掉时 0 行，无害。
 */
export function updateRoutineRunStats(
  db: DatabaseSync,
  input: { turns: number | null; cost: number | null; runId: string; status: WorkItemStatus },
): void {
  db.prepare(
    `UPDATE work_items SET turns = COALESCE(?, turns), cost = COALESCE(?, cost)
               WHERE id = ? AND kind = 'routine_run' AND status = ?`,
  ).run(input.turns, input.cost, input.runId, input.status);
}
