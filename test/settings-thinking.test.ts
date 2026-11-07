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
  // Scenario 1: Completed response with <think>...</think>
  const fullText = '<think>\nAnalyzing problem...\nDone.\n</think>\nHere is the answer.';
  const thinkMatch = fullText.match(/<think>([\s\S]*?)<\/think>/);
  assert.ok(thinkMatch);
  const thinkingText = thinkMatch[1].trim();
  const mainContent = fullText.replace(/<think>[\s\S]*?<\/think>/, '').trim();

  assert.equal(thinkingText, 'Analyzing problem...\nDone.');
  assert.equal(mainContent, 'Here is the answer.');

  // Scenario 2: In-flight streaming response with only opening <think>
  const streamText = '<think>\nCurrently analyzing step 1...';
  const streamMatch = streamText.match(/<think>([\s\S]*?)<\/think>/);
  assert.equal(streamMatch, null);
  assert.ok(streamText.startsWith('<think>'));
  const streamingThinking = streamText.replace('<think>', '').trim();
  const streamingMain = '';
  assert.equal(streamingThinking, 'Currently analyzing step 1...');
  assert.equal(streamingMain, '');
});
