import type { ThreadEntry } from '../types';
import { alignSendFileEntries, buildFoldedProcessLayout, type ProcessGroupView } from './processGroup';
import { entryHasThinking } from './entryThinking';

/**
 * The task-execution dialog is a **worker console**: it shows what the executor bot itself was told, not the work
 * order its delegator received. Everything here exists to keep that boundary — the console's Spec is the first
 * instruction the worker actually got, never the board row's `spec`.
 *
 * The old version compared entry text against the board row's `spec` to find that first instruction
 * (`isHandoffEcho`). It never matched: an executor that hands work over rewrites the spec before dispatching, so the
 * two texts differ by construction (`test/worker-spec-view.test.ts` pins the pair from task `#tmw8n5wxtq3x`). The
 * instruction is therefore found **structurally** — an instruction entry, identified by id.
 *
 * **The console is a timeline, not a spec card plus a trace** (2026-12-02). Reusing a subagent session
 * (`spawn_subagent(continueId=…)`) means one conversation holds several rounds, and the old split — first
 * instruction lifted into a card, *every other* instruction drawn as an amber「中途追加 / 纠偏指示」system warning —
 * got two things wrong: the delegator's corrections are messages from the user side, not system warnings, and a
 * previous round's instruction ended up *under* the current spec, relabelled as this round's mid-run steering.
 * So the console now renders the session in time order: delegator messages (opening instruction and later
 * corrections alike) are delegator-side bubbles, executor turns and tool steps interleave as they happened, and only
 * the current round's opener — the entry the backend stamps with this task's id — carries the 「本轮开始」 marker.
 * Nothing is filtered by task id or run: the earlier round is the same context the worker itself still sees.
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
  if (entry.role === 'bot-message' || entry.role === 'user') {
    return hasText || hasAttachments || (entry.role === 'user' && Boolean(entry.slashCommand));
  }
  // Bot 主动投递的文件（`send_file`）：图 / 文件卡本身就是内容，没有 caption 也要显示。
  if (entry.role === 'bot-file') return hasText || hasAttachments;
  return false;
}

/**
 * How one timeline row renders.
 *
 * `delegator` is **every** instruction the worker received — the round's opening spec and any later correction. They
 * are the delegator talking (a human typing in the console, or the parent bot handing work over), so they draw on the
 * delegator side like a user message; they are not system warnings about the worker's behaviour.
 */
export type TraceKind = 'tool' | 'delegator' | 'message';

export function describeTraceKind(entry: ThreadEntry): TraceKind {
  if (entry.role === 'tool') return 'tool';
  if (isInstructionEntry(entry)) return 'delegator';
  return 'message';
}

/** One row of the console's timeline: an entry, in transcript order, plus whether it opens this round. */
export interface TimelineRow {
  entry: ThreadEntry;
  /** The round's opening instruction: draw the 「本轮开始」 divider above it and the spec badge on it. */
  roundStart: boolean;
}

export interface ExecutionTimeline {
  /**
   * The whole session in time order — earlier rounds included — filtered only by the display settings
   * (`ui.showTools` / `ui.showThinking`). Nothing is dropped because it belongs to another task or run.
   */
  rows: TimelineRow[];
  /** Text of the round's opening instruction (empty when unknown); the out-of-window opener draws it. */
  spec: string;
  /** Id of the round's opening instruction; `null` when neither the backend nor the window know it. */
  roundStartId: string | null;
  /**
   * The opener exists but is **not** in the loaded window — a long run pages its first instruction out. The console
   * draws it once at the head of the timeline instead (everything in the window is newer than it).
   */
  openerOffWindow: boolean;
}

