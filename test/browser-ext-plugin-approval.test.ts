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
const { writeGlobalSettings } = await import('../src/domain/settings.js');
const { BrowserExtRelay } = await import('../src/runtime/browser-ext-relay.js');
const { prepareBrowserUploadFile, mimeTypeForUploadFile, BROWSER_UPLOAD_MAX_BYTES } = await import(
  '../src/runtime/browser-ext-upload.js'
);
const { effectiveRules } = await import('../src/domain/security.js');
const { renderPrompt } = await import('../src/prompts/render.js');

after(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function textOf(result: { output: Array<{ type: string; text?: string }> }): string {
  return result.output
    .filter((b) => b.type === 'text')
    .map((b) => b.text ?? '')
    .join('\n');
}

test('approval classification: click/fill/select/navigate/upload/close -> extension.tool.write (ask under standard, allow under open); read/find tools unclassified', () => {
  const approvals = createApprovals({
    db: {},
    events: { publish: () => {} },
    store: {},
    whoIs: async () => {
      throw new Error('capabilityOf 不应调用 whoIs');
    },
  } as never);
  for (const tool of [
    'browser_click',
    'browser_fill',
    'browser_select',
    'browser_act',
    'browser_navigate',
    'browser_upload',
    'browser_close',
  ]) {
    const cap = approvals.capabilityOf(
      tool,
      { uid: 'e3', url: 'http://example.test/', filePath: 'a/b-report.pdf', tabId: 42 },
      dataDir,
      dataDir,
      [],
    );
    assert.equal(cap.capability, 'extension.tool.write', tool);
    assert.match(cap.reason, /浏览器写操作/);
    if (tool === 'browser_upload') assert.match(cap.reason, /上传 b-report\.pdf/);
    if (tool === 'browser_close') assert.match(cap.reason, /标签页 42/);
  }
  // 页面内执行脚本：第 22 轮的高危工具，审批只挂既有写入预设，reason 不另造风险文案、也不把脚本塞进 reason。
  const evalCap = approvals.capabilityOf('browser_eval', { script: 'document.title' }, dataDir, dataDir, []);
  assert.equal(evalCap.capability, 'extension.tool.write');
  assert.equal(evalCap.reason, '浏览器写操作：browser_eval');

  const closeWithoutTab = approvals.capabilityOf('browser_close', {}, dataDir, dataDir, []);
  assert.match(closeWithoutTab.reason, /本对话工作标签页/);
  // 批量操作：审批文案要看得出这批要做什么，不能折叠成一句没信息的话。
  const act = approvals.capabilityOf(
    'browser_act',
    {
      steps: [
        { action: 'click', uid: 'e1' },
        { action: 'fill', uid: 'e2', text: 'a' },
        { action: 'fill', uid: 'e3', text: 'b' },
        { action: 'select', uid: 'e4', label: '美国' },
        { action: 'press', key: 'Enter' },
        { action: 'wait', condition: 'networkIdle' },
      ],
    },
    dataDir,
    dataDir,
    [],
  );
  assert.equal(act.capability, 'extension.tool.write');
  assert.match(act.reason, /批量操作 6 步/);
  assert.match(act.reason, /点击、填写×2、选择、按键、等待/);

  // 只读工具一律不弹审批：单步只读、收敛等待，以及抓请求三个工具。
  for (const tool of [
    'browser_snapshot',
    'browser_find',
    'browser_read',
    'browser_scroll',
    'browser_screenshot',
    'browser_wait',
    'browser_network',
    'browser_network_detail',
    'browser_har',
  ]) {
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

test('plugin r22: allowEval 打开时 registers eighteen browser tools (incl. browser_eval) and browser_close uses its prompt file', () => {
  writeGlobalSettings({ 'browser.allowEval': true });
  const plugin = createBrowserExtPlugin({} as never);
  const names = plugin.tools!.map((t) => t.name).sort();
  assert.deepEqual(names, [
    'browser_act',
    'browser_click',
    'browser_close',
    'browser_emulate',
    'browser_eval',
    'browser_fill',
    'browser_find',
    'browser_har',
    'browser_navigate',
    'browser_network',
    'browser_network_detail',
    'browser_read',
    'browser_screenshot',
    'browser_scroll',
    'browser_select',
    'browser_snapshot',
    'browser_upload',
    'browser_wait',
  ]);
  const close = plugin.tools!.find((t) => t.name === 'browser_close')!;
  assert.equal(close.description, renderPrompt('tools/browser_close'));
  assert.match(close.description, /收尾/, '提示可以收尾关闭，但不写成硬规则');
  writeGlobalSettings({ 'browser.allowEval': false });
});

test('plugin r15: browser_close formats no-work-tab, already-closed and closed results', async () => {
  const calls: Array<{ tool: string; params: Record<string, unknown> }> = [];
  let result: Record<string, unknown> = { noWorkTab: true, scope: 'dm:x' };
  const services = {
    browserExtCall: async (input: { tool: string; params: Record<string, unknown> }) => {
      calls.push(input);
      return { ok: true as const, assetId: 'asset_test', label: '测试资产', result };
    },
  };
  const plugin = createBrowserExtPlugin(services as never);
  const close = plugin.tools!.find((t) => t.name === 'browser_close')!;
  const api = { conversationId: 'dm:x' } as never;

  const none = await close.execute({}, api, {} as never);
  assert.equal(none.isError, undefined, textOf(none));
  assert.match(textOf(none), /当前没有可关闭的工作标签页/);
  assert.deepEqual(none.details, { closed: false, noWorkTab: true });
  assert.deepEqual(calls[0]!.params, { tabId: undefined, assetId: undefined });

  result = { closed: false, alreadyClosed: true, tabId: 7, unbound: true };
  const already = await close.execute({ tabId: 7 }, api, {} as never);
  assert.equal(already.isError, undefined, textOf(already));
  assert.match(textOf(already), /tabId=7 已经关闭，无需再关/);
  assert.match(textOf(already), /绑定已解除/);

  result = { closed: true, tabId: 7, unbound: true };
  const closed = await close.execute({ tabId: 7 }, api, {} as never);
  assert.equal(closed.isError, undefined, textOf(closed));
  assert.match(textOf(closed), /已关闭标签页 tabId=7/);
  assert.match(textOf(closed), /下次 browser_navigate 会新建工作标签页/);
  assert.deepEqual(closed.details, { closed: true, tabId: 7, unbound: true });
});

test('plugin r15: browser_close surfaces scope/group rejection from the extension as an error', async () => {
  const services = {
    browserExtCall: async () => ({
      ok: false as const,
      assetId: 'asset_test',
      code: 'extension_error',
      message: 'tabId 9 属于其他对话的浏览器标签分组，不是当前对话的标签页，未关闭。',
    }),
  };
  const plugin = createBrowserExtPlugin(services as never);
  const close = plugin.tools!.find((t) => t.name === 'browser_close')!;
  const res = await close.execute({ tabId: 9 }, { conversationId: 'dm:x' } as never, {} as never);
  assert.equal(res.isError, true);
  assert.match(textOf(res), /属于其他对话的浏览器标签分组/);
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
          { uid: 'e2', tag: 'input', role: 'textbox', name: '名字', type: 'text', disabled: false, inViewport: false, isValueSettable: true },
          { uid: 'e3', tag: 'input', role: 'textbox', name: '只读框', type: 'text', disabled: false, readOnly: true, inViewport: false },
        ],
        totalElements: 3,
        revision: 'rev-test-1',
        frames: [{ frameId: 9, url: 'http://example.test/frame', reachable: false, count: 0 }],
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
  assert.match(text, /浏览器名称：测试资产/);
  assert.equal(text.includes('asset_test'), false, '快照正文不得出现资产 ID');
  assert.equal(text.includes('浏览器资产'), false, '快照正文不再使用「浏览器资产」措辞');
  assert.match(text, /e1 button/);
  assert.match(text, /e2 textbox/);
  assert.match(text, /boom on page/);
  assert.match(text, /\[可填\]/);
  assert.match(text, /\[只读\]/);
  // 快照版本不进正文（每行都印默认值/版本号会吃掉字符预算），改放 details。
  assert.equal(text.includes('rev-test-1'), false);
  assert.equal((result.details as { revision?: string }).revision, 'rev-test-1');
  assert.match(text, /不可达框架 1 个/);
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
  const minted = relay.issueBrowserLoginToken('instance-plugin-shared');
  const receivedParams: Array<Record<string, unknown>> = [];
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/ext/ws`, [`pibot.token.${minted.token}`]);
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

test('upload file prep: reads workspace bytes, guesses mime, rejects outside/missing/dir/oversize/symlink-escape', async () => {
  const wsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-upload-ws-'));
  try {
    const content = Buffer.from('上传内容-marker-123\n第二行', 'utf8');
    fs.writeFileSync(path.join(wsRoot, 'hello.txt'), content);
    const ok = await prepareBrowserUploadFile({ workspaceRoot: wsRoot, filePath: 'hello.txt' });
    if (!('fileData' in ok)) assert.fail('expected fileData');
    assert.equal(ok.fileData.filename, 'hello.txt');
    assert.equal(ok.fileData.mimeType, 'text/plain');
    assert.equal(ok.fileData.size, content.length);
    assert.deepEqual(Buffer.from(ok.fileData.dataBase64, 'base64'), content);
    assert.equal(mimeTypeForUploadFile('a.PNG'), 'image/png');
    assert.equal(mimeTypeForUploadFile('a.unknownext'), 'application/octet-stream');
    const outside = await prepareBrowserUploadFile({ workspaceRoot: wsRoot, filePath: '../outside.txt' });
    if (!('error' in outside)) assert.fail('expected outside error');
    assert.match(outside.error, /越界/);
    const missing = await prepareBrowserUploadFile({ workspaceRoot: wsRoot, filePath: 'nope.txt' });
    if (!('error' in missing)) assert.fail('expected missing error');
    assert.match(missing.error, /不存在/);
    fs.mkdirSync(path.join(wsRoot, 'subdir'));
    const dir = await prepareBrowserUploadFile({ workspaceRoot: wsRoot, filePath: 'subdir' });
    if (!('error' in dir)) assert.fail('expected dir error');
    assert.match(dir.error, /目录/);
    fs.writeFileSync(path.join(wsRoot, 'big.bin'), Buffer.alloc(BROWSER_UPLOAD_MAX_BYTES + 1));
    const big = await prepareBrowserUploadFile({ workspaceRoot: wsRoot, filePath: 'big.bin' });
    if (!('error' in big)) assert.fail('expected oversize error');
    assert.match(big.error, /过大.*10MB/);
    const outsideFile = path.join(dataDir, 'outside-secret.txt');
    fs.writeFileSync(outsideFile, 'secret');
    fs.symlinkSync(outsideFile, path.join(wsRoot, 'link.txt'));
    const link = await prepareBrowserUploadFile({ workspaceRoot: wsRoot, filePath: 'link.txt' });
    if (!('error' in link)) assert.fail('expected symlink-escape error');
    assert.match(link.error, /越界/);
  } finally {
    fs.rmSync(wsRoot, { recursive: true, force: true });
  }
});

test('plugin+relay: browser_upload relays workspace bytes to extension; non-file uid error passes through', async () => {
  const wsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-upload-ws-'));
  const content = Buffer.from('UPLOAD-MARKER-42 fake pdf bytes', 'utf8');
  fs.writeFileSync(path.join(wsRoot, 'report.pdf'), content);
  const tokensFile = path.join(dataDir, `relay-${Math.random().toString(36).slice(2)}.json`);
  const relay = new BrowserExtRelay({ tokensFile });
  const server = http.createServer();
  const detach = relay.attach(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as { port: number }).port;
  const minted = relay.issueBrowserLoginToken('instance-plugin-upload');
  const received: Array<{ tool: string; params: Record<string, unknown> }> = [];
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/ext/ws`, [`pibot.token.${minted.token}`]);
  await new Promise<void>((resolve, reject) => {
    ws.once('error', reject);
    ws.on('message', (raw) => {
      const msg = JSON.parse(String(raw)) as { kind: string; id?: string; tool?: string; params?: Record<string, unknown> };
      if (msg.kind === 'welcome') resolve();
      if (msg.kind === 'command' && msg.id) {
        received.push({ tool: String(msg.tool), params: msg.params ?? {} });
        if (msg.params?.uid === 'e-text') {
          ws.send(
            JSON.stringify({
              kind: 'result',
              id: msg.id,
              ok: false,
              error: {
                code: 'not_file_input',
                message: '编号 e-text 不是文件控件（实际是 input type=text），无法上传文件。请重新取快照，找到标为文件控件的元素再试。',
              },
            }),
          );
        } else {
          ws.send(
            JSON.stringify({
              kind: 'result',
              id: msg.id,
              ok: true,
              result: { uid: msg.params?.uid, files: [{ name: 'report.pdf', size: content.length, type: 'application/pdf' }] },
            }),
          );
        }
      }
    });
  });
  try {
    const services = {
      browserExtCall: async (input: { conversationId: string; tool: string; params?: Record<string, unknown> }) => {
        const params = input.params ?? {};
        const assetId = typeof params.assetId === 'string' ? params.assetId : undefined;
        return relay.call(input.tool, params, { assetId, scope: input.conversationId });
      },
    };
    const plugin = createBrowserExtPlugin(services as never);
    const upload = plugin.tools!.find((t) => t.name === 'browser_upload')!;
    const api = {
      conversationId: 'dm:bot-a',
      env: { absolutePath: async (p: string) => ({ ok: true as const, value: path.resolve(wsRoot, p) }) },
    } as never;
    const noEnv = await upload.execute({ uid: 'e-file', filePath: 'report.pdf' }, { conversationId: 'dm:bot-a' } as never, {} as never);
    assert.equal(noEnv.isError, true);
    assert.match(textOf(noEnv), /文件执行环境/);
    const ok = await upload.execute({ uid: 'e-file', filePath: 'report.pdf' }, api, {} as never);
    assert.equal(ok.isError, undefined, textOf(ok));
    assert.match(textOf(ok), /report\.pdf/);
    assert.equal(textOf(ok).includes('UPLOAD-MARKER-42'), false, '结果不得回显文件内容');
    assert.equal(received.length, 1);
    assert.equal(received[0]!.tool, 'upload');
    const fd = received[0]!.params.fileData as { filename: string; mimeType: string; size: number; dataBase64: string };
    assert.equal(fd.filename, 'report.pdf');
    assert.equal(fd.mimeType, 'application/pdf');
    assert.equal(fd.size, content.length);
    assert.deepEqual(Buffer.from(fd.dataBase64, 'base64'), content);
    const bad = await upload.execute({ uid: 'e-text', filePath: 'report.pdf' }, api, {} as never);
    assert.equal(bad.isError, true);
    assert.match(textOf(bad), /不是文件控件/);
    const missing = await upload.execute({ uid: 'e-file', filePath: 'nope.pdf' }, api, {} as never);
    assert.equal(missing.isError, true);
    assert.match(textOf(missing), /不存在/);
    const outside = await upload.execute({ uid: 'e-file', filePath: '../x.pdf' }, api, {} as never);
    assert.equal(outside.isError, true);
    assert.match(textOf(outside), /越界/);
    const noUid = await upload.execute({ filePath: 'report.pdf' }, api, {} as never);
    assert.equal(noUid.isError, true);
    assert.match(textOf(noUid), /缺少 uid/);
    assert.equal(received.length, 2, '本地校验未过的调用不应下发到扩展');
  } finally {
    ws.close();
    await detach();
    await new Promise<void>((r) => server.close(() => r()));
    fs.rmSync(wsRoot, { recursive: true, force: true });
  }
});

test('plugin: browser_click returns structured browser_upload guidance when file chooser is blocked, and prompt warns against clicking file inputs', async () => {
  const services = {
    browserExtCall: async () => ({
      ok: true as const,
      assetId: 'asset_test',
      label: '测试资产',
      result: {
        uid: 'e5',
        clicked: false,
        blocked: true,
        blockedReason: 'file_chooser',
        trigger: 'label_for_file',
        suggestedTool: 'browser_upload',
        message: '该元素是文件选择口，请改用 browser_upload 工具并提供工作区文件路径。',
        accept: '.pdf,.png',
        inputId: 'file-up',
      },
    }),
  };
  const plugin = createBrowserExtPlugin(services as never);
  const click = plugin.tools!.find((t) => t.name === 'browser_click')!;
  const res = await click.execute({ uid: 'e5' }, { conversationId: 'dm:x' } as never, {} as never);
  assert.equal(res.isError, undefined);
  const txt = textOf(res);
  assert.equal(txt.includes('已点击 e5'), false, '被拦截时不得误报已点击');
  assert.match(txt, /该元素是文件选择口，请改用 browser_upload 工具并提供工作区文件路径/);
  assert.match(txt, /未触发点击 e5/);
  assert.deepEqual(res.details, {
    uid: 'e5',
    clicked: false,
    blocked: true,
    blockedReason: 'file_chooser',
    trigger: 'label_for_file',
    suggestedTool: 'browser_upload',
    inputId: 'file-up',
    accept: '.pdf,.png',
  });
  assert.match(click.description, /文件选择/);
  assert.match(click.description, /browser_upload/);
});

test('plugin r8: hidden file input renders [文件控件][隐藏]; click notes auto-scroll', async () => {
  const services = {
    browserExtCall: async (input: { tool: string }) => {
      if (input.tool === 'snapshot') {
        return {
          ok: true as const,
          assetId: 'asset_test',
          label: '测试资产',
          result: {
            url: 'http://example.test/up',
            title: 'Up',
            currentTabId: 1,
            tabs: [],
            elements: [
              { uid: 'e1', tag: 'input', role: 'button', name: '传图', type: 'file', kind: 'file', fileHidden: true, accept: 'image/*', disabled: false, inViewport: false },
              { uid: 'e2', tag: 'input', role: 'button', name: '可见文件口', type: 'file', kind: 'file', disabled: false, inViewport: true },
            ],
            totalElements: 2,
            truncated: false,
            consoleErrors: [],
          },
        };
      }
      return {
        ok: true as const,
        assetId: 'asset_test',
        result: {
          uid: 'e9',
          scrolledIntoView: true,
          changed: { urlBefore: 'http://example.test/up', urlAfter: 'http://example.test/up', urlChanged: false, textChanged: false },
          newTextSnippet: '',
        },
      };
    },
  };
  const plugin = createBrowserExtPlugin(services as never);
  const snapshot = plugin.tools!.find((t) => t.name === 'browser_snapshot')!;
  const snap = await snapshot.execute({}, { conversationId: 'dm:x' } as never, {} as never);
  assert.equal(snap.isError, undefined, textOf(snap));
  const snapText = textOf(snap);
  assert.match(snapText, /\[文件控件 accept=image\/\*\] \[隐藏\]/);
  assert.equal((snapText.match(/\[隐藏\]/g) || []).length, 1, '只有被藏起来的文件口带 [隐藏]');
  const click = plugin.tools!.find((t) => t.name === 'browser_click')!;
  const res = await click.execute({ uid: 'e9' }, { conversationId: 'dm:x' } as never, {} as never);
  assert.equal(res.isError, undefined, textOf(res));
  assert.match(textOf(res), /已自动滚动后操作/);
});

test('plugin r8: upload result wording switches honestly for drop, cleared-after-dispatch, and captured file inputs', async () => {
  const wsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-r8-upload-'));
  try {
    fs.writeFileSync(path.join(wsRoot, 'up.txt'), 'abc');
    let nextResult: Record<string, unknown> = {
      uid: 'e3',
      mode: 'drop',
      dispatched: 3,
      dropHandled: false,
      defaultPrevented: { dragenter: false, dragover: false, drop: false },
      changed: { urlChanged: false, textChanged: false, mediaChanged: false },
      // 即便旧版扩展仍伪造 files，平台也不得展示成「页面回读」。
      files: [{ name: 'up.txt', size: 3, type: 'text/plain' }],
    };
    const services = {
      browserExtCall: async () => ({ ok: true as const, assetId: 'asset_test', result: nextResult }),
    };
    const plugin = createBrowserExtPlugin(services as never);
    const upload = plugin.tools!.find((t) => t.name === 'browser_upload')!;
    const api = { conversationId: 'dm:x', env: { absolutePath: async () => ({ ok: true, value: wsRoot }) } };

    const dropRes = await upload.execute({ uid: 'e3', filePath: 'up.txt' }, api as never, {} as never);
    assert.equal(dropRes.isError, undefined, textOf(dropRes));
    assert.match(textOf(dropRes), /派发 dragenter\/dragover\/drop 事件/);
    assert.match(textOf(dropRes), /页面是否接收未知/);
    assert.match(textOf(dropRes), /未被 preventDefault/);
    assert.match(textOf(dropRes), /browser_snapshot 或 browser_screenshot/);
    assert.doesNotMatch(textOf(dropRes), /页面回读/);

    nextResult = {
      uid: 'e3',
      mode: 'drop',
      dispatched: 3,
      dropHandled: true,
      defaultPrevented: { dragenter: false, dragover: true, drop: true },
      changed: { urlChanged: false, textChanged: false, mediaChanged: true },
      files: [],
    };
    const dropChangedRes = await upload.execute({ uid: 'e3', filePath: 'up.txt' }, api as never, {} as never);
    assert.match(textOf(dropChangedRes), /页面可能已响应/);
    assert.match(textOf(dropChangedRes), /图片\/画布有变化/);

    nextResult = {
      uid: 'fc1',
      mode: 'input',
      captured: true,
      uploadUid: 'fc1',
      clearedAfterDispatch: true,
      assignedFiles: [{ name: 'up.txt', size: 3, type: 'text/plain' }],
      files: [],
    };
    const clearedRes = await upload.execute({ uid: 'fc1', filePath: 'up.txt' }, api as never, {} as never);
    assert.equal(clearedRes.isError, undefined, textOf(clearedRes));
    assert.match(textOf(clearedRes), /已捕获的文件控件 fc1/);
    assert.match(textOf(clearedRes), /派发 input\/change 事件后控件被页面清空/);
    assert.match(textOf(clearedRes), /browser_snapshot 或 browser_screenshot/);

    const clickServices = {
      browserExtCall: async () => ({
        ok: true as const,
        assetId: 'asset_test',
        result: {
          uid: 'e5',
          clicked: false,
          blocked: true,
          blockedReason: 'file_chooser',
          trigger: 'js_file_input_click',
          suggestedTool: 'browser_upload',
          uploadUid: 'fc1',
          capturedInput: true,
          message: '该元素是文件选择口，请改用 browser_upload 工具并提供工作区文件路径。已捕获该文件控件，可直接对 uid=fc1 调用 browser_upload。',
        },
      }),
    };
    const click = createBrowserExtPlugin(clickServices as never).tools!.find((t) => t.name === 'browser_click')!;
    const blockedRes = await click.execute({ uid: 'e5' }, api as never, {} as never);
    assert.match(textOf(blockedRes), /uid=fc1/);
    assert.equal((blockedRes.details as Record<string, unknown>).uploadUid, 'fc1');
    assert.equal((blockedRes.details as Record<string, unknown>).capturedInput, true);
  } finally {
    fs.rmSync(wsRoot, { recursive: true, force: true });
  }
});

test('plugin r18: snapshot forwards offset/limit and prints pagination hints', async () => {
  const calls: Array<Record<string, unknown>> = [];
  const services = {
    browserExtCall: async (input: { params: Record<string, unknown> }) => {
      calls.push(input.params);
      return {
        ok: true as const,
        assetId: 'asset_test',
        label: '测试资产',
        result: {
          url: 'http://example.test/list',
          title: 'List',
          currentTabId: 7,
          tabs: [],
          elements: Array.from({ length: 5 }, (_, i) => ({
            uid: `e${251 + i}g2`,
            tag: 'button',
            role: 'button',
            name: `按钮${251 + i}`,
            type: '',
            disabled: false,
            inViewport: true,
          })),
          totalElements: 260,
          listTotal: 260,
          listStart: 250,
          listEnd: 255,
          nextOffset: 255,
          hasMore: true,
          budgetLimited: true,
          truncated: false,
        },
      };
    },
  };
  const plugin = createBrowserExtPlugin(services as never);
  const tool = plugin.tools!.find((t) => t.name === 'browser_snapshot')!;
  const result = await tool.execute({ offset: 250, limit: 5 }, { conversationId: 'dm:x' } as never, {} as never);
  assert.equal(result.isError, undefined, textOf(result));
  assert.equal(calls[0].offset, 250);
  assert.equal(calls[0].limit, 5);
  const text = textOf(result);
  assert.match(text, /本次列出第 251–255 个（共 260 个），继续列表用 offset=255/);
  assert.match(text, /e251g2 button/);
  assert.match(text, /e255g2 button/);
  assert.match(text, /还有 5 个未列出/);

  // 末页（没有下一页）：仍要说清范围，不能让人误以为这是全量列表。
  const lastPageServices = {
    browserExtCall: async () => ({
      ok: true as const,
      assetId: 'asset_test',
      result: {
        url: 'http://example.test/list',
        title: 'List',
        currentTabId: 7,
        tabs: [],
        elements: [{ uid: 'e260g2', tag: 'button', role: 'button', name: '按钮259', disabled: false }],
        totalElements: 260,
        listTotal: 260,
        listStart: 259,
        listEnd: 260,
        nextOffset: null,
        hasMore: false,
        truncated: false,
      },
    }),
  };
  const lastPlugin = createBrowserExtPlugin(lastPageServices as never);
  const lastTool = lastPlugin.tools!.find((t) => t.name === 'browser_snapshot')!;
  const lastPage = await lastTool.execute({ offset: 259 }, { conversationId: 'dm:x' } as never, {} as never);
  assert.equal(lastPage.isError, undefined, textOf(lastPage));
  assert.match(textOf(lastPage), /本次列出第 260–260 个（共 260 个），已到末尾/);
  assert.doesNotMatch(textOf(lastPage), /继续列表用 offset/, '末页不该再提示 offset');
});

test('plugin r18: browser_find forwards semantic fields and formats matches/suggestions', async () => {
  const calls: Array<Record<string, unknown>> = [];
  let mode: 'match' | 'suggest' = 'match';
  const services = {
    browserExtCall: async (input: { params: Record<string, unknown> }) => {
      calls.push(input.params);
      const base = { url: 'http://example.test/form', scanned: 260, limited: false };
      if (mode === 'match') {
        return {
          ok: true as const,
          assetId: 'asset_test',
          result: {
            ...base,
            matches: [{ uid: 'e12g3', role: 'combobox', name: '国家', tag: 'select', text: '中国 美国 日本' }],
            totalMatched: 1,
            suggestions: [],
          },
        };
      }
      return {
        ok: true as const,
        assetId: 'asset_test',
        result: {
          ...base,
          matches: [],
          totalMatched: 0,
          suggestions: [{ uid: 'e4g3', role: 'button', name: '取消订单', tag: 'button', text: '取消订单' }],
        },
      };
    },
  };
  const plugin = createBrowserExtPlugin(services as never);
  const tool = plugin.tools!.find((t) => t.name === 'browser_find')!;
  assert.equal(tool.description, renderPrompt('tools/browser_find'));

  const hit = await tool.execute(
    { role: 'combobox', label: '国家', scope: 'e1g3', limit: 5 },
    { conversationId: 'dm:x' } as never,
    {} as never,
  );
  assert.equal(hit.isError, undefined, textOf(hit));
  assert.equal(calls[0].role, 'combobox');
  assert.equal(calls[0].label, '国家');
  // 容器限定走 scopeUid：wire 上的 scope 是平台注入的会话作用域，不得被模型参数占用。
  assert.equal(calls[0].scopeUid, 'e1g3');
  assert.equal(calls[0].scope, undefined, 'scope 保留给平台注入的会话作用域');
  assert.equal(calls[0].limit, 5);
  assert.match(textOf(hit), /e12g3 combobox「国家」/);
  assert.match(textOf(hit), /browser_select/);

  mode = 'suggest';
  const miss = await tool.execute({ text: '登录' }, { conversationId: 'dm:x' } as never, {} as never);
  assert.equal(miss.isError, undefined, textOf(miss));
  assert.match(textOf(miss), /没有找到匹配元素/);
  assert.match(textOf(miss), /相近候选/);
  assert.match(textOf(miss), /e4g3 button「取消订单」/);

  const empty = await tool.execute({}, { conversationId: 'dm:x' } as never, {} as never);
  assert.equal(empty.isError, true);
  assert.match(textOf(empty), /至少给一个匹配字段/);
  assert.equal(calls.length, 2, '空条件不应下发扩展');
});

test('plugin r18: browser_select forwards selector and reports native/custom outcomes honestly', async () => {
  const calls: Array<Record<string, unknown>> = [];
  let result: Record<string, unknown> = {
    uid: 'e12g3',
    mode: 'native',
    committed: true,
    selected: { label: '美国', value: 'US', index: 243 },
    previousValue: 'CN',
    readback: { index: 243, value: 'US', label: '美国' },
  };
  const services = {
    browserExtCall: async (input: { params: Record<string, unknown> }) => {
      calls.push(input.params);
      return { ok: true as const, assetId: 'asset_test', result };
    },
  };
  const plugin = createBrowserExtPlugin(services as never);
  const tool = plugin.tools!.find((t) => t.name === 'browser_select')!;
  assert.equal(tool.description, renderPrompt('tools/browser_select'));

  const native = await tool.execute(
    { uid: 'e12g3', label: '美国', value: 'US' },
    { conversationId: 'dm:x' } as never,
    {} as never,
  );
  assert.equal(native.isError, undefined, textOf(native));
  assert.equal(calls[0].uid, 'e12g3');
  assert.equal(calls[0].label, '美国');
  assert.equal(calls[0].value, 'US');
  assert.match(textOf(native), /已选中「美国」（value=US）/);
  assert.match(textOf(native), /原值：CN/);
  assert.match(textOf(native), /selectedIndex=243/);

  // 原生 select 带回可读的原值文本时优先用它（value 对人不友好）。
  result = {
    uid: 'e12g3',
    mode: 'native',
    committed: true,
    selected: { label: '日本', value: 'JP', index: 2 },
    previousValue: 'US',
    previousLabel: '美国',
    readback: { index: 2, value: 'JP', label: '日本' },
  };
  const readablePrev = await tool.execute(
    { uid: 'e12g3', value: 'JP' },
    { conversationId: 'dm:x' } as never,
    {} as never,
  );
  assert.equal(readablePrev.isError, undefined, textOf(readablePrev));
  assert.match(textOf(readablePrev), /原值：美国/);
  assert.doesNotMatch(textOf(readablePrev), /原值：US/);

  result = {
    uid: 'e13g3',
    mode: 'custom',
    committed: true,
    selected: { label: '美国', value: '' },
    previousValue: '请选择',
    readback: { display: '美国' },
  };
  const custom = await tool.execute(
    { uid: 'e13g3', index: 243 },
    { conversationId: 'dm:x' } as never,
    {} as never,
  );
  assert.equal(custom.isError, undefined, textOf(custom));
  assert.equal(calls[1].uid, 'e12g3');
  assert.equal(calls[1].value, 'JP');
  assert.equal(calls[2].index, 243);
  assert.match(textOf(custom), /已选中「美国」/);
  assert.match(textOf(custom), /触发器当前显示：美国/);

  result = {
    uid: 'e13g3',
    mode: 'custom',
    committed: false,
    highlighted: true,
    selected: { label: '美国', value: '' },
    previousValue: '请选择',
    readback: { display: '请选择' },
  };
  const uncommitted = await tool.execute(
    { uid: 'e13g3', label: '美国' },
    { conversationId: 'dm:x' } as never,
    {} as never,
  );
  assert.equal(uncommitted.isError, true, '只高亮未提交不能回 ok');
  assert.match(textOf(uncommitted), /没有变化/);
  assert.match(textOf(uncommitted), /键盘方向键\/回车/);

  const missingUid = await tool.execute({ label: '美国' }, { conversationId: 'dm:x' } as never, {} as never);
  assert.equal(missingUid.isError, true);
  assert.match(textOf(missingUid), /缺少 uid/);
  const noSelector = await tool.execute({ uid: 'e12g3' }, { conversationId: 'dm:x' } as never, {} as never);
  assert.equal(noSelector.isError, true);
  assert.match(textOf(noSelector), /label \/ value \/ index/);
  const badIndex = await tool.execute(
    { uid: 'e12g3', index: -1 },
    { conversationId: 'dm:x' } as never,
    {} as never,
  );
  assert.equal(badIndex.isError, true);
  assert.match(textOf(badIndex), /从 0 开始的整数/);
  assert.equal(calls.length, 4, '无效参数不应下发扩展');
});

test('plugin r19: browser_wait 回执说明为什么停，超时把当前状态一起带回', async () => {
  const calls: Array<{ tool: string; params?: Record<string, unknown>; timeoutMs?: number }> = [];
  let result: Record<string, unknown> = {
    condition: 'networkIdle',
    reason: 'idle',
    elapsedMs: 3520,
    timeoutMs: 5000,
    idleMs: 500,
    detail: '',
    state: { trackingAvailable: true, inflight: 0, quietMs: 520, pending: [] },
    url: 'https://x.test/',
  };
  const services = {
    browserExtCall: async (input: { tool: string; params?: Record<string, unknown>; timeoutMs?: number }) => {
      calls.push(input);
      return { ok: true as const, assetId: 'asset_test', label: '测试资产', result };
    },
  };
  const plugin = createBrowserExtPlugin(services as never);
  const wait = plugin.tools!.find((t) => t.name === 'browser_wait')!;
  const api = { conversationId: 'dm:x' } as never;

  const ok = await wait.execute({ condition: 'networkIdle', timeoutMs: 6000 }, api, {} as never);
  assert.equal(ok.isError, undefined, textOf(ok));
  assert.match(textOf(ok), /网络空闲（networkIdle）/);
  assert.match(textOf(ok), /耗时 3520ms/);
  assert.equal(calls[0]!.params!.condition, 'networkIdle');
  assert.ok((calls[0]!.timeoutMs ?? 0) > 6000, '中继超时要按这次等待的上限放宽，不能被默认 30s 掐断');

  result = {
    condition: 'networkIdle',
    reason: 'timeout',
    elapsedMs: 5000,
    timeoutMs: 5000,
    idleMs: 500,
    detail: '还有 2 个请求没结束：/api/a（已 4800ms）',
    state: {
      trackingAvailable: true,
      inflight: 2,
      quietMs: 0,
      pending: [{ url: 'https://x.test/api/a', method: 'GET', ageMs: 4800 }],
    },
  };
  const timedOut = await wait.execute({ condition: 'networkIdle' }, api, {} as never);
  assert.equal(timedOut.isError, true);
  assert.match(textOf(timedOut), /等待超时/);
  assert.match(textOf(timedOut), /还有 2 个请求没结束/);
  assert.match(textOf(timedOut), /调大 timeoutMs/);

  const before = calls.length;
  const missing = await wait.execute({ condition: 'elementReady' }, api, {} as never);
  assert.equal(missing.isError, true);
  assert.match(textOf(missing), /需要 uid/);
  const bad = await wait.execute({ condition: 'idle' }, api, {} as never);
  assert.equal(bad.isError, true);
  assert.match(textOf(bad), /load \/ networkIdle/);
  assert.equal(calls.length, before, '参数不合法时不发命令');
});

test('plugin r19: browser_act 逐步回执、失败定位与 stopOnError:false', async () => {
  const calls: Array<{ tool: string; params?: Record<string, unknown>; timeoutMs?: number }> = [];
  let result: Record<string, unknown> = {};
  const services = {
    browserExtCall: async (input: { tool: string; params?: Record<string, unknown>; timeoutMs?: number }) => {
      calls.push(input);
      return { ok: true as const, assetId: 'asset_test', label: '测试资产', result };
    },
  };
  const plugin = createBrowserExtPlugin(services as never);
  const act = plugin.tools!.find((t) => t.name === 'browser_act')!;
  const api = { conversationId: 'dm:x' } as never;
  const steps = [
    { action: 'click', uid: 'e1g1' },
    { action: 'fill', uid: 'e2g1', text: '张三' },
    { action: 'select', uid: 'e3g1', label: '美国' },
    { action: 'fill', uid: 'e4g1', text: '必填' },
    { action: 'press', key: 'Enter' },
    { action: 'wait', condition: 'networkIdle' },
  ];

  result = {
    steps: [
      { index: 1, action: 'click', ok: true, summary: '已点击 e1g1（可见文本有变化）' },
      { index: 2, action: 'fill', ok: true, summary: '已填写 e2g1（2 字符）' },
      { index: 3, action: 'select', ok: true, summary: '已选中「美国」' },
      { index: 4, action: 'fill', ok: true, summary: '已填写 e4g1（2 字符）' },
      { index: 5, action: 'press', ok: true, summary: '已按下 Enter' },
      { index: 6, action: 'wait', ok: true, summary: '等待结束：networkIdle（860ms，idle）' },
    ],
    planned: 6,
    completed: 6,
    failed: null,
    stopOnError: true,
    navigatedUrl: '',
    url: 'https://x.test/',
  };
  const allOk = await act.execute({ steps }, api, {} as never);
  assert.equal(allOk.isError, undefined, textOf(allOk));
  assert.match(textOf(allOk), /批量操作 6 步：全部完成（6 步）/);
  assert.match(textOf(allOk), /1\. 已点击 e1g1（可见文本有变化）/);
  assert.match(textOf(allOk), /6\. 等待结束：networkIdle（860ms，idle）/);
  assert.equal(calls[0]!.params!.stopOnError, true);
  assert.ok((calls[0]!.timeoutMs ?? 0) > 30_000, '一批多步要按步数放宽中继超时');

  result = {
    steps: [
      { index: 1, action: 'click', ok: true, summary: '已点击 e1g1（未检测到变化）' },
      { index: 2, action: 'fill', ok: true, summary: '已填写 e2g1（2 字符）' },
      { index: 3, action: 'select', ok: true, summary: '已选中「美国」' },
      {
        index: 4,
        action: 'fill',
        ok: false,
        code: 'not_settable',
        errorClass: 'not_committed',
        message: '元素 e4g1 不可填写：它不是可填写的输入框，或已禁用/只读。',
        advice: '下拉只高亮没提交：改用键盘方向键/回车确认，或先 browser_click 展开再点选项。',
      },
    ],
    planned: 6,
    completed: 3,
    stopOnError: false,
    navigatedUrl: '',
    failed: {
      index: 4,
      action: 'fill',
      errorClass: 'not_committed',
      message: '元素 e4g1 不可填写：它不是可填写的输入框，或已禁用/只读。',
      advice: '下拉只高亮没提交：改用键盘方向键/回车确认，或先 browser_click 展开再点选项。',
    },
    url: 'https://x.test/',
  };
  const partial = await act.execute({ steps, stopOnError: false }, api, {} as never);
  assert.equal(partial.isError, true);
  assert.match(textOf(partial), /完成 3 步，第 4 步（填写）失败/);
  assert.match(textOf(partial), /4\. 失败（填写）：元素 e4g1 不可填写/);
  assert.match(textOf(partial), /错误分类：只高亮未提交/);
  assert.match(textOf(partial), /建议：/);
  assert.equal(calls[1]!.params!.stopOnError, false);

  const empty = await act.execute({ steps: [] }, api, {} as never);
  assert.equal(empty.isError, true);
  assert.match(textOf(empty), /至少 1 步/);
  const tooMany = await act.execute(
    { steps: Array.from({ length: 21 }, () => ({ action: 'press', key: 'Tab' })) },
    api,
    {} as never,
  );
  assert.equal(tooMany.isError, true);
  assert.match(textOf(tooMany), /最多 20 步/);
});

test('plugin: 失败回执在扩展版本 outdated 时实时追加更新提示，成功/最新/未知/无 assetId 不追加', async () => {
  const prevExtDir = process.env.PI_BOT_BROWSER_EXTENSION_DIR;
  const extDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-ext-builtin-'));
  fs.writeFileSync(path.join(extDir, 'manifest.json'), JSON.stringify({ version: '0.3.0', key: 'fake-key' }));
  process.env.PI_BOT_BROWSER_EXTENSION_DIR = extDir;
  try {
    let liveVersion: string | undefined = '0.2.0';
    let versionLookups = 0;
    let shouldFail = true;
    let includeAssetId = true;
    const services = {
      browserExtCall: async () =>
        shouldFail
          ? {
              ok: false as const,
              ...(includeAssetId ? { assetId: 'asset_old' } : {}),
              code: 'missing_uid',
              message: 'uid 必填：先取快照拿到元素 uid 再操作。',
            }
          : {
              ok: true as const,
              assetId: 'asset_old',
              label: '测试资产',
              result: { url: 'https://example.test', title: 'OK', currentTabId: 1, elements: [] },
            },
      browserExtAssetVersion: (assetId: string) => {
        versionLookups += 1;
        return assetId === 'asset_old' ? liveVersion : undefined;
      },
    };
    const plugin = createBrowserExtPlugin(services as never);
    const click = plugin.tools!.find((t) => t.name === 'browser_click')!;
    const snapshot = plugin.tools!.find((t) => t.name === 'browser_snapshot')!;
    const api = { conversationId: 'dm:hint-test' } as never;

    // 旧扩展收到坐标点击报 missing_uid：保留 code=missing_uid 并追加更新提示。
    const outdatedRes = await click.execute({ x: 10, y: 20 }, api, {} as never);
    assert.equal(outdatedRes.isError, true);
    assert.equal(
      textOf(outdatedRes),
      'uid 必填：先取快照拿到元素 uid 再操作。（code=missing_uid）\n' +
        '（提示：当前浏览器扩展 v0.2.0 旧于平台内置 v0.3.0，部分新功能不可用；请让用户在 设置 → 浏览器 更新扩展。）',
    );
    assert.equal(versionLookups, 1);

    // 同一个 plugin 实例下成功回执不刷屏提示（即使版本仍旧）。
    shouldFail = false;
    const okRes = await snapshot.execute({}, api, {} as never);
    assert.notEqual(okRes.isError, true);
    assert.doesNotMatch(textOf(okRes), /旧于平台内置/);
    assert.equal(versionLookups, 1);

    // 实时读版本：依次切到 0.3.0 / 0.4.0 / undefined，提示立即消失。
    shouldFail = true;
    for (const next of ['0.3.0', '0.4.0', undefined]) {
      liveVersion = next;
      const res = await click.execute({ x: 10, y: 20 }, api, {} as never);
      assert.equal(res.isError, true);
      assert.equal(textOf(res), 'uid 必填：先取快照拿到元素 uid 再操作。（code=missing_uid）');
    }
    assert.equal(versionLookups, 4);

    // 缺 assetId（如 multiple_assets / not_connected）不查版本也不提示。
    liveVersion = '0.2.0';
    includeAssetId = false;
    const noAssetRes = await click.execute({ x: 10, y: 20 }, api, {} as never);
    assert.equal(noAssetRes.isError, true);
    assert.doesNotMatch(textOf(noAssetRes), /旧于平台内置/);
    assert.equal(versionLookups, 4);

    // 内置 manifest 读不到时不提示、不报错。
    includeAssetId = true;
    process.env.PI_BOT_BROWSER_EXTENSION_DIR = path.join(extDir, 'missing');
    const missingManifestRes = await click.execute({ x: 10, y: 20 }, api, {} as never);
    assert.equal(missingManifestRes.isError, true);
    assert.doesNotMatch(textOf(missingManifestRes), /旧于平台内置/);

    // 未提供 browserExtAssetVersion 的旧 mock 照常工作且不提示。
    process.env.PI_BOT_BROWSER_EXTENSION_DIR = extDir;
    const legacyPlugin = createBrowserExtPlugin({ browserExtCall: services.browserExtCall } as never);
    const legacyClick = legacyPlugin.tools!.find((t) => t.name === 'browser_click')!;
    const legacyRes = await legacyClick.execute({ x: 10, y: 20 }, api, {} as never);
    assert.equal(legacyRes.isError, true);
    assert.doesNotMatch(textOf(legacyRes), /旧于平台内置/);
  } finally {
    if (prevExtDir === undefined) delete process.env.PI_BOT_BROWSER_EXTENSION_DIR;
    else process.env.PI_BOT_BROWSER_EXTENSION_DIR = prevExtDir;
    fs.rmSync(extDir, { recursive: true, force: true });
  }
});

test('plugin: browser_act 拦截步骤显示 uploadUid，且步骤失败在扩展 outdated 时追加更新提示', async () => {
  const prevExtDir = process.env.PI_BOT_BROWSER_EXTENSION_DIR;
  const extDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-ext-act-'));
  fs.writeFileSync(path.join(extDir, 'manifest.json'), JSON.stringify({ version: '0.3.2', key: 'fake-key' }));
  process.env.PI_BOT_BROWSER_EXTENSION_DIR = extDir;
  try {
    let liveVersion: string | undefined = '0.3.1';
    let nextResult: Record<string, unknown> = {};
    const services = {
      browserExtCall: async () => ({
        ok: true as const,
        assetId: 'asset_act',
        label: '测试资产',
        result: nextResult,
      }),
      browserExtAssetVersion: (assetId: string) => (assetId === 'asset_act' ? liveVersion : undefined),
    };
    const plugin = createBrowserExtPlugin(services as never);
    const act = plugin.tools!.find((t) => t.name === 'browser_act')!;
    const api = { conversationId: 'dm:act-review' } as never;

    // 1) P2-2: 旧 summary 没带 uid=fc1 时，formatActResult 从 step.result 补齐；已含 uid=fc1 时不重复；uid=fc10 不误判为 fc1。
    nextResult = {
      steps: [
        {
          index: 1,
          action: 'click',
          ok: true,
          summary: '未点击 e5g1：是文件选择口，改用 browser_upload',
          result: { blocked: true, uploadUid: 'fc1', capturedInput: true },
        },
        {
          index: 2,
          action: 'click',
          ok: true,
          summary: '未点击 e6g1：是文件选择口（已捕获控件 uid=fc2），改用 browser_upload',
          result: { blocked: true, uploadUid: 'fc2', capturedInput: true },
        },
        {
          index: 3,
          action: 'click',
          ok: true,
          summary: '未点击 e7g1：是文件选择口（注意 uid=fc10），改用 browser_upload',
          result: { blocked: true, uploadUid: 'fc1', capturedInput: true },
        },
      ],
      planned: 3,
      completed: 3,
      failed: null,
      url: 'https://x.test/',
    };
    const blockedOk = await act.execute({ steps: [{ action: 'click', uid: 'e5g1' }] }, api, {} as never);
    assert.equal(blockedOk.isError, undefined);
    const blockedText = textOf(blockedOk);
    assert.match(blockedText, /1\. 未点击 e5g1：是文件选择口，改用 browser_upload（已捕获控件 uid=fc1，可直接对 uid=fc1 调用 browser_upload）/);
    assert.equal((blockedText.match(/uid=fc2/g) ?? []).length, 1, '已包含 uid=fc2 时不重复追加');
    assert.match(blockedText, /3\. 未点击 e7g1：.*已捕获控件 uid=fc1/);
    assert.doesNotMatch(blockedText, /旧于平台内置/, '全部步骤成功时不刷屏过旧提示');

    // 2) P2-4: cmdAct 顶层 ok:true 但步骤失败（isError:true）且版本 outdated 时追加更新提示。
    nextResult = {
      steps: [
        { index: 1, action: 'click', ok: false, code: 'stale_uid', errorClass: 'stale_uid', message: 'boom' },
      ],
      planned: 1,
      completed: 0,
      failed: { index: 1, action: 'click', errorClass: 'stale_uid', advice: '请重新取快照。' },
      url: 'https://x.test/',
    };
    const failedOutdated = await act.execute({ steps: [{ action: 'click', uid: 'e5g1' }] }, api, {} as never);
    assert.equal(failedOutdated.isError, true);
    assert.match(
      textOf(failedOutdated),
      /（提示：当前浏览器扩展 v0\.3\.1 旧于平台内置 v0\.3\.2，部分新功能不可用；请让用户在 设置 → 浏览器 更新扩展。）$/,
    );

    // 3) 扩展已是最新版本时，步骤失败不追加过旧提示。
    liveVersion = '0.3.2';
    const failedUpToDate = await act.execute({ steps: [{ action: 'click', uid: 'e5g1' }] }, api, {} as never);
    assert.equal(failedUpToDate.isError, true);
    assert.doesNotMatch(textOf(failedUpToDate), /旧于平台内置/);
  } finally {
    if (prevExtDir === undefined) delete process.env.PI_BOT_BROWSER_EXTENSION_DIR;
    else process.env.PI_BOT_BROWSER_EXTENSION_DIR = prevExtDir;
    fs.rmSync(extDir, { recursive: true, force: true });
  }
});
