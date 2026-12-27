import assert from 'node:assert/strict';
import test from 'node:test';

import { importWeb } from './helpers/web.js';

const { KernelClientPluginLoader } = await importWeb<any>('plugins/clientLoader');
const { SlotRegistry } = await importWeb<any>('plugins/slotRegistry');
const { CommandRegistry, PanelRegistry } = await importWeb<any>('plugins/workbenchRegistry');
const { ToolLabelsRegistry } = await importWeb<any>('plugins/toolLabelsRegistry');

const DummyIcon = () => null;
const DummyComp = () => null;

function makeDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function makeClientEntry(id: string, hash: string, url = `/api/kernel-plugins/${id}/client.js?h=${hash}`) {
  return {
    id,
    name: id,
    version: '1.0.0',
    clientEntry: 'client.tsx',
    bundleHash: hash,
    bundleUrl: url,
    scope: { scope: 'global' as const },
    config: {},
    botConfigs: {},
  };
}

function installFakeStyleDom(t: test.TestContext) {
  const prevDocument = (globalThis as any).document;
  const prevWindow = (globalThis as any).window;
  const styles: Array<{
    attrs: Record<string, string>;
    textContent: string;
    removed: boolean;
    setAttribute(k: string, v: string): void;
    remove(): void;
  }> = [];

  (globalThis as any).window = {
    location: {
      origin: 'http://localhost:3210',
      href: 'http://localhost:3210/chat',
    },
  };
  (globalThis as any).document = {
    head: {
      appendChild(el: any) {
        if (!styles.includes(el)) styles.push(el);
        return el;
      },
    },
    createElement() {
      return {
        attrs: {} as Record<string, string>,
        textContent: '',
        removed: false,
        setAttribute(k: string, v: string) {
          this.attrs[k] = v;
        },
        remove() {
          this.removed = true;
        },
      };
    },
    querySelectorAll(sel: string) {
      const m = /data-kernel-plugin-css="([^"]+)"/.exec(sel);
      if (!m) return [];
      return styles.filter((s) => !s.removed && s.attrs['data-kernel-plugin-css'] === m[1]);
    },
  };

  t.after(() => {
    if (prevDocument === undefined) delete (globalThis as any).document;
    else (globalThis as any).document = prevDocument;
    if (prevWindow === undefined) delete (globalThis as any).window;
    else (globalThis as any).window = prevWindow;
  });

  return {
    styles,
    liveCssFor(pluginId: string): string[] {
      return styles
        .filter((s) => !s.removed && s.attrs['data-kernel-plugin-css'] === pluginId)
        .map((s) => s.textContent);
    },
  };
}

function makeRegistries() {
  return {
    slots: new SlotRegistry(),
    panels: new PanelRegistry(),
    commands: new CommandRegistry(),
    toolLabels: new ToolLabelsRegistry(),
  };
}

function countAll(regs: ReturnType<typeof makeRegistries>, toolName: string) {
  return {
    slots: regs.slots.getList('message.footer').length,
    panels: regs.panels.list().length,
    commands: regs.commands.list().length,
    toolLabel: regs.toolLabels.get(toolName, 'en'),
  };
}

// ------------------------------------------------------------------ #1115

test('#1115: disposeAll clears all four auto-cleaned registrations and reload registers only once', async () => {
  const regs = makeRegistries();
  const id = 'lifecycle-auto-cleanup';
  const toolName = 'lifecycle_tool';
  let clients = [makeClientEntry(id, 'h1')];

  const loader = new KernelClientPluginLoader({
    registry: regs.slots,
    panelRegistry: regs.panels,
    commandRegistry: regs.commands,
    toolLabelsRegistry: regs.toolLabels,
    installModules: () => {},
    onError: (pluginId: string, err: unknown) => {
      throw new Error(`Unexpected error for ${pluginId}: ${String(err)}`);
    },
    fetcher: async () => ({ safeMode: false, clients }),
    importer: async () => ({
      default(ctx: any) {
        // Deliberately rely on host auto-cleanup (no ctx.effect / no returned disposer).
        ctx.slots.registerList('message.footer', DummyComp, { order: 1 });
        ctx.panels.register({
          id: 'main-panel',
          title: 'Panel',
          icon: DummyIcon,
          component: DummyComp,
        });
        ctx.commands.register({
          id: 'main-cmd',
          label: 'Command',
          run: () => {},
        });
        ctx.toolLabels.register(toolName, { en: 'Tool v1' });
      },
    }),
  });

  // 1. Initial load -> 1 of each
  await loader.sync();
  assert.deepEqual(loader.getActiveIds(), [id]);
  assert.deepEqual(countAll(regs, toolName), {
    slots: 1,
    panels: 1,
    commands: 1,
    toolLabel: 'Tool v1',
  });

  // 2. disposeAll -> 0 of each (regression was 1 -> 1 -> 1 -> 2 for list slots)
  loader.disposeAll();
  assert.deepEqual(loader.getActiveIds(), []);
  assert.deepEqual(countAll(regs, toolName), {
    slots: 0,
    panels: 0,
    commands: 0,
    toolLabel: undefined,
  });

  // 3. Sync empty list -> still 0 of each
  clients = [];
  await loader.sync();
  assert.deepEqual(countAll(regs, toolName), {
    slots: 0,
    panels: 0,
    commands: 0,
    toolLabel: undefined,
  });

  // 4. Reload original plugin -> exactly 1 of each
  clients = [makeClientEntry(id, 'h1')];
  await loader.sync();
  assert.deepEqual(loader.getActiveIds(), [id]);
  assert.deepEqual(countAll(regs, toolName), {
    slots: 1,
    panels: 1,
    commands: 1,
    toolLabel: 'Tool v1',
  });

  // Control: normal sync removal also clears all 4
  clients = [];
  await loader.sync();
  assert.deepEqual(countAll(regs, toolName), {
    slots: 0,
    panels: 0,
    commands: 0,
    toolLabel: undefined,
  });
});

