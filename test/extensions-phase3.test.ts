import './helpers/hermetic-models.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { Hono } from 'hono';
import { createRegistry } from '@earendil-works/pi-durable';
import { h, importWeb, installSsrDialogPortal, renderUi } from './helpers/web.js';

installSsrDialogPortal();

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-ext-phase3-'));
process.env.PI_BOT_DATA = tmpRoot;

const { EventBus } = await import('../src/runtime/events.js');
const { ExtensionHostService } = await import('../src/runtime/extension-host.js');
const { ExtensionAuthoringService } = await import('../src/runtime/extension-authoring.js');
const { registerExtensions } = await import('../src/routes/extensions.js');
const { writeGuard } = await import('../src/routes/write-guard.js');
const {
  validateExtensionManifest,
  extractSecretFieldNames,
  validateUiBlockLimits,
  MAX_IFRAME_HTML_BYTES,
} = await import('../src/domain/extensions-manifest.js');

after(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function writeExtensionFixture(
  rootDir: string,
  extId: string,
  manifest: Record<string, unknown>,
  files?: Record<string, string>,
): string {
  const dir = path.join(rootDir, extId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
  if (files) {
    for (const [rel, content] of Object.entries(files)) {
      const target = path.join(dir, rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content, 'utf8');
    }
  }
  return dir;
}

const COMMAND_EXT_CODE = `
import http from 'node:http';

const port = Number(process.env.PI_BOT_EXT_PORT);
const extToken = process.env.PI_BOT_EXT_TOKEN;

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, nonce: process.env.PI_BOT_EXT_NONCE }));
    return;
  }
  if (req.headers.authorization !== 'Bearer ' + extToken) {
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'unauthorized' }));
    return;
  }
  const body = await readJson(req);
  if (req.url === '/action') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      ok: true,
      result: {
        kind: body.kind,
        commandName: body.commandName,
        actionId: body.actionId,
        customText: body.customText,
        botId: body.context?.botId,
        conversationId: body.context?.conversationId,
      },
    }));
    return;
  }
  res.writeHead(404, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: 'not found' }));
});

server.listen(port, '127.0.0.1');
process.on('SIGTERM', () => server.close(() => process.exit(0)));
`;

test('manifest & authoring validation covers commands and inspectorPanel.htmlFile/height', async () => {
  const validNode = validateExtensionManifest({
    id: 'cmd-kit',
    name: 'Command Kit',
    version: '1.0.0',
    description: 'Commands and sandboxed panel',
    runtime: 'node',
    entry: 'index.mjs',
    commands: [
      { name: 'review', title: '代码评审', description: '评审当前改动', promptTemplate: '请评审：{{args}}' },
      { name: 'sync', title: '同步状态', actionId: 'sync_now' },
    ],
    ui: {
      inspectorPanel: {
        title: '自定义画布',
        stateKey: 'canvas',
        scope: 'conversation',
        htmlFile: 'ui/panel.html',
        height: 300,
      },
    },
  });
  assert.equal(validNode.ok, true);
  if (validNode.ok) {
    assert.equal(validNode.manifest.commands?.length, 2);
    assert.equal(validNode.manifest.ui?.inspectorPanel?.htmlFile, 'ui/panel.html');
    assert.equal(validNode.manifest.ui?.inspectorPanel?.height, 300);
  }

  // Reject duplicate command name
  const dupRes = validateExtensionManifest({
    id: 'dup-cmd',
    name: 'Dup',
    version: '1.0.0',
    description: 'Dup',
    runtime: 'none',
    commands: [
      { name: 'ping', title: 'Ping 1', promptTemplate: 'hi' },
      { name: 'ping', title: 'Ping 2', promptTemplate: 'hi2' },
    ],
  });
  assert.equal(dupRes.ok, false);
  if (!dupRes.ok) assert.ok(dupRes.errors.some((e) => e.includes('duplicate command')));

  // Reject command missing both promptTemplate and actionId
  const emptyRes = validateExtensionManifest({
    id: 'empty-cmd',
    name: 'Empty',
    version: '1.0.0',
    description: 'Empty',
    runtime: 'none',
    commands: [{ name: 'noop', title: 'Noop' }],
  });
  assert.equal(emptyRes.ok, false);
  if (!emptyRes.ok) assert.ok(emptyRes.errors.some((e) => e.includes('promptTemplate') || e.includes('actionId')));

  // Reject actionId when runtime === 'none'
  const noneActionRes = validateExtensionManifest({
    id: 'none-action',
    name: 'None Action',
    version: '1.0.0',
    description: 'None Action',
    runtime: 'none',
    commands: [{ name: 'run', title: 'Run', actionId: 'do_run' }],
  });
  assert.equal(noneActionRes.ok, false);
  if (!noneActionRes.ok) assert.ok(noneActionRes.errors.some((e) => e.includes("runtime 'node'")));

  // Reject unsafe htmlFile path, non-html extension, and out-of-range height
  const badPathRes = validateExtensionManifest({
    id: 'bad-html',
    name: 'Bad HTML',
    version: '1.0.0',
    description: 'Bad HTML',
    runtime: 'none',
    ui: {
      inspectorPanel: {
        title: 'Bad',
        stateKey: 's',
        scope: 'conversation',
        htmlFile: '../escape.html',
      },
    },
  });
  assert.equal(badPathRes.ok, false);
  if (!badPathRes.ok) assert.ok(badPathRes.errors.some((e) => e.includes('htmlFile')));

  const badExtRes = validateExtensionManifest({
    id: 'bad-ext',
    name: 'Bad Ext',
    version: '1.0.0',
    description: 'Bad Ext',
    runtime: 'none',
    ui: {
      inspectorPanel: {
        title: 'Bad',
        stateKey: 's',
        scope: 'conversation',
        htmlFile: 'panel.js',
      },
    },
  });
  assert.equal(badExtRes.ok, false);
  if (!badExtRes.ok) assert.ok(badExtRes.errors.some((e) => e.includes('.html')));

  const badHeightRes = validateExtensionManifest({
    id: 'bad-height',
    name: 'Bad Height',
    version: '1.0.0',
    description: 'Bad Height',
    runtime: 'none',
    ui: {
      inspectorPanel: {
        title: 'Bad',
        stateKey: 's',
        scope: 'conversation',
        htmlFile: 'panel.html',
        height: 999,
      },
    },
  });
  assert.equal(badHeightRes.ok, false);
  if (!badHeightRes.ok) assert.ok(badHeightRes.errors.some((e) => e.includes('height')));

  // Authoring validateDirectory checks htmlFile existence, symlink escape, and size limit
  const authoringDir = path.join(tmpRoot, 'authoring-checks');
  fs.mkdirSync(authoringDir, { recursive: true });
  const authoring = new ExtensionAuthoringService({
    extensionsDir: path.join(authoringDir, 'ext'),
    draftsDir: path.join(authoringDir, 'drafts'),
    backupsDir: path.join(authoringDir, 'backups'),
    trashDir: path.join(authoringDir, 'trash'),
    host: {} as never,
  });

  // Valid directory with commands-only node extension + valid htmlFile -> 0 errors & no empty-capability warning
  const okDir = writeExtensionFixture(
    authoringDir,
    'ok-panel',
    {
      id: 'ok-panel',
      name: 'OK Panel',
      version: '1.0.0',
      description: 'Valid',
      runtime: 'node',
      entry: 'index.mjs',
      commands: [{ name: 'sync', title: 'Sync', actionId: 'sync' }],
      ui: { inspectorPanel: { title: 'Panel', stateKey: 's', scope: 'conversation', htmlFile: 'panel.html' } },
    },
    {
      'index.mjs': 'export default {};\n',
      'panel.html': '<div>Hello</div>',
    },
  );
  const okRes = await authoring.validateDirectory(okDir, 'ok-panel');
  assert.equal(okRes.ok, true);
  assert.equal(okRes.errors.length, 0);
  assert.equal(okRes.warnings.length, 0);

  // Missing htmlFile
  const missingDir = writeExtensionFixture(
    authoringDir,
    'missing-html',
    {
      id: 'missing-html',
      name: 'Missing HTML',
      version: '1.0.0',
      description: 'Missing',
      runtime: 'none',
      ui: { inspectorPanel: { title: 'Panel', stateKey: 's', scope: 'conversation', htmlFile: 'missing.html' } },
    },
  );
  const missingRes = await authoring.validateDirectory(missingDir, 'missing-html');
  assert.equal(missingRes.ok, false);
  assert.ok(missingRes.errors.some((e) => e.includes('HTML 文件不存在')));

  // Symlink escape in htmlFile
  const outsideFile = path.join(authoringDir, 'outside.html');
  fs.writeFileSync(outsideFile, '<div>secret</div>', 'utf8');
  const symlinkDir = writeExtensionFixture(authoringDir, 'symlink-html', {
    id: 'symlink-html',
    name: 'Symlink HTML',
    version: '1.0.0',
    description: 'Symlink',
    runtime: 'none',
    ui: { inspectorPanel: { title: 'Panel', stateKey: 's', scope: 'conversation', htmlFile: 'panel.html' } },
  });
  fs.symlinkSync(outsideFile, path.join(symlinkDir, 'panel.html'));
  const symlinkRes = await authoring.validateDirectory(symlinkDir, 'symlink-html');
  assert.equal(symlinkRes.ok, false);
  assert.ok(symlinkRes.errors.some((e) => e.includes('符号链接') || e.includes('越出扩展目录范围')));

  // Oversize htmlFile (> 128 KiB)
  const bigDir = writeExtensionFixture(
    authoringDir,
    'big-html',
    {
      id: 'big-html',
      name: 'Big HTML',
      version: '1.0.0',
      description: 'Big',
      runtime: 'none',
      ui: { inspectorPanel: { title: 'Panel', stateKey: 's', scope: 'conversation', htmlFile: 'panel.html' } },
    },
    { 'panel.html': 'a'.repeat(MAX_IFRAME_HTML_BYTES + 16) },
  );
  const bigRes = await authoring.validateDirectory(bigDir, 'big-html');
  assert.equal(bigRes.ok, false);
  assert.ok(bigRes.errors.some((e) => e.includes('128 KiB')));
});

test('POST /api/ext/:extId/command and GET /api/ext/:extId/panel/html enforce scope, declaration, and sandbox constraints', async () => {
  const caseDir = path.join(tmpRoot, 'routes-case');
  const extDir = path.join(caseDir, 'extensions');
  const dbFile = path.join(caseDir, 'extensions.db');
  fs.mkdirSync(extDir, { recursive: true });

  writeExtensionFixture(
    extDir,
    'cmd-iframe-kit',
    {
      id: 'cmd-iframe-kit',
      name: 'Cmd Iframe Kit',
      version: '1.0.0',
      description: 'Tests command action & panel HTML',
      runtime: 'node',
      entry: 'index.mjs',
      commands: [
        { name: 'sync', title: 'Sync', actionId: 'do_sync' },
        { name: 'ask', title: 'Ask', promptTemplate: 'Explain {{args}}' },
      ],
      ui: {
        inspectorPanel: {
          title: 'Custom Canvas',
          stateKey: 'canvas',
          scope: 'conversation',
          htmlFile: 'panel.html',
          height: 280,
        },
      },
    },
    {
      'index.mjs': COMMAND_EXT_CODE,
      'panel.html': '<div id="app">Sandboxed Panel</div>',
    },
  );

  // Extension with symlink escaping outside dir (tampered on disk after install)
  const outsideHtml = path.join(caseDir, 'secret-outside.html');
  fs.writeFileSync(outsideHtml, '<p>outside</p>', 'utf8');
  const escapeDir = writeExtensionFixture(extDir, 'escape-panel', {
    id: 'escape-panel',
    name: 'Escape Panel',
    version: '1.0.0',
    description: 'Escape attempt',
    runtime: 'none',
    ui: {
      inspectorPanel: {
        title: 'Escape',
        stateKey: 's',
        scope: 'conversation',
        htmlFile: 'panel.html',
      },
    },
  });
  fs.symlinkSync(outsideHtml, path.join(escapeDir, 'panel.html'));

  const events = new EventBus();
  const host = new ExtensionHostService({
    extensionsDir: extDir,
    dbFile,
    events,
    startupTimeoutMs: 5_000,
    callTimeoutMs: 5_000,
  });

  try {
    await host.start({
      registry: createRegistry(),
      harness: () => undefined,
      botIdOf: (cid) => (cid === 'conv-bot-2' ? 'bot-2' : 'bot-1'),
      whoIs: async () => ({ bot: { id: 'bot-1' } as never }),
    });

    const app = new Hono();
    app.use('*', writeGuard({ allowedOrigins: [] }));
    registerExtensions(app, { extensionHost: host });

    // 1. Valid command action execution
    const okCmdRes = await app.request('/api/ext/cmd-iframe-kit/command', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ conversationId: 'conv-1', commandName: 'sync', args: 'prod' }),
    });
    assert.equal(okCmdRes.status, 200);
    const okCmdJson = (await okCmdRes.json()) as {
      ok: boolean;
      result?: {
        kind: string;
        commandName: string;
        actionId: string;
        customText: string;
        botId: string;
        conversationId: string;
      };
    };
    assert.equal(okCmdJson.ok, true);
    assert.deepEqual(okCmdJson.result, {
      kind: 'command',
      commandName: 'sync',
      actionId: 'do_sync',
      customText: 'prod',
      botId: 'bot-1',
      conversationId: 'conv-1',
    });

    // 2. Undeclared commandName is rejected
    const missingCmdRes = await app.request('/api/ext/cmd-iframe-kit/command', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ conversationId: 'conv-1', commandName: 'unknown_cmd' }),
    });
    assert.equal(missingCmdRes.status, 404);

    // 3. Prompt-only command without actionId is rejected
    const promptOnlyRes = await app.request('/api/ext/cmd-iframe-kit/command', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ conversationId: 'conv-1', commandName: 'ask' }),
    });
    assert.equal(promptOnlyRes.status, 400);

    // 4. Bot scope enforcement
    await host.updateExtensionState('cmd-iframe-kit', { scope: { scope: 'selected', bots: ['bot-1'] } });
    const wrongBotRes = await app.request('/api/ext/cmd-iframe-kit/command', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ conversationId: 'conv-bot-2', commandName: 'sync' }),
    });
    assert.equal(wrongBotRes.status, 403);
    await host.updateExtensionState('cmd-iframe-kit', { scope: { scope: 'global' } });

    // 5. GET panel HTML happy path + Cache-Control: no-store
    const panelRes = await app.request('/api/ext/cmd-iframe-kit/panel/html');
    assert.equal(panelRes.status, 200);
    assert.equal(panelRes.headers.get('cache-control'), 'no-store');
    const panelJson = (await panelRes.json()) as { ok: boolean; extId: string; html: string; height?: number };
    assert.equal(panelJson.ok, true);
    assert.equal(panelJson.extId, 'cmd-iframe-kit');
    assert.equal(panelJson.html, '<div id="app">Sandboxed Panel</div>');
    assert.equal(panelJson.height, 280);

    // 6. Symlink escape on panel HTML is rejected
    const escapeRes = await app.request('/api/ext/escape-panel/panel/html');
    assert.equal(escapeRes.status, 403);

    // 7. Disabled extension rejects both command and panel HTML
    await host.updateExtensionState('cmd-iframe-kit', { enabled: false });
    const disabledCmdRes = await app.request('/api/ext/cmd-iframe-kit/command', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ conversationId: 'conv-1', commandName: 'sync' }),
    });
    assert.equal(disabledCmdRes.status, 403);
    const disabledPanelRes = await app.request('/api/ext/cmd-iframe-kit/panel/html');
    assert.equal(disabledPanelRes.status, 403);
  } finally {
    await host.stop();
  }
});

