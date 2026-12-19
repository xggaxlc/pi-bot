import type { Context } from '@earendil-works/chord/context';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { TaskId } from '@earendil-works/pi-durable';
import type { BoardTask, SubagentRun } from '../domain/types.js';
import { createLogger } from '../log.js';
import { errorMessage } from './errors.js';
import { conversationIdOf } from '../domain/conversation-id.js';
import type { WorkDeps } from './work.js';
import { assignRequestId } from './work-ids.js';
import { applyWorkStatus } from './work-status.js';
import { isTaskParty } from './work/task-party.js';

const log = createLogger('work');
const ctx: Context = BACKGROUND_CONTEXT;

/**
 * 「全部停止」(C1-c) 的列举上限。显式传 1000，不用 `BOARD_PAGE`（200）：一个 Bot 发起的在跑工作超过一页时，
 * 少列一个就等于少停一个。返回满页即视为可能还有没列出的（`truncated`），仍只处理取到的那些。
 */
const STOP_ALL_LIST_LIMIT = 1000;
const STOP_ALL_TASK_STATUSES: BoardTask['status'][] = ['queued', 'running'];

/** One board row 「全部停止」 would stop, as the preview lists it (§1). */
export interface StopAllTask {
  id: string;
  title: string;
  status: 'queued' | 'running' | 'cancelled' | 'failed';
  toBotId: string;
  /** `runtimeTaskId == null`: it never started, so only the row has to be closed. */
  notStarted: boolean;
}

/** One private subagent the same stop covers. Not a board row (`spawn_subagent`, D131). */
export interface StopAllSubagent {
  id: string;
  title: string;
  status: 'queued' | 'running' | 'cancelled' | 'failed';
  parentConversationId: string;
}

/** A scheduled run that is executing right now and is deliberately **kept** (C1-1 = B). */
export interface StopAllRoutine {
  id: string;
  runId: string;
  title: string;
  nextRunAt: number | null;
}

/** Work another bot sent to this bot: not "initiated here", so not stopped. */
export interface StopAllInbound {
  id: string;
  title: string;
  fromBotId: string;
  status: 'queued' | 'running';
}

/** Non-terminal work kept running by 「全部停止」 (scheduled routines and inbound dispatches). */
export interface StopAllKept {
  routines: StopAllRoutine[];
  inbound: StopAllInbound[];
}

/** One running managed background shell job covered by 「全部停止」. */
export interface StopAllBackgroundJob {
  id: string;
  label: string;
  command: string;
  envId: string;
  status: 'running' | 'cancelled';
}

export interface StopAllSwarm {
  id: string;
  title: string;
  status: string;
  workingMembers: number;
  totalMembers: number;
}

/** `GET /api/bots/:id/stop-all/preview` — what the confirm dialog lists. */
export interface StopAllPreview {
  botId: string;
  conversationId: string;
  /** The dm's `live.running`: the current answer would be stopped too. */
  turn: boolean;
  willStop: {
    tasks: StopAllTask[];
    subagents: StopAllSubagent[];
    backgroundJobs?: StopAllBackgroundJob[];
    swarm?: StopAllSwarm;
  };
  kept: StopAllKept;
  /** Only queued `app.chat` user messages; hand-offs, replies and `message_task` are not counted. */
  queuedUserMessages: number;
  truncated: boolean;
}

/** One item whose cancellation threw: the rest of the stop carried on (§4). */
export interface StopAllFailure {
  id: string;
  kind: 'task' | 'subagent';
  title: string;
  /** `Error.message` only — never a stack. */
  error: string;
}

/** Still non-terminal after the one rescan pass: reported, not retried. */
export interface StopAllLeft {
  id: string;
  kind: 'task' | 'subagent';
  title: string;
}

/** `POST /api/bots/:id/stop-all`. */
export interface StopAllResult {
  ok: true;
  /**
   * 动手**之前**这一轮回答在跑（`preview.turn` 的同一口径），所以它确实被这个 stop 停了。
   *
   * `false` = 它没停任何对话回合：`stop_all_work` 不能再说「已停止这一轮回答」，否则用户在空闲时点一下会收到
   * 一句没发生过的结果（G-25）。
   */
  turn: boolean;
  stopped: {
    tasks: StopAllTask[];
    subagents: StopAllSubagent[];
    /** Always empty: C1-1 = B — 全部停止 never stops scheduled runs. Kept so the shape stays stable. */
    routines: StopAllRoutine[];
    backgroundJobs?: StopAllBackgroundJob[];
    swarmPaused?: number;
  };
  kept: StopAllKept;
  failed: StopAllFailure[];
  left: StopAllLeft[];
  requeuedUserMessages: number;
  requeueFailed: boolean;
  truncated: boolean;
}

