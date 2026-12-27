import { MAX_SCREENSHOT_BASE64_CHARS } from '../../plugins/browser-ext.js';
import { ACP_APPROVAL_WAIT_MS, awaitApprovalDecision, releaseConversationApprovals } from '../acp/approval-wait.js';
import type { PluginServices } from '../services.js';
import type { OneShotApprovalScope } from './approval-ticket.js';
import type {
  AcpBridgeSessionContext,
  AcpPlatformBridgeOptions,
  BridgeToolContentBlock,
  BridgeToolResult,
} from './types.js';

export interface BridgeApprovalDeps {
  getServices: () => PluginServices | undefined;
  options: AcpPlatformBridgeOptions;
  getTurnAbort?: (conversationId: string) => AbortSignal | undefined;
  isTurnAborted?: (conversationId: string) => boolean;
  consumeOneShotApproval?: (scope: OneShotApprovalScope, tool: string, args: Record<string, unknown>) => boolean;
}

export type BridgeApprovalVerdict = Awaited<ReturnType<PluginServices['evaluateCall']>>;

export async function awaitBridgeToolApproval(input: {
  deps: BridgeApprovalDeps;
  services: PluginServices;
  context: AcpBridgeSessionContext;
  toolName: string;
  args: Record<string, unknown>;
  /** 面向用户的中文操作名（用于拒绝/超时/无通道提示）。 */
  label: string;
}): Promise<
  | { ok: true; verdict: BridgeApprovalVerdict; approvalSource: '审批后执行' | '策略放行' }
  | { ok: false; result: BridgeToolResult }
> {
  const { deps, services, context, toolName, args, label } = input;
  const isTurnAborted = () =>
    Boolean(deps.isTurnAborted?.(context.conversationId) || deps.getTurnAbort?.(context.conversationId)?.aborted);
  const abortedResult: BridgeToolResult = {
    text: `本轮已中止，等待审批的${label}未执行。`,
    isError: true,
  };

  if (isTurnAborted()) return { ok: false, result: abortedResult };

  const verdict = await services.evaluateCall({
    conversationId: context.conversationId,
    taskId: '',
    tool: toolName,
    args,
  });
  if (isTurnAborted()) return { ok: false, result: abortedResult };
  if (verdict.decision === 'deny') {
    return {
      ok: false,
      result: {
        text: verdict.refused ?? `策略禁止该操作（${verdict.capability}）：${verdict.reason}`,
        isError: true,
      },
    };
  }

  let approvalSource: '审批后执行' | '策略放行' = '策略放行';
  if (verdict.decision === 'ask') {
    if (isTurnAborted()) return { ok: false, result: abortedResult };
    const reused =
      deps.consumeOneShotApproval?.(
        {
          conversationId: context.conversationId,
          botId: context.botId,
          agentId: context.agentId ?? '',
        },
        toolName,
        args,
      ) === true;
    if (reused) {
      approvalSource = '审批后执行';
    } else {
      const request = {
        conversationId: context.conversationId,
        taskId: '',
        tool: toolName,
        capability: verdict.capability,
        args,
        reason: verdict.reason,
      };
      const deferred = services.deferApproval
        ? await services.deferApproval(request)
        : (await services.requestApproval(request))
          ? ({ status: 'approved' as const })
          : undefined;
      if (!deferred) {
        return {
          ok: false,
          result: {
            text: `策略要求这次${label}先经人确认，但当前会话没有可回传的审批通道，操作未执行。`,
            isError: true,
          },
        };
      }
      if (deferred.status !== 'approved') {
        if (isTurnAborted()) {
          releaseConversationApprovals(services, context.conversationId);
          return { ok: false, result: abortedResult };
        }
        const waitMs = Math.max(10, deps.options.approvalWaitMs ?? ACP_APPROVAL_WAIT_MS);
        const signal = deps.getTurnAbort?.(context.conversationId);
        const decision = await awaitApprovalDecision(services, deferred.approval.id, {
          timeoutMs: waitMs,
          conversationId: context.conversationId,
          signals: [signal],
          isAborted: isTurnAborted,
        });
        if (decision.status === 'denied') {
          return {
            ok: false,
            result: {
              text: `用户拒绝了这次${label}（${deferred.approval.capability}），操作未执行。不要重试同一操作，把需要做的事写进回复里问用户。`,
              isError: true,
            },
          };
        }
        if (decision.status === 'aborted' || isTurnAborted()) {
          return { ok: false, result: abortedResult };
        }
        if (decision.status === 'timeout') {
          const minutes = Math.max(1, Math.round(waitMs / 60_000));
          return {
            ok: false,
            result: {
              text: `等待用户审批超过 ${minutes} 分钟，${label}未执行；审批卡已撤回。`,
              isError: true,
            },
          };
        }
        approvalSource = '审批后执行';
      }
    }
  }

  return { ok: true, verdict, approvalSource };
}

/** 将 pi-durable 工具输出数组转换为 BridgeToolResult（含图片上限保护与多模态 content block）。 */
export function toBridgeToolResult(
  output: unknown,
  isError?: boolean,
  oversizedImageFallback = (mb: string) =>
    `图片已降级为文字说明（桥接层拦截超限图片）：base64 约 ${mb} MB，超过上限 ${MAX_SCREENSHOT_BASE64_CHARS} 字符。`,
): BridgeToolResult {
  const blocks: BridgeToolContentBlock[] = [];
  const textParts: string[] = [];
  let hasImage = false;
  let totalImageBase64Chars = 0;
  if (Array.isArray(output)) {
    for (const item of output) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as { type?: unknown; text?: unknown; data?: unknown; mimeType?: unknown };
      if (rec.type === 'text' && typeof rec.text === 'string') {
        blocks.push({ type: 'text', text: rec.text });
        textParts.push(rec.text);
      } else if (rec.type === 'image' && typeof rec.data === 'string' && typeof rec.mimeType === 'string') {
        if (totalImageBase64Chars + rec.data.length > MAX_SCREENSHOT_BASE64_CHARS) {
          const mb = ((rec.data.length * 3) / 4 / (1024 * 1024)).toFixed(2);
          const fallback = oversizedImageFallback(mb);
          blocks.push({ type: 'text', text: fallback });
          textParts.push(fallback);
          continue;
        }
        totalImageBase64Chars += rec.data.length;
        blocks.push({ type: 'image', data: rec.data, mimeType: rec.mimeType });
        hasImage = true;
      }
    }
  }
  const text = textParts.join('\n');
  return {
    text,
    ...(hasImage || blocks.length > 1 ? { content: blocks } : {}),
    ...(isError ? { isError: true } : {}),
  };
}
