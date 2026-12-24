import type { DatabaseSync } from 'node:sqlite';
import type { Harness } from '@earendil-works/pi-durable';
import type { ApprovalRequester } from '../../contracts/work.js';

export interface FeishuRequesterDeps {
  db: DatabaseSync;
  harness: () => Harness;
  hasActiveAcpRun: (conversationId: string) => boolean;
}

/**
 * Whose Feishu message caused the turn that is asking for approval, for display on the card only. `null` whenever
 * that is not certain. `callId` is the native tool call, or the agent's own tool call id for an ACP permission
 * request; approvals raised by platform tools over the ACP bridge have none.
 */
export async function requesterOf(
  _deps: FeishuRequesterDeps,
  _call: { conversationId: string; callId?: string },
): Promise<ApprovalRequester | null> {
  return null;
}
