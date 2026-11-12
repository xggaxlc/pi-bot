#!/usr/bin/env node
/**
 * `npm run smoke:web`（R-16 / G-13）：用**系统 Chrome + 裸 CDP** 在真浏览器里走通一次发消息。
 *
 * 为什么不是 Playwright / Puppeteer：本项要证明的只有两件事 —— 页面能加载、`#chat-input` 送出的一句话
 * 能在 20 秒内拿到脚本化模型的回复。为这两件事引一份浏览器下载 + 一个 devDependency（CI 还得缓存它）
 * 不划算；`ws` 已经是运行时依赖，裸 CDP 够用。以后要测拖拽 / 下载 / 多标签再单独立项，别借这个脚本引依赖。
 *
 * 流程（顺序是有意的，别改成并行）：
 *   1. 找浏览器：`CHROME_PATH`（显式给了就必须可用）→ mac 的 Google Chrome / Chromium → Linux 的
 *      `google-chrome` / `google-chrome-stable` / `chromium` / `chromium-browser`。**一个都没有 → 退出码 2**，
 *      不抛栈：那是「这台机器没跑」，不是「产品坏了」（发版清单把 2 记成没跑，不记绿）。
 *   2. 临时数据目录（`mkdtemp`）+ 脚本化模型（进程内 HTTP，SSE 固定回 `smoke-ok`，不联网、不读钥匙）。
 *   3. 起 pi-bot（`node --import tsx src/server.ts`，`PI_BOT_DATA` / `PI_BOT_PORT` / `PI_MODELS_PATH` 都指向临时物）。
 *   4. **`/health` 200 之后**才开 Chrome —— 冷启动时服务要跑迁移、建库、装定时器，先把浏览器开出来只会
 *      拿到 `ERR_CONNECTION_REFUSED`。（突变对照：把这两步改成并行，冷启动会偶发红。）
 *   5. CDP 建页 → 等 `#chat-input` → `Input.insertText` + Enter → 轮询页面正文里的 `smoke-ok`（默认 20 秒）。
 *   6. `finally` 里杀三个进程（脚本化模型 / pi-bot / Chrome），并**当场在同一个端口上再 `listen` 一次**，
 *      证明确实释放了；临时目录只在通过时删（失败留着给排查看，`--keep` 强制留）。
 *
 * 退出码：`0` 通过；`1` 失败（`/health` 不到 200、页面抛未捕获异常、20 秒内没看到 `smoke-ok`、
 * `#chat-input` 找不到、端口没释放…）；`2` 这台机器上没有 Chrome/Chromium。
 *
 * 不进 CI、不进 `.githooks/pre-push`：没装浏览器的 worktree 不该因此推不上去。发版前人手跑一次。
 *
 * 用法：
 *   npm run smoke:web
 *   npm run smoke:web -- --timeout 5      # 把「等 smoke-ok」的窗口改成 5 秒（突变对照用）
 *   npm run smoke:web -- --keep           # 保留临时目录（日志：server.log / chrome.log）
 *   CHROME_PATH=/path/to/chrome npm run smoke:web
 *
 * 前端产物：`public/` 是 gitignore 的构建物，不在仓库里。缺 `public/index.html` 时本脚本先跑一次
 * `vite build`（输出就是默认的 `../public`），这样新 worktree 上一条命令就能跑；`--no-build` 可以禁掉它。
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MARK = 'smoke-ok';
const PROVIDER_ID = 'smoke';
const BOT_NAME = '冒烟 Bot';
const MODEL_ID = 'smoke-1';

const EXIT_PASS = 0;
const EXIT_FAIL = 1;
const EXIT_NO_BROWSER = 2;

const log = (...args) => console.log('[smoke]', ...args);
/** 会被 `await` 到的等待：故意保持 ref，别让进程在「等下一轮轮询」时提前退出。 */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** 只用来给某个 promise 封顶的等待：unref，否则成功后它还会把事件循环拖住到超时那一刻。 */
const timeoutValue = (ms, value) =>
  new Promise((resolve) => {
    const timer = setTimeout(() => resolve(value), ms);
    timer.unref?.();
  });

/** 一条给发版人看的失败原因：打印原文，不打印栈。 */
class SmokeFailure extends Error {}

