import assert from 'node:assert/strict';
import test from 'node:test';

const { cleanMessageText } = await import('../web/src/lib/messageText.js');

test('cleanMessageText preserves raw text for user messages', () => {
  const userText = 'Hello, can you help me? <think>user typed this</think>';
  assert.equal(cleanMessageText(userText, false), userText);
});

test('cleanMessageText strips <think>...</think> blocks from bot messages', () => {
  const botText = '<think>\nAnalyzing request...\nAll good.\n</think>\nHere is the answer to your question.';
  assert.equal(cleanMessageText(botText, true), 'Here is the answer to your question.');
});

test('cleanMessageText strips multiple <think>...</think> blocks from bot messages', () => {
  const botText = '<think>First thought</think>Part 1\n<think>Second thought</think>Part 2';
  assert.equal(cleanMessageText(botText, true), 'Part 1\nPart 2');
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
