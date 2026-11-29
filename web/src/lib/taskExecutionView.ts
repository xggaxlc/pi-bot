import type { ThreadEntry } from '../types';
import { alignSendFileEntries } from './processGroup';
import { entryHasThinking } from './entryThinking';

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
  /** The work-order session (`taskConversationId`, D131), or a private subagent's own session. */
  | 'task-session'
  /**
   * The executor's own dm (`conversationId`). A historical row, or a session that has not been created yet and
   * still only has the dm pointer. Every read carries `?taskId=`.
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
 * `taskConversationId` is the work-order session, so it wins whenever it exists. Otherwise fall back to
 * `conversationId` — the executor's dm. Both empty means the task really has not started.
 */
export function resolveExecutionTarget(
  task: { taskConversationId?: string | null; conversationId?: string | null } | null | undefined,
): ExecutionTarget {
  const session = idOf(task?.taskConversationId);
  if (session) return { conversationId: session, source: 'task-session' };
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
 * What a trace entry's bubble actually draws.
 *
 * This used to be **two independent conditions**: `hasText` decided the body, a separate `hasThinking` decided
 * whether the bubble exists at all. An assistant turn with a thinking block but no text therefore rendered a
 * bordered bubble with an avatar, a timestamp and nothing inside it (one real worker transcript had 18 of them in
 * 62 entries — see `test/web-render-handoff-bubble.test.ts`). One judgement now feeds both: whenever there is something to draw,
 * it is handed to `MessageRenderer`, whose own thinking card is the render outlet for a thinking-only turn.
 */
export interface MessageBodyPlan {
  /** Hand `content` / `thinking` to `MessageRenderer`: there is a body (text, thinking, or both). */
  renderer: boolean;
  /** Body text for `MessageRenderer`. Empty string for a thinking-only turn. */
  content: string;
  /** Structured thinking for `MessageRenderer`; `undefined` when the operator turned thinking display off. */
  thinking?: string;
  /** Length marker when the thinking body was omitted from the list payload (D264). */
  thinkingChars?: number;
  /** An error line to draw instead, when the turn produced no body at all. */
  error: string | null;
}

/**
 * What a trace entry's bubble draws.
 *
 * {@link isTraceEntry} and this function must stay in agreement: an entry admitted to the trace with nothing to
 * draw *is* the empty bubble. `error` is the last resort — the main chat renders it
 * (`ChatEntryRow`: `entry.error || entry.text || …`), so the console must not swallow it either.
 */
export function describeMessageBody(entry: ThreadEntry, options: TraceOptions = {}): MessageBodyPlan {
  const content = entry.text ?? '';
  const thinking = options.showThinking ? (entry.thinking ?? '').trim() : '';
  const hasThinking = Boolean(options.showThinking && entryHasThinking(entry));
  const hasBody = Boolean(content.trim()) || hasThinking;
  return {
    renderer: hasBody,
    content,
    thinking: thinking || undefined,
    ...(hasThinking && !thinking && typeof entry.thinkingChars === 'number'
      ? { thinkingChars: entry.thinkingChars }
      : {}),
    error: hasBody ? null : (entry.error ?? '').trim() || null,
  };
}

/**
 * Whether an entry is a row of the execution trace at all (before the hand-off is taken out).
 *
 * Anything with nothing to render is dropped, and a thinking-only turn counts as empty when thinking is off —
 * see {@link describeMessageBody}, which the bubble uses so the two can never disagree.
 */
export function isTraceEntry(entry: ThreadEntry, options: TraceOptions = {}): boolean {
  if (entry.role === 'tool') return Boolean(options.showTools);
  const hasText = Boolean(entry.text?.trim());
  const hasAttachments = Boolean(entry.attachments && entry.attachments.length > 0);
  if (entry.role === 'assistant') {
    // Same judgement the bubble uses: admitted to the trace ⇒ it has a body to draw.
    const body = describeMessageBody(entry, options);
    return body.renderer || body.error !== null || hasAttachments;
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
 * The first instruction is removed by **id**, so it is excluded whether or not its text happens to match the board
 * row's `spec`. Later instructions stay in the trace and render as skip / steering cards — a worker that was
 * corrected mid-run has two different instructions, and only the first is the goal.
 *
 * `specEntry` is the backend's own read of that instruction (`GET /api/threads/:cid?taskId=` → `specEntry`). It wins
 * over whatever the loaded window happens to hold: the console pages its trace, so a long execution's first
 * instruction is not in the newest page at all — without this the Spec card went blank halfway through a run. When the
 * backend explicitly answers `null` (the only instruction in sight belongs to another task, the read fell back across
 * conversations, or the scan hit its page cap), the Spec card stays empty and the trace keeps every instruction as-is;
 * only an omitted `specEntry` (`undefined`) falls back to scanning `entries`. An id-keyed exclusion (not object
 * identity) matters here: `specEntry` and the same entry inside `entries` are two objects, so identity would leave it
 * in the trace and render the goal twice.
 */
export function selectExecutionView(
  entries: ThreadEntry[] | null | undefined,
  options: TraceOptions = {},
  specEntry?: ThreadEntry | null,
): ExecutionView {
  const list = entries ?? [];
  const handoff =
    specEntry === undefined ? (list.find((entry) => isInstructionEntry(entry)) ?? null) : specEntry;
  const handoffId = handoff?.id ?? null;
  const trace = alignSendFileEntries(
    list.filter((entry) => {
      if (handoffId !== null && entry.id === handoffId) return false;
      return isTraceEntry(entry, options);
    }),
  );
  return { spec: (handoff?.text ?? '').trim(), handoffId, trace };
}

/** What the Spec card shows. `waiting` replaces the old "fill it with the delegator's spec" fallback. */
export type SpecPanelState = 'waiting' | 'loading' | 'spec' | 'missing' | 'error';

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
  /** 轨迹初始加载失败。优先于「没有轨迹」的 missing。 */
  error?: boolean;
}): SpecPanelState {
  if (input.source === 'not-started') return 'waiting';
  if (input.loading) return 'loading';
  if (input.error) return 'error';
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