test('#1115: stale generation cleanup and post-await registrations cannot affect newer generation', async () => {
  const regs = makeRegistries();
  const id = 'lifecycle-stale-callback';
  const toolName = 'stale_tool';
  const V1Comp = () => null;
  const V2Comp = () => null;

  for (const shouldThrow of [false, true]) {
    regs.slots.clear();
    regs.panels.clear();
    regs.commands.clear();
    regs.toolLabels.clear();

    const dV1Entered = makeDeferred();
    const dV1Release = makeDeferred();
    let currentHash = 'h1';

    const loader = new KernelClientPluginLoader({
      registry: regs.slots,
      panelRegistry: regs.panels,
      commandRegistry: regs.commands,
      toolLabelsRegistry: regs.toolLabels,
      installModules: () => {},
      onError: () => {},
      fetcher: async () => ({ safeMode: false, clients: [makeClientEntry(id, currentHash)] }),
      importer: async (url: string) => {
        if (url.endsWith('h=h1')) {
          return {
            async default(ctx: any) {
              ctx.slots.registerList('message.footer', V1Comp, { order: 1 });
              ctx.panels.register({
                id: 'shared-panel',
                title: 'Panel v1',
                icon: DummyIcon,
                component: V1Comp,
              });
              ctx.commands.register({
                id: 'shared-cmd',
                label: 'Command v1',
                run: () => {},
              });
              ctx.toolLabels.register(toolName, { en: 'Label v1' });
              dV1Entered.resolve();
              await dV1Release.promise;
              // Late registrations after disposeAll and v2 activation must be ignored.
              ctx.slots.registerList('message.footer', V1Comp, { order: 2 });
              ctx.panels.register({
                id: 'late-panel',
                title: 'Late Panel v1',
                icon: DummyIcon,
                component: V1Comp,
              });
              ctx.commands.register({
                id: 'late-cmd',
                label: 'Late Command v1',
                run: () => {},
              });
              ctx.toolLabels.register(toolName, { en: 'Late Label v1' });
              if (shouldThrow) throw new Error('late v1 error');
            },
          };
        }
        return {
          default(ctx: any) {
            ctx.slots.registerList('message.footer', V2Comp, { order: 1 });
            ctx.panels.register({
              id: 'shared-panel',
              title: 'Panel v2',
              icon: DummyIcon,
              component: V2Comp,
            });
            ctx.commands.register({
              id: 'shared-cmd',
              label: 'Command v2',
              run: () => {},
            });
            ctx.toolLabels.register(toolName, { en: 'Label v2' });
          },
        };
      },
    });

    const p1 = loader.sync();
    await dV1Entered.promise;
    assert.equal(regs.slots.getList('message.footer').length, 1);

    loader.disposeAll();
    assert.deepEqual(countAll(regs, toolName), {
      slots: 0,
      panels: 0,
      commands: 0,
      toolLabel: undefined,
    });

    currentHash = 'h2';
    await loader.sync();
    assert.equal(loader.getActiveHash(id), 'h2');

    // Release stale v1 after v2 is already active.
    dV1Release.resolve();
    await p1;

    assert.equal(loader.getActiveHash(id), 'h2');
    const slotEntries = regs.slots.getList('message.footer');
    assert.equal(slotEntries.length, 1);
    assert.equal(slotEntries[0].component, V2Comp);
    assert.deepEqual(
      regs.panels.list().map((p: any) => p.title),
      ['Panel v2'],
    );
    assert.deepEqual(
      regs.commands.list().map((c: any) => c.label),
      ['Command v2'],
    );
    assert.equal(regs.toolLabels.get(toolName, 'en'), 'Label v2');

    loader.disposeAll();
    assert.deepEqual(countAll(regs, toolName), {
      slots: 0,
      panels: 0,
      commands: 0,
      toolLabel: undefined,
    });
  }
});

