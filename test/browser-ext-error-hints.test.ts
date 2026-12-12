import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

// 两条「事实正确、但模型不知道下一步该干嘛」的失败回执：
//  1) browser_navigate 导航超时 —— uid 作废失败这条事实不能被超时错误盖住。成功回执由平台按
//     uidInvalidation 字段渲染（见 test/browser-ext-nav-receipt.test.ts），失败路径只有 message
//     会到模型眼前，所以必须在错误正文里说清「旧 uid 没作废」。
//  2) browser_select 读到 0 个可见选项 —— 补一句「可能不是原生 select」+ 下一步（点开 → browser_find
//     → browser_click），避免模型对着同一个控件反复重试。
// 口径同 browser-ext-nav-wait.test.ts：vm 跑真身 lib/logic.js + sw/commands.js，只把 chrome.* 与
// 跨模块函数替身化；断言的是**要发出去的错误正文**（平台侧原样展示给模型）。
const here = path.dirname(fileURLToPath(import.meta.url));
const extDir = path.join(here, '..', 'tools/browser-extension');

type CmdResult = Record<string, unknown>;
type ExtensionError = { extCode?: string; message?: string };

type Options = {
  /** 每次 invalidateUidMapForNavigation 的返回值（按调用顺序取，用尽后复用最后一项）。 */
  invalidateResults?: boolean[];
  /** navWaitReady 的就绪判定（默认就绪）。 */
  navReady?: Record<string, unknown>;
  /** 工作标签页存在与否：false 走「新建标签页」分支。 */
  hasWorkTab?: boolean;
  /** 选择框探测结果（pibextSelectInfoPage 的返回）。 */
  selectInfo?: Record<string, unknown>;
  /** 自定义下拉点开后读到的选项（pibextDropdownOptionsPage 的返回）。 */
  dropdownOptions?: Record<string, unknown>;
};

type Harness = {
  cmdNavigate: (params: Record<string, unknown>) => Promise<CmdResult>;
  cmdSelect: (params: Record<string, unknown>) => Promise<CmdResult>;
  /** 导航作废 uid 映射被调了几次（存储失败时会重试一次）。 */
  invalidations: () => number;
};

const extErrorOf = (code: string, message: string) => Object.assign(new Error(message), { extCode: code });

