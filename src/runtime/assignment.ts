import { defineTask } from '@earendil-works/pi-durable';
import type { ConversationId, Cursor, EntryId, EntryRecord, SettledSubmissionRecord, TaskId } from '@earendil-works/pi-durable';
import type { PluginServices } from './services.js';
import type { TaskStatus } from '../domain/types.js';
import { conversationIdOf, conversationKey } from './ids.js';
import { assignRequestId, reportCopyRequestId, reportRequestId } from './work-ids.js';
import { createLogger } from '../log.js';

const log = createLogger('assignment');

/**
 * A phase threw. The harness marks the task faulted, but nothing else ever writes the board row — it used to
 * stay `running` forever, and `runtime.concurrency` counts those rows, so two tombstones could lock a bot out
 * of new work. Write `failed` (idempotently: terminal rows are left alone) and rethrow, so the fault stays
 * visible to the harness.
 */
function failBoard(
  services: PluginServices,
  taskId: string,
  phase: 'open' | 'run' | 'awaiting',
  error: unknown,
): void {
  try {
    // The write itself (terminal-row guard included) is `WorkService.markFailed` (D48 step 2).
    services.markTaskFailed(taskId, phase, error);
  } catch (writeError) {
    // Never let bookkeeping hide the original failure.
    log.warn(`writing the board for ${taskId} after a failed ${phase} phase failed too`, writeError);
  }
}

export interface AssignmentInput {
  taskId: string;
  title: string;
  spec: string;
  fromBotId: string;
  fromConversationId: string;
  timeoutMin: number;
}

export type AssignmentState =
  | { phase: 'open' }
  | { phase: 'run'; conversationId: string; startedAt: number }
  /**
   * Parked until the executor announces the background worker's result (D54). The task stays **live** and the board
   * stays `running` the whole time: an assignment that ended here would leave a `running` row with no live task, which
   * the startup reconciliation fails on the next restart.
   */
  | {
      phase: 'awaiting';
      conversationId: string;
      workerConversationId: string;
      startedAt: number;
      /** The background round already reported to the executor (D57): a round is announced once, never twice. */
      reportedRound?: string;
    }
  | { phase: 'report'; conversationId: string; answer: string; status: TaskStatus };

export interface AssignmentResult {
  answer: string;
  status: TaskStatus;
}

/**
 * One assigned task, durable from creation to report.
 *
 * `open`   resolves the target bot's own chat conversation (its dm) as the place the task runs.
 * `run`    submits the spec there (idempotent by requestId, queued behind a busy run), waits for the
 *          answer, and is bounded by a wall-clock timer plus the conversation's `maxTurns`.
 * `report` writes the board row, posts the result back into the delegator's conversation as a
 *          follow-up input, and only then settles.
 *
 * The dm is a *shared* conversation: the user and the other bots talk there too, so a single task's
 * timeout only stops our own waiting. It never aborts the conversation, which would withdraw the user's
 * run and every other queued input with it. A task that already started keeps running on its own; we
 * stop collecting its answer instead (see the `timedOut` branch below). Cancelling a task is the
 * board-level `abort` phase, which likewise touches no conversation.
 *
 * A crash at any point reruns that phase; the `requestId`s keep the submission and the report from
 * being sent twice.
 */