test('frontend extensionCommands and slashCommands resolve collisions, expand prompts, and filter menu items', async () => {
  const { resolveExtensionCommands, renderCommandPrompt, matchExtensionSlashInput } = await importWeb<
    typeof import('../web/src/lib/extensionCommands.js')
  >('lib/extensionCommands');
  const { filterSlashMenuItems } = await importWeb<typeof import('../web/src/lib/slashCommands.js')>(
    'lib/slashCommands',
  );

  const extensions = [
    {
      id: 'ext-a',
      name: 'Alpha',
      version: '1.0.0',
      description: 'Alpha ext',
      runtime: 'node' as const,
      source: 'user' as const,
      enabled: true,
      scope: { scope: 'global' as const },
      status: 'running' as const,
      commands: [
        { name: 'summary', title: '总结对话', description: '生成摘要', promptTemplate: '请总结：{{args}}' },
        { name: 'settings', title: '扩展设置', description: '与内置冲突', actionId: 'open_cfg' },
        { name: 'deploy', title: 'Alpha 发布', actionId: 'deploy_a' },
      ],
    },
    {
      id: 'ext-b',
      name: 'Beta',
      version: '1.0.0',
      description: 'Beta ext',
      runtime: 'none' as const,
      source: 'user' as const,
      enabled: true,
      scope: { scope: 'selected' as const, bots: ['bot-1'] },
      status: 'idle' as const,
      commands: [{ name: 'deploy', title: 'Beta 发布', promptTemplate: 'Deploy beta' }],
    },
    {
      id: 'ext-off',
      name: 'Disabled',
      version: '1.0.0',
      description: 'Off',
      runtime: 'none' as const,
      source: 'user' as const,
      enabled: false,
      scope: { scope: 'global' as const },
      status: 'disabled' as const,
      commands: [{ name: 'hidden', title: 'Hidden', promptTemplate: 'Nope' }],
    },
  ];

  const forBot1 = resolveExtensionCommands(extensions, 'bot-1');
  assert.deepEqual(
    forBot1.map((c) => [c.slashCommand, c.takesArgs]),
    [
      ['/summary', true],
      ['/ext-a:settings', false],
      ['/ext-a:deploy', false],
      ['/ext-b:deploy', false],
    ],
  );

  // For bot-2, ext-b is out of scope so ext-a's `deploy` no longer collides!
  const forBot2 = resolveExtensionCommands(extensions, 'bot-2');
  assert.deepEqual(
    forBot2.map((c) => c.slashCommand),
    ['/summary', '/ext-a:settings', '/deploy'],
  );

  // Prompt expansion
  assert.equal(renderCommandPrompt('请总结：{{args}}', '本周进度'), '请总结：本周进度');
  assert.equal(renderCommandPrompt('检查 {{ args }} 并对比 {{args}}', 'PR#1'), '检查 PR#1 并对比 PR#1');
  assert.equal(renderCommandPrompt('生成日报', '重点看性能'), '生成日报\n\n重点看性能');
  assert.equal(renderCommandPrompt('生成日报', '  '), '生成日报');

  // Slash input matching
  const matched = matchExtensionSlashInput('/summary   hello world  ', forBot1);
  assert.equal(matched?.command.key, 'ext-a:summary');
  assert.equal(matched?.args, 'hello world');
  const matchedNs = matchExtensionSlashInput('/EXT-A:DEPLOY staging', forBot1);
  assert.equal(matchedNs?.command.actionId, 'deploy_a');
  assert.equal(matchedNs?.args, 'staging');
  assert.equal(matchExtensionSlashInput('/unknown foo', forBot1), null);

  // Slash menu filtering
  const allMenu = filterSlashMenuItems({
    query: '',
    actions: [{ command: '/new', label: '新话题', description: '开启新对话' }],
    extensionCommands: forBot1,
    skills: [],
  });
  assert.ok(allMenu.some((item) => item.kind === 'ext-command' && item.command === '/summary'));

  const filteredByTitle = filterSlashMenuItems({
    query: '总结',
    actions: [{ command: '/new', label: '新话题', description: '开启新对话' }],
    extensionCommands: forBot1,
    skills: [],
  });
  assert.equal(filteredByTitle.length, 1);
  assert.equal(filteredByTitle[0]?.kind, 'ext-command');
  assert.equal(filteredByTitle[0]?.command, '/summary');

  // Hidden during /skill: query
  const duringSkill = filterSlashMenuItems({
    query: 'skill:',
    actions: [],
    extensionCommands: forBot1,
    skills: [{ name: 'plugin-author', description: 'Authoring' }],
  });
  assert.ok(duringSkill.every((item) => item.kind !== 'ext-command'));
});

