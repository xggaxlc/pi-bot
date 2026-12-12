import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

// sw/cdp.js 是经典 service worker 脚本（靠全局 chrome / extError），这里用 vm + 假 chrome 原样执行同一份文件，
// 验证「引用计数调试会话」的机制：抓包常驻 attach 期间，act 的 select/wait/click 步骤只是复用会话，
// 不会把抓包顶掉——这正是「常驻会话与批量操作不打架」的那条交叉用例。
const here = path.dirname(fileURLToPath(import.meta.url));
const extDir = path.join(here, '..', 'tools/browser-extension');

const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

type Call = { op: 'attach' | 'detach' | 'send'; tabId: number; method?: string };

type Cdp = {
  cdpAcquire(tabId: number, owner: string): Promise<void>;
  cdpRelease(tabId: number, owner: string): Promise<void>;
  cdpSend(tabId: number, method: string, params?: unknown): Promise<unknown>;
  cdpWithSession<T>(tabId: number, owner: string, task: () => Promise<T>): Promise<T>;
  cdpForceDetach(tabId: number): Promise<void>;
  cdpForgetTab(tabId: number): void;
  cdpHandleDetach(source: { tabId: number }, reason: string): void;
  cdpIsAttached(tabId: number): boolean;
  onCdpDetach(handler: (tabId: number, reason: string) => void): () => void;
  CDP_OWNER_INPUT: string;
  CDP_OWNER_NET: string;
  CDP_BUSY_MESSAGE: string;
};

function extError(code: string, message: string): Error & { code: string } {
  const error = new Error(message) as Error & { code: string };
  error.code = code;
  return error;
}

function fakeChrome(calls: Call[], options: { attachError?: string } = {}) {
  return {
    debugger: {
      attach: async (target: { tabId: number }) => {
        calls.push({ op: 'attach', tabId: target.tabId });
        if (options.attachError) throw new Error(options.attachError);
      },
      detach: async (target: { tabId: number }) => {
        calls.push({ op: 'detach', tabId: target.tabId });
      },
      sendCommand: async (target: { tabId: number }, method: string) => {
        calls.push({ op: 'send', tabId: target.tabId, method });
        return { ok: true };
      },
    },
  };
}

function loadCdp(chrome: unknown): Cdp {
  const sandbox: Record<string, unknown> = { chrome, extError, console };
  sandbox.globalThis = sandbox;
  // cdpForwardEvent 会转给抓包模块；本文件不测事件转发，给个空实现即可。
  sandbox.netHandleCdpEvent = () => {};
  vm.createContext(sandbox);
  const source = `${fs.readFileSync(path.join(extDir, 'sw/cdp.js'), 'utf8')}
;globalThis.__cdp = {
  cdpAcquire, cdpRelease, cdpSend, cdpWithSession, cdpForceDetach, cdpForgetTab,
  cdpHandleDetach, cdpIsAttached, onCdpDetach, CDP_OWNER_INPUT, CDP_OWNER_NET, CDP_BUSY_MESSAGE,
};`;
  vm.runInContext(source, sandbox, { filename: 'browser-extension/sw/cdp.js' });
  return sandbox.__cdp as Cdp;
}

const countOf = (calls: Call[], op: Call['op']) => calls.filter((call) => call.op === op).length;

test('cdp r19x: 抓包常驻时，browser_act 里的 select/wait 步骤复用同一会话，不把抓包顶掉', async () => {
  const calls: Call[] = [];
  const cdp = loadCdp(fakeChrome(calls));

  // 第一个 browser_network 调用：开始记录（常驻 attach）
  await cdp.cdpAcquire(7, cdp.CDP_OWNER_NET);
  assert.equal(countOf(calls, 'attach'), 1);

  // 批量操作：select（设值回读）→ wait（页面侧探测）→ click（真实鼠标），都走同一个 input 会话
  await cdp.cdpWithSession(7, cdp.CDP_OWNER_INPUT, async () => {
    await cdp.cdpSend(7, 'Runtime.evaluate', { expression: 'selectOption()' });
    await cdp.cdpSend(7, 'Runtime.evaluate', { expression: 'waitIdle()' });
    await cdp.cdpSend(7, 'Input.dispatchMouseEvent', { type: 'mousePressed' });
  });

  assert.equal(countOf(calls, 'attach'), 1, '整批操作只 attach 一次，不重复接管');
  assert.equal(countOf(calls, 'detach'), 0, '批量操作结束不许 detach（抓包还在用同一会话）');
  assert.equal(cdp.cdpIsAttached(7), true, '抓包会话仍然是连着的');

  // 抓包命令照常能用（详情要惰性拉 body）
  await cdp.cdpSend(7, 'Network.getResponseBody', { requestId: 'r1' });
  assert.equal(countOf(calls, 'send'), 4);

  // 只有最后一个使用者（抓包）释放时才真正 detach
  await cdp.cdpRelease(7, cdp.CDP_OWNER_NET);
  assert.equal(countOf(calls, 'detach'), 1);
  assert.equal(cdp.cdpIsAttached(7), false);
});

