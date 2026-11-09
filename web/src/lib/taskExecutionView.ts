import type { ThreadEntry } from '../types';

/**
 * The task-execution dialog is a **worker console**: it shows what the executor bot itself was told, not the work
 * order its delegator received. Everything here exists to keep that boundary — the dialog's Spec card is the first
 * instruction the worker actually got, and the trace starts *after* it instead of repeating it.
 *
 * The old version compared entry text against the board row's `spec` to find that first instruction
 * (`isHandoffEcho`). It never matched: an executor that hands work over rewrites the spec before dispatching, so the
 * two texts differ by construction (`test/worker-spec-view.test.ts` pins the pair from task `#tmw8n5wxtq3x`). The
 * instruction is therefore found **structurally** — first entry, in transcript order, that is an instruction.
 */

/** Where the console's conversation comes from. */
export type ExecutionSource =
  /** The task's own worker conversation (`workerConversationId`, D54) — the executor moved its work to a worker. */
  | 'worker'
  /**
   * The executor's own dm (`conversationId`): where a direct `assign_task` runs before any worker exists (D111 修订).
   * Safe to read because every request is narrowed by `?taskId=`, i.e. `transcriptForTask` gives back this task's
   * interval only — the one that starts at the hand-off the executor received.
   */
  | 'executor-dm'
  /** Neither id is set: the task really has not started, nothing to read, nothing to show. */
  | 'not-started';

export interface ExecutionTarget {
  /** Conversation the console reads, or `null` when the worker has not started. */
  conversationId: string | null;
  source: ExecutionSource;
}

const idOf = (value?: string | null): string => (value ?? '').trim();

/**
 * Which conversation this task's console may read.
 *
 * `workerConversationId` is the worker's own thread, so it wins whenever it exists. Otherwise fall back to
 * `conversationId` — the **executor's** dm, not the delegator's: `assignment.ts` opens a task with
 * `ensureDmThread(boardTask.toBotId)`, and the delegator writes its hand-off into that dm as an `app.bot-message` with
 * `direction: 'request'`. Reading it therefore shows exactly what the executor was told.
 *
 * It cannot leak unrelated history (D111 修订): every read from this dialog carries `?taskId=`, and
 * `platform.transcriptForTask` anchors on that task's hand-off and stops at the next task's request or the next user
 * turn. The interval starts *at* the instruction, so a dm the user and other bots talk in never reaches the screen.
 *
 * Both ids empty means the task really has not started — the console renders the 「等待执行启动」 empty state.
 */
export function resolveExecutionTarget(
  task: { workerConversationId?: string | null; conversationId?: string | null } | null | undefined,
): ExecutionTarget {
  const worker = idOf(task?.workerConversationId);
  if (worker) return { conversationId: worker, source: 'worker' };
  const conversation = idOf(task?.conversationId);
  if (conversation) return { conversationId: conversation, source: 'executor-dm' };
  return { conversationId: null, source: 'not-started' };
}

/** An instruction the executor received: the user typing, or another bot handing work over (`direction: request`). */
export function isInstructionEntry(entry: Pick<ThreadEntry, 'role' | 'direction'>): boolean {
  return entry.role === 'user' || (entry.role === 'bot-message' && entry.direction === 'request');
}

export interface TraceOptions {
  /** `ui.showThinking`: a thinking-only assistant turn is invisible when thinking is off. */
  showThinking?: boolean;
  /** `ui.showTools`: tool steps are part of the trace, but the operator may hide them. */
  showTools?: boolean;
}

/**
 * Whether an entry is a row of the execution trace at all (before the hand-off is taken out).
 *
 * Same rules the dialog used inline before: anything with nothing to render is dropped, and a thinking-only turn
 * counts as empty when thinking is off.
 */
export function isTraceEntry(entry: ThreadEntry, options: TraceOptions = {}): boolean {
  if (entry.role === 'tool') return Boolean(options.showTools);
  const hasText = Boolean(entry.text?.trim());
  const hasAttachments = Boolean(entry.attachments && entry.attachments.length > 0);
  if (entry.role === 'assistant') {
    const hasThinking = Boolean(options.showThinking && entry.thinking?.trim());
    return hasText || hasThinking || hasAttachments || Boolean(entry.error);
  }
  if (entry.role === 'bot-message' || entry.role === 'user') return hasText || hasAttachments;
  // Bot 主动投递的文件（`send_file`）：图 / 文件卡本身就是内容，没有 caption 也要显示。
  if (entry.role === 'bot-file') return hasText || hasAttachments;
  return false;
}

/** How one trace entry renders. `addendum` is every instruction except the hand-off (skip / steering). */
export type TraceKind = 'tool' | 'addendum' | 'message';

export function describeTraceKind(entry: ThreadEntry): TraceKind {
  if (entry.role === 'tool') return 'tool';
  if (isInstructionEntry(entry)) return 'addendum';
  return 'message';
}

export interface ExecutionView {
  /** The first instruction the worker actually received — what the Spec card shows. */
  spec: string;
  /** Id of that entry; the trace skips it by identity. `null` when the transcript holds no instruction. */
  handoffId: string | null;
  /** Hand-off removed, then filtered for the current display settings. */
  trace: ThreadEntry[];
}

/**
 * Split a worker transcript into "what I was told" (Spec card) and "what happened next" (trace).
 *
 * The first instruction is removed by **position**, so it is excluded whether or not its text happens to match the
 * board row's `spec`. Later instructions stay in the trace and render as skip / steering cards — a worker that was
 * corrected mid-run has two different instructions, and only the first is the goal.
 */
export function selectExecutionView(
  entries: ThreadEntry[] | null | undefined,
  options: TraceOptions = {},
): ExecutionView {
  const list = entries ?? [];
  const handoff = list.find((entry) => isInstructionEntry(entry)) ?? null;
  let skipped = false;
  const trace = list.filter((entry) => {
    if (!skipped && entry === handoff) {
      skipped = true;
      return false;
    }
    return isTraceEntry(entry, options);
  });
  return { spec: (handoff?.text ?? '').trim(), handoffId: handoff?.id ?? null, trace };
}

/** What the Spec card shows. `waiting` replaces the old "fill it with the delegator's spec" fallback. */
export type SpecPanelState = 'waiting' | 'loading' | 'spec' | 'missing';

/**
 * Spec card state machine.
 *
 * `not-started` wins over everything: with no conversation at all there is no instruction to show, and the dialog must
 * not borrow the delegator's board-row `spec` to look populated. `loading` keeps the existing spinner line instead of
 * flashing an empty card while `entries` are still in flight.
 */
export function describeSpecPanel(input: {
  source: ExecutionSource;
  loading: boolean;
  spec: string;
}): SpecPanelState {
  if (input.source === 'not-started') return 'waiting';
  if (input.loading) return 'loading';
  return (input.spec ?? '').trim() ? 'spec' : 'missing';
}

export interface OptimisticInstruction {
  id: string;
  text: string;
  ts: number;
}

/**
 * Drop optimistic cards whose real entry has arrived.
 *
 * Text comparison is safe **here**, unlike the hand-off echo this replaces: the string compared is the exact payload
 * the operator posted, not a spec the executor rewrote before dispatching.
 */
export function reconcileOptimistic(
  optimistic: OptimisticInstruction[],
  entries: ThreadEntry[] | null | undefined,
): OptimisticInstruction[] {
  const delivered = new Set(
    (entries ?? []).filter((entry) => isInstructionEntry(entry)).map((entry) => entry.text.trim()),
  );
  return optimistic.filter((item) => !delivered.has(item.text.trim()));
}
