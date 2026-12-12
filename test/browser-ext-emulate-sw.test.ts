/**
 * 设备模拟的 SW 侧状态机（`tools/browser-extension/sw/emulate.js`）：
 *  - #843：同一条标签页上连续切换预设是**同一份**常驻模拟持有，不能每条命令都计数；
 *          reset 只释放这一份，调试会话必须真的 detach（否则永久留一条附着）。
 *  - #836：reset 的 CDP 命令失败时不许假装「已清除」：保留待清理记录与调试会话，明确回报可重试。
 *
 * 用 vm 跑真身（logic.js + state.js + cdp.js + emulate.js），chrome.debugger 用替身记录 attach/detach/sendCommand。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const here = path.dirname(fileURLToPath(import.meta.url));
const extDir = path.join(here, '..', 'tools/browser-extension');

type Call = { op: 'attach' | 'detach' | 'send'; tabId: number; method?: string };

type EmulateApi = {
  cmdEmulate: (params: Record<string, unknown>) => Promise<Record<string, unknown>>;
  emulateStore: Map<number, Record<string, unknown>>;
  emulateHeldTabs: Set<number>;
  cdpIsAttached: (tabId: number) => boolean;
  /** 注入 `cdpRelease` 失败（测「释放失败时记录不许先删」）。 */
  failRelease: (fail: boolean) => void;
};

function fakeChrome(calls: Call[], shouldFail: (method: string) => boolean = () => false) {
  return {
    debugger: {
      attach: async (target: { tabId: number }) => {
        calls.push({ op: 'attach', tabId: target.tabId });
      },
      detach: async (target: { tabId: number }) => {
        calls.push({ op: 'detach', tabId: target.tabId });
      },
      sendCommand: async (target: { tabId: number }, method: string) => {
        calls.push({ op: 'send', tabId: target.tabId, method });
        if (shouldFail(method)) throw new Error(`测试注入的 CDP 失败：${method}`);
        return {};
      },
    },
  };
}

