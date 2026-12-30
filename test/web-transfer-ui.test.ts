/**
 * 迁移页签（设置 → 迁移）的**真浏览器**验收：真 web bundle + 真 Chromium + 桩接口。
 *
 * 为什么不能只靠 `test/web-transfer-export.test.ts` / `test/web-transfer-import.test.ts`：那两份用
 * `renderToStaticMarkup` 出字符串，证明不了**操作体验**——点击后多久出 pending、按钮真的禁不禁用、
 * 连点三次会不会发三个请求、375px 有没有横向滚动、下载文件名是不是服务端给的那个。这些只有真浏览器能测。
 *
 * 边界（写清楚，免得被当成全链路）：页面由本地静态服务出（`127.0.0.1` 随机端口），`/api/*` 全部由注入的
 * 桩接管——这里验的是**界面这一半**，桩里的响应形状取自真实例（`test/bot-transfer-e2e.test.ts` 验的是真
 * HTTP 的那一半）。
 *
 * 为什么不再用 `file://` 打开构建产物：Ubuntu 的 `chromium` 是 snap 包，snap 有私有 `/tmp`，浏览器进程看不到
 * 宿主 `/tmp` 下的产物，`Page.navigate` 只拿到 `ERR_FILE_NOT_FOUND`（dev-vps 上 6 条全红）。改走 http 之后，
 * 既不再依赖临时目录对浏览器可见，也更接近生产（相对路径 chunk / module script / hash 路由解析都一样）。
 * 少数机器对浏览器进程的 `socket()` 有限制（`CreatePlatformSocket() EACCES`）：http 打不开时**退回 `file://`
 * 并把原因打到 stderr**——退回的仍是同一批断言，不 skip。
 *
 * 跑法：`PI_BOT_TEST=1 npx tsx --test test/web-transfer-ui.test.ts`
 * 没装 Chromium 的机器整份 skip（判据见 {@link findChromium}），不会把 CI 弄红。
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
/** 构建产物与浏览器 profile 都落在临时目录：**绝不**写 `web/` 或 `public/`。 */
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-transfer-ui-'));
const DIST = path.join(ROOT, 'dist');
/** 截图目录：默认也放临时目录；`PI_BOT_UI_SHOTS=scratch/xxx` 时落到仓库里给回执用。 */
const SHOTS = process.env.PI_BOT_UI_SHOTS
  ? path.resolve(REPO, process.env.PI_BOT_UI_SHOTS)
  : path.join(ROOT, 'shots');

const SKIP_REASON =
  !CHROMIUM
    ? '本机没有 Chromium / Chrome（用 PI_BOT_TEST_CHROME 指定路径）'
    : !fs.existsSync(VITE_BIN)
      ? 'web/node_modules 未安装，无法构建前端产物'
      : '';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// ------------------------------------------------------------------ 静态服务

/**
 * `dist` 的静态服务（`127.0.0.1` 随机端口，端口由内核分配——多人并跑不会撞）。
 *
 * 只用 `node:http`：这活就是「把构建产物按正确 content-type 发出去」，为它引一份静态服务依赖不值当。
 * `/__probe` 是给「http 到底通不通」用的：一条几十字节的响应，不依赖前端启动，能单独把网络这条腿测出来。
 */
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
    // 只发产物目录里的东西：`..` 之类一律 403，别把临时目录以外的东西端出去。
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

let server: StaticServer | undefined;
/** 页面来源：`http://127.0.0.1:<port>`；浏览器连不出 http 时退回 `file://<dist>`（原因打到 stderr）。 */
let pageBase = '';

/** 「设置 → 迁移」的地址：两种来源（http / file）只差前缀，路由与断言完全一致。 */
const transferUrl = (): string => `${pageBase}/index.html#/b/pi-bot/settings/transfer`;

// ------------------------------------------------------------------ 桩接口

interface StubOptions {
  bots?: Array<{ id: string; name: string }>;
}

