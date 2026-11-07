/**
 * Sanitizes message text for clipboard copying.
 * - For user messages: returns the exact raw text.
 * - For bot messages: strips any <think>...</think> blocks so reasoning draft is not copied.
 */
export const cleanMessageText = (text: string, isBot = false): string => {
  if (!isBot || !text) return text ?? '';
  // Strip completed <think>...</think> blocks
  const stripped = text.replace(/<think>[\s\S]*?<\/think>/g, '').trim();
  if (stripped) return stripped;
  // If only an unclosed <think> block exists
  const unclosedStripped = text.replace(/<think>[\s\S]*$/, '').trim();
  return unclosedStripped || text;
};
