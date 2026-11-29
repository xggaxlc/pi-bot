/**
 * hash 路由（W-f，`docs/archive/refactor/07-spec-web-store.md` §3.2）—— 纯函数，node 单测直接测。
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

/** 设置页签的可达值：`SettingsModal` 的 `TabId` 是同一个联合类型。 */
/** 可见导航（`features/settings/modal/tabs.ts` 的 `TABS`）是页签 SSOT；本名单必须与之对齐。 */
export const SETTINGS_TABS = [
  'general',
  'providers',
  'environments',
  'mcp',
  'extensions',
  'context',
  'limits',
  'schedule',
  'security',
  'skills',
  'templates',
  'data',
  'about',
] as const;

/** 记忆管理不是设置页签；`#/settings/memory` 与 `#/b/<id>/settings/memory` 打开既有 MemoryManager。 */
export const SETTINGS_MEMORY_SEGMENT = 'memory';

export type SettingsTab = (typeof SETTINGS_TABS)[number];

export interface Route {
  botId: string | null;
  /** `null` = 设置关着（hash 里不带 `/settings/…`）。 */
  settingsTab: SettingsTab | null;
  workId: string | null;
  /**
   * 命中记忆管理哈希时置位。不是设置页签：打开既有 MemoryManager，并关闭设置。
   * 仅在为 true 时出现，避免破坏既有 `deepEqual` 断言。
   */
  openMemoryManager?: true;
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
  if (segments[0] === 'settings' && segments[1] && decode(segments[1]) === SETTINGS_MEMORY_SEGMENT) {
    return { botId: null, settingsTab: null, workId: null, openMemoryManager: true };
  }
  if (segments[0] !== 'b' || !segments[1]) return EMPTY_ROUTE;

  const route: Route = { botId: decode(segments[1]), settingsTab: null, workId: null };
  if (segments[2] === 'settings' && segments[3]) {
    const tab = decode(segments[3]);
    if (tab === SETTINGS_MEMORY_SEGMENT) route.openMemoryManager = true;
    else if (isSettingsTab(tab)) route.settingsTab = tab;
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
 * 路由里写的 Bot 不认识（删了、链接来自别的实例）→ 退回列表第一个；列表为空 → `null`。
 * 「空 hash 选 `bots[0]`」和「未知 id 退回第一个」是同一条规则，所以只有一个函数。
 */
export function pickBotId(requested: string | null, botIds: readonly string[]): string | null {
  if (requested && botIds.includes(requested)) return requested;
  return botIds[0] ?? null;
}

/**
 * 记忆管理哈希用 `memoryManagerOpenSeq` 做事件计数：关掉 MemoryManager 后不会清零。
 * 只在 seq 增加时打开一次。opener / `activeBot` 引用 / 会话 id 变化不得重开。
 * 尚无 bot 时不消费 seq，等 bot 出现后再打开。
 */
export function consumeMemoryManagerOpenSeq(
  prevSeq: number,
  seq: number,
  hasBot: boolean,
): { open: boolean; nextPrev: number } {
  if (!seq || seq === prevSeq) return { open: false, nextPrev: prevSeq };
  if (!hasBot) return { open: false, nextPrev: prevSeq };
  return { open: true, nextPrev: seq };
}
