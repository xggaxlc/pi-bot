/**
 * Shared App structural skeleton CSS — ONE generator for all 8 theme packs.
 * Scoped to `scopeSelector` (e.g. `html[data-theme-preset="imessage"]`).
 *
 * Selector discipline:
 * - New line-D semantic data hooks + legacy v0.44.0 class-structure fallbacks side-by-side.
 * - Never `[class*='border-t']` (would match `border-transparent`); use `.border-t` exact class token.
 * - Never apply 999px to parameter containers (`div.divide-y`, `[data-tool-args-list]`, `<pre>`, panels).
 * - Assistant bubbles ONLY under `.chat-scroll-pane` / `[data-chat-scroll]` (never modal `.chat-stream`).
 * - Motion: this file ONLY sets no motion rules on platform `.animate-*` / `.pibot-collapse` / message rows
 *   (line D's `web/src/styles/chat-motion.css` owns `data-skin-motion` animations). Only color cross-fade on preset switch.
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

  const s = scopeSelector; // e.g. html[data-theme-preset="imessage"]
  const sel = (arr: string[]) => arr.map((x) => `${s} ${x}`).join(', ');
  const darkSel = (arr: string[]) => arr.map((x) => `${s}.dark ${x}`).join(',\n');

  const sidePrefix = `${s} [data-sidebar-root]`;
  const sideLegacyPrefix = `${s} aside[class*='w-[272px]']`;
  const sideSel = (inner: string[]) =>
    inner
      .flatMap((i) => [`${sidePrefix} ${i}`, `${sideLegacyPrefix} ${i}`])
      .join(', ');

  // Legacy SidebarBotRow root: `<div className="group relative w-full flex items-center justify-between rounded-[var(--radius-md)] ...">`
  // Note: canDrag=true also has data-bot-row; canDrag=false has NO data-bot-row. Group header has data-group-header.
  const botRowLegacy =
    "div.group.relative.w-full.flex.items-center.justify-between.rounded-\\[var\\(--radius-md\\)\\]:not([data-group-header])";
  const botRowSelectors = [
    '[data-bot-item]',
    "div[data-drop-bot-id] > div.group",
    botRowLegacy,
  ].map((i) => `${sidePrefix} ${i}, ${sideLegacyPrefix} ${i}`).join(', ');

  const botRowActiveList = [
    "[data-bot-item][data-active='true']",
    "[data-bot-item].bg-\\[var\\(--bg-elevated\\)\\].shadow-xs",
    `${botRowLegacy}.bg-\\[var\\(--bg-elevated\\)\\].shadow-xs`,
  ].flatMap((i) => [`${sidePrefix} ${i}`, `${sideLegacyPrefix} ${i}`]);
  const botRowActiveSelectors = botRowActiveList.join(', ');

  const composerBox = sel([
    '[data-composer-box]',
    "div.relative.flex.flex-col.bg-\\[var\\(--bg-elevated\\)\\]:has(> div > textarea#chat-input)",
    "div.relative.flex.flex-col:has(> div > textarea#chat-input)",
  ]);

  const handoffBoxInner = [
    '[data-handoff-bubble=""]',
    "[data-handoff-delegator] [class*='bg-[var(--bg-user-bubble)]']",
  ];
  const handoffBox = sel(handoffBoxInner);
  const userBubble = sel([
    '[data-user-bubble]',
    ".chat-scroll-pane [class*='bg-[var(--bg-user-bubble)]']",
    "[data-chat-scroll] [class*='bg-[var(--bg-user-bubble)]']",
  ]);

  const mainProseScoped = sel([
    '.chat-scroll-pane .prose',
    '[data-chat-scroll] .prose',
  ]);

  const l1Pill = sel([
    '[data-process-header]:not([data-process-summary])',
    "[data-process-group] > div:first-of-type > button.group\\/step:not([data-process-summary])",
    "[data-process-group] > div:first-of-type > div.inline-flex:not([data-process-summary])",
  ]);

  const l2Row = sel([
    '[data-tool-step-toggle]',
    '[data-tool-step-row] > div.relative > button.flex-1',
    "[data-process-group] button.flex-1:has(> span.truncate)",
    "[data-process-group] div.pl-3 button.w-full",
  ]);
  const l2Hover = sel([
    '[data-tool-step-toggle]:hover',
    '[data-tool-step-row] > div.relative > button.flex-1:hover',
    "[data-process-group] button.flex-1:has(> span.truncate):hover",
    "[data-process-group] div.pl-3 button.w-full:hover",
  ]);

  const l2Dot = sel([
    '[data-tool-step-row] > div.relative > span.absolute.rounded-full',
    "[data-process-group] [data-process-track] span.absolute.rounded-full",
    "[data-process-group] div.border-l span.absolute.rounded-full",
  ]);

  const l2DotTrack = sel([
    '.chat-scroll-pane [data-process-group] [data-process-track] span.absolute.rounded-full',
    '[data-chat-scroll] [data-process-group] [data-process-track] span.absolute.rounded-full',
    '[data-tool-step-row] > div.relative > span.absolute.rounded-full',
  ]);

  const l3Card = sel([
    '[data-tool-panel]',
    "[data-process-group] div.min-w-0.overflow-hidden.bg-\\[var\\(--bg-surface\\)\\]",
    "[data-process-group] div.rounded-\\[var\\(--radius-md\\)\\].border.overflow-hidden.bg-\\[var\\(--bg-surface\\)\\]",
  ]);

  const toolCardBody = sel([
    '[data-tool-card] > div',
    '.chat-scroll-pane div.my-1\\.5.w-full.max-w-2xl > div',
  ]);

  const kvList = sel([
    '[data-tool-args-list]',
    '[data-process-group] div.divide-y',
    '.chat-scroll-pane div.my-1\\.5.w-full.max-w-2xl div.divide-y',
  ]);

  const kvRow = sel([
    '[data-tool-args-list] > div',
    '[data-process-group] div.divide-y > div.px-2\\.5',
    '.chat-scroll-pane div.my-1\\.5.w-full.max-w-2xl div.divide-y > div.px-2\\.5',
  ]);

  const l3Code = sel([
    '[data-process-group] div.font-mono.px-2\\.5.py-1\\.5',
    '[data-process-group] pre.m-0.rounded-\\[var\\(--radius-sm\\)\\]',
    '.chat-scroll-pane div.my-1\\.5.w-full.max-w-2xl div.font-mono.px-2\\.5.py-1\\.5',
    '.chat-scroll-pane div.my-1\\.5.w-full.max-w-2xl pre.m-0.rounded-\\[var\\(--radius-sm\\)\\]',
  ]);

  // Track line: line-D `[data-process-track]` or legacy `div.ml-1.5.pl-3.border-l` inside process group
  const trackLine = sel(['[data-process-track]', "[data-process-group] div.ml-1\\.5.pl-3.border-l"]);
  const trackLineMain = sel(['.chat-scroll-pane [data-process-track]', '.chat-scroll-pane [data-process-group] div.ml-1\\.5.pl-3.border-l']);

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
${s} [data-sidebar-root],
${s} aside[class*='w-[272px]'] {
  background-color: var(--bg-sidebar) !important;
  border-right-color: var(--border-subtle) !important;
  color: var(--text-primary) !important;
}
${
  p.glassSidebar
    ? `${s}[data-skin-glass='on'] [data-sidebar-root],
${s}[data-skin-glass='on'] aside[class*='w-[272px]'] {
  background-color: color-mix(in srgb, var(--bg-sidebar) 90%, transparent) !important;
  backdrop-filter: blur(24px) saturate(170%);
  -webkit-backdrop-filter: blur(24px) saturate(170%);
}`
    : ''
}
${s}[data-skin-glass='off'] [data-sidebar-root],
${s}[data-skin-glass='off'] aside[class*='w-[272px]'] {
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
${sideSel(['input:focus'])} {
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
${sideSel(['[data-group-header]:hover'])} {
  background: var(--bg-hover) !important;
  color: var(--text-primary) !important;
}

${botRowSelectors} {
  border-radius: var(--radius-md) !important;
  border-color: transparent !important;
  box-shadow: none !important;
  margin-bottom: 2px;
  color: var(--text-secondary) !important;
}
${sideSel([
  `${botRowLegacy}:hover`,
  "div.group.w-full.justify-between.rounded-\\[var\\(--radius-md\\)\\][class*='hover:bg']:hover",
  "[data-bot-item]:hover",
])} {
  background: var(--bg-hover) !important;
  color: var(--text-primary) !important;
}
${botRowActiveSelectors} {
  background: var(--pb-side-active-bg) !important;
  color: var(--text-primary) !important;
  border-color: ${p.activeRail ? 'transparent' : 'var(--border-subtle)'} !important;
  box-shadow: ${p.sideActiveShadow} !important;
}
${
  p.activeRail
    ? `${botRowSelectors} { position: relative !important; }
${botRowActiveList.map((x) => `${x}::before`).join(', ')} {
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
${sideSel(['div.p-2\\.5.border-t'])} {
  border-top-color: var(--border-subtle) !important;
  background: transparent !important;
}
${sideSel(['button[data-theme-mode]'])} {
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
${sideSel(['button[data-theme-mode]:hover'])} {
  background: var(--bg-hover) !important;
  color: var(--text-primary) !important;
}
${sideSel(['div.p-2\\.5 button.p-1\\.5'])} {
  height: 30px !important;
  width: 30px !important;
  border-radius: var(--radius-sm) !important;
  display: inline-flex !important;
  align-items: center !important;
  justify-content: center !important;
}

/* Collapsed rail (md:w-[68px]) */
${s} [data-sidebar-root] > div.flex-1.flex-col.items-center button.relative.p-1\\.5,
${s} aside[class*='w-[272px]'] > div.flex-1.flex-col.items-center button.relative.p-1\\.5,
${s} aside.md\\:w-\\[68px\\] button.relative.p-1\\.5 {
  border-radius: var(--radius-md) !important;
  border-color: transparent !important;
  box-shadow: none !important;
}
${s} [data-sidebar-root] > div.flex-1.flex-col.items-center button.bg-\\[var\\(--bg-elevated\\)\\],
${s} aside[class*='w-[272px]'] > div.flex-1.flex-col.items-center button.bg-\\[var\\(--bg-elevated\\)\\],
${s} aside.md\\:w-\\[68px\\] button.bg-\\[var\\(--bg-elevated\\)\\] {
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
${s} [data-handoff-delegator] [data-handoff-bubble=""],
${s} [data-handoff-delegator] > div.bg-\\[var\\(--bg-user-bubble\\)\\],
${s} [data-handoff-delegator] div[class*='bg-[var(--bg-user-bubble)]'],
${s} [data-handoff-bubble=""],
${s} [role='dialog'] [data-handoff-bubble=""] {
  background-color: var(--bg-user-bubble) !important;
  color: var(--text-user-bubble) !important;
  /* Remap text tokens inside user/handoff bubbles so nested MessageRenderer / .prose / links / buttons
     (which use text-[var(--text-primary)] / --text-secondary / --text-muted / --accent-brand) never render dark-on-purple. */
  --text-primary: var(--text-user-bubble);
  --text-secondary: var(--text-user-bubble);
  --text-muted: var(--text-user-bubble);
  --accent-brand: var(--text-user-bubble);
  --accent-brand-fill: var(--text-user-bubble);
  --border-subtle: color-mix(in srgb, var(--text-user-bubble) 22%, transparent);
  border-color: var(--border-user-bubble) !important;
  border-radius: var(--pb-user-bubble-radius) !important;
  border-top-left-radius: var(--pb-user-bubble-radius) !important;
  border-bottom-left-radius: var(--pb-user-bubble-radius) !important;
  border-bottom-right-radius: var(--pb-user-bubble-radius) !important;
  border-top-right-radius: var(--pb-user-bubble-tail) !important;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.06) !important;
}

