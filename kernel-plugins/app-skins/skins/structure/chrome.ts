import type { SkinStructureParams, StructureSelectors } from './types';

export function buildChromeCss(sel: StructureSelectors, p: SkinStructureParams): string {
  const { s, side, sideSel, botRow, botRowActive } = sel;
  return `/* ===== Pi-Bot App Structure Skeleton (${s}) ===== */
${s} {
  --pb-composer-radius: ${p.composerRadius};
  --pb-user-bubble-radius: ${p.userBubbleRadius};
  --pb-user-bubble-tail: ${p.userBubbleTail};
  --pb-assistant-bubble-radius: ${p.assistantBubbleRadius};
  --pb-assistant-bubble-tail: ${p.assistantBubbleTail};
  --pb-l3-bg: ${p.l3Bg};
  --pb-kv-bg: ${p.kvBg};
  --pb-kv-radius: ${p.kvRadius};
  --pb-l3-radius: ${p.l3Radius};
  --pb-side-active-bg: ${p.sideActiveBg};
  --pb-side-active-shadow: ${p.sideActiveShadow};
  --pb-search-bg: ${p.searchBg};
}

/* Color-only cross-fade during preset switch (no layout/transform/animation interference) */
@media (prefers-reduced-motion: no-preference) {
  ${s}[data-pb-transitioning='1'] body,
  ${s}[data-pb-transitioning='1'] body aside,
  ${s}[data-pb-transitioning='1'] body header,
  ${s}[data-pb-transitioning='1'] body main,
  ${s}[data-pb-transitioning='1'] body [role='dialog'] {
    transition: background-color 180ms ease, color 160ms ease, border-color 180ms ease, box-shadow 180ms ease !important;
  }
}

/* ---------- 1. Left sidebar ---------- */
${side} {
  background-color: var(--bg-sidebar) !important;
  border-right-color: var(--border-subtle) !important;
  color: var(--text-primary) !important;
}
${
  p.glassSidebar
    ? `${s}[data-skin-glass='on'] [data-sidebar-root] {
  background-color: color-mix(in srgb, var(--bg-sidebar) 90%, transparent) !important;
  backdrop-filter: blur(24px) saturate(170%);
  -webkit-backdrop-filter: blur(24px) saturate(170%);
}`
    : ''
}
${s}[data-skin-glass='off'] [data-sidebar-root] {
  backdrop-filter: none !important;
  -webkit-backdrop-filter: none !important;
}

${sideSel(["input[type='text']", "input[type='search']", "input:not([type='checkbox']):not([type='radio'])"])} {
  border-radius: var(--radius-md) !important;
  background: var(--pb-search-bg) !important;
  border: 1px solid transparent !important;
  box-shadow: none !important;
  color: var(--text-primary) !important;
}
${side} input:focus {
  background: var(--bg-elevated) !important;
  border-color: var(--accent-brand) !important;
  box-shadow: 0 0 0 3px var(--accent-brand-soft) !important;
}

/* Group containers & headers: NO top arcs, NO pill backgrounds */
${sideSel([
  "[data-group-root]:not([class*='border-dashed'])",
  "[data-drop-group-id]:not([class*='border-dashed'])",
  "[data-drop-section='pinned']",
  "[data-drop-section='ungrouped']",
])} {
  border-color: transparent !important;
  background: transparent !important;
  box-shadow: none !important;
}
${sideSel([
  '[data-group-header]',
  "[data-drop-section='pinned'] > div:first-child",
  "[data-drop-section='ungrouped'] > div:first-child",
])} {
  background: transparent !important;
  background-color: transparent !important;
  border: 0 !important;
  border-top-width: 0 !important;
  border-top-color: transparent !important;
  box-shadow: none !important;
  border-radius: var(--radius-sm) !important;
  padding: 4px 8px !important;
  font-size: 11px !important;
  font-weight: 600 !important;
  line-height: 1.35 !important;
  color: var(--text-muted) !important;
}
${side} [data-group-header]:hover {
  background: var(--bg-hover) !important;
  color: var(--text-primary) !important;
}

${botRow} {
  border-radius: var(--radius-md) !important;
  border-color: transparent !important;
  box-shadow: none !important;
  margin-bottom: 2px;
  color: var(--text-secondary) !important;
}
${botRow}:hover {
  background: var(--bg-hover) !important;
  color: var(--text-primary) !important;
}
${botRowActive} {
  background: var(--pb-side-active-bg) !important;
  color: var(--text-primary) !important;
  border-color: ${p.activeRail ? 'transparent' : 'var(--border-subtle)'} !important;
  box-shadow: ${p.sideActiveShadow} !important;
}
${
  p.activeRail
    ? `${botRow} { position: relative !important; }
${botRowActive}::before {
  content: '' !important;
  position: absolute !important;
  left: 0 !important;
  top: 9px !important;
  bottom: 9px !important;
  width: 2.5px !important;
  border-radius: 999px !important;
  background: var(--accent-brand) !important;
}`
    : ''
}

/* Sidebar footer + ThemeSwitcher */
${side} div.p-2\\.5.border-t {
  border-top-color: var(--border-subtle) !important;
  background: transparent !important;
}
${side} button[data-theme-mode] {
  height: 30px !important;
  min-height: 30px !important;
  border-radius: var(--radius-sm) !important;
  border-color: transparent !important;
  background: transparent !important;
  color: var(--text-secondary) !important;
  box-shadow: none !important;
  padding: 0 9px !important;
  font-size: 11.5px !important;
}
${side} button[data-theme-mode]:hover {
  background: var(--bg-hover) !important;
  color: var(--text-primary) !important;
}
${side} div.p-2\\.5 button.p-1\\.5 {
  height: 30px !important;
  width: 30px !important;
  border-radius: var(--radius-sm) !important;
  display: inline-flex !important;
  align-items: center !important;
  justify-content: center !important;
}

/* Collapsed rail (md:w-[68px]) */
${side} > div.flex-1.flex-col.items-center button.relative.p-1\\.5 {
  border-radius: var(--radius-md) !important;
  border-color: transparent !important;
  box-shadow: none !important;
}
${side} > div.flex-1.flex-col.items-center button.bg-\\[var\\(--bg-elevated\\)\\] {
  background: var(--pb-side-active-bg) !important;
  border-color: ${p.activeRail ? 'var(--accent-brand)' : 'var(--border-subtle)'} !important;
  box-shadow: var(--shadow-xs) !important;
}

/* ---------- 2. Chat header bar ---------- */
${s} header.h-12 {
  border-bottom: 1px solid var(--border-subtle) !important;
  background: var(--bg-surface) !important;
}
${s}[data-skin-glass='on'] header.h-12 {
  background: color-mix(in srgb, var(--bg-surface) 80%, transparent) !important;
  backdrop-filter: blur(18px) saturate(170%);
  -webkit-backdrop-filter: blur(18px) saturate(170%);
}
${s}[data-skin-glass='off'] header.h-12 {
  backdrop-filter: none !important;
  -webkit-backdrop-filter: none !important;
}
${s} header.h-12 button {
  border-radius: var(--radius-sm) !important;
}

`;
}