/** What `listInitiated` found: the enumeration the preview and the execution share. */
export interface StopAllInitiated {
  /** The dm plus every work-order session this bot's own tasks opened. */
  origins: string[];
  /** Everything non-terminal reachable from an origin, roots and downstream together. */
  tasks: BoardTask[];
  /** The subset dispatched straight from an origin — the ones `cancelTask` is called on. */
  roots: BoardTask[];
  /** Subagents spawned on an origin (a downstream session's are covered by `cancelOwnedWork`). */
  subagents: SubagentRun[];
  kept: StopAllKept;
  truncated: boolean;
}

/** Callbacks used by cascade/stop-all passes to cancel individual tasks and subagents. */
export interface StopHandlers {
  cancelTask(input: { taskId: string; reason: string; fromBotId: string }, seen: Set<string>): Promise<unknown>;
  cancelSubagent(input: { runId: string; reason?: string; fromBotId?: string }): Promise<unknown>;
  onBackgroundJobsStopped?: (jobs: StopAllBackgroundJob[]) => void;
}

/** Project a board task row into the shape reported by stop-all preview and results. */
export function toStopAllTask(task: BoardTask): StopAllTask {
  return {
    id: task.id,
    title: task.title,
    // `failed` is D42's verdict for a hand-off this stop withdrew before it started; anything else non-terminal
    // is still queued or running here.
    status: task.status === 'cancelled' || task.status === 'failed' ? task.status : task.status === 'queued' ? 'queued' : 'running',
    toBotId: task.toBotId,
    notStarted: task.runtimeTaskId === null || task.runtimeTaskId === undefined || task.runtimeTaskId === '',
  };
}

/** Project a subagent run row into the shape reported by stop-all preview and results. */
export function toStopAllSubagent(run: SubagentRun): StopAllSubagent {
  return {
    id: run.id,
    title: run.title,
    status: run.status === 'cancelled' || run.status === 'failed' ? run.status : run.status === 'queued' ? 'queued' : 'running',
    parentConversationId: run.parentConversationId,
  };
}

/**
 * What 「全部停止」 says in the conversation — the system note and the `stop_all_work` tool output are this one
 * sentence (§1), so the model and the user never read two different accounts of the same stop.
 *
 * `''` means "nothing was stopped": the caller writes no note at all.
 */
export function stopAllMessage(input: {
  tasks: number;
  subagents: number;
  turn: boolean;
  truncated: boolean;
  backgroundJobs?: number;
  swarms?: number;
}): string {
  const bg = input.backgroundJobs ?? 0;
  const swarms = input.swarms ?? 0;
  const tail = input.truncated ? '还有未列出的工作，停完请再点一次。' : '';
  if (input.tasks > 0 || input.subagents > 0 || bg > 0 || swarms > 0) {
    const parts: string[] = [];
    if (input.tasks > 0 || input.subagents > 0) {
      parts.push(`${input.tasks} 个任务、${input.subagents} 个分身`);
    }
    if (bg > 0) {
      parts.push(`${bg} 个后台命令`);
    }
    if (swarms > 0) {
      parts.push(`${swarms} 个Swarm`);
    }
    return `已停止：${parts.join('、')}。定时任务没有停。${tail}`;
  }
  if (input.turn) return `已停止这一轮回答。定时任务没有停。${tail}`;
  return '';
}

/** Withdraw a dispatched assignment hand-off submission from the work-order session if still present. */
export async function withdrawAssignmentHandoff(
  deps: Pick<WorkDeps, 'harness'>,
  execConversation: string,
  taskId: string,
  onlyIfQueued: boolean,
): Promise<'aborted' | 'already_placed' | 'settled' | 'not_found'> {
  const conversationId = conversationIdOf(execConversation);
  const handoffId = await deps.harness().commit(async (tx) => {
    const record = await tx.submissionByRequest(conversationId, assignRequestId(taskId));
    if (!record) return undefined;
    return onlyIfQueued && record.status !== 'queued' ? undefined : record.id;
  }, ctx);
  return handoffId !== undefined ? deps.harness().abortSubmission(handoffId, ctx, conversationId) : 'not_found';
}

