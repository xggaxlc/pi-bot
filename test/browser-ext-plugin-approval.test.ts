import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import WebSocket from 'ws';

// 同一口径：先设定临时数据目录再动态 import（prompts 清单自检与 config 都在 import 期读环境）。
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-browser-ext-plugin-'));
process.env.PI_BOT_DATA = dataDir;

const { createApprovals } = await import('../src/runtime/approvals.js');
const { createBrowserExtPlugin } = await import('../src/plugins/browser-ext.js');
const { BrowserExtRelay } = await import('../src/runtime/browser-ext-relay.js');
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
      ok: true as const,
      assetId: 'asset_test',
      label: '测试资产',
      result: {
        url: 'http://example.test/form',
        title: 'Test <form>',
        currentTabId: 42,
        tabs: [{ tabId: 42, url: 'http://example.test/form', title: 'Test', active: true }],
        elements: [
          { uid: 'e1', tag: 'button', role: 'button', name: '提交', type: '', disabled: false, inViewport: true },
          { uid: 'e2', tag: 'input', role: 'textbox', name: '名字', type: 'text', disabled: false, inViewport: false },
        ],
        totalElements: 2,
        truncated: false,
        consoleErrors: [{ level: 'error', message: 'boom on page' }],
      },
    }),
  };
  const plugin = createBrowserExtPlugin(services as never);
  const tool = plugin.tools!.find((t) => t.name === 'browser_snapshot')!;
  const result = await tool.execute({}, { conversationId: 'dm:x' } as never, {} as never);
  assert.equal(result.isError, undefined);
  const text = textOf(result);
  assert.match(text, /测试资产/);
  assert.match(text, /e1 button/);
  assert.match(text, /e2 textbox/);
  assert.match(text, /boom on page/);
  assert.match(text, /<untrusted_data[^>]*source="browser_ext"/);
});

test('plugin: fill does not echo filled text back; missing uid rejected before dispatch', async () => {
  let dispatched = 0;
  const services = {
    browserExtCall: async () => {
      dispatched += 1;
      return { ok: true as const, assetId: 'asset_test', result: { uid: 'e2', tag: 'input', type: 'text', valueLength: 4 } };
    },
  };
  const plugin = createBrowserExtPlugin(services as never);
  const fill = plugin.tools!.find((t) => t.name === 'browser_fill')!;
  const noUid = await fill.execute({ text: '四字文本' }, { conversationId: 'dm:x' } as never, {} as never);
  assert.equal(noUid.isError, true);
  assert.equal(dispatched, 0, '缺 uid 不应下发到扩展');
  const ok = await fill.execute({ uid: 'e2', text: '四字文本' }, { conversationId: 'dm:x' } as never, {} as never);
  assert.equal(ok.isError, undefined);
  const text = textOf(ok);
  assert.match(text, /已填写 e2/);
  assert.equal(text.includes('四字文本'), false, '结果不得回显已填内容');
});

test('plugin+relay: two different bots (conversations) share one connected asset, scopes stay separate', async () => {
  const tokensFile = path.join(dataDir, `relay-${Math.random().toString(36).slice(2)}.json`);
  const relay = new BrowserExtRelay({ tokensFile });
  const server = http.createServer();
  const detach = relay.attach(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as { port: number }).port;
  const minted = relay.mintAsset('共享浏览器');
  const receivedParams: Array<Record<string, unknown>> = [];
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/ext/ws?token=${minted.token}`);
  await new Promise<void>((resolve, reject) => {
    ws.once('error', reject);
    ws.on('message', (raw) => {
      const msg = JSON.parse(String(raw)) as { kind: string; id?: string; params?: Record<string, unknown> };
      if (msg.kind === 'welcome') resolve();
      if (msg.kind === 'command' && msg.id) {
        receivedParams.push(msg.params ?? {});
        ws.send(
          JSON.stringify({
            kind: 'result',
            id: msg.id,
            ok: true,
            result: { url: 'http://example.test/', title: 'T', currentTabId: 7, tabs: [], elements: [], totalElements: 0, consoleErrors: [] },
          }),
        );
      }
    });
  });
  try {
    // 与 platform-services 同一映射：对话 id 作作用域、params.assetId 作路由。
    const services = {
      browserExtCall: async (input: { conversationId: string; tool: string; params?: Record<string, unknown> }) => {
        const params = input.params ?? {};
        const assetId = typeof params.assetId === 'string' ? params.assetId : undefined;
        return relay.call(input.tool, params, { assetId, scope: input.conversationId });
      },
    };
    const plugin = createBrowserExtPlugin(services as never);
    const snapshot = plugin.tools!.find((t) => t.name === 'browser_snapshot')!;
    const r1 = await snapshot.execute({}, { conversationId: 'dm:bot-a' } as never, {} as never);
    const r2 = await snapshot.execute({}, { conversationId: 'dm:bot-b' } as never, {} as never);
    assert.equal(r1.isError, undefined, textOf(r1));
    assert.equal(r2.isError, undefined, textOf(r2));
    assert.equal(receivedParams.length, 2);
    assert.match(String(receivedParams[0]!.scope), /bot-a/);
    assert.match(String(receivedParams[1]!.scope), /bot-b/);
    assert.notEqual(receivedParams[0]!.scope, receivedParams[1]!.scope);
  } finally {
    ws.close();
    await detach();
    await new Promise<void>((r) => server.close(() => r()));
  }
});
