/**
 * Shared App structural skeleton CSS — ONE generator for all 8 theme packs.
 * Scoped to `scopeSelector` (e.g. `[data-theme-preset="imessage"]` or `html[data-theme-preset="imessage"]`).
 *
 * Selector discipline:
 * - Target semantic `data-*` hooks (no fuzzy `[class*='bg-[var(--bg-user-bubble)]']` or duplicated class-guessing fallbacks).
 * - Layout geometry (max-width, width, padding) of user/handoff bubbles belongs to the React components via CSS vars
 *   (`--user-bubble-max-w`, `--handoff-bubble-max-w`, `--user-bubble-px`, `--user-bubble-py`).
 * - Never `[class*='border-t']` (would match `border-transparent`); use `.border-t` exact class token.
 * - Never apply 999px to parameter containers (`[data-tool-args-list]`, `<pre>`, panels).
 * - Assistant bubbles ONLY under `.chat-scroll-pane` (never modal `.chat-stream`).
 * - Motion: `web/src/styles/chat-motion.css` owns `data-skin-motion` animations. Only color cross-fade on preset switch.
 */

export interface SkinStructureParams {
  glassSidebar: boolean;
  activeRail: boolean;
  sideActiveBg: string;
  sideActiveShadow: string;
  searchBg: string;
  composerRadius: string;
  composerToolbarBorder: string;
  userBubbleRadius: string;
  userBubbleTail: string;
  assistantBubbleRadius: string;
  assistantBubbleTail: string;
  dialogRadius: string;
  l1Bg: string;
  l1HoverBg: string;
  l3Bg: string;
  kvBg: string;
  kvRadius: string;
  l3Radius: string;
  cardTopAccent: boolean;
  compactDensity: boolean;
  cardBg: string;
  fontScale: 90 | 100 | 110;
}

