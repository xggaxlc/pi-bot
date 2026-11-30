/**
 * 按 Bot 拉取分身列表的并发去重器。
 *
 * 切 Bot 时 `SubagentsSection`（折叠首拉 / 展开轮询）、`ChatMessageList`（卡片元数据补全）与
 * `useAppEvents`（断线重连同步）都会读取 `/api/subagents?botId=...`；同一份请求在途期间复用同一个
 * HTTP 请求并汇总全部并发调用方的订阅，只要仍存在未取消的调用方就执行一次 `syncSubagentRuns`，
 * 避免前一个副作用 cleanup 导致后续活跃调用方错过同步或永久跳过重试。
 *
 * 去重键是 **`botId` + 规范化后的 query**，不是光 `botId`（#547 review B2）：
 * 以前 URL 写死在函数里、键只有 `botId`，今天三个调用方参数一致所以安全；将来谁加一个 `?status=active`，
 * 就会拿到另一个调用方的**全量**列表（键相同 → 复用在途请求 → A 的数据被当成 B 的结果写回），
 * 而且是静默的：请求只发一次，谁都看不出错。
 *
 * 因此额外条件走 {@link FetchSubagentsOptions.query}（按键排序后编码成 query 串，进键也进 URL），
 * 而不是让调用方自己拼 URL —— 拼在 `apiImpl` 里的请求拿不到独立键，上面那条静默串数据依然成立。
 */
import { api } from './api';
import { syncSubagentRuns } from '../store/state';
import type { SubagentRun } from '../types';

/** 追加到 `/api/subagents` 上的查询条件。`undefined` / `null` 值等于没传。 */
export type SubagentsQuery = Record<string, string | number | boolean | null | undefined>;

export interface FetchSubagentsOptions {
  apiImpl?: <T>(path: string) => Promise<T>;
  onSync?: (botId: string, runs: SubagentRun[], requestStartedAt: number) => void;
  /** 锁屏 / 卸载 / 切走时阻止落地写回，由每个调用方各自传入。 */
  shouldSkipSync?: () => boolean;
  /** 额外查询条件（如 `{ status: 'active' }`）：**同一个 botId 的不同 query 是不同请求**。 */
  query?: SubagentsQuery;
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

const inflightByKey = new Map<string, InflightEntry>();
let lockEpoch = 0;

/**
 * `query` 的规范化形式：丢掉空值、按键排序、键与值各自 `encodeURIComponent`。
 *
 * 排序是关键 —— `{a,b}` 与 `{b,a}` 是同一个请求，不该各发一次；编码则是为了让键与 URL 用**同一份**
 * 字符串，避免「键相同、URL 不同」这种最难查的错配。
 */
export function normalizeSubagentsQuery(query?: SubagentsQuery): string {
  if (!query) return '';
  const pairs: string[] = [];
  for (const key of Object.keys(query).sort()) {
    const value = query[key];
    if (value === undefined || value === null) continue;
    pairs.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
  }
  return pairs.join('&');
}

function inflightKey(botId: string, normalizedQuery: string): string {
  // `\u0000` 分隔：botId 与 query 里都不可能出现的字符，`a` + `bc` 与 `ab` + `c` 撞不到一起。
  return `${botId}\u0000${normalizedQuery}`;
}

export function clearSubagentInflightCache(): void {
  lockEpoch += 1;
  inflightByKey.clear();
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

  const normalizedQuery = normalizeSubagentsQuery(options.query);
  const key = inflightKey(botId, normalizedQuery);

  const existing = inflightByKey.get(key);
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
  const path = `/api/subagents?botId=${encodeURIComponent(botId)}${normalizedQuery ? `&${normalizedQuery}` : ''}`;

  entry.promise = (async (): Promise<SubagentRun[] | null> => {
    try {
      const list = await requester<SubagentRun[]>(path);
      if (entryEpoch !== lockEpoch) return null;
      const normalized = Array.isArray(list) ? list : [];
      const activeSubscribers = entry.subscribers.filter((sub) => !sub.shouldSkipSync?.());
      if (activeSubscribers.length === 0) return null;
      activeSubscribers[0]!.onSync(botId, normalized, startedAt);
      return normalized;
    } catch {
      return null;
    } finally {
      if (inflightByKey.get(key) === entry) {
        inflightByKey.delete(key);
      }
    }
  })();

  inflightByKey.set(key, entry);
  const runs = await entry.promise;
  return runs && !subscriber.shouldSkipSync?.() ? runs : null;
}
