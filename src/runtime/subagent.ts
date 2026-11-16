import { defineTask } from '@earendil-works/pi-durable';
import type { SettledSubmissionRecord } from '@earendil-works/pi-durable';
import type { JsonValue } from '@earendil-works/chord';
import type { PluginServices } from './services.js';
import type { TaskStatus } from '../domain/types.js';
import { conversationIdOf } from './ids.js';
import { subagentReportRequestId, subagentSpecRequestId } from './work-ids.js';
import { readSessionAnswer, sessionBusy, waitSubmissionBounded } from './session-probe.js';
import { parentWorkOrderIsTerminal } from './parent-terminal.js';
import { createLogger } from '../log.js';
import { firstSentence } from '../memory/journal.js';
import { renderPrompt } from '../prompts/render.js';
import { neutralizeIdentityPrefixes, sanitizeXmlAttr } from '../plugins/external-content.js';

const log = createLogger('subagent');

/**
 * How often a draining subagent session is rechecked for a steer/followUp that is still running. Copied from
 * `assignment.ts` on purpose (D149 §2): two constants that must be able to move independently, and this PR does not
 * extract a shared `wait.ts`.
 */
const DRAIN_POLL_MS = 2_000;

export interface SubagentInput {
  runId: string;
  title: string;
  spec: string;
  botId: string;
  parentConversationId: string;
  timeoutMin: number;
  /**
   * Set only on a continuation round (D149): the finished session this round runs in. `open` reuses it instead of
   * creating another one — a continuation never gets a session of its own, not even with `fresh: true`.
   */
  reusedConversationId?: string;
}

export type SubagentState =
  | { phase: 'open' }
  | { phase: 'run'; subagentConversationId: string; startedAt: number }
  /**
   * The spec settled but the session is still busy: a steer/followUp (or the followUp a busy steer fell back to)
   * arrived while this round was in flight. Reporting now would hand the parent the interrupted partial and leave
   * the interjection's answer unreported, so park until the session is idle (D149 §3).
   */
  | { phase: 'drain'; subagentConversationId: string; startedAt: number }
  | { phase: 'report'; subagentConversationId: string; answer: string; status: TaskStatus };

export interface SubagentResult {
  answer: string;
  status: TaskStatus;
}

const TASK_STATUSES = new Set<TaskStatus>(['queued', 'running', 'completed', 'failed', 'cancelled', 'timeout']);

const objectOf = (value: JsonValue | undefined): Record<string, JsonValue> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, JsonValue>)
    : undefined;

/**
 * v1 → v2 of `app.subagent_run` (D149 §4). pi-durable hands this the stored input/checkpoint and the version they were
 * written with; it must be a pure function — no database, no clock — and throwing means the task stays blocked instead
 * of resuming on an empty checkpoint.
 *
 * v1 had `open` → `run` → `report`; v2 adds `drain` and `reusedConversationId`. A v1 `run` stays in `run`: it will do
 * v2's busy check when it resumes, find the session idle (v1 had no interjections) and report as before.
 *
 * The five fixtures the spec pins: `open`, `run`, `report`, a `run` without `startedAt`, and `fromVersion = 2`.
 */
