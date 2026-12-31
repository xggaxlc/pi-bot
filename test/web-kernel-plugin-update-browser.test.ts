/**
 * 真浏览器 UI 验收：设置 → 扩展管理 → 内核插件「GitHub 新版本检查 + 一键更新」。
 *
 * 真 Vite 构建产物 + 真 Chromium（CDP over pipe）+ 桩接口（本机 http 不通时退回 file:// 加载产物）。
 * 这里验的是**界面这一半**：入口条件、点击 pending、成功/失败反馈、三语文案、静默降级、无请求风暴。
 * 后端那一半由 test/kernel-plugin-github-update.test.ts 用真 HTTP 验。
 *
 * 跑法：PI_BOT_TEST=1 npx tsx --test --test-concurrency=3 test/web-kernel-plugin-update-browser.test.ts
 * 截图目录：默认随临时目录删除；`PI_BOT_UI_SHOTS=scratch/xxx` 时落到仓库里给回执用。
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
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-kplug-update-ui-'));
const DIST = path.join(ROOT, 'dist');
const SHOTS = process.env.PI_BOT_UI_SHOTS
  ? path.resolve(REPO, process.env.PI_BOT_UI_SHOTS)
  : path.join(ROOT, 'shots');

const SKIP_REASON = !CHROMIUM
  ? '本机没有 Chromium / Chrome（用 PI_BOT_TEST_CHROME 指定路径）'
  : !fs.existsSync(VITE_BIN)
    ? 'web/node_modules 未安装，无法构建前端产物'
    : '';

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// ── 静态服务（同 test/web-transfer-ui.test.ts / overflow-browser 写法） ──────────────────

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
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

// ── 夹具 ───────────────────────────────────────────────────────────────────────────────

const GH_URL = 'https://github.com/acme/gh-upd';

function makePlugin(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    name: `${id} 插件`,
    version: '1.0.0',
    description: `${id} description`,
    entry: 'index.ts',
    enabled: true,
    scope: { scope: 'global' },
    config: {},
    botConfigs: {},
    status: 'active',
    inject: [],
    provides: [],
    missingServices: [],
    registeredTools: [],
    registeredRoutes: [],
    installedAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function updateCheck(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    sourceUrl: `https://github.com/acme/${id}`,
    currentVersion: '1.0.0',
    latestVersion: '2.0.0',
    latestTag: 'v2.0.0',
    hasUpdate: true,
    ...overrides,
  };
}

interface Fixture {
  locale?: 'zh-Hans' | 'zh-Hant' | 'en';
  plugins: Array<Record<string, unknown>>;
  updates: Array<Record<string, unknown>>;
  updatesStatus?: number;
}

/** 6 张卡覆盖：可更新 / 内置 / 无 sourceUrl（zip 安装）/ 已最新 / 检查报错 / 不在 updates 列表。 */
function baseFixture(): Fixture {
  return {
    plugins: [
      makePlugin('gh-upd', { sourceUrl: GH_URL, description: '可更新插件' }),
      makePlugin('builtin-x', { builtin: true, sourceUrl: 'https://github.com/acme/builtin-x' }),
      makePlugin('zip-local', { description: 'zip 安装无 sourceUrl' }),
      makePlugin('gh-current', { sourceUrl: 'https://github.com/acme/gh-current' }),
      makePlugin('gh-err', { sourceUrl: 'https://github.com/acme/gh-err' }),
      makePlugin('gh-no-check', { sourceUrl: 'https://github.com/acme/gh-no-check' }),
    ],
    updates: [
      updateCheck('gh-upd', { sourceUrl: GH_URL }),
      // 下面的条目故意「不该显示」：UI 必须自己按 builtin/sourceUrl/error 兜底，而不是只信后端过滤。
      updateCheck('builtin-x', { latestVersion: '9.9.9' }),
      updateCheck('zip-local', { latestVersion: '3.0.0' }),
      updateCheck('gh-current', { currentVersion: '1.0.0', latestVersion: '1.0.0', hasUpdate: false }),
      updateCheck('gh-err', { hasUpdate: true, latestVersion: null, error: '检查更新失败：网络不可达' }),
    ],
  };
}

// ── 桩接口（window.fetch 全接管 + EventSource 空壳） ─────────────────────────────────────

