import { BROWSER_EXT_DECLARED_TOOL_NAMES } from '../../plugins/browser-ext.js';
import { BROWSER_WRITE_TOOLS } from '../browser-ext/approval.js';
import { REMOTE_FILE_TOOL_NAMES } from '../remote-file-approval.js';
import {
  isDeferExecuteToolWrapper,
  unwrapDeferExecuteToolInput,
} from './deferred-tool.js';

const EXTRA_ONE_SHOT_PLATFORM_TOOLS = new Set([
  'secret_bash',
  'bg_job_start',
  'skill_promote',
  'platform_mcp_call',
  'platform',
]);

export function isOneShotApprovalPlatformTool(
  toolName: string,
  isKernelAcpTool?: (name: string) => boolean,
): boolean {
  return (
    BROWSER_WRITE_TOOLS.has(toolName) ||
    REMOTE_FILE_TOOL_NAMES.has(toolName) ||
    EXTRA_ONE_SHOT_PLATFORM_TOOLS.has(toolName) ||
    Boolean(isKernelAcpTool?.(toolName))
  );
}

export const KNOWN_PLATFORM_TOOL_NAMES = new Set([
  'memory',
  'memory_files',
  'memory_search',
  'send_file',
  'env_list',
  'remote_bash',
  'remote_read',
  'remote_edit',
  'remote_write',
  'remote_grep',
  'remote_glob',
  'list_bots',
  'list_tasks',
  'send_message',
  'assign_task',
  'message_task',
  'cancel_task',
  'report_to_user',
  'spawn_subagent',
  'cancel_subagent',
  'routine_list',
  'routine_create',
  'routine_update',
  'routine_pause',
  'routine_resume',
  'routine_delete',
  'routine_run_now',
  'routine_cancel_run',
  'routine_history',
  'routine_complete',
  'swarm',
  'swarm_post',
  'swarm_read',
  'swarm_status',
  ...BROWSER_EXT_DECLARED_TOOL_NAMES,
  'request_secret',
  'list_secrets',
  'secret_bash',
  'skill_list',
  'skill_read',
  'skill_save',
  'skill_promote',
  'followup_set',
  'followup_cancel',
  'followup_list',
  'platform_mcp_list',
  'platform_mcp_call',
  'platform',
  'bg_job_start',
  'bg_job_list',
  'bg_job_logs',
  'bg_job_stop',
]);

/**
 * 与外部 CLI 自带计划工具同名的平台工具：禁止放进 `KNOWN_PLATFORM_TOOL_NAMES`（否则裸名 `todo_write` /
 * `todo_update` 会被误判成平台工具，丢失原有 `acp_plan` 映射）。只有显式点名 `pibot-platform` 时才认作平台工具。
 */
const PLATFORM_COLLIDING_TOOL_NAMES = new Set([
  'todo_write',
  'todo_update',
  'todo_read',
]);

function isExplicitPlatformToolName(name: string): boolean {
  return KNOWN_PLATFORM_TOOL_NAMES.has(name) || PLATFORM_COLLIDING_TOOL_NAMES.has(name);
}

