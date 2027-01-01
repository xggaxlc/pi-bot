/**
 * 平台主题注册中心与前端内核底座测试：
 * - ThemePack 注册表（注册 / 覆盖 / 恢复注销 / 订阅）与当前选择持久化（允许先写后注册，未注册回落 base 兜底）
 * - <html> 内联 CSS 变量写入与清理（不残留旧主题变量）、data-theme-preset / data-theme / dark class、<style data-theme-pack-css>
 * - 首屏零闪烁快照（`pibot:skin-boot` / `pibot:theme-tokens` / `bootCss` 体积保护）与 `web/index.html` 内联脚本真实模拟执行
 * - BotAvatarIcon iconPack（surface / shape / solidFg / strokeScale）与 `data-avatar-container` 容器钩子
 * - base 兜底与动态注册测试主题包的 WCAG AA（>= 4.5:1）对比度、index.css 预设拆除检查
 * - `motion/react` 在 `src/kernel/client-bundler.ts` 的共享 shim 与 `pi-bot/client` 共享导出
 * - `AppSettingsTabMeta`（group / icon）与 `SYNCED_THEME_CSS_VARS` 沙盒变量读取
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';

import { h, importWeb, installSsrDialogPortal, react, readWebSource, renderUi, repoRoot, webRoot } from './helpers/web.js';
import { renderElement } from './helpers/web-render.js';

installSsrDialogPortal();

type ThemeMode = 'auto' | 'light' | 'dark';
type ThemeBotIconSurface = 'frameless' | 'solid' | 'tinted-duotone' | 'mono-hairline' | 'soft-card' | 'circle';
type ThemeAvatarShape = 'squircle' | 'rounded' | 'circle';

interface ThemePack {
  id: string;
  label: string;
  description: string;
  swatch?: { light: string; dark: string; accent: string };
  light: Record<string, string>;
  dark: Record<string, string>;
  radii?: { xs?: string; sm?: string; md?: string; lg?: string; xl?: string; '2xl'?: string };
  iconPack?: {
    surface: ThemeBotIconSurface;
    shape?: ThemeAvatarShape;
    solidFg?: string;
    strokeScale?: number;
    duotoneFillOpacity?: number;
  };
  chrome?: { cardTopAccent?: boolean };
  css?: string;
}

const themeMod = await importWeb<{
  THEME_STORAGE_KEY: string;
  THEME_PRESET_STORAGE_KEY: string;
  SKIN_BOOT_STORAGE_KEY: string;
  THEME_TOKENS_STORAGE_KEY: string;
  SKIN_BOOT_MAX_BYTES: number;
  SKIN_BOOT_CSS_MAX_BYTES: number;
  UNREGISTERED_THEME_PACK_GRACE_MS: number;
  DEFAULT_THEME_PRESET: string;
  BASE_FALLBACK_THEME_PACK: ThemePack;
  BASE_THEME_PACK: ThemePack;
  THEME_PRESETS: readonly ThemePack[];
  registerThemePack: (pack: ThemePack) => () => void;
  getRegisteredThemePacks: () => readonly ThemePack[];
  getThemePack: (id?: string) => ThemePack | undefined;
  subscribeThemePacks: (listener: () => void) => () => void;
  getStoredThemePreset: () => string;
  setStoredThemePreset: (preset: string) => void;
  isValidThemePreset: (value: unknown) => boolean;
  getStoredTheme: () => ThemeMode;
  setStoredTheme: (mode: ThemeMode) => boolean;
  hasExplicitStoredThemePreset: (storage?: Pick<Storage, 'getItem'> | null) => boolean;
  settleThemeFallbackNow: () => void;
  applyThemeToDocument: (mode: ThemeMode, systemDark?: boolean, options?: { unregisteredGraceMs?: number; persistSnapshot?: boolean }) => boolean;
  applyThemePresetToDocument: (preset: string, mode?: ThemeMode) => void;
  persistThemeBootSnapshot: (extraAttrs?: Record<string, string>, extraCss?: string) => void;
}>('lib/theme');

const { BotAvatarIcon, resolveAvatarIconSurface, duotoneSurfaceStyle, softCardSurfaceStyle } =
  await importWeb<{
    BotAvatarIcon: React.ComponentType<any>;
    resolveAvatarIconSurface: (
      pack: { iconPack?: Partial<NonNullable<ThemePack['iconPack']>> } | null | undefined,
      override?: ThemeBotIconSurface,
    ) => { surface: ThemeBotIconSurface; shape: ThemeAvatarShape; strokeScale: number; duotoneFillOpacity: number; solidFg?: string };
    duotoneSurfaceStyle: (color: string, isDark: boolean) => { backgroundColor: string; borderColor: string; color: string };
    softCardSurfaceStyle: (color: string, isDark: boolean) => { backgroundColor: string; borderColor: string; color: string };
  }>('components/BotAvatarIcon');

type Rgb = readonly [number, number, number];

function parseHexRgb(hex: string): Rgb {
  const clean = hex.trim().replace(/^#/, '');
  assert.match(clean, /^[0-9a-fA-F]{6}$/, `预期 6 位十六进制颜色，收到: ${hex}`);
  return [
    Number.parseInt(clean.slice(0, 2), 16),
    Number.parseInt(clean.slice(2, 4), 16),
    Number.parseInt(clean.slice(4, 6), 16),
  ];
}

function parseCssColorOver(color: string, baseHex: string): Rgb {
  const trimmed = color.trim();
  if (trimmed.startsWith('#')) return parseHexRgb(trimmed.length === 4
    ? `#${trimmed[1]}${trimmed[1]}${trimmed[2]}${trimmed[2]}${trimmed[3]}${trimmed[3]}`
    : trimmed);
  const rgbaMatch = trimmed.match(/^rgba?\(\s*([\d.]+)\s*[, ]\s*([\d.]+)\s*[, ]\s*([\d.]+)(?:\s*[,/]\s*([\d.]+))?\s*\)$/);
  assert.ok(rgbaMatch, `无法解析 CSS 颜色: ${color}`);
  const r = Number(rgbaMatch[1]);
  const g = Number(rgbaMatch[2]);
  const b = Number(rgbaMatch[3]);
  const alpha = rgbaMatch[4] !== undefined ? Number(rgbaMatch[4]) : 1;
  if (alpha >= 1) return [r, g, b];
  const base = parseHexRgb(baseHex);
  return [
    Math.round(r * alpha + base[0] * (1 - alpha)),
    Math.round(g * alpha + base[1] * (1 - alpha)),
    Math.round(b * alpha + base[2] * (1 - alpha)),
  ];
}

function relativeLuminance([r, g, b]: Rgb): number {
  const channel = (v: number) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

function contrastRatio(a: Rgb, b: Rgb): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  const [hi, lo] = la >= lb ? [la, lb] : [lb, la];
  return (hi + 0.05) / (lo + 0.05);
}

function ratioIn(vars: Record<string, string>, fgVar: string, bgVar: string): number {
  const bg = parseCssColorOver(vars[bgVar] ?? '#ffffff', '#ffffff');
  const fg = parseCssColorOver(vars[fgVar] ?? '#000000', `#${bg.map((v) => v.toString(16).padStart(2, '0')).join('')}`);
  return contrastRatio(fg, bg);
}

function extractCssRuleBody(css: string, selectorHeader: string): string {
  const idx = css.indexOf(selectorHeader);
  assert.notEqual(idx, -1, `缺少选择器块: ${selectorHeader}`);
  const braceStart = css.indexOf('{', idx);
  const braceEnd = css.indexOf('}', braceStart);
  return css.slice(braceStart + 1, braceEnd);
}

function extractCssVarBlock(css: string, selectorHeader: string): Record<string, string> {
  const body = extractCssRuleBody(css, selectorHeader);
  const vars: Record<string, string> = {};
  for (const match of body.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
    vars[match[1]!] = match[2]!.trim();
  }
  return vars;
}

function assertWcagAaTokens(label: string, vars: Record<string, string>): void {
  const required = [
    '--bg-canvas', '--bg-sidebar', '--bg-surface', '--bg-surface-2', '--bg-elevated',
    '--bg-user-bubble', '--text-user-bubble', '--bg-code', '--bg-code-header',
    '--text-code', '--text-code-muted', '--text-primary', '--text-secondary', '--text-muted',
    '--accent-brand', '--accent-brand-fill', '--accent-brand-fg', '--accent-brand-soft',
    '--danger-fill', '--danger-fill-hover', '--bg-tooltip', '--text-tooltip',
    '--shadow-xs', '--shadow-sm', '--shadow-md', '--shadow-lg', '--radius-sm', '--radius-md', '--radius-lg',
  ];
  for (const key of required) {
    assert.ok(vars[key] && vars[key]!.trim().length > 0, `${label} 缺少 token ${key}`);
  }
  for (const surface of ['--bg-canvas', '--bg-sidebar', '--bg-surface', '--bg-surface-2', '--bg-elevated']) {
    assert.ok(ratioIn(vars, '--text-primary', surface) >= 4.5, `${label} --text-primary on ${surface} >= 4.5 (${ratioIn(vars, '--text-primary', surface).toFixed(2)})`);
    assert.ok(ratioIn(vars, '--text-secondary', surface) >= 4.5, `${label} --text-secondary on ${surface} >= 4.5 (${ratioIn(vars, '--text-secondary', surface).toFixed(2)})`);
    assert.ok(ratioIn(vars, '--text-muted', surface) >= 4.5, `${label} --text-muted on ${surface} >= 4.5 (${ratioIn(vars, '--text-muted', surface).toFixed(2)})`);
  }
  assert.ok(ratioIn(vars, '--text-user-bubble', '--bg-user-bubble') >= 4.5, `${label} 用户气泡文字对比度 >= 4.5`);
  assert.ok(ratioIn(vars, '--text-code', '--bg-code') >= 4.5, `${label} 代码块正文 >= 4.5`);
  assert.ok(ratioIn(vars, '--text-code-muted', '--bg-code') >= 4.5, `${label} 代码块次要文字 >= 4.5`);
  assert.ok(ratioIn(vars, '--accent-brand-fg', '--accent-brand-fill') >= 4.5, `${label} 实心按钮 fg/fill >= 4.5`);
  assert.ok(ratioIn(vars, '--accent-brand-fill', '--bg-surface') >= 4.5, `${label} accent-brand-fill on surface >= 4.5`);
  assert.ok(ratioIn(vars, '--text-tooltip', '--bg-tooltip') >= 4.5, `${label} tooltip 对比度 >= 4.5`);
  const dangerWhite = contrastRatio(parseCssColorOver('#ffffff', '#ffffff'), parseCssColorOver(vars['--danger-fill']!, '#ffffff'));
  assert.ok(dangerWhite >= 4.5, `${label} 危险按钮白字对比度 >= 4.5`);
}

function createFakeDocument(opts?: { omitHead?: boolean }) {
  const styleMap = new Map<string, string>();
  const style = {
    colorScheme: '',
    setProperty(name: string, value: string) {
      styleMap.set(name, String(value));
      (style as unknown as Record<string, string>)[name] = String(value);
    },
    removeProperty(name: string) {
      styleMap.delete(name);
      delete (style as unknown as Record<string, string>)[name];
    },
    getPropertyValue(name: string) {
      return styleMap.get(name) ?? '';
    },
  };
  const classes = new Set<string>();
  const dataset: Record<string, string> = {};
  const metaAttrs = new Map<string, string>([['content', '#f5f3ee']]);

  interface FakeStyleEl {
    id: string;
    textContent: string;
    tagName: string;
    attrs: Record<string, string>;
    parentNode: { removeChild: (child: FakeStyleEl) => void } | null;
    setAttribute(k: string, v: string): void;
    getAttribute(k: string): string | null;
  }

  const elements: FakeStyleEl[] = [];
  const head = {
    appendChild(el: FakeStyleEl) {
      if (!elements.includes(el)) {
        el.parentNode = {
          removeChild(child: FakeStyleEl) {
            const idx = elements.indexOf(child);
            if (idx >= 0) elements.splice(idx, 1);
          },
        };
        elements.push(el);
      }
      return el;
    },
  };

  function createElement(tag: string): FakeStyleEl {
    const el: FakeStyleEl = {
      id: '',
      textContent: '',
      tagName: tag.toUpperCase(),
      attrs: {},
      parentNode: null,
      setAttribute(k, v) { el.attrs[k] = String(v); if (k === 'id') el.id = String(v); },
      getAttribute(k) { return k in el.attrs ? el.attrs[k]! : (k === 'id' && el.id ? el.id : null); },
    };
    return el;
  }

  function matches(el: FakeStyleEl, selector: string): boolean {
    const trimmed = selector.trim();
    if (trimmed.startsWith('#')) return el.id === trimmed.slice(1);
    const mEq = trimmed.match(/^style\[([^=\]]+)="([^"]*)"\]$/);
    if (mEq) return el.tagName === 'STYLE' && el.attrs[mEq[1]!] === mEq[2];
    const mHas = trimmed.match(/^style\[([^=\]]+)\]$/);
    if (mHas) return el.tagName === 'STYLE' && mHas[1]! in el.attrs;
    if (trimmed === 'style') return el.tagName === 'STYLE';
    return false;
  }

  const doc: Record<string, any> = {
    documentElement: {
      dataset,
      style,
      classList: {
        toggle(name: string, force?: boolean) {
          if (force === undefined) {
            if (classes.has(name)) classes.delete(name);
            else classes.add(name);
            return classes.has(name);
          }
          if (force) classes.add(name);
          else classes.delete(name);
          return force;
        },
        contains(name: string) {
          return classes.has(name);
        },
      },
      setAttribute(k: string, v: string) {
        if (k.startsWith('data-')) {
          const camel = k.slice(5).replace(/-([a-z])/g, (_m, ch) => ch.toUpperCase());
          dataset[camel] = v;
        }
      },
    },
    createElement,
    querySelector(selector: string) {
      if (selector === 'meta[name="theme-color"]') {
        return {
          setAttribute: (k: string, v: string) => metaAttrs.set(k, v),
          getAttribute: (k: string) => metaAttrs.get(k) ?? null,
        };
      }
      if (selector.includes('data-theme-pack-css') || selector.startsWith('#')) {
        return elements.find((el) => matches(el, selector)) ?? null;
      }
      return null;
    },
    querySelectorAll(selector: string) {
      return elements.filter((el) => matches(el, selector));
    },
    getElementById(id: string) {
      return elements.find((el) => el.id === id) ?? null;
    },
  };
  if (!opts?.omitHead) doc.head = head;
  else doc.head = null;

  return { doc, dataset, classes, styleMap, metaAttrs, elements, head };
}

function createFakeWindow(initialStore?: Record<string, string>) {
  const store = new Map<string, string>(Object.entries(initialStore ?? {}));
  return {
    store,
    win: {
      localStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => { store.set(key, String(value)); },
        removeItem: (key: string) => { store.delete(key); },
      },
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }),
      addEventListener() {},
      removeEventListener() {},
    } as Record<string, any>,
  };
}


test('主题选择校验、默认值与旧 5 套主题拆除：不再写死预设白名单', () => {
  assert.equal(themeMod.THEME_STORAGE_KEY, 'pibot:theme');
  assert.equal(themeMod.THEME_PRESET_STORAGE_KEY, 'pibot:theme-preset');
  assert.equal(themeMod.DEFAULT_THEME_PRESET, 'base');
  assert.equal(themeMod.SKIN_BOOT_STORAGE_KEY, 'pibot:skin-boot');
  assert.equal(themeMod.THEME_TOKENS_STORAGE_KEY, 'pibot:theme-tokens');

  assert.equal(themeMod.isValidThemePreset('imessage'), true);
  assert.equal(themeMod.isValidThemePreset('my-custom-pack'), true);
  assert.equal(themeMod.isValidThemePreset(''), false);
  assert.equal(themeMod.isValidThemePreset('   '), false);
  assert.equal(themeMod.isValidThemePreset(null), false);
  assert.equal(themeMod.isValidThemePreset(123), false);

  // 兼容导出存在且不含旧的 5 套主题 id（防止线 B 尚未迁移时编译失败或渲染出旧主题列表）
  assert.ok(Array.isArray(themeMod.THEME_PRESETS));
  const compatIds = themeMod.THEME_PRESETS.map((p) => p.id);
  for (const legacyId of ['warm-neutral', 'cool-slate', 'ocean-indigo', 'plum-violet', 'air-editorial']) {
    assert.ok(!compatIds.includes(legacyId), `THEME_PRESETS 兼容导出不应再包含已拆除预设 ${legacyId}`);
  }

  assert.equal(themeMod.getRegisteredThemePacks().length, 0, '平台内核默认不预置任何注册主题包');
  assert.equal(themeMod.getThemePack('warm-neutral'), undefined, 'getThemePack(id) 未注册时返回 undefined');
  assert.equal(themeMod.getThemePack('cool-slate'), undefined);
  assert.equal(themeMod.getThemePack('ocean-indigo'), undefined);
  assert.equal(themeMod.getThemePack('plum-violet'), undefined);
  assert.equal(themeMod.getThemePack('air-editorial'), undefined);
  assert.equal(themeMod.BASE_FALLBACK_THEME_PACK.id, 'base');
  assert.equal(themeMod.getThemePack()?.id, 'base');
});

test('index.css 仅保留 @import 聚合，tokens.css 仅保留 :root 与 :root.dark/.dark 基础兜底，不再包含旧预设块；main.tsx 不再 import theme-packs.css', () => {
  const indexCss = readWebSource('index.css');
  assert.ok(!indexCss.includes('data-theme-preset'), 'index.css 不应再包含任何 data-theme-preset 预设选择器');
  assert.ok(indexCss.includes('@import "./styles/tokens.css"'), 'index.css 应聚合引入 styles/tokens.css');
  const css = readWebSource('styles/tokens.css');
  assert.ok(!css.includes('data-theme-preset'), 'tokens.css 不应再包含任何 data-theme-preset 预设选择器');
  const rootVars = extractCssVarBlock(css, ':root {');
  const darkBody = css.includes(':root.dark, .dark')
    ? extractCssVarBlock(css, ':root.dark, .dark')
    : extractCssVarBlock(css, '.dark');
  assert.ok(Object.keys(rootVars).length >= 60, ':root 基础 token 数量齐全');
  assert.equal(JSON.stringify(Object.keys(rootVars).sort()), JSON.stringify(Object.keys(darkBody).sort()), ':root 与 dark 变量键集完全一致');

  const mainSrc = readWebSource('main.tsx');
  assert.ok(!mainSrc.includes('theme-packs.css'), 'main.tsx 不应再引入 styles/theme-packs.css');
  assert.ok(mainSrc.includes('applyThemeToDocument('), 'main.tsx 启动时应主动应用主题以接管首屏快照');

  const legacyJson = JSON.parse(
    fs.readFileSync(path.join(repoRoot, 'docs', 'theme-presets-legacy-tokens.json'), 'utf8'),
  ) as { presets: Array<{ id: string; light: Record<string, string>; dark: Record<string, string> }> };
  assert.deepEqual(legacyJson.presets.map((p) => p.id), ['warm-neutral', 'cool-slate', 'ocean-indigo', 'plum-violet', 'air-editorial']);
  for (const p of legacyJson.presets) {
    assert.equal(Object.keys(p.light).length, 62, `${p.id} 留档 light 62 个变量`);
    assert.equal(Object.keys(p.dark).length, 62, `${p.id} 留档 dark 62 个变量`);
  }
});

test('base 兜底 light/dark 与动态注册的测试主题包均满足 WCAG AA (>= 4.5:1) 与完整 token', () => {
  assertWcagAaTokens('base light', themeMod.BASE_FALLBACK_THEME_PACK.light);
  assertWcagAaTokens('base dark', themeMod.BASE_FALLBACK_THEME_PACK.dark);

  // 一个自定义蓝色系测试主题包（验证第三方主题注册后的 token 也能通过 WCAG AA）
  const demoPack: ThemePack = {
    id: 'test-demo-blue',
    label: '演示蓝调',
    description: '测试用自定义注册主题',
    light: {
      ...themeMod.BASE_FALLBACK_THEME_PACK.light,
      '--bg-canvas': '#f4f7fc',
      '--bg-sidebar': '#eaf0fa',
      '--bg-surface': '#ffffff',
      '--bg-surface-2': '#e6edf8',
      '--bg-elevated': '#ffffff',
      '--bg-user-bubble': '#dbe8fd',
      '--text-primary': '#0f172a',
      '--text-secondary': '#334155',
      '--text-muted': '#475569',
      '--accent-brand': '#1d4ed8',
      '--accent-brand-fill': '#1d4ed8',
      '--accent-brand-fg': '#ffffff',
      '--accent-brand-soft': 'rgba(29, 78, 216, 0.10)',
    },
    dark: {
      ...themeMod.BASE_FALLBACK_THEME_PACK.dark,
      '--bg-canvas': '#0b1220',
      '--bg-sidebar': '#0f172a',
      '--bg-surface': '#131e33',
      '--bg-surface-2': '#1b2a44',
      '--bg-elevated': '#1e2d4a',
      '--bg-user-bubble': '#1e3a6e',
      '--text-primary': '#f1f5f9',
      '--text-secondary': '#cbd5e1',
      '--text-muted': '#a8b6cc',
      '--accent-brand': '#60a5fa',
      '--accent-brand-fill': '#60a5fa',
      '--accent-brand-fg': '#0b1220',
      '--accent-brand-soft': 'rgba(59, 130, 246, 0.18)',
    },
  };
  assertWcagAaTokens('demoPack light', demoPack.light);
  assertWcagAaTokens('demoPack dark', demoPack.dark);
});

test('主题包注册中心：注册/重复 id 覆盖恢复/注销回退、订阅通知、<html> 内联变量增删清理与 <style data-theme-pack-css> 生命周期', () => {
  const prevWindow = (globalThis as any).window;
  const prevDocument = (globalThis as any).document;
  const { doc, dataset, classes, styleMap, elements, metaAttrs } = createFakeDocument();
  const prevBootVars = (globalThis as any).__PI_BOT_BOOT_VARS__;
  (globalThis as any).__PI_BOT_BOOT_VARS__ = [];
  const { win, store } = createFakeWindow();
  (globalThis as any).window = win;
  (globalThis as any).document = doc;

  const cleanups: Array<() => void> = [];
  try {
    themeMod.setStoredTheme('auto');
    themeMod.setStoredThemePreset('base');
    // Clear inline vars applied by base before testing pack-specific tracking.
    for (const k of Array.from(styleMap.keys())) styleMap.delete(k);

    const packA: ThemePack = {
      id: 'reg-a',
      label: '主题A',
      description: 'A',
      light: { '--bg-canvas': '#101010', '--custom-only-a': 'yes-a', '--radius-md': '10px' },
      dark: { '--bg-canvas': '#000000', '--custom-only-a': 'yes-a-dark' },
      css: '[data-theme-preset="reg-a"] .pb-card { border-radius: 14px; }',
      iconPack: { surface: 'soft-card', shape: 'circle', solidFg: '#111111' },
    };
    const packB: ThemePack = {
      id: 'reg-b',
      label: '主题B',
      description: 'B',
      light: { '--bg-canvas': '#202020' },
      dark: { '--bg-canvas': '#111111' },
      iconPack: { surface: 'tinted-duotone', strokeScale: 0.9 },
    };

    let notified = 0;
    const unsub = themeMod.subscribeThemePacks(() => { notified += 1; });
    cleanups.push(unsub);

    cleanups.push(themeMod.registerThemePack(packA));
    cleanups.push(themeMod.registerThemePack(packB));
    assert.equal(themeMod.getRegisteredThemePacks().length, 2);
    assert.ok(notified >= 2, '注册时通知 subscribeThemePacks 订阅者');
    assert.equal(themeMod.getThemePack('reg-a')?.label, '主题A');

    // 先选中未注册的 id（模拟主题插件尚未异步加载）：回退 base 颜色但保留 data-theme-preset
    themeMod.setStoredThemePreset('future-plugin-pack');
    assert.equal(dataset.themePreset, 'future-plugin-pack');
    assert.equal(styleMap.has('--bg-canvas'), false, '回落 base 时不写内联变量，交给 :root 兜底');

    // 随后插件异步 registerThemePack：立即自动接管
    const unregisterLate = themeMod.registerThemePack({
      id: 'future-plugin-pack',
      label: '迟到主题',
      description: '',
      light: { '--bg-canvas': '#334155' },
      dark: { '--bg-canvas': '#0f172a' },
    });
    assert.equal(styleMap.get('--bg-canvas'), '#334155', '迟到注册的当前主题应立即生效');

    // 切到 reg-a（浅色）
    themeMod.setStoredTheme('light');
    themeMod.setStoredThemePreset('reg-a');
    assert.equal(dataset.themePreset, 'reg-a');
    assert.equal(dataset.theme, 'light');
    assert.equal(classes.has('dark'), false);
    assert.equal(styleMap.get('--bg-canvas'), '#101010');
    assert.equal(styleMap.get('--custom-only-a'), 'yes-a');
    assert.equal(styleMap.get('--radius-md'), '10px');
    // Tailwind / Radix HSL 桥接变量自动生成三元组
    assert.match(styleMap.get('--background') ?? '', /^\d+(\.\d+)? \d+(\.\d+)?% \d+(\.\d+)?%$/);

    // <style data-theme-pack-css="reg-a"> 挂载；bootCss 进入快照
    const packStyles = elements.filter((el) => el.attrs['data-theme-pack-css']);
    assert.equal(packStyles.length, 1);
    assert.equal(packStyles[0]!.attrs['data-theme-pack-css'], 'reg-a');
    assert.ok(packStyles[0]!.textContent.includes('border-radius: 14px'));

    const snapRaw = store.get('pibot:skin-boot');
    assert.ok(snapRaw, '应用主题后自动写入首屏快照');
    assert.equal(store.get('pibot:theme-tokens'), snapRaw, '同步镜像到 pibot:theme-tokens');
    const snap = JSON.parse(snapRaw);
    assert.equal(snap.v, 1);
    assert.equal(snap.skin, 'reg-a');
    assert.equal(snap.light['--custom-only-a'], 'yes-a');
    assert.equal(snap.dark['--custom-only-a'], 'yes-a-dark');
    assert.equal(snap.dataAttrs['data-theme-preset'], 'reg-a');
    assert.equal(snap.css, packStyles[0]!.textContent, '快照 css 与正式 <style data-theme-pack-css> 字节级一致');
    assert.equal(snap.bootCss, undefined, '不再写入旧 bootCss 字段');

    // chrome.cardTopAccent 未显式写 css 时自动生成 2px 顶条规则
    const offChrome = themeMod.registerThemePack({
      id: 'reg-chrome',
      label: '顶条主题',
      description: '',
      light: { '--bg-canvas': '#ffffff' },
      dark: { '--bg-canvas': '#111111' },
      chrome: { cardTopAccent: true },
    });
    themeMod.setStoredThemePreset('reg-chrome');
    const chromeStyle = elements.find((el) => el.attrs['data-theme-pack-css'] === 'reg-chrome');
    assert.ok(chromeStyle && chromeStyle.textContent.includes('[data-decision-surface]') && chromeStyle.textContent.includes('border-top: 2px solid var(--accent-brand)'));
    offChrome();
    themeMod.setStoredThemePreset('reg-a');

    // 切到 dark：dark 字典生效
    themeMod.applyThemeToDocument('dark', false);
    assert.equal(classes.has('dark'), true);
    assert.equal(styleMap.get('--bg-canvas'), '#000000');
    assert.equal(styleMap.get('--custom-only-a'), 'yes-a-dark');
    assert.equal(metaAttrs.get('content'), '#000000');

    // 切到 reg-b：reg-a 写过、reg-b 没有的变量被 removeProperty 清掉，style 标签也只保留 reg-b
    themeMod.setStoredThemePreset('reg-b');
    assert.equal(styleMap.get('--bg-canvas'), '#202020'); // 当前 light？applyThemeToDocument 用 getStoredTheme()='light'
    assert.equal(styleMap.has('--custom-only-a'), false, '上一个主题独有变量必须被清理，防止串色');
    const packStylesAfterSwitch = elements.filter((el) => el.attrs['data-theme-pack-css']);
    assert.equal(packStylesAfterSwitch.length, 0, '切到无 css 的 reg-b 时清理旧主题的 <style>');

    // 重复 id 覆盖 + 注销恢复
    const countBeforeOverride = themeMod.getRegisteredThemePacks().length;
    const unregisterOverride = themeMod.registerThemePack({
      ...packB,
      label: '主题B-覆盖版',
      light: { '--bg-canvas': '#abcdef' },
      dark: { '--bg-canvas': '#123456' },
    });
    assert.equal(themeMod.getRegisteredThemePacks().length, countBeforeOverride, '重复 id 覆盖不增加列表长度');
    assert.equal(themeMod.getThemePack('reg-b')?.label, '主题B-覆盖版');
    assert.equal(styleMap.get('--bg-canvas'), '#abcdef', '覆盖当前激活 id 后立即重应用');
    unregisterOverride();
    assert.equal(themeMod.getThemePack('reg-b')?.label, '主题B', '注销覆盖项后恢复原注册');
    assert.equal(styleMap.get('--bg-canvas'), '#202020');

    // 注销当前主题包：回退 base 兜底且清掉自定义变量
    unregisterLate();
    for (const fn of cleanups) fn();
    cleanups.length = 0;
    assert.equal(themeMod.getRegisteredThemePacks().length, 0);
    assert.equal(themeMod.getThemePack('reg-a'), undefined);
    themeMod.applyThemeToDocument('light', false);
    assert.equal(styleMap.has('--bg-canvas'), false, '注销后回退 base 兜底，清理全部内联变量交给 :root');
    assert.equal(styleMap.has('--custom-only-a'), false);
    assert.ok(elements.filter((el) => el.attrs['data-theme-pack-css']).length === 0);

    // localStorage.setItem 抛错时内存态仍生效
    win.localStorage = {
      getItem: () => null,
      setItem: () => { throw new Error('QuotaExceededError'); },
      removeItem: () => {},
    };
    themeMod.setStoredThemePreset('in-memory-only');
    assert.equal(themeMod.getStoredThemePreset(), 'in-memory-only');
  } finally {
    for (const fn of cleanups) fn();
    if (prevBootVars === undefined) delete (globalThis as any).__PI_BOT_BOOT_VARS__;
    else (globalThis as any).__PI_BOT_BOOT_VARS__ = prevBootVars;
    (globalThis as any).window = prevWindow;
    (globalThis as any).document = prevDocument;
  }
});

test('首屏快照体积保护与额外 data 属性：统一使用 css 字段，上限与 web/index.html 对齐，超限丢弃 CSS 保留 token', () => {
  assert.equal(themeMod.SKIN_BOOT_MAX_BYTES, 192 * 1024);
  assert.equal(themeMod.SKIN_BOOT_CSS_MAX_BYTES, 96 * 1024);
  const indexHtml = fs.readFileSync(path.join(webRoot, 'index.html'), 'utf8');
  assert.ok(indexHtml.includes(`rawBoot.length <= ${themeMod.SKIN_BOOT_MAX_BYTES}`), 'index.html rawBoot 上限需与 SKIN_BOOT_MAX_BYTES 一致');
  assert.ok(indexHtml.includes(`cssText.length <= ${themeMod.SKIN_BOOT_CSS_MAX_BYTES}`), 'index.html cssText 上限需与 SKIN_BOOT_CSS_MAX_BYTES 一致');
  assert.ok(!indexHtml.includes('snap.bootCss'), 'index.html 不再读取旧 bootCss 字段');
  assert.ok(indexHtml.indexOf('id="pibot-boot-splash"') > indexHtml.indexOf('id="root"'), '静态 splash 位于 #root 之外');

  const prevWindow = (globalThis as any).window;
  const prevDocument = (globalThis as any).document;
  const { doc } = createFakeDocument();
  const { win, store } = createFakeWindow({ 'pibot:theme-preset': 'base' });
  (globalThis as any).window = win;
  (globalThis as any).document = doc;
  try {
    themeMod.persistThemeBootSnapshot({ 'data-skin': 'custom-skin', 'data-pb-skin': 'pb-legacy', 'data-pb-density': 'compact' }, 'body { color: red; }');
    let snap = JSON.parse(store.get('pibot:skin-boot')!);
    assert.equal(snap.dataAttrs['data-skin'], 'custom-skin');
    assert.equal(snap.dataAttrs['data-pb-density'], 'compact');
    assert.equal(snap.dataAttrs['data-pb-skin'], 'pb-legacy');
    assert.equal(snap.css, 'body { color: red; }');
    assert.equal(snap.bootCss, undefined, '快照不再写入旧 bootCss 字段');

    // Full minified skin CSS (~30KB, larger than the old 24KB cap) must be preserved in snapshot.
    const mediumCss = `/* ${'x'.repeat(32 * 1024)} */`;
    themeMod.persistThemeBootSnapshot(undefined, mediumCss);
    snap = JSON.parse(store.get('pibot:skin-boot')!);
    assert.equal(snap.css, mediumCss, '32KB 完整主题 CSS 必须完整写入快照');

    const hugeCss = `/* ${'x'.repeat(100 * 1024)} */`;
    themeMod.persistThemeBootSnapshot(undefined, hugeCss);
    snap = JSON.parse(store.get('pibot:skin-boot')!);
    assert.equal(snap.css, undefined, '超过 96KB 的 css 不写入快照');
    assert.ok(snap.light && typeof snap.light === 'object', 'light 字典字段仍保留');
  } finally {
    (globalThis as any).window = prevWindow;
    (globalThis as any).document = prevDocument;
  }
});

function extractIndexHtmlInlineScript(): string {
  const html = fs.readFileSync(path.join(webRoot, 'index.html'), 'utf8');
  const match = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(match, 'web/index.html 必须包含首屏内联 <script>');
  assert.ok(!html.includes('themeColors'), 'index.html 不应再含旧 themeColors 映射');
  return match[1]!;
}

function runBootScript(localStorageEntries: Record<string, string>, systemDark = false) {
  const code = extractIndexHtmlInlineScript();
  // Syntax check first.
  assert.doesNotThrow(() => new Function(code), '首屏脚本必须能通过 JS 语法编译');

  const appendedStyles: Array<{ id: string; textContent: string }> = [];
  const attrs: Record<string, string> = {};
  const styleProps: Record<string, string> = {};
  const classes = new Set<string>();
  const meta = { content: '', setAttribute(_k: string, v: string) { meta.content = v; } };

  const root = {
    dataset: {} as Record<string, string>,
    classList: {
      toggle(name: string, force?: boolean) {
        if (force) classes.add(name);
        else classes.delete(name);
      },
    },
    style: {
      colorScheme: '',
      setProperty(k: string, v: string) { styleProps[k] = v; },
    },
    setAttribute(k: string, v: string) { attrs[k] = v; },
  };
  const head = {
    appendChild(el: { id: string; textContent: string }) {
      appendedStyles.push(el);
      return el;
    },
  };
  const store = new Map(Object.entries(localStorageEntries));
  const localStorage = {
    getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
    setItem: (k: string, v: string) => { store.set(k, String(v)); },
  };
  const document = {
    documentElement: root,
    head,
    createElement: () => ({ id: '', textContent: '' }),
    querySelector: (sel: string) => (sel === 'meta[name="theme-color"]' ? meta : null),
    getElementsByTagName: (tag: string) => (tag === 'head' ? [head] : []),
  };
  const windowObj = { matchMedia: () => ({ matches: systemDark }) };
  const fn = new Function('window', 'document', 'localStorage', 'navigator', code);
  fn(windowObj, document, localStorage, { languages: ['zh-CN'] });
  return { root, attrs, styleProps, classes, appendedStyles, meta, store, bootVars: (windowObj as any).__PI_BOT_BOOT_VARS__ };
}

test('web/index.html 首屏脚本：无快照/有快照（light/dark）/损坏 JSON/超限 CSS 均不抛错且首帧写入最终 token 与结构 CSS', () => {
  // 1. 无快照（首次访问或插件从未写过）
  const freshLight = runBootScript({ 'pibot:theme-preset': 'warm-neutral' }, false);
  assert.equal(freshLight.root.dataset.themePreset, 'warm-neutral', 'data-theme-preset 允许任意非空 id，不做白名单限制');
  assert.equal(freshLight.classes.has('dark'), false);
  assert.equal(freshLight.appendedStyles.length, 0);

  const freshDark = runBootScript({ 'pibot:theme': 'dark', 'pibot:theme-preset': 'imessage' }, false);
  assert.equal(freshDark.classes.has('dark'), true);
  assert.equal(freshDark.root.style.colorScheme, 'dark');

  // 2. 有合法快照：light / dark 各自挑对应字典
  const snap = {
    v: 1,
    skin: 'imessage',
    light: { '--bg-canvas': '#e8f0fe', '--radius-md': '18px', 'bad-name': 'red', '--evil': 'red; } body { display:none' },
    dark: { '--bg-canvas': '#101828', '--radius-md': '18px' },
    dataAttrs: { 'data-skin': 'imessage-ios', 'data-pb-skin': 'pb-imessage', 'data-theme': 'dark-should-ignore' },
    css: ':root[data-theme-preset="imessage"] .bubble { border-radius: 18px; }',
  };
  const lightRun = runBootScript({
    'pibot:theme': 'light',
    'pibot:theme-preset': 'imessage',
    'pibot:skin-boot': JSON.stringify(snap),
  }, true);
  assert.equal(lightRun.styleProps['--bg-canvas'], '#e8f0fe');
  assert.equal(lightRun.styleProps['--radius-md'], '18px');
  assert.ok(lightRun.bootVars.includes('--bg-canvas') && lightRun.bootVars.includes('--radius-md'), '首屏脚本记录写入的变量名供后续切换清理');
  assert.equal(lightRun.styleProps['--evil'], undefined, '拒绝带分号注入的 CSS 值');
  assert.equal(lightRun.attrs['data-skin'], 'imessage-ios');
  assert.equal(lightRun.attrs['data-pb-skin'], 'pb-imessage', '首屏脚本恢复 data-pb-skin 属性');
  assert.equal(lightRun.root.dataset.theme, 'light', '快照不得覆盖平台明暗 data-theme');
  assert.equal(lightRun.appendedStyles.length, 1);
  assert.equal(lightRun.appendedStyles[0]!.id, 'pibot-theme-boot-css');
  assert.equal(lightRun.meta.content, '#e8f0fe');

  const darkRun = runBootScript({
    'pibot:theme': 'auto',
    'pibot:theme-preset': 'imessage',
    'pibot:skin-boot': JSON.stringify(snap),
  }, true);
  assert.equal(darkRun.classes.has('dark'), true, 'auto + matchMedia dark 命中深色');
  assert.equal(darkRun.styleProps['--bg-canvas'], '#101828');

  // 兼容 theme-tokens 键
  const themeTokensRun = runBootScript({
    'pibot:theme': 'light',
    'pibot:theme-tokens': JSON.stringify(snap),
  }, false);
  assert.equal(themeTokensRun.styleProps['--bg-canvas'], '#e8f0fe');

  // 3. 损坏 JSON / localStorage 抛异常 / 超大快照
  assert.doesNotThrow(() => runBootScript({ 'pibot:skin-boot': '{broken json' }, false));
  // 32KB (> old 24KB cap, <= 96KB new cap) must inject cleanly on first paint.
  const fullSkinCss = 'a{color:red}'.repeat(2700);
  const fullRun = runBootScript({ 'pibot:skin-boot': JSON.stringify({ ...snap, css: fullSkinCss }) }, false);
  assert.equal(fullRun.appendedStyles.length, 1, '32KB 完整主题 CSS 必须正常注入首屏 style');
  assert.equal(fullRun.appendedStyles[0]!.textContent, fullSkinCss);

  assert.doesNotThrow(() => runBootScript({ 'pibot:skin-boot': JSON.stringify({ ...snap, css: 'x'.repeat(100 * 1024) }) }, false));
  const oversized = runBootScript({ 'pibot:skin-boot': JSON.stringify({ ...snap, css: 'x'.repeat(100 * 1024) }) }, false);
  assert.equal(oversized.appendedStyles.length, 0, '超过 96KB 的 css 不插入首屏 style，但 token 仍写入');
  assert.equal(oversized.styleProps['--bg-canvas'], '#e8f0fe');
});

test('BotAvatarIcon 支持 iconPack（surface/shape/solidFg/strokeScale）并跟随当前激活注册主题包', async () => {
  const prevWindow = (globalThis as any).window;
  const prevDocument = (globalThis as any).document;
  const { doc } = createFakeDocument();
  const { win } = createFakeWindow({ 'pibot:theme-preset': 'base' });
  (globalThis as any).window = win;
  (globalThis as any).document = doc;

  const disposePacks: Array<() => void> = [];
  try {
    const defaultSurface = resolveAvatarIconSurface(undefined);
    assert.equal(defaultSurface.surface, 'solid');
    assert.equal(defaultSurface.shape, 'squircle');
    assert.equal(defaultSurface.strokeScale, 1);

    assert.deepEqual(
      resolveAvatarIconSurface({ iconPack: { surface: 'soft-card', shape: 'rounded', solidFg: '#123456', strokeScale: 1.1 } }).surface,
      'soft-card',
    );
    const softResolved = resolveAvatarIconSurface({ iconPack: { surface: 'soft-card', shape: 'rounded', solidFg: '#123456' } });
    assert.equal(softResolved.shape, 'rounded');
    assert.equal(softResolved.solidFg, '#123456');
    assert.equal(resolveAvatarIconSurface({ iconPack: { surface: 'circle' } }).shape, 'circle', 'surface=circle 自动使用正圆');
    assert.equal(resolveAvatarIconSurface({ iconPack: { surface: 'soft-card' } }, 'solid').shape, 'squircle');

    // 注册自定义主题包并激活，验证 BotAvatarIcon 通过 useActiveThemePack 响应
    disposePacks.push(themeMod.registerThemePack({
      id: 'avatar-pack-test',
      label: '头像测试主题',
      description: '',
      light: themeMod.BASE_FALLBACK_THEME_PACK.light,
      dark: themeMod.BASE_FALLBACK_THEME_PACK.dark,
      iconPack: { surface: 'soft-card', shape: 'rounded', strokeScale: 1.25, solidFg: '#0f172a' },
    }));
    themeMod.setStoredThemePreset('avatar-pack-test');

    const tree = renderElement(h(BotAvatarIcon, { avatar: { icon: 'code', color: '#10b981' }, name: 'Coder' }));
    try {
      const json = tree.json();
      assert.ok(json.includes('"data-avatar-surface":"soft-card"'), `应渲染 soft-card 头像，实际: ${json.slice(0, 400)}`);
      assert.ok(json.includes('"data-avatar-shape":"rounded"'));
      assert.ok(json.includes('"data-avatar-container":""'), '内层容器带 data-avatar-container 供主题 CSS 覆写');
      assert.ok(json.includes('pb-avatar-box'), '内层容器带 pb-avatar-box 语义类名');
      assert.ok(json.includes('"strokeWidth":2.5'), 'strokeScale 1.25 作用于 md 2px 描边得到 2.5');
      assert.ok(json.includes('rounded-[10px]'), 'rounded 形状使用更柔和的圆角');
    } finally {
      tree.unmount();
    }

    // surfaceOverride 只覆盖 surface 并把 strokeScale 归 1
    const overrideTree = renderElement(h(BotAvatarIcon, { avatar: { icon: 'code', color: '#10b981' }, name: 'Coder', surfaceOverride: 'solid' }));
    try {
      const json = overrideTree.json();
      assert.ok(json.includes('"data-avatar-surface":"solid"'));
      assert.ok(json.includes('"strokeWidth":2'), 'override 时 strokeScale 归 1');
    } finally {
      overrideTree.unmount();
    }

    // 注销主题包后回到平台默认 base frameless
    themeMod.setStoredThemePreset('base');
    const baseHtml = await renderUi(h(BotAvatarIcon, { avatar: { icon: 'code', color: '#10b981' }, name: 'Coder' }));
    assert.ok(baseHtml.includes('data-avatar-surface="frameless"'));
    assert.ok(baseHtml.includes('data-avatar-container=""'));
  } finally {
    for (const fn of disposePacks) fn();
    (globalThis as any).window = prevWindow;
    (globalThis as any).document = prevDocument;
  }
});

test('双色调与 soft-card 头像在 base 浅/深底色上，BOT_COLORS 10 色对比度均 >= 3:1（WCAG 1.4.11）', async () => {
  const { BOT_COLORS } = await importWeb<{ BOT_COLORS: Array<{ id: string; value: string }> }>('lib/botIcons');
  const lightVars = themeMod.BASE_FALLBACK_THEME_PACK.light;
  const darkVars = themeMod.BASE_FALLBACK_THEME_PACK.dark;

  function resolveMix(expr: string, vars: Record<string, string>): Rgb {
    const m = expr.match(/^color-mix\(in srgb,\s*(.+?)\s+([\d.]+)%,\s*(.+)\)$/);
    assert.ok(m, `无法解析 color-mix: ${expr}`);
    const resolveArg = (raw: string): string => {
      const t = raw.trim();
      const vm = t.match(/^var\((--[a-z0-9-]+)\)$/i);
      return (vm ? vars[vm[1]!] : undefined) ?? vars[t] ?? t;
    };
    const a = parseCssColorOver(resolveArg(m[1]!), '#ffffff');
    const b = parseCssColorOver(resolveArg(m[3]!), '#ffffff');
    const p = Number(m[2]) / 100;
    return [0, 1, 2].map((i) => Math.round(a[i]! * p + b[i]! * (1 - p))) as unknown as Rgb;
  }

  for (const [mode, vars] of [['light', lightVars], ['dark', darkVars]] as const) {
    for (const color of BOT_COLORS) {
      for (const style of [duotoneSurfaceStyle(color.value, mode === 'dark'), softCardSurfaceStyle(color.value, mode === 'dark')]) {
        const bg = resolveMix(style.backgroundColor, vars);
        const fg = resolveMix(style.color, vars);
        assert.ok(contrastRatio(fg, bg) >= 3, `${mode} ${color.id} 头像图标对比度 ${contrastRatio(fg, bg).toFixed(2)} < 3`);
      }
    }
  }
});

test('motion/react 在 client-bundler 中共享映射且不重复打包，pi-bot/client 同时导出 motion 相关 API', async () => {
  const { KernelClientBundler } = await import(
    pathToFileURL(path.join(repoRoot, 'src', 'kernel', 'host', 'client-bundler.ts')).href
  ) as typeof import('../src/kernel/host/client-bundler.js');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-motion-shim-'));
  const prevModules = (globalThis as Record<string, unknown>).__PI_BOT_MODULES__;
  try {
    fs.writeFileSync(
      path.join(tmpDir, 'client.tsx'),
      [
        "import React from 'react';",
        "import { motion, AnimatePresence, LayoutGroup, MotionConfig, useReducedMotion } from 'motion/react';",
        "import { motion as sdkMotion, AnimatePresence as SdkPresence } from 'pi-bot/client';",
        "export default function Comp() {",
        "  return React.createElement(motion.div, { layout: true }, AnimatePresence && LayoutGroup && MotionConfig && useReducedMotion && sdkMotion === motion && SdkPresence === AnimatePresence ? 'ok' : 'bad');",
        "}",
      ].join('\n'),
      'utf8',
    );

    const bundler = new KernelClientBundler();
    const compiled = await bundler.bundle('motion-shim-test', tmpDir, 'client.tsx');
    assert.match(compiled.code, /__PI_BOT_MODULES__\?\.?\[?['"]motion\/react['"]/);
    assert.ok(compiled.code.includes("['motion/react']") || compiled.code.includes("['motion\\/react']") || compiled.code.includes('motion/react'), '产物引用共享 motion/react');
    assert.ok(!compiled.code.includes('framer-motion'), '不应内联打包 framer-motion 实现');
    assert.ok(compiled.bytes < 5 * 1024, `共享 shim 后产物应很小，实际 ${compiled.bytes} 字节`);

    const fakeMotionDiv = 'motion.div.token';
    const fakeAnimatePresence = 'AnimatePresence.token';
    const motionModule = {
      motion: new Proxy({}, { get: () => fakeMotionDiv }),
      AnimatePresence: fakeAnimatePresence,
      LayoutGroup: 'LayoutGroup.token',
      MotionConfig: 'MotionConfig.token',
      useReducedMotion: () => false,
    };
    const { PI_BOT_CLIENT_EXPORTS } = await import('../src/contracts/kernel-client.js');
    const sdk = {
      ...Object.fromEntries(PI_BOT_CLIENT_EXPORTS.map((k) => [k, () => null])),
      ...motionModule,
      defineClientPlugin: (x: unknown) => x,
    };
    (globalThis as Record<string, unknown>).__PI_BOT_MODULES__ = {
      react: react(),
      'react/jsx-runtime': { jsx: () => null, jsxs: () => null, Fragment: 'Fragment' },
      'motion/react': motionModule,
      'pi-bot/client': sdk,
    };
    const outFile = path.join(tmpDir, 'out.mjs');
    fs.writeFileSync(outFile, compiled.code, 'utf8');
    const mod = await import(`${pathToFileURL(outFile).href}?t=${Date.now()}`) as { default: (props: Record<string, unknown>) => any };
    const vnode = mod.default({});
    assert.equal(vnode.type, fakeMotionDiv);
    assert.equal(vnode.props.children, 'ok');

    // 源码级确认 platformModules 同时提供 'motion/react' 入口与 sdk motion 字段
    const platformModulesSrc = readWebSource('plugins/platformModules.ts');
    assert.ok(platformModulesSrc.includes("'motion/react'"));
    for (const name of ['motion', 'AnimatePresence', 'useReducedMotion', 'LayoutGroup', 'MotionConfig']) {
      assert.ok(platformModulesSrc.includes(name), `platformModules.ts 应导出 ${name}`);
    }
  } finally {
    if (prevModules === undefined) delete (globalThis as Record<string, unknown>).__PI_BOT_MODULES__;
    else (globalThis as Record<string, unknown>).__PI_BOT_MODULES__ = prevModules;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});


test('AppSettingsTabMeta 支持可选 group 与 icon，slot-catalog 描述同步更新', async () => {
  const typesSrc = readWebSource('plugins/types.ts');
  assert.match(typesSrc, /interface AppSettingsTabMeta[\s\S]*group\?:\s*'appearance'\s*\|\s*'extensions';/);
  assert.match(typesSrc, /interface AppSettingsTabMeta[\s\S]*icon\?:\s*React\.ComponentType<\{\s*className\?:\s*string\s*\}>;/);

  const catalog = await import(path.join(repoRoot, 'src', 'kernel', 'creator', 'slot-catalog.ts')) as {
    SLOT_CATALOG?: Array<{ name: string; description: string }>;
  };
  const fsSrc = fs.readFileSync(path.join(repoRoot, 'src', 'kernel', 'creator', 'slot-catalog.ts'), 'utf8');
  assert.ok(fsSrc.includes('app.settings.tab') && fsSrc.includes('group?:') && fsSrc.includes('appearance') && fsSrc.includes('extensions') && fsSrc.includes('icon?:'), 'slot-catalog.ts 描述包含 group 与 icon 字段');
  void catalog;

  const scoped = await importWeb<{ slotRegistry: any }>('plugins/slotRegistry');
  assert.equal(typeof scoped.slotRegistry.forPlugin('test-meta-check').registerKeyed, 'function');
});

test('SYNCED_THEME_CSS_VARS 在 base 浅/深模式下均可通过 getComputedStyle 读取到非空值', async () => {
  const { SYNCED_THEME_CSS_VARS, readDocumentThemeSnapshot } = await importWeb<{
    SYNCED_THEME_CSS_VARS: readonly string[];
    readDocumentThemeSnapshot: () => { theme: 'light' | 'dark'; cssVars: Record<string, string> };
  }>('features/chat/lib/sandboxedIframe');

  const prevWindow = (globalThis as any).window;
  const prevDocument = (globalThis as any).document;
  const lightVars = themeMod.BASE_FALLBACK_THEME_PACK.light;
  try {
    (globalThis as any).document = {
      documentElement: {
        dataset: { theme: 'light', themePreset: 'custom-any-id' },
        classList: { contains: () => false },
      },
    };
    (globalThis as any).window = {
      matchMedia: () => ({ matches: false }),
      getComputedStyle: () => ({ getPropertyValue: (name: string) => lightVars[name] ?? '' }),
    };
    const snap = readDocumentThemeSnapshot();
    assert.equal(snap.theme, 'light');
    for (const name of SYNCED_THEME_CSS_VARS) {
      assert.ok(snap.cssVars[name], `沙盒变量 ${name} 应有值`);
    }
  } finally {
    (globalThis as any).window = prevWindow;
    (globalThis as any).document = prevDocument;
  }
});

test('SSR 安全：useThemePreset / useThemePack / useThemePacks 在无 window/document 下不抛错', async () => {
  const hooks = await importWeb<{
    useThemePreset: () => { preset: string };
    useThemePack: () => ThemePack;
    useThemePacks: () => readonly ThemePack[];
    useThemeMode: () => { mode: string; isDark: boolean };
  }>('lib/theme');
  function Probe() {
    const { preset } = hooks.useThemePreset();
    const pack = hooks.useThemePack();
    const packs = hooks.useThemePacks();
    const { mode } = hooks.useThemeMode();
    return h('div', { 'data-preset': preset, 'data-pack': pack.id, 'data-count': packs.length, 'data-mode': mode });
  }
  const html = await renderUi(h(Probe));
  assert.ok(html.includes('data-pack="base"'), `SSR 下默认回落 base，实际 ${html}`);
  assert.ok(html.includes('data-mode="auto"'));
});

test('首屏启动时序保护：主题插件未注册前 applyThemeToDocument 不清 boot 变量/样式/快照，注册后先插正式 style 再移除 boot style 且字节级一致', async () => {
  assert.equal(themeMod.UNREGISTERED_THEME_PACK_GRACE_MS, 3000, '默认未注册保护超时与 splash 上限对齐为 3000ms');

  const prevWindow = (globalThis as any).window;
  const prevDocument = (globalThis as any).document;
  const prevBootVars = (globalThis as any).__PI_BOT_BOOT_VARS__;

  const imessagePack: ThemePack = {
    id: 'imessage',
    label: '信息蓝',
    description: 'iMessage 风格主题包',
    light: {
      ...themeMod.BASE_FALLBACK_THEME_PACK.light,
      '--bg-canvas': '#e5f0ff',
      '--radius-md': '18px',
    },
    dark: {
      ...themeMod.BASE_FALLBACK_THEME_PACK.dark,
      '--bg-canvas': '#081424',
      '--radius-md': '18px',
    },
    css: ':root[data-theme-preset="imessage"] .bubble { border-radius: 18px; background: var(--bg-user-bubble); }',
  };

  const savedSnapshot = {
    v: 1,
    skin: 'imessage',
    light: { ...imessagePack.light },
    dark: { ...imessagePack.dark },
    dataAttrs: { 'data-theme-preset': 'imessage', 'data-skin-motion': 'lively' },
    css: imessagePack.css,
  };
  const initialLs = {
    'pibot:theme': 'auto',
    'pibot:theme-preset': 'imessage',
    'pibot:skin-boot': JSON.stringify(savedSnapshot),
  };

  // Step 1: 执行真实 web/index.html 首屏脚本，获得首帧写入的 root.style 与 <style id="pibot-theme-boot-css">
  const bootLight = runBootScript(initialLs, false);
  assert.equal(bootLight.styleProps['--bg-canvas'], '#e5f0ff');

  const { doc, dataset, styleMap, elements } = createFakeDocument();
  const { win, store } = createFakeWindow(initialLs);
  // Transfer first-paint inline styles & boot style element into fake document.
  for (const [k, v] of Object.entries(bootLight.styleProps)) {
    doc.documentElement.style.setProperty(k, v);
  }
  for (const elInfo of bootLight.appendedStyles) {
    const el = doc.createElement('style');
    el.id = elInfo.id;
    el.textContent = elInfo.textContent;
    doc.head.appendChild(el);
  }
  (globalThis as any).__PI_BOT_BOOT_VARS__ = [...(bootLight.bootVars ?? [])];
  (globalThis as any).window = win;
  (globalThis as any).document = doc;

  try {
    // Step 2: main.tsx 启动调用 applyThemeToDocument（此时 imessage 主题插件尚未异步加载注册）
    themeMod.applyThemeToDocument('auto');
    assert.equal(styleMap.get('--bg-canvas'), '#e5f0ff', '插件未注册时不得删掉首屏 boot 变量');
    assert.equal(styleMap.get('--radius-md'), '18px');
    assert.equal(dataset.themePreset, 'imessage');
    assert.ok(
      elements.some((el) => el.id === 'pibot-theme-boot-css'),
      '插件未注册时必须保留 #pibot-theme-boot-css 结构样式',
    );
    let persisted = JSON.parse(store.get('pibot:skin-boot')!);
    assert.ok(persisted.light && persisted.light['--bg-canvas'] === '#e5f0ff', '不得用 {} 覆盖已有快照');

    // 明暗切换（插件尚未加载）：快照 light/dark 应跟随切换
    themeMod.applyThemeToDocument('dark', true);
    assert.equal(styleMap.get('--bg-canvas'), '#081424', '未注册期间切深色应按快照 dark 字典写入');
    themeMod.applyThemeToDocument('auto', false);
    assert.equal(styleMap.get('--bg-canvas'), '#e5f0ff', '切回浅色按快照 light 字典写入');

    // Step 3: 主题插件异步加载完成并注册 —— 立即接管、挂载正式 <style>、移除 boot <style>、刷新快照
    const dispose = themeMod.registerThemePack(imessagePack);
    try {
      assert.equal(styleMap.get('--bg-canvas'), '#e5f0ff');
      const formal = elements.filter((el) => el.attrs['data-theme-pack-css'] === 'imessage');
      assert.equal(formal.length, 1, '应挂载正式 <style data-theme-pack-css="imessage">');
      assert.equal(formal[0]!.textContent, bootLight.appendedStyles[0]!.textContent, '正式 <style> 与首屏 boot <style> 字节级一致');
      assert.ok(!elements.some((el) => el.id === 'pibot-theme-boot-css'), '正式 <style> 挂载后应移除临时 boot <style>');
      persisted = JSON.parse(store.get('pibot:skin-boot')!);
      assert.ok(Object.keys(persisted.light).length >= 62, '注册后快照 light 字典为完整非空 token');
      assert.ok(Object.keys(persisted.dark).length >= 62, '注册后快照 dark 字典为完整非空 token');
      assert.equal(persisted.css, formal[0]!.textContent, '快照 css 与正式 <style> 字节级一致');

      // 等待超过测试短宽限时间（默认 2500ms 计时器已取消），确认样式不会被定时器误清
      await new Promise((resolve) => setTimeout(resolve, 80));
      assert.equal(styleMap.get('--bg-canvas'), '#e5f0ff', '成功注册后计时器已取消，后续不清理变量');
      assert.equal(elements.filter((el) => el.attrs['data-theme-pack-css'] === 'imessage').length, 1);
    } finally {
      dispose();
    }
  } finally {
    themeMod.setStoredThemePreset('base');
    (globalThis as any).window = prevWindow;
    (globalThis as any).document = prevDocument;
    if (prevBootVars === undefined) delete (globalThis as any).__PI_BOT_BOOT_VARS__;
    else (globalThis as any).__PI_BOT_BOOT_VARS__ = prevBootVars;
  }
});

test('未注册保护超时：插件一直不注册时，超时后清理孤儿内联变量与 boot <style>、清空快照并回落 base', async () => {
  const prevWindow = (globalThis as any).window;
  const prevDocument = (globalThis as any).document;
  const prevBootVars = (globalThis as any).__PI_BOT_BOOT_VARS__;
  const snapshot = {
    v: 1,
    skin: 'never-installed-pack',
    light: { ...themeMod.BASE_FALLBACK_THEME_PACK.light, '--bg-canvas': '#123456' },
    dark: { ...themeMod.BASE_FALLBACK_THEME_PACK.dark, '--bg-canvas': '#654321' },
    dataAttrs: { 'data-theme-preset': 'never-installed-pack' },
    css: '[data-theme-preset="never-installed-pack"] body { background: #123456; }',
  };
  const initialLs = {
    'pibot:theme': 'light',
    'pibot:theme-preset': 'never-installed-pack',
    'pibot:skin-boot': JSON.stringify(snapshot),
  };
  const bootLight = runBootScript(initialLs, false);
  const { doc, dataset, styleMap, elements } = createFakeDocument();
  const { win, store } = createFakeWindow(initialLs);
  for (const [k, v] of Object.entries(bootLight.styleProps)) doc.documentElement.style.setProperty(k, v);
  for (const elInfo of bootLight.appendedStyles) {
    const el = doc.createElement('style');
    el.id = elInfo.id;
    el.textContent = elInfo.textContent;
    doc.head.appendChild(el);
  }
  (globalThis as any).__PI_BOT_BOOT_VARS__ = [...(bootLight.bootVars ?? [])];
  (globalThis as any).window = win;
  (globalThis as any).document = doc;

  try {
    // 模拟插件未加载：短宽限时间（40ms）
    themeMod.applyThemeToDocument('light', false, { unregisteredGraceMs: 40 });
    assert.equal(styleMap.get('--bg-canvas'), '#123456', '宽限期内仍保留首屏快照变量');

    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(styleMap.has('--bg-canvas'), false, '超时后清理内联变量交给 :root 兜底');
    assert.equal(styleMap.get('--bg-canvas') ?? '', '');
    assert.ok(!elements.some((el) => el.id === 'pibot-theme-boot-css'), '超时后移除 boot <style>');
    assert.equal(dataset.themePreset, 'base', '超时回落后 DOM data-theme-preset 应重置为实际生效的 base');
    assert.equal(store.get('pibot:theme-preset'), 'never-installed-pack', '保留 localStorage preset 键以便日后装回插件恢复');
    assert.equal(dataset.skinMotion, 'off', '超时回落后应显式置 data-skin-motion="off"，与显式 base 一致');
    assert.deepEqual(
      Object.keys(dataset).filter((k) => k.startsWith('skin') && k.length > 4),
      ['skinMotion'],
      '超时回落后除 skinMotion 外应清掉其余 data-skin-* 属性',
    );
    const cleared = JSON.parse(store.get('pibot:skin-boot')!);
    assert.deepEqual(cleared.light, {}, '超时后快照变量被清空，下次刷新不再闪孤儿皮肤');
    assert.deepEqual(cleared.dark, {});
    assert.equal(cleared.dataAttrs?.['data-skin-motion'], 'off');
  } finally {
    themeMod.setStoredThemePreset('base');
    (globalThis as any).window = prevWindow;
    (globalThis as any).document = prevDocument;
    if (prevBootVars === undefined) delete (globalThis as any).__PI_BOT_BOOT_VARS__;
    else (globalThis as any).__PI_BOT_BOOT_VARS__ = prevBootVars;
  }
});

test('主题切换取消兜底：未注册保护期内用户切回 base，不误触发迟到定时器清理新状态', async () => {
  const prevWindow = (globalThis as any).window;
  const prevDocument = (globalThis as any).document;
  const prevBootVars = (globalThis as any).__PI_BOT_BOOT_VARS__;
  const snapshot = {
    v: 1,
    skin: 'slow-pack',
    light: { '--bg-canvas': '#112233' },
    dark: { '--bg-canvas': '#221133' },
    dataAttrs: { 'data-theme-preset': 'slow-pack' },
  };
  const { doc, styleMap } = createFakeDocument();
  const { win, store } = createFakeWindow({
    'pibot:theme': 'light',
    'pibot:theme-preset': 'slow-pack',
    'pibot:skin-boot': JSON.stringify(snapshot),
  });
  doc.documentElement.style.setProperty('--bg-canvas', '#112233');
  (globalThis as any).__PI_BOT_BOOT_VARS__ = ['--bg-canvas'];
  (globalThis as any).window = win;
  (globalThis as any).document = doc;

  try {
    themeMod.applyThemeToDocument('light', false, { unregisteredGraceMs: 30 });
    assert.equal(styleMap.get('--bg-canvas'), '#112233');
    // 用户在插件下载期间主动切回 base
    themeMod.setStoredThemePreset('base');
    assert.equal(styleMap.has('--bg-canvas'), false, '显式切回 base 立即清理内联变量');
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(store.get('pibot:theme-preset'), 'base');
    assert.equal(styleMap.has('--bg-canvas'), false);
  } finally {
    themeMod.setStoredThemePreset('base');
    (globalThis as any).window = prevWindow;
    (globalThis as any).document = prevDocument;
    if (prevBootVars === undefined) delete (globalThis as any).__PI_BOT_BOOT_VARS__;
    else (globalThis as any).__PI_BOT_BOOT_VARS__ = prevBootVars;
  }
});

test('pi-bot/client 共享 theme 命名空间与 __PI_BOT_THEME__ 指向同一模块实例；data-skin-motion 首屏同步恢复', async () => {
  const { createPlatformModules, installPlatformModules } = await importWeb<{
    createPlatformModules: () => { 'pi-bot/client': { theme: Record<string, unknown> } };
    installPlatformModules: () => { 'pi-bot/client': { theme: Record<string, unknown> } };
  }>('plugins/platformModules');

  const prevGlobalTheme = (globalThis as any).__PI_BOT_THEME__;
  try {
    const modules = createPlatformModules();
    const sdkTheme = modules['pi-bot/client'].theme as Record<string, any>;
    assert.equal(sdkTheme.registerThemePack, themeMod.registerThemePack, '插件拿到的 registerThemePack 与平台同一引用');
    assert.equal(sdkTheme.setStoredThemePreset, themeMod.setStoredThemePreset);
    assert.equal(sdkTheme.applyThemeToDocument, themeMod.applyThemeToDocument);
    assert.equal(sdkTheme.persistThemeBootSnapshot, themeMod.persistThemeBootSnapshot);
    assert.equal(sdkTheme.getRegisteredThemePacks, themeMod.getRegisteredThemePacks);

    installPlatformModules();
    assert.equal((globalThis as any).__PI_BOT_THEME__, sdkTheme, 'globalThis.__PI_BOT_THEME__ 与 pi-bot/client.theme 同一实例');
  } finally {
    if (prevGlobalTheme === undefined) delete (globalThis as any).__PI_BOT_THEME__;
    else (globalThis as any).__PI_BOT_THEME__ = prevGlobalTheme;
  }

  // 首屏脚本支持 data-skin-motion 恢复
  const bootRun = runBootScript({
    'pibot:theme': 'light',
    'pibot:theme-preset': 'imessage',
    'pibot:skin-boot': JSON.stringify({
      v: 1,
      skin: 'imessage',
      light: { '--bg-canvas': '#e5f0ff' },
      dark: { '--bg-canvas': '#081424' },
      dataAttrs: { 'data-skin-motion': 'reduced', 'data-pb-skin': 'imessage' },
    }),
  }, false);
  assert.equal(bootRun.attrs['data-skin-motion'], 'reduced', '首屏脚本同步恢复 data-skin-motion');

  // 持久化快照时也把 <html> 上的 data-skin-motion 收集进 dataAttrs
  const prevWindow = (globalThis as any).window;
  const prevDocument = (globalThis as any).document;
  const { doc, dataset } = createFakeDocument();
  const { win, store } = createFakeWindow({ 'pibot:theme-preset': 'base' });
  dataset.skinMotion = 'playful';
  (globalThis as any).window = win;
  (globalThis as any).document = doc;
  try {
    themeMod.persistThemeBootSnapshot();
    const snap = JSON.parse(store.get('pibot:skin-boot')!);
    assert.equal(snap.dataAttrs['data-skin-motion'], 'playful');
  } finally {
    (globalThis as any).window = prevWindow;
    (globalThis as any).document = prevDocument;
  }
});

const { ThemeSwitcher } = await importWeb<{ ThemeSwitcher: any }>('ui/ThemeSwitcher');
const { GeneralTab } = await importWeb<{ GeneralTab: any }>('features/settings/modal/GeneralTab');
const { CommandPalette } = await importWeb<{ CommandPalette: any }>('shell/CommandPalette');

test('ThemeSwitcher 在 SSR 下正常渲染主题明暗三档切换（不再导出 ThemePresetPicker）', async () => {
  const switcherHtml = await renderUi(h(ThemeSwitcher, { variant: 'segmented', size: 'sm' }));
  assert.match(switcherHtml, /role="radiogroup"/);
  assert.match(switcherHtml, /aria-label="界面主题"/);
  assert.ok(!('ThemePresetPicker' in await importWeb<Record<string, unknown>>('ui/ThemeSwitcher')));
});

test('GeneralTab 只保留外观明暗切换、CommandPalette 只保留明暗三档，皮肤交给主题插件', async () => {
  const generalHtml = await renderUi(
    h(GeneralTab, {
      specs: [],
      drafts: {},
      models: [],
      disabled: false,
      onDraftChange: () => {},
    }),
  );
  assert.ok(!generalHtml.includes('外观主题'), 'GeneralTab 不再渲染旧的「外观主题」预设卡片区块');
  assert.ok(!generalHtml.includes('主题风格'), 'GeneralTab 不再渲染「主题风格」预设选择');
  assert.ok(!generalHtml.includes('data-theme-swatch'), 'GeneralTab 不再渲染预设色卡');
  assert.ok(generalHtml.includes('aria-label="界面主题"'), 'GeneralTab 保留浅色/深色/自动切换控件');

  const paletteHtml = await renderUi(
    h(CommandPalette, {
      open: true,
      onOpenChange: () => {},
      bots: [{ id: 'bot-a', name: 'ALPHA', icon: 'robot', color: 'emerald', group: 'default', soul: '' }],
      activeBotId: 'bot-a',
      onSelectBot: () => {},
      onOpenSettings: () => {},
    }),
  );
  assert.ok(paletteHtml.includes('role="dialog"'));
  assert.ok(paletteHtml.includes('data-palette-index'), 'CommandPalette 正常渲染命令列表');
  assert.ok(!paletteHtml.includes('主题风格：'), 'CommandPalette 不再内置主题风格命令（由主题插件 ctx.commands.register 注册）');
});

test('hasExplicitStoredThemePreset 与非显式 base 快照保护：缺键回落不覆盖非 base 快照，显式 base 正常清理', () => {
  const makeStore = (entries: Record<string, string>) => {
    const map = new Map(Object.entries(entries));
    return { getItem: (k: string) => (map.has(k) ? map.get(k)! : null) };
  };
  assert.equal(themeMod.hasExplicitStoredThemePreset(makeStore({})), false);
  assert.equal(themeMod.hasExplicitStoredThemePreset(makeStore({ 'pibot:theme-preset': '   ' })), false);
  assert.equal(themeMod.hasExplicitStoredThemePreset(makeStore({ 'pibot:theme-preset': 'base' })), true);
  assert.equal(themeMod.hasExplicitStoredThemePreset(makeStore({ 'pibot:theme-preset': 'imessage' })), true);

  const prevWindow = (globalThis as any).window;
  const prevDocument = (globalThis as any).document;
  const nonBaseSnap = JSON.stringify({
    v: 1,
    skin: 'imessage',
    light: { '--bg-canvas': '#ddeeff' },
    dark: { '--bg-canvas': '#112233' },
    dataAttrs: { 'data-theme-preset': 'imessage', 'data-skin-bubble': 'on' },
    css: '[data-theme-preset="imessage"] body { color: blue; }',
  });
  const { doc } = createFakeDocument();
  const { win, store } = createFakeWindow({ 'pibot:skin-boot': nonBaseSnap });
  (globalThis as any).window = win;
  (globalThis as any).document = doc;
  try {
    // 缺键默认回落 base 时，不得覆盖已存在的非 base pibot:skin-boot 快照
    themeMod.applyThemeToDocument('light', false);
    assert.equal(store.get('pibot:skin-boot'), nonBaseSnap);

    // 完全空存储时，也不得写入空的 skin:'base' 污染首装快照键
    store.delete('pibot:skin-boot');
    themeMod.applyThemeToDocument('light', false);
    assert.equal(store.has('pibot:skin-boot'), false);

    // 显式选择 base 时，正常清理快照
    store.set('pibot:skin-boot', nonBaseSnap);
    store.set('pibot:theme-preset', 'base');
    themeMod.applyThemeToDocument('light', false);
    const cleared = JSON.parse(store.get('pibot:skin-boot')!);
    assert.equal(cleared.skin, 'base');
    assert.deepEqual(cleared.light, {});
  } finally {
    (globalThis as any).window = prevWindow;
    (globalThis as any).document = prevDocument;
  }
});

test('settleThemeFallbackNow 立即取消宽限计时器、清理 DOM/属性/快照，且后续渲染不再重启跳变', async () => {
  const prevWindow = (globalThis as any).window;
  const prevDocument = (globalThis as any).document;
  const prevBootVars = (globalThis as any).__PI_BOT_BOOT_VARS__;
  const snap = {
    v: 1,
    skin: 'missing-pack',
    light: { '--bg-canvas': '#abcdef' },
    dark: { '--bg-canvas': '#123456' },
    dataAttrs: { 'data-theme-preset': 'missing-pack', 'data-skin-bubble': 'on', 'data-skin-glass': 'on' },
    css: '[data-theme-preset="missing-pack"] body { background: #abcdef; }',
  };
  const { doc, dataset, styleMap, elements } = createFakeDocument();
  const { win, store } = createFakeWindow({
    'pibot:theme': 'light',
    'pibot:theme-preset': 'missing-pack',
    'pibot:skin-boot': JSON.stringify(snap),
  });
  dataset.themePreset = 'missing-pack';
  dataset.skinBubble = 'on';
  dataset.skinGlass = 'on';
  dataset.skinMotion = 'ios';
  dataset.skinFontScale = '110';
  doc.documentElement.style.setProperty('--bg-canvas', '#abcdef');
  const bootEl = doc.createElement('style');
  bootEl.id = 'pibot-theme-boot-css';
  bootEl.textContent = snap.css;
  doc.head.appendChild(bootEl);
  const packEl = doc.createElement('style');
  packEl.setAttribute('data-theme-pack-css', 'missing-pack');
  packEl.textContent = snap.css;
  doc.head.appendChild(packEl);
  (globalThis as any).__PI_BOT_BOOT_VARS__ = ['--bg-canvas'];
  (globalThis as any).window = win;
  (globalThis as any).document = doc;
  try {
    themeMod.applyThemeToDocument('light', false, { unregisteredGraceMs: 40 });
    assert.equal(styleMap.get('--bg-canvas'), '#abcdef');

    themeMod.settleThemeFallbackNow();
    assert.equal(styleMap.has('--bg-canvas'), false);
    assert.equal(dataset.themePreset, 'base');
    assert.equal(dataset.skinBubble, undefined);
    assert.equal(dataset.skinGlass, undefined);
    assert.equal(dataset.skinMotion, 'off');
    assert.equal(dataset.skinFontScale, undefined);
    assert.ok(!elements.some((el) => el.id === 'pibot-theme-boot-css'));
    assert.ok(!elements.some((el) => el.attrs['data-theme-pack-css']));
    assert.equal(store.get('pibot:theme-preset'), 'missing-pack', '保留 preset 键供下次恢复');
    const cleared = JSON.parse(store.get('pibot:skin-boot')!);
    assert.equal(cleared.skin, 'base');
    assert.deepEqual(cleared.light, {});
    assert.equal(cleared.dataAttrs?.['data-skin-motion'], 'off');

    // 后续再次 applyThemeToDocument 与经过宽限时间后均保持 base（且动效保持关闭），不跳变、不残留属性
    themeMod.applyThemeToDocument('light', false, { unregisteredGraceMs: 20 });
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(dataset.themePreset, 'base');
    assert.equal(dataset.skinMotion, 'off');
    assert.equal(dataset.skinBubble, undefined);
    assert.equal(styleMap.has('--bg-canvas'), false);
  } finally {
    themeMod.setStoredThemePreset('base');
    (globalThis as any).window = prevWindow;
    (globalThis as any).document = prevDocument;
    if (prevBootVars === undefined) delete (globalThis as any).__PI_BOT_BOOT_VARS__;
    else (globalThis as any).__PI_BOT_BOOT_VARS__ = prevBootVars;
  }
});

test('localStorage 属性 getter 抛 SecurityError 时，主题读写、快照保护与回落均不抛错且内存态仍可用', () => {
  const prevWindow = (globalThis as any).window;
  const prevDocument = (globalThis as any).document;
  const prevBootVars = (globalThis as any).__PI_BOT_BOOT_VARS__;
  const { doc, dataset, elements } = createFakeDocument();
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

  const bootEl = doc.createElement('style');
  bootEl.id = 'pibot-theme-boot-css';
  bootEl.textContent = ':root { --x: 1; }';
  doc.head.appendChild(bootEl);

  // 前序用例可能把模块内 fallbackMode 留在 'light'；先用可写假存储归位，再模拟存储被禁的冷启动。
  (globalThis as any).window = createFakeWindow({}).win;
  (globalThis as any).document = doc;
  themeMod.setStoredTheme('auto');
  themeMod.setStoredThemePreset('base');

  (globalThis as any).window = win;
  try {
    assert.equal(themeMod.getStoredTheme(), 'auto');
    assert.equal(themeMod.getStoredThemePreset(), 'base');
    assert.equal(themeMod.hasExplicitStoredThemePreset(), false);
    assert.doesNotThrow(() => themeMod.applyThemeToDocument(themeMod.getStoredTheme()));
    assert.equal(dataset.theme, 'auto');
    assert.equal(dataset.themePreset, 'base');

    // 写入被拒时内存态仍生效，后续读取与回落都不抛错。
    assert.equal(themeMod.setStoredTheme('dark'), true);
    assert.equal(themeMod.getStoredTheme(), 'dark');
    assert.doesNotThrow(() => themeMod.setStoredThemePreset('in-memory-pack'));
    assert.equal(themeMod.getStoredThemePreset(), 'in-memory-pack');
    assert.doesNotThrow(() => themeMod.settleThemeFallbackNow());
    assert.equal(dataset.themePreset, 'base');
    assert.equal(dataset.skinMotion, 'off');
    assert.ok(!elements.some((el) => el.id === 'pibot-theme-boot-css'));
  } finally {
    const reset = createFakeWindow({});
    (globalThis as any).window = reset.win;
    themeMod.setStoredTheme('auto');
    themeMod.setStoredThemePreset('base');
    (globalThis as any).window = prevWindow;
    (globalThis as any).document = prevDocument;
    if (prevBootVars === undefined) delete (globalThis as any).__PI_BOT_BOOT_VARS__;
    else (globalThis as any).__PI_BOT_BOOT_VARS__ = prevBootVars;
  }
});

test('web/index.html 首屏脚本：localStorage 属性 getter 抛 SecurityError 时不抛错且回落默认主题与语言', () => {
  const html = fs.readFileSync(path.join(webRoot, 'index.html'), 'utf8');
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, 'web/index.html 必须包含首屏内联脚本');
  const meta = { content: '', setAttribute(k: string, v: string) { if (k === 'content') this.content = v; } };
  const root = {
    lang: 'en',
    dataset: {} as Record<string, string>,
    classList: { toggle: () => {} },
    style: { colorScheme: '', setProperty: () => {} },
    setAttribute: () => {},
  };
  const doc = {
    documentElement: root,
    head: { appendChild: () => {} },
    createElement: () => ({ id: '', textContent: '' }),
    querySelector: (sel: string) => (sel === 'meta[name="theme-color"]' ? meta : null),
    getElementsByTagName: () => [],
  };
  const sandbox: Record<string, unknown> = {
    document: doc,
    navigator: { languages: ['zh-CN'] },
    matchMedia: () => ({ matches: false }),
  };
  sandbox.window = sandbox;
  Object.defineProperty(sandbox, 'localStorage', {
    get() {
      throw new DOMException('denied', 'SecurityError');
    },
    configurable: true,
  });
  assert.doesNotThrow(() => vm.runInNewContext(scriptMatch[1]!, sandbox));
  assert.equal(root.dataset.theme, 'auto');
  assert.equal(root.dataset.themePreset, 'base');
  assert.equal(root.lang, 'zh-Hans');
  assert.equal(meta.content, '#f5f3ee');
});
