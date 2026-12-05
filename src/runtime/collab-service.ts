import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Context } from '@earendil-works/chord/context';
import type { JsonValue } from '@earendil-works/chord/json';
import { InboxDoc, LiveDoc } from '@earendil-works/pi-durable';
import type { Conversation, Harness, SubmissionId } from '@earendil-works/pi-durable';
import type { BotDb, TaskQuery } from '../db.js';
import { readGlobalSettings } from '../domain/settings.js';
import type { DomainStore } from '../domain/store.js';
import type {
  BoardTask,
  BotConfig,
  WorkDecisionOption,
  WorkDecisionQuestion,
  WorkProgressKind,
} from '../domain/types.js';
import { executionConversationId, WORK_PROGRESS_KINDS } from '../domain/types.js';
import { createLogger, runWithLogContext } from '../log.js';
import { renderPrompt } from '../prompts/render.js';
import { AppThread } from '../domain/docs.js';
import type { ThreadDoc } from '../domain/docs.js';
import { conversationIdOf, conversationKey } from '../domain/conversation-id.js';
import type { StaleRunningReport } from './stale-work.js';
import type { ThreadService, ThreadSummary } from './threads.js';
import { assignRequestId } from './work-ids.js';
import type { WorkService } from './work.js';
import {
  ASSIGNMENT_SEND_MESSAGE_REFUSAL,
  SUBAGENT_SEND_MESSAGE_REFUSAL,
  isAssignmentSession,
  isSubagentSession,
} from './session-kind.js';
import { neutralizeIdentityPrefixes, sanitizeXmlAttr } from '../security/external-content.js';

const log = createLogger('collab');
const ctx: Context = BACKGROUND_CONTEXT;

/**
 * `report_to_user` / 决定卡的契约（C1-d / D148）。放模块级是因为它同时是校验器和测试的入口：
 * 纯函数、不碰数据库、不碰时钟。
 */
export type ReportToUserCode =
  | 'written'
  | 'merged'
  | 'bad_args'
  | 'no_bot'
  | 'no_work'
  | 'no_parent'
  | 'routine_decision'
  | 'bad_session';

export interface ReportToUserQuestionInput {
  id?: string;
  prompt: string;
  options: Array<{ id?: string; label: string; description?: string; recommended?: boolean }>;
  multiSelect?: boolean;
}

export interface ReportToUserInput {
  fromBotId: string;
  conversationId: string;
  text: string;
  kind?: WorkProgressKind;
  options?: Array<{ id?: string; label: string; description?: string; recommended?: boolean }>;
  multiSelect?: boolean;
  questions?: ReportToUserQuestionInput[];
}

export interface ReportToUserResult {
  ok: boolean;
  code: ReportToUserCode;
  message: string;
  /** 写成功时是那个 `app.work-progress` entry 的 id（决定卡的幂等键就是它）。 */
  progressId?: string;
  /** 主对话挂出决定卡时为 true，工具层据此设 `control.terminate` 直接结束本轮，免得模型再补一句。 */
  terminate?: boolean;
}

/** 进展限频窗口（D148）：`progress` / `plan_change` 共用一个桶，刚好 60 秒允许写。 */
export const PROGRESS_WINDOW_MS = 60_000;
/** 同一对 Bot 连续调用 `send_message` 的统计时间窗（10 分钟无新传话则自动清零）。 */
export const BOT_MESSAGE_STREAK_WINDOW_MS = 10 * 60_000;
/** 同一对 Bot 在无真实用户新消息介入时允许连续传话的次数上限（例如 A→B→A→B 最多 4 次，第 5 次熔断拦截）。 */
export const BOT_MESSAGE_MAX_STREAK = 4;
const PROGRESS_TEXT_MAX = 500;
const DECISION_LABEL_MAX = 40;
const DECISION_DESC_MAX = 120;
const DECISION_OPTION_MAX = 4;
const DECISION_OPTION_MIN = 2;
const DECISION_QUESTION_MIN = 1;
const DECISION_QUESTION_MAX = 4;
const DECISION_OPTION_ID = /^[a-z0-9][a-z0-9_-]{0,31}$/;
/** 平台自己加「其他…」，模型不能再写一个（否则会出现两个「其他」）。 */
const DECISION_OTHER_LABELS = new Set(['其他', '其他…', '其他...']);
const NO_BOT_MESSAGE = '无法确定当前 Bot。这次没有写出。';
const NO_PARENT_MESSAGE = '上一级会话已经不在了，进展没有写出。';
const NO_WORK_MESSAGE = '当前会话没有对应的工作，进展没有写出。';
const BAD_SESSION_MESSAGE = '这个会话不能向用户报进展。这次没有写出。';
const ROUTINE_DECISION_MESSAGE = '定时任务里不能向用户要决定。把需要拍板的事写进 routine_complete 的 summary（notify: true），交给主对话。这次没有写出。';

/** 字数按 Unicode 码点算（`Array.from`），不按 UTF-16：一个 emoji 不是两个字的配额。 */
export function codePoints(text: string): number {
  return Array.from(text).length;
}