export function migrateSubagentV1(
  input: JsonValue,
  checkpoint: JsonValue,
  fromVersion: number,
): { input: SubagentInput; checkpoint: SubagentState } {
  if (fromVersion !== 1) throw new Error(`app.subagent_run 不支持从版本 ${fromVersion} 升级`);
  const source = objectOf(input);
  if (!source) throw new Error('app.subagent_run v1 的 input 不是对象');
  const text = (key: string): string => {
    const value = source[key];
    if (typeof value !== 'string' || value === '') throw new Error(`app.subagent_run v1 的 input 缺少 ${key}`);
    return value;
  };
  const timeoutMin = source.timeoutMin;
  if (typeof timeoutMin !== 'number' || !Number.isFinite(timeoutMin)) {
    throw new Error('app.subagent_run v1 的 input 缺少 timeoutMin');
  }
  // Extra keys are dropped, `reusedConversationId` is not invented: a v1 run never continued anything.
  const migratedInput: SubagentInput = {
    runId: text('runId'),
    title: text('title'),
    spec: text('spec'),
    botId: text('botId'),
    parentConversationId: text('parentConversationId'),
    timeoutMin,
  };
  const stored = objectOf(checkpoint);
  const phase = stored?.phase;
  if (phase === 'open') return { input: migratedInput, checkpoint: { phase: 'open' } };
  if (phase === 'run' || phase === 'report') {
    const conversation = stored?.subagentConversationId;
    if (typeof conversation !== 'string' || conversation === '') {
      throw new Error(`app.subagent_run v1 的 ${phase} checkpoint 缺少 subagentConversationId`);
    }
    if (phase === 'run') {
      const startedAt = stored?.startedAt;
      if (typeof startedAt !== 'number' || !Number.isFinite(startedAt)) {
        throw new Error('app.subagent_run v1 的 run checkpoint 缺少 startedAt');
      }
      return { input: migratedInput, checkpoint: { phase: 'run', subagentConversationId: conversation, startedAt } };
    }
    const answer = typeof stored?.answer === 'string' ? stored.answer : '';
    const status = stored?.status;
    if (typeof status !== 'string' || !TASK_STATUSES.has(status as TaskStatus)) {
      throw new Error('app.subagent_run v1 的 report checkpoint 缺少合法 status');
    }
    return {
      input: migratedInput,
      checkpoint: { phase: 'report', subagentConversationId: conversation, answer, status: status as TaskStatus },
    };
  }
  // A version-1 task never wrote `drain`, so reaching this with `drain` means the record is not v1 at all.
  throw new Error(`app.subagent_run v1 的 checkpoint 阶段不认识: ${String(phase)}`);
}

/**
 * One private subagent (D131). Owned by the parent conversation with `background: true`, so stopping the
 * parent does not kill it. The child session is owned by this harness task, so `abortTask` does stop it.
 *
 * `open` creates the session — or, on a continuation round, reuses the finished one (D149). `run` submits the spec
 * and waits; the turn ending is the result. `drain` waits out an interjection that is still running. `report`
 * followUps the last assistant text into the parent. Nobody outside the owning bot can address the session.
 */
