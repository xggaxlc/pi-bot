import type { Context } from 'hono';
import { checkUpdate } from '../ops/update-git/index.js';
import type { UpdateCheckResult } from '../ops/update-git/index.js';

/**
 * `GET /api/system/update-status` 的进程内缓存。
 *
 * 这个接口每次回源都要 `git fetch` 一次远端（子进程 + 网络，几百毫秒起步），而侧栏角标会周期性来问
 * 「有没有新版本」——没有缓存的话，「打开几个标签页」就等于「对远端做几次 fetch」。缓存只在进程内存里：
 * 进程重启自然失效，**不落盘**，因为「有没有新版本」是随时会变的外部事实，持久化一份旧结论只会骗人。
 */

/** 成功结果的缓存时长：10 分钟。远端 master 的节奏远慢于此，够新鲜。 */
export const UPDATE_STATUS_TTL_MS = 600_000;

/**
 * 失败结果（结果里带 `error`）的缓存时长：60 秒。
 *
 * 失败不是「答案」，只是「这次没问到」。用 10 分钟去缓存一次网络抖动，会让更新角标十分钟不出现；
 * 但也不能不缓存——真断网时每个请求都去撞一次 10 秒超时的 `git fetch` 更糟。60 秒是个折中：
 * 抖动一次只耽误一次轮询，持续失败也不会变成对远端的压力。
 */
export const UPDATE_STATUS_ERROR_TTL_MS = 60_000;

export interface UpdateStatusCacheOptions {
  /** 真正的查询函数；测试注入假实现，默认 `checkUpdate`（读 package.json + git fetch）。 */
  check?: () => Promise<UpdateCheckResult>;
  /** 成功结果的 TTL（毫秒）。 */
  ttlMs?: number;
  /** 带 `error` 结果的 TTL（毫秒）。 */
  errorTtlMs?: number;
  /** 时钟；测试注入以推进 TTL，不用假等待。 */
  now?: () => number;
}

export interface UpdateStatusCache {
  /** 取更新状态；`force` 绕过缓存（关于页的「检查更新」按钮用），但仍然共享在途请求。 */
  get(options?: { force?: boolean }): Promise<UpdateCheckResult>;
  /** 丢掉缓存与在途请求（测试与排障用）。 */
  reset(): void;
}

/** `?force=1` / `?refresh=1`：只认这两种真值写法，其余（含空串、`0`、`false`）都当没传。 */
export function isForceQuery(value: string | undefined | null): boolean {
  return value === '1' || value === 'true';
}

/** 更新状态的内存缓存。成功结果 10 分钟、错误结果 60 秒，在途请求合并成一次。 */
export function createUpdateStatusCache(options: UpdateStatusCacheOptions = {}): UpdateStatusCache {
  const check = options.check ?? (() => checkUpdate());
  const ttlMs = options.ttlMs ?? UPDATE_STATUS_TTL_MS;
  const errorTtlMs = options.errorTtlMs ?? UPDATE_STATUS_ERROR_TTL_MS;
  const now = options.now ?? Date.now;

  let cached: { result: UpdateCheckResult; expiresAt: number } | null = null;
  /** 在途请求：并发去重，10 个请求只跑一次 `git fetch`。 */
  let inflight: Promise<UpdateCheckResult> | null = null;

  async function run(): Promise<UpdateCheckResult> {
    try {
      const result = await check();
      // `error` 是「没问到」，不是「没有更新」：它同样有 `hasUpdate:false`，所以要按 error 单独给短 TTL。
      const ttl = result.error ? errorTtlMs : ttlMs;
      cached = { result, expiresAt: now() + ttl };
      return result;
    } finally {
      // 无论成功失败都放掉在途槽：失败的结论已经（按短 TTL）落进缓存，下一次请求自己判断该不该重查。
      inflight = null;
    }
  }

  return {
    get(opts: { force?: boolean } = {}): Promise<UpdateCheckResult> {
      if (!opts.force && cached && now() < cached.expiresAt) {
        return Promise.resolve(cached.result);
      }
      if (inflight) return inflight;
      inflight = run();
      return inflight;
    },
    reset(): void {
      cached = null;
      inflight = null;
    },
  };
}

/**
 * 路由层：解析 `force`/`refresh` 后交给缓存。
 *
 * 单独抽出来是为了能被测试直接挂到一个空 Hono 上，不必为了验证「`?force=1` 真的绕过缓存」
 * 去起整个 `src/server.ts`（那会连带拉模型、durable、调度器等一大堆东西）。
 */
export function createUpdateStatusHandler(cache: UpdateStatusCache) {
  return async (c: Context) => {
    const force = isForceQuery(c.req.query('force')) || isForceQuery(c.req.query('refresh'));
    return c.json(await cache.get({ force }));
  };
}

/** 进程内共享的一份缓存：路由用它，所以重启即失效、也没有跨进程共享的幻觉。 */
export const updateStatusCache = createUpdateStatusCache();