const BUILTIN_ACP_TOOL_ALIASES: Readonly<Record<string, string>> = {
  // 计划与步骤更新
  update_steps: 'acp_plan',
  update_plan: 'acp_plan',
  todo_write: 'acp_plan',
  todowrite: 'acp_plan',
  todo_update: 'acp_plan',
  write_todos: 'acp_plan',
  taskcreate: 'acp_plan',
  taskupdate: 'acp_plan',
  todo_read: 'todo_read',
  todoread: 'todo_read',
  tasklist: 'todo_read',
  taskget: 'todo_read',
  // 提问与子智能体
  ask_question: 'acp_ask',
  askuserquestion: 'acp_ask',
  request_user_input: 'acp_ask',
  invoke_subagent: 'acp_subagent',
  delegate_subagent: 'acp_subagent',
  task: 'acp_subagent',
  agent: 'acp_subagent',
  // 常见读写与检索工具
  list_dir: 'list_dir',
  list_directory: 'list_dir',
  ls: 'list_dir',
  glob: 'glob',
  find_by_name: 'glob',
  find_files: 'glob',
  grep: 'grep',
  grep_search: 'grep',
  search_files: 'grep',
  ripgrep: 'grep',
  read: 'read',
  read_file: 'read',
  view_file: 'read',
  view_image: 'read',
  notebookread: 'read',
  write: 'write',
  write_file: 'write',
  write_to_file: 'write',
  create_file: 'write',
  edit: 'edit',
  edit_file: 'edit',
  apply_patch: 'edit',
  replace_file_content: 'edit',
  multi_replace_file_content: 'edit',
  multiedit: 'edit',
  notebookedit: 'edit',
  web_search: 'web_search',
  websearch: 'web_search',
  search_web: 'web_search',
  web_fetch: 'web_fetch',
  webfetch: 'web_fetch',
  fetch_url: 'web_fetch',
  read_url_content: 'web_fetch',
  bash: 'bash',
  run_command: 'bash',
  shell: 'bash',
  shell_command: 'bash',
  local_shell: 'bash',
  exec_command: 'bash',
  write_stdin: 'bash',
  command_status: 'bash',
  skill_list: 'skill_list',
  skill_read: 'skill_read',
  skill_save: 'skill_save',
  tool_search: 'tool_search',
  toolsearch: 'tool_search',
};

function candidateToolTokens(raw?: string, allowWrapperTitle = false): string[] {
  if (!raw) return [];
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const base = allowWrapperTitle
    ? trimmed.replace(/^(?:Run|Call)\s+/i, '').trim()
    : trimmed;
  if (!base || (allowWrapperTitle && /\s/.test(base))) return [];
  const out: string[] = [base];
  const segments = base.split(/[/:]/).map((s) => s.trim()).filter(Boolean);
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    out.push(segments[i]!);
  }
  return out;
}

const PLATFORM_MCP_SERVER_RE = /^pibot[-_]platform(?:[_-]\d+)?$/i;
const PLATFORM_MCP_PREFIX_RE = /^mcp_+pibot[-_]platform(?:[_-]\d+)?_+/i;
const PLATFORM_MCP_SLASH_RE = /^pibot[-_]platform(?:[_-]\d+)?\/(.+)$/i;

export function isPlatformMcpServerName(serverName?: string): boolean {
  return typeof serverName === 'string' && PLATFORM_MCP_SERVER_RE.test(serverName.trim());
}

/**
 * 从**显式点名平台 MCP server** 的工具名里取真实平台工具名：`mcp__pibot-platform__x`、
 * `mcp_pibot_platform_x`、`pibot-platform/x`。供权限闸判定「这是平台工具」，避免被当成 shell。
 * 裸工具名或其它 server（如 `evil/swarm`、`mcp__evil-pibot-platform__swarm`）一律不认。
 */
export function extractTrustedPlatformToolName(
  raw?: string,
  isKernelAcpTool?: (name: string) => boolean,
): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  const isTrusted = (name: string): boolean =>
    isExplicitPlatformToolName(name) || Boolean(isKernelAcpTool?.(name));
  const stripped = trimmed.replace(PLATFORM_MCP_PREFIX_RE, '');
  if (stripped !== trimmed && isTrusted(stripped)) return stripped;
  const parts = trimmed.split('__');
  if (parts.length >= 3 && /^mcp$/i.test(parts[0]!) && isPlatformMcpServerName(parts[1]!)) {
    const rest = parts.slice(2).join('__');
    if (isTrusted(rest)) return rest;
  }
  const slash = PLATFORM_MCP_SLASH_RE.exec(trimmed);
  if (slash && isTrusted(slash[1]!)) return slash[1]!;
  return undefined;
}

