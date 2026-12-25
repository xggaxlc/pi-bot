import './helpers/hermetic-models.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Hono } from 'hono';
import { createRegistry } from '@earendil-works/pi-durable';
import type { BotConfig } from '../src/domain/types.js';
import { validateExtensionManifest } from '../src/domain/extensions-manifest.js';
import { registerExtensions } from '../src/routes/extensions.js';
import { EventBus } from '../src/runtime/events.js';
import { ExtensionAuthoringService } from '../src/runtime/extension-authoring.js';
import { ExtensionHostService } from '../src/runtime/extension-host.js';
import { readZip } from '../src/util/zip.js';
import { h, importWeb, renderUi } from './helpers/web.js';

const i18n = await importWeb<{ setLocalePreference: (pref: string) => void }>('lib/i18n');

const V1_PERF_METRICS_MANIFEST = {
  id: 'perf-metrics',
  name: '运行性能指标',
  version: '1.0.0',
  description: '在工作台运行状态中展示缓存命中率、首字耗时 (TTFT) 与输出速度 (TPS) 指标卡，并可选在助手回复底栏展示单条性能标签。',
  runtime: 'none',
  ui: {
    runtimeMetrics: {
      when: 'coalesce(config.showRuntimeCards, true)',
      items: [
        {
          id: 'runtime-cache-hit',
          icon: 'cache',
          label: '缓存命中率',
          shortLabel: '缓存',
          when: 'coalesce(config.showCacheHit, true)',
          metaTemplate: "{{ live.cacheReadTokens > 0 ? tok(live.cacheReadTokens) : '' }}",
          valueTemplate: "{{ live.cacheHitRatio != null ? pct(live.cacheHitRatio, 1) : '' }}",
          toneExpr: "live.cacheHitRatio >= 0.5 ? 'success' : live.cacheHitRatio > 0 ? 'info' : 'neutral'",
          summaryTemplate: "{{ live.cacheHitRatio != null ? '缓存 ' + pct(live.cacheHitRatio, 1) : '' }}",
        },
        {
          id: 'runtime-ttft',
          icon: 'timer',
          label: '首字耗时',
          shortLabel: '首字',
          when: 'coalesce(config.showTtft, true)',
          metaTemplate: 'TTFT',
          valueTemplate: "{{ live.ttftMs > 0 ? ms(live.ttftMs, 1) : '' }}",
          summaryTemplate: "{{ live.ttftMs > 0 ? '首字 ' + ms(live.ttftMs, 1) : '' }}",
        },
        {
          id: 'runtime-tps',
          icon: 'flame',
          label: '输出速度',
          shortLabel: '速度',
          when: 'coalesce(config.showTps, true)',
          metaTemplate: 'TPS',
          valueTemplate: "{{ live.tokensPerSecond > 0 ? fixed(live.tokensPerSecond, 1) : '' }}",
          unit: 'tok/s',
          spanFullOnTwoCol: true,
          summaryTemplate: "{{ live.tokensPerSecond > 0 ? fixed(live.tokensPerSecond, 1) + ' tok/s' : '' }}",
        },
      ],
    },
    messageFooter: {
      when: 'coalesce(config.showMessageFooter, false)',
      items: [
        {
          label: '缓存',
          when: 'coalesce(config.showCacheHit, true) && telemetry.cacheHitRatio > 0',
          template: '{{ pct(telemetry.cacheHitRatio, 1) }}',
          tooltip: '缓存读取 {{ tok(telemetry.cacheReadTokens) }} tokens',
          tone: 'success',
        },
        {
          label: '首字',
          when: 'coalesce(config.showTtft, true) && telemetry.ttftMs > 0',
          template: '{{ ms(telemetry.ttftMs, 1) }}',
          tooltip: '首字耗时（TTFT）',
          tone: 'info',
        },
        {
          label: '速度',
          when: 'coalesce(config.showTps, true) && telemetry.tokensPerSecond > 0',
          template: '{{ fixed(telemetry.tokensPerSecond, 1) }} tok/s',
          tooltip: '生成速度（TPS）',
          tone: 'neutral',
        },
        {
          label: '工具',
          when: 'coalesce(config.showToolCalls, false) && telemetry.toolCallCount > 0',
          template: '{{ telemetry.toolCallCount }} 次',
          tooltip: '本轮工具调用次数',
          tone: 'neutral',
        },
      ],
    },
  },
  configSchema: [
    {
      key: 'showRuntimeCards',
      label: '工作台运行指标卡',
      type: 'boolean',
      default: true,
      description: '在右侧工作台「运行状态」中显示缓存命中率、首字耗时与输出速度指标卡',
    },
    { key: 'showCacheHit', label: '显示缓存命中率', type: 'boolean', default: true },
    { key: 'showTtft', label: '显示首字耗时 (TTFT)', type: 'boolean', default: true },
    { key: 'showTps', label: '显示输出速度 (TPS)', type: 'boolean', default: true },
    {
      key: 'showMessageFooter',
      label: '消息底栏性能标签',
      type: 'boolean',
      default: false,
      description: '在每条助手回复下方展示本轮缓存、首字与输出速度标签',
    },
    { key: 'showToolCalls', label: '消息底栏显示工具调用次数', type: 'boolean', default: false },
  ],
};

function makeTmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('built-in perf-metrics extension: discovery, delete protection, export, inspect/clone, and full UI rendering', async (t) => {
  const tmp = makeTmpDir('pi-bot-builtin-perf-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  i18n.setLocalePreference('zh-Hans');
  t.after(() => i18n.setLocalePreference('zh-Hans'));

  const builtinExtensionsDir = path.join(tmp, 'builtin-extensions');
  fs.mkdirSync(path.join(builtinExtensionsDir, 'perf-metrics'), { recursive: true });
  fs.writeFileSync(
    path.join(builtinExtensionsDir, 'perf-metrics', 'manifest.json'),
    JSON.stringify(V1_PERF_METRICS_MANIFEST, null, 2),
  );
  const extensionsDir = path.join(tmp, 'extensions');
  const draftsDir = path.join(tmp, 'drafts');
  const backupsDir = path.join(tmp, 'backups');
  const trashDir = path.join(tmp, 'trash');
  const dbFile = path.join(tmp, 'extensions.db');
  const events = new EventBus();

  const host = new ExtensionHostService({
    builtinExtensionsDir,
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
  assert.ok(fs.existsSync(path.join(builtinExtensionsDir, 'perf-metrics', 'manifest.json')));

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
        ...JSON.parse(fs.readFileSync(path.join(builtinExtensionsDir, 'perf-metrics', 'manifest.json'), 'utf8')),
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
  const { evaluateRuntimeMetricCards } = await importWeb<{
    evaluateRuntimeMetricCards: (
      extensions: unknown[],
      botId: string,
      liveState: unknown,
      locale?: string,
    ) => { summaryParts: string[] };
  }>('lib/extExpr');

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

  // 4a-en. Switching the UI language localizes only the built-in perf-metrics strings.
  i18n.setLocalePreference('en');
  const htmlEnabledEn = await renderUi(
    h(RuntimeSection, {
      liveState,
      extensions: perfOnlyExtensions(),
      botId: 'bot-a',
      developerMode: false,
    }),
  );
  assert.ok(htmlEnabledEn.includes('Cache hit rate'));
  assert.ok(htmlEnabledEn.includes('Time to first token'));
  assert.ok(htmlEnabledEn.includes('Output speed'));
  const summaryEn = evaluateRuntimeMetricCards(perfOnlyExtensions(), 'bot-a', liveState, 'en').summaryParts;
  assert.ok(summaryEn.includes('Cache 82.4%'), 'collapsed summary prefix should be English');
  assert.ok(summaryEn.includes('TTFT 1.4s'), 'TTFT summary prefix should be English');
  const summaryZh = evaluateRuntimeMetricCards(perfOnlyExtensions(), 'bot-a', liveState, 'zh-Hans').summaryParts;
  assert.ok(summaryZh.includes('缓存 82.4%'));
  assert.ok(summaryZh.includes('首字 1.4s'));
  assert.equal(htmlEnabledEn.includes('缓存'), false);
  assert.equal(htmlEnabledEn.includes('首字'), false);
  assert.equal(htmlEnabledEn.includes('速度'), false);
  i18n.setLocalePreference('zh-Hans');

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

  // 4c-en. Footer labels, tooltips and the tool-count unit follow English; units stay as-is.
  const cfgEnRes = await app.request('/api/extensions/perf-metrics/state', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      config: { showCacheHit: true, showMessageFooter: true, showToolCalls: true },
      scope: { scope: 'selected', bots: ['bot-a'] },
    }),
  });
  assert.equal(cfgEnRes.status, 200);
  i18n.setLocalePreference('en');
  const htmlFooterEn = await renderUi(
    h(MessageFooterSlot, { extensions: perfOnlyExtensions(), botId: 'bot-a', telemetry }),
  );
  assert.ok(htmlFooterEn.includes('Cache read 33.0k tokens'), 'cache tooltip prefix should be English');
  assert.ok(htmlFooterEn.includes('Time to first token (TTFT)'));
  assert.ok(htmlFooterEn.includes('Generation speed (TPS)'));
  assert.ok(htmlFooterEn.includes('Tool calls this turn'));
  assert.ok(htmlFooterEn.includes('45.6 tok/s'), 'units stay untranslated');
  assert.ok(htmlFooterEn.includes('3 calls'));
  assert.equal(htmlFooterEn.includes('缓存'), false);
  assert.equal(htmlFooterEn.includes('首字'), false);
  assert.equal(htmlFooterEn.includes('次'), false);
  i18n.setLocalePreference('zh-Hans');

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
  i18n.setLocalePreference('en');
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
  assert.ok(html.includes('轮次占比'), '第三方扩展的 label 不走内置翻译，英语界面仍显示作者原文');
  assert.ok(html.includes('20%'));
  assert.ok(html.includes('text-amber-600'));
  i18n.setLocalePreference('zh-Hans');
});
