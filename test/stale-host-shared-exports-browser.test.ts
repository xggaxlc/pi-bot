/**
 * Real Chrome cross-version regression test for #1261:
 * - Simulates an already-open older host page (v0.57.2-style `globalThis.__PI_BOT_MODULES__`
 *   missing `pi-bot/client`'s `Select` export) syncing a newly bundled `external-mcp-tools`
 *   plugin (which imports `Select`).
 *   A `minimal-control` plugin (does not use `Select`, bundled from a temp fixture) is loaded alongside it.
 * - Verifies:
 *   1. `minimal-control` mounts and renders on the stale host while only `external-mcp-tools` fails;
 *      no `Element type is invalid` React render crash.
 *   2. Persistent stale-host notices (floating + inline in KernelPluginsSection) show a clear
 *      localized "refresh page" prompt with a manual refresh button and missing export detail.
 *   3. No automatic full-page reload occurs (in-page marker survives).
 *   4. After reloading with the fresh host module set (including `Select`), the plugin mounts
 *      cleanly and renders `<select>` controls with zero stale-host banners or errors.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';
import {
  EXTERNAL_MCP_TOOL_CATALOG,
  EXTERNAL_MCP_TOOL_GROUPS,
  createDefaultSettings,
} from '../kernel-plugins/external-mcp-tools/shared/catalog.js';
import { KernelClientBundler } from '../src/kernel/host/client-bundler.js';
import { findChromium, launchChromium, tempDir } from './helpers/cdp.js';

const REPO = path.resolve(import.meta.dirname, '..');
const WEB = path.join(REPO, 'web');
const TW_BIN = path.join(WEB, 'node_modules', '.bin', 'tailwindcss');

function probeChromeBinary(): string | null {
  if (process.env.CHROME_PATH && fs.existsSync(process.env.CHROME_PATH)) {
    return process.env.CHROME_PATH;
  }
  const fromHelper = findChromium();
  if (fromHelper) return fromHelper;
  for (const name of ['google-chrome', 'chromium', 'chromium-browser']) {
    try {
      const out = execFileSync('which', [name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      if (out && fs.existsSync(out)) return out;
    } catch {
      // Not on PATH.
    }
  }
  return null;
}

const CHROME_BINARY = probeChromeBinary();
const SKIP_REASON = !CHROME_BINARY
  ? 'No Chromium / Chrome found (set PI_BOT_TEST_CHROME or CHROME_PATH)'
  : !fs.existsSync(TW_BIN)
    ? 'web/node_modules not installed'
    : '';

const PLUGIN_EXT_MCP_PAYLOAD = (() => {
  const settings = createDefaultSettings();
  settings.allowedRoots = [
    { id: 'root-1', path: '/home/user/notes', mode: 'ro', label: 'Notes' },
  ];
  return {
    settings,
    groups: EXTERNAL_MCP_TOOL_GROUPS,
    tools: EXTERNAL_MCP_TOOL_CATALOG,
    stats: {
      enabledToolCount: Object.keys(settings.enabledTools).length,
      totalToolCount: EXTERNAL_MCP_TOOL_CATALOG.length,
      rootCount: settings.allowedRoots.length,
      rwRootCount: 0,
      active: true,
    },
  };
})();

const HARNESS_SRC = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { setLocalePreference } from './src/lib/i18n';
import { createPlatformModules } from './src/plugins/platformModules';
import { kernelClientPluginLoader } from './src/plugins/clientLoader';
import { KernelPluginStaleHostNotice } from './src/plugins/KernelPluginStaleHostNotice';
import { KeyedSlot } from './src/plugins/Slot';
import { KernelPluginsSection } from './src/features/settings/extensions/KernelPluginsSection';

const w = window as any;
w.__NO_AUTO_RELOAD__ = 123;
w.__PAGE_ERRORS__ = [];
window.addEventListener('error', (ev) => w.__PAGE_ERRORS__.push(String(ev.message || ev.error)));
window.addEventListener('unhandledrejection', (ev) => w.__PAGE_ERRORS__.push(String(ev.reason)));

const CLIENT_ENTRIES = [
  {
    id: 'minimal-control',
    name: 'Minimal Control',
    version: '1.0.0',
    clientEntry: 'client.tsx',
    bundleHash: 'control-v2',
    bundleUrl: '/api/kernel-plugins/minimal-control/client.js?h=control-v2',
    scope: { scope: 'global' },
    config: {},
    botConfigs: {},
  },
  {
    id: 'external-mcp-tools',
    name: 'External MCP Tools',
    version: '1.0.0',
    clientEntry: 'client.tsx',
    bundleHash: 'bundle-v2',
    bundleUrl: '/api/kernel-plugins/external-mcp-tools/client.js?h=bundle-v2',
    scope: { scope: 'global' },
    config: {},
    botConfigs: {},
  },
];

const extPayload = w.__EXT_MCP_PAYLOAD__;
window.fetch = async (input: any) => {
  const url = String(input);
  if (url.includes('/api/kernel-plugins/clients')) {
    return new Response(JSON.stringify({
      safeMode: false,
      clients: CLIENT_ENTRIES,
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  if (url.includes('/api/kernel-plugins/updates')) {
    return new Response(JSON.stringify({ updates: {} }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  if (url.includes('/api/kernel-plugins')) {
    return new Response(JSON.stringify({
      safeMode: false,
      plugins: [],
      services: [],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  return new Response(JSON.stringify(extPayload), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
};

setLocalePreference('zh-Hans');
const mode = location.hash === '#fresh' ? 'fresh' : 'stale';

// Pre-install host modules: stale mode simulates v0.57.2 (no Select on pi-bot/client)
const modules = createPlatformModules();
if (mode === 'stale') {
  const staleClient: Record<string, unknown> = { ...modules['pi-bot/client'] };
  const staleDefault: Record<string, unknown> = { ...modules['pi-bot/client'].default };
  delete staleClient.Select;
  delete staleDefault.Select;
  staleClient.default = staleDefault;
  (globalThis as any).__PI_BOT_MODULES__ = {
    ...modules,
    'pi-bot/client': staleClient,
  };
} else {
  (globalThis as any).__PI_BOT_MODULES__ = modules;
}

// Rewire singleton loader deps cleanly via monkey-patched fetch + dynamic ESM data URL import
const extDataUrl = 'data:text/javascript;base64,' + String(w.__EXT_MCP_BUNDLE_B64__) + '#' + mode;
const controlDataUrl = 'data:text/javascript;base64,' + String(w.__CONTROL_BUNDLE_B64__) + '#' + mode;

const origSync = kernelClientPluginLoader.sync.bind(kernelClientPluginLoader);
const loaderAny = kernelClientPluginLoader as any;
loaderAny.fetcher = async () => ({
  safeMode: false,
  clients: CLIENT_ENTRIES.map((entry) => ({
    ...entry,
    bundleHash: entry.id + '-' + mode,
    bundleUrl: '/api/kernel-plugins/' + entry.id + '/client.js?h=' + entry.id + '-' + mode,
  })),
});
loaderAny.importer = (url: string) =>
  import(/* @vite-ignore */ (String(url).includes('minimal-control') ? controlDataUrl : extDataUrl));