/** Cancel a board task (queued or running) and cascade-cancel child tasks/subagents on its session. */
export async function cancelBoardTask(
  deps: Pick<WorkDeps, 'db' | 'events' | 'harness'> & Partial<Pick<WorkDeps, 'abortAcpConversation' | 'stopBackgroundJobsForConversation'>>,
  handlers: StopHandlers,
  input: { taskId: string; reason: string; fromBotId: string },
  seen: Set<string>,
): Promise<{ ok: boolean; message: string }> {
  if (seen.has(input.taskId)) {
    return { ok: true, message: `任务 #${input.taskId} 已在本次取消里处理。` };
  }
  seen.add(input.taskId);
  const task = deps.db.getTask(input.taskId);
  if (!task) return { ok: false, message: `没有任务 ${input.taskId}` };
  // 只有当事人能得：派单方（收回自己的活）或执行方（自己停）。之前只认 taskId，
  // 任何 Bot 拿到 id 就能停掉别人的工单与它的下游。
  if (!isTaskParty(task, input)) {
    return { ok: false, message: `没有任务 ${input.taskId}` };
  }
  if (task.status === 'completed' || task.status === 'failed' || task.status === 'cancelled' || task.status === 'timeout') {
    return { ok: false, message: `任务 #${task.id} 已结束（${task.status}），不能再取消。` };
  }
  if (!task.runtimeTaskId) {
    // 排队阶段的取消也走 G1 的唯一终态写口（D170）：`upsertTask` 只改列，`work_item_events` 里会少一条
    // `cancel` 审计。行通常还在 `queued`；「继续」那一轮是先 `failed→running`、等 `createTask` 回来才由
    // `markStarted` 补 `runtime_task_id`（见 `continueTask`），中间这一小段是 `running` 且没有 harness
    // 任务 id，同样落进这个分支——所以与 `failDispatch` 同一条口径：先试 `queued`，读到的状态已经是
    // `running` 再试 `running`（顺带盖住「读之后 `open` 刚好把它翻成 running」的那一步）。
    const at = Date.now();
    const cancelAt = (from: 'queued' | 'running') =>
      applyWorkStatus(deps.db.db, {
        workId: task.id,
        from,
        to: 'cancelled',
        now: at,
        progress: '已取消（未启动）',
      });
    let outcome = cancelAt('queued');
    if (!outcome.applied && outcome.row?.status === 'running') outcome = cancelAt('running');
    if (!outcome.applied) {
      // 被别的终态抢先（abort 相先落了取消）：不再写第二遍，也不谎称「已取消」。
      return { ok: false, message: `任务 #${task.id} 已结束（${outcome.row?.status ?? '不存在'}），不能再取消。` };
    }
    deps.events.publish({ type: 'task', data: deps.db.getTask(task.id)! });
    if (task.taskConversationId && task.taskConversationId !== task.conversationId) {
      const bgReason = input.reason.trim() ? `任务已取消：${input.reason.trim()}` : '任务已取消';
      const bgStopped = (await deps.stopBackgroundJobsForConversation?.(task.taskConversationId, bgReason)) ?? [];
      if (bgStopped.length > 0) handlers.onBackgroundJobsStopped?.(bgStopped);
    }
    await cancelOwnedWork(deps, handlers, task, input.reason, seen);
    return { ok: true, message: `任务 #${task.id} 已在排队阶段取消。` };
  }

  // The spec lives in the work-order session. Withdrawing a queued one comes first: aborting the harness
  // task stops a run that already started, but it does not recall a queued input by itself.
  const handoff = task.taskConversationId
    ? await withdrawAssignmentHandoff(deps, task.taskConversationId, task.id, false)
    : 'not_found';

  if (task.taskConversationId) {
    await deps.abortAcpConversation?.(task.taskConversationId);
  }
  await deps.harness().abortTask(Number(task.runtimeTaskId) as TaskId, ctx);
  // A continued round is owned by the original assignment task, which is already terminal, so aborting the resume
  // task does not stop the run (D146). Abort the session itself — **without** `background: true`: that flag walks
  // past the terminal owner and would reach unrelated background work.
  if ((task.resumeRound ?? 0) > 0 && task.taskConversationId) {
    try {
      const conversation = await deps.harness().conversation(conversationIdOf(task.taskConversationId), ctx);
      await conversation?.abort(ctx);
    } catch (error) {
      log.warn(`aborting the continued round of task ${task.id} failed`, error);
    }
  }
  if (task.taskConversationId && task.taskConversationId !== task.conversationId) {
    const bgReason = input.reason.trim() ? `任务已取消：${input.reason.trim()}` : '任务已取消';
    const bgStopped = (await deps.stopBackgroundJobsForConversation?.(task.taskConversationId, bgReason)) ?? [];
    if (bgStopped.length > 0) handlers.onBackgroundJobsStopped?.(bgStopped);
  }
  // Write after the abort phase so this specific line wins. `markCancelled` keeps a non-empty progress
  // when the row is already cancelled.
  const fresh = deps.db.getTask(task.id) ?? task;
  const now = Date.now();
  deps.db.upsertTask({
    ...fresh,
    status: 'cancelled',
    progress:
      handoff === 'aborted'
        ? '已取消（排队中的派发已撤回）'
        : handoff === 'already_placed'
          ? '已取消（任务会话已中止）'
          : input.reason
            ? `已取消：${input.reason}`
            : '已取消',
    updatedAt: now,
    completedAt: now,
  });
  deps.events.publish({ type: 'task', data: deps.db.getTask(task.id)! });
  // `background: true` does not stop child work orders or subagents. Do it here, after this row is terminal,
  // so a child that reports in the meantime sees a cancelled parent and drops its follow-up.
  await cancelOwnedWork(deps, handlers, task, input.reason, seen);
  if (handoff === 'aborted') {
    return { ok: true, message: `任务 #${task.id} 已取消，排队中的派发已撤回（不会再被执行）。` };
  }
  if (handoff === 'already_placed') {
    return { ok: true, message: `任务 #${task.id} 已取消，任务会话已中止（不会再产生产出）。` };
  }
  return { ok: true, message: `任务 #${task.id} 已中止。` };
}

