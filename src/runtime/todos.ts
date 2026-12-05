import type { TodoItem } from '../domain/docs.js';

/** 会话待办清单保留的最大条目数（与工具提示词共用同一常量）。 */
export const TODO_MAX_ITEMS = 30;

export type TodoStatus = TodoItem['status'];
export type TodoUpdateAction =
  | 'start'
  | 'complete'
  | 'pending'
  | 'toggle'
  | 'add'
  | 'remove'
  | 'clear_completed'
  | 'clear';

const STATUS_MARK: Record<TodoStatus, string> = {
  pending: '[ ]',
  in_progress: '[~]',
  completed: '[x]',
};

function sanitizeStatus(raw: unknown): TodoStatus {
  return raw === 'completed' || raw === 'in_progress' ? raw : 'pending';
}

/**
 * 规范化待办条目并保证最多只有一条处于 `in_progress`：
 * 首条 `in_progress` 保留，后续多余的 `in_progress` 自动回落为 `pending`。
 */
export function enforceSingleInProgress(items: readonly TodoItem[]): TodoItem[] {
  let seenInProgress = false;
  return items.map((item) => {
    if (item.status !== 'in_progress') return { ...item };
    if (!seenInProgress) {
      seenInProgress = true;
      return { ...item };
    }
    return { ...item, status: 'pending' };
  });
}

/** 规范化已持久化的待办列表（补齐缺省 id、去空白、限制上限与单一进行中）。 */
export function normalizeTodoItems(raw: unknown): TodoItem[] {
  if (!Array.isArray(raw)) return [];
  const draft: Array<{ explicitId?: string; text: string; status: TodoStatus }> = [];
  const usedIds = new Set<string>();
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const candidate = entry as { id?: unknown; text?: unknown; status?: unknown };
    const text = typeof candidate.text === 'string' ? candidate.text.trim() : '';
    if (!text) continue;
    const rawId = typeof candidate.id === 'string' ? candidate.id.trim() : '';
    const lowerId = rawId.toLowerCase();
    const explicitId = rawId && !usedIds.has(lowerId) ? rawId : undefined;
    if (explicitId) usedIds.add(lowerId);
    draft.push({ explicitId, text, status: sanitizeStatus(candidate.status) });
    if (draft.length >= TODO_MAX_ITEMS) break;
  }
  let nextSeq = 1;
  const cleaned: TodoItem[] = draft.map((entry) => {
    if (entry.explicitId) {
      return { id: entry.explicitId, text: entry.text, status: entry.status };
    }
    while (usedIds.has(`t${nextSeq}`)) {
      nextSeq += 1;
    }
    const id = `t${nextSeq}`;
    usedIds.add(id);
    nextSeq += 1;
    return { id, text: entry.text, status: entry.status };
  });
  return enforceSingleInProgress(cleaned);
}

/** `todo_write` 整份替换：按顺序分配 `t1..tN` 并约束同时至多一条 `in_progress`。 */
export function replaceTodoItems(rawItems: readonly { text?: string; status?: string }[] | undefined): TodoItem[] {
  const cleaned: TodoItem[] = [];
  for (const item of rawItems ?? []) {
    const text = typeof item?.text === 'string' ? item.text.trim() : '';
    if (!text) continue;
    cleaned.push({
      id: `t${cleaned.length + 1}`,
      text,
      status: sanitizeStatus(item?.status),
    });
    if (cleaned.length >= TODO_MAX_ITEMS) break;
  }
  return enforceSingleInProgress(cleaned);
}

function nextTodoId(items: readonly TodoItem[]): string {
  let max = 0;
  for (const item of items) {
    const match = /^t(\d+)$/i.exec(item.id.trim());
    if (!match) continue;
    const num = Number.parseInt(match[1]!, 10);
    if (Number.isFinite(num) && num > max) max = num;
  }
  return `t${max + 1}`;
}

type ResolveTodoIndexResult =
  | { ok: true; index: number }
  | { ok: false; error: string };

