/**
 * 「全部停止」（C1-c）的编排：预览 + 执行。
 *
 * 从 `platform.ts` 原样搬出（方法体一行不改，接收者从 `this.*` 换成 `this.deps.*`）。逐项取消仍走
 * `WorkService.stopInitiated`（`cancelTask` / `cancelSubagent` 的递归规则），停当前一轮与队列回放仍走
 * `ConversationService`；本文件只负责「先停这一轮 → 两轮扫 → 读回终态 → 回放队列 → 写一条说明」这个顺序。
 * `Platform.previewStopAll` / `Platform.stopAllWork` 是同名转发，路由与插件的入口不变。
 */
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Context } from '@earendil-works/chord/context';
import type { Harness } from '@earendil-works/pi-durable';
import type { BotDb } from '../db.js';
import type { BoardTask, SubagentRun } from '../domain/types.js';
import { createLogger } from '../log.js';
import type { ConversationService, QueuedInput } from './conversation-service.js';
import { conversationIdOf } from '../domain/conversation-id.js';
import type { LiveStateView } from './live-view.js';
import { stopAllMessage, toStopAllSubagent, toStopAllTask, type WorkService } from './work.js';
import type { StopAllBackgroundJob, StopAllFailure, StopAllLeft, StopAllPreview, StopAllResult } from './work.js';

// 日志仍记在 `platform` 名下：搬家不改任何一行日志的来源。
const log = createLogger('platform');
const ctx: Context = BACKGROUND_CONTEXT;

export interface StopAllDeps {
  readonly db: BotDb;
  readonly work: WorkService;
  readonly conversations: ConversationService;
  /** `start()` 之后才有：取值函数。 */
  harness(): Harness;
  liveState(conversationId: string): Promise<LiveStateView>;
  releaseApprovals(conversationId: string): void;
  cancelFollowUpsForConversation?(conversationId: string): Promise<number>;
  listRunningBackgroundJobsForConversation?(conversationId: string): StopAllBackgroundJob[];
  /** Every running background job of the bot (any conversation), complete — the reverse scope's candidate set (#799). */
  listRunningBackgroundJobsForBot?(botId: string): readonly { conversationId: string }[];
  stopBackgroundJobsForConversation?(conversationId: string, reason?: string): Promise<StopAllBackgroundJob[]>;
  previewSwarmForConversation?(conversationId: string): import('./swarm/types.js').SwarmPreviewStopAll | undefined;
  stopSwarmsForConversation?(conversationId: string, reason?: string): Promise<number>;
}

export class StopAll {
  constructor(private readonly deps: StopAllDeps) {}

  /**
   * Conversations whose background jobs belong to this stop: the dm itself, every work-order session this bot
   * opened for itself, and every private subagent session. Scheduled-run sessions and inbound work orders are
   * deliberately absent — 「全部停止」 keeps those, so their background jobs must keep running too. The set is
   * complete (no history LIMIT, #799), so it never contributes to `truncated`.
   */
  private backgroundJobConversationIds(botId: string, conversationId: string): Set<string> {
    const ids = new Set<string>([conversationId]);
    const own = this.deps.db.ownWorkSessionConversationIds(botId);
    if (this.deps.listRunningBackgroundJobsForBot) {
      // Reverse lookup (#799): candidates are exactly the sessions with a running job for this bot, so no daemon
      // hides past a history page. Classification is the intersection with the bot's own work sessions — the dm
      // itself (already in `ids`), its own assignments (owner = executor = bot) and its own subagents. Scheduled
      // runs and inbound assignments are not in `own`, so their jobs keep running (#783).
      for (const job of this.deps.listRunningBackgroundJobsForBot(botId)) {
        if (own.has(job.conversationId)) ids.add(job.conversationId);
      }
      return ids;
    }
    // No reverse listing wired: enumerate every own session instead. `ownWorkSessionConversationIds` has no
    // LIMIT, so this stays complete however long the bot's history is.
    for (const cid of own) ids.add(cid);
    return ids;
  }

  /** What 「全部停止」 would stop, without touching anything. The confirm dialog lists exactly this (§1). */
  async previewStopAll(botId: string, conversationId: string): Promise<StopAllPreview> {
    const initiated = this.deps.work.listInitiated(botId, conversationId);
    const bgMap = new Map<string, StopAllBackgroundJob>();
    if (this.deps.listRunningBackgroundJobsForConversation) {
      for (const cid of this.backgroundJobConversationIds(botId, conversationId)) {
        for (const job of this.deps.listRunningBackgroundJobsForConversation(cid)) {
          bgMap.set(job.id, job);
        }
      }
    }
    const bgJobs = [...bgMap.values()];
    const swarm = this.deps.previewSwarmForConversation?.(conversationId);
    return {
      botId,
      conversationId,
      turn: (await this.deps.liveState(conversationId)).running,
      willStop: {
        tasks: initiated.tasks.map(toStopAllTask),
        subagents: initiated.subagents.map(toStopAllSubagent),
        ...(bgJobs.length > 0 ? { backgroundJobs: bgJobs } : {}),
        ...(swarm ? { swarm } : {}),
      },
      kept: initiated.kept,
      queuedUserMessages: await this.deps.conversations.queuedUserMessageCount(conversationId),
      truncated: initiated.truncated,
    };
  }

