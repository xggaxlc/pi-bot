/**
 * 真浏览器的测试入口（CDP over `--remote-debugging-pipe`）。
 *
 * 为什么走 pipe 不走 `--remote-debugging-port`：本机（以及不少 CI 容器）对浏览器进程的 `socket()` 有 seccomp 限制，
 * 监听端口直接 `CreatePlatformSocket() failed: Permission denied`。pipe 用继承的 fd3/fd4 传 CDP，不需要任何 socket；
 * 代价是页面只能用 `file://` 打开（浏览器连不出去，`fetch` 一律由测试注入的桩接管）。
 *
 * 协议：每条消息是一段 JSON，`\0` 结尾；命令带 `sessionId` 就是发给某个 target 的。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';

/** 常见位置里找 Chromium / Chrome；找不到返回 null（测试据此 skip）。 */
export function findChromium(): string | null {
  const candidates = [
    process.env.PI_BOT_TEST_CHROME,
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/snap/bin/chromium',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  ];
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) return candidate;
  }
  return null;
}

export interface CdpPage {
  sessionId: string;
  targetId: string;
  /** 求值并返回 `returnByValue` 的结果；`awaitPromise` 默认打开。 */
  evaluate<T = unknown>(expression: string, options?: { awaitPromise?: boolean }): Promise<T>;
  /** 在**每次导航前**注入的脚本（桩 `fetch` / `EventSource` 就靠它）。 */
  addInitScript(source: string): Promise<void>;
  navigate(url: string): Promise<void>;
  /** 等某个表达式为真（默认 10s）。 */
  waitFor(expression: string, timeoutMs?: number): Promise<void>;
  setViewport(width: number, height: number, mobile?: boolean): Promise<void>;
  screenshot(file: string): Promise<void>;
  /** 一段页内脚本的返回值（`Page.navigate` 之后的 document.readyState 等）。 */
  text(selector: string): Promise<string>;
}