export function buildStructureCss(scopeSelector: string, params: Partial<SkinStructureParams> = {}): string {
  const p: SkinStructureParams = {
    glassSidebar: true,
    activeRail: false,
    sideActiveBg: 'var(--bg-elevated)',
    sideActiveShadow: 'var(--shadow-xs)',
    searchBg: 'var(--bg-surface-2)',
    composerRadius: 'var(--radius-lg)',
    composerToolbarBorder: '1px solid var(--border-subtle)',
    userBubbleRadius: 'var(--radius-xl)',
    userBubbleTail: 'var(--radius-xs)',
    assistantBubbleRadius: 'var(--radius-lg)',
    assistantBubbleTail: 'var(--radius-xs)',
    dialogRadius: 'var(--radius-xl)',
    l1Bg: 'rgba(120, 120, 128, 0.11)',
    l1HoverBg: 'rgba(120, 120, 128, 0.17)',
    l3Bg: 'var(--bg-elevated)',
    kvBg: 'var(--bg-surface-2)',
    kvRadius: '8px',
    l3Radius: 'var(--radius-lg)',
    cardTopAccent: false,
    compactDensity: false,
    cardBg: 'var(--bg-elevated)',
    fontScale: 100,
    ...params,
  };

  const s = scopeSelector;
  const side = `${s} [data-sidebar-root]`;
  const sideSel = (inner: string[]) => inner.map((i) => `${side} ${i}`).join(', ');
  const botRow = `${side} [data-bot-item]`;
  const botRowActive = `${side} [data-bot-item][data-active='true']`;
  const composerBox = `${s} [data-composer-box]`;
  const userBubble = `${s} [data-user-bubble]`;
  const handoffBubble = `${s} [data-handoff-bubble=""]`;
  const mainProse = `${s} .chat-scroll-pane .prose`;
  const l1Pill = `${s} [data-process-header]:not([data-process-summary])`;
  const l2Row = `${s} [data-tool-step-toggle]`;
  const l2Dot = `${s} [data-tool-step-row] > div.relative > span.absolute.rounded-full`;
  const l2DotTrack = `${s} .chat-scroll-pane [data-process-group] [data-process-track] span.absolute.rounded-full`;
  const l3Card = `${s} [data-tool-panel], ${s} [data-tool-card] > div`;
  const kvList = `${s} [data-tool-args-list]`;
  const kvRow = `${s} [data-tool-args-list] > div`;
  const l3Code = `${s} [data-process-group] div.font-mono.px-2\\.5.py-1\\.5, ${s} [data-process-group] pre.m-0.rounded-\\[var\\(--radius-sm\\)\\]`;
  const trackLine = `${s} [data-process-track]`;

  return `/* ===== Pi-Bot App Structure Skeleton (${s}) ===== */
${s} {
  --pb-composer-radius: ${p.composerRadius};
  --pb-user-bubble-radius: ${p.userBubbleRadius};
  --pb-user-bubble-tail: ${p.userBubbleTail};
  --pb-assistant-bubble-radius: ${p.assistantBubbleRadius};
  --pb-assistant-bubble-tail: ${p.assistantBubbleTail};
  --pb-l1-bg: ${p.l1Bg};
  --pb-l1-bg-hover: ${p.l1HoverBg};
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

/* ---------- 3. User bubbles, handoff delegator, assistant bubbles ---------- */
${userBubble},
${handoffBubble} {
  background-color: var(--bg-user-bubble) !important;
  color: var(--text-user-bubble) !important;
  /* Remap text tokens inside user/handoff bubbles so nested MessageRenderer / .prose / links / buttons
     never render dark-on-purple. Geometry (max-width, width, padding) stays owned by components. */
  --text-primary: var(--text-user-bubble);
  --text-secondary: var(--text-user-bubble);
  --text-muted: var(--text-user-bubble);
  --accent-brand: var(--text-user-bubble);
  --accent-brand-fill: var(--text-user-bubble);
  --border-subtle: color-mix(in srgb, var(--text-user-bubble) 22%, transparent);
  border-color: var(--border-user-bubble) !important;
  border-radius: var(--pb-user-bubble-radius) !important;
  border-top-right-radius: var(--pb-user-bubble-tail) !important;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.06) !important;
}

/* Secondary labels / expand buttons inside user bubble inherit readable user-bubble text color */
${handoffBubble} button,
${handoffBubble} button span,
${userBubble} button,
${userBubble} button span,
${handoffBubble} .text-\\[var\\(--accent-brand\\)\\],
${handoffBubble} .text-\\[var\\(--text-secondary\\)\\],
${handoffBubble} .text-\\[var\\(--text-muted\\)\\] {
  color: var(--text-user-bubble) !important;
  opacity: 1 !important;
}

/* Inline code, blockquote & expand-button strip inside user/handoff bubbles stay on bubble palette */
${handoffBubble} :not(pre) > code,
${userBubble} :not(pre) > code {
  background-color: transparent !important;
  color: var(--text-user-bubble) !important;
  border: 0 !important;
}
${handoffBubble} blockquote,
${userBubble} blockquote {
  background-color: transparent !important;
  border-left-color: currentColor !important;
  color: var(--text-user-bubble) !important;
}
${handoffBubble} > div:has(> button[aria-expanded]),
${handoffBubble} button[aria-expanded] {
  background-color: var(--bg-user-bubble) !important;
  position: relative !important;
  z-index: 1 !important;
}

${handoffBubble} .prose :where(p, li, h1, h2, h3, h4, strong, em, span, ul, ol):not([data-code-block] *) {
  color: inherit !important;
  background: transparent !important;
}
${handoffBubble} .prose a {
  color: inherit !important;
  text-decoration: underline !important;
}
${handoffBubble} .prose :not(pre) > code {
  background: rgba(128, 128, 128, 0.22) !important;
  color: inherit !important;
  border: 0 !important;
  border-radius: var(--radius-xs) !important;
  padding: 0.1rem 0.32rem !important;
}
${handoffBubble} .prose [data-code-block],
${handoffBubble} .prose > pre {
  background: var(--bg-code) !important;
  color: var(--text-code) !important;
  border: 1px solid var(--border-code) !important;
  border-radius: var(--radius-md) !important;
  margin: 0.55rem 0 !important;
}
${handoffBubble} .prose > pre:has(> [data-code-block]) {
  background: transparent !important;
  border: 0 !important;
  margin: 0 !important;
}
${handoffBubble} .prose [data-code-block] pre,
${handoffBubble} .prose > pre:not(:has(> [data-code-block])) {
  background: var(--bg-code) !important;
  color: var(--text-code) !important;
  border: 0 !important;
  border-radius: var(--radius-sm) !important;
  padding: 0.7rem 0.85rem !important;
  margin: 0 !important;
}
${handoffBubble} .prose [data-code-block] pre code,
${handoffBubble} .prose > pre code {
  background: transparent !important;
  color: var(--text-code) !important;
}

/* Assistant bubble mode (main chat scroll container ONLY) */
${s}[data-skin-bubble='on'] .chat-scroll-pane [data-assistant-body] .prose {
  background: var(--bg-elevated) !important;
  color: var(--text-primary) !important;
  padding: 12px 16px !important;
  border-radius: var(--pb-assistant-bubble-radius) !important;
  border-top-left-radius: var(--pb-assistant-bubble-tail) !important;
  border: 1px solid var(--border-subtle) !important;
  box-shadow: var(--shadow-xs) !important;
  width: fit-content !important;
  max-width: 100% !important;
  min-width: 0 !important;
  line-height: 1.62 !important;
}

/* Explicit bubble OFF & non-assistant contexts — neutralize .prose so cards/dialogs never get wrapped */
${s}[data-skin-bubble='off'] .chat-scroll-pane [data-assistant-body] .prose,
${handoffBubble} .prose,
${userBubble} .prose,
${s} [data-decision-surface] .prose,
${s} [data-work-card] .prose,
${s} [data-work-progress] .prose,
${s} [data-swarm-card] .prose,
${s} [data-workspace-card] .prose,
${s} [data-tool-panel] .prose,
${s} [data-process-group] .prose,
${s} [role='dialog'] .prose,
${s} [role='menu'] .prose {
  background: transparent !important;
  background-color: transparent !important;
  padding: 0 !important;
  border: 0 !important;
  box-shadow: none !important;
  border-radius: 0 !important;
  width: auto !important;
  max-width: 100% !important;
  color: var(--text-primary) !important;
}

/* User/handoff delegator inner prose inherits bubble text color */
${handoffBubble} .prose,
${userBubble} .prose,
${s}[data-skin-bubble='off'] [data-handoff-bubble=""] .prose {
  color: inherit !important;
}

/* Code blocks, inline code, tables, blockquotes in main chat */
${mainProse} :not(pre) > code {
  background: var(--bg-surface-2) !important;
  color: var(--text-primary) !important;
  border: 1px solid var(--border-subtle) !important;
  border-radius: var(--radius-xs) !important;
  padding: 0.12rem 0.34rem !important;
}
${mainProse} [data-code-block] {
  border-radius: var(--radius-md) !important;
  border: 1px solid var(--border-code) !important;
  background: var(--bg-code) !important;
  color: var(--text-code) !important;
  overflow: hidden !important;
}
${mainProse} > pre {
  border-radius: var(--radius-md) !important;
  background: var(--bg-code) !important;
  color: var(--text-code) !important;
}
${mainProse} > pre:has(> [data-code-block]) {
  background: transparent !important;
  margin: 0 !important;
  border: 0 !important;
  padding: 0 !important;
}
${mainProse} blockquote {
  border-left: 2.5px solid var(--accent-brand) !important;
  background: var(--bg-surface-2) !important;
  border-radius: 0 var(--radius-sm) var(--radius-sm) 0 !important;
  padding: 6px 12px !important;
  color: var(--text-secondary) !important;
}
${mainProse} div:has(> div > table),
${mainProse} div[class*='overflow-hidden']:has(table) {
  border-radius: var(--radius-md) !important;
  border: 1px solid var(--border-subtle) !important;
  background: var(--bg-surface) !important;
  max-width: 100% !important;
}
${mainProse} th {
  background: var(--bg-surface-2) !important;
  color: var(--text-primary) !important;
}

${s} [data-thread-note] > span {
  border-radius: var(--radius-md) !important;
  background: var(--bg-surface-2) !important;
  border-color: transparent !important;
  color: var(--text-secondary) !important;
  padding: 4px 12px !important;
  max-width: 85% !important;
  text-align: left !important;
}

/* ---------- 4. Mobile layout & full-width assistant mode ---------- */
@media (max-width: 767px) {
  ${s} .chat-scroll-pane .chat-stream .pl-11,
  ${s} .chat-scroll-pane [data-process-group].pl-11 {
    padding-left: 4px !important;
  }
  ${s} .chat-scroll-pane [data-process-group] {
    padding-right: 0 !important;
  }
  ${s} .chat-scroll-pane [data-process-track] {
    margin-left: 2px !important;
    padding-left: 10px !important;
    max-width: 100% !important;
  }
  ${s}[data-skin-mobile-full='1'] [data-assistant-avatar] {
    display: none !important;
  }
  ${s}[data-skin-mobile-full='1'] [data-assistant-row],
  ${s}[data-skin-mobile-full='1'] [data-live-bubble],
  ${s}[data-skin-mobile-full='1'] [data-live-bubble] div.flex.items-start.py-0\\.5.pl-11,
  ${s}[data-skin-mobile-full='1'] [data-live-bubble] div.flex.items-start.py-1.gap-3 {
    margin-left: 0 !important;
    margin-right: 0 !important;
    padding-left: 0 !important;
    padding-right: 0 !important;
    gap: 0 !important;
  }
  ${s}[data-skin-mobile-full='1'] .chat-scroll-pane .ml-9:not(button):not([data-process-group]),
  ${s}[data-skin-mobile-full='1'] [role='dialog'] .chat-stream .ml-9:not(button):not([data-process-group]) {
    margin-left: 0 !important;
  }
  ${s}[data-skin-mobile-full='1'] .chat-scroll-pane .chat-stream [data-process-group].pl-11,
  ${s}[data-skin-mobile-full='1'] [role='dialog'] .chat-stream [data-process-group].pl-11,
  ${s}[data-skin-mobile-full='1'] [role='dialog'] .chat-stream > [role='status'].pl-11 {
    padding-left: 0 !important;
    margin-left: 0 !important;
  }
  ${s}[data-skin-mobile-full='1'] .chat-scroll-pane [data-process-group] [data-process-track] {
    margin-left: 2px !important;
    padding-left: 10px !important;
  }
  ${s}[data-skin-mobile-full='0'] .chat-scroll-pane [data-assistant-row].ml-9,
  ${s}[data-skin-mobile-full='0'] .chat-scroll-pane [data-turn-continuation='true'].ml-9 {
    margin-left: 32px !important;
  }
}

${s}[data-skin-font-scale='90'] .chat-scroll-pane .prose {
  font-size: 0.875rem !important;
  line-height: 1.6 !important;
}
${s}[data-skin-font-scale='110'] .chat-scroll-pane .prose {
  font-size: 1.03125rem !important;
  line-height: 1.68 !important;
}

/* ---------- 5. Tool process L1 / L2 / L3 & composer scrollbar ---------- */
${s} textarea#chat-input {
  scrollbar-width: none !important;
  -ms-overflow-style: none !important;
}
${s} textarea#chat-input::-webkit-scrollbar {
  width: 0 !important;
  height: 0 !important;
  display: none !important;
}

${l1Pill} {
  border-radius: 999px !important;
  padding: 4px 11px !important;
  min-height: 26px !important;
  max-height: 34px !important;
  margin-left: 0 !important;
  background: var(--pb-l1-bg) !important;
  border: 1px solid transparent !important;
  box-shadow: none !important;
  font-size: 11.5px !important;
  line-height: 1.3 !important;
  color: var(--text-secondary) !important;
  max-width: 100% !important;
  min-width: 0 !important;
  display: inline-flex !important;
  align-items: center !important;
  gap: 6px !important;
  cursor: pointer;
  box-sizing: border-box !important;
}
${l1Pill}:hover {
  background: var(--pb-l1-bg-hover) !important;
  color: var(--text-primary) !important;
}
${s} [data-process-group] > div:first-of-type > button > span.truncate {
  min-width: 0 !important;
  overflow: hidden !important;
  text-overflow: ellipsis !important;
  white-space: nowrap !important;
}
${s} [data-process-group] > div:first-of-type > button.h-6 {
  border-radius: var(--radius-xs) !important;
  background: transparent !important;
}

${trackLine} {
  border-left-color: color-mix(in srgb, var(--text-muted) 42%, transparent) !important;
}
${l2Row} {
  background: transparent !important;
  background-color: transparent !important;
  border-radius: var(--radius-sm) !important;
  border: 0 !important;
  box-shadow: none !important;
  padding: 4px 6px !important;
  margin: 0 !important;
  font-size: 12px !important;
}
${l2Row}:hover {
  background: var(--bg-hover) !important;
}
${s} [data-process-group] .pibot-collapse-inner .min-w-0.pl-3 > div.relative > button.h-6 {
  background: transparent !important;
  border-radius: var(--radius-xs) !important;
}
/* 竖线 1px 宽：圆点用奇数宽 + 整数偏移，圆心才能在 1 倍屏上正好压住线。 */
${l2Dot} {
  width: 7px !important;
  height: 7px !important;
  left: -28px !important;
  border-width: 1px !important;
  border-color: var(--bg-surface) !important;
  box-sizing: border-box !important;
}
${l2DotTrack} {
  left: -28px !important;
}
@media (max-width: 767px) {
  ${l2DotTrack} {
    left: -26px !important;
  }
}

${l3Card} {
  border-radius: var(--pb-l3-radius) !important;
  border: 1px solid var(--border-subtle) !important;
  background: var(--pb-l3-bg) !important;
  box-shadow: var(--shadow-xs) !important;
  overflow: hidden !important;
}
${s} [data-tool-panel] > div:first-child {
  background: color-mix(in srgb, var(--pb-kv-bg) 45%, var(--pb-l3-bg)) !important;
  border-bottom-color: var(--border-subtle) !important;
  padding: 6px 11px !important;
}
${s} [data-tool-panel] > div.bg-\\[color-mix\\(in_srgb\\,var\\(--bg-surface-2\\)_42\\%\\,var\\(--bg-surface\\)\\)\\] {
  background: var(--pb-l3-bg) !important;
  border-bottom-color: var(--border-subtle) !important;
}
${s} [data-tool-panel] > div.px-3.py-2.bg-\\[var\\(--bg-surface\\)\\] {
  background: var(--pb-l3-bg) !important;
}
${kvList} {
  border-radius: var(--pb-kv-radius) !important;
  border: 1px solid var(--border-subtle) !important;
  background: var(--pb-kv-bg) !important;
  padding: 0 !important;
  box-shadow: none !important;
  margin: 0 !important;
}
${kvRow} {
  padding: 6px 12px !important;
  font-size: 11.5px !important;
  line-height: 1.55 !important;
  border-top-color: var(--border-subtle) !important;
  background: transparent !important;
}
${kvRow} > span:first-child {
  min-width: 56px !important;
  font-size: 11px !important;
  color: var(--text-muted) !important;
}
${kvRow} > span.min-w-0 {
  color: var(--text-primary) !important;
}
${kvRow}:first-child {
  border-top-width: 0 !important;
}
${s} [data-step-detail-body] [data-tool-args-list] {
  border-radius: var(--radius-sm) !important;
  background: var(--bg-surface) !important;
  border: 1px solid var(--border-subtle) !important;
}
${l3Code} {
  border-radius: var(--radius-sm) !important;
  background: var(--pb-kv-bg) !important;
  border-color: var(--border-subtle) !important;
  color: var(--text-primary) !important;
  padding: 8px 10px !important;
  font-size: 11.5px !important;
  line-height: 1.55 !important;
  box-shadow: none !important;
}
${s} [data-process-group] pre.max-h-56 {
  font-size: 11.5px !important;
  line-height: 1.55 !important;
  color: var(--text-secondary) !important;
  padding-left: 11px !important;
  padding-right: 11px !important;
}
${s} [data-process-group] button.rounded-\\[var\\(--radius-xs\\)\\] {
  border-radius: var(--radius-xs) !important;
}
${s} [data-process-group] span[class*='rounded-[var(--radius-xs)]'] {
  border-radius: 999px !important;
  padding: 1.5px 6px !important;
  font-size: 10px !important;
  line-height: 1.2 !important;
}

/* ---------- 6. perf-metrics badges & message footer ---------- */
${s} [data-ext-footer-badge='perf-metrics'] {
  background: rgba(120, 120, 128, 0.11) !important;
  border-color: transparent !important;
  color: var(--text-secondary) !important;
  border-radius: var(--radius-xs) !important;
  font-size: 10.5px !important;
  padding: 3px 7px !important;
  line-height: 1.2 !important;
  box-shadow: none !important;
}
${s}.dark [data-ext-footer-badge='perf-metrics'] {
  background: rgba(120, 120, 128, 0.2) !important;
}
${s} [data-ext-footer-badge='perf-metrics'] span.font-medium {
  color: var(--text-primary) !important;
  font-weight: 600 !important;
}
${s} [data-ext-footer-badge='perf-metrics'] span.opacity-75 {
  color: var(--text-muted) !important;
  opacity: 1 !important;
}
${s} [data-ext-message-footer] {
  gap: 5px !important;
  padding-top: 5px !important;
  font-size: 11px !important;
  color: var(--text-muted) !important;
}

/* ---------- 7. Composer ---------- */
${composerBox} {
  border-radius: var(--pb-composer-radius) !important;
  background: var(--bg-elevated) !important;
  border: 1px solid var(--border-subtle) !important;
  box-shadow: var(--shadow-sm) !important;
  padding: 6px 10px !important;
}
${composerBox}:focus-within {
  border-color: var(--accent-brand) !important;
  box-shadow: 0 0 0 3px var(--accent-brand-soft), var(--shadow-sm) !important;
}
${s} #chat-input {
  background: transparent !important;
  border: none !important;
  box-shadow: none !important;
  outline: none !important;
}
${s} [data-composer-toolbar] {
  border-top: ${p.composerToolbarBorder} !important;
  border-top-color: ${p.composerToolbarBorder === 'transparent' ? 'transparent' : 'var(--border-subtle)'} !important;
  padding-top: 4px !important;
  margin-top: 2px !important;
}
${s} [data-composer-toolbar] > div.flex-shrink-0 button.rounded-full:not(:disabled) {
  background: var(--accent-brand-fill) !important;
  color: var(--accent-brand-fg) !important;
  border-radius: 999px !important;
}
${s} [data-composer-toolbar] > div.flex-shrink-0 button.rounded-full:disabled {
  background: var(--bg-surface-2) !important;
  color: var(--text-muted) !important;
  opacity: 1 !important;
  border-radius: 999px !important;
}
${s} [data-composer-toolbar] > div.flex.items-center.gap-1\\.5 > button.rounded-full {
  background: var(--bg-surface-2) !important;
  color: var(--text-secondary) !important;
  border: 1px solid var(--border-subtle) !important;
  border-radius: 999px !important;
  box-shadow: none !important;
}
${s} [data-composer-toolbar] > div.flex.items-center.gap-1\\.5 > button.rounded-full:hover {
  background: var(--bg-hover) !important;
  color: var(--text-primary) !important;
}

/* ---------- 8. Dialogs, drawers, menus, popovers, tooltips, toasts ---------- */
${s} [role='dialog'] {
  border-radius: ${p.dialogRadius} !important;
  background-color: var(--bg-elevated) !important;
  color: var(--text-primary) !important;
  border: 1px solid var(--border-subtle) !important;
  box-shadow: var(--shadow-lg) !important;
}
${s} [role='dialog'] > div.border-b {
  border-bottom-color: var(--border-subtle) !important;
}
${s} [role='menu'],
${s} [role='listbox'],
${s} [data-radix-popper-content-wrapper] > div:not([role='tooltip']):not([class*='bg-[var(--bg-tooltip)]']),
${s} [data-composer-attach-panel] {
  border-radius: var(--radius-lg) !important;
  background-color: var(--bg-elevated) !important;
  color: var(--text-primary) !important;
  border: 1px solid var(--border-subtle) !important;
  box-shadow: var(--shadow-md) !important;
}
${s} [role='menuitem'],
${s} [role='option'],
${s} [data-composer-attach-item] {
  border-radius: var(--radius-sm) !important;
}
${s} [role='menuitem']:hover,
${s} [role='menuitem'][data-highlighted],
${s} [role='option'][data-highlighted],
${s} [role='option'][aria-selected='true'] {
  background-color: var(--bg-hover) !important;
}
${s} [role='tooltip'],
${s} [class*='bg-[var(--bg-tooltip)]'] {
  background: var(--bg-tooltip) !important;
  color: var(--text-tooltip) !important;
  border-radius: var(--radius-sm) !important;
  box-shadow: var(--shadow-md) !important;
}
${s} [data-ui^='vscode-open-'],
${s} .animate-toast-in[role='status'],
${s} .animate-toast-in[role='alert'] {
  border-radius: var(--radius-lg) !important;
  background: var(--bg-elevated) !important;
  border: 1px solid var(--border-subtle) !important;
  box-shadow: var(--shadow-lg) !important;
}

/* ---------- 9. Forms, Switch, Segmented ---------- */
${s} [role='dialog'] input:not([type='checkbox']):not([type='radio']):not([type='range']):not([type='file']):not([type='hidden']):not([data-decision-input]),
${s} [role='dialog'] textarea:not(#chat-input),
${s} [role='dialog'] select,
${s} main input:not(#chat-input):not([type='checkbox']):not([type='radio']):not([type='range']):not([type='file']):not([type='hidden']),
${s} main select {
  background-color: var(--bg-elevated) !important;
  border: 1px solid var(--border-subtle) !important;
  border-radius: var(--radius-md) !important;
  color: var(--text-primary) !important;
  transition: border-color 150ms ease, box-shadow 150ms ease !important;
}
${s} [role='dialog'] input:focus,
${s} [role='dialog'] textarea:focus,
${s} [role='dialog'] select:focus,
${s} main input:focus,
${s} main select:focus,
${s} [data-decision-input]:focus {
  border-color: var(--accent-brand) !important;
  box-shadow: 0 0 0 3px var(--accent-brand-soft) !important;
  outline: none !important;
}
${s} [data-decision-input] {
  background-color: var(--bg-surface) !important;
  border-color: var(--border-subtle) !important;
  border-radius: var(--radius-sm) !important;
}
${s} button[role='switch'] {
  border-radius: 999px !important;
}
${s} button[role='switch'][aria-checked='true'] {
  background-color: var(--accent-brand-fill) !important;
}
${s} button[role='switch'][aria-checked='false'] {
  background-color: var(--border-strong) !important;
}
${s} button[role='switch'] > span {
  background-color: #ffffff !important;
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.2) !important;
}
${s} [data-ui='segmented-control'] {
  border-radius: var(--radius-md) !important;
  background-color: var(--bg-surface-2) !important;
  border-color: var(--border-subtle) !important;
}
${s} [data-ui='segmented-control'] > button[role='radio'] {
  border-radius: calc(var(--radius-md) - 2px) !important;
}
${s} [data-ui='segmented-control'] > button[role='radio'][aria-checked='true'] {
  background-color: var(--bg-elevated) !important;
  color: var(--text-primary) !important;
  box-shadow: var(--shadow-xs) !important;
  border-color: var(--border-subtle) !important;
}
${s} button[class*='bg-[var(--accent-brand-fill)]']:not(.rounded-full),
${s} button.bg-primary:not(.rounded-full) {
  border-radius: var(--radius-md) !important;
}

/* ---------- 10. Cards, Decision, Swarm, Inspector, Handoff console ---------- */
${s} [data-decision-surface],
${s} [data-work-card] > div,
${s} [data-work-progress] > div,
${s} [data-workspace-card] > div,
${s} [data-swarm-card] > div {
  border-radius: var(--radius-lg) !important;
  border-color: var(--border-subtle) !important;
  background-color: ${p.cardBg} !important;
  box-shadow: var(--shadow-xs) !important;
}
${
  p.cardTopAccent
    ? `${s} [data-decision-surface] {
  border-top: 2px solid var(--accent-brand) !important;
}`
    : ''
}
${s} [data-inspector-panel] {
  background-color: var(--bg-sidebar) !important;
  border-left-color: var(--border-subtle) !important;
  color: var(--text-primary) !important;
}
${s} [data-inspector-panel] .bg-\\[var\\(--bg-elevated\\)\\] {
  border-color: var(--border-subtle) !important;
  border-radius: var(--radius-md) !important;
  background-color: var(--bg-elevated) !important;
}
${s} [role='dialog'] .chat-stream {
  background-color: color-mix(in srgb, var(--bg-canvas) 55%, transparent) !important;
}
${s} [data-handoff-spec-badge] {
  background-color: var(--bg-surface-2) !important;
  color: var(--text-secondary) !important;
}
${
  p.compactDensity
    ? `${s} .chat-scroll-pane .prose { letter-spacing: -0.006em; }
${s} .chat-scroll-pane .chat-stream > :not([hidden]) ~ :not([hidden]) { margin-top: 0.65rem; }`
    : ''
}
`;
}

