import { buildTokens, hexToHslChannels, rgba } from './colorUtils';

export type ImAccentId = 'blue' | 'green' | 'purple' | 'orange';

export const IMESSAGE_ACCENTS: Record<
  ImAccentId,
  {
    label: string;
    swatch: string;
    light: { brand: string; fill: string; bubble: string; soft: string; active: string; borderBubble: string };
    dark: { brand: string; fill: string; bubble: string; soft: string; active: string; borderBubble: string };
  }
> = {
  blue: {
    label: '经典蓝',
    swatch: '#0071e3',
    light: {
      brand: '#0066d6',
      fill: '#0071e3',
      bubble: '#0071e3',
      soft: 'rgba(0, 113, 227, 0.11)',
      active: 'rgba(0, 113, 227, 0.12)',
      borderBubble: 'rgba(0, 113, 227, 0.2)',
    },
    dark: {
      brand: '#4da3ff',
      fill: '#0071e3',
      bubble: '#0071e3',
      soft: 'rgba(77, 163, 255, 0.18)',
      active: 'rgba(77, 163, 255, 0.2)',
      borderBubble: 'rgba(77, 163, 255, 0.3)',
    },
  },
  green: {
    label: '生机绿',
    swatch: '#1e8235',
    light: {
      brand: '#1b7f35',
      fill: '#1e8235',
      bubble: '#1e8235',
      soft: 'rgba(30, 130, 53, 0.11)',
      active: 'rgba(30, 130, 53, 0.12)',
      borderBubble: 'rgba(30, 130, 53, 0.2)',
    },
    dark: {
      brand: '#34c759',
      fill: '#1b7a30',
      bubble: '#1b7a30',
      soft: 'rgba(52, 199, 89, 0.18)',
      active: 'rgba(52, 199, 89, 0.2)',
      borderBubble: 'rgba(52, 199, 89, 0.3)',
    },
  },
  purple: {
    label: '梦幻紫',
    swatch: '#9333ea',
    light: {
      brand: '#8b2fc9',
      fill: '#9333ea',
      bubble: '#9333ea',
      soft: 'rgba(147, 51, 234, 0.11)',
      active: 'rgba(147, 51, 234, 0.12)',
      borderBubble: 'rgba(147, 51, 234, 0.2)',
    },
    dark: {
      brand: '#c084fc',
      fill: '#9333ea',
      bubble: '#9333ea',
      soft: 'rgba(192, 132, 252, 0.18)',
      active: 'rgba(192, 132, 252, 0.2)',
      borderBubble: 'rgba(192, 132, 252, 0.3)',
    },
  },
  orange: {
    label: '活力橙',
    swatch: '#b45309',
    light: {
      brand: '#a64d08',
      fill: '#b45309',
      bubble: '#b45309',
      soft: 'rgba(180, 83, 9, 0.11)',
      active: 'rgba(180, 83, 9, 0.12)',
      borderBubble: 'rgba(180, 83, 9, 0.2)',
    },
    dark: {
      brand: '#fb923c',
      fill: '#b45309',
      bubble: '#b45309',
      soft: 'rgba(251, 146, 60, 0.18)',
      active: 'rgba(251, 146, 60, 0.2)',
      borderBubble: 'rgba(251, 146, 60, 0.3)',
    },
  },
};

const radii = { base: '12px', xs: '6px', sm: '9px', md: '12px', lg: '16px', xl: '20px', '2xl': '24px' };