export function createSubagentTask(services: PluginServices) {
  return defineTask<SubagentInput, SubagentState, SubagentResult, object>({
    name: 'app.subagent_run',
    version: 2,
    initial: () => ({ phase: 'open' }),
    migrate: migrateSubagentV1,
    phases: {
      open: async (task, runtime, ctx) => {
        const reused = (task.input.reusedConversationId ?? '').trim();
        if (reused) {
          // A continuation never creates a session: the round runs where the previous one did. If it is gone the row
          // is written `failed` *before* throwing — the abort handler leaves `failed` alone, so a later abort cannot
          // turn "the session is gone" into "cancelled".
          const existing = await services.conversationById(reused);
          if (!existing) {
            const row = services.db.getSubagent(task.input.runId);
            if (row) {
              services.db.upsertSubagent({
                ...row,
                status: 'failed',
                progress: '启动失败',
                error: '会话已经不在了',
                completedAt: Date.now(),
                updatedAt: Date.now(),
              });
            }
            throw new Error(`分身会话已经不在了: ${reused}`);
          }
          const row = services.db.getSubagent(task.input.runId);
          if (row) {
            const specific = row.progress && row.progress !== "排队中";
            services.db.upsertSubagent({
              ...row,
              subagentConversationId: reused,
              runtimeTaskId: String(runtime.taskId),
              status: "running",
              progress: specific ? row.progress : "执行中",
              updatedAt: Date.now(),
            });
          }
          await runtime.commit(
            () => ({
              status: 'running',
              checkpoint: { phase: 'run', subagentConversationId: reused, startedAt: Date.now() },
            }),
            ctx,
          );
          return;
        }
        const created = await services.createTaskWorkerConversation({
          botId: task.input.botId,
          boardTaskId: task.input.runId,
          title: task.input.title,
          depth: 1,
          runtimeTaskId: runtime.taskId as never,
        });
        const row = services.db.getSubagent(task.input.runId);
        if (row) {
          services.db.upsertSubagent({
            ...row,
            subagentConversationId: created.conversationId,
            runtimeTaskId: String(runtime.taskId),
            status: 'running',
            progress: '执行中',
            updatedAt: Date.now(),
          });
        }
        await runtime.commit(
          () => ({
            status: 'running',
            checkpoint: {
              phase: 'run',
              subagentConversationId: created.conversationId,
              startedAt: Date.now(),
            } as const,
          }),
          ctx,
        );
      },

      run: async (task, runtime, ctx) => {
        const { subagentConversationId, startedAt } = task.state.checkpoint;
        ensureSubagentRunning(services, task.input.runId, runtime.taskId, subagentConversationId);
        const handle = await runtime.conversation(conversationIdOf(subagentConversationId), ctx);
        if (!handle) throw new Error(`分身会话丢失: ${subagentConversationId}`);
        const submission = await handle.submit(
          {
            type: 'input',
            content: renderPrompt('events/subagent-spec', {
              run: { id: task.input.runId, title: sanitizeXmlAttr(task.input.title), spec: neutralizeIdentityPrefixes(task.input.spec) },
            }),
            whenBusy: 'followUp',
            requestId: subagentSpecRequestId(task.input.runId),
            entry: {
              kind: 'app.bot-message',
              data: {
                from: task.input.botId,
                to: task.input.botId,
                text: task.input.spec,
                direction: 'request',
                taskId: task.input.runId,
                at: Date.now(),
              },
            },
          },
          ctx,
        );
        const timeoutMs = Math.max(task.input.timeoutMin, 1) * 60_000;
        const waited = await waitBounded(submission, runtime, ctx, startedAt, timeoutMs);
        if (waited.timedOut) {
          try {
            await handle.abort(ctx);
          } catch (error) {
            log.warn(`aborting subagent ${task.input.runId} after timeout failed`, error);
          }
          note(services, task.input.runId, `超时（${task.input.timeoutMin} 分钟，分身会话已中止）`);
          await runtime.commit(
            () => ({
              status: 'running',
              checkpoint: {
                phase: 'report',
                subagentConversationId,
                answer: '',
                status: 'timeout' as TaskStatus,
              },
            }),
            ctx,
          );
          return;
        }
        // An interjection (`whenBusy: 'steer'`, or the `followUp` a busy steer fell back to) keeps the session busy
        // after this submission settles. Reporting now would send the interrupted partial and drop its answer.
        if (await sessionBusy(services, subagentConversationId)) {
          await runtime.sleepUntil(runtime.now() + DRAIN_POLL_MS, { phase: 'drain', subagentConversationId, startedAt }, ctx);
          return;
        }
        const answer = await readSessionAnswer(services, subagentConversationId, ctx);
        const status: TaskStatus = waited.settled?.status === 'done' && answer.trim() ? 'completed' : 'failed';
        await runtime.commit(
          () => ({
            status: 'running',
            checkpoint: { phase: 'report', subagentConversationId, answer, status },
          }),
          ctx,
        );
      },

      drain: async (task, runtime, ctx) => {
        const { subagentConversationId, startedAt } = task.state.checkpoint;
        ensureSubagentRunning(services, task.input.runId, runtime.taskId, subagentConversationId);
        // The clock starts at this round's `open`, not at the previous round's: a continuation gets its full
        // `runtime.taskTimeoutMin`, and an interjection neither resets nor stops it.
        const timeoutMs = Math.max(task.input.timeoutMin, 1) * 60_000;
        if (Date.now() - startedAt >= timeoutMs) {
          const handle = await services.conversationById(subagentConversationId);
          try {
            await handle?.abort(ctx);
          } catch (error) {
            log.warn(`aborting subagent ${task.input.runId} after timeout failed`, error);
          }
          note(services, task.input.runId, `超时（${task.input.timeoutMin} 分钟，分身会话已中止）`);
          await runtime.commit(
            () => ({
              status: 'running',
              checkpoint: {
                phase: 'report',
                subagentConversationId,
                answer: '',
                status: 'timeout' as TaskStatus,
              },
            }),
            ctx,
          );
          return;
        }
        if (await sessionBusy(services, subagentConversationId)) {
          await runtime.sleepUntil(runtime.now() + DRAIN_POLL_MS, task.state.checkpoint, ctx);
          return;
        }
        const answer = await readSessionAnswer(services, subagentConversationId, ctx);
        const status: TaskStatus = answer.trim() ? 'completed' : 'failed';
        await runtime.commit(
          () => ({
            status: 'running',
            checkpoint: { phase: 'report', subagentConversationId, answer, status },
          }),
          ctx,
        );
      },

      report: async (task, runtime, ctx) => {
        const { answer, status } = task.state.checkpoint;
        const row = services.db.getSubagent(task.input.runId);
        if (row && row.status !== 'cancelled') {
          services.db.upsertSubagent({
            ...row,
            status,
            result: answer,
            error: status === 'completed' ? '' : row.error || (status === 'timeout' ? '分身执行超时' : '分身没有产出文本'),
            progress: status === 'completed' ? '已完成' : status === 'timeout' ? '已超时' : '未完成',
            completedAt: Date.now(),
            updatedAt: Date.now(),
            runtimeTaskId: String(runtime.taskId),
          });
        }
        if (status === 'completed' && answer.trim()) {
          // M-d: a subagent that produced a conclusion leaves one journal line in its own bot's journal.
          try {
            services.appendJournal?.({
              botId: task.input.botId,
              text: `分身「${task.input.title}」完成：${firstSentence(answer)}`,
              src: `subagent/${task.input.runId}`,
              onceKey: `journaled:subagent:${task.input.runId}`,
            });
          } catch (error) {
            log.warn(`appending the journal line for subagent ${task.input.runId} failed`, error);
          }
        }
        const parent = await runtime.conversation(conversationIdOf(task.input.parentConversationId), ctx);
        // A cancelled or already finished work order must not be woken by this follow-up. `type: 'input'`
        // starts another model turn (D118's false cancel, moved onto the work-order session). A dm parent
        // has no dedicated work-order row, so its follow-up still lands.
        const parentTerminal = parentWorkOrderIsTerminal(services, task.input.parentConversationId);
        if (parentTerminal) {
          log.info(
            `subagent ${task.input.runId} dropped follow-up: parent work order ${task.input.parentConversationId} is already terminal`,
          );
        }
        if (parent && row?.status !== 'cancelled' && !parentTerminal) {
          const headVars = { run: { id: task.input.runId, title: neutralizeIdentityPrefixes(task.input.title) } };
          const header =
            status === 'completed'
              ? renderPrompt('events/subagent-header-completed', headVars)
              : status === 'timeout'
                ? renderPrompt('events/subagent-header-timeout', headVars)
                : renderPrompt('events/subagent-header-failed', headVars);
          const body = legacySubagentReceiptBody(answer);
          const copy = `${header}\n\n${body}`;
          await parent.submit(
            {
              type: 'input',
              content: renderPrompt('events/work-receipt', {
                receipt: {
                  kind: 'subagent',
                  id: task.input.runId,
                  status,
                  copy,
                  footer: renderPrompt('events/receipt-footer'),
                },
              }),
              whenBusy: 'followUp',
              requestId: subagentReportRequestId(task.input.runId),
              entry: {
                kind: 'app.bot-message',
                data: {
                  from: task.input.botId,
                  to: task.input.botId,
                  text: copy,
                  direction: 'reply',
                  taskId: task.input.runId,
                  notice: 'subagent-done',
                  roundStatus: status === 'completed' ? 'done' : 'unanswered',
                  at: Date.now(),
                },
              },
            },
            ctx,
          );
        }
        await runtime.commit(
          () => ({ status: 'terminal', outcome: { status: 'completed', result: { answer, status } } }),
          ctx,
        );
      },
    },

    abort: async (task, runtime, ctx) => {
      const row = services.db.getSubagent(task.input.runId);
      if (row && row.status !== 'completed' && row.status !== 'failed' && row.status !== 'timeout') {
        const specific = row.status === 'cancelled' && row.progress.trim() !== '';
        services.db.upsertSubagent({
          ...row,
          status: 'cancelled',
          progress: specific ? row.progress : '已取消',
          completedAt: row.completedAt ?? Date.now(),
          updatedAt: Date.now(),
        });
      }
      await runtime.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), ctx);
      log.info(`subagent ${task.input.runId} aborted`);
    },
  });
}

