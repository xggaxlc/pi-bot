import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

// Isolated temporary data directory for this test suite.
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-primary-test-'));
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

test('SETTINGS registry includes bot.primary with correct schema', () => {
  const spec = getSpec('bot.primary');
  assert.ok(spec, 'bot.primary setting must be registered');
  assert.equal(spec.group, 'general');
  assert.equal(spec.type, 'string');
  assert.equal(spec.default, '');
  assert.equal(spec.overridable, false);
  assert.equal(spec.label, '全局主智能体');
});

test('bot.primary defaults to empty string and inherits as default layer', () => {
  const resolved = resolveSettings();
  assert.equal(resolved.values['bot.primary'], '');
  assert.equal(resolved.sources['bot.primary'], 'default');
});

test('global write updates bot.primary and persists', () => {
  writeGlobalSettings({ 'bot.primary': 'pm' });
  const resolvedAfter = resolveSettings();
  assert.equal(resolvedAfter.values['bot.primary'], 'pm');
  assert.equal(resolvedAfter.sources['bot.primary'], 'global');

  // Reset back to default (empty string)
  writeGlobalSettings({ 'bot.primary': '' });
  const resetResolved = resolveSettings();
  assert.equal(resetResolved.values['bot.primary'], '');
  assert.equal(resetResolved.sources['bot.primary'], 'default');
});

test('bot-level override is rejected/ignored for bot.primary since overridable is false', () => {
  const bot = platform.store.createBot({ name: 'PrimaryTestBot' });
  // writeBotOverrides throws on non-overridable specs
  assert.throws(
    () => writeBotOverrides(bot.id, { 'bot.primary': 'other-bot' } as Record<string, unknown>),
    /不允许 Bot 覆盖/,
  );

  const resolved = resolveSettings(bot.id);
  assert.equal(resolved.values['bot.primary'], '');
});

test('GET and PUT /api/settings handles bot.primary properly', async () => {
  // Update via PUT /api/settings
  const putRes = await app.request('http://localhost/api/settings', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ values: { 'bot.primary': 'architect' } }),
  });
  assert.equal(putRes.status, 200);

  // Read back via GET /api/settings
  const getRes = await app.request('http://localhost/api/settings');
  assert.equal(getRes.status, 200);
  const getBody = (await getRes.json()) as { values: Record<string, unknown>; sources: Record<string, string> };
  assert.equal(getBody.values['bot.primary'], 'architect');
  assert.equal(getBody.sources['bot.primary'], 'global');

  // Bootstrap check
  const bootRes = await app.request('http://localhost/api/bootstrap');
  assert.equal(bootRes.status, 200);
  const bootBody = (await bootRes.json()) as { settings?: { values?: Record<string, unknown> } };
  assert.equal(bootBody.settings?.values?.['bot.primary'], 'architect');

  // Clean up
  await app.request('http://localhost/api/settings', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ values: { 'bot.primary': '' } }),
  });
});

test('resolve primary bot fallback logic', () => {
  const mockBots = [
    { id: 'bot-1', name: 'Bot One' },
    { id: 'bot-2', name: 'Bot Two' },
    { id: 'pm', name: 'PM Bot' },
  ];

  const resolvePrimaryBot = (
    bots: Array<{ id: string; name: string }>,
    primarySetting?: string,
  ) => {
    const configuredId = primarySetting || 'pm';
    return bots.find((b) => b.id === configuredId) || bots[0];
  };

  // Case 1: Configured bot exists
  assert.equal(resolvePrimaryBot(mockBots, 'bot-2')?.id, 'bot-2');

  // Case 2: Configured bot empty, falls back to 'pm'
  assert.equal(resolvePrimaryBot(mockBots, '')?.id, 'pm');

  // Case 3: Configured bot not in list, and 'pm' not in list, falls back to bots[0]
  const botsWithoutPm = [
    { id: 'custom-1', name: 'Custom One' },
    { id: 'custom-2', name: 'Custom Two' },
  ];
  assert.equal(resolvePrimaryBot(botsWithoutPm, '')?.id, 'custom-1');
  assert.equal(resolvePrimaryBot(botsWithoutPm, 'non-existent')?.id, 'custom-1');
});

