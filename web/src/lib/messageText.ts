/**
 * Sanitizes message text for clipboard copying.
 * - For user messages: returns the exact raw text.
 * - For bot messages: strips leading <think>...</think> blocks so reasoning draft is not copied,
 *   while preserving any <think> tags mentioned in the body.
 */
export const cleanMessageText = (text: string, isBot = false): string => {
  if (!isBot || !text) return text ?? '';
  // Strip completed leading <think>...</think> block
  const stripped = text.replace(/^\s*<think>[\s\S]*?<\/think>\s*/, '').trim();
  if (stripped) return stripped;
  // If only an unclosed leading <think> block exists
  const unclosedStripped = text.replace(/^\s*<think>[\s\S]*$/, '').trim();
  return unclosedStripped || text;
};