/* Secondary labels / expand buttons inside user bubble inherit readable user-bubble text color */
${s} [data-handoff-delegator] [data-handoff-bubble=""] button,
${s} [data-handoff-delegator] [data-handoff-bubble=""] button span,
${s} [data-handoff-delegator] div[class*='bg-[var(--bg-user-bubble)]'] button,
${s} [data-handoff-delegator] div[class*='bg-[var(--bg-user-bubble)]'] button span,
${s} [data-user-bubble] button,
${s} [data-user-bubble] button span,
${s} .chat-scroll-pane [class*='bg-[var(--bg-user-bubble)]'] button {
  color: var(--text-user-bubble) !important;
  opacity: 1 !important;
}
${s} [data-handoff-bubble=""] .text-\\[var\\(--accent-brand\\)\\],
${s} [data-handoff-bubble=""] .text-\\[var\\(--text-secondary\\)\\],
${s} [data-handoff-bubble=""] .text-\\[var\\(--text-muted\\)\\] {
  color: var(--text-user-bubble) !important;
}

/* Inline code, blockquote, badges & expand-button strip inside user/handoff bubbles stay on bubble palette */
${handoffBoxInner.map((x) => `${s} ${x} :not(pre) > code`).join(', ')},
${s} [data-user-bubble] :not(pre) > code {
  background-color: transparent !important;
  color: var(--text-user-bubble) !important;
  border: 0 !important;
}
${handoffBoxInner.map((x) => `${s} ${x} blockquote`).join(', ')},
${s} [data-user-bubble] blockquote {
  background-color: transparent !important;
  border-left-color: currentColor !important;
  color: var(--text-user-bubble) !important;
}
${handoffBoxInner.map((x) => `${s} ${x} > div:has(> button[aria-expanded])`).join(', ')},
${handoffBoxInner.map((x) => `${s} ${x} button[aria-expanded]`).join(', ')} {
  background-color: var(--bg-user-bubble) !important;
  position: relative !important;
  z-index: 1 !important;
}

