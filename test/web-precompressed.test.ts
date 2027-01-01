import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { Hono } from 'hono';
import { compress } from 'hono/compress';
import { streamSSE } from 'hono/streaming';

// In-process server + throwaway data dir; no listener, no network (same harness as `global-events.test.ts`).
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-web-precompressed-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');

/** 构建脚本本体：测试不重写一份压缩逻辑，直接跑 `vite build` 之后跑的那个脚本。 */
const SCRIPT = fileURLToPath(new URL('../web/scripts/precompress.mjs', import.meta.url));
/** 真实接线（`compress()` / `precompressed` 挂在哪、注册在哪个位置）用源码断言锁住。 */
const SERVER_APP_SOURCE = fileURLToPath(new URL('../src/server/app.ts', import.meta.url));
const SERVER_MIDDLEWARE_SOURCE = fileURLToPath(new URL('../src/server/middleware.ts', import.meta.url));
const SERVER_ROUTES_SOURCE = fileURLToPath(new URL('../src/server/routes.ts', import.meta.url));
/** `/api/events` 处理器本体（`registerEvents(app, platform)`），由 server.ts 挂在 `compress()` 之后。 */
const EVENTS_SOURCE = fileURLToPath(new URL('../src/routes/events.ts', import.meta.url));

const tmpDirs: string[] = [];
const tmpDir = (prefix: string): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
};

/** `node scripts/precompress.mjs <outDir> [...flags]` —— 和 `npm run check:web` / `npm run build` 同一条路径。 */
const precompress = (outDir: string, ...flags: string[]) =>
  spawnSync(process.execPath, [SCRIPT, outDir, ...flags], { encoding: 'utf8' });

// 样本比 compress() 的 1024 字节阈值大，也足够让 gzip / brotli 明显变小。
const ENTRY_JS = `${'const piBotSample = 1; // 预压缩样本行\n'.repeat(200)}console.log('pi-bot');\n`;
const ENTRY_CSS = `${'.pi-bot-sample { color: #123456; }\n'.repeat(200)}`;
const INDEX_HTML = '<!doctype html><html><head><title>pi-bot</title></head><body><div id="root"></div></body></html>\n';

const JS_ASSET = 'assets/index-abc123.js';
const CSS_ASSET = 'assets/index-def456.css';

/** 造一份最小的 vite 产物：`index.html` + `assets/*.js|css`（vite 的 outDir 结构）。 */
function fakeDist(prefix = 'pi-bot-precompress-'): string {
  const dir = tmpDir(prefix);
  fs.mkdirSync(path.join(dir, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(dir, JS_ASSET), ENTRY_JS);
  fs.writeFileSync(path.join(dir, CSS_ASSET), ENTRY_CSS);
  fs.writeFileSync(path.join(dir, 'index.html'), INDEX_HTML);
  return dir;
}

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});

// ------------------------------------------------------------------ a. 生成：每个 assets/*.js|css 都有 .gz / .br
test('precompress 给每个 assets/*.js|css 生成可解压的 .gz 与 .br，重复跑不重建', () => {
  const dir = fakeDist();
  const run = precompress(dir);
  assert.equal(run.status, 0, `precompress 应当成功：${run.stdout}${run.stderr}`);

  for (const name of [JS_ASSET, CSS_ASSET]) {
    const raw = fs.readFileSync(path.join(dir, name));
    const gz = fs.readFileSync(path.join(dir, `${name}.gz`));
    const br = fs.readFileSync(path.join(dir, `${name}.br`));
    assert.ok(gz.length > 0 && br.length > 0, `${name}: 预压缩文件不能为空`);
    assert.deepEqual(zlib.gunzipSync(gz), raw, `${name}.gz 解压后必须与原文逐字节一致`);
    assert.deepEqual(zlib.brotliDecompressSync(br), raw, `${name}.br 解压后必须与原文逐字节一致`);
    assert.ok(gz.length < raw.length, `${name}: gzip 应当比原文小（否则预压缩没有意义）`);
    assert.ok(br.length < raw.length, `${name}: brotli 应当比原文小`);
  }
  // index.html 也在目标里（可选目标，但压了就必须和 assets 一样齐全）。
  assert.ok(fs.existsSync(path.join(dir, 'index.html.gz')), 'index.html.gz 应当生成');
  assert.ok(fs.existsSync(path.join(dir, 'index.html.br')), 'index.html.br 应当生成');

  // 已有压缩文件不重复生成：第二次跑应当一个都不写。
  const mtimes = [JS_ASSET, CSS_ASSET].map((name) => fs.statSync(path.join(dir, `${name}.gz`)).mtimeMs);
  const again = precompress(dir);
  assert.equal(again.status, 0);
  assert.match(again.stdout, /生成 0 个预压缩文件/, 'mtime 比源文件新的 .gz/.br 应当复用');
  assert.deepEqual(
    [JS_ASSET, CSS_ASSET].map((name) => fs.statSync(path.join(dir, `${name}.gz`)).mtimeMs),
    mtimes,
    '复用意味着文件真的没被重写',
  );
});

