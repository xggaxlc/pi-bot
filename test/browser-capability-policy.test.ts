/**
 * 第 21 轮：浏览器能力的**通用开关**与**三档风险标注**。
 *
 * 这一轮只有**一个**开关：`browser.revealSensitive`（显示完整敏感信息），默认关闭。为什么不做「允许重放」这类
 * 第二个开关：Bot 拿到明文 Cookie / Authorization 之后，**不需要**平台提供重放工具 —— 它可以在自己那台机器上
 * 用 curl / node / python 直接构造并发出请求。所以门禁只有一条：要不要把凭据明文交出去。
 *
 * 本文件盯四件事：
 *   1. 开关默认关闭、走既有设置机制、改完下一次调用就生效；
 *   2. 关闭时抓包输出（列表 / 详情 / HAR）里搜不到测试用的假凭据串；打开时才原样出现，且结果里明说是明文；
 *   3. 三档标注（只读 / 写操作 / 高危）与工具描述前缀、审批固定行；
 *   4. 静态底线：仓库里不存在读 cookie 库的调用（`Network.getAllCookies` / `Storage.getCookies`）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import { importWeb } from './helpers/web.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');

// `src/config.ts` 在 import 期读环境，先给它一个临时数据目录（同 browser-ext-network-tools.test.ts）。
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-browser-capability-'));
process.env.PI_BOT_DATA = dataDir;

const { createBrowserExtPlugin } = await import('../src/plugins/browser-ext.js');
const { SETTINGS, getSpec, resolveSettings, writeGlobalSettings } = await import('../src/domain/settings.js');
const { isBrowserCapabilityEnabled } = await import('../src/domain/browser-capability.js');
const { summarizeBrowserActSteps } = await import('../src/runtime/browser-approval.js');
const {
  BROWSER_CAPABILITIES,
  BROWSER_RISK_LABEL,
  BROWSER_RISK_TAG,
  BROWSER_TOOL_RISK,
  BROWSER_WRITE_APPROVAL_NOTE,
  BROWSER_SENSITIVE_NOTICE,
  BROWSER_HAR_PLAINTEXT_WARNING,
  browserApprovalNoteFor,
  browserToolsOfTier,
} = await import('../src/contracts/browser-capability.js');

after(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
});

type Call = { tool: string; params: Record<string, unknown> };

/** 只把「扩展中继」替换成脚本化回执：工具自身的参数处理与文案格式化照真跑。 */
function buildPlugin(result: Record<string, unknown>, calls: Call[] = []) {
  const services = {
    browserExtCall: async (input: { tool: string; params: Record<string, unknown> }) => {
      calls.push({ tool: input.tool, params: input.params });
      return { ok: true as const, assetId: 'asset_test', label: '测试浏览器', result };
    },
  };
  return createBrowserExtPlugin(services as never);
}

function toolOf(plugin: ReturnType<typeof buildPlugin>, name: string) {
  const tool = plugin.tools?.find((entry) => entry.name === name);
  assert.ok(tool, `插件里应该有 ${name}`);
  return tool!;
}

function textOf(result: { output: Array<{ type: string; text?: string }> }): string {
  return result.output
    .filter((block) => block.type === 'text')
    .map((block) => block.text ?? '')
    .join('\n');
}

const api = { conversationId: 'dm:policy' } as never;

// ---------------------------------------------------------------- 开关本身

