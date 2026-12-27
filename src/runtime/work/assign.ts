import { DEFAULTS } from '../../config.js';
import { externalMcpSourceIdForClient } from '../../contracts/external-mcp.js';
import { DEFAULT_BOT_CONCURRENCY, resolveSettings } from '../../domain/settings.js';
import { THINKING_LEVELS, type BoardTask, type BotConfig, type ModelRef, type ThinkingLevel } from '../../domain/types.js';
import { renderPrompt } from '../../prompts/render.js';
import { errorMessage } from '../errors.js';
import { conversationIdOf } from '../../domain/conversation-id.js';
import { effectiveThinkingLevel } from '../thread-instructions.js';
import { configuredInt } from '../work-reconcile.js';
import { markStarted } from '../work-status.js';
import type { WorkTaskInput } from '../work-task.js';
import { taskCardModelMessage } from '../task-card-context.js';
import {
  ASSIGNMENT_ASSIGN_REFUSAL,
  SUBAGENT_ASSIGN_REFUSAL,
  SWARM_ASSIGN_REFUSAL,
  SWARM_COORDINATOR_ASSIGN_REFUSAL,
  isAssignmentSession,
  isRoutineWorkerSession,
  isSubagentSession,
  isSwarmCoordinatorSession,
  isSwarmMemberSession,
} from '../session-kind.js';
import { log, ctx, positiveNumberSetting } from './shared.js';
import { ROUTINE_ASSIGN_REFUSAL, TERMINAL_TASK_STATUSES } from './types.js';
import type { WorkServiceState } from './internal.js';
import { failDispatch, noteProgress } from './status.js';

export function markTaskDriver(state: WorkServiceState, conversationId: string, taskId: string): void {
  state.taskDriver.set(conversationId, taskId);
}

export function clearTaskDriver(state: WorkServiceState, conversationId: string, taskId: string): void {
  if (state.taskDriver.get(conversationId) === taskId) state.taskDriver.delete(conversationId);
}

/**
 * 1 + the depth of the task driving `fromConversationId` — the number a child hand-off gets.
 *
 * Resolution order (D36): the registered driver task → the newest non-terminal board task whose work-order
 * session is this conversation → 0, i.e. depth 1 for a user-driven conversation. The lookup is one indexed row
 * (D136): it runs on every dispatch, and it used to read a 500-row page and filter it in JS.
 */
export function dispatchDepth(state: WorkServiceState, fromConversationId: string): number {
  const registered = state.taskDriver.get(fromConversationId);
  const registeredTask = registered ? state.deps.db.getTask(registered) : undefined;
  const live = registeredTask && !TERMINAL_TASK_STATUSES.includes(registeredTask.status) ? registeredTask : undefined;
  const driver =
    live ??
    state.deps.db.listTasks({
      status: ['queued', 'running'],
      executionConversationId: fromConversationId,
      limit: 1,
    })[0];
  return (driver?.depth ?? 0) + 1;
}

interface DispatchAssignmentInput {
  fromBotId: string;
  fromConversationId: string;
  target: BotConfig;
  title: string;
  spec: string;
  priority: BoardTask['priority'];
  depth: number;
  executorDmId: string | null;
  /** 外部 MCP 派单：没有派单方会话、不写派单方任务卡、回执也不回投。 */
  external?: boolean;
  fromTool?: boolean;
}

/**
 * 建看板行、起 `app.work` 任务；Bot→Bot 与外部 MCP 两条入口共用这一段落库与派发逻辑。
 */
