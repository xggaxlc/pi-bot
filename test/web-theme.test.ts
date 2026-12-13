/**
 * 多主题预设系统测试：
 * - `theme.ts` 预设元数据、校验、存储、SSR 安全、DOM 同步与 localStorage 异常兜底
 * - `ThemeSwitcher`、`ThemePresetPicker`、`GeneralTab`、`CommandPalette` 的 SSR 渲染与集成
 * - 主题 CSS（`web/src/index.css` + `web/src/styles/theme-packs.css`）全预设浅/深色 WCAG AA
 *   （>= 4.5:1）对比度与 token 完备性校验
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { h, importWeb, installSsrDialogPortal, readWebSource, renderUi, webRoot, webSrcRoot } from './helpers/web.js';
import { installMinimalDom, renderElement } from './helpers/web-render.js';

installSsrDialogPortal();

interface ThemePresetPalette {
  canvas: string;
  sidebar: string;
  surface: string;
  accent: string;
  userBubble: string;
  code: string;
  border: string;
}

interface ThemePresetMeta {
  id: string;
  label: string;
  description: string;
  radii: {
    sm: number;
    md: number;
    lg: number;
  };
  iconPack: {
    surface: 'solid' | 'tinted-duotone' | 'mono-hairline';
    strokeScale?: number;
    duotoneFillOpacity?: number;
  };
  chrome?: {
    cardTopAccent?: boolean;
  };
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
  getThemePack: (preset: string) => ThemePresetMeta;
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
const { BotAvatarIcon } = await importWeb<{ BotAvatarIcon: any }>('components/BotAvatarIcon');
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

/**
 * 解析主题 CSS 里的颜色字面量：`#rrggbb` 或 `var(--token)`（从当前预设块的变量表里取）。
 */
function resolveThemeColor(color: string, vars: Record<string, string>): Rgb {
  const trimmed = color.trim();
  const varMatch = trimmed.match(/^var\((--[a-z0-9-]+)\)$/i);
  if (varMatch) {
    const value = vars[varMatch[1]!];
    assert.ok(value, `主题块缺少 ${varMatch[1]}，无法解析 ${color}`);
    return parseHexRgb(value);
  }
  return parseHexRgb(trimmed);
}

/**
 * 解析 `color-mix(in srgb, A p%, B)`（两端都必须是 hex 或 `var(--token)`）。
 *
 * 与浏览器一致按 sRGB 通道线性加权后取整；三个入参都是不透明色，所以不需要处理 alpha 合成。
 * 组件里的颜色字符串原样喂进来 —— 断言的是**产品代码当前吐出的配方**，不是用例里另抄一份公式。
 */