loaderAny.apiClient = async () => extPayload;

function App() {
  return (
    <div className="p-4 space-y-4">
      <KernelPluginStaleHostNotice variant="floating" />
      <div className="pt-28 space-y-4">
        <KernelPluginsSection bots={[]} />
        <div data-slot-host="minimal-control">
          <KeyedSlot
            name="app.settings.tab"
            slotKey="minimal-control"
            slotProps={{ activeBot: null, bots: [] }}
          />
        </div>
        <div data-slot-host="external-mcp-tools">
          <KeyedSlot
            name="app.settings.tab"
            slotKey="external-mcp-tools"
            slotProps={{ activeBot: null, bots: [] }}
          />
        </div>
      </div>
    </div>
  );
}

createRoot(document.getElementById('app')!).render(<App />);
w.__SYNC_DONE__ = false;
void origSync().finally(() => {
  w.__LAST_SYNC_STATE__ = kernelClientPluginLoader.getSyncState();
  w.__ACTIVE_IDS__ = kernelClientPluginLoader.getActiveIds();
  w.__SYNC_DONE__ = true;
});
`;

test('Real Chrome cross-version: stale host missing Select shows persistent refresh banners without React crash or auto-reload; fresh host renders Select cleanly', {
  skip: SKIP_REASON || false,
}, async () => {
  const prevEnvChrome = process.env.PI_BOT_TEST_CHROME;
  if (!process.env.PI_BOT_TEST_CHROME && CHROME_BINARY) process.env.PI_BOT_TEST_CHROME = CHROME_BINARY;

  const workDir = tempDir('pibot-stale-host-');
  const cssOut = path.join(workDir, 'tw.css');
  const dataOut = path.join(workDir, 'data.js');
  const jsOut = path.join(workDir, 'bundle.js');
  const htmlFile = path.join(workDir, 'index.html');
  let browser: Awaited<ReturnType<typeof launchChromium>> | null = null;

  try {
    const bundler = new KernelClientBundler();
    const compiled = await bundler.bundle(
      'external-mcp-tools',
      path.join(REPO, 'kernel-plugins', 'external-mcp-tools'),
      'client.tsx',
    );
    const controlDir = path.join(workDir, 'minimal-control-plugin');
    fs.mkdirSync(controlDir, { recursive: true });
    fs.writeFileSync(
      path.join(controlDir, 'client.tsx'),
      `import { defineClientPlugin, api, useSlice } from 'pi-bot/client';
