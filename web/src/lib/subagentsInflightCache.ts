/**
 * 分身列表在途请求的会话内缓存。中性模块：不得值导入 `auth.ts` / `api/client.ts` / `sessionReset.ts`。
 */
import type { SubagentRun } from '../types';

export interface SubagentSubscriber {
  onSync: (botId: string, runs: SubagentRun[], requestStartedAt: number) => void;
  shouldSkipSync?: () => boolean;
}

export interface InflightEntry {
  epoch: number;
  subscribers: SubagentSubscriber[];
  promise: Promise<SubagentRun[] | null>;
}

export const inflightByBotId = new Map<string, InflightEntry>();
export let lockEpoch = 0;

export function clearSubagentInflightCache(): void {
  lockEpoch += 1;
  inflightByBotId.clear();
}
