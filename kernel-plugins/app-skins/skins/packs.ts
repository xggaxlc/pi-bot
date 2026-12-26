import { IMESSAGE_TOKENS, IMESSAGE_ACCENTS, type ImAccentId } from './imessage';
import { LINEAR_TOKENS } from './linear';
import { MACOS_TOKENS } from './macos';
import { CLASSIC_TOKENS, type ClassicId } from './classic5';
import { buildAvatarIconCss, buildBootCriticalCss, buildStructureCss, type SkinStructureParams } from './structureCss';

export interface ThemeIconPackConfig {
  surface: 'solid' | 'tinted-duotone' | 'mono-hairline' | 'soft-card' | 'circle';
  shape?: 'squircle' | 'rounded' | 'circle';
  solidFg?: string;
  strokeScale?: number;
  duotoneFillOpacity?: number;
}

/** Matches platform ThemePack (feat/ui-core web/src/lib/theme/types.ts) */
export interface ThemePack {
  id: string;
  label: string;
  description: string;
  swatch?: { light: string; dark: string; accent: string };
  light: Record<string, string>;
  dark: Record<string, string>;
  radii?: { xs?: string; sm?: string; md?: string; lg?: string; xl?: string; '2xl'?: string };
  iconPack?: ThemeIconPackConfig;
  chrome?: { cardTopAccent?: boolean };
  css?: string;
  bootCss?: string;
}

export type SkinPresetId =
  | 'imessage'
  | 'linear'
  | 'macos'
  | 'warm-neutral'
  | 'cool-slate'
  | 'ocean-indigo'
  | 'plum-violet'
  | 'air-editorial';

export type PresetSelection = 'base' | SkinPresetId;

export const THEME_IDS: readonly SkinPresetId[] = [
  'imessage',
  'linear',
  'macos',
  'warm-neutral',
  'cool-slate',
  'ocean-indigo',
  'plum-violet',
  'air-editorial',
];

export function isThemePackId(value: unknown): value is SkinPresetId {
  return typeof value === 'string' && (THEME_IDS as readonly string[]).includes(value);
}

export function isPresetSelection(value: unknown): value is PresetSelection {
  return value === 'base' || isThemePackId(value);
}

interface PackDef {
  id: SkinPresetId;
  label: string;
  shortLabel: string;
  tag: string;
  description: string;
  shortDesc: string;
  defaultBubble: boolean;
  iconPack?: ThemePack['iconPack'];
  iconShape?: 'squircle' | 'rounded' | 'circle';
  params: Partial<SkinStructureParams>;
  tokens: { light: Record<string, string>; dark: Record<string, string> };
}