function stubSource(fixture: Fixture): string {
  const locale = fixture.locale ?? 'zh-Hans';
  return `(() => {
  try { localStorage.setItem('pibot:locale', ${JSON.stringify(locale)}); } catch (e) {}
  const bootBot = { id: 'pi-bot', name: 'Pi Bot', title: '', avatar: { icon: 'robot', color: 'emerald', shape: 'squircle' }, group: null, workspace: null, createdAt: 1, updatedAt: 1 };
  const state = {
    requests: [],
    plugins: ${JSON.stringify(fixture.plugins)},
    updates: ${JSON.stringify(fixture.updates)},
    updatesStatus: ${fixture.updatesStatus ?? 200},
    updateQueries: [],
    postCalls: [],
    pendingUpdates: [],
    listCalls: 0,
    updatesCalls: 0,
    clientsCalls: 0,
  };
  state.resolveUpdate = (status, body) => {
    const entry = state.pendingUpdates.shift();
    if (!entry) throw new Error('no pending update request');
    entry.resolve(new Response(JSON.stringify(body), { status: status, headers: { 'content-type': 'application/json' } }));
  };
  state.rejectUpdate = (value) => {
    const entry = state.pendingUpdates.shift();
    if (!entry) throw new Error('no pending update request');
    entry.reject(value);
  };
  window.__stub = state;
  const json = (body, status) => new Response(JSON.stringify(body), { status: status || 200, headers: { 'content-type': 'application/json' } });
  window.fetch = async (input, init) => {
    init = init || {};
    const raw = typeof input === 'string' ? input : (input && input.url) || '';
    let parsed = null;
    try { parsed = new URL(raw, location.href); } catch (e) {}
    const pathname = parsed ? parsed.pathname : raw;
    const search = parsed ? parsed.search : '';
    const method = (init.method || 'GET').toUpperCase();
    state.requests.push({ method: method, path: pathname, search: search });
    if (pathname === '/api/bootstrap') {
      return json({ version: '0.55.0', auth: { enabled: false }, bots: [bootBot], groups: [], templates: [], models: [], statuses: {}, schedules: [], dmConversationIds: {}, extensions: [], defaultTimezone: 'Asia/Shanghai' });
    }
    if (pathname === '/api/bots') return json([bootBot]);
    if (pathname === '/api/tasks' || pathname === '/api/approvals' || pathname === '/api/models' || pathname === '/api/threads' || pathname === '/api/mcp/elicitations') return json([]);
    if (pathname === '/api/system/version') return json({ version: '0.55.0' });
    if (pathname === '/api/settings') return json({ schema: [], values: { 'model.default': '' }, defaults: { 'model.default': '' }, sources: {}, compaction: {}, modelCompaction: {} });
    if (pathname === '/api/security') return json({ policy: { preset: 'standard' }, effective: { preset: 'standard', rules: {} }, presets: [] });
    if (pathname === '/api/plugins') return json({});
    if (pathname === '/api/uploads/usage') return json({ bots: [], totalFiles: 0, totalBytes: 0, quotaMb: 10240, retentionDays: 30, quotaBytes: 10737418240, trashFiles: 0, trashBytes: 0, trashRetentionDays: 7 });
    if (pathname === '/api/system/backup') return json({ at: null, ok: null, attemptAt: null, includesUploads: null, uploadsOmittedReason: null, note: null, retention: { keep: 3 } });
    if (pathname === '/api/system/backups') return json({ backups: [], otherBytes: 0, otherCount: 0, totalBytes: 0, diskFreeBytes: 1024, busy: false, retention: { dailyKeep: 3, upgradeKeep: 1 } });
    if (pathname === '/api/trash') return json({ entries: [], retentionDays: 7 });
    if (pathname.startsWith('/api/threads/')) return json({ entries: [], nextCursor: null, prevCursor: null });
    if (pathname.startsWith('/api/skills/')) return json({ botId: 'pi-bot', private: [], shared: [] });
    if (pathname === '/api/system/update-status') return json({ currentVersion: '0.55.0', updateAvailable: false, checkedAt: 1 });
    if (pathname === '/api/kernel-plugins' && method === 'GET') {
      state.listCalls += 1;
      return json({ plugins: state.plugins, services: [], safeMode: false });
    }
    if (pathname === '/api/kernel-plugins/updates' && method === 'GET') {
      state.updatesCalls += 1;
      state.updateQueries.push(search);
      if (state.updatesStatus !== 200) return json({ ok: false, error: '检查更新失败', code: 'update_check_failed' }, state.updatesStatus);
      return json({ updates: state.updates });
    }
    if (pathname === '/api/kernel-plugins/clients' && method === 'GET') {
      state.clientsCalls += 1;
      return json({ safeMode: false, clients: [] });
    }
    if (method === 'GET' && /^\\/api\\/kernel-plugins\\/[^/]+\\/backups$/.test(pathname)) return json({ backups: [] });
    if (method === 'POST' && /^\\/api\\/kernel-plugins\\/[^/]+\\/update-from-github$/.test(pathname)) {
      const id = decodeURIComponent(pathname.split('/')[3] || '');
      state.postCalls.push({ id: id, body: typeof init.body === 'string' ? init.body : null });
      return await new Promise((resolve, reject) => { state.pendingUpdates.push({ resolve: resolve, reject: reject }); });
    }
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

// ── 页面夹具 / DOM 快照 ─────────────────────────────────────────────────────────────────

let server: StaticServer | undefined;
let pageBase = '';
let browser: CdpBrowser;

const settingsUrl = (): string => `${pageBase}/index.html#/b/pi-bot/settings/extensions`;

async function settle(page: CdpPage): Promise<void> {
  await page
    .evaluate(`new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))`)
    .catch(() => {});
  await sleep(40);
}

async function shot(page: CdpPage, name: string): Promise<void> {
  fs.mkdirSync(SHOTS, { recursive: true });
  await page.screenshot(path.join(SHOTS, `${name}.png`));
}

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

interface CardSnapshot {
  updateButtons: number;
  badges: number;
  updateButtonText: string | null;
  updateButtonDisabled: boolean | null;
  ariaBusy: string | null;
  updateButtonVisible: boolean;
  updateButtonTitle: string | null;
  badgeText: string | null;
  hit: boolean;
  text: string;
}

interface SectionSnapshot {
  cardCount: number;
  cards: Record<string, CardSnapshot>;
  alerts: string[];
  statuses: string[];
  updateButtonCount: number;
  updateBadgeCount: number;
  sectionText: string;
}

const SNAPSHOT_EXPR = `(() => {
  const section = document.querySelector('[data-kernel-plugins-section]');
  if (!section) return null;
  const cards = Array.from(section.querySelectorAll('[data-kernel-plugin-card]'));
  const out = {};
  for (const card of cards) {
    const id = card.getAttribute('data-kernel-plugin-card');
    const btn = card.querySelector('[data-kernel-plugin-update]');
    const badge = card.querySelector('[data-kernel-plugin-update-badge]');
    let hit = false;
    let visible = false;
    if (btn) {
      btn.scrollIntoView({ block: 'center', inline: 'center' });
      const r = btn.getBoundingClientRect();
      visible = r.width > 0 && r.height > 0;
      if (visible) {
        const el = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        hit = Boolean(el && (el === btn || btn.contains(el)));
      }
    }
    out[id] = {
      updateButtons: card.querySelectorAll('[data-kernel-plugin-update]').length,
      badges: card.querySelectorAll('[data-kernel-plugin-update-badge]').length,
      updateButtonText: btn ? btn.textContent.trim() : null,
      updateButtonDisabled: btn ? btn.disabled : null,
      ariaBusy: btn ? btn.getAttribute('aria-busy') : null,
      updateButtonVisible: visible,
      updateButtonTitle: btn ? btn.getAttribute('title') : null,
      badgeText: badge ? badge.textContent.trim() : null,
      hit: hit,
      text: card.innerText,
    };
  }
  return {
    cardCount: cards.length,
    cards: out,
    alerts: Array.from(section.querySelectorAll('[role="alert"]')).map((el) => el.innerText.trim()),
    statuses: Array.from(section.querySelectorAll('[role="status"]')).map((el) => el.innerText.trim()),
    updateButtonCount: section.querySelectorAll('[data-kernel-plugin-update]').length,
    updateBadgeCount: section.querySelectorAll('[data-kernel-plugin-update-badge]').length,
    sectionText: section.innerText,
  };
})()`;

async function snapshot(page: CdpPage): Promise<SectionSnapshot> {
  const snap = await page.evaluate<SectionSnapshot | null>(SNAPSHOT_EXPR);
  assert.ok(snap, '内核插件区块没渲染出来');
  return snap;
}

async function openExtensions(fixture: Fixture): Promise<CdpPage> {
  const page = await browser.newPage();
  await page.setViewport(1280, 800, false);
  await page.addInitScript(stubSource(fixture));
  await page.navigate(settingsUrl());
  await page.waitFor("Boolean(document.querySelector('[data-kernel-plugins-section]'))", 25_000);
  await page.waitFor(
    `(() => {
      const section = document.querySelector('[data-kernel-plugins-section]');
      if (!section) return false;
      if (section.querySelectorAll('[data-kernel-plugin-card]').length !== ${fixture.plugins.length}) return false;
      const stub = window.__stub;
      return Boolean(stub) && stub.listCalls >= 1 && stub.updatesCalls >= 1;
    })()`,
    25_000,
  );
  await sleep(150);
  await settle(page);
  return page;
}

async function clickUpdate(page: CdpPage, id = 'gh-upd'): Promise<void> {
  await realClick(page, `document.querySelector('[data-kernel-plugin-update="${id}"]')`);
  await page.waitFor(`window.__stub.pendingUpdates.length >= 1`, 8_000);
}

/** 成功响应：同时把桩服务器状态切成「已经是新版本」。 */
async function resolveSuccess(page: CdpPage, id = 'gh-upd', version = '2.0.0'): Promise<void> {
  await page.evaluate(`(() => {
    const s = window.__stub;
    s.plugins = s.plugins.map((p) => p.id === ${JSON.stringify(id)} ? Object.assign({}, p, { version: ${JSON.stringify(version)} }) : p);
    s.updates = s.updates.map((u) => u.id === ${JSON.stringify(id)} ? Object.assign({}, u, { currentVersion: ${JSON.stringify(version)}, latestVersion: ${JSON.stringify(version)}, hasUpdate: false }) : u);
    s.resolveUpdate(200, { ok: true, id: ${JSON.stringify(id)}, updated: true, version: ${JSON.stringify(version)}, reloaded: true, backupId: 'bk-1' });
  })()`);
}

// ── 构建 + 启动浏览器 ───────────────────────────────────────────────────────────────────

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
  assert.equal(DIST.startsWith(path.join(REPO, 'public')), false, '构建产物不得写进 public/');
  server = await serveDist(DIST);
  pageBase = server.origin;
  browser = await launchChromium({ userDataDir: path.join(ROOT, 'chrome-profile') });
  const probe = await browser.newPage();
  try {
    await probe.navigate(`${pageBase}/__probe`);
    await probe.waitFor("document.body && document.body.textContent.trim() === 'probe-ok'", 2_000);
  } catch {
    console.error('[kplug-update-ui] 本机浏览器连不到本机 http 临时服务，退回 file:// 加载构建产物');
    pageBase = `file://${DIST}`;
  }
});

