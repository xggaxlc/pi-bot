import './helpers/hermetic-models.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { Hono } from 'hono';
import { createRegistry, type EntryRecord } from '@earendil-works/pi-durable';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-ext-routes-'));
process.env.PI_BOT_DATA = tmpRoot;

const { EventBus } = await import('../src/runtime/events.js');
const { ExtensionHostService } = await import('../src/runtime/extension-host.js');
const { registerExtensions } = await import('../src/routes/extensions.js');
const { writeGuard } = await import('../src/routes/write-guard.js');
const { createLiveView, countsAsUnread } = await import('../src/runtime/live-view.js');
const { ExtensionsDb } = await import('../src/db/extensions.js');
const { resolveBotSecretsForExecution } = await import('../src/domain/secrets.js');

after(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function writeExtensionFixture(
  rootDir: string,
  extId: string,
  manifest: Record<string, unknown>,
  entryCode?: string,
): void {
  const dir = path.join(rootDir, extId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
  if (entryCode !== undefined) {
    fs.writeFileSync(path.join(dir, 'index.mjs'), entryCode, 'utf8');
  }
}

const INTERACTIVE_DEMO_CODE = `
import http from 'node:http';

const port = Number(process.env.PI_BOT_EXT_PORT);
const extToken = process.env.PI_BOT_EXT_TOKEN;
const hostUrl = process.env.PI_BOT_HOST_URL;
const hostToken = process.env.PI_BOT_HOST_TOKEN;

async function hostCall(method, urlPath, body) {
  const res = await fetch(hostUrl + urlPath, {
    method,
    headers: {
      'content-type': 'application/json',
      authorization: 'Bearer ' + hostToken,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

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
  const url = new URL(req.url, 'http://127.0.0.1');

  if (url.pathname === '/tool/update_todo') {
    const { args, context } = body;
    const items = Array.isArray(args.items) ? args.items : [];
    const blocks = [
      { type: 'progress', value: items.filter((i) => i.done).length, max: Math.max(items.length, 1), label: 'Progress' },
      { type: 'checklist', id: 'todo_list', items },
    ];
    await hostCall('POST', '/host/state', {
      scopeType: 'conversation',
      scopeId: context.conversationId,
      key: 'todos',
      value: { items, blocks },
    });
    const pending = items.filter((i) => !i.done).map((i) => i.label);
    await hostCall('POST', '/host/reminder', {
      conversationId: context.conversationId,
      text: pending.length ? 'Open todos: ' + pending.join('; ') : null,
    });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ text: 'Updated ' + items.length + ' todo items' }));
    return;
  }

  if (url.pathname === '/tool/ask_choice') {
    const { args, context } = body;
    const cardRes = await hostCall('POST', '/host/cards', {
      conversationId: context.conversationId,
      title: args.title || 'Choose deployment target',
      closeOnUserMessage: true,
      blocks: [
        {
          type: 'choice',
          id: 'target_choice',
          prompt: args.prompt || 'Pick one option',
          options: [
            { id: 'staging', label: 'Staging', recommended: true },
            { id: 'prod', label: 'Production' },
          ],
          allowCustom: true,
        },
      ],
    });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ text: 'Choice card created', details: { cardId: cardRes.data.card?.cardId } }));
    return;
  }

  if (url.pathname === '/tool/request_credential') {
    const { context } = body;
    const cardRes = await hostCall('POST', '/host/cards', {
      conversationId: context.conversationId,
      title: 'API Secret',
      blocks: [
        {
          type: 'form',
          id: 'secret_form',
          submitLabel: 'Save Secret',
          fields: [
            { name: 'key_name', label: 'Key Name', type: 'text', required: true },
            { name: 'secret_value', label: 'Secret Value', type: 'secret', required: true },
          ],
        },
      ],
    });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ text: 'Credential card created', details: { cardId: cardRes.data.card?.cardId } }));
    return;
  }

  if (url.pathname === '/action') {
    const { kind, cardId, actionId, values, selectedIds, context } = body;
    if (kind === 'panel' && actionId === 'toggle_todo') {
      const targetId = values?.itemId;
      const cur = await hostCall(
        'GET',
        '/host/state?scopeType=conversation&scopeId=' + encodeURIComponent(context.conversationId) + '&key=todos',
      );
      const items = (cur.data.value?.items || []).map((it) =>
        it.id === targetId ? { ...it, done: !it.done } : it,
      );
      const blocks = [
        { type: 'progress', value: items.filter((i) => i.done).length, max: Math.max(items.length, 1), label: 'Progress' },
        { type: 'checklist', id: 'todo_list', items },
      ];
      await hostCall('POST', '/host/state', {
        scopeType: 'conversation',
        scopeId: context.conversationId,
        key: 'todos',
        value: { items, blocks },
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result: { items } }));
      return;
    }

    if (kind === 'card' && actionId === 'target_choice') {
      const chosen = (selectedIds && selectedIds[0]) || 'custom';
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        card: { status: 'resolved', resolvedText: 'Selected: ' + chosen },
      }));
      return;
    }

    if (kind === 'card' && actionId === 'secret_form') {
      if (typeof values?.secret_value === 'string') {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'PLAINTEXT_LEAKED' }));
        return;
      }
      const saveRes = await hostCall('POST', '/host/secrets/save', {
        secretRef: values?.secret_value?.secretRef,
        keyName: values?.key_name,
      });
      if (saveRes.status !== 200) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: saveRes.data.error || 'save_failed' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        card: { status: 'resolved', resolvedText: 'Saved ' + values?.key_name },
      }));
      return;
    }

    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  res.writeHead(404, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: 'not found' }));
});

server.listen(port, '127.0.0.1');
process.on('SIGTERM', () => server.close(() => process.exit(0)));
`;

test('liveView projects EntryTelemetry, persists timing across restarts, formats app.ext-card, and hides app.ext-action-reply', () => {
  const dbFile = path.join(tmpRoot, 'live-view-test.db');
  const extDb = new ExtensionsDb(dbFile);
  const indexedChunks: Array<{ entryId: string; kind: string }> = [];

  try {
    let liveTimingEnabled = true;
    const live = createLiveView({
      store: {} as never,
      models: {} as never,
      threads: { botIdOf: () => 'bot-1' },
      memoryDb: {
        indexChunk: (chunk) => indexedChunks.push({ entryId: chunk.entryId, kind: chunk.kind }),
        indexChunksBatch: (chunks) => {
          for (const chunk of chunks) indexedChunks.push({ entryId: chunk.entryId, kind: chunk.kind });
        },
      },
      decisionOf: () => undefined,
      extCardOf: (cardId) => extDb.getCard(cardId),
      entryTelemetryOf: (entryId) => extDb.getEntryTelemetry(entryId),
      recordEntryTelemetry: (input) => extDb.recordEntryTelemetry(input),
      decodeTiming: () =>
        liveTimingEnabled
          ? { ttftMs: 420, decodeDurationMs: 2_000, firstTokenAt: 1000, lastTokenAt: 3000 }
          : undefined,
    });

    // 1) Assistant entry projects telemetry and persists timing via indexEntry
    const assistantMsg = {
      role: 'assistant',
      provider: 'anthropic',
      model: 'claude-sonnet-4',
      stopReason: 'stop',
      usage: { input: 2000, output: 100, cacheRead: 8000, cacheWrite: 0 },
      content: [
        { type: 'toolCall', id: 'tc1', name: 'bash', arguments: {} },
        { type: 'text', text: 'Done!' },
      ],
    };
    const assistantRecord = {
      id: 42,
      conversationId: 7,
      kind: 'pi.assistant',
      model: [assistantMsg],
      data: { at: Date.now() },
    } as unknown as EntryRecord;

    const first = live.toThreadEntry(assistantRecord);
    assert.ok(first);
    assert.equal(first.role, 'assistant');
    assert.equal(first.telemetry?.inputTokens, 10_000);
    assert.equal(first.telemetry?.outputTokens, 100);
    assert.equal(first.telemetry?.cacheReadTokens, 8_000);
    assert.equal(first.telemetry?.cacheHitRatio, 0.8);
    assert.equal(first.telemetry?.ttftMs, 420);
    assert.equal(first.telemetry?.tokensPerSecond, 50);
    assert.equal(first.telemetry?.toolCallCount, 1);
    assert.equal(first.telemetry?.model, 'claude-sonnet-4');

    // Persist via indexEntry, then disable in-memory decodeTiming (simulating restart / LRU eviction)
    live.indexEntry('7', assistantRecord);
    live.flushIndexNow();
    liveTimingEnabled = false;

    const afterRestart = live.toThreadEntry(assistantRecord);
    assert.equal(afterRestart?.telemetry?.ttftMs, 420);
    assert.equal(afterRestart?.telemetry?.tokensPerSecond, 50);
    assert.equal(afterRestart?.telemetry?.toolCallCount, 1);

    // 2) app.ext-card formats as role: 'ext-card', countsAsUnread=true, and is NOT indexed into memoryDb
    const card = extDb.upsertCard({
      cardId: 'card_abc',
      extId: 'interactive-kit',
      conversationId: '7',
      title: 'Choose Environment',
      blocks: [{ type: 'markdown', content: 'Pick one' }],
    });
    const cardRecord = {
      id: 43,
      conversationId: 7,
      kind: 'app.ext-card',
      data: { cardId: card.cardId, extId: card.extId, title: card.title, blocks: card.blocks, at: Date.now() },
    } as unknown as EntryRecord;

    const cardEntry = live.toThreadEntry(cardRecord);
    assert.ok(cardEntry);
    assert.equal(cardEntry.role, 'ext-card');
    assert.equal(cardEntry.extCard?.cardId, 'card_abc');
    assert.equal(cardEntry.extCard?.status, 'active');
    assert.equal(countsAsUnread(cardEntry), true);

    const beforeChunks = indexedChunks.length;
    live.indexEntry('7', cardRecord);
    live.flushIndexNow();
    assert.equal(indexedChunks.length, beforeChunks, 'ext-card must never pollute memory.db');

    // 3) app.ext-action-reply is hidden from transcript
    const replyRecord = {
      id: 44,
      conversationId: 7,
      kind: 'app.ext-action-reply',
      model: [{ role: 'user', content: 'internal reply' }],
      data: { extId: 'interactive-kit', at: Date.now() },
    } as unknown as EntryRecord;
    assert.equal(live.toThreadEntry(replyRecord), undefined);
  } finally {
    extDb.close();
  }
});

test('HTTP routes /api/extensions & /api/ext/* drive Demo 1 (perf-metrics) and Demo 2 (choice + todo + secret)', async () => {
  const caseDir = fs.mkdtempSync(path.join(tmpRoot, 'routes-e2e-'));
  const extDir = path.join(caseDir, 'extensions');
  const dbFile = path.join(caseDir, 'extensions.db');
  fs.mkdirSync(extDir, { recursive: true });

  // Demo 1: Zero-process declarative footer plugin
  writeExtensionFixture(extDir, 'perf-metrics', {
    manifestVersion: 1,
    id: 'perf-metrics',
    name: 'Performance Footer',
    version: '1.0.0',
    description: 'Cache hit, TTFT, and decode speed badges',
    runtime: 'none',
    ui: {
      messageFooter: {
        items: [
          { label: '缓存', template: '{{pct(telemetry.cacheHitRatio)}}', when: 'telemetry.cacheHitRatio != null' },
          { label: '首字', template: '{{ms(telemetry.ttftMs)}}', when: 'telemetry.ttftMs != null' },
          { label: '速度', template: '{{fixed(telemetry.tokensPerSecond, 1)}} tok/s', when: 'telemetry.tokensPerSecond != null' },
        ],
      },
    },
  });

  // Demo 2: Interactive Node plugin (choice card + todo panel + secret card)
  writeExtensionFixture(
    extDir,
    'interactive-kit',
    {
      manifestVersion: 1,
      id: 'interactive-kit',
      name: 'Interactive Kit',
      version: '1.0.0',
      description: 'Choice card, conversation todolist panel, and masked credential card',
      runtime: 'node',
      entry: 'index.mjs',
      tools: [
        { name: 'update_todo', description: 'Update conversation todos', risk: 'write', parameters: { type: 'object', properties: {} } },
        { name: 'ask_choice', description: 'Ask a choice question', risk: 'write', parameters: { type: 'object', properties: {} } },
        { name: 'request_credential', description: 'Request a secret credential', risk: 'write', parameters: { type: 'object', properties: {} } },
      ],
      ui: {
        inspectorPanel: {
          title: '待办清单',
          stateKey: 'todos',
          scope: 'conversation',
          emptyText: '暂无待办',
        },
      },
    },
    INTERACTIVE_DEMO_CODE,
  );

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
      botIdOf: () => 'bot-1',
      whoIs: async () => ({ bot: { id: 'bot-1' } as never }),
    });

    const app = new Hono();
    app.use('*', writeGuard({ allowedOrigins: [] }));
    registerExtensions(app, { extensionHost: host });

    // 1) GET /api/extensions lists both demo plugins
    const listRes = await app.request('http://localhost:3400/api/extensions');
    assert.equal(listRes.status, 200);
    const listBody = (await listRes.json()) as { extensions: Array<{ id: string }>; safeMode: boolean };
    assert.deepEqual(
      listBody.extensions.map((e) => e.id),
      ['interactive-kit', 'perf-metrics'],
    );
    assert.equal(listBody.safeMode, false);

    // 2) writeGuard rejects cross-origin POST (403) and non-JSON POST (415)
    const crossOrigin = await app.request('http://localhost:3400/api/extensions/reload', {
      method: 'POST',
      headers: { origin: 'https://evil.example' },
    });
    assert.equal(crossOrigin.status, 403);

    const badContentType = await app.request('http://localhost:3400/api/ext/interactive-kit/panel/action', {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: 'not-json',
    });
    assert.equal(badContentType.status, 415);

    // 3) PUT /api/extensions/:extId/state updates enabled & scope
    const toggleRes = await app.request('http://localhost:3400/api/extensions/perf-metrics/state', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: true, scope: { scope: 'selected', bots: ['bot-1'] } }),
    });
    assert.equal(toggleRes.status, 200);
    const toggleBody = (await toggleRes.json()) as { ok: boolean; extension: { scope: { scope: string; bots?: string[] } } };
    assert.equal(toggleBody.ok, true);
    assert.deepEqual(toggleBody.extension.scope, { scope: 'selected', bots: ['bot-1'] });

    // 4) Demo 2 Todolist: tool updates state, GET /api/ext/.../state reads it, POST .../panel/action toggles an item
    const todoTool = await host.invokeTool(
      'interactive-kit',
      'update_todo',
      {
        items: [
          { id: 't1', label: 'Write spec', done: true },
          { id: 't2', label: 'Ship MVP', done: false },
        ],
      },
      { botId: 'bot-1', conversationId: 'conv-1' },
    );
    assert.equal(todoTool.isError, false);

    const stateRes = await app.request(
      'http://localhost:3400/api/ext/interactive-kit/state?scopeType=conversation&scopeId=conv-1&key=todos',
    );
    assert.equal(stateRes.status, 200);
    const stateBody = (await stateRes.json()) as { value: { items: Array<{ id: string; done: boolean }> } };
    assert.equal(stateBody.value.items.length, 2);
    assert.equal(stateBody.value.items[1].done, false);

    const panelRes = await app.request('http://localhost:3400/api/ext/interactive-kit/panel/action', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ conversationId: 'conv-1', actionId: 'toggle_todo', values: { itemId: 't2' } }),
    });
    assert.equal(panelRes.status, 200);
    const panelBody = (await panelRes.json()) as { ok: boolean; result: { items: Array<{ id: string; done: boolean }> } };
    assert.equal(panelBody.ok, true);
    assert.equal(panelBody.result.items[1].done, true);

    // 5) Demo 2 Choice Card: tool creates card, POST .../cards/:cardId/action resolves it
    const choiceTool = await host.invokeTool(
      'interactive-kit',
      'ask_choice',
      { title: 'Deploy Target' },
      { botId: 'bot-1', conversationId: 'conv-1' },
    );
    const choiceCardId = (choiceTool.details as { cardId?: string }).cardId!;
    const choiceActionRes = await app.request(
      `http://localhost:3400/api/ext/interactive-kit/cards/${choiceCardId}/action`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ actionId: 'target_choice', selectedIds: ['staging'] }),
      },
    );
    assert.equal(choiceActionRes.status, 200);
    const choiceActionBody = (await choiceActionRes.json()) as { ok: boolean; card: { status: string; resolvedText: string } };
    assert.equal(choiceActionBody.ok, true);
    assert.equal(choiceActionBody.card.status, 'resolved');
    assert.equal(choiceActionBody.card.resolvedText, 'Selected: staging');

    // 6) Demo 2 Masked Secret Card: POST .../cards/:cardId/action saves secret directly into bot-1 vault
    const credTool = await host.invokeTool(
      'interactive-kit',
      'request_credential',
      {},
      { botId: 'bot-1', conversationId: 'conv-1' },
    );
    const credCardId = (credTool.details as { cardId?: string }).cardId!;
    const credActionRes = await app.request(
      `http://localhost:3400/api/ext/interactive-kit/cards/${credCardId}/action`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          actionId: 'secret_form',
          values: { key_name: 'OPENAI_CUSTOM_KEY', secret_value: 'sk-vault-only-456' },
        }),
      },
    );
    assert.equal(credActionRes.status, 200);
    const credActionBody = (await credActionRes.json()) as { ok: boolean; card: { status: string; resolvedText: string } };
    assert.equal(credActionBody.ok, true);
    assert.equal(credActionBody.card.status, 'resolved');
    assert.equal(credActionBody.card.resolvedText, 'Saved OPENAI_CUSTOM_KEY');
    assert.equal(resolveBotSecretsForExecution('bot-1').env.OPENAI_CUSTOM_KEY, 'sk-vault-only-456');

    // 7) Logs & reload & soft-delete DELETE
    const logsRes = await app.request('http://localhost:3400/api/extensions/interactive-kit/logs');
    assert.equal(logsRes.status, 200);

    const reloadRes = await app.request('http://localhost:3400/api/extensions/reload', { method: 'POST' });
    assert.equal(reloadRes.status, 200);

    const delRes = await app.request('http://localhost:3400/api/extensions/interactive-kit', { method: 'DELETE' });
    assert.equal(delRes.status, 200);
    const missingLogs = await app.request('http://localhost:3400/api/extensions/interactive-kit/logs');
    assert.equal(missingLogs.status, 404);
  } finally {
    await host.stop();
  }
});