test('cdp r19a: 同一 owner 按次计数——两条并发 input 命令重叠时，先结束的那条不许拆掉会话', async () => {
  const calls: Call[] = [];
  const cdp = loadCdp(fakeChrome(calls));
  // 两条命令都用 'input'（点击/填写/截图都是这个 owner），重叠执行
  await cdp.cdpAcquire(9, cdp.CDP_OWNER_INPUT);
  await cdp.cdpAcquire(9, cdp.CDP_OWNER_INPUT);
  assert.equal(countOf(calls, 'attach'), 1, '同一标签页只 attach 一次');

  // 第一条命令结束：另一条 input 还在用 → 不许 detach（旧实现就是在这里把会话拆掉的）
  await cdp.cdpRelease(9, cdp.CDP_OWNER_INPUT);
  assert.equal(countOf(calls, 'detach'), 0, '还有一条 input 在跑，不许拆会话');
  assert.equal(cdp.cdpIsAttached(9), true);

  // 第二条命令结束：计数归零 → 才 detach
  await cdp.cdpRelease(9, cdp.CDP_OWNER_INPUT);
  assert.equal(countOf(calls, 'detach'), 1, '最后一个使用者释放才 detach');
  assert.equal(cdp.cdpIsAttached(9), false);
});

test('cdp r19a: 重叠的两个 cdpWithSession（同 owner）→ attach 一次，最后只 detach 一次', async () => {
  const calls: Call[] = [];
  const cdp = loadCdp(fakeChrome(calls));
  let releaseFirst: () => void = () => {};
  const first = cdp.cdpWithSession(7, cdp.CDP_OWNER_INPUT, async () => {
    await new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    await cdp.cdpSend(7, 'Input.dispatchMouseEvent', { type: 'mousePressed' });
    return 'first';
  });
  const second = cdp.cdpWithSession(7, cdp.CDP_OWNER_INPUT, async () => {
    await cdp.cdpSend(7, 'Input.insertText', { text: 'x' });
    return 'second';
  });
  assert.equal(await second, 'second');
  assert.deepEqual(
    calls.map((call) => call.op),
    ['attach', 'send'],
    '后开始先结束的那条 release 之后不能 detach（另一条还在用）',
  );
  assert.equal(cdp.cdpIsAttached(7), true);
  releaseFirst();
  assert.equal(await first, 'first');
  assert.deepEqual(calls.map((call) => call.op), ['attach', 'send', 'send', 'detach'], '整段只有一次 attach 一次 detach');
});

test('cdp r19x: 页面被开发者工具占用时给可读错误（debugger_busy）', async () => {
  const calls: Call[] = [];
  const cdp = loadCdp(fakeChrome(calls, { attachError: 'Another debugger is already attached to the tab with id: 7' }));
  await assert.rejects(
    () => cdp.cdpAcquire(7, cdp.CDP_OWNER_NET),
    (error: Error & { code?: string }) => {
      assert.equal(error.code, 'debugger_busy');
      assert.equal(error.message, cdp.CDP_BUSY_MESSAGE);
      return true;
    },
  );
  assert.equal(countOf(calls, 'detach'), 0, '接管失败不许顺手 detach 别人的会话');
});

test('cdp r19x: 没连上就发命令 → debugger_not_attached（提示先抓包或重试）', async () => {
  const cdp = loadCdp(fakeChrome([]));
  await assert.rejects(
    () => cdp.cdpSend(11, 'Runtime.evaluate', {}),
    (error: Error & { code?: string }) => {
      assert.equal(error.code, 'debugger_not_attached');
      assert.match(error.message, /调试通道还没连上/);
      return true;
    },
  );
});

test('cdp r19x: 会话消失（DevTools/tab 关闭/急停）都通知抓包钩子并清状态', async () => {
  const calls: Call[] = [];
  const cdp = loadCdp(fakeChrome(calls));
  const seen: Array<[number, string]> = [];
  const off = cdp.onCdpDetach((tabId, reason) => seen.push([tabId, reason]));

  await cdp.cdpAcquire(21, cdp.CDP_OWNER_NET);
  cdp.cdpHandleDetach({ tabId: 21 }, 'devtools');
  assert.deepEqual(seen, [[21, 'devtools']]);
  assert.equal(cdp.cdpIsAttached(21), false);

  await cdp.cdpAcquire(22, cdp.CDP_OWNER_NET);
  cdp.cdpForgetTab(22);
  assert.deepEqual(seen[1], [22, 'tab_closed']);

  await cdp.cdpAcquire(23, cdp.CDP_OWNER_NET);
  await cdp.cdpForceDetach(23);
  assert.equal(countOf(calls, 'detach'), 1, '急停要真 detach');
  assert.equal(cdp.cdpIsAttached(23), false);

  // 急停由调用方自己清状态（不广播），所以钩子只收到前面两次
  assert.equal(seen.length, 2);

  off();
  cdp.cdpHandleDetach({ tabId: 24 }, 'x');
  assert.equal(seen.length, 2, '取消订阅后不再回调');
});