function ensureSubagentRunning(
  services: PluginServices,
  runId: string,
  runtimeTaskId?: string | number,
  subagentConversationId?: string,
): void {
  const row = services.db.getSubagent(runId);
  if (!row) return;
  if (row.status !== "queued" && row.status !== "running") return;
  const needsStatus = row.status !== "running";
  const needsProgress = !row.progress || row.progress === "排队中";
  const needsCid = !row.subagentConversationId && Boolean(subagentConversationId);
  const needsTaskId = !row.runtimeTaskId && Boolean(runtimeTaskId);
  if (needsStatus || needsProgress || needsCid || needsTaskId) {
    services.db.upsertSubagent({
      ...row,
      status: "running",
      progress: needsProgress ? "执行中" : row.progress,
      subagentConversationId: row.subagentConversationId || (subagentConversationId ?? null),
      runtimeTaskId: row.runtimeTaskId || (runtimeTaskId ? String(runtimeTaskId) : null),
      updatedAt: Date.now(),
    });
  }
}

function note(services: PluginServices, runId: string, progress: string): void {
  const row = services.db.getSubagent(runId);
  if (!row) return;
  services.db.upsertSubagent({ ...row, progress, updatedAt: Date.now() });
}

export { readSessionAnswer as readAnswer, sessionBusy } from './session-probe.js';