test.after(async () => {
  try {
    if (browser) await browser.close();
  } finally {
    if (server) await server.close();
    try {
      fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
      // 清理临时目录失败不影响验收结论（机器繁忙时 Chrome 子进程可能还占着文件）。
    }
  }
});

// ── 1. 更新入口条件 ─────────────────────────────────────────────────────────────────────

test('1. 更新入口只在「非内置 + 有 sourceUrl + hasUpdate + 无 error」的卡片出现，每卡至多一个', { skip: SKIP_REASON || false }, async () => {
  const page = await openExtensions(baseFixture());
  const snap = await snapshot(page);

  assert.equal(snap.cardCount, 6, '6 张卡都应渲染');

  const gh = snap.cards['gh-upd'];
  assert.ok(gh, 'gh-upd 卡应在');
  assert.equal(gh.badges, 1, '非内置 GitHub 可更新插件应有「有新版本」徽标');
  assert.equal(gh.badgeText, '有新版本 2.0.0', '徽标文案应带最新版本号');
  assert.equal(gh.updateButtons, 1, '应有一个「更新」按钮');
  assert.equal(gh.updateButtonText, '更新');
  assert.equal(gh.updateButtonDisabled, false, '空闲时按钮可点');
  assert.equal(gh.updateButtonTitle, GH_URL, '按钮 title 应是 sourceUrl');
  assert.equal(gh.updateButtonVisible, true, '更新按钮应有可见尺寸');
  assert.equal(gh.hit, true, '更新按钮应在视口内且中心点命中它自己（真能点到）');

  for (const id of ['builtin-x', 'zip-local', 'gh-current', 'gh-err', 'gh-no-check']) {
    const card = snap.cards[id];
    assert.ok(card, `${id} 卡应在`);
    assert.equal(card.updateButtons, 0, `${id} 不应显示更新按钮`);
    assert.equal(card.badges, 0, `${id} 不应显示「有新版本」徽标`);
  }

  assert.equal(snap.updateButtonCount, 1, '整页只有一个更新按钮');
  assert.equal(snap.updateBadgeCount, 1, '整页只有一个更新徽标');
  const maxPerCard = Math.max(...Object.values(snap.cards).map((card) => card.updateButtons));
  assert.ok(maxPerCard <= 1, '每张卡至多一个更新按钮');
  const textButtons = await page.evaluate<number>(
    "Array.from(document.querySelectorAll('[data-kernel-plugins-section] button')).filter((b) => b.textContent.trim() === '更新').length",
  );
  assert.equal(textButtons, 1, '页面上「更新」按钮无重复入口');

  await shot(page, '01-entry-conditions');
});

