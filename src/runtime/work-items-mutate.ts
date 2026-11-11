/**
 * `work_items` 的正向写入（C1-f2 工单 C）。
 *
 * 方案：`docs/refactor/c1f2-plan.md` §4（写路径）与 §7 C（签名块照抄，名字别改）。规格：
 * `docs/refactor/01-spec-workitems-migration.md` §1–§2。分工：本模块**只写** `work_items`——不碰旧三表、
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
 * 2. **`claimAssignmentContinue` 的原子性就是那条 `UPDATE` 的 `WHERE`。** 不先 `SELECT` 再 `UPDATE`：
 *    并发两次只有一个改得到行，另一个 `changes=0`，`resume_round` 只加一次（D146 的双击）。
 * 3. **定时运行的槽位唯一性在部分索引 `idx_work_items_routine_slot` 上**，不是主键
 *    （`(schedule_id, scheduled_at) WHERE kind='routine_run' AND scheduled_at IS NOT NULL`，工单 A 已建）。
 *    `upsertRoutineRow` 返回 `false` = 槽位已被**另一行**占掉、本次一行都没写；`true` = 这一行被写入
 *    （首插或更新）。
 *
 * 类型只从 `work-items-read.ts` **import type**（`WorkItemRow`）：写路径不产生对读模块的运行依赖。
 */
import type { DatabaseSync } from 'node:sqlite';
import type { BoardTask, ScheduledTaskRun, SubagentRun } from '../domain/types.js';
import type { WorkItemRow } from './work-items-read.js';

/**
 * 父链上限：与 `work-items-read.ts` 的 `DEPTH_LIMIT` 同值（规格 §3.1 / 步骤 5 的环上限都是 100）。
 *
 * 这里另抄一个字面量而不是 import——那个是运行时常量，import 它就让写模块依赖读模块了（见文件头）。
 * 两处不等长的话，写路径挂上一条读路径会判成「超上限」的父链，测试 `test/work-items-mutate.test.ts` 钉住。
 */
const PARENT_CHAIN_LIMIT = 100;

/** 空串按「没有」处理（`work_items` 的空串会话 id 不是 id，与回填的 `conversationText()` 同一条）。 */
function textOrNull(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

/** 可选整数列：`undefined` / `null` / 非数一律写 NULL（`node:sqlite` 不接受 `undefined` 当参数）。 */
function intOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : null;
}

/** §3.1 的五列 + `status` 之外，三个 `upsert*` 共用的参数收口：调用方给的对象可能缺可选字段。 */
type Row = WorkItemRow;

export function upsertAssignment(db: DatabaseSync, task: BoardTask): void {
  throw new Error('upsertAssignment: not implemented');
}

export function claimAssignmentContinue(
  db: DatabaseSync,
  taskId: string,
  now: number,
): { claimed: boolean; round: number } {
  throw new Error('claimAssignmentContinue: not implemented');
}

export function upsertSubagentRow(db: DatabaseSync, run: SubagentRun): void {
  throw new Error('upsertSubagentRow: not implemented');
}

export function upsertRoutineRow(db: DatabaseSync, run: ScheduledTaskRun): boolean {
  throw new Error('upsertRoutineRow: not implemented');
}

export function pruneRoutineRows(db: DatabaseSync, keepPerSchedule: number): number {
  throw new Error('pruneRoutineRows: not implemented');
}

/** 骨架阶段的占位：让 `Row` 这个类型别名在实现填完之前不被 TS 判成未使用。 */
export type WorkItemWriteRow = Row;