test('只有一个浏览器开关：browser.revealSensitive 默认关闭、全局生效、走既有设置注册表', () => {
  const specs = SETTINGS.filter((spec) => spec.key.startsWith('browser.'));
  assert.deepEqual(
    specs.map((spec) => spec.key),
    ['browser.revealSensitive'],
    '只做这一个通用开关；不要加第二个（真正的门禁是「要不要把凭据明文交出去」）',
  );
  const spec = getSpec('browser.revealSensitive')!;
  assert.equal(spec.type, 'boolean');
  assert.equal(spec.default, false, '默认必须是关闭');
  assert.equal(spec.overridable, false, '实例级口径，不允许单 Bot 覆盖出「用户以为关了其实开着」的分叉');
  assert.equal(spec.group, 'browser');
  assert.equal(resolveSettings().values['browser.revealSensitive'], false);

  // 文案要点：说清后果、切换范围与建议，不写「开发者工具默认怎样」这种对比句。
  for (const must of ['[已隐藏]', '对话记录', '重发', '无法撤回', '用完立刻关掉']) {
    assert.ok(spec.hint.includes(must), `设置项说明里少了「${must}」：${spec.hint}`);
  }
  assert.equal(spec.hint.includes('开发者工具'), false, `不要写对比句：${spec.hint}`);

  // 契约里的分点说明同样要讲清后果（设置页正文用它）。
  const capability = BROWSER_CAPABILITIES[0]!;
  assert.equal(capability.setting, 'browser.revealSensitive');
  const lines = capability.lines.join('\n');
  for (const must of ['登录态', '重发', '无法撤回', '用完立刻关掉', '[已隐藏]']) {
    assert.ok(lines.includes(must), `开关说明里少了「${must}」：${lines}`);
  }
});

test('能力判定：默认关闭；脏值不算开；写入设置后下一次调用就换口径（不需要重启）', () => {
  assert.equal(isBrowserCapabilityEnabled('revealSensitive'), false);
  assert.equal(
    isBrowserCapabilityEnabled('revealSensitive', { 'browser.revealSensitive': 'true' as never }),
    false,
    '只认布尔 true，字符串脏值按关闭处理',
  );
  assert.equal(isBrowserCapabilityEnabled('revealSensitive', { 'browser.revealSensitive': undefined }), false);

  writeGlobalSettings({ 'browser.revealSensitive': true });
  assert.equal(isBrowserCapabilityEnabled('revealSensitive'), true, '写进 settings.yaml 后立刻判定为开');
  writeGlobalSettings({ 'browser.revealSensitive': false });
  assert.equal(isBrowserCapabilityEnabled('revealSensitive'), false, '关回去也立刻生效');
});

// ---------------------------------------------------------------- 抓包输出（关闭 / 打开）

const HIDDEN_NETWORK_RESULT = {
  tabId: 42,
  url: 'https://app.test/',
  started: false,
  total: 1,
  capacity: 500,
  matched: 1,
  newestSeq: 1,
  items: [
    {
      seq: 1,
      method: 'GET',
      url: 'https://app.test/api/items?token=[已隐藏]&page=2',
      status: 200,
      type: 'xhr',
      durationMs: 12,
      failed: '',
    },
  ],
};

test('开关关闭（默认）：列表与详情带「已隐藏」口径行，且开关状态随调用下发', async () => {
  const calls: Call[] = [];
  const listPlugin = buildPlugin(HIDDEN_NETWORK_RESULT, calls);
  const listText = textOf(await toolOf(listPlugin, 'browser_network').execute({}, api, {} as never));
  assert.equal(calls[0]!.params.revealSensitive, false, '关闭时下行参数必须是 false');
  assert.match(listText, /敏感信息：已隐藏/, '结果里要有一行当前口径');
  assert.match(listText, /设置 → 浏览器/);

  const detailPlugin = buildPlugin(
    {
      seq: 1,
      method: 'GET',
      url: 'https://app.test/api/items?token=[已隐藏]',
      status: 200,
      type: 'xhr',
      requestHeaders: [
        { name: 'content-type', value: 'application/json' },
        { name: 'authorization', value: '[已隐藏]' },
      ],
      responseHeaders: [
        { name: 'set-cookie', value: '[已隐藏]' },
        { name: 'set-cookie', value: '[已隐藏]' },
      ],
    },
    calls,
  );
  const detailText = textOf(await toolOf(detailPlugin, 'browser_network_detail').execute({ seq: 1 }, api, {} as never));
  assert.equal(calls[1]!.params.revealSensitive, false);
  assert.equal((detailText.match(/set-cookie: \[已隐藏\]/g) ?? []).length, 2, '多条 Set-Cookie 各占一行、值都打码');
  assert.match(detailText, /敏感信息：已隐藏/);
});