test('#1115: direct unscoped pluginId registrations are cleared by disposeAll yet protected across stale cleanup', async () => {
  const regs = makeRegistries();
  const id = 'lifecycle-direct-reg';
  const toolName = 'direct_tool';
  const dV1Entered = makeDeferred();
  const dV1Release = makeDeferred();
  let currentHash = 'h1';

  const loader = new KernelClientPluginLoader({
    registry: regs.slots,
    panelRegistry: regs.panels,
    commandRegistry: regs.commands,
    toolLabelsRegistry: regs.toolLabels,
    installModules: () => {},
    onError: () => {},
    fetcher: async () => ({ safeMode: false, clients: [makeClientEntry(id, currentHash)] }),
    importer: async (url: string) => {
      if (url.endsWith('h=h1')) {
        return {
          async default() {
            regs.slots.registerList('message.footer', DummyComp, { pluginId: id });
            regs.panels.register({ id: 'dp', title: 'Direct v1', icon: DummyIcon, component: DummyComp }, id);
            regs.commands.register({ id: 'dc', label: 'Direct Cmd v1', run: () => {} }, id);
            regs.toolLabels.register(toolName, { en: 'Direct v1' }, id);
            dV1Entered.resolve();
            await dV1Release.promise;
          },
        };
      }
      return {
        default() {
          regs.slots.registerList('message.footer', DummyComp, { pluginId: id });
          regs.panels.register({ id: 'dp', title: 'Direct v2', icon: DummyIcon, component: DummyComp }, id);
          regs.commands.register({ id: 'dc', label: 'Direct Cmd v2', run: () => {} }, id);
          regs.toolLabels.register(toolName, { en: 'Direct v2' }, id);
        },
      };
    },
  });

  const p1 = loader.sync();
  await dV1Entered.promise;
  loader.disposeAll();
  assert.deepEqual(countAll(regs, toolName), {
    slots: 0,
    panels: 0,
    commands: 0,
    toolLabel: undefined,
  });

  currentHash = 'h2';
  await loader.sync();
  dV1Release.resolve();
  await p1;

  assert.deepEqual(countAll(regs, toolName), {
    slots: 1,
    panels: 1,
    commands: 1,
    toolLabel: 'Direct v2',
  });

  // Now disposeAll on the active v2 (direct unscoped registrations) must also clear all 4.
  loader.disposeAll();
  assert.deepEqual(countAll(regs, toolName), {
    slots: 0,
    panels: 0,
    commands: 0,
    toolLabel: undefined,
  });
});

// ------------------------------------------------------------------ #1116

test('#1116: normal load -> disposeAll -> same-URL ESM cache hit restores CSS', async (t) => {
  const dom = installFakeStyleDom(t);
  const id = 'css-ctrl-reload';
  const entry = makeClientEntry(id, 'v1');
  const fullUrl = `http://localhost:3210${entry.bundleUrl}`;
  let evaluated = false;

  const loader = new KernelClientPluginLoader({
    installModules: () => {},
    onError: () => {},
    fetcher: async () => ({ safeMode: false, clients: [entry] }),
    importer: async () => {
      if (!evaluated) {
        evaluated = true;
        globalThis.__PI_BOT_REGISTER_PLUGIN_CSS__?.(id, '.ctrl{color:blue}', fullUrl);
      }
      return { default: () => {} };
    },
  });

  await loader.sync();
  assert.deepEqual(dom.liveCssFor(id), ['.ctrl{color:blue}']);
  loader.disposeAll();
  assert.deepEqual(dom.liveCssFor(id), []);

  await loader.sync();
  assert.deepEqual(loader.getActiveIds(), [id]);
  assert.deepEqual(dom.liveCssFor(id), ['.ctrl{color:blue}']);
  loader.disposeAll();
  assert.deepEqual(dom.liveCssFor(id), []);
});

