import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

// In-process server + throwaway data dir; no listener, no network.
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-settings-override-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');
const { SETTINGS, getSpec, readBotOverrides, writeBotOverrides } = await import('../src/domain/settings.js');

const COMPACTION_KEYS = [
  'compaction.enabled',
  'compaction.triggerTokens',
  'compaction.keepRecentTokens',
  'compaction.backgroundTokens',
];

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

test('every compaction setting is global-only', () => {
  for (const key of COMPACTION_KEYS) {
    const spec = getSpec(key);
    assert.ok(spec, `${key} must be registered`);
    assert.equal(spec.overridable, false, `${key} is a per-model / global concern, not a per-bot one (D14)`);
  }
  // The registry still has overridable settings: this is a deliberate exclusion, not a blanket rule.
  assert.ok(SETTINGS.some((spec) => spec.overridable), 'other settings stay overridable');
});

test('a legacy bot override for a compaction key is ignored on read', () => {
  const bot = platform.store.createBot({ name: 'LegacyOverride' });
  // Data written before the settings became global-only, e.g. by an older UI.
  platform.store.saveBot({
    ...bot,
    overrides: {
      'compaction.triggerTokens': 50000,
      'compaction.enabled': false,
      'runtime.maxTurns': 42,
    },
  });

  const overrides = readBotOverrides(bot.id);
  assert.equal(overrides['compaction.triggerTokens'], undefined, 'a stale compaction override must not be trusted');
  assert.equal(overrides['compaction.enabled'], undefined);
  assert.equal(overrides['runtime.maxTurns'], 42, 'overridable keys still come through');
});

test('writing a compaction override is refused, through the function and through the API', async () => {
  const bot = platform.store.createBot({ name: 'WriteRefused' });

  assert.throws(
    () => writeBotOverrides(bot.id, { 'compaction.triggerTokens': 50000 }),
    /全局设置，不允许 Bot 覆盖/,
  );
  assert.equal(readBotOverrides(bot.id)['compaction.triggerTokens'], undefined, 'nothing was written');

  const response = await app.request(`/api/bots/${bot.id}/settings`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ overrides: { 'compaction.enabled': false } }),
  });
  assert.equal(response.status, 400);
  const body = (await response.json()) as { error?: string };
  assert.match(body.error ?? '', /compaction\.enabled/);
});