// ------------------------------------------------------------------ 参数
function parseArgs(argv) {
  const options = { timeoutMs: 20_000, healthTimeoutMs: 90_000, keep: false, build: true };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--timeout') {
      const seconds = Number(argv[i + 1]);
      i += 1;
      if (!Number.isFinite(seconds) || seconds <= 0) throw new SmokeFailure('--timeout 需要正数秒数');
      options.timeoutMs = Math.round(seconds * 1000);
    } else if (arg === '--health-timeout') {
      const seconds = Number(argv[i + 1]);
      i += 1;
      if (!Number.isFinite(seconds) || seconds <= 0) throw new SmokeFailure('--health-timeout 需要正数秒数');
      options.healthTimeoutMs = Math.round(seconds * 1000);
    } else if (arg === '--keep') {
      options.keep = true;
    } else if (arg === '--no-build') {
      options.build = false;
    } else {
      throw new SmokeFailure(`不认识的参数：${arg}`);
    }
  }
  return options;
}

// ------------------------------------------------------------------ 找浏览器
const MAC_CHROMES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
];
const LINUX_NAMES = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'];

const isExecutable = (file) => {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
};

/**
 * `CHROME_PATH` 是**显式覆盖**：给了却不可用时直接算「没有浏览器」（退出码 2），不要偷偷换一个 ——
 * 否则「把 CHROME_PATH 指到不存在路径」那条对照会静默变成一次通过。
 */
function findChrome() {
  const explicit = process.env.CHROME_PATH?.trim();
  if (explicit) {
    if (isExecutable(explicit)) return explicit;
    log(`CHROME_PATH 指向的浏览器不可用：${explicit}`);
    return null;
  }
  for (const candidate of MAC_CHROMES) if (isExecutable(candidate)) return candidate;
  for (const name of LINUX_NAMES) {
    const which = spawnSync('which', [name], { encoding: 'utf8' });
    const found = which.status === 0 ? which.stdout.trim() : '';
    if (found && isExecutable(found)) return found;
  }
  return null;
}

// ------------------------------------------------------------------ 前端产物
function ensureWebBuilt(options) {
  const index = path.join(REPO, 'public', 'index.html');
  if (fs.existsSync(index)) return;
  if (!options.build) {
    throw new SmokeFailure('没有 public/index.html（前端没构建）。先 `npm run build:web`，或去掉 --no-build 让本脚本自己构建。');
  }
  const vite = path.join(REPO, 'web', 'node_modules', '.bin', 'vite');
  if (!fs.existsSync(vite)) {
    throw new SmokeFailure(`没有 ${vite}：先在 web/ 里跑 \`npm ci\`。`);
  }
  log('没有 public/index.html，先构建前端（vite build → public/）…');
  const startedAt = Date.now();
  const result = spawnSync(vite, ['build'], { cwd: path.join(REPO, 'web'), stdio: 'inherit' });
  if (result.error) throw new SmokeFailure(`vite build 起不来：${result.error.message}`);
  if (result.status !== 0) throw new SmokeFailure(`vite build 失败（退出码 ${result.status}）`);
  if (!fs.existsSync(index)) throw new SmokeFailure('vite build 跑完了，但 public/index.html 还是不在');
  log(`前端构建完成（${((Date.now() - startedAt) / 1000).toFixed(1)} s）`);
}

// ------------------------------------------------------------------ 端口
const listen = (server, port) =>
  new Promise((resolve, reject) => {
    const onError = (error) => reject(error);
    server.once('error', onError);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', onError);
      resolve();
    });
  });

const closeServer = (server) => new Promise((resolve) => server.close(() => resolve()));

async function freePort() {
  const probe = net.createServer();
  await listen(probe, 0);
  const { port } = probe.address();
  await closeServer(probe);
  return port;
}

/** 跑完之后端口能不能立刻再绑：这条是「三个进程真的都退出了」的硬证据（不是看进程列表猜）。 */
async function portIsFree(port) {
  const probe = net.createServer();
  try {
    await listen(probe, port);
    await closeServer(probe);
    return true;
  } catch {
    return false;
  }
}

// ------------------------------------------------------------------ 脚本化模型
/**
 * 脚本化模型：OpenAI 兼容的 SSE，固定回一句 `smoke-ok`。不看请求、不联网、不读本机钥匙。
 * `requests` 只用来在失败时回答「到底有没有打到模型」。
 */