export default defineClientPlugin({
  apply(ctx) {
    void api;
    void useSlice;
    ctx.slots.registerKeyed('app.settings.tab', 'minimal-control', () => (
      <div data-control-plugin="mounted">control-mounted</div>
    ));
  },
});
`,
      'utf8',
    );
    const controlCompiled = await bundler.bundle('minimal-control', controlDir, 'client.tsx');
    assert.doesNotMatch(controlCompiled.code, /\bSelect\b/, 'control plugin bundle must tree-shake unused Select');
    fs.writeFileSync(
      dataOut,
      `window.__EXT_MCP_BUNDLE_B64__ = ${JSON.stringify(Buffer.from(compiled.code, 'utf8').toString('base64'))};\n`
        + `window.__CONTROL_BUNDLE_B64__ = ${JSON.stringify(Buffer.from(controlCompiled.code, 'utf8').toString('base64'))};\n`
        + `window.__EXT_MCP_PAYLOAD__ = ${JSON.stringify(PLUGIN_EXT_MCP_PAYLOAD)};\n`,
      'utf8',
    );

    const harnessFile = path.join(workDir, 'stale-host-harness.tsx');
    fs.writeFileSync(harnessFile, HARNESS_SRC, 'utf8');
    execFileSync(
      TW_BIN,
      [
        '-i', path.join(WEB, 'src', 'index.css'),
        '-o', cssOut,
        '--content', `./index.html,./src/**/*.{js,ts,jsx,tsx},${harnessFile}`,
        '--minify',
      ],
      { cwd: WEB, stdio: 'pipe' },
    );

    await esbuild.build({
      stdin: {
        contents: HARNESS_SRC,
        loader: 'tsx',
        resolveDir: WEB,
        sourcefile: 'stale-host-harness.tsx',
      },
      bundle: true,
      format: 'iife',
      platform: 'browser',
      target: ['es2022'],
      nodePaths: [path.join(WEB, 'node_modules')],
      jsx: 'automatic',
      define: { 'process.env.NODE_ENV': '"production"' },
      outfile: jsOut,
    });

    const html = `<!DOCTYPE html>
<html lang="zh-Hans" data-theme-preset="base">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<style>${fs.readFileSync(cssOut, 'utf8')}</style>
</head>
<body class="bg-[var(--bg-canvas)] text-[var(--text-primary)] font-sans antialiased">
  <div id="app"></div>
  <script src="./data.js"></script>
  <script src="./bundle.js"></script>