test('开关打开：下行参数是 true，结果明说「明文」，HAR 落盘带「请勿分享」', async () => {
  writeGlobalSettings({ 'browser.revealSensitive': true });
  try {
    const calls: Call[] = [];
    const listPlugin = buildPlugin(HIDDEN_NETWORK_RESULT, calls);
    const listText = textOf(await toolOf(listPlugin, 'browser_network').execute({}, api, {} as never));
    assert.equal(calls[0]!.params.revealSensitive, true, '打开后下行参数必须是 true');
    assert.match(listText, /敏感信息：明文/);
    assert.match(listText, /无法撤回/);

    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-browser-har-'));
    try {
      const harPlugin = buildPlugin(
        {
          tabId: 42,
          entries: 1,
          har: { log: { version: '1.2', creator: { name: 'pi-bot browser extension', version: '1' }, entries: [] } },
        },
        calls,
      );
      const harText = textOf(await toolOf(harPlugin, 'browser_har').execute({}, { ...api, env: fakeEnv(workspace) } as never, {} as never));
      assert.equal(calls[0]!.params.revealSensitive, true);
      assert.ok(harText.includes(BROWSER_HAR_PLAINTEXT_WARNING), `HAR 提示里少了「${BROWSER_HAR_PLAINTEXT_WARNING}」：${harText}`);
      assert.match(harText, /敏感信息：明文/);
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  } finally {
    writeGlobalSettings({ 'browser.revealSensitive': false });
  }
});

/** 工作区文件系统的替身：只实现 HAR 落盘用到的几个方法。 */
function fakeEnv(root: string) {
  return {
    id: 'test:fs',
    cwd: root,
    absolutePath: async (target: string) => ({ ok: true as const, value: path.resolve(root, target) }),
    joinPath: async (parts: string[]) => ({ ok: true as const, value: path.join(...parts) }),
    createDir: async (target: string) => {
      fs.mkdirSync(target, { recursive: true });
      return { ok: true as const, value: undefined };
    },
    writeFile: async (target: string, content: string) => {
      fs.writeFileSync(target, content, 'utf8');
      return { ok: true as const, value: undefined };
    },
    listDir: async () => ({ ok: true as const, value: [] }),
    remove: async () => ({ ok: true as const, value: undefined }),
  };
}

// ---------------------------------------------------------------- 三档标注

test('三档齐全：三个档位各自有工具，注册表里的每个浏览器工具都有档位', () => {
  const plugin = buildPlugin({});
  const registered = (plugin.tools ?? []).map((tool) => tool.name).filter((name) => name.startsWith('browser_'));
  assert.ok(registered.length >= 17, `注册的浏览器工具只有 ${registered.length} 个`);

  for (const name of registered) {
    assert.ok(BROWSER_TOOL_RISK[name], `${name} 没有风险档`);
  }
  assert.deepEqual(browserToolsOfTier('dangerous'), ['browser_replay_request', 'browser_eval']);
  for (const name of browserToolsOfTier('dangerous')) {
    assert.equal(registered.includes(name), false, `${name} 是高危占位，本轮不应该注册`);
  }
  // 只读 / 写操作 两档都要有工具，且互不重叠
  const read = browserToolsOfTier('read');
  const write = browserToolsOfTier('write');
  assert.ok(read.length >= 8);
  assert.ok(write.length >= 8);
  assert.deepEqual(read.filter((name) => write.includes(name)), []);
  assert.equal(read.length + write.length, registered.length, '已注册的工具必须恰好落在只读或写操作一档');
  assert.deepEqual(Object.keys(BROWSER_RISK_LABEL), ['read', 'write', 'dangerous']);
  assert.deepEqual(BROWSER_RISK_TAG, { read: '〔只读〕', write: '〔写操作〕', dangerous: '〔高危〕' });
});

test('写操作审批卡固定行：写操作有、只读没有；browser_act 批量另说整批步数', () => {
  assert.equal(BROWSER_WRITE_APPROVAL_NOTE, '这会改变页面状态');
  for (const name of browserToolsOfTier('write')) {
    assert.equal(browserApprovalNoteFor(name), BROWSER_WRITE_APPROVAL_NOTE, `${name} 是写操作，审批卡要有固定行`);
  }
  for (const name of browserToolsOfTier('read')) {
    assert.equal(browserApprovalNoteFor(name), '', `${name} 是只读，不该有写操作风险行`);
  }

  const summary = summarizeBrowserActSteps([{ action: 'click' }, { action: 'fill' }, { action: 'click' }]);
  assert.match(summary, /批量操作 3 步：点击×2、填写/);
  assert.match(summary, /整批共 3 步，都会改变页面状态/, `批量审批要另说整批后果：${summary}`);
  assert.match(summary, /\n/, '整批那句要单独一行');
});

test('每个浏览器工具的描述都带风险前缀、单行、≤90 字', () => {
  const plugin = buildPlugin({});
  const tools = (plugin.tools ?? []).filter((tool) => tool.name.startsWith('browser_'));
  for (const tool of tools) {
    const tier = BROWSER_TOOL_RISK[tool.name]!;
    const description = tool.description ?? '';
    assert.ok(description.startsWith(BROWSER_RISK_TAG[tier]), `${tool.name} 的描述没带 ${BROWSER_RISK_TAG[tier]}：${description}`);
    assert.equal(description.includes('\n'), false, `${tool.name} 的描述要单行`);
    const length = Array.from(description).length;
    assert.ok(length <= 90, `${tool.name} 的描述 ${length} 字，超过 90`);
  }
});

// ---------------------------------------------------------------- 静态底线

/** 去掉注释（`//` 与 `/* *\/`）：注释里写了「绝不调用 getAllCookies」不算调用。 */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

test('静态断言：仓库里不存在读 cookie 库的调用（开关也不放宽这一条）', () => {
  const roots = [path.join(repoRoot, 'tools/browser-extension'), path.join(repoRoot, 'src')];
  const hits: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules') continue;
        walk(full);
      } else if (/\.(js|mjs|ts|tsx)$/.test(entry.name)) {
        const text = stripComments(fs.readFileSync(full, 'utf8'));
        if (text.includes('getAllCookies') || text.includes('Storage.getCookies')) {
          hits.push(path.relative(repoRoot, full));
        }
      }
    }
  };
  for (const root of roots) walk(root);
  assert.deepEqual(hits, [], `这些文件在调 cookie 库（任何时候都不许）：\n${hits.join('\n')}`);
});