test('frontend sandboxedIframe enforces CSP, escaping, height clamping, and channel-scoped postMessage parsing', async () => {
  const {
    IFRAME_SANDBOX_ATTR,
    IFRAME_SANDBOX_CSP,
    MIN_IFRAME_HEIGHT,
    MAX_IFRAME_HEIGHT,
    DEFAULT_IFRAME_HEIGHT,
    clampIframeHeight,
    buildSandboxedSrcdoc,
    parseIframeMessage,
  } = await importWeb<typeof import('../web/src/lib/sandboxedIframe.js')>('lib/sandboxedIframe');

  assert.equal(IFRAME_SANDBOX_ATTR, 'allow-scripts allow-forms');
  assert.ok(!IFRAME_SANDBOX_ATTR.includes('allow-same-origin'));
  assert.ok(IFRAME_SANDBOX_CSP.includes("connect-src 'none'"));
  assert.ok(IFRAME_SANDBOX_CSP.includes("form-action 'none'"));

  assert.equal(clampIframeHeight(undefined), DEFAULT_IFRAME_HEIGHT);
  assert.equal(clampIframeHeight(10), MIN_IFRAME_HEIGHT);
  assert.equal(clampIframeHeight(1200), MAX_IFRAME_HEIGHT);
  assert.equal(clampIframeHeight(310.6), 311);

  const srcdoc = buildSandboxedSrcdoc({
    html: '<div id="x">Hi</div>',
    channel: 'ch</script><!--test-->',
    theme: 'dark',
    cssVars: { '--bg-surface': '#111111', '--text-primary': '#eeeeee', '--bad-injection': 'red; } body{display:none}' },
  });
  assert.ok(srcdoc.includes('http-equiv="Content-Security-Policy"'));
  assert.ok(srcdoc.includes('data-theme="dark"'));
  assert.ok(srcdoc.includes('--bg-surface: #111111;'));
  assert.ok(srcdoc.includes('window.piBot'));
  assert.ok(!srcdoc.includes('ch</script><!--test-->'), 'Bootstrap JSON must escape </script> and <!--');
  assert.ok(srcdoc.includes('ch\\u003c/script\\u003e\\u003c!--test--\\u003e'));
  assert.ok(!srcdoc.includes('} body{'), 'CSS variable values must strip ; < > { }');

  // Channel verification + sanitization
  assert.equal(parseIframeMessage({ type: 'pi-bot:ready', channel: 'wrong' }, 'ch-test-123'), null);
  assert.deepEqual(parseIframeMessage({ type: 'pi-bot:ready', channel: 'ch-test-123' }, 'ch-test-123'), {
    type: 'pi-bot:ready',
  });
  assert.deepEqual(
    parseIframeMessage({ type: 'pi-bot:resize', channel: 'ch-test-123', height: 9999 }, 'ch-test-123'),
    { type: 'pi-bot:resize', height: MAX_IFRAME_HEIGHT },
  );

  const dangerousValues = JSON.parse('{"__proto__":{"polluted":true},"ok":"yes","constructor":"bad"}');
  const parsedAction = parseIframeMessage(
    {
      type: 'pi-bot:action',
      channel: 'ch-test-123',
      actionId: 'save',
      values: dangerousValues,
      selectedIds: ['a', 123, 'b'],
      customText: 'note',
    },
    'ch-test-123',
  );
  assert.equal(parsedAction?.type, 'pi-bot:action');
  if (parsedAction?.type === 'pi-bot:action') {
    assert.equal(parsedAction.payload.actionId, 'save');
    assert.deepEqual(Object.keys(parsedAction.payload.values ?? {}), ['ok']);
    assert.deepEqual(parsedAction.payload.selectedIds, ['a', 'b']);
    assert.equal(parsedAction.payload.customText, 'note');
  }
});