/** Avatar iconPack & shape overrides — injected only in legacy (no-bridge) mode. */
export function buildAvatarIconCss(scopeRoot = 'html'): string {
  const rootSel = scopeRoot;
  const a = '[data-avatar-surface]';
  const all = `${rootSel} ${a}`;
  return `
${rootSel}[data-icon-surface='tinted-duotone'] ${all} {
  background-color: color-mix(in srgb, var(--accent-brand) 12%, var(--bg-surface)) !important;
  color: var(--accent-brand) !important;
  border-color: color-mix(in srgb, var(--accent-brand) 30%, transparent) !important;
  border-width: 1px !important;
}
${rootSel}[data-icon-surface='tinted-duotone'] ${all} svg {
  color: var(--accent-brand) !important;
  fill: currentColor !important;
  fill-opacity: 0.14 !important;
}
${rootSel}[data-icon-surface='mono-hairline'] ${all} {
  background-color: var(--bg-surface-2) !important;
  color: var(--text-primary) !important;
  border-color: var(--border-strong) !important;
  border-width: 1px !important;
}
${rootSel}[data-icon-surface='mono-hairline'] ${all} svg {
  color: var(--text-primary) !important;
  fill: none !important;
}
${rootSel}[data-icon-surface='soft-card'] ${all} {
  background-color: color-mix(in srgb, var(--accent-brand) 8%, var(--bg-surface)) !important;
  color: var(--text-primary) !important;
  border-color: color-mix(in srgb, var(--accent-brand) 22%, var(--border-subtle)) !important;
  border-width: 1px !important;
}
${rootSel}[data-icon-surface='soft-card'] ${all} svg {
  color: var(--accent-brand) !important;
}
${rootSel}[data-icon-surface='circle'] ${all},
${rootSel}[data-icon-shape='circle'] ${all} {
  border-radius: 9999px !important;
}
${rootSel}[data-icon-surface='solid'] ${a}:not([data-avatar-surface='solid']) {
  background-color: var(--accent-brand-fill) !important;
  color: var(--accent-brand-fg) !important;
  border-color: transparent !important;
}
${rootSel}[data-icon-surface='solid'] ${a}:not([data-avatar-surface='solid']) svg {
  color: var(--accent-brand-fg) !important;
  fill: currentColor !important;
  fill-opacity: 0.18 !important;
}
${rootSel}[data-icon-shape='rounded'] ${all}:not([data-avatar-shape='circle']) {
  border-radius: var(--radius-sm) !important;
}
${rootSel}[data-icon-shape='squircle'] ${all}:not([data-avatar-shape='circle']) {
  border-radius: 24% !important;
}
`;
}

