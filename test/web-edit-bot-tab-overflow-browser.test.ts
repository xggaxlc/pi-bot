/**
 * 真浏览器 UI 验收：EditBotModal 页签栏「更多」溢出收纳 + 桌面 52rem 弹窗。
 *
 * 真 Vite 构建产物 + 真 Chromium（CDP over pipe）+ 桩接口（本地 http 失败时退回 file:// 加载产物）。
 * 验的是真布局 / 真点击 / 真键盘：
 *  - 桌面 1280×800：弹窗实测宽度 832px（52rem，旧 44rem=704px）；4 个核心页签常驻、可见页签名称不被裁切；
 *    溢出时出现「更多」触发器；点开菜单（真鼠标事件）→ 菜单项是完整名称 + 图标；点条目 → 面板可见、
 *    菜单关闭、焦点回触发器、触发器显示该页签名称且选中、id 唯一、roving tabindex 只有一个可 Tab 项；
 *  - 键盘：触发器 ArrowDown 打开并聚焦首项、菜单内 ArrowDown/ArrowUp/End/Home、Esc 关闭并还焦点；
 *    页签栏 ArrowRight 在 核心→可见插件→触发器→核心 间移动；
 *  - 关闭菜单：Esc、点击外部、Tab 离开；
 *  - 移动端 390×844：弹窗铺满宽、贴底；无触发器/菜单；tablist 可横向滚动；页签 flex-none 不被压扁且不截断；
 *    点远处页签可切换并显示 shortLabel；
 *  - 视口 桌面 → 移动 → 桌面 往返：触发器/收纳随断点实时出现与消失，激活页签状态保持。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import test from 'node:test';

import { findChromium, launchChromium } from './helpers/cdp.js';
import type { CdpBrowser, CdpPage } from './helpers/cdp.js';

const REPO = path.resolve(import.meta.dirname, '..');
const WEB = path.join(REPO, 'web');
const VITE_BIN = path.join(WEB, 'node_modules/vite/bin/vite.js');
const CHROMIUM = findChromium();
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-tab-overflow-ui-'));
const DIST = path.join(ROOT, 'dist');

const SKIP_REASON = !CHROMIUM
  ? '本机没有 Chromium / Chrome（用 PI_BOT_TEST_CHROME 指定路径）'
  : !fs.existsSync(VITE_BIN)
    ? 'web/node_modules 未安装，无法构建前端产物'
    : '';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.txt': 'text/plain; charset=utf-8',
};

interface StaticServer {
  origin: string;
  close: () => Promise<void>;
}

function serveDist(root: string): Promise<StaticServer> {
  const server = http.createServer((request, response) => {
    const pathname = decodeURIComponent(new URL(request.url ?? '/', 'http://127.0.0.1').pathname);
    if (pathname === '/__probe') {
      response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }).end('probe-ok');
      return;
    }
    const file = path.join(root, pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, ''));
    if (file !== root && !file.startsWith(root + path.sep)) {
      response.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' }).end('forbidden');
      return;
    }
    fs.readFile(file, (error, data) => {
      if (error) {
        response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('not found');
        return;
      }
      response.writeHead(200, {
        'content-type': MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream',
        'cache-control': 'no-store',
      });
      response.end(data);
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        reject(new Error('静态服务没拿到端口'));
        return;
      }
      resolve({
        origin: `http://127.0.0.1:${address.port}`,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

const TAB_COUNT = 10;
const LONG_LABEL = 'Very Long Plugin Tab Name 超长插件页签名称';
const SHORT_LABEL = '短';
const SHORT_PLUGIN_ID = 'p8';
const PLUGIN_LABELS: string[] = [];
for (let index = 1; index <= TAB_COUNT; index += 1) {
  // p8 用单字短标题（自然触发器宽度窄于「更多」，覆盖 #1254 的短标题方向），其余保持非短标题
  PLUGIN_LABELS.push(index === TAB_COUNT ? LONG_LABEL : index === 8 ? SHORT_LABEL : `Plugin Tab ${index}`);
}

/** 模拟一个内核插件客户端 bundle：注册 10 个 bot.settings.tab 页签（p8 短标题，最后一个用超长名称）。 */
const PLUGIN_BUNDLE_SOURCE = `const labels = ${JSON.stringify(PLUGIN_LABELS)};
export default function apply(ctx) {
  const React = globalThis.__PI_BOT_MODULES__.react;
  for (let index = 1; index <= ${TAB_COUNT}; index += 1) {
    const id = 'p' + index;
    const label = labels[index - 1];
    const Icon = (props) => React.createElement('svg', Object.assign({ 'data-test-plugin-tab-icon': id, width: 14, height: 14 }, props));
    ctx.slots.registerKeyed('bot.settings.tab', id, (props) => React.createElement('div', { 'data-plugin-panel': id, 'data-plugin-active': String(Boolean(props.active)) }, label + ' Panel'), {
      meta: { id, label, shortLabel: 'P' + index, icon: Icon },
    });
  }
}`;

function stubSource(): string {
  return `(() => {
  try { localStorage.setItem('pibot:locale', 'zh-Hans'); } catch {}
  const pluginBundleUrl = URL.createObjectURL(new Blob([${JSON.stringify(PLUGIN_BUNDLE_SOURCE)}], { type: 'text/javascript' }));
  const bot = {
    id: 'bot-a',
    name: 'Alpha Bot',
    title: '',
    avatar: { icon: 'robot', color: 'emerald', shape: 'squircle' },
    createdAt: 1,
    updatedAt: 1,
  };
  const models = [];
  const state = { patches: [] };
  window.__stub = state;
  window.__pluginBundleUrl = pluginBundleUrl;

  const json = (body, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  window.fetch = async (input, init = {}) => {
    const raw = typeof input === 'string' ? input : (input && input.url) || '';
    let pathname = raw;
    try { pathname = new URL(raw, location.href).pathname; } catch {}
    const method = (init.method || 'GET').toUpperCase();

    if (pathname === '/api/bootstrap') {
      return json({
        version: '0.55.0',
        auth: { enabled: false },
        bots: [bot],
        groups: [],
        templates: [],
        models,
        statuses: {},
        schedules: [],
        dmConversationIds: {},
        extensions: [],
        defaultTimezone: 'Asia/Shanghai',
      });
    }
    if (pathname === '/api/kernel-plugins/clients') {
      return json({
        safeMode: false,
        clients: [{
          id: 'test-tabs',
          name: 'Test Tabs',
          version: '1.0.0',
          clientEntry: 'index.js',
          bundleHash: 'hash-1',
          bundleUrl: pluginBundleUrl,
          scope: { scope: 'global' },
          config: {},
          botConfigs: {},
        }],
      });
    }
    if (pathname === '/api/kernel-plugins') return json({ plugins: [], services: [], safeMode: false });
    if (pathname === '/api/bots') return json([bot]);
    if (pathname === '/api/bots/bot-a' && method === 'GET') {
      return json({ ...bot, soul: 'Helper', cwd: '/tmp/bot-a/home', memory: { text: '', used: 0, limit: 4000 } });
    }
    if (pathname === '/api/bots/bot-a' && method === 'PATCH') {
      const body = JSON.parse(String(init.body || '{}'));
      state.patches.push(body);
      return json(bot);
    }
    if (pathname === '/api/bots/bot-a/settings') {
      if (method === 'PUT') return json({ ok: true });
      return json({ schema: [], defaults: {}, overrides: {} });
    }
    if (pathname === '/api/bots/bot-a/thread') return json({ conversationId: 'conv-bot-a' });
    if (pathname === '/api/tasks' || pathname === '/api/approvals' || pathname === '/api/threads' || pathname === '/api/mcp/elicitations') return json([]);
    if (pathname === '/api/models') return json(models);
    if (pathname === '/api/system/version') return json({ version: '0.55.0' });
    if (pathname === '/api/system/update-status') return json({ currentVersion: '0.55.0', updateAvailable: false, checkedAt: 1 });
    if (pathname === '/api/settings') return json({ schema: [], values: { 'model.default': '' }, defaults: { 'model.default': '' }, sources: {}, compaction: {}, modelCompaction: {} });
    if (pathname === '/api/security') return json({ policy: { preset: 'standard' }, effective: { preset: 'standard', rules: {} }, presets: [] });
    if (pathname === '/api/plugins') return json({});
    if (pathname.startsWith('/api/skills/')) return json({ botId: 'bot-a', private: [], shared: [], counts: { private: 0, shared: 0, indexVisible: 0 }, roots: { private: '/tmp/bot-a/skills', shared: '/tmp/shared-skills' } });
    if (pathname === '/api/editor/target') return json({ env: { id: 'local', name: 'Local', isLocal: true }, path: '/tmp/bot-a/home' });
    if (pathname.startsWith('/api/threads/')) return json({ entries: [], nextCursor: null, prevCursor: null });
    return json({});
  };

  window.EventSource = class {
    constructor() { this.readyState = 0; }
    addEventListener() {}
    removeEventListener() {}
    close() {}
  };
})();`;
}

