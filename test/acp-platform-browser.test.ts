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
const { BROWSER_EXT_DECLARED_TOOL_NAMES } = await import('../src/plugins/browser-ext.js');
const { AcpPlatformBridge } = await import('../src/runtime/acp-platform-bridge.js');
const { OneShotApprovalStore } = await import('../src/runtime/acp-platform-bridge/approval-ticket.js');
const { createAcpPermissionHandler } = await import('../src/runtime/acp/permission-gate.js');
const { extractToolUpdateOutput } = await import('../src/runtime/acp/protocol-options.js');
const { extractTrustedPlatformToolName, mapAcpToolKindToRegisteredName } = await import(
  '../src/runtime/acp/tool-mapping.js'
);
const { BROWSER_EXT_WS_PATH } = await import('../src/runtime/browser-ext-relay.js');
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

    // 5f. open: 免弹卡直放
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
    const permHandler = createAcpPermissionHandler({
      services,
      botId: bot.id,
      agentId: 'mock-acp',
      conversationId: cid,
      cwd: workspaceDir,
      sessionKind: 'dm',
      onPlatformToolApproved: (tool, args) => longBridge.recordOneShotApproval(cid, tool, args),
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
    longBridge.recordOneShotApproval(cid, 'browser_click', { uid: 'e3', assetId: 'macOS · Chrome' });
    const tamperedCall = mcpRequest(longServers.http, 'tools/call', {
      name: 'browser_click',
      arguments: { uid: 'e4', assetId: 'macOS · Chrome' },
    });
    const tamperedCard = await waitFor(() => pendingApprovalOf(cid), 'tampered browser_click card');
    await decideApproval(tamperedCard.id, 'deny');
    assert.equal((await tamperedCall).result.isError, true);

    // 注入时钟验证 OneShotApprovalStore 过期清理（不赌墙钟）
    let fakeNow = 1000;
    const store = new OneShotApprovalStore(() => fakeNow, 5000);
    store.record('c1', 'browser_click', { a: 1, b: undefined, c: 2 });
    fakeNow = 5999;
    assert.equal(store.consume('c1', 'browser_click', { c: 2, a: 1 }), true);
    assert.equal(store.consume('c1', 'browser_click', { a: 1, c: 2 }), false);
    store.record('c1', 'browser_click', { uid: 'e1' });
    fakeNow = 10999;
    assert.equal(store.consume('c1', 'browser_click', { uid: 'e1' }), false);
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
