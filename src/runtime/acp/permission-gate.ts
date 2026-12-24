import type {
  RequestPermissionRequest,
  RequestPermissionResponse,
} from '@agentclientprotocol/sdk/unstable';
import type { AcpPermissionMode } from '../../contracts/acp.js';
import { loadAcpConfig } from '../../domain/acp-config.js';
import { createLogger } from '../../log.js';
import type { AcpBridgeSessionKind } from '../acp-platform-bridge.js';
import { isProtectedSecretsTarget } from '../approval-helpers.js';
import type { PluginServices } from '../services.js';
import {
  mergeShellFieldScans,
  unwrapDeferExecuteToolInput,
  type ShellFieldScan,
  type UnwrappedDeferExecuteToolCall,
} from './deferred-tool.js';
import {
  extractAcpToolMetaName,
  selectAllowPermissionOutcome,
  selectPermissionOutcome,
  selectRejectPermissionOutcome,
} from './protocol-options.js';
import {
  extractTrustedPlatformToolName,
  hasSuspiciousMcpWrapperPayload,
  isCallMcpToolWrapper,
  isOneShotApprovalPlatformTool,
  isPlatformMcpServerName,
  mapAcpToolKindToRegisteredName,
  unwrapMcpToolCallInput,
  type UnwrappedMcpToolCall,
} from './tool-mapping.js';
import {
  collectSecretsCheckCandidates,
  collectToolPathStrings,
  extractPaths,
  EDIT_TOOL_KINDS,
  resolveToolPathOwnership,
  WRITE_LIKE_TOOL_KINDS,
  type ToolPathOwnership,
} from './tool-paths.js';

const DEFAULT_APPROVAL_WAIT_MS = 5 * 60 * 1000;
const FALLBACK_POLL_MS = 250;

const log = createLogger('acp-permission-gate');

/** How deep `command` / `cmd` keys are looked for in nested argument objects (same bound as the secrets scan). */
const SHELL_SCAN_MAX_DEPTH = 5;

/**
 * `workspace_edits`: auto-allow only a *native* file-edit call whose every target canonicalises inside the cwd, and
 * only when that cwd is a real workspace (not `/`, the home directory or an ancestor of the data directory —
 * `cwdIsNarrow`, see `isBroadWorkspaceRoot`). Platform tools / MCP wrappers / shell-signal calls never qualify — their
 * `kind` and path args are self-reported.
 */
function isAutoAllowedWorkspaceEdit(
  info: PermissionToolInfo,
  mapped: MappedToolCall,
  ownership: Extract<ToolPathOwnership, { status: 'resolved' }>,
): boolean {
  if (!EDIT_TOOL_KINDS.has(info.effectiveKind)) return false;
  if (info.isTrustedOrWrapper || info.unwrappedMcp || info.unwrappedDeferred) return false;
  if (info.unexpectedPlatformShell || info.hasNonPlatformShellSignal || info.hasWrapperShellAnomaly) return false;
  if (mapped.evalTool !== 'write' || mapped.forceAsk) return false;
  return ownership.paths.length > 0 && ownership.insideCwd && ownership.cwdIsNarrow;
}

