export interface PromptBreakdownItem {
  key: string;
  chars: number;
  percent: number;
}

export interface PromptBreakdown {
  totalChars: number;
  items: PromptBreakdownItem[];
}

interface ScannedBlock {
  kind: 'tag' | 'text';
  tag?: string;
  raw: string;
  inner?: string;
}

const KNOWN_INSTRUCTION_SUBTAGS = new Set([
  'identity',
  'thread-role',
  'capabilities',
  'environment',
  'guidelines',
]);

/** Format character count compactly (`950`, `1.2k`, `21.4k`). */
export function formatCompactChars(chars: number): string {
  if (chars < 1000) return String(chars);
  return `${(chars / 1000).toFixed(1)}k`;
}

function matchOpenTagAtLineStart(text: string, pos: number): { tag: string; end: number } | null {
  if (text[pos] !== '<') return null;
  if (pos > 0 && text[pos - 1] !== '\n') return null;
  let i = pos + 1;
  if (i >= text.length) return null;
  const first = text.charCodeAt(i);
  if (first < 97 || first > 122) return null; // a-z
  i += 1;
  while (i < text.length) {
    const ch = text.charCodeAt(i);
    const ok = (ch >= 97 && ch <= 122) || (ch >= 48 && ch <= 57) || ch === 45; // a-z0-9-
    if (!ok) break;
    i += 1;
  }
  if (text[i] !== '>') return null;
  return { tag: text.slice(pos + 1, i), end: i + 1 };
}

function findMatchingCloseTag(text: string, tag: string, from: number): { start: number; end: number } | null {
  const openToken = `<${tag}>`;
  const closeToken = `</${tag}>`;
  let depth = 1;
  let cursor = from;
  while (cursor < text.length) {
    const closeIdx = text.indexOf(closeToken, cursor);
    if (closeIdx === -1) return null;
    const openIdx = text.indexOf(openToken, cursor);
    if (openIdx !== -1 && openIdx < closeIdx) {
      const openEnd = openIdx + openToken.length;
      if (text[openIdx - 1] === '\n') {
        const nextNl = text.indexOf('\n', openEnd);
        const sameLineClose = text.indexOf(closeToken, openEnd);
        if (sameLineClose === -1 || (nextNl !== -1 && sameLineClose > nextNl)) {
          depth += 1;
        }
      }
      cursor = openEnd;
      continue;
    }
    const validPrev = closeIdx === from || text[closeIdx - 1] === '\n';
    const closeEnd = closeIdx + closeToken.length;
    const validNext = closeEnd === text.length || text[closeEnd] === '\n';
    if (validPrev && validNext) {
      depth -= 1;
      if (depth === 0) {
        return { start: closeIdx, end: closeEnd };
      }
    }
    cursor = closeEnd;
  }
  return null;
}

function scanTagBlocks(text: string): ScannedBlock[] {
  const blocks: ScannedBlock[] = [];
  let cursor = 0;
  let textStart = 0;

  while (cursor < text.length) {
    const open = matchOpenTagAtLineStart(text, cursor);
    if (open) {
      const close = findMatchingCloseTag(text, open.tag, open.end);
      if (close) {
        if (cursor > textStart) {
          blocks.push({ kind: 'text', raw: text.slice(textStart, cursor) });
        }
        blocks.push({
          kind: 'tag',
          tag: open.tag,
          raw: text.slice(cursor, close.end),
          inner: text.slice(open.end, close.start),
        });
        cursor = close.end;
        if (cursor < text.length && text[cursor] === '\n') cursor += 1;
        textStart = cursor;
        continue;
      }
    }
    const nextNl = text.indexOf('\n', cursor);
    if (nextNl === -1) break;
    cursor = nextNl + 1;
  }

  if (textStart < text.length) {
    blocks.push({ kind: 'text', raw: text.slice(textStart) });
  }
  return blocks;
}

function addCount(counts: Map<string, number>, key: string, amount: number): void {
  if (amount <= 0) return;
  counts.set(key, (counts.get(key) ?? 0) + amount);
}

