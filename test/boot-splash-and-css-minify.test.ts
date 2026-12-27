import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createThemePacks, buildOneThemePack } from '../kernel-plugins/app-skins/skins/packs.js';
import { minifySkinCss } from '../kernel-plugins/app-skins/skins/structureCss.js';
import { importWeb } from './helpers/web.js';

interface BootSplashModule {
  BOOT_SPLASH_ID: string;
  BOOT_SPLASH_STYLE_ID: string;
  BOOT_SPLASH_MAX_WAIT_MS: number;
  resolveTargetBootPreset: (storage?: Pick<Storage, 'getItem'> | null) => string;
  createBootSplashController: (deps?: Record<string, unknown>) => {
    startTimer: () => void;
    evaluate: (state: { bootstrapping: boolean; authRequired: boolean; bootstrapError: string | null; hasBots: boolean }) => void;
    isDone: () => boolean;
    dispose: () => void;
  };
}

interface ClientLoaderModule {
  KernelClientPluginLoader: new (deps?: Record<string, unknown>) => {
    getSyncState: () => {
      settled: boolean;
      safeMode: boolean;
      failed: boolean;
      clientIds: readonly string[];
      syncing: boolean;
      seq: number;
    };
    subscribeSyncState: (listener: () => void) => () => void;
    sync: () => Promise<void>;
    disposeAll: () => void;
  };
}

function makeStorage(entries: Record<string, string>) {
  const map = new Map(Object.entries(entries));
  return { getItem: (k: string) => (map.has(k) ? map.get(k)! : null) };
}

function createSplashDomFixture() {
  const removed: string[] = [];
  const classes = new Set<string>();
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
  const elements = new Map<string, any>([
    ['pibot-boot-splash', splashEl],
    ['pibot-boot-splash-style', styleEl],
  ]);
  const doc = {
    getElementById: (id: string) => elements.get(id) ?? null,
  };
  return { doc, elements, removed, classes };
}

