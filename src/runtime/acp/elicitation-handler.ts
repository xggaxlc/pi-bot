import { randomUUID } from 'node:crypto';
import {
  CLIENT_METHODS,
  type CompleteElicitationNotification,
  type CreateElicitationRequest,
  type CreateElicitationResponse,
  type ElicitationContentValue,
} from '@agentclientprotocol/sdk/unstable';
import type { McpElicitationResult } from '../../contracts/mcp.js';
import { createLogger } from '../../log.js';
import { globalMcpElicitationManager } from '../mcp-elicitation.js';

const log = createLogger('acp-elicitation');
const MAX_MESSAGE_SUMMARY = 160;

export interface AcpElicitationHandlerOptions {
  /** Agent 名，进 warn 日志。 */
  agentLabel: string;
  /** 这个 ACP 子进程专属的 pending key（供 clearServer 精确取消，不误伤同 agent 的其他会话）。 */
  serverName: string;
  /** 只有 dm 主对话才允许向用户提问；后台会话一律自动拒绝。 */
  allowElicitation: boolean;
  /** 仅用于自动拒绝时的 warn 日志。 */
  sessionKind?: string;
}

/** 每个 ACP 子进程一个 key：`acp:<agent>:<8位随机>`，关闭时只 cancel 本进程的 pending。 */
export function acpElicitationKey(agentLabel: string): string {
  return `acp:${agentLabel}:${randomUUID().slice(0, 8)}`;
}

export function cancelAcpElicitations(serverName: string): void {
  globalMcpElicitationManager.clearServer(serverName);
}

export function toAcpElicitationResponse(result: McpElicitationResult): CreateElicitationResponse {
  if (result.action !== 'accept') return { action: result.action };
  const content: Record<string, ElicitationContentValue> = {};
  for (const [key, value] of Object.entries(result.content ?? {})) {
    if (typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number') {
      content[key] = value;
    } else if (Array.isArray(value)) {
      content[key] = value.filter((item): item is string => typeof item === 'string');
    }
  }
  return { action: 'accept', content };
}

export function createAcpElicitationHandlers(options: AcpElicitationHandlerOptions): {
  onElicitationCreate: (context: { params: CreateElicitationRequest }) => Promise<CreateElicitationResponse>;
  onElicitationComplete: (context: { params: CompleteElicitationNotification }) => void;
} {
  return {
    onElicitationCreate: async (context) => {
      const params = context.params;
      const message = typeof params?.message === 'string' ? params.message : '';
      const summary = message.length > MAX_MESSAGE_SUMMARY ? `${message.slice(0, MAX_MESSAGE_SUMMARY)}…` : message;
      const scope = (params as { sessionId?: unknown; requestId?: unknown });
      const sessionId = typeof scope.sessionId === 'string'
        ? scope.sessionId
        : typeof scope.requestId === 'string'
          ? scope.requestId
          : '-';

      if (!options.allowElicitation) {
        log.warn(
          `ACP agent "${options.agentLabel}" 在无人值守会话（${options.sessionKind ?? 'unknown'}）请求 elicitation，` +
          `已自动拒绝并跳过提问：sessionId=${sessionId} message=${summary}`,
        );
        return { action: 'decline' };
      }

      const mode = (params as { mode?: unknown })?.mode;
      if (mode !== 'form') {
        log.warn(
          `ACP agent "${options.agentLabel}" 请求了 ${String(mode)} 模式的 elicitation，本平台未支持，已自动拒绝`,
        );
        return { action: 'decline' };
      }

      return toAcpElicitationResponse(
        await globalMcpElicitationManager.handleAcpCreate(options.serverName, params),
      );
    },
    onElicitationComplete: (context) => {
      globalMcpElicitationManager.clearAcpElicitation(context.params?.elicitationId);
    },
  };
}

export const ACP_ELICITATION_CREATE = CLIENT_METHODS.elicitation_create;
export const ACP_ELICITATION_COMPLETE = CLIENT_METHODS.elicitation_complete;
