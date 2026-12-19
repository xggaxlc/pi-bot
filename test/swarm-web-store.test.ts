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

test('transcript dialog helpers: ascending seq sort/dedupe and entry classification', async () => {
  const { classifyTranscriptEntry, mergeTranscriptEntries, TRANSCRIPT_PAGE_LIMIT } = await importWeb<{
    classifyTranscriptEntry: (entry: Record<string, unknown>) => string;
    mergeTranscriptEntries: (
      existing: readonly Record<string, unknown>[],
      incoming: readonly Record<string, unknown>[],
    ) => Array<{ id: string; seq: number; text: string }>;
    TRANSCRIPT_PAGE_LIMIT: number;
  }>('features/swarm/SwarmMemberTranscriptDialog');

  assert.equal(TRANSCRIPT_PAGE_LIMIT, 100);

  const merged = mergeTranscriptEntries(
    [
      { id: 'e3', seq: 3, text: 'old' },
      { id: 'e1', seq: 1, text: 'first' },
    ],
    [
      { id: 'e2', seq: 2, text: 'second' },
      { id: 'e3', seq: 3, text: 'updated' },
    ],
  );
  assert.deepEqual(merged.map((e) => e.seq), [1, 2, 3]);
  assert.equal(merged[2]?.text, 'updated');

  assert.equal(classifyTranscriptEntry({ role: 'tool', toolName: 'bash', text: '', textChars: 120 }), 'tool');
  assert.equal(classifyTranscriptEntry({ role: 'tool', text: '' }), 'skip');
  assert.equal(classifyTranscriptEntry({ role: 'divider', text: 'reset' }), 'skip');
  assert.equal(classifyTranscriptEntry({ role: 'assistant', text: '**bold**' }), 'message');
  assert.equal(classifyTranscriptEntry({ role: 'assistant', text: '', thinkingChars: 42 }), 'message');
  assert.equal(classifyTranscriptEntry({ role: 'assistant', text: '' }), 'skip');
  assert.equal(classifyTranscriptEntry({ role: 'user', text: 'hi' }), 'message');
  assert.equal(classifyTranscriptEntry({ role: 'user', text: '', slashCommand: { raw: '/skill:demo' } }), 'message');
  assert.equal(classifyTranscriptEntry({ role: 'bot-file', text: '', attachments: [{ kind: 'file', name: 'a.txt' }] }), 'message');
  assert.equal(classifyTranscriptEntry({ role: 'swarm-wake', text: '', swarmWake: { swarmId: 'sw1', fromSeq: 1, toSeq: 2, count: 2, authors: ['a'], preview: '', at: 1 } }), 'swarm-wake');
  assert.equal(classifyTranscriptEntry({ role: 'swarm-card', text: '', swarmCard: { swarmId: 'sw1', botId: 'b1', title: 'Room', goal: 'g', at: 1 } }), 'swarm-card');
  assert.equal(classifyTranscriptEntry({ role: 'note', text: 'note text' }), 'summary');
  assert.equal(classifyTranscriptEntry({ role: 'note', text: '' }), 'skip');
  assert.equal(classifyTranscriptEntry({ role: 'task-card', text: '', taskId: 't1' }), 'summary');
  assert.equal(classifyTranscriptEntry({ role: 'scheduled-report', text: '', title: 'Daily' }), 'summary');
  assert.equal(classifyTranscriptEntry({ role: 'system', text: '' }), 'skip');
});

test('transcript dialog source guards: reuses ToolExecutionCard, MessageRenderer, Suspense, DialogShell, error+retry, load earlier', () => {
  const src = readWebSource('features/swarm/SwarmMemberTranscriptDialog.tsx');
  assert.match(src, /<ToolExecutionCard/);
  assert.match(src, /toolArgsPreview=\{entry\.toolArgsPreview\}/);
  assert.match(src, /textChars=\{entry\.textChars\}/);
  assert.match(src, /status=\{entry\.failed \? 'error' : 'success'\}/);
  assert.match(src, /<MessageRenderer/);
  assert.match(src, /thinkingEntryId=\{entry\.id\}/);
  assert.match(src, /<Suspense/);
  assert.match(src, /<DialogShell/);
  assert.match(src, /overscroll-contain/);
  assert.match(src, /swarm.members.transcriptLoadError/);
  assert.match(src, /swarm.action.retry/);
  assert.match(src, /cursor=/);
  assert.equal(src.includes("'—'"), false);
});