function loadCommands(opts: Options = {}): Harness {
  const tab = { id: 7, url: 'https://a.test/old', groupId: 3, active: true, status: 'complete' };
  const invalidateResults = opts.invalidateResults ?? [true];
  let invalidations = 0;
  // commands.js 把页面内函数当「标记」传给 runInPage：替身按同一个引用分派，不跑真页面代码。
  const pageFns = {
    locate: () => null,
    selectInfo: () => null,
    dropdownOptions: () => null,
    navProbe: () => null,
  };
  const chrome = {
    tabs: {
      create: async (props: { url?: string }) => ({ id: 9, url: props?.url ?? '', groupId: 3, active: false }),
      update: async (id: number, props?: { url?: string }) => ({ id, url: props?.url ?? tab.url, groupId: 3 }),
      get: async (id: number) => ({ id, url: tab.url, groupId: 3, status: 'complete' }),
    },
    webNavigation: { onCommitted: { addListener: () => {}, removeListener: () => {} } },
  };
  const runInPage = async (_tabId: number, func: unknown) => {
    if (func === pageFns.selectInfo) return opts.selectInfo ?? { found: false };
    if (func === pageFns.locate) {
      return {
        found: true,
        rect: { left: 10, top: 10, right: 110, bottom: 30, width: 100, height: 20 },
        viewport: { width: 800, height: 600 },
        x: 60,
        y: 20,
      };
    }
    if (func === pageFns.dropdownOptions) return opts.dropdownOptions ?? { found: true, options: [] };
    return null;
  };
  const sandbox: Record<string, unknown> = {
    URL,
    console,
    chrome,
    currentTask: null,
    extError: extErrorOf,
    scopeOf: () => 'scope-smoke',
    getValidWorkTab: async () => (opts.hasWorkTab === false ? null : tab),
    ensureTabInWorkGroup: async () => 3,
    setWorkTabRecord: async () => {},
    invalidateUidMapForNavigation: async () => {
      const value = invalidateResults[Math.min(invalidations, invalidateResults.length - 1)]!;
      invalidations += 1;
      return value;
    },
    runInPage,
    pibextNavProbePage: pageFns.navProbe,
    pibextLocatePage: pageFns.locate,
    pibextSelectInfoPage: pageFns.selectInfo,
    pibextDropdownOptionsPage: pageFns.dropdownOptions,
    pibextScrollIntoViewPage: () => null,
    sleepCancellable: async () => {},
    moveCursorFx: async () => {},
    dispatchClick: async () => {},
    navWaitReady: async () => opts.navReady ?? { ready: true, reason: 'rendered', waitedMs: 5 },
    navIsBlankUrl: () => false,
    navUrlMatches: () => true,
    resolveTargetTab: async () => tab,
    // 真 resolveLocator 走 state.js 的 getLocator：这里给一条现成映射，重锚逻辑保持真身。
    getLocator: async () => ({ cssPath: '#dropdown', frameId: 0, reanchored: false }),
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  // 纯逻辑已按职责拆成 4 个文件：装载顺序与 sw.js / manifest.json 的装配顺序一致，合并成同一份 BrowserExtLogic。
  for (const file of ['lib/logic-fields.js', 'lib/logic-snapshot.js', 'lib/logic-interact.js', 'lib/logic.js']) {
    vm.runInContext(fs.readFileSync(path.join(extDir, file), 'utf8'), sandbox, { filename: `browser-extension/${file}` });
  }
  // commands.js 里的 L.* 就是真身纯逻辑的命名空间。
  sandbox.L = sandbox.BrowserExtLogic;
  const commands = fs.readFileSync(path.join(extDir, 'sw/commands.js'), 'utf8');
  vm.runInContext(`${commands}\n;globalThis.__cmd = { cmdNavigate, cmdSelect };`, sandbox, {
    filename: 'browser-extension/sw/commands.js',
  });
  const mod = sandbox.__cmd as { cmdNavigate: Harness['cmdNavigate']; cmdSelect: Harness['cmdSelect'] };
  return { cmdNavigate: mod.cmdNavigate, cmdSelect: mod.cmdSelect, invalidations: () => invalidations };
}

/** 取扩展抛出的错误（断言 extCode 与正文都靠它）。 */
async function rejectOf(run: () => Promise<unknown>): Promise<ExtensionError> {
  try {
    await run();
  } catch (err) {
    return err as ExtensionError;
  }
  throw new Error('本该抛错却成功返回了');
}

const TIMEOUT_READY = { ready: false, reason: 'document_loading', waitedMs: 3200 };

// ------------------------------------------------------------------ 1) 导航超时保留「uid 没作废」

test('navigate 超时：uid 没能作废时，错误正文必须点明「没作废 + 重新取快照」', async () => {
  const h = loadCommands({ invalidateResults: [false], navReady: TIMEOUT_READY });
  // 存储两次都写不进去（首调 + 重试一次），才如实报 failed。
  const err = await rejectOf(() => h.cmdNavigate({ url: 'https://a.test/slow' }));
  assert.equal(err.extCode, 'timeout', '错误码保持原有的超时语义');
  assert.match(err.message ?? '', /页面还没渲染出任何元素：目标文档还在加载/, '超时原因不能被吞掉');
  assert.match(err.message ?? '', /旧快照的 uid 没能作废/, '作废失败这条事实不能被超时盖住');
  assert.match(err.message ?? '', /请重新取快照/);
  assert.equal(h.invalidations(), 2, '写不进去会重试一次，重试也失败才这么说');
});

test('navigate 超时：uid 已正常作废时不加这句（避免噪音）', async () => {
  const h = loadCommands({ invalidateResults: [true], navReady: TIMEOUT_READY });
  const err = await rejectOf(() => h.cmdNavigate({ url: 'https://a.test/slow' }));
  assert.equal(err.extCode, 'timeout');
  assert.match(err.message ?? '', /页面还没渲染出任何元素：目标文档还在加载/, '超时原因照旧');
  assert.equal((err.message ?? '').includes('没能作废'), false, '作废成功了就不该出现这句');
  assert.equal(h.invalidations(), 1);
});

test('navigate 超时：新建标签页没有旧 uid 可作废，同样不许出现这句', async () => {
  const h = loadCommands({ hasWorkTab: false, navReady: TIMEOUT_READY });
  const err = await rejectOf(() => h.cmdNavigate({ url: 'https://a.test/fresh' }));
  assert.equal(err.extCode, 'timeout');
  assert.equal((err.message ?? '').includes('没能作废'), false, '新建页不存在旧快照，别报假事实');
  assert.equal(h.invalidations(), 0, '新建标签页不走作废流程');
});

// ------------------------------------------------------------------ 2) 读到 0 个可见选项的指引

test('select 自定义下拉读到 0 个可见选项：给出「可能不是原生 select」+ 点开/find/click 的下一步', async () => {
  // Google 那类控件：div + role=combobox，收起时 info.options 一定为空（只有原生 select 才填 options），
  // 点开也读不到 role=option —— 这正是实测里模型反复重试的那种回执。
  const h = loadCommands({
    selectInfo: {
      found: true,
      tag: 'div',
      role: 'combobox',
      hasPopup: 'listbox',
      multiple: false,
      disabled: false,
      options: [],
      displayValue: '请选择城市',
    },
    dropdownOptions: { found: true, options: [], displayValue: '请选择城市', offsetX: 0, offsetY: 0 },
  });
  const err = await rejectOf(() => h.cmdSelect({ uid: 'e1g2', label: '北京' }));
  assert.equal(err.extCode, 'option_not_found');
  assert.match(err.message ?? '', /没有找到 标签「北京」 对应的选项/);
  assert.match(
    err.message ?? '',
    /该控件可能不是原生 select；可以点开后再用 browser_find 定位选项、browser_click 选择。/,
    '0 个可见选项时补的指引要原样带出',
  );
});

test('select 原生控件但一个 option 都没有：同样补这句', async () => {
  const h = loadCommands({
    selectInfo: {
      found: true,
      tag: 'select',
      role: 'combobox',
      multiple: false,
      disabled: false,
      options: [],
      value: '',
      selectedIndex: -1,
      displayValue: '',
    },
  });
  const err = await rejectOf(() => h.cmdSelect({ uid: 'e1g1', index: 0 }));
  assert.equal(err.extCode, 'option_out_of_range');
  assert.match(err.message ?? '', /该控件可能不是原生 select/);
});

test('select 有选项只是不匹配：保持原文案，不带这句指引', async () => {
  const h = loadCommands({
    selectInfo: {
      found: true,
      tag: 'select',
      role: 'combobox',
      multiple: false,
      disabled: false,
      options: [
        { index: 0, label: '北京', value: 'bj' },
        { index: 1, label: '上海', value: 'sh' },
      ],
      value: 'bj',
      selectedIndex: 0,
      displayValue: '北京',
    },
  });
  const err = await rejectOf(() => h.cmdSelect({ uid: 'e1g1', label: '广州' }));
  assert.equal(err.extCode, 'option_not_found');
  // 逐字比对：有选项时不许多一个字（负对照：把指引加到所有失败分支，这条就红）。
  assert.equal(
    err.message,
    '没有找到 标签「广州」 对应的选项，未选中。当前可见选项：「北京」(value=bj)、「上海」(value=sh)（共 2 个）',
  );
});
