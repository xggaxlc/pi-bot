import type { SkinStructureParams, StructureSelectors } from './types';

export function buildSurfacesCss(sel: StructureSelectors, p: SkinStructureParams): string {
  const { s, composerBox } = sel;
  return `/* ---------- 7. Composer ---------- */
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
@media (max-width: 639.9px) {
  ${s} [role='dialog'][data-mobile-sheet='true'] {
    border-bottom-left-radius: 0 !important;
    border-bottom-right-radius: 0 !important;
  }
  ${s} [role='dialog'][data-mobile-fullscreen='true'] {
    border-radius: 0 !important;
  }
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
