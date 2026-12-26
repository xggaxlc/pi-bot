/** Color & WCAG helpers shared by theme token builders and tests. */

export interface Rgb {
  r: number;
  g: number;
  b: number;
}

export function hexToRgb(hex: string): Rgb {
  let h = hex.trim().replace(/^#/, '');
  if (h.length === 3) {
    h = h
      .split('')
      .map((c) => c + c)
      .join('');
  }
  const n = parseInt(h.slice(0, 6), 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}

export function rgbToHex({ r, g, b }: Rgb): string {
  const to = (v: number) =>
    Math.max(0, Math.min(255, Math.round(v)))
      .toString(16)
      .padStart(2, '0');
  return `#${to(r)}${to(g)}${to(b)}`;
}

/** Convert #rrggbb to Tailwind HSL channels `"H S% L%"` (no hsl() wrapper). */
export function hexToHslChannels(hex: string): string {
  const { r, g, b } = hexToRgb(hex);
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  let h = 0;
  let s = 0;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    switch (max) {
      case rn:
        h = (gn - bn) / d + (gn < bn ? 6 : 0);
        break;
      case gn:
        h = (bn - rn) / d + 2;
        break;
      default:
        h = (rn - gn) / d + 4;
    }
    h /= 6;
  }
  return `${Math.round(h * 360)} ${Math.round(s * 100)}% ${Math.round(l * 100)}%`;
}

export function rgba(hex: string, alpha: number): string {
  const { r, g, b } = hexToRgb(hex);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

/**
 * Mix `a` toward `b` by `weight` in [0,1]:
 * - `weight = 0` returns pure `a`;
 * - `weight = 1` returns pure `b`;
 * - `weight = 0.2` is 80% `a` + 20% `b` (20% moved toward `b`).
 * (Previously `weight` meant weight of `a`, which inverted ensureContrast's gradient step.)
 */
export function mixHex(a: string, b: string, weight = 0.5): string {
  const ca = hexToRgb(a);
  const cb = hexToRgb(b);
  const t = Math.max(0, Math.min(1, weight));
  const u = 1 - t;
  return rgbToHex({
    r: ca.r * u + cb.r * t,
    g: ca.g * u + cb.g * t,
    b: ca.b * u + cb.b * t,
  });
}

function relLum(hex: string): number {
  const { r, g, b } = hexToRgb(hex);
  const chan = (v: number) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * chan(r) + 0.7152 * chan(g) + 0.0722 * chan(b);
}

export function contrastRatio(fg: string, bg: string): number {
  const l1 = relLum(fg);
  const l2 = relLum(bg);
  const [hi, lo] = l1 >= l2 ? [l1, l2] : [l2, l1];
  return (hi + 0.05) / (lo + 0.05);
}

/**
 * Darken (toward black in light mode) or lighten (toward white in dark mode) `color`
 * until its contrast against `background` reaches `minRatio`.
 */
export function ensureContrast(
  color: string,
  background: string,
  minRatio: number,
  toward: 'dark' | 'light',
): string {
  if (contrastRatio(color, background) >= minRatio) return color;
  const target = toward === 'dark' ? '#000000' : '#ffffff';
  for (let i = 1; i <= 100; i++) {
    const candidate = mixHex(color, target, i / 100);
    if (contrastRatio(candidate, background) >= minRatio) return candidate;
  }
  return target;
}

export interface TokenPaletteInput {
  canvas: string;
  sidebar: string;
  surface: string;
  surface2: string;
  elevated: string;
  subtle: string;
  userBubble: string;
  borderUserBubble: string;
  textUserBubble: string;
  hover: string;
  active: string;
  code: string;
  codeHeader: string;
  textCode: string;
  textCodeMuted?: string;
  borderCode: string;
  borderSubtle: string;
  borderStrong: string;
  textPrimary: string;
  textSecondary: string;
  textMuted: string;
  brand: string;
  brandFill: string;
  brandFg: string;
  brandSoft: string;
  dangerFill?: string;
  dangerFillHover?: string;
  tooltipBg: string;
  tooltipFg: string;
  scrollbarThumb: string;
  scrollbarThumbHover: string;
  shadowXs: string;
  shadowSm: string;
  shadowMd: string;
  shadowLg: string;
  radii: { base: string; xs: string; sm: string; md: string; lg: string; xl: string; '2xl': string };
}

/**
 * Builds a complete CSS variable dictionary (with WCAG-guaranteed text colors and HSL bridges).
 * `muted` is guaranteed >= 4.55 against canvas / sidebar / surface / surface2 / elevated.
 */
export function buildTokens(p: TokenPaletteInput, isDark: boolean): Record<string, string> {
  const surfaces = [p.canvas, p.sidebar, p.surface, p.surface2, p.elevated];
  const toward = isDark ? 'light' : 'dark';
  const fix = (c: string, min = 4.55) =>
    surfaces.reduce((acc, bg) => ensureContrast(acc, bg, min, toward), c);

  const textPrimary = fix(p.textPrimary, 7);
  const textSecondary = fix(p.textSecondary, 4.9);
  let textMuted = fix(p.textMuted, 4.55);

  // Preserve 3-tier text hierarchy: secondary must be distinguishable from muted, and muted lighter than primary
  // in light mode (or dimmer in dark mode), while still >= 4.55 on all surfaces.
  const minSurfContrast = (hex: string) => Math.min(...surfaces.map((bg) => contrastRatio(hex, bg)));
  const secC = minSurfContrast(textSecondary);
  if (secC - minSurfContrast(textMuted) < 0.45) {
    // Push muted away from secondary toward surface (slightly lighter in light mode, darker in dark mode) until gap >=0.45
    const backTarget = isDark ? '#000000' : '#ffffff';
    for (let i = 1; i <= 30; i++) {
      const cand = mixHex(p.textMuted, backTarget, i / 60);
      const c = minSurfContrast(cand);
      if (c >= 4.55 && secC - c >= 0.45) { textMuted = cand; break; }
      if (i === 30 && c >= 4.55) textMuted = cand;
    }
  }
  const brandText = fix(p.brand, 4.55);
  const ringHsl = hexToHslChannels(brandText);

  const secondaryHex = textSecondary.startsWith('#') ? textSecondary : '#666666';
  const mutedHex = textMuted.startsWith('#') ? textMuted : '#777777';

  const dangerFill = p.dangerFill ?? '#e11d48';
  const brandFg = contrastRatio(p.brandFg, p.brandFill) >= 4.5 ? p.brandFg : contrastRatio('#ffffff', p.brandFill) >= 4.5 ? '#ffffff' : '#0b0f19';
  const bubbleFg =
    contrastRatio(p.textUserBubble, p.userBubble) >= 4.5
      ? p.textUserBubble
      : contrastRatio('#ffffff', p.userBubble) >= contrastRatio('#0b0f19', p.userBubble)
        ? '#ffffff'
        : '#0b0f19';

  const codeBg = p.code;
  const codeToward: 'light' | 'dark' =
    contrastRatio('#ffffff', codeBg) >= contrastRatio('#0b0f19', codeBg) ? 'light' : 'dark';
  const codeFg = ensureContrast(p.textCode, codeBg, 7, codeToward);
  const codeMutedFg = ensureContrast(p.textCodeMuted ?? '#a8b0c0', codeBg, 4.6, codeToward);

  return {
    '--bg-canvas': p.canvas,
    '--bg-sidebar': p.sidebar,
    '--bg-surface': p.surface,
    '--bg-surface-2': p.surface2,
    '--bg-elevated': p.elevated,
    '--bg-subtle': p.subtle,
    '--bg-user-bubble': p.userBubble,
    '--border-user-bubble': p.borderUserBubble,
    '--text-user-bubble': bubbleFg,
    '--bg-hover': p.hover,
    '--bg-active': p.active,
    '--bg-code': p.code,
    '--bg-code-header': p.codeHeader,
    '--border-user-bubble-strong': p.brandSoft,
    '--text-code': codeFg,
    '--text-code-muted': codeMutedFg,
    '--border-code': p.borderCode,
    '--border-subtle': p.borderSubtle,
    '--border-strong': p.borderStrong,
    '--text-primary': textPrimary,
    '--text-secondary': textSecondary,
    '--text-muted': textMuted,
    '--accent-brand': brandText,
    '--accent-brand-fill': p.brandFill,
    '--accent-brand-fg': brandFg,
    '--accent-brand-soft': p.brandSoft,
    '--danger-fill': dangerFill,
    '--danger-fill-hover': p.dangerFillHover ?? (isDark ? '#fb7185' : '#be123c'),
    '--bg-tooltip': p.tooltipBg,
    '--text-tooltip': p.tooltipFg,
    '--scrollbar-thumb': p.scrollbarThumb,
    '--scrollbar-thumb-hover': p.scrollbarThumbHover,
    '--shadow-xs': p.shadowXs,
    '--shadow-sm': p.shadowSm,
    '--shadow-md': p.shadowMd,
    '--shadow-lg': p.shadowLg,
    '--radius': p.radii.base,
    '--radius-xs': p.radii.xs,
    '--radius-sm': p.radii.sm,
    '--radius-md': p.radii.md,
    '--radius-lg': p.radii.lg,
    '--radius-xl': p.radii.xl,
    '--radius-2xl': p.radii['2xl'],
    '--radius-pill': '9999px',
    '--background': hexToHslChannels(p.canvas),
    '--foreground': hexToHslChannels(textPrimary),
    '--card': hexToHslChannels(p.surface),
    '--card-foreground': hexToHslChannels(textPrimary),
    '--popover': hexToHslChannels(p.elevated),
    '--popover-foreground': hexToHslChannels(textPrimary),
    '--primary': hexToHslChannels(p.brandFill),
    '--primary-foreground': hexToHslChannels(brandFg),
    '--secondary': hexToHslChannels(p.surface2),
    '--secondary-foreground': hexToHslChannels(textPrimary),
    '--muted': hexToHslChannels(p.surface2),
    '--muted-foreground': hexToHslChannels(mutedHex),
    '--accent': hexToHslChannels(p.surface2),
    '--accent-foreground': hexToHslChannels(secondaryHex),
    '--destructive': hexToHslChannels(dangerFill),
    '--destructive-foreground': '0 0% 100%',
    '--border': hexToHslChannels(mixHex(p.canvas, isDark ? '#ffffff' : '#000000', isDark ? 0.13 : 0.13)),
    '--input': hexToHslChannels(mixHex(p.surface, isDark ? '#ffffff' : '#000000', isDark ? 0.2 : 0.17)),
    '--ring': ringHsl,
  };
}
