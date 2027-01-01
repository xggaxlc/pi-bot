import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  STALE_HOST_SHARED_MODULE_ERROR_CODE,
  STALE_HOST_SHARED_MODULE_ERROR_NAME,
} from '../src/contracts/kernel-client.js';
import { KernelClientBundler } from '../src/kernel/host/client-bundler.js';
import {
  h,
  importWeb,
  react,
  renderUi,
} from './helpers/web.js';

const { createPlatformModules } = await importWeb<any>('plugins/platformModules');
const {
  KernelClientPluginLoader,
  getStaleHostErrorInfo,
  isStaleHostError,
} = await importWeb<any>('plugins/clientLoader');
const { KernelPluginStaleHostNotice } = await importWeb<any>('plugins/KernelPluginStaleHostNotice');
const { ListSlot } = await importWeb<any>('plugins/Slot');
const { SlotRegistry } = await importWeb<any>('plugins/slotRegistry');
const { ErrorBoundary } = await importWeb<any>('components/ErrorBoundary');
const { setLocalePreference, resetLocaleStateForTests } = await importWeb<any>('lib/i18n');

const repoRoot = path.resolve(import.meta.dirname, '..');

function renderComponentTreeWithFakeHooks(fn: () => any): any {
  const R = react();
  const internals =
    R.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE
    ?? R.__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED?.ReactCurrentDispatcher;
  const target = internals && 'H' in internals ? internals : null;
  const prev = target ? target.H : internals?.current;
  const dispatcher = {
    useSyncExternalStore: (_sub: any, getSnapshot: () => any) => getSnapshot(),
    useMemo: (factory: () => any) => factory(),
  };
  if (target) target.H = dispatcher;
  else if (internals) internals.current = dispatcher;
  try {
    return fn();
  } finally {
    if (target) target.H = prev;
    else if (internals) internals.current = prev;
  }
}

function collectElementsOfType(node: any, targetType: any, out: any[] = []): any[] {
  if (!node) return out;
  if (Array.isArray(node)) {
    for (const item of node) collectElementsOfType(item, targetType, out);
    return out;
  }
  if (typeof node === 'object') {
    if (node.type === targetType) out.push(node);
    if (node.props?.children) collectElementsOfType(node.props.children, targetType, out);
  }
  return out;
}

function makeStaleHostModules(omitExports: readonly string[]) {
  const fresh = createPlatformModules();
  const staleClient: Record<string, unknown> = { ...fresh['pi-bot/client'] };
  const staleDefault: Record<string, unknown> = { ...fresh['pi-bot/client'].default };
  for (const name of omitExports) {
    delete staleClient[name];
    delete staleDefault[name];
  }
  staleClient.default = staleDefault;
  return {
    ...fresh,
    'pi-bot/client': staleClient,
  };
}

