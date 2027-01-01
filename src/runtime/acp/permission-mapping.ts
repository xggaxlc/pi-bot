import type { RequestPermissionRequest } from '@agentclientprotocol/sdk/unstable';
import {
  mergeShellFieldScans,
  unwrapDeferExecuteToolInput,
  type ShellFieldScan,
  type UnwrappedDeferExecuteToolCall,
} from './deferred-tool.js';
import { extractAcpToolMetaName } from './protocol-options.js';
import {
  extractTrustedPlatformToolName,
  hasSuspiciousMcpWrapperPayload,
  isCallMcpToolWrapper,
  isPlatformMcpServerName,
  mapAcpToolKindToRegisteredName,
  unwrapMcpToolCallInput,
  type UnwrappedMcpToolCall,
} from './tool-mapping.js';
import {
  EDIT_TOOL_KINDS,
  PATH_SCAN_LIMIT_SENTINEL,
  extractPaths,
  findUnrecognizedOutsidePath,
  hasUnexpectedPlatformShellField,
  scanShellFields,
  type ToolPathOwnership,
} from './tool-paths.js';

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

export interface MappedToolCall {
  evalTool: string;
  evalArgs: Record<string, unknown>;
  displayTool: string;
  displayArgs: Record<string, unknown>;
  displayReason: string;
  forceAsk?: boolean;
}

export interface PermissionToolInfo {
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

function isNativeEdit(info: PermissionToolInfo): boolean {
  if (!EDIT_TOOL_KINDS.has(info.effectiveKind)) return false;
  if (info.isTrustedOrWrapper || info.unwrappedMcp || info.unwrappedDeferred) return false;
  return !(info.unexpectedPlatformShell || info.hasNonPlatformShellSignal || info.hasWrapperShellAnomaly);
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

export function resolvePermissionToolInfo(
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
  const titleHint = outerRawName || unwrappedDeferred ? undefined : title;
  const isWrapperCall = isCallMcpToolWrapper(rawName, titleHint);
  const unwrappedMcp = unwrapMcpToolCallInput(rawName, titleHint, rawInput);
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
    effectiveKind = '';
  } else if (inferredKind) {
    if (!rawKind || rawKind === 'other' || inferredKind === rawKind) {
      effectiveKind = inferredKind;
    } else {
      const inferredRank = TOOL_KIND_SEVERITY[inferredKind] ?? -1;
      const claimedRank = TOOL_KIND_SEVERITY[rawKind] ?? -1;
      effectiveKind = inferredRank >= claimedRank ? inferredKind : rawKind;
    }
  } else if (rawKind && rawKind !== 'other') {
    effectiveKind = unwrappedDeferred || isSpoofableNonBuiltinName(rawName) ? '' : rawKind;
  }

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

export function mapAcpPermissionToolCall(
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
    evalTool = trustedPlatformTool;
    evalArgs = unwrappedMcp?.arguments ?? rawInput ?? {};
    displayTool = trustedPlatformTool;
    forceAsk = true;
  } else if (
    unwrappedMcp &&
    !trustedPlatformTool &&
    (!unwrappedMcp.serverName || !VALID_EXTERNAL_MCP_SERVER_RE.test(unwrappedMcp.serverName))
  ) {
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
      isNativeEdit(info) && ownership?.status === 'resolved' && ownership.canonicalCwd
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