function truncated(text: string, max: number): string {
  const points = Array.from(text);
  return points.length > max ? points.slice(0, max).join('') : text;
}

type CheckedReport =
  | {
      ok: true;
      kind: WorkProgressKind;
      text: string;
      /** 正文被截断过时为 true：写出的 entry 要带同一个标记，卡片据此挂「已截断」。 */
      truncated?: boolean;
      options?: WorkDecisionOption[];
      multiSelect?: boolean;
      questions?: WorkDecisionQuestion[];
      note?: string;
    }
  | { ok: false; message: string };

type CheckedOptions =
  | { ok: true; options: WorkDecisionOption[]; multiRecommended: boolean }
  | { ok: false; message: string };

function checkDecisionOptions(
  raw: ReadonlyArray<{ id?: string; label: string; description?: string; recommended?: boolean }>,
  questionIndex?: number,
): CheckedOptions {
  const scope = questionIndex === undefined ? '' : `第 ${questionIndex + 1} 个问题的`;
  if (raw.length < DECISION_OPTION_MIN || raw.length > DECISION_OPTION_MAX) {
    const target = questionIndex === undefined ? '决定卡' : `第 ${questionIndex + 1} 个问题`;
    return {
      ok: false,
      message: `${target}需要 ${DECISION_OPTION_MIN} 到 ${DECISION_OPTION_MAX} 个选项。这次没有写出。`,
    };
  }
  const options: WorkDecisionOption[] = [];
  const seen = new Set<string>();
  let recommendedSeen = false;
  for (const [index, option] of raw.entries()) {
    const label = typeof option?.label === 'string' ? option.label.trim() : '';
    const desc = typeof option?.description === 'string' ? option.description.trim() : '';
    const id = typeof option?.id === 'string' ? option.id.trim() : '';
    const bad =
      !option ||
      typeof option !== 'object' ||
      !label ||
      codePoints(label) > DECISION_LABEL_MAX ||
      (option.description !== undefined && (typeof option.description !== 'string' || codePoints(desc) > DECISION_DESC_MAX)) ||
      (option.recommended !== undefined && typeof option.recommended !== 'boolean') ||
      (id !== '' && !DECISION_OPTION_ID.test(id)) ||
      (id !== '' && seen.has(id));
    if (bad) return { ok: false, message: `${scope}第 ${index + 1} 个选项不合法。这次没有写出。` };
    if (DECISION_OTHER_LABELS.has(label)) {
      return { ok: false, message: '不要自己加「其他…」，平台会加。这次没有写出。' };
    }
    const optionId = id || `o${index + 1}`;
    if (seen.has(optionId)) return { ok: false, message: `${scope}第 ${index + 1} 个选项不合法。这次没有写出。` };
    seen.add(optionId);
    // 多个推荐只留第一个：不失败，其余当普通选项写下去。
    const recommended = option.recommended === true && !recommendedSeen;
    if (recommended) recommendedSeen = true;
    options.push({
      id: optionId,
      label: truncated(label, DECISION_LABEL_MAX),
      ...(desc ? { description: truncated(desc, DECISION_DESC_MAX) } : {}),
      ...(recommended ? { recommended: true as const } : {}),
    });
  }
  return {
    ok: true,
    options,
    multiRecommended: recommendedSeen && raw.filter((option) => option.recommended === true).length > 1,
  };
}

/**
 * Validate one `report_to_user` call. Order matters: empty text → bad kind → options on a non-decision → the
 * options/questions themselves. Every failure is a 「句干」+「这次没有写出。」, so the model always knows nothing was written.
 */
