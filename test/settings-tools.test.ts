import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

// Isolated temporary data directory for this test suite.
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-settings-tools-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');
const {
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

test('SETTINGS registry includes ui.showTools with default false', () => {
  const spec = getSpec('ui.showTools');
  assert.ok(spec, 'ui.showTools setting must be registered');
  assert.equal(spec.group, 'general');
  assert.equal(spec.type, 'boolean');
  assert.equal(spec.default, false, 'ui.showTools must default to false per user requirement');
  assert.equal(spec.overridable, true);
  assert.equal(spec.label, '展示工具调用');
});

test('ui.showTools defaults to false and inherits as default layer', () => {
  const resolved = resolveSettings();
  assert.equal(resolved.values['ui.showTools'], false);
  assert.equal(resolved.sources['ui.showTools'], 'default');
});

test('global write updates ui.showTools and persists', () => {
  writeGlobalSettings({ 'ui.showTools': true });
  const resolvedAfter = resolveSettings();
  assert.equal(resolvedAfter.values['ui.showTools'], true);
  assert.equal(resolvedAfter.sources['ui.showTools'], 'global');

  // Reset back to default
  writeGlobalSettings({ 'ui.showTools': false });
  const resetResolved = resolveSettings();
  assert.equal(resetResolved.values['ui.showTools'], false);
  assert.equal(resetResolved.sources['ui.showTools'], 'default');
});

test('bot-level override takes precedence over global setting for ui.showTools', () => {
  // 1. Set global to true (non-default, explicitly in global layer)
  writeGlobalSettings({ 'ui.showTools': true });

  // 2. Create a test bot
  const bot = platform.store.createBot({ name: 'ToolBot' });

  // 3. Before override: inherits global (true)
  const inherited = resolveSettings(bot.id);
  assert.equal(inherited.values['ui.showTools'], true);
  assert.equal(inherited.sources['ui.showTools'], 'global');

  // 4. Set bot override to false (force hide tools for this bot)
  writeBotOverrides(bot.id, { 'ui.showTools': false });
  const botOverrides = readBotOverrides(bot.id);
  assert.equal(botOverrides['ui.showTools'], false);

  const overridden = resolveSettings(bot.id);
  assert.equal(overridden.values['ui.showTools'], false);
  assert.equal(overridden.sources['ui.showTools'], 'bot');

  // Other bot without override still gets global (true)
  const otherBot = platform.store.createBot({ name: 'OtherToolBot' });
  assert.equal(resolveSettings(otherBot.id).values['ui.showTools'], true);
  assert.equal(resolveSettings(otherBot.id).sources['ui.showTools'], 'global');

  // 5. Reset bot override to null (inherit from global)
  writeBotOverrides(bot.id, { 'ui.showTools': null });
  assert.equal(resolveSettings(bot.id).values['ui.showTools'], true);
  assert.equal(resolveSettings(bot.id).sources['ui.showTools'], 'global');

  // 6. Test when global is default false, bot can override to true
  writeGlobalSettings({ 'ui.showTools': false });
  assert.equal(resolveSettings(otherBot.id).values['ui.showTools'], false);
  assert.equal(resolveSettings(otherBot.id).sources['ui.showTools'], 'default');

  writeBotOverrides(bot.id, { 'ui.showTools': true });
  assert.equal(resolveSettings(bot.id).values['ui.showTools'], true);
  assert.equal(resolveSettings(bot.id).sources['ui.showTools'], 'bot');

  // Cleanup: restore
  writeBotOverrides(bot.id, { 'ui.showTools': null });
  writeGlobalSettings({ 'ui.showTools': false });
});

test('GET /api/bootstrap provides settings.values with ui.showTools', async () => {
  const res = await app.request('http://localhost/api/bootstrap');
  assert.equal(res.status, 200);
  const body = (await res.json()) as { settings?: { values?: Record<string, unknown> } };
  assert.ok(body.settings?.values, 'bootstrap must include settings.values');
  assert.equal(typeof body.settings.values['ui.showTools'], 'boolean');
  assert.equal(body.settings.values['ui.showTools'], false);
});