let server: StaticServer | undefined;
let pageBase = '';
let browser: CdpBrowser;

async function realClick(page: CdpPage, expr: string): Promise<void> {
  const pt = await page.evaluate<{ x: number; y: number } | null>(`(() => {
    const el = ${expr};
    if (!el) return null;
    const before = el.getBoundingClientRect();
    const inViewport = before.width > 0 && before.height > 0
      && before.top >= 0 && before.left >= 0
      && before.bottom <= window.innerHeight && before.right <= window.innerWidth;
    if (!inViewport) el.scrollIntoView({ block: 'center', inline: 'center' });
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return null;
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  assert.ok(pt, `找不到可点击元素：${expr}`);
  await browser.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt.x, y: pt.y }, page.sessionId);
  await browser.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: pt.x, y: pt.y, button: 'left', clickCount: 1 }, page.sessionId);
  await browser.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pt.x, y: pt.y, button: 'left', clickCount: 1 }, page.sessionId);
  await settle(page);
}

async function pressKey(page: CdpPage, key: string, code: string, vk: number): Promise<void> {
  await browser.send(
    'Input.dispatchKeyEvent',
    { type: 'rawKeyDown', key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk },
    page.sessionId,
  );
  await browser.send(
    'Input.dispatchKeyEvent',
    { type: 'keyUp', key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk },
    page.sessionId,
  );
  await settle(page);
}

async function settle(page: CdpPage): Promise<void> {
  await page.evaluate(`new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))`);
  await new Promise((resolve) => setTimeout(resolve, 40));
}

async function waitForDialogReady(page: CdpPage): Promise<void> {
  await page.waitFor(`(() => {
    const dialog = document.querySelector('[role="dialog"]');
    if (!dialog || dialog.getAttribute('data-state') !== 'open') return false;
    const tab = document.querySelector('#edit-bot-tab-basic');
    const submit = document.querySelector('button[type="submit"][form="edit-bot-form"]');
    if (!tab || tab.disabled || !submit || submit.disabled) return false;
    const anims = typeof dialog.getAnimations === 'function' ? dialog.getAnimations({ subtree: true }) : [];
    if (anims.some((a) => a.playState === 'running')) return false;
    const r = tab.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    if (!hit || !tab.contains(hit)) return false;
    // 等插件页签与溢出测量 settle：至少出现 1 个插件页签按钮。
    const pluginTab = document.querySelector('[id^="edit-bot-tab-plugin-"]');
    return Boolean(pluginTab);
  })()`, 20_000);
  await settle(page);
}

async function openEditModal(page: CdpPage): Promise<void> {
  await page.waitFor(`Boolean(document.querySelector('button[aria-label="更多操作"]'))`, 20_000);
  const editItemExpr = `Array.from(document.querySelectorAll('[role="menuitem"]')).find((el) => el.textContent?.trim() === '编辑')`;
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (await page.evaluate<boolean>(`Boolean(document.querySelector('[role="dialog"]'))`)) break;
    const menuOpen = await page.evaluate<boolean>(`Boolean(document.querySelector('[role="menu"]'))`);
    if (!menuOpen) {
      await realClick(page, `document.querySelector('button[aria-label="更多操作"]')`);
    }
    await page.waitFor(`(() => {
      const menu = document.querySelector('[role="menu"]');
      const item = ${editItemExpr};
      if (!menu || !item) return false;
      const r = item.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    })()`, 5_000).catch(() => {});
    await realClick(page, editItemExpr).catch(() => {});
    await page.waitFor(`Boolean(document.querySelector('[role="dialog"]'))`, 3_000).catch(() => {});
  }
  await page.waitFor(`Boolean(document.querySelector('[role="dialog"]'))`, 10_000);
  await waitForDialogReady(page);
}

interface TabBarSnapshot {
  visiblePluginIds: string[];
  coreIds: string[];
  triggerText: string | null;
  triggerActive: string | null;
  triggerExpanded: string | null;
  menuOpen: boolean;
  menuItemIds: string[];
  dialogWidth: number;
  dialogMaxWidth: string;
  dialogRight: number;
  dialogLeft: number;
  activeId: string | null;
  duplicateIds: string[];
  tabbableIds: string[];
  truncatedTabs: string[];
  truncationDetails: Array<{ id: string; scrollW: number; clientW: number }>;
}

const SNAPSHOT_EXPR = `(() => {
  const dialog = document.querySelector('[role="dialog"]');
  const dr = dialog.getBoundingClientRect();
  const tabs = Array.from(document.querySelectorAll('[role="tab"]'));
  const pluginTabs = tabs.filter((el) => el.id.startsWith('edit-bot-tab-plugin-'));
  const coreTabs = tabs.filter((el) => !el.id.startsWith('edit-bot-tab-plugin-'));
  const trigger = document.querySelector('#edit-bot-tab-overflow');
  const menu = document.querySelector('[role="menu"]');
  const ids = {};
  for (const el of document.querySelectorAll('[id^="edit-bot-tab"], [id^="edit-bot-panel"]')) {
    ids[el.id] = (ids[el.id] || 0) + 1;
  }
  const duplicateIds = Object.entries(ids).filter(([, count]) => count > 1).map(([id]) => id);
  const tabbables = Array.from(document.querySelectorAll('[role="tab"][tabindex="0"], #edit-bot-tab-overflow[tabindex="0"]')).map((el) => el.id);
  const truncatedTabs = [];
  const truncationDetails = [];
  for (const tab of tabs) {
    const textSpans = Array.from(tab.querySelectorAll('span')).filter((span) => {
      const style = getComputedStyle(span);
      return style.display !== 'none' && span.textContent.trim();
    });
    for (const span of textSpans) {
      if (span.scrollWidth > span.clientWidth + 1 || getComputedStyle(span).textOverflow === 'ellipsis' || getComputedStyle(span).overflow === 'hidden') {
        truncatedTabs.push(tab.id);
        truncationDetails.push({ id: tab.id, scrollW: span.scrollWidth, clientW: span.clientWidth });
        break;
      }
    }
  }
  const active = document.activeElement;
  return {
    visiblePluginIds: pluginTabs.map((el) => el.id.replace('edit-bot-tab-plugin-', '')),
    coreIds: coreTabs.map((el) => el.id),
    triggerText: trigger ? trigger.textContent.trim() : null,
    triggerActive: trigger ? trigger.getAttribute('data-active') : null,
    triggerExpanded: trigger ? trigger.getAttribute('aria-expanded') : null,
    menuOpen: Boolean(menu),
    menuItemIds: Array.from(document.querySelectorAll('[role="menuitem"]')).map((el) => el.id.replace('edit-bot-tab-plugin-', '')),
    dialogWidth: Math.round(dr.width * 10) / 10,
    dialogMaxWidth: getComputedStyle(dialog).maxWidth,
    dialogRight: Math.round(dr.right * 10) / 10,
    dialogLeft: Math.round(dr.left * 10) / 10,
    activeId: active && active.id ? active.id : null,
    duplicateIds,
    tabbableIds: tabbables,
    truncatedTabs,
    truncationDetails,
  };
})()`;

async function snapshot(page: CdpPage): Promise<TabBarSnapshot> {
  return page.evaluate<TabBarSnapshot>(SNAPSHOT_EXPR);
}

async function waitForOverflowState(page: CdpPage, hasTrigger: boolean): Promise<void> {
  await page.waitFor(
    `(() => { const t = document.querySelector('#edit-bot-tab-overflow'); return ${hasTrigger ? 'Boolean(t)' : '!t'}; })()`,
    10_000,
  );
  await settle(page);
}

test.before(async () => {
  if (SKIP_REASON) return;
  await new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, [VITE_BIN, 'build', '--base', './', '--outDir', DIST, '--emptyOutDir'], {
      cwd: WEB,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let log = '';
    child.stdout?.on('data', (chunk) => { log += chunk.toString(); });
    child.stderr?.on('data', (chunk) => { log += chunk.toString(); });
    child.on('exit', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`vite build 失败（code=${code}）：\n${log.slice(-3000)}`));
    });
  });
  assert.ok(fs.existsSync(path.join(DIST, 'index.html')), '构建产物里没有 index.html');
  server = await serveDist(DIST);
  pageBase = server.origin;
  browser = await launchChromium({ userDataDir: path.join(ROOT, 'chrome-profile') });
  const probe = await browser.newPage();
  try {
    await probe.navigate(`${pageBase}/__probe`);
    await probe.waitFor("document.body && document.body.textContent.trim() === 'probe-ok'", 2_000);
  } catch {
    pageBase = `file://${DIST}`;
  }
});

