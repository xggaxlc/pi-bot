import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-migrations-'));
process.env.PI_BOT_DATA = data;

// Legacy data has to be on disk before the first start; `src/config.ts` binds the path at import time.
fs.mkdirSync(path.join(data, 'bots', 'dev'), { recursive: true });
fs.writeFileSync(path.join(data, 'bots', 'dev', 'bot.yaml'), 'id: dev\nname: Dev\nteam: alpha\ncreatedAt: 1\nupdatedAt: 1\n');
fs.writeFileSync(path.join(data, 'groups.yaml'), 'version: 1\ngroups:\n  - id: g1\n    name: 组一\nteams:\n  alpha:\n    name: Alpha\n');
fs.writeFileSync(path.join(data, 'plugins.json'), '{"coding":{"scope":"global"},"team-comm":{"scope":"global"}}\n');

const { createPlatform, Platform } = await import('../src/cli/create-platform.js');

after(() => {
  fs.rmSync(data, { recursive: true, force: true });
});

const read = (file: string): string => fs.readFileSync(path.join(data, file), 'utf8');
const backups = (): string[] =>
  fs.existsSync(path.join(data, 'backup'))
    ? fs.readdirSync(path.join(data, 'backup')).filter((name) => name.startsWith('teams-config-')).sort()
    : [];

async function boot(): Promise<InstanceType<typeof Platform>> {
  const platform = createPlatform();
  await platform.start();
  return platform;
}

test('the first start rewrites the legacy team data and keeps the rest', async () => {
  const platform = await boot();
  try {
    const groups = read('groups.yaml');
    assert.match(groups, /version: 1/, 'other top-level keys survive');
    assert.doesNotMatch(groups, /teams:/, 'the legacy section is gone');
    assert.match(groups, /组一/);

    const bot = read('bots/dev/bot.yaml');
    assert.doesNotMatch(bot, /^team:/m, 'the legacy team key is gone');
    assert.match(bot, /id: dev/);

    const plugins = Object.keys(JSON.parse(read('plugins.json')) as Record<string, unknown>);
    assert.deepEqual(plugins.sort(), ['bot-comm', 'coding']);

    const dirs = backups();
    assert.equal(dirs.length, 1, 'one timestamped backup directory');
    const files = fs.readdirSync(path.join(data, 'backup', dirs[0]!)).sort();
    assert.deepEqual(files, ['bot-dev.yaml', 'groups.yaml', 'plugins.json']);
  } finally {
    await platform.stop();
  }
});

test('a second start changes nothing and writes no new backup', async () => {
  const before = { groups: read('groups.yaml'), bot: read('bots/dev/bot.yaml'), plugins: read('plugins.json'), backups: backups() };
  const platform = await boot();
  await platform.stop();
  assert.deepEqual(
    { groups: read('groups.yaml'), bot: read('bots/dev/bot.yaml'), plugins: read('plugins.json'), backups: backups() },
    before,
  );
});
