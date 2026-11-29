/**
 * 多主题预设系统测试：
 * - `theme.ts` 预设元数据、校验、存储、SSR 安全、DOM 同步与 localStorage 异常兜底
 * - `ThemeSwitcher`、`ThemePresetPicker`、`GeneralTab`、`CommandPalette` 的 SSR 渲染与集成
 * - `web/src/index.css` 全预设浅/深色 WCAG AA（>= 4.5:1）对比度与 token 完备性校验
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { h, importWeb, installSsrDialogPortal, readWebSource, renderUi, webRoot } from './helpers/web.js';

installSsrDialogPortal();

interface ThemePresetPalette {
  canvas: string;
  surface: string;
  accent: string;
  userBubble: string;
}

interface ThemePresetMeta {
  id: string;
  label: string;
  description: string;
  light: ThemePresetPalette;
  dark: ThemePresetPalette;
  themeColorLight: string;
  themeColorDark: string;
}

const themeMod = await importWeb<{
  THEME_STORAGE_KEY: string;
  THEME_COLOR_LIGHT: string;
  THEME_COLOR_DARK: string;
  DEFAULT_THEME_PRESET: string;
  THEME_PRESET_STORAGE_KEY: string;
  THEME_PRESETS: readonly ThemePresetMeta[];
  isValidThemePreset: (value: unknown) => boolean;
  getStoredThemePreset: () => string;
  setStoredThemePreset: (preset: string) => void;
  applyThemePresetToDocument: (preset: string, mode?: 'auto' | 'light' | 'dark') => void;
  applyThemeToDocument: (mode: 'auto' | 'light' | 'dark', systemDark?: boolean) => boolean;
  setStoredTheme: (mode: 'auto' | 'light' | 'dark') => boolean;
}>('lib/theme');

const { ThemeSwitcher, ThemePresetPicker } = await importWeb<{
  ThemeSwitcher: any;
  ThemePresetPicker: any;
}>('ui/ThemeSwitcher');
const { GeneralTab } = await importWeb<{ GeneralTab: any }>('features/settings/modal/GeneralTab');
const { CommandPalette } = await importWeb<{ CommandPalette: any }>('shell/CommandPalette');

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

function resolveCssColorOver(color: string, baseHex: string): Rgb {
  const trimmed = color.trim();
  if (trimmed.startsWith('#')) return parseHexRgb(trimmed);
  const rgbaMatch = trimmed.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/);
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

function extractCssVarBlock(css: string, selectorHeader: string): Record<string, string> {
  const idx = css.indexOf(selectorHeader);
  assert.notEqual(idx, -1, `index.css 缺少选择器块: ${selectorHeader}`);
  const braceStart = css.indexOf('{', idx);
  assert.notEqual(braceStart, -1, `选择器 ${selectorHeader} 缺少开括号`);
  const braceEnd = css.indexOf('}', braceStart);
  assert.notEqual(braceEnd, -1, `选择器 ${selectorHeader} 缺少闭括号`);
  const body = css.slice(braceStart + 1, braceEnd);

  const vars: Record<string, string> = {};
  const declRe = /(--[a-z0-9-]+)\s*:\s*([^;]+);/gi;
  for (const match of body.matchAll(declRe)) {
    vars[match[1]!] = match[2]!.trim();
  }
  return vars;
}

test('THEME_PRESETS 元数据完整，包含 warm-neutral 作为默认主题与合法 preset 校验', () => {
  assert.equal(themeMod.DEFAULT_THEME_PRESET, 'warm-neutral');
  assert.equal(themeMod.THEME_PRESET_STORAGE_KEY, 'pibot:theme-preset');

  const ids = themeMod.THEME_PRESETS.map((item) => item.id);
  assert.deepEqual(ids, ['warm-neutral', 'cool-slate', 'ocean-indigo', 'botanical-sage']);

  for (const item of themeMod.THEME_PRESETS) {
    assert.ok(item.label.trim().length > 0, `${item.id} 应有中文名称`);
    assert.ok(item.description.trim().length > 0, `${item.id} 应有描述`);
    assert.match(item.themeColorLight, /^#[0-9a-f]{6}$/i);
    assert.match(item.themeColorDark, /^#[0-9a-f]{6}$/i);
    assert.equal(themeMod.isValidThemePreset(item.id), true);
  }

  assert.equal(themeMod.isValidThemePreset('unknown-theme'), false);
  assert.equal(themeMod.isValidThemePreset(''), false);
  assert.equal(themeMod.isValidThemePreset(null), false);
  assert.equal(themeMod.isValidThemePreset(123), false);
});

test('theme.ts 预设 API 在 SSR 下安全返回默认值，在模拟 DOM 下正确持久化并同步 meta theme-color', () => {
  assert.equal(themeMod.getStoredThemePreset(), 'warm-neutral');
  // SSR 无 document 时不抛错
  themeMod.applyThemePresetToDocument('ocean-indigo', 'dark');

  const prevWindow = (globalThis as any).window;
  const prevDocument = (globalThis as any).document;
  try {
    const store = new Map<string, string>();
    const metaAttrs = new Map<string, string>();
    const classes = new Set<string>();
    const dataset: Record<string, string> = {};
    const style: Record<string, string> = {};

    (globalThis as any).document = {
      documentElement: {
        classList: {
          toggle: (name: string, force?: boolean) => {
            if (force === undefined) {
              if (classes.has(name)) classes.delete(name);
              else classes.add(name);
              return classes.has(name);
            }
            if (force) classes.add(name);
            else classes.delete(name);
            return force;
          },
        },
        dataset,
        style,
      },
      querySelector: (selector: string) => {
        if (selector === 'meta[name="theme-color"]') {
          return {
            setAttribute: (k: string, v: string) => metaAttrs.set(k, v),
            getAttribute: (k: string) => metaAttrs.get(k) ?? null,
          };
        }
        return null;
      },
    };

    (globalThis as any).window = {
      localStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, val: string) => {
          store.set(key, val);
        },
      },
      matchMedia: () => ({ matches: false }),
      addEventListener: () => {},
      removeEventListener: () => {},
    };

    themeMod.setStoredTheme('light');
    themeMod.setStoredThemePreset('ocean-indigo');
    assert.equal(store.get('pibot:theme-preset'), 'ocean-indigo');
    assert.equal(themeMod.getStoredThemePreset(), 'ocean-indigo');
    assert.equal(dataset.themePreset, 'ocean-indigo');
    assert.equal(metaAttrs.get('content'), '#eef2f9');

    // 切换深色模式时同步更新对应预设的 themeColorDark
    assert.equal(themeMod.applyThemeToDocument('dark'), true);
    assert.equal(dataset.themePreset, 'ocean-indigo');
    assert.equal(metaAttrs.get('content'), '#090d1a');

    // 显式 applyThemePresetToDocument + 非法值回退
    themeMod.applyThemePresetToDocument('botanical-sage', 'light');
    assert.equal(dataset.themePreset, 'botanical-sage');
    assert.equal(metaAttrs.get('content'), '#eff3ef');

    themeMod.applyThemePresetToDocument('invalid-preset', 'dark');
    assert.equal(dataset.themePreset, 'warm-neutral');
    assert.equal(metaAttrs.get('content'), '#111110');

    // localStorage.setItem 抛错时仍保留内存回退态
    (globalThis as any).window.localStorage = {
      getItem: () => null,
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
    };
    themeMod.setStoredThemePreset('cool-slate');
    assert.equal(themeMod.getStoredThemePreset(), 'cool-slate');
    assert.equal(dataset.themePreset, 'cool-slate');
    assert.equal(metaAttrs.get('content'), '#0b0f14');

    // 恢复默认内存态以免影响同文件后续子测试
    (globalThis as any).window.localStorage = {
      getItem: () => null,
      setItem: () => {},
    };
    themeMod.setStoredTheme('auto');
    themeMod.setStoredThemePreset('warm-neutral');
  } finally {
    (globalThis as any).window = prevWindow;
    (globalThis as any).document = prevDocument;
  }
});

test('ThemeSwitcher 与 ThemePresetPicker 在 SSR 下正常渲染主题模式与四套风格卡片', async () => {
  const switcherHtml = await renderUi(h(ThemeSwitcher, { variant: 'segmented', size: 'sm' }));
  assert.match(switcherHtml, /role="radiogroup"/);
  assert.match(switcherHtml, /aria-label="界面主题"/);

  const pickerHtml = await renderUi(h(ThemePresetPicker));
  assert.match(pickerHtml, /role="radiogroup"/);
  assert.match(pickerHtml, /aria-label="主题风格"/);

  for (const preset of themeMod.THEME_PRESETS) {
    assert.ok(pickerHtml.includes(`data-theme-preset-option="${preset.id}"`), `应包含选项 ${preset.id}`);
    assert.ok(pickerHtml.includes(preset.label), `应包含预设标签 ${preset.label}`);
  }
  assert.match(pickerHtml, /role="radio"[^>]*aria-checked="true"[^>]*data-theme-preset-option="warm-neutral"/);
  assert.ok(pickerHtml.includes('默认'), 'warm-neutral 卡片应带有「默认」标识');
});

test('GeneralTab 与 CommandPalette 集成主题风格切换入口', async () => {
  const generalHtml = await renderUi(
    h(GeneralTab, {
      specs: [],
      drafts: {},
      models: [],
      disabled: false,
      onDraftChange: () => {},
    }),
  );
  assert.ok(generalHtml.includes('外观主题'));
  assert.ok(generalHtml.includes('主题风格'));
  assert.match(generalHtml, /aria-label="主题风格"/);
  for (const preset of themeMod.THEME_PRESETS) {
    assert.ok(generalHtml.includes(preset.label), `GeneralTab 应渲染 ${preset.label}`);
  }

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
  for (const preset of themeMod.THEME_PRESETS) {
    assert.ok(paletteHtml.includes(`主题风格：${preset.label}`), `CommandPalette 应包含「主题风格：${preset.label}」`);
  }
});

test('web/src/index.css 全预设浅/深主题变量完整且全部满足 WCAG AA (>= 4.5:1) 对比度', () => {
  const css = readWebSource('index.css');
  const requiredTokens = [
    '--bg-canvas',
    '--bg-surface',
    '--bg-surface-2',
    '--bg-elevated',
    '--bg-user-bubble',
    '--text-user-bubble',
    '--text-primary',
    '--text-secondary',
    '--text-muted',
    '--accent-brand',
    '--accent-brand-fill',
    '--accent-brand-fg',
    '--accent-brand-soft',
    '--danger-fill',
    '--danger-fill-hover',
    '--bg-tooltip',
    '--text-tooltip',
    '--scrollbar-thumb',
    '--scrollbar-thumb-hover',
  ];

  const blocks: Array<{ label: string; selector: string }> = [
    { label: 'warm-neutral light', selector: ':root[data-theme-preset="warm-neutral"]' },
    { label: 'warm-neutral dark', selector: ':root.dark[data-theme-preset="warm-neutral"]' },
    { label: 'cool-slate light', selector: ':root[data-theme-preset="cool-slate"]' },
    { label: 'cool-slate dark', selector: ':root.dark[data-theme-preset="cool-slate"]' },
    { label: 'ocean-indigo light', selector: ':root[data-theme-preset="ocean-indigo"]' },
    { label: 'ocean-indigo dark', selector: ':root.dark[data-theme-preset="ocean-indigo"]' },
    { label: 'botanical-sage light', selector: ':root[data-theme-preset="botanical-sage"]' },
    { label: 'botanical-sage dark', selector: ':root.dark[data-theme-preset="botanical-sage"]' },
  ];

  for (const block of blocks) {
    const vars = extractCssVarBlock(css, block.selector);
    for (const token of requiredTokens) {
      assert.ok(vars[token], `${block.label} 缺少 CSS 变量 ${token}`);
    }

    const canvas = parseHexRgb(vars['--bg-canvas']!);
    const surface = parseHexRgb(vars['--bg-surface']!);
    const elevated = parseHexRgb(vars['--bg-elevated']!);
    const userBubble = parseHexRgb(vars['--bg-user-bubble']!);
    const tooltipBg = parseHexRgb(vars['--bg-tooltip']!);

    const brandFg = parseHexRgb(vars['--accent-brand-fg']!);
    const brandFill = parseHexRgb(vars['--accent-brand-fill']!);
    const dangerFill = parseHexRgb(vars['--danger-fill']!);
    const dangerHover = parseHexRgb(vars['--danger-fill-hover']!);
    const white: Rgb = [255, 255, 255];

    const checks: Array<[string, Rgb, Rgb]> = [
      ['--accent-brand-fg on --accent-brand-fill', brandFg, brandFill],
      ['#ffffff on --danger-fill', white, dangerFill],
      ['#ffffff on --danger-fill-hover', white, dangerHover],
      ['--text-primary on --bg-surface', parseHexRgb(vars['--text-primary']!), surface],
      ['--text-primary on --bg-canvas', parseHexRgb(vars['--text-primary']!), canvas],
      ['--text-secondary on --bg-surface', parseHexRgb(vars['--text-secondary']!), surface],
      ['--text-secondary on --bg-canvas', parseHexRgb(vars['--text-secondary']!), canvas],
      ['--text-muted on --bg-surface', parseHexRgb(vars['--text-muted']!), surface],
      ['--text-muted on --bg-canvas', parseHexRgb(vars['--text-muted']!), canvas],
      ['--text-user-bubble on --bg-user-bubble', parseHexRgb(vars['--text-user-bubble']!), userBubble],
      ['--text-tooltip on --bg-tooltip', parseHexRgb(vars['--text-tooltip']!), tooltipBg],
      [
        '--accent-brand-fill on --accent-brand-soft (over --bg-elevated)',
        brandFill,
        resolveCssColorOver(vars['--accent-brand-soft']!, vars['--bg-elevated']!),
      ],
      ['--text-primary on --bg-elevated', parseHexRgb(vars['--text-primary']!), elevated],
    ];

    for (const [pairLabel, fg, bg] of checks) {
      const ratio = contrastRatio(fg, bg);
      assert.ok(
        ratio >= 4.5,
        `${block.label} 的 ${pairLabel} 对比度为 ${ratio.toFixed(2)}:1，低于 WCAG AA 4.5:1`,
      );
    }
  }
});

test('index.html 首屏脚本与 Button 原语使用多主题预设及高对比填充 token', () => {
  const html = fs.readFileSync(path.join(webRoot, 'index.html'), 'utf8');
  assert.ok(html.includes('pibot:theme-preset'));
  assert.ok(html.includes('dataset.themePreset'));
  assert.ok(html.includes('bg-[var(--bg-canvas)] text-[var(--text-primary)]'));

  const buttonSrc = readWebSource('ui/Button.tsx');
  assert.ok(buttonSrc.includes('var(--accent-brand-fill'));
  assert.ok(buttonSrc.includes('var(--danger-fill'));
  assert.equal(buttonSrc.includes('dark:bg-rose-500'), false);
});