  /**
   * 「全部停止」(C1-c): stop this bot's current round, then every work order it started (downstream included) and
   * its own private subagents, then scan once more for work created while the stop was running.
   *
   * Deliberately **not** `abort(ctx, { background: true })`: that walks the whole ownership tree, which also kills
   * the scheduled run hanging on the same dm (`scheduler.ts` creates runs with `background: true`), and it neither
   * closes board rows nor subagent rows (§3). Every item goes through the existing `cancelTask` / `cancelSubagent`
   * so the rows say `cancelled` and the children keep the same recursive rules.
   *
   * Nothing throws for a single item: it lands in `failed` and the rest continues (§4). `options.beforeRescan` is a
   * test-only seam for the "work created during the stop" race — the HTTP route never passes it.
   *
   * `options.fromOwnRun` says the caller **is** the conversation's own round — `stop_all_work` called by the model
   * (G-60). Step 1 then must not abort: `Conversation.abort()` only resolves once the scope is idle, and the tool task
   * running this call is part of that scope, so the two wait for each other and the round never returns (measured:
   * 4 minutes, one provider request). `{ background: true }` does not rescue it either — this file aborts through
   * `BACKGROUND_CONTEXT`, so `abortConversation` would `waitForTask()` our own task too. The queue is therefore left
   * where it is (nothing withdrawn, so there is nothing to lose: D118 holds by construction) and the round is ended
   * at its own boundary by the tool result's `control.terminate` — no second model request. Approval prompts are still
   * declined, or a sibling tool blocked on one would keep the round from ever reaching that boundary.
   */
  async stopAllWork(
    botId: string,
    options: {
      conversationId: string;
      reason?: string;
      beforeRescan?: () => void | Promise<void>;
      /** The tool is running inside this conversation's own round: skip the self-abort (G-60). */
      fromOwnRun?: boolean;
    },
  ): Promise<StopAllResult> {
    const conversationId = options.conversationId;
    const conversation = await this.deps.harness().conversation(conversationIdOf(conversationId), ctx);
    if (!conversation) throw new Error(`会话不存在: ${conversationId}`);
    const reason = (options.reason ?? '').trim() || '全部停止';
    const turn = (await this.deps.liveState(conversationId)).running;

    // 1. The current round. From the round's own tool (G-60) this cannot be an abort — see the doc comment; the round
    // ends through the tool result's `control.terminate` instead, and the queue is never touched.
    const executeStop = async (): Promise<{
      interrupted: BoardTask[];
      first: ReturnType<WorkService['listInitiated']>;
      second: ReturnType<WorkService['listInitiated']>;
      final: ReturnType<WorkService['listInitiated']>;
      failed: StopAllFailure[];
      truncated: boolean;
      stoppedTaskRows: BoardTask[];
      stoppedSubagentRows: SubagentRun[];
      stoppedBackgroundJobs: StopAllBackgroundJob[];
      progress: { requeuedUserMessages: number; requeueFailed: boolean };
    }> => {
      const stoppedBgMap = new Map<string, StopAllBackgroundJob>();
      const collectStoppedBgJobs = (jobs: StopAllBackgroundJob[]) => {
        for (const job of jobs) stoppedBgMap.set(job.id, job);
      };
      let interrupted: BoardTask[] = [];
      let withdrawn: QueuedInput[] = [];
      if (options.fromOwnRun) {
        this.deps.releaseApprovals(conversationId);
      } else {
        // The ordinary abort (never `background`), keeping the withdrawn queue in hand: it is replayed at the end, in
        // the original order (D118), so a stop still never eats a message.
        ({ interrupted, withdrawn } = await this.deps.conversations.abortWithQueueRecovery(conversation, conversationId));
      }

      const seen = new Set<string>();
      const seenSubagents = new Set<string>();
      const failed: StopAllFailure[] = [];
      let truncated = false;

      // 2+3. The roots dispatched straight from an origin, and the subagents spawned on one. Downstream work is
      // cancelled by `cancelTask` itself (same `seen`, so nothing is attempted twice); a subagent hanging on the dm
      // is **not** in `cancelOwnedWork`'s reach (it sweeps work-order sessions), which is why step 3 exists.
      const first = this.deps.work.listInitiated(botId, conversationId);
      truncated = truncated || first.truncated;
      failed.push(
        ...(
          await this.deps.work.stopInitiated({
            botId,
            reason,
            tasks: first.roots,
            subagents: first.subagents,
            seen,
            seenSubagents,
            onBackgroundJobsStopped: collectStoppedBgJobs,
          })
        ).failed,
      );

      // 4. One more scan: anything created while the stop was running is cancelled too. Work that appears *during*
      // this pass is reported in `left` instead of triggering a third round.
      await options.beforeRescan?.();
      const second = this.deps.work.listInitiated(botId, conversationId);
      truncated = truncated || second.truncated;
      failed.push(
        ...(
          await this.deps.work.stopInitiated({
            botId,
            reason,
            tasks: second.roots.filter((task) => !seen.has(task.id)),
            subagents: second.subagents.filter((run) => !seenSubagents.has(run.id)),
            seen,
            seenSubagents,
            onBackgroundJobsStopped: collectStoppedBgJobs,
          })
        ).failed,
      );
      const final = this.deps.work.listInitiated(botId, conversationId);

      // What actually ended up terminal, read back from the rows rather than guessed from the calls: a downstream
      // work order is cancelled inside `cancelTask`'s recursion and never appears in a pass's own return value, yet
      // the note and the counters must include it. D42's `failed` verdict on a withdrawn hand-off is kept as-is.
      const stoppedTasks = new Map<string, BoardTask>();
      const stoppedSubagents = new Map<string, SubagentRun>();
      for (const row of interrupted) stoppedTasks.set(row.id, row);
      for (const initiated of [first, second]) {
        for (const task of initiated.tasks) {
          if (stoppedTasks.has(task.id)) continue;
          const fresh = this.deps.db.getTask(task.id);
          if (fresh?.status === 'cancelled') stoppedTasks.set(fresh.id, fresh);
        }
        for (const run of initiated.subagents) {
          if (stoppedSubagents.has(run.id)) continue;
          const fresh = this.deps.db.getSubagent(run.id);
          if (fresh?.status === 'cancelled') stoppedSubagents.set(fresh.id, fresh);
        }
      }

      // 4b. Stop running background jobs owned by this conversation and by this bot's own work-order/subagent
      // sessions (including daemons left behind by sessions that already finished) BEFORE replaying withdrawn
      // user messages so running jobs cannot race to deliver completion notices ahead of user input.
      // The scope is conversation-based on purpose: a bot-wide sweep would also cancel jobs on scheduled runs
      // and on inbound work orders, which 「全部停止」 keeps running (C1-1 = B).
      if (this.deps.stopBackgroundJobsForConversation) {
        for (const cid of this.backgroundJobConversationIds(botId, conversationId)) {
          collectStoppedBgJobs(await this.deps.stopBackgroundJobsForConversation(cid, reason));
        }
      }

      // 5. Replay the queue and say what happened. A replay that throws halfway keeps what it already put back and
      // reports `requeueFailed` — the withdrawn list lives in memory, so retrying cannot recover the rest (§4).
      const progress = { requeuedUserMessages: 0, requeueFailed: false };
      try {
        await this.deps.conversations.requeueWithdrawn(conversation, withdrawn, ctx, progress);
      } catch (error) {
        progress.requeueFailed = true;
        log.warn(`stop-all could not put every withdrawn input back into ${conversationId}`, error);
      }
      await this.deps.conversations.noteInterruptedHandoffs(conversation, interrupted, ctx);
      return {
        interrupted,
        first,
        second,
        final,
        failed,
        truncated,
        stoppedTaskRows: [...stoppedTasks.values()],
        stoppedSubagentRows: [...stoppedSubagents.values()],
        stoppedBackgroundJobs: [...stoppedBgMap.values()],
        progress,
      };
    };

    const { final, failed, truncated, stoppedTaskRows, stoppedSubagentRows, stoppedBackgroundJobs, progress } = options.fromOwnRun
      ? await executeStop()
      : await this.deps.conversations.runWithRecovery(conversationId, executeStop);

    const left: StopAllLeft[] = [
      ...final.tasks.map((task) => ({ id: task.id, kind: 'task' as const, title: task.title })),
      ...final.subagents.map((run) => ({ id: run.id, kind: 'subagent' as const, title: run.title })),
    ];
    if (this.deps.cancelFollowUpsForConversation) {
      await this.deps.cancelFollowUpsForConversation(conversationId);
      for (const task of stoppedTaskRows) {
        if (task.taskConversationId) {
          await this.deps.cancelFollowUpsForConversation(task.taskConversationId);
        }
      }
    }
    const swarmPaused = (await this.deps.stopSwarmsForConversation?.(conversationId, 'stop_all')) ?? 0;
    const text = stopAllMessage({
      tasks: stoppedTaskRows.length,
      subagents: stoppedSubagentRows.length,
      turn,
      truncated,
      backgroundJobs: stoppedBackgroundJobs.length,
      swarms: swarmPaused,
    });
    if (text) await this.deps.conversations.writeSystemNote(conversation, text);

    return {
      ok: true,
      // 动过手之前读的 `turn`：它同时决定系统提示和工具输出，别用「停了 0 项」反推（G-25）。
      turn,
      stopped: {
        tasks: stoppedTaskRows.map(toStopAllTask),
        subagents: stoppedSubagentRows.map(toStopAllSubagent),
        routines: [],
        ...(stoppedBackgroundJobs.length > 0 ? { backgroundJobs: stoppedBackgroundJobs } : {}),
        ...(swarmPaused > 0 ? { swarmPaused } : {}),
      },
      kept: final.kept,
      failed,
      left,
      requeuedUserMessages: progress.requeuedUserMessages,
      requeueFailed: progress.requeueFailed,
      truncated,
    };
  }
}
