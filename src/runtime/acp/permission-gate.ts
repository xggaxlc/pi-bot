import path from 'node:path';
import type {
  RequestPermissionRequest,
  RequestPermissionResponse,
} from '@agentclientprotocol/sdk/unstable';
import { loadAcpConfig } from '../../domain/acp-config.js';
import type { AcpBridgeSessionKind } from '../acp-platform-bridge.js';
import { isProtectedSecretsTarget } from '../approval-helpers.js';
import type { PluginServices } from '../services.js';
import {
  extractAcpToolMetaName,
  selectAllowPermissionOutcome,
  selectPermissionOutcome,
  selectRejectPermissionOutcome,
} from './protocol-options.js';
import { mapAcpToolKindToRegisteredName, unwrapMcpToolCallInput } from './tool-mapping.js';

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
    out.push(path.isAbsolute(trimmed) ? trimmed : path.resolve(cwd, trimmed));
  };
  const scanRecord = (rec: Record<string, unknown> | undefined) => {
    if (!rec) return;
    for (const key of ['path', 'file_path', 'filePath', 'target', 'file', 'destination', 'src', 'cwd']) {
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
  const unwrappedMcp = unwrapMcpToolCallInput(rawName, title, rawInput);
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
    ? mapAcpToolKindToRegisteredName(undefined, rawName, title, rawInput)
    : rawName || kind || 'acp_tool';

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
  }

  const displayArgs: Record<string, unknown> = {
    ...rawInput,
    ...(unwrappedMcp?.arguments ?? {}),
    ...(command ? { command } : {}),
    ...(primaryPath ? { path: primaryPath } : {}),
    ...(url ? { url } : {}),
    ...(title ? { title } : {}),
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
    const candidatePaths = extractPaths(input.cwd, rawInput, params.toolCall?.locations);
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
      return selectRejectPermissionOutcome(options);
    }
    if (mode === 'follow_policy' && verdict.decision === 'allow') {
      return selectAllowPermissionOutcome(options, false);
    }
    if (mode === 'ask' && input.sessionKind === 'routine') {
      input.services.db.audit({
        botId: input.botId,
        conversationId: input.conversationId,
        taskId: '',
        tool: mapped.displayTool,
        capability: verdict.capability,
        decision: 'deny',
        detail: '定时任务无人值守，无法等待 ACP 权限审批。',
      });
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