// ------------------------------------------------------------------ b. 校验：缺一个 .gz 就非零退出
test('删掉一个 .gz 后校验非零退出（serveStatic 会静默回退未压缩，必须让构建失败）', () => {
  const dir = fakeDist();
  assert.equal(precompress(dir).status, 0, '前置：先生成一次');

  fs.rmSync(path.join(dir, `${CSS_ASSET}.gz`));
  const verify = precompress(dir, '--verify');
  assert.notEqual(verify.status, 0, '缺 .gz 时必须以非零码退出');
  assert.match(`${verify.stdout}${verify.stderr}`, new RegExp(`${CSS_ASSET}\\.gz`), '报错要指出缺的是哪个文件');
  assert.equal(fs.existsSync(path.join(dir, `${CSS_ASSET}.gz`)), false, '--verify 只校验，不顺手把文件补上');

  // 再来一次普通模式：这时应当把缺的补回来并重新通过（说明失败不是“脚本坏了”）。
  const healed = precompress(dir);
  assert.equal(healed.status, 0, healed.stderr);
  assert.deepEqual(zlib.gunzipSync(fs.readFileSync(path.join(dir, `${CSS_ASSET}.gz`))), Buffer.from(ENTRY_CSS));
});

test('outDir 指错（不像 vite 产物）时非零退出，不会“校验通过 0 个文件”', () => {
  const empty = tmpDir('pi-bot-precompress-empty-');
  const run = precompress(empty);
  assert.notEqual(run.status, 0, '没有 assets/ 的目录必须失败');
  assert.match(`${run.stdout}${run.stderr}`, /assets/, '报错要点明缺 assets/');
});

