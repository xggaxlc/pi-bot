import assert from 'node:assert/strict';
import test, { afterEach } from 'node:test';
import { h, importWeb, readWebSource } from './helpers/web.js';
import { renderElement, renderer } from './helpers/web-render.js';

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

test('#929 incremental refresh backfills missed seq after SSE/self-post advances max seq', async () => {
  const urls: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    urls.push(url);
    if (url.includes('/api/swarms/sw_gap/messages')) {
      if (url.includes('tail=1')) {
        return jsonResponse({ messages: [makeMsg('sw_gap', 1), makeMsg('sw_gap', 2)] });
      }
      if (url.includes('afterSeq=2')) {
        return jsonResponse({ messages: [makeMsg('sw_gap', 3), makeMsg('sw_gap', 4)] });
      }
      return jsonResponse({ messages: [] });
    }
    if (url.includes('/api/swarms/sw_tail_gap/messages')) {
      if (url.includes('tail=1')) {
        return jsonResponse({ messages: Array.from({ length: 200 }, (_, i) => makeMsg('sw_tail_gap', i + 41)) });
      }
      if (url.includes('afterSeq=240')) {
        return jsonResponse({ messages: [makeMsg('sw_tail_gap', 241), makeMsg('sw_tail_gap', 242)] });
      }
      return jsonResponse({ messages: [] });
    }
    return jsonResponse({ messages: [] });
  }) as typeof fetch;

  await swarmStore.fetchSwarmMessages('sw_gap');
  assert.deepEqual(swarmStore.getSwarmState().messagesBySwarm.sw_gap?.map((m) => m.seq), [1, 2]);

  // Self-post entry arrives first and advances max cached seq to 4 while seq 3 was missed.
  swarmStore.upsertSwarmMessage('sw_gap', makeMsg('sw_gap', 4));
  assert.deepEqual(swarmStore.getSwarmState().messagesBySwarm.sw_gap?.map((m) => m.seq), [1, 2, 4]);

  await swarmStore.fetchSwarmMessages('sw_gap');
  assert.match(urls[urls.length - 1]!, /afterSeq=2/);
  assert.deepEqual(swarmStore.getSwarmState().messagesBySwarm.sw_gap?.map((m) => m.seq), [1, 2, 3, 4]);

  // SSE frame advances max cached seq beyond the contiguous tail frontier (240 -> 242).
  await swarmStore.fetchSwarmMessages('sw_tail_gap');
  swarmStore.applySwarmEvent({
    botId: 'b1',
    conversationId: 'c1',
    swarmId: 'sw_tail_gap',
    kind: 'message',
    swarm: makeSwarm('sw_tail_gap', 2000, 242),
    message: makeMsg('sw_tail_gap', 242),
  });
  assert.equal(swarmStore.getSwarmState().messagesBySwarm.sw_tail_gap?.length, 201);
  assert.equal(swarmStore.getSwarmState().messagesBySwarm.sw_tail_gap?.[200]?.seq, 242);

  await swarmStore.fetchSwarmMessages('sw_tail_gap');
  assert.match(urls[urls.length - 1]!, /afterSeq=240/);
  const tailSeqs = swarmStore.getSwarmState().messagesBySwarm.sw_tail_gap?.map((m) => m.seq) ?? [];
  assert.equal(tailSeqs.length, 202);
  assert.equal(tailSeqs[0], 41);
  assert.equal(tailSeqs[199], 240);
  assert.deepEqual(tailSeqs.slice(200), [241, 242]);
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
  assert.equal(swarmStore.getSwarmState().activeDrawerTab, 'progress');
  swarmStore.setSwarmDrawerTab('board');
  assert.equal(swarmStore.getSwarmState().activeDrawerTab, 'board');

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