/* Legacy (v0.44.0) fallback: handoff bubble inline elements & prose neutralize via class selector too */
${handoffBox} .prose,
${s} [data-handoff-bubble=""] .prose {
  background: transparent !important;
  background-color: transparent !important;
  padding: 0 !important;
  border: 0 !important;
  box-shadow: none !important;
  border-radius: 0 !important;
  width: auto !important;
  color: var(--text-user-bubble) !important;
}
${handoffBox} .prose :where(p, li, h1, h2, h3, h4, strong, em, ul, ol, span:not([class*="bg-"])) {
  color: var(--text-user-bubble) !important;
}
${handoffBox} .prose > pre {
  background-color: rgba(0, 0, 0, 0.18) !important;
  border-color: color-mix(in srgb, var(--text-user-bubble) 25%, transparent) !important;
  color: var(--text-user-bubble) !important;
}

/* CRITICAL: handoff delegator .prose must NEVER be styled as an assistant bubble (no purple-wraps-white).
   Neutralize inside any user bubble AND any dialog .chat-stream. */
${s} [data-handoff-bubble=""] .prose,
${s} [data-user-bubble] .prose,
${s} .chat-scroll-pane [class*='bg-[var(--bg-user-bubble)]'] .prose,
${s} [role='dialog'] .chat-stream .prose,
${s} [role='dialog'] .prose {
  background: transparent !important;
  background-color: transparent !important;
  padding: 0 !important;
  border: 0 !important;
  box-shadow: none !important;
  border-radius: 0 !important;
  width: auto !important;
  color: inherit !important;
}
${s} [data-handoff-bubble=""] .prose :where(p, li, h1, h2, h3, h4, strong, em, span, ul, ol):not([data-code-block] *) {
  color: inherit !important;
  background: transparent !important;
}
${s} [data-handoff-bubble=""] .prose a {
  color: inherit !important;
  text-decoration: underline !important;
}
${s} [data-handoff-bubble=""] .prose :not(pre) > code {
  background: rgba(128, 128, 128, 0.22) !important;
  color: inherit !important;
  border: 0 !important;
  border-radius: var(--radius-xs) !important;
  padding: 0.1rem 0.32rem !important;
}
${s} [data-handoff-bubble=""] .prose [data-code-block],
${s} [data-handoff-bubble=""] .prose > pre {
  background: var(--bg-code) !important;
  color: var(--text-code) !important;
  border: 1px solid var(--border-code) !important;
  border-radius: var(--radius-md) !important;
  margin: 0.55rem 0 !important;
}
${s} [data-handoff-bubble=""] .prose > pre:has(> [data-code-block]) {
  background: transparent !important;
  border: 0 !important;
  margin: 0 !important;
}
${s} [data-handoff-bubble=""] .prose [data-code-block] pre,
${s} [data-handoff-bubble=""] .prose > pre:not(:has(> [data-code-block])) {
  background: var(--bg-code) !important;
  color: var(--text-code) !important;
  border: 0 !important;
  border-radius: var(--radius-sm) !important;
  padding: 0.7rem 0.85rem !important;
  margin: 0 !important;
}
${s} [data-handoff-bubble=""] .prose [data-code-block] pre code,
${s} [data-handoff-bubble=""] .prose > pre code {
  background: transparent !important;
  color: var(--text-code) !important;
}