/**
 * Conservative, semantics-preserving CSS minifier shared by live <style data-theme-pack-css>
 * and localStorage first-paint boot snapshots (single serialized source of truth).
 * - Preserves `url(...)` tokens verbatim (unquoted or quoted, case-insensitive) without comment/whitespace/brace parsing.
 * - Strips comments outside strings and `url(...)` as zero characters (preserving any surrounding whitespace tokens).
 * - Guards `modeStack` switches and trailing `;` stripping when inside `(...)` or `[...]`.
 * - Recognizes rule-container at-rules (incl. `@scope`, `@starting-style`, `@nest`, `@keyframes`) and keeps unknown block
 *   at-rules conservatively in `rules` mode so descendant selector spaces are never corrupted.
 * - Preserves descendant combinator space before pseudo-classes/elements (e.g. `div :not(pre)`, `.prose :where(...)`).
 * - Preserves spaces around `+`/`-` inside `calc()` / `min()` / `max()` / `clamp()` and around `@media ... and (...)`.
 */
const RULE_CONTAINER_AT_RULES = new Set([
  'media',
  'supports',
  'container',
  'layer',
  'scope',
  'starting-style',
  'document',
  '-moz-document',
  '-webkit-document',
  'nest',
  'keyframes',
  '-webkit-keyframes',
  '-moz-keyframes',
  '-o-keyframes',
]);

