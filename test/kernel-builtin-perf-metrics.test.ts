import './helpers/hermetic-models.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Hono } from 'hono';
import {
  KernelClientBundler,
  KernelPluginCreatorService,
  PluginKernel,
  builtinKernelPluginsDir,
} from '../src/kernel/index.js';
import { REPO_BUILTIN_KERNEL_PLUGINS_DIR } from '../src/kernel/manifest.js';
import { registerKernelPlugins } from '../src/routes/kernel-plugins.js';
import { h, importWeb, renderUi } from './helpers/web.js';

const i18n = await importWeb<{ setLocalePreference: (pref: string) => void }>('lib/i18n');
const { slotRegistry } = await importWeb<any>('plugins/slotRegistry');
const { KernelClientPluginLoader } = await importWeb<any>('plugins/clientLoader');
const { installPlatformModules } = await importWeb<any>('plugins/platformModules');
const { RuntimeSection } = await importWeb<any>('features/inspector/RuntimeSection.tsx');
const { MessageBubbleRow, hasVisibleAssistantFooter } = await importWeb<any>('features/chat/entry/MessageBubbleRow.tsx');
const { KernelPluginsSection } = await importWeb<any>('features/settings/extensions/KernelPluginsSection.tsx');

function makeTmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function importBundledClientModule(code: string, tmpDir: string, tag: string): Promise<any> {
  const file = path.join(tmpDir, `${tag}.mjs`);
  fs.writeFileSync(file, code, 'utf8');
  return await import(`file://${file}?t=${Date.now()}_${Math.random()}`);
}