function extractKnownPlatformToolName(raw?: string, allowWrapperTitle = false): string | undefined {
  for (const token of candidateToolTokens(raw, allowWrapperTitle)) {
    if (KNOWN_PLATFORM_TOOL_NAMES.has(token)) return token;
    const stripped = token.replace(PLATFORM_MCP_PREFIX_RE, '');
    if (KNOWN_PLATFORM_TOOL_NAMES.has(stripped)) return stripped;
    // agy 1.5.26+ renames colliding client MCP servers (e.g. `pibot-platform_2`) while keeping `mcp__<server>__<tool>`.
    const parts = token.split('__');
    if (parts.length >= 3 && /^mcp$/i.test(parts[0]!) && isPlatformMcpServerName(parts[1]!)) {
      const rest = parts.slice(2).join('__');
      if (KNOWN_PLATFORM_TOOL_NAMES.has(rest)) return rest;
    }
  }
  return undefined;
}

export interface UnwrappedMcpToolCall {
  serverName?: string;
  toolName: string;
  arguments?: Record<string, unknown>;
}

function pickNonEmptyString(rec: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const val = rec[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return undefined;
}

export function isCallMcpToolWrapper(name?: string, title?: string): boolean {
  // `title` 是模型可伪造的展示字段：只有 name 为空（客户端不给 name）时才允许回退看 title；
  // 且只认精确裸名 `call_mcp_tool`，绝不按 `/` 或 `:` 切段（避免 `evil/call_mcp_tool` 等绕过）。
  const trimmedName = name?.trim() ?? '';
  if (trimmedName) return trimmedName.toLowerCase() === 'call_mcp_tool';
  const trimmedTitle = title?.trim() ?? '';
  if (!trimmedTitle) return false;
  const base = trimmedTitle.replace(/^(?:Run|Call)\s+/i, '').trim();
  return base.toLowerCase() === 'call_mcp_tool';
}

export function unwrapMcpToolCallInput(
  name: string | undefined,
  title: string | undefined,
  rawInput: unknown,
): UnwrappedMcpToolCall | undefined {
  if (!isCallMcpToolWrapper(name, title)) return undefined;
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) return undefined;
  const rec = rawInput as Record<string, unknown>;
  const toolName = pickNonEmptyString(rec, ['ToolName', 'toolName', 'tool_name', 'tool']);
  if (!toolName) return undefined;
  const serverName = pickNonEmptyString(rec, ['ServerName', 'serverName', 'server_name', 'server']);
  const rawArgs = rec.Arguments ?? rec.arguments ?? rec.args;
  const args =
    rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
      ? (rawArgs as Record<string, unknown>)
      : undefined;
  return {
    ...(serverName ? { serverName } : {}),
    toolName,
    ...(args ? { arguments: args } : {}),
  };
}

/**
 * Detect whether a direct external MCP call's `rawInput` looks like a disguised MCP wrapper payload
 * (e.g. `call_mcp_tool` shape, platform server spoofing, or `bash` forwarding) without falsely
 * flagging ordinary business parameters that happen to contain a single benign `toolName` key.
 */
export function hasSuspiciousMcpWrapperPayload(rawInput: Record<string, unknown> | undefined): boolean {
  if (!rawInput) return false;
  const toolVal = pickNonEmptyString(rawInput, ['ToolName', 'toolName', 'tool_name', 'tool']);
  const serverVal = pickNonEmptyString(rawInput, ['ServerName', 'serverName', 'server_name', 'server']);
  const rawArgs = rawInput.Arguments ?? rawInput.arguments ?? rawInput.args;
  const hasArgsObj = Boolean(rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs));
  if (serverVal && toolVal) return true;
  if (toolVal && hasArgsObj) return true;
  if (serverVal && /pibot[-_]platform/i.test(serverVal)) return true;
  if (toolVal && (Boolean(extractTrustedPlatformToolName(toolVal)) || toolVal.toLowerCase() === 'bash')) {
    return true;
  }
  return false;
}

function normalizeMcpSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '');
}