function checkReport(input: ReportToUserInput): CheckedReport {
  let text = (input.text ?? '').trim();
  if (!text) return { ok: false, message: 'text 不能为空。这次没有写出。' };
  const kind = (input.kind ?? 'progress') as WorkProgressKind;
  if (!WORK_PROGRESS_KINDS.includes(kind)) {
    return { ok: false, message: 'kind 只能是 progress、result、decision、blocked、plan_change。这次没有写出。' };
  }
  // `progress` / `plan_change` 是随手报的流水账：超了就截断写出去，绝不因为「长了一点」让一条进展消失。
  // `result` / `blocked` / 决定卡是里程碑，用户要读的就是那句话，截一半比不写更糟：仍旧拒绝，让模型自己精简。
  const origLen = codePoints(text);
  let truncatedFlag = false;
  if (origLen > PROGRESS_TEXT_MAX) {
    if (kind === 'progress' || kind === 'plan_change') {
      text = `${truncated(text, PROGRESS_TEXT_MAX - 1)}…`;
      truncatedFlag = true;
    } else {
      return {
        ok: false,
        message: `text 超出 ${PROGRESS_TEXT_MAX} 字上限（当前 ${origLen} 字），请精简至 ${PROGRESS_TEXT_MAX} 字以内（长背景先发在普通回复里）后重试。这次没有写出。`,
      };
    }
  }
  const raw = input.options ?? [];
  const hasQuestionsProp = input.questions !== undefined;
  if (kind !== 'decision') {
    if (raw.length > 0) return { ok: false, message: '只有 kind 为 decision 时才能带 options。这次没有写出。' };
    if (input.multiSelect !== undefined) return { ok: false, message: '只有 kind 为 decision 时才能带 multiSelect。这次没有写出。' };
    if (hasQuestionsProp) return { ok: false, message: '只有 kind 为 decision 时才能带 questions。这次没有写出。' };
    return {
      ok: true,
      kind,
      text,
      // 回执里说清「砍过」，模型才不会以为用户看到的是全文；写出的 entry 带 `truncated` 给卡片用。
      ...(truncatedFlag
        ? {
            truncated: true,
            note: `已写出进展（原长 ${origLen} 字，已自动截断至 ${PROGRESS_TEXT_MAX} 字上限，并在卡片上标了「已截断」；长背景请直接写在普通回复里）。`,
          }
        : {}),
    };
  }
  if (hasQuestionsProp) {
    if (!Array.isArray(input.questions)) {
      return { ok: false, message: 'questions 必须是数组。这次没有写出。' };
    }
    if (raw.length > 0 && input.questions.length > 0) {
      return { ok: false, message: 'options 与 questions 不能同时传。这次没有写出。' };
    }
    if (input.questions.length > 0) {
      if (input.multiSelect !== undefined) {
        return { ok: false, message: '传入 questions 时不能在顶层传 multiSelect，请写在对应问题上。这次没有写出。' };
      }
      if (input.questions.length > DECISION_QUESTION_MAX) {
        return {
          ok: false,
          message: `决定卡的 questions 需要 ${DECISION_QUESTION_MIN} 到 ${DECISION_QUESTION_MAX} 个问题。这次没有写出。`,
        };
      }
      const questions: WorkDecisionQuestion[] = [];
      const seenQuestions = new Set<string>();
      let multiRecommended = false;
      for (const [qIndex, rawQuestion] of input.questions.entries()) {
        if (!rawQuestion || typeof rawQuestion !== 'object') {
          return { ok: false, message: `第 ${qIndex + 1} 个问题不合法。这次没有写出。` };
        }
        const prompt = typeof rawQuestion.prompt === 'string' ? rawQuestion.prompt.trim() : '';
        if (!prompt || codePoints(prompt) > PROGRESS_TEXT_MAX) {
          return {
            ok: false,
            message: `第 ${qIndex + 1} 个问题的 prompt 不能为空且最长 ${PROGRESS_TEXT_MAX} 字。这次没有写出。`,
          };
        }
        const id = typeof rawQuestion.id === 'string' ? rawQuestion.id.trim() : '';
        if (id !== '' && !DECISION_OPTION_ID.test(id)) {
          return { ok: false, message: `第 ${qIndex + 1} 个问题的 id 不合法。这次没有写出。` };
        }
        const questionId = id || `q${qIndex + 1}`;
        if (seenQuestions.has(questionId)) {
          return { ok: false, message: `第 ${qIndex + 1} 个问题的 id 重复。这次没有写出。` };
        }
        seenQuestions.add(questionId);
        if (rawQuestion.multiSelect !== undefined && typeof rawQuestion.multiSelect !== 'boolean') {
          return { ok: false, message: `第 ${qIndex + 1} 个问题的 multiSelect 必须是布尔值。这次没有写出。` };
        }
        const checkedOptions = checkDecisionOptions(Array.isArray(rawQuestion.options) ? rawQuestion.options : [], qIndex);
        if (!checkedOptions.ok) return checkedOptions;
        if (checkedOptions.multiRecommended) multiRecommended = true;
        questions.push({
          id: questionId,
          prompt: truncated(prompt, PROGRESS_TEXT_MAX),
          options: checkedOptions.options,
          allowCustom: true,
          ...(rawQuestion.multiSelect === true ? { multiSelect: true } : {}),
        });
      }
      return {
        ok: true,
        kind,
        text,
        questions,
        note: multiRecommended ? '多个推荐只保留了第一项。' : undefined,
      };
    }
    if (raw.length === 0) {
      return {
        ok: false,
        message: `决定卡的 questions 需要 ${DECISION_QUESTION_MIN} 到 ${DECISION_QUESTION_MAX} 个问题。这次没有写出。`,
      };
    }
  }
  if (input.multiSelect !== undefined && typeof input.multiSelect !== 'boolean') {
    return { ok: false, message: 'multiSelect 必须是布尔值。这次没有写出。' };
  }
  const checkedOptions = checkDecisionOptions(raw);
  if (!checkedOptions.ok) return checkedOptions;
  return {
    ok: true,
    kind,
    text,
    options: checkedOptions.options,
    ...(input.multiSelect === true ? { multiSelect: true } : {}),
    note: checkedOptions.multiRecommended ? '多个推荐只保留了第一项。' : undefined,
  };
}