/** 注入到页面里的桩：`fetch` 全接管（含 `file://` 下解析出来的绝对路径），`EventSource` 给个空壳。 */
function stubSource(options: StubOptions = {}): string {
  const bots = (options.bots ?? [
    { id: 'pi-bot', name: 'Pi Bot' },
    { id: 'bot-gc2k', name: 'AI对话采集' },
    { id: 'bot-ops', name: '运维小助手' },
  ]).map((bot, index) => ({
    id: bot.id,
    name: bot.name,
    title: '',
    avatar: { icon: 'bot', color: ['#ec4899', '#10b981', '#3b82f6'][index % 3], shape: 'squircle' },
    group: null,
    workspace: null,
    createdAt: index + 1,
    updatedAt: index + 1,
  }));
  return `(() => {
  const bots = ${JSON.stringify(bots)};
  const preview = {
    token: 'tok-single-use',
    expiresAt: Date.now() + 600000,
    source: { piBotVersion: '0.40.1', exportedAt: '2026-12-01T08:00:00.000Z' },
    bots: [
      { sourceId: 'pi-bot', targetId: 'pi-bot', renamed: false, name: 'Pi Bot',
        counts: { memoryFiles: 3, skills: 2, conversations: 1, entries: 123 }, warnings: ['权限设置未导入（security / approvalMode / plugins 用目标实例默认）'] },
      { sourceId: 'bot-gc2k', targetId: 'bot-gc2k-2', renamed: true, name: 'AI对话采集',
        counts: { memoryFiles: 1, skills: 0, conversations: 2, entries: 45 },
        warnings: ['权限设置未导入（security / approvalMode / plugins 用目标实例默认）', '附件 2 个未导入（文件不在包里，历史里只留引用）'] }
    ],
    warnings: ['源版本 0.40.1 与目标 0.40.1 一致', '目标实例的 USER.md 已保留（不覆盖、不合并）']
  };
  const result = {
    created: [{ sourceId: 'pi-bot', targetId: 'pi-bot' }],
    failed: [{ sourceId: 'bot-gc2k', error: '会话文件缺失（bots/bot-gc2k/conversations/9.json）' }],
    skipped: [{ sourceId: 'bot-old', reason: '包内出现重复的 Bot id，只导入第一只' }],
    backup: '/data/backups/import-2026-12-01T10-15-00-000Z',
    warnings: ['目标实例的 USER.md 已保留（不覆盖、不合并）', '权限设置未导入（用目标实例默认）']
  };
  const state = {
    requests: [],
    exportBodies: [],
    previewCalls: [],
    commitCalls: [],
    bootstrapCalls: 0,
    botCalls: 0,
    importedBotAdded: false,
    exportDelay: 300,
    previewDelay: 300,
    commitDelay: 400,
    previewMode: 'ok',
    commitMode: 'ok'
  };
  window.__stub = state;
  const json = (body, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  window.fetch = async (input, init = {}) => {
    const raw = typeof input === 'string' ? input : (input && input.url) || '';
    let pathname = raw;
    try { pathname = new URL(raw, location.href).pathname; } catch (error) {}
    const method = (init.method || 'GET').toUpperCase();
    state.requests.push(method + ' ' + pathname);
    if (pathname === '/api/bootstrap') {
      state.bootstrapCalls += 1;
      return json({ version: '0.40.1', auth: { enabled: false }, bots, groups: [], templates: [], models: [],
        statuses: {}, schedules: [], dmConversationIds: {}, extensions: [], defaultTimezone: 'Asia/Shanghai' });
    }
    if (pathname === '/api/bots') {
      state.botCalls += 1;
      return json(bots);
    }
    if (pathname === '/api/tasks' || pathname === '/api/approvals' || pathname === '/api/models' || pathname === '/api/threads') return json([]);
    if (pathname === '/api/system/version') return json({ version: '0.40.1' });
    if (pathname === '/api/settings') {
      const values = { 'model.default': '' };
      return json({ schema: [], values, defaults: values, sources: {}, compaction: {}, modelCompaction: {} });
    }
    if (pathname === '/api/security') return json({ policy: { preset: 'standard' }, effective: { preset: 'standard', rules: {} }, presets: [] });
    if (pathname === '/api/plugins') return json({});
    if (pathname === '/api/uploads/usage') return json({ bots: [], totalFiles: 0, totalBytes: 0, quotaMb: 10240, retentionDays: 30, quotaBytes: 10737418240, trashFiles: 0, trashBytes: 0, trashRetentionDays: 7 });
    if (pathname === '/api/system/backup') return json({ at: null, ok: null, attemptAt: null, includesUploads: null, uploadsOmittedReason: null, note: null, retention: { keep: 3 } });
    if (pathname === '/api/system/backups') return json({ backups: [], otherBytes: 0, otherCount: 0, totalBytes: 0, diskFreeBytes: 1024, busy: false, retention: { dailyKeep: 3, upgradeKeep: 1 } });
    if (pathname === '/api/trash') return json({ entries: [], retentionDays: 7 });
    if (pathname.startsWith('/api/threads/')) return json({ entries: [], nextCursor: null, prevCursor: null });
    if (pathname.startsWith('/api/skills/')) return json({ botId: 'pi-bot', private: [], shared: [] });
    if (pathname === '/api/system/update-status') return json({ currentVersion: '0.40.1', updateAvailable: false, checkedAt: 1 });
    if (pathname === '/api/bots/export') {
      state.exportBodies.push(JSON.parse(init.body));
      await wait(state.exportDelay);
      return new Response(new Uint8Array([80, 75, 3, 4]), {
        status: 200,
        headers: { 'content-type': 'application/zip', 'content-disposition': 'attachment; filename="pi-bot-bots-20261201-101500.zip"' }
      });
    }
    if (pathname === '/api/bots/transfer/preview') {
      const file = init.body && init.body.get ? init.body.get('file') : null;
      state.previewCalls.push({ name: file && file.name, size: file && file.size });
      await wait(state.previewDelay);
      if (state.previewMode === 'version') {
        return json({ error: '包来自 pi-bot 0.38.0，本实例是 0.40.1：版本不一致不导入（不做转换）', code: 'version_mismatch' }, 400);
      }
      if (state.previewMode === 'bad_zip') {
        return json({ error: 'CRC32 校验失败：bundle.json', code: 'bad_zip' }, 400);
      }
      if (state.previewMode === 'too_large') {
        // 规格 §3.2：体积超限是 **413**（不是 400），错误行要能用、且给出「重新选择」。
        return json({ error: '上传体积超过上限（最大 100 MB）', code: 'zip_too_large' }, 413);
      }
      return json(preview);
    }
    if (pathname === '/api/bots/transfer/commit') {
      state.commitCalls.push(JSON.parse(init.body));
      await wait(state.commitDelay);
      if (state.commitMode === 'already') {
        return json({ error: '这一份预览已经提交过，不能重复提交', code: 'already_committed' }, 409);
      }
      // 写盘成功 = 实例上真的多了一只 Bot：下一次 GET /api/bots 要能把它带回来（复核 MI-3 的判据）。
      if (!state.importedBotAdded) {
        state.importedBotAdded = true;
        bots.push({ id: 'bot-imported', name: '刚从别处搬来的 Bot', title: '',
          avatar: { icon: 'bot', color: '#10b981', shape: 'squircle' },
          group: null, workspace: null, createdAt: 2, updatedAt: 2 });
      }
      return json(result);
    }
    return json({});
  };
  window.EventSource = class { constructor() { this.readyState = 0; } addEventListener() {} removeEventListener() {} close() {} };
})();`;
}