/**
 * Turn a worker transcript into the console's timeline.
 *
 * Every entry stays, in transcript order: a reused subagent session's earlier rounds are the same context the worker
 * itself is still looking at, so they are neither hidden nor moved under the current spec. The only filtering is the
 * display settings — the same `isTraceEntry` judgement the bubbles use, so an admitted row always has something to
 * draw.
 *
 * The round's opener is marked **by id**, once:
 * - `specEntry` is the backend's own read (`GET /api/threads/:cid?taskId=` → `specEntry`). That read is keyed by
 *   `boardTaskId` and answers the instruction stamped with **this** task's id, which is exactly the current round's
 *   opening instruction (see `ThreadQuery.specEntry`). It wins over whatever the loaded window happens to hold, and
 *   the entry is drawn where it chronologically belongs — `roundStartId` compares by id, not object identity, because
 *   `specEntry` and the same entry inside `entries` are two different objects.
 * - The window can also page the opener out (a long run's newest page no longer holds it). Then
 *   {@link ExecutionTimeline.openerOffWindow} says so and the console draws it once at the head of the timeline.
 * - An omitted `specEntry` (`undefined`) falls back to the first instruction in the window — legacy callers and tests
 *   only. A backend that explicitly answers `null` (`no instruction belongs to this task`: a `pi.reset` since, a read
 *   that fell back across conversations, the scan hitting its page cap) leaves `roundStartId` `null`: the console
 *   shows no marker and no spec rather than borrowing another task's instruction.
 */
export function selectExecutionTimeline(
  entries: ThreadEntry[] | null | undefined,
  options: TraceOptions = {},
  specEntry?: ThreadEntry | null,
): ExecutionTimeline {
  const list = entries ?? [];
  const opener = specEntry === undefined ? (list.find((entry) => isInstructionEntry(entry)) ?? null) : specEntry;
  const roundStartId = opener?.id ?? null;
  const rows = alignSendFileEntries(list.filter((entry) => isTraceEntry(entry, options))).map((entry) => ({
    entry,
    roundStart: roundStartId !== null && entry.id === roundStartId,
  }));
  return {
    rows,
    spec: (opener?.text ?? '').trim(),
    roundStartId,
    openerOffWindow: roundStartId !== null && !rows.some((row) => row.roundStart),
  };
}

/**
 * Whether an out-of-window opener is worth drawing at the head of the timeline.
 *
 * An instruction with neither text nor attachments draws nothing anywhere (the same `isTraceEntry` judgement), so a
 * 「本轮开始」 divider over it would be a marker pointing at empty space.
 */
export function hasInstructionBody(entry: ThreadEntry | null | undefined): boolean {
  if (!entry) return false;
  return Boolean((entry.text ?? '').trim() || (entry.attachments && entry.attachments.length > 0));
}

/** What the console's 执行目标 (Spec) block shows when the round opener cannot be drawn in the timeline. */
export type SpecPanelState = 'waiting' | 'loading' | 'spec' | 'missing';

/**
 * 执行目标 (Spec) state machine.
 *
 * `spec` means the opener is on screen — either at its chronological place in the timeline or, when it was paged out,
 * once at the head — so the block itself draws nothing. The other three are the empty states.
 *
 * `not-started` wins over everything: with no conversation at all there is no instruction to show, and the console must
 * not borrow the delegator's board-row `spec` to look populated. `loading` keeps the existing spinner line instead of
 * flashing an empty block while `entries` are still in flight.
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


export interface HandoffTimelineItemState {
  processGroup?: ProcessGroupView;
  thinkingFolded: boolean;
  showTurnHeader: boolean;
  hideHeader: boolean;
}

export interface HandoffTimelineView {
  items: HandoffTimelineItemState[];
  hidden: Set<number>;
  trailingAnchorIndex: number | null;
  trailingProcessGroup: ProcessGroupView | null;
  liveHideHeader: boolean;
}

/**
 * 计算执行时间线各行的回合头像合并、过程组折入，以及流式期间交给 `LiveBubble` 接管的末尾过程组。
 * 与主对话 `buildChatEntryRows` / `resolveTrailingLiveTurn` 保持同一套口径。
 */
