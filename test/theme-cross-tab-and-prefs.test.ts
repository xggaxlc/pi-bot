import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

import {
  STORAGE_KEY,
  defaultPrefs,
  loadPrefs,
} from '../kernel-plugins/app-skins/prefs.js';
import { importWeb, repoRoot } from './helpers/web.js';

interface SkinControllerModule {
  createSkinController: (config?: Record<string, unknown>) => {
    getPrefs: () => {
      preset: string;
      fontScale: number;
      iconSurface: string;
      iconShape: string;
      showSwitcher: boolean;
    };
    getMode: () => { mode: string; isDark: boolean };
    update: (patch: Record<string, unknown>) => void;
    setPreset: (preset: string) => void;
    setMode: (mode: 'auto' | 'light' | 'dark') => void;
    dispose: () => void;
  };
}

interface ThemeRuntimeModule {
  THEME_STORAGE_KEY: string;
  THEME_PRESET_STORAGE_KEY: string;
  SKIN_BOOT_STORAGE_KEY: string;
  THEME_TOKENS_STORAGE_KEY: string;
  registerThemePack: (pack: Record<string, unknown>) => () => void;
  getThemePack: (id?: string) => { id: string; iconPack?: { surface?: string; shape?: string } } | undefined;
  getStoredTheme: () => 'auto' | 'light' | 'dark';
  setStoredTheme: (mode: 'auto' | 'light' | 'dark') => boolean;
  getStoredThemePreset: () => string;
  setStoredThemePreset: (preset: string) => void;
  applyThemeToDocument: (mode: 'auto' | 'light' | 'dark', systemDark?: boolean) => boolean;
  persistThemeBootSnapshot: (extraAttrs?: Record<string, string>, extraCss?: string) => void;
  subscribeThemePacks: (listener: () => void) => () => void;
}

function camelToKebab(name: string): string {
  return name.replace(/[A-Z]/g, (ch) => `-${ch.toLowerCase()}`);
}

function kebabToCamel(name: string): string {
  return name.replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
}

function createFakeDom() {
  const attrs = new Map<string, string>();
  const dataset = new Proxy<Record<string, string>>(
    {},
    {
      get(_target, prop) {
        if (typeof prop !== 'string') return undefined;
        return attrs.get(`data-${camelToKebab(prop)}`);
      },
      set(_target, prop, value) {
        if (typeof prop !== 'string') return false;
        attrs.set(`data-${camelToKebab(prop)}`, String(value));
        return true;
      },
      deleteProperty(_target, prop) {
        if (typeof prop !== 'string') return true;
        attrs.delete(`data-${camelToKebab(prop)}`);
        return true;
      },
      ownKeys() {
        return Array.from(attrs.keys())
          .filter((k) => k.startsWith('data-'))
          .map((k) => kebabToCamel(k.slice(5)));
      },
      getOwnPropertyDescriptor(_target, prop) {
        if (typeof prop !== 'string') return undefined;
        const key = `data-${camelToKebab(prop)}`;
        if (!attrs.has(key)) return undefined;
        return { configurable: true, enumerable: true, value: attrs.get(key), writable: true };
      },
    },
  );
  const classes = new Set<string>();
  const styles = new Map<string, string>();
  const root = {
    dataset,
    attrs,
    classList: {
      toggle(cls: string, force?: boolean) {
        const next = force === undefined ? !classes.has(cls) : Boolean(force);
        if (next) classes.add(cls);
        else classes.delete(cls);
        return next;
      },
      contains(cls: string) {
        return classes.has(cls);
      },
      add(cls: string) {
        classes.add(cls);
      },
      remove(cls: string) {
        classes.delete(cls);
      },
    },
    style: {
      colorScheme: '',
      setProperty(k: string, v: string) {
        styles.set(k, v);
      },
      removeProperty(k: string) {
        styles.delete(k);
      },
      getPropertyValue(k: string) {
        return styles.get(k) ?? '';
      },
    },
    setAttribute(k: string, v: string) {
      attrs.set(k, String(v));
    },
    getAttribute(k: string) {
      return attrs.has(k) ? attrs.get(k)! : null;
    },
    hasAttribute(k: string) {
      return attrs.has(k);
    },
    removeAttribute(k: string) {
      attrs.delete(k);
    },
  };
  const headChildren: Array<{
    id?: string;
    textContent: string;
    attrs: Map<string, string>;
    parentNode: any;
    setAttribute: (k: string, v: string) => void;
    getAttribute: (k: string) => string | null;
    remove: () => void;
  }> = [];
  const head = {
    appendChild(el: any) {
      el.parentNode = head;
      headChildren.push(el);
      return el;
    },
    removeChild(el: any) {
      const idx = headChildren.indexOf(el);
      if (idx !== -1) headChildren.splice(idx, 1);
      el.parentNode = null;
    },
  };
  const doc = {
    documentElement: root,
    head,
    createElement(_tag: string) {
      const elAttrs = new Map<string, string>();
      const el = {
        id: '',
        textContent: '',
        attrs: elAttrs,
        parentNode: null as any,
        setAttribute(k: string, v: string) {
          elAttrs.set(k, String(v));
        },
        getAttribute(k: string) {
          return elAttrs.has(k) ? elAttrs.get(k)! : null;
        },
        remove() {
          if (el.parentNode) el.parentNode.removeChild(el);
        },
      };
      return el;
    },
    getElementById(id: string) {
      return headChildren.find((el) => el.id === id) ?? null;
    },
    querySelector(_sel: string) {
      return null;
    },
    querySelectorAll(_sel: string) {
      return [];
    },
  };
  return { doc, root };
}