test('B3/B4/B6 source guards: errors surfaced, no fake active/80 defaults, no repoPath/worktree/forceKill UI, visibilitychange wired', () => {
  const card = readWebSource('features/swarm/SwarmCard.tsx');
  assert.equal(card.includes("live?.status ?? 'active'"), false);
  assert.equal(card.includes('live?.maxAutoWakes ?? 80'), false);
  assert.equal(card.includes('swarm.card.wakeBudget'), false);
  assert.equal(card.includes('wakePct'), false);
  assert.match(card, /setActionError/);
  assert.equal(card.includes('formatRepoLabel'), false);
  assert.equal(card.includes('repoPath'), false);
  assert.equal(card.includes('pendingApprovals'), false);
  assert.equal(card.includes('countPendingApprovalsForSwarm'), false);

  const drawer = readWebSource('features/swarm/SwarmDrawer.tsx');
  assert.match(drawer, /visibilitychange/);
  assert.match(drawer, /refreshActiveSwarmDrawer/);
  assert.match(drawer, /setActionError/);
  assert.match(drawer, /detailError/);
  assert.match(drawer, /swarm\?\.boardSeq \?\? messages\.length/);
  assert.match(drawer, /<SwarmProgressTab swarm=\{swarm\} messages=\{messages\} \/>/);
  assert.match(drawer, /value: 'progress'/);
  assert.equal(drawer.includes('flex-nowrap overflow-x-auto sm:flex-wrap gap-1.5'), false);
  assert.equal(drawer.includes('overviewSummary'), false);
  assert.equal(drawer.includes('SwarmApprovalsChangesTab'), false);
  assert.equal(drawer.includes("value: 'changes'"), false);

  const progress = readWebSource('features/swarm/SwarmProgressTab.tsx');
  assert.match(progress, /overscroll-contain/);
  assert.equal(progress.includes('line-through'), false);
  assert.match(progress, /g\.note\?\.trim\(\)/);
  assert.match(progress, /overviewSummary/);
  assert.match(progress, /swarm\.progress\.empty/);
  assert.match(progress, /swarm\.progress\.openBoard/);
  assert.equal(progress.includes('overflow-x-auto'), false);

  const wakeRow = readWebSource('features/swarm/SwarmWakeRow.tsx');
  assert.match(wakeRow, /openSwarmDrawer\(wake\.swarmId, 'board'\)/);

  const members = readWebSource('features/swarm/SwarmMembersTab.tsx');
  assert.equal(members.includes('forceKillMember'), false);
  assert.equal(members.includes('blockedByChanges'), false);
  assert.equal(members.includes("workspaceMode === 'worktree'"), false);
  assert.match(members, /const isSwarmMutable = swarm\.status === 'active' \|\| swarm\.status === 'paused';/);
  assert.match(members, /const canKill = isSwarmMutable && member\.state !== 'killed';/);
  assert.match(members, /\{canKill && \(/);
  assert.match(members, /resolveWorkModelLabel/);
  assert.match(members, /data-testid="swarm-member-model-badge"/);
  assert.match(members, /data-testid="swarm-member-thinking-badge"/);
  assert.match(members, /formatThinkingLabel/);
  assert.match(members, /getThinkingLabel/);
  assert.match(members, /ws\.collab\.thinkingTitle/);
  assert.equal(members.includes('<select'), false);
  assert.equal(members.includes('switchSwarmMemberModel'), false);
  assert.equal(members.includes('handleModelChange'), false);
  assert.equal(members.includes('canEdit'), false);
  assert.equal(members.includes('swarm.members.defaultModel'), false);
  assert.equal(members.includes('swarm.members.thinking'), false);

  const swarmApi = readWebSource('lib/api/swarms.ts');
  assert.equal(swarmApi.includes('switchSwarmMemberModel'), false);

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
  assert.match(src, /<ProcessStepGroup key=\{processGroup\.id\} group=\{processGroup\} flush \/>/);
  assert.match(src, /buildFoldedProcessLayout\(/);
  assert.match(src, /alignSendFileEntries\(/);
  assert.match(src, /processLayout\.hidden\.has\(index\)/);
  assert.match(src, /processLayout\.thinkingFolded\.has\(index\)/);
  assert.match(src, /\[entries, conversationId, locale, toolLabelsVersion\]/);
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

test('transcript view layout: folds consecutive thinking/tools, folds trailing thinking, and preserves swarm rows in seq order', async () => {
  const { buildTranscriptView } = await importWeb<{
    buildTranscriptView: (
      entries: readonly Record<string, unknown>[],
      fallbackConversationId?: string,
    ) => {
      visibleEntries: Array<Record<string, unknown>>;
      processLayout: {
        anchors: Map<number, { thinkingCount: number; toolCount: number; items: Array<{ conversationId?: string }> }>;
        hidden: Set<number>;
        thinkingFolded: Set<number>;
      };
    };
  }>('features/swarm/SwarmMemberTranscriptDialog');

  const view = buildTranscriptView(
    [
      { id: 'd0', seq: 0, role: 'divider', text: 'reset' },
      { id: 't_empty', seq: 1, role: 'tool', text: '' },
      { id: 'a_empty', seq: 2, role: 'assistant', text: '' },
      { id: 'a_think', seq: 3, role: 'assistant', text: '', thinkingChars: 40 },
      { id: 't1', seq: 4, role: 'tool', toolName: 'bash', text: 'ok' },
      { id: 't2', seq: 5, role: 'tool', toolName: 'read_file', text: 'done', conversationId: 'conv_explicit' },
      { id: 'a_reply', seq: 6, role: 'assistant', text: 'Finished step 1', thinkingChars: 18 },
      {
        id: 'wake1',
        seq: 7,
        role: 'swarm-wake',
        text: '',
        swarmWake: { swarmId: 'sw1', fromSeq: 1, toSeq: 2, count: 2, authors: ['lead'], preview: '', at: 10 },
      },
      { id: 't3', seq: 8, role: 'tool', toolName: 'bash', text: 'step 2' },
      {
        id: 'card1',
        seq: 9,
        role: 'swarm-card',
        text: '',
        swarmCard: { swarmId: 'sw1', botId: 'b1', title: 'Room', goal: 'g', at: 11 },
      },
      { id: 't4', seq: 10, role: 'tool', toolName: 'bash', text: 'step 3' },
    ],
    'conv_member',
  );

  // divider and empty placeholders skipped; swarm-wake and swarm-card kept in exact seq order
  assert.deepEqual(
    view.visibleEntries.map((e) => e.id),
    ['a_think', 't1', 't2', 'a_reply', 'wake1', 't3', 'card1', 't4'],
  );

  // fallbackConversationId applied only when missing
  assert.equal(view.visibleEntries[0]?.conversationId, 'conv_member');
  assert.equal(view.visibleEntries[2]?.conversationId, 'conv_explicit');

  // first burst [a_think, t1, t2] folded into index 0, plus trailing thinking from a_reply (index 3)
  const g1 = view.processLayout.anchors.get(0);
  assert.ok(g1);
  assert.equal(g1.thinkingCount, 2);
  assert.equal(g1.toolCount, 2);
  assert.equal(g1.items[0]?.conversationId, 'conv_member');
  assert.equal(g1.items[2]?.conversationId, 'conv_explicit');
  assert.equal(view.processLayout.hidden.has(1), true);
  assert.equal(view.processLayout.hidden.has(2), true);
  assert.equal(view.processLayout.thinkingFolded.has(3), true);

  // swarm-wake (index 4) and swarm-card (index 6) split t3 (index 5) and t4 (index 7)
  const g2 = view.processLayout.anchors.get(5);
  const g3 = view.processLayout.anchors.get(7);
  assert.ok(g2);
  assert.ok(g3);
  assert.equal(g2.toolCount, 1);
  assert.equal(g3.toolCount, 1);
});

test('SwarmMembersTab renders read-only model and thinking badges without a select element', async () => {
  const { SwarmMembersTab } = await importWeb<{
    SwarmMembersTab: (props: { swarm: Record<string, unknown>; availableModels: Record<string, unknown>[] }) => unknown;
  }>('features/swarm/SwarmMembersTab');

  const baseMember = {
    swarmId: 'sw1',
    botId: 'b1',
    conversationId: 'c1',
    role: 'worker',
    state: 'waiting',
    lastDeliveredSeq: 2,
    lastReadSeq: 2,
    wakeCount: 3,
    error: '',
    createdAt: 1000,
    updatedAt: 1000,
  };

  const tree = renderElement(
    h(SwarmMembersTab, {
      swarm: {
        ...makeSwarm('sw1'),
        members: [
          {
            ...baseMember,
            name: 'alpha',
            modelProvider: 'anthropic',
            modelId: 'claude-sonnet-4-5',
            thinkingLevel: 'xhigh',
          },
          {
            ...baseMember,
            name: 'beta',
            modelProvider: 'openai',
            modelId: 'unknown-model',
            thinkingLevel: '   ',
          },
          {
            ...baseMember,
            name: 'gamma',
            modelId: 'solo-model',
          },
          {
            ...baseMember,
            name: 'delta',
          },
        ],
      },
      availableModels: [
        {
          id: 'claude-sonnet-4-5',
          name: 'Claude Sonnet 4.5',
          provider: 'anthropic',
          thinkingLevels: ['off', 'low', 'medium', 'high', 'xhigh'],
          contextWindow: 200000,
        },
      ],
    }),
  );

  try {
    assert.equal(tree.root.findAllByType('select').length, 0);

    const modelBadges = tree.root.findAll((node: any) => node.props?.['data-testid'] === 'swarm-member-model-badge');
    assert.equal(modelBadges.length, 3);
    assert.equal(modelBadges[0]?.props.title, 'anthropic/claude-sonnet-4-5');
    assert.equal(modelBadges[1]?.props.title, 'openai/unknown-model');
    assert.equal(modelBadges[2]?.props.title, 'solo-model');

    const modelTexts = modelBadges.map((badge: any) =>
      badge
        .findAll((node: any) => typeof node.children?.[0] === 'string')
        .flatMap((node: any) => node.children.filter((c: unknown) => typeof c === 'string'))
        .join(''),
    );
    assert.deepEqual(modelTexts, ['Claude Sonnet 4.5', 'unknown-model', 'solo-model']);

    const thinkingBadges = tree.root.findAll((node: any) => node.props?.['data-testid'] === 'swarm-member-thinking-badge');
    assert.equal(thinkingBadges.length, 1);
    assert.match(String(thinkingBadges[0]?.props.title), /XHigh/);
    assert.equal(
      thinkingBadges[0]
        ?.findAll((node: any) => node.type === 'span')
        .some((node: any) => node.children?.includes('XHigh')),
      true,
    );
  } finally {
    tree.unmount();
  }
});

test('SwarmMembersTab groups by state (working first), collapses killed, shows stop reasons, and expands error', async () => {
  const { SwarmMembersTab } = await importWeb<{
    SwarmMembersTab: (props: {
      swarm: Record<string, unknown>;
      availableModels: Record<string, unknown>[];
      messages?: Record<string, unknown>[];
    }) => unknown;
  }>('features/swarm/SwarmMembersTab');

  const baseMember = {
    swarmId: 'sw1',
    botId: 'b1',
    conversationId: 'c1',
    role: 'worker',
    lastDeliveredSeq: 2,
    lastReadSeq: 2,
    wakeCount: 3,
    error: '',
    createdAt: 1000,
    updatedAt: 1000,
  };

  const longError = 'Wake failed: ';
  const fullError = longError + 'detail segment '.repeat(12);

  const tree = renderElement(
    h(SwarmMembersTab, {
      swarm: {
        ...makeSwarm('sw1'),
        members: [
          { ...baseMember, name: 'w1', state: 'working', role: 'worker' },
          { ...baseMember, name: 'w2', state: 'waiting', role: 'verifier' },
          { ...baseMember, name: 'w3', state: 'stopped', role: 'worker', error: fullError },
          { ...baseMember, name: 'w4', state: 'killed', role: 'worker' },
          { ...baseMember, name: 'w5', state: 'working', role: 'worker' },
        ],
      },
      availableModels: [],
      messages: [
        { swarmId: 'sw1', seq: 1, author: 'w1', kind: 'update', mentions: [], urgent: false, body: 'hello', createdAt: 1700000000000 },
        { swarmId: 'sw1', seq: 2, author: 'w1', kind: 'verdict', mentions: [], urgent: false, body: 'done', createdAt: 1700000060000 },
      ],
    }),
  );

  try {
    const groups = tree.root.findAll((node: any) => node.props?.['data-testid'] === 'swarm-member-group');
    assert.deepEqual(
      groups.map((g: any) => g.props['data-group']),
      ['working', 'stopped', 'waiting', 'killed'],
    );

    // Killed group starts collapsed.
    const initialCards = tree.root.findAll((node: any) => node.props?.['data-testid'] === 'swarm-member-card');
    assert.equal(initialCards.length, 4);
    assert.deepEqual(
      initialCards.map((card: any) => card.props['data-state']),
      ['working', 'working', 'stopped', 'waiting'],
    );

    // Expand killed group.
    const killedToggle = groups[3]!.findByType('button');
    assert.equal(killedToggle.props['aria-expanded'], false);
    renderer.act(() => {
      killedToggle.props.onClick();
    });
    assert.equal(killedToggle.props['aria-expanded'], true);

    const cards = tree.root.findAll((node: any) => node.props?.['data-testid'] === 'swarm-member-card');
    assert.equal(cards.length, 5);
    assert.deepEqual(
      cards.map((card: any) => card.props['data-state']),
      ['working', 'working', 'stopped', 'waiting', 'killed'],
    );

    const stateBadges = tree.root.findAll((node: any) => node.props?.['data-testid'] === 'swarm-member-state-badge');
    const badgeClassesByState = new Map<string, string>();
    for (const badge of stateBadges) {
      badgeClassesByState.set(badge.props['data-state'], String(badge.props.className));
      assert.equal(badge.findAllByType('svg').length, 1);
    }
    assert.equal(badgeClassesByState.size, 4);
    assert.equal(new Set(badgeClassesByState.values()).size, 4);
    assert.match(badgeClassesByState.get('working')!, /sky-/);
    assert.ok(badgeClassesByState.get('waiting')!.includes('bg-[var(--bg-surface-2)]'));
    assert.match(badgeClassesByState.get('stopped')!, /amber-/);
    assert.match(badgeClassesByState.get('killed')!, /rose-/);

    const workingIcon = stateBadges[0]?.findByType('svg');
    assert.match(String(workingIcon?.props.className), /animate-spin/);

    const killedCard = cards[4];
    assert.match(String(killedCard?.props.className), /border-dashed/);
    assert.equal(
      killedCard?.findAll((node: any) => node.type === 'span' && String(node.props?.className ?? '').includes('line-through')).length,
      1,
    );
    const killedButtons = killedCard?.findAllByType('button') ?? [];
    assert.equal(killedButtons.length, 1);
    assert.ok(killedButtons[0]?.props['aria-label']);
    assert.ok(killedButtons[0]?.props.title);

    const workingButtons = cards[0]?.findAllByType('button') ?? [];
    assert.equal(workingButtons.length, 2);
    for (const btn of workingButtons) {
      assert.ok(btn.props['aria-label']);
      assert.ok(btn.props.title);
    }

    const errorBtn = tree.root.find((node: any) => node.props?.['data-testid'] === 'swarm-member-error');
    assert.equal(errorBtn.props['aria-expanded'], false);
    assert.equal(errorBtn.props.title, fullError);
    assert.match(String(errorBtn.findAllByType('span')[0]?.props.className), /truncate/);

    renderer.act(() => {
      errorBtn.props.onClick();
    });
    assert.equal(errorBtn.props['aria-expanded'], true);
    assert.match(String(errorBtn.findAllByType('span')[0]?.props.className), /break-words/);
  } finally {
    tree.unmount();
  }
});

test('SwarmMembersTab aligns completed swarm members into ended / failed_terminal / killed_terminal', async () => {
  const { SwarmMembersTab } = await importWeb<{
    SwarmMembersTab: (props: { swarm: Record<string, unknown>; availableModels: Record<string, unknown>[] }) => unknown;
  }>('features/swarm/SwarmMembersTab');

  const baseMember = {
    swarmId: 'sw1',
    botId: 'b1',
    conversationId: 'c1',
    role: 'worker',
    lastDeliveredSeq: 2,
    lastReadSeq: 2,
    wakeCount: 2,
    error: '',
    createdAt: 1000,
    updatedAt: 1000,
  };

  const tree = renderElement(
    h(SwarmMembersTab, {
      swarm: {
        ...makeSwarm('sw1'),
        status: 'completed',
        members: [
          { ...baseMember, name: 'codebuddy', state: 'stopped' },
          { ...baseMember, name: 'agy', state: 'waiting' },
          { ...baseMember, name: 'boom', state: 'stopped', error: 'timeout' },
        ],
      },
      availableModels: [],
    }),
  );

  try {
    const groups = tree.root.findAll((node: any) => node.props?.['data-testid'] === 'swarm-member-group');
    assert.deepEqual(
      groups.map((g: any) => g.props['data-group']),
      ['failed_terminal', 'ended'],
    );
    const endedBadges = groups[1]!.findAll((node: any) => node.props?.['data-testid'] === 'swarm-member-state-badge');
    assert.equal(endedBadges.length, 2);
    for (const badge of endedBadges) {
      assert.equal(String(badge.props.className).includes('amber-'), false);
    }
  } finally {
    tree.unmount();
  }
});

test('SwarmMembersTab tolerates unknown member states: fallback card meta, no crash, grouped in unknown section', async () => {
  const { SwarmMembersTab } = await importWeb<{
    SwarmMembersTab: (props: { swarm: Record<string, unknown>; availableModels: Record<string, unknown>[] }) => unknown;
  }>('features/swarm/SwarmMembersTab');

  const baseMember = {
    swarmId: 'sw1',
    botId: 'b1',
    conversationId: 'c1',
    role: 'worker',
    lastDeliveredSeq: 2,
    lastReadSeq: 2,
    wakeCount: 3,
    error: '',
    createdAt: 1000,
    updatedAt: 1000,
  };

  const tree = renderElement(
    h(SwarmMembersTab, {
      swarm: {
        ...makeSwarm('sw1'),
        members: [
          { ...baseMember, name: 'w1', state: 'working', role: 'worker' },
          { ...baseMember, name: 'w2', state: 'paused', role: 'worker' },
          { ...baseMember, name: 'w3', state: 'waiting', role: 'verifier' },
        ],
      },
      availableModels: [],
    }),
  );

  try {
    const groups = tree.root.findAll((node: any) => node.props?.['data-testid'] === 'swarm-member-group');
    assert.deepEqual(
      groups.map((g: any) => g.props['data-group']),
      ['working', 'waiting', 'unknown'],
    );
    const cards = tree.root.findAll((node: any) => node.props?.['data-testid'] === 'swarm-member-card');
    assert.equal(cards.length, 3);
    assert.deepEqual(
      cards.map((card: any) => card.props['data-state']),
      ['working', 'waiting', 'paused'],
    );

    const unknownBadge = cards[2]!.findAll(
      (node: any) => node.props?.['data-testid'] === 'swarm-member-state-badge',
    )[0];
    assert.equal(unknownBadge.props['data-state'], 'paused');
    assert.equal(unknownBadge.findAllByType('svg').length, 1);
    assert.equal(
      unknownBadge
        .findAll((node: any) => typeof node.children?.[0] === 'string')
        .flatMap((node: any) => node.children.filter((c: unknown) => typeof c === 'string'))
        .join(''),
      'paused',
    );
  } finally {
    tree.unmount();
  }
});

test('G: SSE message frame before initial tail load is kept and tail merge dedupes', async () => {
  swarmStore.applySwarmEvent({
    botId: 'b1',
    conversationId: 'c1',
    swarmId: 'sw_sse_first',
    kind: 'message',
    swarm: makeSwarm('sw_sse_first', 2000, 3),
    message: makeMsg('sw_sse_first', 3),
  });
  assert.deepEqual(
    swarmStore.getSwarmState().messagesBySwarm.sw_sse_first?.map((m) => m.seq),
    [3],
    'message frame before messages were loaded must still be stored',
  );

  let requested = '';
  globalThis.fetch = (async (input: string | URL | Request) => {
    requested = String(input);
    return jsonResponse({
      messages: [makeMsg('sw_sse_first', 1), makeMsg('sw_sse_first', 2), makeMsg('sw_sse_first', 3)],
    });
  }) as typeof fetch;

  await swarmStore.fetchSwarmMessages('sw_sse_first');
  assert.match(requested, /tail=1/);
  assert.deepEqual(
    swarmStore.getSwarmState().messagesBySwarm.sw_sse_first?.map((m) => m.seq),
    [1, 2, 3],
    'tail merge should fill earlier messages and not duplicate seq 3',
  );
  assert.equal(swarmStore.getSwarmState().loadedInitialBySwarm.sw_sse_first, true);
});

test('swarmStore pagination: uses limit=50, preserves loaded cursor on refresh, updates counts on SSE events', async () => {
  const urls: string[] = [];
  const p1Items = [
    { ...makeSwarm('sw_p1_act', 5000, 1), status: 'active' as const, createdAt: 5000 },
    { ...makeSwarm('sw_p1_done', 4000, 1), status: 'completed' as const, createdAt: 4000 },
  ];
  const p2Items = [
    { ...makeSwarm('sw_p2_done', 2000, 1), status: 'cancelled' as const, createdAt: 2000 },
  ];
  let step = 0;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    urls.push(url);
    step += 1;
    if (step === 1) {
      return jsonResponse({
        swarms: p1Items,
        nextCursor: 'c-page-2',
        counts: { total: 4, active: 1, archived: 3 },
      });
    }
    if (step === 2) {
      return jsonResponse({
        swarms: p2Items,
        nextCursor: 'c-page-3',
        counts: { total: 4, active: 1, archived: 3 },
      });
    }
    // Page 1 refresh after page 2 was already loaded: must keep cursor c-page-3.
    return jsonResponse({
      swarms: p1Items,
      nextCursor: 'c-page-2',
      counts: { total: 4, active: 1, archived: 3 },
    });
  }) as typeof fetch;

  await swarmStore.fetchSwarmsForConversation('c1');
  assert.match(urls[0]!, /limit=50/);
  assert.deepEqual(swarmStore.getSwarmState().paginationByConversation.c1, {
    counts: { total: 4, active: 1, archived: 3 },
    nextCursor: 'c-page-2',
    hasMorePagesLoaded: false,
    loadingMore: false,
    loadMoreError: null,
  });

  // Old terminal swarm strictly older than loaded archived window must not inflate counts or leak in.
  swarmStore.applySwarmEvent({
    botId: 'b1',
    conversationId: 'c1',
    swarmId: 'sw_ancient',
    kind: 'updated',
    swarm: { ...makeSwarm('sw_ancient', 1000, 1), status: 'completed', createdAt: 1000 },
  });
  assert.equal(swarmStore.getSwarmState().paginationByConversation.c1?.counts.archived, 3);
  assert.equal(swarmStore.getSwarmState().byConversation.c1?.some((s) => s.id === 'sw_ancient'), false);

  // Load page 2 -> appends after page 1 and advances cursor.
  await swarmStore.loadMoreSwarmsForConversation('c1');
  assert.match(urls[1]!, /cursor=c-page-2/);
  assert.deepEqual(
    swarmStore.getSwarmState().byConversation.c1?.map((s) => s.id),
    ['sw_p1_act', 'sw_p1_done', 'sw_p2_done'],
  );
  assert.equal(swarmStore.getSwarmState().paginationByConversation.c1?.nextCursor, 'c-page-3');
  assert.equal(swarmStore.getSwarmState().paginationByConversation.c1?.hasMorePagesLoaded, true);

  // Background page 1 refresh keeps page 2 rows and preserves cursor c-page-3.
  await swarmStore.fetchSwarmsForConversation('c1');
  assert.equal(swarmStore.getSwarmState().paginationByConversation.c1?.nextCursor, 'c-page-3');
  assert.equal(swarmStore.getSwarmState().byConversation.c1?.some((s) => s.id === 'sw_p2_done'), true);

  // Existing active swarm transitions to completed -> moves count from active to archived without doubling.
  swarmStore.applySwarmEvent({
    botId: 'b1',
    conversationId: 'c1',
    swarmId: 'sw_p1_act',
    kind: 'updated',
    swarm: { ...p1Items[0]!, status: 'completed', updatedAt: 6000 },
  });
  assert.deepEqual(swarmStore.getSwarmState().paginationByConversation.c1?.counts, {
    total: 4,
    active: 0,
    archived: 4,
  });

  // Brand-new active swarm arriving via SSE increments total and active once.
  swarmStore.applySwarmEvent({
    botId: 'b1',
    conversationId: 'c1',
    swarmId: 'sw_new_act',
    kind: 'updated',
    swarm: { ...makeSwarm('sw_new_act', 7000, 1), status: 'active', createdAt: 7000 },
  });
  assert.deepEqual(swarmStore.getSwarmState().paginationByConversation.c1?.counts, {
    total: 5,
    active: 1,
    archived: 4,
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeTerminalSwarm(id: string, createdAt: number, updatedAt = createdAt) {
  return {
    ...makeSwarm(id, updatedAt, 1),
    status: 'completed' as const,
    createdAt,
  };
}

test('#952: overlapping background page-1 refresh and loadMore must keep counts at 55 without double counting', async () => {
  const all55 = Array.from({ length: 55 }, (_, i) => {
    const idx = i + 1;
    const id = `sw_${String(idx).padStart(2, '0')}`;
    return makeTerminalSwarm(id, (56 - idx) * 1000);
  });
  const page1 = all55.slice(0, 50);
  const page2 = all55.slice(50);
  const refreshDeferred = deferred<Response>();
  let call = 0;

  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    call += 1;
    if (call === 1) {
      return jsonResponse({
        swarms: page1,
        nextCursor: 'cursor-50',
        counts: { total: 55, active: 0, archived: 55 },
      });
    }
    if (url.includes('cursor=cursor-50')) {
      return jsonResponse({
        swarms: page2,
        nextCursor: null,
        counts: { total: 55, active: 0, archived: 55 },
      });
    }
    // Delayed background page-1 refresh: response already reflects 50/55 before loadMore commits.
    return refreshDeferred.promise;
  }) as typeof fetch;

  await swarmStore.fetchSwarmsForConversation('c1');
  assert.equal(swarmStore.getSwarmState().byConversation.c1?.length, 50);
  assert.deepEqual(swarmStore.getSwarmState().paginationByConversation.c1?.counts, {
    total: 55,
    active: 0,
    archived: 55,
  });

  const refreshPromise = swarmStore.fetchSwarmsForConversation('c1');
  await swarmStore.loadMoreSwarmsForConversation('c1');
  assert.equal(swarmStore.getSwarmState().byConversation.c1?.length, 55);
  assert.equal(swarmStore.getSwarmState().paginationByConversation.c1?.nextCursor, null);
  assert.deepEqual(swarmStore.getSwarmState().paginationByConversation.c1?.counts, {
    total: 55,
    active: 0,
    archived: 55,
  });

  refreshDeferred.resolve(
    jsonResponse({
      swarms: page1,
      nextCursor: 'cursor-50',
      counts: { total: 55, active: 0, archived: 55 },
    }),
  );
  await refreshPromise;

  assert.equal(swarmStore.getSwarmState().byConversation.c1?.length, 55);
  assert.equal(swarmStore.getSwarmState().paginationByConversation.c1?.nextCursor, null);
  assert.deepEqual(swarmStore.getSwarmState().paginationByConversation.c1?.counts, {
    total: 55,
    active: 0,
    archived: 55,
  });
});

test('#952: in-flight page-1 refresh adds delta only for SSE inserts absent from response, never for loadMore rows', async () => {
  const all55 = Array.from({ length: 55 }, (_, i) => {
    const idx = i + 1;
    const id = `sw_${String(idx).padStart(2, '0')}`;
    return makeTerminalSwarm(id, (56 - idx) * 1000);
  });
  const page1 = all55.slice(0, 50);
  const page2 = all55.slice(50);
  const sw56 = { ...makeSwarm('sw_56', 60_000, 1), status: 'active' as const, createdAt: 60_000 };

  // Subcase A: page-1 refresh does NOT contain sw_56, loadMore lands page2, SSE inserts sw_56 -> 56/1/55 (not 61).
  const refreshA = deferred<Response>();
  let call = 0;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    call += 1;
    if (call === 1) {
      return jsonResponse({ swarms: page1, nextCursor: 'cursor-50', counts: { total: 55, active: 0, archived: 55 } });
    }
    if (url.includes('cursor=cursor-50')) {
      return jsonResponse({ swarms: page2, nextCursor: null, counts: { total: 55, active: 0, archived: 55 } });
    }
    return refreshA.promise;
  }) as typeof fetch;

  await swarmStore.fetchSwarmsForConversation('c1');
  const refreshAPromise = swarmStore.fetchSwarmsForConversation('c1');
  await swarmStore.loadMoreSwarmsForConversation('c1');
  swarmStore.applySwarmEvent({
    botId: 'b1',
    conversationId: 'c1',
    swarmId: 'sw_56',
    kind: 'updated',
    swarm: sw56,
  });
  assert.deepEqual(swarmStore.getSwarmState().paginationByConversation.c1?.counts, {
    total: 56,
    active: 1,
    archived: 55,
  });
  refreshA.resolve(
    jsonResponse({ swarms: page1, nextCursor: 'cursor-50', counts: { total: 55, active: 0, archived: 55 } }),
  );
  await refreshAPromise;
  assert.equal(swarmStore.getSwarmState().byConversation.c1?.length, 56);
  assert.deepEqual(swarmStore.getSwarmState().paginationByConversation.c1?.counts, {
    total: 56,
    active: 1,
    archived: 55,
  });

  // Subcase B: page-1 refresh ALREADY contains sw_56 -> must NOT double-count to 57.
  swarmStore.resetSwarmStoreForTest();
  const refreshB = deferred<Response>();
  let callB = 0;
  globalThis.fetch = (async () => {
    callB += 1;
    if (callB === 1) {
      return jsonResponse({ swarms: page1, nextCursor: 'cursor-50', counts: { total: 55, active: 0, archived: 55 } });
    }
    return refreshB.promise;
  }) as typeof fetch;

  await swarmStore.fetchSwarmsForConversation('c1');
  const refreshBPromise = swarmStore.fetchSwarmsForConversation('c1');
  swarmStore.applySwarmEvent({
    botId: 'b1',
    conversationId: 'c1',
    swarmId: 'sw_56',
    kind: 'updated',
    swarm: sw56,
  });
  refreshB.resolve(
    jsonResponse({
      swarms: [sw56, ...page1.slice(0, 49)],
      nextCursor: 'cursor-49',
      counts: { total: 56, active: 1, archived: 55 },
    }),
  );
  await refreshBPromise;
  assert.deepEqual(swarmStore.getSwarmState().paginationByConversation.c1?.counts, {
    total: 56,
    active: 1,
    archived: 55,
  });
});

test('#952: reversed completion order and SSE mutations during loadMore never drift counts', async () => {
  const all55 = Array.from({ length: 55 }, (_, i) => {
    const idx = i + 1;
    const id = `sw_${String(idx).padStart(2, '0')}`;
    return makeTerminalSwarm(id, (56 - idx) * 1000);
  });
  const page1 = all55.slice(0, 50);
  const page2 = all55.slice(50);
  const sw56 = { ...makeSwarm('sw_56', 60_000, 1), status: 'active' as const, createdAt: 60_000 };

  // Subcase A: loadMore starts first and returns stale 55; page-1 refresh commits first with sw_56 (56/1/55); loadMore commits last.
  const lmA = deferred<Response>();
  let callA = 0;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    callA += 1;
    if (callA === 1) {
      return jsonResponse({ swarms: page1, nextCursor: 'cursor-50', counts: { total: 55, active: 0, archived: 55 } });
    }
    if (url.includes('cursor=cursor-50')) {
      return lmA.promise;
    }
    return jsonResponse({
      swarms: [sw56, ...page1.slice(0, 49)],
      nextCursor: 'cursor-49',
      counts: { total: 56, active: 1, archived: 55 },
    });
  }) as typeof fetch;

  await swarmStore.fetchSwarmsForConversation('c1');
  const lmAPromise = swarmStore.loadMoreSwarmsForConversation('c1');
  await swarmStore.fetchSwarmsForConversation('c1');
  assert.deepEqual(swarmStore.getSwarmState().paginationByConversation.c1?.counts, {
    total: 56,
    active: 1,
    archived: 55,
  });
  lmA.resolve(
    jsonResponse({ swarms: page2, nextCursor: null, counts: { total: 55, active: 0, archived: 55 } }),
  );
  await lmAPromise;
  assert.equal(swarmStore.getSwarmState().byConversation.c1?.length, 56);
  assert.deepEqual(swarmStore.getSwarmState().paginationByConversation.c1?.counts, {
    total: 56,
    active: 1,
    archived: 55,
  });

  // Subcase B: SSE inserts sw_56 during loadMore, and server loadMore response ALREADY includes sw_56 in counts -> must stay 56 (not 57).
  swarmStore.resetSwarmStoreForTest();
  const lmB = deferred<Response>();
  let callB = 0;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    callB += 1;
    if (callB === 1) {
      return jsonResponse({ swarms: page1, nextCursor: 'cursor-50', counts: { total: 55, active: 0, archived: 55 } });
    }
    if (url.includes('cursor=cursor-50')) {
      return lmB.promise;
    }
    return jsonResponse({ swarms: page1, nextCursor: 'cursor-50', counts: { total: 55, active: 0, archived: 55 } });
  }) as typeof fetch;

  await swarmStore.fetchSwarmsForConversation('c1');
  const lmBPromise = swarmStore.loadMoreSwarmsForConversation('c1');
  swarmStore.applySwarmEvent({
    botId: 'b1',
    conversationId: 'c1',
    swarmId: 'sw_56',
    kind: 'updated',
    swarm: sw56,
  });
  lmB.resolve(
    jsonResponse({ swarms: page2, nextCursor: null, counts: { total: 56, active: 1, archived: 55 } }),
  );
  await lmBPromise;
  assert.deepEqual(swarmStore.getSwarmState().paginationByConversation.c1?.counts, {
    total: 56,
    active: 1,
    archived: 55,
  });

  // Subcase C: SSE transitions sw_01 active -> completed during loadMore, which returns stale counts (55/1/54).
  swarmStore.resetSwarmStoreForTest();
  const page1WithActive = [
    { ...makeSwarm('sw_01', 55_000, 1), status: 'active' as const, createdAt: 55_000 },
    ...page1.slice(1),
  ];
  const lmC = deferred<Response>();
  let callC = 0;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    callC += 1;
    if (callC === 1) {
      return jsonResponse({
        swarms: page1WithActive,
        nextCursor: 'cursor-50',
        counts: { total: 55, active: 1, archived: 54 },
      });
    }
    if (url.includes('cursor=cursor-50')) {
      return lmC.promise;
    }
    return jsonResponse({ swarms: page1WithActive, nextCursor: 'cursor-50', counts: { total: 55, active: 1, archived: 54 } });
  }) as typeof fetch;

  await swarmStore.fetchSwarmsForConversation('c1');
  const lmCPromise = swarmStore.loadMoreSwarmsForConversation('c1');
  swarmStore.applySwarmEvent({
    botId: 'b1',
    conversationId: 'c1',
    swarmId: 'sw_01',
    kind: 'updated',
    swarm: { ...page1WithActive[0]!, status: 'completed', updatedAt: 70_000 },
  });
  lmC.resolve(
    jsonResponse({ swarms: page2, nextCursor: null, counts: { total: 55, active: 1, archived: 54 } }),
  );
  await lmCPromise;
  assert.deepEqual(swarmStore.getSwarmState().paginationByConversation.c1?.counts, {
    total: 55,
    active: 0,
    archived: 55,
  });
});