// ── 2. 点击反馈：pending + 禁用 + aria-busy + 连点不重复 POST ─────────────────────────────

test('2. 点击「更新」→「更新中…」+ 禁用 + aria-busy="true"；pending 期间连点只发一个 POST', { skip: SKIP_REASON || false }, async () => {
  const page = await openExtensions(baseFixture());
  await clickUpdate(page);
  await page.waitFor(
    "document.querySelector('[data-kernel-plugin-update=\"gh-upd\"]')?.textContent.trim() === '更新中…'",
    5_000,
  );

  const pending = await page.evaluate<any>(`(() => {
    const btn = document.querySelector('[data-kernel-plugin-update="gh-upd"]');
    const stub = window.__stub;
    return {
      text: btn ? btn.textContent.trim() : null,
      disabled: btn ? btn.disabled : null,
      ariaBusy: btn ? btn.getAttribute('aria-busy') : null,
      postCalls: stub.postCalls.length,
      postId: stub.postCalls[0] ? stub.postCalls[0].id : null,
      postBody: stub.postCalls[0] ? stub.postCalls[0].body : null,
      pending: stub.pendingUpdates.length,
    };
  })()`);
  await shot(page, '02-pending');

  // 连点：真实鼠标点 + JS click / dispatchEvent 各来几次，仍只应有一个 POST
  for (let i = 0; i < 3; i += 1) {
    await realClick(page, `document.querySelector('[data-kernel-plugin-update="gh-upd"]')`).catch(() => {});
    await page.evaluate(`(() => {
      const b = document.querySelector('[data-kernel-plugin-update="gh-upd"]');
      if (!b) return;
      b.click();
      b.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    })()`);
  }
  await sleep(250);
  const after = await page.evaluate<any>(`({ postCalls: window.__stub.postCalls.length, pending: window.__stub.pendingUpdates.length })`);

  const problems: string[] = [];
  if (pending.text !== '更新中…') problems.push(`pending 文案不是「更新中…」：${JSON.stringify(pending.text)}`);
  if (pending.disabled !== true) problems.push(`pending 时按钮未禁用：${JSON.stringify(pending.disabled)}`);
  if (pending.ariaBusy !== 'true') problems.push(`pending 时按钮缺 aria-busy="true"：${JSON.stringify(pending.ariaBusy)}`);
  if (pending.postCalls !== 1) problems.push(`点击应只发 1 个 POST，实际 ${pending.postCalls}`);
  if (pending.postId !== 'gh-upd') problems.push(`POST 的 id 不对：${JSON.stringify(pending.postId)}`);
  if (pending.postBody !== '{}') problems.push(`POST body 应为 {}：${JSON.stringify(pending.postBody)}`);
  if (after.postCalls !== 1) problems.push(`pending 期间连点发了第二个 POST：${after.postCalls}`);
  assert.deepEqual(problems, [], problems.join('\n'));

  // 收尾：正常返回成功，不留 pending
  await resolveSuccess(page);
  await page.waitFor("document.querySelector('[data-kernel-plugin-update=\"gh-upd\"]') === null", 8_000);
});

