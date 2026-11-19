import {
  buildActivityNotification,
  buildApprovalNotification,
  buildEntryNotification,
  markEntryActivitySeen,
  type NotificationPayload,
} from '../lib/notifications';
import { applyTranscriptEntries } from '../lib/transcriptSync';
import type { UnreadRow } from '../lib/unread';
import { TEMP_ID_PREFIX, mergeThreadEntries, normalizeForCompare } from '../store/reducers';
import { actions, store } from '../store/state';
import type { ApprovalRequest, LiveStateView, ThreadEntry } from '../types';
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
      left.extCard?.closedReason !== right.extCard?.closedReason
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
    const pendingTemps = threads.entries.filter((item) => item.id.startsWith(TEMP_ID_PREFIX));
    const absorbed = mergeThreadEntries(pendingTemps, incoming, Date.now());
    for (const item of absorbed.dropped) releaseTempMedia(item);
    const nextEntries = entriesEquivalent(threads.entries, absorbed.entries)
      ? threads.entries
      : absorbed.entries;
    return {
      ...threads,
      entries: nextEntries,
      truncated,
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