// ------------------------------------------------------------------ 页面夹具

let browser: CdpBrowser;
const pages: CdpPage[] = [];

/** 新开一页：注入桩 → 打开「设置 → 迁移」。 */
async function openTransferTab(stub: string): Promise<CdpPage> {
  const page = await browser.newPage();
  pages.push(page);
  await page.addInitScript(stub);
  await page.navigate(transferUrl());
  await page.waitFor("document.querySelector('[data-testid=transfer-export]')", 20_000);
  return page;
}

/** 选一个文件（浏览器里没有真的文件选择器，用 DataTransfer 造一个 File 再派发 change）。 */
const pickZip = (name: string): string => `(() => {
  const input = document.querySelector('[data-testid=transfer-import-input]');
  const transfer = new DataTransfer();
  transfer.items.add(new File([new Uint8Array([80, 75, 3, 4])], ${JSON.stringify(name)}, { type: 'application/zip' }));
  input.files = transfer.files;
  input.dispatchEvent(new Event('change', { bubbles: true }));
})()`;

/**
 * 点一下 → 等**条件成立**，返回毫秒数（规格 §5：点击后 ≤100ms 出 pending）。
 *
 * 条件是表达式而不是「选择器存在」：pending 态的元素/文案在点击前就已经在 DOM 里（只是没换词），
 * 用「选择器存在」当判据会永远返回 ~0ms，负对照也照样绿。
 */
function measureUntil(clickExpression: string, condition: string): string {
  return `(async () => {
    const t0 = performance.now();
    ${clickExpression};
    return await new Promise((resolve) => {
      const tick = () => {
        if (Boolean(${condition})) return resolve(performance.now() - t0);
        if (performance.now() - t0 > 3000) return resolve(-1);
        setTimeout(tick, 5);
      };
      tick();
    });
  })()`;
}

const clickByTestId = (id: string): string => `document.querySelector('[data-testid=${id}]').click()`;

/** 截图前先把目标区块滚进视口：设置弹窗内部自己滚，不滚的话拍到的永远是页签顶部。 */
async function shot(page: CdpPage, name: string, selector = '[data-testid=transfer-export]'): Promise<void> {
  fs.mkdirSync(SHOTS, { recursive: true });
  await page.evaluate(`document.querySelector(${JSON.stringify(selector)})?.scrollIntoView({ block: 'nearest' })`).catch(() => {});
  await sleep(120);
  await page.screenshot(path.join(SHOTS, `${name}.png`));
}

// ------------------------------------------------------------------ 构建 + 启动浏览器