test.after(async () => {
  // browser.close() 会等 Chromium 子进程退出后再返回，避免 rmSync 与浏览器退出写盘竞态；
  // rmSync 再加 maxRetries / retryDelay 兜底（偶发 ENOTEMPTY）。
  try {
    if (browser) await browser.close();
  } finally {
    if (server) await server.close();
    fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

async function openModalPage(viewport: { width: number; height: number; mobile: boolean }): Promise<CdpPage> {
  const page = await browser.newPage();
  await page.setViewport(viewport.width, viewport.height, viewport.mobile);
  await page.addInitScript(stubSource());
  await page.navigate(`${pageBase}/index.html#/b/bot-a`);
  await openEditModal(page);
  return page;
}

const ALL_PLUGIN_IDS = Array.from({ length: TAB_COUNT }, (_, index) => `p${index + 1}`);

test('真浏览器：桌面 52rem + 溢出收纳划分 + 真鼠标菜单/条目 + 唯一 id/roving/触发器选中 + 点击外部与 Tab', { skip: SKIP_REASON || false }, async () => {
  const page = await openModalPage({ width: 1280, height: 800, mobile: false });
  await waitForOverflowState(page, true);

  // locale 桩写在产品实际键 pibot:locale 上，页面按存储偏好生效为 zh-Hans（下方所有中文断言都依赖它）
  const localeState = await page.evaluate<{ stored: string | null; lang: string }>(
    `({ stored: localStorage.getItem('pibot:locale'), lang: document.documentElement.lang })`,
  );
  assert.equal(localeState.stored, 'zh-Hans', 'locale 桩键应为产品实际键 pibot:locale');
  assert.equal(localeState.lang, 'zh-Hans', '页面语言应由 pibot:locale 生效为 zh-Hans');

  // ---- 桌面 1280×800：弹窗宽度 52rem + 页签划分 + 名称不截断 ----
  const desktop = await snapshot(page);
  assert.ok(Math.abs(desktop.dialogWidth - 832) <= 1, `桌面弹窗宽度应为 52rem=832px，实测 ${desktop.dialogWidth}`);
  assert.ok(desktop.dialogWidth > 704 + 20, `不应还是旧的 44rem=704px（实测 ${desktop.dialogWidth}）`);
  assert.equal(desktop.dialogMaxWidth, '832px', 'computed max-width 应为 52rem=832px');
  assert.deepEqual(desktop.coreIds, [
    'edit-bot-tab-basic',
    'edit-bot-tab-persona',
    'edit-bot-tab-runtime',
    'edit-bot-tab-security',
  ], '4 个核心页签常驻');
  assert.ok(
    desktop.visiblePluginIds.length > 0 && desktop.visiblePluginIds.length < TAB_COUNT,
    `10 个插件页签应部分可见、部分收纳（可见 ${desktop.visiblePluginIds.length}）`,
  );
  assert.equal(desktop.triggerText, '更多', '未激活被收纳页签时触发器显示「更多」');
  assert.equal(desktop.triggerExpanded, 'false');
  assert.equal(desktop.menuOpen, false);
  const idleTriggerMetrics = await page.evaluate<{ width: number; ariaLabel: string | null }>(`(() => {
    const trigger = document.querySelector('#edit-bot-tab-overflow');
    return {
      width: trigger ? Math.round(trigger.getBoundingClientRect().width * 10) / 10 : -1,
      ariaLabel: trigger ? trigger.getAttribute('aria-label') : null,
    };
  })()`);
  assert.ok(idleTriggerMetrics.width > 0, `未选中时应量到触发器宽度（实测 ${idleTriggerMetrics.width}）`);
  assert.deepEqual(desktop.truncatedTabs, [], `可见页签名称不应被截断：${JSON.stringify(desktop.truncationDetails)}`);
  assert.deepEqual(desktop.duplicateIds, [], '同一时刻不应有重复 id');
  assert.equal(desktop.tabbableIds.length, 1, 'roving tabindex 同时只有一个可 Tab 项');
  assert.equal(desktop.tabbableIds[0], 'edit-bot-tab-basic');

  const visibleLabels = await page.evaluate<Record<string, { shown: string; isShort: boolean }>>(`(() => {
    const out = {};
    for (const tab of document.querySelectorAll('[role="tab"][id^="edit-bot-tab-plugin-"]')) {
      const spans = Array.from(tab.querySelectorAll('span')).filter((s) => getComputedStyle(s).display !== 'none');
      out[tab.id.replace('edit-bot-tab-plugin-', '')] = {
        shown: spans.map((s) => s.textContent.trim()).join(''),
        isShort: /^P\\d+$/.test(spans[0]?.textContent.trim() ?? ''),
      };
    }
    return out;
  })()`);
  for (const id of desktop.visiblePluginIds) {
    const index = Number(id.slice(1));
    assert.equal(visibleLabels[id]?.shown, PLUGIN_LABELS[index - 1], `可见页签 ${id} 应显示完整名称`);
    assert.equal(visibleLabels[id]?.isShort, false, `桌面端不应显示 shortLabel：${id}`);
  }

  // ---- 真鼠标点触发器 → 菜单条目齐全（图标 + 完整名称）→ 点条目 → 面板/关菜单/焦点/触发器名称 ----
  await realClick(page, `document.querySelector('#edit-bot-tab-overflow')`);
  let state = await snapshot(page);
  assert.equal(state.menuOpen, true, '点触发器应打开菜单');
  assert.equal(state.triggerExpanded, 'true');
  assert.deepEqual(
    [...state.visiblePluginIds, ...state.menuItemIds].sort(),
    [...ALL_PLUGIN_IDS].sort(),
    '可见页签 + 菜单条目应恰好覆盖全部 10 个插件页签且不重叠',
  );
  assert.equal(new Set([...state.visiblePluginIds, ...state.menuItemIds]).size, TAB_COUNT);
  assert.deepEqual(state.duplicateIds, []);
  const menuLabels = await page.evaluate<Array<{ id: string; text: string; icon: boolean; inViewport: boolean }>>(`(() => {
    return Array.from(document.querySelectorAll('[role="menuitem"]')).map((el) => {
      const r = el.getBoundingClientRect();
      return {
        id: el.id.replace('edit-bot-tab-plugin-', ''),
        text: el.textContent.trim(),
        icon: Boolean(el.querySelector('svg')),
        inViewport: r.width > 0 && r.height > 0 && r.left >= 0 && r.top >= 0 && r.right <= window.innerWidth && r.bottom <= window.innerHeight,
      };
    });
  })()`);
  for (const item of menuLabels) {
    const index = Number(item.id.slice(1));
    assert.equal(item.text, PLUGIN_LABELS[index - 1], `菜单项 ${item.id} 应显示完整名称`);
    assert.equal(item.icon, true, `菜单项 ${item.id} 应带图标`);
    assert.equal(item.inViewport, true, `菜单项 ${item.id} 应在视口内`);
  }

  const lastMenuItemId = state.menuItemIds[state.menuItemIds.length - 1]!;
  const lastIndex = Number(lastMenuItemId.slice(1));
  await realClick(page, `document.querySelector('#edit-bot-tab-plugin-${lastMenuItemId}')`);
  state = await snapshot(page);
  assert.equal(state.menuOpen, false, '点条目后菜单关闭');
  assert.equal(state.triggerText, PLUGIN_LABELS[lastIndex - 1], '触发器显示被收纳页签的完整名称');
  assert.equal(state.triggerActive, 'true', '触发器呈选中态');
  assert.equal(state.activeId, 'edit-bot-tab-overflow', '点条目后焦点回到触发器');
  assert.deepEqual(state.tabbableIds, ['edit-bot-tab-overflow'], '被收纳页签激活后触发器是唯一 Tab 位');
  assert.deepEqual(state.duplicateIds, [], '被收纳页签激活后 id 仍唯一');
  const panelState = await page.evaluate<{ activePanels: string[]; hiddenPanels: number; labelledBy: string | null }>(`(() => {
    const panels = Array.from(document.querySelectorAll('[role="tabpanel"][id^="edit-bot-panel-plugin-"]'));
    const activePanels = panels.filter((p) => !p.hidden && getComputedStyle(p).display !== 'none').map((p) => p.id);
    const hiddenPanels = panels.filter((p) => p.hidden).length;
    const active = document.querySelector('#edit-bot-panel-plugin-${lastMenuItemId}');
    return { activePanels, hiddenPanels, labelledBy: active ? active.getAttribute('aria-labelledby') : null };
  })()`);
  assert.deepEqual(panelState.activePanels, [`edit-bot-panel-plugin-${lastMenuItemId}`], '只激活被选中的插件面板');
  assert.equal(panelState.hiddenPanels, TAB_COUNT - 1, '其余插件面板仍挂载但隐藏');
  assert.equal(panelState.labelledBy, `edit-bot-tab-plugin-${lastMenuItemId}`);
  assert.equal(
    await page.evaluate<number>(`document.querySelectorAll('[id="edit-bot-tab-plugin-${lastMenuItemId}"]').length`),
    1,
    '被收纳页签激活后其 id 在页面上恰好出现一次（触发器内）',
  );

  // ---- 观察 2：激活超长名被收纳页签时，触发器标签截断到 9rem，触发器宽度有上限、可见页签不被挤走、页面无横向溢出 ----
  const activeLayout = await page.evaluate<{
    triggerWidth: number;
    labelWidth: number;
    labelMaxWidth: number;
    labelScrollWidth: number;
    labelClientWidth: number;
    labelOverflow: string;
    labelTextOverflow: string;
    labelText: string;
    labelWhiteSpace: string;
    visibleTabs: number;
    tablistScrollWidth: number;
    tablistClientWidth: number;
    rowScrollWidth: number;
    rowClientWidth: number;
    docScrollWidth: number;
    docClientWidth: number;
  }>(`(() => {
    const trigger = document.querySelector('#edit-bot-tab-overflow');
    const label = trigger ? trigger.querySelector('span') : null;
    const style = label ? getComputedStyle(label) : null;
    const tablist = document.querySelector('[role="tablist"]');
    const row = document.querySelector('[data-edit-bot-tab-row="true"]');
    const round = (value) => Math.round(value * 10) / 10;
    return {
      triggerWidth: trigger ? round(trigger.getBoundingClientRect().width) : -1,
      labelWidth: label ? round(label.getBoundingClientRect().width) : -1,
      labelMaxWidth: style ? parseFloat(style.maxWidth) : -1,
      labelScrollWidth: label ? label.scrollWidth : -1,
      labelClientWidth: label ? label.clientWidth : -1,
      labelOverflow: style ? style.overflow : '',
      labelTextOverflow: style ? style.textOverflow : '',
      labelText: label ? label.textContent : '',
      labelWhiteSpace: style ? style.whiteSpace : '',
      visibleTabs: document.querySelectorAll('[role="tab"][id^="edit-bot-tab-plugin-"]').length,
      tablistScrollWidth: tablist ? tablist.scrollWidth : -1,
      tablistClientWidth: tablist ? tablist.clientWidth : -1,
      rowScrollWidth: row ? row.scrollWidth : -1,
      rowClientWidth: row ? row.clientWidth : -1,
      docScrollWidth: document.documentElement.scrollWidth,
      docClientWidth: document.documentElement.clientWidth,
    };
  })()`);
  assert.equal(activeLayout.labelText, PLUGIN_LABELS[lastIndex - 1], '触发器标签 DOM 文本仍是完整名称（截断是 CSS 视觉的）');
  assert.ok(
    activeLayout.triggerWidth > 0 && activeLayout.triggerWidth <= 256,
    `激活超长名被收纳页签后触发器宽度应有上限（≤ 256px），实测 ${activeLayout.triggerWidth}`,
  );
  assert.ok(
    Math.abs(activeLayout.triggerWidth - idleTriggerMetrics.width) <= 0.5,
    `选中被收纳页签后触发器宽度应保持稳定（空闲 ${idleTriggerMetrics.width}px，选中 ${activeLayout.triggerWidth}px）`,
  );
  assert.deepEqual(
    state.visiblePluginIds,
    desktop.visiblePluginIds,
    '选中被收纳页签后可见插件页签列表不应变化',
  );
  const activeAriaLabel = await page.evaluate<string | null>(
    `document.querySelector('#edit-bot-tab-overflow')?.getAttribute('aria-label') ?? null`,
  );
  assert.ok(
    activeAriaLabel && activeAriaLabel.includes('更多页签') && activeAriaLabel.includes(PLUGIN_LABELS[lastIndex - 1]!),
    `选中被收纳页签后 aria-label 应含「更多页签」与当前页签名，实测 ${activeAriaLabel}`,
  );
  assert.ok(
    activeLayout.labelWidth > 0 && activeLayout.labelWidth <= 144.5,
    `触发器标签宽度应受 max-w-[9rem]=144px 约束，实测 ${activeLayout.labelWidth}`,
  );
  assert.ok(
    activeLayout.labelMaxWidth > 0 && activeLayout.labelMaxWidth <= 144.5,
    `触发器标签 computed max-width 应 ≤ 144px，实测 ${activeLayout.labelMaxWidth}`,
  );
  assert.equal(activeLayout.labelOverflow, 'hidden', '触发器标签应 overflow:hidden');
  assert.equal(activeLayout.labelTextOverflow, 'ellipsis', '触发器标签应 text-overflow:ellipsis');
  assert.equal(activeLayout.labelWhiteSpace, 'nowrap', '触发器标签应 nowrap');
  assert.ok(
    activeLayout.labelScrollWidth > activeLayout.labelClientWidth + 1,
    `超长名应真的被截断（scrollWidth ${activeLayout.labelScrollWidth} 应大于 clientWidth ${activeLayout.labelClientWidth}）`,
  );
  assert.ok(activeLayout.visibleTabs >= 1, `可见插件页签不能全被挤走（剩余 ${activeLayout.visibleTabs} 个）`);
  assert.ok(
    activeLayout.tablistScrollWidth <= activeLayout.tablistClientWidth + 1,
    `可见页签不应被挤进横向滚动（tablist scrollWidth ${activeLayout.tablistScrollWidth} > clientWidth ${activeLayout.tablistClientWidth}）`,
  );
  assert.ok(
    activeLayout.rowScrollWidth <= activeLayout.rowClientWidth + 1,
    `页签行不应溢出（scrollWidth ${activeLayout.rowScrollWidth} > clientWidth ${activeLayout.rowClientWidth}）`,
  );
  assert.ok(
    activeLayout.docScrollWidth <= activeLayout.docClientWidth,
    `页面不应出现横向溢出（scrollWidth ${activeLayout.docScrollWidth} > clientWidth ${activeLayout.docClientWidth}）`,
  );

  // ---- 点击菜单外部（弹窗标题）关闭并还焦点；弹窗保持打开 ----
  await realClick(page, `document.querySelector('#edit-bot-tab-overflow')`);
  state = await snapshot(page);
  assert.equal(state.menuOpen, true, '再次点触发器打开菜单');
  const titlePt = await page.evaluate<{ x: number; y: number } | null>(`(() => {
    const el = document.querySelector('[role="dialog"] h2') || document.querySelector('[role="dialog"]');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.left + Math.min(40, r.width / 2), y: r.top + r.height / 2 };
  })()`);
  assert.ok(titlePt, '找不到弹窗标题用于外部点击');
  await browser.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: titlePt.x, y: titlePt.y, button: 'left', clickCount: 1 }, page.sessionId);
  await browser.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: titlePt.x, y: titlePt.y, button: 'left', clickCount: 1 }, page.sessionId);
  await settle(page);
  state = await snapshot(page);
  assert.equal(state.menuOpen, false, '点击菜单外部应关闭菜单');
  const afterOutside = await page.evaluate<{ dialogOpen: boolean; focusInDialog: boolean; activeId: string }>(`(() => {
    const dialog = document.querySelector('[role="dialog"]');
    const active = document.activeElement;
    return {
      dialogOpen: Boolean(dialog),
      focusInDialog: Boolean(dialog && active && dialog.contains(active)),
      activeId: (active && (active.id || active.tagName)) || '?',
    };
  })()`);
  assert.equal(afterOutside.dialogOpen, true, '点击外部只关菜单，弹窗不应关闭');
  assert.equal(afterOutside.focusInDialog, true, `点击外部后焦点应留在弹窗内（实际 ${afterOutside.activeId}），不能掉到 body`);

  // ---- Tab 离开：菜单收起，弹窗保持打开，焦点仍在弹窗内 ----
  await realClick(page, `document.querySelector('#edit-bot-tab-overflow')`);
  state = await snapshot(page);
  assert.equal(state.menuOpen, true);
  await pressKey(page, 'Tab', 'Tab', 9);
  state = await snapshot(page);
  assert.equal(state.menuOpen, false, 'Tab 离开应收起菜单');
  const tabOutcome = await page.evaluate<{ dialogOpen: boolean; focusInDialog: boolean }>(`(() => {
    const dialog = document.querySelector('[role="dialog"]');
    return { dialogOpen: Boolean(dialog), focusInDialog: Boolean(dialog && document.activeElement && dialog.contains(document.activeElement)) };
  })()`);
  assert.equal(tabOutcome.dialogOpen, true, 'Tab 离开只收菜单，弹窗应保持打开');
  assert.equal(tabOutcome.focusInDialog, true, 'Tab 离开后焦点应仍在弹窗内（不会被丢到 body）');

  // ---- 菜单打开时点核心页签：菜单收起、核心面板激活、弹窗保持打开 ----
  await realClick(page, `document.querySelector('#edit-bot-tab-overflow')`);
  state = await snapshot(page);
  assert.equal(state.menuOpen, true);
  await realClick(page, `document.querySelector('#edit-bot-tab-persona')`);
  state = await snapshot(page);
  assert.equal(state.menuOpen, false, '点核心页签应收起菜单');
  assert.equal(
    await page.evaluate<string | null>(`document.querySelector('#edit-bot-tab-persona')?.getAttribute('aria-selected')`),
    'true',
  );
  assert.equal(
    await page.evaluate<boolean>(`(() => { const p = document.querySelector('#edit-bot-panel-persona'); return Boolean(p && !p.hidden); })()`),
    true,
    '核心页签面板被激活',
  );
  assert.equal(state.triggerText, '更多', '点核心页签后触发器回到「更多」');
  assert.equal(state.triggerActive, null);
  assert.deepEqual(state.duplicateIds, []);

});

