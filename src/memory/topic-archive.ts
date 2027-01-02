/**
 * Archive blocks inside L3 topic files (`archive_to_topic`).
 *
 * A topic file is a leading `# 标题` followed by archive blocks joined by `\n\n---\n\n`. Callers (background
 * consolidation and distillation) must decide "does the topic already hold this content?" on **whole blocks**:
 * a substring check treated a longer block (`- 超时设为 3 秒时发生误报，应设为 30 秒`) as already holding a
 * shorter fact (`- 超时设为 3 秒`), skipped the topic write, and then deleted the only complete copy from L1
 * (#1290).
 */

/** Separator written between archive blocks. */
export const TOPIC_BLOCK_SEPARATOR = '\n\n---\n\n';

/** Block body: leading `# 标题` (first block only) stripped, surrounding whitespace trimmed. */
function blockBody(block: string): string {
  return block.replace(/^#\s+[^\n]+\n+/, '').trim();
}

/**
 * Whether `topicText` already holds `body` as one complete archive block.
 *
 * `body` has to sit on block boundaries: it starts at the topic start (after its `# 标题`) or right after a
 * `---` separator, and ends at the file end or right before the next separator. An occurrence inside a longer
 * block never counts; multi-line bodies are compared verbatim.
 */
export function topicHasExactBlock(topicText: string, body: string): boolean {
  const needle = blockBody(body);
  const text = topicText.trim();
  if (!needle || !text) return false;
  for (let from = 0; ; ) {
    const at = text.indexOf(needle, from);
    if (at < 0) return false;
    from = at + 1;
    const before = text.slice(0, at);
    const after = text.slice(at + needle.length);
    const startsBlock = before === '' || /^#\s+[^\n]*\n+$/.test(before) || before.endsWith(TOPIC_BLOCK_SEPARATOR);
    const endsBlock = after === '' || after.startsWith(TOPIC_BLOCK_SEPARATOR);
    if (startsBlock && endsBlock) return true;
  }
}

/**
 * Topic text that holds `content` as a block: unchanged when the exact block is already there (so no
 * `before === after` write is recorded), else appended after the standard separator (or a fresh `# 标题` file).
 */
export function nextTopicTextWithBlock(existingTopic: string, title: string, content: string): string {
  const body = blockBody(content);
  if (topicHasExactBlock(existingTopic, body)) return existingTopic;
  return existingTopic.trim()
    ? `${existingTopic.trimEnd()}${TOPIC_BLOCK_SEPARATOR}${body}\n`
    : `# ${title}\n\n${body}\n`;
}
