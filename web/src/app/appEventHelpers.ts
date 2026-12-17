import {
  buildActivityNotification,
  buildApprovalNotification,
  buildEntryNotification,
  markEntryActivitySeen,
  type NotificationPayload,
} from '../lib/notifications';
import { toolArgsEqual } from '../lib/toolArgsJson';
import { applyTranscriptFallbackWindow, applyTranscriptTopicWindow } from '../lib/transcriptSync';
import type { UnreadRow } from '../lib/unread';
import { normalizeForCompare, parseMemoryEventData, textsMatch } from '../store/reducers';
import { actions, store } from '../store/state';
import type { ApprovalRequest, LiveStateView, QueuedSubmission, ThreadEntry, UiBlock } from '../types';
import { noteMemoryWrite, releaseTempMedia } from './appStore';

/**
 * POST 刚把 `temp-queue-*` 认领成真实 `submissionId` 后的短保护窗（ms）。
 * 防止先于 SSE 返回的 POST 改掉前缀后，紧接着到达的「发自 POST 之前的在途旧 SSE `live`」把该项刷没。
 */
export const CLAIMED_QUEUE_GRACE_MS = 3_000;
const recentlyClaimedQueueIds = new Map<string, number>();
let clientSubmissionSeq = 0;

/** 为每次入队发送生成唯一的客户端提交身份，避免前端仅靠文本前缀猜认领。 */
export function createClientSubmissionId(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  clientSubmissionSeq += 1;
  return `${Date.now()}-${clientSubmissionSeq}-${Math.random().toString(36).slice(2, 8)}`;
}

export function noteClaimedQueueSubmission(
  submissionId: string,
  now = Date.now(),
  claimedMap: Map<string, number> = recentlyClaimedQueueIds,
): void {
  if (!submissionId) return;
  claimedMap.set(submissionId, now + CLAIMED_QUEUE_GRACE_MS);
}

/**
 * POST 成功后把乐观 `temp-queue-*` 换成服务端 `submissionId`，缩短与 SSE 真项短暂并存的窗口。
 * 若队列里已经存在同一个 `submissionId`（SSE 已先一步送达但未按文本认领），则直接删掉该 `temp`，避免重复 key / 双卡。
 */
export function claimTempQueueItem<T extends { id: string }>(
  queue: readonly T[],
  tempId: string,
  submissionId: string,
): T[] {
  if (!tempId.startsWith('temp-queue-') || !submissionId) return queue.slice();
  if (queue.some((item) => item.id === submissionId)) {
    const filtered = queue.filter((item) => item.id !== tempId);
    return filtered.length === queue.length ? queue.slice() : filtered;
  }
  let found = false;
  const next = queue.map((item) => {
    if (item.id !== tempId) return item;
    found = true;
    return { ...item, id: submissionId };
  });
  return found ? next : queue.slice();
}

function claimNextBackendMatch(
  backendQueue: readonly QueuedSubmission[],
  claimedBackendIndices: Set<number>,
  predicate: (item: QueuedSubmission) => boolean,
): boolean {
  for (let i = 0; i < backendQueue.length; i += 1) {
    if (!claimedBackendIndices.has(i) && predicate(backendQueue[i]!)) {
      claimedBackendIndices.add(i);
      return true;
    }
  }
  return false;
}

