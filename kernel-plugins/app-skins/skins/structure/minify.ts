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
${rootSel}[data-icon-surface='frameless'] ${all} {
  background-color: transparent !important;
  color: var(--accent-brand) !important;
  border-color: transparent !important;
  border-width: 0 !important;
  box-shadow: none !important;
}
${rootSel}[data-icon-surface='frameless'] ${all} svg {
  color: var(--accent-brand) !important;
  fill: currentColor !important;
  fill-opacity: 1 !important;
  width: 93% !important;
  height: 93% !important;
}
${rootSel}[data-icon-surface='solid'] ${a}:not([data-avatar-surface='solid']) {
  background-color: var(--accent-brand-fill) !important;
  color: var(--accent-brand-fg) !important;
  border-color: transparent !important;
  box-shadow: 0 1px 2px 0 rgba(0, 0, 0, 0.05), 0 0 0 1px rgba(0, 0, 0, 0.1) !important;
}
${rootSel}[data-icon-surface='solid'] ${a}:not([data-avatar-surface='solid']) svg {
  color: var(--accent-brand-fg) !important;
  fill: currentColor !important;
  fill-opacity: 0.22 !important;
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