// ── 3. 成功路径 ─────────────────────────────────────────────────────────────────────────

test('3. 成功路径：刷新列表 + 强制重查更新(?force=1) + 成功提示 + 新版本号 + 徽标/按钮消失', { skip: SKIP_REASON || false }, async () => {
  const page = await openExtensions(baseFixture());
  const before = await page.evaluate<any>(`({ list: window.__stub.listCalls, updates: window.__stub.updatesCalls, queries: window.__stub.updateQueries.slice() })`);
  assert.equal(before.list, 1, '首屏只拉一次插件列表');
  assert.equal(before.updates, 1, '首屏只检查一次更新');
  assert.deepEqual(before.queries, [''], '首屏检查不带 force');

  await clickUpdate(page);
  await resolveSuccess(page);

  await page.waitFor(
    `(() => {
      const section = document.querySelector('[data-kernel-plugins-section]');
      if (!section) return false;
      const card = section.querySelector('[data-kernel-plugin-card="gh-upd"]');
      if (!card || !card.innerText.includes('gh-upd@2.0.0')) return false;
      if (section.querySelector('[data-kernel-plugin-update="gh-upd"]')) return false;
      if (section.querySelector('[data-kernel-plugin-update-badge="gh-upd"]')) return false;
      return window.__stub.updatesCalls >= 2;
    })()`,
    10_000,
  );
  await settle(page);

  const snap = await snapshot(page);
  assert.ok(snap.cards['gh-upd'].text.includes('gh-upd@2.0.0'), '卡片应显示刷新后的新版本号');
  assert.equal(snap.cards['gh-upd'].updateButtons, 0, '成功后更新按钮消失');
  assert.equal(snap.cards['gh-upd'].badges, 0, '成功后「有新版本」徽标消失');
  assert.ok(
    snap.statuses.includes('内核插件「gh-upd」已更新到 2.0.0'),
    `应显示成功提示，实际 role=status：${JSON.stringify(snap.statuses)}`,
  );
  assert.deepEqual(snap.alerts, [], '成功后不应有错误横幅');

  const after = await page.evaluate<any>(`({
    list: window.__stub.listCalls,
    updates: window.__stub.updatesCalls,
    queries: window.__stub.updateQueries.slice(),
    postCalls: window.__stub.postCalls.length,
  })`);
  assert.equal(after.list, 2, '成功后应重新拉取插件列表（1 次 → 2 次）');
  assert.equal(after.updates, 2, '成功后应再检查一次更新（首屏 1 次 + force 1 次）');
  assert.equal(after.queries.filter((q: string) => q === '?force=1').length, 1, '成功后那次更新检查必须带 force=1');
  assert.equal(after.postCalls, 1);

  await shot(page, '03-success');
});

// ── 4. 失败路径 ─────────────────────────────────────────────────────────────────────────

test('4a. 400 失败（无 backupId）：显示后端错误文案（不是 [object Object]）、列表刷新、不显示回滚提示', { skip: SKIP_REASON || false }, async () => {
  const page = await openExtensions(baseFixture());
  await clickUpdate(page);

  await page.evaluate(`(() => {
    const s = window.__stub;
    // 服务器真实状态：刷新时能看到的差异（description 变了），用来证明「列表真的被重拉并渲染」。
    s.plugins = s.plugins.map((p) => p.id === 'gh-upd' ? Object.assign({}, p, { description: '服务器刷新后的描述 4a' }) : p);
    s.resolveUpdate(400, {
      ok: false,
      id: 'gh-upd',
      updated: false,
      error: '入口文件校验失败: 缺少 apply 导出',
      errors: ['入口文件校验失败: 缺少 apply 导出'],
      code: 'invalid_plugin_package',
    });
  })()`);

  await page.waitFor(
    `(() => {
      const section = document.querySelector('[data-kernel-plugins-section]');
      if (!section) return false;
      const alert = section.querySelector('[role="alert"]');
      return Boolean(alert && alert.innerText.includes('入口文件校验失败: 缺少 apply 导出'))
        && section.innerText.includes('服务器刷新后的描述 4a');
    })()`,
    10_000,
  );
  await settle(page);

  const snap = await snapshot(page);
  const alert = snap.alerts.join('\n');
  assert.match(alert, /入口文件校验失败: 缺少 apply 导出/, '应展示后端 errors[] 文案');
  assert.equal(alert.includes('[object Object]'), false, '不得显示 [object Object]');
  assert.equal(snap.sectionText.includes('旧版本已备份'), false, '没有 backupId 不得显示回滚提示');
  assert.equal(snap.sectionText.includes('已更新到'), false, '失败不得显示成功提示');
  assert.ok(snap.cards['gh-upd'].text.includes('服务器刷新后的描述 4a'), '失败后列表应刷新为服务器真实状态');
  assert.ok(snap.cards['gh-upd'].text.includes('gh-upd@1.0.0'), '未换 live 目录时版本保持 1.0.0');

  const counts = await page.evaluate<any>(`({ list: window.__stub.listCalls, updates: window.__stub.updatesCalls })`);
  assert.equal(counts.list, 2, '失败后仍应刷新插件列表（1 → 2）');
  assert.equal(counts.updates, 1, '失败刷新不重查更新');

  await shot(page, '04a-failure-no-backup');
});