test('group pin sorting and default collapse logic', () => {
  interface Group {
    id: string;
    name: string;
  }

  const groups: Group[] = [
    { id: 'g1', name: 'Group 1' },
    { id: 'g2', name: 'Group 2' },
    { id: 'g3', name: 'Group 3' },
    { id: 'g4', name: 'Group 4' },
  ];

  const pinnedGroupIds = new Set(['g3', 'g1']);

  // Sort: pinned first, unpinned after, preserving relative order
  const sortGroups = (list: Group[], pinned: Set<string>) => {
    const p: Group[] = [];
    const u: Group[] = [];
    for (const item of list) {
      if (pinned.has(item.id)) p.push(item);
      else u.push(item);
    }
    return [...p, ...u];
  };

  const sorted = sortGroups(groups, pinnedGroupIds);
  assert.deepEqual(
    sorted.map((g) => g.id),
    ['g1', 'g3', 'g2', 'g4'],
  );

  // Default collapse: collapsed unless pinned or contains activeBot
  const isGroupCollapsed = (
    groupId: string,
    pinned: Set<string>,
    activeBotGroupId: string | null,
    userToggled: Record<string, boolean>,
  ) => {
    if (userToggled[groupId] !== undefined) return userToggled[groupId];
    const isPinned = pinned.has(groupId);
    const isActiveBotGroup = activeBotGroupId === groupId;
    return !(isPinned || isActiveBotGroup);
  };

  // g2 is neither pinned nor active: collapsed
  assert.equal(isGroupCollapsed('g2', pinnedGroupIds, 'g4', {}), true);
  // g1 is pinned: expanded
  assert.equal(isGroupCollapsed('g1', pinnedGroupIds, 'g4', {}), false);
  // g4 contains active bot: expanded
  assert.equal(isGroupCollapsed('g4', pinnedGroupIds, 'g4', {}), false);
  // user explicitly collapsed g1: collapsed overrides pinned
  assert.equal(isGroupCollapsed('g1', pinnedGroupIds, 'g4', { g1: true }), true);
  // user explicitly expanded g2: expanded overrides default collapsed
  assert.equal(isGroupCollapsed('g2', pinnedGroupIds, 'g4', { g2: false }), false);
});

test('visibleBots excludes primaryBot and dedups from grouped/ungrouped lists', () => {
  interface MockBot {
    id: string;
    name: string;
    group?: string;
    hidden?: boolean;
  }

  const bots: MockBot[] = [
    { id: 'pm', name: 'PM Bot', group: 'core' },
    { id: 'dev', name: 'Dev Bot', group: 'core' },
    { id: 'architect', name: 'Architect Bot', group: 'core' },
    { id: 'solo', name: 'Solo Bot' },
    { id: 'hidden-bot', name: 'Secret Bot', hidden: true },
  ];

  const filterVisibleBots = (allBots: MockBot[], primaryId?: string) => {
    return allBots.filter((b) => !b.hidden && b.id !== primaryId);
  };

  // 1. 当 primaryBot 是 'pm' 时：
  // visibleBots 不应包含 'pm'，也不应包含 hidden-bot
  const visibleWithPm = filterVisibleBots(bots, 'pm');
  assert.equal(visibleWithPm.some((b) => b.id === 'pm'), false, 'pm should be excluded from visibleBots');
  assert.equal(visibleWithPm.some((b) => b.id === 'hidden-bot'), false, 'hidden-bot should be excluded');
  assert.deepEqual(
    visibleWithPm.map((b) => b.id),
    ['dev', 'architect', 'solo'],
  );

  // 验证 groupMap 和 ungroupedBots 逻辑
  const groupMap = new Map<string, MockBot[]>();
  const ungrouped: MockBot[] = [];
  for (const b of visibleWithPm) {
    if (b.group) {
      const list = groupMap.get(b.group) || [];
      list.push(b);
      groupMap.set(b.group, list);
    } else {
      ungrouped.push(b);
    }
  }
  assert.equal(groupMap.get('core')?.some((b) => b.id === 'pm'), false);
  assert.deepEqual(groupMap.get('core')?.map((b) => b.id), ['dev', 'architect']);
  assert.deepEqual(ungrouped.map((b) => b.id), ['solo']);

  // 2. 切换主 Bot 到 'dev'：
  // 原主 Bot 'pm' 自动回归 visibleBots 与 core 分组，新主 Bot 'dev' 被排除
  const visibleWithDev = filterVisibleBots(bots, 'dev');
  assert.equal(visibleWithDev.some((b) => b.id === 'dev'), false, 'dev should be excluded as primary');
  assert.equal(visibleWithDev.some((b) => b.id === 'pm'), true, 'pm should return to visibleBots');
  assert.deepEqual(
    visibleWithDev.map((b) => b.id),
    ['pm', 'architect', 'solo'],
  );

  const groupMapAfterSwitch = new Map<string, MockBot[]>();
  for (const b of visibleWithDev) {
    if (b.group) {
      const list = groupMapAfterSwitch.get(b.group) || [];
      list.push(b);
      groupMapAfterSwitch.set(b.group, list);
    }
  }
  assert.deepEqual(groupMapAfterSwitch.get('core')?.map((b) => b.id), ['pm', 'architect']);

  // 3. 边界情况：primaryId 为空或不存在，不排除任何可见 bot
  const visibleWithEmpty = filterVisibleBots(bots, undefined);
  assert.deepEqual(
    visibleWithEmpty.map((b) => b.id),
    ['pm', 'dev', 'architect', 'solo'],
  );
});

