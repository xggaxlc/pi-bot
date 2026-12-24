import { feishuSourceId, splitFeishuSourceId, type FeishuMessageRecord } from '../../db/feishu.js';

const REQUEST_PREFIX = 'feishu:';

/** `feishu:<bot>:<message>`, plus `:rN` after the platform withdrew and resubmitted it. */
export function feishuRequestId(row: Pick<FeishuMessageRecord, 'botId' | 'messageId' | 'gen'>): string {
  return `${REQUEST_PREFIX}${feishuSourceId(row.botId, row.messageId)}${row.gen > 0 ? `:r${row.gen}` : ''}`;
}

export function isFeishuRequestId(requestId: string): boolean {
  return requestId.startsWith(REQUEST_PREFIX);
}

/** The row a request id belongs to, whatever its generation. */
export function parseFeishuRequestId(requestId: string): [botId: string, messageId: string] | undefined {
  if (!isFeishuRequestId(requestId)) return undefined;
  return splitFeishuSourceId(requestId.slice(REQUEST_PREFIX.length).replace(/:r\d+$/, ''));
}