test.before(async () => {
  if (SKIP_REASON) return;
  await new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, [VITE_BIN, 'build', '--base', './', '--outDir', DIST, '--emptyOutDir'], {
      cwd: WEB,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let log = '';
    child.stdout?.on('data', (chunk) => {
      log += chunk.toString();
    });
    child.stderr?.on('data', (chunk) => {
      log += chunk.toString();
    });
    child.on('exit', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`vite build 失败（code=${code}）：\n${log.slice(-3000)}`));
    });
  });
  // 产物必须在临时目录里，`public/` 一个字节都不该动（红线：不把构建产物写进仓库）。
  assert.ok(fs.existsSync(path.join(DIST, 'index.html')), '构建产物里没有 index.html');
  assert.equal(DIST.startsWith(path.join(REPO, 'public')), false);
  server = await serveDist(DIST);
  pageBase = server.origin;
  browser = await launchChromium({ userDataDir: path.join(ROOT, 'chrome-profile') });
  // 先用一条静态响应确认「浏览器能连本机的服务」：能就用 http 加载真页面，不能才退回 file://。
  // 退回也要把原因打出来——静默降级会让「这台机器其实没按 http 跑」这件事没人知道。
  const probe = await browser.newPage();
  try {
    await probe.navigate(`${pageBase}/__probe`);
    await probe.waitFor("document.body && document.body.textContent.trim() === 'probe-ok'", 5_000);
  } catch (error) {
    const detail = String((error as Error).message ?? error).split('\n')[0];
    console.error(`[transfer-ui] 本机浏览器连不到 127.0.0.1 的临时服务（${detail}），退回 file:// 加载产物`);
    pageBase = `file://${DIST}`;
  }
});

test.after(async () => {
  if (browser) await browser.close();
  if (server) await server.close();
  fs.rmSync(ROOT, { recursive: true, force: true });
});

// ------------------------------------------------------------------ 1. 导出

test('导出：默认不勾选 / 未选禁用并说明原因 / 三项默认开 / ≤100ms 出 pending / 下载文件名正确', { skip: SKIP_REASON || false }, async () => {
  const page = await openTransferTab(stubSource());
  // 下载这件事由**浏览器自己记账**：CDP 的下载事件（`Browser.downloadWillBegin` / `downloadProgress`）。
  // 不翻 `downloadPath` 目录——snap 版 chromium（Ubuntu 默认）有私有 `/tmp`，它真正写到的位置与宿主看到的
  // `/tmp/...` 不是同一个地方，翻目录永远是空（dev-vps 实测）；事件里的 `suggestedFilename` / `receivedBytes` / `state`
  // 才是浏览器认账的产物，换机器、换文件系统都成立。
  const downloadBegins: any[] = [];
  const downloadProgress: any[] = [];
  browser.on('Browser.downloadWillBegin', (event) => downloadBegins.push(event));
  browser.on('Browser.downloadProgress', (event) => downloadProgress.push(event));

  // 一只都不勾（避免误点一次把整台实例打成 zip）。
  assert.equal(
    await page.evaluate("document.querySelector('[data-testid=transfer-export-selected-count]').textContent"),
    '已选 0 / 3 只',
  );
  assert.equal(await page.evaluate("document.querySelector('[data-testid=transfer-export-action]').disabled"), true);
  assert.equal(
    await page.evaluate("document.querySelector('[data-testid=transfer-export-action]').getAttribute('title')"),
    '先勾选要导出的 Bot',
  );
  assert.match(await page.text('[data-testid=transfer-export]'), /先勾选要导出的 Bot/);

  // 三项默认全开（规格 §5）。
  assert.deepEqual(
    await page.evaluate(
      "['memory','skills','conversations'].map((key) => document.querySelector('[data-testid=transfer-include-'+key+']').checked)",
    ),
    [true, true, true],
  );

  // 全选 → 3/3，按钮可用、title 收起。
  await page.evaluate("[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '全选').click()");
  await page.waitFor("document.querySelector('[data-testid=transfer-export-action]').disabled === false");
  assert.equal(
    await page.evaluate("document.querySelector('[data-testid=transfer-export-selected-count]').textContent"),
    '已选 3 / 3 只',
  );
  assert.equal(
    await page.evaluate("document.querySelector('[data-testid=transfer-export-action]').getAttribute('title')"),
    null,
  );

  // 点击 → pending（≤100ms）+ 按钮禁用 + 文案换掉。
  const latency = await page.evaluate<number>(
    measureUntil(
      clickByTestId('transfer-export-action'),
      "document.querySelector('[data-testid=transfer-export-action-label]')?.textContent.includes('正在打包')",
    ),
  );
  assert.ok(latency >= 0 && latency <= 100, `点击后 ${latency}ms 才出现 pending（预算 100ms）`);
  await page.waitFor("document.querySelector('[data-testid=transfer-export-action-label]').textContent.includes('正在打包')");
  assert.equal(await page.evaluate("document.querySelector('[data-testid=transfer-export-action]').disabled"), true);
  await shot(page, 'export-pending');

  // 请求体就是 §3.1 的形状，一次点击只发一次。
  await page.waitFor("document.querySelector('[data-testid=transfer-export-done]')", 10_000);
  assert.deepEqual(await page.evaluate('window.__stub.exportBodies'), [
    { ids: ['pi-bot', 'bot-gc2k', 'bot-ops'], include: { memory: true, skills: true, conversations: true } },
  ]);

  // 文件名取自 Content-Disposition，而且浏览器真的把它下载完了（事件为证，不翻目录）。
  const doneText = await page.text('[data-testid=transfer-export-done]');
  assert.match(doneText, /pi-bot-bots-20261201-101500\.zip/);
  const begin = downloadBegins.find((event) => event.suggestedFilename === 'pi-bot-bots-20261201-101500.zip');
  assert.ok(
    begin,
    `浏览器没有按 Content-Disposition 的文件名下载：${JSON.stringify(downloadBegins) || '（没有任何下载事件）'}`,
  );
  // 事件是异步的：给浏览器 10 秒把这份 4 字节的 zip 走完。
  const downloadDeadline = Date.now() + 10_000;
  while (Date.now() < downloadDeadline && !downloadProgress.some((event) => event.guid === begin.guid && event.state === 'completed')) {
    await sleep(50);
  }
  const finished = downloadProgress.find((event) => event.guid === begin.guid && event.state === 'completed');
  assert.ok(
    finished,
    `浏览器没把 zip 下载完：${JSON.stringify(downloadProgress.filter((event) => event.guid === begin.guid))}`,
  );
  assert.ok(Number(finished.receivedBytes) > 0, `下载下来的是空文件：${JSON.stringify(finished)}`);
  await shot(page, 'export-done');
});