function startProvider() {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (part) => (raw += part));
    req.on('end', () => {
      requests.push({ at: Date.now(), url: req.url ?? '', bytes: raw.length });
      log(`脚本化模型 ← ${req.method} ${req.url}（${raw.length} 字节）`);
      if (res.writableEnded || res.destroyed) return;
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      const chunk = (delta, finish = null) =>
        res.write(
          `data: ${JSON.stringify({
            id: 'chatcmpl-smoke',
            object: 'chat.completion.chunk',
            created: 1,
            model: MODEL_ID,
            choices: [{ index: 0, delta, finish_reason: finish }],
          })}\n\n`,
        );
      chunk({ role: 'assistant', content: MARK });
      chunk({}, 'stop');
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  return { server, requests };
}

// ------------------------------------------------------------------ 子进程
async function waitExit(child, ms) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return true;
  return Promise.race([
    new Promise((resolve) => child.once('exit', () => resolve(true))),
    timeoutValue(ms, false),
  ]);
}

async function stopChild(child, label, ms = 5000) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  child.kill('SIGTERM');
  if (await waitExit(child, ms)) {
    log(`${label} 已退出（SIGTERM）`);
    return;
  }
  child.kill('SIGKILL');
  const gone = await waitExit(child, 3000);
  log(`${label} ${gone ? '已退出（SIGKILL 兜底）' : '仍然没退出（需要人工看）'}`);
}

/** Chrome 会拉起 zygote / crashpad 一挂子进程：主进程退了也可能留几个，按 profile 目录再扫一遍。 */
function sweepProcessesMatching(marker) {
  const ps = spawnSync('ps', ['-eo', 'pid=,command='], { encoding: 'utf8' });
  if (ps.status !== 0 || !ps.stdout) return [];
  const killed = [];
  for (const line of ps.stdout.split('\n')) {
    const match = line.trim().match(/^(\d+)\s+(.*)$/);
    if (!match) continue;
    const pid = Number(match[1]);
    if (pid === process.pid || !match[2].includes(marker)) continue;
    try {
      process.kill(pid, 'SIGKILL');
      killed.push(pid);
    } catch {
      // 已经没了就是没了
    }
  }
  return killed;
}

// ------------------------------------------------------------------ 裸 CDP
/** 一个够用的 CDP 客户端：request/response 配对 + 按 sessionId 分发事件。 */
class Cdp {
  constructor(socket) {
    this.socket = socket;
    this.nextId = 0;
    this.pending = new Map();
    this.listeners = new Set();
    socket.on('message', (raw) => {
      let message;
      try {
        message = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (message.id !== undefined) {
        const entry = this.pending.get(message.id);
        if (!entry) return;
        this.pending.delete(message.id);
        if (message.error) entry.reject(new SmokeFailure(`${entry.method} 失败：${message.error.message}`));
        else entry.resolve(message.result ?? {});
        return;
      }
      for (const listener of this.listeners) listener(message);
    });
    socket.on('close', () => {
      for (const entry of this.pending.values()) entry.reject(new SmokeFailure('CDP 连接断了'));
      this.pending.clear();
    });
  }

  static async connect(url) {
    const socket = new WebSocket(url);
    await new Promise((resolve, reject) => {
      socket.once('open', resolve);
      socket.once('error', reject);
    });
    return new Cdp(socket);
  }

  send(method, params = {}, sessionId) {
    const id = (this.nextId += 1);
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      this.socket.send(JSON.stringify(payload));
    });
  }

  on(predicate) {
    this.listeners.add(predicate);
    return () => this.listeners.delete(predicate);
  }

  close() {
    try {
      this.socket.close();
    } catch {
      // 已经关了
    }
  }
}

/** 等 `<user-data-dir>/DevToolsActivePort`：第一行是端口，第二行是浏览器 ws 的路径。 */
async function waitDevToolsPort(profileDir, child, ms) {
  const file = path.join(profileDir, 'DevToolsActivePort');
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new SmokeFailure(`Chrome 起不来（退出码 ${child.exitCode}）`);
    if (fs.existsSync(file)) {
      const [portLine, pathLine] = fs.readFileSync(file, 'utf8').split('\n');
      const port = Number(portLine?.trim());
      const wsPath = pathLine?.trim();
      if (Number.isFinite(port) && port > 0 && wsPath) return { port, wsPath };
    }
    await sleep(100);
  }
  throw new SmokeFailure(`Chrome 在 ${ms}ms 内没有写出 DevToolsActivePort`);
}