test('#1116: interrupted first import finishing after disposeAll recovers CSS on same-URL reload', async (t) => {
  const dom = installFakeStyleDom(t);
  const id = 'css-interrupted-same-url';
  const entry = makeClientEntry(id, 'v1');
  const fullUrl = `http://localhost:3210${entry.bundleUrl}`;
  const dEntered = makeDeferred();
  const dFinish = makeDeferred();
  let evaluated = false;

  const loader = new KernelClientPluginLoader({
    installModules: () => {},
    onError: () => {},
    fetcher: async () => ({ safeMode: false, clients: [entry] }),
    importer: async () => {
      if (!evaluated) {
        evaluated = true;
        dEntered.resolve();
        await dFinish.promise;
        globalThis.__PI_BOT_REGISTER_PLUGIN_CSS__?.(id, '.int-1{color:red}', fullUrl);
        globalThis.__PI_BOT_REGISTER_PLUGIN_CSS__?.(id, '.int-2{margin:0}', fullUrl);
      }
      return { default: () => {} };
    },
  });

  const p0 = loader.sync();
  await dEntered.promise;
  loader.disposeAll();

  // First import completes while no active capture exists: must NOT mount stale CSS.
  dFinish.resolve();
  await p0;
  assert.deepEqual(loader.getActiveIds(), []);
  assert.deepEqual(dom.liveCssFor(id), []);

  // Reload same URL hitting browser ESM module cache (top-level CSS does not re-execute).
  await loader.sync();
  assert.deepEqual(loader.getActiveIds(), [id]);
  assert.deepEqual(dom.liveCssFor(id), ['.int-1{color:red}', '.int-2{margin:0}']);

  // Second disposeAll + reload stays stable with no duplication.
  loader.disposeAll();
  assert.deepEqual(dom.liveCssFor(id), []);
  await loader.sync();
  assert.deepEqual(dom.liveCssFor(id), ['.int-1{color:red}', '.int-2{margin:0}']);
  loader.disposeAll();
});

test('#1116: chunk emitted before disposeAll and chunk emitted after disposeAll both recover on same-URL reload', async (t) => {
  const dom = installFakeStyleDom(t);
  const id = 'css-split-await';
  const entry = makeClientEntry(id, 'v1');
  const fullUrl = `http://localhost:3210${entry.bundleUrl}`;
  const dFirstChunk = makeDeferred();
  const dFinish = makeDeferred();
  let modulePromise: Promise<{ default: () => void }> | null = null;

  const loader = new KernelClientPluginLoader({
    installModules: () => {},
    onError: () => {},
    fetcher: async () => ({ safeMode: false, clients: [entry] }),
    importer: () => {
      if (!modulePromise) {
        modulePromise = (async () => {
          globalThis.__PI_BOT_REGISTER_PLUGIN_CSS__?.(id, '.split-1{display:block}', fullUrl);
          dFirstChunk.resolve();
          await dFinish.promise;
          globalThis.__PI_BOT_REGISTER_PLUGIN_CSS__?.(id, '.split-2{padding:4px}', fullUrl);
          return { default: () => {} };
        })();
      }
      return modulePromise;
    },
  });

  const p0 = loader.sync();
  await dFirstChunk.promise;
  assert.deepEqual(dom.liveCssFor(id), ['.split-1{display:block}']);

  loader.disposeAll();
  assert.deepEqual(dom.liveCssFor(id), []);

  // Second chunk finishes after disposeAll() (before p1 enters importer), then p1 joins the settled module.
  dFinish.resolve();
  await p0;
  assert.deepEqual(dom.liveCssFor(id), []);

  await loader.sync();

  assert.deepEqual(loader.getActiveIds(), [id]);
  assert.deepEqual(dom.liveCssFor(id), ['.split-1{display:block}', '.split-2{padding:4px}']);
  loader.disposeAll();
  assert.deepEqual(dom.liveCssFor(id), []);
});

test('#1116: same-URL reload started before interrupted import evaluates captures CSS once', async (t) => {
  const dom = installFakeStyleDom(t);
  const id = 'css-dedup-inflight';
  const entry = makeClientEntry(id, 'v1');
  const fullUrl = `http://localhost:3210${entry.bundleUrl}`;
  const dEntered = makeDeferred();
  const dSecondImport = makeDeferred();
  const dRelease = makeDeferred();
  let modulePromise: Promise<{ default: () => void }> | null = null;
  let importCalls = 0;
  let evalCount = 0;

  const loader = new KernelClientPluginLoader({
    installModules: () => {},
    onError: () => {},
    fetcher: async () => ({ safeMode: false, clients: [entry] }),
    importer: () => {
      importCalls += 1;
      if (importCalls === 2) dSecondImport.resolve();
      if (!modulePromise) {
        modulePromise = (async () => {
          dEntered.resolve();
          await dRelease.promise;
          evalCount += 1;
          globalThis.__PI_BOT_REGISTER_PLUGIN_CSS__?.(id, '.dedup{display:grid}', fullUrl);
          return { default: () => {} };
        })();
      }
      return modulePromise;
    },
  });

  const p0 = loader.sync();
  await dEntered.promise;
  loader.disposeAll();

  const p1 = loader.sync();
  await dSecondImport.promise;
  dRelease.resolve();
  await Promise.all([p0, p1]);

  assert.equal(evalCount, 1);
  assert.deepEqual(loader.getActiveIds(), [id]);
  assert.deepEqual(dom.liveCssFor(id), ['.dedup{display:grid}']);
  loader.disposeAll();
  assert.deepEqual(dom.liveCssFor(id), []);
});