// ------------------------------------------------------------------ c. 服务端：预压缩文件真的被发出去
test('Accept-Encoding: br / gzip 时静态资源发的是磁盘上的预压缩文件，并带 Vary', async () => {
  const root = tmpDir('pi-bot-static-root-');
  const publicDir = path.join(root, 'public');
  fs.mkdirSync(path.join(publicDir, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(publicDir, JS_ASSET), ENTRY_JS);
  fs.writeFileSync(path.join(publicDir, 'index.html'), INDEX_HTML);
  assert.equal(precompress(publicDir).status, 0, '前置：用被测的同一个脚本生成 .gz/.br');

  // `serveStatic({ root: './public' })` 是相对路径，按**请求时**的 cwd 解析（@hono/node-server 的 join 在请求里）。
  const cwd = process.cwd();
  process.chdir(root);
  try {
    const br = await app.request(`/${JS_ASSET}`, { headers: { 'accept-encoding': 'br' } });
    assert.equal(br.status, 200);
    assert.equal(br.headers.get('content-encoding'), 'br', '带 br 时直接发 .br 文件');
    assert.match(br.headers.get('vary') ?? '', /accept-encoding/i, '必须带 Vary: Accept-Encoding');
    assert.equal(br.headers.get('cache-control'), 'public, max-age=31536000, immutable', '带 hash 的资源保持 immutable');
    const brBody = Buffer.from(await br.arrayBuffer());
    assert.equal(zlib.brotliDecompressSync(brBody).toString('utf8'), ENTRY_JS, '发出去的字节就是 .br 文件本体');
    assert.equal(brBody.length, fs.statSync(path.join(publicDir, `${JS_ASSET}.br`)).size, '响应长度 = .br 文件长度');

    const gz = await app.request(`/${JS_ASSET}`, { headers: { 'accept-encoding': 'gzip' } });
    assert.equal(gz.headers.get('content-encoding'), 'gzip');
    assert.equal(zlib.gunzipSync(Buffer.from(await gz.arrayBuffer())).toString('utf8'), ENTRY_JS);

    // 不支持压缩的客户端走原文件，行为不变。
    const plain = await app.request(`/${JS_ASSET}`);
    assert.equal(plain.headers.get('content-encoding'), null);
    assert.equal(Number(plain.headers.get('content-length')), Buffer.byteLength(ENTRY_JS));
    assert.equal(await plain.text(), ENTRY_JS);
  } finally {
    process.chdir(cwd);
  }
});

test('GET /api/events（SSE）不压缩：compress() 挂在 /api/* 上也不碰流', async () => {
  // 真实的 /api/events 是常驻流（20s ping 循环，`stream.sleep` 不响应 abort），进程内测试没法让它退出；
  // 同 `server-write-guard.test.ts` 的做法：用同样的 compress() + 一条会结束的 SSE 路由验证行为，
  // 再用源码断言锁住真实 app 上“compress() 挂在 /api/* 且在 /api/events 之前注册”。
  const mini = new Hono();
  mini.use('/api/*', compress());
  mini.get('/api/events', (c) =>
    streamSSE(c, async (stream) => {
      await stream.writeSSE({ event: 'connected', data: '1' });
    }),
  );
  mini.get('/api/json', (c) => c.json({ pad: 'x'.repeat(4000) }));

  const sse = await mini.request('http://pi-bot.test/api/events', { headers: { 'accept-encoding': 'gzip, br' } });
  assert.equal(sse.status, 200);
  assert.match(sse.headers.get('content-type') ?? '', /^text\/event-stream/i, 'SSE 的 Content-Type');
  assert.equal(
    sse.headers.get('content-encoding'),
    null,
    'compress() 的默认过滤正则对 text/event-stream 有负向前瞻：SSE 不能被压缩（也不能被缓冲）',
  );
  assert.match(await sse.text(), /event: connected/, '事件原样送达，流没有被包一层压缩');

  // 反证：同一个 mini 里 JSON 会被压，说明上面的“没有 content-encoding”是过滤器的判断，不是 compress() 没生效。
  const json = await mini.request('http://pi-bot.test/api/json', { headers: { 'accept-encoding': 'gzip' } });
  assert.equal(json.headers.get('content-encoding'), 'gzip');

  // 真实接线：注册顺序错了（compress 在路由之后）SSE 就会绕过中间件，所以顺序也是被测行为。
  // 路由本体在 `src/routes/events.ts` 的 `registerEvents(app, platform)` 里，server.ts 只负责把它挂在 compress() 之后。
  const serverSource = fs.readFileSync(SERVER_APP_SOURCE, 'utf8');
  const middlewareSource = fs.readFileSync(SERVER_MIDDLEWARE_SOURCE, 'utf8');
  const routesSource = fs.readFileSync(SERVER_ROUTES_SOURCE, 'utf8');
  assert.ok(middlewareSource.includes("app.use('/api/*', compress())"), 'server/middleware.ts 必须挂 app.use(\'/api/*\', compress())');
  assert.ok(routesSource.includes('\n  registerEvents(app, platform);'), 'server/routes.ts 里应当调 registerEvents(app, platform) 注册 /api/events');
  const mwAt = serverSource.indexOf('registerServerMiddleware(app)');
  const routesAt = serverSource.indexOf('registerServerRoutes(app,');
  assert.ok(mwAt > -1 && routesAt > -1 && mwAt < routesAt, 'registerServerMiddleware 必须在 registerServerRoutes 之前调用，否则 SSE 路由先匹配、中间件根本不跑');
  const eventsSource = fs.readFileSync(EVENTS_SOURCE, 'utf8');
  assert.match(eventsSource, /app\.get\('\/api\/events'/, 'src/routes/events.ts 里应当注册 GET /api/events');
});

test('/api/* 走 compress()：大 JSON 响应被 gzip 且可解压回原文，并带 Vary', async () => {
  const response = await app.request('/api/bootstrap', { headers: { 'accept-encoding': 'gzip' } });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-encoding'), 'gzip', '/api/* 的 JSON 应当被压缩');
  assert.match(response.headers.get('vary') ?? '', /accept-encoding/i, 'compress() 必须带 Vary: Accept-Encoding');
  assert.equal(response.headers.get('content-length'), null, '压缩后不能再声称原始 Content-Length');

  const raw = zlib.gunzipSync(Buffer.from(await response.arrayBuffer())).toString('utf8');
  assert.ok(raw.length > 1024, '前置：bootstrap 的明文要超过 compress() 的 1024 字节阈值');
  assert.equal(typeof (JSON.parse(raw) as { bots?: unknown }).bots, 'object', '解压后仍是一份合法 JSON');

  // 不带 Accept-Encoding 时不得压缩，且浏览器/测试能直接拿到 JSON。
  const plain = await app.request('/api/bootstrap');
  assert.equal(plain.headers.get('content-encoding'), null);
  assert.ok(Array.isArray(((await plain.json()) as { bots: unknown[] }).bots));
});

// ------------------------------------------------------------------ d. index.html 保持 no-cache
test('index.html 仍是 no-cache（预压缩不让入口文档被缓存）', async () => {
  const root = tmpDir('pi-bot-index-root-');
  const publicDir = path.join(root, 'public');
  fs.mkdirSync(path.join(publicDir, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(publicDir, JS_ASSET), ENTRY_JS);
  fs.writeFileSync(path.join(publicDir, 'index.html'), INDEX_HTML);
  assert.equal(precompress(publicDir).status, 0);

  const cwd = process.cwd();
  process.chdir(root);
  try {
    for (const url of ['/', '/index.html']) {
      const response = await app.request(url, { headers: { 'accept-encoding': 'br' } });
      assert.equal(response.status, 200, `${url} 应当命中 public/index.html`);
      assert.match(response.headers.get('content-type') ?? '', /^text\/html/i);
      assert.equal(response.headers.get('cache-control'), 'no-cache', `${url} 必须保持 no-cache`);
      assert.equal(response.headers.get('content-encoding'), 'br');
      assert.equal(zlib.brotliDecompressSync(Buffer.from(await response.arrayBuffer())).toString('utf8'), INDEX_HTML);

      const plain = await app.request(url);
      assert.equal(plain.headers.get('cache-control'), 'no-cache');
      assert.equal(plain.headers.get('content-encoding'), null);
      assert.equal(await plain.text(), INDEX_HTML);
    }
  } finally {
    process.chdir(cwd);
  }
});