async function bundleThemeBridgeToTemp(): Promise<{ dir: string; file: string }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pibot-theme-bridge-test-'));
  const file = path.join(dir, 'themeBridge.mjs');
  await build({
    entryPoints: [path.join(repoRoot, 'kernel-plugins/app-skins/themeBridge.ts')],
    outfile: file,
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    plugins: [
      {
        name: 'stub-pibot-client',
        setup(b) {
          b.onResolve({ filter: /^pi-bot\/client$/ }, () => ({
            path: 'pi-bot/client',
            namespace: 'stub',
          }));
          b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
            contents: 'export const theme = undefined;',
            loader: 'js',
          }));
        },
      },
    ],
  });
  return { dir, file };
}

function createMockWindow(
  store: Map<string, string>,
  onSet?: (key: string, value: string, prev: string | null) => void,
  onRemove?: (key: string, prev: string | null) => void,
) {
  const listeners = new Map<string, Set<(ev: any) => void>>();
  const localStorage = {
    getItem(k: string) {
      return store.has(k) ? store.get(k)! : null;
    },
    setItem(k: string, v: string) {
      const prev = store.has(k) ? store.get(k)! : null;
      const next = String(v);
      store.set(k, next);
      onSet?.(k, next, prev);
    },
    removeItem(k: string) {
      const prev = store.has(k) ? store.get(k)! : null;
      store.delete(k);
      onRemove?.(k, prev);
    },
    clear() {
      store.clear();
    },
  };
  const win = {
    localStorage,
    matchMedia: () => ({
      matches: false,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
    }),
    addEventListener(type: string, fn: (ev: any) => void) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type: string, fn: (ev: any) => void) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(type: string, ev: any) {
      for (const fn of Array.from(listeners.get(type) ?? [])) fn(ev);
    },
  };
  return { win, listeners };
}

class FakeMutationObserver {
  observe() {}
  disconnect() {}
}

function withDomGlobals<T>(
  win: any,
  doc: any,
  bridge: any,
  fn: () => T,
): T {
  const g = globalThis as any;
  const prevWin = g.window;
  const prevDoc = g.document;
  const prevBridge = g.__PI_BOT_THEME__;
  const prevMO = g.MutationObserver;
  g.window = win;
  g.document = doc;
  g.__PI_BOT_THEME__ = bridge;
  g.MutationObserver = FakeMutationObserver;
  try {
    return fn();
  } finally {
    g.window = prevWin;
    g.document = prevDoc;
    g.__PI_BOT_THEME__ = prevBridge;
    g.MutationObserver = prevMO;
  }
}