const PACK_DEFS: readonly PackDef[] = [
  {
    id: 'imessage',
    label: '气泡对话',
    shortLabel: '气泡',
    tag: 'iMessage',
    description: 'iMessage 式双向气泡、磨砂侧栏与悬浮圆角输入胶囊',
    shortDesc: '双向圆泡 · 磨砂侧栏',
    defaultBubble: true,
    iconPack: { surface: 'tinted-duotone', strokeScale: 0.95, duotoneFillOpacity: 0.14, shape: 'rounded' },
    iconShape: 'rounded',
    tokens: IMESSAGE_TOKENS,
    params: {
      glassSidebar: true,
      sideActiveBg: 'var(--bg-elevated)',
      sideActiveShadow: '0 1px 4px rgba(0, 0, 0, 0.06)',
      searchBg: 'rgba(118, 118, 128, 0.12)',
      composerRadius: '24px',
      composerToolbarBorder: 'transparent',
      userBubbleRadius: '20px',
      userBubbleTail: '6px',
      assistantBubbleRadius: '19px',
      assistantBubbleTail: '7px',
      dialogRadius: '22px',
      l3Bg: 'var(--bg-elevated)',
      kvBg: 'var(--bg-surface-2)',
      l3Radius: '14px',
    },
  },
  {
    id: 'linear',
    label: '极速工作台',
    shortLabel: '极速',
    tag: 'Linear',
    description: 'Linear 式紧凑字距、明度分层、左侧品牌竖条与文档流',
    shortDesc: '明度分层 · 紧凑高效',
    defaultBubble: false,
    iconPack: { surface: 'solid', shape: 'squircle' },
    iconShape: 'squircle',
    tokens: LINEAR_TOKENS,
    params: {
      glassSidebar: false,
      activeRail: true,
      sideActiveBg: 'var(--accent-brand-soft)',
      sideActiveShadow: 'none',
      searchBg: 'var(--bg-surface-2)',
      composerRadius: '14px',
      userBubbleRadius: '14px',
      userBubbleTail: '5px',
      assistantBubbleRadius: '12px',
      assistantBubbleTail: '5px',
      dialogRadius: '14px',
      l1Bg: 'var(--bg-surface-2)',
      l3Bg: 'var(--bg-surface)',
      kvBg: 'var(--bg-canvas)',
      kvRadius: '7px',
      l3Radius: '10px',
      compactDensity: true,
    },
  },
  {
    id: 'macos',
    label: '原生桌面',
    shortLabel: '桌面',
    tag: 'macOS',
    description: 'macOS 三层材质：磨砂侧栏、暖灰画布与纯白浮起卡片',
    shortDesc: '三层材质 · 系统蓝',
    defaultBubble: false,
    iconPack: { surface: 'soft-card', strokeScale: 1, duotoneFillOpacity: 0.12, shape: 'squircle' },
    iconShape: 'squircle',
    tokens: MACOS_TOKENS,
    params: {
      glassSidebar: true,
      sideActiveBg: 'var(--accent-brand-soft)',
      sideActiveShadow: 'none',
      searchBg: 'rgba(120, 120, 128, 0.1)',
      composerRadius: '14px',
      userBubbleRadius: '16px',
      userBubbleTail: '6px',
      assistantBubbleRadius: '14px',
      assistantBubbleTail: '6px',
      dialogRadius: '16px',
      l3Bg: 'var(--bg-elevated)',
      kvBg: 'var(--bg-surface-2)',
      l3Radius: '10px',
    },
  },
  {
    id: 'warm-neutral',
    label: '暖调纸墨',
    shortLabel: '纸墨',
    tag: 'Paper',
    description: '改良暖米灰纸感画布与翡翠绿强调，柔和浅绿气泡更温润',
    shortDesc: '暖米纸感 · 翡翠绿',
    defaultBubble: false,
    iconPack: { surface: 'solid', shape: 'rounded' },
    iconShape: 'rounded',
    tokens: CLASSIC_TOKENS['warm-neutral'],
    params: {
      glassSidebar: false,
      sideActiveBg: 'var(--bg-elevated)',
      sideActiveShadow: '0 1px 3px rgba(40, 38, 30, 0.06)',
      composerRadius: '14px',
      userBubbleRadius: '16px',
      userBubbleTail: '6px',
      assistantBubbleRadius: '14px',
      assistantBubbleTail: '6px',
      l3Bg: 'var(--bg-elevated)',
      kvBg: 'var(--bg-surface-2)',
    },
  },
  {
    id: 'cool-slate',
    label: '极简纯白',
    shortLabel: '纯白',
    tag: 'Mono',
    description: '通透纯白工作区、近黑单色主按钮与直角收敛的发丝分割',
    shortDesc: '通透留白 · 近黑单色',
    defaultBubble: false,
    iconPack: { surface: 'mono-hairline', shape: 'rounded' },
    iconShape: 'rounded',
    tokens: CLASSIC_TOKENS['cool-slate'],
    params: {
      glassSidebar: false,
      sideActiveBg: 'var(--bg-surface-2)',
      sideActiveShadow: 'none',
      composerRadius: '10px',
      userBubbleRadius: '12px',
      userBubbleTail: '4px',
      assistantBubbleRadius: '10px',
      assistantBubbleTail: '4px',
      dialogRadius: '12px',
      kvRadius: '6px',
    },
  },
  {
    id: 'ocean-indigo',
    label: '深海蔚蓝',
    shortLabel: '深海',
    tag: 'Ocean',
    description: '清透雾蓝画布配白卡片与深海蓝强调，告别过饱和蓝底',
    shortDesc: '清透雾蓝 · 深海强调',
    defaultBubble: false,
    iconPack: { surface: 'soft-card', shape: 'rounded' },
    iconShape: 'rounded',
    tokens: CLASSIC_TOKENS['ocean-indigo'],
    params: {
      glassSidebar: true,
      sideActiveBg: 'var(--bg-elevated)',
      sideActiveShadow: '0 1px 4px rgba(15, 45, 95, 0.08)',
      composerRadius: '15px',
      userBubbleRadius: '17px',
      userBubbleTail: '6px',
      assistantBubbleRadius: '15px',
      assistantBubbleTail: '6px',
      l3Bg: 'var(--bg-elevated)',
      kvBg: 'var(--bg-surface-2)',
    },
  },
  {
    id: 'plum-violet',
    label: '暮光紫韵',
    shortLabel: '暮紫',
    tag: 'Plum',
    description: '轻盈薰衣草灰紫浅底，紫色只落在品牌动作与双向气泡',
    shortDesc: '薰衣草灰 · 克制紫韵',
    defaultBubble: false,
    iconPack: { surface: 'tinted-duotone', strokeScale: 1, duotoneFillOpacity: 0.12, shape: 'rounded' },
    iconShape: 'rounded',
    tokens: CLASSIC_TOKENS['plum-violet'],
    params: {
      glassSidebar: false,
      sideActiveBg: 'var(--bg-elevated)',
      sideActiveShadow: '0 1px 4px rgba(76, 29, 149, 0.08)',
      composerRadius: '15px',
      userBubbleRadius: '17px',
      userBubbleTail: '6px',
      assistantBubbleRadius: '15px',
      assistantBubbleTail: '6px',
      l3Bg: 'var(--bg-elevated)',
      kvBg: 'var(--bg-surface-2)',
    },
  },
  {
    id: 'air-editorial',
    label: '轻盈叙事',
    shortLabel: '轻盈',
    tag: 'Editorial',
    description: '空气感冷白与靛蓝微强调，双色调图标包与决策卡细顶条',
    shortDesc: '空气冷白 · 双色调图标',
    defaultBubble: false,
    iconPack: { surface: 'tinted-duotone', strokeScale: 0.95, duotoneFillOpacity: 0.14, shape: 'squircle' },
    iconShape: 'squircle',
    tokens: CLASSIC_TOKENS['air-editorial'],
    params: {
      glassSidebar: true,
      sideActiveBg: 'var(--accent-brand-soft)',
      sideActiveShadow: 'none',
      composerRadius: '14px',
      userBubbleRadius: '15px',
      userBubbleTail: '5px',
      assistantBubbleRadius: '14px',
      assistantBubbleTail: '5px',
      cardTopAccent: true,
    },
  },
];