const lightBase = buildTokens(
  {
    canvas: '#f2f2f7',
    sidebar: '#ebebf0',
    surface: '#f2f2f7',
    surface2: '#e9e9ef',
    elevated: '#ffffff',
    subtle: 'rgba(60, 60, 67, 0.05)',
    userBubble: '#0071e3',
    borderUserBubble: 'rgba(0, 113, 227, 0.2)',
    textUserBubble: '#ffffff',
    hover: 'rgba(60, 60, 67, 0.06)',
    active: 'rgba(0, 113, 227, 0.12)',
    code: '#15171c',
    codeHeader: '#1f232b',
    textCode: '#e8eaf0',
    textCodeMuted: '#a5adbd',
    borderCode: 'rgba(0, 0, 0, 0.08)',
    borderSubtle: 'rgba(60, 60, 67, 0.09)',
    borderStrong: 'rgba(60, 60, 67, 0.18)',
    textPrimary: '#1c1c1e',
    textSecondary: '#4a4a52',
    textMuted: '#767680',
    brand: '#0066d6',
    brandFill: '#0071e3',
    brandFg: '#ffffff',
    brandSoft: 'rgba(0, 113, 227, 0.11)',
    dangerFill: '#e0342b',
    dangerFillHover: '#c92a22',
    tooltipBg: 'rgba(38, 38, 42, 0.95)',
    tooltipFg: '#ffffff',
    scrollbarThumb: 'rgba(60, 60, 67, 0.2)',
    scrollbarThumbHover: 'rgba(60, 60, 67, 0.34)',
    shadowXs: '0 1px 2px rgba(0, 0, 0, 0.04)',
    shadowSm: '0 2px 8px rgba(0, 0, 0, 0.05), 0 0.5px 1.5px rgba(0, 0, 0, 0.04)',
    shadowMd: '0 8px 28px rgba(0, 0, 0, 0.08), 0 1px 4px rgba(0, 0, 0, 0.04)',
    shadowLg: '0 22px 56px rgba(0, 0, 0, 0.15), 0 4px 14px rgba(0, 0, 0, 0.06)',
    radii,
  },
  false,
);

const darkBase = buildTokens(
  {
    canvas: '#000000',
    sidebar: '#17171b',
    surface: '#000000',
    surface2: '#1c1c1e',
    elevated: '#1c1c1e',
    subtle: 'rgba(118, 118, 128, 0.16)',
    userBubble: '#0071e3',
    borderUserBubble: 'rgba(77, 163, 255, 0.3)',
    textUserBubble: '#ffffff',
    hover: 'rgba(118, 118, 128, 0.14)',
    active: 'rgba(77, 163, 255, 0.2)',
    code: '#26262b',
    codeHeader: '#2e2e35',
    textCode: '#ececf1',
    textCodeMuted: '#a1a1aa',
    borderCode: 'rgba(255, 255, 255, 0.08)',
    borderSubtle: 'rgba(84, 84, 88, 0.36)',
    borderStrong: 'rgba(84, 84, 88, 0.62)',
    textPrimary: '#f2f2f7',
    textSecondary: '#d1d1d6',
    textMuted: '#98989f',
    brand: '#4da3ff',
    brandFill: '#0071e3',
    brandFg: '#ffffff',
    brandSoft: 'rgba(77, 163, 255, 0.18)',
    dangerFill: '#d70015',
    dangerFillHover: '#b50012',
    tooltipBg: 'rgba(48, 48, 52, 0.96)',
    tooltipFg: '#f2f2f7',
    scrollbarThumb: 'rgba(118, 118, 128, 0.36)',
    scrollbarThumbHover: 'rgba(118, 118, 128, 0.55)',
    shadowXs: '0 1px 2px rgba(0, 0, 0, 0.35)',
    shadowSm: '0 3px 10px rgba(0, 0, 0, 0.42)',
    shadowMd: '0 10px 30px rgba(0, 0, 0, 0.55), 0 0 0 0.5px rgba(255, 255, 255, 0.06)',
    shadowLg: '0 26px 64px rgba(0, 0, 0, 0.7), 0 0 0 0.5px rgba(255, 255, 255, 0.08)',
    radii,
  },
  true,
);

export function getImessageTokens(accent: ImAccentId = 'blue'): {
  light: Record<string, string>;
  dark: Record<string, string>;
} {
  const a = IMESSAGE_ACCENTS[accent] || IMESSAGE_ACCENTS.blue;
  const light = { ...lightBase };
  const dark = { ...darkBase };
  for (const [map, o] of [
    [light, a.light],
    [dark, a.dark],
  ] as const) {
    map['--accent-brand'] = map === light ? a.light.brand : a.dark.brand;
    map['--accent-brand-fill'] = o.fill;
    map['--accent-brand-fg'] = '#ffffff';
    map['--accent-brand-soft'] = o.soft;
    map['--bg-user-bubble'] = o.bubble;
    map['--text-user-bubble'] = '#ffffff';
    map['--border-user-bubble'] = o.borderBubble;
    map['--bg-active'] = o.active;
    map['--primary'] = hexToHslChannels(o.fill);
    map['--ring'] = hexToHslChannels(map['--accent-brand']);
    void rgba;
  }
  return { light, dark };
}

export const IMESSAGE_TOKENS = getImessageTokens('blue');
