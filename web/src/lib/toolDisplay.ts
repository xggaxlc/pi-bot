import { t } from './i18n';

/**
 * Pure helpers for summarizing and structuring tool call input arguments (`ThreadEntry.toolArgs`)
 * for timeline previews, inline invocation panels, and the enlarged detail modal.
 */

export type ToolInputView =
  | {
      kind: 'shell';
      command: string;
      machine?: string;
      timeoutSec?: number;
      workdir?: string;
      extras: Array<{ key: string; value: string }>;
    }
  | {
      kind: 'code';
      path?: string;
      language?: string;
      code: string;
      extras: Array<{ key: string; value: string }>;
    }
  | {
      kind: 'params';
      entries: Array<{ key: string; value: string; multiline?: boolean }>;
    };

const SHELL_TOOL_NAMES = new Set(['bash', 'powershell', 'remote_bash', 'bg_job_start']);

export function isShellToolName(toolName?: string): boolean {
  return Boolean(toolName && SHELL_TOOL_NAMES.has(toolName));
}

export function hasToolArgsContent(
  toolArgs?: Record<string, unknown>,
  toolArgsChars?: number,
): boolean {
  if (toolArgs && Object.keys(toolArgs).length > 0) return true;
  return typeof toolArgsChars === 'number' && Number.isFinite(toolArgsChars) && toolArgsChars > 0;
}

/**
 * 参数还需要按需补拉（`/content`）：
 * - `toolArgsTruncated`：手里这份只是截断预览，有值但不完整（实时行就是这个形态）；
 * - `toolArgsChars > 0` 且没有 `toolArgs`：投影把大参数整段省掉了（D264）。
 *
 * 两个判据必须分开看：前者有值但**不能**当完整值展示/复制，后者连值都没有（#567 P2）。
 */
export function toolArgsNeedFetch(
  toolArgs?: Record<string, unknown>,
  toolArgsChars?: number,
  toolArgsTruncated?: boolean,
): boolean {
  if (toolArgsTruncated) return true;
  if (toolArgs && Object.keys(toolArgs).length > 0) return false;
  return typeof toolArgsChars === 'number' && Number.isFinite(toolArgsChars) && toolArgsChars > 0;
}

function formatCharsCount(chars: number): string {
  return chars.toLocaleString('en-US');
}

/**
 * 参数不完整时给用户看的一句话（`null` = 参数完整，不用提示）。
 * `unavailable`：已经补拉过但没拿到（后端也没存），要给重试入口而不是静默留空。
 */
export function toolArgsIncompleteNotice(input: {
  toolArgsChars?: number;
  toolArgsTruncated?: boolean;
  unavailable?: boolean;
}): string | null {
  const chars = input.toolArgsChars;
  const hasChars = typeof chars === 'number' && Number.isFinite(chars) && chars > 0;
  if (input.unavailable) return t('chat.toolDisplay.argsUnavailable');
  if (input.toolArgsTruncated) {
    return hasChars
      ? t('chat.toolDisplay.argsTruncated', { count: formatCharsCount(chars) })
      : t('chat.toolDisplay.argsPreviewOnly');
  }
  if (hasChars) return t('chat.toolDisplay.argsOnDemand', { count: formatCharsCount(chars) });
  return null;
}

function formatArgScalar(value: unknown): { text: string; multiline: boolean } {
  if (value === null) return { text: 'null', multiline: false };
  if (value === undefined) return { text: '', multiline: false };
  if (typeof value === 'string') {
    return { text: value, multiline: value.includes('\n') || value.length > 90 };
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return { text: String(value), multiline: false };
  }
  try {
    const json = JSON.stringify(value, null, 2);
    return { text: json, multiline: json.includes('\n') || json.length > 90 };
  } catch {
    return { text: String(value), multiline: false };
  }
}

function singleLineClip(raw: string, maxLen = 72): string {
  const compact = raw.replace(/\s+/g, ' ').trim();
  if (!compact) return '';
  return compact.length > maxLen ? `${compact.slice(0, maxLen - 1)}…` : compact;
}

