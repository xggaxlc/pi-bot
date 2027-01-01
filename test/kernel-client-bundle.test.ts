import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Hono } from 'hono';
import { PI_BOT_CLIENT_EXPORTS } from '../src/contracts/kernel-client.js';
import { KernelClientBundler, MAX_CLIENT_BUNDLE_BYTES, PluginKernel } from '../src/kernel/index.js';
import { registerKernelPlugins } from '../src/routes/kernel-plugins.js';
import { importWeb } from './helpers/web.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeKernel(options: { safeMode?: boolean } = {}) {
  const root = makeTempDir('pi-bot-client-bundle-test-');
  const pluginsDir = path.join(root, 'kernel-plugins');
  const dataDir = path.join(root, 'plugin-data');
  const dbFile = path.join(root, 'kernel-plugins.db');
  fs.mkdirSync(pluginsDir, { recursive: true });
  const kernel = new PluginKernel({
    pluginsDir,
    dataDir,
    dbFile,
    safeMode: options.safeMode ?? false,
  });
  return { root, pluginsDir, dataDir, dbFile, kernel };
}

function writePlugin(
  pluginsDir: string,
  manifest: Record<string, unknown>,
  files: Record<string, string>,
): string {
  const id = String(manifest.id);
  const dir = path.join(pluginsDir, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify(manifest, null, 2), 'utf8');
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = path.join(dir, relPath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, content, 'utf8');
  }
  return dir;
}