test('4b. 400 失败（带 backupId）：错误文案 + 回滚提示「旧版本已备份…」+ 列表刷新出新版本', { skip: SKIP_REASON || false }, async () => {
  const page = await openExtensions(baseFixture());
  await clickUpdate(page);

  await page.evaluate(`(() => {
    const s = window.__stub;
    s.plugins = s.plugins.map((p) => p.id === 'gh-upd' ? Object.assign({}, p, { version: '2.0.0' }) : p);
    s.resolveUpdate(400, {
      ok: false,
      id: 'gh-upd',
      updated: false,
      backupId: 'bk-3',
      error: '客户端包加载失败: syntax error',
      errors: ['客户端包加载失败: syntax error'],
      code: 'client_bundle_failed',
    });
  })()`);

  await page.waitFor(
    `(() => {
      const section = document.querySelector('[data-kernel-plugins-section]');
      if (!section) return false;
      const alert = section.querySelector('[role="alert"]');
      const card = section.querySelector('[data-kernel-plugin-card="gh-upd"]');
      return Boolean(alert && alert.innerText.includes('客户端包加载失败: syntax error')
        && alert.innerText.includes('旧版本已备份，可用「回滚」恢复旧版本'))
        && Boolean(card && card.innerText.includes('gh-upd@2.0.0'));
    })()`,
    10_000,
  );
  await settle(page);

  const snap = await snapshot(page);
  const alert = snap.alerts.join('\n');
  assert.match(alert, /客户端包加载失败: syntax error/, '应展示后端 errors[] 文案');
  assert.match(alert, /旧版本已备份，可用「回滚」恢复旧版本/, '带 backupId 必须显示回滚提示');
  assert.equal(alert.includes('[object Object]'), false, '不得显示 [object Object]');
  assert.equal(snap.sectionText.includes('已更新到'), false, '失败不得显示成功提示');
  assert.ok(snap.cards['gh-upd'].text.includes('gh-upd@2.0.0'), '列表应刷新出服务器已换上的新版本');
  assert.equal(snap.cards['gh-upd'].updateButtons, 0, '版本已变成 2.0.0 后不得继续显示同版本更新按钮');
  assert.equal(snap.cards['gh-upd'].badges, 0, '版本已变成 2.0.0 后不得继续显示同版本「有新版本」徽标');

  const counts = await page.evaluate<any>(`({ list: window.__stub.listCalls, updates: window.__stub.updatesCalls })`);
  assert.equal(counts.list, 2, '失败后应刷新插件列表（1 → 2）');
  assert.equal(counts.updates, 1, '失败刷新不重查更新');

  await shot(page, '04b-failure-backup');
});

// ── 5. 三语 + 缺键 ──────────────────────────────────────────────────────────────────────

const LOCALE_EXPECT: Record<string, { badge: string; button: string; pending: string; success: string; failFallback: string; rollbackHint: string }> = {
  'zh-Hans': {
    badge: '有新版本 2.0.0',
    button: '更新',
    pending: '更新中…',
    success: '内核插件「gh-upd」已更新到 2.0.0',
    failFallback: '更新内核插件失败',
    rollbackHint: '旧版本已备份，可用「回滚」恢复旧版本',
  },
  'zh-Hant': {
    badge: '有新版本 2.0.0',
    button: '更新',
    pending: '更新中…',
    success: '核心外掛「gh-upd」已更新至 2.0.0',
    failFallback: '更新核心外掛失敗',
    rollbackHint: '舊版本已備份，可用「回復」恢復舊版本',
  },
  en: {
    badge: 'New version 2.0.0',
    button: 'Update',
    pending: 'Updating…',
    success: 'Kernel plugin "gh-upd" updated to 2.0.0',
    failFallback: 'Failed to update kernel plugin',
    rollbackHint: 'The previous version was backed up; use Rollback to restore it',
  },
};

const NEW_KEYS = [
  'kplug.updateFromGithub',
  'kplug.updatingFromGithub',
  'kplug.updateAvailable',
  'kplug.updateFromGithubDone',
  'kplug.updateFromGithubFail',
  'kplug.updateFailedRollbackHint',
] as const;