export interface AcpPermissionGateInput {
  services: PluginServices;
  botId: string;
  agentId: string;
  conversationId: string;
  cwd: string;
  sessionKind: AcpBridgeSessionKind;
  customAcpPath?: string;
  signal?: AbortSignal;
  approvalWaitMs?: number;
  /**
   * The turn runs as a managed background job (`background` / `waitSec` of `acp_run`): nobody is watching the
   * conversation, so every `ask` that would open an approval card is refused instead (fail-closed) and audited.
   * `allow` / `deny` verdicts still behave exactly as in a synchronous turn, and the secrets-directory check
   * stays ahead of everything.
   */
  background?: boolean;
  /** Called with the display tool name of each auto-refused `ask`, so the caller can append a job-log line. */
  onBackgroundDeny?: (displayTool: string) => void;
  /**
   * Called with the display tool name of each policy refusal (`evaluateCall` deny / isolated secrets target).
   * Kept apart from `onBackgroundDeny`: a policy denial is not "nobody is watching", and logging it as such lies.
   */
  onPolicyDeny?: (displayTool: string) => void;
  /** Called only after interactive user approval succeeds for a trusted platform MCP tool. */
  onPlatformToolApproved?: (tool: string, args: Record<string, unknown>, meta?: { approvalId?: string }) => void;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function pickString(rec: Record<string, unknown> | undefined, keys: readonly string[]): string {
  if (!rec) return '';
  for (const key of keys) {
    const val = rec[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return '';
}

const MEMORY_FILES_COMMANDS = new Set(['view', 'create', 'str_replace', 'insert', 'delete', 'rename']);
const VALID_EXTERNAL_MCP_SERVER_RE = /^[a-zA-Z0-9._-]+$/;
const DIRECT_EXTERNAL_MCP_RE = /^mcp__([a-zA-Z0-9._-]+)__([a-zA-Z0-9._-]+)$/;
const PLATFORM_SPOOF_SERVER_RE = /pibot[-_]platform/i;
const NESTED_ARGS_KEYS = ['Arguments', 'arguments', 'args'] as const;
const TOOL_KIND_SEVERITY: Readonly<Record<string, number>> = {
  execute: 4,
  edit: 3,
  delete: 3,
  move: 3,
  fetch: 2,
  read: 1,
  search: 1,
  think: 0,
  switch_mode: 0,
};

function scanShellFields(root: Record<string, unknown> | undefined): ShellFieldScan {
  const commands: string[] = [];
  const seen = new Set<object>();
  let hasCommandKey = false;
  let hasCmdKey = false;
  let hasNestedShellKey = false;
  let hasNonStringShellValue = false;

  const visit = (rec: Record<string, unknown>, depth: number) => {
    if (depth > SHELL_SCAN_MAX_DEPTH || seen.has(rec)) return;
    seen.add(rec);
    for (const key of ['command', 'cmd'] as const) {
      if (!Object.prototype.hasOwnProperty.call(rec, key)) continue;
      const val = rec[key];
      if (val === undefined || val === null) continue;
      if (key === 'command') hasCommandKey = true;
      else hasCmdKey = true;
      if (depth > 0) hasNestedShellKey = true;
      if (typeof val === 'string') {
        const trimmed = val.trim();
        if (trimmed) commands.push(trimmed);
        else hasNonStringShellValue = true;
      } else {
        hasNonStringShellValue = true;
      }
    }
    for (const nestedKey of NESTED_ARGS_KEYS) {
      const nested = asRecord(rec[nestedKey]);
      if (nested) visit(nested, depth + 1);
    }
  };

  if (root) visit(root, 0);
  const distinct = new Set(commands);
  const command = commands.length > 0 ? commands[commands.length - 1]! : '';
  return {
    command,
    commands,
    hasCommandKey,
    hasCmdKey,
    hasNestedShellKey,
    hasNonStringShellValue,
    suspicious: distinct.size > 1 || hasNonStringShellValue,
  };
}

function hasUnexpectedPlatformShellField(
  platformTool: string,
  outer: ShellFieldScan,
  inner: ShellFieldScan | undefined,
  effectiveArgs: Record<string, unknown> | undefined,
): boolean {
  if (platformTool === 'remote_bash' || platformTool === 'secret_bash') {
    const nestedInsideArgs = inner ? inner.hasNestedShellKey : outer.hasNestedShellKey;
    return outer.hasCmdKey || outer.suspicious || nestedInsideArgs;
  }
  if (platformTool === 'memory_files') {
    const nestedInsideArgs = inner ? inner.hasNestedShellKey : outer.hasNestedShellKey;
    if (
      outer.hasCmdKey ||
      outer.suspicious ||
      nestedInsideArgs ||
      outer.commands.some((cmd) => !MEMORY_FILES_COMMANDS.has(cmd.toLowerCase()))
    ) {
      return true;
    }
    if (effectiveArgs && Object.prototype.hasOwnProperty.call(effectiveArgs, 'command')) {
      const cmdVal = effectiveArgs.command;
      if (cmdVal !== undefined && cmdVal !== null) {
        if (typeof cmdVal !== 'string' || !MEMORY_FILES_COMMANDS.has(cmdVal.trim().toLowerCase())) {
          return true;
        }
      }
    }
    return false;
  }
  return outer.hasCommandKey || outer.hasCmdKey || outer.hasNonStringShellValue;
}

function isSpoofableNonBuiltinName(rawName: string): boolean {
  if (!rawName) return false;
  const lower = rawName.toLowerCase();
  return /^mcp_+/i.test(rawName) || lower.includes('call_mcp_tool') || lower.includes('deferexecutetool');
}

interface MappedToolCall {
  evalTool: string;
  evalArgs: Record<string, unknown>;
  displayTool: string;
  displayArgs: Record<string, unknown>;
  displayReason: string;
  forceAsk?: boolean;
}

interface PermissionToolInfo {
  rawName: string;
  rawKind: string;
  title: string;
  titleHint: string | undefined;
  rawInput: Record<string, unknown> | undefined;
  unwrappedDeferred: UnwrappedDeferExecuteToolCall | undefined;
  hasWrapperShellAnomaly: boolean;
  unwrappedMcp: UnwrappedMcpToolCall | undefined;
  directPlatformTool: string | undefined;
  trustedPlatformTool: string | undefined;
  isTrustedOrWrapper: boolean;
  inferredKind: string;
  effectiveKind: string;
  canBypassThink: boolean;
  outerShell: ShellFieldScan;
  innerShell: ShellFieldScan | undefined;
  unexpectedPlatformShell: boolean;
  hasNonPlatformShellSignal: boolean;
}

function inferToolKindFromName(rawName: string): string {
  if (!rawName) return '';
  const registered = mapAcpToolKindToRegisteredName(undefined, rawName);
  switch (registered) {
    case 'bash':
      return 'execute';
    case 'read':
    case 'list_dir':
    case 'glob':
    case 'grep':
    case 'todo_read':
    case 'skill_list':
    case 'skill_read':
    case 'tool_search':
      return 'read';
    case 'write':
    case 'edit':
      return 'edit';
    case 'web_fetch':
    case 'web_search':
      return 'fetch';
    case 'acp_plan':
      return 'think';
    default:
      return '';
  }
}

function resolvePermissionToolInfo(toolCall: RequestPermissionRequest['toolCall']): PermissionToolInfo {
  const rawKind = typeof toolCall?.kind === 'string' ? toolCall.kind : '';
  const title = typeof toolCall?.title === 'string' && toolCall.title.trim() ? toolCall.title.trim() : '';
  const topName =
    typeof (toolCall as { name?: unknown } | undefined)?.name === 'string'
      ? String((toolCall as { name?: unknown }).name).trim()
      : '';
  const outerRawName =
    topName || extractAcpToolMetaName((toolCall as { _meta?: unknown } | undefined)?._meta) || '';
  const outerRawInput = asRecord(toolCall?.rawInput);
  const unwrappedDeferred = unwrapDeferExecuteToolInput(outerRawName, outerRawInput);
  const rawName = unwrappedDeferred ? unwrappedDeferred.toolName : outerRawName;
  const rawInput = unwrappedDeferred ? unwrappedDeferred.params : outerRawInput;
  // title 是模型可伪造的展示字段：只有原始 rawName 为空（含纯空白）时才允许回退看 title；DeferExecuteTool 解包后绝不看外层 title。
  const titleHint = outerRawName || unwrappedDeferred ? undefined : title;
  const isWrapperCall = isCallMcpToolWrapper(rawName, titleHint);
  const unwrappedMcp = unwrapMcpToolCallInput(rawName, titleHint, rawInput);
  // 有些客户端不经 `call_mcp_tool` 包装，直接把平台 MCP 工具名（`mcp__pibot-platform__x`、`pibot-platform/x`）
  // 放在 name 里；也有客户端把 name 留空、把工具名放在 title 里。rawName 非空但不可信时必须继续按原兜底评估。
  const directPlatformTool = unwrappedMcp
    ? undefined
    : extractTrustedPlatformToolName(rawName) ?? extractTrustedPlatformToolName(titleHint);
  const isTrustedOrWrapper = isWrapperCall || Boolean(directPlatformTool);
  const inferredKind = inferToolKindFromName(rawName || titleHint || '');

  const wrapperShell = unwrappedDeferred ? scanShellFields(outerRawInput) : undefined;
  const hasWrapperShellAnomaly = Boolean(
    wrapperShell &&
      (wrapperShell.hasCommandKey || wrapperShell.hasCmdKey || wrapperShell.hasNestedShellKey || wrapperShell.hasNonStringShellValue),
  );
  const baseOuterShell = scanShellFields(rawInput);
  const outerShell = wrapperShell ? mergeShellFieldScans(baseOuterShell, wrapperShell) : baseOuterShell;
  const innerShell = unwrappedMcp ? scanShellFields(unwrappedMcp.arguments) : undefined;
  const wrappedMappedTool = unwrappedMcp
    ? mapAcpToolKindToRegisteredName(undefined, rawName, titleHint, rawInput)
    : undefined;
  const trustedPlatformTool =
    unwrappedMcp &&
    isPlatformMcpServerName(unwrappedMcp.serverName) &&
    wrappedMappedTool &&
    !wrappedMappedTool.startsWith('mcp_') &&
    wrappedMappedTool !== 'acp_step'
      ? wrappedMappedTool
      : directPlatformTool;
  const effectiveArgs = unwrappedMcp?.arguments ?? rawInput;
  const unexpectedPlatformShell = trustedPlatformTool
    ? hasWrapperShellAnomaly || hasUnexpectedPlatformShellField(trustedPlatformTool, outerShell, innerShell, effectiveArgs)
    : false;
  const hasNonPlatformShellSignal =
    !trustedPlatformTool &&
    (hasWrapperShellAnomaly || outerShell.hasCommandKey || outerShell.hasCmdKey || outerShell.hasNonStringShellValue);

  let effectiveKind = '';
  if (unexpectedPlatformShell || hasNonPlatformShellSignal) {
    effectiveKind = 'execute';
  } else if (isTrustedOrWrapper) {
    // 平台工具 / MCP 包装调用一律忽略客户端自报的 kind，交由 evaluateCall 按真名评估。
    effectiveKind = '';
  } else if (inferredKind) {
    if (!rawKind || rawKind === 'other' || inferredKind === rawKind) {
      effectiveKind = inferredKind;
    } else {
      // 名实冲突时按更严格（高危）的一侧 fail-closed，禁止用 kind='read'/'think' 降级 bash/write/fetch。
      const inferredRank = TOOL_KIND_SEVERITY[inferredKind] ?? -1;
      const claimedRank = TOOL_KIND_SEVERITY[rawKind] ?? -1;
      effectiveKind = inferredRank >= claimedRank ? inferredKind : rawKind;
    }
  } else if (rawKind && rawKind !== 'other') {
    effectiveKind = unwrappedDeferred || isSpoofableNonBuiltinName(rawName) ? '' : rawKind;
  }

  // kind='think' 免 evaluateCall 直放仅限普通非平台/非包装/无 shell 信号且工具名本身是计划类或无工具名的场景。
  const canBypassThink =
    effectiveKind === 'think' &&
    !isTrustedOrWrapper &&
    !unexpectedPlatformShell &&
    !hasNonPlatformShellSignal &&
    (inferredKind === 'think' || (!rawName && !unwrappedDeferred));

  return {
    rawName,
    rawKind,
    title,
    titleHint,
    rawInput,
    unwrappedDeferred,
    hasWrapperShellAnomaly,
    unwrappedMcp,
    directPlatformTool,
    trustedPlatformTool,
    isTrustedOrWrapper,
    inferredKind,
    effectiveKind,
    canBypassThink,
    outerShell,
    innerShell,
    unexpectedPlatformShell,
    hasNonPlatformShellSignal,
  };
}

function mapAcpPermissionToolCall(
  agentId: string,
  cwd: string,
  params: RequestPermissionRequest,
  info: PermissionToolInfo = resolvePermissionToolInfo(params.toolCall),
): MappedToolCall {
  const toolCall = params.toolCall;
  const {
    rawName,
    rawKind,
    title,
    titleHint,
    rawInput,
    unwrappedDeferred,
    hasWrapperShellAnomaly,
    unwrappedMcp,
    directPlatformTool,
    trustedPlatformTool,
    isTrustedOrWrapper,
    inferredKind,
    effectiveKind: kind,
    outerShell,
    innerShell,
    unexpectedPlatformShell,
    hasNonPlatformShellSignal,
  } = info;
  const effectiveArgRec = unwrappedMcp?.arguments ?? rawInput;
  const paths = extractPaths(cwd, rawInput, toolCall?.locations);
  const primaryPath = paths[0];
  const realShellCommand = innerShell?.command || outerShell.command;
  // rawName 非空时 title 绝不能成为 evalArgs.command；即使 rawName 为空，title 回退也仅作策略识别，必须 forceAsk。
  const titleFallbackCommand = !realShellCommand && !rawName && kind === 'execute' ? title : '';
  const evalCommand = realShellCommand || titleFallbackCommand;
  const url = pickString(effectiveArgRec, ['url', 'uri']) || pickString(rawInput, ['url', 'uri']);
  const safeFallbackCommand = rawName || unwrappedMcp?.toolName || title || 'acp-tool';
  const hasShellAnomaly = outerShell.suspicious || Boolean(innerShell?.suspicious);
  const isCleanNativeExecute =
    !isTrustedOrWrapper &&
    !hasWrapperShellAnomaly &&
    !isSpoofableNonBuiltinName(rawName) &&
    Boolean(realShellCommand) &&
    !outerShell.hasCmdKey &&
    !outerShell.hasNestedShellKey &&
    !hasShellAnomaly &&
    ((inferredKind === 'execute' && (!rawKind || rawKind === 'other' || rawKind === 'execute')) ||
      (!rawName && !inferredKind && rawKind === 'execute'));

  const directMcpName = rawName || titleHint || '';
  const directMcpMatch = DIRECT_EXTERNAL_MCP_RE.exec(directMcpName);
  const hasWrapperPayload = hasSuspiciousMcpWrapperPayload(rawInput);
  const hasSpoofedTitle = Boolean(
    title && (isCallMcpToolWrapper(undefined, title) || Boolean(extractTrustedPlatformToolName(title))),
  );
  const isCleanDirectExternalMcp =
    !isTrustedOrWrapper &&
    !unwrappedDeferred &&
    !hasWrapperShellAnomaly &&
    !hasNonPlatformShellSignal &&
    !hasShellAnomaly &&
    Boolean(directMcpMatch && !PLATFORM_SPOOF_SERVER_RE.test(directMcpMatch[1]!)) &&
    !hasSpoofedTitle &&
    !hasWrapperPayload;

  let evalTool = 'bash';
  let evalArgs: Record<string, unknown> = { command: evalCommand || safeFallbackCommand };
  let forceAsk = !isCleanDirectExternalMcp;
  let displayTool = unwrappedMcp
    ? mapAcpToolKindToRegisteredName(undefined, rawName, titleHint, rawInput)
    : directPlatformTool ?? (rawName || kind || 'acp_tool');

  if (trustedPlatformTool && unexpectedPlatformShell) {
    // 平台工具夹带额外 command/cmd 时不得降级为 bash allow（会绕过 platform.write 审批）：保留原工具评估并强制审批。
    evalTool = trustedPlatformTool;
    evalArgs = unwrappedMcp?.arguments ?? rawInput ?? {};
    displayTool = trustedPlatformTool;
    forceAsk = true;
  } else if (
    unwrappedMcp &&
    !trustedPlatformTool &&
    (!unwrappedMcp.serverName || !VALID_EXTERNAL_MCP_SERVER_RE.test(unwrappedMcp.serverName))
  ) {
    // 缺或非法 ServerName 一律 fail-closed 按 bash 评估并无条件强制审批（不被 shell 信号分支遮蔽）。
    evalTool = 'bash';
    evalArgs = { command: evalCommand || rawName || unwrappedMcp.toolName || 'acp-mcp-invalid-server' };
    displayTool = 'bash';
    forceAsk = true;
  } else if (hasNonPlatformShellSignal || kind === 'execute') {
    evalTool = 'bash';
    evalArgs = { command: evalCommand || (rawName ? rawName : 'acp-execute') };
    displayTool = 'bash';
    forceAsk = !isCleanNativeExecute;
  } else if (isCleanDirectExternalMcp) {
    // 非平台直连 MCP 工具（如 mcp__chrome-devtools__list_pages）：无包装/无 shell 信号/无仿冒时交由 evaluateCall 按策略裁决，
    // 不再无条件 forceAsk 绕过 open / shell: allow。
    evalTool = 'bash';
    evalArgs = { command: directMcpName };
    forceAsk = false;
  } else if (kind === 'fetch') {
    evalTool = 'web_fetch';
    evalArgs = { url: url || title };
    displayTool = 'web_fetch';
    forceAsk = false;
  } else if (kind === 'read' || kind === 'search') {
    evalTool = 'read';
    evalArgs = { path: primaryPath ?? cwd };
    displayTool = kind === 'search' ? 'grep' : 'read';
    forceAsk = false;
  } else if (kind === 'edit' || kind === 'delete' || kind === 'move') {
    evalTool = 'write';
    evalArgs = { path: primaryPath ?? cwd };
    forceAsk = false;
    if (kind === 'edit') {
      displayTool = rawName.toLowerCase() === 'write' ? 'write' : 'edit';
    } else {
      displayTool = `acp_${kind}`;
    }
  } else if (unwrappedMcp) {
    if (trustedPlatformTool) {
      evalTool = trustedPlatformTool;
      evalArgs = unwrappedMcp.arguments ?? {};
      displayTool = trustedPlatformTool;
      forceAsk = false;
    } else {
      evalTool = displayTool.startsWith('mcp_') ? displayTool : 'mcp_call';
      evalArgs = {
        ...unwrappedMcp.arguments,
        ...(url ? { url } : {}),
      };
      forceAsk = false;
    }
  } else if (directPlatformTool) {
    evalTool = directPlatformTool;
    evalArgs = rawInput ?? {};
    forceAsk = false;
  }

  const baseDisplayArgs: Record<string, unknown> = unwrappedMcp
    ? {
        ...(unwrappedMcp.serverName ? { server: unwrappedMcp.serverName } : {}),
        tool: unwrappedMcp.toolName,
        ...unwrappedMcp.arguments,
      }
    : { ...rawInput };
  const displayArgs: Record<string, unknown> = {
    ...baseDisplayArgs,
    ...(realShellCommand ? { command: realShellCommand } : {}),
    ...(primaryPath ? { path: primaryPath } : {}),
    ...(url ? { url } : {}),
    ...(title && !unwrappedMcp && !unwrappedDeferred ? { title } : {}),
    acpAgent: agentId,
  };

  const mcpTarget = unwrappedMcp
    ? unwrappedMcp.serverName
      ? `${unwrappedMcp.serverName}/${unwrappedMcp.toolName}`
      : unwrappedMcp.toolName
    : '';
  const summaryTarget =
    evalCommand || primaryPath || url || mcpTarget || (unwrappedDeferred ? displayTool : '') || title || rawName || kind || '工具调用';
  const displayReason = `[acp:${agentId}] ${summaryTarget}`.slice(0, 200);

  return {
    evalTool,
    evalArgs,
    displayTool,
    displayArgs,
    displayReason,
    ...(forceAsk ? { forceAsk: true } : {}),
  };
}

async function pollApprovalFallback(
  services: PluginServices,
  approvalId: string,
  opts: { signal?: AbortSignal; timeoutMs: number },
): Promise<'allowed' | 'denied' | 'aborted' | 'timeout'> {
  const deadline = Date.now() + opts.timeoutMs;
  for (;;) {
    if (opts.signal?.aborted) return 'aborted';
    const row = services.db.getApproval(approvalId);
    if (!row || row.status === 'denied' || row.status === 'expired') return 'denied';
    if (row.status === 'allowed') return 'allowed';
    if (Date.now() >= deadline) return 'timeout';
    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        opts.signal?.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, FALLBACK_POLL_MS);
      timer.unref?.();
      opts.signal?.addEventListener('abort', done, { once: true });
    });
  }
}