test('#961: opening an old swarm card before initial page-1 returns does not inflate archived counts', async () => {
  const all55 = Array.from({ length: 55 }, (_, i) => {
    const idx = i + 1;
    const id = `sw_${String(idx).padStart(2, '0')}`;
    return makeTerminalSwarm(id, (56 - idx) * 1000);
  });
  const page1 = all55.slice(0, 50);
  const page2 = all55.slice(50);
  const sw54 = all55[53]!;
  const sw55 = all55[54]!;
  const sw56 = { ...makeSwarm('sw_56', 60_000, 1), status: 'active' as const, createdAt: 60_000 };

  // Subcase A: old archived card detail arrives before initial page 1, then another old card (sw_54) opens, then loadMore.
  const page1A = deferred<Response>();
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes('/api/swarms/sw_55')) {
      return jsonResponse({ ...sw55, members: [] });
    }
    if (url.includes('/api/swarms/sw_54')) {
      return jsonResponse({ ...sw54, members: [] });
    }
    if (url.includes('cursor=cursor-50')) {
      return jsonResponse({ swarms: page2, nextCursor: null, counts: { total: 55, active: 0, archived: 55 } });
    }
    return page1A.promise;
  }) as typeof fetch;

  const initA = swarmStore.fetchSwarmsForConversation('c1');
  await swarmStore.fetchSwarmDetail('sw_55');
  assert.equal(swarmStore.getSwarmState().byConversation.c1?.length, 1);
  assert.equal(swarmStore.getSwarmState().paginationByConversation.c1, undefined);

  page1A.resolve(jsonResponse({ swarms: page1, nextCursor: 'cursor-50', counts: { total: 55, active: 0, archived: 55 } }));
  await initA;
  assert.equal(swarmStore.getSwarmState().byConversation.c1?.length, 50);
  assert.equal(swarmStore.getSwarmState().details.sw_55?.id, 'sw_55');
  assert.equal(swarmStore.getSwarmState().paginationByConversation.c1?.nextCursor, 'cursor-50');
  assert.deepEqual(swarmStore.getSwarmState().paginationByConversation.c1?.counts, {
    total: 55,
    active: 0,
    archived: 55,
  });

  // Opening another old card strictly older than page1's cursor must not poison oldestArchived or bump counts.
  await swarmStore.fetchSwarmDetail('sw_54');
  assert.equal(swarmStore.getSwarmState().byConversation.c1?.length, 50);
  assert.equal(swarmStore.getSwarmState().details.sw_54?.id, 'sw_54');
  assert.deepEqual(swarmStore.getSwarmState().paginationByConversation.c1?.counts, {
    total: 55,
    active: 0,
    archived: 55,
  });

  await swarmStore.loadMoreSwarmsForConversation('c1');
  assert.equal(swarmStore.getSwarmState().byConversation.c1?.length, 55);
  assert.equal(swarmStore.getSwarmState().paginationByConversation.c1?.nextCursor, null);
  assert.deepEqual(swarmStore.getSwarmState().paginationByConversation.c1?.counts, {
    total: 55,
    active: 0,
    archived: 55,
  });

  // Subcase B: during initial page-1 fetch, old card detail (sw_55) AND genuinely new swarm detail (sw_56) both arrive -> +1 only.
  swarmStore.resetSwarmStoreForTest();
  const page1B = deferred<Response>();
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes('/api/swarms/sw_55')) {
      return jsonResponse({ ...sw55, members: [] });
    }
    if (url.includes('/api/swarms/sw_56')) {
      return jsonResponse({ ...sw56, members: [] });
    }
    if (url.includes('cursor=cursor-50')) {
      return jsonResponse({ swarms: page2, nextCursor: null, counts: { total: 55, active: 0, archived: 55 } });
    }
    return page1B.promise;
  }) as typeof fetch;

  const initB = swarmStore.fetchSwarmsForConversation('c1');
  await swarmStore.fetchSwarmDetail('sw_55');
  await swarmStore.fetchSwarmDetail('sw_56');
  page1B.resolve(jsonResponse({ swarms: page1, nextCursor: 'cursor-50', counts: { total: 55, active: 0, archived: 55 } }));
  await initB;
  assert.deepEqual(swarmStore.getSwarmState().paginationByConversation.c1?.counts, {
    total: 56,
    active: 1,
    archived: 55,
  });
  await swarmStore.loadMoreSwarmsForConversation('c1');
  assert.equal(swarmStore.getSwarmState().byConversation.c1?.length, 56);
  assert.equal(swarmStore.getSwarmState().paginationByConversation.c1?.nextCursor, null);
  assert.deepEqual(swarmStore.getSwarmState().paginationByConversation.c1?.counts, {
    total: 56,
    active: 1,
    archived: 55,
  });

  // Subcase C: SSE insert of brand-new sw_56 alongside old card detail sw_55 counts only sw_56.
  swarmStore.resetSwarmStoreForTest();
  const page1C = deferred<Response>();
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes('/api/swarms/sw_55')) {
      return jsonResponse({ ...sw55, members: [] });
    }
    return page1C.promise;
  }) as typeof fetch;

  const initC = swarmStore.fetchSwarmsForConversation('c1');
  await swarmStore.fetchSwarmDetail('sw_55');
  swarmStore.applySwarmEvent({
    botId: 'b1',
    conversationId: 'c1',
    swarmId: 'sw_56',
    kind: 'updated',
    swarm: sw56,
  });
  page1C.resolve(jsonResponse({ swarms: page1, nextCursor: 'cursor-50', counts: { total: 55, active: 0, archived: 55 } }));
  await initC;
  assert.deepEqual(swarmStore.getSwarmState().paginationByConversation.c1?.counts, {
    total: 56,
    active: 1,
    archived: 55,
  });

  // Subcase D: when page 1 has nextCursor=null, a newly fetched detail absent from the snapshot still increments counts.
  swarmStore.resetSwarmStoreForTest();
  const page1D = deferred<Response>();
  const smallPage = all55.slice(0, 3);
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes('/api/swarms/sw_56')) {
      return jsonResponse({ ...sw56, members: [] });
    }
    return page1D.promise;
  }) as typeof fetch;

  const initD = swarmStore.fetchSwarmsForConversation('c1');
  await swarmStore.fetchSwarmDetail('sw_56');
  page1D.resolve(jsonResponse({ swarms: smallPage, nextCursor: null, counts: { total: 3, active: 0, archived: 3 } }));
  await initD;
  assert.deepEqual(swarmStore.getSwarmState().paginationByConversation.c1?.counts, {
    total: 4,
    active: 1,
    archived: 3,
  });
});