function toDataUrl(code: string): string {
  return `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
}

function makeClientEntry(id: string, hash: string) {
  return {
    id,
    name: id,
    version: '1.0.0',
    clientEntry: 'client.tsx',
    bundleHash: hash,
    bundleUrl: `/api/kernel-plugins/${id}/client.js?h=${hash}`,
    scope: { scope: 'global' as const },
    config: {},
    botConfigs: {},
  };
}

async function withModules(modules: unknown, fn: () => Promise<void>): Promise<void> {
  const prev = (globalThis as any).__PI_BOT_MODULES__;
  if (modules === undefined) delete (globalThis as any).__PI_BOT_MODULES__;
  else (globalThis as any).__PI_BOT_MODULES__ = modules;
  try {
    await fn();
  } finally {
    if (prev === undefined) delete (globalThis as any).__PI_BOT_MODULES__;
    else (globalThis as any).__PI_BOT_MODULES__ = prev;
  }
}

test('buildSharedShim checks only exports retained by esbuild and still fails early for used missing exports', async () => {
  const bundler = new KernelClientBundler();
  const compiled = await bundler.bundle(
    'external-mcp-tools',
    path.join(repoRoot, 'kernel-plugins', 'external-mcp-tools'),
    'client.tsx',
  );

  // 1) Old host (v0.57.2-style pi-bot/client without Select) rejects plugin that actually uses Select
  await withModules(makeStaleHostModules(['Select']), async () => {
    let caught: unknown;
    try {
      await import(`${toDataUrl(compiled.code)}#missing-select`);
    } catch (err) {
      caught = err;
    }
    assert.ok(caught instanceof Error, 'stale host import must throw before React render');
    assert.equal(caught.name, STALE_HOST_SHARED_MODULE_ERROR_NAME);
    assert.equal((caught as any).code, STALE_HOST_SHARED_MODULE_ERROR_CODE);
    assert.equal((caught as any).specifier, 'pi-bot/client');
    assert.deepEqual((caught as any).missingExports, ['Select']);
    assert.match(caught.message, /outdated/i);
    assert.match(caught.message, /pi-bot\/client/);
    assert.match(caught.message, /\bSelect\b/);
    assert.match(caught.message, /refresh/i);
    assert.equal(isStaleHostError(caught), true);
    assert.deepEqual(getStaleHostErrorInfo(caught), {
      specifier: 'pi-bot/client',
      missingExports: ['Select'],
    });
  });

  // 2) Export key exists on host object, but value is explicitly undefined
  await withModules(
    (() => {
      const fresh = createPlatformModules();
      return {
        ...fresh,
        'pi-bot/client': {
          ...fresh['pi-bot/client'],
          Select: undefined,
        },
      };
    })(),
    async () => {
      let caught: unknown;
      try {
        await import(`${toDataUrl(compiled.code)}#undefined-select`);
      } catch (err) {
        caught = err;
      }
      assert.ok(caught instanceof Error);
      assert.equal((caught as any).code, STALE_HOST_SHARED_MODULE_ERROR_CODE);
      assert.deepEqual((caught as any).missingExports, ['Select']);
    },
  );

  // 3) Entire shared module missing or non-object still throws at module top level
  for (const [label, badValue] of [
    ['missing', undefined],
    ['null', null],
  ] as const) {
    const fresh = createPlatformModules();
    const broken: Record<string, unknown> = { ...fresh };
    if (badValue === undefined) delete broken['pi-bot/client'];
    else broken['pi-bot/client'] = badValue;

    await withModules(broken, async () => {
      let caught: unknown;
      try {
        await import(`${toDataUrl(compiled.code)}#bad-module-${label}`);
      } catch (err) {
        caught = err;
      }
      assert.ok(caught instanceof Error, `expected throw for ${label} module`);
      assert.equal((caught as any).code, STALE_HOST_SHARED_MODULE_ERROR_CODE);
      assert.equal((caught as any).specifier, 'pi-bot/client');
      assert.deepEqual((caught as any).missingExports, []);
      assert.match(caught.message, /refresh/i);
    });
  }

  // 4) Per-export tree-shaking across all 5 shared modules (pi-bot/client, react, react/jsx-runtime, react-dom, motion/react)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-stale-per-export-'));
  try {
    const bundleInline = async (id: string, filename: string, source: string) => {
      const dir = path.join(tmpDir, id);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, filename), source, 'utf8');
      return bundler.bundle(id, dir, filename);
    };
    const omitExport = (spec: string, omitted: readonly string[]) => {
      const fresh = createPlatformModules();
      const mod: Record<string, unknown> = { ...fresh[spec] };
      for (const name of omitted) delete mod[name];
      if (spec === 'pi-bot/client' && mod.default && typeof mod.default === 'object') {
        const def: Record<string, unknown> = { ...(mod.default as Record<string, unknown>) };
        for (const name of omitted) delete def[name];
        mod.default = def;
      }
      return { ...fresh, [spec]: mod };
    };
    const expectStale = async (code: string, tag: string, spec: string, missing: string[]) => {
      let caught: unknown;
      try {
        await import(`${toDataUrl(code)}#${tag}`);
      } catch (err) {
        caught = err;
      }
      assert.ok(caught instanceof Error, `${tag}: expected throw`);
      assert.equal(caught.name, STALE_HOST_SHARED_MODULE_ERROR_NAME, tag);
      assert.equal((caught as any).code, STALE_HOST_SHARED_MODULE_ERROR_CODE, tag);
      assert.equal((caught as any).specifier, spec, tag);
      assert.deepEqual((caught as any).missingExports, missing, tag);
    };

    // 4a) pi-bot/client: plugin using only defineClientPlugin/api/useSlice ignores missing Select
    const controlBundle = await bundleInline(
      'control-minimal',
      'client.tsx',
      `import { defineClientPlugin, api, useSlice } from 'pi-bot/client';
export default defineClientPlugin({
  apply(ctx) {
    return { api, useSlice, pluginId: ctx.pluginId };
  },
});`,
    );
    assert.doesNotMatch(controlBundle.code, /\bSelect\b/, 'unused Select must be tree-shaken from bundle');
    assert.doesNotMatch(controlBundle.code, /\bQrCode\b/, 'unused QrCode must be tree-shaken from bundle');
    await withModules(makeStaleHostModules(['Select']), async () => {
      const mod = await import(`${toDataUrl(controlBundle.code)}#control-ok`);
      assert.equal(typeof mod.default?.apply, 'function');
      const applied = mod.default.apply({ pluginId: 'control-minimal' });
      assert.equal(applied.pluginId, 'control-minimal');
      assert.ok(applied.api);
      assert.ok(applied.useSlice);
    });

    // 4b) pi-bot/client: unused named import of Select is erased and does not fail on stale host
    const unusedImportBundle = await bundleInline(
      'control-unused-select',
      'client.tsx',
      `import { defineClientPlugin, Select } from 'pi-bot/client';
export default defineClientPlugin({ apply() { return 'ok'; } });`,
    );
    assert.doesNotMatch(unusedImportBundle.code, /\bSelect\b/);
    await withModules(makeStaleHostModules(['Select']), async () => {
      const mod = await import(`${toDataUrl(unusedImportBundle.code)}#unused-select-ok`);
      assert.equal(mod.default.apply(), 'ok');
    });

    // 4c) pi-bot/client: Select used only inside an uncalled exported function still fails at import() time
    const lazyUseBundle = await bundleInline(
      'lazy-select-use',
      'client.tsx',
      `import { defineClientPlugin, Select } from 'pi-bot/client';
export function LazyView() { return <Select value="a" onChange={() => {}} options={[]} />; }
export default defineClientPlugin({ apply(ctx) { ctx.slots.registerKeyed('app.settings.tab', 'lazy', LazyView); } });`,
    );
    await withModules(makeStaleHostModules(['Select']), async () => {
      await expectStale(lazyUseBundle.code, 'lazy-select-fail', 'pi-bot/client', ['Select']);
    });

    // 4d) pi-bot/client: static namespace property access and default-only import drop unused named exports
    const nsBundle = await bundleInline(
      'ns-static',
      'client.ts',
      `import * as sdk from 'pi-bot/client';
export default sdk.defineClientPlugin({ apply() { return 'ns-ok'; } });`,
    );
    assert.doesNotMatch(nsBundle.code, /\bSelect\b/);
    await withModules(makeStaleHostModules(['Select']), async () => {
      const mod = await import(`${toDataUrl(nsBundle.code)}#ns-static-ok`);
      assert.equal(mod.default.apply(), 'ns-ok');
    });

    const defaultOnlyBundle = await bundleInline(
      'default-only',
      'client.ts',
      `import sdk from 'pi-bot/client';
export default sdk.defineClientPlugin({ apply() { return 'default-ok'; } });`,
    );
    await withModules(makeStaleHostModules(['Select']), async () => {
      const mod = await import(`${toDataUrl(defaultOnlyBundle.code)}#default-only-ok`);
      assert.equal(mod.default.apply(), 'default-ok');
    });
    const withoutClientMod = { ...createPlatformModules() };
    delete withoutClientMod['pi-bot/client'];
    await withModules(withoutClientMod, async () => {
      await expectStale(defaultOnlyBundle.code, 'default-only-no-mod', 'pi-bot/client', []);
    });

    // 4d-2) default import property access never silently yields undefined for missing named exports
    const defaultTopSelect = await bundleInline(
      'default-select-top',
      'client.ts',
      `import sdk from 'pi-bot/client';
export const Picked = sdk.Select;
export default { apply() { return 'never'; } };`,
    );
    await withModules(makeStaleHostModules(['Select']), async () => {
      await expectStale(defaultTopSelect.code, 'default-select-top-fail', 'pi-bot/client', ['Select']);
    });
    await withModules(createPlatformModules(), async () => {
      const mod = await import(`${toDataUrl(defaultTopSelect.code)}#default-select-top-ok`);
      assert.equal(mod.Picked, createPlatformModules()['pi-bot/client'].Select);
    });

    const defaultApplySelect = await bundleInline(
      'default-select-apply',
      'client.ts',
      `import sdk from 'pi-bot/client';
export default { apply() { return sdk.Select; } };`,
    );
    await withModules(makeStaleHostModules(['Select']), async () => {
      const mod = await import(`${toDataUrl(defaultApplySelect.code)}#default-select-apply-import`);
      let caught: unknown;
      try {
        mod.default.apply();
      } catch (err) {
        caught = err;
      }
      assert.ok(caught instanceof Error);
      assert.equal((caught as any).code, STALE_HOST_SHARED_MODULE_ERROR_CODE);
      assert.deepEqual((caught as any).missingExports, ['Select']);
    });

    // Non-export properties (e.g. Promise thenable probe) must pass through untouched on default import
    const defaultAwaitBundle = await bundleInline(
      'default-await',
      'client.ts',
      `import sdk from 'pi-bot/client';
export async function touch() { await sdk; return sdk.defineClientPlugin; }`,
    );
    await withModules(makeStaleHostModules(['Select']), async () => {
      const mod = await import(`${toDataUrl(defaultAwaitBundle.code)}#default-await-ok`);
      assert.equal(await mod.touch(), createPlatformModules()['pi-bot/client'].defineClientPlugin);
    });

    // 4d-3) alias imports, import type, namespace escape, re-exports and export * never silently yield undefined
    const aliasFail = await bundleInline(
      'named-alias-fail',
      'client.ts',
      `import { Select as S } from 'pi-bot/client';
export const ref = () => S;`,
    );
    await withModules(makeStaleHostModules(['Select']), async () => {
      await expectStale(aliasFail.code, 'named-alias-fail', 'pi-bot/client', ['Select']);
    });

    const typeOnlyBundle = await bundleInline(
      'import-type-only',
      'client.ts',
      `import { type Select, defineClientPlugin } from 'pi-bot/client';
export default defineClientPlugin({ apply() { return 'type-ok'; } });`,
    );
    assert.doesNotMatch(typeOnlyBundle.code, /\bSelect\b/);
    await withModules(makeStaleHostModules(['Select']), async () => {
      const mod = await import(`${toDataUrl(typeOnlyBundle.code)}#import-type-ok`);
      assert.equal(mod.default.apply(), 'type-ok');
    });

    const escapeCases: Array<[string, string]> = [
      ['ns-export-default', `import * as ns from 'pi-bot/client';\nexport default ns;`],
      ['ns-dynamic-key', `import * as ns from 'pi-bot/client';\nexport default (k: string) => ns[k as keyof typeof ns];`],
      ['reexport-select', `export { Select } from 'pi-bot/client';`],
      ['reexport-select-alias', `export { Select as MySelect } from 'pi-bot/client';`],
      ['export-star-all', `export * from 'pi-bot/client';`],
    ];
    for (const [tag, source] of escapeCases) {
      const b = await bundleInline(tag, 'client.ts', source);
      await withModules(makeStaleHostModules(['Select']), async () => {
        await expectStale(b.code, tag, 'pi-bot/client', ['Select']);
      });
    }

    // 4e) react: useState ignores missing useDeferredValue; using useDeferredValue still throws
    const reactOk = await bundleInline(
      'react-ok',
      'client.ts',
      `import { useState } from 'react';
export const ref = () => useState;`,
    );
    assert.doesNotMatch(reactOk.code, /\buseDeferredValue\b/);
    await withModules(omitExport('react', ['useDeferredValue']), async () => {
      const mod = await import(`${toDataUrl(reactOk.code)}#react-ok`);
      assert.equal(typeof mod.ref(), 'function');
    });
    const reactFail = await bundleInline(
      'react-fail',
      'client.ts',
      `import { useDeferredValue } from 'react';
export const ref = () => useDeferredValue;`,
    );
    await withModules(omitExport('react', ['useDeferredValue']), async () => {
      await expectStale(reactFail.code, 'react-fail', 'react', ['useDeferredValue']);
    });

    // 4f) react/jsx-runtime: single-child JSX uses jsx only, ignores missing jsxs/Fragment; multi-child throws
    const jsxOk = await bundleInline(
      'jsx-ok',
      'client.tsx',
      `export const View = () => <div>single</div>;`,
    );
    assert.doesNotMatch(jsxOk.code, /\bjsxs\b/);
    assert.doesNotMatch(jsxOk.code, /\bFragment\b/);
    await withModules(omitExport('react/jsx-runtime', ['jsxs', 'Fragment']), async () => {
      const mod = await import(`${toDataUrl(jsxOk.code)}#jsx-ok`);
      assert.equal(typeof mod.View, 'function');
    });
    const jsxFail = await bundleInline(
      'jsx-fail',
      'client.tsx',
      `export const View = () => <div><span>a</span><span>b</span></div>;`,
    );
    await withModules(omitExport('react/jsx-runtime', ['jsxs']), async () => {
      await expectStale(jsxFail.code, 'jsx-fail', 'react/jsx-runtime', ['jsxs']);
    });

    // 4g) react-dom: createPortal ignores missing flushSync; using flushSync still throws
    const domOk = await bundleInline(
      'dom-ok',
      'client.ts',
      `import { createPortal } from 'react-dom';
export const ref = () => createPortal;`,
    );
    assert.doesNotMatch(domOk.code, /\bflushSync\b/);
    await withModules(omitExport('react-dom', ['flushSync']), async () => {
      const mod = await import(`${toDataUrl(domOk.code)}#dom-ok`);
      assert.equal(typeof mod.ref(), 'function');
    });
    const domFail = await bundleInline(
      'dom-fail',
      'client.ts',
      `import { flushSync } from 'react-dom';
export const ref = () => flushSync;`,
    );
    await withModules(omitExport('react-dom', ['flushSync']), async () => {
      await expectStale(domFail.code, 'dom-fail', 'react-dom', ['flushSync']);
    });

    // 4h) motion/react: AnimatePresence ignores missing useReducedMotion; using useReducedMotion still throws
    const motionOk = await bundleInline(
      'motion-ok',
      'client.tsx',
      `import { AnimatePresence } from 'motion/react';
export const ref = () => AnimatePresence;`,
    );
    assert.doesNotMatch(motionOk.code, /\buseReducedMotion\b/);
    await withModules(omitExport('motion/react', ['useReducedMotion']), async () => {
      const mod = await import(`${toDataUrl(motionOk.code)}#motion-ok`);
      assert.ok(mod.ref());
    });
    const motionFail = await bundleInline(
      'motion-fail',
      'client.tsx',
      `import { useReducedMotion } from 'motion/react';
export default () => { void useReducedMotion; };`,
    );
    await withModules(omitExport('motion/react', ['useReducedMotion']), async () => {
      await expectStale(motionFail.code, 'motion-fail', 'motion/react', ['useReducedMotion']);
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 5) Fresh host with all exports loads cleanly
  await withModules(createPlatformModules(), async () => {
    const mod = await import(`${toDataUrl(compiled.code)}#fresh-host`);
    assert.ok(mod.ExternalMcpToolsTab, 'fresh host must load ExternalMcpToolsTab');
    assert.equal(typeof mod.default?.apply, 'function');
  });
});