export function createAssignmentTask(services: PluginServices) {
  return defineTask<AssignmentInput, AssignmentState, AssignmentResult, object>({
    name: 'app.assignment',
    version: 1,
    initial: () => ({ phase: 'open' }),
    phases: {
      open: async (task, runtime, ctx) => {
        try {
          const boardTask = services.getTask(task.input.taskId);
          const target = services.store.getBot(boardTask?.toBotId ?? '');
          if (!target) throw new Error(`任务目标 Bot 不存在: ${task.input.taskId}`);

          // The dm stays the *product* surface for this task: it is what the UI opens and where the report copy goes.
          // `ensureDmThread` commits on its own, so it stays outside the commit below: a nested commit would queue on
          // that line.
          const dm = await services.ensureDmThread(target.id);
          const targetConvId = conversationKey(dm.id);

          // No worker here (D54): the task starts in the executor's dm exactly as before, and only the executor can
          // move its own remaining work into a background worker, by calling `continue_in_background`. Creating one
          // up front made every task pay for a second conversation and left the dm with nothing but a card.
          await runtime.commit(
            () => ({
              status: 'running',
              checkpoint: { phase: 'run', conversationId: targetConvId, startedAt: Date.now() } as const,
            }),
            ctx,
          );

          if (boardTask) {
            // Same position, same fields: the row write is Work's transition (D48 step 2).
            services.markTaskRunning(task.input.taskId, { conversationId: targetConvId });
          }
        } catch (error) {
          failBoard(services, task.input.taskId, 'open', error);
          throw error;
        }
      },

      run: async (task, runtime, ctx) => {
        // The spec always goes to the checkpoint dm: that is where this task's turn runs, and where the executor's
        // tool call happens. A worker, if the executor moves the remaining work into one (D54), is *not* where the
        // request is handed over — it is where the answer will come from (see the wait below).
        const conversationId = conversationIdOf(task.state.checkpoint.conversationId);
        // Only clear what this invocation registered, and in `finally`: the timeout branch returns early and the
        // catch below rethrows, so a clear on the happy path alone leaked the registration — and a leaked
        // `depth >= maxDepth` registration makes the bot refuse every later hand-off until a restart.
        let registered = false;
        try {
          const handle = await runtime.conversation(conversationId, ctx);
          if (!handle) throw new Error(`任务会话丢失: ${task.state.checkpoint.conversationId}`);
          const targetId = services.getTask(task.input.taskId)?.toBotId ?? '';

          services.updateTaskProgress(task.input.taskId, '执行中');
          // 登记「谁在驱动这个会话」：派活深度要沿着任务链算（D36），工具调用发生在这次 run 里。
          services.markTaskDriver(String(conversationId), task.input.taskId);
          registered = true;
          const submission = await handle.submit(
            {
              type: 'input',
              content: `[来自同伴智能体 ${task.input.fromBotId} 的委派任务 #${task.input.taskId}]：\n${task.input.spec}`,
              // The chat may be mid-run on another message: queue the task instead of failing the hand-off.
              whenBusy: 'followUp',
              requestId: assignRequestId(task.input.taskId),
              entry: {
                kind: 'app.bot-message',
                data: {
                  from: task.input.fromBotId,
                  to: targetId,
                  text: task.input.spec,
                  direction: 'request',
                  taskId: task.input.taskId,
                  at: Date.now(),
                },
              },
            },
            ctx,
          );

          const timeoutMs = Math.max(task.input.timeoutMin, 1) * 60_000;
          let settled: Awaited<ReturnType<typeof submission.wait>> | undefined;
          const timedOut = await new Promise<boolean>((resolve) => {
            const disarm = runtime.setTimer(() => resolve(true), timeoutMs);
            submission
              .wait(ctx)
              .then((record) => {
                settled = record;
                disarm();
                resolve(false);
              })
              .catch(() => {
                disarm();
                resolve(false);
              });
          });

          if (timedOut) {
            // Submission-level stop: a still-queued hand-off is withdrawn, so nothing of ours ever runs.
            // A placed one cannot be withdrawn ('already_placed'), and we do NOT downgrade to a conversation
            // abort: that would kill the user's own run and withdraw every other bot's queued input in this
            // shared dm. The run finishes with nobody collecting its answer, and the board says so.
            const outcome = await submission.abort(ctx);
            if (outcome !== 'settled') {
              services.updateTaskProgress(
                task.input.taskId,
                outcome === 'aborted'
                  ? `超时（${task.input.timeoutMin} 分钟，已撤回排队中的派发）`
                  : `超时（${task.input.timeoutMin} 分钟，任务仍可能在后台跑完）`,
              );
              await runtime.commit(
                () => ({
                  status: 'running',
                  checkpoint: {
                    phase: 'report',
                    conversationId: task.state.checkpoint.conversationId,
                    answer: '',
                    status: 'timeout' as TaskStatus,
                  },
                }),
                ctx,
              );
              return;
            }
            // Settled in the same instant the timer fired: keep the result instead of reporting a timeout.
            settled = await submission.wait(ctx);
          }

          // D54: the executor moved the rest of the work into its own background worker. Do **not** report now — the
          // foreground text is only a "moved to the background" line, and the result comes later. Park the task
          // durably instead of ending it: an assignment that ends with the row still `running` is exactly what the
          // startup reconciliation fails (`running` + no live harness task), i.e. one restart would kill a task that
          // is still being worked on. The sleep is stored, so a restart resumes *here* rather than re-running the task.
          const workerConversationId = services.getTask(task.input.taskId)?.workerConversationId;
          if (workerConversationId) {
            await runtime.sleepUntil(
              runtime.now() + ANNOUNCE_POLL_MS,
              {
                phase: 'awaiting',
                conversationId: task.state.checkpoint.conversationId,
                workerConversationId,
                startedAt: Date.now(),
              },
              ctx,
            );
            return;
          }

          // Read from the raw history rather than `context()`: a reset or a compaction moves the head past the
          // entry, while `entries()` returns it either way. A task that moved into the background never reaches this
          // point — it parks in `awaiting`, and its answer arrives through the announcement (D54).
          let answer = '';
          if (settled?.status === 'done' && targetId) {
            const conversation = await services.conversationById(String(conversationId));
            answer = await answerFrom(settled, task.input.taskId, (query, cursor) =>
              conversation?.entries(query, ENTRY_PAGE, cursor, ctx),
            );
          }
          const status: TaskStatus = settled?.status === 'done' ? 'completed' : 'failed';
          if (status === 'failed' && settled && 'reason' in settled) {
            services.updateTaskProgress(task.input.taskId, `未完成: ${String(settled.reason)}`);
          }
          await runtime.commit(
            () => ({
              status: 'running',
              checkpoint: {
                phase: 'report',
                conversationId: task.state.checkpoint.conversationId,
                answer,
                status,
              },
            }),
            ctx,
          );
        } catch (error) {
          failBoard(services, task.input.taskId, 'run', error);
          throw error;
        } finally {
          // Every exit — normal, the timeout return above, and the rethrow here — stops driving the conversation.
          // `clearTaskDriver` still ignores a clear from anything but the task that registered.
          if (registered) services.clearTaskDriver(String(conversationId), task.input.taskId);
        }
      },

      awaiting: async (task, runtime, ctx) => {
        const checkpoint = task.state.checkpoint;
        try {
          const row = services.getTask(task.input.taskId);
          if (row?.announcedStatus) {
            // The executor said it is done: the answer comes from the announcement, which the worker produced — the
            // foreground round's own text is not a result (it was written before the work happened).
            //
            // D112: the round receipts come **first**. A task can be announced while a round of it is still
            // unannounced (a lost `workerdone:`), and leaving that round silent because the row already has an
            // announcement would make the loss permanent: the report ends the phase, so nothing would ever look again.
            for (const round of await services.unannouncedWorkerRounds({
              taskId: task.input.taskId,
              runtimeTaskId: Number(runtime.taskId),
              extraWorkerConversationIds: [checkpoint.workerConversationId, row.workerConversationId],
            })) {
              const posted = await services.postWorkerDone({
                taskId: task.input.taskId,
                workerConversationId: round.workerConversationId,
                round: round.round,
                outcome: round.outcome,
                backfill: true,
              });
              log.warn(
                `任务 #${task.input.taskId} 的后台轮 ${round.round} 回执丢失（已有 announcedStatus=${String(row.announcedStatus)}），` +
                  `${posted ? '已补发' : '补发失败，下一拍重试'}：worker=${round.workerConversationId} 终态=${round.outcome.status} 已等待 ${Math.round(round.ageMs / 1000)}s`,
              );
            }
            await runtime.commit(
              () => ({
                status: 'running',
                checkpoint: {
                  phase: 'report',
                  conversationId: checkpoint.conversationId,
                  answer: row.announcedAnswer ?? '',
                  status: row.announcedStatus,
                },
              }),
              ctx,
            );
            return;
          }

          // D57: every background round that ended wakes the executor up — once per round, keyed by that round's own
          // submission id, so a replay of this phase costs no second message. A round that ended `unanswered`
          // (failure, turn limit, no model) is reported too: otherwise the executor would wait for a result that is
          // never coming. Nothing here decides the task's outcome; `announcedStatus` (above) and the timeout (below)
          // do that.
          const roundId = services.workerRound(task.input.taskId);
          const reportedRoundId = roundId && roundId !== checkpoint.reportedRound ? roundId : undefined;
          if (reportedRoundId) {
            const outcome = await services.taskRoundOutcome(reportedRoundId);
            if (outcome) {
              // D112: `postWorkerDone` returning false means the wake-up was **not** written (no board row, or its
              // conversation is gone). Recording the round as reported made that loss permanent: the next poll saw
              // `reportedRound` and never looked again. Only a delivered wake-up advances the checkpoint.
              const posted = await services.postWorkerDone({
                taskId: task.input.taskId,
                workerConversationId: checkpoint.workerConversationId,
                round: reportedRoundId,
                outcome,
              });
              if (posted) {
                await runtime.commit(
                  () => ({
                    status: 'running',
                    checkpoint: { ...checkpoint, reportedRound: reportedRoundId },
                  }),
                  ctx,
                );
                return;
              }
              log.warn(
                `任务 #${task.input.taskId} 的后台轮 ${reportedRoundId} 回执没有写入（会话 ${checkpoint.workerConversationId}）：不记账，下一拍重试`,
              );
            }
          }

          // D112: repair **other** lost receipts. The row only remembers the last background round
          // (`worker_round_submission`), so once two parallel `continue_in_background` calls opened two worker
          // conversations, the first one's ending never produced a `workerdone:` event at all and the executor sat on
          // 「进行中」 forever. This walks every round the task actually started; a backfill is marked as one, and it
          // never becomes a `finish_task` — the conclusion stays the executor's own call. Same request id as the
          // normal path, so a wake-up that did land is never sent twice.
          for (const round of await services.unannouncedWorkerRounds({
            taskId: task.input.taskId,
            runtimeTaskId: Number(runtime.taskId),
            extraWorkerConversationIds: [checkpoint.workerConversationId, row?.workerConversationId],
          })) {
            // The round above owns the one the row points at: it gives that one the normal wording and the checkpoint.
            if (round.round === reportedRoundId) continue;
            const posted = await services.postWorkerDone({
              taskId: task.input.taskId,
              workerConversationId: round.workerConversationId,
              round: round.round,
              outcome: round.outcome,
              backfill: true,
            });
            log.warn(
              `任务 #${task.input.taskId} 的后台轮 ${round.round} 回执丢失，${posted ? '已补发' : '补发失败，下一拍重试'}：` +
                `worker=${round.workerConversationId} 终态=${round.outcome.status} 已等待 ${Math.round(round.ageMs / 1000)}s`,
            );
          }

          const timeoutMs = Math.max(task.input.timeoutMin, 1) * 60_000;
          if (Date.now() - checkpoint.startedAt >= timeoutMs) {
            services.updateTaskProgress(
              task.input.taskId,
              `超时（${task.input.timeoutMin} 分钟，后台仍在执行）`,
            );
            await runtime.commit(
              () => ({
                status: 'running',
                checkpoint: {
                  phase: 'report',
                  conversationId: checkpoint.conversationId,
                  answer: '',
                  status: 'timeout' as TaskStatus,
                },
              }),
              ctx,
            );
            return;
          }

          // Still waiting: park again (a stored sleep — the task keeps no invocation and survives a restart). The board
          // stays `running`, which is correct: the work really is still going on.
          await runtime.sleepUntil(runtime.now() + ANNOUNCE_POLL_MS, checkpoint, ctx);
        } catch (error) {
          failBoard(services, task.input.taskId, 'awaiting', error);
          throw error;
        }
      },

      report: async (task, runtime, ctx) => {
        const { answer, status } = task.state.checkpoint;
        const existing = services.getTask(task.input.taskId);
        if (existing) {
          // Same position, same fields (including the conditional progress/error): Work owns the transition.
          services.markTaskSettled(task.input.taskId, {
            status,
            answer,
            runtimeTaskId: String(runtime.taskId),
          });
        }

        const parent = await runtime.conversation(conversationIdOf(task.input.fromConversationId), ctx);
        if (parent) {
          const header =
            status === 'completed'
              ? `[任务 #${task.input.taskId} 完成] ${task.input.title}`
              : status === 'timeout'
                ? `[任务 #${task.input.taskId} 超时] ${task.input.title}`
                : `[任务 #${task.input.taskId} 未完成] ${task.input.title}`;
          const body = answer.trim() || '（执行方没有产出文本结果）';
          await parent.submit(
            {
              type: 'input',
              content: `${header}\n\n${body}\n\n请据此向用户汇报或决定下一步。`,
              // This wake-up is the **only** way a delegator learns that a task finished (D41 was withdrawn: a
              // display-only `write` would drop the round and leave the workflow stuck). Pinned to `followUp` on
              // purpose: `steer` would cut into the delegator's current turn, and `reject` would fail when busy.
              whenBusy: 'followUp',
              requestId: reportRequestId(task.input.taskId),
              // The same entry, structurally: the UI shows a reply from the executor instead of
              // parsing the header line for a peer name.
              entry: {
                kind: 'app.bot-message',
                data: {
                  from: existing?.toBotId ?? '',
                  to: task.input.fromBotId,
                  text: `${header}\n\n${body}`,
                  direction: 'reply',
                  taskId: task.input.taskId,
                  at: Date.now(),
                },
              },
            },
            ctx,
          );

          // The executor's own dm kept no trace of the answer it sent back, so a reader of that bot's
          // conversation could not tell where the result went. Mirror the same reply there as a **write**: it
          // records the hand-back in the transcript without waking anyone and without entering the model
          // context (a display-only write has no `model`/`head`/`edits`, so it contributes no messages).
          // Bookkeeping only — a failure here must not change the task's outcome or the board.
          try {
            const worker = await runtime.conversation(conversationIdOf(task.state.checkpoint.conversationId), ctx);
            if (worker) {
              await worker.submit(
                {
                  type: 'write',
                  // Idempotent across a report replay: the same request id never writes a second copy.
                  requestId: reportCopyRequestId(task.input.taskId),
                  entry: {
                    kind: 'app.bot-message',
                    data: {
                      from: existing?.toBotId ?? '',
                      to: task.input.fromBotId,
                      text: `${header}\n\n${body}`,
                      direction: 'reply',
                      taskId: task.input.taskId,
                      at: Date.now(),
                    },
                  },
                },
                ctx,
              );
            }
          } catch (error) {
            log.warn(`writing the reply into task ${task.input.taskId}'s own conversation failed`, error);
          }
        }

        // Post-task Hermes learning loop (D61): short background review after a completed task, never blocking or
        // failing the delegator receipt, and never re-freezing any conversation's memory snapshot.
        if (status === 'completed') {
          try {
            await services.scheduleTaskMemoryDistill?.(task.input.taskId);
          } catch (error) {
            log.warn(`scheduling memory distillation for task ${task.input.taskId} failed`, error);
          }
        }

        await runtime.commit(
          () => ({ status: 'terminal', outcome: { status: 'completed', result: { answer, status } } }),
          ctx,
        );
      },
    },

    abort: async (task, runtime, ctx) => {
      const board = services.getTask(task.input.taskId);
      if (board) {
        // Same position, same rule about keeping `cancelTask`'s specific progress line: see `markCancelled`.
        services.markTaskCancelled(task.input.taskId);
      }
      const parent = await runtime.conversation(conversationIdOf(task.input.fromConversationId), ctx);
      if (parent) {
        // A write (not an input) so the cancellation note is visible without waking the delegator.
        await parent.submit(
          {
            type: 'write',
            entry: {
              kind: 'app.note',
              data: { text: `任务 #${task.input.taskId}「${task.input.title}」已取消`, level: 'warn', at: Date.now() },
            },
          },
          ctx,
        );
      }
      await runtime.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), ctx);
      log.info(`task ${task.input.taskId} aborted`);
    },
  });
}

