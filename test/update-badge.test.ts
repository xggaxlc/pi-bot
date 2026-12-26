import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, installSsrDialogPortal, readWebSource, renderUi } from './helpers/web.js';

// 角标规则是纯函数（时间 / 隐藏状态全部从外面传进来），根测试运行器能直接 import `web/src/lib/updateBadge.ts`：
// 这个文件只有类型位置，不碰 React、不碰 DOM。前端模块路径一律走 `helpers/web`（W-c0），W-f 重排目录时不用改这里。
const {
  shouldPollUpdate,
  shouldShowUpdateBadge,
  UPDATE_POLL_TTL_MS,
} = await importWeb<{
  shouldPollUpdate: (input: { now: number; lastCheckedAt?: number; hidden?: boolean }) => boolean;
  shouldShowUpdateBadge: (result: any) => boolean;
  UPDATE_POLL_TTL_MS: number;
}>('lib/updateBadge');

// ---------------------------------------------------------------- 是否显示角标

test('有更新 → 显示角标', () => {
  assert.equal(shouldShowUpdateBadge({ hasUpdate: true }), true);
});

test('无更新 → 不显示（也不显示「已是最新」）', () => {
  assert.equal(shouldShowUpdateBadge({ hasUpdate: false }), false);
  assert.equal(shouldShowUpdateBadge({ hasUpdate: false, commitsBehind: 0 }), false);
});

test('查询失败（结果带 error）→ 不显示，哪怕 hasUpdate 是 true', () => {
  assert.equal(shouldShowUpdateBadge({ hasUpdate: false, error: '检查更新失败: 无法连接远程更新源' }), false);
  assert.equal(shouldShowUpdateBadge({ hasUpdate: true, error: '网络超时' }), false);
  assert.equal(shouldShowUpdateBadge({ error: '当前运行环境非 Git 仓库' }), false);
});

test('null / undefined / 空对象 → 不显示', () => {
  assert.equal(shouldShowUpdateBadge(null), false);
  assert.equal(shouldShowUpdateBadge(undefined), false);
  assert.equal(shouldShowUpdateBadge({}), false);
});

test('hasUpdate 不是严格 true 的脏数据 → 不显示（只认 === true）', () => {
  // 服务端来自 JSON，理论上只有布尔；这里守住「别的真值不算有更新」。
  assert.equal(shouldShowUpdateBadge({ hasUpdate: 'true' as unknown as boolean }), false);
  assert.equal(shouldShowUpdateBadge({ hasUpdate: 1 as unknown as boolean }), false);
});

// ---------------------------------------------------------------- 该不该轮询

const TTL = UPDATE_POLL_TTL_MS;

test('轮询间隔与服务端缓存同量级（10~15 分钟）', () => {
  assert.ok(TTL >= 10 * 60 * 1000, '不该比服务端 TTL 短，否则每次都白跑一次回源');
  assert.ok(TTL <= 15 * 60 * 1000, '也不该太长，否则更新提示迟迟不出现');
});

test('启动后首次（lastCheckedAt 为 null）且可见 → 该查', () => {
  assert.equal(shouldPollUpdate({ now: 1_700_000_000_000, lastCheckedAt: null, hidden: false }), true);
});

test('页面在后台（document.hidden）→ 一律不查，包括启动首次', () => {
  assert.equal(shouldPollUpdate({ now: 1_000, lastCheckedAt: null, hidden: true }), false);
  assert.equal(shouldPollUpdate({ now: TTL + 1_000, lastCheckedAt: 1_000, hidden: true }), false);
});

test('刚查过（不足 TTL）→ 不查', () => {
  const now = 10_000_000;
  assert.equal(shouldPollUpdate({ now, lastCheckedAt: now - 1_000, hidden: false }), false);
  assert.equal(shouldPollUpdate({ now, lastCheckedAt: now - (TTL - 1), hidden: false }), false);
});

