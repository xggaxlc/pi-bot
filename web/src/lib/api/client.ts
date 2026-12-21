import type {
  BackgroundJobLogsResponse,
  BackgroundJobStatus,
  BackgroundJobView,
  BotConfig,
  BotGroup,
  FollowUpView,
  MarkBotReadResult,
  ReorderBotsRequest,
  ReorderGroupsRequest,
  TodoItemView,
  WorkDecisionQuestionAnswer,
} from '../../types';
import type { AttachmentKind } from '../attachments';
import { markAuthRequired } from '../auth';
import { continuePath } from '../continue';
import { t } from '../i18n';

export interface ApiOptions extends Omit<RequestInit, 'body'> {
  body?: any;
}

/**
 * 把服务端的结构化错误码挂到 `Error` 上（G-14，D152）。
 *
 * 文案仍用服务端那句（前端不重写后端能改的东西），但 `code` 让调用方能把「没配模型」和一次普通失败区分开：
 * 前者该引导去设置，后者该重试。不改 `api()` 的返回/抛出形状，老调用方不受影响。
 *
 * `body` 是**原样**挂上去的整个响应体（G-12 / 删 Bot 被占用）：有些 409 的价值不在那一句话上，而在数据里
 * （`bot_dir_locked` 的 `lockers` 列表），只给 `code` 的话调用方还得自己再发一次请求去拿同一份东西。
 * 除了多这一个字段，`message` / `code` / `status` 的行为与以前逐字一致。
 */
export function withErrorCode(error: Error, body: unknown, status?: number): Error {
  const code = (body as { code?: unknown } | null)?.code;
  const enriched = error as Error & { code?: string; status?: number; body?: unknown };
  enriched.body = body;
  if (typeof code === 'string' && code) enriched.code = code;
  if (typeof status === 'number') enriched.status = status;
  if (status === 401 && code === 'unauthorized') {
    markAuthRequired();
  }
  return error;
}

export interface StagedUploadResult {
  stageId: string;
  name: string;
  kind: AttachmentKind;
  mime: string;
  bytes: number;
}

export function stageUpload(
  botId: string,
  file: File,
  options?: { onProgress?: (loaded: number, total: number) => void; signal?: AbortSignal },
): Promise<StagedUploadResult> {
  return new Promise((resolve, reject) => {
    if (options?.signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }

    const xhr = new XMLHttpRequest();
    const url = `/api/bots/${encodeURIComponent(botId)}/uploads/stage`;
    xhr.open('POST', url, true);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.setRequestHeader('X-Upload-Filename', encodeURIComponent(file.name || 'file'));
    if (file.type) {
      xhr.setRequestHeader('X-Upload-Mime', file.type);
    }

    const cleanupSignal = () => {
      options?.signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      xhr.abort();
    };
    options?.signal?.addEventListener('abort', onAbort, { once: true });

    xhr.upload.onprogress = (event) => {
      if (!options?.onProgress) return;
      const total = event.lengthComputable && event.total > 0 ? event.total : file.size;
      options.onProgress(event.loaded, total);
    };

    xhr.onabort = () => {
      cleanupSignal();
      reject(new DOMException('Aborted', 'AbortError'));
    };

    xhr.onerror = () => {
      cleanupSignal();
      reject(new Error(t('lib.upload.networkError')));
    };

    xhr.onload = () => {
      cleanupSignal();
      let parsed: unknown = null;
      try {
        parsed = xhr.responseText ? JSON.parse(xhr.responseText) : null;
      } catch {
        parsed = null;
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(parsed as StagedUploadResult);
        return;
      }
      const errMessage =
        (parsed && typeof parsed === 'object' && 'error' in parsed && typeof (parsed as { error?: unknown }).error === 'string'
          ? (parsed as { error: string }).error
          : '') || `HTTP ${xhr.status}`;
      reject(withErrorCode(new Error(errMessage), parsed, xhr.status));
    };

    xhr.send(file);
  });
}

export async function deleteStagedUpload(
  botId: string,
  stageId: string,
  options?: { keepalive?: boolean },
): Promise<void> {
  const endpoint = `/api/bots/${encodeURIComponent(botId)}/uploads/stage/${encodeURIComponent(stageId)}`;
  if (options?.keepalive) {
    await fetch(endpoint, { method: 'DELETE', keepalive: true });
    return;
  }
  await api(endpoint, { method: 'DELETE' });
}