test('#963: page-1 refresh preserves loaded rows when hasMorePagesLoaded or loadingMore is true', async () => {
  const all55 = Array.from({ length: 55 }, (_, i) => {
    const idx = i + 1;
    return makeTerminalSwarm(`sw_${String(idx).padStart(2, '0')}`, (56 - idx) * 1000);
  });
  const page1 = all55.slice(0, 50);
  const page2 = all55.slice(50);

  // Subcase A: hasMorePagesLoaded=true -> page-1 refresh keeps page 2 rows and null cursor.
  let callA = 0;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    callA += 1;
    if (url.includes('cursor=cursor-50')) {
      return jsonResponse({ swarms: page2, nextCursor: null, counts: { total: 55, active: 0, archived: 55 } });
    }
    return jsonResponse({ swarms: page1, nextCursor: 'cursor-50', counts: { total: 55, active: 0, archived: 55 } });
  }) as typeof fetch;

  await swarmStore.fetchSwarmsForConversation('c1');
  await swarmStore.loadMoreSwarmsForConversation('c1');
  assert.equal(swarmStore.getSwarmState().paginationByConversation.c1?.hasMorePagesLoaded, true);
  assert.equal(swarmStore.getSwarmState().byConversation.c1?.length, 55);

  await swarmStore.fetchSwarmsForConversation('c1');
  assert.equal(callA, 3);
  assert.equal(swarmStore.getSwarmState().byConversation.c1?.length, 55);
  assert.equal(swarmStore.getSwarmState().byConversation.c1?.some((s) => s.id === 'sw_55'), true);
  assert.equal(swarmStore.getSwarmState().paginationByConversation.c1?.nextCursor, null);

  // Subcase B: loadingMore=true (hasMorePagesLoaded=false) -> page-1 refresh does not drop older row already in list.
  swarmStore.resetSwarmStoreForTest();
  const lmDeferred = deferred<Response>();
  const sw55Active = { ...all55[54]!, status: 'active' as const };
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes('/api/swarms/sw_55')) {
      return jsonResponse({ ...sw55Active, members: [] });
    }
    if (url.includes('cursor=cursor-50')) {
      return lmDeferred.promise;
    }
    return jsonResponse({ swarms: page1, nextCursor: 'cursor-50', counts: { total: 55, active: 1, archived: 54 } });
  }) as typeof fetch;

  await swarmStore.fetchSwarmsForConversation('c1');
  await swarmStore.fetchSwarmDetail('sw_55');
  assert.deepEqual(swarmStore.getSwarmState().paginationByConversation.c1?.counts, {
    total: 55,
    active: 1,
    archived: 54,
  });
  const lmPromise = swarmStore.loadMoreSwarmsForConversation('c1');
  assert.equal(swarmStore.getSwarmState().paginationByConversation.c1?.loadingMore, true);
  assert.equal(swarmStore.getSwarmState().paginationByConversation.c1?.hasMorePagesLoaded, false);

  await swarmStore.fetchSwarmsForConversation('c1');
  assert.equal(swarmStore.getSwarmState().byConversation.c1?.some((s) => s.id === 'sw_55'), true);

  lmDeferred.resolve(jsonResponse({ swarms: page2, nextCursor: null, counts: { total: 55, active: 0, archived: 55 } }));
  await lmPromise;
  assert.equal(swarmStore.getSwarmState().byConversation.c1?.length, 55);
  assert.equal(swarmStore.getSwarmState().paginationByConversation.c1?.nextCursor, null);
});

