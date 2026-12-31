/**
 * 极简纯色剪影 + 镂空胶囊眼 Bot 头像图标集测试：
 * - 全套 20 枚图标 ID 完整向后兼容
 * - 全部基于 currentColor 纯色块着色 + SVG <mask> 镂空眼睛，无硬编码十六进制色值
 * - 平台默认主题（base）使用 `frameless` 表面（透明底 + 放大纯色剪影 + 深色模式极深色提亮）
 * - `solid` 表面保持 Bot 颜色实底、原阴影与细环、原图标尺寸与默认白色前景（支持 `solidFg`）
 * - 在 frameless / solid / tinted-duotone / mono-hairline / soft-card / circle 六类表面下正常渲染
 * - AvatarColorPicker 选中态图标格子随所选主题色实时联动
 * - botsContentKey / botsSignature 正确序列化对象与字符串 avatar 字段
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { findChromium, launchChromium } from './helpers/cdp.js';
import { h, importWeb, readWebSource, renderUi } from './helpers/web.js';
import { renderElement } from './helpers/web-render.js';

const { BOT_COLORS, BOT_ICONS, DEFAULT_BOT_ICON, getBotIcon } = await importWeb<{
  BOT_COLORS: Array<{ id: string; value: string; label: string }>;
  BOT_ICONS: Array<{ id: string; label: string; icon: any }>;
  DEFAULT_BOT_ICON: string;
  getBotIcon: (id?: string) => any;
}>('lib/botIcons');

const { BotAvatarIcon } = await importWeb<{ BotAvatarIcon: any }>('components/BotAvatarIcon');
const { AvatarColorPicker } = await importWeb<{ AvatarColorPicker: any }>('components/AvatarColorPicker');
const { botsContentKey } = await importWeb<{ botsContentKey: (bots: any[]) => string }>('features/chat/entry/rowModel');
const { MessageRenderer, botsSignature } = await importWeb<{
  MessageRenderer: any;
  botsSignature: (bots: any[]) => string;
}>('features/chat/MessageRenderer');
const themeMod = await importWeb<{
  BASE_THEME_PACK: {
    iconPack?: { surface?: string };
    light: Record<string, string>;
  };
  THEME_PRESETS: ReadonlyArray<{ id: string; iconPack?: { surface?: string } }>;
  registerThemePack: (pack: any) => () => void;
  setStoredThemePreset: (id: string) => void;
  setStoredTheme: (mode: 'auto' | 'light' | 'dark') => boolean;
}>('lib/theme');

function parseCssColorRgb(raw: string): [number, number, number] {
  const hex = /^#([0-9a-f]{6})$/i.exec(raw.trim());
  if (hex) {
    const value = hex[1]!;
    return [
      parseInt(value.slice(0, 2), 16),
      parseInt(value.slice(2, 4), 16),
      parseInt(value.slice(4, 6), 16),
    ];
  }
  const rgb = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(raw.trim());
  if (rgb) {
    return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])];
  }
  throw new Error(`Unsupported rendered color format: ${raw}`);
}

function wcagContrastRatio(fg: string, bg: string): number {
  const lum = (color: string) => {
    const [r, g, b] = parseCssColorRgb(color).map((channel) => {
      const s = channel / 255;
      return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const l1 = lum(fg);
  const l2 = lum(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function rgbToHsl(raw: string): { h: number; s: number; l: number } {
  const [r8, g8, b8] = parseCssColorRgb(raw);
  const r = r8 / 255;
  const g = g8 / 255;
  const b = b8 / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return { h: 0, s: 0, l: l * 100 };
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  const h =
    max === r
      ? ((g - b) / d + (g < b ? 6 : 0)) * 60
      : max === g
        ? ((b - r) / d + 2) * 60
        : ((r - g) / d + 4) * 60;
  return { h, s: s * 100, l: l * 100 };
}

function hueDistanceDeg(a: number, b: number): number {
  const diff = Math.abs(a - b) % 360;
  return diff > 180 ? 360 - diff : diff;
}

const EXPECTED_ICON_IDS = [
  'bot',
  'code',
  'terminal',
  'brain',
  'chart',
  'search',
  'shield',
  'wrench',
  'sparkles',
  'message',
  'compass',
  'rocket',
  'cpu',
  'layers',
  'pen',
  'book',
  'eye',
  'briefcase',
  'zap',
  'coffee',
];

test('20 枚纯色剪影 Bot 图标保留全部既有 ID、基于 currentColor 着色、含镂空眼 mask 且无硬编码色值', async () => {
  assert.equal(DEFAULT_BOT_ICON, 'bot');
  assert.deepEqual(
    BOT_ICONS.map((item) => item.id),
    EXPECTED_ICON_IDS,
    '20 枚 Bot 图标 ID 必须保持完整向后兼容',
  );
  assert.equal(getBotIcon(undefined), getBotIcon('bot'), '缺省图标应回退默认 bot 图标');
  assert.equal(getBotIcon('non-existent'), getBotIcon('bot'), '未知图标 ID 应回退默认 bot 图标');

  for (const item of BOT_ICONS) {
    assert.equal(getBotIcon(item.id), item.icon, `getBotIcon(${item.id}) 应返回对应自定义图标`);
    const html = await renderUi(h(item.icon, { strokeWidth: 2 }));
    assert.ok(html.includes('<svg'), `${item.id} 应渲染原生 svg`);
    assert.ok(html.includes('viewBox="0 0 24 24"'), `${item.id} 应使用统一 24x24 viewBox`);
    assert.ok(html.includes('fill="currentColor"'), `${item.id} 应基于 currentColor 着色`);
    assert.ok(html.includes('<mask '), `${item.id} 应使用 SVG mask 镂空眼睛`);
    assert.ok(html.includes('pb-avatar-eyes'), `${item.id} 应包含可动画眼睛组 pb-avatar-eyes`);
    assert.equal(/#[0-9a-f]{3,6}/i.test(html), false, `${item.id} 不得写死十六进制颜色，确保随主题色实时切换`);
  }
});

test('BotAvatarIcon 区分 frameless（无框放大剪影）与 solid（彩色实底 + solidFg），并透传 status/size 与主题钩子', async () => {
  assert.equal(themeMod.BASE_THEME_PACK.iconPack?.surface, 'frameless', '平台默认主题包应使用 frameless');
  assert.equal(themeMod.THEME_PRESETS[0]?.iconPack?.surface, 'frameless', 'runtime BASE_LEGACY_COMPAT_PRESET 回退应为 frameless');

  const defaultHtml = await renderUi(
    h(BotAvatarIcon, {
      avatar: { icon: 'zap', color: '#10b981' },
      name: 'DefaultBot',
      size: 'md',
    }),
  );
  assert.ok(defaultHtml.includes('data-avatar-surface="frameless"'), '平台默认主题应渲染 frameless 表面');
  assert.ok(defaultHtml.includes('background-color:transparent'), 'frameless 应使用透明背景');
  assert.ok(defaultHtml.includes('w-[26px] h-[26px]'), 'frameless md 应使用放大剪影尺寸');
  assert.equal(defaultHtml.includes('shadow-xs'), false, 'frameless 不得带实底阴影');
  assert.equal(defaultHtml.includes('ring-1'), false, 'frameless 不得带实底细环');

  for (const surface of ['frameless', 'solid', 'tinted-duotone', 'mono-hairline', 'soft-card', 'circle'] as const) {
    const html = await renderUi(
      h(BotAvatarIcon, {
        avatar: { icon: 'zap', color: '#10b981' },
        name: 'FastBot',
        surfaceOverride: surface,
        status: 'running',
        size: 'md',
      }),
    );
    assert.ok(html.includes(`data-avatar-surface="${surface}"`), `${surface} 表面应正常输出`);
    assert.ok(html.includes('data-avatar-container=""'), `${surface} 应保留 data-avatar-container 钩子`);
    assert.ok(html.includes('data-avatar-status="running"'), `${surface} 应输出 data-avatar-status`);
    assert.ok(html.includes('data-avatar-size="md"'), `${surface} 应输出 data-avatar-size`);
    assert.ok(html.includes('pb-avatar-box'), `${surface} 应保留 pb-avatar-box 类名`);
    assert.ok(html.includes('viewBox="0 0 24 24"'), `${surface} 表面应渲染自定义 24x24 图标`);
    if (surface === 'frameless') {
      assert.ok(html.includes('background-color:transparent'), 'frameless 表面应无背景方框');
      const colorMatch = /style="[^"]*color:([^;"']+)/.exec(html);
      assert.ok(colorMatch, 'frameless 表面应直接给剪影着色');
      const renderedColor = colorMatch[1]!.trim();
      assert.ok(
        wcagContrastRatio(renderedColor, '#edeae2') >= 3 && wcagContrastRatio(renderedColor, '#fcfbf8') >= 3,
        `frameless 浅色模式渲染色 ${renderedColor} 应对默认浅色底满足 >= 3:1`,
      );
      assert.ok(html.includes('w-[26px] h-[26px]'), 'frameless md 图标应放大');
    }
    if (surface === 'solid') {
      assert.ok(html.includes('background-color:#10b981'), 'solid 表面应使用 Bot 颜色实底');
      assert.ok(html.includes('color:#ffffff'), 'solid 表面默认前景应为白色');
      assert.ok(html.includes('shadow-xs'), 'solid 表面应保留原阴影');
      assert.ok(html.includes('ring-1'), 'solid 表面应保留原细环');
      assert.ok(html.includes('w-4 h-4'), 'solid md 应保持原图标尺寸');
    }
  }

  const pickerHtml = await renderUi(
    h(AvatarColorPicker, {
      icon: 'zap',
      color: '#10b981',
      botName: 'FastBot',
      onChangeIcon: () => {},
      onChangeColor: () => {},
    }),
  );
  assert.ok(pickerHtml.includes('aria-checked="true"'), 'AvatarColorPicker 应标记选中态图标');
  assert.ok(pickerHtml.includes('#10b981'), 'AvatarColorPicker 选中态应联动所选主题色');
});

test('solid 主题包 solidFg 生效，且缺失 iconPack 的外部主题包仍回退为 solid', async () => {
  const prevWindow = (globalThis as any).window;
  const prevDocument = (globalThis as any).document;
  const store = new Map<string, string>();
  const attrs = new Map<string, string>();
  const styleMap = new Map<string, string>();
  const classes = new Set<string>();
  const win = {
    localStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, String(v)); },
      removeItem: (k: string) => { store.delete(k); },
    },
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  const doc = {
    documentElement: {
      classList: {
        toggle: (n: string, force?: boolean) => { const on = force ?? !classes.has(n); if (on) classes.add(n); else classes.delete(n); return on; },
        contains: (n: string) => classes.has(n),
      },
      dataset: new Proxy<Record<string, string>>({}, {
        get: (_t, p) => attrs.get(`data-${String(p).replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`),
        set: (_t, p, v) => { attrs.set(`data-${String(p).replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`, String(v)); return true; },
        deleteProperty: (_t, p) => attrs.delete(`data-${String(p).replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`),
      }),
      style: {
        colorScheme: 'light',
        setProperty: (k: string, v: string) => { styleMap.set(k, v); },
        removeProperty: (k: string) => { styleMap.delete(k); },
      },
      setAttribute: (k: string, v: string) => { attrs.set(k, v); },
      removeAttribute: (k: string) => { attrs.delete(k); },
    },
    head: { appendChild: () => {} },
    querySelector: () => null,
    querySelectorAll: () => [],
    getElementById: () => null,
  };
  (globalThis as any).window = win;
  (globalThis as any).document = doc;
  const disposers: Array<() => void> = [];
  try {
    const baseVars = { '--bg-canvas': '#ffffff', '--bg-surface': '#ffffff', '--text-primary': '#111111' };
    disposers.push(themeMod.registerThemePack({
      id: 'ext-solid-fg-test',
      label: 'Solid FG Test',
      description: '',
      light: baseVars,
      dark: baseVars,
      iconPack: { surface: 'solid', solidFg: '#0f172a' },
    }));
    themeMod.setStoredThemePreset('ext-solid-fg-test');
    const solidFgTree = renderElement(
      h(BotAvatarIcon, { avatar: { icon: 'bot', color: '#f59e0b' }, name: 'Amber', size: 'md' }),
    );
    try {
      const solidFgJson = solidFgTree.json();
      assert.ok(solidFgJson.includes('"data-avatar-surface":"solid"'));
      assert.ok(solidFgJson.includes('"backgroundColor":"#f59e0b"'));
      assert.ok(solidFgJson.includes('"color":"#0f172a"'), 'solid 表面应应用主题包 solidFg');
    } finally {
      solidFgTree.unmount();
    }

    disposers.push(themeMod.registerThemePack({
      id: 'ext-missing-iconpack-test',
      label: 'Missing IconPack Test',
      description: '',
      light: baseVars,
      dark: baseVars,
    }));
    themeMod.setStoredThemePreset('ext-missing-iconpack-test');
    const fallbackTree = renderElement(
      h(BotAvatarIcon, { avatar: { icon: 'bot', color: '#3b82f6' }, name: 'Blue', size: 'md' }),
    );
    try {
      const fallbackJson = fallbackTree.json();
      assert.ok(fallbackJson.includes('"data-avatar-surface":"solid"'), '外部主题包缺 iconPack 应保持回退 solid');
      assert.ok(fallbackJson.includes('"backgroundColor":"#3b82f6"'));
      assert.ok(fallbackJson.includes('"color":"#ffffff"'));
    } finally {
      fallbackTree.unmount();
    }

    themeMod.setStoredThemePreset('base');
    themeMod.setStoredTheme('dark');
    const darkZincTree = renderElement(
      h(BotAvatarIcon, { avatar: { icon: 'bot', color: '#18181b' }, name: 'Zinc', size: 'md' }),
    );
    try {
      const darkZincJson = darkZincTree.json();
      assert.ok(darkZincJson.includes('"data-avatar-surface":"frameless"'));
      assert.ok(darkZincJson.includes('color-mix(in srgb, #18181b 45%, var(--text-primary))'), 'frameless 深色模式应提亮极深色');
    } finally {
      darkZincTree.unmount();
    }
    themeMod.setStoredTheme('light');
  } finally {
    for (const d of disposers) d();
    themeMod.setStoredThemePreset('base');
    (globalThis as any).window = prevWindow;
    (globalThis as any).document = prevDocument;
  }
});

test('frameless 浅色模式对 AvatarColorPicker 全部颜色实际渲染色满足 >= 3:1 且保住色相', async () => {
  const sidebarBg = themeMod.BASE_THEME_PACK.light['--bg-sidebar'];
  const surfaceBg = themeMod.BASE_THEME_PACK.light['--bg-surface'];
  assert.equal(sidebarBg, '#edeae2');
  assert.equal(surfaceBg, '#fcfbf8');

  const pickerHtml = await renderUi(
    h(AvatarColorPicker, {
      icon: 'bot',
      color: BOT_COLORS[0]!.value,
      botName: 'Picker',
      onChangeIcon: () => {},
      onChangeColor: () => {},
    }),
  );
  for (const c of BOT_COLORS) {
    assert.ok(pickerHtml.includes(`background-color:${c.value}`), `AvatarColorPicker 应包含 ${c.id} (${c.value})`);
  }

  for (const c of BOT_COLORS) {
    const html = await renderUi(
      h(BotAvatarIcon, {
        avatar: { icon: 'bot', color: c.value },
        name: c.id,
        size: 'md',
        surfaceOverride: 'frameless',
      }),
    );
    const match = /style="background-color:transparent;color:([^;"']+)/.exec(html);
    assert.ok(match, `${c.id} frameless 渲染应包含前景 color`);
    const renderedColor = match[1]!.trim();

    const origSidebar = wcagContrastRatio(c.value, sidebarBg);
    const origSurface = wcagContrastRatio(c.value, surfaceBg);
    const renderedSidebar = wcagContrastRatio(renderedColor, sidebarBg);
    const renderedSurface = wcagContrastRatio(renderedColor, surfaceBg);

    assert.ok(
      renderedSidebar >= 3,
      `${c.id} (${c.value} -> ${renderedColor}) 在侧栏底 ${sidebarBg} 对比度 ${renderedSidebar.toFixed(2)} 应 >= 3`,
    );
    assert.ok(
      renderedSurface >= 3,
      `${c.id} (${c.value} -> ${renderedColor}) 在正文底 ${surfaceBg} 对比度 ${renderedSurface.toFixed(2)} 应 >= 3`,
    );

    if (origSidebar >= 3 && origSurface >= 3) {
      assert.equal(renderedColor.toLowerCase(), c.value.toLowerCase(), `${c.id} 原本达标颜色不得改动`);
    } else {
      assert.notEqual(renderedColor.toLowerCase(), c.value.toLowerCase(), `${c.id} 原对比度不足应适度加深`);
      const origHsl = rgbToHsl(c.value);
      const nextHsl = rgbToHsl(renderedColor);
      assert.ok(
        hueDistanceDeg(origHsl.h, nextHsl.h) <= 10,
        `${c.id} 加深后色相偏移不应超过 10° (${origHsl.h.toFixed(1)}° -> ${nextHsl.h.toFixed(1)}°)`,
      );
      assert.ok(
        nextHsl.s >= 60,
        `${c.id} 加深后不应发灰发黑 (saturation=${nextHsl.s.toFixed(1)}%)`,
      );
      assert.ok(
        renderedSidebar < 3.6,
        `${c.id} 应仅适量加深，避免过暗 (sidebarContrast=${renderedSidebar.toFixed(2)})`,
      );
    }

    // solid 表面底色保持原色不受 frameless 浅色加深影响
    const solidHtml = await renderUi(
      h(BotAvatarIcon, {
        avatar: { icon: 'bot', color: c.value },
        name: c.id,
        size: 'md',
        surfaceOverride: 'solid',
      }),
    );
    assert.ok(
      solidHtml.includes(`background-color:${c.value}`),
      `${c.id} solid 表面应保持原色 ${c.value}`,
    );
  }
});

test('MessageRenderer @提及 图标使用 xs 槽位且不强压为 w-3.5 h-3.5', async () => {
  const html = await renderUi(
    h(MessageRenderer, {
      content: '请 @Amber 看一下',
      allBots: [{ id: 'b-amber', name: 'Amber', avatar: { icon: 'zap', color: '#f59e0b' } }],
    }),
  );
  assert.ok(html.includes('data-avatar-size="xs"'), '@提及 应使用 xs 尺寸头像');
  assert.equal(html.includes('w-3.5 h-3.5'), false, '@提及 不得再将更大头像强塞进 w-3.5 h-3.5');
});

test('botsContentKey 与 botsSignature 正确序列化对象与字符串 avatar 字段', () => {
  const keyA = botsContentKey([{ id: 'b1', name: 'Bot', avatar: { icon: 'bot', color: '#10b981', shape: 'squircle' } }]);
  const keyB = botsContentKey([{ id: 'b1', name: 'Bot', avatar: { icon: 'zap', color: '#10b981', shape: 'squircle' } }]);
  const keyC = botsContentKey([{ id: 'b1', name: 'Bot', avatar: { icon: 'bot', color: '#3b82f6', shape: 'squircle' } }]);
  const keyStrA = botsContentKey([{ id: 'b1', name: 'Bot', avatar: '😀' }]);
  const keyStrB = botsContentKey([{ id: 'b1', name: 'Bot', avatar: '🤖' }]);
  assert.ok(!keyA.includes('[object Object]'), '不得出现 [object Object]');
  assert.notEqual(keyA, keyB, '修改 icon 后指纹应变化');
  assert.notEqual(keyA, keyC, '修改 color 后指纹应变化');
  assert.notEqual(keyStrA, keyStrB, '字符串 avatar 变化后指纹应变化');
  assert.equal(botsSignature([{ id: 'b1', name: 'Bot', avatar: { icon: 'bot', color: '#10b981', shape: 'squircle' } }]), keyA);
  assert.equal(botsSignature([{ id: 'b1', name: 'Bot', avatar: '😀' }]), keyStrA);
});

test('bot-avatar.css 契约与真浏览器计算样式：base 仅 running/waiting/needs-you 有动效，idle/off/reduce/xs 静止', async () => {
  const css = readWebSource('styles/bot-avatar.css');
  assert.ok(css.includes("html[data-theme-preset='base']:not([data-avatar-motion='off'])"));
  assert.ok(css.includes("html[data-avatar-motion='off']"));
  assert.ok(css.includes('prefers-reduced-motion: reduce'));
  assert.equal(
    /html\[data-theme-preset='base'\][^}]*data-avatar-status='idle'/.test(css),
    false,
    'base 主题 idle 态不得配置动画',
  );
  assert.equal(
    /html\[data-theme-preset='base'\][^}]*data-avatar-status='error'/.test(css),
    false,
    'base 主题 error 态不得配置动画',
  );

  if (!findChromium()) return;
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pibot-avatar-motion-'));
  const htmlFile = path.join(workDir, 'motion.html');
  const html = `<!doctype html><html data-theme-preset="base" data-skin-motion="off"><head><meta charset="utf-8"><style>${css}</style></head><body>
    ${(['idle', 'running', 'waiting', 'needs-you', 'error'] as const).map((st) => `
      <div class="pb-avatar-box" data-case="${st}" data-avatar-size="md" data-avatar-status="${st}">
        <svg class="pb-avatar-glyph" viewBox="0 0 24 24"><g class="pb-avatar-eyes"><rect class="pb-avatar-eye" x="8" y="10" width="2" height="4" /></g></svg>
      </div>
    `).join('')}
    <div class="pb-avatar-box" data-case="xs-running" data-avatar-size="xs" data-avatar-status="running">
      <svg class="pb-avatar-glyph" viewBox="0 0 24 24"><g class="pb-avatar-eyes"><rect class="pb-avatar-eye" x="8" y="10" width="2" height="4" /></g></svg>
    </div>
  </body></html>`;
  fs.writeFileSync(htmlFile, html, 'utf8');

  let browser;
  try {
    browser = await launchChromium({ userDataDir: path.join(workDir, 'profile') });
    const page = await browser.newPage();
    await page.navigate(pathToFileURL(htmlFile).href);
    await page.waitFor("document.querySelector('[data-case=\"running\"]')");

    const readAll = () =>
      page.evaluate<Record<string, { glyph: string; eyes: string; eye: string }>>(`(() => {
        const out = {};
        for (const el of document.querySelectorAll('[data-case]')) {
          out[el.getAttribute('data-case')] = {
            glyph: getComputedStyle(el.querySelector('.pb-avatar-glyph')).animationName,
            eyes: getComputedStyle(el.querySelector('.pb-avatar-eyes')).animationName,
            eye: getComputedStyle(el.querySelector('.pb-avatar-eye')).animationName,
          };
        }
        return out;
      })()`);

    // 1. base 默认（自带 data-skin-motion="off"，无 data-avatar-motion="off"）
    const baseDefault = await readAll();
    assert.equal(baseDefault.idle.glyph, 'none');
    assert.equal(baseDefault.idle.eye, 'none');
    assert.equal(baseDefault.running.glyph, 'pb-avatar-float');
    assert.equal(baseDefault.running.eyes, 'pb-avatar-gaze');
    assert.equal(baseDefault.waiting.glyph, 'pb-avatar-perk');
    assert.equal(baseDefault.waiting.eye, 'pb-avatar-blink');
    assert.equal(baseDefault['needs-you'].glyph, 'pb-avatar-perk');
    assert.equal(baseDefault['needs-you'].eye, 'pb-avatar-blink');
    assert.equal(baseDefault.error.glyph, 'none');
    assert.equal(baseDefault['xs-running'].glyph, 'none');
    assert.equal(baseDefault['xs-running'].eyes, 'none');

    // 1b. base 未装外观插件（无 data-skin-motion 属性）
    await page.evaluate("document.documentElement.removeAttribute('data-skin-motion')");
    const baseNoPlugin = await readAll();
    assert.equal(baseNoPlugin.idle.eye, 'none');
    assert.equal(baseNoPlugin.running.glyph, 'pb-avatar-float');
    assert.equal(baseNoPlugin.running.eyes, 'pb-avatar-gaze');
    assert.equal(baseNoPlugin.waiting.glyph, 'pb-avatar-perk');
    assert.equal(baseNoPlugin['needs-you'].glyph, 'pb-avatar-perk');
    assert.equal(baseNoPlugin.error.glyph, 'none');
    await page.evaluate("document.documentElement.setAttribute('data-skin-motion', 'off')");

    // 2. base 下用户主动关闭动画（data-avatar-motion="off"）
    await page.evaluate("document.documentElement.setAttribute('data-avatar-motion', 'off')");
    const userOff = await readAll();
    for (const [k, v] of Object.entries(userOff)) {
      assert.deepEqual(v, { glyph: 'none', eyes: 'none', eye: 'none' }, `user off ${k} must be static`);
    }

    // 3. 系统减少动态效果（即使未设 data-avatar-motion="off"）
    await page.evaluate("document.documentElement.removeAttribute('data-avatar-motion')");
    await browser.send(
      'Emulation.setEmulatedMedia',
      { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] },
      page.sessionId,
    );
    const reduced = await readAll();
    for (const [k, v] of Object.entries(reduced)) {
      assert.deepEqual(v, { glyph: 'none', eyes: 'none', eye: 'none' }, `reduced-motion ${k} must be static`);
    }
    await browser.send('Emulation.setEmulatedMedia', { features: [] }, page.sessionId);

    // 4. 非 base 主题保留原行为：ios 下 idle 眨眼 / error 轻晃，calm 下仅 running 慢呼吸，off 全静止
    await page.evaluate("document.documentElement.setAttribute('data-theme-preset', 'linear'); document.documentElement.setAttribute('data-skin-motion', 'ios');");
    const nonBaseIos = await readAll();
    assert.equal(nonBaseIos.idle.eye, 'pb-avatar-blink');
    assert.equal(nonBaseIos.error.glyph, 'pb-avatar-error-shake');
    await page.evaluate("document.documentElement.setAttribute('data-skin-motion', 'calm');");
    const nonBaseCalm = await readAll();
    assert.equal(nonBaseCalm.running.glyph, 'pb-avatar-float');
    assert.equal(nonBaseCalm.running.eyes, 'none');
    assert.equal(nonBaseCalm.idle.eye, 'none');
    await page.evaluate("document.documentElement.setAttribute('data-skin-motion', 'off');");
    const nonBaseOff = await readAll();
    assert.equal(nonBaseOff.running.glyph, 'none');
    assert.equal(nonBaseOff.idle.eye, 'none');
  } finally {
    if (browser) await browser.close().catch(() => {});
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});