test('SSR renders CommandPalette extension commands, SlashCommandMenu ext-command, and sandboxed iframe UiBlock', async () => {
  const { CommandPalette } = await importWeb<typeof import('../web/src/shell/CommandPalette.js')>(
    'shell/CommandPalette',
  );
  const { SlashCommandMenu } = await importWeb<
    typeof import('../web/src/features/chat/composer/SlashCommandMenu.js')
  >('features/chat/composer/SlashCommandMenu');
  const { UiBlockRenderer } = await importWeb<
    typeof import('../web/src/features/extensions/UiBlockRenderer.js')
  >('features/extensions/UiBlockRenderer');
  const { InspectorExtensionsSection } = await importWeb<
    typeof import('../web/src/features/extensions/InspectorExtensionsSection.js')
  >('features/extensions/InspectorExtensionsSection');

  const sampleExt = {
    id: 'chart-ext',
    name: '图表扩展',
    version: '1.0.0',
    description: '渲染自定义图表',
    runtime: 'node' as const,
    source: 'user' as const,
    enabled: true,
    scope: { scope: 'global' as const },
    status: 'running' as const,
    commands: [
      { name: 'chart', title: '生成趋势图', description: '按指标出图', promptTemplate: '请生成图表：{{args}}' },
    ],
    ui: {
      inspectorPanel: {
        title: '趋势面板',
        stateKey: 'chart_panel',
        scope: 'conversation' as const,
      },
    },
  };

  // 1. CommandPalette SSR (Dialog.Portal shimmed via installSsrDialogPortal)
  const paletteHtml = await renderUi(
    h(CommandPalette, {
      open: true,
      onOpenChange: () => {},
      bots: [],
      activeBotId: 'bot-1',
      extensions: [sampleExt],
      onSelectBot: () => {},
      onOpenSettings: () => {},
      onRunExtensionCommand: () => {},
    }),
  );
  assert.ok(paletteHtml.includes('扩展命令'));
  assert.ok(paletteHtml.includes('生成趋势图'));
  assert.ok(paletteHtml.includes('/chart'));
  assert.ok(paletteHtml.includes('图表扩展'));

  // 2. SlashCommandMenu SSR
  const slashHtml = await renderUi(
    h(SlashCommandMenu, {
      slashOpen: true,
      slashSkillEmpty: false,
      slashListboxId: 'slash-test',
      hasSkillOptions: false,
      slashSkillsLoading: false,
      slashSkills: [],
      filteredSlashItems: [
        {
          kind: 'ext-command',
          key: 'ext-cmd:chart-ext:chart',
          command: '/chart',
          label: '生成趋势图',
          description: '按指标出图',
          extName: '图表扩展',
          extCommand: {
            key: 'chart-ext:chart',
            extId: 'chart-ext',
            extName: '图表扩展',
            name: 'chart',
            slashCommand: '/chart',
            title: '生成趋势图',
            description: '按指标出图',
            promptTemplate: '请生成图表：{{args}}',
            takesArgs: true,
          },
        },
      ],
      activeSlashIndex: 0,
      slashOptionRefs: { current: [] },
      onHoverIndex: () => {},
      onPickItem: () => {},
    }),
  );
  assert.ok(slashHtml.includes('/chart'));
  assert.ok(slashHtml.includes('图表扩展'));
  assert.ok(slashHtml.includes('生成趋势图'));

  // 3. UiBlockRenderer iframe block + oversize fallback
  const iframeHtml = await renderUi(
    h(UiBlockRenderer, {
      blocks: [
        {
          type: 'iframe',
          id: 'chart_1',
          title: '实时趋势',
          html: '<canvas id="c"></canvas>',
          height: 240,
          data: { points: [1, 2, 3] },
        },
      ],
    }),
  );
  assert.ok(iframeHtml.includes('实时趋势'));
  assert.ok(iframeHtml.includes('sandbox="allow-scripts allow-forms"'));
  assert.ok(iframeHtml.includes('referrerPolicy="no-referrer"') || iframeHtml.includes('referrerpolicy="no-referrer"'));
  assert.ok(iframeHtml.includes('srcDoc=') || iframeHtml.includes('srcdoc='));
  assert.ok(iframeHtml.includes('height:240px'));

  const oversizeHtml = await renderUi(
    h(UiBlockRenderer, {
      blocks: [
        {
          type: 'iframe',
          id: 'too_big',
          html: 'x'.repeat(MAX_IFRAME_HTML_BYTES + 10),
        },
      ],
    }),
  );
  assert.ok(oversizeHtml.includes('128 KiB'));
  assert.ok(!oversizeHtml.includes('<iframe'));

  // 4. InspectorExtensionsSection renders iframe block from state
  const { extStateCacheKey } = await importWeb<typeof import('../web/src/lib/extExpr.js')>('lib/extExpr');
  const stateKey = extStateCacheKey('chart-ext', 'conversation', 'conv-1', 'chart_panel');
  const panelHtml = await renderUi(
    h(InspectorExtensionsSection, {
      extensions: [sampleExt],
      activeBot: { id: 'bot-1' } as never,
      conversationId: 'conv-1',
      extStates: {
        [stateKey]: {
          value: {
            blocks: [{ type: 'iframe', id: 'p1', title: '内嵌视图', html: '<p>OK</p>', height: 180 }],
          },
          updatedAt: Date.now(),
        },
      },
    }),
  );
  assert.ok(panelHtml.includes('趋势面板'));
  assert.ok(panelHtml.includes('内嵌视图'));
  assert.ok(panelHtml.includes('sandbox="allow-scripts allow-forms"'));
});

