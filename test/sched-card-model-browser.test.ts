/**
 * 工作台右侧「定时任务」卡片生效模型与思考等级行的真浏览器几何验收：真 Vite 构建产物 + 真 Chromium + 桩接口。
 *
 * 覆盖：
 * 1. 桌面侧栏（1280×800）与手机抽屉（390×844）下，每张卡片都渲染 `[data-schedule-model-row]`，内容非空；
 * 2. 卡片新行、来源徽标、卡片容器、侧栏容器与页面均无横向溢出或裁切；
 * 3. 超长模型名在窄侧栏/手机下正确截断（ellipsis），右侧来源标签仍完整可见且在卡内；
 * 4. 卡片快捷按钮区（运行/暂停/记录/编辑/删除）仍可见、不被遮挡（elementFromPoint 命中）且可点击；
 * 5. 点击卡片打开 ScheduleDetailModal，弹窗内展示的生效模型与思考等级与卡片口径一致。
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
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-sched-card-model-ui-'));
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
  { provider: 'openai', id: 'gpt-4o-mini', name: 'GPT-4o mini', reasoning: true, thinkingLevels: ['off', 'low', 'medium'] },
  {
    provider: 'magpie-local',
    id: 'cpa/ultra-long-enterprise-snapshot-model-id-for-inspector-truncation-check',
    name: 'Ultra Long Enterprise Snapshot Model Label For Narrow Sidebar Truncation Check',
    reasoning: true,
    thinkingLevels: ['off', 'low', 'medium', 'high'],
  },
];

const SCHEDULES = [
  {
    id: 'sched-follow',
    botId: 'bot-a',
    title: '晨间巡检',
    prompt: '检查服务状态',
    kind: 'cron',
    cronExpr: '0 9 * * *',
    everyMs: null,
    atMs: null,
    timezone: 'Asia/Shanghai',
    scheduleSummary: '每天 09:00',
    enabled: true,
    deleteAfterRun: false,
    runningRunId: null,
    runtimeTaskId: null,
    routineTaskId: null,
    nextRunAt: Date.now() + 3_600_000,
    lastRunAt: Date.now() - 3_600_000,
    lastStatus: 'completed',
    lastResult: '一切正常',
    lastError: '',
    runCount: 5,
    consecutiveFailures: 0,
    createdBy: 'user',
    createdAt: 1,
    updatedAt: 2,
    deliver: 'if_needed',
    context: 'fresh',
  },
  {
    id: 'sched-long',
    botId: 'bot-a',
    title: '超长模型巡检',
    prompt: '验证长模型名截断',
    kind: 'cron',
    cronExpr: '0 10 * * *',
    everyMs: null,
    atMs: null,
    timezone: 'Asia/Shanghai',
    scheduleSummary: '每天 10:00',
    enabled: true,
    deleteAfterRun: false,
    runningRunId: null,
    runtimeTaskId: null,
    routineTaskId: null,
    nextRunAt: Date.now() + 7_200_000,
    lastRunAt: null,
    lastStatus: null,
    lastResult: '',
    lastError: '',
    runCount: 0,
    consecutiveFailures: 0,
    createdBy: 'bot',
    createdAt: 1,
    updatedAt: 3,
    deliver: 'if_needed',
    context: 'fresh',
    model: {
      provider: 'magpie-local',
      modelId: 'cpa/ultra-long-enterprise-snapshot-model-id-for-inspector-truncation-check',
    },
    thinkingLevel: 'high',
  },
];

function stubSource(): string {
  return `(() => {
  try {
    localStorage.setItem('pi-bot:locale', 'zh-Hans');
    localStorage.setItem('pi-inspector-section-v2-scheduled-tasks', 'true');
  } catch {}
  const bot = {
    id: 'bot-a',
    name: 'Alpha Bot',
    title: '',
    avatar: { icon: 'bot', color: '#10b981', shape: 'squircle' },
    group: null,
    workspace: null,
    model: { provider: 'openai', modelId: 'gpt-4o-mini' },
    createdAt: 1,
    updatedAt: 1,
  };
  const models = ${JSON.stringify(CATALOG_MODELS)};
  const schedules = ${JSON.stringify(SCHEDULES)};
  const state = { runClicks: [] };
  window.__schedStub = state;

  const json = (body, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  window.fetch = async (input, init = {}) => {
    const raw = typeof input === 'string' ? input : (input && input.url) || '';
    let pathname = raw;
    try { pathname = new URL(raw, location.href).pathname; } catch {}
    const method = (init.method || 'GET').toUpperCase();

    if (pathname === '/api/bootstrap') {
      return json({
        version: '0.51.1',
        auth: { enabled: false },
        bots: [bot],
        groups: [],
        templates: [],
        models,
        settings: { values: { 'model.default': 'openai/gpt-4o-mini' }, compaction: {} },
        statuses: {},
        schedules,
        dmConversationIds: {},
        extensions: [],
        acpAgents: [],
        defaultTimezone: 'Asia/Shanghai',
      });
    }
    if (pathname === '/api/bots') return json([bot]);
    if (pathname === '/api/bots/bot-a/thread') return json({ conversationId: 'conv-bot-a' });
    if (pathname === '/api/schedules') return json(schedules);
    if (pathname.endsWith('/run') && method === 'POST') {
      state.runClicks.push(pathname);
      return json({ ok: true });
    }
    if (pathname === '/api/tasks' || pathname === '/api/approvals' || pathname === '/api/threads' || pathname === '/api/mcp/elicitations' || pathname === '/api/kernel-plugins/clients') return json([]);
    if (pathname === '/api/models') return json(models);
    if (pathname === '/api/system/version') return json({ version: '0.51.1' });
    if (pathname === '/api/system/update-status') return json({ currentVersion: '0.51.1', updateAvailable: false, checkedAt: 1 });
    if (pathname === '/api/settings') return json({ schema: [], values: { 'model.default': 'openai/gpt-4o-mini' }, defaults: { 'model.default': '' }, sources: {}, compaction: {}, modelCompaction: {} });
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

async function openInspector(page: CdpPage): Promise<void> {
  const alreadyOpen = await page.evaluate<boolean>(`Boolean(document.querySelector('aside[data-inspector-panel]'))`);
  if (!alreadyOpen) {
    const headerBtn = await page.evaluate<boolean>(`Boolean(document.querySelector('button[aria-label="展开工作台面板"]'))`);
    if (headerBtn) {
      await realClick(page, `document.querySelector('button[aria-label="展开工作台面板"]')`);
    } else {
      await realClick(page, `document.querySelector('button[aria-label="更多操作"]')`);
      await page.waitFor(`Boolean(document.querySelector('[data-more-item="right-panel"]'))`, 10_000);
      await realClick(page, `document.querySelector('[data-more-item="right-panel"]')`);
    }
    await page.waitFor(`Boolean(document.querySelector('aside[data-inspector-panel]'))`, 10_000);
  }
  await page.waitFor(`document.querySelectorAll('[data-schedule-card]').length === 2`, 10_000);
}

async function checkInspectorCards(page: CdpPage, label: string): Promise<void> {
  const geo = await page.evaluate<{
    docOverflow: boolean;
    panelOverflow: boolean;
    cards: Array<{
      id: string;
      hasRow: boolean;
      rowText: string;
      rowClipped: boolean;
      thinkClipped: boolean;
      tagClipped: boolean;
      cardOverflow: boolean;
      longTruncated: boolean;
      textOverflow: string;
      buttonsOk: boolean;
      badButtons: string[];
    }>;
  }>(`(() => {
    const panel = document.querySelector('aside[data-inspector-panel]');
    const pr = panel.getBoundingClientRect();
    const cards = Array.from(document.querySelectorAll('[data-schedule-card]')).map((card) => {
      const id = card.getAttribute('data-schedule-card') || '';
      const cr = card.getBoundingClientRect();
      const row = card.querySelector('[data-schedule-model-row]');
      const textEl = row ? row.querySelector('[data-schedule-model-text]') : null;
      const thinkEl = row ? row.querySelector('[data-schedule-model-thinking]') : null;
      const tagEl = row ? row.querySelector('[data-schedule-model-tag]') : null;
      const rr = row ? row.getBoundingClientRect() : null;
      const thr = thinkEl ? thinkEl.getBoundingClientRect() : null;
      const tr = tagEl ? tagEl.getBoundingClientRect() : null;
      // 思考等级的直接父容器是 overflow-hidden，真正的裁切边界是它而不是卡片。
      const wr = thinkEl ? thinkEl.parentElement.getBoundingClientRect() : null;
      const badButtons = [];
      for (const btn of Array.from(card.querySelectorAll('button'))) {
        btn.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        const br = btn.getBoundingClientRect();
        if (br.width < 12 || br.height < 12) {
          badButtons.push(btn.getAttribute('aria-label') || 'tiny');
          continue;
        }
        if (br.right > cr.right + 1 || br.left < cr.left - 1) {
          badButtons.push(btn.getAttribute('aria-label') || 'clipped');
          continue;
        }
        const hit = document.elementFromPoint(br.left + br.width / 2, br.top + br.height / 2);
        if (!hit || !btn.contains(hit)) {
          const hitDesc = hit ? (hit.tagName + '.' + (hit.className?.toString?.() || '').slice(0, 60)) : 'null';
          badButtons.push((btn.getAttribute('aria-label') || 'btn') + ':occluded(' + hitDesc + ')');
        }
      }
      return {
        id,
        hasRow: Boolean(row),
        rowText: row ? row.textContent.trim() : '',
        rowClipped: rr ? (rr.left < cr.left - 1 || rr.right > cr.right + 1 || rr.right > pr.right + 1) : true,
        thinkClipped: thr && wr ? (thr.left < wr.left - 1 || thr.right > wr.right + 1) : true,
        tagClipped: tr ? (tr.left < cr.left - 1 || tr.right > cr.right + 1) : true,
        cardOverflow: card.scrollWidth > card.clientWidth + 1,
        longTruncated: textEl ? textEl.scrollWidth > textEl.clientWidth + 1 : false,
        textOverflow: textEl ? getComputedStyle(textEl).textOverflow : '',
        buttonsOk: badButtons.length === 0,
        badButtons,
      };
    });
    return {
      docOverflow: document.documentElement.scrollWidth > window.innerWidth + 1,
      panelOverflow: panel.scrollWidth > panel.clientWidth + 1,
      cards,
    };
  })()`);
  console.log(`[sched-card-model-browser] ${label}`, JSON.stringify(geo));
  assert.equal(geo.docOverflow, false, `${label}: 页面横向溢出`);
  assert.equal(geo.panelOverflow, false, `${label}: 工作台侧栏横向溢出`);
  assert.equal(geo.cards.length, 2, `${label}: 应有 2 张定时任务卡`);
  for (const card of geo.cards) {
    assert.equal(card.hasRow, true, `${label}/${card.id}: 缺少 [data-schedule-model-row]`);
    assert.ok(card.rowText.length > 0, `${label}/${card.id}: 模型行文案不应为空`);
    assert.equal(card.rowClipped, false, `${label}/${card.id}: 模型行溢出或被裁切`);
    assert.equal(card.thinkClipped, false, `${label}/${card.id}: 思考等级被裁切`);
    assert.equal(card.tagClipped, false, `${label}/${card.id}: 来源徽标溢出或被裁切`);
    assert.equal(card.cardOverflow, false, `${label}/${card.id}: 卡片本身横向溢出`);
    assert.equal(card.buttonsOk, true, `${label}/${card.id}: 按钮不可点或被裁切 ${card.badButtons.join(',')}`);
  }
  const follow = geo.cards.find((c) => c.id === 'sched-follow')!;
  const longCard = geo.cards.find((c) => c.id === 'sched-long')!;
  assert.ok(follow.rowText.includes('GPT-4o mini') && follow.rowText.includes('· Low'), `${label}: 跟随卡应算出中间档 Low，实得 ${follow.rowText}`);
  assert.ok(follow.rowText.includes('跟随 Bot'), `${label}: 跟随卡应标注「跟随 Bot」`);
  assert.ok(longCard.rowText.includes('· High'), `${label}: 超长模型卡思考等级仍应完整可见，实得 ${longCard.rowText}`);
  assert.ok(longCard.rowText.includes('任务指定'), `${label}: 指定卡应标注「任务指定」`);
  assert.equal(longCard.textOverflow, 'ellipsis', `${label}: 长模型名应设置 ellipsis 截断`);
  assert.equal(longCard.longTruncated, true, `${label}: 超长模型名在窄卡片内应实际触发截断`);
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
    console.error(`[sched-card-model-browser] 本机浏览器连不到 127.0.0.1（${detail}），退回 file://`);
    pageBase = `file://${DIST}`;
  }
});

test.after(async () => {
  if (browser) await browser.close();
  if (server) await server.close();
  fs.rmSync(ROOT, { recursive: true, force: true });
});

test('真浏览器：定时任务卡片模型行桌面与 390×844 无溢出截断正常、按钮可点、与详情弹窗口径一致', { skip: SKIP_REASON || false }, async () => {
  const page = await browser.newPage();
  pages.push(page);
  await page.setViewport(1280, 800, false);
  await page.addInitScript(stubSource());
  await page.navigate(`${pageBase}/index.html#/b/bot-a`);
  await page.waitFor(`Boolean(document.querySelector('button[aria-label="展开工作台面板"]') || document.querySelector('aside[data-inspector-panel]'))`, 20_000);
  await openInspector(page);
  await checkInspectorCards(page, 'desktop-1280x800');

  // 卡片「立即运行」按钮仍可真实点击
  await realClick(page, `document.querySelector('[data-schedule-card="sched-follow"] button[aria-label="立即运行"]')`);
  await page.waitFor(`window.__schedStub.runClicks.length === 1`, 5_000);

  // 点击跟随卡片打开详情弹窗，确认生效模型口径一致
  await realClick(page, `document.querySelector('[data-schedule-card="sched-follow"] [role="button"]')`);
  await page.waitFor(`Boolean(document.querySelector('[role="dialog"]'))`, 10_000);
  const dialogText = await page.evaluate<string>(`document.querySelector('[role="dialog"]').textContent || ''`);
  assert.ok(dialogText.includes('GPT-4o mini（思考：Low）'), `详情弹窗应展示生效模型与思考等级：${dialogText}`);
  assert.ok(dialogText.includes('跟随 Bot 默认'), '详情弹窗应标注跟随 Bot 默认');
  await realClick(page, `Array.from(document.querySelectorAll('[role="dialog"] button')).find((el) => el.textContent?.trim() === '关闭')`);
  await page.waitFor(`!document.querySelector('[role="dialog"]')`, 10_000);

  // 手机 390×844 抽屉
  await page.setViewport(390, 844, true);
  await openInspector(page);
  await page.waitFor(`(() => {
    const panel = document.querySelector('aside[data-inspector-panel]');
    if (!panel) return false;
    const pr = panel.getBoundingClientRect();
    const settled = Math.abs(pr.right - window.innerWidth) < 2 && Math.abs(pr.left - (window.innerWidth - pr.width)) < 2;
    if (!settled) return false;
    const anims = typeof panel.getAnimations === 'function' ? panel.getAnimations({ subtree: true }) : [];
    return anims.every((a) => a.playState !== 'running');
  })()`, 10_000);
  await checkInspectorCards(page, 'mobile-390x844');
});