test('#1116: overlapping v1 and v2 keep only v2 CSS regardless of finish order and isolate URL caches', async (t) => {
  const dom = installFakeStyleDom(t);

  for (const v1FinishesFirst of [true, false]) {
    dom.styles.length = 0;
    const id = v1FinishesFirst ? 'css-overlap-v1-first' : 'css-overlap-v2-first';
    const v1 = makeClientEntry(id, 'v1');
    const v2 = makeClientEntry(id, 'v2');
    const v1Full = `http://localhost:3210${v1.bundleUrl}`;
    const v2Full = `http://localhost:3210${v2.bundleUrl}`;

    let current = v1;
    const dV1Entered = makeDeferred();
    const dV1Finish = makeDeferred();
    const dV2Entered = makeDeferred();
    const dV2Finish = makeDeferred();
    const evaluated = new Set<string>();

    const loader = new KernelClientPluginLoader({
      installModules: () => {},
      onError: () => {},
      fetcher: async () => ({ safeMode: false, clients: [current] }),
      importer: async (url: string) => {
        if (!evaluated.has(url)) {
          evaluated.add(url);
          if (url === v1.bundleUrl) {
            dV1Entered.resolve();
            await dV1Finish.promise;
            globalThis.__PI_BOT_REGISTER_PLUGIN_CSS__?.(id, '.v1{color:red}', v1Full);
          } else {
            dV2Entered.resolve();
            await dV2Finish.promise;
            globalThis.__PI_BOT_REGISTER_PLUGIN_CSS__?.(id, '.v2{color:green}', v2Full);
          }
        }
        return { default: () => {} };
      },
    });

    const p1 = loader.sync();
    await dV1Entered.promise;

    loader.disposeAll();
    current = v2;
    const p2 = loader.sync();
    await dV2Entered.promise;

    if (v1FinishesFirst) {
      dV1Finish.resolve();
      await p1;
      assert.deepEqual(dom.liveCssFor(id), [], 'stale v1 CSS must not mount while v2 capture is active');
      dV2Finish.resolve();
      await p2;
    } else {
      dV2Finish.resolve();
      await p2;
      assert.deepEqual(dom.liveCssFor(id), ['.v2{color:green}']);
      dV1Finish.resolve();
      await p1;
    }

    assert.deepEqual(loader.getActiveIds(), [id]);
    assert.equal(loader.getActiveHash(id), 'v2');
    assert.deepEqual(dom.liveCssFor(id), ['.v2{color:green}']);

    // Reload v2 from ESM cache -> still only v2 CSS.
    loader.disposeAll();
    assert.deepEqual(dom.liveCssFor(id), []);
    await loader.sync();
    assert.deepEqual(dom.liveCssFor(id), ['.v2{color:green}']);

    // Roll back to v1 from ESM cache -> recovers v1 CSS cleanly without mixing v2.
    loader.disposeAll();
    current = v1;
    await loader.sync();
    assert.equal(loader.getActiveHash(id), 'v1');
    assert.deepEqual(dom.liveCssFor(id), ['.v1{color:red}']);

    loader.disposeAll();
    assert.deepEqual(dom.liveCssFor(id), []);
  }
});

test('#1116: unrequested sourceUrl and late 2-arg CSS calls never enter DOM or cache', async (t) => {
  const dom = installFakeStyleDom(t);
  const id = 'css-reject-forged-late';
  const entry = makeClientEntry(id, 'v1');
  const fullUrl = `http://localhost:3210${entry.bundleUrl}`;
  const dEntered = makeDeferred();
  const dFinish = makeDeferred();
  let evaluated = false;

  const loader = new KernelClientPluginLoader({
    installModules: () => {},
    onError: () => {},
    fetcher: async () => ({ safeMode: false, clients: [entry] }),
    importer: async () => {
      if (!evaluated) {
        evaluated = true;
        dEntered.resolve();
        await dFinish.promise;
        globalThis.__PI_BOT_REGISTER_PLUGIN_CSS__?.(
          id,
          '.forged-origin{color:pink}',
          `https://evil.example${entry.bundleUrl}`,
        );
        globalThis.__PI_BOT_REGISTER_PLUGIN_CSS__?.(
          id,
          '.forged-path{color:brown}',
          'http://localhost:3210/api/kernel-plugins/other/client.js?h=v1',
        );
        globalThis.__PI_BOT_REGISTER_PLUGIN_CSS__?.(id, '.late-2arg{color:orange}');
        globalThis.__PI_BOT_REGISTER_PLUGIN_CSS__?.(id, '.legit-v1{color:teal}', fullUrl);
      }
      return { default: () => {} };
    },
  });

  const p0 = loader.sync();
  await dEntered.promise;
  loader.disposeAll();
  dFinish.resolve();
  await p0;
  assert.deepEqual(dom.liveCssFor(id), []);

  await loader.sync();
  assert.deepEqual(dom.liveCssFor(id), ['.legit-v1{color:teal}']);
  loader.disposeAll();
});