test('built-in kernel perf-metrics: discovery, protection, clone, client bundle, slots, SSR i18n, scope, and config re-apply', async (t) => {
  const tmp = makeTmpDir('pi-bot-kernel-perf-');
  const prevEnv = process.env.PI_BOT_BUILTIN_KERNEL_PLUGINS_DIR;
  delete process.env.PI_BOT_BUILTIN_KERNEL_PLUGINS_DIR;
  i18n.setLocalePreference('zh-Hans');
  slotRegistry.clear();

  const pluginsDir = path.join(tmp, 'kernel-plugins');
  const draftsDir = path.join(tmp, 'kernel-plugin-drafts');
  const backupsDir = path.join(tmp, 'kernel-plugin-backups');
  const trashDir = path.join(tmp, 'trash', 'kernel-plugins');
  const dbFile = path.join(tmp, 'kernel-plugins.db');
  const dataRoot = path.join(tmp, 'plugin-data');
  fs.mkdirSync(pluginsDir, { recursive: true });

  const kernel = new PluginKernel({
    builtinPluginsDir: builtinKernelPluginsDir(),
    pluginsDir,
    dbFile,
    dataRoot,
    safeMode: false,
  });
  const creator = new KernelPluginCreatorService({
    kernel,
    pluginsDir,
    draftsDir,
    backupsDir,
    trashDir,
  });
  await kernel.start();

  const app = new Hono();
  registerKernelPlugins(app, { kernel, kernelCreator: creator });

  t.after(async () => {
    slotRegistry.clear();
    await kernel.stop();
    if (prevEnv === undefined) delete process.env.PI_BOT_BUILTIN_KERNEL_PLUGINS_DIR;
    else process.env.PI_BOT_BUILTIN_KERNEL_PLUGINS_DIR = prevEnv;
    i18n.setLocalePreference('zh-Hans');
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // 1. Auto-discovered built-in perf-metrics with legacy v1 file removed
  assert.equal(
    fs.existsSync(path.resolve(import.meta.dirname, '..', 'extensions', 'perf-metrics', 'manifest.json')),
    false,
    'legacy extensions/perf-metrics/manifest.json must be removed after migration',
  );
  const listRes = await app.request('/api/kernel-plugins');
  assert.equal(listRes.status, 200);
  const listBody = (await listRes.json()) as { plugins: Array<Record<string, unknown>> };
  const perf = listBody.plugins.find((p) => p.id === 'perf-metrics');
  assert.ok(perf, 'built-in kernel perf-metrics should be auto-discovered');
  assert.equal(perf.builtin, true);
  assert.equal(perf.enabled, true);
  assert.equal(perf.status, 'active');
  assert.equal(perf.clientEntry, 'client.tsx');

  // 2. Built-in protection: delete, overwrite, and rollback refused; inspect & clone succeed
  const delRes = await app.request('/api/kernel-plugins/perf-metrics', { method: 'DELETE' });
  assert.equal(delRes.status, 400);
  assert.ok(fs.existsSync(path.join(REPO_BUILTIN_KERNEL_PLUGINS_DIR, 'perf-metrics', 'plugin.json')));

  await assert.rejects(
    () => creator.manage({ id: 'perf-metrics', uninstall: true }),
    /built-in/i,
  );
  await assert.rejects(() => creator.saveDraft({ id: 'perf-metrics', files: { 'index.ts': 'export function apply(){}' } }));
  await assert.rejects(() => creator.rollback('perf-metrics'));

  const inspected = await creator.inspect({ id: 'perf-metrics' });
  assert.equal(inspected.kind, 'detail');
  if (inspected.kind === 'detail') {
    assert.equal(inspected.builtin, true);
    assert.ok(inspected.liveFiles.includes('client.tsx'));
  }
  const cloned = await creator.saveDraft({
    id: 'my-perf-fork',
    cloneFrom: 'perf-metrics',
    files: {
      'plugin.json': JSON.stringify({
        ...JSON.parse(fs.readFileSync(path.join(REPO_BUILTIN_KERNEL_PLUGINS_DIR, 'perf-metrics', 'plugin.json'), 'utf8')),
        id: 'my-perf-fork',
        name: '自定义性能指标',
      }),
    },
  });
  assert.equal(cloned.ok, true, cloned.errors.join('; '));

  // 3. Compile real client.tsx via KernelClientBundler and mount through KernelClientPluginLoader
  const bundler = new KernelClientBundler();
  const compiled = await bundler.bundle(
    'perf-metrics',
    path.join(REPO_BUILTIN_KERNEL_PLUGINS_DIR, 'perf-metrics'),
    'client.tsx',
  );
  assert.ok(compiled.code.length > 0 && compiled.code.includes('globalThis.__PI_BOT_MODULES__'));
  assert.match(compiled.hash, /^[0-9a-f]{12}$/);

  installPlatformModules();
  const loader = new KernelClientPluginLoader({
    registry: slotRegistry,
    installModules: () => installPlatformModules(),
    fetcher: async () => {
      const resp = await app.request('/api/kernel-plugins/clients');
      return (await resp.json()) as any;
    },
    importer: async () => importBundledClientModule(compiled.code, tmp, 'perf-client'),
  });
  await loader.sync();
  assert.deepEqual(loader.getActiveIds(), ['perf-metrics']);
  assert.equal(slotRegistry.getList('runtime.metrics').length, 1);
  assert.equal(slotRegistry.getList('message.footer').length, 1);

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
  const telemetry = {
    cacheReadTokens: 32_960,
    cacheHitRatio: 0.824,
    ttftMs: 1420,
    tokensPerSecond: 45.6,
    toolCallCount: 3,
  };
  const botA = { id: 'bot-a', name: 'Bot A' };
  const botB = { id: 'bot-b', name: 'Bot B' };
  const assistantEntry = {
    id: 'e-1',
    conversationId: 'conv-1',
    role: 'assistant',
    text: '你好，测试回复。',
    ts: Date.now(),
    telemetry,
  };
  const metadataOnlyEntry = {
    id: 'e-meta',
    conversationId: 'conv-1',
    role: 'assistant',
    text: '',
    ts: Date.now(),
    telemetry,
  };

  // 4a. Default enabled runtime cards + collapsed summary (zh-Hans, zh-Hant, en)
  const htmlZh = await renderUi(
    h(RuntimeSection, { liveState, botId: 'bot-a', extensions: [], developerMode: false }),
  );
  assert.ok(htmlZh.includes('runtime-metrics-container'));
  assert.ok(htmlZh.includes('runtime-metrics-grid'));
  assert.ok(htmlZh.includes('data-ui="runtime-cache-hit"'));
  assert.ok(htmlZh.includes('82.4%'));
  assert.ok(htmlZh.includes('33.0k'));
  assert.ok(htmlZh.includes('缓存命中率'));
  assert.ok(htmlZh.includes('data-ui="runtime-ttft"'));
  assert.ok(htmlZh.includes('1.4s'));
  assert.ok(htmlZh.includes('data-ui="runtime-tps"'));
  assert.ok(htmlZh.includes('data-span-full="true"'));
  assert.ok(htmlZh.includes('45.6'));
  assert.ok(htmlZh.includes('tok/s'));
  const runtimeMeta = slotRegistry.getList('runtime.metrics')[0]?.meta;
  assert.deepEqual(runtimeMeta?.summarize?.(liveState, 'zh-Hans'), ['缓存 82.4%', '首字 1.4s', '45.6 tok/s']);

  i18n.setLocalePreference('zh-Hant');
  const htmlZhHant = await renderUi(
    h(RuntimeSection, { liveState, botId: 'bot-a', extensions: [] }),
  );
  assert.ok(htmlZhHant.includes('快取命中率'));
  assert.deepEqual(runtimeMeta?.summarize?.(liveState, 'zh-Hant'), ['快取 82.4%', '首字 1.4s', '45.6 tok/s']);

  i18n.setLocalePreference('en');
  const htmlEn = await renderUi(
    h(RuntimeSection, { liveState, botId: 'bot-a', extensions: [] }),
  );
  assert.ok(htmlEn.includes('Cache hit rate'));
  assert.ok(htmlEn.includes('Time to first token'));
  assert.ok(htmlEn.includes('Output speed'));
  assert.deepEqual(runtimeMeta?.summarize?.(liveState, 'en'), ['Cache 82.4%', 'TTFT 1.4s', '45.6 tok/s']);
  i18n.setLocalePreference('zh-Hans');

  // 4b. Empty liveState renders em-dash cleanly without NaN/undefined
  const htmlEmpty = await renderUi(
    h(RuntimeSection, {
      liveState: { conversationId: 'conv-1', running: false, partial: '', tools: [], turns: 0, maxTurns: 200 },
      botId: 'bot-a',
      extensions: [],
    }),
  );
  assert.ok(htmlEmpty.includes('—'));
  assert.equal(htmlEmpty.includes('NaN'), false);
  assert.equal(htmlEmpty.includes('undefined'), false);

  // 4c. Message footer default OFF -> no data-ext-footer-badge, actions float
  const defaultBubble = await renderUi(
    h(MessageBubbleRow, {
      entry: assistantEntry,
      displayTs: assistantEntry.ts,
      activeBot: botA,
      allBots: [botA, botB],
      extensions: [],
      showThinking: false,
      onSelectBot: () => {},
      onReply: () => {},
    }),
  );
  assert.equal(defaultBubble.includes('data-ext-footer-badge="perf-metrics"'), false);
  assert.ok(defaultBubble.includes('msg-actions-float-bot'));
  assert.equal(hasVisibleAssistantFooter(metadataOnlyEntry, [], 'bot-a'), false);
  assert.equal(
    await renderUi(
      h(MessageBubbleRow, {
        entry: metadataOnlyEntry,
        displayTs: metadataOnlyEntry.ts,
        activeBot: botA,
        allBots: [botA, botB],
        extensions: [],
        showThinking: false,
        onSelectBot: () => {},
      }),
    ),
    '',
  );

  // 4d. Update config + scope -> loader re-applies cleanly via stateKey
  const cfgRes = await app.request('/api/kernel-plugins/perf-metrics/state', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      config: { showCacheHit: false, showMessageFooter: true, showToolCalls: true },
      scope: { scope: 'selected', bots: ['bot-a'] },
    }),
  });
  assert.equal(cfgRes.status, 200);
  await loader.sync();

  const htmlConfigured = await renderUi(
    h(RuntimeSection, { liveState, botId: 'bot-a', extensions: [] }),
  );
  assert.equal(htmlConfigured.includes('data-ui="runtime-cache-hit"'), false);
  assert.ok(htmlConfigured.includes('data-ui="runtime-ttft"'));
  assert.ok(htmlConfigured.includes('data-ui="runtime-tps"'));

  const bubbleConfigured = await renderUi(
    h(MessageBubbleRow, {
      entry: assistantEntry,
      displayTs: assistantEntry.ts,
      activeBot: botA,
      allBots: [botA, botB],
      extensions: [],
      showThinking: false,
      onSelectBot: () => {},
      onReply: () => {},
    }),
  );
  assert.equal(bubbleConfigured.includes('缓存'), false);
  assert.ok(bubbleConfigured.includes('首字'));
  assert.ok(bubbleConfigured.includes('1.4s'));
  assert.ok(bubbleConfigured.includes('45.6 tok/s'));
  assert.ok(bubbleConfigured.includes('3 次'));
  assert.ok(bubbleConfigured.includes('msg-actions-reveal'));
  assert.equal(bubbleConfigured.includes('msg-actions-float-bot'), false, 'actions should sit inline with footer badges');

  assert.equal(hasVisibleAssistantFooter(metadataOnlyEntry, [], 'bot-a'), true);
  assert.equal(hasVisibleAssistantFooter(metadataOnlyEntry, [], 'bot-b'), false);
  const metaBubble = await renderUi(
    h(MessageBubbleRow, {
      entry: metadataOnlyEntry,
      displayTs: metadataOnlyEntry.ts,
      activeBot: botA,
      allBots: [botA, botB],
      extensions: [],
      showThinking: false,
      onSelectBot: () => {},
    }),
  );
  assert.ok(metaBubble.includes('data-telemetry-only="true"'));
  assert.ok(metaBubble.includes('data-ext-footer-badge="perf-metrics"'));

  // 4e. English footer localization
  i18n.setLocalePreference('en');
  const bubbleEn = await renderUi(
    h(MessageBubbleRow, {
      entry: assistantEntry,
      displayTs: assistantEntry.ts,
      activeBot: botA,
      allBots: [botA, botB],
      extensions: [],
      showThinking: false,
      onSelectBot: () => {},
    }),
  );
  assert.ok(bubbleEn.includes('Time to first token (TTFT)'));
  assert.ok(bubbleEn.includes('Generation speed (TPS)'));
  assert.ok(bubbleEn.includes('Tool calls this turn'));
  assert.ok(bubbleEn.includes('3 calls'));
  i18n.setLocalePreference('zh-Hans');

  // 4f. Scope excludes bot-b
  const htmlOtherBot = await renderUi(
    h(RuntimeSection, { liveState, botId: 'bot-b', extensions: [] }),
  );
  assert.equal(htmlOtherBot.includes('runtime-metrics-grid'), false);
  const bubbleOtherBot = await renderUi(
    h(MessageBubbleRow, {
      entry: assistantEntry,
      displayTs: assistantEntry.ts,
      activeBot: botB,
      allBots: [botA, botB],
      extensions: [],
      showThinking: false,
      onSelectBot: () => {},
    }),
  );
  assert.equal(bubbleOtherBot.includes('data-ext-footer-badge="perf-metrics"'), false);

  // 4g. Disabling plugin unmounts slots completely
  const disableRes = await app.request('/api/kernel-plugins/perf-metrics/state', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ enabled: false }),
  });
  assert.equal(disableRes.status, 200);
  await loader.sync();
  assert.equal(slotRegistry.getList('runtime.metrics').length, 0);
  assert.equal(slotRegistry.getList('message.footer').length, 0);
  const htmlDisabled = await renderUi(
    h(RuntimeSection, { liveState, botId: 'bot-a', extensions: [] }),
  );
  assert.equal(htmlDisabled.includes('runtime-metrics-grid'), false);

  // 5. KernelPluginsSection renders built-in badge cleanly (basic SSR smoke check)
  const sectionHtml = await renderUi(h(KernelPluginsSection, { bots: [botA] }));
  assert.ok(sectionHtml.includes('data-kernel-plugins-section'));
});