type Waitable = {
  wait: (ctx: import('@earendil-works/chord').Context) => Promise<SettledSubmissionRecord>;
  abort: (ctx: import('@earendil-works/chord').Context) => Promise<'aborted' | 'already_placed' | 'settled'>;
};

/** 等这一提交结算，墙钟从 `startedAt` 算（下限 1ms）。G3b 的 `app.work` 相位经注入端口调这一份。 */
export async function waitBounded(
  submission: Waitable,
  runtime: { setTimer: (fn: () => void, ms: number) => () => void; now?: () => number },
  ctx: import('@earendil-works/chord').Context,
  startedAt: number,
  timeoutMs: number,
  /** 与写 `startedAt` 同一个时钟（`app.work` 传 `deps.now`）；不传才退到 `runtime.now()` / `Date.now()`。 */
  now?: () => number,
): Promise<{ timedOut: boolean; settled?: SettledSubmissionRecord }> {
  const nowMs = now ? now() : (runtime.now?.() ?? Date.now());
  const remaining = Math.max(1, timeoutMs - (nowMs - startedAt));
  return waitSubmissionBounded(submission, runtime, ctx, remaining);
}

/**
 * 旧版 `app.subagent` 回执的正文（D233 评审 #4）：子任务模型写的回答，伪造的身份前缀（`[来自 …]`、`[任务 #…]` 等）
 * 中和掉，和新版回执（`work-delivery.ts`）一致；空回答给固定文案。
 */
export function legacySubagentReceiptBody(answer: string): string {
  return neutralizeIdentityPrefixes(answer.trim()) || renderPrompt('events/subagent-empty');
}
