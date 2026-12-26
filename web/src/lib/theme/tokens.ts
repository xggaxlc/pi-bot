import type { ThemePack, ThemeRadiiConfig } from './types';

const CSS_VAR_NAME_RE = /^--[a-zA-Z0-9_-]+$/;
const UNSAFE_CSS_VALUE_RE = /[;{}<>]/;

export function sanitizeTokenDict(input: unknown): Record<string, string> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
  const out: Record<string, string> = {};
  for (const [key, raw] of Object.entries(input as Record<string, unknown>)) {
    if (!CSS_VAR_NAME_RE.test(key) || key === '__proto__') continue;
    if (raw === null || raw === undefined) continue;
    const value = String(raw).replace(UNSAFE_CSS_VALUE_RE, '').trim();
    if (!value || value.length > 512) continue;
    out[key] = value;
  }
  return out;
}

type Rgb = readonly [number, number, number];

function clamp255(n: number): number {
  return Math.max(0, Math.min(255, Math.round(n)));
}

function parseColorToRgb(value: string, surfaceHex?: string): Rgb | undefined {
  const trimmed = value.trim();
  if (/^#[0-9a-fA-F]{3}$/.test(trimmed)) {
    return [
      parseInt(trimmed[1]! + trimmed[1]!, 16),
      parseInt(trimmed[2]! + trimmed[2]!, 16),
      parseInt(trimmed[3]! + trimmed[3]!, 16),
    ];
  }
  if (/^#[0-9a-fA-F]{6}$/.test(trimmed)) {
    return [
      parseInt(trimmed.slice(1, 3), 16),
      parseInt(trimmed.slice(3, 5), 16),
      parseInt(trimmed.slice(5, 7), 16),
    ];
  }
  const m = trimmed.match(/^rgba?\(\s*([\d.]+)\s*[, ]\s*([\d.]+)\s*[, ]\s*([\d.]+)(?:\s*[,/]\s*([\d.]+))?\s*\)$/i);
  if (!m) return undefined;
  const r = clamp255(Number(m[1]));
  const g = clamp255(Number(m[2]));
  const b = clamp255(Number(m[3]));
  const a = m[4] !== undefined ? Math.max(0, Math.min(1, Number(m[4]))) : 1;
  if (a >= 1) return [r, g, b];
  const base = surfaceHex ? parseColorToRgb(surfaceHex) : ([255, 255, 255] as const);
  if (!base) return undefined;
  return [
    clamp255(r * a + base[0] * (1 - a)),
    clamp255(g * a + base[1] * (1 - a)),
    clamp255(b * a + base[2] * (1 - a)),
  ];
}

export function colorToHslTriple(value: string, surfaceHex?: string): string | undefined {
  const rgb = parseColorToRgb(value, surfaceHex);
  if (!rgb) return undefined;
  const [r, g, b] = [rgb[0] / 255, rgb[1] / 255, rgb[2] / 255];
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return `0 0% ${Math.round(l * 1000) / 10}%`;
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = 0;
  if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) * 60;
  else if (max === g) h = ((b - r) / d + 2) * 60;
  else h = ((r - g) / d + 4) * 60;
  const round1 = (n: number) => Math.round(n * 10) / 10;
  return `${round1(h)} ${round1(s * 100)}% ${round1(l * 100)}%`;
}

const HSL_BRIDGES: ReadonlyArray<readonly [string, string, string?]> = [
  ['--background', '--bg-canvas'],
  ['--foreground', '--text-primary'],
  ['--card', '--bg-surface'],
  ['--card-foreground', '--text-primary'],
  ['--popover', '--bg-elevated', '--bg-surface'],
  ['--popover-foreground', '--text-primary'],
  ['--primary', '--accent-brand-fill', '--accent-brand'],
  ['--primary-foreground', '--accent-brand-fg'],
  ['--secondary', '--bg-surface-2', '--bg-canvas'],
  ['--secondary-foreground', '--text-primary'],
  ['--muted', '--bg-surface-2', '--bg-canvas'],
  ['--muted-foreground', '--text-muted', '--text-secondary'],
  ['--accent', '--bg-surface-2', '--bg-canvas'],
  ['--accent-foreground', '--text-primary'],
  ['--destructive', '--danger-fill'],
  ['--destructive-foreground', '--danger-fg'],
  ['--border', '--border-strong', '--border-subtle'],
  ['--input', '--border-strong', '--border-subtle'],
  ['--ring', '--accent-brand'],
];

const RADIUS_KEYS = ['xs', 'sm', 'md', 'lg', 'xl', '2xl'] as const;

export function radiiToVars(radii: ThemeRadiiConfig | undefined, vars: Record<string, string>): Record<string, string> {
  if (!radii) return {};
  const out: Record<string, string> = {};
  for (const key of RADIUS_KEYS) {
    const val = radii[key];
    const cssVar = `--radius-${key}`;
    if (typeof val === 'string' && val.trim() && vars[cssVar] === undefined) {
      out[cssVar] = val.trim();
    }
  }
  if (radii.md && vars['--radius'] === undefined && out['--radius-md']) {
    out['--radius'] = radii.md;
  }
  return out;
}

/**
 * 合并主题包某一模式的全部 CSS 变量：
 * 1. pack.light / pack.dark 字典（含主题包自定义扩展 token）；
 * 2. radii 字段补齐未显式声明的 `--radius-*`；
 * 3. 自动同步 Tailwind / Radix HSL 桥接变量（插件显式给出的 HSL 三元组保留原样，
 *    若插件把 `--accent` 写成了 `#hex` 则自动转成 `H S% L%`，避免 `hsl(var(--accent))` 失效）。
 */
export function resolvePackVars(pack: ThemePack, mode: 'light' | 'dark'): Record<string, string> {
  const base = sanitizeTokenDict(pack[mode]);
  const merged: Record<string, string> = { ...base, ...radiiToVars(pack.radii, base) };
  const surfaceHex = merged['--bg-surface'] ?? merged['--bg-canvas'];

  for (const [hslVar, primary, fallback] of HSL_BRIDGES) {
    const existing = merged[hslVar];
    if (existing && !existing.trim().startsWith('#') && !/^rgba?\(/i.test(existing.trim())) {
      continue;
    }
    if (existing && (existing.trim().startsWith('#') || /^rgba?\(/i.test(existing.trim()))) {
      const converted = colorToHslTriple(existing, surfaceHex);
      if (converted) {
        merged[hslVar] = converted;
        continue;
      }
    }
    const source = merged[primary] ?? (fallback ? merged[fallback] : undefined);
    if (source) {
      const hsl = colorToHslTriple(source, surfaceHex);
      if (hsl) merged[hslVar] = hsl;
    } else if (hslVar === '--primary-foreground') {
      merged[hslVar] = '0 0% 100%';
    } else if (hslVar === '--destructive-foreground') {
      merged[hslVar] = '0 0% 100%';
    }
  }
  return merged;
}
