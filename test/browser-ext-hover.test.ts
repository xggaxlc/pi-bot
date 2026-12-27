/**
 * browser_hover / browser_act(hover) 回归：cmdHover 调 dispatchHover 时传的是 tab.id（数字），
 * 旧 dispatchHover(tab, x, y) 内部再取 tab.id 得到 undefined，chrome.debugger.attach({ tabId: undefined }) 直接抛错，
 * 导致悬停 100% 失败（而光标特效已经先动，看起来像执行了）。
 *
 * 这里用 vm 跑真身装配：logic + motion + cursor + state + task + cdp + runtime + page-probe + collector + commands，
 * 只替换「目标标签页归属判定」与「chrome.* 外部 API / 页面注入执行」，断言真实 attach/sendCommand/detach 的 tabId 与坐标。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const here = path.dirname(fileURLToPath(import.meta.url));
const extDir = path.join(here, '..', 'tools/browser-extension');

type DebuggerCall =
  | { op: 'attach'; tabId: number; version: string }
  | { op: 'detach'; tabId: number }
  | { op: 'send'; tabId: number; method: string; params: Record<string, unknown> };

type ScriptCall = { tabId: number; frameId: number | undefined; fnName: string; arg: unknown };

type HoverApi = {
  handleCommand: (cmd: { tool: string; params: Record<string, unknown> }) => Promise<Record<string, unknown>>;
  cdpIsAttached: (tabId: number) => boolean;
};

type HarnessOptions = {
  tab?: { id: number; url: string; active: boolean };
  /** uid -> 初始落盘的 locator */
  uids?: Record<string, Record<string, unknown>>;
  anchors?: Record<string, Record<string, unknown>>;
  generation?: number;
  /** locate 探针按调用顺序返回的结果（最后一次之后复用最后一项） */
  locateResults: Array<Record<string, unknown>>;
  /** 重锚时 requestContentSnapshot 返回的元素列表 */
  reanchorRows?: Array<Record<string, unknown>>;
  /** debugger.attach 抛错（模拟 tabId 非法或 DevTools 占用） */
  attachImpl?: (target: { tabId: number }) => Promise<void>;
};

