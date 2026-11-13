import type { BotConfig, ThreadEntry } from '../../../types';
import {
  classifyBotMessage,
  SUBAGENT_DONE_LEAD,
  WORKER_ROUND_LEAD,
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

  return isOutgoing
    ? (peerName ? `发给 ${peerName} 的消息` : '发出的消息')
    : (peerName ? `来自 ${peerName} 的消息` : '收到的消息');
}
