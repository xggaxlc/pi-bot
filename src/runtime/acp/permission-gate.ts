import type {
  RequestPermissionRequest,
  RequestPermissionResponse,
} from '@agentclientprotocol/sdk/unstable';
import type { AcpPermissionMode } from '../../contracts/acp.js';
import { loadAcpConfig } from '../../domain/acp-config.js';
import { createLogger } from '../../log.js';
import { resolveRemoteEnvironment } from '../../domain/environments.js';
import { isRemoteFileTool, shouldPassRemoteFilePrecheckToBridge } from '../remote-file-approval.js';
import type { AcpBridgeSessionKind } from '../acp-platform-bridge.js';
// secrets 硬规则统一走 ./tool-paths.js -> ../approval-helpers.js
import type { PluginServices } from '../services.js';
import { ACP_APPROVAL_WAIT_MS, awaitApprovalDecision } from './approval-wait.js';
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
  evaluateWorkspaceEditGuard,
  extractPaths,
  EDIT_TOOL_KINDS,
  findProtectedSecretsHit,
  findUnrecognizedOutsidePath,
  hasUnexpectedPlatformShellField,
  PATH_SCAN_LIMIT_SENTINEL,
  resolveToolPathOwnership,
  scanShellFields,
  WRITE_LIKE_TOOL_KINDS,
  type ToolPathOwnership,
} from './tool-paths.js';

const log = createLogger('acp-permission-gate');

function isNativeEditCall(info: PermissionToolInfo): boolean {
  if (!EDIT_TOOL_KINDS.has(info.effectiveKind)) return false;
  if (info.isTrustedOrWrapper || info.unwrappedMcp || info.unwrappedDeferred) return false;
  return !(info.unexpectedPlatformShell || info.hasNonPlatformShellSignal || info.hasWrapperShellAnomaly);
}

function collectShellCommands(info: PermissionToolInfo): string[] {
  const cmds = [...info.outerShell.commands, ...(info.innerShell?.commands ?? [])];
  if (cmds.length === 0 && !info.rawName && info.effectiveKind === 'execute' && info.title) {
    cmds.push(info.title);
  }
  return cmds;
}

/**
 * A genuine, trusted `remote_bash` call runs its command on another machine, so the local secrets-directory
 * shell rule must not inspect that command text. Only accept the well-formed platform shape (string `machine`
 * and `command`, no unexpected shell fields) for a configured and enabled machine; everything else stays as-is.
 */
function trustedRemoteBashCommand(info: PermissionToolInfo): string | undefined {
  if (info.trustedPlatformTool !== 'remote_bash' || info.unexpectedPlatformShell) return undefined;
  const args = info.unwrappedMcp?.arguments ?? info.rawInput;
  const machine = args?.machine;
  const command = args?.command;
  if (typeof machine !== 'string' || typeof command !== 'string') return undefined;
  try {
    resolveRemoteEnvironment(machine.trim());
  } catch {
    return undefined;
  }
  return command;
}

interface RemoteFilePathExemption {
  exemptPathField: { record: Record<string, unknown>; key: 'path' };
  exemptLocationExact: string;
  exemptFromSecrets: boolean;
}

/**
 * Only exempt the exact `args.path` slot of a well-formed remote file tool call targeting an enabled machine.
 * `locations`, sibling/outer keys, and shell fields are never exempted from host secrets checks; when the
 * tool identity came solely from `title` (both `name` and `_meta` tool name empty), `args.path` stays in
 * host secrets checks too.
 */
