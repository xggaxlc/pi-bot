import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { DEFAULT_SKIN_PRESET } from '../kernel-plugins/app-skins/prefs.js';
import { THEME_IDS, createThemePacks, buildOneThemePack } from '../kernel-plugins/app-skins/skins/packs.js';
import { minifySkinCss } from '../kernel-plugins/app-skins/skins/structureCss.js';
import { importWeb } from './helpers/web.js';

type SyncState = {
  settled: boolean;
  safeMode: boolean;
  failed: boolean;
  failedIds: readonly string[];
  clientIds: readonly string[];
  clientConfigs: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  syncing: boolean;
  seq: number;
};

interface BootSplashModule {
  BOOT_SPLASH_ID: string;
  BOOT_SPLASH_STYLE_ID: string;
  BOOT_SPLASH_MAX_WAIT_MS: number;
  DEFAULT_APP_SKIN_PRESET: string;
  APP_SKINS_PRESET_IDS: readonly string[];
  resolveBootThemeTarget: (
    storage?: Pick<Storage, 'getItem'> | null,
    getStoredPreset?: () => string,
    syncState?: SyncState | null,
  ) => { preset: string; explicit: boolean; source: string };
  resolveTargetBootPreset: (
    storage?: Pick<Storage, 'getItem'> | null,
    getStoredPreset?: () => string,
    syncState?: SyncState | null,
  ) => string;
  createBootSplashController: (deps?: Record<string, unknown>) => {
    startTimer: () => void;
    evaluate: (state: { bootstrapping: boolean; authRequired: boolean; bootstrapError: string | null; hasBots: boolean }) => void;
    isDone: () => boolean;
    dispose: () => void;
  };
}

interface ClientLoaderModule {
  KernelClientPluginLoader: new (deps?: Record<string, unknown>) => {
    getSyncState: () => SyncState;
    subscribeSyncState: (listener: () => void) => () => void;
    getActiveIds: () => string[];
    sync: () => Promise<void>;
    disposeAll: () => void;
  };
}

function makeDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeSyncState(overrides: Partial<SyncState> = {}): SyncState {
  return {
    settled: false,
    safeMode: false,
    failed: false,
    failedIds: [],
    clientIds: [],
    clientConfigs: {},
    syncing: false,
    seq: 0,
    ...overrides,
  };
}

function makeStorage(entries: Record<string, string>) {
  const map = new Map(Object.entries(entries));
  return {
    map,
    getItem: (k: string) => (map.has(k) ? map.get(k)! : null),
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
    removeItem: (k: string) => {
      map.delete(k);
    },
  };
}

function createSplashDomFixture() {
  const removed: string[] = [];
  const classes = new Set<string>();
  const elements = new Map<string, any>();
  const splashEl = {
    id: 'pibot-boot-splash',
    classList: {
      add: (cls: string) => classes.add(cls),
      has: (cls: string) => classes.has(cls),
    },
    parentNode: {
      removeChild: () => {
        removed.push('splash');
        elements.delete('pibot-boot-splash');
      },
    },
  };
  const styleEl = {
    id: 'pibot-boot-splash-style',
    parentNode: {
      removeChild: () => {
        removed.push('style');
        elements.delete('pibot-boot-splash-style');
      },
    },
  };
  elements.set('pibot-boot-splash', splashEl);
  elements.set('pibot-boot-splash-style', styleEl);
  const doc = {
    getElementById: (id: string) => elements.get(id) ?? null,
  };
  return { doc, elements, removed, classes };
}