export async function postMessage(
  botId: string,
  input: {
    text: string;
    mode?: string;
    threadId?: string;
    stagedUploads?: string[];
    existingAttachments?: Array<{ name: string; kind: 'image' | 'video' | 'text' | 'file'; url: string }>;
    replyToEntryId?: string;
    clientSubmissionId?: string;
  },
): Promise<{ conversationId?: string; submissionId?: string }> {
  const stagedUploads = input.stagedUploads ?? [];
  const existingAttachments = input.existingAttachments ?? [];
  return api(`/api/bots/${encodeURIComponent(botId)}/messages`, {
    method: 'POST',
    body: {
      text: input.text,
      mode: input.mode,
      threadId: input.threadId,
      replyToEntryId: input.replyToEntryId,
      ...(input.clientSubmissionId ? { clientSubmissionId: input.clientSubmissionId } : {}),
      ...(stagedUploads.length > 0 ? { stagedUploads } : {}),
      ...(existingAttachments.length > 0 ? { existingAttachments } : {}),
    },
  });
}

/** Rename a group. Only `name` changes; the groupId and its bot membership stay untouched. */
export async function renameGroup(
  groupId: string,
  name: string,
): Promise<{ id: string; name: string; createdAt: number; updatedAt: number }> {
  return api(`/api/groups/${encodeURIComponent(groupId)}`, {
    method: 'PATCH',
    body: { name },
  });
}

export async function reorderBots(
  input: ReorderBotsRequest,
): Promise<{ ok: true; bots: BotConfig[] }> {
  return api<{ ok: true; bots: BotConfig[] }>('/api/bots/reorder', {
    method: 'PUT',
    body: input,
  });
}

export async function reorderGroups(
  input: ReorderGroupsRequest,
): Promise<{ ok: true; groups: BotGroup[] }> {
  return api<{ ok: true; groups: BotGroup[] }>('/api/groups/reorder', {
    method: 'PUT',
    body: input,
  });
}

export async function api<T>(endpoint: string, options?: ApiOptions): Promise<T> {
  const res = await fetch(endpoint, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...options?.headers,
    },
    body:
      options?.body !== undefined
        ? typeof options.body === 'string'
          ? options.body
          : JSON.stringify(options.body)
        : undefined,
  });

  if (!res.ok) {
    let errMessage = `HTTP ${res.status}`;
    let errBody: unknown;
    try {
      const data = await res.json();
      errBody = data;
      if (data?.error) errMessage = data.error;
    } catch {
      // ignore
    }
    throw withErrorCode(new Error(errMessage), errBody, res.status);
  }

  const text = await res.text();
  if (!text || !text.trim()) {
    return {} as T;
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    return text as unknown as T;
  }
}

/** `POST /api/tasks/:id/continue` 的返回体（`src/runtime/work.ts` 的 `continueTask`）。 */
export interface ContinueTaskResult {
  ok: boolean;
  message: string;
  /** 这一行已经 `running`：这次点击没有开新的一轮（后端那条同步 `UPDATE` 占位没抢到）。 */
  already?: boolean;
  /** 续跑的是第几轮（`resume_round`），`already` 时告诉用户哪一轮已经在跑。 */
  round?: number;
}

/**
 * `POST /api/tasks/:id/continue`（D146 / D263）：让同一项工作从它停下的地方接着跑。
 *
 * 路由在 `src/routes/tasks.ts:86`，body 可空——它不收指令，只是续跑；幂等在后端那条同步 `UPDATE` 上，
 * 连点两次第二次回 `already: true` 且不会开两轮，前端不用自己判重。
 *
 * `failed && (turn_limit || provider_error)` 的行会被接（共享 allowlist 在 `src/contracts/work.ts`），
 * 别的组合是 400（`api()` 会把 `message` 抛成 `Error` 的文案）。两种可续跑原因的区别只在按钮文案：
 * 前者叫「继续交代」，后者叫「重试」，路由与 body 完全一样。该不该显示这个按钮由 `lib/continue.ts` 判，
 * 路由字符串也从那里拿。
 */
export async function continueTask(taskId: string): Promise<ContinueTaskResult> {
  return api<ContinueTaskResult>(continuePath(taskId), { method: 'POST' });
}