export const PACK_META = PACK_DEFS.map((d) => ({
  id: d.id,
  label: d.label,
  shortLabel: d.shortLabel,
  tag: d.tag,
  description: d.description,
  shortDesc: d.shortDesc,
  defaultBubble: d.defaultBubble,
  iconPack: d.iconPack,
  iconShape: d.iconShape ?? 'rounded',
  tokens: d.tokens,
  params: d.params,
}));

export function getPackMeta(id: PresetSelection) {
  return PACK_META.find((m) => m.id === id);
}

export function getEffectiveTokens(
  preset: PresetSelection,
  imAccent: ImAccentId = 'blue',
): { light: Record<string, string>; dark: Record<string, string> } | null {
  if (preset === 'imessage') return IMESSAGE_TOKENSWithAccent(imAccent);
  const m = getPackMeta(preset);
  return m ? m.tokens : null;
}

function IMESSAGE_TOKENSWithAccent(accent: ImAccentId) {
  // Lazy import avoided: build accent variant from base + override table
  const base = IMESSAGE_TOKENS;
  if (!accent || accent === 'blue') return base;
  const light = { ...base.light };
  const dark = { ...base.dark };
  const overrides: Record<
    Exclude<ImAccentId, 'blue'>,
    { lBrand: string; lFill: string; lSoft: string; lActive: string; dBrand: string; dFill: string; dSoft: string; dActive: string }
  > = {
    green: {
      lBrand: '#177330', lFill: '#1e8235', lSoft: 'rgba(30, 130, 53, 0.11)', lActive: 'rgba(30, 130, 53, 0.12)',
      dBrand: '#34c759', dFill: '#1b7a30', dSoft: 'rgba(52, 199, 89, 0.18)', dActive: 'rgba(52, 199, 89, 0.2)',
    },
    purple: {
      lBrand: '#8b2fc9', lFill: '#9333ea', lSoft: 'rgba(147, 51, 234, 0.11)', lActive: 'rgba(147, 51, 234, 0.12)',
      dBrand: '#c084fc', dFill: '#9333ea', dSoft: 'rgba(192, 132, 252, 0.18)', dActive: 'rgba(192, 132, 252, 0.2)',
    },
    orange: {
      lBrand: '#a64d08', lFill: '#b45309', lSoft: 'rgba(180, 83, 9, 0.11)', lActive: 'rgba(180, 83, 9, 0.12)',
      dBrand: '#fb923c', dFill: '#b45309', dSoft: 'rgba(251, 146, 60, 0.18)', dActive: 'rgba(251, 146, 60, 0.2)',
    },
  };
  void IMESSAGE_ACCENTS;
  const o = overrides[accent as Exclude<ImAccentId, 'blue'>] || overrides.green;
  light['--accent-brand'] = o.lBrand;
  light['--accent-brand-fill'] = o.lFill;
  light['--accent-brand-fg'] = '#ffffff';
  light['--accent-brand-soft'] = o.lSoft;
  light['--bg-user-bubble'] = o.lFill;
  light['--text-user-bubble'] = '#ffffff';
  light['--bg-active'] = o.lActive;
  dark['--accent-brand'] = o.dBrand;
  dark['--accent-brand-fill'] = o.dFill;
  dark['--accent-brand-fg'] = '#ffffff';
  dark['--accent-brand-soft'] = o.dSoft;
  dark['--bg-user-bubble'] = o.dFill;
  dark['--text-user-bubble'] = '#ffffff';
  dark['--bg-active'] = o.dActive;
  // Keep HSL --primary in sync with brandFill via helper-free small hex->hsl below
  light['--primary'] = hexHsl(o.lFill);
  light['--ring'] = hexHsl(o.lBrand);
  dark['--primary'] = hexHsl(o.dFill);
  dark['--ring'] = hexHsl(o.dBrand);
  return { light, dark };
}