</body>
</html>`;
    fs.writeFileSync(htmlFile, html, 'utf8');

    browser = await launchChromium({ userDataDir: path.join(workDir, 'chrome-profile') });

    // 1. Stale host (v0.57.2-style page missing Select)
    const stalePage = await browser.newPage();
    await stalePage.setViewport(1280, 900, false);
    await stalePage.navigate(`${pathToFileURL(htmlFile).href}#stale`);
    await stalePage.waitFor('window.__SYNC_DONE__ === true', 15_000);
    await stalePage.evaluate('new Promise((r) => setTimeout(r, 1200))');

    const staleReport = await stalePage.evaluate<{
      syncState: {
        staleHost: boolean;
        staleHostIds: string[];
        staleHostMissingExports: string[];
        failed: boolean;
        failedIds: string[];
      };
      activeIds: string[];
      controlText: string | null;
      noAutoReload: number;
      floatingText: string | null;
      inlineText: string | null;
      floatingHasRefreshBtn: boolean;
      inlineHasRefreshBtn: boolean;
      bodyText: string;
      pageErrors: string[];
      slotErrorCount: number;
    }>(`(() => {
      const floating = document.querySelector('[data-kernel-plugins-stale-host="floating"]');
      const inline = document.querySelector('[data-kernel-plugins-stale-host="inline"]');
      const control = document.querySelector('[data-control-plugin="mounted"]');
      return {
        syncState: window.__LAST_SYNC_STATE__,
        activeIds: window.__ACTIVE_IDS__,
        controlText: control ? control.textContent : null,
        noAutoReload: window.__NO_AUTO_RELOAD__,
        floatingText: floating ? floating.textContent : null,
        inlineText: inline ? inline.textContent : null,
        floatingHasRefreshBtn: Boolean(floating && floating.querySelector('[data-kernel-plugins-stale-host-refresh]')),
        inlineHasRefreshBtn: Boolean(inline && inline.querySelector('[data-kernel-plugins-stale-host-refresh]')),
        bodyText: document.body.textContent || '',
        pageErrors: window.__PAGE_ERRORS__,
        slotErrorCount: document.querySelectorAll('[data-plugin-slot-error]').length,
      };
    })()`);

    assert.equal(staleReport.noAutoReload, 123, 'must not auto-reload stale page');
    assert.deepEqual(staleReport.activeIds, ['minimal-control'], 'plugin not using Select must stay active on stale host');
    assert.equal(staleReport.controlText, 'control-mounted', 'control plugin must render on stale host');
    assert.equal(staleReport.syncState.staleHost, true);
    assert.equal(staleReport.syncState.failed, true);
    assert.deepEqual(staleReport.syncState.failedIds, ['external-mcp-tools']);
    assert.deepEqual(staleReport.syncState.staleHostIds, ['external-mcp-tools']);
    assert.deepEqual(staleReport.syncState.staleHostMissingExports, ['pi-bot/client (Select)']);
    assert.ok(staleReport.floatingText, 'floating stale-host notice must stay visible');
    assert.ok(staleReport.inlineText, 'inline stale-host notice in KernelPluginsSection must be visible');
    assert.match(staleReport.floatingText, /刷新页面/);
    assert.match(staleReport.floatingText, /Select/);
    assert.doesNotMatch(staleReport.floatingText, /minimal-control/);
    assert.match(staleReport.inlineText, /刷新页面/);
    assert.match(staleReport.inlineText, /Select/);
    assert.doesNotMatch(staleReport.inlineText, /minimal-control/);
    assert.equal(staleReport.floatingHasRefreshBtn, true);
    assert.equal(staleReport.inlineHasRefreshBtn, true);
    assert.equal(staleReport.bodyText.includes('Element type is invalid'), false, 'must not surface raw React invalid element error');
    assert.equal(staleReport.slotErrorCount, 0);
    assert.deepEqual(staleReport.pageErrors, []);

    // Mobile 390x844 geometry: floating banner and its buttons stay inside viewport and unobstructed
    await stalePage.setViewport(390, 844, true);
    await stalePage.evaluate('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))');
    const mobileGeometry = await stalePage.evaluate<{
      innerWidth: number;
      scrollWidth: number;
      banner: { left: number; right: number; top: number; width: number };
      refresh: { left: number; right: number; width: number; height: number };
      dismiss: { left: number; right: number; width: number; height: number };
      refreshHitOk: boolean;
      dismissHitOk: boolean;
    }>(`(() => {
      const banner = document.querySelector('[data-kernel-plugins-stale-host="floating"]');
      const refreshBtn = banner.querySelector('[data-kernel-plugins-stale-host-refresh]');
      const dismissBtn = banner.querySelector('[data-kernel-plugins-stale-host-dismiss]');
      const toRect = (el) => {
        const r = el.getBoundingClientRect();
        return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
      };
      const hitSelf = (el, r) => {
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return Boolean(hit && (hit === el || el.contains(hit)));
      };
      const br = toRect(banner);
      const rr = toRect(refreshBtn);
      const dr = toRect(dismissBtn);
      return {
        innerWidth: window.innerWidth,
        scrollWidth: document.documentElement.scrollWidth,
        banner: br,
        refresh: rr,
        dismiss: dr,
        refreshHitOk: hitSelf(refreshBtn, rr),
        dismissHitOk: hitSelf(dismissBtn, dr),
      };
    })()`);
    assert.equal(mobileGeometry.innerWidth, 390);
    assert.ok(
      mobileGeometry.scrollWidth <= mobileGeometry.innerWidth,
      `mobile viewport must not overflow horizontally: ${JSON.stringify(mobileGeometry)}`,
    );
    assert.ok(
      mobileGeometry.banner.left >= 0 && mobileGeometry.banner.right <= mobileGeometry.innerWidth,
      `mobile floating banner must fit horizontally: ${JSON.stringify(mobileGeometry.banner)}`,
    );
    assert.ok(mobileGeometry.banner.top >= 55, `floating banner must sit below header offset: ${mobileGeometry.banner.top}`);
    assert.ok(
      mobileGeometry.refresh.left >= 0 && mobileGeometry.refresh.right <= mobileGeometry.innerWidth && mobileGeometry.refresh.width > 0,
      'mobile refresh button must fit inside viewport',
    );
    assert.ok(
      mobileGeometry.dismiss.left >= 0 && mobileGeometry.dismiss.right <= mobileGeometry.innerWidth && mobileGeometry.dismiss.width > 0,
      'mobile dismiss button must fit inside viewport',
    );
    assert.equal(mobileGeometry.refreshHitOk, true, 'mobile refresh button must not be occluded by another layer');
    assert.equal(mobileGeometry.dismissHitOk, true, 'mobile dismiss button must not be occluded by another layer');

    // Dismissing floating banner hides only floating; inline stays visible
    await stalePage.evaluate(`document.querySelector('[data-kernel-plugins-stale-host-dismiss]').click()`);
    await stalePage.evaluate('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))');
    const afterDismiss = await stalePage.evaluate<{ floating: boolean; inline: boolean }>(`({
      floating: Boolean(document.querySelector('[data-kernel-plugins-stale-host="floating"]')),
      inline: Boolean(document.querySelector('[data-kernel-plugins-stale-host="inline"]')),
    })`);
    assert.deepEqual(afterDismiss, { floating: false, inline: true });

    // Manual refresh button reloads the page (no reload happened until this click: marker survives above)
    await stalePage.evaluate(`window.__BEFORE_MANUAL_REFRESH__ = 'alive'`);
    await stalePage.evaluate(`document.querySelector('[data-kernel-plugins-stale-host="inline"] [data-kernel-plugins-stale-host-refresh]').click()`);
    await stalePage.waitFor('window.__BEFORE_MANUAL_REFRESH__ === undefined && window.__SYNC_DONE__ === true', 15_000);
    const afterManualReload = await stalePage.evaluate<{
      floatingVisible: boolean;
      inlineVisible: boolean;
      staleHost: boolean;
      pageErrors: string[];
    }>(`({
      floatingVisible: Boolean(document.querySelector('[data-kernel-plugins-stale-host="floating"]')),
      inlineVisible: Boolean(document.querySelector('[data-kernel-plugins-stale-host="inline"]')),
      staleHost: window.__LAST_SYNC_STATE__ ? window.__LAST_SYNC_STATE__.staleHost : null,
      pageErrors: window.__PAGE_ERRORS__,
    })`);
    assert.equal(afterManualReload.staleHost, true);
    assert.equal(afterManualReload.floatingVisible, true);
    assert.equal(afterManualReload.inlineVisible, true);
    assert.deepEqual(afterManualReload.pageErrors, []);

    // 2. Fresh host (after user refreshes page)
    const freshPage = await browser.newPage();
    await freshPage.setViewport(1280, 900, false);
    await freshPage.navigate(`${pathToFileURL(htmlFile).href}#fresh`);
    await freshPage.waitFor('window.__SYNC_DONE__ === true', 15_000);
    await freshPage.waitFor(`document.querySelectorAll('[data-slot-host="external-mcp-tools"] select').length >= 1`, 10_000);

    const freshReport = await freshPage.evaluate<{
      syncState: { staleHost: boolean; failed: boolean };
      activeIds: string[];
      bannerCount: number;
      slotErrorCount: number;
      selectCount: number;
      pageErrors: string[];
    }>(`({
      syncState: window.__LAST_SYNC_STATE__,
      activeIds: window.__ACTIVE_IDS__,
      bannerCount: document.querySelectorAll('[data-kernel-plugins-stale-host]').length,
      slotErrorCount: document.querySelectorAll('[data-plugin-slot-error]').length,
      selectCount: document.querySelectorAll('[data-slot-host="external-mcp-tools"] select').length,
      pageErrors: window.__PAGE_ERRORS__,
    })`);

    assert.equal(freshReport.syncState.staleHost, false);
    assert.equal(freshReport.syncState.failed, false);
    assert.deepEqual([...freshReport.activeIds].sort(), ['external-mcp-tools', 'minimal-control']);
    assert.equal(freshReport.bannerCount, 0);
    assert.equal(freshReport.slotErrorCount, 0);
    assert.ok(freshReport.selectCount >= 1, 'fresh host must render plugin <select> controls');
    assert.deepEqual(freshReport.pageErrors, []);
  } finally {
    if (browser) await browser.close();
    if (prevEnvChrome === undefined) delete process.env.PI_BOT_TEST_CHROME;
    else process.env.PI_BOT_TEST_CHROME = prevEnvChrome;
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});
