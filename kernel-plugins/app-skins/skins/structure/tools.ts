import type { StructureSelectors } from './types';

export function buildToolsCss(sel: StructureSelectors): string {
  const { s, trackLine, l2Row, l2Dot, l2DotTrack, l3Card, kvList, kvRow, l3Code } = sel;
  return `/* ---------- 5. Tool process L1 / L2 / L3 & composer scrollbar ---------- */
${s} textarea#chat-input {
  scrollbar-width: none !important;
  -ms-overflow-style: none !important;
}
${s} textarea#chat-input::-webkit-scrollbar {
  width: 0 !important;
  height: 0 !important;
  display: none !important;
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

`;
}