function createManualTimers() {
  let now = 0;
  let nextId = 1;
  const timers = new Map<number, { cb: () => void; due: number; ms: number; cleared: boolean }>();
  const rafs: Array<() => void> = [];
  return {
    timers,
    rafs,
    get now() {
      return now;
    },
    setTimeoutFn: (cb: () => void, ms: number) => {
      const id = nextId++;
      timers.set(id, { cb, due: now + ms, ms, cleared: false });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeoutFn: (id: ReturnType<typeof setTimeout>) => {
      const rec = timers.get(id as unknown as number);
      if (rec) rec.cleared = true;
    },
    raf: (cb: () => void) => {
      rafs.push(cb);
    },
    flushNextRaf() {
      const fn = rafs.shift();
      if (fn) fn();
    },
    advanceBy(deltaMs: number) {
      const target = now + deltaMs;
      while (true) {
        let earliest: { cb: () => void; due: number; ms: number; cleared: boolean } | null = null;
        for (const rec of timers.values()) {
          if (!rec.cleared && rec.due <= target && (!earliest || rec.due < earliest.due)) {
            earliest = rec;
          }
        }
        if (!earliest) break;
        now = earliest.due;
        earliest.cleared = true;
        earliest.cb();
      }
      now = target;
    },
  };
}

test('minifySkinCss preserves CSS semantics including comments, url(), parens, @scope/@starting-style, and idempotence', () => {
  const sample = `
    /* header comment */
    html[data-theme-preset="x"] .prose :where(p, li) > :not(pre) > code {
      color: var(--text-primary);
      border-radius: calc(var(--radius-md) - 2px);
      width: calc(10px + 20px);
      border: 1px /*c*/ solid var(--border-subtle);
      content: "a : b ; { c }";
    }
    @media (max-width: 767px) and (orientation: landscape) {
      html[data-theme-preset="x"] div.max-w-\\[min\\(85\\%\\,600px\\)\\] {
        background: color-mix(in srgb, var(--bg-sidebar) 90%, transparent);
      }
    }
  `;
  const min = minifySkinCss(sample);
  assert.ok(min.includes('.prose :where(p,li)>:not(pre)>code'), `descendant space before :where must remain: ${min}`);
  assert.ok(min.includes('calc(var(--radius-md) - 2px)'), `calc subtraction spacing must remain: ${min}`);
  assert.ok(min.includes('calc(10px + 20px)'), `calc addition spacing must remain: ${min}`);
  assert.ok(min.includes('1px solid var(--border-subtle)'), `surrounding spaces around comment must remain: ${min}`);
  assert.ok(min.includes('content:"a : b ; { c }"'), `string literal must stay verbatim: ${min}`);
  assert.ok(min.includes('@media (max-width: 767px) and (orientation: landscape)'), `media query spacing must remain: ${min}`);
  assert.ok(min.includes('div.max-w-\\[min\\(85\\%\\,600px\\)\\]'), `escaped Tailwind characters must remain: ${min}`);
  assert.ok(min.includes('color-mix(in srgb,var(--bg-sidebar) 90%,transparent)'), `color-mix spaces must remain valid: ${min}`);
  assert.ok(!min.includes(';}'), 'trailing semicolon before } should be stripped');
  assert.ok(!min.includes(':root[data-theme-preset='), 'must not expand html[ to :root[');
  assert.equal(minifySkinCss(min), min, 'minifySkinCss must be idempotent');

  // Exact regression cases reported in review:
  const edgeCases: Array<[string, string]> = [
    ['div/*x*/.cls{color:red}', 'div.cls{color:red}'],
    ['div /*x*/ .cls{color:red}', 'div .cls{color:red}'],
    [':not/*x*/(.a){color:red}', ':not(.a){color:red}'],
    ['.a{font:16/*x*/px}', '.a{font:16px}'],
    [
      '.a{background:url(data:image/svg+xml;utf8,a/*b);color:blue}',
      '.a{background:url(data:image/svg+xml;utf8,a/*b);color:blue}',
    ],
    [
      '.a{background:url(data:image/svg+xml;utf8,a{b;c:d;});color:blue}',
      '.a{background:url(data:image/svg+xml;utf8,a{b;c:d;});color:blue}',
    ],
    [
      '.a{background:URL("a)b/*c{d;}");color:blue}',
      '.a{background:URL("a)b/*c{d;}");color:blue}',
    ],
    [
      '.a{background:url(foo\\)bar/*x*/);color:blue}',
      '.a{background:url(foo\\)bar/*x*/);color:blue}',
    ],
    [
      '.a{--fn:(a { b; c: d; });color:blue;}',
      '.a{--fn:(a { b; c: d; });color:blue}',
    ],
    [
      '@scope (.card) to (.footer) { div .child { color: red; } }',
      '@scope (.card) to (.footer){div .child{color:red}}',
    ],
    [
      '@starting-style { div .box { opacity: 0; } }',
      '@starting-style{div .box{opacity:0}}',
    ],
    [
      '@future-unknown (.x) { div .y { color: green; } }',
      '@future-unknown (.x){div .y{color:green}}',
    ],
    [
      '.a{filter:my-url(1 /*x*/ 2);}',
      '.a{filter:my-url(1 2)}',
    ],
  ];
  for (const [input, expected] of edgeCases) {
    const actual = minifySkinCss(input);
    assert.equal(actual, expected, `minifySkinCss(${input})`);
    assert.equal(minifySkinCss(actual), actual, `idempotence for ${input}`);
  }
});

test('all 8 app-skins packs and customized override emit idempotent minified CSS under 32KB', () => {
  const packs = createThemePacks();
  assert.equal(packs.length, 8);
  for (const pack of packs) {
    assert.equal('bootCss' in pack, false, `${pack.id}: ThemePack must not include legacy bootCss`);
    const css = pack.css ?? '';
    const bytes = Buffer.byteLength(css, 'utf8');
    assert.ok(bytes > 10_000 && bytes < 32 * 1024, `${pack.id}: expected minified CSS < 32KB, got ${bytes}`);
    assert.equal(minifySkinCss(css), css, `${pack.id}: minified CSS must be idempotent`);
  }
  const baseIm = buildOneThemePack('imessage');
  const customizedIm = buildOneThemePack('imessage', {
    accent: 'purple',
    iconSurface: 'mono-hairline',
    iconShape: 'circle',
  });
  assert.equal(customizedIm.css, baseIm.css, 'imessage accent/icon overrides must not alter structural CSS');
  assert.equal(minifySkinCss(customizedIm.css ?? ''), customizedIm.css);
});

test('resolveBootThemeTarget distinguishes explicit base from fresh-install default and aligns with app-skins', async () => {
  const {
    DEFAULT_APP_SKIN_PRESET,
    APP_SKINS_PRESET_IDS,
    resolveBootThemeTarget,
    resolveTargetBootPreset,
  } = await importWeb<BootSplashModule>('app/bootSplash');

  // Guard constant alignment between host bootSplash and dynamic app-skins plugin.
  assert.equal(DEFAULT_APP_SKIN_PRESET, DEFAULT_SKIN_PRESET);
  assert.deepEqual([...APP_SKINS_PRESET_IDS], ['base', ...THEME_IDS]);

  // Explicit base wins over stale prefs, snapshot, and server defaultSkin.
  const explicitBase = resolveBootThemeTarget(
    makeStorage({
      'pibot:theme-preset': 'base',
      'pibot:app-skins:prefs': JSON.stringify({ preset: 'imessage' }),
      'pibot:skin-boot': JSON.stringify({ skin: 'imessage' }),
    }),
    () => 'base',
    makeSyncState({ clientConfigs: { 'app-skins': { defaultSkin: 'macos' } } }),
  );
  assert.deepEqual(explicitBase, { preset: 'base', explicit: true, source: 'theme-preset' });

  // Explicit prefs preset wins when pibot:theme-preset is missing.
  const fromPrefs = resolveBootThemeTarget(
    makeStorage({ 'pibot:app-skins:prefs': JSON.stringify({ preset: 'linear' }) }),
    () => 'base',
  );
  assert.deepEqual(fromPrefs, { preset: 'linear', explicit: true, source: 'app-skins-prefs' });

  // Non-base boot snapshot is respected (non-explicit) when prefs & theme-preset are missing.
  assert.deepEqual(
    resolveBootThemeTarget(makeStorage({ 'pibot:skin-boot': JSON.stringify({ skin: 'macos' }) }), () => 'base'),
    { preset: 'macos', explicit: false, source: 'boot-snapshot' },
  );

  // Empty localStorage or stale skin:'base' snapshot falls back to app-skins default ('imessage'), NOT 'base'.
  assert.deepEqual(
    resolveBootThemeTarget(makeStorage({}), () => 'base'),
    { preset: 'imessage', explicit: false, source: 'app-skins-default' },
  );
  assert.deepEqual(
    resolveBootThemeTarget(makeStorage({ 'pibot:skin-boot': JSON.stringify({ skin: 'base' }) }), () => 'base'),
    { preset: 'imessage', explicit: false, source: 'app-skins-default' },
  );

  // Server config.defaultSkin overrides default 'imessage' when valid, and invalid values fall back to 'imessage'.
  assert.equal(
    resolveTargetBootPreset(
      makeStorage({}),
      () => 'base',
      makeSyncState({ clientConfigs: { 'app-skins': { defaultSkin: 'macos' } } }),
    ),
    'macos',
  );
  assert.equal(
    resolveTargetBootPreset(
      makeStorage({}),
      () => 'base',
      makeSyncState({ clientConfigs: { 'app-skins': { defaultSkin: 'base' } } }),
    ),
    'base',
  );
  assert.equal(
    resolveTargetBootPreset(
      makeStorage({}),
      () => 'base',
      makeSyncState({ clientConfigs: { 'app-skins': { defaultSkin: 'bogus-id' } } }),
    ),
    'imessage',
  );
});

test('bootSplash P1/P2-1/P3-4: first install, custom defaultSkin, disabled plugin, safeMode, failure, and timeout', async () => {
  const { createBootSplashController, BOOT_SPLASH_MAX_WAIT_MS } = await importWeb<BootSplashModule>('app/bootSplash');
  assert.equal(BOOT_SPLASH_MAX_WAIT_MS, 3000);

  // Scenario 1: Fresh install (empty localStorage) + parallel loader + bootstrap completes before app-skins registers imessage
  {
    const fx = createSplashDomFixture();
    const timers = createManualTimers();
    const store = makeStorage({});
    const packs = new Map<string, { id: string }>();
    const packSubs = new Set<() => void>();
    const reasons: string[] = [];
    const fetch1 = makeDeferred<{ safeMode: boolean; clients: any[] }>();
    const import1 = makeDeferred<any>();
    const { KernelClientPluginLoader } = await importWeb<ClientLoaderModule>('plugins/clientLoader');
    const loader = new KernelClientPluginLoader({
      fetcher: () => fetch1.promise,
      importer: () => import1.promise,
      installModules: () => {},
      onError: () => {},
    });

    const ctrl = createBootSplashController({
      doc: fx.doc,
      storage: store,
      fadeMs: 120,
      getStoredPreset: () => store.getItem('pibot:theme-preset') ?? 'base',
      getThemePack: (id: string) => packs.get(id),
      subscribeThemePacks: (fn: () => void) => {
        packSubs.add(fn);
        return () => packSubs.delete(fn);
      },
      getSyncState: () => loader.getSyncState(),
      subscribeSyncState: (fn: () => void) => loader.subscribeSyncState(fn),
      onDismiss: (r: string) => reasons.push(r),
      raf: timers.raf,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
    });

    // Starts in parallel while bootstrapping is still true.
    const syncPromise = loader.sync();
    ctrl.evaluate({ bootstrapping: true, authRequired: false, bootstrapError: null, hasBots: false });
    assert.equal(ctrl.isDone(), false);

    // Bootstrap finishes at t=50ms while /clients is still pending: splash MUST stay up (never dismiss as 'base').
    ctrl.evaluate({ bootstrapping: false, authRequired: false, bootstrapError: null, hasBots: true });
    assert.equal(ctrl.isDone(), false, 'fresh install must not dismiss as base while sync is pending');

    fetch1.resolve({
      safeMode: false,
      clients: [{ id: 'app-skins', name: 'Skins', version: '1', clientEntry: 'c.js', bundleHash: 'h1', bundleUrl: '/a.js', scope: { scope: 'global' }, config: {}, botConfigs: {} }],
    });
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(ctrl.isDone(), false, 'must stay up while app-skins bundle is downloading');

    import1.resolve({
      apply: () => {
        packs.set('imessage', { id: 'imessage' });
        store.setItem('pibot:theme-preset', 'imessage');
        packSubs.forEach((fn) => fn());
      },
    });
    await syncPromise;

    assert.equal(ctrl.isDone(), true);
    assert.deepEqual(reasons, ['theme-ready']);
    assert.equal(store.getItem('pibot:theme-preset'), 'imessage');
    assert.equal(fx.elements.has('pibot-boot-splash'), true, 'still visible during 2 rAFs');
    timers.flushNextRaf();
    assert.equal(fx.elements.has('pibot-boot-splash'), true);
    timers.flushNextRaf();
    assert.equal(fx.classes.has('is-hiding'), true);
    timers.advanceBy(120);
    assert.equal(fx.elements.has('pibot-boot-splash'), false);
  }

  // Scenario 2: Fresh install with admin config.defaultSkin = 'macos' waits for 'macos' (not 'imessage')
  {
    const fx = createSplashDomFixture();
    const timers = createManualTimers();
    const packs = new Map<string, { id: string }>();
    const packSubs = new Set<() => void>();
    const syncSubs = new Set<() => void>();
    const reasons: string[] = [];
    let syncState = makeSyncState({ syncing: true });

    const ctrl = createBootSplashController({
      doc: fx.doc,
      storage: makeStorage({}),
      fadeMs: 0,
      getStoredPreset: () => 'base',
      getThemePack: (id: string) => packs.get(id),
      subscribeThemePacks: (fn: () => void) => {
        packSubs.add(fn);
        return () => packSubs.delete(fn);
      },
      getSyncState: () => syncState,
      subscribeSyncState: (fn: () => void) => {
        syncSubs.add(fn);
        return () => syncSubs.delete(fn);
      },
      onDismiss: (r: string) => reasons.push(r),
      raf: timers.raf,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
    });

    ctrl.evaluate({ bootstrapping: false, authRequired: false, bootstrapError: null, hasBots: true });
    assert.equal(ctrl.isDone(), false);

    // /clients returns defaultSkin: 'macos'
    syncState = makeSyncState({
      syncing: true,
      clientIds: ['app-skins'],
      clientConfigs: { 'app-skins': { defaultSkin: 'macos' } },
      seq: 1,
    });
    syncSubs.forEach((fn) => fn());
    assert.equal(ctrl.isDone(), false);

    // Registering imessage alone must NOT dismiss when defaultSkin is 'macos'.
    packs.set('imessage', { id: 'imessage' });
    packSubs.forEach((fn) => fn());
    assert.equal(ctrl.isDone(), false, 'must wait for configured defaultSkin macos');

    packs.set('macos', { id: 'macos' });
    packSubs.forEach((fn) => fn());
    assert.equal(ctrl.isDone(), true);
    assert.deepEqual(reasons, ['theme-ready']);
  }

  // Scenario 3: Fresh install with server disabling app-skins settles cleanly to base before dismissing
  {
    const fx = createSplashDomFixture();
    const timers = createManualTimers();
    const syncSubs = new Set<() => void>();
    const events: string[] = [];
    let syncState = makeSyncState({ syncing: true });

    const ctrl = createBootSplashController({
      doc: fx.doc,
      storage: makeStorage({}),
      fadeMs: 0,
      getStoredPreset: () => 'base',
      getThemePack: () => undefined,
      subscribeThemePacks: () => () => {},
      getSyncState: () => syncState,
      subscribeSyncState: (fn: () => void) => {
        syncSubs.add(fn);
        return () => syncSubs.delete(fn);
      },
      settleThemeFallback: () => events.push('fallback-settled'),
      onDismiss: (r: string) => events.push(`dismiss:${r}`),
      raf: timers.raf,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
    });

    ctrl.evaluate({ bootstrapping: false, authRequired: false, bootstrapError: null, hasBots: true });
    assert.equal(ctrl.isDone(), false);

    syncState = makeSyncState({ settled: true, syncing: false, clientIds: [], clientConfigs: {}, seq: 1 });
    syncSubs.forEach((fn) => fn());
    assert.equal(ctrl.isDone(), true);
    assert.deepEqual(events, ['fallback-settled', 'dismiss:sync-settled-missing']);
    timers.flushNextRaf();
    timers.flushNextRaf();
    assert.equal(fx.elements.has('pibot-boot-splash'), false);
  }

  // Scenario 4: safeMode / load failure / timeout / bootstrap-error settle fallback BEFORE revealing (and zero change after >3s)
  for (const mode of ['safe-mode', 'sync-settled-missing', 'timeout', 'bootstrap-error'] as const) {
    const fx = createSplashDomFixture();
    const timers = createManualTimers();
    const events: string[] = [];
    const warnings: string[] = [];
    const syncState =
      mode === 'safe-mode'
        ? makeSyncState({ settled: true, safeMode: true, syncing: false, seq: 1 })
        : mode === 'sync-settled-missing'
          ? makeSyncState({ settled: true, failed: true, failedIds: ['app-skins'], syncing: false, seq: 1 })
          : makeSyncState({ syncing: true });

    const ctrl = createBootSplashController({
      doc: fx.doc,
      storage: makeStorage({ 'pibot:theme-preset': 'imessage' }),
      maxWaitMs: 3000,
      fadeMs: 0,
      getStoredPreset: () => 'imessage',
      getThemePack: () => undefined,
      subscribeThemePacks: () => () => {},
      getSyncState: () => syncState,
      subscribeSyncState: () => () => {},
      settleThemeFallback: () => events.push('fallback-settled'),
      onDismiss: (r: string) => events.push(`dismiss:${r}`),
      raf: timers.raf,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
      warn: (msg: string) => warnings.push(msg),
    });

    if (mode === 'timeout') {
      ctrl.startTimer();
      timers.advanceBy(3000);
      assert.equal(warnings.length, 1);
      assert.equal(fx.elements.has('pibot-boot-splash'), false);
    } else if (mode === 'bootstrap-error') {
      ctrl.evaluate({ bootstrapping: false, authRequired: false, bootstrapError: 'boom', hasBots: false });
      assert.equal(fx.elements.has('pibot-boot-splash'), false);
    } else {
      ctrl.evaluate({ bootstrapping: false, authRequired: false, bootstrapError: null, hasBots: true });
      assert.equal(fx.elements.has('pibot-boot-splash'), true, 'waits 2 rAFs before reveal');
      assert.deepEqual(events, ['fallback-settled', `dismiss:${mode}`], 'fallback must settle synchronously before rAF');
      timers.flushNextRaf();
      timers.flushNextRaf();
      assert.equal(fx.elements.has('pibot-boot-splash'), false);
    }
    assert.deepEqual(events, ['fallback-settled', `dismiss:${mode}`]);
    timers.advanceBy(5000);
    assert.deepEqual(events, ['fallback-settled', `dismiss:${mode}`], 'nothing must re-fire after >3s');
  }

  // Scenario 5: explicit base releases immediately after bootstrap without waiting for sync
  {
    const fx = createSplashDomFixture();
    const timers = createManualTimers();
    const reasons: string[] = [];
    const ctrl = createBootSplashController({
      doc: fx.doc,
      storage: makeStorage({ 'pibot:theme-preset': 'base' }),
      fadeMs: 0,
      getThemePack: () => undefined,
      subscribeThemePacks: () => () => {},
      getSyncState: () => makeSyncState({ syncing: true }),
      subscribeSyncState: () => () => {},
      onDismiss: (r: string) => reasons.push(r),
      raf: timers.raf,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
    });
    ctrl.evaluate({ bootstrapping: true, authRequired: false, bootstrapError: null, hasBots: false });
    assert.equal(ctrl.isDone(), false);
    ctrl.evaluate({ bootstrapping: false, authRequired: false, bootstrapError: null, hasBots: true });
    assert.equal(ctrl.isDone(), true);
    assert.deepEqual(reasons, ['base']);
    timers.flushNextRaf();
    timers.flushNextRaf();
    assert.equal(fx.elements.has('pibot-boot-splash'), false);
  }

  // Scenario 6: authRequired releases immediately so login is never blocked
  {
    const fx = createSplashDomFixture();
    const timers = createManualTimers();
    const reasons: string[] = [];
    const ctrl = createBootSplashController({
      doc: fx.doc,
      storage: makeStorage({ 'pibot:theme-preset': 'imessage' }),
      getThemePack: () => undefined,
      subscribeThemePacks: () => () => {},
      getSyncState: () => makeSyncState({ syncing: true }),
      subscribeSyncState: () => () => {},
      onDismiss: (r: string) => reasons.push(r),
      raf: timers.raf,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
    });
    ctrl.evaluate({ bootstrapping: true, authRequired: true, bootstrapError: null, hasBots: false });
    assert.equal(ctrl.isDone(), true);
    assert.deepEqual(reasons, ['auth-required']);
    assert.equal(fx.elements.has('pibot-boot-splash'), false);
  }
});

test('KernelClientPluginLoader syncState: safeMode, fetch error, pendingResync continuity, disposeAll interruption, and loadPlugin failures', async () => {
  const { KernelClientPluginLoader } = await importWeb<ClientLoaderModule>('plugins/clientLoader');

  // 1. safeMode and fetch error
  const safeLoader = new KernelClientPluginLoader({
    fetcher: async () => ({ safeMode: true, clients: [] }),
    onError: () => {},
  });
  await safeLoader.sync();
  assert.equal(safeLoader.getSyncState().settled, true);
  assert.equal(safeLoader.getSyncState().safeMode, true);
  assert.equal(safeLoader.getSyncState().failed, false);
  assert.deepEqual(safeLoader.getSyncState().failedIds, []);
  assert.equal(safeLoader.getSyncState().syncing, false);

  const failLoader = new KernelClientPluginLoader({
    fetcher: async () => {
      throw new Error('network down');
    },
    onError: () => {},
  });
  await failLoader.sync();
  assert.equal(failLoader.getSyncState().settled, true);
  assert.equal(failLoader.getSyncState().failed, true);
  assert.equal(failLoader.getSyncState().syncing, false);

  // 2. Back-to-back sync() (pendingResync): NEVER emits { settled: true, syncing: false } between pass 1 and pass 2
  {
    const d1 = makeDeferred<{ safeMode: boolean; clients: any[] }>();
    const d2 = makeDeferred<{ safeMode: boolean; clients: any[] }>();
    let fetchCount = 0;
    const snapshots: Array<{ settled: boolean; syncing: boolean; clientIds: readonly string[] }> = [];
    const loader = new KernelClientPluginLoader({
      fetcher: () => {
        fetchCount += 1;
        return fetchCount === 1 ? d1.promise : d2.promise;
      },
      installModules: () => {},
      onError: () => {},
    });
    loader.subscribeSyncState(() => {
      const s = loader.getSyncState();
      snapshots.push({ settled: s.settled, syncing: s.syncing, clientIds: [...s.clientIds] });
    });

    const p1 = loader.sync();
    const p2 = loader.sync();
    assert.equal(p1, p2, 'same-generation concurrent sync shares loop promise');

    d1.resolve({ safeMode: false, clients: [] });
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(fetchCount, 2, 'second pass should have started');
    assert.equal(loader.getSyncState().syncing, true, 'must remain syncing while pass 2 is in flight');
    assert.equal(loader.getSyncState().settled, false, 'must not settle between pass 1 and pass 2');

    d2.resolve({ safeMode: false, clients: [] });
    await p1;
    assert.equal(loader.getSyncState().syncing, false);
    assert.equal(loader.getSyncState().settled, true);
    const premature = snapshots.slice(0, -1).filter((s) => s.settled && !s.syncing);
    assert.equal(premature.length, 0, `no premature terminal state allowed: ${JSON.stringify(snapshots)}`);
  }

  // 3. disposeAll() while fetch is in flight, followed immediately by new sync()
  {
    const oldFetch = makeDeferred<{ safeMode: boolean; clients: any[] }>();
    const newFetch = makeDeferred<{ safeMode: boolean; clients: any[] }>();
    let count = 0;
    const loader = new KernelClientPluginLoader({
      fetcher: () => {
        count += 1;
        return count === 1 ? oldFetch.promise : newFetch.promise;
      },
      importer: async () => ({ apply: () => {} }),
      installModules: () => {},
      onError: () => {},
    });

    const oldPromise = loader.sync();
    assert.equal(count, 1);
    assert.equal(loader.getSyncState().syncing, true);

    loader.disposeAll();
    assert.equal(loader.getSyncState().syncing, false);
    assert.equal(loader.getSyncState().settled, false);
    assert.deepEqual(loader.getSyncState().clientIds, []);
    assert.deepEqual(loader.getSyncState().clientConfigs, {});

    const newPromise = loader.sync();
    assert.notEqual(newPromise, oldPromise, 'must not reuse stale-generation inFlight promise after disposeAll()');
    assert.equal(count, 2, 'must immediately issue new fetch');
    assert.equal(loader.getSyncState().syncing, true);
    assert.equal(loader.getSyncState().settled, false);

    // Resolve NEW fetch first with plugin 'fresh-p'
    newFetch.resolve({
      safeMode: false,
      clients: [{ id: 'fresh-p', name: 'Fresh', version: '1', clientEntry: 'c.js', bundleHash: 'h1', bundleUrl: '/fresh.js', scope: { scope: 'global' }, config: { k: 1 }, botConfigs: {} }],
    });
    await newPromise;
    assert.equal(loader.getSyncState().settled, true);
    assert.equal(loader.getSyncState().syncing, false);
    assert.deepEqual(loader.getSyncState().clientIds, ['fresh-p']);
    assert.equal(loader.getSyncState().clientConfigs['fresh-p']?.k, 1);

    // Late OLD fetch arrives with stale plugin 'stale-p' — must be ignored cleanly
    oldFetch.resolve({
      safeMode: false,
      clients: [{ id: 'stale-p', name: 'Stale', version: '1', clientEntry: 'c.js', bundleHash: 'h0', bundleUrl: '/stale.js', scope: { scope: 'global' }, config: {}, botConfigs: {} }],
    });
    await oldPromise;
    assert.deepEqual(loader.getSyncState().clientIds, ['fresh-p'], 'late old generation must not clobber new state');
    assert.deepEqual(loader.getActiveIds(), ['fresh-p']);
  }

  // 4. loadPlugin import failure, missing apply, and apply throw set failed=true and failedIds
  {
    const mkEntry = (id: string, url: string) => ({
      id,
      name: id,
      version: '1',
      clientEntry: 'c.js',
      bundleHash: 'h1',
      bundleUrl: url,
      scope: { scope: 'global' },
      config: {},
      botConfigs: {},
    });
    const loader = new KernelClientPluginLoader({
      fetcher: async () => ({
        safeMode: false,
        clients: [
          mkEntry('bad-import', '/bad-import.js'),
          mkEntry('no-apply', '/no-apply.js'),
          mkEntry('throw-apply', '/throw-apply.js'),
          mkEntry('good', '/good.js'),
        ],
      }),
      importer: async (url: string) => {
        if (url === '/bad-import.js') throw new Error('404');
        if (url === '/no-apply.js') return {} as any;
        if (url === '/throw-apply.js') {
          return {
            apply: () => {
              throw new Error('boom');
            },
          };
        }
        return { apply: () => {} };
      },
      installModules: () => {},
      onError: () => {},
    });
    await loader.sync();
    assert.equal(loader.getSyncState().settled, true);
    assert.equal(loader.getSyncState().failed, true);
    assert.deepEqual(loader.getSyncState().failedIds, ['bad-import', 'no-apply', 'throw-apply']);
    assert.deepEqual(loader.getActiveIds(), ['good']);
  }
});

test('settleThemeFallbackNow and explicit base keep data-skin-motion="off" across live DOM and cold boot snapshot', async () => {
  const prevWindow = (globalThis as any).window;
  const prevDocument = (globalThis as any).document;
  const prevBootVars = (globalThis as any).__PI_BOT_BOOT_VARS__;

  const themeRuntime = await importWeb<{
    settleThemeFallbackNow: () => void;
    applyThemeToDocument: (mode: 'light' | 'dark' | 'auto', systemDark?: boolean, opts?: { unregisteredGraceMs?: number }) => boolean;
    setStoredThemePreset: (preset: string) => void;
  }>('lib/theme/runtime');

  const store = new Map<string, string>([
    ['pibot:theme', 'light'],
    ['pibot:theme-preset', 'missing-pack'],
    [
      'pibot:skin-boot',
      JSON.stringify({
        v: 1,
        skin: 'missing-pack',
        light: { '--bg-canvas': '#abcdef' },
        dark: { '--bg-canvas': '#123456' },
        dataAttrs: {
          'data-theme-preset': 'missing-pack',
          'data-skin-bubble': 'on',
          'data-skin-glass': 'on',
          'data-skin-mobile-full': '1',
          'data-skin-motion': 'ios',
        },
        css: ':root[data-theme-preset="missing-pack"] body { color: red; }',
      }),
    ],
  ]);

  const dataset: Record<string, string> = {
    themePreset: 'missing-pack',
    skinBubble: 'on',
    skinGlass: 'on',
    skinMobileFull: '1',
    skinMotion: 'ios',
    skinFontScale: '110',
  };
  const styleProps = new Map<string, string>();
  const elements: Array<{
    id: string;
    textContent: string;
    attrs: Record<string, string>;
    parentNode: { removeChild: (el: any) => void } | null;
    setAttribute: (k: string, v: string) => void;
    getAttribute: (k: string) => string | null;
  }> = [];

  const root = {
    dataset,
    style: {
      colorScheme: '',
      setProperty: (k: string, v: string) => styleProps.set(k, v),
      removeProperty: (k: string) => styleProps.delete(k),
      getPropertyValue: (k: string) => styleProps.get(k) ?? '',
    },
    classList: { toggle: () => false, contains: () => false },
    setAttribute: (k: string, v: string) => {
      if (k.startsWith('data-')) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_m, ch) => ch.toUpperCase());
        dataset[camel] = v;
      }
    },
    removeAttribute: (k: string) => {
      if (k.startsWith('data-')) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_m, ch) => ch.toUpperCase());
        delete dataset[camel];
      }
    },
    getAttributeNames: () =>
      Object.keys(dataset).map((key) => `data-${key.replace(/[A-Z]/g, (ch) => `-${ch.toLowerCase()}`)}`),
  };

  const doc = {
    documentElement: root,
    head: {
      appendChild: (el: any) => {
        el.parentNode = {
          removeChild: (child: any) => {
            const idx = elements.indexOf(child);
            if (idx >= 0) elements.splice(idx, 1);
          },
        };
        elements.push(el);
        return el;
      },
    },
    createElement: () => {
      const el = {
        id: '',
        textContent: '',
        attrs: {} as Record<string, string>,
        parentNode: null as { removeChild: (child: any) => void } | null,
        setAttribute(k: string, v: string) {
          el.attrs[k] = v;
          if (k === 'id') el.id = v;
        },
        getAttribute(k: string) {
          return k in el.attrs ? el.attrs[k]! : null;
        },
      };
      return el;
    },
    getElementById: (id: string) => elements.find((el) => el.id === id) ?? null,
    querySelector: (sel: string) => {
      if (sel === 'meta[name="theme-color"]') return { setAttribute: () => {} };
      return null;
    },
    querySelectorAll: () => [],
  };

  const win = {
    localStorage: {
      getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
      setItem: (k: string, v: string) => { store.set(k, String(v)); },
      removeItem: (k: string) => { store.delete(k); },
    },
    matchMedia: () => ({ matches: false }),
    addEventListener: () => {},
    removeEventListener: () => {},
  };

  (globalThis as any).__PI_BOT_BOOT_VARS__ = ['--bg-canvas'];
  (globalThis as any).window = win;
  (globalThis as any).document = doc;

  try {
    themeRuntime.settleThemeFallbackNow();
    assert.equal(dataset.themePreset, 'base');
    assert.equal(dataset.skinMotion, 'off');
    assert.equal(dataset.skinBubble, undefined);
    assert.equal(dataset.skinGlass, undefined);
    assert.equal(dataset.skinMobileFull, undefined);
    assert.equal(dataset.skinFontScale, undefined);

    const fallbackSnap = JSON.parse(store.get('pibot:skin-boot')!);
    assert.equal(fallbackSnap.skin, 'base');
    assert.equal(fallbackSnap.dataAttrs?.['data-skin-motion'], 'off');

    // Re-applying after fallback settled must preserve data-skin-motion="off".
    themeRuntime.applyThemeToDocument('light', false, { unregisteredGraceMs: 20 });
    assert.equal(dataset.themePreset, 'base');
    assert.equal(dataset.skinMotion, 'off');
    assert.equal(dataset.skinBubble, undefined);

    // Cold boot inline script from web/index.html must restore data-skin-motion="off" from the fallback snapshot.
    const indexHtml = fs.readFileSync(path.resolve(process.cwd(), 'web/index.html'), 'utf8');
    const scriptMatch = indexHtml.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(scriptMatch, 'web/index.html must contain inline boot script');
    const bootAttrs: Record<string, string> = {};
    const bootRoot = {
      dataset: {} as Record<string, string>,
      classList: { toggle: () => {} },
      style: { colorScheme: '', setProperty: () => {} },
      setAttribute: (k: string, v: string) => { bootAttrs[k] = v; },
    };
    const bootDoc = {
      documentElement: bootRoot,
      head: { appendChild: () => {} },
      createElement: () => ({ id: '', textContent: '' }),
      querySelector: () => ({ setAttribute: () => {} }),
      getElementsByTagName: () => [],
    };
    const bootStore = new Map(store);
    const bootLocalStorage = {
      getItem: (k: string) => (bootStore.has(k) ? bootStore.get(k)! : null),
      setItem: (k: string, v: string) => { bootStore.set(k, String(v)); },
    };
    const bootFn = new Function('window', 'document', 'localStorage', 'navigator', scriptMatch[1]!);
    bootFn({ matchMedia: () => ({ matches: false }) }, bootDoc, bootLocalStorage, { languages: ['zh-CN'] });
    assert.equal(bootAttrs['data-skin-motion'], 'off');

    // Explicit base preset snapshot must also carry data-skin-motion="off".
    store.set('pibot:theme-preset', 'base');
    themeRuntime.applyThemeToDocument('light', false);
    const explicitBaseSnap = JSON.parse(store.get('pibot:skin-boot')!);
    assert.equal(explicitBaseSnap.skin, 'base');
    assert.equal(explicitBaseSnap.dataAttrs?.['data-skin-motion'], 'off');
  } finally {
    themeRuntime.setStoredThemePreset('base');
    (globalThis as any).window = prevWindow;
    (globalThis as any).document = prevDocument;
    if (prevBootVars === undefined) delete (globalThis as any).__PI_BOT_BOOT_VARS__;
    else (globalThis as any).__PI_BOT_BOOT_VARS__ = prevBootVars;
  }
});

