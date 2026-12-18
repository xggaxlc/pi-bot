import type { UserMessage } from '@earendil-works/pi-ai';
import { neutralizeIdentityPrefixes, sanitizeXmlAttr } from '../security/external-content.js';
import { renderPrompt } from '../prompts/render.js';
import { EXTERNAL_MCP_SOURCE_NAME, isExternalMcpSourceId } from '../contracts/external-mcp.js';

export interface TaskCardContextInput {
  direction: 'inbound' | 'outbound';
  phase?: 'open' | 'delivered';
  taskId: string;
  title: string;
  peerBotId: string;
  peerBotName?: string;
  status: string;
  at: number;
}

function singleLine(text: string): string {
  return text.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function formatPeerDisplay(peerBotId: string, peerBotName?: string): string {
  if (isExternalMcpSourceId(peerBotId)) return EXTERNAL_MCP_SOURCE_NAME;
  const trimmedName = (peerBotName ?? '').trim();
  if (trimmedName && trimmedName !== peerBotId) {
    return `${singleLine(neutralizeIdentityPrefixes(trimmedName))}（${peerBotId}）`;
  }
  return peerBotId;
}

function terminalStatusLabel(status: string): string {
  switch (status) {
    case 'completed':
      return '已完成';
    case 'failed':
      return '已失败';
    case 'timeout':
      return '已超时';
    case 'cancelled':
      return '已取消';
    default:
      return '已结束';
  }
}

/**
 * 为主对话里的 `app.task-card` 构造简短的被动知情上下文，避免 Bot 误以为需要主动展开读取全部详情。
 */
export function taskCardModelMessage(input: TaskCardContextInput): readonly UserMessage[] {
  const safeId = sanitizeXmlAttr(input.taskId);
  const peerDisplay = formatPeerDisplay(input.peerBotId, input.peerBotName);
  const peerIdForAttr = isExternalMcpSourceId(input.peerBotId) ? EXTERNAL_MCP_SOURCE_NAME : input.peerBotId;
  const safeTitle = singleLine(neutralizeIdentityPrefixes(input.title.trim() || safeId));

  let summary: string;
  if (input.direction === 'inbound' && input.phase === 'delivered') {
    const statusLabel = terminalStatusLabel(input.status);
    summary = `记录：来自 ${peerDisplay} 的任务 #${safeId}「${safeTitle}」${statusLabel}（在独立任务会话中结束）。仅作背景知情，不要主动读取详情；仅当后续对话明确涉及该任务时，再按需用 get_task（taskId: "${safeId}"）查看结论与说明，必要时再按需查执行会话。`;
  } else if (input.direction === 'inbound') {
    summary = `记录：你收到了来自 ${peerDisplay} 的任务 #${safeId}「${safeTitle}」（独立任务会话执行中）。仅作背景知情，不要主动读取详情；仅当后续对话明确涉及该任务时，再按需用 get_task（taskId: "${safeId}"）查看摘要，必要时再按需查执行会话。`;
  } else {
    summary = `记录：已向 ${peerDisplay} 派发任务 #${safeId}「${safeTitle}」。仅作背景知情，不要主动读取详情；仅当后续对话明确涉及该任务时，再按需用 get_task（taskId: "${safeId}"）查看进展与结论。`;
  }

  const text = renderPrompt('events/task-card-context', {
    card: {
      direction: sanitizeXmlAttr(input.direction),
      id: safeId,
      peerId: sanitizeXmlAttr(peerIdForAttr),
      status: sanitizeXmlAttr(input.status),
      summary,
    },
  });

  return [{ role: 'user', content: [{ type: 'text', text }], timestamp: input.at }];
}