test('#963: old active detail inserted before page-1 then archived via SSE does not poison cursor boundary', async () => {
  const all55 = Array.from({ length: 55 }, (_, i) => {
    const idx = i + 1;
    return makeTerminalSwarm(`sw_${String(idx).padStart(2, '0')}`, (56 - idx) * 1000);
  });
  const page1 = all55.slice(0, 50);
  const page2 = all55.slice(50);
  const sw54 = all55[53]!;
  const sw55Active = { ...all55[54]!, status: 'active' as const };
  const sw55Done = { ...all55[54]!, status: 'completed' as const, updatedAt: 70_000 };

  // Subcase A: old active sw_55 arrives before initial page-1 returns, is retained in page-1 prefix,
  // transitions active->archived via SSE cleanly, and pageCursorOldest still blocks sw_54 from inflating counts.
  const page1Deferred = deferred<Response>();
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes('/api/swarms/sw_55')) return jsonResponse({ ...sw55Active, members: [] });
    if (url.includes('/api/swarms/sw_54')) return jsonResponse({ ...sw54, members: [] });
    if (url.includes('cursor=cursor-50')) {
      return jsonResponse({ swarms: page2, nextCursor: null, counts: { total: 55, active: 0, archived: 55 } });
    }
    return page1Deferred.promise;
  }) as typeof fetch;

  const init = swarmStore.fetchSwarmsForConversation('c1');
  await swarmStore.fetchSwarmDetail('sw_55');
  assert.equal(swarmStore.getSwarmState().byConversation.c1?.length, 1);

  page1Deferred.resolve(
    jsonResponse({ swarms: page1, nextCursor: 'cursor-50', counts: { total: 55, active: 1, archived: 54 } }),
  );
  await init;
  assert.equal(swarmStore.getSwarmState().byConversation.c1?.length, 51);
  assert.equal(swarmStore.getSwarmState().byConversation.c1?.some((s) => s.id === 'sw_55'), true);
  assert.equal(swarmStore.getSwarmState().details.sw_55?.id, 'sw_55');
  assert.deepEqual(swarmStore.getSwarmState().paginationByConversation.c1?.counts, {
    total: 55,
    active: 1,
    archived: 54,
  });

  swarmStore.applySwarmEvent({
    botId: 'b1',
    conversationId: 'c1',
    swarmId: 'sw_55',
    kind: 'updated',
    swarm: sw55Done,
  });
  assert.equal(swarmStore.getSwarmState().details.sw_55?.status, 'completed');
  assert.equal(swarmStore.getSwarmState().byConversation.c1?.length, 51);
  assert.deepEqual(swarmStore.getSwarmState().paginationByConversation.c1?.counts, {
    total: 55,
    active: 0,
    archived: 55,
  });

  await swarmStore.fetchSwarmDetail('sw_54');
  assert.equal(swarmStore.getSwarmState().byConversation.c1?.length, 51);
  assert.equal(swarmStore.getSwarmState().byConversation.c1?.some((s) => s.id === 'sw_54'), false);
  assert.equal(swarmStore.getSwarmState().details.sw_54?.id, 'sw_54');
  assert.deepEqual(swarmStore.getSwarmState().paginationByConversation.c1?.counts, {
    total: 55,
    active: 0,
    archived: 55,
  });

  await swarmStore.loadMoreSwarmsForConversation('c1');
  assert.equal(swarmStore.getSwarmState().byConversation.c1?.length, 55);
  assert.equal(swarmStore.getSwarmState().paginationByConversation.c1?.nextCursor, null);
  assert.deepEqual(swarmStore.getSwarmState().paginationByConversation.c1?.counts, {
    total: 55,
    active: 0,
    archived: 55,
  });

  // Subcase B: old active sw_55 opened AFTER page-1 loaded must NOT inflate counts (stays 55/1/54),
  // transitions cleanly to 55/0/55 on SSE archive, keeps sw_54 blocked, and stays 55/0/55 after loadMore.
  swarmStore.resetSwarmStoreForTest();
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes('/api/swarms/sw_55')) return jsonResponse({ ...sw55Active, members: [] });
    if (url.includes('/api/swarms/sw_54')) return jsonResponse({ ...sw54, members: [] });
    if (url.includes('cursor=cursor-50')) {
      return jsonResponse({ swarms: page2, nextCursor: null, counts: { total: 55, active: 0, archived: 55 } });
    }
    return jsonResponse({ swarms: page1, nextCursor: 'cursor-50', counts: { total: 55, active: 1, archived: 54 } });
  }) as typeof fetch;

  await swarmStore.fetchSwarmsForConversation('c1');
  await swarmStore.fetchSwarmDetail('sw_55');
  assert.equal(swarmStore.getSwarmState().byConversation.c1?.length, 51);
  assert.equal(swarmStore.getSwarmState().byConversation.c1?.some((s) => s.id === 'sw_55'), true);
  assert.deepEqual(swarmStore.getSwarmState().paginationByConversation.c1?.counts, {
    total: 55,
    active: 1,
    archived: 54,
  });

  swarmStore.applySwarmEvent({
    botId: 'b1',
    conversationId: 'c1',
    swarmId: 'sw_55',
    kind: 'updated',
    swarm: sw55Done,
  });
  assert.equal(swarmStore.getSwarmState().details.sw_55?.status, 'completed');
  assert.equal(swarmStore.getSwarmState().byConversation.c1?.length, 51);
  assert.deepEqual(swarmStore.getSwarmState().paginationByConversation.c1?.counts, {
    total: 55,
    active: 0,
    archived: 55,
  });

  await swarmStore.fetchSwarmDetail('sw_54');
  assert.equal(swarmStore.getSwarmState().byConversation.c1?.length, 51);
  assert.equal(swarmStore.getSwarmState().byConversation.c1?.some((s) => s.id === 'sw_54'), false);
  assert.deepEqual(swarmStore.getSwarmState().paginationByConversation.c1?.counts, {
    total: 55,
    active: 0,
    archived: 55,
  });

  await swarmStore.loadMoreSwarmsForConversation('c1');
  assert.equal(swarmStore.getSwarmState().byConversation.c1?.length, 55);
  assert.equal(swarmStore.getSwarmState().paginationByConversation.c1?.nextCursor, null);
  assert.deepEqual(swarmStore.getSwarmState().paginationByConversation.c1?.counts, {
    total: 55,
    active: 0,
    archived: 55,
  });
});