test('真浏览器键盘：方向键顺序与环绕 + 触发器打开菜单聚焦首项 + 菜单内移动 + Esc 只收菜单不关弹窗', { skip: SKIP_REASON || false }, async () => {
  const page = await openModalPage({ width: 1280, height: 800, mobile: false });
  await waitForOverflowState(page, true);

  // 核心 → 可见插件页签 → 触发器 → 回核心
  const initial = await snapshot(page);
  assert.ok(initial.visiblePluginIds.length > 0, '桌面应有可见插件页签');
  await realClick(page, `document.querySelector('#edit-bot-tab-basic')`);
  await settle(page);
  for (const expected of ['edit-bot-tab-persona', 'edit-bot-tab-runtime', 'edit-bot-tab-security']) {
    await pressKey(page, 'ArrowRight', 'ArrowRight', 39);
    assert.equal(
      await page.evaluate<string>(`document.activeElement && document.activeElement.id`),
      expected,
      `ArrowRight 应移到 ${expected}`,
    );
  }
  for (const pluginId of initial.visiblePluginIds) {
    await pressKey(page, 'ArrowRight', 'ArrowRight', 39);
    assert.equal(
      await page.evaluate<string>(`document.activeElement && document.activeElement.id`),
      `edit-bot-tab-plugin-${pluginId}`,
      `ArrowRight 应移到可见插件页签 ${pluginId}`,
    );
  }
  const lastVisible = initial.visiblePluginIds[initial.visiblePluginIds.length - 1]!;
  assert.equal(
    await page.evaluate<string | null>(`document.querySelector('#edit-bot-tab-plugin-${lastVisible}')?.getAttribute('aria-selected')`),
    'true',
    '方向键移入插件页签并选中',
  );
  await pressKey(page, 'ArrowRight', 'ArrowRight', 39);
  let state = await snapshot(page);
  assert.equal(state.activeId, 'edit-bot-tab-overflow', '可见插件页签后是触发器');
  assert.equal(state.menuOpen, false, '移到触发器只聚焦不展开');
  await pressKey(page, 'ArrowRight', 'ArrowRight', 39);
  state = await snapshot(page);
  assert.equal(state.activeId, 'edit-bot-tab-basic', '触发器 ArrowRight 环绕回第一个核心页签');
  assert.equal(
    await page.evaluate<string | null>(`document.querySelector('#edit-bot-tab-basic')?.getAttribute('aria-selected')`),
    'true',
  );
  // 首项 ArrowLeft 环绕到触发器
  await pressKey(page, 'ArrowLeft', 'ArrowLeft', 37);
  state = await snapshot(page);
  assert.equal(state.activeId, 'edit-bot-tab-overflow', '首项 ArrowLeft 环绕到触发器');

  // 触发器 Enter 打开菜单并聚焦首项
  await pressKey(page, 'Enter', 'Enter', 13);
  state = await snapshot(page);
  assert.equal(state.menuOpen, true, '触发器 Enter 应打开菜单');
  const firstMenuItem = state.menuItemIds[0]!;
  assert.equal(state.activeId, `edit-bot-tab-plugin-${firstMenuItem}`, '打开后焦点在菜单首项');

  // 菜单内 ArrowDown / End / Home 移动
  await pressKey(page, 'ArrowDown', 'ArrowDown', 40);
  state = await snapshot(page);
  assert.equal(state.activeId, `edit-bot-tab-plugin-${state.menuItemIds[1]}`, '菜单内 ArrowDown 移到第二项');
  await pressKey(page, 'End', 'End', 35);
  state = await snapshot(page);
  assert.equal(state.activeId, `edit-bot-tab-plugin-${state.menuItemIds[state.menuItemIds.length - 1]}`, 'End 到末项');
  await pressKey(page, 'Home', 'Home', 36);
  state = await snapshot(page);
  assert.equal(state.activeId, `edit-bot-tab-plugin-${state.menuItemIds[0]}`, 'Home 回首项');
  await pressKey(page, 'ArrowUp', 'ArrowUp', 38);
  state = await snapshot(page);
  assert.equal(
    state.activeId,
    `edit-bot-tab-plugin-${state.menuItemIds[state.menuItemIds.length - 1]}`,
    '首项 ArrowUp 环绕到末项',
  );

  // Esc：只应关闭菜单并把焦点还给触发器，**弹窗必须保持打开**
  await pressKey(page, 'Escape', 'Escape', 27);
  const afterEscape = await snapshot(page).catch(() => null);
  const dialogAfterEscape = await page.evaluate<string | null>(`(() => {
    const dialog = document.querySelector('[role="dialog"]');
    if (!dialog) return 'missing';
    return dialog.getAttribute('data-state');
  })()`);
  assert.ok(afterEscape, `Esc 后弹窗被整个关闭（Radix Dialog 捕获了 Escape）——dialog=${dialogAfterEscape}`);
  assert.equal(afterEscape!.menuOpen, false, 'Esc 应收起菜单');
  assert.equal(afterEscape!.activeId, 'edit-bot-tab-overflow', 'Esc 后焦点回到触发器');
  assert.equal(dialogAfterEscape, 'open', 'Esc 在菜单打开时只能关菜单，不能关闭整个 EditBotModal 弹窗');

});