// ------------------------------------------------------------------ 2. 导入

test('导入：选 zip → 预览卡片（改名 / 计数 / 警告）→ 确认 → 逐只进度 → 结果；连点只发一次', { skip: SKIP_REASON || false }, async () => {
  const page = await openTransferTab(stubSource());

  // 起始态：只有一个选文件入口，确认按钮还不存在。
  assert.equal(await page.evaluate("Boolean(document.querySelector('[data-testid=transfer-import-confirm]'))"), false);
  assert.equal(await page.evaluate("document.querySelectorAll('[data-testid=transfer-import-input]').length"), 1);

  // 选包 → 上传解析中（≤100ms 出 pending）。
  const latency = await page.evaluate<number>(
    measureUntil(
      pickZip('pi-bot-bots-20261201-101500.zip'),
      "Boolean(document.querySelector('[data-testid=transfer-import-previewing]'))",
    ),
  );
  assert.ok(latency >= 0 && latency <= 100, `选包后 ${latency}ms 才出现上传中（预算 100ms）`);
  assert.deepEqual(await page.evaluate('window.__stub.previewCalls'), [
    { name: 'pi-bot-bots-20261201-101500.zip', size: 4 },
  ]);

  await page.waitFor("document.querySelector('[data-testid=transfer-import-preview]')", 10_000);
  assert.equal(await page.evaluate("document.querySelectorAll('[data-testid=transfer-import-bot]').length"), 2);
  assert.equal(await page.evaluate("document.querySelectorAll('[data-testid=transfer-import-renamed]').length"), 1);
  assert.deepEqual(
    await page.evaluate("[...document.querySelectorAll('[data-testid=transfer-import-target]')].map((el) => el.textContent)"),
    ['pi-bot', 'bot-gc2k-2'],
  );
  const previewText = await page.text('[data-testid=transfer-import-preview]');
  assert.match(previewText, /记忆 3 个文件 · 技能 2 个 · 会话 1 个（共 123 条消息）/);
  assert.match(previewText, /同名冲突，已改名/);
  assert.match(previewText, /权限设置未导入/);
  assert.match(previewText, /附件 2 个未导入/);
  assert.match(previewText, /USER\.md 已保留/);
  assert.equal(
    await page.evaluate("document.querySelector('[data-testid=transfer-import-confirm]').innerText"),
    '确认导入 2 只（1 只改名）',
  );
  // 吸底操作条不能压在最后一行上：把可滚区域滚到底，最后一只的底边必须在操作条上沿之上。
  const overlap = await page.evaluate<Record<string, number>>(`(() => {
    const bar = document.querySelector('[data-testid=transfer-import-confirm]').closest('div.sticky');
    const rows = [...document.querySelectorAll('[data-testid=transfer-import-bot]')];
    const last = rows[rows.length - 1];
    // 弹窗里套了两层滚动容器（面板 + 正文），**从里到外都滚到底**再量，才是用户能看到的极限位置。
    const scrollers = [...document.querySelectorAll('div')]
      .filter((el) => el.scrollHeight > el.clientHeight + 4 && el.contains(last) && getComputedStyle(el).overflowY !== 'visible')
      .sort((a, b) => a.scrollHeight - b.scrollHeight);
    for (const el of scrollers) el.scrollTop = el.scrollHeight;
    return {
      scrollable: scrollers.reduce((sum, el) => sum + el.scrollHeight - el.clientHeight, 0),
      lastBottom: Math.round(last.getBoundingClientRect().bottom),
      barTop: Math.round(bar.getBoundingClientRect().top),
    };
  })()`);
  assert.ok(overlap.scrollable > 0, '预览卡片所在区域不可滚，内容会不会被截断没法判断');
  assert.ok(
    overlap.lastBottom <= overlap.barTop + 1,
    `吸底条压住了最后一只：内容底边 ${overlap.lastBottom} > 操作条上沿 ${overlap.barTop}`,
  );

  await shot(page, 'import-preview', '[data-testid=transfer-import-preview]');

  // 连点三次确认：只发一次 commit，导入中按钮禁用、逐只行标注等待。
  await page.evaluate(`(() => {
    const button = document.querySelector('[data-testid=transfer-import-confirm]');
    button.click(); button.click(); button.click();
  })()`);
  await page.waitFor("document.querySelector('[data-testid=transfer-import-committing]')");
  assert.equal(await page.evaluate("document.querySelector('[data-testid=transfer-import-confirm]').disabled"), true);
  assert.equal(await page.evaluate("document.querySelectorAll('[data-testid=transfer-import-row-state]').length"), 2);
  assert.equal(await page.evaluate("window.__stub.commitCalls.length"), 1);
  await shot(page, 'import-committing', '[data-testid=transfer-import-committing]');

  // 结果：三份清单 + 备份路径 + 部分失败的处置建议；预览表收起（单一状态机，不闪空）。
  await page.waitFor("document.querySelector('[data-testid=transfer-import-result]')", 10_000);
  assert.equal(
    await page.evaluate("document.querySelector('[data-testid=transfer-import-summary]').textContent"),
    '已创建 1 只 · 失败 1 只 · 跳过 1 只',
  );
  assert.deepEqual(
    await page.evaluate("[...document.querySelectorAll('[data-testid=transfer-import-created]')].map((el) => el.innerText)"),
    ['pi-bot\npi-bot'],
  );
  assert.match(await page.text('[data-testid=transfer-import-failed]'), /会话文件缺失/);
  assert.match(await page.text('[data-testid=transfer-import-skipped]'), /重复的 Bot id/);
  assert.match(await page.text('[data-testid=transfer-import-backup]'), /import-2026-12-01T10-15-00-000Z/);
  assert.equal(await page.evaluate("Boolean(document.querySelector('[data-testid=transfer-import-preview]'))"), false);
  assert.equal(await page.evaluate("Boolean(document.querySelector('[data-testid=transfer-import-confirm]'))"), false);
  assert.deepEqual(await page.evaluate('window.__stub.commitCalls'), [{ token: 'tok-single-use', confirm: true }]);
  await shot(page, 'import-result', '[data-testid=transfer-import-result]');
});