function inferLanguageFromPath(filePath?: string): string | undefined {
  if (!filePath) return undefined;
  const idx = filePath.lastIndexOf('.');
  if (idx < 0 || idx === filePath.length - 1) return undefined;
  return filePath.slice(idx + 1).toLowerCase();
}

/** Concise one-line preview shown beside a tool row label so users can scan steps at a glance. */
const FILE_SUMMARY_TOOL_NAMES = new Set([
  'read',
  'read_file',
  'write',
  'edit',
  'remote_read',
  'remote_write',
  'remote_edit',
  'list_dir',
  'acp_delete',
  'acp_move',
]);

const GENERIC_WRAPPER_TITLE_RE = /^(?:Run|Call)\s+[a-z0-9_.:-]+$/i;

function summarizeSteps(steps: unknown): string {
  if (!Array.isArray(steps) || steps.length === 0) return '';
  let done = 0;
  let activeTitle = '';
  for (const raw of steps) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as { status?: unknown; title?: unknown };
    const status = typeof item.status === 'string' ? item.status.toLowerCase() : '';
    if (status === 'done' || status === 'completed') done += 1;
    if (!activeTitle && status === 'in_progress' && typeof item.title === 'string' && item.title.trim()) {
      activeTitle = item.title.trim();
    }
  }
  if (activeTitle) return t('chat.toolDisplay.stepsInProgress', { step: singleLineClip(activeTitle, 44), done, total: steps.length });
  return t('chat.toolDisplay.stepsDone', { done, total: steps.length });
}

