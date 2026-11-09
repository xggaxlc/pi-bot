import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

// Isolated temporary data directory for this test suite.
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-pin-test-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');
const { DomainStore } = await import('../src/domain/store.js');
const { resolveSettings } = await import('../src/domain/settings.js');

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

test('PATCH /api/bots/:id sets pinned: true and persists to bot.yaml', async () => {
  const bot = platform.store.createBot({ name: 'PinTestBot' });
  assert.equal(bot.pinned, undefined);

  const res = await app.request(`http://localhost/api/bots/${bot.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pinned: true }),
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { pinned?: boolean };
  assert.equal(body.pinned, true);

  // Read via store.getBot
  const readBot = platform.store.getBot(bot.id);
  assert.ok(readBot);
  assert.equal(readBot.pinned, true);

  // Directly inspect bot.yaml file on disk
  const yamlContent = fs.readFileSync(path.join(data, 'bots', bot.id, 'bot.yaml'), 'utf-8');
  assert.match(yamlContent, /pinned:\s*true/);
});

test('cold restart (new DomainStore instance) correctly reads pinned: true', () => {
  const bots = platform.store.listBots();
  const pinnedBot = bots.find((b) => b.name === 'PinTestBot');
  assert.ok(pinnedBot);

  const freshStore = new DomainStore();
  const loaded = freshStore.getBot(pinnedBot.id);
  assert.ok(loaded);
  assert.equal(loaded.pinned, true);
});

test('PATCH /api/bots/:id sets pinned: false clears pin and removes pinned field from bot.yaml', async () => {
  const bots = platform.store.listBots();
  const pinnedBot = bots.find((b) => b.name === 'PinTestBot');
  assert.ok(pinnedBot);

  const res = await app.request(`http://localhost/api/bots/${pinnedBot.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pinned: false }),
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { pinned?: boolean };
  assert.equal(body.pinned, undefined);

  const readBot = platform.store.getBot(pinnedBot.id);
  assert.ok(readBot);
  assert.equal(readBot.pinned, undefined);

  const yamlContent = fs.readFileSync(path.join(data, 'bots', pinnedBot.id, 'bot.yaml'), 'utf-8');
  assert.doesNotMatch(yamlContent, /pinned:/);
});

test('non-boolean dirty values are ignored and normalized to undefined', async () => {
  const bot = platform.store.createBot({ name: 'DirtyPinBot' });

  // Manually write dirty value into bot.yaml
  const botYamlPath = path.join(data, 'bots', bot.id, 'bot.yaml');
  fs.appendFileSync(botYamlPath, '\npinned: "yes"\n');

  const dirtyStore = new DomainStore();
  const loaded = dirtyStore.getBot(bot.id);
  assert.ok(loaded);
  assert.equal(loaded.pinned, undefined, 'string "yes" must not be treated as true');

  // PATCH with string "true" should not set pinned
  const patchRes = await app.request(`http://localhost/api/bots/${bot.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pinned: 'true' }),
  });
  assert.equal(patchRes.status, 200);
  const patchBody = (await patchRes.json()) as { pinned?: boolean };
  assert.equal(patchBody.pinned, undefined);
  assert.equal(platform.store.getBot(bot.id)?.pinned, undefined);
});

test('both ungrouped bots and grouped bots support pinning', async () => {
  const group = platform.store.createGroup('PinnedGroupTest');
  const groupedBot = platform.store.createBot({ name: 'GroupedBot', group: group.id });
  const ungroupedBot = platform.store.createBot({ name: 'UngroupedBot' });

  // Pin grouped bot
  const res1 = await app.request(`http://localhost/api/bots/${groupedBot.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pinned: true }),
  });
  assert.equal(res1.status, 200);
  const body1 = (await res1.json()) as { pinned?: boolean; group?: string };
  assert.equal(body1.pinned, true);
  assert.equal(body1.group, group.id);

  // Pin ungrouped bot
  const res2 = await app.request(`http://localhost/api/bots/${ungroupedBot.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pinned: true }),
  });
  assert.equal(res2.status, 200);
  const body2 = (await res2.json()) as { pinned?: boolean; group?: string };
  assert.equal(body2.pinned, true);
  assert.equal(body2.group, null);
});

test('PATCH /api/groups/:id sets pinned: true and persists to groups.yaml', async () => {
  const group = platform.store.createGroup('PinMyFolder');
  assert.equal(group.pinned, undefined);

  const res = await app.request(`http://localhost/api/groups/${group.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pinned: true }),
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { id: string; pinned?: boolean; name: string };
  assert.equal(body.pinned, true);

  const readGroup = platform.store.getGroup(group.id);
  assert.ok(readGroup);
  assert.equal(readGroup.pinned, true);

  const groupsYaml = fs.readFileSync(path.join(data, 'groups.yaml'), 'utf-8');
  assert.match(groupsYaml, /pinned:\s*true/);

  // Cold read via new DomainStore
  const freshStore = new DomainStore();
  const coldGroup = freshStore.getGroup(group.id);
  assert.ok(coldGroup);
  assert.equal(coldGroup.pinned, true);
});

test('renameGroup preserves pinned status', async () => {
  const group = platform.store.listGroups().find((g) => g.name === 'PinMyFolder');
  assert.ok(group);
  assert.equal(group.pinned, true);

  const res = await app.request(`http://localhost/api/groups/${group.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'RenamedPinFolder' }),
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { name: string; pinned?: boolean };
  assert.equal(body.name, 'RenamedPinFolder');
  assert.equal(body.pinned, true);

  const readGroup = platform.store.getGroup(group.id);
  assert.ok(readGroup);
  assert.equal(readGroup.name, 'RenamedPinFolder');
  assert.equal(readGroup.pinned, true);
});

test('PATCH /api/groups/:id sets pinned: false clears pin and removes from groups.yaml', async () => {
  const group = platform.store.listGroups().find((g) => g.name === 'RenamedPinFolder');
  assert.ok(group);

  const res = await app.request(`http://localhost/api/groups/${group.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pinned: false }),
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { pinned?: boolean };
  assert.equal(body.pinned, undefined);

  const readGroup = platform.store.getGroup(group.id);
  assert.ok(readGroup);
  assert.equal(readGroup.pinned, undefined);

  const groupsYaml = fs.readFileSync(path.join(data, 'groups.yaml'), 'utf-8');
  assert.doesNotMatch(groupsYaml, /pinned:/);
});

test('PATCH /api/groups/:id 400 validations', async () => {
  const group = platform.store.listGroups()[0];
  assert.ok(group);

  // Neither name nor pinned
  const res1 = await app.request(`http://localhost/api/groups/${group.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(res1.status, 400);

  // Empty name
  const res2 = await app.request(`http://localhost/api/groups/${group.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: '   ' }),
  });
  assert.equal(res2.status, 400);
});

test('legacy settings.yaml with bot.primary is safely ignored without crash', async () => {
  const settingsFile = path.join(data, 'settings.yaml');
  fs.writeFileSync(settingsFile, 'bot.primary: "legacy-pm"\nui.showThinking: true\n', 'utf-8');

  // resolveSettings should not throw and not include bot.primary
  const resolved = resolveSettings();
  assert.equal(resolved.values['bot.primary'], undefined);

  // GET /api/settings should succeed
  const getRes = await app.request('http://localhost/api/settings');
  assert.equal(getRes.status, 200);
  const getBody = (await getRes.json()) as { values: Record<string, unknown> };
  assert.equal(getBody.values['bot.primary'], undefined);

  // GET /api/bootstrap should succeed
  const bootRes = await app.request('http://localhost/api/bootstrap');
  assert.equal(bootRes.status, 200);
  const bootBody = (await bootRes.json()) as { settings?: { values?: Record<string, unknown> } };
  assert.equal(bootBody.settings?.values?.['bot.primary'], undefined);

  // PUT /api/settings with legacy bot.primary should NOT throw 5xx, should ignore bot.primary and save other keys
  const putRes = await app.request('http://localhost/api/settings', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      values: {
        'bot.primary': 'legacy-bot-value',
        'ui.showThinking': false,
      },
    }),
  });
  assert.equal(putRes.status, 200);
  const putBody = (await putRes.json()) as { values: Record<string, unknown> };
  assert.equal(putBody.values['ui.showThinking'], false);
  assert.equal(putBody.values['bot.primary'], undefined);

  // settings.yaml preserves unmanaged/legacy keys (merge semantics, no silent wipe)
  const yamlRaw = fs.readFileSync(settingsFile, 'utf-8');
  assert.match(yamlRaw, /bot\.primary:\s*"?legacy-pm"?/);
});