test('#963/#964: missing counts falls back to countLoadedSwarms(nextMerged) consistent with retained old active rows', async () => {
  const all55 = Array.from({ length: 55 }, (_, i) => {
    const idx = i + 1;
    return makeTerminalSwarm(`sw_${String(idx).padStart(2, '0')}`, (56 - idx) * 1000);
  });
  const page1 = all55.slice(0, 50);
  const sw55Active = { ...all55[54]!, status: 'active' as const };
  const sw56Active = { ...makeSwarm('sw_56', 60_000, 1), status: 'active' as const, createdAt: 60_000 };

  const page1A = deferred<Response>();
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes('/api/swarms/sw_55')) return jsonResponse({ ...sw55Active, members: [] });
    return page1A.promise;
  }) as typeof fetch;

  const initA = swarmStore.fetchSwarmsForConversation('c1');
  await swarmStore.fetchSwarmDetail('sw_55');
  page1A.resolve(jsonResponse({ swarms: page1, nextCursor: 'cursor-50' }));
  await initA;
  assert.equal(swarmStore.getSwarmState().byConversation.c1?.length, 51);
  assert.equal(swarmStore.getSwarmState().byConversation.c1?.some((s) => s.id === 'sw_55'), true);
  assert.deepEqual(swarmStore.getSwarmState().paginationByConversation.c1?.counts, {
    total: 51,
    active: 1,
    archived: 50,
  });

  swarmStore.resetSwarmStoreForTest();
  const page1B = deferred<Response>();
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes('/api/swarms/sw_55')) return jsonResponse({ ...sw55Active, members: [] });
    if (url.includes('/api/swarms/sw_56')) return jsonResponse({ ...sw56Active, members: [] });
    return page1B.promise;
  }) as typeof fetch;

  const initB = swarmStore.fetchSwarmsForConversation('c1');
  await swarmStore.fetchSwarmDetail('sw_55');
  await swarmStore.fetchSwarmDetail('sw_56');
  page1B.resolve(jsonResponse({ swarms: page1, nextCursor: 'cursor-50' }));
  await initB;
  assert.equal(swarmStore.getSwarmState().byConversation.c1?.length, 52);
  assert.equal(swarmStore.getSwarmState().byConversation.c1?.some((s) => s.id === 'sw_55'), true);
  assert.equal(swarmStore.getSwarmState().byConversation.c1?.some((s) => s.id === 'sw_56'), true);
  assert.deepEqual(swarmStore.getSwarmState().paginationByConversation.c1?.counts, {
    total: 52,
    active: 2,
    archived: 50,
  });
});