/**
 * Stop work that belongs to this task's own work-order session (D131).
 *
 * Ownership is `background: true`, so aborting this harness task leaves child assignments and subagents
 * running. Match children by that session id. When `taskConversationId` is missing or is the executor dm
 * (a historical row), there is no private session to sweep — cancelling every dispatch from the dm would
 * stop unrelated work.
 */
export async function cancelOwnedWork(
  deps: Pick<WorkDeps, 'db'>,
  handlers: StopHandlers,
  task: BoardTask,
  reason: string,
  seen: Set<string>,
): Promise<void> {
  const session = task.taskConversationId;
  if (!session || session === task.conversationId) return;
  const why = reason.trim() || '父任务已取消';
  const children = deps.db.listTasks({
    status: ['queued', 'running'],
    fromConversationId: session,
    limit: 500,
  });
  for (const child of children) {
    if (child.id === task.id) continue;
    try {
      await handlers.cancelTask({ taskId: child.id, reason: why, fromBotId: child.fromBotId }, seen);
    } catch (error) {
      log.warn(`cancelling child task ${child.id} of ${task.id} failed`, error);
    }
  }
  for (const run of deps.db.listSubagents({
    parentConversationId: session,
    status: ['queued', 'running'],
    limit: 200,
  })) {
    try {
      await handlers.cancelSubagent({ runId: run.id, reason: why });
    } catch (error) {
      log.warn(`cancelling subagent ${run.id} of task ${task.id} failed`, error);
    }
  }
}

/**
 * Everything 「全部停止」 would stop for this bot — the **only** enumeration: the preview and the execution both
 * call it, and the execution recomputes instead of trusting the preview or a client-sent id list (§2).
 *
 * Ownership is still conversation-based until the work ledger lands (C1-f2 / `work_items`): an origin is the
 * bot's dm plus every work-order session its own tasks opened — the same guard `cancelOwnedWork` uses, because
 * a historical row whose session *is* the dm has no private session and sweeping the dm would stop unrelated
 * work. Children are then found from those sessions, recursively, so "含下游" comes from one rule, not two.
 *
 * Change the queries here, not in the route: when C1-f2 lands this reads `parent_work_id`.
 */