// ------------------------------------------------------------------ 主流程
async function main() {
  const options = parseArgs(process.argv.slice(2));

  const chromeBin = findChrome();
  if (!chromeBin) {
    log('未找到 Chrome/Chromium：设 CHROME_PATH 指向浏览器可执行文件，或装上 Google Chrome / Chromium。');
    log('（本项记「没跑」，不是失败：退出码 2）');
    process.exitCode = EXIT_NO_BROWSER;
    return;
  }
  log(`浏览器：${chromeBin}`);

  ensureWebBuilt(options);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-smoke-web-'));
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const profileDir = path.join(root, 'chrome-profile');
  const serverLogPath = path.join(root, 'server.log');
  const chromeLogPath = path.join(root, 'chrome.log');
  log(`临时目录：${root}`);

  const provider = startProvider();
  const state = { chrome: null, server: null, cdp: null, cleaned: false, port: null };
  const diag = { pageErrors: [], console: [], evaluate: null, capture: null };

  const cleanup = async () => {
    if (state.cleaned) return;
    state.cleaned = true;
    if (state.cdp) {
      try {
        await Promise.race([state.cdp.send('Browser.close'), timeoutValue(2000, undefined)]);
      } catch {
        // Chrome 可能已经把连接关了
      }
      state.cdp.close();
    }
    await stopChild(state.chrome, 'Chrome', 5000);
    if (state.chrome) {
      const killed = sweepProcessesMatching(profileDir);
      if (killed.length > 0) log(`清掉 Chrome 残留子进程：${killed.join(', ')}`);
    }
    await stopChild(state.server, 'pi-bot', 8000);
    provider.server.closeAllConnections?.();
    await closeServer(provider.server);
    if (state.port) {
      const free = await portIsFree(state.port);
      if (free) log(`端口 ${state.port} 已释放（当场重新 listen 成功）`);
      else {
        log(`端口 ${state.port} 还被占用：三个进程没退干净`);
        process.exitCode = EXIT_FAIL;
      }
    }
  };

  // Ctrl-C 也要把三个进程带走，别把 Chrome 留在后台。
  const onSignal = (signal) => {
    log(`收到 ${signal}，清理后退出`);
    void cleanup().then(() => process.exit(130));
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  let failure = null;
  const startedAt = Date.now();
  try {
    // 1) 脚本化模型
    await listen(provider.server, 0);
    const providerPort = provider.server.address().port;
    log(`脚本化模型：http://127.0.0.1:${providerPort}/v1（固定回 ${MARK}）`);

    const modelsPath = path.join(root, 'models.json');
    fs.writeFileSync(
      modelsPath,
      JSON.stringify(
        {
          $schema: 'https://pi.agent/models.json',
          providers: {
            [PROVIDER_ID]: {
              name: 'Smoke provider',
              api: 'openai-completions',
              apiKey: 'sk-smoke-not-used',
              baseUrl: `http://127.0.0.1:${providerPort}/v1`,
              models: [{ id: MODEL_ID, name: 'Smoke 1', contextWindow: 100_000 }],
            },
          },
        },
        null,
        2,
      ),
      { mode: 0o600 },
    );

    // 2) pi-bot（`PI_BOT_NO_SERVE` 必须不存在：任何非空值都会让它不 serve）
    state.port = await freePort();
    const env = { ...process.env, PI_BOT_DATA: dataDir, PI_BOT_PORT: String(state.port), PI_MODELS_PATH: modelsPath };
    delete env.PI_BOT_NO_SERVE;
    delete env.PI_BOT_TEST;
    const serverFd = fs.openSync(serverLogPath, 'a');
    state.server = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], {
      cwd: REPO,
      env,
      stdio: ['ignore', serverFd, serverFd],
    });
    log(`pi-bot：pid ${state.server.pid}，端口 ${state.port}，数据目录 ${dataDir}`);

    const health = await waitForHealth(state.port, options.healthTimeoutMs, state.server);
    log(`/health 200（status=${health?.status ?? 'unknown'}，用时 ${((Date.now() - startedAt) / 1000).toFixed(1)} s）`);

    // 3) 一只 Bot：页面要有一条会话才有 #chat-input
    const botId = await createBot(state.port);
    log(`Bot 已建：${botId}`);

    // 4) 浏览器（/health 已经是 200 了才走到这里）
    fs.mkdirSync(profileDir, { recursive: true });
    const chromeFd = fs.openSync(chromeLogPath, 'a');
    state.chrome = spawn(
      chromeBin,
      [
        '--headless=new',
        '--disable-gpu',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-extensions',
        '--disable-background-networking',
        '--disable-sync',
        `--user-data-dir=${profileDir}`,
        '--remote-debugging-port=0',
        '--window-size=1280,900',
        'about:blank',
      ],
      { stdio: ['ignore', chromeFd, chromeFd] },
    );
    const { port: cdpPort, wsPath } = await waitDevToolsPort(profileDir, state.chrome, 20_000);
    state.cdp = await Cdp.connect(`ws://127.0.0.1:${cdpPort}${wsPath}`);
    log(`Chrome：pid ${state.chrome.pid}，CDP 端口 ${cdpPort}`);

    const timing = await driveBrowser(
      state.cdp,
      `http://127.0.0.1:${state.port}/#/b/${botId}`,
      options.timeoutMs,
      diag,
    );
    log(`页面出现 ${MARK}（发送后 ${(timing.waitedMs / 1000).toFixed(1)} s）`);
    if (provider.requests.length === 0) throw new SmokeFailure('页面通过了，但脚本化模型一条请求都没收到：判据不可信');
    log(`脚本化模型收到 ${provider.requests.length} 次请求`);
  } catch (error) {
    failure = error;
    if (error instanceof SmokeFailure) log(`失败：${error.message}`);
    else log(`失败（未预期）：${error?.stack ?? error}`);
    process.exitCode = EXIT_FAIL;
    log(
      `脚本化模型收到 ${provider.requests.length} 次请求` +
        (provider.requests.length > 0 ? `（最后一次 ${provider.requests.at(-1).url}）` : ''),
    );
    await dumpPageState(diag, root);
  } finally {
    await cleanup();
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    const passed = !failure && (process.exitCode ?? EXIT_PASS) === EXIT_PASS;
    log(`总耗时 ${((Date.now() - startedAt) / 1000).toFixed(1)} s`);
    if (!passed) {
      log(`服务日志：${serverLogPath}`);
      const tail = readTail(serverLogPath, 20);
      if (tail) console.log(tail);
      const chromeTail = readTail(chromeLogPath, 10);
      if (chromeTail) console.log(chromeTail);
      log(`临时目录保留：${root}`);
    } else if (options.keep) {
      log(`临时目录保留（--keep）：${root}`);
    } else {
      fs.rmSync(root, { recursive: true, force: true });
      log('临时目录已删除');
    }
    if (process.exitCode === undefined) process.exitCode = EXIT_PASS;
  }
}

