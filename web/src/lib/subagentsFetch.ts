/**
 * 按 Bot 拉取分身列表的并发去重器。
 *
 * 切 Bot 时 `SubagentsSection`（折叠首拉 / 展开轮询）、`ChatMessageList`（卡片元数据补全）与
 * `useAppEvents`（断线重连同步）都会读取 `/api/subagents?botId=...`；同一 `botId` 在途期间复用同一份
 * HTTP 请求并汇总全部并发调用方的订阅，只要仍存在未取消的调用方就执行一次 `syncSubagentRuns`，
 * 避免前一个副作用 cleanup 导致后续活跃调用方错过同步或永久跳过重试。
 */
import { api } from './api';
import { syncSubagentRuns } from '../store/state';
import type { SubagentRun } from '../types';

export interface FetchSubagentsOptions {
  apiImpl?: <T>(path: string) => Promise<T>;
  onSync?: (botId: string, runs: SubagentRun[], requestStartedAt: number) => void;
  /** 锁屏 / 卸载 / 切走时阻止落地写回，由每个调用方各自传入。 */
  shouldSkipSync?: () => boolean;
}

interface SubagentSubscriber {
  onSync: (botId: string, runs: SubagentRun[], requestStartedAt: number) => void;
  shouldSkipSync?: () => boolean;
}

interface InflightEntry {
  epoch: number;
  subscribers: SubagentSubscriber[];
  promise: Promise<SubagentRun[] | null>;
}

const inflightByBotId = new Map<string, InflightEntry>();
let lockEpoch = 0;

export function clearSubagentInflightCache(): void {
  lockEpoch += 1;
  inflightByBotId.clear();
}

export async function fetchSubagentsForBot(
  botId: string,
  options: FetchSubagentsOptions = {},
): Promise<SubagentRun[] | null> {
  if (!botId) return null;
  const subscriber: SubagentSubscriber = {
    onSync: options.onSync ?? syncSubagentRuns,
    shouldSkipSync: options.shouldSkipSync,
  };

  const existing = inflightByBotId.get(botId);
  if (existing) {
    existing.subscribers.push(subscriber);
    const runs = await existing.promise;
    return runs && !subscriber.shouldSkipSync?.() ? runs : null;
  }

  const requester = options.apiImpl ?? api;
  const startedAt = Date.now();
  const entryEpoch = lockEpoch;
  const entry: InflightEntry = {
    epoch: entryEpoch,
    subscribers: [subscriber],
    promise: Promise.resolve(null),
  };

  entry.promise = (async (): Promise<SubagentRun[] | null> => {
    try {
      const list = await requester<SubagentRun[]>(`/api/subagents?botId=${encodeURIComponent(botId)}`);
      if (entryEpoch !== lockEpoch) return null;
      const normalized = Array.isArray(list) ? list : [];
      const activeSubscribers = entry.subscribers.filter((sub) => !sub.shouldSkipSync?.());
      if (activeSubscribers.length === 0) return null;
      activeSubscribers[0]!.onSync(botId, normalized, startedAt);
      return normalized;
    } catch {
      return null;
    } finally {
      if (inflightByBotId.get(botId) === entry) {
        inflightByBotId.delete(botId);
      }
    }
  })();

  inflightByBotId.set(botId, entry);
  const runs = await entry.promise;
  return runs && !subscriber.shouldSkipSync?.() ? runs : null;
}