/** Entry ids are global and monotonic, so a page window is an ID range. */
type EntryPage = { readonly items: readonly EntryRecord[]; readonly next?: Cursor };

/** `Conversation.entries()`: fork-aware raw history, including what a reset or compaction hid. */
export type ReadEntries = (
  query: { readonly minEntryId?: EntryId; readonly maxEntryId?: EntryId; readonly order?: 'ascending' | 'descending' },
  cursor: Cursor | undefined,
) => Promise<EntryPage>;

/** `Conversation.entries()` page size, and a cap so a dm with no following hand-off cannot page forever. */
export const ENTRY_PAGE = 100;
/**
 * How often a suspended task re-checks the board row for the executor's announcement (D54).
 *
 * It is a poll, not a wake-up: the announcement is a row field written by another task, and the only durable way to
 * wait for one is to sleep between checks (an in-memory promise would vanish on restart and a `waiting` state has to
 * name child tasks). Anything between a few seconds and a minute is invisible to the user, who learns about the result
 * from the report that follows. The wall clock (`taskTimeoutMin`) is what bounds the wait.
 */
const ANNOUNCE_POLL_MS = 15_000;
const MAX_PAGES = 20;

/**
 * The answer this submission got.
 *
 * Read from raw history, not `context()`: a reset or a compaction moves the head past an entry, and
 * `entries()` still returns it. `settled.answer` names the exact assistant entry, so the common path is one
 * bounded read and no scanning. Only when that entry yields no text do we page forward from the hand-off,
 * stopping at the next task's hand-off (or at a new user turn): the dm also holds every earlier turn and
 * every later one, so an unbounded "last assistant text" would hand back someone else's reply.
 *
 * `read` is `undefined` when the dm cannot be resolved; extraction then yields nothing rather than guessing.
 */
