import type { BotConfig, ThreadEntry } from '../../../types';
import {
  classifyBotMessage,
  getPlatformNoticeLead,
  getSubagentDoneLead,
  getWorkerRoundLead,
  workBatchCount,
  workBatchLead,
  workerRoundOutcomeLabel,
} from '../../../lib/botMessageKind';
import { isExternalMcpSourceId } from '../../../lib/externalSource';
import { t as translate } from '../../../lib/i18n';

export function describeBotMessageTitle(
  entry: ThreadEntry,
  activeBotId?: string | null,
  getBot?: (id?: string) => BotConfig | undefined,
): string {
  const isOutgoing = Boolean(activeBotId && entry.from === activeBotId);
  const peerId = isOutgoing ? entry.to : entry.from;
  const kind = classifyBotMessage(entry);
  const peerIsExternal = isExternalMcpSourceId(peerId);
  const peerBot = peerIsExternal ? undefined : getBot ? getBot(peerId) : undefined;
  const peerName = peerIsExternal ? translate('common.externalAccess') : peerBot?.name ?? peerId ?? '';

  // Same classification as the transcript row (D222): a merged-receipt window is not a message between two bots, so
  // the title must not read 「发给 <自己> 的消息」 either.
  if (kind === 'work-batch') return workBatchLead(workBatchCount(entry));

  // Same classification as the transcript row (D123): the dialog title must not call a self-addressed round-end
  // notice 「发给 <自己> 的消息」 either.
  if (kind === 'worker-round' || kind === 'subagent-done') {
    const outcome = workerRoundOutcomeLabel(entry.roundStatus);
    const lead = kind === 'subagent-done' ? getSubagentDoneLead() : getWorkerRoundLead();
    return outcome ? `${lead} · ${outcome}` : lead;
  }

  if (kind === 'task-reply') {
    return isOutgoing
      ? (peerName ? translate('chat.row.titleDeliverTo', { name: peerName }) : translate('chat.row.titleDeliverAnon'))
      : (peerName ? translate('chat.row.titleReceiptFrom', { name: peerName }) : translate('chat.row.titleReceiptAnon'));
  }

  // Self-addressed, unknown notice kind: see `describeBotMessage` (D222). No peer name on either end, and empty ids
  // still mean「unknown peer」rather than「me」.
  if (entry.from && entry.from === entry.to) return getPlatformNoticeLead();

  return isOutgoing
    ? (peerName ? translate('chat.row.titleSentTo', { name: peerName }) : translate('chat.row.titleSentAnon'))
    : (peerName ? translate('chat.row.titleRecvFrom', { name: peerName }) : translate('chat.row.titleRecvAnon'));
}
