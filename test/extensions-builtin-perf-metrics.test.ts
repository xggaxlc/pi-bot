import './helpers/hermetic-models.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Hono } from 'hono';
import { createRegistry } from '@earendil-works/pi-durable';
import type { BotConfig } from '../src/domain/types.js';
import { REPO_BUILTIN_EXTENSIONS_DIR, validateExtensionManifest } from '../src/domain/extensions-manifest.js';
import { registerExtensions } from '../src/routes/extensions.js';
import { EventBus } from '../src/runtime/events.js';
import { ExtensionAuthoringService } from '../src/runtime/extension-authoring.js';
import { ExtensionHostService } from '../src/runtime/extension-host.js';
import { readZip } from '../src/util/zip.js';
import { h, importWeb, renderUi } from './helpers/web.js';

function makeTmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('built-in perf-metrics extension: discovery, delete protection, export, inspect/clone, and full UI rendering', async (t) => {
  const tmp = makeTmpDir('pi-bot-builtin-perf-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const extensionsDir = path.join(tmp, 'extensions');
  const draftsDir = path.join(tmp, 'drafts');
  const backupsDir = path.join(tmp, 'backups');
  const trashDir = path.join(tmp, 'trash');
  const dbFile = path.join(tmp, 'extensions.db');
  const events = new EventBus();

  const host = new ExtensionHostService({
    builtinExtensionsDir: REPO_BUILTIN_EXTENSIONS_DIR,
    extensionsDir,
    dbFile,
    events,
    idleCheckIntervalMs: 60_000,
  });
  const authoring = new ExtensionAuthoringService({
    host,
    extensionsDir,
    draftsDir,
    backupsDir,
    trashDir,
  });

  const registry = createRegistry();
  await host.start({
    registry,
    harness: () => undefined,
    botIdOf: () => 'bot-a',
    whoIs: async () => ({ bot: { id: 'bot-a', name: 'Bot A' } as BotConfig }),
  });
  t.after(async () => {
    await host.stop();
  });

  const app = new Hono();
  registerExtensions(app, { extensionHost: host, extensionAuthoring: authoring });

  // 1. Built-in perf-metrics auto-discovered with builtin: true & enabled globally
  const listRes = await app.request('/api/extensions');
  assert.equal(listRes.status, 200);
  const listBody = (await listRes.json()) as { extensions: Array<Record<string, unknown>> };
  const perf = listBody.extensions.find((e) => e.id === 'perf-metrics');
  assert.ok(perf, 'built-in perf-metrics should be discovered automatically');
  assert.equal(perf.builtin, true);
  assert.equal(perf.enabled, true);
  assert.equal(perf.runtime, 'none');

  // 2. Built-in extension CANNOT be deleted via API or ext_manage, and repo file remains intact
  const delRes = await app.request('/api/extensions/perf-metrics', { method: 'DELETE' });
  assert.equal(delRes.status, 400);
  const delBody = (await delRes.json()) as { code?: string };
  assert.equal(delBody.code, 'builtin_extension');
  assert.ok(fs.existsSync(path.join(REPO_BUILTIN_EXTENSIONS_DIR, 'perf-metrics', 'manifest.json')));

  const manageDel = await authoring.manage({ id: 'perf-metrics', uninstall: true });
  assert.equal(manageDel.ok, false);
  assert.match(manageDel.error ?? '', /内置扩展/);

  // 3. Built-in extension CAN be exported as .zip, inspected, and cloned into a draft
  const expRes = await app.request('/api/extensions/perf-metrics/export');
  assert.equal(expRes.status, 200);
  const zipEntries = readZip(Buffer.from(await expRes.arrayBuffer()));
  assert.ok(zipEntries.some((e) => e.path === 'perf-metrics/manifest.json'));

  const inspected = await authoring.inspect({ id: 'perf-metrics' });
  assert.equal(inspected.kind, 'detail');
  assert.ok(inspected.liveFiles.includes('manifest.json'));

  const cloned = await authoring.saveDraft({
    id: 'my-perf-fork',
    cloneFrom: 'perf-metrics',
    files: {
      'manifest.json': JSON.stringify({
        ...JSON.parse(fs.readFileSync(path.join(REPO_BUILTIN_EXTENSIONS_DIR, 'perf-metrics', 'manifest.json'), 'utf8')),
        id: 'my-perf-fork',
        name: '自定义性能指标',
      }),
    },
  });
  assert.equal(cloned.ok, true, cloned.errors.join('; '));

  // 4. Render REAL RuntimeSection, MessageFooterSlot & ExtensionsTabView with loaded built-in perf-metrics
  // Filter to perf-metrics for UI assertions so adding future built-in extensions stays isolated.
  const perfOnlyExtensions = () => host.listExtensions().filter((e) => e.id === 'perf-metrics');
  const { RuntimeSection } = await importWeb('features/inspector/RuntimeSection.tsx');
  const { MessageFooterSlot } = await importWeb('features/extensions/MessageFooterSlot.tsx');
  const { ExtensionsTabView } = await importWeb('features/settings/ExtensionsTab.tsx');

  const liveState = {
    conversationId: 'conv-1',
    running: false,
    partial: '',
    tools: [],
    turns: 3,
    maxTurns: 200,
    contextTokens: 40_000,
    contextWindow: 200_000,
    cacheReadTokens: 32_960,
    cacheHitRatio: 0.824,
    ttftMs: 1420,
    tokensPerSecond: 45.6,
  };

  // 4a. Default enabled: renders all 3 metric cards + collapsed summary
  const htmlEnabled = await renderUi(
    h(RuntimeSection, {
      liveState,
      extensions: perfOnlyExtensions(),
      botId: 'bot-a',
      developerMode: false,
    }),
  );
  assert.ok(htmlEnabled.includes('runtime-metrics-container'));
  assert.ok(htmlEnabled.includes('runtime-metrics-grid'));
  assert.ok(htmlEnabled.includes('data-ui="runtime-cache-hit"'));
  assert.ok(htmlEnabled.includes('82.4%'));
  assert.ok(htmlEnabled.includes('33.0k'));
  assert.ok(htmlEnabled.includes('缓存'));
  assert.ok(htmlEnabled.includes('data-ui="runtime-ttft"'));
  assert.ok(htmlEnabled.includes('1.4s'));
  assert.ok(htmlEnabled.includes('首字'));
  assert.ok(htmlEnabled.includes('data-ui="runtime-tps"'));
  assert.ok(htmlEnabled.includes('data-span-full="true"'));
  assert.ok(htmlEnabled.includes('45.6'));
  assert.ok(htmlEnabled.includes('tok/s'));
  assert.ok(htmlEnabled.includes('速度'));

  // 4b. Empty liveState renders em-dash cleanly without NaN/undefined
  const htmlEmpty = await renderUi(
    h(RuntimeSection, {
      liveState: { conversationId: 'conv-1', running: false, partial: '', tools: [], turns: 0, maxTurns: 200 },
      extensions: perfOnlyExtensions(),
      botId: 'bot-a',
    }),
  );
  assert.ok(htmlEmpty.includes('—'));
  assert.equal(htmlEmpty.includes('NaN'), false);
  assert.equal(htmlEmpty.includes('undefined'), false);

  // 4c. Message footer default OFF -> empty; enable showMessageFooter + showToolCalls -> badges render
  const telemetry = {
    cacheReadTokens: 32_960,
    cacheHitRatio: 0.824,
    ttftMs: 1420,
    tokensPerSecond: 45.6,
    toolCallCount: 3,
  };
  assert.equal(
    await renderUi(h(MessageFooterSlot, { extensions: perfOnlyExtensions(), botId: 'bot-a', telemetry })),
    '',
  );

  const cfgRes = await app.request('/api/extensions/perf-metrics/state', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      config: { showCacheHit: false, showMessageFooter: true, showToolCalls: true },
      scope: { scope: 'selected', bots: ['bot-a'] },
    }),
  });
  assert.equal(cfgRes.status, 200);

  const htmlConfigured = await renderUi(
    h(RuntimeSection, {
      liveState,
      extensions: perfOnlyExtensions(),
      botId: 'bot-a',
    }),
  );
  assert.equal(htmlConfigured.includes('data-ui="runtime-cache-hit"'), false, 'showCacheHit=false should hide cache card');
  assert.ok(htmlConfigured.includes('data-ui="runtime-ttft"'));
  assert.ok(htmlConfigured.includes('data-ui="runtime-tps"'));

  const htmlFooter = await renderUi(
    h(MessageFooterSlot, { extensions: perfOnlyExtensions(), botId: 'bot-a', telemetry }),
  );
  assert.equal(htmlFooter.includes('缓存'), false, 'showCacheHit=false also applies to messageFooter');
  assert.ok(htmlFooter.includes('首字'));
  assert.ok(htmlFooter.includes('1.4s'));
  assert.ok(htmlFooter.includes('45.6 tok/s'));
  assert.ok(htmlFooter.includes('3 次'));

  // 4d. Bot outside selected scope sees zero runtime metric cards
  const htmlOtherBot = await renderUi(
    h(RuntimeSection, {
      liveState,
      extensions: perfOnlyExtensions(),
      botId: 'bot-b',
    }),
  );
  assert.equal(htmlOtherBot.includes('runtime-metrics-grid'), false);

  // 4e. Disabling extension completely hides runtime metrics bar
  const disableRes = await app.request('/api/extensions/perf-metrics/state', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ enabled: false }),
  });
  assert.equal(disableRes.status, 200);
  const htmlDisabled = await renderUi(
    h(RuntimeSection, {
      liveState,
      extensions: perfOnlyExtensions(),
      botId: 'bot-a',
    }),
  );
  assert.equal(htmlDisabled.includes('runtime-metrics-grid'), false);

  // 4f. ExtensionsTabView renders built-in badge, runtimeMetrics chip, and hides remove button
  const noop = () => {};
  const tabHtml = await renderUi(
    h(ExtensionsTabView, {
      extensions: host.listExtensions(),
      bots: [{ id: 'bot-a', name: 'Bot A' }],
      safeMode: false,
      loading: false,
      reloading: false,
      importing: false,
      busyExtId: null,
      error: null,
      notice: null,
      expandedIds: { 'perf-metrics': true },
      logsByExtId: {},
      logsLoadingId: null,
      backupsByExtId: {},
      backupsLoadingId: null,
      confirmDeleteId: null,
      onReload: noop,
      onTriggerImport: noop,
      onToggleExpand: noop,
      onToggleEnabled: noop,
      onSaveScope: noop,
      onSaveConfig: noop,
      onLoadLogs: noop,
      onLoadBackups: noop,
      onRollback: noop,
      onRequestDelete: noop,
      onConfirmDelete: noop,
    }),
  );
  assert.ok(tabHtml.includes('内置'));
  assert.ok(tabHtml.includes('运行指标卡'));
  assert.ok(tabHtml.includes('内置扩展（可停用或配置，不可移除）'));
  assert.equal(tabHtml.includes('>移除<'), false);
});