/**
 * `collab-service.ts` 的依赖（C1-i 第三刀）。
 *
 * 只有 `Platform` 会建它：`harness` / `threads` 由 `start()` 装上，所以走取值函数（与 `WorkService` /
 * `UploadsService` / `ConversationService` 同一种写法）。剩下的函数字段分两类：
 *
 * - `whoIs` / `listThreads`：**会话侧**的能力。规格 §5 禁止本服务 import `ConversationService`，所以以函数
 *   字段注入，不回指类。建会话（`ensureDmThread`）走 `threads`——那是三个服务共用的索引 / 文档服务，不是会话
 *   服务本身。
 * - `releaseApprovals`：审批留在 `Platform`（规格 §5），删 Bot 收口时要把它的会话里等审批的提示拒掉。
 */
export interface CollabServiceDeps {
  db: BotDb;
  store: DomainStore;
  /** 派单 / 插话 / 续跑 / 取消 / 分身 / 对账的实现在 `WorkService`；本服务是协作侧的门面。 */
  work: WorkService;
  harness: () => Harness;
  get threads(): ThreadService;
  whoIs: (conversationId: string) => Promise<{ bot: BotConfig; thread: ThreadDoc | undefined }>;
  listThreads: (botId?: string) => Promise<ThreadSummary[]>;
  releaseApprovals: (conversationId: string) => void;
  isInterruptingQueue?: (conversationId: string) => boolean;
  hasActiveAcpRun?: (conversationId: string) => boolean;
  deliverAcpBotMessage?: (input: {
    conversation: Conversation;
    conversationId: string;
    bot: BotConfig;
    modelPrompt: string;
    displayText: string;
    mode: 'steer' | 'followUp';
    fromBotId: string;
    deferredEntry?: { kind: string; data: JsonValue; requestId?: string };
  }) => Promise<void> | void;
}

/**
 * 协作侧的一切：派单 / 插话 / 续跑 / 取消 / 分身、`send_bot_message`、`report_to_user`（含决定卡的校验器），
 * 以及看板与 harness 的对账（C1-i 第三刀，纯搬移）。
 *
 * `previewStopAll` / `stopAllWork` **不在这里**：它们编排会话中止和协作取消，搬进任一侧都会成环（规格 §5），
 * 所以留在 `Platform`；它们调的是 `this.work` / `this.conversations`，与本服务没有直接调用关系。
 */
export class CollabService {
  constructor(private readonly deps: CollabServiceDeps) {}

  /** 分身的入口之一（`spawn_subagent`）：实现在 `WorkService`，与 `cancelSubagent` 放一起。 */
  spawnSubagent(input: Parameters<WorkService['spawnSubagent']>[0]): ReturnType<WorkService['spawnSubagent']> {
    return this.deps.work.spawnSubagent(input);
  }

  // ------------------------------------------------------------------ tasks
  markTaskDriver(conversationId: string, taskId: string): void {
    this.deps.work.markTaskDriver(conversationId, taskId);
  }

  clearTaskDriver(conversationId: string, taskId: string): void {
    this.deps.work.clearTaskDriver(conversationId, taskId);
  }

  dispatchDepth(fromConversationId: string): number {
    return this.deps.work.dispatchDepth(fromConversationId);
  }

  async assignTask(input: {
    fromConversationId: string;
    toBotId: string;
    title: string;
    spec: string;
    priority?: BoardTask['priority'];
    fromTool?: boolean;
  }): Promise<{ ok: boolean; message: string; task?: BoardTask }> {
    return this.deps.work.assignTask(input);
  }

  async messageTask(input: {
    taskId: string;
    text: string;
    mode: 'steer' | 'followUp' | 'interrupt';
    fromBotId: string;
    fromConversationId?: string;
    source?: 'bot' | 'user';
  }): Promise<{ ok: boolean; message: string }> {
    return this.deps.work.messageTask(input);
  }

  /** Resume a work order stopped at its tool-round cap, in the same session (D146). */
  async continueTask(input: { taskId: string; fromBotId?: string }): Promise<{
    ok: boolean;
    message: string;
    already?: boolean;
    round?: number;
  }> {
    return this.deps.work.continueTask(input);
  }

  /** A model run, or a steer/followUp still queued. Display-only writes do not keep a work order in `drain`. */
  async conversationBusy(conversationId: string): Promise<boolean> {
    if (this.deps.isInterruptingQueue?.(conversationId)) return true;
    if (this.deps.hasActiveAcpRun?.(conversationId)) return true;
    const id = conversationIdOf(conversationId);
    const [live, inbox] = await Promise.all([
      this.deps.harness().snapshot(LiveDoc, id, ctx),
      this.deps.harness().snapshot(InboxDoc, id, ctx),
    ]);
    if (live?.run) return true;
    return (inbox?.items ?? []).some((item) => item.mode !== 'write');
  }