// ---------------------------------------------------------------- 导出内容里不许出现假凭据

const netSource = fs.readFileSync(path.join(repoRoot, 'tools/browser-extension/lib/net-logic.js'), 'utf8');
vm.runInThisContext(netSource, { filename: 'browser-extension/lib/net-logic.js' });
type NetLogic = {
  createStore: () => { tabs: Map<number, unknown> };
  applyEvent: (store: { tabs: Map<number, unknown> }, tabId: number, method: string, params: unknown, now?: number) => unknown;
  tabState: (store: { tabs: Map<number, unknown> }, tabId: number) => { entries: unknown[] } | null;
  findBySeq: (state: unknown, seq: number) => Record<string, unknown> | null;
  redactUrl: (url: unknown) => string;
  maskHeaderRows: (rows: unknown) => Array<{ name: string; value: string }>;
  buildHar: (entries: unknown[], options: { version?: string; pageUrl?: string; revealSensitive?: boolean }) => unknown;
};
const N = (globalThis as unknown as { BrowserExtNet: NetLogic }).BrowserExtNet;

test('关闭状态：列表 / 详情 / HAR 三份导出内容里都搜不到测试用的假凭据串', () => {
  const store = N.createStore();
  N.applyEvent(
    store,
    21,
    'Network.requestWillBeSent',
    {
      requestId: 'c1',
      type: 'XHR',
      request: {
        method: 'GET',
        url: 'https://app.test/api/items?token=FAKE_QUERY_VALUE&page=2',
        headers: { authorization: 'Bearer FAKE_AUTH_VALUE', cookie: 'sid=FAKE_COOKIE_VALUE' },
        hasPostData: false,
      },
      wallTime: 1,
    },
    1_000,
  );
  N.applyEvent(
    store,
    21,
    'Network.responseReceived',
    {
      requestId: 'c1',
      type: 'XHR',
      response: { status: 200, statusText: 'OK', mimeType: 'application/json', headers: { 'set-cookie': 'sid=FAKE_SETCOOKIE_VALUE' } },
    },
    1_010,
  );
  const state = N.tabState(store, 21)!;
  const entry = N.findBySeq(state, 1)!;

  // 平台在开关关闭时给模型的三样东西：列表行（URL 打码）、详情头（逐行打码）、HAR 全文。
  const listRow = { url: N.redactUrl(entry.url) };
  const detailHeaders = N.maskHeaderRows(entry.requestHeaders);
  const harText = JSON.stringify(N.buildHar(state.entries, { version: '1.0', pageUrl: 'https://app.test/' }));
  const exported = JSON.stringify({ listRow, detailHeaders, harText });

  for (const secret of ['FAKE_AUTH_VALUE', 'FAKE_COOKIE_VALUE', 'FAKE_SETCOOKIE_VALUE', 'FAKE_QUERY_VALUE']) {
    assert.equal(exported.includes(secret), false, `关闭状态下导出内容里出现了假凭据 ${secret}：${exported}`);
  }
  assert.ok(exported.includes('[已隐藏]'), '关闭时至少要看到打码占位，证明敏感头确实被处理过');
  // 结构仍然可读：知道有几条 Cookie、什么头，才能决定要不要打开开关。
  assert.equal(detailHeaders.filter((row) => row.name.toLowerCase() === 'cookie').length, 1);
  assert.equal(listRow.url.includes('page=2'), true, '非敏感参数原样保留');

  // 正对照：开关打开时才原样出现（证明上面那条不是「因为压根没数据」而通过的）。
  const revealedHar = JSON.stringify(N.buildHar(state.entries, { version: '1.0', revealSensitive: true }));
  assert.ok(revealedHar.includes('FAKE_SETCOOKIE_VALUE'), '打开开关后 HAR 里应该是明文（预期行为）');
  assert.ok(revealedHar.includes('FAKE_AUTH_VALUE'));
});

