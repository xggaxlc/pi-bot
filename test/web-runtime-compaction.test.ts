import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, readWebSource, renderUi } from './helpers/web.js';

const { RuntimeSection } = await importWeb<{ RuntimeSection: any }>('features/inspector/RuntimeSection');

const visibleText = (html: string): string =>
  html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

const baseLiveState = {
  conversationId: 'conv-1',
  running: true,
  partial: '',
  tools: [],
  turns: 2,
  maxTurns: 200,
  contextTokens: 50_000,
  contextWindow: 200_000,
};

test('RuntimeSection 压缩进行中只显示「上下文压缩进行中」，不显示触发原因', async () => {
  for (const trigger of ['threshold', 'overflow', 'manual', 'custom-compaction-trigger']) {
    const html = await renderUi(
      h(RuntimeSection, {
        liveState: {
          ...baseLiveState,
          compactions: [{ id: 'c-1', trigger, blocking: false }],
          compactionFailure: null,
        },
        extensions: [],
        botId: 'bot-a',
      }),
    );
    const text = visibleText(html);

    assert.ok(text.includes('上下文压缩进行中'), `trigger=${trigger} 应显示进行中文案`);
    assert.equal(text.includes('触发原因'), false, `trigger=${trigger} 不应显示「触发原因」`);
    assert.equal(text.includes(trigger), false, `trigger=${trigger} 不应暴露内部 trigger 值`);
  }

  const runtimeSource = readWebSource('features/inspector/RuntimeSection.tsx');
  assert.equal(runtimeSource.includes('触发原因'), false, 'RuntimeSection 源码不应再出现「触发原因」文案');
});

test('RuntimeSection 压缩失败与正常态展示不受影响', async () => {
  const failedText = visibleText(
    await renderUi(
      h(RuntimeSection, {
        liveState: {
          ...baseLiveState,
          running: false,
          compactions: [],
          compactionFailure: { id: 'c-2', trigger: 'threshold', error: 'provider timeout' },
        },
        extensions: [],
        botId: 'bot-a',
      }),
    ),
  );
  assert.ok(failedText.includes('压缩失败，等待重试'));
  assert.ok(failedText.includes('provider timeout'));
  assert.equal(failedText.includes('触发原因'), false);

  const idleText = visibleText(
    await renderUi(
      h(RuntimeSection, {
        liveState: {
          ...baseLiveState,
          running: false,
          compactions: [],
          compactionFailure: null,
        },
        extensions: [],
        botId: 'bot-a',
      }),
    ),
  );
  assert.ok(idleText.includes('上下文压缩'));
  assert.ok(idleText.includes('正常'));
});
