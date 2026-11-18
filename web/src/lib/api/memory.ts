import { api } from './client';

export type MemoryScope = 'bot' | 'user';

export interface MemoryEventItem {
  id: number;
  ts: number;
  scope: MemoryScope;
  owner: string;
  op: string;
  before: string;
  after: string;
  actor: string;
  source: string;
  conversationId: string | null;
}

export interface MemoryScopePayload {
  scope: MemoryScope;
  owner: string;
  file: string;
  text: string;
  entries: string[];
  used: number;
  limit: number;
  rev: number;
  topics: string[];
  topicFileLimit?: number;
  maxTopics?: number;
  history: MemoryEventItem[];
}

export interface MemoryMutationResponse {
  ok: boolean;
  message: string;
  view: Omit<MemoryScopePayload, 'history'>;
  history?: MemoryEventItem[];
}

export function getMemoryScope(scope: MemoryScope, conversationId: string): Promise<MemoryScopePayload> {
  return api<MemoryScopePayload>(
    `/api/memory/${encodeURIComponent(scope)}?conversationId=${encodeURIComponent(conversationId)}`,
  );
}

/** journal 的一天。`lines` 已由后端剥掉行尾注释（见 `src/routes/memory.ts` 的 journal 路由）。 */
export interface MemoryJournalDay {
  day: string;
  lines: string[];
}

export interface MemoryJournalPayload {
  scope: MemoryScope;
  /** `…/memory/journal` 的绝对路径：空态里告诉人「看哪儿」。 */
  dir: string;
  /** 按天升序；页面要倒序，排序在展示层（`MemoryTab` 的 `sortJournalByDayDesc`）。 */
  days: MemoryJournalDay[];
}

/** 记忆页（W-l）的 journal 只读面：没有它就没有「按日期浏览」这一半。 */
export function getMemoryJournal(scope: MemoryScope, conversationId: string): Promise<MemoryJournalPayload> {
  return api<MemoryJournalPayload>(
    `/api/memory/${encodeURIComponent(scope)}/journal?conversationId=${encodeURIComponent(conversationId)}`,
  );
}

/** Bot 的唯一 DM 会话 id（`ensureDmThread` 幂等）：记忆路由只认 `conversationId`，不认 botId。 */
export function getBotThreadId(botId: string): Promise<{ conversationId: string }> {
  return api<{ conversationId: string }>(`/api/bots/${encodeURIComponent(botId)}/thread`);
}

export function saveMemoryRaw(
  scope: MemoryScope,
  conversationId: string,
  text: string,
): Promise<MemoryMutationResponse> {
  return api<MemoryMutationResponse>(`/api/memory/${encodeURIComponent(scope)}`, {
    method: 'PUT',
    body: { conversationId, text },
  });
}

export function applyMemoryOp(
  scope: MemoryScope,
  payload: {
    conversationId: string;
    action: 'add' | 'replace' | 'remove';
    content?: string;
    oldText?: string;
  },
): Promise<MemoryMutationResponse> {
  return api<MemoryMutationResponse>(`/api/memory/${encodeURIComponent(scope)}/op`, {
    method: 'POST',
    body: payload,
  });
}

export function undoMemoryEvent(
  eventId: number,
  conversationId: string,
  scope: MemoryScope,
): Promise<{ ok: boolean; message: string }> {
  return api<{ ok: boolean; message: string }>('/api/memory/undo', {
    method: 'POST',
    body: { eventId, conversationId, scope },
  });
}

export function getMemoryTopic(
  scope: MemoryScope,
  name: string,
  conversationId: string,
): Promise<{ name: string; text: string; used: number; limit: number }> {
  return api(
    `/api/memory/${encodeURIComponent(scope)}/topics/${encodeURIComponent(name)}?conversationId=${encodeURIComponent(conversationId)}`,
  );
}

export function saveMemoryTopic(
  scope: MemoryScope,
  name: string,
  conversationId: string,
  text: string,
): Promise<MemoryMutationResponse> {
  return api<MemoryMutationResponse>(
    `/api/memory/${encodeURIComponent(scope)}/topics/${encodeURIComponent(name)}`,
    {
      method: 'PUT',
      body: { conversationId, text },
    },
  );
}

export function deleteMemoryTopic(
  scope: MemoryScope,
  name: string,
  conversationId: string,
): Promise<MemoryMutationResponse> {
  return api<MemoryMutationResponse>(
    `/api/memory/${encodeURIComponent(scope)}/topics/${encodeURIComponent(name)}?conversationId=${encodeURIComponent(conversationId)}`,
    {
      method: 'DELETE',
    },
  );
}
