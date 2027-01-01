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
import { buildChromeCss } from './structure/chrome';
import { buildMessagesCss } from './structure/messages';
import { buildAvatarIconCss, minifySkinCss } from './structure/minify';
import { buildSurfacesCss } from './structure/surfaces';
import { buildToolsCss } from './structure/tools';
import {
  buildStructureSelectors,
  resolveStructureParams,
  type SkinStructureParams,
} from './structure/types';

export type { SkinStructureParams };
export { buildAvatarIconCss, minifySkinCss };

export function buildStructureCss(scopeSelector: string, params: Partial<SkinStructureParams> = {}): string {
  const p = resolveStructureParams(params);
  const sel = buildStructureSelectors(scopeSelector);
  return (
    buildChromeCss(sel, p) +
    buildMessagesCss(sel) +
    buildToolsCss(sel) +
    buildSurfacesCss(sel, p)
  );
}