async function dispatchAssignment(
  state: WorkServiceState,
  input: DispatchAssignmentInput,
): Promise<{ ok: boolean; message: string; task?: BoardTask }> {
  const settings = resolveSettings(input.target.id).values;
  const fromConversationId = input.fromConversationId;
  const target = input.target;
  const taskId = `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
  const now = Date.now();
  const isAcpTarget = Boolean(target.acpAgentId?.trim());
  const models = state.deps.models;
  const effectiveModel = isAcpTarget ? undefined : (target.model ?? models?.defaultModelRef());
  const supported = models
    ? (ref: ModelRef | string | undefined) => models.supportedThinkingLevels(ref)
    : () => [...THINKING_LEVELS];
  const clamp = models
    ? (ref: ModelRef | string | undefined, level: ThinkingLevel) => models.clampThinkingLevel(ref, level)
    : (_ref: ModelRef | string | undefined, level: ThinkingLevel) => level;
  const thinkingLevel = isAcpTarget ? undefined : effectiveThinkingLevel(target, effectiveModel, supported, clamp);
  const rawContextWindow = !isAcpTarget && effectiveModel ? models?.contextWindow(effectiveModel) : undefined;
  const contextWindow =
    typeof rawContextWindow === 'number' && Number.isFinite(rawContextWindow) && rawContextWindow > 0
      ? Math.round(rawContextWindow)
      : undefined;
  const board: BoardTask = {
    id: taskId,
    title: input.title,
    spec: input.spec,
    priority: input.priority ?? 'normal',
    status: 'queued',
    fromBotId: input.fromBotId,
    fromConversationId,
    toBotId: target.id,
    // 执行方 dm 现在就在这里写：G4b-wire 之后 `open` 的 `apply(queued→running)` 只写会话 / 任务 id / 起点，
    // 没有 `executor_dm_id` 那格（`work-status.ts` 的字段表）。dm 本来在派发前就要建（上面那句）。
    conversationId: input.executorDmId,
    runtimeTaskId: null,
    depth: input.depth,
    progress: '排队中',
    result: '',
    error: '',
    ...(effectiveModel ? { model: effectiveModel } : {}),
    ...(thinkingLevel ? { thinkingLevel } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    createdAt: now,
    updatedAt: now,
    completedAt: null,
  };
  state.deps.db.upsertTask(board);
  state.deps.events.publish({ type: 'task', data: board });

  // G4b-wire：工单首轮从 `app.assignment` 换到 `app.work`（`open → run → drain → report`）。
  // 字段对照见 c1g-g4b-plan.md §1.5 第一张表；depth / priority 不进 input（`open` 从行上读）。
  const workInput: WorkTaskInput = {
    workId: taskId,
    kind: 'assignment',
    title: input.title,
    spec: input.spec,
    fromBotId: input.fromBotId,
    ...(input.external === true ? {} : { originConversationId: fromConversationId }),
    executorBotId: target.id,
    timeoutMin: positiveNumberSetting(settings, 'runtime.taskTimeoutMin', DEFAULTS.taskTimeoutMin),
  };

  try {
    const runtimeTaskId = await state.deps.harness().commit(async (tx) => {
      const id = await tx.createTask(state.deps.workTask(), workInput, {
        // Background on purpose: aborting the delegator's dm must not kill the work order (D131).
        ownership: { kind: 'conversation' },
        conversationId: conversationIdOf(
          input.external === true ? (input.executorDmId ?? '') : fromConversationId,
        ),
        background: true,
      });
      return String(id);
    }, ctx);
    // 不 upsert `status`：`queued→running` 是 `open` 里 `apply` 的活（第二个状态写口会绕过 CAS）。
    // `runtime_task_id` 得现在写（窄写、只这一列）：`open` 在建会话时抛错的话行还停在 `queued`，
    // 没有 harness id 就既 abort 不了、`reconcile` 也认不出，只能永远挂着。
    log.info(`assignment ${taskId}: runtime task ${runtimeTaskId}`);
    if (!markStarted(state.deps.db.db, taskId, runtimeTaskId, Date.now())) {
      log.warn(`marking the runtime task ${runtimeTaskId} on ${taskId} failed: the column was already set`);
    }
    noteProgress(state, taskId, '已派发，正在开任务会话');
  } catch (error) {
    const msg = errorMessage(error);
    failDispatch(state, taskId, msg);
    return { ok: false, message: `派发失败：${msg}` };
  }

  if (input.external !== true) {
    const delegator = await state.deps.harness().conversation(conversationIdOf(fromConversationId), ctx);
    const cardAt = Date.now();
    const cardStatus = state.deps.db.getTask(taskId)?.status ?? 'queued';
    await delegator?.submit(
      {
        type: 'write',
        entry: {
          kind: 'app.task-card',
          data: {
            taskId,
            from: input.fromBotId,
            to: target.id,
            title: input.title,
            status: cardStatus,
            direction: 'outbound',
            at: cardAt,
          },
          ...(input.fromTool !== true
            ? {
                model: taskCardModelMessage({
                  direction: 'outbound',
                  taskId,
                  title: input.title,
                  peerBotId: target.id,
                  peerBotName: target.name,
                  status: cardStatus,
                  at: cardAt,
                }),
              }
            : {}),
        },
      },
      ctx,
    );
  }

  return {
    ok: true,
    message:
      input.external === true
        ? `任务 #${taskId} 已派给 ${target.id}（「${input.title}」）。它在对方的任务会话里执行。`
        : renderPrompt('events/assign-result', {
            task: { id: taskId, title: input.title },
            target: { id: target.id },
          }),
    task: state.deps.db.getTask(taskId),
  };
}

function concurrencyRefusal(targetId: string, running: number, limit: number): { ok: false; message: string } {
  return { ok: false, message: `${targetId} 已经有 ${running} 个任务在跑（并发上限 ${limit}）。稍后再派，或先取消一个。` };
}