const DECL_ONLY_AT_RULES = new Set([
  'font-face',
  'property',
  'counter-style',
  'font-palette-values',
  'position-try',
  'color-profile',
  'view-transition',
]);

export function minifySkinCss(css: string): string {
  const len = css.length;
  let out = '';
  let quote: string | null = null;
  let bracketDepth = 0;
  let parenDepth = 0;
  let pendingSpace = false;
  let prelude = '';
  const modeStack: Array<'rules' | 'decls'> = [];

  const currentMode = (): 'rules' | 'decls' => modeStack[modeStack.length - 1] ?? 'rules';

  const canDropSpaceBetween = (prev: string, next: string, mode: 'rules' | 'decls'): boolean => {
    if (!prev || !next) return true;
    // Preserve attribute selector contents verbatim.
    if (bracketDepth > 0) return false;
    // Only drop spaces around block/statement punctuation outside parens/brackets.
    if (parenDepth === 0 && (next === '{' || next === '}' || next === ';' || prev === '{' || prev === '}' || prev === ';')) {
      return true;
    }
    if (next === ',' || prev === ',') return true;
    if (mode === 'decls') {
      // Only strip spaces around `:` or before `!important` at declaration top-level (not inside calc()/parens).
      if (parenDepth === 0 && (prev === ':' || next === ':' || next === '!')) return true;
      // Drop space right before closing paren (never around + or -).
      if (next === ')') return true;
      return false;
    }
    // Rules/selector mode: NEVER strip space before `:` (descendant combinator before :not/:where/:is/etc.).
    // Also preserve space between `@media ... and (` or `not (` or `or (`.
    if (next === '>' || next === '~' || prev === '>' || prev === '~') return true;
    if (prev === '(' && (next === '>' || next === '~')) return true;
    if (next === ')') return true;
    return false;
  };

  const flushPendingSpace = (nextChar: string): void => {
    if (!pendingSpace) return;
    const prev = out[out.length - 1] ?? '';
    if (!canDropSpaceBetween(prev, nextChar, currentMode())) {
      out += ' ';
      if (currentMode() === 'rules') prelude += ' ';
    }
    pendingSpace = false;
  };

  for (let i = 0; i < len; i += 1) {
    const ch = css[i]!;
    const next = i + 1 < len ? css[i + 1]! : '';

    if (quote) {
      out += ch;
      if (currentMode() === 'rules') prelude += ch;
      if (ch === '\\' && next) {
        out += next;
        if (currentMode() === 'rules') prelude += next;
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }

    // CSS comments outside strings and url(...) strip as zero characters (surrounding whitespace tokens remain intact).
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < len && !(css[i] === '*' && css[i + 1] === '/')) i += 1;
      i += 1;
      continue;
    }

    if (ch === '\\' && next) {
      flushPendingSpace(ch);
      out += ch + next;
      if (currentMode() === 'rules') prelude += ch + next;
      i += 1;
      continue;
    }

    if (/\s/.test(ch)) {
      pendingSpace = true;
      continue;
    }

    // Opaque url(...) token (case-insensitive, valid ident start): copy verbatim until matching unescaped ')'.
    if (
      (ch === 'u' || ch === 'U') &&
      i + 3 < len &&
      css.slice(i, i + 3).toLowerCase() === 'url' &&
      css[i + 3] === '('
    ) {
      const prevRaw = i > 0 ? css[i - 1]! : '';
      if (!prevRaw || (!/[a-zA-Z0-9_-]/.test(prevRaw) && prevRaw !== '\\')) {
        flushPendingSpace(ch);
        let token = css.slice(i, i + 4);
        let j = i + 4;
        let urlQuote: string | null = null;
        while (j < len) {
          const uch = css[j]!;
          const unext = j + 1 < len ? css[j + 1]! : '';
          token += uch;
          if (urlQuote) {
            if (uch === '\\' && unext) {
              token += unext;
              j += 2;
              continue;
            }
            if (uch === urlQuote) urlQuote = null;
            j += 1;
            continue;
          }
          if (uch === '"' || uch === "'") {
            urlQuote = uch;
            j += 1;
            continue;
          }
          if (uch === '\\' && unext) {
            token += unext;
            j += 2;
            continue;
          }
          if (uch === ')') {
            break;
          }
          j += 1;
        }
        out += token;
        if (currentMode() === 'rules') prelude += token;
        i = j;
        continue;
      }
    }

    flushPendingSpace(ch);

    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      if (currentMode() === 'rules') prelude += ch;
      continue;
    }

    if (ch === '[') bracketDepth += 1;
    else if (ch === ']' && bracketDepth > 0) bracketDepth -= 1;
    else if (ch === '(') parenDepth += 1;
    else if (ch === ')' && parenDepth > 0) parenDepth -= 1;

    const inGroup = parenDepth > 0 || bracketDepth > 0;
    if (!inGroup && ch === '{') {
      const trimmed = prelude.trimStart();
      let nextMode: 'rules' | 'decls' = 'decls';
      if (trimmed.startsWith('@')) {
        const atMatch = trimmed.match(/^@([a-zA-Z0-9_-]+)/);
        const atName = atMatch ? atMatch[1]!.toLowerCase() : '';
        if (RULE_CONTAINER_AT_RULES.has(atName) || !DECL_ONLY_AT_RULES.has(atName)) {
          nextMode = 'rules';
        }
      }
      modeStack.push(nextMode);
      prelude = '';
      out += ch;
      continue;
    }

    if (!inGroup && ch === '}') {
      if (out.endsWith(';')) out = out.slice(0, -1);
      modeStack.pop();
      prelude = '';
      out += ch;
      continue;
    }

    if (!inGroup && ch === ';' && currentMode() === 'rules') {
      prelude = '';
    } else if (currentMode() === 'rules') {
      prelude += ch;
    }

    out += ch;
  }

  return out.trim();
}