/**
 * 失败时把页面本身留下来：正文、输入框里的值、控制台、截图。没有这些，红了的输出只剩一句
 * 「没看到 smoke-ok」，排不出「没发出去」还是「发出去了但没回来」。截图只落临时目录，不进仓库。
 */
async function dumpPageState(diag, root) {
  if (!diag.evaluate) return;
  try {
    const state = await diag.evaluate(`(() => {
      const input = document.querySelector('#chat-input');
      return {
        text: (document.body?.innerText ?? '').slice(0, 4000),
        input: input ? input.value : null,
        hasInput: !!input,
        errors: Array.from(document.querySelectorAll('[role=alert], .text-red-500')).map((el) => el.innerText).slice(0, 5),
      };
    })()`);
    const lines = [
      `hasInput: ${state?.hasInput}`,
      `input value: ${JSON.stringify(state?.input)}`,
      `errors: ${JSON.stringify(state?.errors)}`,
      'console:',
      ...(diag.console.slice(-20).map((line) => `  ${line}`)),
      'page errors:',
      ...(diag.pageErrors.map((line) => `  ${line}`)),
      'body:',
      String(state?.text ?? ''),
    ];
    fs.writeFileSync(path.join(root, 'page-dump.txt'), lines.join('\n'));
    log(`页面正文（前 600 字）：\n${String(state?.text ?? '').slice(0, 600)}`);
    if (diag.console.length > 0) log(`页面控制台：${diag.console.slice(-5).join(' | ')}`);
    if (diag.capture) {
      const png = await diag.capture();
      fs.writeFileSync(path.join(root, 'page.png'), png);
      log(`截图：${path.join(root, 'page.png')}`);
    }
  } catch (error) {
    log(`页面取证失败：${error?.message ?? error}`);
  }
}