export async function assignTask(state: WorkServiceState, input: {
  fromConversationId: string;
  toBotId: string;
  title: string;
  spec: string;
  priority?: BoardTask['priority'];
  fromTool?: boolean;
}): Promise<{ ok: boolean; message: string; task?: BoardTask }> {
  const { bot: fromBot, thread: fromThread } = await state.deps.whoIs(input.fromConversationId);
  // D230 (supersedes D121's allowance): a routine run's worker session (`sched:` — the main run and the `watch`
  // check alike) never dispatches. Both routine kinds (D227) must finish inside their own slot; a child task
  // would outlive the run and overlap the next trigger. Same gate and same wording as `spawnSubagentRun`.
  // Refused before anything is written. Rows an older version dispatched from a routine already carry the DM as
  // `fromConversationId`, so their receipts still land there without any routing here.
  if (isRoutineWorkerSession(fromThread)) {
    return { ok: false, message: ROUTINE_ASSIGN_REFUSAL };
  }
  // D260: a work-order session and a subagent session must finish the work themselves.
  // Refused before anything is written — no board row, no child session, no concurrency slot.
  if (isAssignmentSession(fromThread)) {
    return { ok: false, message: ASSIGNMENT_ASSIGN_REFUSAL };
  }
  if (isSubagentSession(fromThread)) {
    return { ok: false, message: SUBAGENT_ASSIGN_REFUSAL };
  }
  if (isSwarmMemberSession(fromThread)) {
    return { ok: false, message: SWARM_ASSIGN_REFUSAL };
  }
  if (isSwarmCoordinatorSession(fromThread)) {
    return { ok: false, message: SWARM_COORDINATOR_ASSIGN_REFUSAL };
  }
  const target = state.deps.store.getBot(input.toBotId);
  if (!target) {
    const candidates = state.deps.store.listBots().map((bot) => bot.id);
    return { ok: false, message: `未知 Bot「${input.toBotId}」。可用：${candidates.join(', ')}` };
  }
  if (target.id === fromBot.id) return { ok: false, message: '不能把任务派给自己。' };
  if (!input.title.trim() || !input.spec.trim()) return { ok: false, message: 'title 和 spec 不能为空。' };

  const settings = resolveSettings(target.id).values;
  const depth = dispatchDepth(state, input.fromConversationId);
  const maxDepth = configuredInt(
    settings,
    'runtime.maxDepth',
    Math.min(fromBot.maxDepth ?? DEFAULTS.maxDepth, target.maxDepth ?? DEFAULTS.maxDepth),
    1,
  );
  if (depth > maxDepth) {
    return { ok: false, message: `协作链深度已达上限 ${maxDepth}（当前 depth ${depth}）。请自己完成，或把任务拆小。` };
  }
  let executorDmId: string | null = null;
  try {
    const targetDm = await state.deps.ensureDmThread(target.id);
    executorDmId = String(targetDm.id);
    await state.deps.refreshBeforeDispatch(String(targetDm.id));
  } catch (error) {
    log.warn(`refreshing ${target.id}'s memory before dispatch failed`, error);
  }

  const running = state.deps.db.countRunning(target.id);
  const limit = configuredInt(settings, 'runtime.concurrency', DEFAULT_BOT_CONCURRENCY, 1);
  if (running >= limit) return concurrencyRefusal(target.id, running, limit);

  return await dispatchAssignment(state, {
    fromBotId: fromBot.id,
    fromConversationId: input.fromConversationId,
    target,
    title: input.title,
    spec: input.spec,
    priority: input.priority ?? 'normal',
    depth,
    executorDmId,
    fromTool: input.fromTool,
  });
}

/**
 * 外部 MCP 接入派单：来源固定为「外部接入」，没有派单方 Bot / 会话。
 * depth 固定为 1；目标 Bot 的并发上限与任务超时照旧生效。
 */
export async function assignExternalTask(state: WorkServiceState, input: {
  toBotId: string;
  title: string;
  spec: string;
  priority?: BoardTask['priority'];
  /** 建单的 OAuth 客户端 id：工单来源绑定为 `external:mcp:<clientId>`，缺失时拒绝建单。 */
  clientId: string;
}): Promise<{ ok: boolean; message: string; task?: BoardTask }> {
  const clientId = typeof input.clientId === 'string' ? input.clientId.trim() : '';
  if (!clientId) return { ok: false, message: '缺少外部接入客户端标识，拒绝建单。' };
  const target = state.deps.store.getBot(input.toBotId);
  if (!target) {
    const candidates = state.deps.store.listBots().map((bot) => bot.id);
    return { ok: false, message: `未知 Bot「${input.toBotId}」。可用：${candidates.join(', ')}` };
  }
  if (!input.title.trim() || !input.spec.trim()) return { ok: false, message: 'title 和 spec 不能为空。' };

  const settings = resolveSettings(target.id).values;
  let executorDmId: string;
  try {
    const targetDm = await state.deps.ensureDmThread(target.id);
    executorDmId = String(targetDm.id);
  } catch (error) {
    const msg = errorMessage(error);
    log.warn(`creating main thread for ${target.id} before external dispatch failed`, error);
    return { ok: false, message: `准备目标会话失败：${msg}` };
  }
  try {
    await state.deps.refreshBeforeDispatch(executorDmId);
  } catch (error) {
    log.warn(`refreshing ${target.id}'s memory before dispatch failed`, error);
  }

  const running = state.deps.db.countRunning(target.id);
  const limit = configuredInt(settings, 'runtime.concurrency', DEFAULT_BOT_CONCURRENCY, 1);
  if (running >= limit) return concurrencyRefusal(target.id, running, limit);

  return await dispatchAssignment(state, {
    fromBotId: externalMcpSourceIdForClient(clientId),
    fromConversationId: '',
    target,
    title: input.title,
    spec: input.spec,
    priority: input.priority ?? 'normal',
    depth: 1,
    executorDmId,
    external: true,
  });
}