// ------------------------------------------------------------------ 2b. 导入完成后的列表刷新（复核 MI-3）

test('导入完成后「导出 Bot」就地刷新：/api/bots 恰好重取一次、新 id 立刻可选，失败不刷', { skip: SKIP_REASON || false }, async () => {
  const page = await openTransferTab(stubSource());

  // 打开设置时取了一次（那一份就是打开弹窗瞬间的名单）。
  const before = await page.evaluate<number>('window.__stub.botCalls');
  assert.ok(before >= 1, '打开设置没有取 /api/bots');
  assert.equal(
    await page.evaluate("document.querySelector('[data-testid=transfer-export-selected-count]').textContent"),
    '已选 0 / 3 只',
  );
  assert.equal(
    await page.evaluate("Boolean(document.querySelector('[data-testid=transfer-bot-option][data-bot-id=bot-imported]'))"),
    false,
    '导入之前不可能出现那只 Bot',
  );

  // 导一只进去（不关设置、不切页签、不刷新页面）。
  await page.evaluate(pickZip('pi-bot-bots-20261201-101500.zip'));
  await page.waitFor("document.querySelector('[data-testid=transfer-import-confirm]')", 10_000);
  await page.evaluate(clickByTestId('transfer-import-confirm'));
  await page.waitFor("document.querySelector('[data-testid=transfer-import-result]')", 10_000);

  // 结果出来的同时（不关弹窗）导出列表自己长出新的一行。
  await page.waitFor(
    "Boolean(document.querySelector('[data-testid=transfer-bot-option][data-bot-id=bot-imported]'))",
    10_000,
  );
  assert.equal(
    await page.evaluate("document.querySelector('[data-testid=transfer-export-selected-count]').textContent"),
    '已选 0 / 4 只',
    '导出列表的总数没变：页面还是打开设置时那份名单',
  );
  assert.match(await page.text('[data-testid=transfer-export]'), /刚从别处搬来的 Bot/);

  // 恰好重取一次：多一次是重复请求，多两次以上通常意味着在渲染路径里调（每次 render 打一次）。
  const after = await page.evaluate<number>('window.__stub.botCalls');
  assert.equal(after, before + 1, `导入完成后应恰好重取一次 /api/bots，实际重取了 ${after - before} 次`);
  await sleep(400);
  assert.equal(
    await page.evaluate<number>('window.__stub.botCalls'),
    after,
    '刷新只该发生一次：之后没有渲染/副作用再触发 /api/bots',
  );
  await shot(page, 'import-refreshed-export', '[data-testid=transfer-export]');

  // 负对照：写盘失败（409 已提交过）不刷 —— 没写进去就没有新 Bot 可看。
  const beforeFail = await page.evaluate<number>('window.__stub.botCalls');
  await page.evaluate('window.__stub.commitMode = "already"');
  await page.evaluate(pickZip('again.zip'));
  await page.waitFor("document.querySelector('[data-testid=transfer-import-confirm]')", 10_000);
  await page.evaluate(clickByTestId('transfer-import-confirm'));
  await page.waitFor("document.querySelector('[data-testid=transfer-import-error]')", 10_000);
  assert.equal(
    await page.evaluate<number>('window.__stub.botCalls'),
    beforeFail,
    '导入失败也重取了 Bot 列表：失败路径不该触发刷新',
  );
});