test('真浏览器移动端 390×844 与跨断点 resize：抽屉贴底、横向滚动不压缩、无触发器/菜单、shortLabel、点远处页签', { skip: SKIP_REASON || false }, async () => {
  const page = await openModalPage({ width: 1280, height: 800, mobile: false });
  await waitForOverflowState(page, true);
  const initialDesktopTriggerWidth = await page.evaluate<number>(
    `Math.round((document.querySelector('#edit-bot-tab-overflow')?.getBoundingClientRect().width ?? -1) * 10) / 10`,
  );
  assert.ok(initialDesktopTriggerWidth > 0, `初始桌面触发器宽度应 > 0（实测 ${initialDesktopTriggerWidth}）`);

  // 桌面 → 移动
  await page.setViewport(390, 844, true);
  await waitForOverflowState(page, false);
  await page.waitFor(`window.innerWidth === 390 && !document.querySelector('#edit-bot-tab-overflow')`, 10_000);
  await settle(page);
  const mobile = await snapshot(page);
  assert.deepEqual(mobile.duplicateIds, []);
  assert.equal(mobile.triggerText, null, '窄屏不应出现触发器');
  assert.equal(mobile.menuOpen, false, '窄屏不应有菜单');
  assert.equal(mobile.visiblePluginIds.length, TAB_COUNT, '窄屏所有插件页签都在横向滚动条里');
  assert.equal(mobile.coreIds.length, 4);
  assert.ok(Math.abs(mobile.dialogWidth - 390) <= 1, `移动端弹窗铺满宽度（实测 ${mobile.dialogWidth}）`);
  const mobileGeo = await page.evaluate<{
    bottomGap: number;
    tablistScroll: number;
    tablistClient: number;
    overflowX: string;
    flexStates: Array<{ id: string; grow: string; shrink: string }>;
    shortShown: string | null;
    desktopSpanHidden: boolean;
  }>(`(() => {
    const dialog = document.querySelector('[role="dialog"]');
    const dr = dialog.getBoundingClientRect();
    const tablist = document.querySelector('[role="tablist"]');
    const tabs = Array.from(document.querySelectorAll('[role="tab"]'));
    const p10 = document.querySelector('#edit-bot-tab-plugin-p10');
    const spans = p10 ? Array.from(p10.querySelectorAll('span')) : [];
    const visibleSpans = spans.filter((s) => getComputedStyle(s).display !== 'none');
    const desktopSpan = spans.find((s) => s.className.includes('sm:inline')) || null;
    return {
      bottomGap: Math.round((window.innerHeight - dr.bottom) * 10) / 10,
      tablistScroll: tablist.scrollWidth,
      tablistClient: tablist.clientWidth,
      overflowX: getComputedStyle(tablist).overflowX,
      flexStates: tabs.map((el) => ({ id: el.id, grow: getComputedStyle(el).flexGrow, shrink: getComputedStyle(el).flexShrink })),
      shortShown: visibleSpans[0] ? visibleSpans[0].textContent.trim() : null,
      desktopSpanHidden: desktopSpan ? getComputedStyle(desktopSpan).display === 'none' : false,
    };
  })()`);
  assert.ok(Math.abs(mobileGeo.bottomGap) <= 1, `移动端抽屉应贴底（距离底部 ${mobileGeo.bottomGap}px）`);
  assert.ok(mobileGeo.tablistScroll > mobileGeo.tablistClient + 1, `窄屏 tablist 应可横向滚动（${mobileGeo.tablistScroll} > ${mobileGeo.tablistClient}）`);
  assert.equal(mobileGeo.overflowX, 'auto', 'tablist 应 overflow-x: auto');
  for (const tab of mobileGeo.flexStates) {
    assert.equal(tab.grow, '0', `${tab.id} 不应被 flex 拉宽`);
    assert.equal(tab.shrink, '0', `${tab.id} 应 flex-none 不被压缩`);
  }
  assert.deepEqual(mobile.truncatedTabs, [], `窄屏页签名称也不应截断：${JSON.stringify(mobile.truncationDetails)}`);
  assert.equal(mobileGeo.shortShown, 'P10', '窄屏显示 shortLabel');
  assert.equal(mobileGeo.desktopSpanHidden, true, '窄屏隐藏桌面端完整名称 span');

  // 点远处的插件页签 p10（先滚进视口再点）
  await realClick(page, `document.querySelector('#edit-bot-tab-plugin-p10')`);
  const mobilePanel = await page.evaluate<{ selected: string | null; hidden: boolean }>(`(() => {
    const tab = document.querySelector('#edit-bot-tab-plugin-p10');
    const panel = document.querySelector('#edit-bot-panel-plugin-p10');
    return { selected: tab ? tab.getAttribute('aria-selected') : null, hidden: panel ? panel.hidden : true };
  })()`);
  assert.equal(mobilePanel.selected, 'true', '窄屏点远处页签应选中');
  assert.equal(mobilePanel.hidden, false, '窄屏点远处页签应显示对应面板');

  // 移动 → 桌面：触发器回来，激活的 p10 保持选中（在栏上或被收纳进触发器）
  await page.setViewport(1280, 800, false);
  await waitForOverflowState(page, true);
  await page.waitFor(`window.innerWidth === 1280`, 10_000);
  await settle(page);
  const backDesktop = await snapshot(page);
  assert.ok(Math.abs(backDesktop.dialogWidth - 832) <= 1, `回到桌面弹窗宽度回到 832（实测 ${backDesktop.dialogWidth}）`);
  assert.deepEqual(backDesktop.duplicateIds, []);
  assert.ok(backDesktop.visiblePluginIds.length < TAB_COUNT, '桌面端仍应溢出');
  assert.equal(backDesktop.menuOpen, false);
  if (backDesktop.visiblePluginIds.includes('p10')) {
    assert.equal(
      await page.evaluate<string | null>(`document.querySelector('#edit-bot-tab-plugin-p10')?.getAttribute('aria-selected')`),
      'true',
      'p10 若留在栏上应保持选中',
    );
  } else {
    assert.equal(backDesktop.triggerText, LONG_LABEL, 'p10 被收纳时触发器显示其完整名称');
    assert.equal(backDesktop.triggerActive, 'true');
  }
  assert.equal(backDesktop.tabbableIds.length, 1, '跨断点 resize 后仍只有一个可 Tab 项');

  // 回到桌面后（p10 仍是激活态）：超长名触发器同样受 9rem 上限约束，页面无横向溢出
  const backLayout = await page.evaluate<{
    triggerWidth: number;
    triggerText: string | null;
    docScrollWidth: number;
    docClientWidth: number;
  }>(`(() => {
    const trigger = document.querySelector('#edit-bot-tab-overflow');
    return {
      triggerWidth: trigger ? Math.round(trigger.getBoundingClientRect().width * 10) / 10 : -1,
      triggerText: trigger ? trigger.textContent.trim() : null,
      docScrollWidth: document.documentElement.scrollWidth,
      docClientWidth: document.documentElement.clientWidth,
    };
  })()`);
  assert.ok(
    backLayout.triggerWidth > 0 && backLayout.triggerWidth <= 256,
    `跨断点回到桌面后触发器宽度仍应 ≤ 256px（实测 ${backLayout.triggerWidth}，文本 ${backLayout.triggerText}）`,
  );
  assert.ok(
    Math.abs(backLayout.triggerWidth - initialDesktopTriggerWidth) <= 0.5,
    `跨断点回到桌面后触发器宽度应与初始一致（初始 ${initialDesktopTriggerWidth}px，回到 ${backLayout.triggerWidth}px）`,
  );
  assert.ok(
    backLayout.docScrollWidth <= backLayout.docClientWidth,
    `跨断点后页面也不应横向溢出（scrollWidth ${backLayout.docScrollWidth} > clientWidth ${backLayout.docClientWidth}）`,
  );

});