test('超过 TTL 且可见 → 该查；恰好到 TTL 也算到点', () => {
  const lastCheckedAt = 5_000_000;
  assert.equal(shouldPollUpdate({ now: lastCheckedAt + TTL, lastCheckedAt, hidden: false }), true);
  assert.equal(shouldPollUpdate({ now: lastCheckedAt + TTL + 60_000, lastCheckedAt, hidden: false }), true);
});

test('回到可见时的补查就是同一个判断：距上次超过 TTL 才补', () => {
  const lastCheckedAt = 2_000_000;
  // 后台待了一会儿又回来：还没到 TTL → 不补查
  assert.equal(shouldPollUpdate({ now: lastCheckedAt + 30_000, lastCheckedAt, hidden: false }), false);
  // 后台待了很久再回来 → 补查一次
  assert.equal(shouldPollUpdate({ now: lastCheckedAt + TTL + 1, lastCheckedAt, hidden: false }), true);
});

test('ttlMs 可覆盖（测试与将来调节奏用）', () => {
  assert.equal(shouldPollUpdate({ now: 2_000, lastCheckedAt: 1_000, hidden: false, ttlMs: 500 }), true);
  assert.equal(shouldPollUpdate({ now: 2_000, lastCheckedAt: 1_000, hidden: false, ttlMs: 5_000 }), false);
});

test('lastCheckedAt 是脏数据（NaN / Infinity）→ 当作没查过，查一次把状态修正回来', () => {
  assert.equal(shouldPollUpdate({ now: 1_000, lastCheckedAt: Number.NaN, hidden: false }), true);
  assert.equal(shouldPollUpdate({ now: 1_000, lastCheckedAt: Number.POSITIVE_INFINITY, hidden: false }), true);
});

// ---------------------------------------------------------------- 接线（源码级）
// 仓库没有 DOM 夹具，所以「角标真的接在版本号按钮里」「关于页的按钮真的绕过缓存」这类接线按既有做法
// （`test/message-audience.test.ts` / `test/spec-collapse.test.ts`）在源码层面钉住。
// 源码读取也走 `helpers/web`：路径从仓库根算，不依赖 `process.cwd()`（W-c0）。
const readSource = (relative: string): string => readWebSource(relative);

test('侧栏：角标挂在版本号按钮内部，点击走同一个 onOpenSettings("about")', () => {
  const sidebar = readSource('features/sidebar/Sidebar.tsx');
  assert.equal(sidebar.split('useUpdateBadge()').length - 1, 1, '侧栏只该轮询一次');
  assert.match(sidebar, /\{hasUpdate && <UpdateBadgeDot \/>\}/, '角标应由 hasUpdate 控制渲染');

  // 角标必须落在版本号按钮里：那个按钮的 onClick 就是 onOpenSettings('about')，于是「点角标 = 打开关于页」。
  const buttonStart = sidebar.indexOf('onOpenSettings(\'about\')');
  const badgeAt = sidebar.indexOf('{hasUpdate && <UpdateBadgeDot />}');
  const buttonEnd = sidebar.indexOf('</button>', buttonStart);
  assert.ok(buttonStart > 0 && badgeAt > buttonStart, '角标应在版本号按钮的 onClick 之后');
  assert.ok(badgeAt < buttonEnd, '角标必须在版本号按钮关闭之前（同一个按钮，不是平级的另一个控件）');

  // 绿色状态点还在，且与角标不是同一个东西（角标是琥珀色，见 UpdateBadge.tsx）。
  assert.match(sidebar, /bg-emerald-500/, '系统状态点不该被角标替换掉');
});

test('角标绝不触发升级：组件与侧栏都不碰 upgrade', () => {
  const badge = readSource('components/UpdateBadge.tsx');
  const sidebar = readSource('features/sidebar/Sidebar.tsx');
  for (const source of [badge, sidebar]) {
    assert.equal(source.includes('triggerUpgrade'), false, '角标只提示，不升级');
    assert.equal(source.includes('/api/system/upgrade'), false);
    assert.equal(source.includes('自动升级'), false);
  }
});