test('Phase 3 review regressions: CSP injection bypasses, $& escaping, /sk prefix, nested prototype stripping, UTF-8 limits, and host runtime guards', async () => {
  const { buildSandboxedSrcdoc, parseIframeMessage, utf8ByteLength, SYNCED_THEME_CSS_VARS } = await importWeb<
    typeof import('../web/src/lib/sandboxedIframe.js')
  >('lib/sandboxedIframe');
  const { renderCommandPrompt } = await importWeb<typeof import('../web/src/lib/extensionCommands.js')>(
    'lib/extensionCommands',
  );
  const { filterSlashMenuItems } = await importWeb<typeof import('../web/src/lib/slashCommands.js')>(
    'lib/slashCommands',
  );

  // 1. Theme tokens use --bg-canvas (not --bg-app)
  assert.ok(SYNCED_THEME_CSS_VARS.includes('--bg-canvas'));
  assert.ok(!SYNCED_THEME_CSS_VARS.includes('--bg-app' as never));

  // 2. CSP injection bypass attempts: CSP meta MUST always precede any attacker HTML / comments / tags
  for (const attackerHtml of [
    '<!-- <head> --><script>evil()</script>',
    '<div data-x="<head>"></div>',
    '<img src="x"><head></head>',
  ]) {
    const doc = buildSandboxedSrcdoc({
      html: attackerHtml,
      channel: 'ch-sec',
      theme: 'light',
      cssVars: { '--bg-canvas': '#ffffff' },
    });
    const cspIdx = doc.indexOf('http-equiv="Content-Security-Policy"');
    const attackerIdx = doc.indexOf(attackerHtml);
    assert.ok(cspIdx > -1, `CSP meta must exist for ${attackerHtml}`);
    assert.ok(attackerIdx > -1, `Attacker html should be embedded verbatim in body/head for ${attackerHtml}`);
    assert.ok(cspIdx < attackerIdx, `CSP meta must precede attacker content for ${attackerHtml}`);
  }
  const quotedHeadDoc = buildSandboxedSrcdoc({
    html: '<head title="a>b"></head>',
    channel: 'ch-sec',
    theme: 'light',
    cssVars: { '--bg-canvas': '#ffffff' },
  });
  assert.ok(
    quotedHeadDoc.startsWith('<head title="a>b"><meta http-equiv="Content-Security-Policy"'),
    'Quoted > inside <head> attribute must not split the opening tag before CSP injection',
  );
  assert.ok(quotedHeadDoc.endsWith('</head>'));

  // 3. Replacement special characters ($& / $$) in CSS vars and renderCommandPrompt
  const dollarDoc = buildSandboxedSrcdoc({
    html: '<!doctype html><html><head><title>x</title></head><body>ok</body></html>',
    channel: 'ch-dollar',
    theme: 'light',
    cssVars: { '--text-primary': '$& $$ $1' },
  });
  assert.ok(dollarDoc.includes('--text-primary: $& $$ $1;'), 'CSS var values must not interpret $& / $$');
  assert.equal(renderCommandPrompt('检查 {{args}}', '$& and $$ and $1'), '检查 $& and $$ and $1');

  // 4. /sk or /ski prefix must NOT hide matching extension commands like /skip
  const skipCmd = {
    key: 'ext:skip',
    extId: 'ext',
    extName: 'Ext',
    name: 'skip',
    slashCommand: '/skip',
    title: '跳过当前步骤',
    promptTemplate: 'skip',
    takesArgs: false,
  };
  const skItems = filterSlashMenuItems({
    query: 'sk',
    actions: [],
    extensionCommands: [skipCmd],
    skills: [{ name: 'sketch', description: 'Draw' }],
  });
  assert.ok(skItems.some((item) => item.kind === 'ext-command' && item.command === '/skip'));
  const skillColonItems = filterSlashMenuItems({
    query: 'skill:',
    actions: [],
    extensionCommands: [skipCmd],
    skills: [{ name: 'sketch', description: 'Draw' }],
  });
  assert.ok(skillColonItems.every((item) => item.kind !== 'ext-command'));

  // 5. parseIframeMessage recursively strips __proto__/constructor/prototype and caps selectedIds
  const nestedEvil = JSON.parse('{"nested":{"__proto__":{"p":1},"constructor":"x","prototype":"y","ok":42},"arr":[{"__proto__":{"q":2},"v":1}]}');
  const parsed = parseIframeMessage(
    {
      type: 'pi-bot:action',
      channel: 'ch-nest',
      actionId: 'go',
      values: nestedEvil,
      selectedIds: Array.from({ length: 80 }, (_, i) => (i === 0 ? 'a'.repeat(200) : `id-${i}`)),
    },
    'ch-nest',
  );
  assert.equal(parsed?.type, 'pi-bot:action');
  if (parsed?.type === 'pi-bot:action') {
    const nested = parsed.payload.values?.nested as Record<string, unknown>;
    assert.deepEqual(Object.keys(nested), ['ok']);
    assert.equal(nested.ok, 42);
    const arr = parsed.payload.values?.arr as Array<Record<string, unknown>>;
    assert.deepEqual(Object.keys(arr[0] ?? {}), ['v']);
    assert.equal(parsed.payload.selectedIds?.length, 64);
    assert.equal(parsed.payload.selectedIds?.[0], 'id-1');
    assert.ok(parsed.payload.selectedIds?.every((id) => id.length <= 128));
  }

  // 6. Malformed blocks in extractSecretFieldNames + UTF-8 multi-byte iframe size limit
  assert.deepEqual(
    Array.from(
      extractSecretFieldNames([
        null,
        'bad',
        { type: 'form' },
        { type: 'form', fields: [null, { name: 'token', type: 'secret' }, { name: 'plain', type: 'text' }] },
      ] as never),
    ),
    ['token'],
  );
  const cjkOverLimit = '汉'.repeat(45_000); // 45,000 chars (< 128 KiB chars) but 135,000 UTF-8 bytes (> 128 KiB)
  assert.ok(cjkOverLimit.length < MAX_IFRAME_HTML_BYTES);
  assert.ok(utf8ByteLength(cjkOverLimit) > MAX_IFRAME_HTML_BYTES);
  const sizeErr = validateUiBlockLimits([{ type: 'iframe', id: 'cjk', html: cjkOverLimit }]);
  assert.ok(sizeErr && sizeErr.includes('128 KiB'));

  // 7. Backend runtime guards: DB setState(null) delete, config cap & __proto__ strip, scope='off' panel reject, PI_BOT_EXT_DIR
  const caseDir = path.join(tmpRoot, 'review-guards-case');
  const extDir = path.join(caseDir, 'extensions');
  fs.mkdirSync(extDir, { recursive: true });
  const envExtDir = writeExtensionFixture(
    extDir,
    'env-check',
    {
      id: 'env-check',
      name: 'Env Check',
      version: '1.0.0',
      description: 'Returns PI_BOT_EXT_DIR',
      runtime: 'node',
      entry: 'index.mjs',
      commands: [{ name: 'env', title: 'Env', actionId: 'check_env' }],
      ui: { inspectorPanel: { title: 'P', stateKey: 'p', scope: 'conversation', htmlFile: 'p.html' } },
    },
    {
      'p.html': '<p>hi</p>',
      'index.mjs': `
import http from 'node:http';
const port = Number(process.env.PI_BOT_EXT_PORT);
const token = process.env.PI_BOT_EXT_TOKEN;
const server = http.createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, nonce: process.env.PI_BOT_EXT_NONCE }));
    return;
  }
  if (req.headers.authorization !== 'Bearer ' + token) { res.writeHead(401); res.end('{}'); return; }
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ ok: true, result: { extDir: process.env.PI_BOT_EXT_DIR } }));
});
server.listen(port, '127.0.0.1');
process.on('SIGTERM', () => server.close(() => process.exit(0)));
`,
    },
  );
  writeExtensionFixture(extDir, 'static-only', {
    id: 'static-only',
    name: 'Static Only',
    version: '1.0.0',
    description: 'No runtime',
    runtime: 'none',
    ui: { inspectorPanel: { title: 'S', stateKey: 's', scope: 'conversation' } },
  });

  const events = new EventBus();
  const host = new ExtensionHostService({
    extensionsDir: extDir,
    dbFile: path.join(caseDir, 'extensions.db'),
    events,
    startupTimeoutMs: 5_000,
    callTimeoutMs: 5_000,
  });

  try {
    await host.start({
      registry: createRegistry(),
      harness: () => undefined,
      botIdOf: () => 'bot-1',
      whoIs: async () => ({ bot: { id: 'bot-1' } as never }),
    });

    // DB setState(null) deletes row
    host.db.setState('env-check', 'global', 'global', 'k1', { hello: 1 });
    assert.ok(host.db.getState('env-check', 'global', 'global', 'k1'));
    host.db.setState('env-check', 'global', 'global', 'k1', null);
    assert.equal(host.db.getState('env-check', 'global', 'global', 'k1'), undefined);

    // updateExtensionState strips __proto__ and rejects > 32 KiB config
    const pollutedCfg = JSON.parse('{"__proto__":{"x":1},"nested":{"constructor":"bad","safe":"ok"}}');
    const updated = await host.updateExtensionState('env-check', { config: pollutedCfg });
    assert.deepEqual(updated?.config, { nested: { safe: 'ok' } });
    await assert.rejects(
      () => host.updateExtensionState('env-check', { config: { blob: 'x'.repeat(40_000) } }),
      /32768|超过上限/,
    );

    // PI_BOT_EXT_DIR is injected into spawned Node extension process
    const cmdRes = await host.invokeCommandAction('env-check', 'conv-1', 'env');
    assert.equal(cmdRes.ok, true, `invokeCommandAction failed: ${cmdRes.error}`);
    assert.equal((cmdRes.result as { extDir?: string } | undefined)?.extDir, fs.realpathSync(envExtDir));

    // invokePanelAction rejects runtime === 'none' with 400
    const staticPanelRes = await host.invokePanelAction('static-only', 'conv-1', { actionId: 'click' });
    assert.equal(staticPanelRes.ok, false);
    assert.equal(staticPanelRes.statusCode, 400);

    // readInspectorPanelHtml rejects scope === 'off' with 403
    await host.updateExtensionState('env-check', { scope: { scope: 'off' } });
    const offHtml = host.readInspectorPanelHtml('env-check');
    assert.equal(offHtml.ok, false);
    if (!offHtml.ok) assert.equal(offHtml.statusCode, 403);
  } finally {
    await host.stop();
  }
});