test('#1096: defaultPrefs reads config.showSwitcher while preserving explicit saved prefs', () => {
  assert.equal(defaultPrefs().showSwitcher, false);
  assert.equal(defaultPrefs({}).showSwitcher, false);
  assert.equal(defaultPrefs({ showSwitcher: true }).showSwitcher, true);
  assert.equal(defaultPrefs({ showSwitcher: false }).showSwitcher, false);
  assert.equal(defaultPrefs({ showSwitcher: 'yes' }).showSwitcher, false);

  const g = globalThis as any;
  const prevWin = g.window;
  const store = new Map<string, string>();
  const { win } = createMockWindow(store);
  g.window = win;
  try {
    // No saved prefs -> adopts config default
    assert.equal(loadPrefs(defaultPrefs({ showSwitcher: true })).showSwitcher, true);

    // Explicit local choice false -> NOT overridden by config showSwitcher=true
    store.set(STORAGE_KEY, JSON.stringify({ preset: 'imessage', showSwitcher: false }));
    assert.equal(loadPrefs(defaultPrefs({ showSwitcher: true })).showSwitcher, false);

    // Explicit local choice true -> NOT overridden by config showSwitcher=false
    store.set(STORAGE_KEY, JSON.stringify({ preset: 'imessage', showSwitcher: true }));
    assert.equal(loadPrefs(defaultPrefs({ showSwitcher: false })).showSwitcher, true);

    // Saved prefs missing showSwitcher field -> falls back to config default
    store.set(STORAGE_KEY, JSON.stringify({ preset: 'linear' }));
    assert.equal(loadPrefs(defaultPrefs({ showSwitcher: true })).showSwitcher, true);
    assert.equal(loadPrefs(defaultPrefs({ showSwitcher: false })).showSwitcher, false);
  } finally {
    g.window = prevWin;
  }
});