export function listInitiatedWork(deps: Pick<WorkDeps, 'db'>, botId: string, conversationId: string): StopAllInitiated {
  const limit = STOP_ALL_LIST_LIMIT;
  let truncated = false;
  const page = <T>(rows: T[]): T[] => {
    if (rows.length >= limit) truncated = true;
    return rows;
  };

  const own = page(deps.db.listTasks({ botId, limit }));
  const origins = new Set<string>([conversationId]);
  for (const task of own) {
    if (task.toBotId !== botId) continue;
    const session = task.taskConversationId;
    if (!session || session === conversationId) continue;
    origins.add(session);
  }

  const tasks = new Map<string, BoardTask>();
  const roots: BoardTask[] = [];
  const subagents = new Map<string, SubagentRun>();
  const visited = new Set<string>();
  const pending = [...origins];
  while (pending.length > 0) {
    const session = pending.shift()!;
    if (visited.has(session)) continue;
    visited.add(session);
    for (const child of page(deps.db.listTasks({ fromConversationId: session, status: STOP_ALL_TASK_STATUSES, limit }))) {
      if (tasks.has(child.id)) continue;
      tasks.set(child.id, child);
      if (origins.has(session)) roots.push(child);
      // Only a private work-order session is expanded: a row that ran in its executor's dm has none, and its
      // dm dispatches belong to whoever owns that dm.
      const next = child.taskConversationId;
      if (next && next !== child.conversationId) pending.push(next);
    }
    for (const run of page(
      deps.db.listSubagents({ parentConversationId: session, status: STOP_ALL_TASK_STATUSES, limit }),
    )) {
      if (!subagents.has(run.id)) subagents.set(run.id, run);
    }
  }

  // Work another bot sent here: non-terminal, but not initiated by this bot. Its own session *is* an origin
  // (the session belongs to this bot), so downstream dispatches from it are still stopped.
  const inbound: StopAllInbound[] = [];
  for (const task of own) {
    if (task.toBotId !== botId) continue;
    if (!STOP_ALL_TASK_STATUSES.includes(task.status)) continue;
    if (origins.has(task.fromConversationId)) continue;
    if (tasks.has(task.id)) continue;
    inbound.push({
      id: task.id,
      title: task.title,
      fromBotId: task.fromBotId,
      status: task.status === 'queued' ? 'queued' : 'running',
    });
  }

  // A scheduled run executes with `background: true` on the same dm, so the tree-wide abort would kill it. It is
  // listed instead of stopped (C1-1 = B); the work orders it dispatched look like dm dispatches (D121) and stop.
  const routines: StopAllRoutine[] = [];
  for (const schedule of deps.db.listScheduledTasks({ botId })) {
    if (!schedule.runningRunId) continue;
    routines.push({
      id: schedule.id,
      runId: schedule.runningRunId,
      title: schedule.title,
      nextRunAt: schedule.nextRunAt,
    });
  }

  return {
    origins: [...origins],
    tasks: [...tasks.values()],
    roots,
    subagents: [...subagents.values()],
    kept: { routines, inbound },
    truncated,
  };
}

/**
 * One cancellation pass of 「全部停止」 (§2 steps 2–4). `seen` is the whole stop's set, so `cancelTask`'s own
 * recursion (`cancelOwnedWork`) and a second pass never cancel the same row twice.
 *
 * A single failed cancellation never aborts the pass: it lands in `failed` and the rest continues (§4). Rows
 * that are already terminal are skipped — they are somebody else's (or a previous stop's) outcome, not a failure.
 * What actually ended up `cancelled` is read back from the rows by the caller: downstream work is cancelled
 * inside `cancelTask`'s recursion and never passes through here.
 */
export async function stopInitiatedWork(
  handlers: StopHandlers,
  input: {
    botId: string;
    reason: string;
    tasks: BoardTask[];
    subagents: SubagentRun[];
    seen: Set<string>;
    seenSubagents: Set<string>;
  },
): Promise<{ failed: StopAllFailure[] }> {
  const failed: StopAllFailure[] = [];
  for (const task of input.tasks) {
    if (input.seen.has(task.id)) continue;
    try {
      await handlers.cancelTask({ taskId: task.id, reason: input.reason, fromBotId: input.botId }, input.seen);
    } catch (error) {
      failed.push({ id: task.id, kind: 'task', title: task.title, error: errorMessage(error) });
    }
  }
  for (const run of input.subagents) {
    if (input.seenSubagents.has(run.id)) continue;
    input.seenSubagents.add(run.id);
    try {
      await handlers.cancelSubagent({ runId: run.id, reason: input.reason, fromBotId: input.botId });
    } catch (error) {
      failed.push({ id: run.id, kind: 'subagent', title: run.title, error: errorMessage(error) });
    }
  }
  return { failed };
}