test('Extension routes: multipart .zip import (wrapped & root), zip-slip rejection, .zip export, backups, and rollback', async () => {
  const { ExtensionAuthoringService } = await import('../src/runtime/extension-authoring.js');
  const { createZip, readZip } = await import('../src/util/zip.js');

  const dataDir = fs.mkdtempSync(path.join(tmpRoot, 'routes-zip-'));
  const extDir = path.join(dataDir, 'extensions');
  const dbFile = path.join(dataDir, 'extensions.db');
  const events = new EventBus();
  const host = new ExtensionHostService({
    extensionsDir: extDir,
    dbFile,
    events,
    startupTimeoutMs: 5000,
    callTimeoutMs: 5000,
  });
  const authoring = new ExtensionAuthoringService({
    host,
    extensionsDir: extDir,
    draftsDir: path.join(dataDir, 'extensions-drafts'),
    backupsDir: path.join(dataDir, 'extensions-backups'),
    trashDir: path.join(dataDir, 'trash', 'extensions'),
  });
  await host.start({
    registry: createRegistry(),
    harness: () => undefined,
    botIdOf: () => 'bot-1',
    whoIs: async () => ({ bot: { id: 'bot-1' } as never }),
  });

  const app = new Hono();
  app.use('*', writeGuard());
  registerExtensions(app, { extensionHost: host, extensionAuthoring: authoring });

  try {
    // 1) Import v1.0.0 wrapped in top-level folder (standard macOS/Windows zip layout)
    const manifestV1 = {
      id: 'zip-metrics',
      name: '压缩包指标',
      version: '1.0.0',
      description: 'v1 footer',
      runtime: 'none',
      ui: {
        messageFooter: {
          items: [{ label: '版本', template: 'v1' }],
        },
      },
    };
    const zipV1 = createZip([
      { path: 'zip-metrics/manifest.json', data: JSON.stringify(manifestV1, null, 2) },
      { path: '__MACOSX/._manifest.json', data: 'junk' },
    ]);
    const formV1 = new FormData();
    formV1.append('file', new Blob([new Uint8Array(zipV1)], { type: 'application/zip' }), 'zip-metrics.zip');
    const importV1Res = await app.request('http://localhost:3400/api/extensions/import', {
      method: 'POST',
      headers: { origin: 'http://localhost:3400', host: 'localhost:3400' },
      body: formV1,
    });
    assert.equal(importV1Res.status, 200);
    const importV1Body = (await importV1Res.json()) as { ok: boolean; id: string; extension: { version: string } };
    assert.equal(importV1Body.ok, true);
    assert.equal(importV1Body.id, 'zip-metrics');
    assert.equal(importV1Body.extension.version, '1.0.0');

    // 2) Export as .zip and verify readZip parses it cleanly (excluding node_modules)
    fs.mkdirSync(path.join(extDir, 'zip-metrics', 'node_modules', 'dummy'), { recursive: true });
    fs.writeFileSync(path.join(extDir, 'zip-metrics', 'node_modules', 'dummy', 'index.js'), 'x');
    const exportRes = await app.request('http://localhost:3400/api/extensions/zip-metrics/export');
    assert.equal(exportRes.status, 200);
    assert.match(exportRes.headers.get('content-disposition') ?? '', /zip-metrics\.zip/);
    const exportedBuf = Buffer.from(await exportRes.arrayBuffer());
    const unpacked = readZip(exportedBuf);
    assert.deepEqual(
      unpacked.map((e) => e.path),
      ['zip-metrics/manifest.json'],
    );

    // 3) Import v2.0.0 directly at zip root -> automatically backs up v1.0.0
    const manifestV2 = { ...manifestV1, version: '2.0.0', description: 'v2 footer' };
    const zipV2 = createZip([{ path: 'manifest.json', data: JSON.stringify(manifestV2, null, 2) }]);
    const formV2 = new FormData();
    formV2.append('file', new Blob([new Uint8Array(zipV2)], { type: 'application/zip' }), 'zip-metrics-v2.zip');
    const importV2Res = await app.request('http://localhost:3400/api/extensions/import', {
      method: 'POST',
      headers: { origin: 'http://localhost:3400', host: 'localhost:3400' },
      body: formV2,
    });
    assert.equal(importV2Res.status, 200);
    const importV2Body = (await importV2Res.json()) as {
      ok: boolean;
      backupId?: string;
      extension: { version: string };
    };
    assert.ok(importV2Body.backupId);
    assert.equal(importV2Body.extension.version, '2.0.0');

    // 4) List backups & rollback to v1.0.0
    const backupsRes = await app.request('http://localhost:3400/api/extensions/zip-metrics/backups');
    assert.equal(backupsRes.status, 200);
    const backupsBody = (await backupsRes.json()) as {
      extId: string;
      backups: Array<{ stamp: string; version?: string }>;
    };
    assert.equal(backupsBody.backups.length, 1);
    assert.equal(backupsBody.backups[0].version, '1.0.0');

    const rollbackRes = await app.request('http://localhost:3400/api/extensions/zip-metrics/rollback', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'http://localhost:3400',
        host: 'localhost:3400',
      },
      body: JSON.stringify({ stamp: backupsBody.backups[0].stamp }),
    });
    assert.equal(rollbackRes.status, 200);
    const rollbackBody = (await rollbackRes.json()) as {
      ok: boolean;
      restoredFrom: string;
      extension: { version: string };
    };
    assert.equal(rollbackBody.ok, true);
    assert.equal(rollbackBody.extension.version, '1.0.0');

    // 5) Reject zip-slip traversal
    const evilZip = createZip([
      { path: '../escape.txt', data: 'boom' },
      { path: 'manifest.json', data: JSON.stringify(manifestV1) },
    ]);
    const evilForm = new FormData();
    evilForm.append('file', new Blob([new Uint8Array(evilZip)], { type: 'application/zip' }), 'evil.zip');
    const evilRes = await app.request('http://localhost:3400/api/extensions/import', {
      method: 'POST',
      headers: { origin: 'http://localhost:3400', host: 'localhost:3400' },
      body: evilForm,
    });
    assert.equal(evilRes.status, 400);
    const evilBody = (await evilRes.json()) as { ok: boolean; code: string };
    assert.equal(evilBody.ok, false);
    assert.equal(evilBody.code, 'invalid_zip');

    // 6) Cross-origin multipart import rejected by writeGuard with 403
    const crossOriginForm = new FormData();
    crossOriginForm.append('file', new Blob([new Uint8Array(zipV1)], { type: 'application/zip' }), 'x.zip');
    const crossOriginRes = await app.request('http://localhost:3400/api/extensions/import', {
      method: 'POST',
      headers: { origin: 'https://evil.example', host: 'localhost:3400' },
      body: crossOriginForm,
    });
    assert.equal(crossOriginRes.status, 403);

    // 7) Streamed multipart import without Content-Length exceeding MAX_IMPORT_REQUEST_BYTES cancels early with 413
    let pulls = 0;
    let cancelled = false;
    const bigChunk = new Uint8Array(512 * 1024).fill(0x41);
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        if (pulls <= 40) controller.enqueue(bigChunk);
        else controller.close();
      },
      cancel() {
        cancelled = true;
      },
    });
    const oversizedRes = await app.request('http://localhost:3400/api/extensions/import', {
      method: 'POST',
      headers: {
        origin: 'http://localhost:3400',
        host: 'localhost:3400',
        'content-type': 'multipart/form-data; boundary=----pibotbound',
      },
      body: stream,
      duplex: 'half',
    } as RequestInit);
    assert.equal(oversizedRes.status, 413);
    const oversizedBody = (await oversizedRes.json()) as { ok: boolean; code: string };
    assert.equal(oversizedBody.ok, false);
    assert.equal(oversizedBody.code, 'file_too_large');
    assert.equal(cancelled, true);
    assert.ok(pulls < 20, `expected early abort for /api/extensions/import, got ${pulls}`);
  } finally {
    await host.stop();
  }
});

