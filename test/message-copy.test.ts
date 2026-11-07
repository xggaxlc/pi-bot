import assert from 'node:assert/strict';
import test from 'node:test';

const { cleanMessageText } = await import('../web/src/lib/messageText.js');

test('cleanMessageText preserves raw text for user messages', () => {
  const userText = 'Hello, can you help me? <think>user typed this</think>';
  assert.equal(cleanMessageText(userText, false), userText);
});

test('cleanMessageText strips leading <think>...</think> blocks from bot messages', () => {
  const botText = '<think>\nAnalyzing request...\nAll good.\n</think>\nHere is the answer to your question.';
  assert.equal(cleanMessageText(botText, true), 'Here is the answer to your question.');
});

test('cleanMessageText preserves <think> tags mentioned in message body', () => {
  const botText = '这里我们修改了 `<think>...</think>` 解析逻辑。';
  assert.equal(cleanMessageText(botText, true), botText);
});

test('cleanMessageText strips leading <think> while preserving in-body tags', () => {
  const botText = '<think>my thoughts</think>Here is the fix for `<think>tag</think>`.';
  assert.equal(cleanMessageText(botText, true), 'Here is the fix for `<think>tag</think>`.');
});

test('cleanMessageText handles bot message without any think tags', () => {
  const botText = 'Simple answer without reasoning';
  assert.equal(cleanMessageText(botText, true), 'Simple answer without reasoning');
});

test('cleanMessageText handles empty or whitespace text', () => {
  assert.equal(cleanMessageText('', true), '');
  assert.equal(cleanMessageText('', false), '');
});

test('cleanMessageText falls back gracefully when bot message has only think tag', () => {
  const botOnlyThink = '<think>Only reasoning</think>';
  // Fallback to original text if stripping leaves nothing
  assert.equal(cleanMessageText(botOnlyThink, true), '<think>Only reasoning</think>');
});
