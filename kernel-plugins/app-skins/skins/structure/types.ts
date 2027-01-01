/**
 * Shared parameter types and selector builders for the App structural skeleton CSS generator.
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
  l3Bg: string;
  kvBg: string;
  kvRadius: string;
  l3Radius: string;
  cardTopAccent: boolean;
  compactDensity: boolean;
  cardBg: string;
  fontScale: 90 | 100 | 110;
}

export interface StructureSelectors {
  s: string;
  side: string;
  sideSel: (inner: string[]) => string;
  botRow: string;
  botRowActive: string;
  composerBox: string;
  userBubble: string;
  handoffBubble: string;
  mainProse: string;
  l2Row: string;
  l2Dot: string;
  l2DotTrack: string;
  l3Card: string;
  kvList: string;
  kvRow: string;
  l3Code: string;
  trackLine: string;
}

export function resolveStructureParams(params: Partial<SkinStructureParams> = {}): SkinStructureParams {
  return {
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
}

export function buildStructureSelectors(scopeSelector: string): StructureSelectors {
  const s = scopeSelector;
  const side = `${s} [data-sidebar-root]`;
  return {
    s,
    side,
    sideSel: (inner: string[]) => inner.map((i) => `${side} ${i}`).join(', '),
    botRow: `${side} [data-bot-item]`,
    botRowActive: `${side} [data-bot-item][data-active='true']`,
    composerBox: `${s} [data-composer-box]`,
    userBubble: `${s} [data-user-bubble]`,
    handoffBubble: `${s} [data-handoff-bubble=""]`,
    mainProse: `${s} .chat-scroll-pane .prose`,
    l2Row: `${s} [data-tool-step-toggle]`,
    l2Dot: `${s} [data-tool-step-row] > div.relative > span.absolute.rounded-full`,
    l2DotTrack: `${s} .chat-scroll-pane [data-process-group] [data-process-track] span.absolute.rounded-full`,
    l3Card: `${s} [data-tool-panel], ${s} [data-tool-card] > div`,
    kvList: `${s} [data-tool-args-list]`,
    kvRow: `${s} [data-tool-args-list] > div`,
    l3Code: `${s} [data-process-group] div.font-mono.px-2\\.5.py-1\\.5, ${s} [data-process-group] pre.m-0.rounded-\\[var\\(--radius-sm\\)\\]`,
    trackLine: `${s} [data-process-track]`,
  };
}
