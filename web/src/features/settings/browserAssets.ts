/**
 * 设置 → 浏览器：列表排序、名称展示/改名与自动刷新判定（纯函数，便于单测）。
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
  /** 扩展连上来时上报的自身版本（`manifest.version`）；老版本扩展或未连接时缺省。 */
  version?: string;
  /** 服务端拿 `version` 跟平台内置版本比的结论（见 `src/runtime/version-compare.ts`）。 */
  versionState?: BrowserExtVersionState;
}

/** 与 `src/runtime/version-compare.ts` 的四种状态对齐（前端不自己比版本字符串）。 */
export type BrowserExtVersionState = 'upToDate' | 'outdated' | 'newer' | 'unknown';

/** 浏览器名称上限（与扩展弹窗、服务端一致，按码点计）。 */
export const BROWSER_NAME_MAX_LENGTH = 30;

/** 列表标题：只显示名字（去首尾空白），空名兜底「浏览器」；不再拼接 assetId 片段。 */
export function browserAssetTitle(label: string): string {
  const text = String(label ?? '').replace(/\s+/g, ' ').trim();
  return text || '浏览器';
}

/** 改名输入归一：折叠空白、限长 30；空白返回 invalid（前端不发请求）。 */
export function normalizeBrowserNameInput(
  raw: string,
): { ok: true; label: string } | { ok: false; code: 'name_required' } {
  const text = Array.from(String(raw ?? '').replace(/\s+/g, ' ').trim())
    .slice(0, BROWSER_NAME_MAX_LENGTH)
    .join('')
    .trim();
  return text ? { ok: true, label: text } : { ok: false, code: 'name_required' };
}

/** 改名成功后更新本地列表（服务端可能加序号，以返回值 label 为准）。 */
export function renameBrowserAsset<T extends Pick<BrowserAsset, 'assetId' | 'label'>>(
  assets: readonly T[],
  assetId: string,
  label: string,
): T[] {
  return assets.map((asset) => (asset.assetId === assetId ? { ...asset, label } : asset));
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