function collectMatchedTempIndices(
  prevQueue: readonly QueuedSubmission[],
  backendQueue: readonly QueuedSubmission[],
): Set<number> {
  const claimedBackend = new Set<number>();
  const matchedTemps = new Set<number>();

  // 1) 已确认 / 已认领的真实项先按 id 占用对应后端项，防止旧项反过来误认领新的 temp-queue-*。
  for (const q of prevQueue) {
    if (q.id.startsWith('temp-queue-')) continue;
    claimNextBackendMatch(backendQueue, claimedBackend, (item) => item.id === q.id);
  }

  // 2) 带提交身份（clientSubmissionId）的乐观项只与同身份的未占用后端项配对，不回退到文本前缀猜。
  for (let i = 0; i < prevQueue.length; i += 1) {
    const q = prevQueue[i]!;
    if (!q.id.startsWith('temp-queue-') || !q.clientSubmissionId) continue;
    if (
      claimNextBackendMatch(
        backendQueue,
        claimedBackend,
        (item) => item.clientSubmissionId === q.clientSubmissionId || item.id === q.id,
      )
    ) {
      matchedTemps.add(i);
    }
  }

  // 3) 兼容无 clientSubmissionId 的旧载荷/测试夹具：仅在未占用且同样无身份的项之间一对一配对，
  //    优先规范化相等，再回退到双向 textsMatch（保留「远端是本地前缀 / 尾巴被裁剪」语义）。
  const legacyMatchers: Array<(item: QueuedSubmission, q: QueuedSubmission) => boolean> = [
    (item, q) => normalizeForCompare(item.text) === normalizeForCompare(q.text),
    (item, q) => textsMatch(item.text, q.text),
  ];
  for (const matches of legacyMatchers) {
    for (let i = 0; i < prevQueue.length; i += 1) {
      const q = prevQueue[i]!;
      if (!q.id.startsWith('temp-queue-') || q.clientSubmissionId || matchedTemps.has(i)) continue;
      if (claimNextBackendMatch(backendQueue, claimedBackend, (item) => !item.clientSubmissionId && matches(item, q))) {
        matchedTemps.add(i);
      }
    }
  }

  return matchedTemps;
}

