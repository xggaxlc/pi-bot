import type { Context } from '@earendil-works/chord/context';
import type {
  EntryId,
  SettledSubmissionRecord,
} from '@earendil-works/pi-durable';
import { renderPrompt } from '../../prompts/render.js';
import { externalSourceDisplayName, isExternalMcpSourceId } from '../../contracts/external-mcp.js';
import { wrapExternal } from '../../security/external-content.js';
import { conversationIdOf } from '../../domain/conversation-id.js';
import {
  readSessionAnswer,
  readSessionTailEntryId,
  readSessionTailState,
  sessionBusy,
  waitBoundedOfSubagent,
  waitBoundedOfWorkOrder,
} from '../session-probe.js';
import {
  TURN_LIMIT_REASON,
  failureCopy,
} from '../turn-limit.js';
import {
  assignRequestId,
  subagentEmptyContinueRequestId,
  subagentSpecRequestId,
  taskContinueRequestId,
  taskEmptyContinueRequestId,
} from '../work-ids.js';
import { workKindPolicy } from '../work-kind.js';
import {
  requireText,
  timeoutMsOf,
  toReport,
  type RunCheckpoint,
  type WorkPhaseEnv,
} from '../work-phase-common.js';
import type {
  WorkRuntime,
  WorkSessionProbe,
  WorkSettleCarry,
  WorkTaskDeps,
  WorkTaskInput,
  WorkTerminalStatus,
} from '../work-task-types.js';
import {
  neutralizeIdentityPrefixes,
  sanitizeXmlAttr,
} from '../../security/external-content.js';
import {
  WORK_DRAIN_POLL_MS,
  EMPTY_FINAL_CONTINUE_PROMPT,
  TASK_FAILED_NO_RESULT,
  TASK_TIMEOUT_TEXT,
  SUBAGENT_TIMEOUT_TEXT,
  carryInto,
  commitEmptyFinalContinue,
  isInterruptedSettle,
  reportEmptyFinalFailed,
  reportFromRun,
  sessionProbeOf,
  stopSession,
  settleCarryOf,
  subagentAcpErrorCopy,
  subagentFailureError,
} from './shared.js';

async function settleAssignmentRun(
  deps: WorkTaskDeps,
  input: WorkTaskInput,
  checkpoint: RunCheckpoint,
  session: WorkSessionProbe,
  handle: { abort: (ctx: Context) => Promise<unknown> },
  waited: { timedOut: boolean; settled?: SettledSubmissionRecord },
  runtime: WorkRuntime,
  ctx: Context,
  now: () => number,
  after?: EntryId,
): Promise<void> {
  const conversationId = checkpoint.sessionConversationId;
  if (waited.timedOut) {
    await stopSession(handle, ctx, input.workId);
    await toReport(
      runtime,
      ctx,
      reportFromRun(checkpoint, { status: 'timeout', result: '', error: TASK_TIMEOUT_TEXT }),
    );
    return;
  }

  const answerAfter = checkpoint.emptyContinueAfterEntryId ?? after;
  const interrupted = isInterruptedSettle(waited.settled);
  const carry = interrupted ? {} : await settleCarryOf(deps, conversationId, waited.settled, ctx, answerAfter);
  const maxTurns =
    !interrupted && carry.failureReason === TURN_LIMIT_REASON ? await deps.maxTurnsOf?.(conversationId) : undefined;
  const next: WorkSettleCarry = {};
  carryInto(next, carry);
  if (maxTurns !== undefined) next.maxTurns = maxTurns;

  if (interrupted || (await sessionBusy(session, conversationId)) || deps.hasPendingApprovals?.(conversationId)) {
    // 续跑轮把本轮的下界带进 `drain`（#543 P1-2）：`drain` 读会话里的供应商错误时只认比它新的条目，
    // 不把第 0 轮留在会话里的 `stopReason:'error'` 当成本轮（#897）。首轮会话是新的，没有下界，checkpoint 一字不变。
    const drainCheckpoint: RunCheckpoint = { ...checkpoint, ...next, phase: 'drain' };
    if (after !== undefined) drainCheckpoint.afterEntryId = after;
    await runtime.sleepUntil(now() + WORK_DRAIN_POLL_MS, drainCheckpoint, ctx);
    return;
  }

  const tail = await readSessionTailState(session, conversationId, ctx, answerAfter);
  if (waited.settled?.status === 'done' && tail.kind === 'empty') {
    if (await commitEmptyFinalContinue(session, checkpoint, runtime, ctx, input, now, TASK_TIMEOUT_TEXT, after, next)) {
      return;
    }
    await reportEmptyFinalFailed(session, checkpoint, runtime, ctx, after, next);
    return;
  }
  const result =
    tail.kind === 'text'
      ? tail.text
      : tail.kind === 'error'
        ? await readSessionAnswer(session, conversationId, ctx, answerAfter)
        : '';
  const status: WorkTerminalStatus = waited.settled?.status === 'done' ? 'completed' : 'failed';
  const copy = status === 'failed' ? failureCopy({ ...carry, maxTurns }) : undefined;
  await toReport(
    runtime,
    ctx,
    reportFromRun(
      checkpoint,
      { status, result, error: status === 'failed' ? copy?.error ?? TASK_FAILED_NO_RESULT : '' },
      next,
    ),
  );
}