/**
 * `POST /api/work/:id/decisions/:progressId`（D148 / G-27）。
 *
 * 不走 `api()`：它把非 2xx 折成一条 `Error`，而 409 的返回体里带着**已有的答案**（要显示「已经回答过（你选了…）」
 * 并把卡片落到已回答），400 / 500 的 `error` 也要原样给用户看。所以这里把状态码与返回体一起交出去；
 * 只有**网络失败**才抛（由 `lib/decisionAnswer` 的 `networkFailure` 翻译成人话）。
 */
export async function answerWorkDecision(
  workId: string,
  progressId: string,
  answer: { optionId?: string; optionIds?: string[]; text?: string; answers?: WorkDecisionQuestionAnswer[] },
): Promise<{ status: number; body: unknown }> {
  const res = await fetch(
    `/api/work/${encodeURIComponent(workId)}/decisions/${encodeURIComponent(progressId)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(answer),
    },
  );
  const text = await res.text();
  let body: unknown = {};
  if (text.trim()) {
    try {
      body = JSON.parse(text);
    } catch {
      // 非 JSON 的错误页：把原文当 `error` 交出去，别把「HTTP 500」之外的信息丢掉。
      body = { error: text.trim() };
    }
  }
  if (res.status === 401 && (body as { code?: unknown } | null)?.code === 'unauthorized') {
    markAuthRequired();
  }
  return { status: res.status, body };
}

export function markBotRead(botId: string, seq: number): Promise<MarkBotReadResult> {
  return api<MarkBotReadResult>(`/api/bots/${encodeURIComponent(botId)}/read`, {
    method: 'POST',
    body: { seq },
  });
}

export type TodoMutationAction = 'toggle' | 'start' | 'complete' | 'pending' | 'remove' | 'clear_completed' | 'clear';

export function updateThreadTodos(
  conversationId: string,
  input: { action: TodoMutationAction; id?: string },
): Promise<{ ok: true; todos: TodoItemView[] }> {
  return api<{ ok: true; todos: TodoItemView[] }>(
    `/api/threads/${encodeURIComponent(conversationId)}/todos`,
    {
      method: 'PATCH',
      body: input,
    },
  );
}

export function cancelThreadFollowUp(
  conversationId: string,
  followUpId: string,
): Promise<{ ok: true; followUp: FollowUpView; followUps: FollowUpView[] }> {
  return api<{ ok: true; followUp: FollowUpView; followUps: FollowUpView[] }>(
    `/api/threads/${encodeURIComponent(conversationId)}/followups/${encodeURIComponent(followUpId)}`,
    {
      method: 'DELETE',
    },
  );
}

export function fetchThreadBackgroundJobs(
  conversationId: string,
  status: BackgroundJobStatus | 'active' | 'all' = 'all',
): Promise<{ jobs: BackgroundJobView[] }> {
  const qs = status ? `?status=${encodeURIComponent(status)}` : '';
  return api<{ jobs: BackgroundJobView[] }>(
    `/api/threads/${encodeURIComponent(conversationId)}/bg-jobs${qs}`,
  );
}

export function fetchThreadBackgroundJobLogs(
  conversationId: string,
  jobId: string,
  opts: { offsetBytes?: number; maxBytes?: number; tail?: boolean; tailLines?: number } = {},
): Promise<BackgroundJobLogsResponse> {
  const params = new URLSearchParams();
  if (opts.offsetBytes !== undefined) params.set('offsetBytes', String(opts.offsetBytes));
  if (opts.maxBytes !== undefined) params.set('maxBytes', String(opts.maxBytes));
  if (opts.tail !== undefined) params.set('tail', opts.tail ? '1' : '0');
  if (opts.tailLines !== undefined) params.set('tailLines', String(opts.tailLines));
  const query = params.toString();
  return api<BackgroundJobLogsResponse>(
    `/api/threads/${encodeURIComponent(conversationId)}/bg-jobs/${encodeURIComponent(jobId)}/logs${query ? `?${query}` : ''}`,
  );
}

export function stopThreadBackgroundJob(
  conversationId: string,
  jobId: string,
): Promise<{ ok: true; job: BackgroundJobView; jobs: BackgroundJobView[] }> {
  return api<{ ok: true; job: BackgroundJobView; jobs: BackgroundJobView[] }>(
    `/api/threads/${encodeURIComponent(conversationId)}/bg-jobs/${encodeURIComponent(jobId)}/stop`,
    {
      method: 'POST',
    },
  );
}