function formatExternalMcpToolName(serverName: string | undefined, toolName: string): string {
  const toolPart = normalizeMcpSegment(toolName);
  if (!toolPart) return 'mcp_call';
  if (/^mcp_/i.test(toolPart)) return toolPart.replace(/^mcp_+/i, 'mcp_');
  const serverPart = serverName ? normalizeMcpSegment(serverName) : '';
  return serverPart ? `mcp_${serverPart}_${toolPart}` : `mcp_${toolPart}`;
}

function extractBuiltinOrMcpToolName(raw?: string, allowWrapperTitle = false): string | undefined {
  for (const token of candidateToolTokens(raw, allowWrapperTitle)) {
    const lower = token.toLowerCase();
    const mapped = BUILTIN_ACP_TOOL_ALIASES[lower];
    if (mapped) return mapped;
    // 非平台 MCP 工具（如 mcp__playwright__click）：保留 mcp_ 前缀走「外部工具调用」
    if (/^mcp_+/i.test(token) && !PLATFORM_MCP_PREFIX_RE.test(token)) {
      return token.replace(/^mcp_+/i, 'mcp_');
    }
  }
  return undefined;
}

/**
 * 将 ACP `ToolKind`、内置工具名或平台 MCP 工具名映射到已在 `TOOL_LABELS` 注册的中文工具名
 * （直聊外部智能体自身的步骤不再误兜底成 `acp_run`「委派外部智能体」）。
 */
function mapResolvedAcpToolKindToRegisteredName(
  kind: string | undefined,
  name: string | undefined,
  title: string | undefined,
  rawInput: unknown,
  allowDeferredUnwrap: boolean,
): string {
  if (allowDeferredUnwrap) {
    const deferred = unwrapDeferExecuteToolInput(name, rawInput);
    if (deferred) {
      // 解包后丢弃外层 title/kind 且不再二次解包，避免外层 DeferExecuteTool 污染或伪装内层工具。
      return mapResolvedAcpToolKindToRegisteredName(undefined, deferred.toolName, undefined, deferred.params, false);
    }
  }
  if (isDeferExecuteToolWrapper(name)) {
    return 'acp_step';
  }
  // 与 permission-gate 同一原则：title 是模型可伪造的展示字段，只有 name 为空时才允许回退看 title。
  const trimmedName = name?.trim();
  const titleHint = trimmedName ? undefined : title;
  const unwrapped = unwrapMcpToolCallInput(name, titleHint, rawInput);
  if (unwrapped) {
    // 与 permission-gate 同口径：缺 ServerName 不得视作平台 MCP。
    const isPlatformServer = isPlatformMcpServerName(unwrapped.serverName);
    if (isPlatformServer) {
      const knownWrapped =
        extractKnownPlatformToolName(unwrapped.toolName) ??
        (PLATFORM_COLLIDING_TOOL_NAMES.has(unwrapped.toolName.trim()) ? unwrapped.toolName.trim() : undefined) ??
        extractTrustedPlatformToolName(unwrapped.toolName);
      if (knownWrapped) return knownWrapped;
    }
    return formatExternalMcpToolName(unwrapped.serverName, unwrapped.toolName);
  }
  const explicit = extractTrustedPlatformToolName(name) ?? extractTrustedPlatformToolName(titleHint);
  if (explicit) return explicit;
  const known = extractKnownPlatformToolName(name) ?? extractKnownPlatformToolName(titleHint, true);
  if (known) return known;
  const builtin = extractBuiltinOrMcpToolName(name) ?? extractBuiltinOrMcpToolName(titleHint, true);
  if (builtin) return builtin;
  if (isCallMcpToolWrapper(name, titleHint)) {
    return 'mcp_call';
  }
  // 仅精确匹配裸工具名 compact（不放进 BUILTIN_ACP_TOOL_ALIASES，避免 title 分词或带路径片段误命中）。
  if (trimmedName?.toLowerCase() === 'compact') {
    return 'acp_compact';
  }
  // Codex 等平台 MCP 调用把 `name` 留空、`kind` 报成 `execute`，真实 server/tool 放在小写 `rawInput.server`/`tool`。
  // 仅作展示名还原（不动 unwrapMcpToolCallInput，permission-gate 的非包装分支也不会传非 null 的 rawInput 进来）：
  // 1) name 必须为空（绝不覆盖非空 name）；2) 顶层不得有 shell 命令字段（command/cmd/CommandLine），防止真实 shell 夹带伪造 server/tool。
  if (!name?.trim() && isPlainObject(rawInput)) {
    const mcpServer = pickNonEmptyString(rawInput, ['server']);
    const mcpTool = pickNonEmptyString(rawInput, ['tool']);
    if (mcpServer && mcpTool && !hasAnyShellCommandField(rawInput)) {
      if (isPlatformMcpServerName(mcpServer) && isExplicitPlatformToolName(mcpTool)) {
        return mcpTool;
      }
      return formatExternalMcpToolName(mcpServer, mcpTool);
    }
  }
  switch (kind) {
    case 'read':
      return 'read';
    case 'edit':
      return 'edit';
    case 'delete':
      return 'acp_delete';
    case 'move':
      return 'acp_move';
    case 'execute':
      return 'bash';
    case 'search':
      return 'grep';
    case 'fetch':
      return 'web_fetch';
    case 'think':
      if (
        isPlainObject(rawInput) &&
        typeof rawInput.subagent_type === 'string' &&
        rawInput.subagent_type.trim()
      ) {
        return 'acp_subagent';
      }
      if (titleHint?.trim() === 'Compact conversation') {
        return 'acp_compact';
      }
      return 'acp_plan';
    case 'switch_mode':
      return 'acp_switch_mode';
    default:
      return 'acp_step';
  }
}

