import type {
  RequestPermissionRequest,
  RequestPermissionResponse,
} from '@agentclientprotocol/sdk/unstable';
import type { AcpPermissionMode } from '../../contracts/acp.js';
import { loadAcpConfig } from '../../domain/acp-config.js';
import { createLogger } from '../../log.js';
import type { AcpBridgeSessionKind } from '../acp-platform-bridge.js';
import { shouldPassRemoteFilePrecheckToBridge } from '../remote-file-approval.js';
import type { PluginServices } from '../services.js';
import { ACP_APPROVAL_WAIT_MS, awaitApprovalDecision } from './approval-wait.js';
import {
  collectShellCommands,
  isNativeEditCall,
  resolveRemoteFilePathExemption,
  resolveSecretsCheckRoots,
  trustedRemoteBashCommand,
} from './permission-exemptions.js';
import {
  mapAcpPermissionToolCall,
  resolvePermissionToolInfo,
  type MappedToolCall,
} from './permission-mapping.js';
import {
  selectAllowPermissionOutcome,
  selectPermissionOutcome,
  selectRejectPermissionOutcome,
} from './protocol-options.js';
import { isOneShotApprovalPlatformTool } from './tool-mapping.js';
import {
  collectSecretsCheckCandidates,
  collectToolPathStrings,
  evaluateWorkspaceEditGuard,
  findProtectedSecretsHit,
  resolveToolPathOwnership,
  WRITE_LIKE_TOOL_KINDS,
} from './tool-paths.js';

const log = createLogger('acp-permission-gate');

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
  background?: boolean;
  onBackgroundDeny?: (displayTool: string) => void;
  onPolicyDeny?: (displayTool: string, reason?: string) => void | Promise<void>;
  onApprovalDenied?: () => void;
  onPlatformToolApproved?: (tool: string, args: Record<string, unknown>, meta?: { approvalId?: string }) => void;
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
      input.services.db.audit({
        botId: input.botId,
        conversationId: input.conversationId,
        taskId: '',
        tool,
        capability,
        decision,
        detail,
      });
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

    if (verdict.decision === 'deny') {
      const allowOnce = !input.background && shouldPassRemoteFilePrecheckToBridge({
        trustedPlatformTool: info.trustedPlatformTool,
        trustedPlatformToolFromTitleOnly: info.trustedPlatformToolFromTitleOnly,
        unexpectedPlatformShell: info.unexpectedPlatformShell,
        hasNonPlatformShellSignal: info.hasNonPlatformShellSignal,
        hasWrapperShellAnomaly: info.hasWrapperShellAnomaly,
        forceAsk: Boolean(mapped.forceAsk),
        evalTool: mapped.evalTool,
        evalArgs: mapped.evalArgs,
        verdictRefused: verdict.refused,
      }) ? options.find((opt) => opt.kind === 'allow_once') : undefined;
      if (allowOnce) return { outcome: { outcome: 'selected', optionId: allowOnce.optionId } };
      await Promise.resolve(input.onPolicyDeny?.(mapped.displayTool, verdict.refused ?? verdict.reason));
      return selectRejectPermissionOutcome(options);
    }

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
      auditGate(
        mapped.displayTool,
        verdict.capability === 'none' ? 'fs.write.outside' : verdict.capability,
        'ask',
        '权限模式 workspace_edits：检测到未识别越界路径或路径扫描超限，已退回审批。',
      );
    }
    if (policyMode === 'follow_policy' && verdict.decision === 'allow' && !mapped.forceAsk && !blockedDangerousGit) {
      return selectAllowPermissionOutcome(options, false);
    }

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

    if (!deferred) return selectRejectPermissionOutcome(options);
    if (deferred.status === 'approved') return selectAllowPermissionOutcome(options, false);

    const approval = deferred.approval;
    const timeoutMs = Math.max(10, input.approvalWaitMs ?? ACP_APPROVAL_WAIT_MS);
    const decision = await awaitApprovalDecision(input.services, approval.id, {
      timeoutMs,
      conversationId: input.conversationId,
      signals: [input.signal],
    });
    if (decision.status === 'allowed') {
      if (input.signal?.aborted) return { outcome: { outcome: 'cancelled' } };
      if (info.trustedPlatformTool && isOneShotApprovalPlatformTool(info.trustedPlatformTool, isKernelAcpTool)) {
        input.onPlatformToolApproved?.(info.trustedPlatformTool, mapped.evalArgs, { approvalId: approval.id });
      }
      return selectAllowPermissionOutcome(options, decision.remember);
    }
    if (decision.status === 'aborted') return { outcome: { outcome: 'cancelled' } };
    if (decision.status === 'denied') input.onApprovalDenied?.();
    return selectRejectPermissionOutcome(options);
  };
}
