/**
 * `app.work` 的 kind 策略与定时运行的时钟（C1-g 工单 G2）。
 *
 * 方案：[c1g-h-i-plan.md](../../docs/archive/refactor/c1g-h-i-plan.md) §1.6；策略表原文：
 * [01 §3.4](../../docs/archive/refactor/01-bot-session-collab.md)；时钟来源：S-c（#180，D162）。
 *
 * 这里只有两样东西，都是**纯函数**：不碰库、不读 `Date.now()`、不发通知、不注册任务、不改 `scheduler.ts`。
 *
 * 1. {@link workKindPolicy}：`assignment` / `subagent` / `routine_run` 的**四行差异**（执行会话身份、回执目标、
 *    能不能续用、能不能再开分身）。三种工作项共用一个 `app.work` durable 任务，差异全在这张表里——把它抄进
 *    相位代码就等于又写了三个状态机，M1 那个「三个执行状态机重复」又要长回来。
 * 2. {@link routineClock}：定时运行的墙钟。**只转调** {@link scheduledRunClock}（从 `scheduler.ts` 迁入本模块以
 *    消除循环依赖）：一行算术都不许重写——重启后按真实起始算剩余、旧 checkpoint 只补写一次、过点不补跑，
 *    这三条全在那一份实现里（`test/routine-timeout-restart.test.ts` 锁着）。
 *
 * **等待不在本文件**：`await` 相位用 `runtime.sleepUntil(now + 切片, checkpoint)` 切片（5 秒），禁止把
 * `defineRunTask` 里 `setTimer` 赛跑那段搬进新任务——那是「重启续满一个窗」的唯一来源。
 */
import type { WorkItemKind } from '../db/work-items-map.js';

/** `work_items.kind`（七值 `status` 之外的三种工作项）。 */
export type WorkKind = WorkItemKind;

/** 三种 `kind`，顺序固定（看板 / 文档 / 测试按这个顺序枚举）。 */
export const WORK_KINDS: readonly WorkKind[] = ['assignment', 'subagent', 'routine_run'] as const;

/**
 * 执行会话身份（策略表第一行）：
 *
 * - `executor-task`：执行方 Bot 的**工单会话**（`kind='task'`，owner 是本轮 harness 任务）。
 * - `self-subagent`：同 Bot 的**分身会话**。
 * - `self-scheduled`：同 Bot 的**定时会话**。
 */
export type WorkSessionIdentity = 'executor-task' | 'self-subagent' | 'self-scheduled';

/**
 * 回执目标（策略表第二行）：
 *
 * - `delegator`：派单方会话（定时任务的执行会话不派活，D230；D121 时期的旧行派单方已是 DM）。
 * - `parent`：父会话（分身的回执落在这里）。
 * - `owner-dm`：Bot 自己的 DM，**静默规则 D122 只在这一列上生效**（成功且不需要找人（D220：`routine_complete({notify:false})` 或空正文）时不投卡片）。
 */
export type WorkReceiptTarget = 'delegator' | 'parent' | 'owner-dm';

/** 策略表的一行。字段与 01 §3.4 那四行的顺序一一对应，不多不少。 */
export interface WorkKindPolicy {
  readonly kind: WorkKind;
  /** 执行会话身份（第一行）。 */
  readonly session: WorkSessionIdentity;
  /** 回执目标（第二行）。 */
  readonly receipt: WorkReceiptTarget;
  /**
   * 是否可续用（第三行）：续用是**新的一轮 `app.work`**，`open` 拿 `continueId` 复用原执行会话，
   * 不再 `createTask(app.assignment_resume)` / 不再开新分身（D149 / D133）。
   */
  readonly continuable: boolean;
  /**
   * 能否在这一轮里再开分身（第四行）。字段定义是「能否在这一轮里再开分身」：
   * `false` 只表示执行会话（任务会话 / 分身会话 / 定时会话）里不能再开分身（D260），
   * **不表示禁止从主对话给该工单开分身**。三种 kind 目前均为 `false`。
   * 生产闸门读的是 `session-kind`（父会话只能是主对话），本字段是文档化政策锁，尚未接到生产闸门。
   */
  readonly canSpawnSubagent: boolean;
}

/**
 * 01 §3.4 那张表，逐格照抄：
 *
 * | | assignment | subagent | routine_run |
 * |---|---|---|---|
 * | 执行会话身份 | 执行方 Bot，工单会话 | 同 Bot，分身会话 | 同 Bot，定时会话 |
 * | 回执目标 | 派单方会话（定时任务不派活，D230） | 父会话 | Bot DM（静默规则 D122） |
 * | 是否可续用 | 是（`continueId`） | 是（`continueId`） | 否 |
 * | 能否再开分身 | 否（执行会话里不能再开分身，D260；主对话给该工单开分身仍允许） | 否 | 否 |
 */
