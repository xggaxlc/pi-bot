import type {
  RequestPermissionRequest,
  RequestPermissionResponse,
} from '@agentclientprotocol/sdk/unstable';
import { loadAcpConfig } from '../../domain/acp-config.js';
import { expandToolPath } from '../../domain/path-normalize.js';
import type { AcpBridgeSessionKind } from '../acp-platform-bridge.js';
import { isProtectedSecretsTarget } from '../approval-helpers.js';
import type { PluginServices } from '../services.js';
import {
  extractAcpToolMetaName,
  selectAllowPermissionOutcome,
  selectPermissionOutcome,
  selectRejectPermissionOutcome,
} from './protocol-options.js';
import {
  extractTrustedPlatformToolName,
  isPlatformMcpServerName,
  mapAcpToolKindToRegisteredName,
  unwrapMcpToolCallInput,
} from './tool-mapping.js';

const DEFAULT_APPROVAL_WAIT_MS = 5 * 60 * 1000;
const FALLBACK_POLL_MS = 250;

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

const PATH_SCAN_KEYS = [
  'path',
  'file_path',
  'filePath',
  'target',
  'file',
  'destination',
  'src',
  'source',
  'cwd',
  'uri',
  'AbsolutePath',
  'TargetFile',
  'DirectoryPath',
  'SearchPath',
  'Cwd',
] as const;

const SECRETS_SCAN_MAX_DEPTH = 5;
const SECRETS_SCAN_MAX_STRINGS = 256;
const SECRETS_SCAN_MAX_CHARS = 4096;

function extractPaths(
  cwd: string,
  rawInput: Record<string, unknown> | undefined,
  locations: Array<{ path?: string | null }> | null | undefined,
): string[] {
  const out: string[] = [];
  const push = (raw: unknown) => {
    if (typeof raw !== 'string') return;
    const trimmed = raw.trim();
    if (!trimmed) return;
    out.push(expandToolPath(cwd, trimmed));
  };
  const scanRecord = (rec: Record<string, unknown> | undefined) => {
    if (!rec) return;
    for (const key of PATH_SCAN_KEYS) {
      push(rec[key]);
    }
    if (Array.isArray(rec.paths)) {
      for (const item of rec.paths) push(item);
    }
  };
  if (rawInput) {
    scanRecord(rawInput);
    const nestedArgs = asRecord(rawInput.Arguments ?? rawInput.arguments ?? rawInput.args);
    if (nestedArgs) {
      scanRecord(nestedArgs);
    }
  }
  if (Array.isArray(locations)) {
    for (const loc of locations) push(loc?.path);
  }
  return out;
}

function collectSecretsCheckCandidates(
  rawInput: unknown,
  locations: Array<{ path?: string | null }> | null | undefined,
): string[] {
  const out: string[] = [];
  const seen = new Set<object>();
  const pushStr = (raw: unknown) => {
    if (out.length >= SECRETS_SCAN_MAX_STRINGS || typeof raw !== 'string') return;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.includes('\0') || trimmed.length > SECRETS_SCAN_MAX_CHARS) return;
    out.push(trimmed);
  };
  const walk = (value: unknown, depth: number) => {
    if (out.length >= SECRETS_SCAN_MAX_STRINGS || depth > SECRETS_SCAN_MAX_DEPTH || value == null) {
      return;
    }
    if (typeof value === 'string') {
      pushStr(value);
      return;
    }
    if (typeof value !== 'object') return;
    if (seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      for (const item of value) {
        walk(item, depth + 1);
        if (out.length >= SECRETS_SCAN_MAX_STRINGS) break;
      }
      return;
    }
    for (const v of Object.values(value as Record<string, unknown>)) {
      walk(v, depth + 1);
      if (out.length >= SECRETS_SCAN_MAX_STRINGS) break;
    }
  };
  walk(rawInput, 0);
  if (Array.isArray(locations)) {
    for (const loc of locations) pushStr(loc?.path);
  }
  return out;
}