/** Concise one-line preview shown beside a tool row label so users can scan steps at a glance. */
export function getToolInputSummary(
  toolName?: string,
  toolArgs?: Record<string, unknown>,
): string {
  if (!toolArgs || Object.keys(toolArgs).length === 0) return '';

  if (isShellToolName(toolName) && typeof toolArgs.command === 'string') {
    const cmd = singleLineClip(toolArgs.command, 68);
    if (!cmd) return '';
    const machine = typeof toolArgs.machine === 'string' && toolArgs.machine.trim() ? toolArgs.machine.trim() : '';
    return machine ? `@${machine} $ ${cmd}` : `$ ${cmd}`;
  }

  if (toolName && FILE_SUMMARY_TOOL_NAMES.has(toolName) && typeof toolArgs.path === 'string') {
    const pathText = singleLineClip(toolArgs.path, 64);
    if (!pathText) return '';
    const machine = typeof toolArgs.machine === 'string' && toolArgs.machine.trim() ? toolArgs.machine.trim() : '';
    const prefix = machine ? `@${machine} ` : '';
    const offset = typeof toolArgs.offset === 'number' && Number.isFinite(toolArgs.offset) ? toolArgs.offset : undefined;
    return offset !== undefined ? `${prefix}${pathText}:L${offset}` : `${prefix}${pathText}`;
  }

  if ((toolName === 'grep' || toolName === 'glob' || toolName === 'remote_grep' || toolName === 'remote_glob') && typeof toolArgs.pattern === 'string') {
    const pat = singleLineClip(toolArgs.pattern, 44);
    const machine = typeof toolArgs.machine === 'string' && toolArgs.machine.trim() ? toolArgs.machine.trim() : '';
    const prefix = machine ? `@${machine} ` : '';
    const scope = typeof toolArgs.path === 'string' && toolArgs.path.trim() ? ` · ${singleLineClip(toolArgs.path, 28)}` : '';
    return pat ? `${prefix}${pat}${scope}` : '';
  }

  if (toolName === 'codemode' && typeof toolArgs.code === 'string') {
    const lines = toolArgs.code.split('\n').map((l) => l.trim()).filter(Boolean);
    if (lines.length === 0) return '';
    return singleLineClip(lines[0]!, 64);
  }

  if (toolName === 'acp_run' && typeof toolArgs.agent === 'string' && typeof toolArgs.prompt === 'string') {
    const agent = singleLineClip(toolArgs.agent, 24);
    const model = typeof toolArgs.model === 'string' && toolArgs.model.trim() ? ` (${singleLineClip(toolArgs.model, 24)})` : '';
    const prompt = singleLineClip(toolArgs.prompt, 56);
    if (agent && prompt) return `${agent}${model} · ${prompt}`;
  }

  if (typeof toolArgs.continueId === 'string' && toolArgs.continueId.trim()) {
    const ref = singleLineClip(toolArgs.continueId, 16);
    const detail =
      typeof toolArgs.title === 'string' && toolArgs.title.trim()
        ? toolArgs.title
        : typeof toolArgs.spec === 'string'
          ? toolArgs.spec
          : '';
    const clipped = singleLineClip(detail, 50);
    return clipped ? `#${ref} · ${clipped}` : `#${ref}`;
  }

  if (typeof toolArgs.taskId === 'string' && toolArgs.taskId.trim()) {
    const ref = singleLineClip(toolArgs.taskId, 16);
    const detail =
      typeof toolArgs.text === 'string' && toolArgs.text.trim()
        ? toolArgs.text
        : typeof toolArgs.reason === 'string'
          ? toolArgs.reason
          : '';
    const clipped = singleLineClip(detail, 50);
    return clipped ? `#${ref} · ${clipped}` : `#${ref}`;
  }

  if (typeof toolArgs.runId === 'string' && toolArgs.runId.trim()) {
    const ref = singleLineClip(toolArgs.runId, 16);
    const detail = typeof toolArgs.reason === 'string' ? singleLineClip(toolArgs.reason, 50) : '';
    return detail ? `#${ref} · ${detail}` : `#${ref}`;
  }

  if (toolName === 'memory') {
    const scopeLabel = toolArgs.scope === 'user' ? t('chat.toolDisplay.memUser') : t('chat.toolDisplay.memBot');
    const body =
      typeof toolArgs.content === 'string' && toolArgs.content.trim()
        ? toolArgs.content
        : typeof toolArgs.oldText === 'string'
          ? toolArgs.oldText
          : '';
    const clipped = singleLineClip(body, 48);
    return clipped ? `${scopeLabel} · ${clipped}` : scopeLabel;
  }

  if (toolName === 'send_message' && typeof toolArgs.to === 'string' && toolArgs.to.trim()) {
    const target = singleLineClip(toolArgs.to, 20);
    const body = typeof toolArgs.text === 'string' ? singleLineClip(toolArgs.text, 48) : '';
    return body ? `${target} · ${body}` : target;
  }

  if (toolName === 'report_to_user') {
    if (Array.isArray(toolArgs.questions) && toolArgs.questions.length > 0) {
      return t('chat.toolDisplay.questionsCount', { count: toolArgs.questions.length });
    }
    if (Array.isArray(toolArgs.options) && toolArgs.options.length > 0) {
      return t('chat.toolDisplay.optionsCount', { count: toolArgs.options.length });
    }
    return '';
  }

  const stepsSummary = summarizeSteps(toolArgs.steps);
  if (stepsSummary) return stepsSummary;

  if (Array.isArray(toolArgs.questions) && toolArgs.questions.length > 0) {
    const first = toolArgs.questions[0] as { question?: unknown; prompt?: unknown } | undefined;
    const q = typeof first?.question === 'string' ? first.question : typeof first?.prompt === 'string' ? first.prompt : '';
    if (q.trim()) return singleLineClip(q, 64);
  }

  const rawTitle = typeof toolArgs.title === 'string' ? toolArgs.title.trim() : '';
  const hasGenericWrapperTitle = Boolean(rawTitle && GENERIC_WRAPPER_TITLE_RE.test(rawTitle));
  const preferredKeys = hasGenericWrapperTitle
    ? ['name', 'spec', 'text', 'query', 'url', 'path', 'newPath', 'command', 'reason', 'action', 'to', 'id', 'title']
    : ['title', 'name', 'spec', 'text', 'query', 'url', 'path', 'newPath', 'command', 'reason', 'action', 'to', 'id'];

  for (const key of preferredKeys) {
    const val = toolArgs[key];
    if (typeof val === 'string' && val.trim()) {
      return singleLineClip(val, 64);
    }
  }

  for (const [key, val] of Object.entries(toolArgs)) {
    if (val === undefined || val === null) continue;
    const formatted = formatArgScalar(val).text;
    const clipped = singleLineClip(formatted, 52);
    if (clipped) return `${key}: ${clipped}`;
  }
  return '';
}

