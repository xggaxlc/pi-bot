import {
  buildActivityNotification,
  buildApprovalNotification,
  buildEntryNotification,
  markEntryActivitySeen,
  type NotificationPayload,
} from '../lib/notifications';
import { applyTranscriptEntries } from '../lib/transcriptSync';
import type { UnreadRow } from '../lib/unread';
import { TEMP_ID_PREFIX, normalizeForCompare } from '../store/reducers';
import { actions, store } from '../store/state';
import type { ApprovalRequest, LiveStateView, ThreadEntry, UiBlock } from '../types';
import { releaseTempMedia, setEntries } from './appStore';

export function mergeLiveState(
  prev: LiveStateView | null,
  data: LiveStateView | null | undefined,
): LiveStateView | null {
  if (!data) return null;
  const backendQueue = data.queue || [];
  const pendingTemps = (prev?.queue || []).filter((q) => {
    if (!q.id.startsWith('temp-queue-')) return false;
    const local = normalizeForCompare(q.text);
    return !backendQueue.some((item) => {
      const remote = normalizeForCompare(item.text);
      return remote === local || remote.startsWith(local);
    });
  });
  return {
    ...data,
    queue: [...backendQueue, ...pendingTemps],
  };
}

function optionIdsEqual(a?: readonly string[], b?: readonly string[]): boolean {
  if (a === b) return true;
  if (!a && !b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * `extCard.blocks` 的比较：同一份引用直接过（服务端每次都是新数组，但同一轮快照会复用引用）；
 * 引用不同才逐块比——先比 `type`（绝大多数变化是块类型/数量变了），再 `JSON.stringify` 保底。
 *
 * 为什么不直接整张 `JSON.stringify(extCard)`：`entriesEquivalent` 每收到一条 transcript 事件都会跑，
 * `blocks` 里可能有 iframe 的整页 HTML，先把快路径（引用相等 / 长度不同 / 类型不同）走完再序列化。
 */
function uiBlocksEqual(a?: readonly UiBlock[], b?: readonly UiBlock[]): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i];
    const right = b[i];
    if (left === right) continue;
    if (!left || !right || left.type !== right.type) return false;
    if (JSON.stringify(left) !== JSON.stringify(right)) return false;
  }
  return true;
}

export function entriesEquivalent(a: readonly ThreadEntry[], b: readonly ThreadEntry[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i];
    const right = b[i];
    if (
      left.id !== right.id ||
      left.seq !== right.seq ||
      left.text !== right.text ||
      left.status !== right.status ||
      left.anchorSeq !== right.anchorSeq ||
      (left.attachments?.length ?? 0) !== (right.attachments?.length ?? 0) ||
      left.answeredWith?.optionId !== right.answeredWith?.optionId ||
      !optionIdsEqual(left.answeredWith?.optionIds, right.answeredWith?.optionIds) ||
      left.answeredWith?.text !== right.answeredWith?.text ||
      left.closedReason !== right.closedReason ||
      left.secretRequest?.status !== right.secretRequest?.status ||
      left.extCard?.cardId !== right.extCard?.cardId ||
      left.extCard?.status !== right.extCard?.status ||
      left.extCard?.updatedAt !== right.extCard?.updatedAt ||
      left.extCard?.title !== right.extCard?.title ||
      left.extCard?.resolvedText !== right.extCard?.resolvedText ||
      left.extCard?.closedReason !== right.extCard?.closedReason ||
      !uiBlocksEqual(left.extCard?.blocks, right.extCard?.blocks)
    ) {
      return false;
    }
  }
  return true;
}

export function parseEventData<T>(event: MessageEvent, name: string): T | null {
  try {
    return JSON.parse(event.data) as T;
  } catch (err) {
    console.error(`Error parsing ${name} event:`, err);
    return null;
  }
}

export function applySnapshotEntries(
  incoming: ThreadEntry[],
  truncated: boolean,
  live: LiveStateView | null | undefined,
): void {
  actions.threads((threads) => {
    // 并集，不整表替换（D264 / W-q）：迟到的旧快照不得擦掉已经渲染的更新回复，
    // 已经往上加载的更早页也不能被 100 条快照冲掉。
    const absorbed = applyTranscriptEntries(threads, incoming, Date.now());
    for (const item of absorbed.dropped) releaseTempMedia(item);
    const nextEntries = entriesEquivalent(threads.entries, absorbed.window.entries)
      ? threads.entries
      : absorbed.window.entries;
    const incomingIds = new Set(incoming.map((entry) => entry.id));
    const incomingMinSeq = incoming.reduce((min, entry) => Math.min(min, entry.seq), Number.POSITIVE_INFINITY);
    const hasOlderLoaded =
      Boolean(threads.entriesCursor) ||
      threads.entries.some(
        (entry) =>
          !entry.id.startsWith(TEMP_ID_PREFIX) &&
          !incomingIds.has(entry.id) &&
          typeof entry.seq === 'number' &&
          entry.seq < incomingMinSeq,
      );
    return {
      ...threads,
      entries: nextEntries,
      // 游标只由 HTTP 首屏 / 「加载更早」写入；快照不得清掉。
      truncated: hasOlderLoaded ? threads.truncated : truncated,
      live: mergeLiveState(threads.live, live || null),
    };
  });
}

export function ingestTranscriptEntries(incoming: ThreadEntry[]): void {
  if (incoming.length === 0) return;
  const absorbed = applyTranscriptEntries(store.get().threads, incoming, Date.now());
  for (const item of absorbed.dropped) releaseTempMedia(item);
  setEntries(absorbed.window.entries);
}

export function collectEntriesNotifications(
  incoming: ThreadEntry[],
  conversationId: string,
): NotificationPayload[] {
  const state = store.get();
  const visibilityState = typeof document !== 'undefined' ? document.visibilityState : 'visible';
  const unreadRowBotId = Object.values(state.unread.rows).find(
    (row) => row.conversationId === conversationId,
  )?.botId;
  const entryBotId = state.session.activeBotId ?? unreadRowBotId ?? null;
  const botName = entryBotId
    ? state.session.bots.find((bot) => bot.id === entryBotId)?.name
    : undefined;
  const payloads: NotificationPayload[] = [];
  for (const entry of incoming) {
    markEntryActivitySeen(entry.conversationId, entry.seq);
    const payload = buildEntryNotification(entry, {
      botId: entryBotId,
      botName,
      activeConversationId: state.threads.conversationId,
      visibilityState,
    });
    if (payload) payloads.push(payload);
  }
  return payloads;
}

export function collectActivityNotifications(
  rows: readonly UnreadRow[],
  reason: string | undefined,
): NotificationPayload[] {
  const state = store.get();
  const payloads: NotificationPayload[] = [];
  for (const row of rows) {
    const prevLatestSeq = state.unread.rows[row.botId]?.latestSeq;
    const botName = state.session.bots.find((bot) => bot.id === row.botId)?.name;
    const payload = buildActivityNotification(row, {
      reason,
      prevLatestSeq,
      botName,
      activeBotId: state.session.activeBotId,
      activeConversationId: state.threads.conversationId,
    });
    if (payload) payloads.push(payload);
  }
  return payloads;
}

export function buildApprovalEventNotification(approval: ApprovalRequest): NotificationPayload | null {
  const state = store.get();
  const botName = state.session.bots.find((bot) => bot.id === approval.botId)?.name;
  return buildApprovalNotification(approval, {
    botName,
    activeBotId: state.session.activeBotId,
    visibilityState: typeof document !== 'undefined' ? document.visibilityState : 'visible',
  });
}