function resolveThemeColorMix(color: string, vars: Record<string, string>): Rgb {
  const trimmed = color.trim();
  if (!trimmed.startsWith('color-mix(')) return resolveThemeColor(trimmed, vars);
  const match = trimmed.match(/^color-mix\(in srgb,\s*(.+?)\s+([\d.]+)%,\s*(.+)\)$/i);
  assert.ok(match, `无法解析 color-mix 表达式: ${color}`);
  const first = resolveThemeColor(match![1]!, vars);
  const firstShare = Number(match![2]);
  const second = resolveThemeColor(match![3]!, vars);
  const secondShare = 100 - firstShare;
  return [0, 1, 2].map((index) => Math.round((first[index]! * firstShare + second[index]! * secondShare) / 100)) as unknown as Rgb;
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

function rgbToHsl([r, g, b]: Rgb): { h: number; s: number; l: number } {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  if (max === min) return { h: 0, s: 0, l: l * 100 };
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = 0;
  if (max === rn) h = (gn - bn) / d + (gn < bn ? 6 : 0);
  else if (max === gn) h = (bn - rn) / d + 2;
  else h = (rn - gn) / d + 4;
  return { h: h * 60, s: s * 100, l: l * 100 };
}

function hueDistanceDeg(a: number, b: number): number {
  const diff = Math.abs(a - b) % 360;
  return diff > 180 ? 360 - diff : diff;
}

function parseColorAlpha(color: string): number {
  const trimmed = color.trim();
  if (trimmed.startsWith('#')) return 1;
  const rgbaMatch = trimmed.match(/^rgba?\(\s*[\d.]+\s*,\s*[\d.]+\s*,\s*[\d.]+(?:\s*,\s*([\d.]+))?\s*\)$/);
  assert.ok(rgbaMatch, `无法解析 CSS 颜色透明度: ${color}`);
  return rgbaMatch[1] !== undefined ? Number(rgbaMatch[1]) : 1;
}

function parseCssPixels(value: string): number {
  const trimmed = value.trim();
  const pxMatch = trimmed.match(/^(-?[\d.]+)px$/);
  if (pxMatch) return Number(pxMatch[1]);
  const remMatch = trimmed.match(/^(-?[\d.]+)rem$/);
  if (remMatch) return Number(remMatch[1]) * 16;
  throw new Error(`无法解析 CSS 长度值: ${value}`);
}

function extractCssVarBlock(css: string, selectorHeader: string): Record<string, string> {
  const body = extractCssRuleBody(css, selectorHeader);

  const vars: Record<string, string> = {};
  const declRe = /(--[a-z0-9-]+)\s*:\s*([^;]+);/gi;
  for (const match of body.matchAll(declRe)) {
    vars[match[1]!] = match[2]!.trim();
  }
  return vars;
}

/** 某个选择器块的**原文**（不做 `--var` 解析），用来断言「这块里没有写什么」。 */
function extractCssRuleBody(css: string, selectorHeader: string): string {
  const idx = css.indexOf(selectorHeader);
  assert.notEqual(idx, -1, `缺少选择器块: ${selectorHeader}`);
  const braceStart = css.indexOf('{', idx);
  assert.notEqual(braceStart, -1, `选择器 ${selectorHeader} 缺少开括号`);
  const braceEnd = css.indexOf('}', braceStart);
  assert.notEqual(braceEnd, -1, `选择器 ${selectorHeader} 缺少闭括号`);
  return css.slice(braceStart + 1, braceEnd);
}

/**
 * 主题 token 声明在哪些 CSS 文件里。
 *
 * 主题包块从 `index.css` 抽到 `styles/theme-packs.css`（`index.css` 已到单文件行数棘轮），
 * 这里统一拼起来读：断言逻辑不该关心某套预设到底住在哪个文件。
 */
const THEME_CSS_SOURCES = ['index.css', 'styles/theme-packs.css'] as const;

function readThemeCss(): string {
  return THEME_CSS_SOURCES.map((file) => readWebSource(file)).join('\n');
}

test('THEME_PRESETS 元数据完整，包含 warm-neutral 作为默认主题与合法 preset 校验', () => {
  assert.equal(themeMod.DEFAULT_THEME_PRESET, 'warm-neutral');
  assert.equal(themeMod.THEME_PRESET_STORAGE_KEY, 'pibot:theme-preset');

  const ids = themeMod.THEME_PRESETS.map((item) => item.id);
  assert.deepEqual(ids, ['warm-neutral', 'cool-slate', 'ocean-indigo', 'plum-violet', 'air-editorial']);

  for (const item of themeMod.THEME_PRESETS) {
    assert.ok(item.label.trim().length > 0, `${item.id} 应有中文名称`);
    assert.ok(item.description.trim().length > 0, `${item.id} 应有描述`);
    assert.ok(item.radii.sm > 0 && item.radii.md > item.radii.sm && item.radii.lg > item.radii.md, `${item.id} radii 应递增`);
    for (const modePalette of [item.light, item.dark]) {
      for (const field of ['canvas', 'sidebar', 'surface', 'accent', 'userBubble', 'code', 'border'] as const) {
        assert.ok(modePalette[field].trim().length > 0, `${item.id} 缺少调色板字段 ${field}`);
      }
    }
    assert.match(item.themeColorLight, /^#[0-9a-f]{6}$/i);
    assert.match(item.themeColorDark, /^#[0-9a-f]{6}$/i);
    assert.equal(themeMod.isValidThemePreset(item.id), true);
  }

  assert.equal(themeMod.isValidThemePreset('botanical-sage'), false);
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
    assert.equal(metaAttrs.get('content'), '#d8e6f8');

    // 切换深色模式时同步更新对应预设的 themeColorDark
    assert.equal(themeMod.applyThemeToDocument('dark'), true);
    assert.equal(dataset.themePreset, 'ocean-indigo');
    assert.equal(metaAttrs.get('content'), '#060f21');

    // 显式 applyThemePresetToDocument + 已移除预设/非法值回退（D24 无兼容兜底）
    themeMod.applyThemePresetToDocument('plum-violet', 'light');
    assert.equal(dataset.themePreset, 'plum-violet');
    assert.equal(metaAttrs.get('content'), '#ece4f8');

    themeMod.applyThemePresetToDocument('botanical-sage', 'dark');
    assert.equal(dataset.themePreset, 'warm-neutral');
    assert.equal(metaAttrs.get('content'), '#111110');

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
    assert.equal(metaAttrs.get('content'), '#0a0b0e');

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
    assert.ok(pickerHtml.includes(`data-theme-swatch="${preset.id}"`), `应包含迷你工作台预览色卡 ${preset.id}`);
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

test('主题 CSS 全预设浅/深主题变量完整，且全部表面/侧栏/代码块/气泡/实心按钮满足 WCAG AA (>= 4.5:1)', () => {
  const css = readThemeCss();
  const requiredTokens = [
    '--bg-canvas',
    '--bg-sidebar',
    '--bg-surface',
    '--bg-surface-2',
    '--bg-elevated',
    '--bg-user-bubble',
    '--border-user-bubble',
    '--text-user-bubble',
    '--bg-code',
    '--bg-code-header',
    '--text-code',
    '--text-code-muted',
    '--border-code',
    '--border-subtle',
    '--border-strong',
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
    '--shadow-xs',
    '--shadow-sm',
    '--shadow-md',
    '--shadow-lg',
    '--radius',
    '--radius-xs',
    '--radius-sm',
    '--radius-md',
    '--radius-lg',
    '--radius-xl',
    '--radius-2xl',
    '--radius-pill',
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
    { label: 'plum-violet light', selector: ':root[data-theme-preset="plum-violet"]' },
    { label: 'plum-violet dark', selector: ':root.dark[data-theme-preset="plum-violet"]' },
    { label: 'air-editorial light', selector: ':root[data-theme-preset="air-editorial"]' },
    { label: 'air-editorial dark', selector: ':root.dark[data-theme-preset="air-editorial"]' },
  ];

  for (const block of blocks) {
    const vars = extractCssVarBlock(css, block.selector);
    for (const token of requiredTokens) {
      assert.ok(vars[token], `${block.label} 缺少 CSS 变量 ${token}`);
    }

    const canvas = parseHexRgb(vars['--bg-canvas']!);
    const sidebar = parseHexRgb(vars['--bg-sidebar']!);
    const surface = parseHexRgb(vars['--bg-surface']!);
    const surface2 = parseHexRgb(vars['--bg-surface-2']!);
    const elevated = parseHexRgb(vars['--bg-elevated']!);
    const userBubble = parseHexRgb(vars['--bg-user-bubble']!);
    const tooltipBg = parseHexRgb(vars['--bg-tooltip']!);
    const codeBg = parseHexRgb(vars['--bg-code']!);
    const codeHeaderBg = parseHexRgb(vars['--bg-code-header']!);

    const brandFg = parseHexRgb(vars['--accent-brand-fg']!);
    const brandFill = parseHexRgb(vars['--accent-brand-fill']!);
    const dangerFill = parseHexRgb(vars['--danger-fill']!);
    const dangerHover = parseHexRgb(vars['--danger-fill-hover']!);
    const textPrimary = parseHexRgb(vars['--text-primary']!);
    const textSecondary = parseHexRgb(vars['--text-secondary']!);
    const textMuted = parseHexRgb(vars['--text-muted']!);
    const textCode = parseHexRgb(vars['--text-code']!);
    const textCodeMuted = parseHexRgb(vars['--text-code-muted']!);
    const white: Rgb = [255, 255, 255];

    const checks: Array<[string, Rgb, Rgb]> = [
      ['--accent-brand-fg on --accent-brand-fill', brandFg, brandFill],
      ['#ffffff on --danger-fill', white, dangerFill],
      ['#ffffff on --danger-fill-hover', white, dangerHover],
      [
        '--accent-brand-fill on --accent-brand-soft (over --bg-elevated)',
        brandFill,
        resolveCssColorOver(vars['--accent-brand-soft']!, vars['--bg-elevated']!),
      ],
      [
        '--accent-brand-fill on --accent-brand-soft (over --bg-surface)',
        brandFill,
        resolveCssColorOver(vars['--accent-brand-soft']!, vars['--bg-surface']!),
      ],
      ['--text-user-bubble on --bg-user-bubble', parseHexRgb(vars['--text-user-bubble']!), userBubble],
      ['--text-tooltip on --bg-tooltip', parseHexRgb(vars['--text-tooltip']!), tooltipBg],
      ['--text-code on --bg-code', textCode, codeBg],
      ['--text-code on --bg-code-header', textCode, codeHeaderBg],
      ['--text-code-muted on --bg-code', textCodeMuted, codeBg],
      ['--text-code-muted on --bg-code-header', textCodeMuted, codeHeaderBg],
    ];

    for (const [bgName, bgRgb] of [
      ['--bg-surface', surface],
      ['--bg-canvas', canvas],
      ['--bg-sidebar', sidebar],
      ['--bg-surface-2', surface2],
      ['--bg-elevated', elevated],
    ] as const) {
      checks.push(
        [`--text-primary on ${bgName}`, textPrimary, bgRgb],
        [`--text-secondary on ${bgName}`, textSecondary, bgRgb],
        [`--text-muted on ${bgName}`, textMuted, bgRgb],
      );
    }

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

test('@Bot 药丸前景用 --text-primary：--accent-brand-fill 压在 --accent-brand-soft 上在 cool-slate 浅色只有 4.16:1，低于 AA', () => {
  const source = readWebSource('features/chat/MessageRenderer.tsx');
  const pillLines = source
    .split('\n')
    .filter((line) => line.includes('bg-[var(--accent-brand-soft)]'));
  assert.equal(pillLines.length, 1, 'MessageRenderer 应只有一处 @Bot 药丸用 --accent-brand-soft 作底色');
  const pillLine = pillLines[0]!;
  assert.ok(
    pillLine.includes('text-[var(--text-primary)]'),
    '`@Bot` 药丸前景应改用 --text-primary（brand-fill on brand-soft 在 cool-slate 浅色只有 4.16:1，低于 AA 4.5:1）',
  );
  assert.equal(
    pillLine.includes('text-[var(--accent-brand-fill'),
    false,
    '`@Bot` 药丸前景不得再用 --accent-brand-fill（soft 底上对比度不足）',
  );
});

// ---------------------------------------------------------------------------
// 主题 token 的横向一致性：多预设 / 明暗 / 消费方三方对齐（#554 #555 审稿补的防线）
// ---------------------------------------------------------------------------

interface ThemeBlock {
  label: string;
  selector: string;
  preset: string;
  mode: 'light' | 'dark';
}

const THEME_BLOCK_LIST: ThemeBlock[] = [
  { label: 'warm-neutral light', selector: ':root[data-theme-preset="warm-neutral"]', preset: 'warm-neutral', mode: 'light' },
  { label: 'warm-neutral dark', selector: ':root.dark[data-theme-preset="warm-neutral"]', preset: 'warm-neutral', mode: 'dark' },
  { label: 'cool-slate light', selector: ':root[data-theme-preset="cool-slate"]', preset: 'cool-slate', mode: 'light' },
  { label: 'cool-slate dark', selector: ':root.dark[data-theme-preset="cool-slate"]', preset: 'cool-slate', mode: 'dark' },
  { label: 'ocean-indigo light', selector: ':root[data-theme-preset="ocean-indigo"]', preset: 'ocean-indigo', mode: 'light' },
  { label: 'ocean-indigo dark', selector: ':root.dark[data-theme-preset="ocean-indigo"]', preset: 'ocean-indigo', mode: 'dark' },
  { label: 'plum-violet light', selector: ':root[data-theme-preset="plum-violet"]', preset: 'plum-violet', mode: 'light' },
  { label: 'plum-violet dark', selector: ':root.dark[data-theme-preset="plum-violet"]', preset: 'plum-violet', mode: 'dark' },
  { label: 'air-editorial light', selector: ':root[data-theme-preset="air-editorial"]', preset: 'air-editorial', mode: 'light' },
  { label: 'air-editorial dark', selector: ':root.dark[data-theme-preset="air-editorial"]', preset: 'air-editorial', mode: 'dark' },
];

/**
 * 曾只写在 `:root` 基础块的几何 token 列表。
 *
 * 现在 `--radius*` 随主题预设独立调校（cool-slate 锐利 / ocean-indigo 圆润等），
 * 全部主题块必须全部显式定义，不再允许只在基础块存在差异键。
 */
const GEOMETRY_ONLY_TOKENS: readonly string[] = [];

/** 不是主题 token、但会以 `var()` 形式出现的变量：逐个写明为什么允许它不在主题块里。 */
const NON_THEME_VARS: Record<string, string> = {
  '--inspector-w': '右侧任务面板宽度，由 RightTaskPanel 用内联 style 注入（拖拽改宽），使用处带 var(--inspector-w,360px)',
  '--desktop-panel-w': '桌面面板宽度，由 DesktopPanel 用内联 style 注入，使用处带 var(--desktop-panel-w,640px)',
  '--safe-pt-base': 'pt-safe 留的覆盖旋钮，index.css 里以 var(--safe-pt-base, 0px) 使用',
  '--safe-pb-base': 'pb-safe 留的覆盖旋钮，index.css 里以 var(--safe-pb-base, 0px) 使用',
  '--font-sans': '只出现在沙盒 iframe 的 srcdoc 里（iframe 读不到宿主变量），使用处带 system-ui 等 fallback',
  '--page-background-image':
    '整页背景图：lib/pageBackground.ts 用内联 style 注入的 blob: URL，只在 :root[data-page-background=\'on\'] 的规则里用，不是主题 token',
};

function readThemeBlocks(): Array<ThemeBlock & { vars: Record<string, string> }> {
  const css = readThemeCss();
  return THEME_BLOCK_LIST.map((block) => ({ ...block, vars: extractCssVarBlock(css, block.selector) }));
}

function blockOf(blocks: Array<ThemeBlock & { vars: Record<string, string> }>, preset: string, mode: 'light' | 'dark') {
  const found = blocks.find((block) => block.preset === preset && block.mode === mode);
  assert.ok(found, `主题 CSS 缺少 ${preset}/${mode} 变量块`);
  return found!;
}

function ratioIn(block: { vars: Record<string, string> }, fgToken: string, bgToken: string): number {
  return Number(contrastRatio(parseHexRgb(block.vars[fgToken]!), parseHexRgb(block.vars[bgToken]!)).toFixed(2));
}

function scanWebSources(dir: string, out: string[] = []): string[] {
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    if (fs.statSync(full).isDirectory()) scanWebSources(full, out);
    else if (/\.(ts|tsx|css)$/.test(name)) out.push(full);
  }
  return out;
}

test('4 套预设的浅色块、深色块之间以及浅/深之间的变量键集合完全一致（含全部 --radius* 与侧栏/代码 token）', () => {
  const blocks = readThemeBlocks();
  const keySet = (vars: Record<string, string>) => Object.keys(vars).sort();
  const core = keySet(blockOf(blocks, 'cool-slate', 'light').vars).filter((key) => !GEOMETRY_ONLY_TOKENS.includes(key));

  for (const block of blocks) {
    const keys = keySet(block.vars).filter((key) => !GEOMETRY_ONLY_TOKENS.includes(key));
    assert.deepEqual(keys, core, `${block.label} 的变量键集合与其他组合不一致：多 ${keys.filter((k) => !core.includes(k))} / 少 ${core.filter((k) => !keys.includes(k))}`);
  }

  const baseExtras = keySet(blockOf(blocks, 'warm-neutral', 'light').vars).filter((key) => !core.includes(key));
  assert.deepEqual(baseExtras, [...GEOMETRY_ONLY_TOKENS].sort(), '全部主题块之间不应存在仅单块声明的多余变量');
});

test('web/src 与 index.html 里出现的每个 var(--x) 都在 8 种预设/明暗组合下有定义（例外逐条注明）', () => {
  const defined = new Set<string>();
  for (const block of readThemeBlocks()) for (const key of Object.keys(block.vars)) defined.add(key);

  const files = [...scanWebSources(webSrcRoot), path.join(webRoot, 'index.html')];
  const offenders: string[] = [];
  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8');
    source.split('\n').forEach((text, index) => {
      for (const match of text.matchAll(/var\((--[a-z0-9-]+)/g)) {
        const name = match[1]!;
        if (defined.has(name) || name in NON_THEME_VARS) continue;
        offenders.push(`${path.relative(webRoot, file)}:${index + 1}  ${name}`);
      }
    });
  }
  assert.deepEqual(offenders, [], '这些 var() 在 index.css 的主题块里都没有定义；若确属 JS 内联注入/带 fallback 的私有变量，请加进 NON_THEME_VARS 并写明理由');
});

test('index.html 首屏 themeColors 与 THEME_PRESETS 的 themeColorLight/Dark 逐项一致', () => {
  const html = fs.readFileSync(path.join(webRoot, 'index.html'), 'utf8');
  const map = new Map<string, { light: string; dark: string }>();
  for (const match of html.matchAll(/'([a-z-]+)':\s*\{\s*light:\s*'(#[0-9a-f]{6})',\s*dark:\s*'(#[0-9a-f]{6})'\s*\}/gi)) {
    map.set(match[1]!, { light: match[2]!.toLowerCase(), dark: match[3]!.toLowerCase() });
  }
  assert.ok(map.size > 0, 'index.html 里找不到 themeColors map（首屏脚本格式变了就同步改这条断言）');

  const expected = new Map(
    themeMod.THEME_PRESETS.map((preset) => [preset.id, { light: preset.themeColorLight.toLowerCase(), dark: preset.themeColorDark.toLowerCase() }]),
  );
  assert.deepEqual([...map.keys()].sort(), [...expected.keys()].sort(), '预设列表与 index.html 首屏 themeColors 不同步');
  for (const [id, colors] of expected) {
    assert.deepEqual(map.get(id), colors, `${id} 的首屏 theme-color 与 THEME_PRESETS 不一致`);
  }
});

test('SYNCED_THEME_CSS_VARS 含 --accent-brand-fill / --bg-sidebar / --bg-code / --radius-xl，且每个变量在 8 种组合下都有定义', async () => {
  const { SYNCED_THEME_CSS_VARS } = await importWeb<{ SYNCED_THEME_CSS_VARS: readonly string[] }>('lib/sandboxedIframe');
  for (const expectedVar of ['--accent-brand-fill', '--bg-sidebar', '--bg-code', '--radius-xl', '--radius-2xl']) {
    assert.ok(SYNCED_THEME_CSS_VARS.includes(expectedVar), `沙盒 iframe 同步列表缺少 ${expectedVar}`);
  }

  const blocks = readThemeBlocks();
  const defined = new Set<string>();
  for (const block of blocks) for (const key of Object.keys(block.vars)) defined.add(key);
  for (const name of SYNCED_THEME_CSS_VARS) {
    assert.ok(defined.has(name), `index.css 里没有任何一个主题块定义 ${name}，沙盒 iframe 会拿到空值`);
    for (const block of blocks) {
      assert.ok(block.vars[name], `${block.label} 缺少要同步给沙盒 iframe 的 ${name}`);
    }
  }
});

test('4 套预设在色相/明度、侧栏与代码块表面、边框阴影对比度与圆角锐度上具备可量化差异', () => {
  const blocks = readThemeBlocks();
  const presetIds = ['warm-neutral', 'cool-slate', 'ocean-indigo', 'plum-violet', 'air-editorial'] as const;

  // 1. 浅/深模式下全部预设的画布/侧栏/主表面/代码块互相区分，且每套预设内部侧栏与主表面分离
  for (const mode of ['light', 'dark'] as const) {
    const modeBlocks = presetIds.map((id) => blockOf(blocks, id, mode));
    for (const token of ['--bg-canvas', '--bg-sidebar', '--bg-surface', '--bg-code', '--shadow-sm'] as const) {
      const unique = new Set(modeBlocks.map((b) => b.vars[token]!.toLowerCase()));
      assert.equal(unique.size, presetIds.length, `${mode} 模式下 ${presetIds.length} 套预设的 ${token} 必须各不相同`);
    }
    for (const b of modeBlocks) {
      assert.notEqual(
        b.vars['--bg-sidebar']!.toLowerCase(),
        b.vars['--bg-surface']!.toLowerCase(),
        `${b.label} 的侧栏色不应与主聊天表面完全相同`,
      );
      assert.notEqual(
        b.vars['--bg-canvas']!.toLowerCase(),
        b.vars['--bg-surface']!.toLowerCase(),
        `${b.label} 的画布底色不应与主聊天表面完全相同`,
      );
    }

    const warm = blockOf(blocks, 'warm-neutral', mode);
    const cool = blockOf(blocks, 'cool-slate', mode);
    const ocean = blockOf(blocks, 'ocean-indigo', mode);
    const plum = blockOf(blocks, 'plum-violet', mode);

    // cool-slate 保持纯正无彩石墨表面与曜石炭墨/铂银交互色（通道极差 <= 12、低饱和度，与三大彩色主题拉开定位差）
    for (const surfaceVar of ['--bg-canvas', '--bg-sidebar', '--bg-surface', '--bg-surface-2', '--accent-brand-fill'] as const) {
      const rgb = parseHexRgb(cool.vars[surfaceVar]!);
      const spread = Math.max(...rgb) - Math.min(...rgb);
      assert.ok(spread <= 12, `${cool.label} 的 ${surfaceVar}=${cool.vars[surfaceVar]} 通道极差 ${spread} 过大，应保持纯正冷中性石墨阶梯`);
    }
    const coolBrandHsl = rgbToHsl(parseHexRgb(cool.vars['--accent-brand-fill']!));
    assert.ok(
      coolBrandHsl.s <= 20,
      `${cool.label} 的 --accent-brand-fill=${cool.vars['--accent-brand-fill']} 应保持纯正单色曜石/铂银低饱和度（S=${coolBrandHsl.s.toFixed(1)}%）`,
    );

    // ocean-indigo 显式呈海蓝色相（B > R & G，饱和度高）
    for (const blueVar of ['--bg-canvas', '--bg-sidebar', '--bg-code'] as const) {
      const [r, g, b] = parseHexRgb(ocean.vars[blueVar]!);
      assert.ok(b > r && b > g, `${ocean.label} 的 ${blueVar} 必须明显偏蓝`);
    }
    const oceanCanvasHsl = rgbToHsl(parseHexRgb(ocean.vars['--bg-canvas']!));
    assert.ok(
      oceanCanvasHsl.h >= 200 && oceanCanvasHsl.h <= 230 && oceanCanvasHsl.s >= 55,
      `${ocean.label} 画布色相/饱和度不符合蔚蓝预期: H=${oceanCanvasHsl.h.toFixed(1)} S=${oceanCanvasHsl.s.toFixed(1)}`,
    );

    // plum-violet 显式呈梅紫色相（R & B > G），且与 ocean-indigo 色相充分分离（>= 35°）
    for (const violetVar of ['--bg-canvas', '--bg-sidebar', '--bg-code'] as const) {
      const [r, g, b] = parseHexRgb(plum.vars[violetVar]!);
      assert.ok(r > g && b > g, `${plum.label} 的 ${violetVar} 必须明显呈紫调`);
    }
    const plumCanvasHsl = rgbToHsl(parseHexRgb(plum.vars['--bg-canvas']!));
    assert.ok(
      plumCanvasHsl.h >= 255 && plumCanvasHsl.h <= 290 && plumCanvasHsl.s >= 40,
      `${plum.label} 画布色相/饱和度不符合紫韵预期: H=${plumCanvasHsl.h.toFixed(1)} S=${plumCanvasHsl.s.toFixed(1)}`,
    );
    assert.ok(
      hueDistanceDeg(oceanCanvasHsl.h, plumCanvasHsl.h) >= 35,
      `${mode} 模式下 ocean-indigo 与 plum-violet 画布色相角距需 >= 35°（实测 ${hueDistanceDeg(oceanCanvasHsl.h, plumCanvasHsl.h).toFixed(1)}°）`,
    );

    // warm-neutral 浅色画布维持暖纸调与明度区分
    if (mode === 'light') {
      const [wr, wg, wb] = parseHexRgb(warm.vars['--bg-canvas']!);
      assert.ok(wr >= wg && wg > wb, 'warm-neutral 浅色画布应维持暖米纸色倾向');
      const lums = modeBlocks.map((b) => relativeLuminance(parseHexRgb(b.vars['--bg-canvas']!)));
      assert.ok(Math.max(...lums) - Math.min(...lums) >= 0.1, '浅色画布在多套预设间应具备明显明度层级差');
    }

    // 2. 卡片边框对比度（alpha）与阴影差异：cool-slate / plum-violet / ocean-indigo 边框强于 warm-neutral 柔纸边框
    const warmStrongAlpha = parseColorAlpha(warm.vars['--border-strong']!);
    const coolStrongAlpha = parseColorAlpha(cool.vars['--border-strong']!);
    const oceanStrongAlpha = parseColorAlpha(ocean.vars['--border-strong']!);
    const plumStrongAlpha = parseColorAlpha(plum.vars['--border-strong']!);
    assert.ok(coolStrongAlpha > warmStrongAlpha, `${mode} cool-slate 强边框透明度应高于 warm-neutral`);
    assert.ok(oceanStrongAlpha > warmStrongAlpha, `${mode} ocean-indigo 强边框透明度应高于 warm-neutral`);
    assert.ok(plumStrongAlpha > warmStrongAlpha, `${mode} plum-violet 强边框透明度应高于 warm-neutral`);
    assert.ok(
      parseColorAlpha(cool.vars['--border-subtle']!) > parseColorAlpha(warm.vars['--border-subtle']!),
      `${mode} cool-slate 常规边框透明度应高于 warm-neutral`,
    );
  }

  // 3. 圆角锐度分化：cool-slate < plum-violet < warm-neutral < ocean-indigo，且与 THEME_PRESETS.radii 同步
  const radiusKeys = ['--radius-xs', '--radius-sm', '--radius-md', '--radius-lg', '--radius-xl', '--radius-2xl'] as const;
  const radiiByPreset = new Map<string, Record<string, number>>();
  for (const id of presetIds) {
    const lightVars = blockOf(blocks, id, 'light').vars;
    const darkVars = blockOf(blocks, id, 'dark').vars;
    const pxMap: Record<string, number> = {};
    for (const rk of radiusKeys) {
      assert.equal(lightVars[rk], darkVars[rk], `${id} 浅/深模式的 ${rk} 必须一致`);
      pxMap[rk] = parseCssPixels(lightVars[rk]!);
    }
    assert.ok(
      pxMap['--radius-xs']! < pxMap['--radius-sm']! &&
        pxMap['--radius-sm']! < pxMap['--radius-md']! &&
        pxMap['--radius-md']! < pxMap['--radius-lg']! &&
        pxMap['--radius-lg']! <= pxMap['--radius-xl']! &&
        pxMap['--radius-xl']! <= pxMap['--radius-2xl']!,
      `${id} 圆角阶梯必须单调递增`,
    );
    radiiByPreset.set(id, pxMap);

    const meta = themeMod.THEME_PRESETS.find((item) => item.id === id)!;
    assert.equal(meta.radii.sm, pxMap['--radius-sm'], `${id} THEME_PRESETS.radii.sm 应与 CSS --radius-sm 一致`);
    assert.equal(meta.radii.md, pxMap['--radius-md'], `${id} THEME_PRESETS.radii.md 应与 CSS --radius-md 一致`);
    assert.equal(meta.radii.lg, pxMap['--radius-lg'], `${id} THEME_PRESETS.radii.lg 应与 CSS --radius-lg 一致`);
  }

  assert.ok(
    radiiByPreset.get('cool-slate')!['--radius-lg']! < radiiByPreset.get('plum-violet')!['--radius-lg']! &&
      radiiByPreset.get('plum-violet')!['--radius-lg']! < radiiByPreset.get('warm-neutral')!['--radius-lg']! &&
      radiiByPreset.get('warm-neutral')!['--radius-lg']! < radiiByPreset.get('ocean-indigo')!['--radius-lg']!,
    '4 套预设的大圆角锐度必须呈现 cool-slate < plum-violet < warm-neutral < ocean-indigo 明显梯度',
  );
  assert.ok(
    radiiByPreset.get('cool-slate')!['--radius-xs']! < radiiByPreset.get('warm-neutral')!['--radius-xs']! &&
      radiiByPreset.get('warm-neutral')!['--radius-xs']! < radiiByPreset.get('ocean-indigo')!['--radius-xs']!,
    '小圆角同样应呈现 cool-slate 锐利 < warm-neutral 均衡 < ocean-indigo 圆润',
  );
});

test('DESIGN.md 写死的对比度数字与 index.css 实际值一致（且覆盖侧栏、代码块与附件胶囊）', () => {
  const designPath = path.join(webRoot, '..', 'DESIGN.md');
  const blocks = readThemeBlocks();
  const warmLight = blockOf(blocks, 'warm-neutral', 'light');
  const warmDark = blockOf(blocks, 'warm-neutral', 'dark');
  const plumLight = blockOf(blocks, 'plum-violet', 'light');
  if (!fs.existsSync(designPath)) return;
  const markdown = fs.readFileSync(designPath, 'utf8');

  // 文档里点名的每个数字都必须等于用同一套 WCAG 公式算出来的值：token 一动、文档不改就红。
  const pinned: Array<[string, number]> = [
    ['--accent-brand-fg on --accent-brand-fill（warm 浅色）', ratioIn(warmLight, '--accent-brand-fg', '--accent-brand-fill')],
    ['--accent-brand-fg on --accent-brand-fill（warm 深色）', ratioIn(warmDark, '--accent-brand-fg', '--accent-brand-fill')],
    [
      '--accent-brand-fill on --accent-brand-soft over --bg-elevated（warm 浅色）',
      Number(
        contrastRatio(
          parseHexRgb(warmLight.vars['--accent-brand-fill']!),
          resolveCssColorOver(warmLight.vars['--accent-brand-soft']!, warmLight.vars['--bg-elevated']!),
        ).toFixed(2),
      ),
    ],
    [
      '--accent-brand-fill on --accent-brand-soft over --bg-elevated（warm 深色）',
      Number(
        contrastRatio(
          parseHexRgb(warmDark.vars['--accent-brand-fill']!),
          resolveCssColorOver(warmDark.vars['--accent-brand-soft']!, warmDark.vars['--bg-elevated']!),
        ).toFixed(2),
      ),
    ],
    ['--text-muted on --bg-surface（warm 浅色）', ratioIn(warmLight, '--text-muted', '--bg-surface')],
    ['--text-muted on --bg-canvas（warm 浅色）', ratioIn(warmLight, '--text-muted', '--bg-canvas')],
    ['--text-muted on --bg-sidebar（warm 浅色）', ratioIn(warmLight, '--text-muted', '--bg-sidebar')],
    ['--text-muted on --bg-surface-2（warm 浅色）', ratioIn(warmLight, '--text-muted', '--bg-surface-2')],
    ['--text-muted on --bg-elevated（warm 浅色）', ratioIn(warmLight, '--text-muted', '--bg-elevated')],
    ['--text-muted on --bg-surface（warm 深色）', ratioIn(warmDark, '--text-muted', '--bg-surface')],
    ['--text-muted on --bg-canvas（warm 深色）', ratioIn(warmDark, '--text-muted', '--bg-canvas')],
    ['--text-muted on --bg-sidebar（warm 深色）', ratioIn(warmDark, '--text-muted', '--bg-sidebar')],
    ['--text-muted on --bg-surface-2（warm 深色）', ratioIn(warmDark, '--text-muted', '--bg-surface-2')],
    ['--text-muted on --bg-elevated（warm 深色）', ratioIn(warmDark, '--text-muted', '--bg-elevated')],
    ['#ffffff on --danger-fill', Number(contrastRatio([255, 255, 255], parseHexRgb(warmLight.vars['--danger-fill']!)).toFixed(2))],
    ['#ffffff on --danger-fill-hover', Number(contrastRatio([255, 255, 255], parseHexRgb(warmLight.vars['--danger-fill-hover']!)).toFixed(2))],
    ['--accent-brand on --bg-canvas（warm 浅色，仅图标/边框用色）', ratioIn(warmLight, '--accent-brand', '--bg-canvas')],
    ['--accent-brand on --bg-surface（warm 浅色，仅图标/边框用色）', ratioIn(warmLight, '--accent-brand', '--bg-surface')],
  ];
  for (const [what, value] of pinned) {
    assert.ok(
      markdown.includes(`${value.toFixed(2)}:1`),
      `DESIGN.md 里没有写 ${what} 的实际值 ${value.toFixed(2)}:1（文档与 token 已脱节）`,
    );
  }

  // warm 浅色 muted 压五类表面已全面达标（>= 4.5），仅 warm 浅色 --accent-brand 仍属仅图标/边框用色
  assert.ok(ratioIn(warmLight, '--text-muted', '--bg-surface-2') >= 4.5, 'warm 浅色 muted on surface-2 应达标 >= 4.5');
  assert.ok(ratioIn(plumLight, '--accent-brand', '--bg-canvas') >= 4.5, 'plum-violet 浅色 accent-brand 压画布 >= 4.5');
  assert.ok(ratioIn(warmLight, '--accent-brand', '--bg-canvas') < 4.5, 'warm 浅色 --accent-brand 仍低于 4.5，不得当正文使用');
  assert.ok(markdown.includes('--accent-brand` 只作图标'), 'DESIGN.md 应说明 --accent-brand 只用于图标/边框');
  for (const stale of ['botanical-sage', '736d65', '8d877f', '4.34:1', '4.45:1', '6.14:1', '5.43:1']) {
    assert.equal(markdown.includes(stale), false, `DESIGN.md 里残留过时值或预设名 ${stale}`);
  }
});

test('侧栏拖拽高亮文字压品牌软底达 AA，且落点线 ring 跟随 --bg-sidebar（#559 适配 #558 组合态）', () => {
  const blocks = readThemeBlocks();
  for (const block of blocks) {
    const sidebarHex = block.vars['--bg-sidebar']!;
    const sidebarRgb = parseHexRgb(sidebarHex);
    const brandRgb = parseHexRgb(block.vars['--accent-brand']!);
    const textPrimary = parseHexRgb(block.vars['--text-primary']!);
    const brandOverSidebar = (alpha: number): Rgb => [
      Math.round(brandRgb[0] * alpha + sidebarRgb[0] * (1 - alpha)),
      Math.round(brandRgb[1] * alpha + sidebarRgb[1] * (1 - alpha)),
      Math.round(brandRgb[2] * alpha + sidebarRgb[2] * (1 - alpha)),
    ];

    const bottoms: Array<[string, Rgb]> = [
      ['--accent-brand-soft 合成在 --bg-sidebar 上', resolveCssColorOver(block.vars['--accent-brand-soft']!, sidebarHex)],
      ['--accent-brand 18% 合成在 --bg-sidebar 上', brandOverSidebar(0.18)],
      ['--accent-brand 16% 合成在 --bg-sidebar 上', brandOverSidebar(0.16)],
    ];
    for (const [bottomLabel, bottom] of bottoms) {
      const ratio = contrastRatio(textPrimary, bottom);
      assert.ok(
        ratio >= 4.5,
        `${block.label} 拖拽高亮的 --text-primary 压 ${bottomLabel} 为 ${ratio.toFixed(2)}:1，低于 WCAG AA 4.5:1`,
      );
    }
  }

  // 源码守卫：拖拽高亮文字不得再退回品牌实心色（warm 浅色 4.05:1 / plum 浅色 4.58:1，压 soft 与 18% 底均不达标）
  for (const file of ['features/sidebar/SidebarBotList.tsx', 'features/sidebar/SidebarGroupRow.tsx']) {
    const src = readWebSource(file);
    const offenders = [...src.matchAll(/text-\[var\(--accent-brand-fill/g)];
    assert.equal(
      offenders.length,
      0,
      `${file} 里仍有 ${offenders.length} 处高亮文字用 text-[var(--accent-brand-fill,...)]，压品牌软底不到 AA，请改用 text-[var(--text-primary)]`,
    );
  }

  // 落点线（空心点之外的 3px 主线 / 位次徽标 / 尾点）的 ring 必须跟随侧栏底色，否则浅色预设会出现表面色描边晕
  const listSrc = readWebSource('features/sidebar/SidebarBotList.tsx');
  assert.equal(listSrc.includes('ring-[var(--bg-surface)]'), false, '落点线 ring 不得再用 --bg-surface（应为 --bg-sidebar）');
  assert.equal(
    [...listSrc.matchAll(/ring-\[var\(--bg-sidebar,var\(--bg-surface\)\)\]/g)].length,
    3,
    '落点线的 3px 主线、位次徽标、尾点三处 ring 都应写成 ring-[var(--bg-sidebar,var(--bg-surface))]',
  );
});

test('Switch 原语与全站开关、表单勾选框及非状态交互控件统一消费主题品牌色变量', async () => {
  const { Switch } = await importWeb<{ Switch: any }>('ui/Switch');
  const onHtml = await renderUi(h(Switch, { checked: true, 'aria-label': '测试开关' }));
  assert.match(onHtml, /role="switch"/);
  assert.match(onHtml, /aria-checked="true"/);
  assert.ok(onHtml.includes('var(--accent-brand-fill,var(--accent-brand))'));
  assert.ok(onHtml.includes('var(--accent-brand-fg)'));
  assert.equal(onHtml.includes('disabled'), false, '空闲态 class 不得出现 disabled 字样');

  const pendingHtml = await renderUi(h(Switch, { checked: false, disabled: true, pending: true, 'aria-label': '切换中' }));
  assert.match(pendingHtml, /aria-checked="false"/);
  assert.ok(pendingHtml.includes('disabled'));
  assert.ok(pendingHtml.includes('cursor-wait'));

  // 全部 5 处开关统一使用 Switch，不得再手写 bg-emerald-500 开关轨道
  for (const file of [
    'features/settings/mcp/McpServerCard.tsx',
    'features/settings/SettingControl.tsx',
    'features/settings/EnvironmentsTab.tsx',
    'features/settings/modal/NotificationSettingsCard.tsx',
    'features/board/ScheduleTaskModal.tsx',
  ]) {
    const src = readWebSource(file);
    assert.ok(src.includes('Switch'), `${file} 应复用 ui/Switch`);
    assert.equal(src.includes('role="switch"'), false, `${file} 不应再重复手写 role="switch"`);
    assert.equal(/['"\s]bg-emerald-500['"\s]/.test(src) && file !== 'features/settings/mcp/McpServerCard.tsx' && file !== 'features/settings/EnvironmentsTab.tsx', false, `${file} 仍有独立 bg-emerald-500`);
  }
  assert.equal(readWebSource('features/settings/SettingControl.tsx').includes('bg-emerald-500'), false);
  assert.equal(readWebSource('features/settings/mcp/McpServerCard.tsx').includes("enabled ? 'bg-emerald-500'"), false);
  assert.equal(readWebSource('features/settings/EnvironmentsTab.tsx').includes("env.enabled ? 'bg-emerald-500'"), false);
  assert.equal(readWebSource('features/settings/EnvironmentsTab.tsx').includes('bg-blue-500'), false, '探测圆点应统一用 sky-500');

  // 非状态按钮/标签/表单勾选与 Logo/凭据卡不再写死绿色或默认蓝
  assert.equal(readWebSource('features/board/ScheduleTaskModal.tsx').includes('text-[var(--accent-brand)]'), false, 'checkbox 不能写 text-*（应为 accent-*）');
  assert.ok(readWebSource('features/settings/mcp/McpOAuthFields.tsx').includes('accent-[var(--accent-brand)]'));
  const extensionsSrc = [
    'features/settings/ExtensionsTab.tsx',
    'features/settings/extensions/shared.tsx',
    'features/settings/extensions/ExtensionsTabView.tsx',
    'features/settings/extensions/ExtensionCard.tsx',
    'features/settings/extensions/ExtensionScopeEditor.tsx',
    'features/settings/extensions/ExtensionConfigEditor.tsx',
    'features/settings/extensions/ExtensionActionBar.tsx',
    'features/settings/extensions/ExtensionLogsPanel.tsx',
    'features/settings/extensions/ExtensionBackupsPanel.tsx',
    'features/settings/extensions/ExtensionToolsList.tsx',
    'features/settings/extensions/GitImportForm.tsx',
  ].map((file) => readWebSource(file)).join('\n');
  assert.equal(extensionsSrc.includes('border-emerald-500/35'), false);
  assert.equal([...extensionsSrc.matchAll(/accent-\[var\(--accent-brand\)\]/g)].length >= 4, true);

  assert.equal(readWebSource('features/settings/about/VersionStatusCard.tsx').includes('bg-emerald-600'), false);
  assert.equal(readWebSource('features/settings/AboutTab.tsx').includes('bg-emerald-600'), false);
  assert.ok(readWebSource('features/settings/AboutTab.tsx').includes('Sparkles className="w-4 h-4 text-[var(--accent-brand)]"'));
  assert.equal(readWebSource('features/settings/provider/ModelListEditor.tsx').includes('bg-blue-50'), false);
  assert.equal(readWebSource('features/settings/ModelCompactionTable.tsx').includes('text-emerald-600'), false);
  assert.equal(readWebSource('features/settings/SecurityTab.tsx').includes('bg-emerald-500/15'), false);
  assert.equal(readWebSource('features/settings/provider/ProviderAccounts.tsx').includes('text-emerald-500'), false);

  const secretCardSrc = readWebSource('features/chat/SecretRequestCard.tsx');
  const pendingPart = secretCardSrc.slice(secretCardSrc.indexOf('data-secret-request-status="pending"'));
  assert.equal(pendingPart.includes('emerald-'), false, '凭据卡片待输入态边框与顶栏应跟随主题品牌色');

  const logoSrc = readWebSource('components/PiBotLogo.tsx');
  assert.ok(logoSrc.includes('var(--accent-brand'), 'PiBotLogo 应接入 --accent-brand 变量');
  assert.equal(readWebSource('components/ErrorBoundary.tsx').includes('#181816'), false);
  assert.equal(readWebSource('features/desktop/DesktopSetupGuide.tsx').includes('#181816'), false);
});

test('UI 圆角尺度收紧、组件禁用大号硬编码圆角且三栏/设置弹窗顶栏对齐', () => {
  const blocks = readThemeBlocks();
  for (const id of ['warm-neutral', 'cool-slate', 'ocean-indigo', 'plum-violet', 'air-editorial'] as const) {
    const vars = blockOf(blocks, id, 'light').vars;
    assert.ok(
      parseCssPixels(vars['--radius-xl']!) <= 14,
      `${id} 的 --radius-xl 应保持紧凑（<= 14px，实为 ${vars['--radius-xl']}）`,
    );
  }

  // 业务组件不得再遗留绕开克制尺度的大圆角类名
  const walkTsx = (dir: string): string[] => {
    const out: string[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...walkTsx(full));
      else if (entry.name.endsWith('.tsx')) out.push(full);
    }
    return out;
  };
  for (const file of walkTsx(path.join(webRoot, 'src'))) {
    const src = fs.readFileSync(file, 'utf8');
    const rel = path.relative(path.join(webRoot, 'src'), file);
    assert.equal(
      /\brounded-(?:[tblr]-)?(?:lg|xl|2xl|3xl)\b/.test(src),
      false,
      `${rel} 仍残留未收敛的 rounded-lg/xl/2xl 类名，请改用 rounded-[var(--radius-*)]`,
    );
  }

  // BotAvatarIcon 的 md 头像使用明确 7px squircle，避免被 Tailwind 映射成正圆
  const avatarSrc = readWebSource('components/BotAvatarIcon.tsx');
  assert.ok(avatarSrc.includes("md: 'w-7 h-7 rounded-[7px]'"), 'BotAvatarIcon md 应保持 7px squircle');

  // 三栏与分栏顶栏对齐：ChatHeaderBar 仅包住中栏对话区，RightTaskPanel / InspectorSkeleton 使用 h-12 对齐顶栏
  const chatAreaSrc = readWebSource('features/chat/ChatArea.tsx');
  const chatHeaderAt = chatAreaSrc.indexOf('<ChatHeaderBar');
  const centerColAt = chatAreaSrc.indexOf('<div className="flex-1 flex flex-col min-w-0 h-full">');
  const rightPanelAt = chatAreaSrc.indexOf('<RightTaskPanel');
  assert.ok(
    centerColAt >= 0 && chatHeaderAt > centerColAt && rightPanelAt > chatHeaderAt,
    'ChatHeaderBar 必须位于中栏垂直容器内，避免白条压在右侧工作台上方',
  );
  assert.ok(
    readWebSource('features/board/RightTaskPanel.tsx').includes('min-h-12 md:h-12'),
    'RightTaskPanel 顶栏应与 Sidebar/ChatHeaderBar 同高（h-12）',
  );
  assert.ok(
    readWebSource('ui/InspectorSkeleton.tsx').includes('min-h-12 md:h-12'),
    'InspectorSkeleton 顶栏高度应与 RightTaskPanel 一致（h-12）',
  );

  // 设置弹窗：左侧 224px --bg-sidebar 导航列与右侧 --bg-surface 内容区各自贯通到顶并用 h-12 对齐
  const settingsSrc = readWebSource('features/settings/SettingsModal.tsx');
  assert.ok(
    settingsSrc.includes('sm:w-[224px] sm:flex sm:flex-col sm:border-r sm:border-[var(--border-subtle)] sm:bg-[var(--bg-sidebar,var(--bg-surface))]'),
    'SettingsModal 左侧分类列应贯通顶底并使用 --bg-sidebar 底色',
  );
  assert.ok(
    settingsSrc.includes('hidden sm:flex items-center justify-between h-12 px-7 border-b'),
    'SettingsModal 右侧内容区应具备对齐的 h-12 顶栏',
  );
});

test('ThemePack 主题包支持按主题定制 Bot 图标渲染风格（solid / tinted-duotone）并保持向后兼容', async () => {
  assert.equal(themeMod.getThemePack('warm-neutral').iconPack.surface, 'solid');
  assert.equal(themeMod.getThemePack('air-editorial').iconPack.surface, 'tinted-duotone');
  assert.equal(themeMod.getThemePack('air-editorial').chrome?.cardTopAccent, true);

  const solidHtml = await renderUi(
    h(BotAvatarIcon, { avatar: { icon: 'code', color: '#4f46e5' }, name: 'Coder' }),
  );
  assert.ok(solidHtml.includes('data-avatar-surface="solid"'), '默认 warm-neutral 下应渲染 solid 实底头像');
});

/**
 * 主题包 → 头像渲染风格**真的**接线了：切到 air-editorial 后不传任何 override，
 * 头像必须自己变成 `tinted-duotone`，并且 `strokeScale: 0.95` 要作用到描边上。
 *
 * 为什么要用 client 渲染（`react-test-renderer`）而不是 `renderUi`（`renderToStaticMarkup`）：
 * `useThemePreset` 是 `useSyncExternalStore`，**服务端快照恒为默认预设**（`web-theme.test.ts`
 * 「ThemeSwitcher 与 ThemePresetPicker 在 SSR 下…」钉的正是这条），SSR 里永远渲染 solid。
 * 之前这条用例传 `surfaceOverride: 'tinted-duotone'` 假装在测主题包联动 —— 那条路径把
 * `strokeScale` 强制成 1，`iconPack` 的读取分支删掉也照样绿（假绿）。
 */
test('air-editorial 预设下 BotAvatarIcon 自动渲染 tinted-duotone，并让 strokeScale 生效（不传 override）', async () => {
  const restoreDom = installMinimalDom();
  const store = new Map<string, string>();
  (globalThis as any).window.localStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, String(value));
    },
  };

  let tree: any;
  try {
    themeMod.setStoredThemePreset('air-editorial');
    assert.equal(themeMod.getStoredThemePreset(), 'air-editorial');

    tree = renderElement(h(BotAvatarIcon, { avatar: { icon: 'code', color: '#4f46e5' }, name: 'Coder' }));
    const duotone = tree.json();
    assert.ok(
      duotone.includes('"data-avatar-surface":"tinted-duotone"'),
      `air-editorial 预设下不传 override 也应渲染 tinted-duotone（实际：${duotone.slice(0, 240)}）`,
    );
    assert.ok(
      duotone.includes('"strokeWidth":1.9'),
      'strokeScale 0.95 应作用到 md 图标的 2px 描边上（2 * 0.95 = 1.9）；被 surfaceOverride 强制成 1 就是 2',
    );
    assert.ok(duotone.includes('"fillOpacity":0.14'), 'tinted-duotone 图标应启用主题包声明的 fillOpacity 0.14');
    assert.ok(duotone.includes('var(--text-primary)'), '双色调墨色必须混向主题变量，不能写死颜色');
    tree.unmount();
    tree = undefined;

    // 切回默认预设：同一组件树重新渲染回 solid（反向对照，防止「永远 tinted」也能过）
    themeMod.setStoredThemePreset('warm-neutral');
    const solidTree = renderElement(h(BotAvatarIcon, { avatar: { icon: 'code', color: '#4f46e5' }, name: 'Coder' }));
    try {
      const solid = solidTree.json();
      assert.ok(solid.includes('"data-avatar-surface":"solid"'), '切回 warm-neutral 后应重新渲染 solid');
      assert.ok(solid.includes('"strokeWidth":2'), 'solid 分支不应用 strokeScale（warm-neutral 没有该字段，回落 1）');
    } finally {
      solidTree.unmount();
    }
  } finally {
    if (tree) tree.unmount();
    restoreDom();
    themeMod.setStoredThemePreset('warm-neutral');
  }
});

test('BotAvatarIcon 的 surfaceOverride 只覆盖显式场景（并把 strokeScale 归 1）', async () => {
  themeMod.setStoredThemePreset('warm-neutral');
  const html = await renderUi(
    h(BotAvatarIcon, {
      avatar: { icon: 'code', color: '#4f46e5' },
      name: 'Coder',
      surfaceOverride: 'tinted-duotone',
    }),
  );
  assert.ok(html.includes('data-avatar-surface="tinted-duotone"'), 'surfaceOverride 应强制双色调渲染');
  assert.ok(html.includes('fill-opacity="0.14"'), 'tinted-duotone 图标应启用双色调 fillOpacity');
  assert.ok(html.includes('stroke-width="2"'), 'override 场景 strokeScale 固定为 1（2px 基准描边不再缩放）');
});

test('主题包缺 iconPack / 字段不全时头像回落 solid，不抛错', async () => {
  const { resolveAvatarIconSurface } = await importWeb<{
    resolveAvatarIconSurface: (
      pack: { iconPack?: Partial<ThemePresetMeta['iconPack']> } | null | undefined,
      override?: 'solid' | 'tinted-duotone' | 'mono-hairline',
    ) => { surface: string; strokeScale: number; duotoneFillOpacity: number };
  }>('components/BotAvatarIcon');

  const fallback = { surface: 'solid', strokeScale: 1, duotoneFillOpacity: 0.14 };
  assert.deepEqual(resolveAvatarIconSurface(undefined), fallback, '没有主题包时应回落 solid');
  assert.deepEqual(resolveAvatarIconSurface(null), fallback, '主题包为 null 时应回落 solid');
  assert.deepEqual(resolveAvatarIconSurface({}), fallback, '老主题没有 iconPack 字段时应回落 solid');
  assert.deepEqual(resolveAvatarIconSurface({ iconPack: {} }), fallback, 'iconPack 存在但字段缺失时仍应回落 solid');
  assert.deepEqual(
    resolveAvatarIconSurface({ iconPack: { surface: 'tinted-duotone', strokeScale: 0.9, duotoneFillOpacity: 0.2 } }),
    { surface: 'tinted-duotone', strokeScale: 0.9, duotoneFillOpacity: 0.2 },
    '字段齐全时按主题包取值',
  );
  assert.deepEqual(
    resolveAvatarIconSurface({ iconPack: { surface: 'tinted-duotone', duotoneFillOpacity: 0.2 } }, 'mono-hairline'),
    { surface: 'mono-hairline', strokeScale: 1, duotoneFillOpacity: 0.2 },
    'override 只换 surface：strokeScale 归 1，fillOpacity 仍取主题包',
  );
  assert.deepEqual(
    resolveAvatarIconSurface(themeMod.getThemePack('air-editorial')),
    { surface: 'tinted-duotone', strokeScale: 0.95, duotoneFillOpacity: 0.14 },
    '真实 air-editorial 预设应解析出 tinted-duotone + strokeScale 0.95',
  );
  assert.deepEqual(resolveAvatarIconSurface(themeMod.getThemePack('warm-neutral')), fallback, 'warm-neutral 应保持 solid');
});

test('air-editorial 决策卡顶条只用 border-top：不在 [data-decision-surface] 上写 box-shadow（否则键盘焦点环被顶掉）', () => {
  const css = readThemeCss();
  const selector = ':root[data-theme-preset="air-editorial"] [data-decision-surface]';
  const body = extractCssRuleBody(css, selector);
  assert.ok(body.includes('border-top: 2px solid var(--accent-brand)'), '决策卡顶条仍应是 2px --accent-brand');
  assert.equal(
    /box-shadow/.test(body),
    false,
    '这个选择器（0,3,0）比 Tailwind 的 shadow-md / ring-1 / focus-visible:ring-2（0,1,0）都高，写 box-shadow 会把决策卡的键盘焦点环与 located 高亮环整段换成同一个阴影',
  );

  // 反向对照：决策卡自己必须仍然靠 Tailwind 的 ring/shadow 画焦点环与高亮
  const cardSrc = readWebSource('features/board/DecisionCard.tsx');
  assert.ok(cardSrc.includes('focus-visible:ring-2'), 'DecisionCard 应保留 focus-visible:ring-2 键盘焦点环');
  assert.ok(cardSrc.includes('data-[located=true]:ring-2'), 'DecisionCard 应保留 data-[located=true]:ring-2 定位高亮');
});

test('BotAvatarIcon 双色调头像：BOT_COLORS 全量在 air-editorial 浅/深底上的图标与描边对比度均 >= 3:1（WCAG 1.4.11）', async () => {
  const { BOT_COLORS } = await importWeb<{ BOT_COLORS: Array<{ id: string; value: string }> }>('lib/botIcons');
  const { duotoneSurfaceStyle } = await importWeb<{
    duotoneSurfaceStyle: (color: string, isDark: boolean) => { backgroundColor: string; borderColor: string; color: string };
  }>('components/BotAvatarIcon');

  assert.ok(BOT_COLORS.length >= 10, '调色板应保持 10 色，本用例按全量断言');
  const blocks = readThemeBlocks();
  const rows: string[] = [];

  for (const mode of ['light', 'dark'] as const) {
    const vars = blockOf(blocks, 'air-editorial', mode).vars;
    for (const color of BOT_COLORS) {
      const style = duotoneSurfaceStyle(color.value, mode === 'dark');
      const background = resolveThemeColorMix(style.backgroundColor, vars);
      const icon = resolveThemeColorMix(style.color, vars);
      const border = resolveThemeColorMix(style.borderColor, vars);
      const iconRatio = contrastRatio(icon, background);
      const borderRatio = contrastRatio(border, background);
      rows.push(`${mode} ${color.id} ${color.value}: 图标 ${iconRatio.toFixed(2)}:1 / 描边 ${borderRatio.toFixed(2)}:1`);
      assert.ok(
        iconRatio >= 3,
        `${mode} ${color.id}(${color.value}) 的图标色 ${style.color} 压 ${style.backgroundColor} 只有 ${iconRatio.toFixed(2)}:1，低于 3:1`,
      );
      assert.ok(
        borderRatio >= 3,
        `${mode} ${color.id}(${color.value}) 的描边色 ${style.borderColor} 压 ${style.backgroundColor} 只有 ${borderRatio.toFixed(2)}:1，低于 3:1`,
      );
    }
  }

  // 墨色必须来自主题变量：写死 #ffffff / #0f172a 会让浅底绿/琥珀与深底暮夜黑掉到 2.0~2.8:1
  const lightStyle = duotoneSurfaceStyle('#10b981', false);
  assert.ok(lightStyle.color.includes('var(--text-primary)'), `浅色墨色应混向 --text-primary，实际：${lightStyle.color}`);
  assert.ok(duotoneSurfaceStyle('#10b981', true).color.includes('var(--text-primary)'), '深色墨色同样应混向 --text-primary');
  assert.equal(/#ffffff|#0f172a/i.test(`${lightStyle.color}${lightStyle.borderColor}${duotoneSurfaceStyle('#10b981', true).color}`), false, '双色调不得再出现写死的白/墨常量');
  assert.ok(rows.length === BOT_COLORS.length * 2, `应覆盖 ${BOT_COLORS.length} 色 × 浅/深 两套，实际 ${rows.length} 行`);
});

test('applyThemePresetToDocument / applyThemeToDocument 在没有 documentElement 的宿主里安全返回，有 DOM 时仍正常写入', () => {
  const prevWindow = (globalThis as any).window;
  const prevDocument = (globalThis as any).document;
  try {
    (globalThis as any).window = {
      localStorage: { getItem: () => null, setItem: () => {} },
      matchMedia: () => ({ matches: false }),
    };

    // 1) 没有 documentElement：react-test-renderer 那类宿主，属性无处可写，但不许抛
    (globalThis as any).document = { querySelector: () => null };
    assert.equal(themeMod.applyThemeToDocument('dark'), true, '没有 documentElement 时仍要返回 isDark 供调用方使用');
    themeMod.applyThemePresetToDocument('air-editorial', 'dark');

    // 2) documentElement 存在但缺 dataset / classList / style（最小桩）
    (globalThis as any).document = { documentElement: {}, querySelector: () => null };
    assert.equal(themeMod.applyThemeToDocument('dark'), true);
    themeMod.applyThemePresetToDocument('air-editorial', 'dark');

    // 3) 正向对照：真 DOM 形状下两处写入都要生效
    const dataset: Record<string, string> = {};
    const classes = new Set<string>();
    const inlineStyle: Record<string, string> = {};
    (globalThis as any).document = {
      documentElement: {
        dataset,
        style: inlineStyle,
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
      },
      querySelector: () => null,
    };

    themeMod.applyThemePresetToDocument('air-editorial', 'dark');
    assert.equal(dataset.themePreset, 'air-editorial', '有 DOM 时预设属性必须写进 data-theme-preset');
    assert.equal(themeMod.applyThemeToDocument('dark'), true);
    assert.ok(classes.has('dark'), '有 DOM 时深色模式必须落到 html.dark');
    assert.equal(dataset.theme, 'dark');
    assert.equal(inlineStyle.colorScheme, 'dark');
  } finally {
    (globalThis as any).window = prevWindow;
    (globalThis as any).document = prevDocument;
  }
});