test('frontend list dedup and count consistency logic', () => {
  interface MockBot {
    id: string;
    name: string;
    group: string | null;
    pinned?: boolean;
    hidden?: boolean;
  }

  const mockBots: MockBot[] = [
    { id: 'b1', name: 'Bot 1', group: 'g1', pinned: true },
    { id: 'b2', name: 'Bot 2', group: 'g1' },
    { id: 'b3', name: 'Bot 3', group: null, pinned: true },
    { id: 'b4', name: 'Bot 4', group: null },
    { id: 'b5', name: 'Bot 5', group: 'g2' },
    { id: 'b6', name: 'Bot 6', group: null, hidden: true },
  ];

  const allVisibleBots = mockBots.filter((b) => !b.hidden);
  assert.equal(allVisibleBots.length, 5); // 品牌栏计数: 5

  const pinnedBots = allVisibleBots.filter((b) => b.pinned);
  assert.equal(pinnedBots.length, 2); // 置顶区: b1, b3

  const unpinnedBots = allVisibleBots.filter((b) => !b.pinned);
  assert.equal(unpinnedBots.length, 3); // 剩余未置顶: b2, b4, b5

  const groupMap = new Map<string, MockBot[]>();
  const ungroupedBots: MockBot[] = [];
  for (const bot of unpinnedBots) {
    if (bot.group) {
      const list = groupMap.get(bot.group) || [];
      list.push(bot);
      groupMap.set(bot.group, list);
    } else {
      ungroupedBots.push(bot);
    }
  }

  // g1 实际可见数: 1 (b2, 因为 b1 被置顶移走)
  assert.equal((groupMap.get('g1') || []).length, 1);
  // g2 实际可见数: 1 (b5)
  assert.equal((groupMap.get('g2') || []).length, 1);
  // 全部未分组可见数: 1 (b4, 因为 b3 被置顶移走)
  assert.equal(ungroupedBots.length, 1);

  // 数量自洽验证:
  const totalCountInSidebar =
    pinnedBots.length +
    (groupMap.get('g1') || []).length +
    (groupMap.get('g2') || []).length +
    ungroupedBots.length;
  assert.equal(totalCountInSidebar, allVisibleBots.length);
});
