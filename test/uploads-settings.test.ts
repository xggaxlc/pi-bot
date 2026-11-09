import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

// `src/config.ts` reads the data dir when it is first imported, so both knobs come first.
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-uploads-settings-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');
const { PATHS } = await import('../src/config.js');
const { SETTINGS, getSpec, resolveSettings } = await import('../src/domain/settings.js');

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

const putSettings = (values: Record<string, unknown>) =>
  app.request('/api/settings', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ values }),
  });

/** Parse enough yaml for these assertions: flat `'a.b': value` lines under `keys:`. */
function keysInSettingsFile(): Record<string, unknown> {
  const text = fs.existsSync(PATHS.settings) ? fs.readFileSync(PATHS.settings, 'utf8') : '';
  const out: Record<string, unknown> = {};
  for (const line of text.split('\n')) {
    const match = /^\s+'?([\w.]+)'?:\s*(.+)$/.exec(line);
    if (match) out[match[1] as string] = (match[2] as string).trim();
  }
  return out;
}

test('设置项已注册：类型 / 默认值 / 范围 / 分组', () => {
  const retention = getSpec('uploads.retentionDays');
  assert.ok(retention, 'uploads.retentionDays is registered');
  assert.equal(retention!.type, 'int');
  assert.equal(retention!.default, 30);
  assert.equal(retention!.min, 1);
  assert.equal(retention!.max, 365);
  assert.equal(retention!.group, 'data');
  assert.equal(retention!.overridable, false, 'a disk budget is global, not per bot');
  assert.equal(retention!.outOfRange, 'reject');

  const quota = getSpec('uploads.quotaMb');
  assert.ok(quota, 'uploads.quotaMb is registered');
  assert.equal(quota!.type, 'int');
  assert.equal(quota!.default, 2048);
  assert.equal(quota!.min, 100);
  assert.equal(quota!.max, 102400);
  assert.equal(quota!.group, 'data');
  assert.equal(quota!.overridable, false);
  assert.equal(quota!.outOfRange, 'reject');

  // Nothing else in the registry was disturbed by the two new specs.
  assert.ok(SETTINGS.some((spec) => spec.key === 'runtime.maxTurns' && spec.outOfRange === undefined));
});

test('默认值：什么都没配时是 30 天 / 2048 MB', () => {
  const values = resolveSettings().values;
  assert.equal(values['uploads.retentionDays'], 30);
  assert.equal(values['uploads.quotaMb'], 2048);
});

test('老 settings.yaml 缺字段：缺失即默认，未知 key 依旧被忽略', () => {
  fs.mkdirSync(PATHS.data, { recursive: true });
  fs.writeFileSync(
    PATHS.settings,
    ['keys:', '  runtime.maxTurns: 120', '  uploads.retentionDays: 7', '  some.removedKey: 1', ''].join('\n'),
  );
  const values = resolveSettings().values;
  assert.equal(values['uploads.retentionDays'], 7, 'a present value wins');
  assert.equal(values['uploads.quotaMb'], 2048, 'a missing value falls back to the default');
  assert.equal(values['runtime.maxTurns'], 120, 'other keys keep working');

  // A legacy `compaction:` block (no `keys` entry) still resolves, and the new keys do not disturb it.
  fs.writeFileSync(PATHS.settings, ['compaction:', '  enabled: false', '  keepRecentTokens: 12000', ''].join('\n'));
  const afterLegacy = resolveSettings().values;
  assert.equal(afterLegacy['compaction.enabled'], false, 'the legacy block still maps');
  assert.equal(afterLegacy['uploads.retentionDays'], 30);
  assert.equal(afterLegacy['uploads.quotaMb'], 2048);
});

test('PUT /api/settings：范围内可改，写入 settings.yaml', async () => {
  fs.rmSync(PATHS.settings, { force: true });
  const response = await putSettings({ 'uploads.retentionDays': 7, 'uploads.quotaMb': 512 });
  assert.equal(response.status, 200);
  const saved = keysInSettingsFile();
  assert.equal(saved['uploads.retentionDays'], '7');
  assert.equal(saved['uploads.quotaMb'], '512');
  const values = resolveSettings().values;
  assert.equal(values['uploads.retentionDays'], 7);
  assert.equal(values['uploads.quotaMb'], 512);
});

test('PUT /api/settings：越界与非法值返回 400，且不落盘', async () => {
  fs.rmSync(PATHS.settings, { force: true });
  for (const bad of [
    { 'uploads.retentionDays': 0 },
    { 'uploads.retentionDays': 366 },
    { 'uploads.retentionDays': 'abc' },
    { 'uploads.quotaMb': 99 },
    { 'uploads.quotaMb': 102401 },
    { 'uploads.quotaMb': 'lots' },
  ]) {
    const response = await putSettings(bad);
    assert.equal(response.status, 400, `${JSON.stringify(bad)} must be refused`);
    const body = (await response.json()) as { error: string };
    assert.match(body.error, /需要是/, `${JSON.stringify(bad)} has a readable message`);
  }
  const values = resolveSettings().values;
  assert.equal(values['uploads.retentionDays'], 30, 'a refused value changes nothing');
  assert.equal(values['uploads.quotaMb'], 2048);
  assert.equal(fs.existsSync(PATHS.settings), false, 'nothing was written');
});

test('PUT /api/settings：未知 key 仍被忽略（既有容错不变）', async () => {
  fs.rmSync(PATHS.settings, { force: true });
  const response = await putSettings({ 'uploads.quotaMb': 4096, 'nope.unknown': 5 });
  assert.equal(response.status, 200);
  assert.equal(resolveSettings().values['uploads.quotaMb'], 4096);
  assert.equal(keysInSettingsFile()['nope.unknown'], undefined, 'the unknown key is not persisted');
});