// ------------------------------------------------------------------ 3. 错误态

test('错误态：版本不匹配 / 坏包 / 413 超限 / token 已用都能照做，且都留了「重新选择」', { skip: SKIP_REASON || false }, async () => {
  const page = await openTransferTab(stubSource());

  for (const [mode, expected, hint] of [
    ['version', /版本不一致不导入/, /重新导出|重新选择|版本/],
    ['bad_zip', /CRC32 校验失败/, /重新导出|重新选择|zip 包/],
    ['too_large', /上传体积超过上限/, /100 MiB|分批|重新导出/],
  ] as const) {
    await page.evaluate(`window.__stub.previewMode = ${JSON.stringify(mode)}`);
    await page.evaluate(pickZip('broken.zip'));
    await page.waitFor("document.querySelector('[data-testid=transfer-import-error]')", 10_000);
    const text = await page.text('[data-testid=transfer-import-error]');
    assert.match(text, expected, `${mode}：错误行没有显示服务端原话`);
    // 「怎么办」那一句按 code 查表，不是把正文再抄一遍。
    assert.match(await page.text('[data-testid=transfer-import-error-hint]'), hint, `${mode}：没有可照做的中文提示`);
    assert.equal(await page.evaluate("Boolean(document.querySelector('[data-testid=transfer-import-reselect]'))"), true);
    assert.equal(
      await page.evaluate("Boolean(document.querySelector('[data-testid=transfer-import-confirm]'))"),
      false,
      `${mode}：出错了还留着确认按钮`,
    );
    // 「重新选择」回到选文件态。
    await page.evaluate(clickByTestId('transfer-import-reselect'));
    await page.waitFor("document.querySelector('[data-testid=transfer-import-error]') === null");
    assert.equal(await page.evaluate("Boolean(document.querySelector('[data-testid=transfer-import-preview]'))"), false);
  }
  await shot(page, 'import-error', '[data-testid=transfer-import-error]');

  // 提交阶段被服务端判「已提交过」（409）：预览收起，只留错误 + 重新选择。
  await page.evaluate('window.__stub.previewMode = "ok"');
  await page.evaluate('window.__stub.commitMode = "already"');
  await page.evaluate(pickZip('again.zip'));
  await page.waitFor("document.querySelector('[data-testid=transfer-import-confirm]')", 10_000);
  await page.evaluate(clickByTestId('transfer-import-confirm'));
  await page.waitFor("document.querySelector('[data-testid=transfer-import-error]')", 10_000);
  const text = await page.text('[data-testid=transfer-import-error]');
  assert.match(text, /已经提交过/);
  assert.match(text, /不要重复提交/);
  assert.equal(await page.evaluate("Boolean(document.querySelector('[data-testid=transfer-import-preview]'))"), false);
  assert.equal(await page.evaluate("Boolean(document.querySelector('[data-testid=transfer-import-reselect]'))"), true);
});

// ------------------------------------------------------------------ 4. 375px

