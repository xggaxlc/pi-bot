/**
 * 外部 MCP 接入的并发与限流闸门：
 * - `WaiterGate`：`wait_task` 真正挂起等待时占用的名额（每客户端 + 全局），超额立即拒绝而不是空等；
 * - `ClientRateLimiter`：`POST /mcp` 按 OAuth clientId 的令牌桶限流。
 *
 * 两者都只在内存里记少量计数/桶，并在名额释放或桶回满后删除空条目，避免随客户端数量无限增长。
 */

export const DEFAULT_MAX_WAITERS_PER_CLIENT = 8;
export const DEFAULT_MAX_WAITERS_GLOBAL = 32;
/** 单个 JSON-RPC batch 内允许真正挂起等待的 `wait_task` 数。 */
export const DEFAULT_MAX_WAITERS_PER_BATCH = 4;
/** `POST /mcp` 每客户端令牌桶容量（突发上限）。 */
export const DEFAULT_MCP_RATE_LIMIT_BURST = 240;
/** `POST /mcp` 每客户端每分钟补充的令牌数。 */
export const DEFAULT_MCP_RATE_LIMIT_PER_MINUTE = 600;

export class WaiterGate {
  private readonly perClient = new Map<string, number>();
  private total = 0;

  constructor(
    private readonly maxPerClient: number,
    private readonly maxGlobal: number,
  ) {}

  get globalCount(): number {
    return this.total;
  }

  clientCount(clientId: string): number {
    return this.perClient.get(clientId) ?? 0;
  }

  /** 尝试占用一个等待名额；成功返回释放函数（幂等），失败返回 undefined。 */
  tryAcquire(clientId: string): (() => void) | undefined {
    const current = this.clientCount(clientId);
    if (current >= this.maxPerClient || this.total >= this.maxGlobal) return undefined;
    this.perClient.set(clientId, current + 1);
    this.total += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = (this.perClient.get(clientId) ?? 1) - 1;
      if (next <= 0) this.perClient.delete(clientId);
      else this.perClient.set(clientId, next);
      this.total = Math.max(0, this.total - 1);
    };
  }
}

interface Bucket {
  tokens: number;
  updatedAt: number;
}

export class ClientRateLimiter {
  private readonly buckets = new Map<string, Bucket>();
  private lastSweep = 0;
  private readonly refillPerMs: number;

  constructor(
    private readonly burst: number,
    perMinute: number,
    private readonly now: () => number,
  ) {
    this.refillPerMs = perMinute / 60_000;
  }

  /** 消耗一个令牌；没有令牌时返回 false。burst <= 0 视为不限流。 */
  allow(clientId: string): boolean {
    if (this.burst <= 0) return true;
    const now = this.now();
    this.sweep(now);
    const bucket = this.buckets.get(clientId) ?? { tokens: this.burst, updatedAt: now };
    const elapsed = Math.max(0, now - bucket.updatedAt);
    bucket.tokens = Math.min(this.burst, bucket.tokens + elapsed * this.refillPerMs);
    bucket.updatedAt = now;
    if (bucket.tokens < 1) {
      this.buckets.set(clientId, bucket);
      return false;
    }
    bucket.tokens -= 1;
    this.buckets.set(clientId, bucket);
    return true;
  }

  get size(): number {
    return this.buckets.size;
  }

  /** 定期清掉已经回满的桶（它们与不存在等价）。 */
  private sweep(now: number): void {
    if (now - this.lastSweep < 60_000 && this.buckets.size < 1000) return;
    this.lastSweep = now;
    for (const [key, bucket] of this.buckets) {
      const tokens = bucket.tokens + Math.max(0, now - bucket.updatedAt) * this.refillPerMs;
      if (tokens >= this.burst) this.buckets.delete(key);
    }
  }
}
