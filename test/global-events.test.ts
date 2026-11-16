import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

// In-process server + throwaway data dir; no listener, no network (same harness as `topics.test.ts`).
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-global-events-'));
const validWorkspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-ge-ws-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');
import type { PlatformEvent } from '../src/runtime/events.js';

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
  fs.rmSync(validWorkspaceDir, { recursive: true, force: true });
});

/**
 * Collect `global` events from the bus. The SSE route forwards every non-entry bus event on its existing
 * `/api/events` connection (server.ts), so the bus is the wiring under test, not a stand-in for it.
 */
function collectGlobals(): { events: { what: string; revision: number }[]; stop: () => void } {
  const events: { what: string; revision: number }[] = [];
  const stop = platform.events.subscribe((event: PlatformEvent) => {
    if (event.type === 'global') events.push({ what: event.data.what, revision: event.data.revision });
  });
  return { events, stop };
}

const call = (method: string, url: string, body?: unknown) =>
  app.request(url, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
  });

const createBot = async (name: string): Promise<string> => {
  const response = await call('POST', '/api/bots', { name, avatar: { shape: 'circle', color: '#123456' } });
  assert.equal(response.status, 200);
  return ((await response.json()) as { id: string }).id;
};

test('bot create / patch / delete each announce a `bots` change', async () => {
  const { events, stop } = collectGlobals();
  try {
    const id = await createBot('GlobalBot');
    assert.equal(events.at(-1)?.what, 'bots', 'create announces bots');

    await call('PATCH', `/api/bots/${id}`, { name: 'GlobalBotRenamed' });
    assert.equal(events.at(-1)?.what, 'bots', 'rename announces bots');

    await call('DELETE', `/api/bots/${id}`);
    assert.equal(events.at(-1)?.what, 'bots', 'delete announces bots');

    // Every event carries a strictly increasing revision, so a client can tell two refreshes apart.
    const revisions = events.map((event) => event.revision);
    assert.equal(revisions.length, 3);
    assert.deepEqual(
      revisions,
      [...revisions].sort((a, b) => a - b),
      'revisions are monotonic',
    );
    assert.ok(revisions[2] > revisions[0], 'revision moves forward');
  } finally {
    stop();
  }
});

test('clone and template creation are covered too (store hooks, not the route)', async () => {
  const source = await createBot('CloneSource');
  const { events, stop } = collectGlobals();
  try {
    events.length = 0; // the setup above is not what this test is about
    await call('POST', `/api/bots/${source}/clone`, { name: 'CloneTarget' });
    assert.deepEqual(events.map((event) => event.what), ['bots'], 'clone announces exactly one bot change');

    events.length = 0;
    const tplRes = await call('POST', `/api/bots/${source}/template`);
    const templateId = ((await tplRes.json()) as { templateId: string }).templateId;
    assert.deepEqual(
      events.map((event) => event.what),
      ['settings'],
      'a saved template changes the template list in bootstrap, not a bot',
    );

    events.length = 0;
    await call('PUT', `/api/templates/${templateId}`, { name: 'UpdatedName', title: 'UpdatedTitle', soul: 'UpdatedSoul' });
    assert.deepEqual(
      events.map((event) => event.what),
      ['settings'],
      'updating a template announces settings',
    );
  } finally {
    stop();
  }
});

test('bot overrides are a bot change', async () => {
  const id = await createBot('Overrides');
  const { events, stop } = collectGlobals();
  try {
    events.length = 0;
    const response = await call('PUT', `/api/bots/${id}/settings`, { overrides: {} });
    assert.equal(response.status, 200);
    assert.deepEqual(events.map((event) => event.what), ['bots']);
  } finally {
    stop();
  }
});

test('group create and rename announce a `groups` change', async () => {
  const { events, stop } = collectGlobals();
  try {
    const response = await call('POST', '/api/groups', { name: 'GlobalGroup' });
    assert.equal(response.status, 200);
    const groupId = ((await response.json()) as { id: string }).id;
    assert.equal(events.at(-1)?.what, 'groups', 'create announces groups');

    await call('PATCH', `/api/groups/${groupId}`, { name: 'GlobalGroupRenamed' });
    assert.equal(events.at(-1)?.what, 'groups', 'rename announces groups');
  } finally {
    stop();
  }
});

test('a global settings write announces `settings`', async () => {
  const { events, stop } = collectGlobals();
  try {
    const response = await call('PUT', '/api/settings', { values: { 'compaction.triggerTokens': 321000 } });
    assert.equal(response.status, 200);
    assert.equal(events.at(-1)?.what, 'settings');

    await call('PUT', '/api/settings/model-compaction', { modelCompaction: { 'nope/nope': 12345 } });
    assert.equal(events.at(-1)?.what, 'settings', 'per-model compaction is a settings write as well');

    await call('PUT', '/api/user-profile', { text: '全局画像' });
    assert.equal(events.at(-1)?.what, 'settings', 'the user profile rides in the same settings family');

    // Round-trip the current values instead of writing dummy ones: this test must not corrupt the temp data dir.
    const plugins = await (await call('GET', '/api/plugins')).json();
    await call('PUT', '/api/plugins', plugins);
    assert.equal(events.at(-1)?.what, 'settings', 'plugins are in bootstrap too');

    const security = (await (await call('GET', '/api/security')).json()) as { policy: unknown };
    await call('PUT', '/api/security', security.policy);
    assert.equal(events.at(-1)?.what, 'settings', 'the security policy is a settings write');

    // 路径护栏：path 指向数据目录时阻断（400）
    const blockedWorkspace = await call('POST', '/api/workspaces', { name: 'BlockedWS', path: data });
    assert.equal(blockedWorkspace.status, 400, 'path in PI_BOT_DATA must be blocked with 400');

    const workspace = await call('POST', '/api/workspaces', { name: 'GlobalWS', path: validWorkspaceDir });
    assert.equal(workspace.status, 200);
    assert.equal(events.at(-1)?.what, 'settings', 'a new workspace shows up in bootstrap');
  } finally {
    stop();
  }
});

test('the runtime "always allow" path announces `bots` without going through a route', async () => {
  const botId = await createBot('AlwaysAllow');
  const { events, stop } = collectGlobals();
  try {
    // Exactly what `Approvals.rememberAllow` does when the user answers "始终允许": a direct `store.saveBot`,
    // no HTTP. Hooking only the routes would miss it (this is the case that reddens a route-only fix).
    platform.approvals.rememberAllow(botId, 'shell');
    assert.equal(events.at(-1)?.what, 'bots', 'a runtime bot write is announced like any other');
  } finally {
    stop();
  }
});

test('markGlobal bumps a monotonic revision for every event', () => {
  const { events, stop } = collectGlobals();
  try {
    platform.markGlobal('settings');
    platform.markGlobal('bots');
    platform.markGlobal('settings');

    assert.deepEqual(
      events.map((event) => event.what),
      ['settings', 'bots', 'settings'],
    );
    const [first, second, third] = events.map((event) => event.revision);
    assert.equal(second, first + 1, 'revision increments by one');
    assert.equal(third, second + 1);
  } finally {
    stop();
  }
});
