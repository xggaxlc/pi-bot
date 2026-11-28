import assert from 'node:assert/strict';
import test from 'node:test';
import { importWeb } from './helpers/web.js';

const { entryHasThinking } = await importWeb<{
  entryHasThinking: (entry: { thinking?: string; thinkingChars?: number }) => boolean;
}>('lib/entryThinking');

const { shouldRenderChatEntry } = await importWeb<{
  shouldRenderChatEntry: (entry: any, options?: { showThinking?: boolean }) => boolean;
}>('features/chat/entry/rowModel');

const { resolveMessageStreamingState } = await importWeb<{
  resolveMessageStreamingState: (params: any) => {
    showThinkingCard: boolean;
    reasoningText: string | null;
  };
}>('features/chat/MessageRenderer');

const { describeMessageBody } = await importWeb<{
  describeMessageBody: (entry: any, options?: { showThinking?: boolean }) => { renderer: boolean; thinkingChars?: number };
}>('lib/taskExecutionView');

test('entryHasThinking：thinking 正文或 thinkingChars 都算有思考', () => {
  assert.equal(entryHasThinking({}), false);
  assert.equal(entryHasThinking({ thinking: '   ' }), false);
  assert.equal(entryHasThinking({ thinkingChars: 0 }), false);
  assert.equal(entryHasThinking({ thinking: '想了想' }), true);
  assert.equal(entryHasThinking({ thinkingChars: 12 }), true);
});

test('shouldRenderChatEntry：只有 thinkingChars 的思考回合在开启思考时仍要画', () => {
  const entry = { role: 'assistant', text: '', thinkingChars: 8 };
  assert.equal(shouldRenderChatEntry(entry, { showThinking: false }), false);
  assert.equal(shouldRenderChatEntry(entry, { showThinking: true }), true);
});

test('resolveMessageStreamingState：仅有 thinkingChars 时也显示思考卡', () => {
  const hidden = resolveMessageStreamingState({ content: '回复', thinkingChars: 20, showThinking: false });
  assert.equal(hidden.showThinkingCard, false);
  const shown = resolveMessageStreamingState({ content: '回复', thinkingChars: 20, showThinking: true });
  assert.equal(shown.showThinkingCard, true);
  assert.equal(shown.reasoningText, null);
});

test('describeMessageBody：thinkingChars 让思考回合进入轨迹', () => {
  const off = describeMessageBody({ role: 'assistant', text: '', thinkingChars: 9 }, { showThinking: false });
  assert.equal(off.renderer, false);
  const on = describeMessageBody({ role: 'assistant', text: '', thinkingChars: 9 }, { showThinking: true });
  assert.equal(on.renderer, true);
  assert.equal(on.thinkingChars, 9);
});
