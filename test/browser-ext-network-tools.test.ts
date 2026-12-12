import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

// 同一口径：先设定临时数据目录再动态 import（prompts 清单自检与 config 都在 import 期读环境）。
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-browser-net-tools-'));
process.env.PI_BOT_DATA = dataDir;

const { createBrowserExtPlugin } = await import('../src/plugins/browser-ext.js');
const { createApprovals } = await import('../src/runtime/approvals.js');

const workspaces: string[] = [];
after(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
  for (const dir of workspaces) fs.rmSync(dir, { recursive: true, force: true });
});

function textOf(result: { output: Array<{ type: string; text?: string }> }): string {
  return result.output
    .filter((block) => block.type === 'text')
    .map((block) => block.text ?? '')
    .join('\n');
}

type Call = { tool: string; params: Record<string, unknown> };

/** 只把「扩展中继」替换成脚本化回执：工具本身的参数校验与文案格式化照真跑。 */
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
  const tool = plugin.tools!.find((entry) => entry.name === name);
  assert.ok(tool, `插件里应该有 ${name}`);
  return tool!;
}

/** 工作区文件系统的替身：只实现 HAR 落盘用到的几个方法，行为与本地 FileSystem 对齐。 */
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
    listDir: async (target: string) => ({
      ok: true as const,
      value: fs.readdirSync(target, { withFileTypes: true }).map((entry) => {
        const full = path.join(target, entry.name);
        const stat = fs.statSync(full);
        return {
          name: entry.name,
          path: full,
          kind: entry.isDirectory() ? ('directory' as const) : ('file' as const),
          size: stat.size,
          mtimeMs: stat.mtimeMs,
        };
      }),
    }),
    remove: async (target: string) => {
      fs.rmSync(target, { force: true });
      return { ok: true as const, value: undefined };
    },
  };
}

function makeWorkspace(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-har-ws-'));
  workspaces.push(root);
  return root;
}

// ---------------------------------------------------------------- 注册与审批分类

test('net r19: 三个抓请求工具都注册成延迟工具，且都不在写审批集合里（只读放行）', () => {
  const plugin = buildPlugin({});
  const names = plugin.tools!.map((tool) => tool.name);
  for (const name of ['browser_network', 'browser_network_detail', 'browser_har']) {
    assert.ok(names.includes(name), `缺 ${name}`);
    const tool = toolOf(plugin, name) as { deferred?: boolean };
    assert.equal(tool.deferred, true, `${name} 必须延迟载入`);
  }
  const approvals = createApprovals({
    db: {},
    events: { publish: () => {} },
    store: {},
    whoIs: async () => {
      throw new Error('capabilityOf 不应调用 whoIs');
    },
  } as never);
  for (const name of ['browser_network', 'browser_network_detail', 'browser_har']) {
    const cap = approvals.capabilityOf(name, {}, dataDir, dataDir, []);
    assert.equal(cap.capability, undefined, `${name} 只读，不该进任何审批分类`);
  }
});

// ---------------------------------------------------------------- 列表

