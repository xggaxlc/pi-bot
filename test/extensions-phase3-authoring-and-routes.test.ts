import './helpers/hermetic-models.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { Hono } from 'hono';
import { createRegistry } from '@earendil-works/pi-durable';
import { h } from './helpers/web.js';
import {
  tmpRoot,
  writeExtensionFixture,
  COMMAND_EXT_CODE,
  EventBus,
  ExtensionHostService,
  ExtensionAuthoringService,
  registerExtensions,
  writeGuard,
  validateExtensionManifest,
  MAX_IFRAME_HTML_BYTES,
} from './helpers/extensions-phase3-harness.js';

after(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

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