/** 工单的 `run`：注册 driver、提交 spec 或 continue、`waitBounded`，`finally` 注销 driver。 */
async function runAssignment(
  deps: WorkTaskDeps,
  input: WorkTaskInput,
  checkpoint: RunCheckpoint,
  runtime: WorkRuntime,
  ctx: Context,
  now: () => number,
): Promise<void> {
  const session = sessionProbeOf(deps);
  const conversationId = checkpoint.sessionConversationId;
  let registered = false;
  try {
    const handle = await runtime.conversation(conversationIdOf(conversationId), ctx);
    if (!handle) throw new Error(`任务会话丢失: ${conversationId}`);
    deps.driver?.(conversationId, input.workId, true);
    registered = true;

    const executorBotId = input.executorBotId ?? '';
    if (executorBotId && deps.isAcpBot?.(executorBotId) && deps.runAcpAssignment) {
      const fromBotId = requireText(input, 'fromBotId');
      const isEmptyContinue = checkpoint.emptyAutoContinued === true;
      const spec = isEmptyContinue || input.resume === true ? '' : requireText(input, 'spec');
      if (isEmptyContinue) {
        await handle.submit(
          {
            type: 'write',
            requestId: taskEmptyContinueRequestId(input.workId, input.round ?? 0),
            entry: {
              kind: 'app.bot-message',
              data: {
                from: fromBotId,
                to: executorBotId,
                text: EMPTY_FINAL_CONTINUE_PROMPT,
                direction: 'request',
                taskId: input.workId,
                at: now(),
              },
            },
          },
          ctx,
        );
      } else if (input.resume !== true) {
        await handle.submit(
          {
            type: 'write',
            requestId: assignRequestId(input.workId),
            entry: {
              kind: 'app.bot-message',
              data: {
                from: fromBotId,
                to: executorBotId,
                text: spec,
                direction: 'request',
                taskId: input.workId,
                at: now(),
              },
            },
          },
          ctx,
        );
      }
      const wrappedSpec = isExternalMcpSourceId(fromBotId)
        ? wrapExternal(spec, { source: 'mcp', attrs: { tool: 'assign_task', taskId: input.workId } })
        : neutralizeIdentityPrefixes(spec);
      const modelPrompt = isEmptyContinue
        ? EMPTY_FINAL_CONTINUE_PROMPT
        : input.resume === true
          ? '请继续完成上一轮未完成的任务。'
          : renderPrompt('events/task-spec', {
              task: { fromBotId: externalSourceDisplayName(fromBotId), id: input.workId, spec: wrappedSpec },
            });
      const remainingMs = Math.max(1, timeoutMsOf(input.timeoutMin) - (now() - checkpoint.startedAt));
      const outcome = await deps.runAcpAssignment({
        conversationId,
        botId: executorBotId,
        workId: input.workId,
        fromBotId,
        spec: modelPrompt,
        title: input.title,
        timeoutMs: remainingMs,
        startedAt: checkpoint.startedAt,
        resume: isEmptyContinue ? true : input.resume,
        signal: ctx.abortSignal,
      });
      if (ctx.abortSignal?.aborted) {
        return;
      }
      if (outcome.status === 'cancelled') {
        await toReport(
          runtime,
          ctx,
          reportFromRun(checkpoint, { status: 'cancelled', result: '', error: '' }),
        );
        return;
      }
      if (outcome.status === 'completed' && !outcome.text.trim() && !outcome.error) {
        if (await commitEmptyFinalContinue(session, checkpoint, runtime, ctx, input, now, TASK_TIMEOUT_TEXT, checkpoint.afterEntryId)) {
          return;
        }
        await reportEmptyFinalFailed(session, checkpoint, runtime, ctx, checkpoint.afterEntryId);
        return;
      }
      // 与分身分支（同上）同一个口径：`completed` 必须有正文。ACP 智能体跑完了却一个字没产出的，是 failed，
      // 不是一条空的「已完成」——落到回执上就是一句可以照做的「没有产出文本」。
      const status: WorkTerminalStatus =
        outcome.status === 'completed' && outcome.text.trim()
          ? 'completed'
          : outcome.status === 'timeout'
            ? 'timeout'
            : 'failed';
      await toReport(
        runtime,
        ctx,
        reportFromRun(checkpoint, {
          status,
          result: status === 'completed' ? outcome.text : '',
          error:
            status === 'timeout'
              ? TASK_TIMEOUT_TEXT
              : status === 'failed'
                ? outcome.error || TASK_FAILED_NO_RESULT
                : '',
        }),
      );
      return;
    }

    // 续跑轮（`type:'continue'`）不写 user 消息，回合边界只能靠「提交前的最后一条 entry」划（D263 / P1-2）：
    // 第 0 轮留下的 `stopReason:'error'` 助手消息在 `settleCarryOf` 里必须看不见。首轮会话是新的，不用读。
    const after =
      checkpoint.afterEntryId ??
      (input.resume === true ? await readSessionTailEntryId(session.conversationById, conversationId, ctx) : undefined);

    const submission =
      checkpoint.emptyAutoContinued === true
        ? await handle.submit(
            {
              type: 'input',
              content: EMPTY_FINAL_CONTINUE_PROMPT,
              whenBusy: 'followUp',
              requestId: taskEmptyContinueRequestId(input.workId, input.round ?? 0),
              entry: {
                kind: 'app.bot-message',
                data: {
                  from: requireText(input, 'fromBotId'),
                  to: requireText(input, 'executorBotId'),
                  text: EMPTY_FINAL_CONTINUE_PROMPT,
                  direction: 'request',
                  taskId: input.workId,
                  at: now(),
                },
              },
            },
            ctx,
          )
        : input.resume === true
        ? await handle.submit(
            { type: 'continue', requestId: taskContinueRequestId(input.workId, input.round ?? 0) },
            ctx,
          )
        : await handle.submit(
            {
              type: 'input',
              content: renderPrompt('events/task-spec', {
                // D233：同伴写的正文里伪造的来源标记降级；外部 MCP 任务用 wrapExternal 隔离；进 entry 的原文不动。
                task: {
                  fromBotId: externalSourceDisplayName(requireText(input, 'fromBotId')),
                  id: input.workId,
                  spec: isExternalMcpSourceId(requireText(input, 'fromBotId'))
                    ? wrapExternal(requireText(input, 'spec'), {
                        source: 'mcp',
                        attrs: { tool: 'assign_task', taskId: input.workId },
                      })
                    : neutralizeIdentityPrefixes(requireText(input, 'spec')),
                },
              }),
              whenBusy: 'followUp',
              requestId: assignRequestId(input.workId),
              entry: {
                kind: 'app.bot-message',
                data: {
                  from: requireText(input, 'fromBotId'),
                  to: requireText(input, 'executorBotId'),
                  text: requireText(input, 'spec'),
                  direction: 'request',
                  taskId: input.workId,
                  at: now(),
                },
              },
            },
            ctx,
          );

    const waited = await waitBoundedOfWorkOrder(
      submission,
      runtime,
      ctx,
      timeoutMsOf(input.timeoutMin),
      checkpoint.startedAt,
      now,
    );
    await settleAssignmentRun(deps, input, checkpoint, session, handle, waited, runtime, ctx, now, after);
  } finally {
    if (registered) deps.driver?.(conversationId, input.workId, false);
  }
}

