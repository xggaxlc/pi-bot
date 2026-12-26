import { buildTokens } from './colorUtils';

const radii = { base: '8px', xs: '4px', sm: '6px', md: '8px', lg: '11px', xl: '14px', '2xl': '16px' };

const light = buildTokens(
  {
    canvas: '#fbfbfc',
    sidebar: '#f4f5f8',
    surface: '#fbfbfc',
    surface2: '#eff0f4',
    elevated: '#ffffff',
    subtle: 'rgba(15, 17, 26, 0.035)',
    userBubble: '#eef0ff',
    borderUserBubble: 'rgba(94, 106, 210, 0.2)',
    textUserBubble: '#23295c',
    hover: 'rgba(15, 17, 26, 0.045)',
    active: 'rgba(94, 106, 210, 0.1)',
    code: '#101218',
    codeHeader: '#191c24',
    textCode: '#e6e8ef',
    textCodeMuted: '#a0a8ba',
    borderCode: 'rgba(15, 17, 26, 0.1)',
    borderSubtle: 'rgba(15, 17, 26, 0.08)',
    borderStrong: 'rgba(15, 17, 26, 0.15)',
    textPrimary: '#161822',
    textSecondary: '#454b5e',
    textMuted: '#6d7386',
    brand: '#4f56b8',
    brandFill: '#5258c7',
    brandFg: '#ffffff',
    brandSoft: 'rgba(94, 106, 210, 0.11)',
    dangerFill: '#dc2648',
    dangerFillHover: '#be123c',
    tooltipBg: 'rgba(22, 24, 34, 0.96)',
    tooltipFg: '#f8f9fc',
    scrollbarThumb: 'rgba(15, 17, 26, 0.14)',
    scrollbarThumbHover: 'rgba(15, 17, 26, 0.26)',
    shadowXs: '0 1px 2px rgba(15, 17, 26, 0.04)',
    shadowSm: '0 2px 6px -1px rgba(15, 17, 26, 0.06), 0 1px 2px rgba(15, 17, 26, 0.03)',
    shadowMd: '0 8px 24px -6px rgba(15, 17, 26, 0.1), 0 2px 6px rgba(15, 17, 26, 0.04)',
    shadowLg: '0 24px 56px -12px rgba(15, 17, 26, 0.2), 0 4px 12px rgba(15, 17, 26, 0.06)',
    radii,
  },
  false,
);

const dark = buildTokens(
  {
    canvas: '#0e0f14',
    sidebar: '#121319',
    surface: '#0e0f14',
    surface2: '#171921',
    elevated: '#191b23',
    subtle: 'rgba(255, 255, 255, 0.04)',
    userBubble: '#252a4d',
    borderUserBubble: 'rgba(129, 140, 248, 0.28)',
    textUserBubble: '#eef0ff',
    hover: 'rgba(255, 255, 255, 0.05)',
    active: 'rgba(129, 140, 248, 0.16)',
    code: '#090a0e',
    codeHeader: '#12141b',
    textCode: '#e6e8ef',
    textCodeMuted: '#9ca4b8',
    borderCode: 'rgba(255, 255, 255, 0.08)',
    borderSubtle: 'rgba(255, 255, 255, 0.07)',
    borderStrong: 'rgba(255, 255, 255, 0.13)',
    textPrimary: '#eef0f6',
    textSecondary: '#bcc2d4',
    textMuted: '#979eb2',
    brand: '#8b93ff',
    brandFill: '#5e6ad2',
    brandFg: '#ffffff',
    brandSoft: 'rgba(139, 147, 255, 0.15)',
    dangerFill: '#e11d48',
    dangerFillHover: '#f43f5e',
    tooltipBg: 'rgba(32, 35, 46, 0.97)',
    tooltipFg: '#f2f4fa',
    scrollbarThumb: 'rgba(255, 255, 255, 0.12)',
    scrollbarThumbHover: 'rgba(255, 255, 255, 0.24)',
    shadowXs: '0 1px 2px rgba(0, 0, 0, 0.35)',
    shadowSm: '0 2px 8px rgba(0, 0, 0, 0.4)',
    shadowMd: '0 12px 32px -4px rgba(0, 0, 0, 0.6), 0 0 0 0.5px rgba(255, 255, 255, 0.05)',
    shadowLg: '0 24px 56px -8px rgba(0, 0, 0, 0.72), 0 0 0 0.5px rgba(255, 255, 255, 0.07)',
    radii,
  },
  true,
);

// Verify light brandFill vs white contrast >= 4.5
import { contrastRatio } from './colorUtils';
if (contrastRatio('#ffffff', '#5258c7') < 4.5) {
  throw new Error('linear light brandFill contrast too low');
}

export const LINEAR_TOKENS = { light, dark };