function splitIdentityBlock(counts: Map<string, number>, raw: string, inner: string): void {
  const peerHeader = '其他 Bot：\n';
  let peerStart = -1;
  if (inner.startsWith(peerHeader)) {
    peerStart = 0;
  } else {
    const idx = inner.indexOf(`\n${peerHeader}`);
    if (idx !== -1) peerStart = idx + 1;
  }
  if (peerStart === -1) {
    addCount(counts, 'identity', raw.length);
    return;
  }
  const peerSlice = inner.slice(peerStart);
  const peerChars = peerSlice.trimEnd().length;
  addCount(counts, 'peers', peerChars);
  addCount(counts, 'identity', Math.max(0, raw.length - peerChars));
}

function splitEnvironmentBlock(counts: Map<string, number>, raw: string, inner: string): void {
  const subBlocks = scanTagBlocks(inner);
  let remoteChars = 0;
  for (const sub of subBlocks) {
    if (sub.kind === 'tag' && sub.tag === 'remote-environments') {
      remoteChars += sub.raw.length;
    }
  }
  if (remoteChars === 0) {
    addCount(counts, 'environment', raw.length);
    return;
  }
  addCount(counts, 'remote-environments', remoteChars);
  addCount(counts, 'environment', Math.max(0, raw.length - remoteChars));
}

/**
 * Parse a rendered system prompt into section character counts sorted descending.
 * Unpacks `<instructions>` sub-sections (`capabilities`, `guidelines`, `peers`,
 * `remote-environments`, `environment`, `identity`, `thread-role`) so the largest
 * contributors are immediately visible. Unaccounted wrapper tags, inter-block newlines,
 * and trimmed whitespace are assigned to `instructions` (or `other` when no
 * `<instructions>` block is present) so `sum(items.chars) === totalChars`.
 * Returns an empty `items` array when no top-level XML section tags are present.
 */
export function parseSystemPromptBreakdown(systemPrompt: string): PromptBreakdown {
  const totalChars = systemPrompt.length;
  if (totalChars === 0) return { totalChars: 0, items: [] };

  const blocks = scanTagBlocks(systemPrompt);
  const hasTopLevelTag = blocks.some((block) => block.kind === 'tag');
  if (!hasTopLevelTag) {
    return { totalChars, items: [] };
  }

  const counts = new Map<string, number>();
  let hasInstructionsBlock = false;
  for (const block of blocks) {
    if (block.kind === 'text') {
      const trimmedLen = block.raw.trim().length;
      addCount(counts, 'other', trimmedLen);
      continue;
    }
    const tag = block.tag ?? 'other';
    const inner = block.inner ?? '';
    if (tag === 'instructions') {
      hasInstructionsBlock = true;
      const subBlocks = scanTagBlocks(inner);
      let usedKnownSubtag = false;
      let extraInstructionChars = 0;
      for (const sub of subBlocks) {
        if (sub.kind === 'tag' && sub.tag && KNOWN_INSTRUCTION_SUBTAGS.has(sub.tag)) {
          usedKnownSubtag = true;
          if (sub.tag === 'identity') {
            splitIdentityBlock(counts, sub.raw, sub.inner ?? '');
          } else if (sub.tag === 'environment') {
            splitEnvironmentBlock(counts, sub.raw, sub.inner ?? '');
          } else {
            addCount(counts, sub.tag, sub.raw.length);
          }
        } else {
          extraInstructionChars += sub.raw.trim().length;
        }
      }
      if (usedKnownSubtag) {
        addCount(counts, 'instructions', extraInstructionChars);
      } else {
        addCount(counts, 'instructions', block.raw.length);
      }
      continue;
    }
    if (tag === 'peer-bots') {
      addCount(counts, 'peers', block.raw.length);
      continue;
    }
    addCount(counts, tag, block.raw.length);
  }

  let countedChars = 0;
  for (const value of counts.values()) countedChars += value;
  const residual = totalChars - countedChars;
  if (residual > 0) {
    addCount(counts, hasInstructionsBlock ? 'instructions' : 'other', residual);
  }

  const items: PromptBreakdownItem[] = [...counts.entries()]
    .map(([key, chars]) => ({
      key,
      chars,
      percent: totalChars > 0 ? (chars / totalChars) * 100 : 0,
    }))
    .sort((a, b) => b.chars - a.chars || a.key.localeCompare(b.key));

  return { totalChars, items };
}