test('#964 review P2: old active SSE/detail keeps counts accurate, handles refresh and archive, and reset selectors see unloaded active counts', async () => {
  const { hasActiveSwarmForResetState, canCancelSwarmForResetState } = await importWeb<
    typeof import('../web/src/features/chat/area/useChatAreaController.js')
  >('features/chat/area/useChatAreaController');

  const all55 = Array.from({ length: 55 }, (_, i) => {
    const idx = i + 1;
    return makeTerminalSwarm(`sw_${String(idx).padStart(2, '0')}`, (56 - idx) * 1000);
  });
  const page1 = all55.slice(0, 50);
  const sw55Paused = { ...all55[54]!, status: 'paused' as const };
  const sw55Closing = { ...all55[54]!, status: 'closing' as const, updatedAt: 65_000 };
  const sw55Done = { ...all55[54]!, status: 'completed' as const, updatedAt: 70_000 };

  let serverCounts = { total: 55, active: 1, archived: 54 };
  const refreshDeferred = deferred<Response>();
  let call = 0;
  globalThis.fetch = (async () => {
    call += 1;
    if (call === 1) return jsonResponse({ swarms: page1, nextCursor: 'cursor-50', counts: serverCounts });
    if (call === 2) return refreshDeferred.promise;
    return jsonResponse({ swarms: page1, nextCursor: 'cursor-50', counts: serverCounts });
  }) as typeof fetch;

  // Page 1 has only archived rows, yet server counts reports 1 active (unloaded on page 2).
  await swarmStore.fetchSwarmsForConversation('c1');
  assert.equal(swarmStore.getSwarmState().byConversation.c1?.length, 50);
  assert.equal(hasActiveSwarmForResetState(swarmStore.getSwarmState(), 'c1'), true);
  assert.equal(canCancelSwarmForResetState(swarmStore.getSwarmState(), 'c1'), true);
  assert.equal(hasActiveSwarmForResetState(swarmStore.getSwarmState(), null), false);
  assert.equal(canCancelSwarmForResetState(swarmStore.getSwarmState(), null), false);

  // Old paused sw_55 arrives via SSE during an in-flight page-1 refresh -> inserted without +1 or pendingPage1Insert drift.
  const refresh = swarmStore.fetchSwarmsForConversation('c1');
  swarmStore.applySwarmEvent({
    botId: 'b1',
    conversationId: 'c1',
    swarmId: 'sw_55',
    kind: 'updated',
    swarm: sw55Paused,
  });
  assert.equal(swarmStore.getSwarmState().byConversation.c1?.length, 51);
  assert.deepEqual(swarmStore.getSwarmState().paginationByConversation.c1?.counts, {
    total: 55,
    active: 1,
    archived: 54,
  });

  refreshDeferred.resolve(jsonResponse({ swarms: page1, nextCursor: 'cursor-50', counts: serverCounts }));
  await refresh;
  assert.equal(swarmStore.getSwarmState().byConversation.c1?.length, 51);
  assert.equal(swarmStore.getSwarmState().byConversation.c1?.some((s) => s.id === 'sw_55'), true);
  assert.deepEqual(swarmStore.getSwarmState().paginationByConversation.c1?.counts, {
    total: 55,
    active: 1,
    archived: 54,
  });
  assert.equal(hasActiveSwarmForResetState(swarmStore.getSwarmState(), 'c1'), true);
  assert.equal(canCancelSwarmForResetState(swarmStore.getSwarmState(), 'c1'), true);

  // Closing-only swarm matching counts.active must keep canCancel=false; extra unloaded active enables cancel.
  swarmStore.applySwarmEvent({
    botId: 'b1',
    conversationId: 'c1',
    swarmId: 'sw_55',
    kind: 'updated',
    swarm: sw55Closing,
  });
  assert.equal(hasActiveSwarmForResetState(swarmStore.getSwarmState(), 'c1'), true);
  assert.equal(canCancelSwarmForResetState(swarmStore.getSwarmState(), 'c1'), false);
  const stateWithExtraUnloaded = {
    ...swarmStore.getSwarmState(),
    paginationByConversation: {
      c1: {
        ...swarmStore.getSwarmState().paginationByConversation.c1!,
        counts: { total: 55, active: 2, archived: 53 },
      },
    },
  };
  assert.equal(canCancelSwarmForResetState(stateWithExtraUnloaded, 'c1'), true);

  // Archive via SSE transfers active->archived, then next page-1 refresh drops the now-archived old row.
  swarmStore.applySwarmEvent({
    botId: 'b1',
    conversationId: 'c1',
    swarmId: 'sw_55',
    kind: 'updated',
    swarm: sw55Done,
  });
  assert.deepEqual(swarmStore.getSwarmState().paginationByConversation.c1?.counts, {
    total: 55,
    active: 0,
    archived: 55,
  });
  assert.equal(hasActiveSwarmForResetState(swarmStore.getSwarmState(), 'c1'), false);
  assert.equal(canCancelSwarmForResetState(swarmStore.getSwarmState(), 'c1'), false);

  serverCounts = { total: 55, active: 0, archived: 55 };
  await swarmStore.fetchSwarmsForConversation('c1');
  assert.equal(swarmStore.getSwarmState().byConversation.c1?.length, 50);
  assert.equal(swarmStore.getSwarmState().byConversation.c1?.some((s) => s.id === 'sw_55'), false);
  assert.deepEqual(swarmStore.getSwarmState().paginationByConversation.c1?.counts, {
    total: 55,
    active: 0,
    archived: 55,
  });

  // When all pages are loaded (nextCursor=null), a new row absent from the list still increments counts.
  swarmStore.resetSwarmStoreForTest();
  const smallPage = all55.slice(0, 3);
  globalThis.fetch = (async () =>
    jsonResponse({ swarms: smallPage, nextCursor: null, counts: { total: 3, active: 0, archived: 3 } })) as typeof fetch;
  await swarmStore.fetchSwarmsForConversation('c1');
  swarmStore.applySwarmEvent({
    botId: 'b1',
    conversationId: 'c1',
    swarmId: 'sw_old_new',
    kind: 'updated',
    swarm: { ...makeSwarm('sw_old_new', 99_000, 1), createdAt: 100 },
  });
  assert.deepEqual(swarmStore.getSwarmState().paginationByConversation.c1?.counts, {
    total: 4,
    active: 1,
    archived: 3,
  });
});

test('issue #1050: isSameSwarmSummary and applySwarmEvent propagate and clear openDecisionCount', async () => {
  const base = makeSwarm('sw-dec', 1000, 0);
  globalThis.fetch = (async () => jsonResponse(base)) as typeof fetch;
  await swarmStore.fetchSwarmDetail('sw-dec');

  // 0 -> 1 with identical updatedAt must update BOTH summary list and detail.
  swarmStore.applySwarmEvent({
    botId: 'b1',
    conversationId: 'c1',
    swarmId: 'sw-dec',
    kind: 'updated',
    swarm: { ...base, openDecisionCount: 1 },
  });
  assert.equal((swarmStore.getSwarmState().byConversation.c1?.[0] as any)?.openDecisionCount, 1);
  assert.equal((swarmStore.getSwarmState().details['sw-dec'] as any)?.openDecisionCount, 1);

  // 1 -> 2 must update.
  swarmStore.applySwarmEvent({
    botId: 'b1',
    conversationId: 'c1',
    swarmId: 'sw-dec',
    kind: 'updated',
    swarm: { ...base, openDecisionCount: 2 },
  });
  assert.equal((swarmStore.getSwarmState().byConversation.c1?.[0] as any)?.openDecisionCount, 2);
  assert.equal((swarmStore.getSwarmState().details['sw-dec'] as any)?.openDecisionCount, 2);

  // 2 -> omitted (0) must clear stale openDecisionCount from detail as well as summary list.
  swarmStore.applySwarmEvent({
    botId: 'b1',
    conversationId: 'c1',
    swarmId: 'sw-dec',
    kind: 'updated',
    swarm: { ...base },
  });
  assert.equal((swarmStore.getSwarmState().byConversation.c1?.[0] as any)?.openDecisionCount, undefined);
  assert.equal((swarmStore.getSwarmState().details['sw-dec'] as any)?.openDecisionCount, undefined);
});


test('#1059: reconnect list refresh updates closed SwarmCard cached active detail to completed without opening drawer', async () => {
  const { SwarmCard } = await importWeb<{
    SwarmCard: (props: { entry: Record<string, unknown> }) => unknown;
  }>('features/swarm/SwarmCard');
  const { pickFresherSwarmView } = await importWeb<typeof import('../web/src/store/swarmStoreHelpers.js')>('store/swarmStoreHelpers');
  const i18n = await importWeb<{ setLocalePreference: (pref: string) => string }>('lib/i18n');
  i18n.setLocalePreference('zh-Hans');

  const activeDetail = {
    ...makeSwarm('sw-1059', 2000, 3),
    status: 'active' as const,
    coordinatorStatus: 'working' as const,
    coordinatorLastActivityAt: 1900,
    coordinatorHasActiveTool: true,
    members: [
      {
        swarmId: 'sw-1059',
        name: 'dev',
        botId: 'b1',
        conversationId: 'sw:sw-1059:dev',
        role: 'worker' as const,
        state: 'working' as const,
        lastDeliveredSeq: 0,
        lastReadSeq: 0,
        wakeCount: 1,
        error: '',
        createdAt: 1000,
        updatedAt: 2000,
      },
    ],
  };
  const completedSummary = {
    ...makeSwarm('sw-1059', 5000, 6),
    status: 'completed' as const,
    closedAt: 5000,
    totalRejectCount: 1,
    memberCounts: { total: 1, working: 0, waiting: 1, stopped: 0, killed: 0 },
  };
  const completedDetail = {
    ...completedSummary,
    members: [{ ...activeDetail.members[0]!, state: 'waiting' as const, updatedAt: 5000 }],
  };

  let detailFetches = 0;
  let phase: 'active' | 'completed' = 'active';
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes('/api/swarms/sw-1059')) {
      detailFetches += 1;
      return jsonResponse(phase === 'active' ? activeDetail : completedDetail);
    }
    return jsonResponse({
      swarms: [phase === 'active' ? makeSwarm('sw-1059', 2000, 3) : completedSummary],
      nextCursor: null,
      counts: { total: 1, active: phase === 'active' ? 1 : 0, archived: phase === 'active' ? 0 : 1 },
    });
  }) as typeof fetch;

  await swarmStore.fetchSwarmsForConversation('c1');
  await swarmStore.fetchSwarmDetail('sw-1059');
  assert.equal(swarmStore.getSwarmState().activeDrawerSwarmId, null);

  const entry = {
    id: 'e-1059',
    conversationId: 'c1',
    kind: 'app.swarm-card',
    role: 'swarm-card',
    text: '',
    ts: 1000,
    seq: 1,
    swarmCard: { swarmId: 'sw-1059', botId: 'b1', title: 'Test', goal: 'Goal', at: 1000 },
  };
  let tree: ReturnType<typeof renderer.create> | undefined;
  try {
    await renderer.act(async () => {
      tree = renderer.create(h(SwarmCard, { entry }));
    });
    assert.ok(tree!.root.findAll((n: any) => n.props?.['data-testid'] === 'swarm-card-pause-btn').length === 1);

    // Simulate missed completion SSE while disconnected, then reconnect list refresh (drawer stays closed).
    phase = 'completed';
    const beforeDetailFetches = detailFetches;
    await renderer.act(async () => {
      await swarmStore.fetchSwarmsForConversation('c1');
    });
    await new Promise((r) => setTimeout(r, 15));

    assert.equal(swarmStore.getSwarmState().activeDrawerSwarmId, null);
    assert.equal(swarmStore.getSwarmState().details['sw-1059']?.status, 'completed');
    assert.equal(swarmStore.getSwarmState().details['sw-1059']?.coordinatorLastActivityAt, undefined);
    assert.equal(swarmStore.getSwarmState().details['sw-1059']?.coordinatorHasActiveTool, undefined);
    assert.equal(swarmStore.getSwarmState().details['sw-1059']?.members[0]?.state, 'waiting');
    assert.ok(detailFetches > beforeDetailFetches, 'expected stale closed detail to be refreshed');

    assert.equal(tree!.root.findAll((n: any) => n.props?.['data-testid'] === 'swarm-card-pause-btn').length, 0);
    assert.ok(tree!.root.findAll((n: any) => n.props?.['data-testid'] === 'swarm-card-duration').length === 1);

    // Direct store-precedence check: newer completed summary overrides stale active detail at same or newer ts.
    assert.equal(pickFresherSwarmView(activeDetail, completedSummary)?.status, 'completed');
    assert.equal(
      pickFresherSwarmView(activeDetail, { ...completedSummary, updatedAt: activeDetail.updatedAt })?.status,
      'completed',
    );
    assert.equal(swarmStore.findSwarmSummary('sw-1059', 'c1')?.status, 'completed');
  } finally {
    if (tree) await renderer.act(async () => tree!.unmount());
  }
});