  /**
   * Close the board rows whose hand-off an interrupt just withdrew.
   *
   * `conversation.abort()` withdraws queued inputs — including this app's task hand-offs (`assign:<id>`) — and
   * settles them `unanswered` with reason `aborted`. The assignment task that would have collected the result is
   * bound to that submission and is settled by the same abort, so the work is gone. Replaying the input is not
   * an option: the base dedupes by `requestId` (a second submit returns the dead submission) and a fresh
   * `requestId` would run the work with nobody collecting it. So the row is closed explicitly — the delegator
   * re-dispatches on purpose — and never left saying `running` (D42).
   *
   * A hand-off is identified by its **request id** (`assign:<boardTaskId>`), never by the entry kind: the same
   * `app.bot-message` kind is also how a task's reply, a `message_task` instruction and a `send_message` arrive,
   * and those are messages that must be replayed, not work to close (D42).
   *
   * `queued`/`running` rows only: a `cancelled` row is `cancel_task`'s business, and a placed hand-off is
   * executing (its reason is not `aborted`), so it is left alone.
   */
  async queuedHandoffs(conversationId: string): Promise<Array<{ row: BoardTask; submissionId: number }>> {
    const cid = conversationIdOf(conversationId);
    const queued: Array<{ row: BoardTask; submissionId: number }> = [];
    // The hand-off lives in the conversation the task actually runs in (D53): a P1 task's is in its worker, so
    // stopping the *dm* must not withdraw it — `cancel_task` owns that (product decision, D53). The predicate is
    // in SQL (D136) because this runs on every stop, and `executionConversationId` is an indexed expression.
    for (const row of this.deps.db.listTasks({
      status: ['queued', 'running'],
      executionConversationId: conversationId,
      limit: 500,
    })) {
      const submission = await this.deps.harness().commit(
        async (tx) => tx.submissionByRequest(cid, assignRequestId(row.id)),
        ctx,
      );
      // Only a delivery that never entered the transcript can be dropped: `placed` means the target dm took the
      // hand-off and started answering it, so aborting the run leaves work that really ran (and its normal
      // "unfinished" report applies). Recorded **before** the abort, because afterwards both look `unanswered`.
      if (!submission || submission.type !== 'input' || submission.status !== 'queued') continue;
      queued.push({ row, submissionId: Number(submission.id) });
    }
    return queued;
  }

  async markInterruptedHandoffs(pending: Array<{ row: BoardTask; submissionId: number }>): Promise<BoardTask[]> {
    const marked: BoardTask[] = [];
    for (const { row, submissionId } of pending) {
      const handle = await this.deps.harness().submission(submissionId as SubmissionId, ctx);
      const submission = await handle?.status(ctx);
      if (!submission || submission.type !== 'input') continue;
      if (submission.status !== 'unanswered' || submission.reason !== 'aborted') continue;
      // The row write (status, both interrupt lines, and the `task` event) is Work's: `markInterrupted` is the
      // single exit for board writes now, this path included (D48 step 2 closing item).
      const next = this.deps.work.markInterrupted(row.id);
      if (!next) continue;
      marked.push(next);
    }
    if (marked.length > 0) log.warn(`interrupt withdrew ${marked.length} hand-off(s): ${marked.map((row) => row.id).join(', ')}`);
    return marked;
  }

  /** Re-freeze `app.memory` for a conversation: a write to the memory files must reach the next prompt. */
  async refreshBeforeDispatch(conversationId: string): Promise<void> {
    try {
      await this.deps.threads.refreshMemory(conversationId);
    } catch (error) {
      // A stale snapshot costs freshness, not correctness: never block a dispatch on it.
      log.warn(`refreshing memory for ${conversationId} before dispatch failed`, error);
    }
  }

  async cancelTask(input: { taskId: string; reason: string; fromBotId: string }): Promise<{ ok: boolean; message: string }> {
    return this.deps.work.cancelTask(input);
  }

  cancelSubagent(input: { runId: string; reason?: string; fromBotId?: string }): Promise<{ ok: boolean; message: string }> {
    return this.deps.work.cancelSubagent(input);
  }

  async messageSubagent(input: {
    runId: string;
    text: string;
    mode?: 'steer' | 'followUp';
  }): Promise<{ ok: boolean; message: string; runId?: string }> {
    return this.deps.work.messageSubagent(input);
  }

  /**
   * Settle the unfinished tasks of a bot that is about to be deleted (D119). Called by `DELETE /api/bots/:id`
   * **before** the bot is removed: the notice names it, and the rows must stop holding the concurrency quota the
   * moment the executor no longer exists.
   */
  async settleTasksOfDeletedBot(input: { botId: string; botName: string }): Promise<{ settled: number }> {
    const settled = await this.deps.work.settleTasksOfDeletedBot(input);
    // Its conversations may have a tool waiting on an approval prompt. The executor is gone, so nobody will ever
    // answer it: decline instead of leaving the prompt until some timeout.
    for (const thread of await this.deps.listThreads(input.botId).catch(() => [])) {
      this.deps.releaseApprovals(thread.conversationId);
    }
    return settled;
  }

  updateTaskProgress(taskId: string, progress: string): void {
    this.deps.work.updateTaskProgress(taskId, progress);
  }

