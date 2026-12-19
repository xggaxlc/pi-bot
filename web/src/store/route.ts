/**
 * hash 路由（W-f，07-spec-web-store §3.2）—— 纯函数，node 单测直接测。
 *
 * 只认三种 hash，其它一律当成「没有路由」：
 *
 *   `#/b/<botId>`                     当前会话
 *   `#/b/<botId>/settings/<tab>`      设置打开且停在该页签
 *   `#/b/<botId>/work/<workId>`       工作详情开着（还是今天的全屏层，不改布局）
 *
 * 为什么是 hash 不是 history：`src/server.ts` 的 `serveStatic` 后面没有把未知路径回写成 `index.html` 的中间件，
 * `/bots/x` 刷新会 404；带扩展名的缺失文件被回写成 200 更糟（懒加载 chunk 失败会白屏，体积预算还看不出来）。
 * hash 不动服务端、刷新也不丢 Bot（§3.3）。
 */

import type { BotConfig, BotGroup } from '../types';
import { firstSidebarBotId } from '../features/sidebar/sidebarHelpers';

/**
 * 设置页签的可达值：`SettingsModal` 的 `TabId` 是同一个联合类型。
 *
 * 必须与 `features/settings/modal/tabs.ts` 的 `TABS` 一一对应（`test/web-render-usage.test.ts` 钉住集合相等）：
 * 这里多一项就是「hash 能写、点开却没有那一页」（旧值 `memory` 就是这样落到别的页签上，D-569）。
 */
export const SETTINGS_TABS = [
  'general',
  'providers',
  'environments',
  'mcp',
  'acp',
  'extensions',
  'browser',
  'context',
  'limits',
  'swarm',
  'schedule',
  'security',
  'skills',
  'templates',
  'data',
  'usage',
  'transfer',
  'about',
] as const;

export type SettingsTab = (typeof SETTINGS_TABS)[number];

export interface Route {
  botId: string | null;
  /** `null` = 设置关着（hash 里不带 `/settings/…`）。 */
  settingsTab: SettingsTab | null;
  workId: string | null;
}

/** 没有 `#/b/…` 时的路由。冻结成常量：解析失败一律返回它，调用方可以按引用判断「还是空路由」。 */
export const EMPTY_ROUTE: Route = Object.freeze({ botId: null, settingsTab: null, workId: null });

const isSettingsTab = (value: string): value is SettingsTab =>
  (SETTINGS_TABS as readonly string[]).includes(value);

/** `decodeURIComponent` 遇到坏转义会抛：hash 是用户/外部链接来的，不能让它把整页打掉。 */
function decode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

export function parseHash(hash: string): Route {
  const segments = (hash || '').replace(/^#/, '').split('/').filter(Boolean);
  if (segments[0] !== 'b' || !segments[1]) return EMPTY_ROUTE;

  const route: Route = { botId: decode(segments[1]), settingsTab: null, workId: null };
  if (segments[2] === 'settings' && segments[3]) {
    const tab = decode(segments[3]);
    if (isSettingsTab(tab)) route.settingsTab = tab;
  } else if (segments[2] === 'work' && segments[3]) {
    route.workId = decode(segments[3]);
  }
  return route;
}

/** 序列化回 hash（带 `#`）；没有 Bot 时返回空串 —— 那时界面本来也没有可分享的状态。 */
export function formatHash(route: Route): string {
  if (!route.botId) return '';
  const base = `#/b/${encodeURIComponent(route.botId)}`;
  // 两个都开着是不可能的（同一时刻只有一层），真撞上了以设置为准，与界面的层级一致。
  if (route.settingsTab) return `${base}/settings/${route.settingsTab}`;
  if (route.workId) return `${base}/work/${encodeURIComponent(route.workId)}`;
  return base;
}

/**
 * 路由里写的 Bot 不存在（删了、链接来自别的实例）或 hash 里根本没有 Bot 时，退回**侧栏第一项**；
 * 列表为空（或全部隐藏）→ `null`。
 *
 * 「空 hash 选默认 Bot」和「未知 id 退回默认 Bot」是同一条规则，所以只有一个函数。默认项**不是**接口数组
 * 第一个：`listBots()` 全局按 `sortOrder` / `createdAt` / `id` 排，不管置顶也不管分组，所以它通常只是某个分组
 * 里的第一只。判据收在 `firstSidebarBotId`（`features/sidebar/sidebarHelpers.ts`），与侧栏共用同一套排序。
 *
 * 路由里写着、且确实存在的 Bot 一律照用（含隐藏 Bot）：深链接刷新必须留在那一只。
 */
export function pickBotId(
  requested: string | null,
  bots: readonly BotConfig[],
  groups: readonly BotGroup[],
): string | null {
  if (requested && bots.some((bot) => bot.id === requested)) return requested;
  return firstSidebarBotId(bots, groups);
}