afterEach(() => {
  delete (globalThis as Record<string, unknown>).__PI_BOT_MODULES__;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('KernelClientBundler & HTTP client bundle endpoints', () => {
  it('compiles TSX with multi-file relative imports and rewrites shared modules to globalThis.__PI_BOT_MODULES__', async () => {
    const { pluginsDir, root, kernel } = makeKernel();
    try {
      writePlugin(
        pluginsDir,
        {
          id: 'ui-demo',
          name: 'UI Demo',
          version: '1.2.3',
          description: 'Client bundle TSX test',
          entry: 'index.ts',
          clientEntry: 'client.tsx',
          configSchema: [{ key: 'accent', label: 'Accent', type: 'string', default: 'blue' }],
          botConfigSchema: [{ key: 'badge', label: 'Badge', type: 'string', default: 'default-badge' }],
        },
        {
          'index.ts': `export default { apply() {} };`,
          'shared/label.ts': `export function formatLabel(name: string): string { return 'hello:' + name; }`,
          'components/Card.tsx': `
            import React, { useState, useEffect, Fragment } from 'react';
            import { createPortal } from 'react-dom';
            import { Button, Switch, ErrorBoundary, useI18n, useSlice } from 'pi-bot/client';
            import { formatLabel } from '../shared/label.js';

            export function Card({ name }: { name: string }) {
              const [count] = useState(1);
              void useEffect;
              void createPortal;
              void Switch;
              void ErrorBoundary;
              void useI18n;
              void useSlice;
              void React;
              return (
                <Fragment>
                  <Button>{formatLabel(name)}:{count}</Button>
                </Fragment>
              );
            }
          `,
          'client.tsx': `
            import { defineClientPlugin } from 'pi-bot/client';
            import { Card } from './components/Card';

            export default defineClientPlugin({
              apply(ctx) {
                const off = ctx.slots.registerList('sidebar.section', Card, { order: 10 });
                ctx.effect(() => off);
                return { api: ctx.api, Card };
              },
            });
          `,
        },
      );

      await kernel.presetPluginState('ui-demo', { enabled: true });
      await kernel.start();

      const app = new Hono();
      registerKernelPlugins(app, { kernel });

      const clientsRes = await app.request('/api/kernel-plugins/clients');
      assert.equal(clientsRes.status, 200);
      const clientsBody = (await clientsRes.json()) as {
        safeMode: boolean;
        clients: Array<{
          id: string;
          name: string;
          version: string;
          clientEntry: string;
          bundleHash: string;
          bundleUrl: string;
          scope: { scope: string };
          config: Record<string, unknown>;
          botConfigs: Record<string, Record<string, unknown>>;
        }>;
      };
      assert.equal(clientsBody.safeMode, false);
      assert.equal(clientsBody.clients.length, 1);

      const entry = clientsBody.clients[0]!;
      assert.equal(entry.id, 'ui-demo');
      assert.equal(entry.name, 'UI Demo');
      assert.equal(entry.version, '1.2.3');
      assert.equal(entry.clientEntry, 'client.tsx');
      assert.match(entry.bundleHash, /^[0-9a-f]{12}$/);
      assert.equal(entry.bundleUrl, `/api/kernel-plugins/ui-demo/client.js?h=${entry.bundleHash}`);
      assert.deepEqual(entry.scope, { scope: 'global' });
      assert.deepEqual(entry.config, { accent: 'blue' });
      assert.deepEqual(entry.botConfigs, {});

      // KernelPluginView reflects cached clientBundleHash.
      assert.equal(kernel.getPlugin('ui-demo')?.clientBundleHash, entry.bundleHash);

      const jsRes = await app.request(entry.bundleUrl);
      assert.equal(jsRes.status, 200);
      assert.equal(jsRes.headers.get('content-type'), 'application/javascript; charset=utf-8');
      assert.equal(jsRes.headers.get('cache-control'), 'private, max-age=31536000, immutable');
      const code = await jsRes.text();

      const expectedHash = crypto.createHash('sha256').update(code).digest('hex').slice(0, 12);
      assert.equal(expectedHash, entry.bundleHash);

      // Missing, empty, or mismatched `?h=` must stay `no-store`.
      for (const uncachedUrl of [
        '/api/kernel-plugins/ui-demo/client.js',
        '/api/kernel-plugins/ui-demo/client.js?h=',
        '/api/kernel-plugins/ui-demo/client.js?h=000000000000',
      ]) {
        const res = await app.request(uncachedUrl);
        assert.equal(res.status, 200, uncachedUrl);
        assert.equal(res.headers.get('cache-control'), 'no-store', uncachedUrl);
      }

      // Verify shared shim rewrites (no raw bare imports remain).
      assert.match(code, /__PI_BOT_MODULES__.*['"]react['"]/);
      assert.match(code, /__PI_BOT_MODULES__.*['"]react\/jsx-runtime['"]/);
      assert.match(code, /__PI_BOT_MODULES__.*['"]react-dom['"]/);
      assert.match(code, /__PI_BOT_MODULES__.*['"]pi-bot\/client['"]/);
      assert.doesNotMatch(code, /\bfrom\s+["']react["']/);
      assert.doesNotMatch(code, /\bfrom\s+["']react\/jsx-runtime["']/);
      assert.doesNotMatch(code, /\bfrom\s+["']react-dom["']/);
      assert.doesNotMatch(code, /\bfrom\s+["']pi-bot\/client["']/);
      assert.match(code, /hello:/);

      // Execute compiled ESM bundle against mocked globalThis.__PI_BOT_MODULES__.
      const registered: Array<{ slot: string; comp: unknown }> = [];
      const mockReact = {
        useState: (init: unknown) => [init, () => undefined],
        useEffect: () => undefined,
        useMemo: (fn: () => unknown) => fn(),
        useCallback: (fn: unknown) => fn,
        useRef: (v: unknown) => ({ current: v }),
        useContext: () => undefined,
        useReducer: () => undefined,
        useLayoutEffect: () => undefined,
        useId: () => 'id-1',
        useSyncExternalStore: () => undefined,
        createElement: (type: unknown, props: unknown, ...children: unknown[]) => ({ type, props, children }),
        Fragment: Symbol.for('mock.fragment'),
        memo: (x: unknown) => x,
        forwardRef: (x: unknown) => x,
        Suspense: 'Suspense',
        createContext: () => ({}),
        Children: {},
        cloneElement: (x: unknown) => x,
        isValidElement: () => true,
        startTransition: (fn: () => void) => fn(),
        useTransition: () => [false, (fn: () => void) => fn()],
        useDeferredValue: (v: unknown) => v,
      };
      const mockJsx = {
        jsx: (type: unknown, props: Record<string, unknown>) => ({ type, props }),
        jsxs: (type: unknown, props: Record<string, unknown>) => ({ type, props }),
        Fragment: mockReact.Fragment,
      };
      const mockReactDom = {
        createPortal: (node: unknown) => node,
        flushSync: (fn: () => unknown) => fn(),
      };
      const mockPiBotClient = {
        ...Object.fromEntries(PI_BOT_CLIENT_EXPORTS.map((k) => [k, () => null])),
        slots: { registerList: () => () => {} },
        api: { tag: 'mock-api' },
        useSlice: () => undefined,
        useI18n: () => (k: string) => k,
        Button: 'Button',
        Switch: 'Switch',
        ErrorBoundary: 'ErrorBoundary',
        defineClientPlugin: (def: unknown) => def,
      };
      (globalThis as Record<string, unknown>).__PI_BOT_MODULES__ = {
        react: mockReact,
        'react/jsx-runtime': mockJsx,
        'react-dom': mockReactDom,
        'pi-bot/client': mockPiBotClient,
      };

      const bundleFile = path.join(root, 'loaded-client.mjs');
      fs.writeFileSync(bundleFile, code, 'utf8');
      const loadedMod = (await import(`${pathToFileURL(bundleFile).href}?t=${Date.now()}`)) as {
        default: {
          apply(ctx: {
            pluginId: string;
            slots: { registerList: (slot: string, comp: unknown, opts?: { order?: number }) => () => void };
            api: { tag: string };
            effect: (fn: () => void | (() => void)) => void;
          }): { api: { tag: string }; Card: (props: { name: string }) => { type: unknown; props: { children: { props: { children: unknown[] } } } } };
        };
      };
      const cleanups: Array<() => void> = [];
      let disposed = false;
      const applyResult = loadedMod.default.apply({
        pluginId: 'ui-demo',
        slots: {
          registerList: (slot: string, comp: unknown) => {
            registered.push({ slot, comp });
            return () => {
              disposed = true;
            };
          },
        },
        api: { tag: 'mock-api' },
        effect: (fn) => {
          const c = fn();
          if (typeof c === 'function') cleanups.push(c);
        },
      });
      assert.equal(applyResult.api.tag, 'mock-api');
      assert.equal(registered.length, 1);
      assert.equal(registered[0]!.slot, 'sidebar.section');
      assert.equal(disposed, false, 'ctx.effect(() => off) must NOT immediately dispose registration');
      assert.equal(cleanups.length, 1);
      cleanups[0]!();
      assert.equal(disposed, true);
      const rendered = applyResult.Card({ name: 'pi' });
      assert.equal(rendered.type, mockReact.Fragment);
      assert.deepEqual(rendered.props.children.props.children, ['hello:pi', ':', 1]);
    } finally {
      await kernel.stop();
    }
  });

  it('caches bundle by pluginId and updates bundleHash after file edit + reloadPlugin', async () => {
    const { pluginsDir, kernel } = makeKernel();
    try {
      const dir = writePlugin(
        pluginsDir,
        {
          id: 'cache-demo',
          name: 'Cache Demo',
          version: '1.0.0',
          description: 'Cache invalidation test',
          entry: 'index.ts',
          clientEntry: 'client.ts',
        },
        {
          'index.ts': `export default { apply() {} };`,
          'client.ts': `export const tag = 'v1';`,
        },
      );

      await kernel.presetPluginState('cache-demo', { enabled: true });
      await kernel.start();

      const first = await kernel.getClientBundle('cache-demo');
      assert.ok(first);
      assert.match(first.code, /v1/);

      // Edit file without reload: in-memory cache returns previous hash.
      fs.writeFileSync(path.join(dir, 'client.ts'), `export const tag = 'v2-updated';`, 'utf8');
      const cached = await kernel.getClientBundle('cache-demo');
      assert.equal(cached?.hash, first.hash);

      // reloadPlugin invalidates cache; next bundle reflects v2-updated with a new hash.
      await kernel.reloadPlugin('cache-demo');
      assert.equal(kernel.getPlugin('cache-demo')?.clientBundleHash, undefined);
      const second = await kernel.getClientBundle('cache-demo');
      assert.ok(second);
      assert.notEqual(second.hash, first.hash);
      assert.match(second.code, /v2-updated/);
      assert.equal(kernel.getPlugin('cache-demo')?.clientBundleHash, second.hash);

      // Stale hash returns no-store; current hash returns private immutable.
      const app = new Hono();
      registerKernelPlugins(app, { kernel });
      const staleRes = await app.request(`/api/kernel-plugins/cache-demo/client.js?h=${first.hash}`);
      assert.equal(staleRes.status, 200);
      assert.equal(staleRes.headers.get('cache-control'), 'no-store');
      const freshRes = await app.request(`/api/kernel-plugins/cache-demo/client.js?h=${second.hash}`);
      assert.equal(freshRes.status, 200);
      assert.equal(freshRes.headers.get('cache-control'), 'private, max-age=31536000, immutable');

      // clear() drops cache entries.
      kernel.clientBundler.clear();
      assert.equal(kernel.clientBundler.getCachedHash('cache-demo'), undefined);
    } finally {
      await kernel.stop();
    }
  });

  it('minifies JS output, hashes the minified bytes, and preserves CSS registration with import.meta.url', async () => {
    const root = makeTempDir('pi-bot-client-minify-');
    const dir = writePlugin(
      root,
      {
        id: 'minify-demo',
        name: 'Minify Demo',
        version: '1.0.0',
        entry: 'index.ts',
        clientEntry: 'client.ts',
      },
      {
        'index.ts': `export default { apply() {} };`,
        'style.css': `.minify-demo { color: red; padding: 8px; }`,
        'client.ts': [
          `import './style.css';`,
          `// VERBOSE_COMMENT_MUST_BE_STRIPPED`,
          `export function computeGreeting(veryLongParameterName: string) {`,
          `  const anotherVerboseLocalVariable = 'hello:' + veryLongParameterName;`,
          `  return anotherVerboseLocalVariable;`,
          `}`,
          `export default { apply() { return computeGreeting('ok'); } };`,
        ].join('\n'),
      },
    );

    const bundler = new KernelClientBundler();
    const bundled = await bundler.bundle('minify-demo', dir, 'client.ts');
    assert.ok(!bundled.code.includes('VERBOSE_COMMENT_MUST_BE_STRIPPED'), 'comments must be minified away');
    assert.ok(!bundled.code.includes('anotherVerboseLocalVariable'), 'local identifiers must be minified');
    assert.ok(bundled.code.includes('__PI_BOT_REGISTER_PLUGIN_CSS__'), 'CSS registrar global must survive minification');
    assert.ok(bundled.code.includes('import.meta.url'), 'import.meta.url must survive minification');
    assert.equal(
      crypto.createHash('sha256').update(bundled.code).digest('hex').slice(0, 12),
      bundled.hash,
      'bundle hash must match final minified output',
    );

    const captured: Array<{ pluginId: string; css: string; sourceUrl?: string }> = [];
    const prevReg = (globalThis as Record<string, unknown>).__PI_BOT_REGISTER_PLUGIN_CSS__;
    (globalThis as Record<string, unknown>).__PI_BOT_REGISTER_PLUGIN_CSS__ = (
      pluginId: string,
      css: string,
      sourceUrl?: string,
    ) => {
      captured.push({ pluginId, css, sourceUrl });
    };
    try {
      const outFile = path.join(root, 'minified-css.mjs');
      fs.writeFileSync(outFile, bundled.code, 'utf8');
      const expectedUrl = `${pathToFileURL(fs.realpathSync(outFile)).href}?t=1`;
      const mod = (await import(expectedUrl)) as { default: { apply: () => string } };
      assert.equal(mod.default.apply(), 'hello:ok');
      assert.equal(captured.length, 1);
      assert.equal(captured[0]!.pluginId, 'minify-demo');
      assert.ok(captured[0]!.css.includes('color:red'));
      assert.equal(captured[0]!.sourceUrl, expectedUrl);
    } finally {
      if (prevReg === undefined) {
        delete (globalThis as Record<string, unknown>).__PI_BOT_REGISTER_PLUGIN_CSS__;
      } else {
        (globalThis as Record<string, unknown>).__PI_BOT_REGISTER_PLUGIN_CSS__ = prevReg;
      }
    }
  });

  it('rejects symlink escapes, parent traversal, bare external imports, and oversized bundles', async () => {
    const root = makeTempDir('pi-bot-client-sec-');
    const outsideFile = path.join(root, 'outside.ts');
    fs.writeFileSync(outsideFile, `export const leaked = 'secret';`, 'utf8');

    const bundler = new KernelClientBundler();

    // 1. Symlink clientEntry escaping pluginDir.
    const symlinkEntryDir = path.join(root, 'symlink-entry');
    fs.mkdirSync(symlinkEntryDir, { recursive: true });
    fs.symlinkSync(outsideFile, path.join(symlinkEntryDir, 'client.ts'));
    await assert.rejects(
      () => bundler.bundle('symlink-entry', symlinkEntryDir, 'client.ts'),
      /escapes plugin directory/i,
    );

    // 2. Relative import symlink escaping pluginDir.
    const symlinkImportDir = path.join(root, 'symlink-import');
    fs.mkdirSync(symlinkImportDir, { recursive: true });
    fs.symlinkSync(outsideFile, path.join(symlinkImportDir, 'secret.ts'));
    fs.writeFileSync(
      path.join(symlinkImportDir, 'client.ts'),
      `import { leaked } from './secret'; export const x = leaked;`,
      'utf8',
    );
    await assert.rejects(
      () => bundler.bundle('symlink-import', symlinkImportDir, 'client.ts'),
      /escapes plugin directory/i,
    );

    // 3. Relative path traversal escaping pluginDir.
    const traversalDir = path.join(root, 'traversal');
    fs.mkdirSync(traversalDir, { recursive: true });
    fs.writeFileSync(
      path.join(traversalDir, 'client.ts'),
      `import { leaked } from '../outside'; export const x = leaked;`,
      'utf8',
    );
    await assert.rejects(
      () => bundler.bundle('traversal', traversalDir, 'client.ts'),
      /escapes plugin directory/i,
    );

    // 4. Unsupported bare import.
    const bareDir = path.join(root, 'bare-import');
    fs.mkdirSync(bareDir, { recursive: true });
    fs.writeFileSync(
      path.join(bareDir, 'client.ts'),
      `import pad from 'left-pad'; export const x = pad;`,
      'utf8',
    );
    await assert.rejects(
      () => bundler.bundle('bare-import', bareDir, 'client.ts'),
      /unsupported bare import/i,
    );

    // 5. Oversized output (> 512 KiB).
    const bigDir = path.join(root, 'oversized');
    fs.mkdirSync(bigDir, { recursive: true });
    const bigPayload = 'A'.repeat(MAX_CLIENT_BUNDLE_BYTES + 1024);
    fs.writeFileSync(path.join(bigDir, 'client.ts'), `export const big = '${bigPayload}';`, 'utf8');
    await assert.rejects(
      () => bundler.bundle('oversized', bigDir, 'client.ts'),
      /exceeds max size/i,
    );
  });

  it('returns empty clients and 404 when disabled, missing clientEntry, or in safeMode, and isolates broken bundles', async () => {
    // Safe mode.
    const safe = makeKernel({ safeMode: true });
    writePlugin(
      safe.pluginsDir,
      {
        id: 'safe-ui',
        name: 'Safe UI',
        version: '1.0.0',
        description: 'Skipped in safeMode',
        entry: 'index.ts',
        clientEntry: 'client.ts',
      },
      {
        'index.ts': `export default { apply() {} };`,
        'client.ts': `export const ok = true;`,
      },
    );
    await safe.kernel.start();
    const safeApp = new Hono();
    registerKernelPlugins(safeApp, { kernel: safe.kernel });
    assert.deepEqual(await (await safeApp.request('/api/kernel-plugins/clients')).json(), {
      clients: [],
      safeMode: true,
    });
    assert.equal((await safeApp.request('/api/kernel-plugins/safe-ui/client.js')).status, 404);
    assert.equal(await safe.kernel.getClientBundle('safe-ui'), undefined);
    await safe.kernel.stop();

    // Disabled / no clientEntry / invalid id / broken client entry isolation.
    const { root, pluginsDir, kernel } = makeKernel();
    const outsideFile = path.join(root, 'escape.ts');
    fs.writeFileSync(outsideFile, `export const bad = true;`, 'utf8');
    try {
      writePlugin(
        pluginsDir,
        {
          id: 'healthy-ui',
          name: 'Healthy UI',
          version: '1.0.0',
          description: 'Healthy client plugin',
          entry: 'index.ts',
          clientEntry: 'client.ts',
        },
        {
          'index.ts': `export default { apply() {} };`,
          'client.ts': `export const ok = 'healthy';`,
        },
      );
      writePlugin(
        pluginsDir,
        {
          id: 'no-client',
          name: 'No Client',
          version: '1.0.0',
          description: 'Server-only plugin',
          entry: 'index.ts',
        },
        {
          'index.ts': `export default { apply() {} };`,
        },
      );
      const brokenDir = writePlugin(
        pluginsDir,
        {
          id: 'broken-client',
          name: 'Broken Client',
          version: '1.0.0',
          description: 'Client symlink escape',
          entry: 'index.ts',
          clientEntry: 'client.ts',
        },
        {
          'index.ts': `export default { apply() {} };`,
        },
      );
      fs.symlinkSync(outsideFile, path.join(brokenDir, 'client.ts'));

      await kernel.presetPluginState('healthy-ui', { enabled: true });
      await kernel.presetPluginState('no-client', { enabled: true });
      await kernel.presetPluginState('broken-client', { enabled: true });
      await kernel.start();
      const app = new Hono();
      registerKernelPlugins(app, { kernel });

      // Broken client entry is skipped from /clients while healthy-ui is returned.
      const listBody = (await (await app.request('/api/kernel-plugins/clients')).json()) as {
        clients: Array<{ id: string }>;
        safeMode: boolean;
      };
      assert.equal(listBody.safeMode, false);
      assert.deepEqual(listBody.clients.map((c) => c.id), ['healthy-ui']);

      // Direct request for broken-client returns 500 JSON error.
      assert.equal((await app.request('/api/kernel-plugins/broken-client/client.js')).status, 500);

      // Missing plugin, server-only plugin, and invalid id responses.
      assert.equal((await app.request('/api/kernel-plugins/missing-plugin/client.js')).status, 404);
      assert.equal((await app.request('/api/kernel-plugins/no-client/client.js')).status, 404);
      assert.equal((await app.request('/api/kernel-plugins/INVALID_ID/client.js')).status, 400);

      // Disabling healthy-ui drops it from /clients and makes client.js return 404.
      await kernel.updatePluginState('healthy-ui', { enabled: false });
      assert.equal(await kernel.getClientBundle('healthy-ui'), undefined);
      assert.equal((await app.request('/api/kernel-plugins/healthy-ui/client.js')).status, 404);
      const afterDisable = (await (await app.request('/api/kernel-plugins/clients')).json()) as {
        clients: Array<{ id: string }>;
      };
      assert.deepEqual(afterDisable.clients, []);
    } finally {
      await kernel.stop();
    }
  });

  it('compiles examples/kernel-plugins/feishu-swarm-bridge/client.tsx and mounts/disposes slots cleanly via real loader + SlotRegistry', async () => {
    const root = makeTempDir('pi-bot-example-client-e2e-');
    const exampleDir = path.resolve('examples/kernel-plugins/feishu-swarm-bridge');
    const bundler = new KernelClientBundler();
    const bundled = await bundler.bundle('feishu-swarm-bridge', exampleDir, 'client.tsx');
    assert.ok(bundled.code.length > 0);
    assert.match(bundled.hash, /^[0-9a-f]{12}$/);

    const { SlotRegistry } = await importWeb<any>('plugins/slotRegistry');
    const { KernelClientPluginLoader } = await importWeb<any>('plugins/clientLoader');
    const { installPlatformModules } = await importWeb<any>('plugins/platformModules');

    const reg = new SlotRegistry();
    const bundleFile = path.join(root, 'feishu-swarm-bridge.client.mjs');
    fs.writeFileSync(bundleFile, bundled.code, 'utf8');

    const loader = new KernelClientPluginLoader({
      registry: reg,
      installModules: () => {
        installPlatformModules();
      },
      fetcher: async () => ({
        safeMode: false,
        clients: [
          {
            id: 'feishu-swarm-bridge',
            name: 'Feishu Swarm Bridge',
            version: '1.0.0',
            clientEntry: 'client.tsx',
            bundleHash: bundled.hash,
            bundleUrl: `/api/kernel-plugins/feishu-swarm-bridge/client.js?h=${bundled.hash}`,
            scope: { scope: 'global' },
            config: {},
            botConfigs: {},
          },
        ],
      }),
      importer: async () =>
        (await import(`${pathToFileURL(bundleFile).href}?t=${Date.now()}`)) as any,
      onError: (pluginId: string, err: unknown) => {
        throw new Error(`Unexpected loader error for ${pluginId}: ${String(err)}`);
      },
    });

    await loader.sync();
    assert.deepEqual(loader.getActiveIds(), ['feishu-swarm-bridge']);

    const inspectorEntries = reg.getList('inspector.section');
    assert.equal(inspectorEntries.length, 1, 'inspector.section must stay registered after apply');
    assert.equal(inspectorEntries[0]!.pluginId, 'feishu-swarm-bridge');
    assert.equal(inspectorEntries[0]!.order, 40);

    const botTabEntries = reg.getKeyedEntries('bot.settings.tab');
    assert.equal(botTabEntries.length, 1, 'bot.settings.tab must stay registered after apply');
    assert.equal(botTabEntries[0]!.pluginId, 'feishu-swarm-bridge');
    assert.equal(botTabEntries[0]!.key, 'feishu-swarm-bridge');
    assert.deepEqual(botTabEntries[0]!.meta, {
      id: 'feishu-swarm-bridge',
      label: 'Feishu Swarm',
      shortLabel: 'Swarm',
    });

    loader.disposeAll();
    assert.deepEqual(loader.getActiveIds(), []);
    assert.equal(reg.getList('inspector.section').length, 0);
    assert.equal(reg.getKeyedEntries('bot.settings.tab').length, 0);
  });
});