test('ui.runtimeMetrics is completely general: any extension can declare custom metric cards & manifest validator enforces syntax', async () => {
  // 1. Manifest validator rejects invalid expressions & duplicate metric ids
  const invalid = validateExtensionManifest({
    id: 'bad-metrics',
    name: 'Bad',
    version: '1.0.0',
    description: 'invalid runtimeMetrics',
    runtime: 'none',
    ui: {
      runtimeMetrics: {
        items: [
          { id: 'dup-id', label: 'A', shortLabel: '太长了超过二十个字符的缩写标签会直接被拒绝掉', valueTemplate: '{{ live.turns }}', toneExpr: 'evil()' },
          { id: 'dup-id', label: 'B', valueTemplate: '{{ live.turns }}' },
        ],
      },
    },
  });
  assert.equal(invalid.ok, false);
  assert.ok(invalid.errors.some((e) => e.includes('toneExpr')));
  assert.ok(invalid.errors.some((e) => e.includes('shortLabel')));
  assert.ok(invalid.errors.some((e) => e.includes('duplicate runtime metric id')));

  // 2. Arbitrary custom extension renders custom metric card cleanly in RuntimeSection
  const valid = validateExtensionManifest({
    id: 'custom-runtime-meter',
    name: 'Custom Meter',
    version: '1.0.0',
    description: 'custom metric extension',
    runtime: 'none',
    ui: {
      runtimeMetrics: {
        items: [
          {
            id: 'turn-ratio',
            icon: 'zap',
            label: '轮次占比',
            metaTemplate: 'CUSTOM',
            valueTemplate: '{{ live.maxTurns > 0 ? pct(live.turns / live.maxTurns, 0) : "" }}',
            toneExpr: "live.turns >= 10 ? 'warning' : 'info'",
            spanFullOnTwoCol: true,
          },
        ],
      },
    },
  });
  assert.equal(valid.ok, true);

  const { RuntimeSection } = await importWeb('features/inspector/RuntimeSection.tsx');
  const html = await renderUi(
    h(RuntimeSection, {
      liveState: { conversationId: 'conv-1', running: true, partial: '', tools: [], turns: 20, maxTurns: 100 },
      botId: 'bot-a',
      extensions: [
        {
          id: valid.manifest.id,
          name: valid.manifest.name,
          version: valid.manifest.version,
          description: valid.manifest.description,
          runtime: 'none',
          enabled: true,
          scope: { scope: 'global' },
          config: {},
          status: 'idle',
          tools: [],
          ui: valid.manifest.ui,
          installedAt: 1,
          updatedAt: 1,
        },
      ],
    }),
  );
  assert.ok(html.includes('data-ui="turn-ratio"'));
  assert.ok(html.includes('data-ext-id="custom-runtime-meter"'));
  assert.ok(html.includes('data-span-full="true"'));
  assert.ok(html.includes('轮次占比'));
  assert.ok(html.includes('20%'));
  assert.ok(html.includes('text-amber-600'));
});
