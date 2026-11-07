import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

// Isolated temporary data directory for this test suite.
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-settings-thinking-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');
const {
  SETTINGS,
  getSpec,
  resolveSettings,
  writeGlobalSettings,
  readBotOverrides,
  writeBotOverrides,
} = await import('../src/domain/settings.js');

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

test('SETTINGS registry includes ui.showThinking with correct schema', () => {
  const spec = getSpec('ui.showThinking');
  assert.ok(spec, 'ui.showThinking setting must be registered');
  assert.equal(spec.group, 'general');
  assert.equal(spec.type, 'boolean');
  assert.equal(spec.default, true);
  assert.equal(spec.overridable, true);
  assert.equal(spec.label, '展示思考过程');
});

test('ui.showThinking defaults to true and inherits as default layer', () => {
  const resolved = resolveSettings();
  assert.equal(resolved.values['ui.showThinking'], true);
  assert.equal(resolved.sources['ui.showThinking'], 'default');
});

test('global write updates ui.showThinking and persists', () => {
  writeGlobalSettings({ 'ui.showThinking': false });
  const resolvedAfter = resolveSettings();
  assert.equal(resolvedAfter.values['ui.showThinking'], false);
  assert.equal(resolvedAfter.sources['ui.showThinking'], 'global');

  // Reset back to default
  writeGlobalSettings({ 'ui.showThinking': true });
  const resetResolved = resolveSettings();
  assert.equal(resetResolved.values['ui.showThinking'], true);
});

test('bot-level override takes precedence over global setting for ui.showThinking', () => {
  // 1. Set global to false
  writeGlobalSettings({ 'ui.showThinking': false });

  // 2. Create a test bot
  const bot = platform.store.createBot({ name: 'ThinkingBot' });

  // 3. Before override: inherits global (false)
  const inherited = resolveSettings(bot.id);
  assert.equal(inherited.values['ui.showThinking'], false);
  assert.equal(inherited.sources['ui.showThinking'], 'global');

  // 4. Set bot override to true
  writeBotOverrides(bot.id, { 'ui.showThinking': true });
  const botOverrides = readBotOverrides(bot.id);
  assert.equal(botOverrides['ui.showThinking'], true);

  const overridden = resolveSettings(bot.id);
  assert.equal(overridden.values['ui.showThinking'], true);
  assert.equal(overridden.sources['ui.showThinking'], 'bot');

  // Other bot without override still gets global (false)
  const otherBot = platform.store.createBot({ name: 'OtherBot' });
  assert.equal(resolveSettings(otherBot.id).values['ui.showThinking'], false);

  // 5. Reset bot override to null (inherit)
  writeBotOverrides(bot.id, { 'ui.showThinking': null });
  assert.equal(resolveSettings(bot.id).values['ui.showThinking'], false);
  assert.equal(resolveSettings(bot.id).sources['ui.showThinking'], 'global');

  // Cleanup: restore global to true
  writeGlobalSettings({ 'ui.showThinking': true });
});

test('GET /api/bootstrap provides settings.values with ui.showThinking', async () => {
  const res = await app.request('http://localhost/api/bootstrap');
  assert.equal(res.status, 200);
  const body = (await res.json()) as { settings?: { values?: Record<string, unknown> } };
  assert.ok(body.settings?.values, 'bootstrap must include settings.values');
  assert.equal(typeof body.settings.values['ui.showThinking'], 'boolean');
  assert.equal(body.settings.values['ui.showThinking'], true);
});

test('thinking content extraction and stripping logic (MessageRenderer parity)', () => {
  const parseThinking = (content: string) => {
    const thinkMatch = content.match(/^\s*<think>([\s\S]*?)<\/think>/);
    let thinkingText: string | null = null;
    let mainContent = content;

    if (thinkMatch) {
      const rawThinking = thinkMatch[1].trim();
      if (rawThinking.length > 0 && rawThinking !== '...' && rawThinking !== '……') {
        thinkingText = rawThinking;
      }
      mainContent = content.slice(thinkMatch[0].length).trim();
    } else if (content.trim().startsWith('<think>')) {
      const rawThinking = content.trim().replace(/^<think>/, '').trim();
      if (rawThinking.length > 0 && rawThinking !== '...' && rawThinking !== '……') {
        thinkingText = rawThinking;
      }
      mainContent = '';
    }
    return { thinkingText, mainContent };
  };

  // Scenario 1: Completed response with leading <think>...</think>
  const fullText = '<think>\nAnalyzing problem...\nDone.\n</think>\nHere is the answer.';
  const res1 = parseThinking(fullText);
  assert.equal(res1.thinkingText, 'Analyzing problem...\nDone.');
  assert.equal(res1.mainContent, 'Here is the answer.');

  // Scenario 2: In-flight streaming response with opening <think>
  const streamText = '<think>\nCurrently analyzing step 1...';
  const res2 = parseThinking(streamText);
  assert.equal(res2.thinkingText, 'Currently analyzing step 1...');
  assert.equal(res2.mainContent, '');

  // Scenario 3: Text containing <think>...</think> tags in markdown body (e.g., bot discussing code)
  const bodyWithTag = '这里我们优化了 `<think>...</think>` 逻辑，不会误触思考卡片。';
  const res3 = parseThinking(bodyWithTag);
  assert.equal(res3.thinkingText, null, 'In-body think tag must NOT be parsed as thinking card');
  assert.equal(res3.mainContent, bodyWithTag, 'Body content must remain completely intact');

  // Scenario 4: Empty think block or placeholder "..." must NOT generate a thinking card
  const emptyThink = '<think></think>\nAnswer here.';
  const res4 = parseThinking(emptyThink);
  assert.equal(res4.thinkingText, null, 'Empty think tag must not produce thinking card');
  assert.equal(res4.mainContent, 'Answer here.');

  const dotsThink = '<think>...</think>\nAnswer here.';
  const res5 = parseThinking(dotsThink);
  assert.equal(res5.thinkingText, null, '"..." think tag must not produce thinking card');
  assert.equal(res5.mainContent, 'Answer here.');

  const chineseDotsThink = '<think>……</think>\nAnswer here.';
  const res6 = parseThinking(chineseDotsThink);
  assert.equal(res6.thinkingText, null, '"……" think tag must not produce thinking card');
  assert.equal(res6.mainContent, 'Answer here.');
});