test('5a. 三语 locale 目录里 6 个新 key 齐全、非空、不是 raw key', async () => {
  const web = await import('./helpers/web.js');
  const i18n = await web.importWeb<{ LOCALE_MESSAGES: Record<string, Record<string, string>> }>('lib/i18n');
  for (const locale of ['zh-Hans', 'zh-Hant', 'en'] as const) {
    for (const key of NEW_KEYS) {
      const value = i18n.LOCALE_MESSAGES[locale]?.[key];
      assert.ok(typeof value === 'string' && value.trim().length > 0, `${locale} 缺 key ${key}`);
      assert.notEqual(value, key, `${locale} 的 ${key} 还是 raw key`);
    }
    assert.ok(
      i18n.LOCALE_MESSAGES[locale]![NEW_KEYS[0]]!.includes('更新') || i18n.LOCALE_MESSAGES[locale]![NEW_KEYS[0]]! === 'Update',
      `${locale} 的 ${NEW_KEYS[0]} 文案异常`,
    );
  }
  assert.equal(i18n.LOCALE_MESSAGES['zh-Hans']![NEW_KEYS[5]], LOCALE_EXPECT['zh-Hans']!.rollbackHint);
  assert.equal(i18n.LOCALE_MESSAGES['zh-Hant']![NEW_KEYS[5]], LOCALE_EXPECT['zh-Hant']!.rollbackHint);
  assert.equal(i18n.LOCALE_MESSAGES['en']![NEW_KEYS[5]], LOCALE_EXPECT['en']!.rollbackHint);
});

for (const locale of ['zh-Hans', 'zh-Hant', 'en'] as const) {
  const expected = LOCALE_EXPECT[locale]!;
  test(`5b. 三语（${locale}）下 6 条新文案都在真浏览器里显示、无 raw key`, { skip: SKIP_REASON || false }, async () => {
    const fixture = baseFixture();
    fixture.locale = locale;
    const page = await openExtensions(fixture);

    const lang = await page.evaluate<string>('document.documentElement.lang');
    assert.equal(lang, locale, `页面语言应生效为 ${locale}`);

    let snap = await snapshot(page);
    assert.equal(snap.cards['gh-upd']?.badgeText, expected.badge, `${locale} 徽标文案`);
    assert.equal(snap.cards['gh-upd']?.updateButtonText, expected.button, `${locale} 更新按钮文案`);
    assert.equal(/kplug\./.test(snap.sectionText), false, `${locale} 不应出现 raw key`);

    // pending
    await clickUpdate(page);
    await page.waitFor(`document.querySelector('[data-kernel-plugin-update="gh-upd"]')?.textContent.trim() !== ${JSON.stringify(expected.button)}`, 5_000);
    snap = await snapshot(page);
    assert.equal(snap.cards['gh-upd']?.updateButtonText, expected.pending, `${locale} pending 文案`);

    // 失败（400 + backupId）：后端错误文案 + 回滚提示
    await page.evaluate(`window.__stub.resolveUpdate(400, { ok: false, id: 'gh-upd', updated: false, backupId: 'bk-9', errors: ['入口文件校验失败 / invalid entry'], code: 'invalid_plugin_package' })`);
    await page.waitFor(
      `(() => {
        const section = document.querySelector('[data-kernel-plugins-section]');
        const alert = section && section.querySelector('[role="alert"]');
        return Boolean(alert && alert.innerText.includes('入口文件校验失败 / invalid entry'));
      })()`,
      8_000,
    );
    snap = await snapshot(page);
    assert.ok(snap.alerts.join('\n').includes(expected.rollbackHint), `${locale} 失败回滚提示：${JSON.stringify(snap.alerts)}`);
    assert.equal(/kplug\./.test(snap.sectionText), false, `${locale} 不应出现 raw key`);
    await shot(page, `05b-${locale}-failure`);

    // 更新失败兜底文案（fetch reject 非 Error 值 → describePackageError fallback）
    await clickUpdate(page);
    await page.evaluate(`window.__stub.rejectUpdate('offline')`);
    await page.waitFor(
      `(() => {
        const section = document.querySelector('[data-kernel-plugins-section]');
        const alert = section && section.querySelector('[role="alert"]');
        return Boolean(alert && alert.innerText.includes(${JSON.stringify(expected.failFallback)}));
      })()`,
      8_000,
    );
    snap = await snapshot(page);
    assert.ok(snap.alerts.join('\n').includes(expected.failFallback), `${locale} 失败兜底文案`);

    // 成功
    await clickUpdate(page);
    await resolveSuccess(page);
    await page.waitFor(
      `(() => {
        const section = document.querySelector('[data-kernel-plugins-section]');
        if (!section) return false;
        const card = section.querySelector('[data-kernel-plugin-card="gh-upd"]');
        return Boolean(card && card.innerText.includes('gh-upd@2.0.0')) && !section.querySelector('[data-kernel-plugin-update="gh-upd"]');
      })()`,
      8_000,
    );
    await settle(page);
    snap = await snapshot(page);
    assert.ok(snap.statuses.includes(expected.success), `${locale} 成功提示：${JSON.stringify(snap.statuses)}`);
    assert.equal(snap.cards['gh-upd']?.updateButtons, 0, `${locale} 成功后按钮消失`);
    assert.equal(snap.cards['gh-upd']?.badges, 0, `${locale} 成功后徽标消失`);
    assert.equal(/kplug\./.test(snap.sectionText), false, `${locale} 不应出现 raw key`);
    await shot(page, `05b-${locale}-success`);
  });
}