test('KernelClientPluginLoader keeps unaffected minimal plugin active while flagging only plugin that uses missing Select', async () => {
  const bundler = new KernelClientBundler();
  const extCompiled = await bundler.bundle(
    'external-mcp-tools',
    path.join(repoRoot, 'kernel-plugins', 'external-mcp-tools'),
    'client.tsx',
  );
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-stale-control-loader-'));
  try {
    fs.writeFileSync(
      path.join(tmpDir, 'client.tsx'),
      `import { defineClientPlugin, api, useSlice } from 'pi-bot/client';
export default defineClientPlugin({
  apply(ctx) {
    void api;
    void useSlice;
    ctx.slots.registerList('sidebar.section', () => <div>control-ok</div>);
  },
});`,
      'utf8',
    );
    const controlCompiled = await bundler.bundle('minimal-control', tmpDir, 'client.tsx');
    assert.doesNotMatch(controlCompiled.code, /\bSelect\b/);

    const defaultDir = path.join(tmpDir, 'default-control');
    fs.mkdirSync(defaultDir, { recursive: true });
    fs.writeFileSync(
      path.join(defaultDir, 'client.tsx'),
      `import sdk from 'pi-bot/client';
export default sdk.defineClientPlugin({
  apply(ctx) {
    ctx.slots.registerList('sidebar.section', () => <div>default-control-ok</div>);
  },
});`,
      'utf8',
    );
    const defaultControlCompiled = await bundler.bundle('default-control', defaultDir, 'client.tsx');

    const brokenDefaultDir = path.join(tmpDir, 'default-select-broken');
    fs.mkdirSync(brokenDefaultDir, { recursive: true });
    fs.writeFileSync(
      path.join(brokenDefaultDir, 'client.tsx'),
      `import sdk from 'pi-bot/client';
export default sdk.defineClientPlugin({
  apply(ctx) {
    const S = sdk.Select;
    ctx.slots.registerList('sidebar.section', () => <S value="a" onChange={() => {}} options={[]} />);
  },
});`,
      'utf8',
    );
    const brokenDefaultCompiled = await bundler.bundle('default-select-broken', brokenDefaultDir, 'client.tsx');

    const bundlesById: Record<string, string> = {
      'minimal-control': controlCompiled.code,
      'default-control': defaultControlCompiled.code,
      'external-mcp-tools': extCompiled.code,
      'default-select-broken': brokenDefaultCompiled.code,
    };

    const reg = new SlotRegistry();
    const loader = new KernelClientPluginLoader({
      registry: reg,
      installModules: () => {},
      fetcher: async () => ({
        safeMode: false,
        clients: [
          makeClientEntry('minimal-control', `stale-${controlCompiled.hash}`),
          makeClientEntry('default-control', `stale-${defaultControlCompiled.hash}`),
          makeClientEntry('external-mcp-tools', `stale-${extCompiled.hash}`),
          makeClientEntry('default-select-broken', `stale-${brokenDefaultCompiled.hash}`),
        ],
      }),
      importer: async (url: string) => {
        const id = Object.keys(bundlesById).find((key) => url.includes(key))!;
        return import(`${toDataUrl(bundlesById[id]!)}#${encodeURIComponent(url)}`) as any;
      },
      onError: () => {},
    });

    await withModules(makeStaleHostModules(['Select']), async () => {
      await loader.sync();
      const state = loader.getSyncState();
      assert.deepEqual(loader.getActiveIds().sort(), ['default-control', 'minimal-control']);
      assert.deepEqual(
        reg.getList('sidebar.section').map((entry: { pluginId: string }) => entry.pluginId).sort(),
        ['default-control', 'minimal-control'],
      );
      assert.equal(state.failed, true);
      assert.deepEqual([...state.failedIds].sort(), ['default-select-broken', 'external-mcp-tools']);
      assert.equal(state.staleHost, true);
      assert.deepEqual(state.staleHostIds, ['default-select-broken', 'external-mcp-tools']);
      assert.deepEqual(state.staleHostMissingExports, ['pi-bot/client (Select)']);
      loader.disposeAll();
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('KernelClientPluginLoader flags staleHost syncState, unwraps error.cause, and clears after fresh host reload', async () => {
  const bundler = new KernelClientBundler();
  const compiled = await bundler.bundle(
    'external-mcp-tools',
    path.join(repoRoot, 'kernel-plugins', 'external-mcp-tools'),
    'client.tsx',
  );

  // Wrapped error.cause detection
  const inner = Object.assign(new Error('missing Select'), {
    name: STALE_HOST_SHARED_MODULE_ERROR_NAME,
    code: STALE_HOST_SHARED_MODULE_ERROR_CODE,
    specifier: 'pi-bot/client',
    missingExports: ['Select'],
  });
  const wrapped = new Error('import failed', { cause: inner });
  assert.deepEqual(getStaleHostErrorInfo(wrapped), {
    specifier: 'pi-bot/client',
    missingExports: ['Select'],
  });
  assert.equal(isStaleHostError(new Error('unrelated boom')), false);
  assert.equal(getStaleHostErrorInfo(null), null);
  assert.deepEqual(
    getStaleHostErrorInfo(new Error('l1', { cause: new Error('l2', { cause: new Error('l3', { cause: inner }) }) })),
    { specifier: 'pi-bot/client', missingExports: ['Select'] },
  );
  assert.equal(getStaleHostErrorInfo(new Error('str cause', { cause: 'StaleHostSharedModuleError' })), null);
  assert.equal(getStaleHostErrorInfo(new Error('num cause', { cause: 42 })), null);
  const selfCycle = new Error('self') as Error & { cause?: unknown };
  selfCycle.cause = selfCycle;
  assert.equal(getStaleHostErrorInfo(selfCycle), null);
  const cycleA: { cause?: unknown } = {};
  const cycleB: { cause?: unknown } = { cause: cycleA };
  cycleA.cause = cycleB;
  assert.equal(getStaleHostErrorInfo(cycleA), null);
  const staleSelfCycle = Object.assign(new Error('stale self'), inner) as Error & { cause?: unknown };
  staleSelfCycle.cause = staleSelfCycle;
  assert.deepEqual(getStaleHostErrorInfo(staleSelfCycle), { specifier: 'pi-bot/client', missingExports: ['Select'] });
  const throwingCause = Object.defineProperty(new Error('getter boom'), 'cause', {
    get() { throw new Error('cause getter boom'); },
  });
  assert.equal(getStaleHostErrorInfo(throwingCause), null);
  assert.equal(isStaleHostError(throwingCause), false);
  assert.deepEqual(getStaleHostErrorInfo({ code: STALE_HOST_SHARED_MODULE_ERROR_CODE }), {
    specifier: 'pi-bot/client',
    missingExports: [],
  });

  let mode: 'stale' | 'generic' | 'fresh' = 'stale';
  const loggedErrors: Array<{ id: string; err: unknown }> = [];
  const loader = new KernelClientPluginLoader({
    registry: new SlotRegistry(),
    installModules: () => {
      if (mode === 'stale') (globalThis as any).__PI_BOT_MODULES__ = makeStaleHostModules(['Select']);
      else (globalThis as any).__PI_BOT_MODULES__ = createPlatformModules();
    },
    fetcher: async () => ({
      safeMode: false,
      clients: [makeClientEntry('external-mcp-tools', `${mode}-${compiled.hash}`)],
    }),
    importer: async (url: string) => {
      if (mode === 'generic') throw new Error('syntax boom');
      return import(`${toDataUrl(compiled.code)}#${encodeURIComponent(url)}`) as any;
    },
    onError: (id: string, err: unknown) => {
      loggedErrors.push({ id, err });
    },
  });

  await withModules(makeStaleHostModules(['Select']), async () => {
    // 1) Stale host
    await loader.sync();
    const staleState = loader.getSyncState();
    assert.equal(staleState.settled, true);
    assert.equal(staleState.failed, true);
    assert.deepEqual(staleState.failedIds, ['external-mcp-tools']);
    assert.equal(staleState.staleHost, true);
    assert.deepEqual(staleState.staleHostIds, ['external-mcp-tools']);
    assert.deepEqual(staleState.staleHostMissingExports, ['pi-bot/client (Select)']);
    assert.equal(isStaleHostError(loggedErrors[0]?.err), true);

    // 2) Generic non-stale error clears staleHost
    mode = 'generic';
    await loader.sync();
    const genericState = loader.getSyncState();
    assert.equal(genericState.failed, true);
    assert.deepEqual(genericState.failedIds, ['external-mcp-tools']);
    assert.equal(genericState.staleHost, false);
    assert.deepEqual(genericState.staleHostIds, []);
    assert.deepEqual(genericState.staleHostMissingExports, []);

    // 3) Fresh host loads normally and clears failed + staleHost
    mode = 'fresh';
    await loader.sync();
    const freshState = loader.getSyncState();
    assert.equal(freshState.failed, false);
    assert.deepEqual(freshState.failedIds, []);
    assert.equal(freshState.staleHost, false);
    assert.deepEqual(freshState.staleHostIds, []);
    assert.deepEqual(freshState.staleHostMissingExports, []);
    assert.deepEqual(loader.getActiveIds(), ['external-mcp-tools']);
    loader.disposeAll();
  });
});

test('Slot fallback and KernelPluginStaleHostNotice render localized refresh guidance in all 3 locales', async (t) => {
  t.after(() => resetLocaleStateForTests());

  const reg = new SlotRegistry();
  reg.registerList('sidebar.section', () => h('div', null, 'ok'), { pluginId: 'ext-demo' });
  const listRendered = renderComponentTreeWithFakeHooks(() =>
    ListSlot({ name: 'sidebar.section', registry: reg }),
  );
  const boundary = collectElementsOfType(listRendered, ErrorBoundary)[0];
  assert.ok(boundary);

  const staleErr = Object.assign(new Error('Host page is outdated'), {
    name: STALE_HOST_SHARED_MODULE_ERROR_NAME,
    code: STALE_HOST_SHARED_MODULE_ERROR_CODE,
    specifier: 'pi-bot/client',
    missingExports: ['Select'],
  });

  const staleLoader = new KernelClientPluginLoader({
    registry: new SlotRegistry(),
    installModules: () => {},
    fetcher: async () => ({
      safeMode: false,
      clients: [makeClientEntry('ext-demo', 'h1')],
    }),
    importer: async () => {
      throw staleErr;
    },
    onError: () => {},
  });
  await staleLoader.sync();

  const healthyLoader = new KernelClientPluginLoader({
    registry: new SlotRegistry(),
    installModules: () => {},
    fetcher: async () => ({ safeMode: false, clients: [] }),
    importer: async () => ({ default: () => {} }),
    onError: () => {},
  });
  await healthyLoader.sync();

  // Healthy state renders nothing
  assert.equal(await renderUi(h(KernelPluginStaleHostNotice, { variant: 'inline', loader: healthyLoader })), '');

  // Stale state renders persistent localized alert in all 3 locales
  const expectations: Array<[string, RegExp]> = [
    ['zh-Hans', /刷新页面/],
    ['zh-Hant', /重新整理頁面/],
    ['en', /Refresh page/],
  ];
  for (const [locale, pattern] of expectations) {
    setLocalePreference(locale);

    const brokenBoundary = new ErrorBoundary({
      title: boundary.props.title,
      fallback: boundary.props.fallback,
    });
    brokenBoundary.state.hasError = true;
    brokenBoundary.state.error = staleErr;
    const slotHtml = await renderUi(brokenBoundary.render());
    assert.match(slotHtml, /data-plugin-slot-stale-host="ext-demo"/, locale);
    assert.match(slotHtml, /data-plugin-slot-refresh="ext-demo"/, locale);
    assert.match(slotHtml, /pi-bot\/client \(Select\)/, locale);
    assert.match(slotHtml, pattern, locale);

    for (const variant of ['inline', 'floating'] as const) {
      const noticeHtml = await renderUi(
        h(KernelPluginStaleHostNotice, { variant, loader: staleLoader }),
      );
      assert.match(noticeHtml, new RegExp(`data-kernel-plugins-stale-host="${variant}"`), `${locale}:${variant}`);
      assert.match(noticeHtml, /role="alert"/, `${locale}:${variant}`);
      assert.match(noticeHtml, /ext-demo/, `${locale}:${variant}`);
      assert.match(noticeHtml, /pi-bot\/client \(Select\)/, `${locale}:${variant}`);
      assert.match(noticeHtml, pattern, `${locale}:${variant}`);
      if (variant === 'floating') {
        assert.match(noticeHtml, /data-kernel-plugins-stale-host-dismiss/, `${locale}:${variant}`);
      } else {
        assert.doesNotMatch(noticeHtml, /data-kernel-plugins-stale-host-dismiss/, `${locale}:${variant}`);
      }
    }
  }

  // Non-stale Slot error keeps original message without stale-host marker
  const normalBoundary = new ErrorBoundary({
    title: boundary.props.title,
    fallback: boundary.props.fallback,
  });
  normalBoundary.state.hasError = true;
  normalBoundary.state.error = new Error('normal plugin crash');
  const normalHtml = await renderUi(normalBoundary.render());
  assert.match(normalHtml, /data-plugin-slot-error="ext-demo"/);
  assert.doesNotMatch(normalHtml, /data-plugin-slot-stale-host/);
  assert.match(normalHtml, /normal plugin crash/);

  // Ensure React import is sane (sanity check against accidental dual React)
  assert.ok(react());
});

test('KernelClientPluginLoader aggregates partial stale failures deterministically and disposeAll clears them', async () => {
  let flipOrder = false;
  let safeMode = false;
  const makeStaleError = (specifier: string, missingExports: string[]) =>
    Object.assign(new Error(`missing ${missingExports.join(', ')}`), {
      name: STALE_HOST_SHARED_MODULE_ERROR_NAME,
      code: STALE_HOST_SHARED_MODULE_ERROR_CODE,
      specifier,
      missingExports,
    });

  const entriesA = () => [makeClientEntry('z-stale', 'hz'), makeClientEntry('healthy', 'hh'), makeClientEntry('a-stale', 'ha')];
  const entriesB = () => [makeClientEntry('a-stale', 'ha'), makeClientEntry('healthy', 'hh'), makeClientEntry('z-stale', 'hz')];
  const loader = new KernelClientPluginLoader({
    registry: new SlotRegistry(),
    installModules: () => {},
    fetcher: async () => ({
      safeMode,
      clients: safeMode ? [] : (flipOrder ? entriesB() : entriesA()),
    }),
    importer: async (url: string) => {
      if (url.includes('a-stale')) {
        throw new Error('import a-stale failed', { cause: makeStaleError('pi-bot/client', ['Select', 'Button']) });
      }
      if (url.includes('z-stale')) {
        throw makeStaleError('motion/react', ['MotionConfig', 'LayoutGroup']);
      }
      return { default: () => {} };
    },
    onError: () => {},
  });

  await Promise.all([loader.sync(), loader.sync()]);
  const s1 = loader.getSyncState();
  assert.equal(s1.settled, true);
  assert.equal(s1.failed, true);
  assert.deepEqual([...s1.failedIds].sort(), ['a-stale', 'z-stale']);
  assert.equal(s1.staleHost, true);
  assert.deepEqual(s1.staleHostIds, ['a-stale', 'z-stale']);
  assert.deepEqual(s1.staleHostMissingExports, [
    'motion/react (LayoutGroup, MotionConfig)',
    'pi-bot/client (Button, Select)',
  ]);
  assert.deepEqual(loader.getActiveIds(), ['healthy']);

  // Server client ordering changes must not churn staleHostIds / staleHostMissingExports (stable dismiss key)
  flipOrder = true;
  await loader.sync();
  const s2 = loader.getSyncState();
  assert.deepEqual(s2.staleHostIds, s1.staleHostIds);
  assert.deepEqual(s2.staleHostMissingExports, s1.staleHostMissingExports);
  assert.deepEqual(loader.getActiveIds(), ['healthy']);

  // safeMode clears stale state; leaving safeMode re-detects it; disposeAll clears active stale state
  safeMode = true;
  await loader.sync();
  assert.equal(loader.getSyncState().staleHost, false);
  safeMode = false;
  await loader.sync();
  assert.equal(loader.getSyncState().staleHost, true);

  loader.disposeAll();
  const afterDispose = loader.getSyncState();
  assert.equal(afterDispose.staleHost, false);
  assert.deepEqual(afterDispose.staleHostIds, []);
  assert.deepEqual(afterDispose.staleHostMissingExports, []);
  assert.equal(afterDispose.failed, false);
  assert.deepEqual(loader.getActiveIds(), []);
});
