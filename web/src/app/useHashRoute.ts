/**
 * hash ⇄ store 的接线（W-f PR3，`docs/archive/refactor/07-spec-web-store.md` §3.2 / §4.1 的 `app/`）。
 *
 * 为什么只有这 3 个 effect：路由的规则（怎么解析、怎么序列化、未知 botId 怎么办）全在 `store/route.ts` 与
 * `store/state.ts` 的 `applyRoute` 里，那些是纯函数、有 node 单测。这里只做「谁在什么时候问一次」。
 *
 * 单向数据流：**store 是真相，hash 是它的投影**。
 * - hash → store：挂载时一次 + `hashchange`（用户改地址栏、前进后退、分享链接打开）。
 * - store → hash：Bot / 设置页签 / 工作详情变了就写一次（`location.replace`，不留历史记录）。
 * 没有第三个地方改 hash —— 否则两边互相覆盖，只会变成谁都说不清的状态。
 */

import { useEffect } from 'react';
import { formatHash, parseHash } from '../store/route';
import { applyRoute, store } from '../store/state';
import { useSlice } from '../store/useStore';

/** 当前 store 该写成什么 hash（唯一入口：别处不要自己拼 hash）。 */
function currentHash(): string {
  const state = store.get();
  return formatHash({
    botId: state.session.activeBotId,
    settingsTab: state.ui.settingsTab,
    workId: state.ui.work?.id ?? null,
  });
}

/**
 * 写回地址栏。用 `location.replace` 而不是给 `location.hash` 赋值：后者每切一次 Bot 就多一条历史记录，
 * 「后退」会变成在 Bot 之间反复横跳；`replace` 让后退仍然离开这一页（§3.2 里的「replace 成 `#/b/<id>`」）。
 */
function writeHash(hash: string): void {
  if (window.location.hash === hash) return;
  const base = `${window.location.pathname}${window.location.search}`;
  window.location.replace(`${base}${hash}`);
}

export function useHashRoute(): void {
  // 1) hash → store：挂载 + 地址栏变化。
  useEffect(() => {
    const sync = () => {
      applyRoute(parseHash(window.location.hash));
      // 解析会把不认识的 botId / 页签换成规范值，但**地址栏还留着旧值**：`hashchange` 是用户操作触发的，
      // 下面 effect 3 的依赖（bot / 页签 / workId）没变就不会再写一次。所以这里补一句回写。
      // Bot 还没到位时不写：否则刷新时的深链接 `#/b/bot-b` 会被清成空 hash（浏览器验证抓到的那一条）。
      if (store.get().session.bots.length > 0) writeHash(currentHash());
    };
    sync();
    window.addEventListener('hashchange', sync);
    return () => window.removeEventListener('hashchange', sync);
  }, []);

  // 2) 数据到位后再对一次：深链接（`#/b/x/work/123`）要等 Bot 列表 / 看板行回来才解析得了。
  //    Bot id 拼成标量、任务行只数个数：selector 返回新数组会让 `useSyncExternalStore` 每次都认为快照变了。
  const botIds = useSlice((state) => state.session.bots.map((bot) => bot.id).join(','));
  const taskCount = useSlice((state) => state.board.tasks.length);
  useEffect(() => {
    applyRoute(parseHash(window.location.hash));
  }, [botIds, taskCount]);

  // 3) store → hash。
  const hasBots = useSlice((state) => state.session.bots.length > 0);
  const activeBotId = useSlice((state) => state.session.activeBotId);
  const settingsTab = useSlice((state) => state.ui.settingsTab);
  const workId = useSlice((state) => state.ui.work?.id ?? null);
  useEffect(() => {
    // 还没有 Bot 时**不要写**：bootstrap 回来之前把深链接 `#/b/bot-b` 清成空 hash，刷新就落到 `bots[0]` 了
    // ——那正是 §3.2 要避免的事。Bot 到位后 effect 2 会把 hash 里的 Bot 落进 store，再从这里写出规范形态。
    if (!hasBots) return;
    writeHash(currentHash());
  }, [hasBots, activeBotId, settingsTab, workId]);
}
