/**
 * ACP 平台 MCP 桥开放浏览器扩展工具（browser_*）的完整契约测试：
 * 1. 全会话工具清单、alwaysLoad 与 browser.allowEval 热开关；
 * 2. 多浏览器名称路由、multiple_assets 提示与 scope 平台强制注入；
 * 3. 只读工具（含 browser_emulate）在 standard / strict 下免审批直放；
 * 4. browser_screenshot 多模态 image content block（HTTP /mcp + stdio 子进程）与输出摘要防 base64 泄露；
 * 5. 写操作审批门禁（standard 批准/拒绝/中止/超时、strict 拒、open 放、后台会话、OneShot 防双弹窗 + 注入时钟过期）；
 * 6. browser_upload 与 browser_har 的工作区边界、secrets 硬拦截与 revealSensitive 开关；
 * 7. tool-mapping 与 permission-gate 识别 pibot-platform browser_* 且不误认外部 playwright MCP。
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import './helpers/hermetic-models.js';

const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-acp-browser-'));
const dataDir = path.join(testDir, 'data');
const workspaceDir = path.join(testDir, 'workspace');
fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
fs.mkdirSync(workspaceDir, { recursive: true });

process.env.PI_BOT_DATA = dataDir;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');
const { PATHS } = await import('../src/config.js');
const { saveSecurityPolicy } = await import('../src/domain/security.js');
const { writeGlobalSettings } = await import('../src/domain/settings.js');
const {
  BROWSER_EXT_DECLARED_TOOL_NAMES,
  MAX_CONCURRENT_SCREENSHOTS_GLOBAL,
  MAX_CONCURRENT_SCREENSHOTS_PER_CONV,
  MAX_SCREENSHOT_BASE64_CHARS,
  MAX_SCREENSHOT_EDGE,
  createBrowserExtPlugin,
} = await import('../src/plugins/browser-ext.js');
const { validateEmulateArgs } = await import('../src/plugins/browser-ext-emulate.js');
const { BROWSER_WRITE_TOOLS } = await import('../src/runtime/browser-ext/approval.js');
const { AcpPlatformBridge } = await import('../src/runtime/acp-platform-bridge.js');
const { OneShotApprovalStore, canonicalToolArgsFingerprint } = await import(
  '../src/runtime/acp-platform-bridge/approval-ticket.js'
);
const { createAcpPermissionHandler } = await import('../src/runtime/acp/permission-gate.js');
const { extractToolUpdateOutput } = await import('../src/runtime/acp/protocol-options.js');
const { extractTrustedPlatformToolName, mapAcpToolKindToRegisteredName } = await import(
  '../src/runtime/acp/tool-mapping.js'
);
const { browserExtBuiltinVersion } = await import('../src/runtime/browser-ext/package.js');
const { BROWSER_EXT_WS_PATH } = await import('../src/runtime/browser-ext/relay.js');
const { conversationIdOf } = await import('../src/domain/conversation-id.js');
const { BACKGROUND_CONTEXT } = await import('@earendil-works/chord/context');

const stdioBridgePath = fileURLToPath(new URL('../src/runtime/acp-mcp-stdio.mjs', import.meta.url));
const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=';

await platform.ready;

const wsServer = http.createServer();
const detachRelay = platform.browserExt.attach(wsServer);
await new Promise<void>((resolve) => wsServer.listen(0, '127.0.0.1', () => resolve()));
const wsAddr = wsServer.address();
assert.ok(wsAddr && typeof wsAddr !== 'string');
const wsBaseUrl = `ws://127.0.0.1:${wsAddr.port}${BROWSER_EXT_WS_PATH}`;

interface RecordedExtCommand {
  label: string;
  tool: string;
  params: Record<string, unknown>;
}

interface MockExtHandle {
  label: string;
  assetId: string;
  ws: WebSocket;
  close: () => Promise<void>;
}

const mockClients: MockExtHandle[] = [];

async function connectMockBrowser(
  instanceId: string,
  label: string,
  handler: (tool: string, params: Record<string, unknown>) => unknown,
  commands: RecordedExtCommand[],
): Promise<MockExtHandle> {
  const issued = platform.browserExt.issueBrowserLoginToken(instanceId, label, label);
  const ws = new WebSocket(wsBaseUrl, [`pibot.token.${issued.token}`]);
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  ws.on('message', (raw) => {
    const msg = JSON.parse(String(raw)) as {
      kind?: string;
      id?: string;
      tool?: string;
      params?: Record<string, unknown>;
    };
    if (msg.kind !== 'command' || !msg.id || !msg.tool) return;
    const params = msg.params ?? {};
    commands.push({ label, tool: msg.tool, params });
    try {
      const result = handler(msg.tool, params);
      ws.send(JSON.stringify({ kind: 'result', id: msg.id, ok: true, result }));
    } catch (error) {
      ws.send(
        JSON.stringify({
          kind: 'result',
          id: msg.id,
          ok: false,
          error: { code: 'extension_error', message: error instanceof Error ? error.message : String(error) },
        }),
      );
    }
  });
  const handle: MockExtHandle = {
    label,
    assetId: issued.assetId,
    ws,
    close: async () => {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        await new Promise<void>((resolve) => {
          ws.once('close', () => resolve());
          ws.close();
        });
      }
    },
  };
  mockClients.push(handle);
  return handle;
}

const defaultExtHandler = (tool: string, params: Record<string, unknown>) => {
  switch (tool) {
    case 'snapshot':
      return {
        tabId: 10,
        url: 'https://example.test',
        title: 'Example',
        items: [{ uid: 'e1', role: 'button', name: '提交' }],
        total: 1,
        shown: 1,
        offset: 0,
      };
    case 'read':
      return { tabId: 10, url: 'https://example.test', text: '页面正文 hello', truncated: false };
    case 'emulate':
      return {
        tabId: 10,
        emulated: true,
        spec: { device: 'iphone-14', label: 'iPhone 14', width: 390, height: 844, deviceScaleFactor: 3, mobile: true, orientation: 'portrait' },
        probe: { innerWidth: 390, innerHeight: 844, devicePixelRatio: 3, hasTouch: true, userAgent: 'MockUA' },
      };
    case 'screenshot':
      return {
        tabId: 10,
        data: TINY_PNG_BASE64,
        mimeType: 'image/png',
        width: 1,
        height: 1,
      };
    case 'click':
      return { tabId: 10, clicked: true, urlAfter: 'https://example.test/after' };
    case 'navigate':
      return { tabId: 10, url: params.url, created: true, waitedMs: 12 };
    case 'act':
      return { tabId: 10, ok: true, results: [{ index: 0, action: 'click', ok: true }] };
    case 'upload': {
      const fileData = params.fileData as { filename: string; size: number };
      return { tabId: 10, mode: 'input', files: [{ name: fileData.filename, size: fileData.size }] };
    }
    case 'har':
      return {
        tabId: 10,
        entries: 1,
        har: {
          log: {
            version: '1.2',
            entries: [
              {
                request: {
                  headers: [
                    {
                      name: 'Authorization',
                      value: params.revealSensitive === true ? 'Bearer secret-token' : '[已隐藏]',
                    },
                  ],
                },
              },
            ],
          },
        },
      };
    case 'eval':
      return { tabId: 10, hasValue: true, valueText: '"eval-ok"', truncated: false, totalChars: 9 };
    default:
      return { tabId: 10, ok: true };
  }
};

const recordedCommands: RecordedExtCommand[] = [];
const linuxBrowser = await connectMockBrowser('inst-linux', 'Linux · Chrome', defaultExtHandler, recordedCommands);
const macBrowser = await connectMockBrowser('inst-mac', 'macOS · Chrome', defaultExtHandler, recordedCommands);

after(async () => {
  saveSecurityPolicy({ preset: 'standard', backgroundApproval: 'auto_allow' });
  writeGlobalSettings({ 'browser.allowEval': false, 'browser.revealSensitive': false });
  for (const client of mockClients) {
    await client.close();
  }
  await detachRelay();
  await new Promise<void>((resolve) => wsServer.close(() => resolve()));
  await platform.stop();
  fs.rmSync(testDir, { recursive: true, force: true });
});

async function apiJson(method: string, urlPath: string, body?: unknown): Promise<{ status: number; data: any }> {
  const res = await app.request(`http://localhost${urlPath}`, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { status: res.status, data };
}

async function waitFor<T>(
  check: () => T | Promise<T>,
  label: string,
  timeoutMs = 15_000,
): Promise<Exclude<T, false | null | undefined>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await check();
    if (val) return val as Exclude<T, false | null | undefined>;
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  throw new Error(`waitFor timed out: ${label}`);
}

async function pendingApprovalOf(conversationId: string): Promise<any | undefined> {
  const res = await apiJson('GET', '/api/approvals?status=pending');
  assert.equal(res.status, 200);
  return (res.data as any[]).find((row) => row.conversationId === conversationId);
}

async function decideApproval(id: string, decision: 'allow' | 'deny' | 'always'): Promise<void> {
  const res = await apiJson('POST', `/api/approvals/${encodeURIComponent(id)}`, { decision });
  assert.equal(res.status, 200, `approval decision failed: ${JSON.stringify(res.data)}`);
}

async function createBot(name: string): Promise<{ id: string }> {
  const res = await apiJson('POST', '/api/bots', { name });
  assert.equal(res.status, 200);
  return { id: res.data.id as string };
}

function threadsOf(): import('../src/runtime/threads.js').ThreadService {
  return (platform as unknown as { threads: import('../src/runtime/threads.js').ThreadService }).threads;
}

async function createTaskThread(botId: string, taskId: string): Promise<string> {
  const conv = await platform.harnessInstance.createConversation(
    { ownership: { kind: 'ownerless' } },
    BACKGROUND_CONTEXT,
  );
  const cid = String(conv.id);
  const row = await platform.harnessInstance.commit(
    async (tx) =>
      await threadsOf().applyThread(tx, conversationIdOf(cid), { botId, kind: 'task', title: taskId, taskId }),
    BACKGROUND_CONTEXT,
  );
  threadsOf().recordThread(row);
  return cid;
}

async function mcpRequest(
  server: { url: string; headers: Array<{ name: string; value: string }> },
  method: string,
  params: Record<string, unknown>,
  id = 1,
): Promise<any> {
  const res = await fetch(server.url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...Object.fromEntries(server.headers.map((h) => [h.name, h.value])),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  });
  assert.equal(res.status, 200);
  return await res.json();
}

test('1. tools/list：全 6 种会话暴露 17 个浏览器工具并带 alwaysLoad，allowEval 热开关实时生效', async () => {
  writeGlobalSettings({ 'browser.allowEval': false });
  const bridge = new AcpPlatformBridge(() => (platform as any).services);
  try {
    const standardBrowserTools = BROWSER_EXT_DECLARED_TOOL_NAMES.filter((name) => name !== 'browser_eval');
    assert.equal(standardBrowserTools.length, 17);

    for (const kind of ['dm', 'subagent', 'assignment', 'routine', 'swarm', 'swarm_coordinator'] as const) {
      const servers = await bridge.getOrCreateSessionServers({
        botId: 'bot-list',
        conversationId: `conv-kind-${kind}`,
        sessionKind: kind,
      });
      const resp = await mcpRequest(servers.http, 'tools/list', {});
      const tools = resp.result.tools as Array<{ name: string; _meta?: Record<string, unknown> }>;
      const names = new Set(tools.map((t) => t.name));
      for (const toolName of standardBrowserTools) {
        assert.equal(names.has(toolName), true, `${kind} 应包含 ${toolName}`);
      }
      assert.equal(names.has('browser_eval'), false, `${kind} 默认关闭 browser.allowEval 时不应暴露 browser_eval`);
      assert.equal(
        tools.every((t) => t._meta?.['antigravity/alwaysLoad'] === true),
        true,
        `${kind} 全部工具应带 alwaysLoad`,
      );
    }

    // 热开启 allowEval：同一个 bridge 实例无需重建即可看到 browser_eval
    const dmServers = await bridge.getOrCreateSessionServers({
      botId: 'bot-list',
      conversationId: 'conv-kind-dm',
      sessionKind: 'dm',
    });
    writeGlobalSettings({ 'browser.allowEval': true });
    const onResp = await mcpRequest(dmServers.http, 'tools/list', {});
    assert.equal(onResp.result.tools.some((t: any) => t.name === 'browser_eval'), true);

    // 再关掉：工具消失，且直接调残留名被拒绝且不弹审批卡
    writeGlobalSettings({ 'browser.allowEval': false });
    const offResp = await mcpRequest(dmServers.http, 'tools/list', {});
    assert.equal(offResp.result.tools.some((t: any) => t.name === 'browser_eval'), false);

    const bot = await createBot('浏览器-eval开关');
    const dm = await platform.ensureDmThread(bot.id);
    const cid = String(dm.id);
    const evalServers = await bridge.getOrCreateSessionServers({
      botId: bot.id,
      conversationId: cid,
      sessionKind: 'dm',
    });
    const callResp = await mcpRequest(evalServers.http, 'tools/call', {
      name: 'browser_eval',
      arguments: { script: '1 + 1', assetId: 'macOS · Chrome' },
    });
    assert.equal(callResp.result.isError, true);
    assert.match(callResp.result.content[0].text, /browser_eval 开关未开启/);
    assert.equal(await pendingApprovalOf(cid), undefined);
  } finally {
    writeGlobalSettings({ 'browser.allowEval': false });
    await bridge.dispose();
  }
});

test('2. 多浏览器名称路由、multiple_assets 报错与 scope 平台强制注入', async () => {
  const bot = await createBot('浏览器-路由');
  const dm = await platform.ensureDmThread(bot.id);
  const cid = String(dm.id);
  const bridge = new AcpPlatformBridge(() => (platform as any).services);
  try {
    recordedCommands.length = 0;
    const servers = await bridge.getOrCreateSessionServers({
      botId: bot.id,
      conversationId: cid,
      sessionKind: 'dm',
    });

    // 不指定浏览器时两台在线应返回 multiple_assets 并列出名称
    const multiResp = await mcpRequest(servers.http, 'tools/call', {
      name: 'browser_snapshot',
      arguments: {},
    });
    assert.equal(multiResp.result.isError, true);
    assert.match(multiResp.result.content[0].text, /Linux · Chrome/);
    assert.match(multiResp.result.content[0].text, /macOS · Chrome/);

    // 指定名称并故意传伪造 scope：必须路由到 macOS · Chrome 且 scope 被平台覆盖为真实会话 id
    const macResp = await mcpRequest(servers.http, 'tools/call', {
      name: 'browser_snapshot',
      arguments: { assetId: 'macOS · Chrome', scope: 'evil-spoofed-scope' },
    });
    assert.equal(macResp.result.isError, false);
    const last = recordedCommands.at(-1)!;
    assert.equal(last.label, macBrowser.label);
    assert.equal(last.tool, 'snapshot');
    assert.equal(last.params.scope, cid);
    assert.notEqual(linuxBrowser.assetId, macBrowser.assetId);
  } finally {
    await bridge.dispose();
  }
});

test('3. 只读工具（snapshot / read / emulate）在 standard 和 strict 下免审批直放', async () => {
  const bot = await createBot('浏览器-只读');
  const dm = await platform.ensureDmThread(bot.id);
  const cid = String(dm.id);
  const bridge = new AcpPlatformBridge(() => (platform as any).services);
  try {
    const servers = await bridge.getOrCreateSessionServers({
      botId: bot.id,
      conversationId: cid,
      sessionKind: 'dm',
    });
    for (const preset of ['standard', 'strict'] as const) {
      saveSecurityPolicy({ preset, backgroundApproval: 'auto_allow' });
      for (const [name, args] of [
        ['browser_snapshot', { assetId: 'Linux · Chrome' }],
        ['browser_read', { assetId: 'Linux · Chrome' }],
        ['browser_emulate', { device: 'iphone-14', assetId: 'Linux · Chrome' }],
      ] as const) {
        const resp = await mcpRequest(servers.http, 'tools/call', { name, arguments: args });
        assert.equal(resp.result.isError, false, `${preset} 下 ${name} 应免审批成功`);
        assert.equal(await pendingApprovalOf(cid), undefined);
      }
    }
  } finally {
    saveSecurityPolicy({ preset: 'standard', backgroundApproval: 'auto_allow' });
    await bridge.dispose();
  }
});

test('4. browser_screenshot 通过 HTTP /mcp 与 stdio 子进程返回 text + image，且输出摘要不泄露 base64', async () => {
  const bot = await createBot('浏览器-截图');
  const dm = await platform.ensureDmThread(bot.id);
  const cid = String(dm.id);
  const bridge = new AcpPlatformBridge(() => (platform as any).services);
  try {
    const servers = await bridge.getOrCreateSessionServers({
      botId: bot.id,
      conversationId: cid,
      sessionKind: 'dm',
    });

    // HTTP /mcp
    const httpResp = await mcpRequest(servers.http, 'tools/call', {
      name: 'browser_screenshot',
      arguments: { assetId: 'macOS · Chrome' },
    });
    assert.equal(httpResp.result.isError, false);
    assert.equal(httpResp.result.content.length, 2);
    assert.equal(httpResp.result.content[0].type, 'text');
    assert.deepEqual(httpResp.result.content[1], {
      type: 'image',
      data: TINY_PNG_BASE64,
      mimeType: 'image/png',
    });

    // stdio 子进程
    const env = {
      ...process.env,
      ...Object.fromEntries(servers.stdio.env.map((e) => [e.name, e.value])),
    };
    const child = spawn(process.execPath, [stdioBridgePath], {
      env,
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    try {
      const rl = readline.createInterface({ input: child.stdout });
      const lines: string[] = [];
      const waiters: Array<(line: string) => void> = [];
      rl.on('line', (line) => {
        const w = waiters.shift();
        if (w) w(line);
        else lines.push(line);
      });
      const nextLine = () =>
        lines.length > 0
          ? Promise.resolve(lines.shift()!)
          : new Promise<string>((resolve) => waiters.push(resolve));

      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: 9,
          method: 'tools/call',
          params: { name: 'browser_screenshot', arguments: { assetId: 'Linux · Chrome' } },
        })}\n`,
      );
      const stdioResp = JSON.parse(await nextLine());
      assert.equal(stdioResp.result.isError, false);
      assert.equal(stdioResp.result.content.length, 2);
      assert.equal(stdioResp.result.content[0].type, 'text');
      assert.deepEqual(stdioResp.result.content[1], {
        type: 'image',
        data: TINY_PNG_BASE64,
        mimeType: 'image/png',
      });
      rl.close();
    } finally {
      child.kill();
    }

    // extractToolUpdateOutput 摘要不包含 base64 原文
    const blocks = httpResp.result.content;
    const summaryFromArray = extractToolUpdateOutput({ rawOutput: blocks });
    assert.ok(summaryFromArray?.includes('[图片 (image/png)]'));
    assert.equal(summaryFromArray?.includes(TINY_PNG_BASE64), false);

    const summaryFromWrapped = extractToolUpdateOutput({ rawOutput: { content: blocks } });
    assert.ok(summaryFromWrapped?.includes('[图片 (image/png)]'));
    assert.equal(summaryFromWrapped?.includes(TINY_PNG_BASE64), false);

    const summaryFromContent = extractToolUpdateOutput({
      content: blocks.map((b: any) => ({ type: 'content', content: b })),
    });
    assert.ok(summaryFromContent?.includes('[图片 (image/png)]'));
    assert.equal(summaryFromContent?.includes(TINY_PNG_BASE64), false);
  } finally {
    await bridge.dispose();
  }
});

test('5. 写操作审批：standard 批准/拒绝/中止/超时、strict 拒、open 放、后台会话与 OneShot 防双弹窗', async () => {
  const bot = await createBot('浏览器-写审批');
  const dm = await platform.ensureDmThread(bot.id);
  const cid = String(dm.id);
  const bridge = new AcpPlatformBridge(() => (platform as any).services, { approvalWaitMs: 300 });
  const longBridge = new AcpPlatformBridge(() => (platform as any).services, { approvalWaitMs: 15_000 });
  try {
    // 5a. standard: 批准后才下发命令 + 审计落库
    saveSecurityPolicy({ preset: 'standard', backgroundApproval: 'auto_allow' });
    recordedCommands.length = 0;
    const longServers = await longBridge.getOrCreateSessionServers({
      botId: bot.id,
      conversationId: cid,
      sessionKind: 'dm',
      agentId: 'mock-acp',
    });
    const pendingAllow = mcpRequest(longServers.http, 'tools/call', {
      name: 'browser_click',
      arguments: { uid: 'e1', assetId: 'macOS · Chrome' },
    });
    const card1 = await waitFor(() => pendingApprovalOf(cid), 'browser_click approval card');
    assert.equal(card1.tool, 'browser_click');
    assert.equal(card1.capability, 'extension.tool.write');
    assert.equal(recordedCommands.length, 0, '批准前不能向扩展下发命令');
    await decideApproval(card1.id, 'allow');
    const allowResp = await pendingAllow;
    assert.equal(allowResp.result.isError, false);
    assert.equal(recordedCommands.length, 1);
    const auditRow = platform.db
      .listAudit(200)
      .find((row) => row.conversationId === cid && row.tool === 'browser_click' && row.detail.includes('审批后执行'));
    assert.ok(auditRow);

    // 5b. standard: 拒绝后不下发
    recordedCommands.length = 0;
    const pendingDeny = mcpRequest(longServers.http, 'tools/call', {
      name: 'browser_navigate',
      arguments: { url: 'https://example.test/deny', assetId: 'macOS · Chrome' },
    });
    const card2 = await waitFor(() => pendingApprovalOf(cid), 'browser_navigate deny card');
    await decideApproval(card2.id, 'deny');
    const denyResp = await pendingDeny;
    assert.equal(denyResp.result.isError, true);
    assert.match(denyResp.result.content[0].text, /用户拒绝/);
    assert.equal(recordedCommands.length, 0);

    // 5c. standard: 中止释放卡片且不下发
    const abortController = new AbortController();
    longBridge.trackTurnAbort(cid, abortController.signal);
    const pendingAbort = mcpRequest(longServers.http, 'tools/call', {
      name: 'browser_act',
      arguments: { steps: [{ action: 'click', uid: 'e1' }], assetId: 'macOS · Chrome' },
    });
    await waitFor(() => pendingApprovalOf(cid), 'browser_act abort card');
    abortController.abort();
    const abortResp = await pendingAbort;
    assert.equal(abortResp.result.isError, true);
    assert.match(abortResp.result.content[0].text, /中止/);
    assert.equal(await pendingApprovalOf(cid), undefined);
    assert.equal(recordedCommands.length, 0);
    longBridge.clearTurnAbort(cid, abortController.signal);

    // 5d. standard: 超时撤回卡片且不下发
    const shortServers = await bridge.getOrCreateSessionServers({
      botId: bot.id,
      conversationId: cid,
      sessionKind: 'dm',
    });
    const timeoutResp = await mcpRequest(shortServers.http, 'tools/call', {
      name: 'browser_click',
      arguments: { uid: 'e9', assetId: 'macOS · Chrome' },
    });
    assert.equal(timeoutResp.result.isError, true);
    assert.match(timeoutResp.result.content[0].text, /超过/);
    assert.equal(await pendingApprovalOf(cid), undefined);
    assert.equal(recordedCommands.length, 0);

    // 5e. strict: 直接拒绝且不弹卡
    saveSecurityPolicy({ preset: 'strict', backgroundApproval: 'auto_allow' });
    const strictResp = await mcpRequest(longServers.http, 'tools/call', {
      name: 'browser_click',
      arguments: { uid: 'e1', assetId: 'macOS · Chrome' },
    });
    assert.equal(strictResp.result.isError, true);
    assert.equal(await pendingApprovalOf(cid), undefined);
    assert.equal(recordedCommands.length, 0);

    // 5f. open: 免弹卡直放（上一轮 5c 已中止收尾，模拟新一轮登记未中止信号）
    const nextTurnAc = new AbortController();
    longBridge.trackTurnAbort(cid, nextTurnAc.signal);
    saveSecurityPolicy({ preset: 'open', backgroundApproval: 'auto_allow' });
    const openResp = await mcpRequest(longServers.http, 'tools/call', {
      name: 'browser_click',
      arguments: { uid: 'e1', assetId: 'macOS · Chrome' },
    });
    assert.equal(openResp.result.isError, false);
    assert.equal(await pendingApprovalOf(cid), undefined);
    assert.equal(recordedCommands.length, 1);

    // 5g. 后台 subagent 会话：backgroundApproval=auto_allow 直放，ask 弹卡
    const saCid = await createTaskThread(bot.id, 'sa-browser-1');
    const saServers = await longBridge.getOrCreateSessionServers({
      botId: bot.id,
      conversationId: saCid,
      sessionKind: 'subagent',
    });
    saveSecurityPolicy({ preset: 'standard', backgroundApproval: 'auto_allow' });
    recordedCommands.length = 0;
    const saAutoResp = await mcpRequest(saServers.http, 'tools/call', {
      name: 'browser_click',
      arguments: { uid: 'e1', assetId: 'macOS · Chrome' },
    });
    assert.equal(saAutoResp.result.isError, false);
    assert.equal(recordedCommands.length, 1);

    saveSecurityPolicy({ preset: 'standard', backgroundApproval: 'ask' });
    recordedCommands.length = 0;
    const saAskPending = mcpRequest(saServers.http, 'tools/call', {
      name: 'browser_click',
      arguments: { uid: 'e1', assetId: 'macOS · Chrome' },
    });
    const saCard = await waitFor(() => pendingApprovalOf(saCid), 'subagent approval card');
    await decideApproval(saCard.id, 'allow');
    const saAskResp = await saAskPending;
    assert.equal(saAskResp.result.isError, false);
    assert.equal(recordedCommands.length, 1);

    // 5h. OneShot 防双弹窗 + 篡改参数/二次调用重弹 + auto_allow 不发票据
    saveSecurityPolicy({ preset: 'standard', backgroundApproval: 'auto_allow' });
    const services = (platform as any).services;
    const turnAc = new AbortController();
    longBridge.trackTurnAbort(cid, turnAc.signal);
    const permHandler = createAcpPermissionHandler({
      services,
      botId: bot.id,
      agentId: 'mock-acp',
      conversationId: cid,
      cwd: workspaceDir,
      sessionKind: 'dm',
      signal: turnAc.signal,
      onPlatformToolApproved: (tool, args, meta) =>
        longBridge.recordOneShotApproval(
          { conversationId: cid, botId: bot.id, agentId: 'mock-acp', approvalId: meta?.approvalId },
          tool,
          args,
        ),
    });
    const permOptions = [
      { optionId: 'allow', name: 'Allow', kind: 'allow_once' as const },
      { optionId: 'reject', name: 'Reject', kind: 'reject_once' as const },
    ];
    recordedCommands.length = 0;
    const permPromise = permHandler({
      sessionId: 's-1',
      options: permOptions,
      toolCall: {
        toolCallId: 'tc-1',
        kind: 'other',
        title: 'mcp__pibot-platform__browser_click',
        rawInput: { uid: 'e2', assetId: 'macOS · Chrome' },
      } as any,
    });
    const permCard = await waitFor(() => pendingApprovalOf(cid), 'permission gate browser_click card');
    await decideApproval(permCard.id, 'allow');
    const permOutcome = await permPromise;
    assert.deepEqual(permOutcome, { outcome: { outcome: 'selected', optionId: 'allow' } });

    // 同参数进桥：消费一次性票据，不再弹第二张卡
    const bridgeOnceResp = await mcpRequest(longServers.http, 'tools/call', {
      name: 'browser_click',
      arguments: { assetId: 'macOS · Chrome', uid: 'e2' },
    });
    assert.equal(bridgeOnceResp.result.isError, false);
    assert.equal(await pendingApprovalOf(cid), undefined);
    assert.equal(recordedCommands.length, 1);

    // 二次同参数调用：票据已消费，必须重新弹卡
    const secondCall = mcpRequest(longServers.http, 'tools/call', {
      name: 'browser_click',
      arguments: { uid: 'e2', assetId: 'macOS · Chrome' },
    });
    const secondCard = await waitFor(() => pendingApprovalOf(cid), 'second browser_click card');
    await decideApproval(secondCard.id, 'deny');
    const secondResp = await secondCall;
    assert.equal(secondResp.result.isError, true);

    // 篡改参数：即使刚有 e3 票据，传 e4 仍必须弹卡
    assert.equal(
      longBridge.recordOneShotApproval(
        { conversationId: cid, botId: bot.id, agentId: 'mock-acp' },
        'browser_click',
        { uid: 'e3', assetId: 'macOS · Chrome' },
      ),
      true,
    );
    const tamperedCall = mcpRequest(longServers.http, 'tools/call', {
      name: 'browser_click',
      arguments: { uid: 'e4', assetId: 'macOS · Chrome' },
    });
    const tamperedCard = await waitFor(() => pendingApprovalOf(cid), 'tampered browser_click card');
    await decideApproval(tamperedCard.id, 'deny');
    assert.equal((await tamperedCall).result.isError, true);
    longBridge.clearTurnAbort(cid, turnAc.signal);
    longBridge.clearTurnAbort(cid, nextTurnAc.signal);

    // 注入时钟验证 OneShotApprovalStore 过期清理（不赌墙钟）
    let fakeNow = 1000;
    const store = new OneShotApprovalStore(() => fakeNow, 5000);
    const scope = { conversationId: 'c1', botId: 'b1', agentId: 'a1', turnId: 't1', approvalId: 'ap1' };
    assert.equal(store.record(scope, 'browser_click', { a: 1, b: undefined, c: 2 }), true);
    fakeNow = 5999;
    assert.equal(store.consume({ conversationId: 'c1', botId: 'b1', agentId: 'a1', turnId: 't1' }, 'browser_click', { c: 2, a: 1 }), true);
    assert.equal(store.consume({ conversationId: 'c1', botId: 'b1', agentId: 'a1', turnId: 't1' }, 'browser_click', { a: 1, c: 2 }), false);
    assert.equal(store.record(scope, 'browser_click', { uid: 'e1' }), true);
    fakeNow = 10999;
    assert.equal(store.consume({ conversationId: 'c1', botId: 'b1', agentId: 'a1', turnId: 't1' }, 'browser_click', { uid: 'e1' }), false);
  } finally {
    saveSecurityPolicy({ preset: 'standard', backgroundApproval: 'auto_allow' });
    await bridge.dispose();
    await longBridge.dispose();
  }
});

test('6. browser_upload 与 browser_har：工作区路径边界、secrets 硬拦截与 revealSensitive 开关', async () => {
  saveSecurityPolicy({ preset: 'open', backgroundApproval: 'auto_allow' });
  const bot = await createBot('浏览器-文件');
  const dm = await platform.ensureDmThread(bot.id);
  const cid = String(dm.id);
  const botCwd = platform.store.resolveCwd(platform.store.getBot(bot.id)!);
  fs.mkdirSync(botCwd, { recursive: true });
  const sampleFile = path.join(botCwd, 'sample.txt');
  fs.writeFileSync(sampleFile, 'upload-content');
  const secretFile = path.join(PATHS.secrets, 'secret.txt');
  fs.mkdirSync(PATHS.secrets, { recursive: true, mode: 0o700 });
  fs.writeFileSync(secretFile, 'top-secret');

  const bridge = new AcpPlatformBridge(() => (platform as any).services);
  try {
    const servers = await bridge.getOrCreateSessionServers({
      botId: bot.id,
      conversationId: cid,
      sessionKind: 'dm',
    });

    // 合法工作区文件上传成功
    const okUpload = await mcpRequest(servers.http, 'tools/call', {
      name: 'browser_upload',
      arguments: { uid: 'f1', filePath: 'sample.txt', assetId: 'Linux · Chrome' },
    });
    assert.equal(okUpload.result.isError, false);
    assert.match(okUpload.result.content[0].text, /sample\.txt/);

    // 越界路径被拒
    const outsideUpload = await mcpRequest(servers.http, 'tools/call', {
      name: 'browser_upload',
      arguments: { uid: 'f1', filePath: '../../etc/passwd', assetId: 'Linux · Chrome' },
    });
    assert.equal(outsideUpload.result.isError, true);
    assert.match(outsideUpload.result.content[0].text, /越界/);

    // secrets 硬拦截（即便在 open 预设 + standard 下也不弹卡直接拒绝）
    for (const preset of ['open', 'standard'] as const) {
      saveSecurityPolicy({ preset, backgroundApproval: 'auto_allow' });
      const secretResp = await mcpRequest(servers.http, 'tools/call', {
        name: 'browser_upload',
        arguments: { uid: 'f1', filePath: secretFile, assetId: 'Linux · Chrome' },
      });
      assert.equal(secretResp.result.isError, true);
      assert.match(secretResp.result.content[0].text, /secrets/);
      assert.equal(await pendingApprovalOf(cid), undefined);
    }

    // browser_har 落盘到 <workspace>/scratch/browser-har/ 并实时遵循 revealSensitive
    writeGlobalSettings({ 'browser.revealSensitive': false });
    const harHidden = await mcpRequest(servers.http, 'tools/call', {
      name: 'browser_har',
      arguments: { assetId: 'Linux · Chrome' },
    });
    assert.equal(harHidden.result.isError, false);
    const harDir = path.join(botCwd, 'scratch', 'browser-har');
    const files1 = fs.readdirSync(harDir).filter((f) => f.endsWith('.har')).sort();
    assert.ok(files1.length >= 1);
    const hiddenContent = fs.readFileSync(path.join(harDir, files1.at(-1)!), 'utf8');
    assert.ok(hiddenContent.includes('[已隐藏]'));
    assert.equal(hiddenContent.includes('secret-token'), false);

    writeGlobalSettings({ 'browser.revealSensitive': true });
    const harShown = await mcpRequest(servers.http, 'tools/call', {
      name: 'browser_har',
      arguments: { assetId: 'Linux · Chrome' },
    });
    assert.equal(harShown.result.isError, false);
    assert.match(harShown.result.content[0].text, /明文凭据/);
    const files2 = fs.readdirSync(harDir).filter((f) => f.endsWith('.har')).sort();
    const shownContent = fs.readFileSync(path.join(harDir, files2.at(-1)!), 'utf8');
    assert.ok(shownContent.includes('secret-token'));
  } finally {
    writeGlobalSettings({ 'browser.revealSensitive': false });
    saveSecurityPolicy({ preset: 'standard', backgroundApproval: 'auto_allow' });
    await bridge.dispose();
  }
});

test('7. tool-mapping 与 permission-gate：识别 pibot-platform 浏览器工具，不误认外部 playwright MCP', () => {
  assert.equal(extractTrustedPlatformToolName('mcp__pibot-platform__browser_click'), 'browser_click');
  assert.equal(extractTrustedPlatformToolName('pibot-platform/browser_screenshot'), 'browser_screenshot');
  assert.equal(
    mapAcpToolKindToRegisteredName(undefined, 'call_mcp_tool', undefined, {
      ServerName: 'pibot-platform',
      ToolName: 'browser_navigate',
      Arguments: { url: 'https://example.test' },
    }),
    'browser_navigate',
  );
  assert.equal(extractTrustedPlatformToolName('mcp__playwright__browser_click'), undefined);
  assert.equal(
    mapAcpToolKindToRegisteredName(undefined, 'mcp__playwright__browser_click'),
    'mcp_playwright__browser_click',
  );
  assert.equal(
    mapAcpToolKindToRegisteredName(undefined, 'call_mcp_tool', undefined, {
      ServerName: 'playwright',
      ToolName: 'browser_click',
      Arguments: {},
    }),
    'mcp_playwright_browser_click',
  );
});

function makePngHeaderBase64(width: number, height: number): string {
  const buf = Buffer.alloc(32);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf.toString('base64');
}

test('8. P1-1 截图硬上限降级、并发有界与 browser_emulate 视口/DPR 收紧', async () => {
  // 8a. 非整页超大 base64 降级为文字（不向下游传 image block）
  const oversizeData = 'A'.repeat(MAX_SCREENSHOT_BASE64_CHARS + 128);
  const oversizePlugin = createBrowserExtPlugin({
    browserExtCall: async () => ({
      ok: true as const,
      result: { tabId: 1, data: oversizeData, mimeType: 'image/png', width: 2560, height: 1440 },
    }),
  } as any);
  const screenshotTool = oversizePlugin.tools!.find((t) => t.name === 'browser_screenshot')!;
  const oversizeRes = await screenshotTool.execute({}, { conversationId: conversationIdOf('8001') } as any, BACKGROUND_CONTEXT as any);
  assert.equal(oversizeRes.isError, undefined);
  assert.equal(oversizeRes.output.some((b: any) => b.type === 'image'), false);
  const overText = oversizeRes.output.map((b: any) => b.text ?? '').join('\n');
  assert.match(overText, /降级为文字说明/);
  assert.match(overText, /browser_emulate/);
  assert.equal((oversizeRes.details as any)?.dropped, true);
  assert.equal((oversizeRes.details as any)?.reason, 'base64_limit');

  // 8b. 非整页超边长（元数据 & 仅 PNG IHDR 头）均降级为文字
  const dimPlugin = createBrowserExtPlugin({
    browserExtCall: async () => ({
      ok: true as const,
      result: { tabId: 1, data: makePngHeaderBase64(MAX_SCREENSHOT_EDGE + 1, 800), mimeType: 'image/png' },
    }),
  } as any);
  const dimTool = dimPlugin.tools!.find((t) => t.name === 'browser_screenshot')!;
  const dimRes = await dimTool.execute({}, { conversationId: conversationIdOf('8002') } as any, BACKGROUND_CONTEXT as any);
  assert.equal(dimRes.output.some((b: any) => b.type === 'image'), false);
  assert.match(dimRes.output.map((b: any) => b.text ?? '').join('\n'), /单边上限/);
  assert.equal((dimRes.details as any)?.reason, 'dimension_limit');

  // 8c. stdio 出口兜底上限：stub bridge 返回超限 image block，stdio 必须替换成文字占位
  const stubServer = http.createServer((_req, res) => {
    const payload = JSON.stringify({
      content: [
        { type: 'text', text: 'raw screenshot' },
        { type: 'image', data: oversizeData, mimeType: 'image/png' },
      ],
      isError: false,
    });
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) });
    res.end(payload);
  });
  await new Promise<void>((resolve) => stubServer.listen(0, '127.0.0.1', () => resolve()));
  const stubAddr = stubServer.address();
  assert.ok(stubAddr && typeof stubAddr !== 'string');
  const child = spawn(process.execPath, [stdioBridgePath], {
    env: {
      ...process.env,
      PI_BOT_ACP_MCP_URL: `http://127.0.0.1:${stubAddr.port}`,
      PI_BOT_ACP_MCP_TOKEN: 'stub-token',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  try {
    const rl = readline.createInterface({ input: child.stdout });
    const linePromise = new Promise<string>((resolve) => rl.once('line', resolve));
    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'browser_screenshot', arguments: {} },
      })}\n`,
    );
    const stdioResp = JSON.parse(await linePromise);
    assert.equal(stdioResp.result.content.some((b: any) => b.type === 'image'), false);
    assert.match(stdioResp.result.content.map((b: any) => b.text ?? '').join('\n'), /stdio/);
    rl.close();
  } finally {
    child.kill();
    await new Promise<void>((resolve) => stubServer.close(() => resolve()));
  }

  // 8d. 并发有界：同会话上限 1、全局上限 2，释放后恢复可用
  assert.equal(MAX_CONCURRENT_SCREENSHOTS_PER_CONV, 1);
  assert.equal(MAX_CONCURRENT_SCREENSHOTS_GLOBAL, 2);
  let releaseAll!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseAll = resolve;
  });
  let inFlight = 0;
  let peakInFlight = 0;
  const concurrentPlugin = createBrowserExtPlugin({
    browserExtCall: async () => {
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      await gate;
      inFlight -= 1;
      return { ok: true as const, result: { tabId: 1, data: TINY_PNG_BASE64, mimeType: 'image/png', width: 1, height: 1 } };
    },
  } as any);
  const cTool = concurrentPlugin.tools!.find((t) => t.name === 'browser_screenshot')!;
  const p1 = cTool.execute({}, { conversationId: conversationIdOf('9001') } as any, BACKGROUND_CONTEXT as any);
  const pSameConv = await cTool.execute({}, { conversationId: conversationIdOf('9001') } as any, BACKGROUND_CONTEXT as any);
  assert.equal(pSameConv.isError, true);
  assert.match(pSameConv.output.map((b: any) => b.text ?? '').join(''), /并发上限/);
  const p2 = cTool.execute({}, { conversationId: conversationIdOf('9002') } as any, BACKGROUND_CONTEXT as any);
  const pOverGlobal = await cTool.execute({}, { conversationId: conversationIdOf('9003') } as any, BACKGROUND_CONTEXT as any);
  assert.equal(pOverGlobal.isError, true);
  assert.match(pOverGlobal.output.map((b: any) => b.text ?? '').join(''), /全局上限/);
  releaseAll();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.isError, undefined);
  assert.equal(r2.isError, undefined);
  assert.equal(peakInFlight, 2);
  const afterRelease = await cTool.execute({}, { conversationId: conversationIdOf('9001') } as any, BACKGROUND_CONTEXT as any);
  assert.equal(afterRelease.isError, undefined);

  // 8e. browser_emulate 视口/DPR 收紧（仍不在 BROWSER_WRITE_TOOLS）
  assert.equal(BROWSER_WRITE_TOOLS.has('browser_emulate'), false);
  assert.ok(validateEmulateArgs({ width: 4000, height: 4000 }));
  assert.ok(validateEmulateArgs({ width: 2560, height: 1440, deviceScaleFactor: 2 }));
  assert.ok(validateEmulateArgs({ device: 'desktop-1920', deviceScaleFactor: 3 }));
  assert.equal(validateEmulateArgs({ device: 'iphone-14' }), null);
  assert.equal(validateEmulateArgs({ width: 1920, height: 1080, deviceScaleFactor: 2 }), null);
  assert.equal(validateEmulateArgs({ reset: true }), null);
});

test('9. P2-1 OneShot 票据绑定 bot/agent/turn/approval、__proto__ 指纹与开票范围收窄', async () => {
  const store = new OneShotApprovalStore(() => 1000, 60_000);
  const baseScope = { conversationId: 'c1', botId: 'b1', agentId: 'a1', turnId: 't1', approvalId: 'ap1' };

  // 缺 botId / agentId 拒绝开票与消费
  assert.equal(store.record({ conversationId: 'c1', botId: '', agentId: 'a1' }, 'browser_click', { uid: 'e1' }), false);
  assert.equal(store.record({ conversationId: 'c1', botId: 'b1', agentId: '' }, 'browser_click', { uid: 'e1' }), false);

  assert.equal(store.record(baseScope, 'browser_click', { uid: 'e1' }), true);
  // 跨会话 / 跨工具 / bot 不匹配 / agent 不匹配 / turn 不匹配 / approvalId 不匹配均失败
  assert.equal(store.consume({ ...baseScope, conversationId: 'c2' }, 'browser_click', { uid: 'e1' }), false);
  assert.equal(store.consume(baseScope, 'browser_fill', { uid: 'e1' }), false);
  assert.equal(store.consume({ ...baseScope, botId: 'b2' }, 'browser_click', { uid: 'e1' }), false);
  assert.equal(store.consume({ ...baseScope, agentId: 'a2' }, 'browser_click', { uid: 'e1' }), false);
  assert.equal(store.consume({ ...baseScope, turnId: 't2' }, 'browser_click', { uid: 'e1' }), false);
  assert.equal(store.consume({ ...baseScope, approvalId: 'ap2' }, 'browser_click', { uid: 'e1' }), false);
  // 精确匹配才消费成功
  assert.equal(store.consume({ conversationId: 'c1', botId: 'b1', agentId: 'a1', turnId: 't1' }, 'browser_click', { uid: 'e1' }), true);

  // __proto__ 参数指纹不可被忽略，且不污染 Object.prototype
  const protoA = JSON.parse('{"__proto__":{"polluted":1},"uid":"e1"}') as Record<string, unknown>;
  const protoB = JSON.parse('{"__proto__":{"polluted":2},"uid":"e1"}') as Record<string, unknown>;
  const plain = { uid: 'e1' };
  const fpA = canonicalToolArgsFingerprint('browser_click', protoA);
  const fpB = canonicalToolArgsFingerprint('browser_click', protoB);
  const fpPlain = canonicalToolArgsFingerprint('browser_click', plain);
  assert.notEqual(fpA, fpPlain);
  assert.notEqual(fpA, fpB);
  assert.equal(({} as any).polluted, undefined);
  assert.equal(store.record(baseScope, 'browser_click', protoA), true);
  assert.equal(store.consume(baseScope, 'browser_click', plain), false);
  assert.equal(store.consume(baseScope, 'browser_click', protoB), false);
  assert.equal(store.consume(baseScope, 'browser_click', protoA), true);

  // permission-gate 仅对浏览器写工具开票，不对 memory / remote_bash 开票
  saveSecurityPolicy({ preset: 'standard', backgroundApproval: 'auto_allow' });
  const bot = await createBot('浏览器-票据范围');
  const dm = await platform.ensureDmThread(bot.id);
  const cid = String(dm.id);
  const issued: Array<{ tool: string; approvalId?: string }> = [];
  const permOptions = [
    { optionId: 'allow', name: 'Allow', kind: 'allow_once' as const },
    { optionId: 'reject', name: 'Reject', kind: 'reject_once' as const },
  ];
  // 构造强制弹卡场景（remote_bash / memory 用 force mode='ask' 会读取 acp.json，这里直接用 evaluateCall 返回 ask）
  const baseServices = (platform as any).services;
  const askHandler = createAcpPermissionHandler({
    services: {
      ...baseServices,
      evaluateCall: async () => ({ decision: 'ask' as const, capability: 'shell' as const, reason: 'test ask' }),
    },
    botId: bot.id,
    agentId: 'mock-acp',
    conversationId: cid,
    cwd: workspaceDir,
    sessionKind: 'dm',
    onPlatformToolApproved: (tool, _args, meta) => issued.push({ tool, approvalId: meta?.approvalId }),
  });
  for (const title of ['mcp__pibot-platform__memory', 'mcp__pibot-platform__remote_bash', 'mcp__pibot-platform__browser_click']) {
    const pending = askHandler({
      sessionId: 's-scope',
      options: permOptions,
      toolCall: { toolCallId: `tc-${title}`, kind: 'other', title, rawInput: { uid: 'e1' } } as any,
    });
    const card = await waitFor(() => pendingApprovalOf(cid), `card for ${title}`);
    await decideApproval(card.id, 'allow');
    await pending;
  }
  assert.deepEqual(
    issued.map((row) => row.tool),
    ['browser_click'],
  );
  assert.ok(issued[0]?.approvalId);
});

test('10. P2-2 取消与审批同 tick 竞态、clearTurnAbort 后迟到调用与未登记 trackTurnAbort 无残留', async () => {
  saveSecurityPolicy({ preset: 'standard', backgroundApproval: 'auto_allow' });
  const bot = await createBot('浏览器-取消竞态');
  const dm = await platform.ensureDmThread(bot.id);
  const cid = String(dm.id);
  const bridge = new AcpPlatformBridge(() => (platform as any).services, { approvalWaitMs: 5000 });
  try {
    const servers = await bridge.getOrCreateSessionServers({
      botId: bot.id,
      conversationId: cid,
      sessionKind: 'dm',
      agentId: 'mock-acp',
    });

    // 10a. 未登记 trackTurnAbort（模拟 getOrCreateSessionServers 抛错路径）不得留下票据
    recordedCommands.length = 0;
    assert.equal(
      bridge.recordOneShotApproval({ conversationId: cid, botId: bot.id, agentId: 'mock-acp' }, 'browser_click', {
        uid: 'e1',
        assetId: 'macOS · Chrome',
      }),
      false,
    );
    const unregCall = mcpRequest(servers.http, 'tools/call', {
      name: 'browser_click',
      arguments: { uid: 'e1', assetId: 'macOS · Chrome' },
    });
    const unregCard = await waitFor(() => pendingApprovalOf(cid), 'unregistered turn still asks');
    await decideApproval(unregCard.id, 'deny');
    assert.equal((await unregCall).result.isError, true);
    assert.equal(recordedCommands.length, 0);

    // 10b. permission-gate 允许与停止同 tick：不发票据且返回 cancelled
    const ac1 = new AbortController();
    bridge.trackTurnAbort(cid, ac1.signal);
    let ticketIssuedOnAbort = false;
    const baseServices = (platform as any).services;
    let resolveWait!: (value: any) => void;
    const raceHandler = createAcpPermissionHandler({
      services: {
        ...baseServices,
        deferApproval: async () => ({
          status: 'pending' as const,
          approval: { id: 'race-ap-1', capability: 'extension.tool.write' },
        }),
        waitForApprovalDecision: () =>
          new Promise((resolve) => {
            resolveWait = resolve;
          }),
      },
      botId: bot.id,
      agentId: 'mock-acp',
      conversationId: cid,
      cwd: workspaceDir,
      sessionKind: 'dm',
      signal: ac1.signal,
      onPlatformToolApproved: () => {
        ticketIssuedOnAbort = true;
      },
    });
    const racePromise = raceHandler({
      sessionId: 's-race',
      options: [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' as const },
        { optionId: 'reject', name: 'Reject', kind: 'reject_once' as const },
      ],
      toolCall: {
        toolCallId: 'tc-race',
        kind: 'other',
        title: 'mcp__pibot-platform__browser_click',
        rawInput: { uid: 'e1', assetId: 'macOS · Chrome' },
      } as any,
    });
    await waitFor(() => Boolean(resolveWait), 'race wait registered');
    ac1.abort();
    resolveWait({ kind: 'decided', approval: { id: 'race-ap-1', status: 'allowed', remember: false } });
    const raceOutcome = await racePromise;
    assert.deepEqual(raceOutcome, { outcome: { outcome: 'cancelled' } });
    assert.equal(ticketIssuedOnAbort, false);

    // 10c. 桥侧：abort 后即使同 tick 发起调用（即便已有票据），也直接返回已中止，不弹卡、不执行
    recordedCommands.length = 0;
    const ac2 = new AbortController();
    bridge.trackTurnAbort(cid, ac2.signal);
    assert.equal(
      bridge.recordOneShotApproval({ conversationId: cid, botId: bot.id, agentId: 'mock-acp' }, 'browser_click', {
        uid: 'e9',
        assetId: 'macOS · Chrome',
      }),
      true,
    );
    ac2.abort();
    const abortedResp = await mcpRequest(servers.http, 'tools/call', {
      name: 'browser_click',
      arguments: { uid: 'e9', assetId: 'macOS · Chrome' },
    });
    assert.equal(abortedResp.result.isError, true);
    assert.match(abortedResp.result.content[0].text, /已中止/);
    assert.equal(await pendingApprovalOf(cid), undefined);
    assert.equal(recordedCommands.length, 0);

    // 10d. finally 先执行 clearTurnAbort 后迟到调用：仍被拒，不弹卡、不执行；新一轮登记后恢复正常
    bridge.clearTurnAbort(cid, ac2.signal);
    const lateResp = await mcpRequest(servers.http, 'tools/call', {
      name: 'browser_click',
      arguments: { uid: 'e9', assetId: 'macOS · Chrome' },
    });
    assert.equal(lateResp.result.isError, true);
    assert.match(lateResp.result.content[0].text, /已中止/);
    assert.equal(await pendingApprovalOf(cid), undefined);
    assert.equal(recordedCommands.length, 0);

    const ac3 = new AbortController();
    bridge.trackTurnAbort(cid, ac3.signal);
    const recoveredCall = mcpRequest(servers.http, 'tools/call', {
      name: 'browser_click',
      arguments: { uid: 'e9', assetId: 'macOS · Chrome' },
    });
    const recoveredCard = await waitFor(() => pendingApprovalOf(cid), 'recovered turn approval card');
    await decideApproval(recoveredCard.id, 'allow');
    assert.equal((await recoveredCall).result.isError, false);
    assert.equal(recordedCommands.length, 1);
    bridge.clearTurnAbort(cid, ac3.signal);
  } finally {
    saveSecurityPolicy({ preset: 'standard', backgroundApproval: 'auto_allow' });
    await bridge.dispose();
  }
});

test('11. P2-3 extractToolUpdateOutput 兜底脱敏：字符串 / 未知块 / 双重包装及 SSE 投影均不含 base64', () => {
  const longBlob = 'Q'.repeat(320);
  const cases: Array<[string, unknown, string[]]> = [
    ['string-raw-png', `前缀 ${TINY_PNG_BASE64} 后缀`, [TINY_PNG_BASE64]],
    ['string-data-uri', `img=data:image/png;base64,${TINY_PNG_BASE64}`, [TINY_PNG_BASE64]],
    ['string-long-blob', `blob:${longBlob}`, [longBlob]],
    ['string-json-image', JSON.stringify({ type: 'image', data: 'ZmFrZS1pbWFnZS1ieXRlcw==', mimeType: 'image/png' }), ['ZmFrZS1pbWFnZS1ieXRlcw==']],
    [
      'unknown-block',
      { type: 'custom_widget', mimeType: 'image/png', data: 'ZmFrZS1pbWFnZS1wYXlsb2Fk', raw: TINY_PNG_BASE64, blob: longBlob },
      ['ZmFrZS1pbWFnZS1wYXlsb2Fk', TINY_PNG_BASE64, longBlob],
    ],
    [
      'unknown-in-content-array',
      { content: [{ type: 'text', text: 'ok' }, { type: 'mystery', payload: { data: 'B'.repeat(200) } }] },
      ['B'.repeat(200)],
    ],
    [
      'double-wrapped-object',
      { content: { content: [{ type: 'image', data: TINY_PNG_BASE64, mimeType: 'image/png' }] } },
      [TINY_PNG_BASE64],
    ],
    [
      'double-wrapped-array',
      { content: [{ type: 'content', content: [{ type: 'image', data: TINY_PNG_BASE64, mimeType: 'image/png' }] }] },
      [TINY_PNG_BASE64],
    ],
    [
      'double-wrapped-item',
      { content: [{ type: 'content', content: { type: 'image', data: TINY_PNG_BASE64, mimeType: 'image/png' } }] },
      [TINY_PNG_BASE64],
    ],
  ];

  for (const [label, rawOutput, forbidden] of cases) {
    const output = extractToolUpdateOutput({ rawOutput });
    assert.ok(output, `${label} should yield output`);
    for (const secret of forbidden) {
      assert.equal(output.includes(secret), false, `${label} leaked base64: ${secret.slice(0, 24)}`);
    }
    // 模拟 SSE / 会话条目序列化
    const sseFrame = JSON.stringify({
      type: 'tool_call_update',
      callId: `call-${label}`,
      output,
    });
    for (const secret of forbidden) {
      assert.equal(sseFrame.includes(secret), false, `${label} SSE frame leaked base64`);
    }
  }
});

test('12. P2-4 路径边界：../secrets、软链指向 secrets、scratch 软链逃逸与非法上传不弹卡', async () => {
  saveSecurityPolicy({ preset: 'standard', backgroundApproval: 'auto_allow' });
  const bot = await createBot('浏览器-路径边界');
  const dm = await platform.ensureDmThread(bot.id);
  const cid = String(dm.id);
  const botCwd = platform.store.resolveCwd(platform.store.getBot(bot.id)!);
  fs.mkdirSync(botCwd, { recursive: true });
  fs.mkdirSync(path.join(botCwd, 'subdir'), { recursive: true });
  const bigFile = path.join(botCwd, 'too-big.bin');
  const bigFd = fs.openSync(bigFile, 'w');
  fs.ftruncateSync(bigFd, 10 * 1024 * 1024 + 1);
  fs.closeSync(bigFd);

  fs.mkdirSync(PATHS.secrets, { recursive: true, mode: 0o700 });
  const secretFile = path.join(PATHS.secrets, 'p24-secret.txt');
  fs.writeFileSync(secretFile, 'do-not-leak');
  const secretSymlink = path.join(botCwd, 'link-secret.txt');
  fs.rmSync(secretSymlink, { force: true });
  fs.symlinkSync(secretFile, secretSymlink);

  const relToSecrets = path.relative(botCwd, secretFile);
  const outsideTargetDir = path.join(testDir, 'outside-har-target');
  fs.mkdirSync(outsideTargetDir, { recursive: true });

  const bridge = new AcpPlatformBridge(() => (platform as any).services, { approvalWaitMs: 5000 });
  try {
    const servers = await bridge.getOrCreateSessionServers({
      botId: bot.id,
      conversationId: cid,
      sessionKind: 'dm',
      agentId: 'mock-acp',
    });

    // 12a. 非法上传路径全部在审批前直接拒绝（standard 预设下 0 张审批卡）
    const invalidUploads: Array<[string, RegExp]> = [
      [relToSecrets, /secrets/],
      ['link-secret.txt', /secrets/],
      ['../../etc/passwd', /越界/],
      ['does-not-exist.txt', /不存在/],
      ['subdir', /目录/],
      ['too-big.bin', /过大|10MB/],
    ];
    for (const [filePath, pattern] of invalidUploads) {
      const resp = await mcpRequest(servers.http, 'tools/call', {
        name: 'browser_upload',
        arguments: { uid: 'f1', filePath, assetId: 'Linux · Chrome' },
      });
      assert.equal(resp.result.isError, true, `expected error for ${filePath}`);
      assert.match(resp.result.content[0].text, pattern, `unexpected message for ${filePath}`);
      assert.equal(await pendingApprovalOf(cid), undefined, `should not pop card for ${filePath}`);
    }

    // 12b. browser_har：scratch 软链逃逸（指向外部 / secrets）与悬空软链均拒绝写入
    const scratchPath = path.join(botCwd, 'scratch');
    fs.rmSync(scratchPath, { recursive: true, force: true });
    fs.symlinkSync(outsideTargetDir, scratchPath);
    const harEscaped = await mcpRequest(servers.http, 'tools/call', {
      name: 'browser_har',
      arguments: { assetId: 'Linux · Chrome' },
    });
    assert.equal(harEscaped.result.isError, true);
    assert.match(harEscaped.result.content[0].text, /符号链接逃逸|不在工作区内/);
    assert.equal(fs.readdirSync(outsideTargetDir).length, 0);

    fs.rmSync(scratchPath, { force: true });
    fs.symlinkSync(path.join(testDir, 'nonexistent-dangling-target'), scratchPath);
    const harDangling = await mcpRequest(servers.http, 'tools/call', {
      name: 'browser_har',
      arguments: { assetId: 'Linux · Chrome' },
    });
    assert.equal(harDangling.result.isError, true);
    assert.match(harDangling.result.content[0].text, /悬空符号链接/);

    // 12c. scratch/browser-har 软链指向 secrets 同样拦截且不写入 secrets
    fs.rmSync(scratchPath, { force: true });
    fs.mkdirSync(scratchPath, { recursive: true });
    fs.symlinkSync(PATHS.secrets, path.join(scratchPath, 'browser-har'));
    const secretsBefore = fs.readdirSync(PATHS.secrets).sort();
    const harSecretLink = await mcpRequest(servers.http, 'tools/call', {
      name: 'browser_har',
      arguments: { assetId: 'Linux · Chrome' },
    });
    assert.equal(harSecretLink.result.isError, true);
    assert.match(harSecretLink.result.content[0].text, /符号链接逃逸|不在工作区内/);
    assert.deepEqual(fs.readdirSync(PATHS.secrets).sort(), secretsBefore);
  } finally {
    saveSecurityPolicy({ preset: 'standard', backgroundApproval: 'auto_allow' });
    await bridge.dispose();
  }
});

test('13. ACP 桥路径：旧扩展失败回执追加更新提示，升级 hello 后实时消失且成功回执不刷屏', async () => {
  const builtin = browserExtBuiltinVersion();
  assert.ok(builtin, 'builtin extension version must be readable');
  saveSecurityPolicy({ preset: 'open', backgroundApproval: 'auto_allow' });
  const bot = await createBot('浏览器-版本提示');
  const dm = await platform.ensureDmThread(bot.id);
  const cid = String(dm.id);
  const label = 'Legacy · Chrome';
  const issued = platform.browserExt.issueBrowserLoginToken('inst-legacy-hint', label, label);
  const ws = new WebSocket(wsBaseUrl, [`pibot.token.${issued.token}`]);
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  ws.on('message', (raw) => {
    const msg = JSON.parse(String(raw)) as { kind?: string; id?: string; tool?: string };
    if (msg.kind !== 'command' || !msg.id || !msg.tool) return;
    if (msg.tool === 'snapshot') {
      ws.send(
        JSON.stringify({
          kind: 'result',
          id: msg.id,
          ok: true,
          result: {
            tabId: 1,
            url: 'https://example.test',
            title: 'Legacy Page',
            currentTabId: 1,
            tabs: [],
            elements: [],
            totalElements: 0,
            revision: 'legacy-1',
            truncated: false,
          },
        }),
      );
      return;
    }
    ws.send(
      JSON.stringify({
        kind: 'result',
        id: msg.id,
        ok: false,
        error: { code: 'missing_uid', message: 'uid 必填：先取快照拿到元素 uid 再操作。' },
      }),
    );
  });

  const bridge = new AcpPlatformBridge(() => (platform as any).services, { approvalWaitMs: 5000 });
  try {
    const servers = await bridge.getOrCreateSessionServers({
      botId: bot.id,
      conversationId: cid,
      sessionKind: 'dm',
      agentId: 'mock-acp',
    });

    // 先上报旧版本 0.2.0，再用一次成功 snapshot 保证服务端已按序处理 hello（并验证成功不刷屏）。
    ws.send(JSON.stringify({ kind: 'hello', version: '0.2.0' }));
    const okSnap = await mcpRequest(servers.http, 'tools/call', {
      name: 'browser_snapshot',
      arguments: { assetId: label },
    });
    assert.equal(okSnap.result.isError, false);
    assert.doesNotMatch(okSnap.result.content[0].text, /旧于平台内置/);

    // 坐标点击被旧扩展以 missing_uid 拒绝：ACP 桥回执保留 code 并追加更新提示。
    const oldFail = await mcpRequest(servers.http, 'tools/call', {
      name: 'browser_click',
      arguments: { x: 10, y: 20, assetId: label },
    });
    assert.equal(oldFail.result.isError, true);
    assert.equal(
      oldFail.result.content[0].text,
      'uid 必填：先取快照拿到元素 uid 再操作。（code=missing_uid）\n' +
        `（提示：当前浏览器扩展 v0.2.0 旧于平台内置 v${builtin}，部分新功能不可用；请让用户在 设置 → 浏览器 更新扩展。）`,
    );

    // 同连接上报内置版本：立即停止追加提示（无缓存）。
    ws.send(JSON.stringify({ kind: 'hello', version: builtin }));
    await mcpRequest(servers.http, 'tools/call', {
      name: 'browser_snapshot',
      arguments: { assetId: label },
    });
    const updatedFail = await mcpRequest(servers.http, 'tools/call', {
      name: 'browser_click',
      arguments: { x: 10, y: 20, assetId: label },
    });
    assert.equal(updatedFail.result.isError, true);
    assert.equal(updatedFail.result.content[0].text, 'uid 必填：先取快照拿到元素 uid 再操作。（code=missing_uid）');
  } finally {
    saveSecurityPolicy({ preset: 'standard', backgroundApproval: 'auto_allow' });
    await bridge.dispose();
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
      await new Promise<void>((resolve) => {
        ws.once('close', () => resolve());
        ws.close();
      });
    }
    platform.browserExt.revokeAsset(issued.assetId);
  }
});