export function buildHandoffTimelineView(
  rows: readonly TimelineRow[],
  options: { showThinking: boolean; showTools: boolean; liveRunning?: boolean },
): HandoffTimelineView {
  const entries = rows.map((row) => row.entry);
  const layout = buildFoldedProcessLayout(entries, {
    showThinking: options.showThinking,
    showTools: options.showTools,
  });

  const items: HandoffTimelineItemState[] = rows.map(() => ({
    thinkingFolded: false,
    showTurnHeader: false,
    hideHeader: false,
  }));

  let inAssistantTurn = false;
  for (let i = 0; i < rows.length; i += 1) {
    if (layout.hidden.has(i)) continue;
    const group = layout.anchors.get(i);
    if (group) {
      const showTurnHeader = !inAssistantTurn;
      inAssistantTurn = true;
      items[i] = {
        processGroup: group,
        thinkingFolded: false,
        showTurnHeader,
        hideHeader: false,
      };
      continue;
    }

    const entry = rows[i]!.entry;
    const kind = describeTraceKind(entry);
    if (kind === 'delegator') {
      inAssistantTurn = false;
      continue;
    }
    if (kind === 'message') {
      const thinkingShown = options.showThinking && !layout.thinkingFolded.has(i);
      const body = describeMessageBody(entry, { showThinking: thinkingShown });
      const hasAttachments = Boolean(entry.attachments && entry.attachments.length > 0);
      if (!body.renderer && !body.error && !hasAttachments) continue;
      const hideHeader = inAssistantTurn;
      inAssistantTurn = true;
      items[i] = {
        thinkingFolded: layout.thinkingFolded.has(i),
        showTurnHeader: false,
        hideHeader,
      };
    }
  }

  let trailingAnchorIndex: number | null = null;
  let trailingProcessGroup: ProcessGroupView | null = null;
  let liveHideHeader = inAssistantTurn;

  if (options.liveRunning) {
    for (let i = rows.length - 1; i >= 0; i -= 1) {
      if (layout.hidden.has(i)) continue;
      const group = layout.anchors.get(i);
      if (group) {
        trailingAnchorIndex = i;
        trailingProcessGroup = group;
        liveHideHeader = !items[i]!.showTurnHeader;
        break;
      }
      const entry = rows[i]!.entry;
      if (entry.role === 'tool' && !options.showTools) continue;
      if (entry.role === 'assistant') {
        const thinkingShown = options.showThinking && !layout.thinkingFolded.has(i);
        const body = describeMessageBody(entry, { showThinking: thinkingShown });
        const hasAttachments = Boolean(entry.attachments && entry.attachments.length > 0);
        if (!body.renderer && !body.error && !hasAttachments) continue;
      }
      break;
    }
  }

  return {
    items,
    hidden: layout.hidden,
    trailingAnchorIndex,
    trailingProcessGroup,
    liveHideHeader,
  };
}

/**
 * 判断时间线末尾（当前轮次）是否已经完整呈现了 `completed` 任务的最终结论，避免和底部结论卡重复画两次正文。
 */
export function hasCompletedResultInTimeline(
  timeline: Pick<ExecutionTimeline, 'rows' | 'roundStartId'>,
  task: { status?: string; result?: string | null },
): boolean {
  if (task.status !== 'completed') return false;
  const rows = timeline.rows;
  if (rows.length === 0) return false;

  const roundStartIdx =
    timeline.roundStartId !== null
      ? rows.findIndex((row) => row.entry.id === timeline.roundStartId)
      : -1;
  const sliceStart = roundStartIdx >= 0 ? roundStartIdx : 0;

  let lastAssistantText = '';
  for (let i = rows.length - 1; i >= sliceStart; i -= 1) {
    const entry = rows[i]!.entry;
    if (entry.role !== 'assistant' || entry.error) continue;
    const text = (entry.text ?? '').trim();
    if (text) {
      lastAssistantText = text;
      break;
    }
  }
  if (!lastAssistantText) return false;

  const result = (task.result ?? '').trim();
  if (!result) return true;
  return lastAssistantText === result;
}
