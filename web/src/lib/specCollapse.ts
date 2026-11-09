import type { ThreadEntry } from '../types';

/**
 * Height the Spec body is clamped to while collapsed (px).
 *
 * `line-clamp-6` was the previous attempt and it never applied: the body is markdown, so its content is **block**
 * elements (`div.prose` / `p` / `pre`), and a `-webkit-line-clamp` box only counts *line boxes* of inline content.
 * Chromium blockifies such a box (measured: computed `display: flow-root`, `-webkit-line-clamp: 6` inert) and the
 * collapsed height came out exactly as tall as the expanded one (541.3px vs 541.3px, delta 0 — D124). A real
 * `max-height` does not care what is inside.
 *
 * ~8 lines at `text-xs` + `leading-relaxed`, so a short spec keeps a reasonable preview and a long one is visibly cut.
 */
export const SPEC_COLLAPSED_MAX_PX = 160;

/**
 * Whether the「展开查看完整目标」toggle should be rendered.
 *
 * - `true` — the collapsed body is taller than the clamp, so the toggle actually reveals something.
 * - `false` — nothing is hidden; a toggle here is the bug the user reported (it changed only its own label).
 * - `null` — not measured yet (first paint, no layout, `ResizeObserver` unavailable). Show the toggle: an extra click
 *   is a smaller sin than hiding content behind a control that is missing. The character-count heuristic
 *   (`spec.length > 280`) is gone — it decides on length, which has nothing to do with the rendered height.
 */
export function specToggleVisible(overflows: boolean | null): boolean {
  return overflows !== false;
}