export interface CdpBrowser {
  newPage(): Promise<CdpPage>;
  send(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<any>;
  /**
   * 订阅浏览器级事件（`Browser.downloadWillBegin` / `Browser.downloadProgress` 之类）。
   * 返回取消订阅的函数。回调自己抛错不会带崩 CDP 读循环。
   */
  on(method: string, handler: (params: any) => void): () => void;
  close(): Promise<void>;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function launchChromium(options: { userDataDir: string }): Promise<CdpBrowser> {
  const binary = findChromium();
  if (!binary) throw new Error('找不到 Chromium / Chrome：用 PI_BOT_TEST_CHROME 指定路径');
  const child: ChildProcess = spawn(
    binary,
    [
      '--headless=new',
      // CI 的 Ubuntu Chromium 默认语言偏好是 en-US（本机 mac 是 zh），而界面 locale 取自
      // `navigator.languages`——断言中文文案的用例（web-transfer-ui）在 CI 上会看到英文而红。
      // 这里把 UI 语言与 Accept-Language 都钉成 zh-CN，让 CI 与本地一致（全仓只有 web-transfer-ui 用它）。
      '--lang=zh-CN',
      '--accept-lang=zh-CN',
      '--no-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      // file:// 下的 ES module / 动态 import 需要它（打包产物是一堆相对路径的 chunk）。
      '--allow-file-access-from-files',
      '--remote-debugging-pipe',
      `--user-data-dir=${options.userDataDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--disable-background-networking',
      '--disable-sync',
      '--mute-audio',
      '--hide-scrollbars',
      'about:blank',
    ],
    { stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'] },
  );

  let buffer = '';
  let nextId = 1;
  const pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
  /** 事件订阅：方法名 → 回调。没有 `id` 的消息都是事件（响应一定带 `id`）。 */
  const listeners = new Map<string, Set<(params: any) => void>>();
  const stderr: string[] = [];
  // 给 CDP 写通道挂 error 监听：Chromium 退出后（或收尾阶段）再写入会拿到 EPIPE，
  // 没有 error 监听就会冒成未捕获异常 / 未处理的 'error' 事件，把正常收尾炸成 file-level 失败。
  // 真正的失败由 send() 自己 reject，这里只负责别让它逃出事件循环。
  const cdpInput = child.stdio[3]!;
  let cdpInputError: Error | null = null;
  cdpInput.on('error', (error: Error) => {
    cdpInputError = error;
  });
  child.stdio[4]!.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8');
    let index: number;
    while ((index = buffer.indexOf('\0')) >= 0) {
      const raw = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (!raw.trim()) continue;
      const message = JSON.parse(raw);
      if (!message.id) {
        if (typeof message.method !== 'string') continue;
        for (const handler of listeners.get(message.method) ?? []) {
          try {
            handler(message.params);
          } catch {
            // 监听器自己抛错不该让后面的消息读不下去
          }
        }
        continue;
      }
      const waiter = pending.get(message.id);
      if (!waiter) continue;
      pending.delete(message.id);
      if (message.error) waiter.reject(new Error(`${message.error.message ?? JSON.stringify(message.error)}`));
      else waiter.resolve(message.result);
    }
  });
  child.stderr!.on('data', (chunk: Buffer) => {
    const text = chunk.toString('utf8');
    stderr.push(text);
    if (stderr.length > 200) stderr.shift();
  });
  child.on('exit', (code) => {
    for (const [, waiter] of pending) waiter.reject(new Error(`Chromium 退出（code=${code}）：${stderr.join('').slice(-800)}`));
    pending.clear();
  });

  const send = (method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<any> =>
    new Promise((resolve, reject) => {
      if (cdpInputError) {
        reject(new Error(`Chromium CDP 通道已关闭（${cdpInputError.message}）`));
        return;
      }
      const id = nextId++;
      pending.set(id, { resolve, reject });
      try {
        cdpInput.write(`${JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })}\0`);
      } catch (error) {
        pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      setTimeout(() => {
        if (!pending.has(id)) return;
        pending.delete(id);
        reject(new Error(`CDP 超时：${method}`));
      }, 60_000).unref?.();
    });

  await send('Browser.getVersion');
  // 下载：导出用例要验「浏览器真的拿到了 zip、文件名对不对」。
  //
  // 判断依据是 **CDP 的下载事件**（`Browser.downloadWillBegin` / `Browser.downloadProgress`），
  // 不是去翻 `downloadPath` 目录：snap 版 chromium（Ubuntu 默认）有私有 `/tmp`，它写盘的位置与宿主看到的
  // `/tmp/...` 不是同一个地方，翻目录会永远空（实测 dev-vps）。事件里的 `suggestedFilename` / `bytesReceived` /
  // `state` 才是浏览器自己认账的产物，换机器、换文件系统都成立。
  const downloadDir = path.join(options.userDataDir, 'downloads');
  fs.mkdirSync(downloadDir, { recursive: true });
  await send('Browser.setDownloadBehavior', {
    behavior: 'allow',
    downloadPath: downloadDir,
    eventsEnabled: true,
  }).catch(() => {});

  const browser: CdpBrowser = {
    send,
    on(method, handler) {
      const handlers = listeners.get(method) ?? new Set();
      handlers.add(handler);
      listeners.set(method, handlers);
      return () => {
        handlers.delete(handler);
      };
    },
    async newPage(): Promise<CdpPage> {
      const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
      const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
      await send('Page.enable', {}, sessionId);
      await send('Runtime.enable', {}, sessionId);
      const page: CdpPage = {
        sessionId,
        targetId,
        async evaluate<T>(expression: string, evalOptions?: { awaitPromise?: boolean }): Promise<T> {
          const result = await send(
            'Runtime.evaluate',
            {
              expression,
              returnByValue: true,
              awaitPromise: evalOptions?.awaitPromise ?? true,
              userGesture: true,
            },
            sessionId,
          );
          if (result.exceptionDetails) {
            throw new Error(`页内脚本抛错：${result.exceptionDetails.exception?.description ?? result.exceptionDetails.text}`);
          }
          return result.result?.value as T;
        },
        async addInitScript(source: string) {
          await send('Page.addScriptToEvaluateOnNewDocument', { source }, sessionId);
        },
        async navigate(url: string) {
          await send('Page.navigate', { url }, sessionId);
        },
        async waitFor(expression: string, timeoutMs = 15_000) {
          const deadline = Date.now() + timeoutMs;
          while (Date.now() < deadline) {
            try {
              if (await page.evaluate<boolean>(`Boolean(${expression})`)) return;
            } catch {
              // 页面还在切换（执行上下文销毁）：继续等
            }
            await sleep(50);
          }
          const body = await page.evaluate<string>('document.body?.innerText?.slice(0, 1200) ?? ""').catch(() => '');
          throw new Error(`等待超时：${expression}\n页面文本：\n${body}`);
        },
        async setViewport(width: number, height: number, mobile = false) {
          await send(
            'Emulation.setDeviceMetricsOverride',
            { width, height, deviceScaleFactor: 2, mobile, screenWidth: width, screenHeight: height },
            sessionId,
          );
        },
        async screenshot(file: string) {
          const shot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false }, sessionId);
          fs.mkdirSync(path.dirname(file), { recursive: true });
          fs.writeFileSync(file, Buffer.from(shot.data, 'base64'));
        },
        async text(selector: string) {
          return await page.evaluate<string>(`document.querySelector(${JSON.stringify(selector)})?.innerText ?? ''`);
        },
      };
      return page;
    },
    async close() {
      await send('Browser.close').catch(() => {});
      // 等子进程真的退出再返回：调用方（test.after）随后会删 userDataDir，
      // 浏览器还在退出写盘时 rmSync 会偶发 ENOTEMPTY / EBUSY，把整份测试文件报成失败。
      await waitForChildExit(child, 5_000);
    },
  };
  return browser;
}

/** 给测试用的临时目录（放浏览器 profile / 截图，调用方负责删）。 */
export function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** 等 Chromium 子进程退出；超时先 SIGKILL，再等不到就放弃等待，避免收尾卡死。 */
function waitForChildExit(child: ChildProcess, timeoutMs: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    child.once('exit', finish);
    const killTimer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      setTimeout(finish, 1_000).unref?.();
    }, timeoutMs);
    killTimer.unref?.();
  });
}
