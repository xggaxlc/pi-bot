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

import { h, importWeb, installSsrDialogPortal, readWebSource, renderUi, webRoot, webSrcRoot } from './helpers/web.js';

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

test('web/src/index.css 全预设浅/深主题变量完整，且正文/次级文字与实心按钮组合满足 WCAG AA (>= 4.5:1)', () => {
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
  { label: 'botanical-sage light', selector: ':root[data-theme-preset="botanical-sage"]', preset: 'botanical-sage', mode: 'light' },
  { label: 'botanical-sage dark', selector: ':root.dark[data-theme-preset="botanical-sage"]', preset: 'botanical-sage', mode: 'dark' },
];

/**
 * `:root` 基础块（同时也是 warm-neutral 浅色）额外提供的几何 token。
 *
 * 圆角只有一份、不随预设与明暗变化，写在基础块里是设计意图，所以键集合比较时先把它摘掉，
 * 再单独断言基础块多出来的正好是这 7 个。
 */
const GEOMETRY_ONLY_TOKENS = [
  '--radius',
  '--radius-xs',
  '--radius-sm',
  '--radius-md',
  '--radius-lg',
  '--radius-xl',
  '--radius-pill',
];

/** 不是主题 token、但会以 `var()` 形式出现的变量：逐个写明为什么允许它不在 8 个主题块里。 */
const NON_THEME_VARS: Record<string, string> = {
  '--inspector-w': '右侧任务面板宽度，由 RightTaskPanel 用内联 style 注入（拖拽改宽），使用处带 var(--inspector-w,360px)',
  '--desktop-panel-w': '桌面面板宽度，由 DesktopPanel 用内联 style 注入，使用处带 var(--desktop-panel-w,640px)',
  '--safe-pt-base': 'pt-safe 留的覆盖旋钮，index.css 里以 var(--safe-pt-base, 0px) 使用',
  '--safe-pb-base': 'pb-safe 留的覆盖旋钮，index.css 里以 var(--safe-pb-base, 0px) 使用',
  '--font-sans': '只出现在沙盒 iframe 的 srcdoc 里（iframe 读不到宿主变量），使用处带 system-ui 等 fallback',
};

function readThemeBlocks(): Array<ThemeBlock & { vars: Record<string, string> }> {
  const css = readWebSource('index.css');
  return THEME_BLOCK_LIST.map((block) => ({ ...block, vars: extractCssVarBlock(css, block.selector) }));
}

function blockOf(blocks: Array<ThemeBlock & { vars: Record<string, string> }>, preset: string, mode: 'light' | 'dark') {
  const found = blocks.find((block) => block.preset === preset && block.mode === mode);
  assert.ok(found, `index.css 缺少 ${preset}/${mode} 变量块`);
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

test('4 套预设的浅色块、深色块之间以及浅/深之间的变量键集合完全一致（半径几何 token 单独放行）', () => {
  const blocks = readThemeBlocks();
  const keySet = (vars: Record<string, string>) => Object.keys(vars).sort();
  const core = keySet(blockOf(blocks, 'cool-slate', 'light').vars).filter((key) => !GEOMETRY_ONLY_TOKENS.includes(key));

  for (const block of blocks) {
    const keys = keySet(block.vars).filter((key) => !GEOMETRY_ONLY_TOKENS.includes(key));
    assert.deepEqual(keys, core, `${block.label} 的变量键集合与其他组合不一致：多 ${keys.filter((k) => !core.includes(k))} / 少 ${core.filter((k) => !keys.includes(k))}`);
  }

  const baseExtras = keySet(blockOf(blocks, 'warm-neutral', 'light').vars).filter((key) => !core.includes(key));
  assert.deepEqual(
    baseExtras,
    [...GEOMETRY_ONLY_TOKENS].sort(),
    '基础块额外提供的应只有半径几何 token（新增几何 token 请同时加进 GEOMETRY_ONLY_TOKENS）',
  );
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
  assert.deepEqual(offenders, [], '这些 var() 在 index.css 的 8 个主题块里都没有定义；若确属 JS 内联注入/带 fallback 的私有变量，请加进 NON_THEME_VARS 并写明理由');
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
  assert.deepEqual([...map.keys()].sort(), [...expected.keys()].sort(), '第 5 套预设忘了同步 index.html 首屏 themeColors');
  for (const [id, colors] of expected) {
    assert.deepEqual(map.get(id), colors, `${id} 的首屏 theme-color 与 THEME_PRESETS 不一致`);
  }
});

test('SYNCED_THEME_CSS_VARS 含 --accent-brand-fill，且每个变量在 8 种组合下都有定义', async () => {
  const { SYNCED_THEME_CSS_VARS } = await importWeb<{ SYNCED_THEME_CSS_VARS: readonly string[] }>('lib/sandboxedIframe');
  assert.ok(SYNCED_THEME_CSS_VARS.includes('--accent-brand-fill'), '沙盒 iframe 要拿到实心按钮底色');

  const blocks = readThemeBlocks();
  const defined = new Set<string>();
  for (const block of blocks) for (const key of Object.keys(block.vars)) defined.add(key);
  for (const name of SYNCED_THEME_CSS_VARS) {
    assert.ok(defined.has(name), `index.css 里没有任何一个主题块定义 ${name}，沙盒 iframe 会拿到空值`);
    // 半径几何 token 只在基础块声明一次（`:root` 对每个组合都生效），其余必须 8 个组合各自定义
    if (GEOMETRY_ONLY_TOKENS.includes(name)) continue;
    for (const block of blocks) {
      assert.ok(block.vars[name], `${block.label} 缺少要同步给沙盒 iframe 的 ${name}`);
    }
  }
});

test('DESIGN.md 写死的对比度数字与 index.css 实际值一致（两处已知短板也钉住）', () => {
  const blocks = readThemeBlocks();
  const warmLight = blockOf(blocks, 'warm-neutral', 'light');
  const warmDark = blockOf(blocks, 'warm-neutral', 'dark');
  const botanicalLight = blockOf(blocks, 'botanical-sage', 'light');
  const markdown = fs.readFileSync(path.join(webRoot, '..', 'DESIGN.md'), 'utf8');

  // 文档里点名的每个数字都必须等于用同一套 WCAG 公式算出来的值：token 一动、文档不改就红。
  const pinned: Array<[string, number]> = [
    ['--text-muted on --bg-surface（warm 浅色）', ratioIn(warmLight, '--text-muted', '--bg-surface')],
    ['--text-muted on --bg-canvas（warm 浅色）', ratioIn(warmLight, '--text-muted', '--bg-canvas')],
    ['--text-muted on --bg-surface-2（warm 浅色，已知低于 4.5）', ratioIn(warmLight, '--text-muted', '--bg-surface-2')],
    ['--text-muted on --bg-surface（warm 深色）', ratioIn(warmDark, '--text-muted', '--bg-surface')],
    ['--text-muted on --bg-canvas（warm 深色）', ratioIn(warmDark, '--text-muted', '--bg-canvas')],
    ['#ffffff on --danger-fill-hover', Number(contrastRatio([255, 255, 255], parseHexRgb(warmLight.vars['--danger-fill-hover']!)).toFixed(2))],
    ['--accent-brand on --bg-canvas（warm 浅色，已知低于 4.5）', ratioIn(warmLight, '--accent-brand', '--bg-canvas')],
    ['--accent-brand on --bg-canvas（botanical 浅色，已知低于 4.5）', ratioIn(botanicalLight, '--accent-brand', '--bg-canvas')],
  ];
  for (const [what, value] of pinned) {
    assert.ok(
      markdown.includes(`${value.toFixed(2)}:1`),
      `DESIGN.md 里没有写 ${what} 的实际值 ${value.toFixed(2)}:1（文档与 token 已脱节）`,
    );
  }

  // 已知短板必须真的低于 4.5，否则文档里那段「准确范围」的措辞就该删掉。
  assert.ok(ratioIn(warmLight, '--text-muted', '--bg-surface-2') < 4.5, 'warm 浅色 muted on surface-2 已不再低于 4.5，删掉 DESIGN.md 的说明');
  assert.ok(ratioIn(botanicalLight, '--accent-brand', '--bg-canvas') < 4.5, 'botanical 浅色 accent-brand 当文字已达标，删掉 DESIGN.md 的说明');
  assert.ok(markdown.includes('--accent-brand` 只作图标'), 'DESIGN.md 应说明 --accent-brand 只用于图标/边框');
  assert.equal(markdown.includes('6.14:1'), false, 'DESIGN.md 里残留错误的 --danger-fill-hover 对比度 6.14');
  assert.equal(markdown.includes('5.43:1'), false, 'DESIGN.md 里残留错误的 --text-muted 深色对比度 5.43');
});