function resolveRemoteFilePathExemption(info: PermissionToolInfo): RemoteFilePathExemption | undefined {
  const tool = info.trustedPlatformTool;
  if (!tool || !isRemoteFileTool(tool) || info.unexpectedPlatformShell) return undefined;
  const args = info.unwrappedMcp?.arguments ?? info.rawInput;
  if (!args || typeof args.machine !== 'string') return undefined;
  try {
    resolveRemoteEnvironment(args.machine.trim());
  } catch {
    return undefined;
  }
  const rawPath = args.path;
  const requiresPath = tool === 'remote_read' || tool === 'remote_edit' || tool === 'remote_write';
  if (requiresPath ? typeof rawPath !== 'string' : rawPath !== undefined && typeof rawPath !== 'string') {
    return undefined;
  }
  if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0')) return undefined;
  return {
    exemptPathField: { record: args, key: 'path' },
    exemptLocationExact: rawPath,
    exemptFromSecrets: !info.trustedPlatformToolFromTitleOnly,
  };
}

async function resolveSecretsCheckRoots(input: AcpPermissionGateInput): Promise<string[]> {
  const roots = [input.cwd];
  if (typeof input.services.whoIs === 'function') {
    try {
      const who = await input.services.whoIs(input.conversationId);
      const threadCwd = (who?.thread as { cwd?: unknown } | undefined)?.cwd;
      if (typeof threadCwd === 'string' && threadCwd.trim() && !roots.includes(threadCwd.trim())) {
        roots.push(threadCwd.trim());
      }
    } catch {
      // keep input.cwd when whoIs is unavailable in tests or fails transiently
    }
  }
  return roots;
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
   * May return a Promise; the gate awaits it before answering the agent so a conversation notice finishes writing.
   */
  onPolicyDeny?: (displayTool: string, reason?: string) => void | Promise<void>;
  /** Called when the approval card was denied (not timed out / aborted), so a follow-up agent abort stays a user decision. */
  onApprovalDenied?: () => void;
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

const VALID_EXTERNAL_MCP_SERVER_RE = /^[a-zA-Z0-9._-]+$/;
const DIRECT_EXTERNAL_MCP_RE = /^mcp__([a-zA-Z0-9._-]+)__([a-zA-Z0-9._-]+)$/;
const PLATFORM_SPOOF_SERVER_RE = /pibot[-_]platform/i;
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
  trustedPlatformToolFromTitleOnly: boolean;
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

function resolvePermissionToolInfo(
  toolCall: RequestPermissionRequest['toolCall'],
  isKernelAcpTool?: (name: string) => boolean,
): PermissionToolInfo {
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
    : extractTrustedPlatformToolName(rawName, isKernelAcpTool) ??
      extractTrustedPlatformToolName(titleHint, isKernelAcpTool);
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
  const unwrappedKernelTool =
    unwrappedMcp && isPlatformMcpServerName(unwrappedMcp.serverName)
      ? isKernelAcpTool?.(unwrappedMcp.toolName)
        ? unwrappedMcp.toolName
        : extractTrustedPlatformToolName(unwrappedMcp.toolName, isKernelAcpTool)
      : undefined;
  const trustedPlatformTool =
    unwrappedMcp &&
    isPlatformMcpServerName(unwrappedMcp.serverName) &&
    wrappedMappedTool &&
    !wrappedMappedTool.startsWith('mcp_') &&
    wrappedMappedTool !== 'acp_step'
      ? wrappedMappedTool
      : unwrappedKernelTool ?? directPlatformTool;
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
    trustedPlatformToolFromTitleOnly: Boolean(trustedPlatformTool && !outerRawName),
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
  ownership?: ToolPathOwnership,
  isKernelAcpTool?: (name: string) => boolean,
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
  const outsidePath = ownership?.status === 'resolved' ? ownership.firstOutsidePath : undefined;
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
    title && (isCallMcpToolWrapper(undefined, title) || Boolean(extractTrustedPlatformToolName(title, isKernelAcpTool))),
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
    evalArgs = { path: outsidePath ?? primaryPath ?? cwd };
    displayTool = kind === 'search' ? 'grep' : 'read';
    forceAsk = false;
  } else if (kind === 'edit' || kind === 'delete' || kind === 'move') {
    const unrecognizedOutside =
      isNativeEditCall(info) && ownership?.status === 'resolved' && ownership.canonicalCwd
        ? findUnrecognizedOutsidePath(cwd, ownership.canonicalCwd, rawInput, kind)
        : undefined;
    const evalOutside =
      unrecognizedOutside && unrecognizedOutside !== PATH_SCAN_LIMIT_SENTINEL ? unrecognizedOutside : undefined;
    evalTool = 'write';
    evalArgs = { path: outsidePath ?? evalOutside ?? primaryPath ?? cwd };
    forceAsk = Boolean(unrecognizedOutside);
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
    const auditGate = (tool: string, capability: string, decision: 'allow' | 'ask' | 'deny', detail: string) => {
      input.services.db.audit({ botId: input.botId, conversationId: input.conversationId, taskId: '', tool, capability, decision, detail });
    };

    const isKernelAcpTool = input.services.kernelAcpTools
      ? (name: string) => input.services.kernelAcpTools!.hasTool(name)
      : undefined;
    const info = resolvePermissionToolInfo(params.toolCall, isKernelAcpTool);
    const toolCallId =
      typeof params.toolCall?.toolCallId === 'string' && params.toolCall.toolCallId.trim()
        ? params.toolCall.toolCallId.trim()
        : undefined;
    const remoteFileExemption = resolveRemoteFilePathExemption(info);
    // 目标路径归属与 secrets 检查始终执行；合规的远程文件工具仅精准豁免 `args.path` 来源（ownership 额外忽略完全相同的 location 回显）。
    const declaredPaths = collectToolPathStrings(
      info.rawInput,
      params.toolCall?.locations,
      remoteFileExemption
        ? {
            exemptPathField: remoteFileExemption.exemptPathField,
            exemptLocationExact: remoteFileExemption.exemptLocationExact,
          }
        : undefined,
    );
    const ownership = resolveToolPathOwnership(input.cwd, declaredPaths.paths, {
      truncated: declaredPaths.truncated,
    });
    let mappedCache: MappedToolCall | undefined;
    const getMapped = (): MappedToolCall =>
      (mappedCache ??= mapAcpPermissionToolCall(input.agentId, input.cwd, params, info, ownership, isKernelAcpTool));

    // 算不清就不批：realpath 被 EACCES/ELOOP 挡住、路径中段不是目录、连根都不存在……都算「无法确定归属」，
    // 一律拒绝并留一条 warn，先于按模式放行（auto_allow 也不例外）。
    if (ownership?.status === 'unknown') {
      const capability = WRITE_LIKE_TOOL_KINDS.has(info.effectiveKind) ? 'fs.write.outside' : 'fs.read.outside';
      log.warn(`ACP 工具目标路径无法判定归属（${ownership.reason}），已拒绝：${ownership.raw}`, {
        agentId: input.agentId,
        toolCallId,
        path: ownership.raw,
        reason: ownership.reason,
      });
      auditGate(`acp:${input.agentId}`, capability, 'deny', `路径归属无法判定（${ownership.reason}），已拒绝外部 ACP 智能体访问 ${ownership.raw}。`);
      await Promise.resolve(input.onPolicyDeny?.(getMapped().displayTool));
      return selectRejectPermissionOutcome(options);
    }

    // 隔离凭据目录是不可豁免的硬规则：先于按模式放行，auto_allow / read_only / deny_all 也一律拒绝并审计。
    // 同时扫结构化/兜底路径和 shell 命令文本，并以 input.cwd + 会话 threadCwd 为基准（命中任一即拒）。
    const candidatePaths = new Set([
      ...(ownership?.paths ?? []),
      ...collectSecretsCheckCandidates(
        params.toolCall?.rawInput,
        params.toolCall?.locations,
        remoteFileExemption?.exemptFromSecrets ? { exemptPathField: remoteFileExemption.exemptPathField } : undefined,
      ),
    ]);
    const remoteCommand = trustedRemoteBashCommand(info);
    const shellCommands = collectShellCommands(info).filter(
      (cmd) => remoteCommand === undefined || cmd !== remoteCommand.trim(),
    );
    if (remoteCommand !== undefined) {
      candidatePaths.delete(remoteCommand);
      candidatePaths.delete(remoteCommand.trim());
    }
    if (candidatePaths.size > 0 || shellCommands.length > 0) {
      const secretsRoots = await resolveSecretsCheckRoots(input);
      const secretsHit = findProtectedSecretsHit(secretsRoots, candidatePaths, shellCommands);
      if (secretsHit) {
        auditGate(`acp:${input.agentId}`, secretsHit.capability, 'deny', secretsHit.detail);
        await Promise.resolve(input.onPolicyDeny?.(getMapped().displayTool));
        return selectRejectPermissionOutcome(options);
      }
    }

    if (mode === 'auto_allow' || mode === 'read_only' || mode === 'deny_all') {
      const outcome = selectPermissionOutcome(mode, info.effectiveKind, options);
      // 保留 read_only 既有测试契约（test/acp-codebuddy.test.ts 断言 audited.length === 0 / 2），仅补 auto_allow / deny_all 审计。
      if (mode !== 'read_only') {
        const selectedId = outcome.outcome.outcome === 'selected' ? outcome.outcome.optionId : undefined;
        const allowed = Boolean(selectedId && options.some((opt) => opt.optionId === selectedId && String(opt.kind).startsWith('allow')));
        auditGate(
          getMapped().displayTool,
          allowed ? 'none' : 'acp.permission',
          allowed ? 'allow' : 'deny',
          `权限模式 ${mode} ${allowed ? '自动放行' : '拒绝'}（kind=${info.effectiveKind || 'unknown'}）。`,
        );
      }
      return outcome;
    }

    // `workspace_edits` 的其余部分就是 follow_policy：该问的照样弹审批卡，显式 deny 仍然优先。
    const policyMode: AcpPermissionMode = mode === 'workspace_edits' ? 'follow_policy' : mode;
    if (policyMode === 'follow_policy' && info.canBypassThink) {
      auditGate(getMapped().displayTool, 'none', 'allow', `权限模式 ${mode}：非执行类 think 调用自动放行。`);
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
      const allowOnce = !input.background && shouldPassRemoteFilePrecheckToBridge({
        trustedPlatformTool: info.trustedPlatformTool, trustedPlatformToolFromTitleOnly: info.trustedPlatformToolFromTitleOnly,
        unexpectedPlatformShell: info.unexpectedPlatformShell, hasNonPlatformShellSignal: info.hasNonPlatformShellSignal,
        hasWrapperShellAnomaly: info.hasWrapperShellAnomaly,
        forceAsk: Boolean(mapped.forceAsk), evalTool: mapped.evalTool, evalArgs: mapped.evalArgs, verdictRefused: verdict.refused,
      }) ? options.find((opt) => opt.kind === 'allow_once') : undefined;
      if (allowOnce) return { outcome: { outcome: 'selected', optionId: allowOnce.optionId } };
      await Promise.resolve(input.onPolicyDeny?.(mapped.displayTool, verdict.refused ?? verdict.reason));
      return selectRejectPermissionOutcome(options);
    }
    // `workspace_edits`：只对「原生编辑类工具 + 目标都在窄 cwd 内 + 非受保护 Git 路径 + 无未识别越界路径」自动放行。
    let blockedDangerousGit = false;
    if (mode === 'workspace_edits' && mapped.evalTool === 'write' && !mapped.forceAsk && ownership !== undefined) {
      const guard = evaluateWorkspaceEditGuard({
        cwd: input.cwd,
        effectiveKind: info.effectiveKind,
        rawInput: info.rawInput,
        ownership,
        isNativeEdit: isNativeEditCall(info),
      });
      if (guard.allowed) {
        auditGate(
          mapped.displayTool,
          verdict.capability === 'none' ? 'fs.write.inside' : verdict.capability,
          'allow',
          `权限模式 workspace_edits：编辑目标经规范化后在工作目录内，自动放行（${ownership.paths.join(', ')}）。`,
        );
        return selectAllowPermissionOutcome(options, false);
      }
      if (guard.reason === 'dangerous_git') {
        blockedDangerousGit = true;
        auditGate(
          mapped.displayTool,
          verdict.capability === 'none' ? 'fs.write.inside' : verdict.capability,
          'ask',
          `权限模式 workspace_edits：编辑目标命中受保护的 Git 路径（${guard.target ?? ''}），不自动放行，已退回审批。`,
        );
      }
    } else if (mode === 'workspace_edits' && mapped.evalTool === 'write' && mapped.forceAsk) {
      auditGate(mapped.displayTool, verdict.capability === 'none' ? 'fs.write.outside' : verdict.capability, 'ask', '权限模式 workspace_edits：检测到未识别越界路径或路径扫描超限，已退回审批。');
    }
    if (policyMode === 'follow_policy' && verdict.decision === 'allow' && !mapped.forceAsk && !blockedDangerousGit) {
      return selectAllowPermissionOutcome(options, false);
    }
    // 注意：与 routine 不同，Swarm 成员/协调者工作会话在 follow_policy 下复用 backgroundApproval 策略（默认 auto_allow），
    // backgroundApproval='ask' 仍会 defer 审批卡；仅当智能体自身权限模式显式为 ask 或命中受保护 Git 路径时在此 fail-closed。
    if (
      (mode === 'ask' || blockedDangerousGit) &&
      (input.sessionKind === 'routine' || input.sessionKind === 'swarm' || input.sessionKind === 'swarm_coordinator')
    ) {
      const detail = blockedDangerousGit
        ? '权限模式 workspace_edits 命中受保护的 Git 路径，无人值守或 Swarm 会话无法等待 ACP 权限审批。'
        : input.sessionKind === 'routine'
          ? '定时任务无人值守，无法等待 ACP 权限审批。'
          : input.sessionKind === 'swarm_coordinator'
            ? 'Swarm 协调者会话权限模式为 ask，无法等待 ACP 权限审批。'
            : 'Swarm 成员会话权限模式为 ask，无法等待 ACP 权限审批。';
      auditGate(mapped.displayTool, verdict.capability, 'deny', detail);
      return selectRejectPermissionOutcome(options);
    }
    if (input.background) {
      // 后台执行时没人看得到审批卡：不建 approval、不等待，直接拒绝并留审计，fail-closed。
      auditGate(mapped.displayTool, verdict.capability, 'deny', `后台执行无人值守，已拒绝外部智能体操作 ${mapped.displayTool}。`);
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
      forcePrompt: mode === 'ask' || Boolean(mapped.forceAsk) || blockedDangerousGit,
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
    const timeoutMs = Math.max(10, input.approvalWaitMs ?? ACP_APPROVAL_WAIT_MS);
    const decision = await awaitApprovalDecision(input.services, approval.id, {
      timeoutMs,
      conversationId: input.conversationId,
      signals: [input.signal],
    });
    if (decision.status === 'allowed') {
      if (input.signal?.aborted) return { outcome: { outcome: 'cancelled' } };
      if (info.trustedPlatformTool && isOneShotApprovalPlatformTool(info.trustedPlatformTool, isKernelAcpTool)) input.onPlatformToolApproved?.(info.trustedPlatformTool, mapped.evalArgs, { approvalId: approval.id });
      return selectAllowPermissionOutcome(options, decision.remember);
    }
    if (decision.status === 'aborted') {
      return { outcome: { outcome: 'cancelled' } };
    }
    if (decision.status === 'denied') input.onApprovalDenied?.();
    return selectRejectPermissionOutcome(options);
  };
}