function hexHsl(hex: string): string {
  const n = parseInt(hex.slice(1), 16);
  const rn = ((n >> 16) & 255) / 255;
  const gn = ((n >> 8) & 255) / 255;
  const bn = (n & 255) / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  let h = 0;
  let s = 0;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === rn) h = (gn - bn) / d + (gn < bn ? 6 : 0);
    else if (max === gn) h = (bn - rn) / d + 2;
    else h = (rn - gn) / d + 4;
    h /= 6;
  }
  return `${Math.round(h * 360)} ${Math.round(s * 100)}% ${Math.round(l * 100)}%`;
}

export interface BuildPackOptions {
  /** imessage accent id */
  accent?: ImAccentId;
  /** iconPack overrides */
  iconSurface?: 'solid' | 'tinted-duotone' | 'mono-hairline' | 'soft-card' | 'circle' | null;
  iconShape?: 'squircle' | 'rounded' | 'circle' | null;
  fontScale?: 90 | 100 | 110;
  /** Include legacy CSS avatar fallback (only used when NO platform hostTheme bridge exists) */
  legacyAvatarCss?: boolean;
}

export function mergeIconPack(d: PackDef, opts: BuildPackOptions): ThemeIconPackConfig {
  const base: ThemeIconPackConfig = { ...(d.iconPack ?? { surface: 'solid', shape: 'squircle' }) };
  if (opts.iconSurface) {
    base.surface = opts.iconSurface;
    // When user overrides surface explicitly, platform resets strokeScale to 1 via surfaceOverride semantics;
    // keep duotoneFillOpacity reasonable.
    if (opts.iconSurface === 'solid') base.solidFg = '#ffffff';
    else if (base.solidFg && opts.iconSurface !== 'solid') delete base.solidFg;
  }
  if (opts.iconShape) {
    base.shape = opts.iconShape;
  }
  if (base.surface === 'circle') base.shape = 'circle';
  return base;
}

export function buildOneThemePack(id: SkinPresetId, opts: BuildPackOptions = {}): ThemePack {
  const d = PACK_DEFS.find((item) => item.id === id)!;
  const tokens = getEffectiveTokens(id, opts.accent ?? 'blue') ?? d.tokens;
  const scope = `html[data-theme-preset="${id}"]`;
  const params: Partial<SkinStructureParams> = { ...d.params };
  let css = buildStructureCss(scope, params);
  if (opts.legacyAvatarCss) css += buildAvatarIconCss('html');
  // bootCss: compact first-paint critical CSS (well under platform 24KB limit; <=40KB snapshot with light/dark).
  const bootCss = buildBootCriticalCss(id, params);
  const iconPack = mergeIconPack(d, opts);
  const pack: ThemePack = {
    id: d.id,
    label: d.label,
    description: d.description,
    swatch: { light: tokens.light['--bg-canvas'], dark: tokens.dark['--bg-canvas'], accent: tokens.light['--accent-brand'] },
    light: tokens.light,
    dark: tokens.dark,
    iconPack,
    css,
    bootCss,
  };
  if (d.params.cardTopAccent) pack.chrome = { cardTopAccent: true };
  return pack;
}

/** Build all 8 ThemePack objects with scoped structural CSS. */
export function createThemePacks(opts: BuildPackOptions = {}): ThemePack[] {
  return PACK_DEFS.map((d) => buildOneThemePack(d.id, opts));
}

export function buildPackCss(id: SkinPresetId, opts: BuildPackOptions = {}): string {
  return buildOneThemePack(id, opts).css ?? '';
}

export { buildBootCriticalCss };

export function isClassicId(id: string): id is ClassicId {
  return (['warm-neutral', 'cool-slate', 'ocean-indigo', 'plum-violet', 'air-editorial'] as const).includes(id as ClassicId);
}