test('net r19: browser_network 第一次调用自动开始记录，没有请求时给可执行提示而不是空列表', async () => {
  const calls: Call[] = [];
  const plugin = buildPlugin({ tabId: 42, url: 'https://app.test/', started: true, total: 0, matched: 0, items: [] }, calls);
  const result = await toolOf(plugin, 'browser_network').execute({}, { conversationId: 'dm:x' } as never, {} as never);
  const text = textOf(result);
  assert.match(text, /已开始记录这个标签页的网络请求/);
  assert.match(text, /在页面上触发操作/);
  assert.equal(/\n- #/.test(text), false, '没有记录时不许回空列表');
  assert.equal(calls[0].tool, 'network');
});

test('net r19: browser_network 空列表要区分 since / filter 过滤掉，不能误报「还没有网络记录」', async () => {
  const sincePlugin = buildPlugin(
    { tabId: 42, url: 'https://app.test/', started: false, total: 4, matched: 0, items: [], newestSeq: 4, since: 4 },
    [],
  );
  const sinceText = textOf(
    await toolOf(sincePlugin, 'browser_network').execute({ since: 4 }, { conversationId: 'dm:x' } as never, {} as never),
  );
  assert.match(sinceText, /since=4 之后还没有新请求（缓冲里共有 4 条）/);
  assert.equal(/还没有网络记录/.test(sinceText), false, '缓冲里有记录时不许说没记录');

  const filterPlugin = buildPlugin(
    {
      tabId: 42,
      url: 'https://app.test/',
      started: false,
      total: 4,
      matched: 0,
      items: [],
      newestSeq: 4,
      since: 0,
      filter: { url: 'api' },
    },
    [],
  );
  const filterText = textOf(
    await toolOf(filterPlugin, 'browser_network').execute(
      { filter: { url: 'api' } },
      { conversationId: 'dm:x' } as never,
      {} as never,
    ),
  );
  assert.match(filterText, /按当前过滤条件没有匹配（缓冲里共有 4 条）/);
  assert.equal(/还没有网络记录/.test(filterText), false);
});

test('net r19: browser_network 列表格式（#序号 方法 URL → 状态 类型 耗时）与 filter/since/limit 原样下发', async () => {
  const calls: Call[] = [];
  const result = {
    tabId: 42,
    url: 'https://app.test/',
    started: false,
    total: 12,
    capacity: 500,
    matched: 2,
    limited: true,
    newestSeq: 12,
    items: [
      { seq: 11, method: 'POST', url: 'https://app.test/api/login', status: 415, type: 'fetch', durationMs: 88, failed: '' },
      { seq: 12, method: 'GET', url: 'https://app.test/api/items', status: 200, type: 'xhr', durationMs: 133, failed: '' },
    ],
  };
  const plugin = buildPlugin(result, calls);
  const tool = toolOf(plugin, 'browser_network');
  const out = await tool.execute(
    { filter: { url: 'api', method: 'get' }, since: 5, limit: 10, tabId: 42 },
    { conversationId: 'dm:x' } as never,
    {} as never,
  );
  const text = textOf(out);
  assert.match(text, /- #11 POST https:\/\/app\.test\/api\/login → 415 fetch 88ms/);
  assert.match(text, /- #12 GET https:\/\/app\.test\/api\/items → 200 xhr 133ms/);
  assert.match(text, /缓冲 12 条（上限 500），本次列出 2 条（匹配 2 条）/);
  assert.match(text, /只看之后的新请求：since=12/);
  assert.match(text, /只列出最新 2 条/);
  assert.deepEqual(calls[0].params, {
    filter: { url: 'api', method: 'get' },
    since: 5,
    limit: 10,
    revealSensitive: false,
    tabId: 42,
    assetId: undefined,
  });
  assert.match(text, /<untrusted_data source="browser_ext"/, '页面数据按外部内容包裹');
});

// ---------------------------------------------------------------- 详情

test('net r19: browser_network_detail 给请求头/响应头/时序/请求体/响应体，脱敏占位与截断说明都照实说', async () => {
  const calls: Call[] = [];
  const result = {
    seq: 12,
    method: 'POST',
    url: 'https://app.test/api/login?next=%2Fhome&access_token=TESTONLY',
    status: 415,
    statusText: 'Unsupported Media Type',
    type: 'fetch',
    mimeType: 'application/json',
    durationMs: 88,
    failed: '',
    requestHeaders: [
      { name: 'content-type', value: 'application/json' },
      { name: 'authorization', value: '[已隐藏]' },
    ],
    responseHeaders: [
      { name: 'content-type', value: 'application/json' },
      { name: 'set-cookie', value: '[已隐藏]' },
      { name: 'set-cookie', value: '[已隐藏]' },
    ],
    timing: { queued: 0, dns: 2, connect: 5, ssl: null, send: 1, ttfb: 40, duration: 88 },
    requestBody: { text: '{"u":"a"}', truncated: false, totalLength: 9, encoding: 'text' },
    requestBodyError: '',
    requestBodyOmitted: false,
    responseBody: { text: '{"error":', truncated: true, totalLength: 400, encoding: 'text' },
    responseBodyError: '',
  };
  const plugin = buildPlugin(result, calls);
  const out = await toolOf(plugin, 'browser_network_detail').execute(
    { seq: 12, bodyLimit: 10, tabId: 42 },
    { conversationId: 'dm:x' } as never,
    {} as never,
  );
  const text = textOf(out);
  // URL 原样保留（不猜参数名打码）：扩展回什么就显示什么
  assert.match(text, /#12 POST https:\/\/app\.test\/api\/login\?next=%2Fhome&access_token=TESTONLY/);
  assert.match(text, /状态：415 Unsupported Media Type · 类型：fetch/);
  assert.match(text, /时序：排队 0ms · DNS 2ms · 连接 5ms · 发送 1ms · 首字节 40ms/);
  assert.match(text, /authorization: \[已隐藏\]/);
  assert.equal((text.match(/set-cookie: \[已隐藏\]/g) ?? []).length, 2, '多条 Set-Cookie 各占一行、值都脱敏');
  assert.match(text, /请求体（9 字符）：/);
  assert.match(text, /响应体（400 字符，已截断为前 9 字符）：/);
  assert.match(text, /<untrusted_data source="browser_ext"/);
  assert.deepEqual(calls[0].params, { seq: 12, bodyLimit: 10, revealSensitive: false, tabId: 42, assetId: undefined });
});

test('net r19: browser_network_detail 缺 seq / 扩展报错都如实返回错误', async () => {
  const plugin = buildPlugin({});
  const missing = await toolOf(plugin, 'browser_network_detail').execute({}, { conversationId: 'dm:x' } as never, {} as never);
  assert.equal(missing.isError, true);
  assert.match(textOf(missing), /需要 seq/);

  const failing = createBrowserExtPlugin({
    browserExtCall: async () => ({ ok: false as const, code: 'extension_error', message: '#7 不在缓冲里' }),
  } as never);
  const failed = await toolOf(failing, 'browser_network_detail').execute(
    { seq: 7 },
    { conversationId: 'dm:x' } as never,
    {} as never,
  );
  assert.equal(failed.isError, true);
  assert.match(textOf(failed), /不在缓冲里/);
});

// ---------------------------------------------------------------- HAR

test('net r19: browser_har 写进工作区 scratch/browser-har/，返回路径+条目数，并清掉过期 HAR', async () => {
  const root = makeWorkspace();
  const dir = path.join(root, 'scratch', 'browser-har');
  fs.mkdirSync(dir, { recursive: true });
  const stale = path.join(dir, 'browser-har-old.har');
  const fresh = path.join(dir, 'browser-har-keep.har');
  fs.writeFileSync(stale, '{}');
  fs.writeFileSync(fresh, '{}');
  const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
  fs.utimesSync(stale, twoHoursAgo, twoHoursAgo);

  const har = {
    log: {
      version: '1.2',
      creator: { name: 'pi-bot browser extension', version: '9.9.9' },
      entries: [{ startedDateTime: '2026-01-01T00:00:00.000Z', time: 1, request: {}, response: {}, cache: {}, timings: {} }],
    },
  };
  const plugin = buildPlugin({ tabId: 42, entries: 3, har });
  const env = fakeEnv(root);
  const out = await toolOf(plugin, 'browser_har').execute({ tabId: 42 }, { conversationId: 'dm:x', env } as never, {} as never);
  const text = textOf(out);
  assert.match(text, /已导出 HAR 1\.2：scratch\/browser-har\/browser-har-[\dT_-]+-tab42\.har（3 条记录，tabId=42）/);

  const written = fs
    .readdirSync(dir)
    .filter((name) => name.endsWith('.har') && name !== 'browser-har-old.har' && name !== 'browser-har-keep.har');
  assert.equal(written.length, 1, 'HAR 落在工作区临时目录里');
  const parsed = JSON.parse(fs.readFileSync(path.join(dir, written[0]), 'utf8')) as { log: { version: string; entries: unknown[] } };
  assert.equal(parsed.log.version, '1.2');
  assert.equal(parsed.log.entries.length, 1);
  assert.equal(fs.existsSync(stale), false, '过期 HAR 被顺手清掉');
  assert.equal(fs.existsSync(fresh), true, '未过期的临时文件不许动');
});

test('net r19: browser_har 没文件环境和目录越界都明确拒绝，不写盘', async () => {
  const root = makeWorkspace();
  const har = { log: { version: '1.2', creator: { name: 'x', version: '1' }, entries: [] } };
  const plugin = buildPlugin({ tabId: 7, entries: 0, har });

  const noEnv = await toolOf(plugin, 'browser_har').execute({}, { conversationId: 'dm:x' } as never, {} as never);
  assert.equal(noEnv.isError, true);
  assert.match(textOf(noEnv), /没有文件执行环境/);

  const escaped = {
    ...fakeEnv(root),
    // 模拟不听话的环境：算出来的目录跑到了工作区外面。
    joinPath: async () => ({ ok: true as const, value: '/etc/pi-bot-har' }),
  };
  const out = await toolOf(plugin, 'browser_har').execute(
    {},
    { conversationId: 'dm:x', env: escaped } as never,
    {} as never,
  );
  assert.equal(out.isError, true);
  assert.match(textOf(out), /HAR 目录不在工作区内/);
  assert.equal(fs.existsSync('/etc/pi-bot-har'), false);
});
