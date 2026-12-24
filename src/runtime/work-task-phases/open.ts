import type { Context } from '@earendil-works/chord/context';
import type { EntryId } from '@earendil-works/pi-durable';
import { readSessionTailEntryId } from '../session-probe.js';
import { conversationIdOf } from '../../domain/conversation-id.js';
import { workKindPolicy } from '../work-kind.js';
import {
  requireText,
  type RunCheckpoint,
  type WorkPhaseEnv,
} from '../work-phase-common.js';
import { openRoutine } from '../work-phase-routine.js';
import type {
  WorkRuntime,
  WorkTaskCheckpoint,
  WorkTaskDeps,
  WorkTaskInput,
} from '../work-task-types.js';
import { taskCardModelMessage } from '../task-card-context.js';
import {
  log,
  taskCardOpenRequestId,
  sessionProbeOf,
  requireRunning,
  failOpen,
  errorMessageOf,
} from './shared.js';

/**
 * 计算 `app.work` 的初始 checkpoint：续跑轮直接从 `run` 起，其余一律从 `open` 起。
 */
export function initialCheckpoint(input: WorkTaskInput, now: () => number): WorkTaskCheckpoint {
  if (input.resume !== true) return { phase: 'open' };
  if (input.kind !== 'assignment') {
    throw new Error(`app.work：只有任务有续跑轮（收到 resume=true 的 ${String(input.kind)}）`);
  }
  const checkpoint: RunCheckpoint = {
    phase: 'run',
    sessionConversationId: requireText(input, 'sessionConversationId'),
    startedAt: now(),
    failureReason: '',
  };
  if (input.dmConversationId !== undefined) checkpoint.dmConversationId = input.dmConversationId;
  return checkpoint;
}

/**
 * 工单的首轮 `open`：建工单会话、`apply(queued→running)`、写执行方 dm 的 display-only inbound 卡，进 `run`。
 */
async function openAssignment(
  deps: WorkTaskDeps,
  input: WorkTaskInput,
  runtime: WorkRuntime,
  ctx: Context,
  now: () => number,
): Promise<void> {
  const workId = input.workId;
  const executorBotId = requireText(input, 'executorBotId');
  const fromBotId = requireText(input, 'fromBotId');
  const ensureDm = deps.ensureDm;
  if (!ensureDm) throw new Error('app.work：任务 open 需要注入 ensureDm（执行方 dm）');

  const dmConversationId = (await ensureDm(executorBotId)).conversationId;
  const created = await deps.createWorker({
    botId: executorBotId,
    workId,
    kind: 'assignment',
    title: input.title,
    runtimeTaskId: runtime.taskId,
  });
  const startedAt = now();
  requireRunning(
    deps.apply({
      workId,
      from: 'queued',
      to: 'running',
      now: startedAt,
      sessionConversationId: created.conversationId,
      runtimeTaskId: String(runtime.taskId),
      startedAt,
    }),
    workId,
  );

  const checkpoint: RunCheckpoint = {
    phase: 'run',
    sessionConversationId: created.conversationId,
    dmConversationId,
    startedAt,
    failureReason: '',
  };
  await runtime.commit(() => ({ status: 'running' as const, checkpoint }), ctx);
  deps.boardStarted?.(workId);

  try {
    const dm = await runtime.conversation(conversationIdOf(dmConversationId), ctx);
    if (!dm) return;
    const at = now();
    await dm.submit(
      {
        type: 'write',
        requestId: taskCardOpenRequestId(workId),
        entry: {
          kind: 'app.task-card',
          data: {
            taskId: workId,
            from: fromBotId,
            to: executorBotId,
            title: input.title,
            status: 'running',
            direction: 'inbound',
            at,
          },
          model: taskCardModelMessage({
            direction: 'inbound',
            phase: 'open',
            taskId: workId,
            title: input.title,
            peerBotId: fromBotId,
            peerBotName: deps.botNameOf?.(fromBotId),
            status: 'running',
            at,
          }),
        },
      },
      ctx,
    );
  } catch (error) {
    log.warn(`app.work: 任务 ${workId} 的 inbound 卡没写进去`, error);
  }
}