// ── 6. 自动检查更新 500：静默、不阻塞列表 ──────────────────────────────────────────────

test('6. /updates 500：静默不弹错、不阻塞插件列表渲染、无更新入口', { skip: SKIP_REASON || false }, async () => {
  const fixture = baseFixture();
  fixture.updatesStatus = 500;
  const page = await openExtensions(fixture);
  const snap = await snapshot(page);

  assert.equal(snap.cardCount, 6, '插件列表必须照常渲染（不被更新检查失败阻塞）');
  assert.ok(snap.cards['gh-upd'].text.includes('gh-upd@1.0.0'), '卡片信息完整');
  assert.deepEqual(snap.alerts, [], '更新检查失败不得弹错误横幅');
  assert.equal(snap.sectionText.includes('检查更新失败'), false, '不得显示更新检查失败文案');
  assert.equal(snap.sectionText.includes('update_check_failed'), false, '不得暴露错误 code');
  assert.equal(snap.sectionText.includes('kplug.'), false, '不应出现 raw key');
  assert.equal(snap.updateButtonCount, 0, '检查失败时没有更新按钮');
  assert.equal(snap.updateBadgeCount, 0, '检查失败时没有更新徽标');

  const counts = await page.evaluate<any>(`({ list: window.__stub.listCalls, updates: window.__stub.updatesCalls })`);
  assert.equal(counts.list, 1);
  assert.equal(counts.updates, 1);

  await shot(page, '06-updates-500-silent');
});

// ── 7. 更新后无重复请求风暴、状态一致 ────────────────────────────────────────────────────

test('7. 更新完成后：无轮询/重复请求风暴、列表与徽标状态一致', { skip: SKIP_REASON || false }, async () => {
  const page = await openExtensions(baseFixture());
  const baseline = await page.evaluate<any>(`({ clients: window.__stub.clientsCalls })`);
  await clickUpdate(page);
  await resolveSuccess(page);
  await page.waitFor(
    `(() => {
      const section = document.querySelector('[data-kernel-plugins-section]');
      if (!section) return false;
      if (section.querySelector('[data-kernel-plugin-update="gh-upd"]')) return false;
      return window.__stub.updatesCalls >= 2;
    })()`,
    10_000,
  );
  await sleep(1000);

  const snapshotCounts = () =>
    page.evaluate<any>(`({
      list: window.__stub.listCalls,
      updates: window.__stub.updatesCalls,
      postCalls: window.__stub.postCalls.length,
      clients: window.__stub.clientsCalls,
      kernelRequests: window.__stub.requests.filter((r) => r.path.startsWith('/api/kernel-plugins')).map((r) => r.method + ' ' + r.path + r.search),
    })`);

  const first = await snapshotCounts();
  assert.equal(first.list, 2, '更新后插件列表请求总数应为 2（首屏 1 + 更新后刷新 1）');
  assert.equal(first.updates, 2, '更新后更新检查请求总数应为 2（首屏 1 + force 1）');
  assert.equal(first.postCalls, 1, '更新 POST 只有 1 个');
  // 首屏 app 级 useKernelPluginClients 挂载会同步一次客户端插件；更新成功后再同步一次（+1）。
  assert.equal(first.clients, baseline.clients + 1, `更新后客户端插件列表同步应只多 1 次（基线 ${baseline.clients}）`);
  const forced = first.kernelRequests.filter((r: string) => r === 'GET /api/kernel-plugins/updates?force=1');
  assert.equal(forced.length, 1, `更新后必须有且只有一次 force 重查：${JSON.stringify(first.kernelRequests)}`);
  const plainUpdates = first.kernelRequests.filter((r: string) => r === 'GET /api/kernel-plugins/updates');
  assert.equal(plainUpdates.length, 1, '只允许首屏那一次不带 force 的检查');

  // 再等 1.2s：有轮询/SSE 触发的重取就会在这里暴露
  await sleep(1200);
  const second = await snapshotCounts();
  assert.deepEqual(second, first, '更新完成后请求计数不应继续增长（无轮询 / 无重复请求风暴）');

  const snap = await snapshot(page);
  assert.ok(snap.cards['gh-upd'].text.includes('gh-upd@2.0.0'), '卡片版本与服务器一致（2.0.0）');
  assert.equal(snap.cards['gh-upd'].updateButtons, 0);
  assert.equal(snap.cards['gh-upd'].badges, 0);
  assert.ok(snap.statuses.includes('内核插件「gh-upd」已更新到 2.0.0'));
  assert.deepEqual(snap.alerts, []);
  assert.equal(snap.cardCount, 6, '其他卡片仍在且未被更新波及');
});