function createManualTimers() {
  let nextId = 1;
  const timers = new Map<number, { cb: () => void; ms: number; cleared: boolean }>();
  const rafs: Array<() => void> = [];
  return {
    timers,
    rafs,
    setTimeoutFn: (cb: () => void, ms: number) => {
      const id = nextId++;
      timers.set(id, { cb, ms, cleared: false });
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
    fireByMs(targetMs: number) {
      for (const rec of Array.from(timers.values())) {
        if (!rec.cleared && rec.ms === targetMs) {
          rec.cleared = true;
          rec.cb();
        }
      }
    },
  };
}

test('minifySkinCss preserves CSS semantics (descendant pseudo-selectors, calc, media queries, strings, escapes, comments)', () => {
  const sample = `
    /* header comment */
    html[data-theme-preset="x"] .prose :where(p, li) > :not(pre) > code {
      color: var(--text-primary);
      border-radius: calc(var(--radius-md) - 2px);
      width: calc(10px + 20px);
      border: 1px/*c*/solid var(--border-subtle);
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
  assert.ok(min.includes('1px solid var(--border-subtle)'), `comment between tokens must preserve separator: ${min}`);
  assert.ok(min.includes('content:"a : b ; { c }"'), `string literal must stay verbatim: ${min}`);
  assert.ok(min.includes('@media (max-width: 767px) and (orientation: landscape)'), `media query 'and' spacing must remain: ${min}`);
  assert.ok(min.includes('div.max-w-\\[min\\(85\\%\\,600px\\)\\]'), `escaped Tailwind characters must remain: ${min}`);
  assert.ok(min.includes('color-mix(in srgb,var(--bg-sidebar) 90%,transparent)'), `color-mix spaces must remain valid: ${min}`);
  assert.ok(!min.includes(';}'), 'trailing semicolon before } should be stripped');
  assert.ok(!min.includes(':root[data-theme-preset='), 'must not expand html[ to :root[');
  assert.equal(minifySkinCss(min), min, 'minifySkinCss must be idempotent');
});

test('all 8 app-skins packs emit a single minified CSS under 32KB, invariant to accent/icon overrides', () => {
  const packs = createThemePacks();
  assert.equal(packs.length, 8);
  for (const pack of packs) {
    assert.equal('bootCss' in pack, false, `${pack.id}: ThemePack must not include legacy bootCss`);
    const css = pack.css ?? '';
    const bytes = Buffer.byteLength(css, 'utf8');
    assert.ok(bytes > 10_000 && bytes < 32 * 1024, `${pack.id}: expected minified CSS < 32KB, got ${bytes}`);
  }
  const baseIm = buildOneThemePack('imessage');
  const customizedIm = buildOneThemePack('imessage', {
    accent: 'purple',
    iconSurface: 'mono-hairline',
    iconShape: 'circle',
  });
  assert.equal(customizedIm.css, baseIm.css, 'imessage accent/icon overrides must not alter structural CSS');
});

test('resolveTargetBootPreset respects explicit base over stale plugin prefs and falls back when unset', async () => {
  const { resolveTargetBootPreset } = await importWeb<BootSplashModule>('app/bootSplash');
  assert.equal(
    resolveTargetBootPreset(makeStorage({
      'pibot:theme-preset': 'base',
      'pibot:app-skins:prefs': JSON.stringify({ preset: 'imessage' }),
      'pibot:skin-boot': JSON.stringify({ skin: 'imessage' }),
    })),
    'base',
  );
  assert.equal(
    resolveTargetBootPreset(makeStorage({
      'pibot:app-skins:prefs': JSON.stringify({ preset: 'linear' }),
    })),
    'linear',
  );
  assert.equal(
    resolveTargetBootPreset(makeStorage({
      'pibot:skin-boot': JSON.stringify({ skin: 'macos' }),
    })),
    'macos',
  );
  assert.equal(resolveTargetBootPreset(makeStorage({})), 'base');
});

test('bootSplash waits for theme pack + 2 rAFs, releases immediately on safeMode/missing/auth, and caps timeout at 3000ms', async () => {
  const { createBootSplashController, BOOT_SPLASH_MAX_WAIT_MS } = await importWeb<BootSplashModule>('app/bootSplash');
  assert.equal(BOOT_SPLASH_MAX_WAIT_MS, 3000);

  // Case 1: non-base preset waits after bootstrap finishes, then waits 2 rAFs + fadeMs once pack registers
  {
    const fx = createSplashDomFixture();
    const timers = createManualTimers();
    const packs = new Map<string, { id: string }>();
    const packSubs = new Set<() => void>();
    const ctrl = createBootSplashController({
      doc: fx.doc,
      storage: makeStorage({ 'pibot:theme-preset': 'imessage' }),
      fadeMs: 120,
      getThemePack: (id: string) => packs.get(id),
      subscribeThemePacks: (fn: () => void) => {
        packSubs.add(fn);
        return () => packSubs.delete(fn);
      },
      getSyncState: () => ({ settled: false, safeMode: false, failed: false, clientIds: [], syncing: true, seq: 0 }),
      subscribeSyncState: () => () => {},
      raf: timers.raf,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
      prefersReducedMotion: () => false,
    });
    ctrl.evaluate({ bootstrapping: false, authRequired: false, bootstrapError: null, hasBots: true });
    assert.equal(ctrl.isDone(), false, 'must keep splash visible while imessage pack is unregistered');
    assert.equal(fx.elements.has('pibot-boot-splash'), true);

    packs.set('imessage', { id: 'imessage' });
    for (const fn of packSubs) fn();
    assert.equal(ctrl.isDone(), true, 'enters terminal done state once theme pack registers');
    assert.equal(fx.elements.has('pibot-boot-splash'), true, 'still visible before 2 rAFs complete');
    timers.flushNextRaf();
    assert.equal(fx.classes.has('is-hiding'), false, 'must wait for SECOND rAF before hiding');
    timers.flushNextRaf();
    assert.equal(fx.classes.has('is-hiding'), true, 'adds fade class after 2 rAFs');
    timers.fireByMs(120);
    assert.equal(fx.elements.has('pibot-boot-splash'), false, 'removes splash after fadeMs');
    assert.equal(fx.elements.has('pibot-boot-splash-style'), false, 'removes splash style after fadeMs');

    // Terminal: calling evaluate again with unregistered state never re-triggers anything
    packs.clear();
    ctrl.evaluate({ bootstrapping: false, authRequired: false, bootstrapError: null, hasBots: true });
    assert.deepEqual(fx.removed, ['splash', 'style']);
  }

  // Case 2: safeMode immediately releases after bootstrap without waiting 3s
  {
    const fx = createSplashDomFixture();
    const timers = createManualTimers();
    const ctrl = createBootSplashController({
      doc: fx.doc,
      storage: makeStorage({ 'pibot:theme-preset': 'imessage' }),
      fadeMs: 0,
      getThemePack: () => undefined,
      subscribeThemePacks: () => () => {},
      getSyncState: () => ({ settled: true, safeMode: true, failed: false, clientIds: [], syncing: false, seq: 1 }),
      subscribeSyncState: () => () => {},
      raf: timers.raf,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
    });
    ctrl.evaluate({ bootstrapping: false, authRequired: false, bootstrapError: null, hasBots: true });
    assert.equal(ctrl.isDone(), true, 'safeMode must release splash immediately');
    timers.flushNextRaf();
    timers.flushNextRaf();
    assert.equal(fx.elements.has('pibot-boot-splash'), false);
  }

  // Case 3: hard 3000ms timeout removes splash and logs warning
  {
    const fx = createSplashDomFixture();
    const timers = createManualTimers();
    const warnings: string[] = [];
    const ctrl = createBootSplashController({
      doc: fx.doc,
      storage: makeStorage({ 'pibot:theme-preset': 'imessage' }),
      maxWaitMs: 3000,
      getThemePack: () => undefined,
      subscribeThemePacks: () => () => {},
      getSyncState: () => ({ settled: false, safeMode: false, failed: false, clientIds: [], syncing: true, seq: 0 }),
      subscribeSyncState: () => () => {},
      raf: timers.raf,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
      warn: (msg: string) => warnings.push(msg),
    });
    ctrl.startTimer();
    assert.equal(fx.elements.has('pibot-boot-splash'), true);
    timers.fireByMs(3000);
    assert.equal(ctrl.isDone(), true);
    assert.equal(fx.elements.has('pibot-boot-splash'), false, 'timeout must remove splash immediately');
    assert.equal(warnings.length, 1);
  }

  // Case 4: authRequired dismisses immediately so password screen is never blocked
  {
    const fx = createSplashDomFixture();
    const timers = createManualTimers();
    const ctrl = createBootSplashController({
      doc: fx.doc,
      storage: makeStorage({ 'pibot:theme-preset': 'imessage' }),
      getThemePack: () => undefined,
      subscribeThemePacks: () => () => {},
      getSyncState: () => ({ settled: false, safeMode: false, failed: false, clientIds: [], syncing: true, seq: 0 }),
      subscribeSyncState: () => () => {},
      raf: timers.raf,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
    });
    ctrl.evaluate({ bootstrapping: true, authRequired: true, bootstrapError: null, hasBots: false });
    assert.equal(ctrl.isDone(), true);
    assert.equal(fx.elements.has('pibot-boot-splash'), false);
  }

  // Case 5: base preset releases right after bootstrap finishes
  {
    const fx = createSplashDomFixture();
    const timers = createManualTimers();
    const ctrl = createBootSplashController({
      doc: fx.doc,
      storage: makeStorage({ 'pibot:theme-preset': 'base' }),
      fadeMs: 0,
      getThemePack: () => undefined,
      subscribeThemePacks: () => () => {},
      getSyncState: () => ({ settled: false, safeMode: false, failed: false, clientIds: [], syncing: true, seq: 0 }),
      subscribeSyncState: () => () => {},
      raf: timers.raf,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
    });
    ctrl.evaluate({ bootstrapping: true, authRequired: false, bootstrapError: null, hasBots: false });
    assert.equal(ctrl.isDone(), false);
    ctrl.evaluate({ bootstrapping: false, authRequired: false, bootstrapError: null, hasBots: true });
    assert.equal(ctrl.isDone(), true);
    timers.flushNextRaf();
    timers.flushNextRaf();
    assert.equal(fx.elements.has('pibot-boot-splash'), false);
  }
});

test('KernelClientPluginLoader tracks syncState across safeMode and fetch errors', async () => {
  const { KernelClientPluginLoader } = await importWeb<ClientLoaderModule>('plugins/clientLoader');
  const seen: boolean[] = [];

  const safeLoader = new KernelClientPluginLoader({
    fetcher: async () => ({ safeMode: true, clients: [] }),
    onError: () => {},
  });
  const off = safeLoader.subscribeSyncState(() => seen.push(safeLoader.getSyncState().settled));
  await safeLoader.sync();
  off();
  assert.equal(safeLoader.getSyncState().settled, true);
  assert.equal(safeLoader.getSyncState().safeMode, true);
  assert.equal(safeLoader.getSyncState().failed, false);
  assert.equal(safeLoader.getSyncState().syncing, false);
  assert.ok(seen.includes(true));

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
});

test('App.tsx prefetches kernel client plugins in parallel with bootstrap and gates splash', () => {
  const appSrc = fs.readFileSync(path.resolve('web/src/app/App.tsx'), 'utf8');
  assert.ok(
    appSrc.includes('useKernelPluginClients({ enabled: !auth.required })'),
    'App.tsx must not gate useKernelPluginClients on !bootstrapping',
  );
  assert.ok(
    !appSrc.includes('useKernelPluginClients({ enabled: !auth.required && !bootstrapping })'),
    'old bootstrapping gate must be removed',
  );
  assert.ok(appSrc.includes('useBootSplashGate('), 'App.tsx must wire useBootSplashGate');
});