interface MappedToolCall {
  evalTool: string;
  evalArgs: Record<string, unknown>;
  displayTool: string;
  displayArgs: Record<string, unknown>;
  displayReason: string;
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

function resolvePermissionToolInfo(toolCall: RequestPermissionRequest['toolCall']): {
  rawName: string;
  effectiveKind: string;
} {
  const kind = typeof toolCall?.kind === 'string' ? toolCall.kind : '';
  const topName =
    typeof (toolCall as { name?: unknown } | undefined)?.name === 'string'
      ? String((toolCall as { name?: unknown }).name).trim()
      : '';
  const rawName =
    topName || extractAcpToolMetaName((toolCall as { _meta?: unknown } | undefined)?._meta) || '';
  const effectiveKind = kind && kind !== 'other' ? kind : inferToolKindFromName(rawName);
  return { rawName, effectiveKind };
}

function mapAcpPermissionToolCall(
  agentId: string,
  cwd: string,
  params: RequestPermissionRequest,
): MappedToolCall {
  const toolCall = params.toolCall;
  const { rawName, effectiveKind: kind } = resolvePermissionToolInfo(toolCall);
  const title = typeof toolCall?.title === 'string' && toolCall.title.trim() ? toolCall.title.trim() : '';
  const rawInput = asRecord(toolCall?.rawInput);
  // title 是模型可伪造的展示字段：只有 rawName 为空时才允许回退看 title。rawName 非空（哪怕不可信，如
  // `mcp__evil-server__run_shell`）时，title 既不能顶替它去解包 `call_mcp_tool` 的 Arguments，也不能把它改判成平台工具。
  const titleHint = rawName ? undefined : title;
  const unwrappedMcp = unwrapMcpToolCallInput(rawName, titleHint, rawInput);
  // 有些客户端不经 `call_mcp_tool` 包装，直接把平台 MCP 工具名（`mcp__pibot-platform__x`、`pibot-platform/x`）
  // 放在 name 里；也有客户端把 name 留空、把工具名放在 title 里。rawName 非空但不可信时必须继续按原兜底
  // （bash 等）评估，绝不能因为 title 写了平台工具名就放行。
  const directPlatformTool = unwrappedMcp
    ? undefined
    : extractTrustedPlatformToolName(rawName) ?? extractTrustedPlatformToolName(titleHint);
  const effectiveArgRec = unwrappedMcp?.arguments ?? rawInput;
  const paths = extractPaths(cwd, rawInput, toolCall?.locations);
  const primaryPath = paths[0];
  const command =
    pickString(effectiveArgRec, ['command', 'cmd']) ||
    pickString(rawInput, ['command', 'cmd']) ||
    (kind === 'execute' ? title : '');
  const url = pickString(effectiveArgRec, ['url', 'uri']) || pickString(rawInput, ['url', 'uri']);

  let evalTool = 'bash';
  let evalArgs: Record<string, unknown> = { command: command || title || rawName || 'acp-tool' };
  let displayTool = unwrappedMcp
    ? mapAcpToolKindToRegisteredName(undefined, rawName, titleHint, rawInput)
    : directPlatformTool ?? (rawName || kind || 'acp_tool');

  if (kind === 'execute') {
    evalTool = 'bash';
    evalArgs = { command: command || title || 'acp-execute' };
    displayTool = 'bash';
  } else if (kind === 'fetch') {
    evalTool = 'web_fetch';
    evalArgs = { url: url || title };
    displayTool = 'web_fetch';
  } else if (kind === 'read' || kind === 'search') {
    evalTool = 'read';
    evalArgs = { path: primaryPath ?? cwd };
    displayTool = kind === 'search' ? 'grep' : 'read';
  } else if (kind === 'edit' || kind === 'delete' || kind === 'move') {
    evalTool = 'write';
    evalArgs = { path: primaryPath ?? cwd };
    if (kind === 'edit') {
      displayTool = rawName.toLowerCase() === 'write' ? 'write' : 'edit';
    } else {
      displayTool = `acp_${kind}`;
    }
  } else if (unwrappedMcp) {
    const isTrustedPlatformServer =
      isPlatformMcpServerName(unwrappedMcp.serverName) &&
      !displayTool.startsWith('mcp_') &&
      displayTool !== 'acp_step';
    if (isTrustedPlatformServer) {
      evalTool = displayTool;
      evalArgs = unwrappedMcp.arguments ?? {};
    } else if (command) {
      evalTool = 'bash';
      evalArgs = { command };
    } else {
      evalTool = displayTool.startsWith('mcp_') ? displayTool : 'mcp_call';
      evalArgs = {
        ...(unwrappedMcp.arguments ?? {}),
        ...(url ? { url } : {}),
      };
    }
  } else if (directPlatformTool) {
    evalTool = directPlatformTool;
    evalArgs = rawInput ?? {};
  }

  const baseDisplayArgs: Record<string, unknown> = unwrappedMcp
    ? {
        ...(unwrappedMcp.serverName ? { server: unwrappedMcp.serverName } : {}),
        tool: unwrappedMcp.toolName,
        ...(unwrappedMcp.arguments ?? {}),
      }
    : { ...rawInput };
  const displayArgs: Record<string, unknown> = {
    ...baseDisplayArgs,
    ...(command ? { command } : {}),
    ...(primaryPath ? { path: primaryPath } : {}),
    ...(url ? { url } : {}),
    ...(title && !unwrappedMcp ? { title } : {}),
    acpAgent: agentId,
  };

  const mcpTarget = unwrappedMcp
    ? unwrappedMcp.serverName
      ? `${unwrappedMcp.serverName}/${unwrappedMcp.toolName}`
      : unwrappedMcp.toolName
    : '';
  const summaryTarget = command || primaryPath || url || mcpTarget || title || rawName || kind || '工具调用';
  const displayReason = `[acp:${agentId}] ${summaryTarget}`.slice(0, 200);

  return {
    evalTool,
    evalArgs,
    displayTool,
    displayArgs,
    displayReason,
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

    const { effectiveKind } = resolvePermissionToolInfo(params.toolCall);

    // 隔离凭据目录是不可豁免的硬规则：先于按模式放行，auto_allow / read_only / deny_all 也一律拒绝并审计。
    const rawInput = asRecord(params.toolCall?.rawInput);
    const candidatePaths = new Set([
      ...extractPaths(input.cwd, rawInput, params.toolCall?.locations),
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
        input.onPolicyDeny?.(mapAcpPermissionToolCall(input.agentId, input.cwd, params).displayTool);
        return selectRejectPermissionOutcome(options);
      }
    }

    if (mode === 'auto_allow' || mode === 'read_only' || mode === 'deny_all') {
      return selectPermissionOutcome(mode, effectiveKind || params.toolCall?.kind, options);
    }

    if (mode === 'follow_policy' && effectiveKind === 'think') {
      return selectAllowPermissionOutcome(options, false);
    }

    const mapped = mapAcpPermissionToolCall(input.agentId, input.cwd, params);
    const verdict = await input.services.evaluateCall({
      conversationId: input.conversationId,
      taskId: '',
      tool: mapped.evalTool,
      args: mapped.evalArgs,
    });

    if (verdict.decision === 'deny') {
      input.onPolicyDeny?.(mapped.displayTool);
      return selectRejectPermissionOutcome(options);
    }
    if (mode === 'follow_policy' && verdict.decision === 'allow') {
      return selectAllowPermissionOutcome(options, false);
    }
    if (mode === 'ask' && (input.sessionKind === 'routine' || input.sessionKind === 'swarm')) {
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
            : 'Swarm 成员会话无人值守，无法等待 ACP 权限审批。',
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
      forcePrompt: mode === 'ask',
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
      const latest = input.services.db.getApproval(approval.id);
      return selectAllowPermissionOutcome(options, Boolean(latest?.remember));
    }
    input.services.releaseApprovals?.(input.conversationId);
    if (fallback === 'aborted') {
      return { outcome: { outcome: 'cancelled' } };
    }
    return selectRejectPermissionOutcome(options);
  };
}
