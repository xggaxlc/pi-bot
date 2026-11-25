import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

import { readWebSource } from './helpers/web.js';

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

test('SETTINGS registry includes ui.showTools and it defaults to on', () => {
  const spec = getSpec('ui.showTools');
  assert.ok(spec, 'ui.showTools setting must be registered');
  assert.equal(spec.group, 'general');
  assert.equal(spec.type, 'boolean');
  assert.equal(spec.default, true, 'ui.showTools must default to on (product decision)');
  assert.equal(spec.overridable, true);
  assert.equal(spec.label, '展示工具调用');
});

test('ui.showTools resolves to true when nothing was ever written', () => {
  const resolved = resolveSettings();
  assert.equal(resolved.values['ui.showTools'], true, '未设置任何值时默认展示工具调用');
  assert.equal(resolved.defaults['ui.showTools'], true, 'schema default 要一路传到前端（Bot 三态 inherit 靠它）');
  assert.equal(resolved.sources['ui.showTools'], 'default');
});

test('global write updates ui.showTools and persists', () => {
  // 显式关闭（与默认相反）要真的进 global 层
  writeGlobalSettings({ 'ui.showTools': false });
  const resolvedAfter = resolveSettings();
  assert.equal(resolvedAfter.values['ui.showTools'], false);
  assert.equal(resolvedAfter.sources['ui.showTools'], 'global');

  // 写回默认值等价于清掉这层，重新落回 default
  writeGlobalSettings({ 'ui.showTools': true });
  const resetResolved = resolveSettings();
  assert.equal(resetResolved.values['ui.showTools'], true);
  assert.equal(resetResolved.sources['ui.showTools'], 'default');
});

test('bot-level override takes precedence over global setting for ui.showTools', () => {
  // 1. Set global to false (non-default, explicitly in global layer)
  writeGlobalSettings({ 'ui.showTools': false });

  // 2. Create a test bot
  const bot = platform.store.createBot({ name: 'ToolBot' });

  // 3. Before override: inherits global (false)
  const inherited = resolveSettings(bot.id);
  assert.equal(inherited.values['ui.showTools'], false);
  assert.equal(inherited.sources['ui.showTools'], 'global');

  // 4. Set bot override to true (force show tools for this bot)
  writeBotOverrides(bot.id, { 'ui.showTools': true });
  const botOverrides = readBotOverrides(bot.id);
  assert.equal(botOverrides['ui.showTools'], true);

  const overridden = resolveSettings(bot.id);
  assert.equal(overridden.values['ui.showTools'], true);
  assert.equal(overridden.sources['ui.showTools'], 'bot');

  // Other bot without override still gets global (false)
  const otherBot = platform.store.createBot({ name: 'OtherToolBot' });
  assert.equal(resolveSettings(otherBot.id).values['ui.showTools'], false);
  assert.equal(resolveSettings(otherBot.id).sources['ui.showTools'], 'global');

  // 5. Reset bot override to null (inherit from global)
  writeBotOverrides(bot.id, { 'ui.showTools': null });
  assert.equal(resolveSettings(bot.id).values['ui.showTools'], false);
  assert.equal(resolveSettings(bot.id).sources['ui.showTools'], 'global');

  // 6. Global back to default (true, key pruned) -> inherit means "follow the default, which is on"
  writeGlobalSettings({ 'ui.showTools': true });
  assert.equal(resolveSettings(otherBot.id).values['ui.showTools'], true);
  assert.equal(resolveSettings(otherBot.id).sources['ui.showTools'], 'default');

  // 7. A bot may still pin itself to false while the default is on
  writeBotOverrides(bot.id, { 'ui.showTools': false });
  assert.equal(resolveSettings(bot.id).values['ui.showTools'], false);
  assert.equal(resolveSettings(bot.id).sources['ui.showTools'], 'bot');

  // Cleanup: restore
  writeBotOverrides(bot.id, { 'ui.showTools': null });
});

test('GET /api/bootstrap provides settings.values with ui.showTools on by default', async () => {
  const res = await app.request('http://localhost/api/bootstrap');
  assert.equal(res.status, 200);
  const body = (await res.json()) as { settings?: { values?: Record<string, unknown> } };
  assert.ok(body.settings?.values, 'bootstrap must include settings.values');
  assert.equal(typeof body.settings.values['ui.showTools'], 'boolean');
  assert.equal(body.settings.values['ui.showTools'], true, 'bootstrap 的 values 是解析后的值，未设置时应为 true');
});

test('web 侧兜底与 schema 默认一致（hydrate 前未拿到 settings 也按开处理）', () => {
  const src = readWebSource('app/useUnreadAndTasks');
  assert.match(
    src,
    /resolveBotDisplayFlag\(activeBot, globalSettingsValues, 'ui\.showTools', true\)/,
    'activeShowTools 的兜底必须是 true，不能与 schema 默认相反',
  );
});