  /** 同一对 Bot（无序键 `minId\0maxId`）连续调用 `send_message` 的计数与最近时间戳。 */
  private readonly botMessageStreaks = new Map<string, { count: number; lastAt: number }>();

  private static botPairKey(a: string, b: string): string {
    return a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`;
  }

  /** 真实用户在某个 Bot 的主对话发言或重置会话后，清空该 Bot 相关的连续传话计数。 */
  resetBotMessageStreak(botId: string): void {
    if (!botId) return;
    for (const key of this.botMessageStreaks.keys()) {
      const [left, right] = key.split('\u0000');
      if (left === botId || right === botId) {
        this.botMessageStreaks.delete(key);
      }
    }
  }

  async sendBotMessage(
    input: {
      fromBotId: string;
      toBotId: string;
      text: string;
      mode: 'steer' | 'followUp';
      /** The calling session, when the call comes from a tool. Absent for tests / non-session entry points. */
      fromConversationId?: string;
    },
    options: { now?: number } = {},
  ): Promise<{ ok: boolean; message: string }> {
    // D260: refuse from a work-order or subagent session before any write or streak bump.
    if (input.fromConversationId) {
      const { thread } = await this.deps.whoIs(input.fromConversationId);
      if (isAssignmentSession(thread)) {
        return { ok: false, message: ASSIGNMENT_SEND_MESSAGE_REFUSAL };
      }
      if (isSubagentSession(thread)) {
        return { ok: false, message: SUBAGENT_SEND_MESSAGE_REFUSAL };
      }
    }
    const now = options.now ?? Date.now();
    const target = this.deps.store.getBot(input.toBotId);
    if (!target) return { ok: false, message: `未知 Bot「${input.toBotId}」` };
    if (!input.text.trim()) return { ok: false, message: '内容不能为空' };
    if (input.fromBotId === target.id) return { ok: false, message: '不能给自己发消息。' };

    const rawLimit = Number(readGlobalSettings()['runtime.maxBotMessageStreak']);
    const maxStreak = Number.isFinite(rawLimit) && rawLimit >= 1 ? Math.floor(rawLimit) : BOT_MESSAGE_MAX_STREAK;
    const pairKey = CollabService.botPairKey(input.fromBotId, target.id);
    const prev = this.botMessageStreaks.get(pairKey);
    const activeCount = prev && now - prev.lastAt < BOT_MESSAGE_STREAK_WINDOW_MS ? prev.count : 0;
    if (activeCount >= maxStreak) {
      return {
        ok: false,
        message: `你与 ${target.id} 之间已连续传话 ${maxStreak} 次，为防止无限互发循环已暂停传话。请直接结束本轮，在当前主对话向用户说明情况。`,
      };
    }
    this.botMessageStreaks.set(pairKey, { count: activeCount + 1, lastAt: now });

    const conversation = await this.deps.threads.ensureDmThread(target.id);
    await this.refreshBeforeDispatch(String(conversation.id));
    // 标记里放显示名给模型转述，括号里的 id 是 send_message 回话要填的 `to`（与「其他 Bot」清单同一个写法）。
    const sender = this.deps.store.getBot(input.fromBotId);
    const content = renderPrompt('events/bot-message', {
      // D233 / P2：同伴传话包入 <event kind="bot_message">，并把正文里伪造的来源标记和 XML 边界降级。
      message: {
        fromName: sanitizeXmlAttr(sender?.name || input.fromBotId),
        fromBotId: input.fromBotId,
        text: neutralizeIdentityPrefixes(input.text),
      },
    });
    if (target.acpAgentId?.trim()) {
      const entryData = {
        from: input.fromBotId,
        to: target.id,
        text: input.text,
        direction: 'request',
        at: now,
      };
      if (this.deps.deliverAcpBotMessage) {
        await this.deps.deliverAcpBotMessage({
          conversation,
          conversationId: String(conversation.id),
          bot: target,
          modelPrompt: content,
          displayText: input.text,
          mode: input.mode,
          fromBotId: input.fromBotId,
          deferredEntry: { kind: 'app.bot-message', data: entryData },
        });
      } else {
        await conversation.submit(
          { type: 'write', entry: { kind: 'app.bot-message', data: entryData } },
          ctx,
        );
      }
    } else {
      await conversation.submit(
        {
          type: 'input',
          content,
          whenBusy: input.mode,
          entry: {
            kind: 'app.bot-message',
            data: {
              from: input.fromBotId,
              to: target.id,
              text: input.text,
              direction: 'request',
              at: now,
            },
          },
        },
        ctx,
      );
    }
    // The sender's own dm gets a display-only copy. A write never becomes an input, so the two windows
    // cannot ping-pong (D131).
    try {
      const sender = await this.deps.threads.ensureDmThread(input.fromBotId);
      await sender.submit(
        {
          type: 'write',
          entry: {
            kind: 'app.bot-message',
            data: {
              from: input.fromBotId,
              to: target.id,
              text: input.text,
              direction: 'request',
              at: now,
            },
          },
        },
        ctx,
      );
    } catch (error) {
      log.warn(`writing the sender copy of a message from ${input.fromBotId} to ${target.id} failed`, error);
    }
    return {
      ok: true,
      message: `已发送给 ${target.id}。对方会在它自己的主对话里处理并向用户说明，传话到此结束，请不要重复发送或改派任务。`,
    };
  }

  /**
   * `report_to_user` (C1-d / D148): one display-only `app.work-progress` entry, written where the user can see it.
   *
   * Where it lands is the whole point of the change. A call from a worker session (a work order, a private
   * subagent, a scheduled run) used to write a copy into the bot's dm and another into the worker session — and
   * the dm copy carried no work id, so no work card could ever show it (W-h0 measured this). Now: the delegator's
   * conversation for a work order, the parent conversation for a subagent, its own session for a cron run, and the
   * dm only when the bot is actually talking there.
   *
   * Rate limit (§5): only `progress` and `plan_change`, 60 seconds per `<target conversation>:<work key>` bucket.
   * `result`, `blocked` and `decision` always write: they are milestones, and dropping one loses information.
   */
  async reportToUser(input: ReportToUserInput, options: { now?: number } = {}): Promise<ReportToUserResult> {
    // R-15（D205）：报进度 / 结果写出的日志带 `botId` 与来源会话；工单 / 分身那一层还会在下面把 `taskId`
    // 套上去（内层合并，不覆盖）。
    return await runWithLogContext({ botId: input.fromBotId, conversationId: String(input.conversationId) }, () =>
      this.reportToUserInScope(input, options),
    );
  }

  private async reportToUserInScope(input: ReportToUserInput, options: { now?: number } = {}): Promise<ReportToUserResult> {
    const now = options.now ?? Date.now();
    const checked = checkReport(input);
    if ('message' in checked) return { ok: false, code: 'bad_args', message: checked.message };

    const bot = this.deps.store.getBot(input.fromBotId);
    if (!bot) return { ok: false, code: 'no_bot', message: NO_BOT_MESSAGE };
    const source = String(input.conversationId);
    const sourceThread = await this.deps.harness().snapshot(AppThread, conversationIdOf(source), ctx);
    let owner = sourceThread?.botId ?? '';
    if (!owner) {
      try {
        owner = (await this.deps.whoIs(source)).bot.id;
      } catch {
        owner = '';
      }
    }
    if (owner !== bot.id) return { ok: false, code: 'no_bot', message: NO_BOT_MESSAGE };

    // Where this call lands. Order: main session → subagent → work order → scheduled run → bad session.
    const dmId = conversationKey((await this.deps.threads.ensureDmThread(bot.id)).id);
    let target = '';
    let workId: string | undefined;
    let where: 'dm' | 'parent' | 'routine' = 'dm';
    if (source === dmId) {
      target = dmId;
      where = 'dm';
      if (checked.kind === 'decision') workId = `dm:${dmId}`;
    } else {
      const run = this.deps.db.subagentByConversation(source);
      const task = run ? undefined : this.deps.db.taskByConversation(source);
      const scheduled = run || task ? undefined : this.deps.db.scheduledRunByWorkerConversation(source);
      if (run && run.subagentConversationId === source) {
        if (!run.parentConversationId) return { ok: false, code: 'no_parent', message: NO_PARENT_MESSAGE };
        target = run.parentConversationId;
        workId = run.id;
        where = 'parent';
      } else if (task && executionConversationId(task) === source) {
        if (!task.fromConversationId) return { ok: false, code: 'no_parent', message: NO_PARENT_MESSAGE };
        target = task.fromConversationId;
        workId = task.id;
        where = 'parent';
      } else if (scheduled && scheduled.workerConversationId === source) {
        target = source;
        workId = scheduled.id;
        where = 'routine';
      } else {
        // A thread that says it is a work session but has no row left is `no_work`; everything else is `bad_session`.
        return sourceThread?.kind === 'task'
          ? { ok: false, code: 'no_work', message: NO_WORK_MESSAGE }
          : { ok: false, code: 'bad_session', message: BAD_SESSION_MESSAGE };
      }
    }
    if (where === 'routine' && checked.kind === 'decision') {
      return { ok: false, code: 'routine_decision', message: ROUTINE_DECISION_MESSAGE };
    }

    const workKey = workId ?? `dm:${dmId}`;
    const bucket = `${target}:${workKey}`;
    const limited = checked.kind === 'progress' || checked.kind === 'plan_change';
    if (limited) {
      const lastAt = this.deps.db.lastProgressAt(bucket);
      if (lastAt !== undefined && now - lastAt < PROGRESS_WINDOW_MS) {
        const seconds = Math.max(1, Math.ceil((PROGRESS_WINDOW_MS - (now - lastAt)) / 1000));
        return {
          ok: true,
          code: 'merged',
          message: `这 60 秒内已有一条进展，这条没有另外写出。约 ${seconds} 秒后可以再写。结果、阻塞和需要决定不受这个限制。`,
        };
      }
    }

    const conversation = await this.deps.harness().conversation(conversationIdOf(target), ctx);
    if (!conversation) return { ok: false, code: 'no_parent', message: NO_PARENT_MESSAGE };
    const data = {
      ...(workId ? { workId } : {}),
      kind: checked.kind,
      text: checked.text,
      ...(checked.truncated ? { truncated: true } : {}),
      at: now,
      sourceConversationId: source,
      ...(checked.options ? { options: checked.options } : {}),
      ...(checked.questions ? { questions: checked.questions } : {}),
      ...(checked.kind === 'decision' ? { allowCustom: true } : {}),
      ...(checked.multiSelect ? { multiSelect: true } : {}),
    };
    const submission = await conversation.submit(
      { type: 'write', entry: { kind: 'app.work-progress', data: data as unknown as JsonValue } },
      ctx,
    );
    const settled = await submission.wait(ctx);
    const withEntry = settled as { entry?: unknown };
    const progressId =
      withEntry.entry === undefined || withEntry.entry === null ? String(submission.id) : String(withEntry.entry);

    if (checked.kind === 'decision' && workId) {
      try {
        this.deps.db.insertWorkDecision({
          progressId,
          workId,
          parentConversationId: target,
          askerConversationId: source,
          createdAt: now,
        });
        this.deps.db.supersedeWorkDecisions(workId, progressId);
      } catch (error) {
        // The entry stays (it cannot be rolled back); the card is simply not answerable. Say so instead of
        // returning a success the user would misread.
        log.warn(`work decision ${progressId} was written but not recorded`, error);
        return { ok: false, code: 'written', message: '决定卡没有挂上。这次没有写出。', progressId };
      }
    }
    if (limited) {
      try {
        this.deps.db.markProgressAt(bucket, now);
      } catch (error) {
        // One more progress in the window is the cost of a failed write here; never fail the report for it.
        log.warn(`progress rate bucket ${bucket} was not updated`, error);
      }
    }

    const qCount = checked.questions?.length ?? 0;
    const count = checked.options?.length ?? 0;
    const detail = qCount > 0 ? `${qCount} 个问题` : `${count} 个选项`;
    const suffix = checked.note ?? '';
    const message =
      checked.kind === 'decision'
        ? where === 'dm'
          ? `已在这条聊天挂出决定卡（${detail}）。卡片已直接向用户展示，不要再重复说明或补发消息，请直接结束本轮等待用户选择。${suffix}`
          : `已在上一级会话挂出决定卡（${detail}）。用户回答会送到这个会话，不要在正文里再问一遍。${suffix}`
        : where === 'dm'
          ? `已写到这条聊天。${suffix}`
          : where === 'parent'
            ? `已写到上一级会话的工作卡，没有直接出现在用户的聊天里。${suffix}`
            : `已留在这次执行的会话里，不会出现在主对话。要给用户看的结论写进 routine_complete 的 summary（notify: true）。${suffix}`;
    return {
      ok: true,
      code: 'written',
      message,
      progressId,
      ...(checked.kind === 'decision' && where === 'dm' ? { terminate: true } : {}),
    };
  }

  /**
   * Startup reconciliation between the board and the harness.
   *
   * A phase that throws (target bot deleted, its `home` unreadable) leaves the board row `running` forever, and
   * `runtime.concurrency` counts those rows — so stale rows silently lock a bot out of new work. Here every
   * non-terminal row is checked against the harness' live tasks; rows with no live task are marked failed.
   *
   * Deliberately conservative:
   * - rows without `runtimeTaskId` are **skipped**: `assignTask` writes the board first and the runtime id right
   *   after the create commit, so an empty id cannot be judged from here (a crash inside that window looks the
   *   same as a row about to be dispatched);
   * - terminal rows are never touched, so this is idempotent and safe to run on every start;
   * - any failure (inspect or write) only logs: a reconciliation bug must not keep the platform from starting.
   */
  async reconcileBoardTasks(): Promise<{ failed: number; skipped: number }> {
    return this.deps.work.reconcileBoardTasks();
  }

  /** Startup pass for `subagent_runs` left `running` after the harness task is gone (D131). */
  async reconcileSubagentRuns(): Promise<{ failed: number; skipped: number }> {
    return this.deps.work.reconcileSubagentRuns();
  }

  /**
   * 「看板说在跑、但已经没人能推进」的行（G-31）。`/health` 读快照、`GET /api/system/stale-work` 取实时结果，
   * 两处共用这一份判定（实现在 `WorkService.staleRunningWork()`，阈值见 `src/runtime/stale-work.ts`）。
   */
  async staleRunningWork(options: { now?: number; minAgeMs?: number; limit?: number } = {}): Promise<StaleRunningReport> {
    return this.deps.work.staleRunningWork(options);
  }

  async tasks(filter?: TaskQuery): Promise<BoardTask[]> {
    return this.deps.work.tasks(filter);
  }
}