function createStorageDeniedWindow() {
  const win: Record<string, unknown> = {
    matchMedia: () => ({ matches: false }),
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  const throwDenied = () => {
    throw new DOMException('denied', 'SecurityError');
  };
  Object.defineProperty(win, 'localStorage', { get: throwDenied, configurable: true });
  Object.defineProperty(win, 'sessionStorage', { get: throwDenied, configurable: true });
  return win;
}

function createThemeResetFixture() {
  const store = new Map<string, string>();
  const styleMap = new Map<string, string>();
  const dataset: Record<string, string> = {};
  const root = {
    dataset,
    classList: { toggle: () => {} },
    style: {
      colorScheme: '',
      setProperty: (k: string, v: string) => { styleMap.set(k, v); },
      removeProperty: (k: string) => { styleMap.delete(k); },
    },
    getAttributeNames: () => [],
    removeAttribute: () => {},
    setAttribute: () => {},
  };
  const doc = {
    documentElement: root,
    head: { appendChild: () => {} },
    querySelector: () => null,
    querySelectorAll: () => [],
    getElementById: () => null,
  };
  const win = {
    localStorage: {
      getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
      setItem: (k: string, v: string) => { store.set(k, String(v)); },
      removeItem: (k: string) => { store.delete(k); },
    },
    matchMedia: () => ({ matches: false }),
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  return { win, doc, dataset };
}

test('resolveBootThemeTarget: localStorage 属性 getter 抛 SecurityError 或 getStoredPreset 抛错时安全回退', async () => {
  const { resolveBootThemeTarget } = await importWeb<BootSplashModule>('app/bootSplash');
  const prevWindow = (globalThis as any).window;
  (globalThis as any).window = createStorageDeniedWindow();
  try {
    assert.deepEqual(resolveBootThemeTarget(), {
      preset: 'imessage',
      explicit: false,
      source: 'app-skins-default',
    });
    assert.deepEqual(
      resolveBootThemeTarget(
        undefined,
        undefined,
        makeSyncState({ clientConfigs: { 'app-skins': { defaultSkin: 'macos' } } }),
      ),
      { preset: 'macos', explicit: false, source: 'server-default' },
    );
    assert.deepEqual(
      resolveBootThemeTarget(undefined, () => {
        throw new DOMException('denied', 'SecurityError');
      }),
      { preset: 'imessage', explicit: false, source: 'app-skins-default' },
    );
  } finally {
    (globalThis as any).window = prevWindow;
  }
});

test('bootSplash: localStorage 属性 getter 抛 SecurityError 时冷启动序列不中断且 authRequired 可立即移除遮罩', async () => {
  const i18n = await importWeb<{
    getActiveLocale: () => string;
    applyLocaleToDocument: (locale: string) => void;
  }>('lib/i18n');
  const theme = await importWeb<{
    getStoredTheme: () => string;
    applyThemeToDocument: (mode: string) => boolean;
    setStoredTheme: (mode: string) => boolean;
    setStoredThemePreset: (preset: string) => void;
  }>('lib/theme');
  const { createBootSplashController } = await importWeb<BootSplashModule>('app/bootSplash');

  const prevWindow = (globalThis as any).window;
  const prevDocument = (globalThis as any).document;
  const prevBootVars = (globalThis as any).__PI_BOT_BOOT_VARS__;
  const themeFx = createThemeResetFixture();
  const splashFx = createSplashDomFixture();
  const timers = createManualTimers();
  const reasons: string[] = [];

  (globalThis as any).window = createStorageDeniedWindow();
  (globalThis as any).document = {
    ...themeFx.doc,
    getElementById: splashFx.doc.getElementById,
  };
  try {
    assert.doesNotThrow(() => {
      i18n.applyLocaleToDocument(i18n.getActiveLocale());
      theme.applyThemeToDocument(theme.getStoredTheme());
    });
    assert.equal(themeFx.dataset.theme, 'auto');
    assert.equal(themeFx.dataset.themePreset, 'base');

    const ctrl = createBootSplashController({
      doc: splashFx.doc,
      win: (globalThis as any).window,
      maxWaitMs: 3000,
      fadeMs: 0,
      subscribeThemePacks: () => () => {},
      getSyncState: () => makeSyncState({ syncing: true }),
      subscribeSyncState: () => () => {},
      onDismiss: (r: string) => reasons.push(r),
      raf: timers.raf,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
    });
    ctrl.startTimer();
    ctrl.evaluate({ bootstrapping: false, authRequired: true, bootstrapError: null, hasBots: false });
    assert.equal(ctrl.isDone(), true);
    assert.deepEqual(reasons, ['auth-required']);
    assert.equal(splashFx.elements.has('pibot-boot-splash'), false);
    assert.equal(splashFx.elements.has('pibot-boot-splash-style'), false);
  } finally {
    (globalThis as any).window = themeFx.win;
    (globalThis as any).document = themeFx.doc;
    theme.setStoredTheme('auto');
    theme.setStoredThemePreset('base');
    (globalThis as any).window = prevWindow;
    (globalThis as any).document = prevDocument;
    if (prevBootVars === undefined) delete (globalThis as any).__PI_BOT_BOOT_VARS__;
    else (globalThis as any).__PI_BOT_BOOT_VARS__ = prevBootVars;
  }
});

test('bootSplash: localStorage 属性 getter 抛 SecurityError 时超时仍会移除遮罩（含 fallback 依赖异常兜底）', async () => {
  const theme = await importWeb<{
    setStoredTheme: (mode: string) => boolean;
    setStoredThemePreset: (preset: string) => void;
  }>('lib/theme');
  const { createBootSplashController } = await importWeb<BootSplashModule>('app/bootSplash');

  const prevWindow = (globalThis as any).window;
  const prevDocument = (globalThis as any).document;
  const prevBootVars = (globalThis as any).__PI_BOT_BOOT_VARS__;
  const themeFx = createThemeResetFixture();

  (globalThis as any).window = createStorageDeniedWindow();
  (globalThis as any).document = themeFx.doc;
  try {
    // 1. 注入 spy：确认走完 fallback-settled + dismiss:timeout 并移除遮罩。
    {
      const fx = createSplashDomFixture();
      const timers = createManualTimers();
      const events: string[] = [];
      const warnings: string[] = [];
      const ctrl = createBootSplashController({
        doc: fx.doc,
        win: (globalThis as any).window,
        maxWaitMs: 3000,
        fadeMs: 0,
        getThemePack: () => undefined,
        subscribeThemePacks: () => () => {},
        getSyncState: () => makeSyncState({ syncing: true }),
        subscribeSyncState: () => () => {},
        settleThemeFallback: () => events.push('fallback-settled'),
        onDismiss: (r: string) => events.push(`dismiss:${r}`),
        raf: timers.raf,
        setTimeoutFn: timers.setTimeoutFn,
        clearTimeoutFn: timers.clearTimeoutFn,
        warn: (msg: string) => warnings.push(msg),
      });
      ctrl.startTimer();
      assert.doesNotThrow(() => timers.advanceBy(3000));
      assert.equal(ctrl.isDone(), true);
      assert.equal(warnings.length, 1);
      assert.deepEqual(events, ['fallback-settled', 'dismiss:timeout']);
      assert.equal(fx.elements.has('pibot-boot-splash'), false);
      assert.equal(fx.elements.has('pibot-boot-splash-style'), false);
    }

    // 2. 使用真实默认 settleThemeFallbackNow（不传 mock），超时同样不抛且移除遮罩。
    {
      const fx = createSplashDomFixture();
      const timers = createManualTimers();
      const warnings: string[] = [];
      const ctrl = createBootSplashController({
        doc: fx.doc,
        win: (globalThis as any).window,
        maxWaitMs: 3000,
        fadeMs: 0,
        subscribeThemePacks: () => () => {},
        getSyncState: () => makeSyncState({ syncing: true }),
        subscribeSyncState: () => () => {},
        raf: timers.raf,
        setTimeoutFn: timers.setTimeoutFn,
        clearTimeoutFn: timers.clearTimeoutFn,
        warn: (msg: string) => warnings.push(msg),
      });
      ctrl.startTimer();
      assert.doesNotThrow(() => timers.advanceBy(3000));
      assert.equal(ctrl.isDone(), true);
      assert.equal(warnings.length, 1);
      assert.equal(fx.elements.has('pibot-boot-splash'), false);
      assert.equal(fx.elements.has('pibot-boot-splash-style'), false);
    }

    // 3. 即使 getStoredPreset 与 settleThemeFallback 本身抛错，超时仍移除遮罩。
    {
      const fx = createSplashDomFixture();
      const timers = createManualTimers();
      const reasons: string[] = [];
      const ctrl = createBootSplashController({
        doc: fx.doc,
        win: (globalThis as any).window,
        maxWaitMs: 3000,
        fadeMs: 0,
        getStoredPreset: () => {
          throw new DOMException('denied', 'SecurityError');
        },
        settleThemeFallback: () => {
          throw new DOMException('denied', 'SecurityError');
        },
        getThemePack: () => undefined,
        subscribeThemePacks: () => () => {},
        getSyncState: () => makeSyncState({ syncing: true }),
        subscribeSyncState: () => () => {},
        onDismiss: (r: string) => reasons.push(r),
        raf: timers.raf,
        setTimeoutFn: timers.setTimeoutFn,
        clearTimeoutFn: timers.clearTimeoutFn,
        warn: () => {},
      });
      ctrl.startTimer();
      assert.doesNotThrow(() => timers.advanceBy(3000));
      assert.equal(ctrl.isDone(), true);
      assert.deepEqual(reasons, ['timeout']);
      assert.equal(fx.elements.has('pibot-boot-splash'), false);
      assert.equal(fx.elements.has('pibot-boot-splash-style'), false);
    }
  } finally {
    (globalThis as any).window = themeFx.win;
    (globalThis as any).document = themeFx.doc;
    theme.setStoredTheme('auto');
    theme.setStoredThemePreset('base');
    (globalThis as any).window = prevWindow;
    (globalThis as any).document = prevDocument;
    if (prevBootVars === undefined) delete (globalThis as any).__PI_BOT_BOOT_VARS__;
    else (globalThis as any).__PI_BOT_BOOT_VARS__ = prevBootVars;
  }
});
