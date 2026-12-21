import type { BotConfig } from '../../types';

const MENTION_SKIP_NODE_TYPES = new Set([
  'code',
  'inlineCode',
  'link',
  'linkReference',
  'image',
  'imageReference',
  'html',
  'definition',
  'botMention',
]);

interface MdastNodeLike {
  type: string;
  value?: string;
  children?: MdastNodeLike[];
  data?: {
    hName?: string;
    hProperties?: Record<string, string>;
  };
}

interface CompiledBotMentionMatcher {
  byName: Map<string, BotConfig>;
  pattern: RegExp;
}

function splitMdastBotMentions(node: MdastNodeLike, matcher: CompiledBotMentionMatcher): void {
  if (!Array.isArray(node.children) || MENTION_SKIP_NODE_TYPES.has(node.type)) return;
  let changed = false;
  const nextChildren: MdastNodeLike[] = [];
  for (const child of node.children) {
    if (child.type === 'text' && typeof child.value === 'string') {
      const segments = splitWithMatcher(child.value, matcher);
      if (segments.length === 1 && segments[0]?.type === 'text') {
        nextChildren.push(child);
        continue;
      }
      changed = true;
      for (const seg of segments) {
        if (seg.type === 'mention') {
          nextChildren.push({
            type: 'botMention',
            data: {
              hName: 'span',
              hProperties: { 'data-bot-mention-id': seg.bot.id },
            },
            children: [{ type: 'text', value: seg.raw }],
          });
        } else {
          nextChildren.push({ type: 'text', value: seg.text });
        }
      }
      continue;
    }
    splitMdastBotMentions(child, matcher);
    nextChildren.push(child);
  }
  if (changed) {
    node.children = nextChildren;
  }
}

/**
 * Remark plugin that splits plain-text bot mentions into synthetic span nodes so react-markdown v9
 * can render clickable pills via `components.span`. Runs after `remarkGfm`, so autolinks and emails
 * are already `link` nodes and skipped alongside code, images, and link labels.
 */
export function createBotMentionRemarkPlugin(allBots: readonly BotConfig[]) {
  const matcher = compileBotMentionMatcher(allBots);
  return () => (tree: MdastNodeLike) => {
    if (!matcher) return;
    splitMdastBotMentions(tree, matcher);
  };
}

export type BotMentionSegment =
  | { type: 'text'; text: string }
  | { type: 'mention'; bot: BotConfig; raw: string };

const ASCII_WORD_RE = /[A-Za-z0-9_]/;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function compileBotMentionMatcher(allBots: readonly BotConfig[]): CompiledBotMentionMatcher | null {
  if (!allBots.length) return null;
  const byName = new Map<string, BotConfig>();
  const sorted = [...allBots]
    .filter((bot) => bot.name.trim().length > 0)
    .sort((a, b) => b.name.length - a.name.length);
  const escapedNames: string[] = [];
  for (const bot of sorted) {
    const key = bot.name.toLowerCase();
    if (byName.has(key)) continue;
    byName.set(key, bot);
    escapedNames.push(escapeRegExp(bot.name));
  }
  if (!escapedNames.length) return null;
  return {
    byName,
    pattern: new RegExp(`@?(?:${escapedNames.join('|')})`, 'gi'),
  };
}

function splitWithMatcher(text: string, matcher: CompiledBotMentionMatcher): BotMentionSegment[] {
  if (!text) return [{ type: 'text', text }];
  const { byName, pattern } = matcher;
  pattern.lastIndex = 0;
  const segments: BotMentionSegment[] = [];
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    const raw = match[0];
    const start = match.index;
    const end = start + raw.length;
    const firstChar = raw[0] ?? '';
    const lastChar = raw[raw.length - 1] ?? '';
    if ((firstChar === '@' || ASCII_WORD_RE.test(firstChar)) && start > 0 && ASCII_WORD_RE.test(text[start - 1]!)) {
      continue;
    }
    if (ASCII_WORD_RE.test(lastChar) && end < text.length && ASCII_WORD_RE.test(text[end]!)) {
      continue;
    }
    const lookup = raw.startsWith('@') ? raw.slice(1).toLowerCase() : raw.toLowerCase();
    const bot = byName.get(lookup);
    if (!bot) continue;
    if (start > cursor) {
      segments.push({ type: 'text', text: text.slice(cursor, start) });
    }
    segments.push({ type: 'mention', bot, raw });
    cursor = end;
  }
  if (segments.length === 0) return [{ type: 'text', text }];
  if (cursor < text.length) {
    segments.push({ type: 'text', text: text.slice(cursor) });
  }
  return segments;
}

/**
 * Splits a text node into plain text and matched bot mentions using one escaped, length-sorted regex.
 * ASCII word-boundary guards avoid false positives like `ai` inside `email` or `@bot` inside `foo@bot.com`,
 * while still matching CJK-adjacent mentions (`问@助手`) and names containing regex metacharacters (`C++`).
 */
export function splitBotMentions(text: string, allBots: readonly BotConfig[]): BotMentionSegment[] {
  if (!text) return [{ type: 'text', text }];
  const matcher = compileBotMentionMatcher(allBots);
  return matcher ? splitWithMatcher(text, matcher) : [{ type: 'text', text }];
}
