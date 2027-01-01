import type { StructureSelectors } from './types';

export function buildMessagesCss(sel: StructureSelectors): string {
  const { s, userBubble, handoffBubble, mainProse } = sel;
  return `/* ---------- 3. User bubbles, handoff delegator, assistant bubbles ---------- */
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

`;
}
