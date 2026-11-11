import assert from 'node:assert/strict';
import test from 'node:test';
import { importWeb } from './helpers/web.js';

// Import pure helpers extracted from ModelSelector
const {
  THINKING_ORDER,
  THINKING_LABELS,
  thinkingLevelsOf,
  clampToModel,
  middleLevel,
  formatThinkingLabel,
} = await importWeb('lib/modelThinking');

test('thinkingLevelsOf returns catalog levels or fallback order', () => {
  const modelWithLevels = {
    id: 'test-model',
    name: 'Test Model',
    provider: 'openai',
    thinkingLevels: ['off', 'low', 'high'],
  };
  assert.deepEqual(thinkingLevelsOf(modelWithLevels), ['off', 'low', 'high']);
  assert.deepEqual(thinkingLevelsOf(undefined), THINKING_ORDER);
});

test('clampToModel clamps requested level to supported levels', () => {
  const supported = ['off', 'low', 'high'];

  // Exact match
  assert.equal(clampToModel('low', supported), 'low');
  assert.equal(clampToModel('off', supported), 'off');
  assert.equal(clampToModel('high', supported), 'high');

  // Unsupported 'minimal' -> nearest stronger is 'low'
  assert.equal(clampToModel('minimal', supported), 'low');

  // Unsupported 'medium' -> nearest stronger is 'high'
  assert.equal(clampToModel('medium', supported), 'high');

  // Unsupported 'max' -> no stronger, nearest weaker is 'high'
  assert.equal(clampToModel('max', supported), 'high');

  // Unsupported 'xhigh' -> nearest weaker is 'high'
  assert.equal(clampToModel('xhigh', supported), 'high');

  // Empty list fallback
  assert.equal(clampToModel('high', []), 'off');
});

test('middleLevel picks the middle level of a list', () => {
  assert.equal(middleLevel(['off', 'low', 'medium', 'high', 'max']), 'medium');
  assert.equal(middleLevel(['off', 'high']), 'off');
  assert.equal(middleLevel(['off', 'low', 'high']), 'low');
  assert.equal(middleLevel([]), 'medium');
});

test('formatThinkingLabel maps levels to concise display labels', () => {
  assert.equal(formatThinkingLabel('off'), 'Off');
  assert.equal(formatThinkingLabel('minimal'), 'Min');
  assert.equal(formatThinkingLabel('low'), 'Low');
  assert.equal(formatThinkingLabel('medium'), 'Medium');
  assert.equal(formatThinkingLabel('high'), 'High');
  assert.equal(formatThinkingLabel('xhigh'), 'XHigh');
  assert.equal(formatThinkingLabel('max'), 'Max');
});

test('THINKING_LABELS provides human-readable label for every level in order', () => {
  for (const level of THINKING_ORDER) {
    assert.equal(typeof THINKING_LABELS[level], 'string');
    assert.ok(THINKING_LABELS[level].length > 0);
  }
});
