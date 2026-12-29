/**
 * Bot 编辑器「备用模型」下拉选择的真浏览器验收：真 Vite 构建产物 + 真 Chromium + 桩接口。
 *
 * 覆盖：
 * 1. 打开 Bot 编辑器 → 「模型与运行」页签 → `<select id="edit-bot-fallback-model">` 可见可选、无旧 input；
 * 2. 目录模型按 `<optgroup>` 供应商分组，首项为「不启用」（value=""）；
 * 3. 选择目录模型并保存 → PATCH 带 `fallbackModel`，随后 GET 回读；
 * 4. 再打开改为「不启用」并保存 → PATCH 带 `fallbackModel: null`，回读确认清除；
 * 5. 当前值不在目录中 → 保留为未知项并给出状态提示，不自动清空；
 * 6. 目录为空且已有旧值 → 仍可见、不清空，并给出温和说明；
 * 7. 桌面（1280×800）与窄屏（390×844）含超长模型名时不被弹窗裁切、不横向溢出。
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
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-fallback-select-ui-'));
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

const CATALOG_MODELS = [
  { provider: 'openai', id: 'gpt-4o-mini', name: 'GPT-4o mini', thinkingLevels: ['off', 'low', 'medium'] },
  { provider: 'anthropic', id: 'claude-3-5-sonnet', name: 'Claude 3.5 Sonnet', thinkingLevels: ['off', 'low', 'medium', 'high'] },
  {
    provider: 'magpie-local',
    id: 'cpa/grok-4.7-super-long-model-identifier-for-mobile-overflow-check',
    name: 'Grok 4.7 Very Long Enterprise Snapshot Model Label For Narrow Screen Check',
    thinkingLevels: ['off', 'low', 'medium'],
  },
  { provider: 'magpie-local', id: 'grok/grok-4.7', name: 'Grok 4.7', thinkingLevels: ['off', 'low', 'medium'] },
  { provider: 'team-gateway', id: 'mini-1', name: 'Mini 1', thinkingLevels: ['off', 'low', 'medium'] },
];

interface StubConfig {
  models: typeof CATALOG_MODELS;
  initialFallback?: string;
}

function stubSource(config: StubConfig): string {
  return `(() => {
  try { localStorage.setItem('pi-bot:locale', 'zh-Hans'); } catch {}
  const bot = {
    id: 'bot-a',
    name: 'Alpha Bot',
    title: '',
    avatar: { icon: 'bot', color: '#10b981', shape: 'squircle' },
    group: null,
    workspace: null,
    ${config.initialFallback ? `fallbackModel: ${JSON.stringify(config.initialFallback)},` : ''}
    createdAt: 1,
    updatedAt: 1,
  };
  let storedFallback = ${config.initialFallback ? JSON.stringify(config.initialFallback) : 'undefined'};
  const models = ${JSON.stringify(config.models)};
  const state = { patches: [], readbacks: 0, storedFallback };
  window.__stub = state;

  const json = (body, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  const currentBot = () => {
    const out = { ...bot };
    if (storedFallback) out.fallbackModel = storedFallback;
    else delete out.fallbackModel;
    return out;
  };

  window.fetch = async (input, init = {}) => {
    const raw = typeof input === 'string' ? input : (input && input.url) || '';
    let pathname = raw;
    try { pathname = new URL(raw, location.href).pathname; } catch {}
    const method = (init.method || 'GET').toUpperCase();

    if (pathname === '/api/bootstrap') {
      return json({
        version: '0.51.1',
        auth: { enabled: false },
        bots: [currentBot()],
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
    if (pathname === '/api/bots') return json([currentBot()]);
    if (pathname === '/api/bots/bot-a' && method === 'GET') {
      state.readbacks += 1;
      return json({ ...currentBot(), soul: 'Helper', cwd: '/tmp/bot-a/home', memory: { text: '', used: 0, limit: 4000 } });
    }
    if (pathname === '/api/bots/bot-a' && method === 'PATCH') {
      const body = JSON.parse(String(init.body || '{}'));
      state.patches.push(body);
      if ('fallbackModel' in body) {
        storedFallback = typeof body.fallbackModel === 'string' && body.fallbackModel.trim()
          ? body.fallbackModel.trim()
          : undefined;
      }
      if (typeof body.name === 'string' && body.name.trim()) bot.name = body.name.trim();
      state.storedFallback = storedFallback;
      return json(currentBot());
    }
    if (pathname === '/api/bots/bot-a/settings') {
      if (method === 'PUT') return json({ ok: true });
      return json({
        schema: [
          { key: 'runtime.concurrency', default: 6 },
          { key: 'ui.showThinking', default: true },
          { key: 'ui.showTools', default: false },
        ],
        defaults: { 'runtime.concurrency': 6, 'ui.showThinking': true, 'ui.showTools': false },
        overrides: {},
      });
    }
    if (pathname === '/api/bots/bot-a/thread') return json({ conversationId: 'conv-bot-a' });
    if (pathname === '/api/tasks' || pathname === '/api/approvals' || pathname === '/api/threads' || pathname === '/api/mcp/elicitations' || pathname === '/api/kernel-plugins/clients') return json([]);
    if (pathname === '/api/models') return json(models);
    if (pathname === '/api/system/version') return json({ version: '0.51.1' });
    if (pathname === '/api/system/update-status') return json({ currentVersion: '0.51.1', updateAvailable: false, checkedAt: 1 });
    if (pathname === '/api/settings') return json({ schema: [], values: { 'model.default': '' }, defaults: { 'model.default': '' }, sources: {}, compaction: {}, modelCompaction: {} });
    if (pathname === '/api/security') return json({ policy: { preset: 'standard' }, effective: { preset: 'standard', rules: {} }, presets: [] });
    if (pathname === '/api/plugins') return json({});
    if (pathname.startsWith('/api/skills/')) return json({ botId: 'bot-a', private: [], shared: [], counts: { private: 0, shared: 0, indexVisible: 0 }, roots: { private: '/tmp/bot-a/skills', shared: '/tmp/shared-skills', agents: '/tmp/agents-skills', builtin: '/tmp/builtin-skills' } });
    if (pathname === '/api/editor/target') return json({ env: { id: 'local', name: 'Local', isLocal: true }, path: '/tmp/bot-a/home', vscodeUri: 'vscode://file/tmp/bot-a/home' });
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
const pages: CdpPage[] = [];

async function realClick(page: CdpPage, expr: string): Promise<void> {
  const pt = await page.evaluate<{ x: number; y: number } | null>(`(() => {
    const el = ${expr};
    if (!el) return null;
    el.scrollIntoView({ block: 'center', inline: 'center' });
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  assert.ok(pt, `找不到可点击元素：${expr}`);
  await browser.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: pt.x, y: pt.y, button: 'left', clickCount: 1 }, page.sessionId);
  await browser.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pt.x, y: pt.y, button: 'left', clickCount: 1 }, page.sessionId);
}

async function openFallbackTab(config: StubConfig, viewport = { width: 1280, height: 800, mobile: false }): Promise<CdpPage> {
  const page = await browser.newPage();
  pages.push(page);
  await page.setViewport(viewport.width, viewport.height, viewport.mobile);
  await page.addInitScript(stubSource(config));
  await page.navigate(`${pageBase}/index.html#/b/bot-a`);
  await page.waitFor(`Boolean(document.querySelector('button[aria-label="更多操作"]'))`, 20_000);
  await realClick(page, `document.querySelector('button[aria-label="更多操作"]')`);
  await page.waitFor(`Boolean(Array.from(document.querySelectorAll('[role="menuitem"]')).find((el) => el.textContent?.trim() === '编辑'))`, 10_000);
  await realClick(page, `Array.from(document.querySelectorAll('[role="menuitem"]')).find((el) => el.textContent?.trim() === '编辑')`);
  await page.waitFor(`Boolean(document.querySelector('#edit-bot-tab-runtime'))`, 10_000);
  await realClick(page, `document.querySelector('#edit-bot-tab-runtime')`);
  await page.waitFor(`Boolean(document.querySelector('#edit-bot-fallback-model'))`, 10_000);
  return page;
}

async function selectFallbackOption(page: CdpPage, value: string): Promise<void> {
  const actual = await page.evaluate<string>(`(() => {
    const sel = document.querySelector('#edit-bot-fallback-model');
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
    setter.call(sel, ${JSON.stringify(value)});
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    return sel.value;
  })()`);
  assert.equal(actual, value);
}

async function checkGeometry(page: CdpPage, label: string): Promise<void> {
  const geo = await page.evaluate<{
    docOverflow: boolean;
    docScrollW: number;
    innerW: number;
    dialogOverflow: boolean;
    bodyScrollW: number;
    bodyClientW: number;
    clippedHoriz: boolean;
    selectRect: { left: number; right: number; width: number; height: number };
    dialogRect: { left: number; right: number };
  }>(`(() => {
    const sel = document.querySelector('#edit-bot-fallback-model');
    const dialog = document.querySelector('[role="dialog"]');
    const form = document.querySelector('#edit-bot-form');
    const body = form && form.parentElement;
    const sr = sel.getBoundingClientRect();
    const dr = dialog.getBoundingClientRect();
    const docScrollW = Math.round(document.documentElement.scrollWidth * 10) / 10;
    const innerW = window.innerWidth;
    const bodyScrollW = body ? Math.round(body.scrollWidth * 10) / 10 : 0;
    const bodyClientW = body ? Math.round(body.clientWidth * 10) / 10 : 0;
    return {
      docOverflow: docScrollW > innerW + 1,
      docScrollW,
      innerW,
      dialogOverflow: body ? bodyScrollW > bodyClientW + 1 : false,
      bodyScrollW,
      bodyClientW,
      clippedHoriz: sr.left < dr.left - 1 || sr.right > dr.right + 1,
      selectRect: {
        left: Math.round(sr.left * 10) / 10,
        right: Math.round(sr.right * 10) / 10,
        width: Math.round(sr.width * 10) / 10,
        height: Math.round(sr.height * 10) / 10,
      },
      dialogRect: {
        left: Math.round(dr.left * 10) / 10,
        right: Math.round(dr.right * 10) / 10,
      },
    };
  })()`);
  console.log(`[fallback-select-browser] ${label}`, JSON.stringify(geo));
  assert.equal(geo.docOverflow, false, `${label}: 页面横向溢出 (${geo.docScrollW} > ${geo.innerW})`);
  assert.equal(geo.dialogOverflow, false, `${label}: 弹窗内容横向溢出 (${geo.bodyScrollW} > ${geo.bodyClientW})`);
  assert.equal(geo.clippedHoriz, false, `${label}: select 被弹窗裁切 ${JSON.stringify(geo)}`);
  assert.ok(geo.selectRect.width >= 120 && geo.selectRect.height >= 32, `${label}: select 尺寸异常 ${JSON.stringify(geo.selectRect)}`);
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
    await probe.waitFor("document.body && document.body.textContent.trim() === 'probe-ok'", 5_000);
  } catch (error) {
    const detail = String((error as Error).message ?? error).split('\n')[0];
    console.error(`[fallback-select-browser] 本机浏览器连不到 127.0.0.1 的临时服务（${detail}），退回 file:// 加载产物`);
    pageBase = `file://${DIST}`;
  }
});

test.after(async () => {
  if (browser) await browser.close();
  if (server) await server.close();
  fs.rmSync(ROOT, { recursive: true, force: true });
});

test('真浏览器：分组下拉选择目录模型保存、再切回不启用清除，桌面与 390×844 无裁切无溢出', { skip: SKIP_REASON || false }, async () => {
  const page = await openFallbackTab({ models: CATALOG_MODELS });

  const info = await page.evaluate<{
    tag: string;
    hasInput: boolean;
    firstValue: string;
    firstText: string;
    groups: string[];
    value: string;
  }>(`(() => {
    const sel = document.querySelector('#edit-bot-fallback-model');
    const firstOpt = sel.querySelector('option');
    return {
      tag: sel.tagName,
      hasInput: Boolean(document.querySelector('input#edit-bot-fallback-model')),
      firstValue: firstOpt.value,
      firstText: firstOpt.textContent.trim(),
      groups: Array.from(sel.querySelectorAll('optgroup')).map((g) => g.label),
      value: sel.value,
    };
  })()`);
  assert.equal(info.tag, 'SELECT');
  assert.equal(info.hasInput, false);
  assert.equal(info.firstValue, '');
  assert.equal(info.firstText, '不启用');
  assert.deepEqual(info.groups, ['Anthropic', 'OpenAI API', 'Magpie Local', 'Team Gateway']);
  assert.equal(info.value, '');

  // 选中超长模型名并在桌面和 390×844 检查无裁切/无横向溢出
  const longModel = 'magpie-local/cpa/grok-4.7-super-long-model-identifier-for-mobile-overflow-check';
  await selectFallbackOption(page, longModel);
  await checkGeometry(page, 'desktop-1280x800');
  await page.setViewport(390, 844, true);
  await checkGeometry(page, 'mobile-390x844');
  await page.setViewport(1280, 800, false);

  // 选目录模型并保存
  await selectFallbackOption(page, 'openai/gpt-4o-mini');
  const readbacksBefore = await page.evaluate<number>('window.__stub.readbacks');
  await realClick(page, `document.querySelector('button[type="submit"][form="edit-bot-form"]')`);
  await page.waitFor(`!document.querySelector('#edit-bot-fallback-model')`, 10_000);

  const savedState = await page.evaluate<{ patches: any[]; readbacks: number; storedFallback: string | undefined }>('window.__stub');
  assert.equal(savedState.patches.length, 1);
  assert.equal(savedState.patches[0].fallbackModel, 'openai/gpt-4o-mini');
  assert.ok(savedState.readbacks > readbacksBefore, '保存后应回读确认');
  assert.equal(savedState.storedFallback, 'openai/gpt-4o-mini');

  // 重新打开 → 回显已存模型 → 切回「不启用」并保存 → PATCH 带 null
  await realClick(page, `document.querySelector('button[aria-label="更多操作"]')`);
  await page.waitFor(`Boolean(Array.from(document.querySelectorAll('[role="menuitem"]')).find((el) => el.textContent?.trim() === '编辑'))`, 10_000);
  await realClick(page, `Array.from(document.querySelectorAll('[role="menuitem"]')).find((el) => el.textContent?.trim() === '编辑')`);
  await page.waitFor(`Boolean(document.querySelector('#edit-bot-tab-runtime'))`, 10_000);
  await realClick(page, `document.querySelector('#edit-bot-tab-runtime')`);
  await page.waitFor(`Boolean(document.querySelector('#edit-bot-fallback-model'))`, 10_000);
  assert.equal(await page.evaluate<string>(`document.querySelector('#edit-bot-fallback-model').value`), 'openai/gpt-4o-mini');

  await selectFallbackOption(page, '');
  await realClick(page, `document.querySelector('button[type="submit"][form="edit-bot-form"]')`);
  await page.waitFor(`!document.querySelector('#edit-bot-fallback-model')`, 10_000);

  const clearedState = await page.evaluate<{ patches: any[]; storedFallback: string | undefined }>('window.__stub');
  assert.equal(clearedState.patches.length, 2);
  assert.equal('fallbackModel' in clearedState.patches[1], true);
  assert.equal(clearedState.patches[1].fallbackModel, null);
  assert.equal(clearedState.storedFallback, undefined);
});

test('真浏览器：不在目录中的旧值与空目录场景均保留原值并展示状态说明', { skip: SKIP_REASON || false }, async () => {
  const unknownPage = await openFallbackTab({ models: CATALOG_MODELS, initialFallback: 'legacy/retired-model' });
  const unknownState = await unknownPage.evaluate<{ value: string; selectedText: string; statusText: string }>(`(() => {
    const sel = document.querySelector('#edit-bot-fallback-model');
    const opt = sel.selectedOptions[0];
    const status = sel.closest('div').parentElement.querySelector('[role="status"]');
    return {
      value: sel.value,
      selectedText: opt ? opt.textContent.trim() : '',
      statusText: status ? status.textContent.trim() : '',
    };
  })()`);
  assert.equal(unknownState.value, 'legacy/retired-model');
  assert.ok(unknownState.selectedText.includes('不在模型目录中'));
  assert.ok(unknownState.statusText.includes('已保留原值'));

  const emptyPage = await openFallbackTab({ models: [], initialFallback: 'legacy/offline-model' });
  const emptyState = await emptyPage.evaluate<{ value: string; optgroupCount: number; statusText: string }>(`(() => {
    const sel = document.querySelector('#edit-bot-fallback-model');
    const status = sel.closest('div').parentElement.querySelector('[role="status"]');
    return {
      value: sel.value,
      optgroupCount: sel.querySelectorAll('optgroup').length,
      statusText: status ? status.textContent.trim() : '',
    };
  })()`);
  assert.equal(emptyState.value, 'legacy/offline-model');
  assert.equal(emptyState.optgroupCount, 0);
  assert.ok(emptyState.statusText.includes('不会自动清空'));
});
