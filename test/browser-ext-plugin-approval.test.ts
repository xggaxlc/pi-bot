import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

// 同一口径：先设定临时数据目录再动态 import（prompts 清单自检与 config 都在 import 期读环境）。
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-browser-ext-plugin-'));
process.env.PI_BOT_DATA = dataDir;

const { createApprovals } = await import('../src/runtime/approvals.js');
const { createBrowserExtPlugin } = await import('../src/plugins/browser-ext.js');
const { effectiveRules } = await import('../src/domain/security.js');

after(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function textOf(result: { output: Array<{ type: string; text?: string }> }): string {
  return result.output
    .filter((b) => b.type === 'text')
    .map((b) => b.text ?? '')
    .join('\n');
}

test('approval classification: click/fill/navigate -> extension.tool.write (ask under standard, allow under open); read tools unclassified', () => {
  const approvals = createApprovals({
    db: {},
    events: { publish: () => {} },
    store: {},
    whoIs: async () => {
      throw new Error('capabilityOf 不应调用 whoIs');
    },
  } as never);
  for (const tool of ['browser_click', 'browser_fill', 'browser_navigate']) {
    const cap = approvals.capabilityOf(tool, { uid: 'e3', url: 'http://example.test/' }, dataDir, dataDir, []);
    assert.equal(cap.capability, 'extension.tool.write', tool);
    assert.match(cap.reason, /浏览器写操作/);
  }
  for (const tool of ['browser_snapshot', 'browser_read', 'browser_scroll', 'browser_screenshot']) {
    const cap = approvals.capabilityOf(tool, {}, dataDir, dataDir, []);
    assert.equal(cap.capability, undefined, `${tool} 只读应直接放行`);
  }

  // 既有预设下的实际裁决：standard 问、open 放行（策略放开则不问）。
  const standard = effectiveRules({ preset: 'standard' }).rules['extension.tool.write'];
  const open = effectiveRules({ preset: 'open' }).rules['extension.tool.write'];
  assert.equal(standard, 'ask');
  assert.equal(open, 'allow');
});

test('plugin: without relay service, tools fail with a clear message', async () => {
  const plugin = createBrowserExtPlugin({} as never);
  const tool = plugin.tools!.find((t) => t.name === 'browser_snapshot')!;
  const result = await tool.execute({}, { conversationId: 'dm:x' } as never, {} as never);
  assert.equal(result.isError, true);
  assert.match(textOf(result), /浏览器扩展服务未启用/);
});

test('plugin: snapshot wraps page text as untrusted external content and lists uids/tabs/console errors', async () => {
  const services = {
    browserExtCall: async () => ({
      ok: true,
      botId: 'bot-a',
      result: {
        url: 'http://example.test/form',
        title: 'Test <form>',
        currentTabId: 42,
        tabs: [{ tabId: 42, url: 'http://example.test/form', title: 'Test', active: true }],
        elements: [
          { uid: 'e1', tag: 'button', role: 'button', name: '提交 <script>', type: 'submit', disabled: false, inViewport: true },
          { uid: 'e2', tag: 'input', role: 'textbox', name: '搜索', type: 'text', disabled: false, inViewport: false },
        ],
        totalElements: 2,
        truncated: false,
        consoleErrors: [{ level: 'error', message: 'boom at page.js:1' }],
      },
    }),
  } as never;
  const plugin = createBrowserExtPlugin(services);
  const tool = plugin.tools!.find((t) => t.name === 'browser_snapshot')!;
  const result = await tool.execute({}, { conversationId: 'dm:x' } as never, {} as never);
  const text = textOf(result);
  assert.match(text, /<untrusted_data source="browser_ext"/);
  assert.match(text, /e1 button/);
  assert.match(text, /tabId=42/);
  assert.match(text, /console\.error|boom at page\.js:1/);
  assert.equal(result.isError, undefined);
});

test('plugin: fill does not echo the filled text; click validates uid before calling', async () => {
  const seen: Array<{ tool: string; params: Record<string, unknown> }> = [];
  const services = {
    browserExtCall: async (input: { tool: string; params?: Record<string, unknown> }) => {
      seen.push({ tool: input.tool, params: input.params ?? {} });
      return { ok: true, botId: 'bot-a', result: { uid: 'e2', tag: 'input', type: 'text', valueLength: 6 } };
    },
  } as never;
  const plugin = createBrowserExtPlugin(services);
  const fill = plugin.tools!.find((t) => t.name === 'browser_fill')!;
  const secret = 's3cret-value';
  const filled = await fill.execute({ uid: 'e2', text: secret }, { conversationId: 'dm:x' } as never, {} as never);
  assert.equal(textOf(filled).includes(secret), false, '已填内容不得回显进结果');
  assert.equal(seen[0]?.tool, 'fill');
  assert.equal(seen[0]?.params.text, secret);

  const click = plugin.tools!.find((t) => t.name === 'browser_click')!;
  const noUid = await click.execute({}, { conversationId: 'dm:x' } as never, {} as never);
  assert.equal(noUid.isError, true);
  assert.match(textOf(noUid), /缺少 uid/);
  assert.equal(seen.length, 1, '缺 uid 时不应下发命令');
});

test('plugin: not-connected relay error passes through verbatim (human instructions)', async () => {
  const services = {
    browserExtCall: async () => ({
      ok: false,
      botId: 'bot-a',
      code: 'not_connected',
      message: '浏览器扩展未连接（Bot bot-a），请在 Chrome 扩展弹窗里连接后重试。',
    }),
  } as never;
  const plugin = createBrowserExtPlugin(services);
  const tool = plugin.tools!.find((t) => t.name === 'browser_navigate')!;
  const result = await tool.execute({ url: 'https://example.test/' }, { conversationId: 'dm:x' } as never, {} as never);
  assert.equal(result.isError, true);
  assert.match(textOf(result), /扩展弹窗里连接/);
});