test('#1061: applySwarmEvent clears omitted coordinator heartbeat across working -> idle -> gap -> working', async () => {
  const { evaluateCoordinatorIdle } = await importWeb<typeof import('../web/src/features/swarm/swarmIdle.js')>('features/swarm/swarmIdle');
  const t0 = 1_000_000;
  const workingWithHb = {
    ...makeSwarm('sw-hb', 2000, 1),
    coordinatorStatus: 'working' as const,
    coordinatorLastActivityAt: t0,
    coordinatorHasActiveTool: true,
    members: [],
  };
  globalThis.fetch = (async () => jsonResponse(workingWithHb)) as typeof fetch;
  await swarmStore.fetchSwarmDetail('sw-hb');
  assert.equal(swarmStore.getSwarmState().details['sw-hb']?.coordinatorLastActivityAt, t0);
  assert.equal(swarmStore.getSwarmState().details['sw-hb']?.coordinatorHasActiveTool, true);

  // At t0 + 6 min with active tool: NOT idle (threshold is 10 min).
  assert.equal(evaluateCoordinatorIdle(swarmStore.getSwarmState().details['sw-hb']!, t0 + 6 * 60_000).isIdle, false);

  // working -> idle (heartbeat fields omitted) must clear stale fields in both details and byConversation.
  swarmStore.applySwarmEvent({
    botId: 'b1',
    conversationId: 'c1',
    swarmId: 'sw-hb',
    kind: 'updated',
    swarm: { ...makeSwarm('sw-hb', 2000, 1), coordinatorStatus: 'idle' as const },
  });
  assert.equal(swarmStore.getSwarmState().details['sw-hb']?.coordinatorLastActivityAt, undefined);
  assert.equal(swarmStore.getSwarmState().details['sw-hb']?.coordinatorHasActiveTool, undefined);
  assert.equal(swarmStore.getSwarmState().byConversation.c1?.[0]?.coordinatorLastActivityAt, undefined);

  // After a long gap, coordinator enters working again without a fresh heartbeat yet -> must NOT reuse t0.
  swarmStore.applySwarmEvent({
    botId: 'b1',
    conversationId: 'c1',
    swarmId: 'sw-hb',
    kind: 'updated',
    swarm: { ...makeSwarm('sw-hb', 2000, 2), coordinatorStatus: 'working' as const },
  });
  const detailAfterGap = swarmStore.getSwarmState().details['sw-hb']!;
  assert.equal(detailAfterGap.coordinatorLastActivityAt, undefined);
  assert.equal(detailAfterGap.coordinatorHasActiveTool, undefined);
  assert.equal(evaluateCoordinatorIdle(detailAfterGap, t0 + 20 * 60_000).isIdle, false);
});

test('#1068: reconnect list refresh updates closed active SwarmCard when memberCounts change at same updatedAt', async () => {
  const { SwarmCard } = await importWeb<typeof import('../web/src/features/swarm/SwarmCard.js')>('features/swarm/SwarmCard');
  const devBase = {
    swarmId: 'sw-1068',
    name: 'dev',
    botId: 'b1',
    conversationId: 'sw:sw-1068:dev',
    role: 'worker' as const,
    state: 'working' as const,
    lastDeliveredSeq: 1,
    lastReadSeq: 1,
    wakeCount: 1,
    error: '',
    createdAt: 1000,
    updatedAt: 2000,
  };
  const opsBase = {
    ...devBase,
    name: 'ops',
    conversationId: 'sw:sw-1068:ops',
  };
  const initialDetail = {
    ...makeSwarm('sw-1068', 2000, 3),
    coordinatorStatus: 'working' as const,
    coordinatorLastActivityAt: 1900,
    coordinatorHasActiveTool: true,
    memberCounts: { total: 2, working: 2, waiting: 0, stopped: 0, killed: 0 },
    members: [devBase, opsBase],
  };
  const updatedSummary = {
    ...makeSwarm('sw-1068', 2000, 3),
    coordinatorStatus: 'working' as const,
    memberCounts: { total: 2, working: 1, waiting: 1, stopped: 0, killed: 0 },
  };
  const updatedDetail = {
    ...updatedSummary,
    coordinatorLastActivityAt: 1900,
    coordinatorHasActiveTool: true,
    members: [{ ...devBase, state: 'waiting' as const, updatedAt: 2000 }, opsBase],
  };

  let phase: 'both-working' | 'dev-waiting' | 'stale-older' = 'both-working';
  let detailFetches = 0;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/api/swarms/sw-1068')) {
      detailFetches += 1;
      return jsonResponse(phase === 'both-working' ? initialDetail : updatedDetail);
    }
    const listItem =
      phase === 'both-working'
        ? {
            ...makeSwarm('sw-1068', 2000, 3),
            coordinatorStatus: 'working' as const,
            memberCounts: { total: 2, working: 2, waiting: 0, stopped: 0, killed: 0 },
          }
        : phase === 'dev-waiting'
          ? updatedSummary
          : {
              ...makeSwarm('sw-1068', 1500, 2),
              coordinatorStatus: 'working' as const,
              memberCounts: { total: 2, working: 2, waiting: 0, stopped: 0, killed: 0 },
            };
    return jsonResponse({
      swarms: [listItem],
      nextCursor: null,
      counts: { total: 1, active: 1, archived: 0 },
    });
  }) as typeof fetch;

  await swarmStore.fetchSwarmDetail('sw-1068');
  const entry = {
    id: 'e-1068',
    kind: 'app.swarm-card',
    role: 'swarm-card',
    text: '',
    ts: 1000,
    seq: 1,
    swarmCard: { swarmId: 'sw-1068', botId: 'b1', title: 'Test', goal: 'Goal', at: 1000 },
  };
  let tree: ReturnType<typeof renderer.create> | undefined;
  const textOf = (node: any): string =>
    typeof node === 'string'
      ? node
      : Array.isArray(node?.children)
        ? node.children.map(textOf).join('')
        : '';
  try {
    await renderer.act(async () => {
      tree = renderer.create(h(SwarmCard, { entry }));
    });
    const devBefore = tree!.root.find((n: any) => n.props?.['data-testid'] === 'swarm-card-mini-node-dev');
    const opsBefore = tree!.root.find((n: any) => n.props?.['data-testid'] === 'swarm-card-mini-node-ops');
    assert.ok(textOf(devBefore).includes('工作中'), `expected dev working before, got: ${textOf(devBefore)}`);
    assert.ok(textOf(opsBefore).includes('工作中'), `expected ops working before, got: ${textOf(opsBefore)}`);

    // Room stays active and updatedAt stays 2000, but dev transitioned to waiting while drawer is closed.
    phase = 'dev-waiting';
    const beforeRefreshFetches = detailFetches;
    await renderer.act(async () => {
      await swarmStore.fetchSwarmsForConversation('c1');
    });
    await new Promise((r) => setTimeout(r, 15));

    const refreshed = swarmStore.getSwarmState().details['sw-1068']!;
    assert.equal(swarmStore.getSwarmState().activeDrawerSwarmId, null);
    assert.equal(detailFetches, beforeRefreshFetches + 1, 'expected closed active detail to be refetched once');
    assert.equal(refreshed.status, 'active');
    assert.equal(refreshed.updatedAt, 2000);
    assert.deepEqual(refreshed.memberCounts, { total: 2, working: 1, waiting: 1, stopped: 0, killed: 0 });
    assert.equal(refreshed.members.find((m) => m.name === 'dev')?.state, 'waiting');
    assert.equal(refreshed.members.find((m) => m.name === 'ops')?.state, 'working');
    assert.equal(refreshed.coordinatorLastActivityAt, 1900);
    assert.equal(refreshed.coordinatorHasActiveTool, true);

    const devAfter = tree!.root.find((n: any) => n.props?.['data-testid'] === 'swarm-card-mini-node-dev');
    const opsAfter = tree!.root.find((n: any) => n.props?.['data-testid'] === 'swarm-card-mini-node-ops');
    assert.ok(textOf(devAfter).includes('待命'), `expected dev waiting after, got: ${textOf(devAfter)}`);
    assert.ok(textOf(opsAfter).includes('工作中'), `expected ops still working after, got: ${textOf(opsAfter)}`);

    // Second identical list refresh (without coordinator heartbeat fields) must not loop detail fetches or wipe heartbeat.
    await renderer.act(async () => {
      await swarmStore.fetchSwarmsForConversation('c1');
    });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(detailFetches, beforeRefreshFetches + 1, 'expected no refetch loop on matching memberCounts');
    assert.equal(swarmStore.getSwarmState().details['sw-1068']?.coordinatorLastActivityAt, 1900);
    assert.equal(swarmStore.getSwarmState().details['sw-1068']?.coordinatorHasActiveTool, true);

    // Stale older list summary must not overwrite cached detail or trigger detail fetch.
    phase = 'stale-older';
    await renderer.act(async () => {
      await swarmStore.fetchSwarmsForConversation('c1');
    });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(detailFetches, beforeRefreshFetches + 1, 'expected stale older summary not to trigger refetch');
    assert.deepEqual(swarmStore.getSwarmState().details['sw-1068']?.memberCounts, {
      total: 2,
      working: 1,
      waiting: 1,
      stopped: 0,
      killed: 0,
    });
  } finally {
    if (tree) await renderer.act(async () => tree!.unmount());
  }
});