async function commitSubagentRunning(
  deps: WorkTaskDeps,
  runtime: WorkRuntime,
  ctx: Context,
  workId: string,
  sessionConversationId: string,
  startedAt: number,
  afterEntryId?: EntryId,
): Promise<void> {
  requireRunning(
    deps.apply({
      workId,
      from: 'queued',
      to: 'running',
      now: startedAt,
      sessionConversationId,
      runtimeTaskId: String(runtime.taskId),
      startedAt,
    }),
    workId,
  );
  deps.ensureSubagentRunning?.(workId, runtime.taskId, sessionConversationId);
  const checkpoint: RunCheckpoint = { phase: 'run', sessionConversationId, startedAt };
  if (afterEntryId !== undefined) checkpoint.afterEntryId = afterEntryId;
  await runtime.commit(() => ({ status: 'running' as const, checkpoint }), ctx);
}

/**
 * 分身的 `open`：续用轮检查旧会话并补 `queued→running`；首轮新建会话并进 `run`。
 */
async function openSubagent(
  deps: WorkTaskDeps,
  input: WorkTaskInput,
  runtime: WorkRuntime,
  ctx: Context,
  now: () => number,
): Promise<void> {
  const workId = input.workId;
  const reused = (input.reusedConversationId ?? '').trim();
  if (reused !== '') {
    const existing = await sessionProbeOf(deps).conversationById(reused);
    if (!existing) {
      failOpen(deps, workId, '会话已经不在了', now());
      throw new Error(`分身会话已经不在了: ${reused}`);
    }
    if (input.model !== undefined || input.thinkingLevel !== undefined || input.clearThinkingLevel) {
      await deps.reconfigureWorker?.({
        conversationId: reused,
        model: input.model,
        ...(input.modelName ? { modelName: input.modelName } : {}),
        thinkingLevel: input.thinkingLevel,
        ...(input.clearThinkingLevel ? { clearThinkingLevel: true } : {}),
      });
    }
    const afterEntryId = await readSessionTailEntryId(sessionProbeOf(deps).conversationById, reused, ctx);
    await commitSubagentRunning(deps, runtime, ctx, workId, reused, now(), afterEntryId);
    return;
  }

  const created = await deps.createWorker({
    botId: requireText(input, 'botId'),
    workId,
    kind: 'subagent',
    title: input.title,
    runtimeTaskId: runtime.taskId,
    ...(input.model !== undefined ? { model: input.model } : {}),
    ...(input.modelName ? { modelName: input.modelName } : {}),
    ...(input.thinkingLevel !== undefined ? { thinkingLevel: input.thinkingLevel } : {}),
  });
  await commitSubagentRunning(deps, runtime, ctx, workId, created.conversationId, now());
}

/**
 * `open` 相位入口：按 `workKindPolicy` 分发到工单 / 分身 / 定时运行，失败时把看板行写成 `failed`。
 */
export async function openPhase(
  env: WorkPhaseEnv,
  input: WorkTaskInput,
  runtime: WorkRuntime,
  ctx: Context,
): Promise<void> {
  const { deps, now } = env;
  try {
    const policy = workKindPolicy(input.kind);
    if (policy.session === 'executor-task') await openAssignment(deps, input, runtime, ctx, now);
    else if (policy.session === 'self-subagent') await openSubagent(deps, input, runtime, ctx, now);
    else await openRoutine(deps, input, runtime, ctx, now);
  } catch (error) {
    failOpen(deps, input.workId, errorMessageOf(error), now());
    throw error;
  }
}

/** 工单这一轮结算之后：墙钟超时 → `drain`（会话还忙）→ `report`。 */