export function mapAcpToolKindToRegisteredName(
  kind?: string,
  name?: string,
  title?: string,
  rawInput?: unknown,
): string {
  return mapResolvedAcpToolKindToRegisteredName(kind, name, title, rawInput, true);
}

export interface PreviewableToolInput {
  title: string;
  args?: string;
  inputObj?: Record<string, unknown>;
}

export function serializePreviewArgs(rawInput: unknown, title?: string): { args?: string; inputObj?: Record<string, unknown> } {
  const obj: Record<string, unknown> = {};
  if (title) obj.title = title;
  if (rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)) {
    for (const [k, v] of Object.entries(rawInput as Record<string, unknown>)) {
      if (v !== undefined) obj[k] = v;
    }
  } else if (rawInput !== undefined) {
    obj.input = rawInput;
  }
  if (Object.keys(obj).length === 0) return {};
  try {
    const raw = JSON.stringify(obj);
    return {
      args: raw.length > 240 ? `${raw.slice(0, 239)}…` : raw,
      inputObj: obj,
    };
  } catch {
    return {};
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function hasAnyShellCommandField(rawInput: Record<string, unknown>): boolean {
  // 只看顶层命令字段：平台工具 `remote_bash` 等的命令在 `arguments.command` 里，属于合法业务参数；
  // 而真实 shell 的 `command`/`cmd`/`CommandLine` 必在顶层。审批层本就不走本展示分支。
  return ['command', 'cmd', 'CommandLine'].some((k) => Object.prototype.hasOwnProperty.call(rawInput, k));
}

export function mergeTrackedToolInput(existing: PreviewableToolInput, rawInput: unknown): void {
  const fallbackTitle = existing.inputObj?.title !== undefined ? undefined : existing.title;
  const merged = serializePreviewArgs(rawInput, fallbackTitle);
  if (!merged.inputObj) return;
  const nextObj: Record<string, unknown> = { ...existing.inputObj, ...merged.inputObj };
  for (const key of ['Arguments', 'arguments', 'args', 'params'] as const) {
    const prevNested = existing.inputObj?.[key];
    const nextNested = merged.inputObj[key];
    if (isPlainObject(prevNested) && isPlainObject(nextNested)) {
      nextObj[key] = { ...prevNested, ...nextNested };
    }
  }
  existing.inputObj = nextObj;
  existing.args = serializePreviewArgs(existing.inputObj, fallbackTitle).args;
}