function resolveTodoIndex(
  items: readonly TodoItem[],
  id?: string,
  text?: string,
): ResolveTodoIndexResult {
  if (items.length === 0) {
    return { ok: false, error: 'Error: 当前没有待办事项。' };
  }

  const rawId = typeof id === 'string' ? id.trim() : '';
  if (rawId) {
    const lower = rawId.toLowerCase();
    const byExact = items.findIndex((item) => item.id.trim().toLowerCase() === lower);
    if (byExact >= 0) return { ok: true, index: byExact };
    if (/^\d+$/.test(rawId)) {
      const prefixed = `t${rawId}`;
      const byPrefixed = items.findIndex((item) => item.id.trim().toLowerCase() === prefixed);
      if (byPrefixed >= 0) return { ok: true, index: byPrefixed };
    }
    const available = items.map((item) => item.id).join(', ');
    return { ok: false, error: `Error: 未找到匹配的待办条目（可用 id：${available}）。` };
  }

  const query = typeof text === 'string' ? text.trim() : '';
  if (!query) {
    const available = items.map((item) => item.id).join(', ');
    return { ok: false, error: `Error: 未找到匹配的待办条目（可用 id：${available}）。` };
  }

  const exactMatches: number[] = [];
  for (let i = 0; i < items.length; i += 1) {
    if (items[i]!.text.trim() === query) {
      exactMatches.push(i);
    }
  }

  if (exactMatches.length === 1) {
    return { ok: true, index: exactMatches[0]! };
  }
  if (exactMatches.length > 1) {
    const candidateIds = exactMatches.map((i) => items[i]!.id).join(', ');
    return {
      ok: false,
      error: `Error: 有多条同名待办，请用 id 指定（候选 id：${candidateIds}）。`,
    };
  }

  const lowerQuery = query.toLowerCase();
  const partialMatches: number[] = [];
  for (let i = 0; i < items.length; i += 1) {
    if (items[i]!.text.toLowerCase().includes(lowerQuery)) {
      partialMatches.push(i);
    }
  }

  if (partialMatches.length === 1) {
    return { ok: true, index: partialMatches[0]! };
  }
  if (partialMatches.length > 1) {
    const candidateIds = partialMatches.map((i) => items[i]!.id).join(', ');
    return {
      ok: false,
      error: `Error: 匹配到多条待办，存在歧义，请用 id 指定（候选 id：${candidateIds}）。`,
    };
  }

  const available = items.map((item) => item.id).join(', ');
  return { ok: false, error: `Error: 未找到匹配的待办条目（可用 id：${available}）。` };
}

export type TodoUpdateResult =
  | { ok: true; items: TodoItem[]; changed: boolean }
  | { ok: false; error: string };

/** 对既有待办列表执行一次增量变更（自动维护单一 `in_progress` 与条数上限）。 */
export function applyTodoUpdate(
  existing: readonly TodoItem[],
  op: { action: TodoUpdateAction; id?: string; text?: string },
): TodoUpdateResult {
  if (op.action === 'clear') {
    return { ok: true, items: [], changed: existing.length > 0 };
  }

  if (op.action === 'clear_completed') {
    const next = existing.filter((item) => item.status !== 'completed').map((item) => ({ ...item }));
    return { ok: true, items: next, changed: next.length !== existing.length };
  }

  if (op.action === 'add') {
    const text = typeof op.text === 'string' ? op.text.trim() : '';
    if (!text) return { ok: false, error: 'Error: text 不能为空。' };
    if (existing.length >= TODO_MAX_ITEMS) {
      return { ok: false, error: `Error: 待办数量已达上限（最多 ${TODO_MAX_ITEMS} 条），请先清理或完成已有条目。` };
    }
    const next = [...existing.map((item) => ({ ...item })), { id: nextTodoId(existing), text, status: 'pending' as const }];
    return { ok: true, items: next, changed: true };
  }

  const resolved = resolveTodoIndex(existing, op.id, op.text);
  if (resolved.ok === false) {
    return resolved;
  }
  const index = resolved.index;

  if (op.action === 'remove') {
    const next = existing.filter((_, i) => i !== index).map((item) => ({ ...item }));
    return { ok: true, items: next, changed: true };
  }

  let changed = false;
  const next = existing.map((item, i) => {
    if (op.action === 'start') {
      if (i === index) {
        if (item.status !== 'in_progress') changed = true;
        return { ...item, status: 'in_progress' as const };
      }
      if (item.status === 'in_progress') {
        changed = true;
        return { ...item, status: 'pending' as const };
      }
      return { ...item };
    }

    if (i !== index) return { ...item };

    const nextStatus: TodoStatus =
      op.action === 'complete'
        ? 'completed'
        : op.action === 'pending'
          ? 'pending'
          : item.status === 'completed'
            ? 'pending'
            : 'completed';
    if (item.status !== nextStatus) changed = true;
    return { ...item, status: nextStatus };
  });

  return { ok: true, items: next, changed };
}

export function renderTodoChecklist(items: readonly TodoItem[], options: { includeIds?: boolean } = {}): string {
  if (items.length === 0) return '(空)';
  return items
    .map((item) => {
      const mark = STATUS_MARK[item.status] ?? '[ ]';
      return options.includeIds ? `- [${item.id}] ${mark} ${item.text}` : `${mark} ${item.text}`;
    })
    .join('\n');
}

/** 生成注入模型末条请求消息的实时待办快照（空列表返回空串，避免污染空会话）。 */
export function formatTodoReminder(items: readonly TodoItem[]): string {
  if (items.length === 0) return '';
  const completed = items.filter((item) => item.status === 'completed').length;
  const header =
    completed === items.length
      ? `当前待办已全部完成（${completed}/${items.length}）。若本轮工作已收尾，请调用 todo_update（action="clear"）清空，避免旧清单残留：`
      : `当前会话待办（已完成 ${completed}/${items.length}）：推进时用 todo_update 更新状态，全部结束或用户切到新话题时清空：`;
  return `<current_todos>\n${header}\n${renderTodoChecklist(items, { includeIds: true })}\n</current_todos>`;
}