function readTail(file, lines) {
  try {
    const text = fs.readFileSync(file, 'utf8').trimEnd().split('\n');
    return text.slice(-lines).join('\n');
  } catch {
    return '';
  }
}

async function waitForHealth(port, timeoutMs, child) {
  const deadline = Date.now() + timeoutMs;
  let lastError = '';
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new SmokeFailure(`pi-bot 在 /health 200 之前就退出了（退出码 ${child.exitCode}）`);
    }
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(2000) });
      if (response.ok) return await response.json();
      lastError = `HTTP ${response.status}`;
    } catch (error) {
      lastError = error?.message ?? String(error);
    }
    await sleep(100);
  }
  throw new SmokeFailure(`/health 在 ${timeoutMs}ms 内没有变成 200（最后一次：${lastError}）`);
}

async function createBot(port) {
  const response = await fetch(`http://127.0.0.1:${port}/api/bots`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: BOT_NAME, model: `${PROVIDER_ID}/${MODEL_ID}` }),
  });
  const body = await response.text();
  if (!response.ok) throw new SmokeFailure(`创建 Bot 失败：HTTP ${response.status} ${body.slice(0, 200)}`);
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new SmokeFailure(`创建 Bot 的响应不是 JSON：${body.slice(0, 200)}`);
  }
  const id = parsed?.id ?? parsed?.bot?.id;
  if (!id) throw new SmokeFailure(`创建 Bot 的响应里没有 id：${body.slice(0, 200)}`);
  return id;
}