test('轮询接线：只在可见时查、切回前台补查、失败静默', () => {
  const badge = readSource('components/UpdateBadge.tsx');
  assert.match(badge, /shouldPollUpdate\(\{ now: Date\.now\(\), lastCheckedAt: lastCheckedAtRef\.current, hidden \}\)/);
  assert.match(badge, /document\.hidden/);
  assert.match(badge, /addEventListener\('visibilitychange', poll\)/);
  assert.match(badge, /removeEventListener\('visibilitychange', poll\)/);
  assert.match(badge, /getUpdateStatus\(\)/, '角标走不带 force 的普通请求（用服务端缓存）');
  assert.match(badge, /shouldShowUpdateBadge\(result\)/);
  // 失败静默：catch 里不 set state、不弹错。
  const catchBlock = badge.slice(badge.indexOf('} catch {'), badge.indexOf('} finally {'));
  assert.equal(/set[A-Z]/.test(catchBlock), false, 'catch 里不该改状态');
  assert.equal(/alert|toast|console\.(error|warn)/.test(catchBlock), false, '失败不弹错、不刷日志噪音');
});

test('关于页：「检查更新」按钮用 ?force=1，打开页面那一次仍然走缓存', () => {
  const about = readSource('features/settings/AboutTab.tsx');
  assert.equal(about.split('getUpdateStatus({ force: true })').length - 1, 1, '只有按钮那一处 force');
  assert.equal(about.split('getUpdateStatus()').length - 1, 1, '首次加载（loadData）不该 force');
  const api = readSource('lib/api/system-desktop.ts');
  assert.match(api, /const query = options\.force \? '\?force=1' : '';/);
});

test('打开设置-关于真的落在「关于」（D126 顺手修的既有 bug：初始化 tab 被无条件冲回通用）', async () => {
  const formHook = readSource('features/settings/modal/useSettingsForm.ts');
  const modal = readSource('features/settings/SettingsModal.tsx');
  assert.match(modal, /useSettingsForm\(\{ open, initialTab,/);
  // 「关闭 → 打开」边沿 effect 必须尊重调用方的 initialTab：无条件 setTab('general') 会把刚设好的 'about' 盖掉。
  // （落页初始化在独立的 [open] 边沿 effect，预取 effect 不再改 tab，防止内部切 tab 引起路由回声重置。）
  const openEdgeIdx = formHook.indexOf('if (open && !prevOpenRef.current)');
  assert.ok(openEdgeIdx > 0, '必须有关闭→打开边沿落页初始化');
  assert.match(formHook.slice(openEdgeIdx, openEdgeIdx + 200), /setTab\(initialTabRef\.current \?\? 'general'\)/);
  assert.equal(formHook.includes("    setTab('general');\n    setError('')"), false, '不许再把 tab 无条件重置成通用');
  // 不传 tab 的入口（侧栏齿轮）仍然回到通用。
  const app = readSource('app/App.tsx');
  assert.match(app, /setSettingsTab\(tab \?\? 'general'\)/);

  // 行为验证（SSR）：initialTab='about' 时渲染的是「关于」页签（隐藏保存脚手架且不落回通用）。
  installSsrDialogPortal();
  const { SettingsModal } = await importWeb<{ SettingsModal: any }>('features/settings/SettingsModal');
  const aboutHtml = await renderUi(
    h(SettingsModal, { open: true, onOpenChange: () => {}, initialTab: 'about', allBots: [], availableModels: [] }),
  );
  assert.ok(aboutHtml.includes('正在加载关于…') || aboutHtml.includes('关于'), 'initialTab="about" 必须停在关于页签');
  assert.ok(!aboutHtml.includes('读取设置中…'), 'about 页签不应落回 general 的加载态');
});