/** Structured representation for rendering tool inputs inside `ToolInvocationPanel` and modal dialogs. */
export function formatToolInputView(
  toolName?: string,
  toolArgs?: Record<string, unknown>,
): ToolInputView | null {
  if (!toolArgs || Object.keys(toolArgs).length === 0) return null;

  if (isShellToolName(toolName) && typeof toolArgs.command === 'string') {
    const machine = typeof toolArgs.machine === 'string' && toolArgs.machine.trim() ? toolArgs.machine.trim() : undefined;
    const workdir = typeof toolArgs.workdir === 'string' && toolArgs.workdir.trim() ? toolArgs.workdir.trim() : undefined;
    const timeoutSec =
      typeof toolArgs.timeout === 'number' && Number.isFinite(toolArgs.timeout) && toolArgs.timeout > 0
        ? toolArgs.timeout
        : undefined;
    const extras: Array<{ key: string; value: string }> = [];
    for (const [key, val] of Object.entries(toolArgs)) {
      if (key === 'command' || key === 'machine' || key === 'timeout' || key === 'workdir') continue;
      if (val === undefined) continue;
      extras.push({ key, value: formatArgScalar(val).text });
    }
    return {
      kind: 'shell',
      command: toolArgs.command,
      machine,
      timeoutSec,
      workdir,
      extras,
    };
  }

  if ((toolName === 'write' || toolName === 'remote_write') && typeof toolArgs.content === 'string') {
    const filePath = typeof toolArgs.path === 'string' ? toolArgs.path : undefined;
    const extras: Array<{ key: string; value: string }> = [];
    for (const [key, val] of Object.entries(toolArgs)) {
      if (key === 'content' || key === 'path' || val === undefined) continue;
      extras.push({ key, value: formatArgScalar(val).text });
    }
    return {
      kind: 'code',
      path: filePath,
      language: inferLanguageFromPath(filePath),
      code: toolArgs.content,
      extras,
    };
  }

  if (toolName === 'codemode' && typeof toolArgs.code === 'string') {
    const extras: Array<{ key: string; value: string }> = [];
    for (const [key, val] of Object.entries(toolArgs)) {
      if (key === 'code' || val === undefined) continue;
      extras.push({ key, value: formatArgScalar(val).text });
    }
    return {
      kind: 'code',
      language: 'javascript',
      code: toolArgs.code,
      extras,
    };
  }

  const entries: Array<{ key: string; value: string; multiline?: boolean }> = [];
  for (const [key, val] of Object.entries(toolArgs)) {
    if (val === undefined) continue;
    const formatted = formatArgScalar(val);
    entries.push({
      key,
      value: formatted.text,
      multiline: formatted.multiline,
    });
  }
  return entries.length > 0 ? { kind: 'params', entries } : null;
}

export function formatToolArgsCopyText(
  toolName?: string,
  toolArgs?: Record<string, unknown>,
): string {
  if (!toolArgs || Object.keys(toolArgs).length === 0) return '';
  if (isShellToolName(toolName) && typeof toolArgs.command === 'string') {
    return toolArgs.command;
  }
  try {
    return JSON.stringify(toolArgs, null, 2);
  } catch {
    return String(toolArgs);
  }
}

export function formatToolCombinedCopyText(params: {
  toolName?: string;
  toolArgs?: Record<string, unknown>;
  output?: string;
}): string {
  const parts: string[] = [];
  const inputText = formatToolArgsCopyText(params.toolName, params.toolArgs);
  if (inputText) {
    parts.push(isShellToolName(params.toolName) ? `$ ${inputText}` : `${t('chat.toolDisplay.copyInputPrefix')}${inputText}`);
  }
  if (params.output?.trim()) {
    parts.push(parts.length > 0 ? `${t('chat.toolDisplay.copyOutputPrefix')}${params.output}` : params.output);
  }
  return parts.join('\n\n');
}