test('#1096: starting in base preset preserves saved iconShape/iconSurface overrides for non-base packs', async () => {
  const { dir, file } = await bundleThemeBridgeToTemp();
  try {
    const bridgeMod = (await import(pathToFileURL(file).href)) as SkinControllerModule;
    const runtimeMod = await importWeb<ThemeRuntimeModule>('lib/theme/runtime');
    const store = new Map<string, string>([
      [
        STORAGE_KEY,
        JSON.stringify({
          preset: 'base',
          iconSurface: 'solid',
          iconShape: 'circle',
        }),
      ],
      [runtimeMod.THEME_PRESET_STORAGE_KEY, 'base'],
    ]);
    const { win } = createMockWindow(store);
    const { doc } = createFakeDom();

    const controller = withDomGlobals(win, doc, runtimeMod, () =>
      bridgeMod.createSkinController(),
    );
    try {
      assert.equal(controller.getPrefs().preset, 'base');
      assert.equal(controller.getPrefs().iconShape, 'circle');
      assert.equal(controller.getPrefs().iconSurface, 'solid');

      withDomGlobals(win, doc, runtimeMod, () => {
        controller.setPreset('linear');
      });
      const linearPack = withDomGlobals(win, doc, runtimeMod, () => runtimeMod.getThemePack('linear'));
      assert.equal(linearPack?.iconPack?.shape, 'circle');
      assert.equal(linearPack?.iconPack?.surface, 'solid');

      withDomGlobals(win, doc, runtimeMod, () => {
        controller.setPreset('imessage');
      });
      const imPack = withDomGlobals(win, doc, runtimeMod, () => runtimeMod.getThemePack('imessage'));
      assert.equal(imPack?.iconPack?.shape, 'circle');
      assert.equal(imPack?.iconPack?.surface, 'solid');

      // Resetting back to theme defaults clears overrides cleanly.
      withDomGlobals(win, doc, runtimeMod, () => {
        controller.update({ iconShape: 'theme', iconSurface: 'theme' });
      });
      const resetLinear = withDomGlobals(win, doc, runtimeMod, () => runtimeMod.getThemePack('linear'));
      assert.equal(resetLinear?.iconPack?.shape, 'squircle');
      assert.equal(resetLinear?.iconPack?.surface, 'solid');
      const resetWarm = withDomGlobals(win, doc, runtimeMod, () => runtimeMod.getThemePack('warm-neutral'));
      assert.equal(resetWarm?.iconPack?.surface, 'solid');
      const resetBase = withDomGlobals(win, doc, runtimeMod, () => runtimeMod.getThemePack('base'));
      assert.equal(resetBase, undefined, '重置后不再保留 base 覆写，回落 BASE_THEME_PACK (frameless)');
    } finally {
      withDomGlobals(win, doc, runtimeMod, () => {
        controller.dispose();
      });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('app-skins 支持在默认主题与其他主题间选择并持久化 frameless 与 solid 表面', async () => {
  const { dir, file } = await bundleThemeBridgeToTemp();
  try {
    const bridgeMod = (await import(pathToFileURL(file).href)) as SkinControllerModule;
    const runtimeMod = await importWeb<ThemeRuntimeModule>('lib/theme/runtime');
    const store = new Map<string, string>([
      [STORAGE_KEY, JSON.stringify({ preset: 'base' })],
      [runtimeMod.THEME_PRESET_STORAGE_KEY, 'base'],
    ]);
    const { win } = createMockWindow(store);
    const { doc } = createFakeDom();

    const first = withDomGlobals(win, doc, runtimeMod, () => bridgeMod.createSkinController());
    try {
      // 默认情况下 linear 与 warm-neutral 保持 solid，base 未覆写
      assert.equal(withDomGlobals(win, doc, runtimeMod, () => runtimeMod.getThemePack('linear')?.iconPack?.surface), 'solid');
      assert.equal(withDomGlobals(win, doc, runtimeMod, () => runtimeMod.getThemePack('warm-neutral')?.iconPack?.surface), 'solid');
      assert.equal(withDomGlobals(win, doc, runtimeMod, () => runtimeMod.getThemePack('base')), undefined);

      // 在默认主题下切为 solid：即时生效并持久化
      withDomGlobals(win, doc, runtimeMod, () => {
        first.update({ iconSurface: 'solid' });
      });
      assert.equal(first.getPrefs().iconSurface, 'solid');
      assert.equal(withDomGlobals(win, doc, runtimeMod, () => runtimeMod.getThemePack('base')?.iconPack?.surface), 'solid');
      assert.equal(withDomGlobals(win, doc, runtimeMod, () => runtimeMod.getThemePack('imessage')?.iconPack?.surface), 'solid');

      // 切换为 frameless：持久化并在重建控制器后仍保留
      withDomGlobals(win, doc, runtimeMod, () => {
        first.update({ iconSurface: 'frameless' });
      });
      assert.equal(first.getPrefs().iconSurface, 'frameless');
      assert.equal(withDomGlobals(win, doc, runtimeMod, () => runtimeMod.getThemePack('base')?.iconPack?.surface), 'frameless');
      assert.equal(withDomGlobals(win, doc, runtimeMod, () => runtimeMod.getThemePack('linear')?.iconPack?.surface), 'frameless');
    } finally {
      withDomGlobals(win, doc, runtimeMod, () => first.dispose());
    }

    // 模拟刷新：重新从 localStorage 加载 prefs
    const reloaded = withDomGlobals(win, doc, runtimeMod, () => bridgeMod.createSkinController());
    try {
      assert.equal(reloaded.getPrefs().iconSurface, 'frameless');
      assert.equal(withDomGlobals(win, doc, runtimeMod, () => runtimeMod.getThemePack('base')?.iconPack?.surface), 'frameless');
      assert.equal(withDomGlobals(win, doc, runtimeMod, () => runtimeMod.getThemePack('linear')?.iconPack?.surface), 'frameless');
    } finally {
      withDomGlobals(win, doc, runtimeMod, () => reloaded.dispose());
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('base 主题区分自带 data-skin-motion="off" 与用户主动关闭 data-avatar-motion="off"', async () => {
  const { dir, file } = await bundleThemeBridgeToTemp();
  try {
    const bridgeMod = (await import(pathToFileURL(file).href)) as SkinControllerModule;
    const runtimeMod = await importWeb<ThemeRuntimeModule>('lib/theme/runtime');
    const store = new Map<string, string>([
      [STORAGE_KEY, JSON.stringify({ preset: 'base' })],
      [runtimeMod.THEME_PRESET_STORAGE_KEY, 'base'],
    ]);
    const { win } = createMockWindow(store);
    const { doc, root } = createFakeDom();

    const controller = withDomGlobals(win, doc, runtimeMod, () => bridgeMod.createSkinController());
    try {
      // 默认情况下 base 保持 data-skin-motion="off"，但不得设置 data-avatar-motion="off"
      assert.equal(root.getAttribute('data-skin-motion'), 'off');
      assert.equal(root.getAttribute('data-avatar-motion'), null);
      const defaultSnap = JSON.parse(store.get(runtimeMod.SKIN_BOOT_STORAGE_KEY) || '{}');
      assert.equal(defaultSnap.dataAttrs?.['data-skin-motion'], 'off');
      assert.equal(defaultSnap.dataAttrs?.['data-avatar-motion'], undefined);

      // 用户主动关闭动画效果：同时设置 data-avatar-motion="off" 并写入首屏快照
      withDomGlobals(win, doc, runtimeMod, () => {
        controller.update({ motion: 'off' });
      });
      assert.equal(root.getAttribute('data-skin-motion'), 'off');
      assert.equal(root.getAttribute('data-avatar-motion'), 'off');
      const offSnap = JSON.parse(store.get(runtimeMod.SKIN_BOOT_STORAGE_KEY) || '{}');
      assert.equal(offSnap.dataAttrs?.['data-skin-motion'], 'off');
      assert.equal(offSnap.dataAttrs?.['data-avatar-motion'], 'off');

      // 用户恢复为灵动：移除 data-avatar-motion，同时 base 仍保持 data-skin-motion="off"
      withDomGlobals(win, doc, runtimeMod, () => {
        controller.update({ motion: 'ios' });
      });
      assert.equal(root.getAttribute('data-skin-motion'), 'off');
      assert.equal(root.getAttribute('data-avatar-motion'), null);
      const restoredSnap = JSON.parse(store.get(runtimeMod.SKIN_BOOT_STORAGE_KEY) || '{}');
      assert.equal(restoredSnap.dataAttrs?.['data-avatar-motion'], undefined);
    } finally {
      withDomGlobals(win, doc, runtimeMod, () => controller.dispose());
    }
    assert.equal(root.getAttribute('data-avatar-motion'), null, 'dispose 应清理 data-avatar-motion');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('#1092: persistThemeBootSnapshot skips data-pb-transitioning and avoids redundant setItem writes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pibot-theme-runtime-test-'));
  try {
    const rtFile = path.join(dir, 'runtime.mjs');
    await build({
      entryPoints: [path.join(repoRoot, 'web/src/lib/theme/runtime.ts')],
      outfile: rtFile,
      bundle: true,
      format: 'esm',
      platform: 'neutral',
      plugins: [
        {
          name: 'stub-react',
          setup(b) {
            b.onResolve({ filter: /^react$/ }, () => ({ path: 'react', namespace: 'stub' }));
            b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
              contents: 'export const useCallback = (f) => f; export const useEffect = () => {}; export const useSyncExternalStore = () => undefined;',
              loader: 'js',
            }));
          },
        },
      ],
    });
    const runtimeMod = (await import(pathToFileURL(rtFile).href)) as ThemeRuntimeModule;
    const setCalls: string[] = [];
    const store = new Map<string, string>([
      [runtimeMod.THEME_PRESET_STORAGE_KEY, 'base'],
    ]);
    const { win } = createMockWindow(store, (key) => setCalls.push(key));
    const { doc, root } = createFakeDom();

    withDomGlobals(win, doc, undefined, () => {
      const offSub = runtimeMod.subscribeThemePacks(() => {});
      try {
        root.setAttribute('data-pb-transitioning', '1');
        root.setAttribute('data-skin-motion', 'ios');
        runtimeMod.persistThemeBootSnapshot({ 'data-skin': 'imessage', 'data-pb-transitioning': '1' });

        const snap = JSON.parse(store.get(runtimeMod.SKIN_BOOT_STORAGE_KEY)!);
        assert.equal(snap.dataAttrs['data-pb-transitioning'], undefined);
        assert.equal(snap.dataAttrs['data-skin-motion'], 'ios');
        assert.equal(snap.dataAttrs['data-skin'], 'imessage');

        // Repeating identical snapshot persistence must not call localStorage.setItem again
        // (even though externalBootAttrs changes insertion order between call 1 and call 2).
        setCalls.length = 0;
        runtimeMod.persistThemeBootSnapshot({ 'data-skin': 'imessage', 'data-pb-transitioning': '1' });
        assert.deepEqual(setCalls, []);

        // Receiving storage event for boot snapshot or unrelated keys must not re-persist.
        win.dispatchEvent('storage', { key: runtimeMod.SKIN_BOOT_STORAGE_KEY, newValue: '{"v":1}' });
        win.dispatchEvent('storage', { key: runtimeMod.THEME_TOKENS_STORAGE_KEY, newValue: '{"v":1}' });
        win.dispatchEvent('storage', { key: 'unrelated:key', newValue: 'abc' });
        assert.deepEqual(setCalls, []);
      } finally {
        offSub();
      }
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('#1092: two tabs with different fontScale converge without snapshot ping-pong', async () => {
  const { dir, file } = await bundleThemeBridgeToTemp();
  try {
    const sharedStore = new Map<string, string>();
    const pendingEvents: Array<{ target: 'A' | 'B'; key: string | null; newValue: string | null }> = [];
    const writeLog: Array<{ tab: 'A' | 'B'; key: string; value: string }> = [];

    // Always build distinct runtime instances per tab so module-level externalBootAttrs are isolated.
    const buildTab = async (name: 'A' | 'B') => {
      const other: 'A' | 'B' = name === 'A' ? 'B' : 'A';
      const rtFile = path.join(dir, `runtime-${name}.mjs`);
      await build({
        entryPoints: [path.join(repoRoot, 'web/src/lib/theme/runtime.ts')],
        outfile: rtFile,
        bundle: true,
        format: 'esm',
        platform: 'neutral',
        plugins: [
          {
            name: 'stub-react',
            setup(b) {
              b.onResolve({ filter: /^react$/ }, () => ({ path: 'react', namespace: 'stub' }));
              b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
                contents: 'export const useCallback = (f) => f; export const useEffect = () => {}; export const useSyncExternalStore = () => undefined;',
                loader: 'js',
              }));
            },
          },
        ],
      });
      const runtimeMod = (await import(pathToFileURL(rtFile).href)) as ThemeRuntimeModule;
      const bridgeFile = path.join(dir, `bridge-${name}.mjs`);
      fs.copyFileSync(file, bridgeFile);
      const bridgeMod = (await import(pathToFileURL(bridgeFile).href)) as SkinControllerModule;
      const { win } = createMockWindow(
        sharedStore,
        (key, value, prev) => {
          writeLog.push({ tab: name, key, value });
          if (prev !== value) pendingEvents.push({ target: other, key, newValue: value });
        },
        (key, prev) => {
          if (prev !== null) pendingEvents.push({ target: other, key, newValue: null });
        },
      );
      const { doc } = createFakeDom();
      return { name, runtimeMod, bridgeMod, win, doc };
    };

    const tabA = await buildTab('A');
    const tabB = await buildTab('B');

    const initA = withDomGlobals(tabA.win, tabA.doc, tabA.runtimeMod, () => {
      const off = tabA.runtimeMod.subscribeThemePacks(() => {});
      const ctrl = tabA.bridgeMod.createSkinController();
      return { off, ctrl };
    });
    const initB = withDomGlobals(tabB.win, tabB.doc, tabB.runtimeMod, () => {
      const off = tabB.runtimeMod.subscribeThemePacks(() => {});
      const ctrl = tabB.bridgeMod.createSkinController();
      return { off, ctrl };
    });

    const drainEvents = () => {
      let processed = 0;
      while (pendingEvents.length > 0 && processed < 180) {
        const ev = pendingEvents.shift()!;
        const target = ev.target === 'A' ? tabA : tabB;
        withDomGlobals(target.win, target.doc, target.runtimeMod, () => {
          target.win.dispatchEvent('storage', { key: ev.key, newValue: ev.newValue });
        });
        processed++;
      }
      return processed;
    };

    try {
      // Drain any initial startup events
      drainEvents();
      writeLog.length = 0;

      // Tab A switches fontScale to 110 while Tab B still has 100 in memory.
      withDomGlobals(tabA.win, tabA.doc, tabA.runtimeMod, () => {
        initA.ctrl.update({ fontScale: 110 });
      });
      const processed = drainEvents();
      assert.equal(pendingEvents.length, 0, 'cross-tab storage events must converge with 0 pending events');
      assert.ok(processed < 20, `expected quick convergence, got ${processed} events`);
      assert.equal(initA.ctrl.getPrefs().fontScale, 110);
      assert.equal(initB.ctrl.getPrefs().fontScale, 110);

      const bootSnap = JSON.parse(sharedStore.get('pibot:skin-boot')!);
      assert.equal(bootSnap.dataAttrs['data-skin-font-scale'], '110');
      assert.equal(bootSnap.dataAttrs['data-pb-transitioning'], undefined);

      // Simulate out-of-order delivery: boot snapshot event arrives BEFORE prefs sync.
      writeLog.length = 0;
      withDomGlobals(tabA.win, tabA.doc, tabA.runtimeMod, () => {
        sharedStore.set(
          STORAGE_KEY,
          JSON.stringify({ ...initA.ctrl.getPrefs(), fontScale: 90 }),
        );
      });
      // Deliver only the boot snapshot key first; Tab B must not overwrite snapshot back to 110.
      const bootBefore = sharedStore.get('pibot:skin-boot')!;
      withDomGlobals(tabB.win, tabB.doc, tabB.runtimeMod, () => {
        tabB.win.dispatchEvent('storage', { key: 'pibot:skin-boot', newValue: '{"v":1}' });
      });
      assert.equal(sharedStore.get('pibot:skin-boot'), bootBefore);
      drainEvents();
      assert.equal(pendingEvents.length, 0);

      // Theme mode & preset sync continue to work across tabs.
      withDomGlobals(tabA.win, tabA.doc, tabA.runtimeMod, () => {
        initA.ctrl.setMode('dark');
        initA.ctrl.setPreset('linear');
      });
      drainEvents();
      assert.equal(pendingEvents.length, 0);
      const tabBMode = withDomGlobals(tabB.win, tabB.doc, tabB.runtimeMod, () => initB.ctrl.getMode());
      assert.equal(tabBMode.mode, 'dark');
      assert.equal(tabBMode.isDark, true);
      assert.equal(tabB.doc.documentElement.classList.contains('dark'), true);
      assert.equal(initB.ctrl.getPrefs().preset, 'linear');

      // Clearing STORAGE_KEY resets the peer tab back to defaultPrefs(config).
      withDomGlobals(tabA.win, tabA.doc, tabA.runtimeMod, () => {
        tabA.win.localStorage.removeItem(STORAGE_KEY);
      });
      drainEvents();
      assert.equal(pendingEvents.length, 0);
      assert.equal(initB.ctrl.getPrefs().fontScale, 100);
    } finally {
      withDomGlobals(tabA.win, tabA.doc, tabA.runtimeMod, () => {
        initA.ctrl.dispose();
        initA.off();
      });
      withDomGlobals(tabB.win, tabB.doc, tabB.runtimeMod, () => {
        initB.ctrl.dispose();
        initB.off();
      });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('#1092: cross-tab localStorage.clear() resets prefs without re-seeding cleared preference keys', async () => {
  const { dir, file } = await bundleThemeBridgeToTemp();
  try {
    const bridgeMod = (await import(pathToFileURL(file).href)) as SkinControllerModule;
    const runtimeMod = await importWeb<ThemeRuntimeModule>('lib/theme/runtime');
    const store = new Map<string, string>([
      [
        STORAGE_KEY,
        JSON.stringify({
          preset: 'linear',
          fontScale: 110,
          iconShape: 'circle',
        }),
      ],
      [runtimeMod.THEME_PRESET_STORAGE_KEY, 'linear'],
      [runtimeMod.THEME_STORAGE_KEY, 'dark'],
    ]);
    const { win } = createMockWindow(store);
    const { doc, root } = createFakeDom();

    const controller = withDomGlobals(win, doc, runtimeMod, () =>
      bridgeMod.createSkinController(),
    );
    try {
      withDomGlobals(win, doc, runtimeMod, () => {
        runtimeMod.setStoredThemePreset('linear');
        runtimeMod.setStoredTheme('dark');
        runtimeMod.applyThemeToDocument('dark');
      });
      assert.equal(controller.getPrefs().preset, 'linear');
      assert.equal(controller.getPrefs().fontScale, 110);

      // Simulate another tab calling localStorage.clear() -> storage event with key === null
      store.clear();
      assert.equal(store.size, 0);

      withDomGlobals(win, doc, runtimeMod, () => {
        win.dispatchEvent('storage', { key: null, newValue: null });
      });

      // User preference keys must stay cleared (never re-seeded by the storage listener).
      assert.equal(store.has(STORAGE_KEY), false, 'plugin prefs key must stay cleared');
      assert.equal(store.has(runtimeMod.THEME_PRESET_STORAGE_KEY), false, 'host preset key must stay cleared');
      assert.equal(store.has(runtimeMod.THEME_STORAGE_KEY), false, 'host mode key must stay cleared');

      assert.equal(controller.getPrefs().fontScale, 100, 'fontScale resets to default');
      assert.equal(controller.getPrefs().preset, 'base', 'plugin preset resets to host base');
      assert.equal(root.dataset.themePreset, 'base', 'DOM adopts host base preset');
      assert.equal(root.dataset.theme, 'auto', 'DOM adopts default mode');

      // Boot snapshot is a first-paint cache only: if regenerated it must hold base defaults
      // (no stale fontScale 110) and must not trigger preference write-back on peer tabs.
      const snapRaw = store.get(runtimeMod.SKIN_BOOT_STORAGE_KEY);
      if (snapRaw) {
        const snap = JSON.parse(snapRaw) as { skin?: string; dataAttrs?: Record<string, string> };
        assert.equal(snap.skin, 'base');
        assert.equal(snap.dataAttrs?.['data-skin-bubble'], undefined);
        assert.equal(snap.dataAttrs?.['data-skin-mobile-full'], undefined);
        assert.equal(snap.dataAttrs?.['data-skin-glass'], undefined);
        assert.equal(snap.dataAttrs?.['data-skin-font-scale'], undefined);
      }
      const sizeBefore = store.size;
      withDomGlobals(win, doc, runtimeMod, () => {
        win.dispatchEvent('storage', { key: runtimeMod.SKIN_BOOT_STORAGE_KEY, newValue: snapRaw ?? null });
      });
      assert.equal(store.size, sizeBefore, 'snapshot storage event must not trigger preference write-back');
    } finally {
      withDomGlobals(win, doc, runtimeMod, () => controller.dispose());
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
