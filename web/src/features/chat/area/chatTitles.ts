import type { BotConfig, ThreadEntry } from '../../../types';
import {
  classifyBotMessage,
  PLATFORM_NOTICE_LEAD,
  SUBAGENT_DONE_LEAD,
  WORKER_ROUND_LEAD,
  workBatchCount,
  workBatchLead,
  workerRoundOutcomeLabel,
} from '../../../lib/botMessageKind';

export function describeBotMessageTitle(
  entry: ThreadEntry,
  activeBotId?: string | null,
  getBot?: (id?: string) => BotConfig | undefined,
): string {
  const isOutgoing = Boolean(activeBotId && entry.from === activeBotId);
  const peerId = isOutgoing ? entry.to : entry.from;
  const kind = classifyBotMessage(entry);
  const peerBot = getBot ? getBot(peerId) : undefined;
  const peerName = peerBot?.name ?? peerId ?? '';

  // Same classification as the transcript row (D222): a merged-receipt window is not a message between two bots, so
  // the title must not read 「发给 <自己> 的消息」 either.
  if (kind === 'work-batch') return workBatchLead(workBatchCount(entry));

  // Same classification as the transcript row (D123): the dialog title must not call a self-addressed round-end
  // notice 「发给 <自己> 的消息」 either.
  if (kind === 'worker-round' || kind === 'subagent-done') {
    const outcome = workerRoundOutcomeLabel(entry.roundStatus);
    const lead = kind === 'subagent-done' ? SUBAGENT_DONE_LEAD : WORKER_ROUND_LEAD;
    return outcome ? `${lead} · ${outcome}` : lead;
  }

  if (kind === 'task-reply') {
    return isOutgoing
      ? (peerName ? `交付给 ${peerName} 的任务成果` : '交付的任务成果')
      : (peerName ? `来自 ${peerName} 的任务成果回执` : '任务成果回执');
  }

  // Self-addressed, unknown notice kind: see `describeBotMessage` (D222). No peer name on either end, and empty ids
  // still mean「unknown peer」rather than「me」.
  if (entry.from && entry.from === entry.to) return PLATFORM_NOTICE_LEAD;

  return isOutgoing
    ? (peerName ? `发给 ${peerName} 的消息` : '发出的消息')
    : (peerName ? `来自 ${peerName} 的消息` : '收到的消息');
}