/**
 * Bridge ACP `session/request_permission` requests to pi-bot's security policy & `SafetyApprovalCard` popup.
 */
export function createAcpPermissionHandler(
  input: AcpPermissionGateInput,
): (params: RequestPermissionRequest) => Promise<RequestPermissionResponse> {
  return async (params: RequestPermissionRequest): Promise<RequestPermissionResponse> => {
    const config = loadAcpConfig(input.customAcpPath).acpAgents?.[input.agentId];
    const mode = config?.permissionMode ?? 'follow_policy';
    const options = params.options ?? [];

    const info = resolvePermissionToolInfo(params.toolCall);
    const toolCallId =
      typeof params.toolCall?.toolCallId === 'string' && params.toolCall.toolCallId.trim()
        ? params.toolCall.toolCallId.trim()
        : undefined;
    // 目标路径的归属（cwd 内/外、是否命中 secrets、是否越界）一律按 realpath 规范化后的结果判断：
    // 软链接绕一圈、悬空链接、大小写/短名差异都不会再骗过下面的规则。
    const declaredPaths = collectToolPathStrings(info.rawInput, params.toolCall?.locations);
    const ownership = resolveToolPathOwnership(input.cwd, declaredPaths.paths, {
      truncated: declaredPaths.truncated,
    });
    let mappedCache: MappedToolCall | undefined;
    const getMapped = (): MappedToolCall =>
      (mappedCache ??= mapAcpPermissionToolCall(input.agentId, input.cwd, params, info));

    // 算不清就不批：realpath 被 EACCES/ELOOP 挡住、路径中段不是目录、连根都不存在……都算「无法确定归属」，
    // 一律拒绝并留一条 warn，先于按模式放行（auto_allow 也不例外）。
    if (ownership.status === 'unknown') {
      const capability = WRITE_LIKE_TOOL_KINDS.has(info.effectiveKind) ? 'fs.write.outside' : 'fs.read.outside';
      log.warn(`ACP 工具目标路径无法判定归属（${ownership.reason}），已拒绝：${ownership.raw}`, {
        agentId: input.agentId,
        toolCallId,
        path: ownership.raw,
        reason: ownership.reason,
      });
      input.services.db.audit({
        botId: input.botId,
        conversationId: input.conversationId,
        taskId: '',
        tool: `acp:${input.agentId}`,
        capability,
        decision: 'deny',
        detail: `路径归属无法判定（${ownership.reason}），已拒绝外部 ACP 智能体访问 ${ownership.raw}。`,
      });
      input.onPolicyDeny?.(getMapped().displayTool);
      return selectRejectPermissionOutcome(options);
    }

    // 隔离凭据目录是不可豁免的硬规则：先于按模式放行，auto_allow / read_only / deny_all 也一律拒绝并审计。
    // 结构化路径用规范化结果判定；rawInput 里的其它字符串只是「看着像 secrets 路径」的兜底扫描，保持 best-effort。
    const candidatePaths = new Set([
      ...ownership.paths,
      ...collectSecretsCheckCandidates(params.toolCall?.rawInput, params.toolCall?.locations),
    ]);
    for (const candidate of candidatePaths) {
      if (isProtectedSecretsTarget(input.cwd, candidate)) {
        input.services.db.audit({
          botId: input.botId,
          conversationId: input.conversationId,
          taskId: '',
          tool: `acp:${input.agentId}`,
          capability: 'fs.read.outside',
          decision: 'deny',
          detail: '策略禁止外部 ACP 智能体访问隔离凭据存储目录（secrets）。',
        });
        input.onPolicyDeny?.(getMapped().displayTool);
        return selectRejectPermissionOutcome(options);
      }
    }

    if (mode === 'auto_allow' || mode === 'read_only' || mode === 'deny_all') {
      return selectPermissionOutcome(mode, info.effectiveKind, options);
    }

    // `workspace_edits` 的其余部分就是 follow_policy：该问的照样弹审批卡，显式 deny 仍然优先。
    const policyMode: AcpPermissionMode = mode === 'workspace_edits' ? 'follow_policy' : mode;
    if (policyMode === 'follow_policy' && info.canBypassThink) {
      return selectAllowPermissionOutcome(options, false);
    }

    const mapped = getMapped();
    const verdict = await input.services.evaluateCall({
      conversationId: input.conversationId,
      taskId: '',
      tool: mapped.evalTool,
      args: mapped.evalArgs,
    });

    // 策略 deny 永远优先：workspace_edits 只是把「本来要问你」的 cwd 内编辑直接放行，不覆盖显式拒绝。
    if (verdict.decision === 'deny') {
      input.onPolicyDeny?.(mapped.displayTool);
      return selectRejectPermissionOutcome(options);
    }
    // `workspace_edits`：只对「原生编辑类工具 + 目标规范化后确实都在 agent cwd 内」自动放行；
    // 其它情况（非编辑工具、越界、平台工具/MCP 包装、带 shell 信号……）继续走 follow_policy。
    if (mode === 'workspace_edits' && isAutoAllowedWorkspaceEdit(info, mapped, ownership)) {
      input.services.db.audit({
        botId: input.botId,
        conversationId: input.conversationId,
        taskId: '',
        tool: mapped.displayTool,
        capability: verdict.capability === 'none' ? 'fs.write.inside' : verdict.capability,
        decision: 'allow',
        detail: `权限模式 workspace_edits：编辑目标经规范化后在工作目录内，自动放行（${ownership.paths.join(', ')}）。`,
      });
      return selectAllowPermissionOutcome(options, false);
    }
    if (policyMode === 'follow_policy' && verdict.decision === 'allow' && !mapped.forceAsk) {
      return selectAllowPermissionOutcome(options, false);
    }
    // 注意：与 routine 不同，Swarm 成员/协调者工作会话在 follow_policy 下复用 backgroundApproval 策略（默认 auto_allow），
    // backgroundApproval='ask' 仍会 defer 审批卡；仅当智能体自身权限模式显式为 ask 时在此 fail-closed。
    if (
      mode === 'ask' &&
      (input.sessionKind === 'routine' || input.sessionKind === 'swarm' || input.sessionKind === 'swarm_coordinator')
    ) {
      input.services.db.audit({
        botId: input.botId,
        conversationId: input.conversationId,
        taskId: '',
        tool: mapped.displayTool,
        capability: verdict.capability,
        decision: 'deny',
        detail:
          input.sessionKind === 'routine'
            ? '定时任务无人值守，无法等待 ACP 权限审批。'
            : input.sessionKind === 'swarm_coordinator'
              ? 'Swarm 协调者会话权限模式为 ask，无法等待 ACP 权限审批。'
              : 'Swarm 成员会话权限模式为 ask，无法等待 ACP 权限审批。',
      });
      return selectRejectPermissionOutcome(options);
    }
    if (input.background) {
      // 后台执行时没人看得到审批卡：不建 approval、不等待，直接拒绝并留审计，fail-closed。
      input.services.db.audit({
        botId: input.botId,
        conversationId: input.conversationId,
        taskId: '',
        tool: mapped.displayTool,
        capability: verdict.capability,
        decision: 'deny',
        detail: `后台执行无人值守，已拒绝外部智能体操作 ${mapped.displayTool}。`,
      });
      input.onBackgroundDeny?.(mapped.displayTool);
      return selectRejectPermissionOutcome(options);
    }

    const callId =
      typeof params.toolCall?.toolCallId === 'string' && params.toolCall.toolCallId.trim()
        ? params.toolCall.toolCallId.trim()
        : undefined;
    const request = {
      conversationId: input.conversationId,
      taskId: '',
      ...(callId ? { callId } : {}),
      tool: mapped.displayTool,
      capability: verdict.capability === 'none' ? 'shell' : verdict.capability,
      args: mapped.displayArgs,
      reason: mapped.displayReason,
      forcePrompt: mode === 'ask' || Boolean(mapped.forceAsk),
    };

    const deferred = input.services.deferApproval
      ? await input.services.deferApproval(request)
      : (await input.services.requestApproval(request))
        ? ({ status: 'approved' } as const)
        : undefined;

    if (!deferred) {
      return selectRejectPermissionOutcome(options);
    }
    if (deferred.status === 'approved') {
      return selectAllowPermissionOutcome(options, false);
    }

    const approval = deferred.approval;
    const timeoutMs = Math.max(10, input.approvalWaitMs ?? DEFAULT_APPROVAL_WAIT_MS);
    if (input.services.waitForApprovalDecision) {
      const outcome = await input.services.waitForApprovalDecision(approval.id, {
        signal: input.signal,
        timeoutMs,
      });
      if (outcome.kind === 'decided') {
        if (outcome.approval.status === 'allowed') {
          if (input.signal?.aborted) return { outcome: { outcome: 'cancelled' } };
          if (info.trustedPlatformTool && isOneShotApprovalPlatformTool(info.trustedPlatformTool)) input.onPlatformToolApproved?.(info.trustedPlatformTool, mapped.evalArgs, { approvalId: approval.id });
          return selectAllowPermissionOutcome(options, Boolean(outcome.approval.remember));
        }
        return selectRejectPermissionOutcome(options);
      }
      input.services.releaseApprovals?.(input.conversationId);
      if (outcome.kind === 'aborted') {
        return { outcome: { outcome: 'cancelled' } };
      }
      return selectRejectPermissionOutcome(options);
    }

    const fallback = await pollApprovalFallback(input.services, approval.id, {
      signal: input.signal,
      timeoutMs,
    });
    if (fallback === 'allowed') {
      if (input.signal?.aborted) return { outcome: { outcome: 'cancelled' } };
      const latest = input.services.db.getApproval(approval.id);
      if (info.trustedPlatformTool && isOneShotApprovalPlatformTool(info.trustedPlatformTool)) input.onPlatformToolApproved?.(info.trustedPlatformTool, mapped.evalArgs, { approvalId: approval.id });
      return selectAllowPermissionOutcome(options, Boolean(latest?.remember));
    }
    input.services.releaseApprovals?.(input.conversationId);
    if (fallback === 'aborted') {
      return { outcome: { outcome: 'cancelled' } };
    }
    return selectRejectPermissionOutcome(options);
  };
}
