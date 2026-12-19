import assert from 'node:assert/strict';
import test, { afterEach } from 'node:test';
import { importWeb, readWebSource } from './helpers/web.js';

const swarmStore = await importWeb<typeof import('../web/src/store/swarmStore.js')>('store/swarmStore');

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  swarmStore.resetSwarmStoreForTest();
});

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function makeSwarm(id: string, updatedAt = 1000, boardSeq = 0) {
  return {
    id,
    botId: 'b1',
    coordinatorConversationId: 'c1',
    title: 'Test',
    goal: 'Goal',
    envId: 'local',
    repoPath: '',
    status: 'active' as const,
    pauseReason: '',
    maxMembers: 16,
    maxConcurrent: 4,
    maxBoardMessages: 240,
    botMessageCount: 0,
    maxAutoWakes: 80,
    autoWakeCount: 0,
    boardSeq,
    createdAt: 1000,
    updatedAt,
    memberCounts: { total: 1, working: 1, waiting: 0, stopped: 0, killed: 0 },
    members: [],
  };
}

function makeMsg(swarmId: string, seq: number) {
  return {
    swarmId,
    seq,
    author: 'user',
    kind: 'user_note' as const,
    mentions: [],
    urgent: false,
    body: `m${seq}`,
    createdAt: 1000 + seq,
  };
}

test('B1: initial fetch uses tail=1, incremental fetch uses afterSeq, loadOlder uses beforeSeq, and upsert merges immediately', async () => {
  const urls: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    urls.push(url);
    if (url.includes('tail=1')) {
      const msgs = Array.from({ length: 200 }, (_, i) => makeMsg('sw1', i + 41));
      return jsonResponse({ messages: msgs });
    }
    if (url.includes('beforeSeq=41')) {
      const msgs = Array.from({ length: 40 }, (_, i) => makeMsg('sw1', i + 1));
      return jsonResponse({ messages: msgs });
    }
    if (url.includes('afterSeq=241')) {
      return jsonResponse({ messages: [makeMsg('sw1', 242)] });
    }
    return jsonResponse({ messages: [] });
  }) as typeof fetch;

  await swarmStore.fetchSwarmMessages('sw1');
  assert.match(urls[0]!, /tail=1/);
  assert.equal(swarmStore.getSwarmState().messagesBySwarm.sw1?.length, 200);
  assert.equal(swarmStore.getSwarmState().messagesBySwarm.sw1?.[0]?.seq, 41);
  assert.equal(swarmStore.getSwarmState().hasOlderBySwarm.sw1, true);

  // Post returns entry immediately without resetting to earliest 200.
  swarmStore.upsertSwarmMessage('sw1', makeMsg('sw1', 241));
  assert.equal(swarmStore.getSwarmState().messagesBySwarm.sw1?.[200]?.seq, 241);

  await swarmStore.fetchSwarmMessages('sw1');
  assert.match(urls[1]!, /afterSeq=241/);
  assert.equal(swarmStore.getSwarmState().messagesBySwarm.sw1?.length, 202);
  assert.equal(swarmStore.getSwarmState().messagesBySwarm.sw1?.[201]?.seq, 242);

  await swarmStore.loadOlderSwarmMessages('sw1');
  assert.match(urls[2]!, /beforeSeq=41/);
  assert.equal(swarmStore.getSwarmState().messagesBySwarm.sw1?.length, 242);
  assert.equal(swarmStore.getSwarmState().messagesBySwarm.sw1?.[0]?.seq, 1);
  assert.equal(swarmStore.getSwarmState().hasOlderBySwarm.sw1, false);
});

test('B2/B5: stale GET never overwrites newer detail/SSE, openSwarmDrawer skips initial double fetch, and refreshActiveSwarmDrawer refreshes open drawer', async () => {
  const resolvers: Array<(res: Response) => void> = [];
  const requested: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    requested.push(url);
    return await new Promise<Response>((resolve) => {
      resolvers.push(resolve);
    });
  }) as typeof fetch;

  // Opening a new drawer does not trigger duplicate fetches (SwarmDrawer effect owns initial load).
  swarmStore.openSwarmDrawer('sw2');
  assert.equal(requested.length, 0);

  // Two overlapping detail requests: second resolves newer, first resolves older afterwards -> must keep newer.
  const p1 = swarmStore.fetchSwarmDetail('sw2');
  const p2 = swarmStore.fetchSwarmDetail('sw2');
  resolvers[1]!(jsonResponse(makeSwarm('sw2', 2000, 5)));
  await p2;
  resolvers[0]!(jsonResponse(makeSwarm('sw2', 1000, 2)));
  await p1;
  assert.equal(swarmStore.getSwarmState().details.sw2?.updatedAt, 2000);

  // Newer SSE event arriving before an in-flight older GET resolves is preserved.
  const p3 = swarmStore.fetchSwarmDetail('sw2');
  swarmStore.applySwarmEvent({
    botId: 'b1',
    conversationId: 'c1',
    swarmId: 'sw2',
    kind: 'updated',
    swarm: makeSwarm('sw2', 3000, 9),
  });
  resolvers[2]!(jsonResponse(makeSwarm('sw2', 2500, 7)));
  await p3;
  assert.equal(swarmStore.getSwarmState().details.sw2?.updatedAt, 3000);

  // Error recorded and cleared on subsequent refreshActiveSwarmDrawer success.
  const pErr = swarmStore.fetchSwarmDetail('sw2');
  resolvers[3]!(jsonResponse({ error: 'network down' }, 500));
  await pErr;
  assert.ok(swarmStore.getSwarmState().detailErrors.sw2);

  const beforeRefresh = requested.length;
  swarmStore.refreshActiveSwarmDrawer();
  assert.equal(requested.length, beforeRefresh + 2);
  resolvers[4]!(jsonResponse(makeSwarm('sw2', 3100, 10)));
  resolvers[5]!(jsonResponse({ messages: [makeMsg('sw2', 1)] }));
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(swarmStore.getSwarmState().detailErrors.sw2, undefined);
  assert.equal(swarmStore.getSwarmState().messagesBySwarm.sw2?.length, 1);
});

test('B3/B4/B6 source guards: errors surfaced, no fake active/80 defaults, forceKillMember cleared on non-409, visibilitychange wired', () => {
  const card = readWebSource('features/swarm/SwarmCard.tsx');
  assert.equal(card.includes("live?.status ?? 'active'"), false);
  assert.equal(card.includes('live?.maxAutoWakes ?? 80'), false);
  assert.match(card, /setActionError/);
  assert.match(card, /formatRepoLabel/);

  const drawer = readWebSource('features/swarm/SwarmDrawer.tsx');
  assert.match(drawer, /visibilitychange/);
  assert.match(drawer, /refreshActiveSwarmDrawer/);
  assert.match(drawer, /setActionError/);
  assert.match(drawer, /detailError/);
  assert.match(drawer, /swarm\?\.boardSeq \?\? messages\.length/);

  const members = readWebSource('features/swarm/SwarmMembersTab.tsx');
  assert.match(members, /else setForceKillMember\(null\)/);

  const threadActions = readWebSource('app/useThreadActions.ts');
  assert.match(threadActions, /console\.error\(`审批操作失败:`, err\);\s*throw err;/);

  const sysHandlers = readWebSource('app/events/systemHandlers.ts');
  assert.match(sysHandlers, /refreshActiveSwarmDrawer\(\)/);
});