function loadEmulate(chrome: unknown): EmulateApi {
  const sources = ['lib/logic-fields.js', 'lib/logic-snapshot.js', 'lib/logic-interact.js', 'lib/logic.js', 'sw/state.js', 'sw/cdp.js', 'sw/emulate.js']
    .map((rel) => fs.readFileSync(path.join(extDir, rel), 'utf8'))
    .join('\n;\n');
  const sandbox: Record<string, unknown> = {
    console,
    chrome,
    netHandleCdpEvent: () => {},
    // 只保留「点名 tabId 就返回它」的最小语义；emulate 的隔离校验不在本文件范围内。
    resolveTargetTab: async (params: Record<string, unknown>) => ({ id: params.tabId, active: true }),
    // 回读替身：模拟出来的视口固定为 iPhone 尺寸，稳定一次就返回（setTimeout 用微任务，测试不用真等 120ms）。
    runInPage: async () => ({
      innerWidth: 390,
      innerHeight: 844,
      devicePixelRatio: 3,
      hasTouch: true,
      userAgent: 'pi-bot-test-ua',
    }),
    pibextEmulateProbePage: function pibextEmulateProbePage() {
      return null;
    },
    setTimeout: (fn: () => void) => {
      void Promise.resolve().then(fn);
      return 0;
    },
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(
    `${sources}
;globalThis.__emulate = { cmdEmulate, emulateStore, emulateHeldTabs, cdpIsAttached };`,
    sandbox,
    { filename: 'browser-extension/sw/emulate.js' },
  );
  const api = sandbox.__emulate as EmulateApi;
  // `cdpRelease` 在 realm 里是全局函数声明（= globalThis 上的可写属性），这里换成一个可切换的壳，
  // 用来注入「释放失败」。真身照旧是 cdp.js 的实现，只在失败用例里拦一道。
  const realRelease = sandbox.cdpRelease as (tabId: number, owner: string) => Promise<unknown>;
  let releaseFails = false;
  sandbox.cdpRelease = (tabId: number, owner: string) =>
    releaseFails ? Promise.reject(new Error('测试注入：cdpRelease 失败')) : realRelease(tabId, owner);
  api.failRelease = (fail: boolean) => {
    releaseFails = fail;
  };
  return api;
}

const countOf = (calls: Call[], op: Call['op']) => calls.filter((call) => call.op === op).length;

test('#843 连切两次预设再 reset：只持有一份常驻会话，reset 后调试连接真的断开', async () => {
  const calls: Call[] = [];
  const api = loadEmulate(fakeChrome(calls));

  await api.cmdEmulate({ device: 'iphone-14', tabId: 5 });
  await api.cmdEmulate({ device: 'ipad', tabId: 5 });
  assert.equal(countOf(calls, 'attach'), 1, '同一标签页连续模拟只 attach 一次');
  assert.equal(api.emulateHeldTabs.size, 1, '常驻持有只记一份');
  assert.equal(api.cdpIsAttached(5), true);

  const reset = await api.cmdEmulate({ reset: true, tabId: 5 });
  assert.equal(reset.reset, true);
  assert.equal(countOf(calls, 'detach'), 1, 'reset 必须真的 detach（旧实现每条命令各计一次、reset 只减一次，永久留一条附着）');
  assert.equal(api.cdpIsAttached(5), false, '会话记录要清空');
  assert.equal(api.emulateHeldTabs.size, 0);
  assert.equal(api.emulateStore.size, 0);

  // reset 后还能重新模拟：证明连接没卡死、租约能重新取。
  const again = await api.cmdEmulate({ device: 'desktop-1280', tabId: 5 });
  assert.equal(again.emulated, true);
  assert.equal(countOf(calls, 'attach'), 2, '重新模拟要重新 attach 一次');
});

test('#836 reset 的 CDP 命令失败：保留待清理状态并明确可重试，第二次 reset 才清干净', async () => {
  const calls: Call[] = [];
  let failClear = false;
  const api = loadEmulate(fakeChrome(calls, (method) => failClear && method === 'Emulation.clearDeviceMetricsOverride'));

  await api.cmdEmulate({ device: 'iphone-14', tabId: 9 });
  assert.equal(api.cdpIsAttached(9), true);

  failClear = true;
  await assert.rejects(
    () => api.cmdEmulate({ reset: true, tabId: 9 }),
    (error: Error & { extCode?: string }) => {
      assert.equal(error.extCode, 'emulate_cleanup_failed', '清理失败要有独立错误码');
      assert.match(error.message, /只清理了一部分/);
      assert.match(error.message, /再次用 reset:true 重试/, '回执要告诉用户可重试');
      return true;
    },
  );
  // 关键：本地记录还在（带待清理标记）、调试会话没断、没有重复持有。
  assert.equal(api.emulateStore.get(9)?.cleanupPending, true, '失败要保留待清理记录');
  assert.equal(api.cdpIsAttached(9), true, '失败时不许释放会话（否则重试没有通道可用）');
  assert.equal(api.emulateHeldTabs.size, 1, '失败重试也不会把持有计数弄成两份');
  assert.equal(countOf(calls, 'detach'), 0);

  // 再来一次（这次 CDP 正常）→ 清干净。
  failClear = false;
  const retried = await api.cmdEmulate({ reset: true, tabId: 9 });
  assert.equal(retried.reset, true);
  assert.equal(api.emulateStore.size, 0, '重试成功后本地记录必须清空');
  assert.equal(api.emulateHeldTabs.size, 0);
  assert.equal(api.cdpIsAttached(9), false);
  assert.equal(countOf(calls, 'detach'), 1, '只在真正清干净时 detach 一次');
});

test('#843(P2) 释放调试会话失败：保留租约记录，下一次 reset 再释放（不是永久留一条附着）', async () => {
  // 归因（P2）：旧实现先把 tabId 从 emulateHeldTabs 删掉、再 await cdpRelease。
  // cdpRelease 抛错时集合里已经没它了，下次 reset 直接 `if (!has) return` → 调试会话永久附着。
  const calls: Call[] = [];
  const api = loadEmulate(fakeChrome(calls));

  await api.cmdEmulate({ device: 'iphone-14', tabId: 11 });
  assert.equal(api.emulateHeldTabs.size, 1);

  api.failRelease(true);
  await assert.rejects(
    () => api.cmdEmulate({ reset: true, tabId: 11 }),
    (error: Error & { extCode?: string }) => {
      assert.equal(error.extCode, 'emulate_release_failed', '释放失败要有独立错误码，不许假装已还原');
      assert.match(error.message, /保留记录/);
      return true;
    },
  );
  // 关键：租约记录还在 → 下一次 reset 会重试释放。
  assert.equal(api.emulateHeldTabs.size, 1, '释放失败时记录必须保留（旧实现这里已经是 0，永远不会再释放）');
  assert.equal(api.cdpIsAttached(11), true, 'detach 没成功，会话仍然附着');
  assert.equal(countOf(calls, 'detach'), 0);

  // 第二次 reset：这次释放正常 → 真的 detach 一次，记录清空。
  api.failRelease(false);
  const retried = await api.cmdEmulate({ reset: true, tabId: 11 });
  assert.equal(retried.reset, true);
  assert.equal(api.emulateHeldTabs.size, 0, '释放成功后记录才删');
  assert.equal(api.cdpIsAttached(11), false);
  assert.equal(countOf(calls, 'detach'), 1, '只在真正释放成功时 detach 一次');
});