/* Assistant bubble mode (main chat scroll container ONLY) */
${s}[data-skin-bubble='on'] .chat-scroll-pane [data-assistant-body] .prose,
${s}[data-skin-bubble='on'] [data-chat-scroll] [data-assistant-body] .prose,
${s}[data-skin-bubble='on'] .chat-scroll-pane [data-chat-entry] > div.flex-1 .prose,
${s}[data-skin-bubble='on'] [data-chat-scroll] [data-chat-entry] > div.flex-1 .prose {
  background: var(--bg-elevated) !important;
  color: var(--text-primary) !important;
  padding: 12px 16px !important;
  border-radius: var(--pb-assistant-bubble-radius) !important;
  border-top-left-radius: var(--pb-assistant-bubble-tail) !important;
  border-top-right-radius: var(--pb-assistant-bubble-radius) !important;
  border-bottom-left-radius: var(--pb-assistant-bubble-radius) !important;
  border-bottom-right-radius: var(--pb-assistant-bubble-radius) !important;
  border: 1px solid var(--border-subtle) !important;
  box-shadow: var(--shadow-xs) !important;
  width: fit-content !important;
  max-width: 100% !important;
  min-width: 0 !important;
  line-height: 1.62 !important;
}

/* Explicit bubble OFF & non-assistant contexts — higher specificity + later order win */
${s}[data-skin-bubble='off'] .chat-scroll-pane [data-assistant-body] .prose,
${s}[data-skin-bubble='off'] [data-chat-scroll] [data-assistant-body] .prose,
${s}[data-skin-bubble='off'] .chat-scroll-pane [data-chat-entry] > div.flex-1 .prose,
${s}[data-skin-bubble='off'] [data-chat-scroll] [data-chat-entry] > div.flex-1 .prose,
${s} [data-handoff-bubble=""] .prose,
${s} [data-user-bubble] .prose,
${s} [class*='bg-[var(--bg-user-bubble)]'] .prose,
${s} [data-decision-surface] .prose,
${s} [data-work-card] .prose,
${s} [data-work-progress] .prose,
${s} [data-swarm-card] .prose,
${s} [data-workspace-card] .prose,
${s} [data-tool-panel] .prose,
${s} [data-process-group] .prose,
${s} [role='dialog'] .prose,
${s} [role='menu'] .prose,
${s} [data-decision-surface][data-decision-surface] .prose,
${s} [data-work-card][data-work-card] .prose {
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
${s} [data-handoff-bubble=""] .prose,
${s} [data-user-bubble] .prose,
${s} [class*='bg-[var(--bg-user-bubble)]'] .prose,
${s}[data-skin-bubble='off'] [data-handoff-bubble=""] .prose {
  color: inherit !important;
}

/* Code blocks, inline code, tables, blockquotes in main chat */
${mainProseScoped
  .split(', ')
  .map((x) => `${x} :not(pre) > code`)
  .join(',\n')} {
  background: var(--bg-surface-2) !important;
  color: var(--text-primary) !important;
  border: 1px solid var(--border-subtle) !important;
  border-radius: var(--radius-xs) !important;
  padding: 0.12rem 0.34rem !important;
}
${mainProseScoped
  .split(', ')
  .map((x) => `${x} [data-code-block]`)
  .join(',\n')} {
  border-radius: var(--radius-md) !important;
  border: 1px solid var(--border-code) !important;
  background: var(--bg-code) !important;
  color: var(--text-code) !important;
  overflow: hidden !important;
}
${mainProseScoped
  .split(', ')
  .map((x) => `${x} > pre`)
  .join(',\n')} {
  border-radius: var(--radius-md) !important;
  background: var(--bg-code) !important;
  color: var(--text-code) !important;
}
${mainProseScoped
  .split(', ')
  .map((x) => `${x} > pre:has(> [data-code-block])`)
  .join(',\n')} {
  background: transparent !important;
  margin: 0 !important;
  border: 0 !important;
  padding: 0 !important;
}
${mainProseScoped
  .split(', ')
  .map((x) => `${x} blockquote`)
  .join(',\n')} {
  border-left: 2.5px solid var(--accent-brand) !important;
  background: var(--bg-surface-2) !important;
  border-radius: 0 var(--radius-sm) var(--radius-sm) 0 !important;
  padding: 6px 12px !important;
  color: var(--text-secondary) !important;
}
${mainProseScoped
  .split(', ')
  .map((x) => `${x} div:has(> div > table), ${x} div[class*='overflow-hidden']:has(table)`)
  .join(',\n')} {
  border-radius: var(--radius-md) !important;
  border: 1px solid var(--border-subtle) !important;
  background: var(--bg-surface) !important;
  max-width: 100% !important;
}
${mainProseScoped
  .split(', ')
  .map((x) => `${x} th`)
  .join(',\n')} {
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
  /* Narrow the huge pl-11 left-column offsets (44px) across process groups & cards */
  ${s} .chat-scroll-pane .chat-stream .pl-11,
  ${s} [data-chat-scroll] [data-chat-stream] .pl-11,
  ${s} .chat-scroll-pane [data-process-group].pl-11 {
    padding-left: 4px !important;
  }
  ${s} .chat-scroll-pane [data-process-group] {
    padding-right: 0 !important;
  }
  ${trackLineMain} {
    margin-left: 2px !important;
    padding-left: 10px !important;
    max-width: 100% !important;
  }
  /* User bubble max width 88% on phones */
  ${s} .chat-scroll-pane [data-user-bubble],
  ${s} .chat-scroll-pane div.max-w-\\[min\\(85\\%\\,600px\\)\\] {
    max-width: 88% !important;
  }
}

/* Mobile full-width mode: data-skin-mobile-full='1' (default ON for all 8 themes).
   Hides assistant avatar (line-D hook + legacy mt-0.5 wrapper in MessageBubbleRow / LiveBubble / ProcessStepGroup turnHeader),
   removes ml-9 / pl-11 continuation indents and gaps so streaming & settled bodies share the EXACT same left edge and width. */
@media (max-width: 767px) {
  ${s}[data-skin-mobile-full='1'] [data-assistant-avatar],
  ${s}[data-skin-mobile-full='1'] .chat-scroll-pane .msg-row-hover > div.mt-0\\.5.shrink-0,
  ${s}[data-skin-mobile-full='1'] [data-chat-scroll] .msg-row-hover > div.mt-0\\.5.shrink-0,
  ${s}[data-skin-mobile-full='1'] .chat-scroll-pane div.flex.items-start.gap-3 > div.mt-0\\.5.select-none.shrink-0,
  ${s}[data-skin-mobile-full='1'] [data-chat-scroll] div.flex.items-start.gap-3 > div.mt-0\\.5.select-none.shrink-0 {
    display: none !important;
  }

  ${s}[data-skin-mobile-full='1'] [data-assistant-row],
  ${s}[data-skin-mobile-full='1'] .chat-scroll-pane .msg-row-hover,
  ${s}[data-skin-mobile-full='1'] [data-chat-scroll] .msg-row-hover,
  ${s}[data-skin-mobile-full='1'] [data-live-bubble],
  ${s}[data-skin-mobile-full='1'] .chat-scroll-pane div.flex.items-start.gap-3:has(> div.mt-0\\.5.select-none.shrink-0),
  ${s}[data-skin-mobile-full='1'] [data-chat-scroll] div.flex.items-start.gap-3:has(> div.mt-0\\.5.select-none.shrink-0),
  ${s}[data-skin-mobile-full='1'] [data-live-bubble] div.flex.items-start.py-0\\.5.pl-11,
  ${s}[data-skin-mobile-full='1'] [data-live-bubble] div.flex.items-start.py-1.gap-3 {
    margin-left: 0 !important;
    margin-right: 0 !important;
    padding-left: 0 !important;
    padding-right: 0 !important;
    gap: 0 !important;
  }

  ${s}[data-skin-mobile-full='1'] .chat-scroll-pane .ml-9:not(button):not([data-process-group]),
  ${s}[data-skin-mobile-full='1'] [data-chat-scroll] .ml-9:not(button):not([data-process-group]) {
    margin-left: 0 !important;
  }

  /* Process group inside assistant row when avatar hidden: outer pl-11 already 4px above; align flush with body text */
  ${s}[data-skin-mobile-full='1'] .chat-scroll-pane .chat-stream [data-process-group].pl-11,
  ${s}[data-skin-mobile-full='1'] [data-chat-scroll] [data-process-group] {
    padding-left: 0 !important;
    margin-left: 0 !important;
  }
  ${s}[data-skin-mobile-full='1'] .chat-scroll-pane [data-process-group] [data-process-track],
  ${s}[data-skin-mobile-full='1'] [data-chat-scroll] [data-process-track] {
    margin-left: 2px !important;
    padding-left: 10px !important;
  }
}

/* When mobileFullWidth is OFF: keep avatar, only slightly tighter 32px continuation indent */
@media (max-width: 767px) {
  ${s}[data-skin-mobile-full='0'] .chat-scroll-pane [data-assistant-row].ml-9,
  ${s}[data-skin-mobile-full='0'] .chat-scroll-pane [data-turn-continuation='true'].ml-9 {
    margin-left: 32px !important;
  }
}

${s}[data-skin-font-scale='90'] .chat-scroll-pane .prose,
${s}[data-skin-font-scale='90'] [data-chat-scroll] .prose {
  font-size: 0.875rem !important;
  line-height: 1.6 !important;
}
${s}[data-skin-font-scale='110'] .chat-scroll-pane .prose,
${s}[data-skin-font-scale='110'] [data-chat-scroll] .prose {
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
${l1Pill
  .split(', ')
  .map((x) => `${x}:hover`)
  .join(',\n')} {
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
${l2Hover} {
  background: var(--bg-hover) !important;
}
${s} [data-process-group] .pibot-collapse-inner .min-w-0.pl-3 > div.relative > button.h-6 {
  background: transparent !important;
  border-radius: var(--radius-xs) !important;
}
${l2Dot} {
  width: 6px !important;
  height: 6px !important;
  left: -27.5px !important;
  border-width: 1px !important;
  border-color: var(--bg-surface) !important;
  box-sizing: border-box !important;
}
/* Dot centers sit on the track's left border center:
   cssLeft = -(trackPaddingLeft + rowPaddingLeft + dotWidth/2 + trackBorderLeftWidth/2).
   Desktop track pl=12px, row pl-3=12px, dot=6px, track border=1px -> -(12+12+3+0.5) = -27.5px.
   Mobile track pl=10px (both mobileFullWidth on & off), row pl-3=12px -> -(10+12+3+0.5) = -25.5px.
   High-specificity selectors placed after Section 4 media queries so mobile is never overridden. */
${l2DotTrack} {
  left: -27.5px !important;
}
@media (max-width: 767px) {
  ${l2DotTrack} {
    left: -25.5px !important;
  }
}

${l3Card},
${toolCardBody} {
  border-radius: var(--pb-l3-radius) !important;
  border: 1px solid var(--border-subtle) !important;
  background: var(--pb-l3-bg) !important;
  box-shadow: var(--shadow-xs) !important;
  overflow: hidden !important;
}
${sel(['[data-tool-panel] > div:first-child', '[data-process-group] div.min-w-0.overflow-hidden.bg-\\[var\\(--bg-surface\\)\\] > div:first-child'])} {
  background: color-mix(in srgb, var(--pb-kv-bg) 45%, var(--pb-l3-bg)) !important;
  border-bottom-color: var(--border-subtle) !important;
  padding: 6px 11px !important;
}
${s} [data-tool-panel] > div.bg-\\[color-mix\\(in_srgb\\,var\\(--bg-surface-2\\)_42\\%\\,var\\(--bg-surface\\)\\)\\],
${s} [data-process-group] div.bg-\\[color-mix\\(in_srgb\\,var\\(--bg-surface-2\\)_42\\%\\,var\\(--bg-surface\\)\\)\\] {
  background: var(--pb-l3-bg) !important;
  border-bottom-color: var(--border-subtle) !important;
}
${s} [data-tool-panel] > div.px-3.py-2.bg-\\[var\\(--bg-surface\\)\\],
${s} [data-process-group] div.px-3.py-2.bg-\\[var\\(--bg-surface\\)\\] {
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
${kvRow.split(', ').map((x) => `${x} > span:first-child`).join(', ')} {
  min-width: 56px !important;
  font-size: 11px !important;
  color: var(--text-muted) !important;
}
${kvRow.split(', ').map((x) => `${x} > span.min-w-0`).join(', ')} {
  color: var(--text-primary) !important;
}
${kvRow
  .split(', ')
  .map((x) => `${x}:first-child`)
  .join(',\n')} {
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
  background-color: rgba(120, 120, 128, 0.11) !important;
  border-color: transparent !important;
  color: var(--text-secondary) !important;
  border-radius: var(--radius-xs) !important;
  font-size: 10.5px !important;
  padding: 3px 7px !important;
  line-height: 1.2 !important;
  box-shadow: none !important;
}
${darkSel(["[data-ext-footer-badge='perf-metrics']"])} {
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
${composerBox
  .split(', ')
  .map((x) => `${x}:focus-within`)
  .join(',\n')} {
  border-color: var(--accent-brand) !important;
  box-shadow: 0 0 0 3px var(--accent-brand-soft), var(--shadow-sm) !important;
}
${s} #chat-input {
  background: transparent !important;
  border: none !important;
  box-shadow: none !important;
  outline: none !important;
}
${sel([
  '[data-composer-toolbar]',
  'div.relative.flex.flex-col:has(> div > textarea#chat-input) div.mt-1.border-t',
  'div.relative.flex.flex-col:has(> div > textarea#chat-input) div.pt-1\\.5.border-t',
])} {
  border-top: ${p.composerToolbarBorder} !important;
  border-top-color: ${p.composerToolbarBorder === 'transparent' ? 'transparent' : 'var(--border-subtle)'} !important;
  padding-top: 4px !important;
  margin-top: 2px !important;
}
/* Composer action pills: only target the right-hand action group, never the model selector on the left. */
${sel([
  '[data-composer-toolbar] > div.flex-shrink-0 button.rounded-full:not(:disabled)',
  '[data-composer-box] div.mt-1.border-t > div.flex-shrink-0 button.rounded-full:not(:disabled)',
])} {
  background: var(--accent-brand-fill) !important;
  color: var(--accent-brand-fg) !important;
  border-radius: 999px !important;
}
${sel([
  '[data-composer-toolbar] > div.flex-shrink-0 button.rounded-full:disabled',
  '[data-composer-box] div.mt-1.border-t > div.flex-shrink-0 button.rounded-full:disabled',
])} {
  background: var(--bg-surface-2) !important;
  color: var(--text-muted) !important;
  opacity: 1 !important;
  border-radius: 999px !important;
}
${sel([
  '[data-composer-toolbar] > div.flex.items-center.gap-1\\.5 > button.rounded-full',
  '[data-composer-box] div.mt-1.border-t > div.flex.items-center.gap-1\\.5 > button.rounded-full',
])} {
  background: var(--bg-surface-2) !important;
  background-color: var(--bg-surface-2) !important;
  color: var(--text-secondary) !important;
  border: 1px solid var(--border-subtle) !important;
  border-radius: 999px !important;
  box-shadow: none !important;
}
${sel([
  '[data-composer-toolbar] > div.flex.items-center.gap-1\\.5 > button.rounded-full:hover',
  '[data-composer-box] div.mt-1.border-t > div.flex.items-center.gap-1\\.5 > button.rounded-full:hover',
])} {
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
  background-color: var(--bg-tooltip) !important;
  color: var(--text-tooltip) !important;
  border-radius: var(--radius-sm) !important;
  box-shadow: var(--shadow-md) !important;
}

${s} [data-ui^='vscode-open-'],
${s} .animate-toast-in[role='status'],
${s} .animate-toast-in[role='alert'],
${s} .fixed.bottom-4[role='status'],
${s} .fixed.bottom-4[role='alert'] {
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

${s} [data-inspector-panel],
${s} aside[style*='--inspector-w'] {
  background-color: var(--bg-sidebar) !important;
  border-left-color: var(--border-subtle) !important;
  color: var(--text-primary) !important;
}
${s} aside[style*='--inspector-w'] .bg-\\[var\\(--bg-elevated\\)\\],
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

/** Avatar iconPack & shape overrides — injected once via plugin stylesheet (panel.css side) or appended per active pack. */
export function buildAvatarIconCss(scopeRoot = 'html'): string {
  // `scopeRoot` is the root scope attribute chain on <html> (e.g. 'html[data-theme-preset="x"]' or 'html')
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

export function minifySkinCss(css: string): string {
  return css
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\s+/g, ' ')
    .replace(/\s*([{}:;,>+~])\s*/g, '$1')
    .replace(/;}/g, '}')
    .replace(/html\[data-theme-preset=/g, ':root[data-theme-preset=')
    .trim();
}

/**
 * First-paint critical CSS subset — deliberately compact (target <20KB).
 * Platform SKIN_BOOT_CSS_MAX_BYTES = 24KB; `index.html` inline boot script injects this before React mounts.
 * Scope uses `[data-theme-preset="<id>"]` (without `html`) since index.html sets that attribute synchronously.
 * Includes the bubble / L1-L2-L3 / handoff-delegator / composer / sidebar critical rules; full long-tail rules
 * (dialogs, menus, tooltips, forms, inspector) live in `pack.css` and apply the moment the bundle registers packs.
 */
export function buildBootCriticalCss(presetId: string, params: Partial<SkinStructureParams> = {}): string {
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
  const s = `[data-theme-preset="${presetId}"]`;
  const r = (sel: string, body: string) => `${s} ${sel}{${body.replace(/\s+/g, ' ').replace(/:\s/g, ':').replace(/;\s/g, ';')}}`;
  const side = '[data-sidebar-root],aside[class*="w-[272px]"]';
  const sub = (inner: string) => inner.split(',').map((x) => `${side} ${x.trim()}`).map((x) => `${s} ${x}`).join(',');
  const chat = '.chat-scroll-pane,[data-chat-scroll]';
  const proseSel = `${chat.split(',').map((c) => `${s} ${c} .prose`).join(',')}`;

  const parts = [
    r('', `--pb-composer-radius:${p.composerRadius};--pb-user-bubble-radius:${p.userBubbleRadius};--pb-user-bubble-tail:${p.userBubbleTail};--pb-assistant-bubble-radius:${p.assistantBubbleRadius};--pb-assistant-bubble-tail:${p.assistantBubbleTail};--pb-l1-bg:${p.l1Bg};--pb-l1-bg-hover:${p.l1HoverBg};--pb-l3-bg:${p.l3Bg};--pb-kv-bg:${p.kvBg};--pb-kv-radius:${p.kvRadius};--pb-l3-radius:${p.l3Radius};--pb-side-active-bg:${p.sideActiveBg};--pb-side-active-shadow:${p.sideActiveShadow};--pb-search-bg:${p.searchBg}`),
    `${side.split(',').map((c) => `${s} ${c}`).join(',')}{${`background:${p.glassSidebar ? 'color-mix(in srgb,var(--bg-sidebar) 84%,transparent)' : 'var(--bg-sidebar)'} !important;border-color:var(--border-subtle)!important;box-shadow:none!important`.replace(/:/g, ':')}}`,
    p.glassSidebar ? sub('') .split(',') .slice(0, 1).map(() => `${s} [data-sidebar-root][data-skin-glass='on'],${s} aside[class*='w-[272px]']{backdrop-filter:blur(20px) saturate(180%);-webkit-backdrop-filter:blur(20px) saturate(180%)}`).join('') : '',
    `${sub('input[type="text"],input[type="search"],input:not([type="checkbox"]):not([type="radio"])')}{border-radius:var(--radius-md)!important;background:var(--pb-search-bg)!important;border:1px solid transparent!important;box-shadow:none!important;color:var(--text-primary)!important}`,
    `${sub('[data-group-header],[data-group-root],[data-drop-group-id]')}{border-top:0!important;background:transparent!important;box-shadow:none!important}`,
    `${sub('[data-group-header]')}{border-radius:var(--radius-sm)!important;padding:5px 8px!important;margin:8px 4px 3px!important;font-size:11px!important;font-weight:600!important;color:var(--text-muted)!important}`,
    `${sub('div.group.w-full.rounded-\\[var\\(--radius-md\\)\\]:not([data-group-header]),[data-bot-item]')}{border-radius:var(--radius-md)!important;color:var(--text-secondary)!important}`,
    `${sub('div.group.w-full.rounded-\\[var\\(--radius-md\\)\\][class*="bg-[var(--bg-elevated)]"],[data-bot-item][data-active="true"]')}{background:var(--pb-side-active-bg)!important;color:var(--text-primary)!important;border-color:${p.activeRail ? 'transparent' : 'var(--border-subtle)'}!important;box-shadow:var(--pb-side-active-shadow)!important}`,
    // User bubble
    `${s} [data-user-bubble],${s} [data-user-bubble] .prose,${s} [class*="bg-[var(--bg-user-bubble)]"],${s} [data-handoff-bubble=""]{background-color:var(--bg-user-bubble)!important;color:var(--text-user-bubble)!important;--text-primary:var(--text-user-bubble);--text-secondary:var(--text-user-bubble);--text-muted:var(--text-user-bubble);border-radius:var(--pb-user-bubble-radius)!important;border-top-left-radius:var(--pb-user-bubble-radius)!important;border-bottom-left-radius:var(--pb-user-bubble-radius)!important;border-bottom-right-radius:var(--pb-user-bubble-radius)!important;border-top-right-radius:var(--pb-user-bubble-tail)!important}`,
    // Assistant bubble (on) + off neutral
    `${s}[data-skin-bubble="on"] .chat-scroll-pane [data-assistant-body] .prose,${s}[data-skin-bubble="on"] [data-chat-scroll] [data-assistant-body] .prose,${s}[data-skin-bubble="on"] .chat-scroll-pane [data-chat-entry] > div.flex-1 .prose,${s}[data-skin-bubble="on"] [data-chat-scroll] [data-chat-entry] > div.flex-1 .prose{background:var(--bg-elevated)!important;color:var(--text-primary)!important;padding:12px 16px!important;border-radius:var(--pb-assistant-bubble-radius)!important;border-top-left-radius:var(--pb-assistant-bubble-tail)!important;border:1px solid var(--border-subtle)!important;box-shadow:var(--shadow-xs)!important;width:fit-content!important;max-width:100%!important;line-height:1.62!important}`,
    `${s}[data-skin-bubble="off"] .chat-scroll-pane .chat-stream .prose,${s}[data-skin-bubble="off"] [data-chat-scroll] .prose{background:transparent!important;padding:0!important;border:0!important;box-shadow:none!important;width:auto!important;max-width:100%!important;color:var(--text-primary)!important}`,
    // Delegator & dialog neutralize (critical — prevent purple-wraps-white on first paint too)
    `${s} [data-handoff-bubble=""] .prose,${s} [data-user-bubble] .prose,${s} [data-decision-surface] .prose,${s} [data-work-card] .prose,${s} [role="dialog"] .prose{background:transparent!important;background-color:transparent!important;padding:0!important;border:0!important;box-shadow:none!important;border-radius:0!important;width:auto!important;color:var(--text-primary)!important}${s} [data-handoff-bubble=""] .prose,${s} [data-handoff-bubble=""] .prose,${s} [data-user-bubble] .prose{color:var(--text-user-bubble)!important}`,
    `${s} [class*="bg-[var(--bg-user-bubble)]"] :not(pre)>code{background:transparent!important;color:var(--text-user-bubble)!important}` +
    `${s} [data-handoff-bubble=""] button,${s} [data-handoff-bubble=""] button,${s} [data-user-bubble] button,${s} [data-handoff-bubble=""] span{color:var(--text-user-bubble)!important;opacity:1!important}`,
    // L1 pill, L2 transparent rows, L3 cards & kv (never 999px)
    `${s} [data-process-header]:not([data-process-summary]),${s} [data-process-group]>div:first-of-type>button.group\/step:not([data-process-summary]){border-radius:999px!important;padding:4px 11px!important;background:var(--pb-l1-bg)!important;border:1px solid transparent!important;box-shadow:none!important;font-size:11.5px!important;color:var(--text-secondary)!important;max-width:100%!important}`,
    `${s} [data-tool-step-toggle],${s} [data-tool-step-row]>div.relative>button.flex-1,${s} [data-process-group] button.flex-1:has(>span.truncate){background:transparent!important;border:0!important;border-radius:var(--radius-sm)!important;box-shadow:none!important;padding:4px 6px!important}`,
    `${s} [data-process-track]{border-left-color:color-mix(in srgb,var(--text-muted) 42%,transparent)!important}${s} [data-process-group] [data-process-track] span.absolute.rounded-full{width:6px!important;height:6px!important;left:-27.5px!important;border-width:1px!important;border-color:var(--bg-surface)!important;box-sizing:border-box!important}`,
    `${s} [data-tool-panel],${s} [data-tool-card]>div,${s} [data-process-group] div.rounded-\\[var\\(--radius-md\\)\\].border.overflow-hidden{border-radius:var(--pb-l3-radius)!important;background:var(--pb-l3-bg)!important;border:1px solid var(--border-subtle)!important;overflow:hidden!important}`,
    `${s} [data-tool-args-list],${s} [data-process-group] div.divide-y,${s} [data-process-group] pre{border-radius:var(--pb-kv-radius)!important;background:var(--pb-kv-bg)!important}`,
    `${s} [data-step-detail-body] [data-tool-args-list]{border-radius:var(--radius-sm)!important;background:var(--bg-surface)!important;border:1px solid var(--border-subtle)!important}`,
    // Composer
    `${s} [data-composer-box],${s} div.relative.flex.flex-col:has(>div>textarea#chat-input){border-radius:var(--pb-composer-radius)!important;background:var(--bg-elevated)!important;border:1px solid var(--border-subtle)!important;box-shadow:var(--shadow-sm)!important}`,
    `${s} textarea#chat-input{scrollbar-width:none!important;background:transparent!important;border:0!important;box-shadow:none!important}`,
    // Decision card
    `${s} [data-decision-surface]{border-radius:var(--radius-lg)!important;background-color:${p.cardBg}!important;border-color:var(--border-subtle)!important;box-shadow:var(--shadow-xs)!important}`,
    ...(p.cardTopAccent ? [`${s} [data-decision-surface]{border-top:2px solid var(--accent-brand)!important}`] : []),
    // Mobile full-width
    `@media (max-width:767px){${s}[data-skin-mobile-full="1"] [data-assistant-avatar],${s}[data-skin-mobile-full="1"] .msg-row-hover>div.mt-0\\.5.shrink-0{display:none!important}${s}[data-skin-mobile-full="1"] [data-assistant-row],${s}[data-skin-mobile-full="1"] .msg-row-hover{margin-left:0!important;padding-left:0!important;gap:0!important}}@media (max-width:767px){${s} [data-process-track]{margin-left:2px!important;padding-left:10px!important}${s} [data-process-group] [data-process-track] span.absolute.rounded-full{left:-25.5px!important}}`,
  ].filter(Boolean);

  return minifySkinCss(parts.join(''));
}
