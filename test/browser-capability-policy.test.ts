/**
 * 第 21 轮：浏览器能力的**通用开关**与**三档风险标注**。
 *
 * 开关一共两个、都默认关闭：`browser.revealSensitive`（显示完整敏感信息，第 21 轮）与
 * `browser.allowEval`（允许在页面内执行脚本，第 22 轮）。前者为什么不做「允许重放」这类开关：
 * Bot 拿到明文 Cookie / Authorization 之后，**不需要**平台提供重放工具 —— 它可以在自己那台机器上
 * 用 curl / node / python 直接构造并发出请求。所以抓包那条门禁只有一条：要不要把凭据明文交出去；
 * allowEval 是另一条线：要不要让 Bot 在页面里直接执行任意脚本（关时工具根本不注册）。
 *
 * 本文件盯四件事：
 *   1. 开关默认关闭、走既有设置机制、改完下一次调用就生效；
 *   2. 关闭时抓包输出（列表 / 详情 / HAR）里搜不到测试用的假凭据串；打开时才原样出现，且结果里明说是明文；
 *   3. 三档标注（只读 / 写操作 / 高危）与工具描述前缀；审批完全交给平台既有写入审批，这里不另造文案；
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
const {
  BROWSER_CAPABILITIES,
  BROWSER_RISK_LABEL,
  BROWSER_RISK_TAG,
  BROWSER_TOOL_RISK,
  BROWSER_SENSITIVE_NOTICE,
  BROWSER_HAR_PLAINTEXT_WARNING,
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

test('浏览器开关只有两个且都默认关闭：revealSensitive 与 allowEval 都全局生效、走既有设置注册表', () => {
  const specs = SETTINGS.filter((spec) => spec.key.startsWith('browser.'));
  assert.deepEqual(
    specs.map((spec) => spec.key),
    ['browser.revealSensitive', 'browser.allowEval'],
    '两个通用开关：抓包打码（revealSensitive）与页面内执行脚本注册（allowEval）；不要再加第三个',
  );
  const spec = getSpec('browser.revealSensitive')!;
  assert.equal(spec.type, 'boolean');
  assert.equal(spec.default, false, '默认必须是关闭');
  assert.equal(spec.overridable, false, '实例级口径，不允许单 Bot 覆盖出「用户以为关了其实开着」的分叉');
  assert.equal(spec.group, 'browser');
  assert.equal(resolveSettings().values['browser.revealSensitive'], false);

  // 第二个开关：同样默认关闭、全局 only；管的是工具注册（见 browser-ext-eval.test.ts 的注册表断言）。
  const evalSpec = getSpec('browser.allowEval')!;
  assert.equal(evalSpec.type, 'boolean');
  assert.equal(evalSpec.default, false, '页面内执行脚本默认必须是关闭');
  assert.equal(evalSpec.overridable, false, '同样全局 only，不允许单 Bot 覆盖');
  assert.equal(evalSpec.group, 'browser');
  assert.equal(resolveSettings().values['browser.allowEval'], false);
  for (const must of ['不注册', '主世界', '审批', '完整脚本', '立刻关掉']) {
    assert.ok(evalSpec.hint.includes(must), `allowEval 设置项说明里少了「${must}」：${evalSpec.hint}`);
  }

  // 文案要点：说清后果、切换范围与建议，不写「开发者工具默认怎样」这种对比句。
  for (const must of ['[已隐藏]', '对话记录', '重发', '无法撤回', '用完立刻关掉']) {
    assert.ok(spec.hint.includes(must), `设置项说明里少了「${must}」：${spec.hint}`);
  }
  assert.equal(spec.hint.includes('开发者工具'), false, `不要写对比句：${spec.hint}`);

  // 契约里的分点说明同样要讲清后果（设置页正文用它）。
  const capability = BROWSER_CAPABILITIES[0]!;
  assert.equal(capability.setting, 'browser.revealSensitive');
  const lines = capability.lines.join('\n');
  for (const must of ['登录态', '重发', '无法撤回', '用完立刻关掉', '标准敏感头', 'URL 与 query、请求体、响应体仍是明文', '模型服务商']) {
    assert.ok(lines.includes(must), `开关说明里少了「${must}」：${lines}`);
  }
  // 反向断言：不能承诺「关掉就发不出请求」—— 只打码标准敏感头，URL/query/body 仍明文。
  for (const banned of ['只能看到请求结构', '不能据此发请求', '不能据此', '只能看到结构']) {
    assert.equal(lines.includes(banned), false, `开关说明里不要出现假承诺「${banned}」：${lines}`);
  }

  // allowEval 的契约分点：说清主世界执行、页面能看到脚本、审批走既有预设、关时不注册。
  const evalCapability = BROWSER_CAPABILITIES.find((entry) => entry.id === 'allowEval')!;
  assert.ok(evalCapability, '契约里要有 allowEval');
  assert.equal(evalCapability.setting, 'browser.allowEval');
  assert.equal(evalCapability.label, '允许在页面内执行脚本');
  const evalLines = evalCapability.lines.join('\n');
  for (const must of ['主世界', '发出请求', '页面也能看到', '既有的写入审批', '完整脚本', '不注册', '设置 → 浏览器']) {
    assert.ok(evalLines.includes(must), `allowEval 说明里少了「${must}」：${evalLines}`);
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
      url: 'https://app.test/api/items?access_token=TESTONLY&page=2',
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
  assert.match(listText, /敏感信息：标准敏感头已隐藏/, '结果里要有一行当前口径');
  assert.match(listText, /设置 → 浏览器/);

  const detailPlugin = buildPlugin(
    {
      seq: 1,
      method: 'GET',
      url: 'https://app.test/api/items?access_token=TESTONLY',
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
  assert.match(detailText, /敏感信息：标准敏感头已隐藏/);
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

test('三档档位定义齐全；注册的每个浏览器工具都恰好落在一档（allowEval 打开时共 18 个）', () => {
  writeGlobalSettings({ 'browser.allowEval': true });
  const plugin = buildPlugin({});
  const registered = (plugin.tools ?? []).map((tool) => tool.name).filter((name) => name.startsWith('browser_'));
  assert.ok(registered.length >= 18, `allowEval 打开时注册的浏览器工具只有 ${registered.length} 个`);

  for (const name of registered) {
    assert.ok(BROWSER_TOOL_RISK[name], `${name} 没有风险档`);
  }
  assert.deepEqual(browserToolsOfTier('dangerous'), ['browser_eval'], '高危档由页面内执行脚本填上');
  // 三档都要有工具，且互不重叠（三档并集恰好等于已注册名单）
  const read = browserToolsOfTier('read');
  const write = browserToolsOfTier('write');
  const dangerous = browserToolsOfTier('dangerous');
  assert.ok(read.length >= 8);
  assert.ok(write.length >= 8);
  assert.deepEqual(read.filter((name) => [...write, ...dangerous].includes(name)), []);
  assert.deepEqual(write.filter((name) => dangerous.includes(name)), []);
  assert.equal(read.length + write.length + dangerous.length, registered.length, '已注册的工具必须恰好落在一档');
  writeGlobalSettings({ 'browser.allowEval': false });
  assert.deepEqual(Object.keys(BROWSER_RISK_LABEL), ['read', 'write', 'dangerous']);
  assert.deepEqual(BROWSER_RISK_TAG, { read: '〔只读〕', write: '〔写操作〕', dangerous: '〔高危〕' });
});

test('每个浏览器工具的描述都带风险前缀、单行、≤90 字', () => {
  writeGlobalSettings({ 'browser.allowEval': true });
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
  writeGlobalSettings({ 'browser.allowEval': false });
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
        url: 'https://app.test/api/items?access_token=TESTONLY',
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

  // 平台在开关关闭时给模型的三样东西：列表行（URL 原样）、详情头（逐行打码）、HAR 全文。
  const listRow = { url: String(entry.url) };
  const detailHeaders = N.maskHeaderRows(entry.requestHeaders);
  const harText = JSON.stringify(N.buildHar(state.entries, { version: '1.0', pageUrl: 'https://app.test/' }));
  const exported = JSON.stringify({ listRow, detailHeaders, harText });

  for (const secret of ['FAKE_AUTH_VALUE', 'FAKE_COOKIE_VALUE', 'FAKE_SETCOOKIE_VALUE']) {
    assert.equal(exported.includes(secret), false, `关闭状态下导出内容里出现了假凭据 ${secret}：${exported}`);
  }
  // 反向断言：URL 不猜参数名，`access_token=TESTONLY` 原样返回（宁可原样，也不做靠猜的假防护）。
  assert.ok(exported.includes('access_token=TESTONLY'), `URL 里的参数应原样保留：${exported}`);
  assert.ok(exported.includes('[已隐藏]'), '关闭时至少要看到打码占位，证明敏感头确实被处理过');
  // 结构仍然可读：知道有几条 Cookie、什么头，才能决定要不要打开开关。
  assert.equal(detailHeaders.filter((row) => row.name.toLowerCase() === 'cookie').length, 1);
  assert.equal(listRow.url.includes('access_token=TESTONLY'), true, 'URL 原样保留（不截断、不改写）');

  // 正对照：开关打开时才原样出现（证明上面那条不是「因为压根没数据」而通过的）。
  const revealedHar = JSON.stringify(N.buildHar(state.entries, { version: '1.0', revealSensitive: true }));
  assert.ok(revealedHar.includes('FAKE_SETCOOKIE_VALUE'), '打开开关后 HAR 里应该是明文（预期行为）');
  assert.ok(revealedHar.includes('FAKE_AUTH_VALUE'));
});

test('HAR 明文提示与口径行：开关开/关各一份固定文案，文案里说清后果', () => {
  assert.match(BROWSER_SENSITIVE_NOTICE.hidden, /已隐藏/);
  assert.match(BROWSER_SENSITIVE_NOTICE.hidden, /设置 → 浏览器/);
  assert.match(BROWSER_SENSITIVE_NOTICE.hidden, /URL 与 query、请求体、响应体仍是明文/);
  assert.match(BROWSER_SENSITIVE_NOTICE.shown, /明文/);
  assert.match(BROWSER_SENSITIVE_NOTICE.shown, /模型服务商/);
  assert.match(BROWSER_SENSITIVE_NOTICE.shown, /无法撤回/);
  for (const text of [BROWSER_SENSITIVE_NOTICE.hidden, BROWSER_SENSITIVE_NOTICE.shown]) {
    assert.equal(/只能看到请求结构|不能据此/.test(text), false, `口径行不要出现假承诺：${text}`);
  }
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
  assert.equal(empty.length, 2, '两个浏览器开关');
  assert.equal(empty[0]!.setting, 'browser.revealSensitive');
  assert.equal(empty[0]!.enabled, false, '默认关闭');
  assert.equal(empty[1]!.setting, 'browser.allowEval');
  assert.equal(empty[1]!.enabled, false, '页面内执行脚本默认关闭');

  const dirty = webCapability.browserCapabilityRows({ values: { 'browser.revealSensitive': 'yes' } });
  assert.equal(dirty[0]!.enabled, false, '非布尔值按关闭处理');

  const on = webCapability.browserCapabilityRows({ values: { 'browser.revealSensitive': true } });
  assert.equal(on[0]!.enabled, true);

  assert.deepEqual(webCapability.browserCapabilityPatch('browser.revealSensitive', true), {
    values: { 'browser.revealSensitive': true },
  });
  assert.deepEqual(webCapability.browserCapabilityPatch('browser.allowEval', true), {
    values: { 'browser.allowEval': true },
  });
});

test('命令层不自己判开关：sw/net.js 只调 outputHeaders，不再写 reveal ? … : …', () => {
  const source = fs.readFileSync(path.join(repoRoot, 'tools/browser-extension/sw/net.js'), 'utf8');
  assert.match(source, /NETL\.outputHeaders\(entry\.requestHeaders, reveal\)/, '请求头要走纯函数');
  assert.match(source, /NETL\.outputHeaders\(entry\.responseHeaders, reveal\)/, '响应头要走纯函数');
  assert.equal(source.includes('NETL.maskHeaderRows'), false, '命令层不该自己决定打不打码');
  assert.equal(/reveal\s*\?\s*entry\.requestHeaders/.test(source), false, '不要再用三元表达式自己判开关');
});
