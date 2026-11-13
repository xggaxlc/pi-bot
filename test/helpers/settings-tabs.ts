/**
 * 「设置页签接线」的一致性断言（D226 从三个 `web-render-*-tab` 测试里提出来）。
 *
 * 一个设置页签要同时满足四件事，少一件就有一条路是坏的，而它们分别落在三个文件里：
 * 1. `SettingsTabContent.tsx` 里 `const X = lazy(() => import('../X').then((m) => ({ default: m.X })))`
 *    —— 名字写错 `tsc` 不报（模块命名空间是 any 的兄弟），只有用户点开那一页才炸；
 * 2. 别处不许静态 import 它 —— 否则 chunk 白拆，体积直接顶到预算硬线；
 * 3. 挂载点只在对应页签激活时渲染（`if (tab === 'x') return (<Suspense>…)` 早退分支），且带骨架；
 * 4. `store/route.ts` 的 `SETTINGS_TABS` 里得有一项 —— 否则 `#/b/<id>/settings/<tab>` 回不来。
 *
 * 旧写法是在每个测试文件里各写一份正则（13 次改动 × 3 个文件），换行/引号/顺序一变就碎。
 */
import assert from 'node:assert/strict';

import { findAll, findLazyWirings, findMounts, findStaticImports, parseWebSource } from './web-ast.js';

const TAB_CONTENT = 'features/settings/modal/SettingsTabContent.tsx';
const SETTINGS_MODAL = 'features/settings/SettingsModal.tsx';
const ROUTE = 'store/route.ts';

export interface SettingsTabWiringOptions {
  /** `TABS` 里的页签 id，也是 `if (tab === …)` 里那个字面量。 */
  tabId: string;
  /** 懒加载组件的标签名（= 源码里的 const 名 = `.then` 里取的具名导出）。 */
  tag: string;
  /** 相对 `web/src` 的模块路径（不带扩展名）。 */
  module: string;
  /** 为什么必须懒加载 —— 照抄产品理由，失败信息里会带上。 */
  why: string;
}

export function assertSettingsTabWiring(options: SettingsTabWiringOptions): void {
  const { tabId, tag, module, why } = options;

  const wiring = findLazyWirings(TAB_CONTENT).find((item) => item.tag === tag);
  assert.ok(wiring !== undefined, `${tag} 必须走 React.lazy（${why}）`);
  assert.equal(wiring.module, module, `${tag} 懒加载的模块路径不对`);
  assert.equal(wiring.exportName, tag, `${tag} 的 .then 里取的具名导出不对`);

  const statics = [SETTINGS_MODAL, TAB_CONTENT].flatMap((file) =>
    findStaticImports(file).filter((statement) => !statement.typeOnly && statement.names.includes(tag)),
  );
  assert.deepEqual(statics, [], `${tag} 不许被静态 import：拆出去就没意义了`);

  const mounts = findMounts(TAB_CONTENT, tag);
  assert.equal(mounts.length, 1, `${tag} 在 SettingsTabContent 里应当恰好一个挂载点，实际 ${mounts.length} 个`);
  const [mount] = mounts;
  assert.equal(mount.condition, `if (tab === '${tabId}')`, `${tag} 只在 ${tabId} 页签激活时挂载（早退分支）`);
  assert.equal(mount.suspense, true, `${tag} 的挂载点外面必须有 Suspense`);
  assert.equal(mount.skeleton, 'TabSkeleton', `${tag} 的 Suspense 要用 TabSkeleton 兜底`);

  const settingsTabs = findAll(
    parseWebSource(ROUTE),
    'VariableDeclarator',
    (node) => node.id?.name === 'SETTINGS_TABS',
  )[0];
  assert.ok(settingsTabs !== undefined, `${ROUTE} 里找不到 SETTINGS_TABS`);
  const ids = findAll(settingsTabs.init, 'Literal').map((node) => node.value);
  assert.ok(ids.includes(tabId), `SETTINGS_TABS 里没有 '${tabId}'：hash 路由回不来这一页`);
}