export function mergeLiveState(
  prev: LiveStateView | null,
  data: LiveStateView | null | undefined,
  options?: { now?: number; claimedMap?: Map<string, number> },
): LiveStateView | null {
  // 事件没带 live（null/undefined）时保留上一份状态，与 backgroundJobs 缺字段保留的口径一致。
  if (!data) return prev;
  const backendQueue = data.queue || [];
  const prevQueue = prev?.queue || [];
  const now = options?.now ?? Date.now();
  const claimedMap = options?.claimedMap ?? recentlyClaimedQueueIds;

  const backendIds = new Set(backendQueue.map((item) => item.id));
  for (const [id, expiresAt] of claimedMap) {
    if (data.running === false || backendIds.has(id) || expiresAt <= now) {
      claimedMap.delete(id);
    }
  }

  const matchedTemps = collectMatchedTempIndices(prevQueue, backendQueue);
  // 未被配对认领的 temp-queue-* 以及仍处于 POST→SSE 保护窗内的已认领项均保留。
  const pendingOptimistic = prevQueue.filter((q, idx) => {
    if (q.id.startsWith('temp-queue-')) {
      return !matchedTemps.has(idx);
    }
    if (data.running === false || backendIds.has(q.id)) return false;
    const expiresAt = claimedMap.get(q.id);
    return expiresAt !== undefined && expiresAt > now;
  });
  const sameConversation =
    !prev?.conversationId || !data.conversationId || prev.conversationId === data.conversationId;
  const hasBackgroundJobsField =
    Object.prototype.hasOwnProperty.call(data, 'backgroundJobs') && data.backgroundJobs !== undefined;
  const backgroundJobs = hasBackgroundJobsField
    ? data.backgroundJobs
    : sameConversation
      ? prev?.backgroundJobs
      : undefined;
  return {
    ...data,
    ...(backgroundJobs !== undefined ? { backgroundJobs } : {}),
    queue: [...backendQueue, ...pendingOptimistic],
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
      (left.textChars ?? 0) !== (right.textChars ?? 0) ||
      (left.toolArgsChars ?? 0) !== (right.toolArgsChars ?? 0) ||
      Boolean(left.toolArgsTruncated) !== Boolean(right.toolArgsTruncated) ||
      !toolArgsEqual(left.toolArgs, right.toolArgs) ||
      !toolArgsEqual(left.toolArgsPreview, right.toolArgsPreview) ||
      (left.thinking ?? '') !== (right.thinking ?? '') ||
      (left.thinkingChars ?? 0) !== (right.thinkingChars ?? 0) ||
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

/**
 * `memory` SSE 帧 → 记账（`session.memoryRev` 里对应键 +1）。
 *
 * 返回**是否真的记了一笔**：坏帧（`null` / 坏 JSON / `{}` / `{scope:'bot'}` 缺 `botId`）返回 `false`
 * 且一个字节都不写。这一条是这次改动的全部功能，所以它必须能被行为断言 —— 放在这里（而不是埋在
 * `useAppEvents` 的监听闭包里）就是为了单测能直接喂真事件体，`useAppEvents` 里只剩一行调用。
 *
 * 依赖方向：本文件已经在用 `./appStore`（`releaseTempMedia`），`appStore` 不 import 本文件，所以不成环。
 */
export function applyMemoryEvent(payload: unknown): boolean {
  const before = store.get().session.memoryRev;
  const parsed = parseMemoryEventData(payload);
  if (parsed === null) return false;
  noteMemoryWrite(parsed);
  // store 的 `patch` 在「这一片没变」时连 state 都不换：引用没变 = 一个字节都没记。
  return store.get().session.memoryRev !== before;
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
  meta?: { entriesCursor?: string | null; topicSeq?: number | null; delta?: boolean },
): void {
  actions.threads((threads) => {
    const incomingWindow = {
      entries: incoming,
      truncated,
      ...(meta && 'entriesCursor' in meta ? { entriesCursor: meta.entriesCursor ?? null } : {}),
      topicSeq: meta?.topicSeq,
    };
    const isFallback = meta?.delta === false;
    // `?sinceSeq=` 服务端回退成完整窗口（`delta: false`）时走权威窗口替换，不得与过期旧缓存做并集导致中间断层；
    // 常规同话题快照仍走 `applyTranscriptTopicWindow` 并集（D264 / W-q），换话题时按 topicSeq / pi.reset 裁剪。
    const absorbed = isFallback
      ? applyTranscriptFallbackWindow(threads, incomingWindow, Date.now())
      : applyTranscriptTopicWindow(threads, incomingWindow, Date.now());
    for (const item of absorbed.dropped) releaseTempMedia(item);
    if (isFallback && 'stale' in absorbed && absorbed.stale) {
      return {
        ...threads,
        live: mergeLiveState(threads.live, live || null),
      };
    }
    const nextEntries = entriesEquivalent(threads.entries, absorbed.window.entries)
      ? threads.entries
      : absorbed.window.entries;
    return {
      ...threads,
      entries: nextEntries,
      truncated: absorbed.window.truncated,
      entriesCursor: absorbed.window.entriesCursor ?? null,
      topicSeq: absorbed.window.topicSeq ?? null,
      live: mergeLiveState(threads.live, live || null),
    };
  });
}

export function ingestTranscriptEntries(incoming: ThreadEntry[]): void {
  if (incoming.length === 0) return;
  actions.threads((threads) => {
    // 增量 entries 不带话题标识：不要把本地 topicSeq 写进 incoming，否则
    // resolveIncomingTopic 会当成「双方已知且相等」而看不见这次 pi.reset。
    const absorbed = applyTranscriptTopicWindow(threads, { entries: incoming }, Date.now());
    for (const item of absorbed.dropped) releaseTempMedia(item);
    const nextEntries = entriesEquivalent(threads.entries, absorbed.window.entries)
      ? threads.entries
      : absorbed.window.entries;
    return {
      ...threads,
      entries: nextEntries,
      truncated: absorbed.window.truncated,
      // 换话题后 window.entriesCursor 会是 null，不得用 ?? 把旧游标顶回去（与 snapshot / refresh 一致）。
      entriesCursor: absorbed.window.entriesCursor ?? null,
      topicSeq: absorbed.window.topicSeq ?? threads.topicSeq,
    };
  });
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