test('真浏览器 #1254：短标题/中间/超长收纳项 + 窄桌面 640–800 往返 + 切语言下触发器宽度与可见页签逐帧稳定', { skip: SKIP_REASON || false }, async () => {
  const page = await openModalPage({ width: 1280, height: 800, mobile: false });
  await waitForOverflowState(page, true);

  const sampleFrames = (framesCount: number) =>
    page.evaluate<{ distinct: string[]; triggerWidth: number }>(`new Promise((resolve) => {
      const signatures = new Set();
      let count = 0;
      let lastWidth = -1;
      const step = () => {
        const ids = Array.from(document.querySelectorAll('[role="tab"][id^="edit-bot-tab-plugin-"]')).map((el) => el.id).join(',');
        const t = document.querySelector('#edit-bot-tab-overflow');
        lastWidth = t ? Math.round(t.getBoundingClientRect().width * 100) / 100 : -1;
        signatures.add(ids + '|' + lastWidth);
        if (++count >= ${framesCount}) resolve({ distinct: Array.from(signatures), triggerWidth: lastWidth });
        else requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
    })`);

  const readLayoutGuards = () =>
    page.evaluate<{
      measureTriggerText: string | null;
      measurePluginIcons: number;
      tablistScroll: number;
      tablistClient: number;
      rowScroll: number;
      rowClient: number;
      docOverflow: boolean;
      activePanelId: string | null;
      labelledByCount: number;
    }>(`(() => {
      const tablist = document.querySelector('[role="tablist"]');
      const row = document.querySelector('[data-edit-bot-tab-row="true"]');
      const mt = document.querySelector('[data-edit-bot-tab-measure="trigger"]');
      const panels = Array.from(document.querySelectorAll('[role="tabpanel"][id^="edit-bot-panel-plugin-"]'));
      const activePanel = panels.find((p) => !p.hidden) || null;
      const labelledBy = activePanel ? activePanel.getAttribute('aria-labelledby') : null;
      return {
        measureTriggerText: mt ? mt.textContent.trim() : null,
        measurePluginIcons: mt ? mt.querySelectorAll('[data-test-plugin-tab-icon]').length : -1,
        tablistScroll: tablist.scrollWidth,
        tablistClient: tablist.clientWidth,
        rowScroll: row.scrollWidth,
        rowClient: row.clientWidth,
        docOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        activePanelId: activePanel ? activePanel.id : null,
        labelledByCount: labelledBy ? document.querySelectorAll('[id="' + labelledBy + '"]').length : 0,
      };
    })()`);

  const initial = await snapshot(page);
  const initialGuards = await readLayoutGuards();
  const idleWidth = (await sampleFrames(10)).triggerWidth;
  assert.ok(idleWidth > 0, `初始桌面触发器宽度应 > 0（实测 ${idleWidth}）`);
  assert.equal(initialGuards.measureTriggerText, '更多');
  assert.equal(initialGuards.measurePluginIcons, 0);

  const assertStable = async (
    tag: string,
    expectedVisibleIds: readonly string[],
    expectedMeasureText: string | null,
    expectedActivePluginId: string,
    expectedTriggerPresent = true,
  ) => {
    const sampled = await sampleFrames(20);
    assert.equal(
      sampled.distinct.length,
      1,
      `${tag}：连续 20 帧内可见插件集合/触发器宽度不得来回切换，实测不同状态：${JSON.stringify(sampled.distinct)}`,
    );
    const s = await snapshot(page);
    assert.deepEqual(s.visiblePluginIds, [...expectedVisibleIds], `${tag}：可见插件页签集合不应变化`);
    assert.deepEqual(s.duplicateIds, [], `${tag}：不应出现重复 id`);
    const g = await readLayoutGuards();
    if (expectedTriggerPresent) {
      assert.ok(
        Math.abs(sampled.triggerWidth - idleWidth) <= 0.5,
        `${tag}：触发器宽度应与初始「更多」一致（初始 ${idleWidth}px，实测 ${sampled.triggerWidth}px）`,
      );
      assert.equal(g.measureTriggerText, expectedMeasureText, `${tag}：测量触发器文本不应随选中项变化`);
      assert.equal(g.measurePluginIcons, 0, `${tag}：测量触发器不应渲染插件图标`);
      assert.ok(
        g.tablistScroll <= g.tablistClient + 1,
        `${tag}：可见页签不应被挤进横向滚动（${g.tablistScroll} > ${g.tablistClient}）`,
      );
    } else {
      assert.equal(g.measureTriggerText, null, `${tag}：窄屏不应渲染测量行触发器`);
      assert.equal(s.triggerText, null, `${tag}：窄屏不应出现「更多」触发器`);
    }
    assert.ok(g.rowScroll <= g.rowClient + 1, `${tag}：页签行不应横向溢出（${g.rowScroll} > ${g.rowClient}）`);
    assert.equal(g.docOverflow, false, `${tag}：文档不应横向溢出`);
    assert.equal(g.activePanelId, `edit-bot-panel-plugin-${expectedActivePluginId}`, `${tag}：激活插件面板应保持为 ${expectedActivePluginId}`);
    assert.equal(g.labelledByCount, 1, `${tag}：激活面板 aria-labelledby 应恰好解析到一个元素`);
  };

  const selectFromMenuById = async (pluginId: string) => {
    await realClick(page, `document.querySelector('#edit-bot-tab-overflow')`);
    const open = await snapshot(page);
    assert.equal(open.menuOpen, true, '点击触发器应打开溢出菜单');
    assert.ok(open.menuItemIds.includes(pluginId), `溢出菜单应包含 ${pluginId}（实际菜单：${open.menuItemIds.join(',')}）`);
    await realClick(page, `document.querySelector('#edit-bot-overflow-menu #edit-bot-tab-plugin-${pluginId}')`);
  };

  // 1) 短标题（自然宽度比「更多」更窄的收纳项，#1254 核心方向）、中间菜单项、超长标题依次切换
  assert.ok(initial.visiblePluginIds.length > 0, '1280 桌面初始应有可见插件页签');
  await selectFromMenuById(SHORT_PLUGIN_ID);
  let state = await snapshot(page);
  assert.equal(state.triggerText, SHORT_LABEL, '选中短标题后触发器显示短标题');
  assert.equal(state.triggerActive, 'true');
  await assertStable('选中短标题 p8', initial.visiblePluginIds, '更多', SHORT_PLUGIN_ID);

  await realClick(page, `document.querySelector('#edit-bot-tab-overflow')`);
  const opened = await snapshot(page);
  const middleId = opened.menuItemIds[Math.floor(opened.menuItemIds.length / 2)]!;
  await realClick(page, `document.querySelector('#edit-bot-overflow-menu #edit-bot-tab-plugin-${middleId}')`);
  await assertStable(`选中中间菜单项 ${middleId}`, initial.visiblePluginIds, '更多', middleId);

  await selectFromMenuById('p10');
  await assertStable('选中超长标题 p10', initial.visiblePluginIds, '更多', 'p10');

  // 2) 先选中短标题「短」，再走窄桌面 700 → 640（sm 边界）→ 639（窄屏不收纳）→ 700 → 1280 往返
  await selectFromMenuById(SHORT_PLUGIN_ID);
  for (const width of [700, 640]) {
    await page.setViewport(width, 800, false);
    await page.waitFor(`window.innerWidth === ${width} && Boolean(document.querySelector('#edit-bot-tab-overflow'))`, 10_000);
    await settle(page);
    const narrow = await snapshot(page);
    await assertStable(`窄桌面 ${width}px`, narrow.visiblePluginIds, '更多', SHORT_PLUGIN_ID);
  }

  await page.setViewport(639, 800, true);
  await waitForOverflowState(page, false);
  await page.waitFor(`window.innerWidth === 639 && !document.querySelector('#edit-bot-tab-overflow')`, 10_000);
  await settle(page);
  const belowSm = await snapshot(page);
  assert.equal(belowSm.visiblePluginIds.length, TAB_COUNT, '639px（< sm）不做收纳，全部插件页签在横向滚动条里');
  await assertStable('窄屏 639px（< sm 不收纳）', belowSm.visiblePluginIds, null, SHORT_PLUGIN_ID, false);

  await page.setViewport(700, 800, false);
  await page.waitFor(`window.innerWidth === 700 && Boolean(document.querySelector('#edit-bot-tab-overflow'))`, 10_000);
  await settle(page);
  const backNarrow = await snapshot(page);
  await assertStable('回到窄桌面 700px', backNarrow.visiblePluginIds, '更多', SHORT_PLUGIN_ID);

  await page.setViewport(1280, 800, false);
  await page.waitFor(`window.innerWidth === 1280`, 10_000);
  await settle(page);
  await assertStable('窄桌面往返回到 1280px', initial.visiblePluginIds, '更多', SHORT_PLUGIN_ID);
  state = await snapshot(page);
  assert.equal(state.triggerText, SHORT_LABEL, '往返回到 1280 后短标题 p8 回到菜单里，触发器仍显示「短」');
  assert.equal(state.triggerActive, 'true');

  // 3) 语言切换 zh-Hans ↔ en（通过 StorageEvent 触发订阅，不刷新页面）：测量文案跟随语言、固定宽度与可见集合不变
  const switchLocale = async (locale: 'zh-Hans' | 'en') => {
    await page.evaluate(`(() => {
      localStorage.setItem('pibot:locale', ${JSON.stringify(locale)});
      window.dispatchEvent(new StorageEvent('storage', { key: 'pibot:locale', newValue: ${JSON.stringify(locale)} }));
    })()`);
    await page.waitFor(`document.documentElement.lang === ${JSON.stringify(locale)}`, 5_000);
    await settle(page);
  };

  await switchLocale('en');
  // 切语言会改变核心页签文案宽度（基本信息→Basic 等），可见插件数可合法重算一次；关键是重算后收敛、触发器宽不变。
  const enSnapshot = await snapshot(page);
  assert.ok(enSnapshot.visiblePluginIds.length > 0, 'en 桌面下仍有可见插件页签');
  await assertStable('切换语言到 en 后收敛', enSnapshot.visiblePluginIds, 'More', SHORT_PLUGIN_ID);
  await selectFromMenuById('p10');
  await assertStable('en 下再选中收纳页签 p10', enSnapshot.visiblePluginIds, 'More', 'p10');
  state = await snapshot(page);
  assert.equal(state.triggerText, LONG_LABEL);
  const enAria = await page.evaluate<string | null>(
    `document.querySelector('#edit-bot-tab-overflow')?.getAttribute('aria-label') ?? null`,
  );
  assert.ok(enAria && enAria.includes(LONG_LABEL), `英文下 aria-label 仍应包含当前页签名（实测 ${enAria}）`);

  await switchLocale('zh-Hans');
  await assertStable('切回语言 zh-Hans', initial.visiblePluginIds, '更多', 'p10');
});
