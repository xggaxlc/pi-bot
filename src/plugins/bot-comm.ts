import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import type { Submission } from '@earendil-works/pi-durable';
import { obj, opt, str } from '@earendil-works/pi-schema';
import type { BoardTask, TaskStatus } from '../domain/types.js';
import { AppThread } from '../runtime/docs.js';
import { conversationKey } from '../runtime/ids.js';
import type { PluginServices } from '../runtime/services.js';
import { MAX_BACKGROUND_ROUNDS, workerSpecRequestId } from '../runtime/work-ids.js';

function terminalPhrase(status: TaskStatus): string {
  if (status === 'cancelled') return '已取消';
  if (status === 'failed') return '已失败';
  if (status === 'timeout') return '已超时';
  if (status === 'completed') return '已完成';
  return '已结束';
}

/**
 * The replacement for `delegate_task`: tasks are created immediately and report back through the
 * delegator's inbox. Nothing here blocks on another bot.
 */
export function createBotCommPlugin(services: PluginServices) {
  const assignTask = defineTool({
    name: 'assign_task',
    description:
      'Create a task for another bot and start it in its own thread. Returns at once with the task id; the result comes back to this conversation as a follow-up.',
    parameters: obj({
      to: str(),
      title: str(),
      spec: str(),
      priority: opt(str()),
    }),
    execute: async (rawArgs, api, _ctx) => {
      const args = rawArgs as { to?: string; title?: string; spec?: string; priority?: string };
      const result = await services.assignTask({
        fromConversationId: conversationKey(api.conversationId),
        toBotId: (args.to ?? '').trim(),
        title: (args.title ?? '').trim(),
        spec: (args.spec ?? '').trim(),
        priority: args.priority === 'low' || args.priority === 'high' ? args.priority : 'normal',
      });
      return {
        output: [{ type: 'text' as const, text: result.message }],
        isError: !result.ok,
        // Structured fields for the UI: without `to`/`title` the hand-off banner has to wait for the board row
        // to arrive and falls back to a neutral label until then (D44).
        details: {
          taskId: result.task?.id ?? null,
          to: result.task?.toBotId ?? null,
          title: result.task?.title ?? null,
        },
      };
    },
  });

  const messageTask = defineTool({
    name: 'message_task',
    description:
      'Send a follow-up instruction to a running task **through the executing bot’s own conversation** — never into its background worker. The executor decides what its background work does; from here you cannot reach it.' +
      '\n\n' +
      'Send a follow-up instruction to a running task. mode=steer interrupts the current tool round ("change of plan"), mode=followUp waits until the run ends, mode=interrupt withdraws the still-queued hand-off and sends the new text instead (a task that is already executing cannot be interrupted mid-round: the new text steers that run, and the task then ends as unfinished).',
    parameters: obj({ taskId: str(), text: str(), mode: opt(str()) }),
    execute: async (rawArgs, api, _ctx) => {
      const args = rawArgs as { taskId?: string; text?: string; mode?: string };
      const mode = args.mode === 'followUp' || args.mode === 'interrupt' ? args.mode : 'steer';
      const thread = await services.whoIs(conversationKey(api.conversationId));
      const result = await services.messageTask({
        taskId: (args.taskId ?? '').trim(),
        text: (args.text ?? '').trim(),
        mode,
        fromBotId: thread.bot.id,
      });
      return { output: [{ type: 'text' as const, text: result.message }], isError: !result.ok };
    },
  });

  const cancelTask = defineTool({
    name: 'cancel_task',
    // 说清它到底做了什么：撤得掉的是「排队中的派发」，撤不掉的是已经开跑的那一轮（实测过：以前界面说
    // 已取消，执行方照样跑完并产出结果）。
    description:
      'Cancel a task. A hand-off that is still queued is withdrawn and will not run; a task that is already executing cannot be stopped mid-round — the worker may finish the current round (its result is no longer collected). Nothing already written is undone.',
    parameters: obj({ taskId: str(), reason: opt(str()) }),
    execute: async (rawArgs, api, _ctx) => {
      const args = rawArgs as { taskId?: string; reason?: string };
      const thread = await services.whoIs(conversationKey(api.conversationId));
      const result = await services.cancelTask({
        taskId: (args.taskId ?? '').trim(),
        reason: (args.reason ?? '').trim(),
        fromBotId: thread.bot.id,
      });
      return { output: [{ type: 'text' as const, text: result.message }], isError: !result.ok };
    },
  });

  const continueInBackground = defineTool({
    name: 'continue_in_background',
    description:
      'Move the rest of the current task into a background worker of its own and return at once. The delegator hears back when the worker is done and this task is announced as finished, not before.\n\n' +
      'Decide like this: finish here when you can answer in this turn, or when you are only asking a question back; move it when finishing would block this conversation (reading and writing a lot of code, running builds or tests, needing several steps before there is a conclusion); move it when you are unsure and it might block.\n\n' +
      'spec must be self-contained — the goal, what is already done, what is left, and the relevant files/paths: the worker cannot see this conversation. After calling it, say one line to the user ("已转到后台，完成后会回来") and stop: do not keep working in the foreground, and do not call more tools.\n\n' +
      '不可用：定时任务（cron）的执行会话里没有主对话，自建后台会被拒。那里请在本轮直接做完，或用 assign_task 把工作派给别的 Bot（回执会回到你的 DM）。',
    parameters: obj({ spec: str(), title: opt(str()), done: opt(str()), fresh: opt(str()) }),
    execute: async (rawArgs, api, ctx) => {
      const args = rawArgs as { spec?: string; title?: string; done?: string; fresh?: string };
      const spec = (args.spec ?? '').trim();
      if (!spec) {
        return {
          output: [{ type: 'text' as const, text: 'spec 不能为空：写清目标、已经做了什么、还剩什么、相关文件路径。' }],
          isError: true,
        };
      }
      const conversationId = conversationKey(api.conversationId);
      const selfRun = async () => {
        // 主对话 DM 分支：调用栈不在任何 assignment 里，Bot 自主创建后台子 Agent。
        const result = await services.startDmSelfRun({
          conversationId,
          spec,
          title: args.title,
          done: args.done,
        });
        if (!result.ok) {
          return {
            output: [{ type: 'text' as const, text: result.message }],
            isError: true as const,
          };
        }
        return {
          output: [{ type: 'text' as const, text: result.message }],
          details: { taskId: result.taskId },
        };
      };
      // Identity is the harness task (D115), not the conversation's single driver slot. Calls with no harness
      // task id — direct invocations, not a model tool call — keep the old slot.
      const resolved = await services.resolveContinueDriver(
        conversationId,
        api.taskId == null ? undefined : Number(api.taskId),
        ctx,
      );
      let driver: BoardTask | undefined;
      if (resolved.kind === 'absent') {
        if (services.isTerminalDriver(conversationId)) {
          return {
            output: [
              {
                type: 'text' as const,
                text: '当前这段对话没有正在执行的任务，不能转后台（后台执行总是挂在一个任务上）。这一轮直接做完，或先用 assign_task 派给某个 Bot。',
              },
            ],
            isError: true,
          };
        }
        driver = services.driverTask(conversationId);
        if (!driver) return selfRun();
      } else if (resolved.kind === 'terminal') {
        const task = resolved.task;
        return {
          output: [
            {
              type: 'text' as const,
              text: `任务 #${task.id}「${task.title}」${terminalPhrase(task.status)}，不能转后台。`,
            },
          ],
          isError: true,
        };
      } else if (resolved.kind === 'ambiguous') {
        return {
          output: [
            {
              type: 'text' as const,
              text: `这一轮里有多个任务（${resolved.tasks
                .map((task) => `#${task.id}「${task.title}」`)
                .join('、')}），不能确定该转后台哪一个。`,
            },
          ],
          isError: true,
        };
      } else if (resolved.kind === 'none') {
        return selfRun();
      } else {
        driver = resolved.task;
      }
      if (!driver) {
        return {
          output: [{ type: 'text' as const, text: '无法确定当前任务，不能转后台。' }],
          isError: true,
        };
      }
      if (!driver.runtimeTaskId) {
        return {
          output: [{ type: 'text' as const, text: `任务 #${driver.id} 还没派发出去，暂时不能转后台。` }],
          isError: true,
        };
      }
      // Rounds are capped (D54): a task may move work into the background five times, no more. The wall clock does not
      // restart with a new round — `runtime.taskTimeoutMin` still bounds the whole task.
      //
      // The number is **claimed atomically** (D112). `workerRounds() + 1` was a read and then a write: two
      // `continue_in_background` calls in the same turn (a legitimate double review, not a mistake to refuse) both read
      // the same counter and both used round 1. One round number for two worker conversations meant the row could only
      // remember one of them, and the other one's ending never produced a `workerdone:` event. The claim is also the
      // cap, in the same statement.
      const round = services.claimWorkerRound(driver.id, MAX_BACKGROUND_ROUNDS);
      if (round === undefined) {
        return {
          output: [
            {
              type: 'text' as const,
              text: `任务 #${driver.id} 已经开过 ${MAX_BACKGROUND_ROUNDS} 轮后台执行，不能再开（墙钟不因新开一轮而重置）。要么收尾，要么用 finish_task 宣布结论。`,
            },
          ],
          isError: true,
        };
      }

      const text = args.done?.trim() ? `${spec}\n\n完成标准：${args.done.trim()}` : spec;

      // Two shapes of "move it to the background":
      // - the task already has a worker → reuse it, this is the next round (D54). A second conversation per round would
      //   throw away everything the worker learned.
      // - `fresh: true` (or the first time) → a new empty conversation owned by this very task (`ownership.taskId` is
      //   the harness task id on the row, never the board id, or nothing could abort it). Empty, not a fork: a fork
      //   would drag this whole dm history into the task.
      let workerConversationId: string;
      let submission: Submission;
      try {
        const reuse = driver.workerConversationId && args.fresh !== 'true';
        workerConversationId = reuse
          ? driver.workerConversationId!
          : (
              await services.createTaskWorkerConversation({
                botId: driver.toBotId,
                boardTaskId: driver.id,
                title: (args.title ?? '').trim() || driver.title,
                depth: driver.depth,
                runtimeTaskId: Number(driver.runtimeTaskId) as never,
                fresh: args.fresh === 'true',
              })
            ).conversationId;

        // Submit **before** writing anything on the row (D57 fix): a submission that fails used to leave
        // `workerConversationId` behind, so the assignment's `run` saw a worker, parked in `awaiting`, and quietly timed
        // out 180 minutes later instead of reporting the failure. Now a failed submit writes nothing and the task just
        // carries on in the foreground.
        const handle = await services.conversationById(workerConversationId);
        if (!handle) throw new Error(`后台会话丢失: ${workerConversationId}`);
        submission = await handle.submit(
          {
            type: 'input',
            content: text,
            // The worker may still be finishing the previous round: queue behind it rather than failing.
            whenBusy: 'followUp',
            // Per round: a request id is an idempotency key, so reusing it would silently drop the second spec (D42).
            requestId: workerSpecRequestId(driver.id, round),
            entry: {
              kind: 'app.bot-message',
              data: {
                from: driver.fromBotId,
                to: driver.toBotId,
                text,
                direction: 'request',
                taskId: driver.id,
                at: Date.now(),
              },
            },
          },
          ctx,
        );
      } catch (error) {
        // The round never started: give the number back, so the counter keeps meaning "rounds this task really
        // started" (the cap and `workerRounds()` counts depend on that).
        services.releaseWorkerRound(driver.id, round);
        throw error;
      }

      // Now the row: same row, no second board row, `conversationId` stays the dm (D1/D53). `setWorkerRound` tells the
      // suspended assignment which round to report when it ends (D57).
      services.attachTaskWorker(driver.id, workerConversationId);
      services.setWorkerRound(driver.id, String(submission.id));

      // The worker id goes into the **text**, not only into `details` (D114): a later `message_worker` / `cancel_worker`
      // takes it as `worker`, and a model only reliably keeps what it read in the answer. A task can end up with two
      // parallel workers (two `continue_in_background` calls); without the id there is nothing to name them by.
      return {
        output: [
          {
            type: 'text' as const,
            text: `已转到后台（任务 #${driver.id}「${driver.title}」，worker 会话 ${workerConversationId}）。现在收尾：对用户说一句「已转到后台，完成后会回来」，然后停止——不要接着做，也不要再调用工具。结果会由任务回执带回来。`,
          },
        ],
        details: { taskId: driver.id, worker: workerConversationId },
      };
    },
  });

  const messageWorker = defineTool({
    name: 'message_worker',
    description:
      'Send a message to the background worker of a task **you are executing yourself** (the conversation must be that task’s dm). This is the only route into a worker: no other bot can reach it, and `message_task` never lands here. ' +
      'Use it when you have read a round and want to push it further without waiting for the delegator.\n\n' +
      'It needs a task that already went to the background with `continue_in_background`; before that there is nothing to message.\n\n' +
      '**More than one worker**: two `continue_in_background` calls on the same task open two workers that run in parallel, so a task can have several. Then `worker` is **required** — without it the call is refused and the answer lists every worker (conversation id, ordinal, and whether that round is still running or already ended); pick one and call again. `worker` is the conversation id `continue_in_background` returned, or the worker\'s 1-based ordinal in creation order (an id wins if a number could be either). Example: `message_worker({ text: "只改 A，不要动 B", worker: "41" })`, or `worker: "2"` for the second worker.',
    parameters: obj({ text: str(), taskId: opt(str()), worker: opt(str()) }),
    execute: async (rawArgs, api, _ctx) => {
      const args = rawArgs as { text?: string; taskId?: string; worker?: string };
      const result = await services.messageWorker({
        conversationId: conversationKey(api.conversationId),
        taskId: (args.taskId ?? '').trim() || undefined,
        text: (args.text ?? '').trim(),
        worker: args.worker === undefined || args.worker === null ? undefined : String(args.worker),
      });
      return {
        output: [{ type: 'text' as const, text: result.message }],
        isError: !result.ok,
        details: { taskId: result.taskId ?? null },
      };
    },
  });

  const cancelWorker = defineTool({
    name: 'cancel_worker',
    description:
      'Stop the background execution of a task **you are executing yourself**, and only that execution: the worker’s current round ends, anything still queued in that conversation is withdrawn, and the task itself keeps running. ' +
      'It is not `cancel_task`: nothing is cancelled and nobody else is told.\n\n' +
      'Use it the moment a background round is going the wrong way or no longer worth finishing — stop it first, then decide what happens next (start a new round with `continue_in_background`, take the work back into this conversation, or `finish_task` with status=failed). Letting it run to the end costs minutes and produces an answer you already know you do not want.\n\n' +
      '**More than one worker**: with two parallel workers (two `continue_in_background` calls) `worker` is **required** — without it the call is refused and the answer lists every worker (conversation id, ordinal, running or already ended). `worker` is the conversation id, or the worker\'s 1-based ordinal in creation order; the id wins when a number could be either. Example: `cancel_worker({ worker: "41", reason: "方向错了" })`. Only the named worker stops — the other one keeps running, which is the point.\n\n' +
      'The stopped round ends as unfinished: you get one `worker-done` receipt for it, and the worker conversation stays usable.',
    parameters: obj({ taskId: opt(str()), worker: opt(str()), reason: opt(str()) }),
    execute: async (rawArgs, api, _ctx) => {
      const args = rawArgs as { taskId?: string; worker?: string; reason?: string };
      const result = await services.cancelWorker({
        conversationId: conversationKey(api.conversationId),
        taskId: (args.taskId ?? '').trim() || undefined,
        worker: args.worker === undefined || args.worker === null ? undefined : String(args.worker),
        reason: (args.reason ?? '').trim() || undefined,
      });
      return {
        output: [{ type: 'text' as const, text: result.message }],
        isError: !result.ok,
        details: { taskId: result.taskId ?? null },
      };
    },
  });

  const finishTask = defineTool({
    name: 'finish_task',
    description:
      'Declare this task finished and send the result to whoever delegated it. This is the only way a task that moved its work into the background can end: without it nothing is reported back.\n\n' +
      'summary is the receipt the delegator reads — write the conclusion, what you actually ran and what it showed, and what is left. Use status=failed when the work did not succeed.\n\n' +
      'Call it from this Bot\'s DM or from the task\'s worker conversation (where continue_in_background puts you): both are accepted. Any other conversation is refused.\n\n' +
      'Do not re-run the whole gate just to "accept" your own work: the tester bot owns independent acceptance. Report the evidence you already have, do not vouch for it on its behalf.\n\n' +
      'Do not use it for a task you are still working on in this conversation: that one ends with your turn.',
    parameters: obj({ summary: str(), status: opt(str()), taskId: opt(str()) }),
    execute: async (rawArgs, api, _ctx) => {
      const args = rawArgs as { summary?: string; status?: string; taskId?: string };
      const summary = (args.summary ?? '').trim();
      if (!summary) {
        return {
          output: [{ type: 'text' as const, text: 'summary 不能为空：写清结论、怎么验证的、还剩什么。' }],
          isError: true,
        };
      }
      const result = services.finishTask({
        conversationId: conversationKey(api.conversationId),
        taskId: (args.taskId ?? '').trim() || undefined,
        summary,
        status: args.status === 'failed' ? 'failed' : 'completed',
      });
      return {
        output: [{ type: 'text' as const, text: result.message }],
        isError: !result.ok,
        details: { taskId: result.taskId ?? null },
      };
    },
  });

  const listTasks = defineTool({
    name: 'list_tasks',
    description: 'List tasks of this bot, or of every bot. Filter by status to see what is running, done or stuck.',
    parameters: obj({ status: opt(str()), scope: opt(str()) }),
    execute: async (rawArgs, api, ctx) => {
      const args = rawArgs as { status?: string; scope?: string };
      const { bot } = await services.whoIs(conversationKey(api.conversationId));
      const tasks = services.listTasks({
        botId: args.scope === 'all' ? undefined : bot.id,
        status: (args.status as never) ?? undefined,
      });
      if (tasks.length === 0) return { output: [{ type: 'text' as const, text: '(没有任务)' }] };
      const text = tasks
        .slice(0, 30)
        .map(
          (task) =>
            `#${task.id} [${task.status}] ${task.title}\n  ${task.fromBotId} → ${task.toBotId} · ${new Date(task.createdAt).toLocaleString()}${
              task.progress ? `\n  进度: ${task.progress}` : ''
            }${task.error ? `\n  错误: ${task.error}` : ''}`,
        )
        .join('\n');
      return { output: [{ type: 'text' as const, text }], details: { count: tasks.length } };
    },
  });

  const getTask = defineTool({
    name: 'get_task',
    description: 'Read one task: status, progress, result, error.',
    parameters: obj({ taskId: str() }),
    execute: async (rawArgs) => {
      const args = rawArgs as { taskId?: string };
      const task = services.getTask((args.taskId ?? '').trim());
      if (!task) return { output: [{ type: 'text' as const, text: `没有任务 ${args.taskId}` }], isError: true };
      const text = [
        `#${task.id} ${task.title} [${task.status}]`,
        `发起: ${task.fromBotId} → 执行: ${task.toBotId}`,
        `优先级: ${task.priority} · 深度: ${task.depth}`,
        task.progress ? `进度: ${task.progress}` : '',
        task.result ? `结果:\n${task.result}` : '',
        task.error ? `错误: ${task.error}` : '',
        `创建: ${new Date(task.createdAt).toLocaleString()}`,
      ]
        .filter(Boolean)
        .join('\n');
      return { output: [{ type: 'text' as const, text }] };
    },
  });

  const sendMessage = defineTool({
    name: 'send_message',
    description: 'Send a plain message to another bot\'s main thread (not a task). Use it to ask a peer a question.',
    parameters: obj({ to: str(), text: str(), mode: opt(str()) }),
    execute: async (rawArgs, api, _ctx) => {
      const args = rawArgs as { to?: string; text?: string; mode?: string };
      const thread = await services.whoIs(conversationKey(api.conversationId));
      const result = await services.sendBotMessage({
        fromBotId: thread.bot.id,
        toBotId: (args.to ?? '').trim(),
        text: (args.text ?? '').trim(),
        mode: args.mode === 'followUp' ? 'followUp' : 'steer',
      });
      return { output: [{ type: 'text' as const, text: result.message }], isError: !result.ok };
    },
  });

  const sendFile = defineTool({
    name: 'send_file',
    description:
      'Deliver **one** file from your workspace into the conversation you are running in (the user dm, or a task / scheduled-run worker conversation) so the user can actually see it. ' +
      'Images are shown inline with a lightbox; every other allowed type becomes a download card. The file is copied to the bot’s uploads directory and a display-only entry is written — the bytes do **not** go into the model context, and you do not get the file’s content back.\n\n' +
      'path: relative to your working directory, or an absolute path inside it. Symlinks, directories, empty files, secrets (.env/.pem/.key/…), executables and scripts are refused, and the content has to match the extension. ' +
      'Limits: images 15MB, text 8MB, pdf/zip 30MB; at most 8 files and 40MB per round.\n\n' +
      'caption: optional short line shown above the file (max 500 chars).\n\n' +
      'Only say “上图 / 附件 / 截图见上” after this tool returned success — a delivery that failed wrote nothing and the user would be looking at an empty chat.',
    parameters: obj({ path: str(), caption: opt(str()) }),
    execute: async (rawArgs, api, ctx) => {
      const args = rawArgs as { path?: string; caption?: string };
      // The tool writes into the conversation it is running in — never into the user dm on behalf of a worker
      // thread, and never into another bot's thread (D53: a task's worker conversation is where its work happens).
      const thread = await api.snapshot(AppThread, api.conversationId, ctx);
      if (!thread?.botId) {
        return { output: [{ type: 'text' as const, text: '无法确定当前 Bot，投递失败。' }], isError: true };
      }
      const conversationId = conversationKey(api.conversationId);
      const result = await services.sendFile({
        botId: thread.botId,
        conversationId,
        rawPath: (args.path ?? '').trim(),
        caption: args.caption,
      });
      return { output: [{ type: 'text' as const, text: result.message }], isError: !result.ok };
    },
  });

  const reportToUser = defineTool({
    name: 'report_to_user',
    description: 'Push a short progress note to the user without ending your turn. Use it for long work.',
    parameters: obj({ text: str(), level: opt(str()) }),
    execute: async (rawArgs, api, ctx) => {
      const args = rawArgs as { text?: string; level?: string };
      const thread = await api.snapshot(AppThread, api.conversationId, ctx);
      if (!thread?.botId) return { output: [{ type: 'text' as const, text: 'Error: 无法确定当前 Bot' }], isError: true };
      await services.reportToUser({
        fromBotId: thread.botId,
        conversationId: conversationKey(api.conversationId),
        text: (args.text ?? '').trim(),
      });
      return { output: [{ type: 'text' as const, text: '已推送给用户。' }] };
    },
  });

  const roster = defineTool({
    name: 'list_bots',
    description: 'List the bots you can talk to, with their ids and roles.',
    parameters: obj({}),
    execute: async (_args, api, _ctx) => {
      const { bot } = await services.whoIs(conversationKey(api.conversationId));
      // 名单是全部 Bot：平级协作，任何 Bot 都能给任何 Bot 派活或发消息。
      const peers = services.store.listBots().filter((member) => member.id !== bot.id);
      if (peers.length === 0) return { output: [{ type: 'text' as const, text: '(没有其他 Bot)' }] };
      const text = peers.map((peer) => `- ${peer.id}（${peer.name}）`).join('\n');
      return { output: [{ type: 'text' as const, text }] };
    },
  });

  return defineExtension({
    name: 'bot-comm',
    tools: [
      assignTask,
      messageTask,
      cancelTask,
      continueInBackground,
      messageWorker,
      cancelWorker,
      finishTask,
      listTasks,
      getTask,
      sendMessage,
      sendFile,
      reportToUser,
      roster,
    ],
  });
}