/** 分身的 `run`：提交 spec、`waitBounded`，忙就进 `drain`。 */
async function runSubagent(
  deps: WorkTaskDeps,
  input: WorkTaskInput,
  checkpoint: RunCheckpoint,
  runtime: WorkRuntime,
  ctx: Context,
  now: () => number,
): Promise<void> {
  deps.ensureSubagentRunning?.(input.workId, runtime.taskId, checkpoint.sessionConversationId);
  const session = sessionProbeOf(deps);
  const conversationId = checkpoint.sessionConversationId;
  const handle = await runtime.conversation(conversationIdOf(conversationId), ctx);
  if (!handle) throw new Error(`分身会话丢失: ${conversationId}`);

  const botId = requireText(input, 'botId');
  const isEmptyContinue = checkpoint.emptyAutoContinued === true;
  const spec = isEmptyContinue ? '' : requireText(input, 'spec');
  if (deps.isAcpBot?.(botId) && deps.runAcpSubagent) {
    if (isEmptyContinue) {
      await handle.submit(
        {
          type: 'write',
          requestId: subagentEmptyContinueRequestId(input.workId),
          entry: {
            kind: 'app.bot-message',
            data: {
              from: botId,
              to: botId,
              text: EMPTY_FINAL_CONTINUE_PROMPT,
              direction: 'request',
              taskId: input.workId,
              at: now(),
            },
          },
        },
        ctx,
      );
    } else {
      await handle.submit(
        {
          type: 'write',
          requestId: subagentSpecRequestId(input.workId),
          entry: {
            kind: 'app.bot-message',
            data: { from: botId, to: botId, text: spec, direction: 'request', taskId: input.workId, at: now() },
          },
        },
        ctx,
      );
    }
    const modelPrompt = isEmptyContinue
      ? EMPTY_FINAL_CONTINUE_PROMPT
      : renderPrompt('events/subagent-spec', {
          run: { id: input.workId, title: sanitizeXmlAttr(input.title), spec: neutralizeIdentityPrefixes(spec) },
        });
    const remainingMs = Math.max(1, timeoutMsOf(input.timeoutMin) - (now() - checkpoint.startedAt));
    const outcome = await deps.runAcpSubagent({
      conversationId,
      botId,
      workId: input.workId,
      spec: modelPrompt,
      title: input.title,
      timeoutMs: remainingMs,
      startedAt: checkpoint.startedAt,
      signal: ctx.abortSignal,
    });
    if (ctx.abortSignal?.aborted) {
      return;
    }
    if (outcome.status === 'cancelled') {
      await toReport(
        runtime,
        ctx,
        reportFromRun(checkpoint, { status: 'cancelled', result: '', error: '' }),
      );
      return;
    }
    if (outcome.status === 'completed' && !outcome.text.trim() && !outcome.error) {
      if (await commitEmptyFinalContinue(session, checkpoint, runtime, ctx, input, now, SUBAGENT_TIMEOUT_TEXT, checkpoint.afterEntryId)) {
        return;
      }
      await reportEmptyFinalFailed(session, checkpoint, runtime, ctx, checkpoint.afterEntryId);
      return;
    }
    const status: WorkTerminalStatus =
      outcome.status === 'completed' && outcome.text.trim()
        ? 'completed'
        : outcome.status === 'timeout'
          ? 'timeout'
          : 'failed';
    await toReport(
      runtime,
      ctx,
      reportFromRun(checkpoint, {
        status,
        result: status === 'completed' ? outcome.text : '',
        error:
          status === 'failed'
            ? subagentAcpErrorCopy(outcome.error)
            : status === 'timeout'
              ? SUBAGENT_TIMEOUT_TEXT
              : '',
      }),
    );
    return;
  }

  // 续用轮的本轮下界优先取 openSubagent 持久化的 afterEntryId（重放不会把本轮新回复误划进上一轮）。
  const after =
    checkpoint.afterEntryId ??
    (input.reusedConversationId
      ? await readSessionTailEntryId(session.conversationById, conversationId, ctx)
      : undefined);
  const answerAfter = checkpoint.emptyContinueAfterEntryId ?? after;

  const submission = isEmptyContinue
    ? await handle.submit(
        {
          type: 'input',
          content: EMPTY_FINAL_CONTINUE_PROMPT,
          whenBusy: 'followUp',
          requestId: subagentEmptyContinueRequestId(input.workId),
          entry: {
            kind: 'app.bot-message',
            data: {
              from: botId,
              to: botId,
              text: EMPTY_FINAL_CONTINUE_PROMPT,
              direction: 'request',
              taskId: input.workId,
              at: now(),
            },
          },
        },
        ctx,
      )
    : await handle.submit(
        {
          type: 'input',
          content: renderPrompt('events/subagent-spec', {
            run: { id: input.workId, title: sanitizeXmlAttr(input.title), spec: neutralizeIdentityPrefixes(spec) },
          }),
          whenBusy: 'followUp',
          requestId: subagentSpecRequestId(input.workId),
          entry: {
            kind: 'app.bot-message',
            data: { from: botId, to: botId, text: spec, direction: 'request', taskId: input.workId, at: now() },
          },
        },
        ctx,
      );

  const waited = await waitBoundedOfSubagent(
    submission,
    runtime,
    ctx,
    checkpoint.startedAt,
    timeoutMsOf(input.timeoutMin),
    now,
  );
  if (waited.timedOut) {
    await stopSession(handle, ctx, input.workId);
    await toReport(
      runtime,
      ctx,
      reportFromRun(checkpoint, { status: 'timeout', result: '', error: SUBAGENT_TIMEOUT_TEXT }),
    );
    return;
  }
  if (
    isInterruptedSettle(waited.settled) ||
    (await sessionBusy(session, conversationId)) ||
    deps.hasPendingApprovals?.(conversationId)
  ) {
    const drainCheckpoint: RunCheckpoint = { ...checkpoint, phase: 'drain' };
    if (after !== undefined && drainCheckpoint.afterEntryId === undefined) drainCheckpoint.afterEntryId = after;
    await runtime.sleepUntil(now() + WORK_DRAIN_POLL_MS, drainCheckpoint, ctx);
    return;
  }
  const tail = await readSessionTailState(session, conversationId, ctx, answerAfter);
  if (waited.settled?.status === 'done' && tail.kind === 'empty') {
    if (await commitEmptyFinalContinue(session, checkpoint, runtime, ctx, input, now, SUBAGENT_TIMEOUT_TEXT, after)) {
      return;
    }
    await reportEmptyFinalFailed(session, checkpoint, runtime, ctx, after);
    return;
  }
  const result = tail.kind === 'text' ? tail.text : '';
  const status: WorkTerminalStatus = waited.settled?.status === 'done' && result.trim() ? 'completed' : 'failed';
  const error = status === 'failed' ? await subagentFailureError(deps, conversationId, waited.settled, ctx, answerAfter) : '';
  await toReport(
    runtime,
    ctx,
    reportFromRun(checkpoint, { status, result, error }),
  );
}

/**
 * `run` 相位入口：工单与分身执行主提交与有界等待（定时运行不经过 `run`）。
 */
export async function runPhase(
  env: WorkPhaseEnv,
  input: WorkTaskInput,
  checkpoint: RunCheckpoint,
  runtime: WorkRuntime,
  ctx: Context,
): Promise<void> {
  const { deps, now } = env;
  const policy = workKindPolicy(input.kind);
  if (policy.session === 'executor-task') {
    await runAssignment(deps, input, checkpoint, runtime, ctx, now);
    return;
  }
  if (policy.session === 'self-subagent') {
    await runSubagent(deps, input, checkpoint, runtime, ctx, now);
    return;
  }
  throw new Error(`app.work：${String(input.kind)} 没有 run 相位（定时任务的执行是 open → await → report）`);
}