export async function answerFrom(
  settled: SettledSubmissionRecord,
  taskId: string,
  read: ReadEntries | undefined,
): Promise<string> {
  // An unanswered hand-off produced no answer: anything after it belongs to someone else.
  if (settled.status !== 'done' || !read) return '';

  // 1. The record names its answer entry: one read, no scan, unaffected by the head.
  const exact = await read({ minEntryId: settled.answer, maxEntryId: settled.answer }, undefined);
  const exactText = lastAssistantText(exact.items[0]?.model ?? []);
  if (exactText.trim()) return exactText;

  // 2. Fallback: page the raw history forward from the hand-off's own entry, keeping the last assistant
  //    text before the next hand-off. `settled.entry` is always set for a done submission.
  let cursor: Cursor | undefined;
  let ownTaskId: TaskId | undefined;
  let answer = '';
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const chunk = await read({ minEntryId: settled.entry, order: 'ascending' }, cursor);
    for (const record of chunk.items) {
      const data = record.kind === 'app.bot-message'
        ? (record.data as { taskId?: string; direction?: string } | undefined)
        : undefined;
      if (data?.direction === 'request' && data.taskId === taskId) ownTaskId ??= record.byTaskId;
      if (endsInterval(record, taskId, ownTaskId)) return answer;
      const text = lastAssistantText(record.model ?? []);
      if (text.trim()) answer = text;
    }
    cursor = chunk.next;
    if (!cursor) break;
  }
  return answer;
}

/** Whether this entry belongs to someone else's turn, which ends the interval we may read from. */
function endsInterval(record: EntryRecord, taskId: string, ownTaskId: TaskId | undefined): boolean {
  // A new user turn: whatever the bot answers after it answers the user, not us.
  if (record.kind === 'app.chat') return true;
  if (record.kind !== 'app.bot-message') return false;
  const data = record.data as { taskId?: string; direction?: string } | undefined;
  if (data?.direction !== 'request') return false;
  // The next hand-off in the same dm. Ours carry our task id; before one is seen, compare the appending task.
  if (data.taskId !== undefined) return data.taskId !== taskId;
  return ownTaskId !== undefined && record.byTaskId !== undefined && record.byTaskId !== ownTaskId;
}

/** The last assistant text in a context, which is the worker's answer. */
export function lastAssistantText(messages: readonly { role: string; content?: unknown }[]): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message.role !== 'assistant') continue;
    const content = message.content;
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      const text = content
        .filter((part): part is { type: string; text: string } => typeof part === 'object' && part !== null && 'text' in part)
        .map((part) => part.text)
        .join('');
      if (text.trim()) return text;
    }
  }
  return '';
}

export type { ConversationId };
