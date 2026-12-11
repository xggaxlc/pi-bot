/**
 * 设置 → 浏览器：列表排序、短 assetId 与自动刷新判定（纯函数，便于单测）。
 */

export interface BrowserAsset {
  assetId: string;
  label: string;
  connected: boolean;
  connectedAt?: number;
  createdAt: number;
  lastSeenAt: number;
  revoked: boolean;
  /** 当前连接的对端地址；未连接时缺省。 */
  remoteAddress?: string;
  /** 平台派生的连接来源；未连接时缺省。 */
  origin?: 'local' | 'remote';
  /** 远程地址命中已注册机器时的机器名。 */
  remoteMachineName?: string;
}

/** 短 assetId 尾码：列表里区分同名浏览器，如 `…9tq2`。 */
export function browserAssetShortCode(assetId: string): string {
  const tail = assetId.trim().slice(-4);
  return tail ? `…${tail}` : '';
}

/** 已连接优先，其次上次连接时间倒序；同时间按 assetId 保证稳定顺序。 */
export function sortBrowserAssets<T extends Pick<BrowserAsset, 'assetId' | 'connected' | 'lastSeenAt'>>(
  assets: readonly T[],
): T[] {
  return [...assets].sort((a, b) => {
    if (a.connected !== b.connected) return a.connected ? -1 : 1;
    if (b.lastSeenAt !== a.lastSeenAt) return b.lastSeenAt - a.lastSeenAt;
    return a.assetId.localeCompare(b.assetId);
  });
}

/** 页面重新可见：只在 hidden → visible 时刷新，避免同一轮 visibilitychange 重复请求。 */
export function becameVisible(previous: string, next: string): boolean {
  return previous !== 'visible' && next === 'visible';
}

/** 自动刷新节流：可见性恢复与窗口 focus 可能同时触发，最小间隔内只刷新一次。 */
export function shouldAutoRefresh(
  lastRefreshAt: number,
  now: number,
  minIntervalMs = 1500,
): boolean {
  return lastRefreshAt <= 0 || now - lastRefreshAt >= minIntervalMs;
}