test('P1-B: posting during in-flight initial tail keeps tail load and sets hasOlderBySwarm', async () => {
  const urls: string[] = [];
  const resolvers: Array<(res: Response) => void> = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    urls.push(String(input));
    return await new Promise<Response>((resolve) => {
      resolvers.push(resolve);
    });
  }) as typeof fetch;

  // Initial tail load is in flight.
  const firstTail = swarmStore.fetchSwarmMessages('sw_p1b');
  assert.match(urls[0]!, /tail=1/);

  // User sends msg #241 before firstTail returns (matches SwarmBoardTab handleSend).
  swarmStore.upsertSwarmMessage('sw_p1b', makeMsg('sw_p1b', 241));
  const secondFetch = swarmStore.fetchSwarmMessages('sw_p1b');
  // Must STILL request tail=1 (not incremental afterSeq=241), otherwise history/hasOlder is permanently lost.
  assert.match(urls[1]!, /tail=1/);

  // Resolve second request with tail 42..241, then stale first request with empty.
  const tail200 = Array.from({ length: 200 }, (_, i) => makeMsg('sw_p1b', i + 42));
  resolvers[1]!(jsonResponse({ messages: tail200 }));
  await secondFetch;
  resolvers[0]!(jsonResponse({ messages: [] }));
  await firstTail;

  assert.equal(swarmStore.getSwarmState().loadedInitialBySwarm.sw_p1b, true);
  assert.equal(swarmStore.getSwarmState().hasOlderBySwarm.sw_p1b, true);
  assert.equal(swarmStore.getSwarmState().messagesBySwarm.sw_p1b?.length, 200);
  assert.equal(swarmStore.getSwarmState().messagesBySwarm.sw_p1b?.[0]?.seq, 42);
  assert.equal(swarmStore.getSwarmState().messagesBySwarm.sw_p1b?.[199]?.seq, 241);

  // Subsequent fetch now switches cleanly to incremental afterSeq=241.
  const incFetch = swarmStore.fetchSwarmMessages('sw_p1b');
  assert.match(urls[2]!, /afterSeq=241/);
  resolvers[2]!(jsonResponse({ messages: [makeMsg('sw_p1b', 242)] }));
  await incFetch;
  assert.equal(swarmStore.getSwarmState().messagesBySwarm.sw_p1b?.length, 201);
});

test('P2: mergeSwarmList preserves existing swarms missing from incoming, upsertMember guards updatedAt', async () => {
  const s1 = makeSwarm('sw_keep', 2000, 1);
  const s2 = makeSwarm('sw_inc', 2000, 2);
  const memberNew = {
    swarmId: 'sw_keep',
    name: 'dev',
    botId: 'b1',
    conversationId: 'c2',
    role: 'worker' as const,
    state: 'working' as const,
    workspaceMode: 'inherit' as const,
    workspacePath: '',
    workspaceBranch: '',
    baseCommit: '',
    lastDeliveredSeq: 5,
    lastReadSeq: 5,
    wakeCount: 2,
    error: '',
    createdAt: 1000,
    updatedAt: 3000,
  };
  const memberOld = { ...memberNew, state: 'stopped' as const, updatedAt: 1500 };

  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes('/api/swarms/sw_keep')) {
      return jsonResponse({ ...s1, members: [memberNew] });
    }
    return jsonResponse({ swarms: [s2] });
  }) as typeof fetch;

  await swarmStore.fetchSwarmDetail('sw_keep');
  await swarmStore.fetchSwarmsForConversation('c1');
  const ids = (swarmStore.getSwarmState().byConversation.c1 ?? []).map((s) => s.id);
  assert.deepEqual(ids, ['sw_inc', 'sw_keep']);

  swarmStore.applySwarmEvent({
    botId: 'b1',
    conversationId: 'c1',
    swarmId: 'sw_keep',
    kind: 'member',
    swarm: { ...s1, updatedAt: 2500 },
    member: memberOld,
  });
  assert.equal(swarmStore.getSwarmState().details.sw_keep?.members[0]?.state, 'working');
  assert.equal(swarmStore.getSwarmState().details.sw_keep?.members[0]?.updatedAt, 3000);
});
