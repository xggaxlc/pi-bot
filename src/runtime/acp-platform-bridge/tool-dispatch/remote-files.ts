import { BACKGROUND_CONTEXT, withAbortSignal } from '@earendil-works/chord/context';
import type { BotConfig } from '../../../domain/types.js';
import {
  ACP_REMOTE_FILE_MAX_BYTES,
  executeRemoteFileTool,
  isRemoteFileTool,
  type RemoteFileToolName,
} from '../../../plugins/remote-files.js';
import {
  awaitBridgeToolApproval,
  toBridgeToolResult,
  type BridgeApprovalDeps,
} from '../bridge-approval.js';
import type { AcpBridgeSessionContext, BridgeToolResult } from '../types.js';

const REMOTE_FILE_LABELS: Record<RemoteFileToolName, string> = {
  remote_read: '远程读取文件',
  remote_edit: '远程编辑文件',
  remote_write: '远程写入文件',
  remote_grep: '远程搜索代码',
  remote_glob: '远程查找文件',
};

export function isRemoteFileBridgeTool(toolName: string): toolName is RemoteFileToolName {
  return isRemoteFileTool(toolName);
}

export async function runRemoteFileBridgeTool(
  deps: BridgeApprovalDeps,
  context: AcpBridgeSessionContext,
  bot: BotConfig,
  toolName: RemoteFileToolName,
  args: Record<string, unknown>,
): Promise<BridgeToolResult> {
  const services = deps.getServices();
  if (!services) {
    return { text: 'Error: 平台服务尚未就绪', isError: true };
  }

  const label = REMOTE_FILE_LABELS[toolName];
  const approval = await awaitBridgeToolApproval({
    deps,
    services,
    context,
    toolName,
    args,
    label,
  });
  if (approval.ok === false) return approval.result;

  const isTurnAborted = () =>
    Boolean(deps.isTurnAborted?.(context.conversationId) || deps.getTurnAbort?.(context.conversationId)?.aborted);
  if (isTurnAborted()) {
    return { text: `本轮已中止，${label}未执行。`, isError: true };
  }

  const signal = deps.getTurnAbort?.(context.conversationId);
  const ctx = signal ? withAbortSignal(signal, BACKGROUND_CONTEXT) : BACKGROUND_CONTEXT;
  const result = await executeRemoteFileTool({
    services,
    toolName,
    args,
    ctx,
    maxOutputBytes: ACP_REMOTE_FILE_MAX_BYTES,
  });

  // 审计只记机器、路径/动作与放行方式，绝不记录文件正文。
  const machine = typeof args.machine === 'string' && args.machine.trim() ? args.machine.trim() : 'unknown';
  const rawPath = typeof args.path === 'string' && args.path.trim() ? args.path.trim() : '(cwd)';
  services.db?.audit?.({
    botId: bot.id,
    conversationId: context.conversationId,
    tool: toolName,
    capability: approval.verdict.capability,
    decision: 'allow',
    detail: `${approval.approvalSource}：[ssh:${machine}] ${rawPath}${result.isError ? '（失败）' : ''}`,
  });

  return toBridgeToolResult(result.output, result.isError);
}