test('#1150: immediate same-URL reload mid-split preserves both CSS chunks in order without duplication', async (t) => {
  const dom = installFakeStyleDom(t);

  for (const oldReturnsFirst of [false, true]) {
    dom.styles.length = 0;
    const regs = makeRegistries();
    const id = oldReturnsFirst ? 'css-split-immediate-old-first' : 'css-split-immediate-new-first';
    const entry = makeClientEntry(id, 'v1');
    const fullUrl = `http://localhost:3210${entry.bundleUrl}`;
    const dFirstChunk = makeDeferred();
    const dSecondImport = makeDeferred();
    const dFinish = makeDeferred();
    const dNewReturn = makeDeferred();
    let modulePromise: Promise<{ default: (ctx: any) => void }> | null = null;
    let importCalls = 0;
    let evalCount = 0;

    const loader = new KernelClientPluginLoader({
      registry: regs.slots,
      panelRegistry: regs.panels,
      commandRegistry: regs.commands,
      toolLabelsRegistry: regs.toolLabels,
      installModules: () => {},
      onError: (pluginId: string, err: unknown) => {
        throw new Error(`Unexpected error for ${pluginId}: ${String(err)}`);
      },
      fetcher: async () => ({ safeMode: false, clients: [entry] }),
      importer: () => {
        importCalls += 1;
        const callNo = importCalls;
        if (callNo === 2) dSecondImport.resolve();
        if (!modulePromise) {
          modulePromise = (async () => {
            evalCount += 1;
            globalThis.__PI_BOT_REGISTER_PLUGIN_CSS__?.(id, '.split-a{color:red}', fullUrl);
            dFirstChunk.resolve();
            await dFinish.promise;
            globalThis.__PI_BOT_REGISTER_PLUGIN_CSS__?.(id, '.split-b{padding:4px}', fullUrl);
            return {
              default(ctx: any) {
                ctx.slots.registerList('message.footer', DummyComp, { order: 1 });
              },
            };
          })();
        }
        if (oldReturnsFirst && callNo === 2) {
          return modulePromise.then(async (mod) => {
            await dNewReturn.promise;
            return mod;
          });
        }
        return modulePromise;
      },
    });

    const p0 = loader.sync();
    await dFirstChunk.promise;
    assert.deepEqual(dom.liveCssFor(id), ['.split-a{color:red}']);

    // Interrupt after the first chunk mounts and immediately reload the same URL before the old import finishes.
    loader.disposeAll();
    assert.deepEqual(dom.liveCssFor(id), []);
    const p1 = loader.sync();
    await dSecondImport.promise;

    dFinish.resolve();
    if (oldReturnsFirst) {
      await p0;
      dNewReturn.resolve();
    }
    await Promise.all([p0, p1]);

    assert.equal(evalCount, 1);
    assert.deepEqual(loader.getActiveIds(), [id]);
    assert.equal(regs.slots.getList('message.footer').length, 1);
    assert.deepEqual(dom.liveCssFor(id), ['.split-a{color:red}', '.split-b{padding:4px}']);

    // Next reload from ESM cache keeps both chunks in original order without duplication.
    loader.disposeAll();
    assert.deepEqual(dom.liveCssFor(id), []);
    await loader.sync();
    assert.deepEqual(loader.getActiveIds(), [id]);
    assert.equal(regs.slots.getList('message.footer').length, 1);
    assert.deepEqual(dom.liveCssFor(id), ['.split-a{color:red}', '.split-b{padding:4px}']);

    loader.disposeAll();
    assert.deepEqual(dom.liveCssFor(id), []);
  }
});

