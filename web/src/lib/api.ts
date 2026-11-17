import type {
  BuiltinProviderPreset,
  EnvironmentProbeResult,
  EnvironmentScanResult,
  EnvironmentHostKeyRecord,
  MarkBotReadResult,
  McpServerInput,
  McpServerStatus,
  ProviderInput,
  ProviderProbeResult,
  ProviderSummary,
  RemoteEnvironment,
  RemoteEnvironmentInput,
  ScheduleKind,
  ScheduledTask,
  ScheduledTaskRun,
  SecretMeta,
  SecretRequestView,
  SshConfigResponse,
  StaleWorkReport,
  SystemVersionInfo,
  ThreadEntry,
  TodoItemView,
  UpdateCheckResult,
  UpgradeResult,
  UpgradeStatusResponse,
  WorkDecisionQuestionAnswer,
} from '../types';
import { continuePath } from './continue';
import { markAuthRequired } from './auth';
import {
  PROVIDER_AUTH_HEADER, PROVIDER_AUTH_PATH, type ProviderAuthDisconnect, type ProviderAuthStatus,
} from '../../../src/contracts/provider-auth';

export interface ApiOptions extends Omit<RequestInit, 'body'> {
  body?: any;
}

/**
 * 把服务端的结构化错误码挂到 `Error` 上（G-14，D152）。
 *
 * 文案仍用服务端那句（前端不重写后端能改的东西），但 `code` 让调用方能把「没配模型」和一次普通失败区分开：
 * 前者该引导去设置，后者该重试。不改 `api()` 的返回/抛出形状，老调用方不受影响。
 */
export function withErrorCode(error: Error, body: unknown, status?: number): Error {
  const code = (body as { code?: unknown } | null)?.code;
  const enriched = error as Error & { code?: string; status?: number };
  if (typeof code === 'string' && code) enriched.code = code;
  if (typeof status === 'number') enriched.status = status;
  if (status === 401 && code === 'unauthorized') {
    markAuthRequired();
  }
  return error;
}