export const WORK_KIND_POLICIES: Readonly<Record<WorkKind, WorkKindPolicy>> = Object.freeze({
  assignment: Object.freeze({
    kind: 'assignment' as WorkKind,
    session: 'executor-task' as WorkSessionIdentity,
    receipt: 'delegator' as WorkReceiptTarget,
    continuable: true,
    canSpawnSubagent: false,
  }),
  subagent: Object.freeze({
    kind: 'subagent' as WorkKind,
    session: 'self-subagent' as WorkSessionIdentity,
    receipt: 'parent' as WorkReceiptTarget,
    continuable: true,
    canSpawnSubagent: false,
  }),
  routine_run: Object.freeze({
    kind: 'routine_run' as WorkKind,
    session: 'self-scheduled' as WorkSessionIdentity,
    receipt: 'owner-dm' as WorkReceiptTarget,
    continuable: false,
    canSpawnSubagent: false,
  }),
});

/**
 * 取一行策略。未知 `kind` **抛错**，不返回默认值：这里静默兜底会让一个新 kind 拿到别人的回执目标，
 * 症状是「回执送到不认识它的会话」，比崩掉难查得多。
 */
export function workKindPolicy(kind: WorkKind): WorkKindPolicy {
  const policy = WORK_KIND_POLICIES[kind];
  if (policy === undefined) {
    throw new Error(`work-kind: 未知的 kind ${String(kind)}（只有 ${WORK_KINDS.join(' / ')}）`);
  }
  return policy;
}

/**
 * 一条定时运行还剩多少墙钟（S-c）——按**落盘的起始时刻**算，不再靠一个随进程消失的计时器。
 *
 * - `startedAt` 的来源，从可信到兜底：参数里的 `checkpoint.startedAt` → 库里这一行的 `startedAt`（`fallbackStartedAt`，
 *   本项发布之前就开着的运行靠它拿到**真实起始时刻**，而不是重启时刻）→ `now`（行也没了，只能重新满窗）。
 * - `stamped: true` = 这份 checkpoint 没有 `startedAt` / `deadlineAt`。调用方必须先把返回的 `startedAt` / `deadlineAt`
 *   commit 掉再进入等待，而且**只写这一次**：补写第二次就等于每次重启都续一轮，正是本项要修的 bug。
 * - `timeoutMs` 是硬上限：`deadlineAt` 比 `startedAt + timeoutMs` 还远（脏数据 / 手改过的库）时按后者算。
 * - 时钟回拨把 `startedAt` 留在未来时，已用时间按 0 算（`remainingMs` 封顶 `timeoutMs`），不会因为时钟倒退把墙钟拉长。
 * - 已经过点：`remainingMs === 0`，调用方直接按超时收尾——不补跑、不重新 `submit`。
 */
export function scheduledRunClock(
  checkpoint: { startedAt?: number; deadlineAt?: number },
  timeoutMs: number,
  now: number,
  fallbackStartedAt?: number,
): { startedAt: number; deadlineAt: number; remainingMs: number; stamped: boolean } {
  const hasStart = typeof checkpoint.startedAt === 'number' && Number.isFinite(checkpoint.startedAt);
  const fallback =
    typeof fallbackStartedAt === 'number' && Number.isFinite(fallbackStartedAt) && fallbackStartedAt > 0
      ? fallbackStartedAt
      : now;
  const startedAt = hasStart ? checkpoint.startedAt! : fallback;
  const ceiling = startedAt + timeoutMs;
  const hasDeadline = typeof checkpoint.deadlineAt === 'number' && Number.isFinite(checkpoint.deadlineAt);
  const deadlineAt = hasDeadline ? Math.min(checkpoint.deadlineAt!, ceiling) : ceiling;
  const remainingMs = Math.min(Math.max(deadlineAt - now, 0), timeoutMs);
  return { startedAt, deadlineAt, remainingMs, stamped: !hasStart || !hasDeadline };
}

/** `scheduledRunClock()` 的返回形状（`ReturnType` 取，别在这里重写一份字段表）。 */
export type RoutineClock = ReturnType<typeof scheduledRunClock>;

/**
 * 定时运行还剩多少墙钟——**转调** `scheduledRunClock()`，不复制它的算术。
 *
 * 存在的理由：`app.work` 只从这一层拿时钟，G3 不必 import `scheduler.ts`（那个文件还挂着四个旧定义和
 * `defineRunTask` 的 `setTimer`，接线后不该再被新任务反向依赖）。参数与语义一个字不改：
 * `checkpoint` → 库里的 run 行 `startedAt` 兜底 → `now`；`stamped: true` 表示这份 checkpoint 缺时间戳，
 * 调用方必须先 commit 返回的 `startedAt` / `deadlineAt`，且**只写这一次**。
 */
export function routineClock(
  checkpoint: { startedAt?: number; deadlineAt?: number },
  timeoutMs: number,
  now: number,
  fallbackStartedAt?: number,
): RoutineClock {
  return scheduledRunClock(checkpoint, timeoutMs, now, fallbackStartedAt);
}