test('#1150: three-segment split across two immediate reloads and synthetic re-evaluation stay ordered and deduplicated', async (t) => {
  const dom = installFakeStyleDom(t);
  const regs = makeRegistries();
  const id = 'css-split-three-seg';
  const entry = makeClientEntry(id, 'v1');
  const fullUrl = `http://localhost:3210${entry.bundleUrl}`;
  const dSeg1 = makeDeferred();
  const dSeg2 = makeDeferred();
  const dImport2 = makeDeferred();
  const dImport3 = makeDeferred();
  const dRelease1 = makeDeferred();
  const dRelease2 = makeDeferred();
  let modulePromise: Promise<{ default: (ctx: any) => void }> | null = null;
  let importCalls = 0;
  let forceReeval = false;

  const loader = new KernelClientPluginLoader({
    registry: regs.slots,
    panelRegistry: regs.panels,
    commandRegistry: regs.commands,
    toolLabelsRegistry: regs.toolLabels,
    installModules: () => {},
    onError: (pluginId: string, err: unknown) => {
      throw new Error(`Unexpected error for ${pluginId}: ${String(err)}`);
    },
    fetcher: async () => ({ safeMode: false, clients: [entry] }),
    importer: () => {
      importCalls += 1;
      if (importCalls === 2) dImport2.resolve();
      if (importCalls === 3) dImport3.resolve();
      if (forceReeval) {
        return (async () => {
          globalThis.__PI_BOT_REGISTER_PLUGIN_CSS__?.(id, '.seg-1{margin:1px}', fullUrl);
          globalThis.__PI_BOT_REGISTER_PLUGIN_CSS__?.(id, '.seg-2{margin:2px}', fullUrl);
          globalThis.__PI_BOT_REGISTER_PLUGIN_CSS__?.(id, '.seg-3{margin:3px}', fullUrl);
          return {
            default(ctx: any) {
              ctx.slots.registerList('message.footer', DummyComp, { order: 1 });
            },
          };
        })();
      }
      if (!modulePromise) {
        modulePromise = (async () => {
          globalThis.__PI_BOT_REGISTER_PLUGIN_CSS__?.(id, '.seg-1{margin:1px}', fullUrl);
          dSeg1.resolve();
          await dRelease1.promise;
          globalThis.__PI_BOT_REGISTER_PLUGIN_CSS__?.(id, '.seg-2{margin:2px}', fullUrl);
          dSeg2.resolve();
          await dRelease2.promise;
          globalThis.__PI_BOT_REGISTER_PLUGIN_CSS__?.(id, '.seg-3{margin:3px}', fullUrl);
          return {
            default(ctx: any) {
              ctx.slots.registerList('message.footer', DummyComp, { order: 1 });
            },
          };
        })();
      }
      return modulePromise;
    },
  });

  const p0 = loader.sync();
  await dSeg1.promise;
  loader.disposeAll();
  const p1 = loader.sync();
  await dImport2.promise;
  dRelease1.resolve();
  await dSeg2.promise;
  loader.disposeAll();
  const p2 = loader.sync();
  await dImport3.promise;
  dRelease2.resolve();
  await Promise.all([p0, p1, p2]);

  assert.deepEqual(loader.getActiveIds(), [id]);
  assert.equal(regs.slots.getList('message.footer').length, 1);
  assert.deepEqual(dom.liveCssFor(id), ['.seg-1{margin:1px}', '.seg-2{margin:2px}', '.seg-3{margin:3px}']);

  // Reload from ESM cache.
  loader.disposeAll();
  await loader.sync();
  assert.deepEqual(dom.liveCssFor(id), ['.seg-1{margin:1px}', '.seg-2{margin:2px}', '.seg-3{margin:3px}']);

  // Synthetic full re-evaluation after cache is committed must replace rather than duplicate.
  forceReeval = true;
  loader.disposeAll();
  await loader.sync();
  assert.deepEqual(dom.liveCssFor(id), ['.seg-1{margin:1px}', '.seg-2{margin:2px}', '.seg-3{margin:3px}']);
  loader.disposeAll();
});