test('cdp r19x: 调试会话只由 sw/cdp.js 直接 attach/detach，批量与抓包都走它', () => {
  const files = fs.readdirSync(path.join(extDir, 'sw')).filter((name) => name.endsWith('.js'));
  const raw = files
    .filter((name) => name !== 'cdp.js')
    .filter((name) => /chrome\.debugger\.(attach|detach)\s*\(/.test(fs.readFileSync(path.join(extDir, 'sw', name), 'utf8')));
  assert.deepEqual(raw, [], '除 sw/cdp.js 外不许裸 attach/detach（否则抓包会话会被顶掉）');

  const commands = fs.readFileSync(path.join(extDir, 'sw/commands.js'), 'utf8');
  assert.match(commands, /async function cmdAct\(/, '批量操作还在 commands.js 里');
  // act 的步骤复用单步工具语义：select/click/fill 都经 runtime.js 的 attachDebugger（= cdpAcquire）
  const runtime = fs.readFileSync(path.join(extDir, 'sw/runtime.js'), 'utf8');
  assert.match(runtime, /await cdpAcquire\(tabId, CDP_OWNER_INPUT\)/);
  assert.match(runtime, /await cdpRelease\(tabId, CDP_OWNER_INPUT\)/);
  const net = fs.readFileSync(path.join(extDir, 'sw/net.js'), 'utf8');
  assert.match(net, /await cdpAcquire\(tabId, NET_CDP_OWNER\)/);
  assert.equal(/chrome\.debugger\.detach\s*\(/.test(net), false, '抓包模块自己不许 detach');
});

// ---------------------------------------------------------------- #835：同标签页并发截图

type ShotApi = {
  cmdScreenshot: (params: Record<string, unknown>) => Promise<Record<string, unknown>>;
  cdpIsAttached: (tabId: number) => boolean;
};

/** 最小合法 PNG 头：cmdScreenshot 会从返回的 base64 里读宽高，不给数据会按 screenshot_failed 报错。 */
function tinyPngBase64(): string {
  const head = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(head, 0);
  head.writeUInt32BE(13, 8);
  head.write('IHDR', 12, 'ascii');
  head.writeUInt32BE(64, 16);
  head.writeUInt32BE(48, 20);
  head[24] = 8;
  head[25] = 6;
  return head.toString('base64');
}

/**
 * 跑真身 cmdScreenshot（logic.js + state.js + cdp.js + commands.js）。
 * attachDebugger/detachDebugger 按 runtime.js 的同一实现补上（cdpAcquire/cdpRelease 的 'input' owner）；
 * chrome.debugger.sendCommand 由 gates 控制先后（每次发送等对应闸门放行）。
 */
function loadScreenshot(gates: Array<Promise<void>>): ShotApi {
  const sources = ['lib/logic-fields.js', 'lib/logic-snapshot.js', 'lib/logic-interact.js', 'lib/logic.js', 'sw/state.js', 'sw/cdp.js', 'sw/commands.js']
    .map((rel) => fs.readFileSync(path.join(extDir, rel), 'utf8'))
    .join('\n;\n');
  let sendIndex = 0;
  const chrome = {
    debugger: {
      attach: async () => {},
      detach: async () => {},
      sendCommand: async () => {
        const gate = gates[sendIndex];
        sendIndex += 1;
        if (gate) await gate;
        return { data: tinyPngBase64() };
      },
    },
    storage: { session: { get: async () => ({}), set: async () => {}, remove: async () => {} } },
  };
  const sandbox: Record<string, unknown> = {
    console,
    chrome,
    netHandleCdpEvent: () => {},
    resolveTargetTab: async (params: Record<string, unknown>) => ({
      id: params.tabId,
      url: 'http://example.test/',
      active: true,
    }),
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(
    `${sources}
;async function attachDebugger(tabId) { await cdpAcquire(tabId, CDP_OWNER_INPUT); }
;async function detachDebugger(tabId) { await cdpRelease(tabId, CDP_OWNER_INPUT); }
;globalThis.__shot = { cmdScreenshot, cdpIsAttached };`,
    sandbox,
    { filename: 'browser-extension/sw/commands.js' },
  );
  return sandbox.__shot as ShotApi;
}

test('#835 同标签页并发截图：先完成的那张不许拆掉另一张还在用的会话（两张都成功）', async () => {
  let releaseFirst: () => void = () => {};
  let releaseSecond: () => void = () => {};
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const secondGate = new Promise<void>((resolve) => {
    releaseSecond = resolve;
  });
  const api = loadScreenshot([firstGate, secondGate]);

  const first = api.cmdScreenshot({ tabId: 3 });
  const second = api.cmdScreenshot({ tabId: 3 });
  await tick();
  assert.equal(api.cdpIsAttached(3), true, '两张截图共用一条调试会话');

  releaseFirst(); // 第一张完成
  const firstResult = await first;
  assert.equal(firstResult.mimeType, 'image/png');
  assert.equal(api.cdpIsAttached(3), true, '第一张完成时第二张还在截图：会话不许断开（旧实现这里就 detach 了）');

  releaseSecond();
  const secondResult = await second;
  assert.equal(secondResult.mimeType, 'image/png', '第二张必须能正常完成');
  assert.equal(api.cdpIsAttached(3), false, '两张都完成后才释放');
});