export async function postMessage(
  botId: string,
  input: { text: string; mode?: string; threadId?: string; files?: File[] },
): Promise<{ conversationId?: string; submissionId?: string }> {
  const files = input.files ?? [];
  if (files.length === 0) {
    return api(`/api/bots/${encodeURIComponent(botId)}/messages`, {
      method: 'POST',
      body: { text: input.text, mode: input.mode, threadId: input.threadId },
    });
  }
  const form = new FormData();
  form.set('text', input.text);
  if (input.mode) form.set('mode', input.mode);
  if (input.threadId) form.set('threadId', input.threadId);
  for (const file of files) form.append('file', file, file.name);
  const res = await fetch(`/api/bots/${encodeURIComponent(botId)}/messages`, { method: 'POST', body: form });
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
  return res.json();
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

export async function api<T>(endpoint: string, options?: ApiOptions): Promise<T> {
  const res = await fetch(endpoint, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...options?.headers,
    },
    body: options?.body !== undefined ? (typeof options.body === 'string' ? options.body : JSON.stringify(options.body)) : undefined,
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

export interface ScheduleDraftPayload {
  botId?: string;
  title?: string;
  prompt?: string;
  kind?: ScheduleKind;
  cronExpr?: string;
  every?: string | number;
  everyMs?: number | null;
  at?: string | number;
  atMs?: number | null;
  timezone?: string;
  enabled?: boolean;
  deleteAfterRun?: boolean;
  /** D220：送达方式（三档）。创建不传 = `if_needed`；编辑不传 = 不改。 */
  deliver?: 'card' | 'wake' | 'if_needed';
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
 * `POST /api/tasks/:id/continue`（D146）：让同一项工作从它停下的地方接着跑。
 *
 * 路由在 `src/routes/tasks.ts:86`，body 可空——它不收指令，只是续跑；幂等在后端那条同步 `UPDATE` 上，
 * 连点两次第二次回 `already: true` 且不会开两轮，前端不用自己判重。
 *
 * 只有 `failed && failureReason === 'turn_limit'` 的行会被接，别的组合是 400（`api()` 会把 `message`
 * 抛成 `Error` 的文案）。该不该显示这个按钮由 `lib/continue.ts` 判，路由字符串也从那里拿。
 */
export async function continueTask(taskId: string): Promise<ContinueTaskResult> {
  return api<ContinueTaskResult>(continuePath(taskId), { method: 'POST' });
}

/** `GET /api/schedules`：跨 Bot 的一张总表（R-09）；传 `botId` 就只有那一个 Bot 的。 */
export function listSchedules(botId?: string): Promise<ScheduledTask[]> {
  const query = botId ? `?botId=${encodeURIComponent(botId)}` : '';
  return api<ScheduledTask[]>(`/api/schedules${query}`);
}

export function createSchedule(payload: ScheduleDraftPayload & { botId: string; title: string; prompt: string }): Promise<ScheduledTask> {
  return api<ScheduledTask>('/api/schedules', {
    method: 'POST',
    body: payload,
  });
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
  return { status: res.status, body };
}

export function updateSchedule(id: string, patch: ScheduleDraftPayload): Promise<ScheduledTask> {
  return api<ScheduledTask>(`/api/schedules/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: patch,
  });
}

export function runScheduleNow(id: string): Promise<{ ok: true; schedule: ScheduledTask; run: ScheduledTaskRun }> {
  return api(`/api/schedules/${encodeURIComponent(id)}/run`, {
    method: 'POST',
  });
}

export function cancelScheduleRun(id: string): Promise<{ ok: true; schedule: ScheduledTask; message: string }> {
  return api(`/api/schedules/${encodeURIComponent(id)}/cancel`, {
    method: 'POST',
  });
}

export function deleteSchedule(id: string): Promise<{ ok: true }> {
  return api(`/api/schedules/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
}

export function listScheduleRuns(id: string, limit = 30): Promise<ScheduledTaskRun[]> {
  return api<ScheduledTaskRun[]>(
    `/api/schedules/${encodeURIComponent(id)}/runs?limit=${encodeURIComponent(String(limit))}`,
  );
}

export function getScheduleRunEntries(id: string, runId: string): Promise<{ entries: ThreadEntry[] }> {
  return api<{ entries: ThreadEntry[] }>(
    `/api/schedules/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}/entries`,
  );
}

/**
 * 让 Bot 就这一次运行的结果跟进（S-a §2.2）：发一条和「叫醒」同文的 input 到主 DM。
 *
 * 幂等在服务端：`woken_at` 已有就不再 `submit`，重试撞上同一个 `sched-notify:<runId>` requestId。
 * 错误按现有风格抛 `Error`（`api()` 4xx/5xx 都是）：
 * - 409「这次没有送到聊天，不能跟进」（静默运行 / 卡片没写上）；
 * - 500「没能让它跟进」（投递失败，可以重试）。
 */
export function followScheduleRun(id: string, runId: string): Promise<{ followed: true }> {
  return api(`/api/schedules/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}/follow`, { method: 'POST' });
}

// ------------------------------------------------------------------ memory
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

// ------------------------------------------------------------- providers
export function listProviders(): Promise<ProviderSummary[]> {
  return api<ProviderSummary[]>('/api/providers');
}

export function listProviderPresets(): Promise<BuiltinProviderPreset[]> {
  return api<BuiltinProviderPreset[]>('/api/providers/presets');
}

export function updateProvider(id: string, input: ProviderInput): Promise<ProviderSummary> {
  return api<ProviderSummary>(`/api/providers/${encodeURIComponent(id)}`, {
    method: 'PUT',
    body: input,
  });
}

export function deleteProvider(id: string): Promise<{ ok: boolean; id: string }> {
  return api<{ ok: boolean; id: string }>(`/api/providers/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
}

function subscriptionRequest<T>(path: string, options: ApiOptions): Promise<T> {
  return api<T>(`${PROVIDER_AUTH_PATH}${path}`, {
    ...options,
    cache: 'no-store',
    credentials: 'same-origin',
    headers: { [PROVIDER_AUTH_HEADER]: '1' },
  });
}

export const subscriptionAuth = {
  session: (signal: AbortSignal) =>
    subscriptionRequest<ProviderAuthStatus>('/session', { method: 'POST', signal }),
  status: (signal: AbortSignal) =>
    subscriptionRequest<ProviderAuthStatus>('', { signal }),
  start: (newAccount: boolean, signal: AbortSignal) =>
    subscriptionRequest<ProviderAuthStatus>('/attempts', { method: 'POST', body: { newAccount }, signal }),
  callback: (id: string, callbackUrl: string, signal: AbortSignal) =>
    subscriptionRequest<ProviderAuthStatus>(`/attempts/${encodeURIComponent(id)}/callback`, {
      method: 'POST', body: { callbackUrl }, signal,
    }),
  cancel: (id: string, signal: AbortSignal) =>
    subscriptionRequest<ProviderAuthStatus>(`/attempts/${encodeURIComponent(id)}`, { method: 'DELETE', signal }),
  refreshModels: (signal: AbortSignal) =>
    subscriptionRequest<ProviderAuthStatus>('/models', { method: 'POST', signal }),
  disconnect: (signal: AbortSignal) =>
    subscriptionRequest<ProviderAuthDisconnect>('', { method: 'DELETE', signal }),
};

export function probeProvider(
  id: string,
  draft?: { api?: string; apiKey?: string; baseUrl?: string; headers?: Record<string, string> },
): Promise<ProviderProbeResult> {
  return api<ProviderProbeResult>(`/api/providers/${encodeURIComponent(id)}/probe`, {
    method: 'POST',
    body: draft,
  });
}

export interface FetchProviderModelsInput {
  providerId?: string;
  baseUrl?: string;
  apiKey?: string;
  api?: string;
  headers?: Record<string, string>;
}

export interface FetchProviderModelsResult {
  ok: boolean;
  models?: Array<{
    id: string;
    name: string;
    contextWindow?: number;
    reasoning: boolean;
    input?: ('text' | 'image')[];
    thinkingLevels?: string[];
    thinkingLevelMap?: Record<string, string | null>;
  }>;
  error?: string;
}

export function fetchProviderModels(
  input: FetchProviderModelsInput,
): Promise<FetchProviderModelsResult> {
  const url = input.providerId
    ? `/api/providers/${encodeURIComponent(input.providerId)}/fetch-models`
    : '/api/providers/fetch-models';
  return api<FetchProviderModelsResult>(url, {
    method: 'POST',
    body: input,
  });
}

// ----------------------------------------------------------- Remote Environments (SSH / pi-env)

export function listEnvironments(): Promise<RemoteEnvironment[]> {
  return api<RemoteEnvironment[]>('/api/environments');
}

export function getSshConfig(): Promise<SshConfigResponse> {
  return api<SshConfigResponse>('/api/environments/ssh-config');
}

export function upsertEnvironment(id: string, input: RemoteEnvironmentInput): Promise<RemoteEnvironment> {
  return api<RemoteEnvironment>(`/api/environments/${encodeURIComponent(id)}`, {
    method: 'PUT',
    body: input,
  });
}

export function deleteEnvironment(id: string): Promise<{ ok: boolean }> {
  return api<{ ok: boolean }>(`/api/environments/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
}

export async function scanEnvironment(id: string): Promise<EnvironmentScanResult> {
  const res = await fetch(`/api/environments/${encodeURIComponent(id)}/scan`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `扫描失败 (HTTP ${res.status})`) as Error & { code?: string };
    err.code = data.code;
    throw err;
  }
  return data as EnvironmentScanResult;
}

export async function acceptEnvironment(
  id: string,
  lines: string[],
): Promise<{ ok: boolean; hostKey?: EnvironmentHostKeyRecord }> {
  return api<{ ok: boolean; hostKey?: EnvironmentHostKeyRecord }>(
    `/api/environments/${encodeURIComponent(id)}/accept`,
    {
      method: 'POST',
      body: { lines },
    },
  );
}

export async function forgetEnvironment(id: string): Promise<{ ok: boolean }> {
  return api<{ ok: boolean }>(`/api/environments/${encodeURIComponent(id)}/forget`, {
    method: 'POST',
  });
}

export async function probeEnvironment(
  id: string,
  options?: { signal?: AbortSignal },
): Promise<EnvironmentProbeResult> {
  // 不带 autoAccept：未知主机必须人工核对指纹后走 acceptEnvironment（D139 / D231）。
  const signal = options?.signal;
  const res = await fetch(`/api/environments/${encodeURIComponent(id)}/probe`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
    signal,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    return {
      ok: false,
      error: data.error || `探测失败 (HTTP ${res.status})`,
      code: data.code,
      // 未知主机：指纹与待接受的行要带出去给确认 UI（D138），否则用户无法核对
      ...(data.hostKey ? { hostKey: data.hostKey } : {}),
    };
  }
  return {
    ok: true,
    ...data,
  };
}

export function listMcpServers(): Promise<McpServerStatus[]> {
  return api<McpServerStatus[]>('/api/mcp');
}

export function upsertMcpServer(id: string, input: McpServerInput): Promise<McpServerStatus> {
  return api<McpServerStatus>(`/api/mcp/${encodeURIComponent(id)}`, {
    method: 'PUT',
    body: input,
  });
}

export function deleteMcpServer(id: string): Promise<{ ok: boolean; id: string }> {
  return api<{ ok: boolean; id: string }>(`/api/mcp/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
}

export function testMcpServer(id: string): Promise<{ ok: boolean; status?: McpServerStatus; error?: string }> {
  return api<{ ok: boolean; status?: McpServerStatus; error?: string }>(`/api/mcp/${encodeURIComponent(id)}/test`, {
    method: 'POST',
  });
}

export function getSystemVersion(options: { signal?: AbortSignal } = {}): Promise<SystemVersionInfo> {
  // 版本/更新状态必须每次回源：关于页每次打开都要看到真实情况，不能被中间层缓存成旧的。
  return api<SystemVersionInfo>('/api/system/version', { cache: 'no-store', signal: options.signal });
}

export function getUpdateStatus(options: { force?: boolean } = {}): Promise<UpdateCheckResult> {
  // 默认走服务端缓存（成功 10min / 失败 60s）：这个请求会去远端取最新提交，每次回源都是一次 git fetch。
  // `force` 只给关于页的「检查更新」按钮用——用户主动点的时候必须看到真实结果。
  const query = options.force ? '?force=1' : '';
  return api<UpdateCheckResult>(`/api/system/update-status${query}`, { cache: 'no-store' });
}

export function triggerUpgrade(): Promise<UpgradeResult> {
  return api<UpgradeResult>('/api/system/upgrade', {
    method: 'POST',
  });
}

export function getUpgradeStatus(options: { signal?: AbortSignal } = {}): Promise<UpgradeStatusResponse> {
  return api<UpgradeStatusResponse>('/api/system/upgrade-status', {
    cache: 'no-store',
    signal: options.signal,
  });
}

/**
 * 卡住的运行行（G-31）。只在打开「设置 → 关于」时查一次：这不是轮询接口，而且后台每分钟自己扫一轮。
 * 服务端扫描失败会回 500 + `ok:false`，`api()` 会抛错——调用方要显示「查不到」，不能当成「没有」。
 */
export function getStaleWork(): Promise<StaleWorkReport> {
  return api<StaleWorkReport>('/api/system/stale-work', { cache: 'no-store' });
}

export function markBotRead(botId: string, seq: number): Promise<MarkBotReadResult> {
  return api<MarkBotReadResult>(`/api/bots/${encodeURIComponent(botId)}/read`, {
    method: 'POST',
    body: { seq },
  });
}

export function listBotSecrets(botId: string): Promise<{ secrets: SecretMeta[] }> {
  return api<{ secrets: SecretMeta[] }>(`/api/bots/${encodeURIComponent(botId)}/secrets`, {
    cache: 'no-store',
  });
}

export function putBotSecret(
  botId: string,
  name: string,
  input: { value: string; label?: string },
): Promise<{ secret: SecretMeta }> {
  return api<{ secret: SecretMeta }>(
    `/api/bots/${encodeURIComponent(botId)}/secrets/${encodeURIComponent(name)}`,
    {
      method: 'PUT',
      body: input,
    },
  );
}

export function deleteBotSecret(botId: string, name: string): Promise<{ ok: boolean; deleted: boolean }> {
  return api<{ ok: boolean; deleted: boolean }>(
    `/api/bots/${encodeURIComponent(botId)}/secrets/${encodeURIComponent(name)}`,
    {
      method: 'DELETE',
    },
  );
}

export async function submitSecretRequest(
  id: string,
  input: { value?: string; decline?: boolean },
): Promise<{ request: SecretRequestView }> {
  const res = await fetch(`/api/secret-requests/${encodeURIComponent(id)}/submit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  let data: { request?: SecretRequestView; error?: string } | undefined;
  try {
    data = (await res.json()) as { request?: SecretRequestView; error?: string };
  } catch {
    // ignore malformed or empty error payload
  }
  if (!res.ok) {
    const err = withErrorCode(new Error(data?.error || `HTTP ${res.status}`), data) as Error & {
      status?: number;
      request?: SecretRequestView;
    };
    err.status = res.status;
    if (data?.request) err.request = data.request;
    throw err;
  }
  return { request: data?.request as SecretRequestView };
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