function loadHover(options: HarnessOptions): {
  api: HoverApi;
  debuggerCalls: DebuggerCall[];
  scriptCalls: ScriptCall[];
  tabUpdates: Array<{ tabId: number; props: Record<string, unknown> }>;
  storageData: Map<string, unknown>;
} {
  const debuggerCalls: DebuggerCall[] = [];
  const scriptCalls: ScriptCall[] = [];
  const tabUpdates: Array<{ tabId: number; props: Record<string, unknown> }> = [];
  const storageData = new Map<string, unknown>();
  const tab = options.tab ?? { id: 42, url: 'https://example.test/page', active: true };

  storageData.set(`pibot:uidmap:${tab.id}`, {
    generation: options.generation ?? 1,
    uids: options.uids ?? {
      e3g1: { cssPath: '#old-btn', frameId: 0 },
    },
    anchors: options.anchors ?? {
      e3g1: { role: 'button', name: '提交订单', path: 'body > button', frameId: 0 },
    },
  });

  let locateCallIndex = 0;
  const chrome = {
    debugger: {
      attach: async (target: { tabId: number }, version: string) => {
        debuggerCalls.push({ op: 'attach', tabId: target.tabId, version });
        // 模拟真实 Chrome：tabId 非有限数字时 attach 直接拒绝
        if (typeof target.tabId !== 'number' || !Number.isFinite(target.tabId)) {
          throw new Error(`Invalid tabId: ${String(target.tabId)}`);
        }
        if (options.attachImpl) await options.attachImpl(target);
      },
      detach: async (target: { tabId: number }) => {
        debuggerCalls.push({ op: 'detach', tabId: target.tabId });
      },
      sendCommand: async (target: { tabId: number }, method: string, params: Record<string, unknown> = {}) => {
        debuggerCalls.push({ op: 'send', tabId: target.tabId, method, params });
        return {};
      },
    },
    storage: {
      session: {
        get: async (key: string | string[]) => {
          const keys = Array.isArray(key) ? key : [key];
          const out: Record<string, unknown> = {};
          for (const k of keys) {
            if (storageData.has(k)) out[k] = storageData.get(k);
          }
          return out;
        },
        set: async (obj: Record<string, unknown>) => {
          for (const [k, v] of Object.entries(obj)) storageData.set(k, v);
        },
        remove: async (key: string | string[]) => {
          for (const k of Array.isArray(key) ? key : [key]) storageData.delete(k);
        },
      },
    },
    tabs: {
      get: async (tabId: number) => ({ ...tab, id: tabId }),
      update: async (tabId: number, props: Record<string, unknown>) => {
        tabUpdates.push({ tabId, props });
        if (props.active === true) tab.active = true;
        return { ...tab, id: tabId };
      },
      sendMessage: async () => {
        const rows = options.reanchorRows ?? [];
        return { elements: rows, totalElements: rows.length };
      },
    },
    scripting: {
      executeScript: async (injection: { target: { tabId: number; frameIds?: number[] }; func: { name?: string }; args?: unknown[] }) => {
        const fnName = injection.func?.name || '';
        const frameId = injection.target.frameIds?.[0];
        const arg = injection.args?.[0];
        scriptCalls.push({ tabId: injection.target.tabId, frameId, fnName, arg });
        if (fnName === 'pibextLocatePage') {
          const result =
            options.locateResults[Math.min(locateCallIndex, options.locateResults.length - 1)] ?? { found: false };
          locateCallIndex += 1;
          return [{ result }];
        }
        if (fnName === 'pibextSnapshotPage') {
          const rows = options.reanchorRows ?? [];
          return [{ result: { elements: rows, totalElements: rows.length } }];
        }
        return [{ result: { ok: true } }];
      },
    },
  };

  const files = [
    'lib/logic-fields.js',
    'lib/logic-snapshot.js',
    'lib/logic-interact.js',
    'lib/logic.js',
    'lib/cursor-motion.js',
    'sw/cursor.js',
    'sw/state.js',
    'sw/task.js',
    'sw/cdp.js',
    'sw/runtime.js',
    'sw/page-probe.js',
    'content/collector.js',
    'sw/commands.js',
  ];
  const sandbox: Record<string, unknown> = {
    console,
    chrome,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    WebSocket: class FakeWebSocket {},
    netHandleCdpEvent: () => {},
    // 重锚单帧兜底直接走 requestContentSnapshot（上面 tabs.sendMessage 已提供），不依赖 DOM；
    // 其它跨模块页面函数若未加载到只作为标记引用，runInPage 替身不会调用它们。
    pibextSummaryPage: function pibextSummaryPage() {},
    pibextScrollIntoViewPage: function pibextScrollIntoViewPage() {},
    pibextWaitLoadPage: function pibextWaitLoadPage() {},
    pibextWaitDomSettledPage: function pibextWaitDomSettledPage() {},
    pibextFocusPage: function pibextFocusPage() {},
    pibextDropdownOptionsPage: function pibextDropdownOptionsPage() {},
    pibextApplySelectPage: function pibextApplySelectPage() {},
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  const sources = files.map((rel) => fs.readFileSync(path.join(extDir, rel), 'utf8')).join('\n;\n');
  vm.runInContext(
    `${sources}
;globalThis.__resolveTargetTab = async () => globalThis.__targetTab;
;globalThis.__api = { handleCommand, cdpIsAttached };`,
    Object.assign(sandbox, { __targetTab: tab }),
    { filename: 'browser-extension/sw/commands.js' },
  );
  // resolveTargetTab 在 groups.js（未加载）里定义，给 vm 上下文注入替身供 cmdHover/cmdAct 调用。
  vm.runInContext('resolveTargetTab = globalThis.__resolveTargetTab;', sandbox);

  return {
    api: sandbox.__api as HoverApi,
    debuggerCalls,
    scriptCalls,
    tabUpdates,
    storageData,
  };
}

function mouseMoves(h: ReturnType<typeof loadHover>) {
  return h.debuggerCalls.filter(
    (c): c is Extract<DebuggerCall, { op: 'send' }> => c.op === 'send' && c.method === 'Input.dispatchMouseEvent' && c.params.type === 'mouseMoved',
  );
}

test('browser_hover：cmdHover 把真实数字 tabId 传给 attach/sendCommand/detach，坐标用主 frame 视口 loc.x/loc.y（非 frameX/frameY）', async () => {
  const h = loadHover({
    tab: { id: 77, url: 'https://example.test/iframe', active: true },
    locateResults: [
      {
        found: true,
        // 模拟 iframe 内元素：x/y 已含父框架偏移（主 frame 视口坐标），frameX/frameY 是框架内坐标
        x: 230,
        y: 340,
        frameX: 130,
        frameY: 140,
        viewport: { width: 1200, height: 800 },
        covered: false,
      },
    ],
  });

  const result = await h.api.handleCommand({ tool: 'hover', params: { uid: 'e3g1', tabId: 77 } });
  assert.equal(result.hovered, true);
  assert.equal(result.uid, 'e3g1');
  assert.equal(result.reanchored, false);

  assert.deepEqual(
    h.debuggerCalls.map((c) => c.op),
    ['attach', 'send', 'detach'],
    '必须真实 attach → 派发 mouseMoved → detach',
  );
  for (const call of h.debuggerCalls) {
    assert.equal(typeof call.tabId, 'number', 'debugger 调用的 tabId 必须是数字，不能是 undefined');
    assert.equal(call.tabId, 77);
  }
  assert.deepEqual(mouseMoves(h).map((c) => ({ ...c.params })), [
    { type: 'mouseMoved', x: 230, y: 340, button: 'none' },
  ]);
  assert.equal(h.api.cdpIsAttached(77), false, '命令结束后调试会话已释放');
});

test('browser_act 的 hover 步骤：同样走真身 cmdHover/dispatchHover 并传对 tabId', async () => {
  const h = loadHover({
    tab: { id: 105, url: 'https://example.test/', active: false },
    locateResults: [{ found: true, x: 64, y: 88, frameX: 64, frameY: 88, viewport: { width: 1000, height: 700 } }],
  });

  const result = await h.api.handleCommand({
    tool: 'act',
    params: { steps: [{ action: 'hover', uid: 'e3g1' }], tabId: 105 },
  });
  const results = result.steps as Array<{ ok: boolean; action: string; result: { hovered?: boolean } }>;
  assert.equal(results.length, 1);
  assert.equal(results[0].ok, true, JSON.stringify(result));
  assert.equal(results[0].action, 'hover');
  assert.equal(results[0].result.hovered, true);

  assert.ok(h.tabUpdates.some((u) => u.tabId === 105 && u.props.active === true), '后台标签页悬停前先激活');
  for (const call of h.debuggerCalls) {
    assert.equal(call.tabId, 105);
  }
  assert.deepEqual(mouseMoves(h).map((c) => ({ ...c.params })), [{ type: 'mouseMoved', x: 64, y: 88, button: 'none' }]);
});

test('browser_hover 重锚分支：locateWithReanchor 换到新 locator 后同步 frameId（特效用新 frame，CDP 仍用新 loc.x/y）', async () => {
  // iframe frameId=5 内目标重锚：旧 locator frameId=0，重锚后 locator.frameId=5。
  // 若 cmdHover 不同步 locator = at.locator，moveCursorFx 会错误地走旧 frameId=0（最后一项 locate 虽在 frame 5，但特效 frame 错）。
  const h = loadHover({
    tab: { id: 9, url: 'https://example.test/reanchor', active: true },
    uids: { e3g1: { cssPath: '#removed-old-node', frameId: 0 } },
    anchors: { e3g1: { role: 'button', name: '提交订单', path: 'body > button.primary', frameId: 5 } },
    locateResults: [
      { found: false },
      {
        found: true,
        x: 410,
        y: 520,
        frameX: 60,
        frameY: 70,
        viewport: { width: 1280, height: 900 },
        covered: false,
      },
    ],
    reanchorRows: [
      {
        tag: 'button',
        role: 'button',
        text: '提交订单',
        locatorPath: 'body > button.primary',
      },
    ],
  });

  const result = await h.api.handleCommand({ tool: 'hover', params: { uid: 'e3g1', tabId: 9 } });
  assert.equal(result.hovered, true);
  assert.equal(result.reanchored, true, '应标记为已重锚');

  // 光标特效 moveCursorFx 应收到重锚后的 frameId=5，而不是初始 locator 的 frameId=0
  const cursorMoves = h.scriptCalls.filter((c) => c.fnName === 'pibextCursorMovePage');
  assert.ok(cursorMoves.length > 0, '重锚后应执行光标移动特效');
  assert.equal(cursorMoves[0].frameId, 5, 'moveCursorFx 必须用重锚后 locator.frameId');

  for (const call of h.debuggerCalls) {
    assert.equal(call.tabId, 9);
  }
  assert.deepEqual(mouseMoves(h).map((c) => ({ ...c.params })), [
    { type: 'mouseMoved', x: 410, y: 520, button: 'none' },
  ]);
});

test('browser_hover 失败兜底：定位不到或调试通道 attach 失败时不谎报 hovered:true', async () => {
  const missing = loadHover({
    locateResults: [{ found: false }],
    reanchorRows: [],
  });
  await assert.rejects(
    () => missing.api.handleCommand({ tool: 'hover', params: { uid: 'e3g1' } }),
    (err: Error & { extCode?: string }) => {
      assert.equal(err.extCode, 'stale_uid');
      return true;
    },
  );
  assert.equal(mouseMoves(missing).length, 0, '找不到元素时不发 mouseMoved');

  const attachFail = loadHover({
    locateResults: [{ found: true, x: 10, y: 20, frameX: 10, frameY: 20 }],
    attachImpl: async () => {
      throw new Error('Another debugger is already attached');
    },
  });
  await assert.rejects(() => attachFail.api.handleCommand({ tool: 'hover', params: { uid: 'e3g1' } }));
  assert.equal(mouseMoves(attachFail).length, 0);
});