test('HAR 明文提示与口径行：开关开/关各一份固定文案，文案里说清后果', () => {
  assert.match(BROWSER_SENSITIVE_NOTICE.hidden, /已隐藏/);
  assert.match(BROWSER_SENSITIVE_NOTICE.hidden, /设置 → 浏览器/);
  assert.match(BROWSER_SENSITIVE_NOTICE.shown, /明文/);
  assert.match(BROWSER_SENSITIVE_NOTICE.shown, /无法撤回/);
  assert.match(BROWSER_HAR_PLAINTEXT_WARNING, /明文凭据/);
  assert.match(BROWSER_HAR_PLAINTEXT_WARNING, /请勿分享/);
});

// ---------------------------------------------------------------- 设置页（前端纯逻辑）

const webCapability = await importWeb<{
  browserCapabilityRows: (payload: { values: Record<string, unknown> } | null) => Array<{
    id: string;
    setting: string;
    label: string;
    lines: string[];
    enabled: boolean;
  }>;
  browserCapabilityPatch: (setting: string, enabled: boolean) => { values: Record<string, unknown> };
}>('features/settings/browserCapability');

test('设置页：读不到设置按关闭显示；只发被点的那一个键', () => {
  const empty = webCapability.browserCapabilityRows(null);
  assert.equal(empty.length, 1);
  assert.equal(empty[0]!.setting, 'browser.revealSensitive');
  assert.equal(empty[0]!.enabled, false, '默认关闭');

  const dirty = webCapability.browserCapabilityRows({ values: { 'browser.revealSensitive': 'yes' } });
  assert.equal(dirty[0]!.enabled, false, '非布尔值按关闭处理');

  const on = webCapability.browserCapabilityRows({ values: { 'browser.revealSensitive': true } });
  assert.equal(on[0]!.enabled, true);

  assert.deepEqual(webCapability.browserCapabilityPatch('browser.revealSensitive', true), {
    values: { 'browser.revealSensitive': true },
  });
});

test('审批卡组件：风险行来自单一来源，页面里不手写文案', () => {
  const source = stripComments(
    fs.readFileSync(path.join(repoRoot, 'web/src/features/board/SafetyApprovalCard.tsx'), 'utf8'),
  );
  assert.match(source, /browserApprovalNoteFor/, '审批卡要调 browserApprovalNoteFor 才有关键行');
  assert.match(source, /browserApprovalNoteFor\(approval\.tool\)/, '风险行要按工具名取');
  assert.equal(source.includes('这会改变页面状态'), false, '文案只能来自 contracts，组件里不要手写一份');
});