test('#1136: interrupted 2-arg CSS recovers in order without duplication on same-URL reload', async (t) => {
  const dom = installFakeStyleDom(t);

  await t.test('stale interrupted load settles before same-URL ESM cache-hit reload', async () => {
    dom.styles.length = 0;
    const id = 'css-2arg-interrupted-seq';
    const entry = makeClientEntry(id, 'v1');
    const dFirstChunks = makeDeferred();
    const dFinish = makeDeferred();
    let evalCount = 0;
    let modulePromise: Promise<{ default: () => void }> | null = null;

    const loader = new KernelClientPluginLoader({
      installModules: () => {},
      onError: (pluginId: string, err: unknown) => {
        throw new Error(`Unexpected error for ${pluginId}: ${String(err)}`);
      },
      fetcher: async () => ({ safeMode: false, clients: [entry] }),
      importer: () => {
        if (!modulePromise) {
          modulePromise = (async () => {
            evalCount += 1;
            globalThis.__PI_BOT_REGISTER_PLUGIN_CSS__?.(id, '.two-arg-1{color:red}');
            globalThis.__PI_BOT_REGISTER_PLUGIN_CSS__?.(id, '.two-arg-2{margin:0}');
            dFirstChunks.resolve();
            await dFinish.promise;
            return { default: () => {} };
          })();
        }
        return modulePromise;
      },
    });

    const p0 = loader.sync();
    await dFirstChunks.promise;
    assert.deepEqual(dom.liveCssFor(id), ['.two-arg-1{color:red}', '.two-arg-2{margin:0}']);

    // Interrupt while p0 is in-flight so isCurrentLoad() turns false, then let p0 settle stale.
    loader.disposeAll();
    assert.deepEqual(dom.liveCssFor(id), []);
    dFinish.resolve();
    await p0;
    assert.deepEqual(loader.getActiveIds(), []);
    assert.deepEqual(dom.liveCssFor(id), []);

    // Same-URL reload hits ESM cache: both 2-arg chunks must recover in order without duplication.
    await loader.sync();
    assert.equal(evalCount, 1);
    assert.deepEqual(loader.getActiveIds(), [id]);
    assert.deepEqual(dom.liveCssFor(id), ['.two-arg-1{color:red}', '.two-arg-2{margin:0}']);

    // Subsequent disposeAll + reload stays ordered and deduplicated.
    loader.disposeAll();
    assert.deepEqual(dom.liveCssFor(id), []);
    await loader.sync();
    assert.equal(evalCount, 1);
    assert.deepEqual(dom.liveCssFor(id), ['.two-arg-1{color:red}', '.two-arg-2{margin:0}']);
    loader.disposeAll();
  });

  await t.test('immediate same-URL reload mid-split merges flushed 2-arg prefix ahead of new chunks', async () => {
    for (const oldReturnsFirst of [false, true]) {
      dom.styles.length = 0;
      const regs = makeRegistries();
      const id = oldReturnsFirst ? 'css-2arg-split-old-first' : 'css-2arg-split-new-first';
      const entry = makeClientEntry(id, 'v1');
      const dFirstChunk = makeDeferred();
      const dSecondImport = makeDeferred();
      const dFinish = makeDeferred();
      const dNewReturn = makeDeferred();
      let modulePromise: Promise<{ default: (ctx: any) => void }> | null = null;
      let importCalls = 0;
      let evalCount = 0;

      const loader = new KernelClientPluginLoader({
        registry: regs.slots,
        panelRegistry: regs.panels,
        commandRegistry: regs.commands,
        toolLabelsRegistry: regs.toolLabels,
        installModules: () => {},
        onError: (pluginId: string, err: unknown) => {
          throw new Error(`Unexpected error for ${pluginId}: ${String(err)}`);
        },
        fetcher: async () => ({ safeMode: false, clients: [entry] }),
        importer: () => {
          importCalls += 1;
          const callNo = importCalls;
          if (callNo === 2) dSecondImport.resolve();
          if (!modulePromise) {
            modulePromise = (async () => {
              evalCount += 1;
              globalThis.__PI_BOT_REGISTER_PLUGIN_CSS__?.(id, '.two-arg-a{color:red}');
              dFirstChunk.resolve();
              await dFinish.promise;
              globalThis.__PI_BOT_REGISTER_PLUGIN_CSS__?.(id, '.two-arg-b{padding:4px}');
              return {
                default(ctx: any) {
                  ctx.slots.registerList('message.footer', DummyComp, { order: 1 });
                },
              };
            })();
          }
          if (oldReturnsFirst && callNo === 2) {
            return modulePromise.then(async (mod) => {
              await dNewReturn.promise;
              return mod;
            });
          }
          return modulePromise;
        },
      });

      const p0 = loader.sync();
      await dFirstChunk.promise;
      assert.deepEqual(dom.liveCssFor(id), ['.two-arg-a{color:red}']);

      loader.disposeAll();
      assert.deepEqual(dom.liveCssFor(id), []);
      const p1 = loader.sync();
      await dSecondImport.promise;

      dFinish.resolve();
      if (oldReturnsFirst) {
        await p0;
        dNewReturn.resolve();
      }
      await Promise.all([p0, p1]);

      assert.equal(evalCount, 1);
      assert.deepEqual(loader.getActiveIds(), [id]);
      assert.equal(regs.slots.getList('message.footer').length, 1);
      assert.deepEqual(dom.liveCssFor(id), ['.two-arg-a{color:red}', '.two-arg-b{padding:4px}']);

      loader.disposeAll();
      assert.deepEqual(dom.liveCssFor(id), []);
      await loader.sync();
      assert.equal(evalCount, 1);
      assert.deepEqual(dom.liveCssFor(id), ['.two-arg-a{color:red}', '.two-arg-b{padding:4px}']);
      loader.disposeAll();
    }
  });
});