/** 浏览器里的一段：建页 → 等 #chat-input → 输入 + Enter → 轮询 smoke-ok。 */
async function driveBrowser(cdp, url, timeoutMs, diag) {
  const pageErrors = diag.pageErrors;
  const target = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const attached = await cdp.send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
  const sessionId = attached.sessionId;
  cdp.on((message) => {
    if (message.sessionId !== sessionId) return;
    if (message.method === 'Runtime.exceptionThrown') {
      const details = message.params?.exceptionDetails;
      pageErrors.push(details?.exception?.description ?? details?.text ?? 'unknown');
    }
    if (message.method === 'Runtime.consoleAPICalled') {
      const params = message.params ?? {};
      const text = (params.args ?? [])
        .map((arg) => arg.value ?? arg.description ?? arg.unserializableValue ?? '')
        .join(' ');
      if (text) diag.console.push(`${params.type}: ${text}`);
    }
  });
  await cdp.send('Page.enable', {}, sessionId);
  await cdp.send('Runtime.enable', {}, sessionId);

  const evaluate = async (expression) => {
    const result = await cdp.send(
      'Runtime.evaluate',
      { expression, returnByValue: true, awaitPromise: true },
      sessionId,
    );
    if (result.exceptionDetails) {
      throw new SmokeFailure(
        `页面里执行失败：${result.exceptionDetails.exception?.description ?? result.exceptionDetails.text}`,
      );
    }
    return result.result?.value;
  };

  const loaded = new Promise((resolve) => {
    const off = cdp.on((message) => {
      if (message.sessionId === sessionId && message.method === 'Page.loadEventFired') {
        off();
        resolve(true);
      }
    });
    void timeoutValue(15_000, false).then((value) => resolve(value));
  });
  await cdp.send('Page.navigate', { url }, sessionId);
  await loaded;

  const poll = async (check, budgetMs, what) => {
    const deadline = Date.now() + budgetMs;
    while (Date.now() < deadline) {
      if (pageErrors.length > 0) throw new SmokeFailure(`页面抛了未捕获异常：${pageErrors[0]}`);
      if (await check()) return true;
      await sleep(100);
    }
    if (pageErrors.length > 0) throw new SmokeFailure(`页面抛了未捕获异常：${pageErrors[0]}`);
    throw new SmokeFailure(`${what}（等了 ${budgetMs}ms）`);
  };

  diag.evaluate = evaluate;
  diag.capture = async () => {
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png' }, sessionId);
    return Buffer.from(shot.data, 'base64');
  };
  await poll(() => evaluate(`!!document.querySelector('#chat-input')`), 30_000, '页面上没有 #chat-input');

  // 输入框比「页面真的能用」早出现得多：bootstrap 之前它就在，那时打进去的字会被禁用的发送按钮挡住
  // （「还没有可用的模型」），会话还没建好时发出去的消息则会掉进 SSE 的空档 —— 实测 5 次里有 2 次助手回复
  // 已经落库（`pi.assistant` 那条在 runtime.db 里），页面却一直停在「正在生成回复…」：客户端在那个窗口里换过一次
  // EventSource，重连后的第一条 `connected` 被当成握手跳过，不补拉。人工操作不会踩（打字要几秒），机器会。
  // 就绪判据取「空会话文案」：它只会在 `transcriptView.kind === 'ready'` 之后渲染，也就是快照已经到手。
  await poll(
    () =>
      evaluate(`(() => {
        const button = document.querySelector('button[aria-label="发送"]');
        const text = document.body.innerText;
        return !!button && text.includes('还没有消息') && !text.includes('还没有可用的模型');
      })()`),
    30_000,
    '页面没有就绪（会话快照 / 模型列表还没回来）',
  );
  await sleep(300);

  const focused = await evaluate(
    `(() => { const el = document.querySelector('#chat-input'); el.focus(); return document.activeElement === el; })()`,
  );
  if (!focused) throw new SmokeFailure('#chat-input 拿不到焦点');

  // 发送按钮的 `disabled` 就是 Composer 里 `!hasContent` 的投影（modelsAvailable 为 false 时才另说，我们配了模型）：
  // 拿它当「React 到底收下了这段文字没有」的探针，比读 DOM 的 value 可靠 —— 受控组件的 DOM 值可以领先于 state。
  const sendDisabled = () =>
    evaluate(`(() => { const b = document.querySelector('button[aria-label="发送"]'); return b ? b.disabled : null; })()`);

  const text = 'ping';
  // 逐字符的真按键。`Input.insertText` 在本机 Chrome 上只改 textarea 的 DOM 值、不触发 React 的 onChange：
  // 受控组件的 state 仍是空串，Enter 进 submit() 时看不到内容，于是什么都不发（实测：输入框留着 ping，页面没有新消息）。
  for (const char of text) {
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', text: char, unmodifiedText: char, key: char }, sessionId);
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: char }, sessionId);
  }
  const waitEnabled = async (budgetMs) => {
    const deadline = Date.now() + budgetMs;
    while (Date.now() < deadline) {
      if ((await sendDisabled()) === false) return true;
      await sleep(50);
    }
    return false;
  };
  if (!(await waitEnabled(3000))) {
    // 退路：原生 setter + input 事件（受控组件的标准喂法），只在按键路径没喂进去时用。
    await evaluate(
      `(() => {
        const el = document.querySelector('#chat-input');
        const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
        setter.call(el, ${JSON.stringify(text)});
        el.dispatchEvent(new Event('input', { bubbles: true }));
        return el.value;
      })()`,
    );
  }
  if (!(await waitEnabled(2000))) {
    const typed = await evaluate(`document.querySelector('#chat-input').value`);
    throw new SmokeFailure(`输入框里是 ${JSON.stringify(typed)}，但发送按钮仍是禁用状态：React 状态没收下这次输入`);
  }
  const typed = await evaluate(`document.querySelector('#chat-input').value`);
  if (typed !== text) throw new SmokeFailure(`输入框里是 ${JSON.stringify(typed)}，不是 ${JSON.stringify(text)}`);
  const sentAt = Date.now();
  await cdp.send(
    'Input.dispatchKeyEvent',
    { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, text: '\r' },
    sessionId,
  );
  await cdp.send(
    'Input.dispatchKeyEvent',
    { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 },
    sessionId,
  );

  await poll(
    () => evaluate(`document.body.innerText.includes(${JSON.stringify(MARK)})`),
    timeoutMs,
    `发送后页面没有出现 ${MARK}`,
  );
  return { waitedMs: Date.now() - sentAt };
}

process.on('unhandledRejection', (reason) => {
  log(`未处理的 rejection：${reason?.stack ?? reason}`);
  process.exit(EXIT_FAIL);
});

main().catch((error) => {
  if (error instanceof SmokeFailure) log(`失败：${error.message}`);
  else log(`失败（未预期）：${error?.stack ?? error}`);
  process.exit(EXIT_FAIL);
});