test('375px：无横向滚动、吸底操作条在视口内、列表自己滚、长 id 不撑破', { skip: SKIP_REASON || false }, async () => {
  const page = await browser.newPage();
  pages.push(page);
  await page.addInitScript(
    stubSource({
      bots: Array.from({ length: 6 }, (_, index) => ({
        id: `bot-with-a-very-long-identifier-${index}`,
        name: `Bot 名字比较长的第 ${index} 只`,
      })),
    }),
  );
  await page.setViewport(375, 812, true);
  await page.navigate(transferUrl());
  await page.waitFor("document.querySelector('[data-testid=transfer-export]')", 20_000);
  await sleep(300);

  const metrics = await page.evaluate<Record<string, number | string | boolean>>(`(() => {
    const doc = document.documentElement;
    const action = document.querySelector('[data-testid=transfer-export-action]');
    const bar = action.closest('div.sticky');
    const list = document.querySelector('[data-testid=transfer-export-bots]');
    const barRect = bar.getBoundingClientRect();
    return {
      innerWidth,
      clientWidth: doc.clientWidth,
      scrollWidth: doc.scrollWidth,
      bodyScrollWidth: document.body.scrollWidth,
      barTop: Math.round(barRect.top),
      barBottom: Math.round(barRect.bottom),
      barVisible: barRect.bottom <= innerHeight + 1 && barRect.top >= 0,
      listScrollHeight: list.scrollHeight,
      listClientHeight: list.clientHeight,
      listOverflowY: getComputedStyle(list).overflowY,
      actionVisible: action.getBoundingClientRect().right <= innerWidth + 1,
    };
  })()`);
  assert.equal(metrics.scrollWidth, metrics.clientWidth, `页面出现横向滚动：${JSON.stringify(metrics)}`);
  assert.equal(metrics.bodyScrollWidth, metrics.clientWidth);
  assert.equal(metrics.barVisible, true, '吸底操作条不在视口里');
  assert.equal(metrics.actionVisible, true, '导出按钮超出视口右侧');
  assert.ok(Number(metrics.listScrollHeight) > Number(metrics.listClientHeight), 'Bot 列表没有自己的滚动区');
  assert.equal(metrics.listOverflowY, 'auto');
  await shot(page, '375-export');

  // 导入面板在窄屏下同样不能撑破，且确认按钮在操作条里可见。
  await page.evaluate("document.querySelector('[data-testid=transfer-import]').scrollIntoView({ block: 'end' })");
  await page.evaluate(pickZip('pi-bot-bots-20261201-101500.zip'));
  await page.waitFor("document.querySelector('[data-testid=transfer-import-confirm]')", 10_000);
  const importMetrics = await page.evaluate<Record<string, number | boolean>>(`(() => {
    const doc = document.documentElement;
    const confirm = document.querySelector('[data-testid=transfer-import-confirm]');
    const rect = confirm.getBoundingClientRect();
    return {
      scrollWidth: doc.scrollWidth,
      clientWidth: doc.clientWidth,
      confirmRight: Math.round(rect.right),
      confirmVisible: rect.right <= innerWidth + 1 && rect.left >= -1,
    };
  })()`);
  // 窄屏的吸底条浮在内容上：滚到底之后最后一行必须露出来（不能被操作条吃掉）。
  const narrowOverlap = await page.evaluate<Record<string, number>>(`(() => {
    const bar = document.querySelector('[data-testid=transfer-import-confirm]').closest('div.sticky');
    const rows = [...document.querySelectorAll('[data-testid=transfer-import-bot]')];
    const last = rows[rows.length - 1];
    const scrollers = [...document.querySelectorAll('div')]
      .filter((el) => el.scrollHeight > el.clientHeight + 4 && el.contains(last) && getComputedStyle(el).overflowY !== 'visible');
    for (const el of scrollers) el.scrollTop = el.scrollHeight;
    return {
      lastBottom: Math.round(last.getBoundingClientRect().bottom),
      barTop: Math.round(bar.getBoundingClientRect().top),
    };
  })()`);
  assert.ok(
    narrowOverlap.lastBottom <= narrowOverlap.barTop + 1,
    `375px 吸底条压住了最后一行：内容底边 ${narrowOverlap.lastBottom} > 操作条上沿 ${narrowOverlap.barTop}`,
  );

  assert.equal(importMetrics.scrollWidth, importMetrics.clientWidth);
  assert.equal(importMetrics.confirmVisible, true, `确认按钮在 375px 下被挤出视口：${JSON.stringify(importMetrics)}`);
  await shot(page, '375-import-preview');
});

// ------------------------------------------------------------------ 5. 入口不重复

test('入口不重复：迁移页签只有一个入口、导出/导入各只有一套控件', { skip: SKIP_REASON || false }, async () => {
  const page = await openTransferTab(stubSource());
  // 页签入口：宽屏是左侧导航、窄屏是顶部横条，两套响应式 DOM 都在，但**同时只看得见一个**。
  assert.equal(
    await page.evaluate(`[...document.querySelectorAll('button')]
      .filter((b) => b.textContent.trim() === '迁移')
      .filter((b) => b.getBoundingClientRect().width > 0).length`),
    1,
    '同一屏里出现了两个「迁移」入口',
  );
  assert.equal(await page.evaluate("document.querySelectorAll('[data-transfer-tab]').length"), 1);
  assert.equal(await page.evaluate("document.querySelectorAll('[data-testid=transfer-export]').length"), 1);
  assert.equal(await page.evaluate("document.querySelectorAll('[data-testid=transfer-import]').length"), 1);
  assert.equal(await page.evaluate("document.querySelectorAll('[data-testid=transfer-export-action]').length"), 1);
  assert.equal(await page.evaluate("document.querySelectorAll('[data-testid=transfer-import-input]').length"), 1);
});
