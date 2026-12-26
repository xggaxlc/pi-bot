import assert from 'node:assert/strict';
import test from 'node:test';
import { h, importWeb, renderUi } from './helpers/web.js';
import { installMinimalDom, renderElement } from './helpers/web-render.js';

function textOfNode(node: any): string {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOfNode).join('');
  return (node.children ?? []).map(textOfNode).join('');
}

function renderClient(element: any): { text: string; json: string } {
  const restoreDom = installMinimalDom();
  let tree: ReturnType<typeof renderElement> | undefined;
  try {
    tree = renderElement(element);
    const json = tree.json();
    const parsed = JSON.parse(json);
    return { text: textOfNode(parsed), json };
  } finally {
    tree?.unmount();
    restoreDom();
  }
}

const i18n = await importWeb<{ setLocalePreference: (pref: string) => string }>('lib/i18n');
i18n.setLocalePreference('zh-Hans');

const layout = await importWeb<typeof import('../web/src/features/swarm/swarmFlowLayout.js')>(
  'features/swarm/swarmFlowLayout',
);
const { SwarmProgressTab } = await importWeb<{
  SwarmProgressTab: (props: { swarm: Record<string, unknown>; messages?: Record<string, unknown>[] }) => unknown;
}>('features/swarm/SwarmProgressTab');
const swarmStore = await importWeb<{
  resetSwarmStoreForTest: () => void;
  applySwarmEvent: (payload: Record<string, unknown>) => void;
  getSwarmState: () => { byConversation: Record<string, unknown[]>; details: Record<string, unknown> };
}>('store/swarmStore');

function makeMember(name: string, overrides: Record<string, unknown> = {}) {
  return {
    swarmId: 'sw-1',
    name,
    botId: 'b1',
    conversationId: `sw:sw-1:${name}`,
    role: 'worker',
    state: 'waiting',
    lastDeliveredSeq: 0,
    lastReadSeq: 0,
    wakeCount: 1,
    error: '',
    createdAt: 1_000,
    updatedAt: 2_000,
    ...overrides,
  };
}

function makeSwarm(overrides: Record<string, unknown> = {}) {
  const members = (overrides.members as Array<Record<string, unknown>> | undefined) ?? [];
  return {
    id: 'sw-1',
    botId: 'b1',
    coordinatorConversationId: 'dm-1',
    title: 'Flow test',
    goal: 'Build flow overview',
    envId: 'local',
    status: 'active',
    pauseReason: '',
    maxMembers: 16,
    maxConcurrent: 6,
    maxBoardMessages: 240,
    botMessageCount: 10,
    maxAutoWakes: 80,
    autoWakeCount: 5,
    boardSeq: 10,
    memberCounts: {
      total: members.length,
      working: members.filter((m) => m.state === 'working').length,
      waiting: members.filter((m) => m.state === 'waiting').length,
      stopped: members.filter((m) => m.state === 'stopped').length,
      killed: members.filter((m) => m.state === 'killed').length,
    },
    createdAt: 1_000,
    updatedAt: 5_000,
    ...overrides,
    members,
  };
}

function makeMsg(seq: number, author: string, kind: string, mentions: string[], body = `msg ${seq}`) {
  return {
    swarmId: 'sw-1',
    seq,
    author,
    kind,
    mentions,
    urgent: false,
    body,
    createdAt: 1_000 + seq * 1_000,
  };
}

test('deriveSwarmHeadline follows strict priority: paused > failed > closing > active > terminal', () => {
  const failedMember = makeMember('dev', { state: 'stopped', error: 'API timeout' });

  // Paused beats failed member and coordinator failure.
  const paused = layout.deriveSwarmHeadline(
    makeSwarm({
      status: 'paused',
      pauseReason: 'board_limit',
      coordinatorStatus: 'failed',
      coordinatorLastError: 'old err',
      members: [failedMember],
    }) as any,
    [],
  );
  assert.equal(paused.kind, 'paused');
  assert.equal(paused.needsAttention, true);
  assert.equal(paused.pauseReasonKey, 'board_limit');
  assert.equal(paused.coordinatorFailed, false);

  // Member failure beats active.
  const memberFail = layout.deriveSwarmHeadline(makeSwarm({ members: [failedMember] }) as any, []);
  assert.equal(memberFail.kind, 'failed');
  assert.equal(memberFail.needsAttention, true);
  assert.equal(memberFail.failedMembers.length, 1);

  // Coordinator failure beats active.
  const coordFail = layout.deriveSwarmHeadline(
    makeSwarm({ coordinatorStatus: 'failed', coordinatorLastError: 'boom', members: [] }) as any,
    [],
  );
  assert.equal(coordFail.kind, 'failed');
  assert.equal(coordFail.coordinatorFailed, true);

  // Closing does not ask user to act.
  const closing = layout.deriveSwarmHeadline(makeSwarm({ status: 'closing', members: [] }) as any, []);
  assert.equal(closing.kind, 'closing');
  assert.equal(closing.needsAttention, false);

  // Active with error-less stopped member does NOT guess failure.
  const activeStopped = layout.deriveSwarmHeadline(
    makeSwarm({ members: [makeMember('dev', { state: 'stopped', error: '' })] }) as any,
    [],
  );
  assert.equal(activeStopped.kind, 'active');
  assert.equal(activeStopped.needsAttention, false);
  assert.equal(activeStopped.stoppedNoErrorCount, 1);

  // Terminal states.
  const completed = layout.deriveSwarmHeadline(makeSwarm({ status: 'completed', members: [] }) as any, []);
  assert.equal(completed.kind, 'completed');
  assert.equal(completed.terminal, true);
  assert.equal(completed.needsAttention, false);
});

test('buildSwarmFlowModel covers 1 worker without verifier, 3+1, 8+ workers, nested sub-members, 2 verifiers, partial load, and verdict counts', () => {
  // 1. Single worker, no verifier -> direct edge to coordinator.
  const single = layout.buildSwarmFlowModel(makeSwarm({ members: [makeMember('solo')] }) as any, []);
  assert.equal(single.hasVerifiers, false);
  assert.equal(single.edges.length, 1);
  assert.equal(single.edges[0]!.lane, 'worker-coordinator');
  assert.equal(single.edges[0]!.state, 'pending');

  // 2. 3 workers + 1 verifier with handoff & verdict (no pass/fail guess).
  const common = layout.buildSwarmFlowModel(
    makeSwarm({
      members: [
        makeMember('api', { state: 'waiting' }),
        makeMember('ui', { state: 'working' }),
        makeMember('db', { state: 'waiting' }),
        makeMember('qa', { role: 'verifier', state: 'working' }),
      ],
    }) as any,
    [
      makeMsg(1, 'api', 'handoff', ['qa'], 'ready'),
      makeMsg(2, 'qa', 'verdict', ['coordinator'], 'PASSED everything looks great'),
      makeMsg(3, 'qa', 'verdict', ['api'], 'rejected minor typo'),
      makeMsg(4, 'db', 'handoff', ['qa'], 'db migration ready'),
    ],
  );
  assert.equal(common.hasVerifiers, true);
  assert.equal(common.verdictCountByVerifier.get('qa'), 2);
  assert.equal(common.latestVerdictSeqByVerifier.get('qa'), 3);
  assert.deepEqual(common.progress, { handedOff: 2, total: 3, target: 'verifier' });
  const apiEdge = common.edges.find((e) => e.fromLabel === 'api' && e.toLabel === 'qa')!;
  const dbEdge = common.edges.find((e) => e.fromLabel === 'db' && e.toLabel === 'qa')!;
  const uiEdge = common.edges.find((e) => e.fromLabel === 'ui' && e.toLabel === 'qa')!;
  const qaCoordEdge = common.edges.find((e) => e.fromLabel === 'qa' && e.toLabel === 'coordinator')!;
  assert.equal(apiEdge.state, 'handed_off');
  // seq 1 <= qa's latest verdict seq 3 -> already has a verdict, must NOT flow.
  assert.equal(apiEdge.activeFlow, false);
  assert.equal(apiEdge.latestSeq, 1);
  // seq 4 > qa's latest verdict seq 3 and qa is working -> actively flowing.
  assert.equal(dbEdge.state, 'handed_off');
  assert.equal(dbEdge.activeFlow, true);
  assert.equal(dbEdge.latestSeq, 4);
  assert.equal(uiEdge.state, 'pending');
  assert.equal(uiEdge.latestSeq, undefined);
  assert.equal(qaCoordEdge.state, 'handed_off');
  assert.equal(qaCoordEdge.activeFlow, false);
  assert.equal(qaCoordEdge.latestSeq, 2);

  // 3. 8+ workers + 1 verifier -> deconflicted marker positions keep >=36px vertical separation.
  const manyWorkers = Array.from({ length: 10 }, (_, i) => makeMember(`w${i + 1}`, { state: 'waiting' }));
  const manyModel = layout.buildSwarmFlowModel(
    makeSwarm({ members: [...manyWorkers, makeMember('qa', { role: 'verifier', state: 'working' })] }) as any,
    manyWorkers.map((w, i) => makeMsg(i + 1, w.name, 'handoff', ['qa'])),
  );
  const rawCurves = manyModel.edges.map((edge, idx) =>
    layout.computeEdgeCurve(
      edge,
      { x: 0, y: Math.min(idx * 20, 400), width: 200, height: 60 },
      { x: 300, y: 180, width: 180, height: 60 },
      { containerHeight: 500 },
    ),
  );
  const spaced = layout.deconflictEdgeMarkers(rawCurves, 500, 36);
  const workerMarkers = spaced
    .filter((c) => c.edge.lane === 'worker-verifier' && c.edge.latestSeq !== undefined)
    .sort((a, b) => a.markerY - b.markerY);
  for (let i = 1; i < workerMarkers.length; i += 1) {
    assert.ok(workerMarkers[i]!.markerY - workerMarkers[i - 1]!.markerY >= 35.9);
  }

  // 4. Nested sub-member indents under parent without adding a column.
  const nested = layout.buildSwarmFlowModel(
    makeSwarm({
      members: [
        makeMember('parent'),
        makeMember('child', { parentName: 'parent', depth: 2 }),
        makeMember('qa', { role: 'verifier' }),
      ],
    }) as any,
    [],
  );
  assert.equal(nested.workers.length, 2);
  assert.equal(nested.workers[0]!.member.name, 'parent');
  assert.equal(nested.workers[0]!.indentDepth, 0);
  assert.equal(nested.workers[1]!.member.name, 'child');
  assert.equal(nested.workers[1]!.indentDepth, 1);

  // 5. Partial message load marks unloaded edges as 'unknown' rather than 'pending'.
  const partial = layout.buildSwarmFlowModel(
    makeSwarm({
      members: [makeMember('a'), makeMember('b'), makeMember('qa', { role: 'verifier' })],
    }) as any,
    [makeMsg(10, 'a', 'handoff', ['qa'])],
    { hasOlder: true },
  );
  assert.equal(partial.edges.find((e) => e.fromLabel === 'a' && e.toLabel === 'qa')?.state, 'handed_off');
  assert.equal(partial.edges.find((e) => e.fromLabel === 'b' && e.toLabel === 'qa')?.state, 'unknown');
  assert.equal(partial.hasUnknownEdges, true);
  assert.equal(partial.progress, null);

  // 6. 2 verifiers route real @ relations cleanly.
  const twoVerifiers = layout.buildSwarmFlowModel(
    makeSwarm({
      members: [
        makeMember('w1'),
        makeMember('w2'),
        makeMember('v1', { role: 'verifier' }),
        makeMember('v2', { role: 'verifier' }),
      ],
    }) as any,
    [makeMsg(1, 'w1', 'handoff', ['v1']), makeMsg(2, 'w2', 'update', ['v2'])],
  );
  assert.equal(twoVerifiers.edges.find((e) => e.fromLabel === 'w1' && e.toLabel === 'v1')?.state, 'handed_off');
  assert.equal(twoVerifiers.edges.find((e) => e.fromLabel === 'w2' && e.toLabel === 'v2')?.state, 'handed_off');
  assert.equal(twoVerifiers.edges.find((e) => e.fromLabel === 'w1' && e.toLabel === 'v2')?.state, 'pending');
});

test('formatMemberActivityText and SwarmProgressTab render activity, verdict counts, no pass/fail guess, and suppress activity/motion when terminal', async () => {
  const dict: Record<string, string> = {
    'swarm.flow.activityJustNow': '刚刚',
    'swarm.flow.activityMinutes': '{count} 分钟',
    'swarm.flow.activityHours': '{count} 小时',
    'swarm.flow.activityWithAge': '{action} · {age}',
    'swarm.flow.activity.editingFile': '正在改 {file}',
    'swarm.flow.activity.thinking': '思考中',
    'swarm.flow.activity.testing': '正在跑测试',
  };
  const t = (k: string, p?: Record<string, string | number>) =>
    (dict[k] ?? k).replace(/\{(\w+)\}/g, (_, name) => String(p?.[name] ?? ''));

  assert.equal(
    layout.formatMemberActivityText({ kind: 'editing', label: 'creator.ts', at: 10_000 }, 20_000, t),
    '正在改 creator.ts · 刚刚',
  );
  assert.equal(
    layout.formatMemberActivityText({ kind: 'thinking', at: 10_000 }, 130_000, t),
    '思考中 · 2 分钟',
  );

  // Active render shows activity and verdict count, never guesses "已通过".
  const activeHtml = await renderUi(
    h(SwarmProgressTab, {
      swarm: makeSwarm({
        members: [
          makeMember('dev', {
            state: 'working',
            summary: 'Fix creator flow',
            activity: { kind: 'editing', label: 'creator.ts', at: Date.now() },
          }),
          makeMember('qa', { role: 'verifier', state: 'working' }),
        ],
      }),
      messages: [makeMsg(1, 'qa', 'verdict', ['coordinator'], '已通过')],
    }),
  );
  assert.match(activeHtml, /正在改 creator\.ts/);
  assert.match(activeHtml, /已给出 1 条检查结论/);
  const diagramMatch = activeHtml.match(/data-testid="swarm-flow-diagram"[\s\S]*?<\/section>/);
  assert.ok(diagramMatch);
  assert.equal(diagramMatch[0].includes('已通过'), false);

  // Terminal render omits live activity and flowing animation class.
  const doneHtml = await renderUi(
    h(SwarmProgressTab, {
      swarm: makeSwarm({
        status: 'completed',
        closedAt: 10_000,
        overview: { closeSummary: 'Done', groups: [], updatedAt: 10_000 },
        members: [
          makeMember('dev', {
            state: 'working',
            activity: { kind: 'editing', label: 'creator.ts', at: 5_000 },
          }),
        ],
      }),
      messages: [],
    }),
  );
  assert.equal(doneHtml.includes('正在改 creator.ts'), false);
  assert.equal(doneHtml.includes('swarm-edge-flowing'), false);
  assert.equal(doneHtml.includes('当前阶段'), false);

  // Completed swarm with stages shows 各阶段 instead of 当前阶段.
  const doneWithStagesHtml = await renderUi(
    h(SwarmProgressTab, {
      swarm: makeSwarm({
        status: 'completed',
        closedAt: 10_000,
        overview: {
          closeSummary: 'Done',
          groups: [{ id: 'g1', title: 'Setup', status: 'done', members: ['dev'] }],
          updatedAt: 10_000,
        },
        members: [makeMember('dev')],
      }),
      messages: [],
    }),
  );
  assert.equal(doneWithStagesHtml.includes('各阶段'), true);
  assert.equal(doneWithStagesHtml.includes('当前阶段'), false);

  // Headline progress ratio: with verifier, without verifier, and suppressed when hasOlder=true.
  const fullStoreForRatio = await importWeb<typeof import('../web/src/store/swarmStore.js')>('store/swarmStore');
  const prevFetchForRatio = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ messages: [] }), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch;
  await fullStoreForRatio.fetchSwarmMessages('sw-1');
  globalThis.fetch = prevFetchForRatio;
  try {
    const withVerifier = renderClient(
      h(SwarmProgressTab, {
        swarm: makeSwarm({
          members: [
            makeMember('api', { state: 'working' }),
            makeMember('ui', { state: 'working' }),
            makeMember('tests', { state: 'working' }),
            makeMember('qa', { role: 'verifier', state: 'waiting' }),
          ],
        }),
        messages: [makeMsg(1, 'api', 'handoff', ['qa']), makeMsg(2, 'ui', 'handoff', ['qa'])],
      }),
    );
    assert.match(withVerifier.text, /2\/3 已交给检查 · 3 人工作中/);
    assert.match(withVerifier.text, /已交给 qa/);
    assert.match(withVerifier.json, /查看 api 交接给 qa 的消息/);
    assert.equal(withVerifier.text.includes('已通过'), false);
    // Single verifier pending row for tests is omitted on mobile.
    assert.equal(withVerifier.text.includes('还没交给 qa'), false);

    const noVerifier = renderClient(
      h(SwarmProgressTab, {
        swarm: makeSwarm({
          members: [
            makeMember('w1', { state: 'working' }),
            makeMember('w2', { state: 'waiting' }),
            makeMember('w3', { state: 'waiting' }),
          ],
        }),
        messages: [makeMsg(1, 'w1', 'update', ['coordinator'])],
      }),
    );
    assert.match(noVerifier.text, /1\/3 已交给协调者 · 1 人工作中/);
  } finally {
    fullStoreForRatio.resetSwarmStoreForTest();
  }

  // Coordinator failure status must not repeat "协调者 · 协调者失败".
  const coordFailHtml = await renderUi(
    h(SwarmProgressTab, {
      swarm: makeSwarm({
        coordinatorStatus: 'failed',
        coordinatorLastError: 'boom',
        members: [makeMember('w1', { state: 'waiting' })],
      }),
      messages: [],
    }),
  );
  assert.equal(coordFailHtml.includes('协调者 · 协调者失败'), false);
  assert.equal(coordFailHtml.includes('协调者失败'), true);
  assert.equal(coordFailHtml.includes('协调者失败：协调者失败'), false);

  // Coordinator failure without lastError must not repeat "协调者失败：协调者失败".
  const coordFailNoErrHtml = await renderUi(
    h(SwarmProgressTab, {
      swarm: makeSwarm({
        coordinatorStatus: 'failed',
        coordinatorLastError: '',
        members: [makeMember('w1', { state: 'waiting' })],
      }),
      messages: [],
    }),
  );
  assert.equal(coordFailNoErrHtml.includes('协调者失败：协调者失败'), false);
});

test('buildSwarmFlowModel real-world 10-step regression: ignores auto-fallback, restricts bypass & verifier->coordinator, and stops flowing after verdict', () => {
  const swarm = makeSwarm({
    coordinatorStatus: 'working',
    members: [
      makeMember('webui', { state: 'waiting' }),
      makeMember('channel', { state: 'waiting' }),
      makeMember('publisher', { state: 'waiting' }),
      makeMember('verifier', { role: 'verifier', state: 'working' }),
    ],
  }) as any;

  const autoFallbackBody =
    '@coordinator [自动代发] 分身 webui 本轮结束未主动发帖，以下是最终回复摘要：\n\n已处理完。';
  const seqMsgs = [
    makeMsg(1, 'verifier', 'update', [], '准备检查环境'),
    makeMsg(2, 'webui', 'handoff', ['verifier'], 'webui done'),
    makeMsg(3, 'verifier', 'verdict', ['webui'], 'webui verdict'),
    makeMsg(4, 'webui', 'update', ['coordinator'], autoFallbackBody),
    makeMsg(5, 'channel', 'handoff', ['verifier'], 'channel done'),
    makeMsg(6, 'verifier', 'verdict', [], 'channel verdict'),
    makeMsg(7, 'publisher', 'handoff', ['verifier'], 'publisher done'),
    makeMsg(8, 'coordinator', 'question', ['publisher', 'verifier'], 'check progress'),
    makeMsg(9, 'publisher', 'handoff', ['verifier', 'coordinator'], 'publisher final'),
    makeMsg(10, 'verifier', 'verdict', ['coordinator'], 'all checked'),
  ];

  const edgeBy = (model: ReturnType<typeof layout.buildSwarmFlowModel>, from: string, to: string) =>
    model.edges.find((e) => e.fromLabel === from && e.toLabel === to);

  // Step 1: verifier update with no mentions -> nothing handed off.
  const m1 = layout.buildSwarmFlowModel(swarm, seqMsgs.slice(0, 1));
  assert.equal(edgeBy(m1, 'verifier', 'coordinator')?.state, 'pending');
  assert.equal(edgeBy(m1, 'webui', 'verifier')?.state, 'pending');
  assert.equal(edgeBy(m1, 'webui', 'coordinator'), undefined);
  assert.deepEqual(m1.progress, { handedOff: 0, total: 3, target: 'verifier' });

  // Step 2: webui handoff @verifier -> flowing while verifier works with no verdict yet.
  const m2 = layout.buildSwarmFlowModel(swarm, seqMsgs.slice(0, 2));
  assert.equal(edgeBy(m2, 'webui', 'verifier')?.state, 'handed_off');
  assert.equal(edgeBy(m2, 'webui', 'verifier')?.activeFlow, true);
  assert.equal(edgeBy(m2, 'webui', 'verifier')?.latestSeq, 2);
  assert.equal(edgeBy(m2, 'verifier', 'coordinator')?.state, 'pending');

  // Step 3: verifier verdict @webui -> webui stops flowing, verifier->coordinator still pending.
  const m3 = layout.buildSwarmFlowModel(swarm, seqMsgs.slice(0, 3));
  assert.equal(edgeBy(m3, 'webui', 'verifier')?.state, 'handed_off');
  assert.equal(edgeBy(m3, 'webui', 'verifier')?.activeFlow, false);
  assert.equal(edgeBy(m3, 'verifier', 'coordinator')?.state, 'pending');
  assert.equal(m3.verdictCountByVerifier.get('verifier'), 1);

  // Step 4: webui auto-fallback @coordinator -> ignored, NO bypass edge!
  const m4 = layout.buildSwarmFlowModel(swarm, seqMsgs.slice(0, 4));
  assert.equal(edgeBy(m4, 'webui', 'coordinator'), undefined);
  assert.equal(edgeBy(m4, 'webui', 'verifier')?.activeFlow, false);
  assert.equal(edgeBy(m4, 'verifier', 'coordinator')?.state, 'pending');

  // Step 5: channel handoff @verifier -> channel flows (5 > 3), webui does not (2 <= 3).
  const m5 = layout.buildSwarmFlowModel(swarm, seqMsgs.slice(0, 5));
  assert.equal(edgeBy(m5, 'channel', 'verifier')?.state, 'handed_off');
  assert.equal(edgeBy(m5, 'channel', 'verifier')?.activeFlow, true);
  assert.equal(edgeBy(m5, 'webui', 'verifier')?.activeFlow, false);

  // Step 6: verifier verdict with no mentions -> channel stops flowing, verifier->coordinator still pending.
  const m6 = layout.buildSwarmFlowModel(swarm, seqMsgs.slice(0, 6));
  assert.equal(edgeBy(m6, 'channel', 'verifier')?.activeFlow, false);
  assert.equal(edgeBy(m6, 'verifier', 'coordinator')?.state, 'pending');
  assert.equal(m6.verdictCountByVerifier.get('verifier'), 2);

  // Step 7: publisher handoff @verifier -> publisher flows (7 > 6).
  const m7 = layout.buildSwarmFlowModel(swarm, seqMsgs.slice(0, 7));
  assert.equal(edgeBy(m7, 'publisher', 'verifier')?.state, 'handed_off');
  assert.equal(edgeBy(m7, 'publisher', 'verifier')?.activeFlow, true);
  assert.equal(edgeBy(m7, 'webui', 'verifier')?.activeFlow, false);
  assert.equal(edgeBy(m7, 'channel', 'verifier')?.activeFlow, false);

  // Step 8: coordinator question @publisher @verifier -> edges unchanged.
  const m8 = layout.buildSwarmFlowModel(swarm, seqMsgs.slice(0, 8));
  assert.equal(edgeBy(m8, 'publisher', 'verifier')?.activeFlow, true);
  assert.equal(edgeBy(m8, 'publisher', 'coordinator'), undefined);
  assert.equal(edgeBy(m8, 'verifier', 'coordinator')?.state, 'pending');

  // Step 9: publisher handoff @verifier @coordinator -> bypass edge drawn (solid, non-flowing), publisher->verifier still flowing.
  const m9 = layout.buildSwarmFlowModel(swarm, seqMsgs.slice(0, 9));
  assert.equal(edgeBy(m9, 'publisher', 'verifier')?.latestSeq, 9);
  assert.equal(edgeBy(m9, 'publisher', 'verifier')?.activeFlow, true);
  assert.equal(edgeBy(m9, 'publisher', 'coordinator')?.state, 'handed_off');
  assert.equal(edgeBy(m9, 'publisher', 'coordinator')?.isBypass, true);
  assert.equal(edgeBy(m9, 'publisher', 'coordinator')?.latestSeq, 9);
  assert.equal(edgeBy(m9, 'publisher', 'coordinator')?.activeFlow, false);
  assert.equal(edgeBy(m9, 'verifier', 'coordinator')?.state, 'pending');

  // Step 10: verifier verdict @coordinator -> publisher->verifier stops flowing, verifier->coordinator becomes handed_off.
  const m10 = layout.buildSwarmFlowModel(swarm, seqMsgs.slice(0, 10));
  assert.equal(edgeBy(m10, 'publisher', 'verifier')?.activeFlow, false);
  assert.equal(edgeBy(m10, 'verifier', 'coordinator')?.state, 'handed_off');
  assert.equal(edgeBy(m10, 'verifier', 'coordinator')?.latestSeq, 10);
  assert.equal(edgeBy(m10, 'verifier', 'coordinator')?.activeFlow, false);
  assert.equal(m10.verdictCountByVerifier.get('verifier'), 3);
  assert.deepEqual(m10.progress, { handedOff: 3, total: 3, target: 'verifier' });

  // Extra edge-kind guard tests:
  // 1) With verifier: normal worker update @coordinator does NOT draw bypass; verifier update @coordinator does NOT hand off.
  const guardWithVerifier = layout.buildSwarmFlowModel(swarm, [
    makeMsg(1, 'webui', 'update', ['coordinator'], 'progress note'),
    makeMsg(2, 'verifier', 'update', ['coordinator'], 'still checking'),
  ]);
  assert.equal(edgeBy(guardWithVerifier, 'webui', 'coordinator'), undefined);
  assert.equal(edgeBy(guardWithVerifier, 'verifier', 'coordinator')?.state, 'pending');
  assert.equal(edgeBy(guardWithVerifier, 'verifier', 'coordinator')?.latestKind, 'update');
  assert.equal(edgeBy(guardWithVerifier, 'verifier', 'coordinator')?.latestSeq, 2);

  // 2) Without verifier: non-auto-fallback update @coordinator counts, auto-fallback does NOT.
  const noVerifierSwarm = makeSwarm({
    members: [makeMember('a'), makeMember('b')],
  }) as any;
  const guardNoVerifier = layout.buildSwarmFlowModel(noVerifierSwarm, [
    makeMsg(1, 'a', 'update', ['coordinator'], 'done with task a'),
    makeMsg(2, 'b', 'update', ['coordinator'], autoFallbackBody.replace('webui', 'b')),
  ]);
  assert.equal(edgeBy(guardNoVerifier, 'a', 'coordinator')?.state, 'handed_off');
  assert.equal(edgeBy(guardNoVerifier, 'b', 'coordinator')?.state, 'pending');
  assert.equal(edgeBy(guardNoVerifier, 'b', 'coordinator')?.latestSeq, undefined);
  assert.deepEqual(guardNoVerifier.progress, { handedOff: 1, total: 2, target: 'coordinator' });
});

test('swarmStore avoids churning byConversation references on activity-only member SSE updates', () => {
  swarmStore.resetSwarmStoreForTest();
  const baseSwarm = makeSwarm({
    members: undefined,
    updatedAt: 5_000,
  });
  const baseDetail = {
    ...baseSwarm,
    members: [makeMember('dev', { state: 'working', updatedAt: 5_000 })],
  };
  swarmStore.applySwarmEvent({
    botId: 'b1',
    conversationId: 'dm-1',
    swarmId: 'sw-1',
    kind: 'updated',
    swarm: baseSwarm,
  });
  // Seed detail via member event
  swarmStore.applySwarmEvent({
    botId: 'b1',
    conversationId: 'dm-1',
    swarmId: 'sw-1',
    kind: 'member',
    swarm: baseSwarm,
    member: baseDetail.members[0]!,
  });
  const beforeConvRef = swarmStore.getSwarmState().byConversation;

  // Activity-only SSE with identical SwarmView fields must keep byConversation reference unchanged.
  swarmStore.applySwarmEvent({
    botId: 'b1',
    conversationId: 'dm-1',
    swarmId: 'sw-1',
    kind: 'member',
    swarm: { ...baseSwarm },
    member: makeMember('dev', {
      state: 'working',
      updatedAt: 5_000,
      activity: { kind: 'reading', label: 'app.ts', at: 5_100 },
    }),
  });
  assert.equal(swarmStore.getSwarmState().byConversation, beforeConvRef);
  swarmStore.resetSwarmStoreForTest();
});

test('issue #1050: deriveSwarmHeadline and SwarmProgressTab surface openDecisionCount', async () => {
  const activeZero = layout.deriveSwarmHeadline(makeSwarm({ status: 'active', members: [makeMember('dev')] }) as any, []);
  assert.equal(activeZero.needsAttention, false);
  assert.equal((activeZero as any).openDecisionCount, 0);

  const activeOpen = layout.deriveSwarmHeadline(
    makeSwarm({ status: 'active', openDecisionCount: 2, members: [makeMember('dev')] }) as any,
    [],
  );
  assert.equal(activeOpen.kind, 'active');
  assert.equal(activeOpen.needsAttention, true);
  assert.equal((activeOpen as any).openDecisionCount, 2);

  const closingOpen = layout.deriveSwarmHeadline(
    makeSwarm({ status: 'closing', openDecisionCount: 2, members: [] }) as any,
    [],
  );
  assert.equal(closingOpen.kind, 'closing');
  assert.equal(closingOpen.needsAttention, false);

  const terminalOpen = layout.deriveSwarmHeadline(
    makeSwarm({ status: 'completed', openDecisionCount: 2, members: [] }) as any,
    [],
  );
  assert.equal(terminalOpen.kind, 'completed');
  assert.equal(terminalOpen.needsAttention, false);
  assert.equal((terminalOpen as any).openDecisionCount, 0);

  const pausedOpen = layout.deriveSwarmHeadline(
    makeSwarm({ status: 'paused', pauseReason: 'user_paused', openDecisionCount: 1, members: [] }) as any,
    [],
  );
  assert.equal(pausedOpen.kind, 'paused');
  assert.equal(pausedOpen.needsAttention, true);

  const openHtml = await renderUi(
    h(SwarmProgressTab, {
      swarm: makeSwarm({ status: 'active', openDecisionCount: 2, members: [makeMember('dev')] }),
      messages: [],
    }),
  );
  assert.match(openHtml, /需要处理/);
  assert.match(openHtml, /2 张决定卡待回答/);
});

test('issue #1052: cross-role parent-child relationships are not marked as orphanParent', async () => {
  const { buildMemberTree } = await importWeb<typeof import('../web/src/features/swarm/swarmDisplay.js')>(
    'features/swarm/swarmDisplay',
  );
  const crossMembers = [
    makeMember('dev', { role: 'worker' }),
    makeMember('qa', { role: 'verifier', parentName: 'dev', depth: 2 }),
    makeMember('helper', { role: 'worker', parentName: 'qa', depth: 3 }),
    makeMember('orphan', { role: 'worker', parentName: 'gone-parent', depth: 2 }),
  ];
  const crossModel = layout.buildSwarmFlowModel(makeSwarm({ members: crossMembers }) as any, []);
  const qaItem = crossModel.verifiers.find((item) => item.member.name === 'qa');
  const helperItem = crossModel.workers.find((item) => item.member.name === 'helper');
  const orphanItem = crossModel.workers.find((item) => item.member.name === 'orphan');
  assert.equal(qaItem?.indentDepth, 0);
  assert.equal(qaItem?.orphanParent, undefined, 'worker -> verifier must not be orphan');
  assert.equal(helperItem?.indentDepth, 0);
  assert.equal(helperItem?.orphanParent, undefined, 'verifier -> worker must not be orphan');
  assert.equal(orphanItem?.orphanParent, 'gone-parent', 'missing parent must remain orphan');

  // Full member tree behavior remains unchanged (qa nests under dev, helper nests under qa).
  const fullTree = buildMemberTree(crossMembers as any, 'active');
  const devNode = fullTree.find((n) => n.member.name === 'dev');
  assert.equal(devNode?.children[0]?.member.name, 'qa');
  assert.equal(devNode?.children[0]?.children[0]?.member.name, 'helper');
  assert.equal(fullTree.find((n) => n.member.name === 'orphan')?.orphanParent, 'gone-parent');
});

test('issue #1053: unknown message history shows unknown instead of 0/1 across loading, failure, SSE partial, retry, and empty history', async () => {
  const fullStore = await importWeb<typeof import('../web/src/store/swarmStore.js')>('store/swarmStore');
  const pairSwarm = makeSwarm({
    id: 'sw-1053',
    members: [makeMember('dev', { swarmId: 'sw-1053' }), makeMember('qa', { swarmId: 'sw-1053', role: 'verifier' })],
  });
  const directUnknown = layout.buildSwarmFlowModel(pairSwarm as any, [], { hasOlder: false, historyComplete: false } as any);
  assert.equal(directUnknown.edges[0]?.state, 'unknown');
  assert.equal(directUnknown.progress, null);
  assert.equal(directUnknown.hasUnknownEdges, true);

  const originalFetch = globalThis.fetch;
  try {
    // 1) Loading (fetch not resolved yet).
    fullStore.resetSwarmStoreForTest();
    const loadingText = renderClient(h(SwarmProgressTab, { swarm: pairSwarm, messages: [] })).text;
    assert.equal(loadingText.includes('0/1 已交给检查'), false, 'loading must not show 0/1');
    assert.match(loadingText, /未加载|暂无法确认/);

    // 2) Failed initial load (503, no messages).
    globalThis.fetch = (async () => new Response(JSON.stringify({ error: 'boom' }), { status: 503 })) as typeof fetch;
    await fullStore.fetchSwarmMessages('sw-1053');
    const failedText = renderClient(h(SwarmProgressTab, { swarm: pairSwarm, messages: [] })).text;
    assert.equal(failedText.includes('0/1 已交给检查'), false, '503 failure must not show 0/1');
    assert.match(failedText, /重试/);

    // 3) Failed initial load with partial SSE message already in store.
    fullStore.applySwarmEvent({
      botId: 'b1',
      conversationId: 'dm-1',
      swarmId: 'sw-1053',
      kind: 'message',
      swarm: pairSwarm,
      message: makeMsg(2, 'dev', 'update', ['qa'], 'hi'),
    });
    const sseMsgs = fullStore.getSwarmState().messagesBySwarm['sw-1053'] ?? [];
    const failedWithSseText = renderClient(h(SwarmProgressTab, { swarm: pairSwarm, messages: sseMsgs })).text;
    assert.equal(failedWithSseText.includes('0/1 已交给检查'), false, '503 + partial SSE must not show 0/1');
    assert.match(failedWithSseText, /重试/);

    // 4) Retry succeeds with real handoff -> shows 1/1.
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ messages: [makeMsg(1, 'dev', 'handoff', ['qa'], 'ready')] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch;
    await fullStore.fetchSwarmMessages('sw-1053');
    const retriedMsgs = fullStore.getSwarmState().messagesBySwarm['sw-1053'] ?? [];
    const retriedText = renderClient(h(SwarmProgressTab, { swarm: pairSwarm, messages: retriedMsgs })).text;
    assert.match(retriedText, /1\/1 已交给检查/);

    // 5) Complete empty history -> still shows 0/1.
    fullStore.resetSwarmStoreForTest();
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ messages: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch;
    await fullStore.fetchSwarmMessages('sw-1053');
    const emptyText = renderClient(h(SwarmProgressTab, { swarm: pairSwarm, messages: [] })).text;
    assert.match(emptyText, /0\/1 已交给检查/);
  } finally {
    globalThis.fetch = originalFetch;
    fullStore.resetSwarmStoreForTest();
  }
});


test('#1060: new brief after passed clears old handoff so flow shows 1 passed and 1 notHandedOff until re-handoff', async () => {
  const { computeSwarmReviewSnapshot } = await import('../src/runtime/swarm/review-state.js');
  const members = [
    makeMember('dev', { role: 'worker' }),
    makeMember('ops', { role: 'worker' }),
    makeMember('qa', { role: 'verifier' }),
  ];
  const baseMsgs = [
    makeMsg(1, 'dev', 'handoff', ['qa'], 'dev round 1'),
    makeMsg(2, 'ops', 'handoff', ['qa'], 'ops round 1'),
    { ...makeMsg(3, 'qa', 'verdict', ['dev'], 'ok'), verdict: 'pass' as const, reviewed: ['dev'] },
    { ...makeMsg(4, 'qa', 'verdict', ['ops'], 'ok'), verdict: 'pass' as const, reviewed: ['ops'] },
    makeMsg(5, 'coordinator', 'brief', ['dev'], 'dev round 2 task'),
  ];

  const rowsOf = (msgs: typeof baseMsgs) =>
    msgs.map((m) => ({
      seq: m.seq,
      author: m.author,
      kind: m.kind,
      mentions_json: JSON.stringify(m.mentions),
      verdict: (m as any).verdict ?? null,
      reviewed_json: (m as any).reviewed ? JSON.stringify((m as any).reviewed) : null,
      body: m.body,
    }));

  // 1) After new brief to dev (before dev re-hands-off): 1 passed, 1 notHandedOff; dev->qa edge is pending (no old seq 1).
  const snap1 = computeSwarmReviewSnapshot(members as any, rowsOf(baseMsgs));
  assert.equal(snap1.byMember.get('dev')?.state, undefined);
  assert.equal(snap1.byMember.get('dev')?.lastResetSeq, 5);
  assert.equal(snap1.byMember.get('ops')?.state, 'passed');
  const members1 = members.map((m) => ({ ...m, ...(snap1.byMember.get(m.name) ? { review: snap1.byMember.get(m.name) } : {}) }));
  const model1 = layout.buildSwarmFlowModel({ status: 'active', members: members1 as any, coordinatorStatus: 'idle' }, baseMsgs as any);
  assert.deepEqual(model1.progress?.reviewCounts, {
    passed: 1,
    rejected: 0,
    pendingReview: 0,
    waitingReview: 0,
    notHandedOff: 1,
  });
  const devEdge1 = model1.edges.find((e) => e.fromLabel === 'dev' && e.toLabel === 'qa')!;
  assert.equal(devEdge1.state, 'pending');
  assert.equal(devEdge1.latestSeq, undefined);

  // Even without server lastResetSeq (messages replay fallback), result is identical.
  const membersNoReset = members.map((m) => ({
    ...m,
    ...(m.name === 'ops' ? { review: { state: 'passed' as const, rejectCount: 0 } } : {}),
  }));
  const modelFallback = layout.buildSwarmFlowModel({ status: 'active', members: membersNoReset as any, coordinatorStatus: 'idle' }, baseMsgs as any);
  assert.deepEqual(modelFallback.progress?.reviewCounts, {
    passed: 1,
    rejected: 0,
    pendingReview: 0,
    waitingReview: 0,
    notHandedOff: 1,
  });

  // 2) After dev hands off round 2 (seq 6 > 5): 1 passed, 1 waitingReview; edge points to seq 6.
  const msgs2 = [...baseMsgs, makeMsg(6, 'dev', 'handoff', ['qa'], 'dev round 2 ready')];
  const snap2 = computeSwarmReviewSnapshot(members as any, rowsOf(msgs2));
  const members2 = members.map((m) => ({ ...m, ...(snap2.byMember.get(m.name) ? { review: snap2.byMember.get(m.name) } : {}) }));
  const model2 = layout.buildSwarmFlowModel({ status: 'active', members: members2 as any, coordinatorStatus: 'idle' }, msgs2 as any);
  assert.deepEqual(model2.progress?.reviewCounts, {
    passed: 1,
    rejected: 0,
    pendingReview: 0,
    waitingReview: 1,
    notHandedOff: 0,
  });
  const devEdge2 = model2.edges.find((e) => e.fromLabel === 'dev' && e.toLabel === 'qa')!;
  assert.equal(devEdge2.state, 'handed_off');
  assert.equal(devEdge2.latestSeq, 6);
});

test('#1069: reject -> re-handoff -> pass -> new brief keeps rejectCount without backfilling old reject verdict onto latestSeq', async () => {
  const { computeSwarmReviewSnapshot } = await import('../src/runtime/swarm/review-state.js');
  const { SwarmFlowMemberNode } = await importWeb<{ SwarmFlowMemberNode: (props: Record<string, unknown>) => unknown }>(
    'features/swarm/SwarmFlowNode',
  );
  const { t } = await importWeb<{ t: (k: string, p?: Record<string, string | number>) => string }>('lib/i18n');

  const members = [
    makeMember('dev', { role: 'worker' }),
    makeMember('ops', { role: 'worker' }),
    makeMember('qa', { role: 'verifier' }),
  ];
  const baseMsgs = [
    makeMsg(1, 'dev', 'handoff', ['qa'], 'dev round 1'),
    makeMsg(2, 'ops', 'handoff', ['qa'], 'ops round 1'),
    { ...makeMsg(3, 'qa', 'verdict', ['dev'], 'fix issue'), verdict: 'fail' as const, reviewed: ['dev'] },
    makeMsg(4, 'dev', 'handoff', ['qa'], 'dev round 1 retry'),
    { ...makeMsg(5, 'qa', 'verdict', ['dev'], 'ok'), verdict: 'pass' as const, reviewed: ['dev'] },
    { ...makeMsg(6, 'qa', 'verdict', ['ops'], 'ok'), verdict: 'pass' as const, reviewed: ['ops'] },
    makeMsg(7, 'coordinator', 'brief', ['dev'], 'dev round 2 task'),
  ];
  const rowsOf = (msgs: typeof baseMsgs) =>
    msgs.map((m) => ({
      seq: m.seq,
      author: m.author,
      kind: m.kind,
      mentions_json: JSON.stringify(m.mentions),
      verdict: (m as any).verdict ?? null,
      reviewed_json: (m as any).reviewed ? JSON.stringify((m as any).reviewed) : null,
      body: m.body,
    }));

  // 1) After round 2 brief to dev (before dev sends a new message): cumulative rejectCount=1 stays,
  //    but dev->qa edge must stay pending with latestSeq=undefined (never pointing to old fail verdict seq 3).
  const snap1 = computeSwarmReviewSnapshot(members as any, rowsOf(baseMsgs));
  assert.equal(snap1.byMember.get('dev')?.state, undefined);
  assert.equal(snap1.byMember.get('dev')?.rejectCount, 1);
  assert.equal(snap1.byMember.get('dev')?.lastResetSeq, 7);
  assert.equal(snap1.byMember.get('ops')?.state, 'passed');
  const members1 = members.map((m) => ({ ...m, ...(snap1.byMember.get(m.name) ? { review: snap1.byMember.get(m.name) } : {}) }));
  const model1 = layout.buildSwarmFlowModel({ status: 'active', members: members1 as any, coordinatorStatus: 'idle' }, baseMsgs as any);
  assert.deepEqual(model1.progress?.reviewCounts, {
    passed: 1,
    rejected: 0,
    pendingReview: 0,
    waitingReview: 0,
    notHandedOff: 1,
  });
  const devEdge1 = model1.edges.find((e) => e.fromLabel === 'dev' && e.toLabel === 'qa')!;
  assert.equal(devEdge1.state, 'pending');
  assert.equal(devEdge1.rejectCount, 1);
  assert.equal(devEdge1.activeReject, undefined);
  assert.equal(devEdge1.latestSeq, undefined);

  // Mobile card must not show "已发消息给 qa" or render a clickable jump to seq 3.
  const devItem1 = model1.workers.find((w) => w.member.name === 'dev')!;
  const restoreDom = installMinimalDom();
  let tree1: ReturnType<typeof renderElement> | undefined;
  let treeActive: ReturnType<typeof renderElement> | undefined;
  try {
    tree1 = renderElement(h(SwarmFlowMemberNode, {
      item: devItem1,
      swarmStatus: 'active',
      nowTick: 2000,
      mode: 'mobile',
      mobileEdges: [devEdge1],
      edgeTargetLabel: (_k: string, l: string) => l,
      edgeJumpAriaLabel: () => 'jump',
      onOpenMemberTranscript: () => {},
      onJumpToBoardSeq: () => {
        throw new Error('must not jump to stale reject verdict');
      },
      t,
    }));
    const text1 = textOfNode(JSON.parse(tree1.json()));
    assert.equal(text1.includes('已发消息给 qa'), false, `unexpected stale messaged text: ${text1}`);
    assert.ok(text1.includes('还没交接'), `expected pending text, got: ${text1}`);
    const jumpBtns1 = tree1.root.findAll((n: any) => String(n.props?.['data-testid'] ?? '').startsWith('swarm-flow-mobile-edge-'));
    assert.equal(jumpBtns1.length, 0);

    // 2) Replay fallback without server lastResetSeq produces the same result.
    const membersNoReset = members.map((m) => ({
      ...m,
      ...(m.name === 'ops' ? { review: { state: 'passed' as const, rejectCount: 0 } } : {}),
    }));
    const modelFallback = layout.buildSwarmFlowModel(
      { status: 'active', members: membersNoReset as any, coordinatorStatus: 'idle' },
      baseMsgs as any,
    );
    const devEdgeFallback = modelFallback.edges.find((e) => e.fromLabel === 'dev' && e.toLabel === 'qa')!;
    assert.equal(devEdgeFallback.state, 'pending');
    assert.equal(devEdgeFallback.rejectCount, 1);
    assert.equal(devEdgeFallback.activeReject, undefined);
    assert.equal(devEdgeFallback.latestSeq, undefined);

    // 3) Once dev hands off round 2 (seq 8 > 7), dev->qa points to seq 8 while retaining rejectCount=1.
    const msgs2 = [...baseMsgs, makeMsg(8, 'dev', 'handoff', ['qa'], 'dev round 2 ready')];
    const snap2 = computeSwarmReviewSnapshot(members as any, rowsOf(msgs2));
    const members2 = members.map((m) => ({ ...m, ...(snap2.byMember.get(m.name) ? { review: snap2.byMember.get(m.name) } : {}) }));
    const model2 = layout.buildSwarmFlowModel({ status: 'active', members: members2 as any, coordinatorStatus: 'idle' }, msgs2 as any);
    const devEdge2 = model2.edges.find((e) => e.fromLabel === 'dev' && e.toLabel === 'qa')!;
    assert.equal(devEdge2.state, 'handed_off');
    assert.equal(devEdge2.latestSeq, 8);
    assert.equal(devEdge2.rejectCount, 1);
    assert.equal(devEdge2.activeReject, undefined);

    // 4) Partial history after pass (handoffs scrolled off, activeReject=false): must not backfill seq 3.
    const passedMsgs = baseMsgs.slice(0, 6);
    const passedSnap = computeSwarmReviewSnapshot(members as any, rowsOf(passedMsgs));
    const passedMembers = members.map((m) => ({ ...m, ...(passedSnap.byMember.get(m.name) ? { review: passedSnap.byMember.get(m.name) } : {}) }));
    const partialPassed = layout.buildSwarmFlowModel(
      { status: 'active', members: passedMembers as any, coordinatorStatus: 'idle' },
      [baseMsgs[2]!, baseMsgs[4]!, baseMsgs[5]!] as any,
      { hasOlder: true },
    );
    const devEdgePassedPartial = partialPassed.edges.find((e) => e.fromLabel === 'dev' && e.toLabel === 'qa')!;
    assert.equal(devEdgePassedPartial.state, 'unknown');
    assert.equal(devEdgePassedPartial.rejectCount, 1);
    assert.equal(devEdgePassedPartial.activeReject, undefined);
    assert.equal(devEdgePassedPartial.latestSeq, undefined);

    // 5) Active reject with missing forward handoff (scrolled off) still exposes jump to fail verdict seq 3.
    const rejectedMsgs = baseMsgs.slice(0, 3);
    const rejSnap = computeSwarmReviewSnapshot(members as any, rowsOf(rejectedMsgs));
    const rejMembers = members.map((m) => ({ ...m, ...(rejSnap.byMember.get(m.name) ? { review: rejSnap.byMember.get(m.name) } : {}) }));
    const partialRejected = layout.buildSwarmFlowModel(
      { status: 'active', members: rejMembers as any, coordinatorStatus: 'idle' },
      [baseMsgs[2]!] as any,
      { hasOlder: true },
    );
    const devEdgeRej = partialRejected.edges.find((e) => e.fromLabel === 'dev' && e.toLabel === 'qa')!;
    assert.equal(devEdgeRej.activeReject, true);
    assert.equal(devEdgeRej.latestRejectSeq, 3);
    assert.equal(devEdgeRej.latestSeq, 3);
    const jumped: number[] = [];
    const devItemRej = partialRejected.workers.find((w) => w.member.name === 'dev')!;
    treeActive = renderElement(h(SwarmFlowMemberNode, {
      item: devItemRej,
      swarmStatus: 'active',
      nowTick: 2000,
      mode: 'mobile',
      mobileEdges: [devEdgeRej],
      edgeTargetLabel: (_k: string, l: string) => l,
      edgeJumpAriaLabel: () => 'jump',
      onOpenMemberTranscript: () => {},
      onJumpToBoardSeq: (seq: number) => jumped.push(seq),
      t,
    }));
    assert.ok(textOfNode(JSON.parse(treeActive.json())).includes('qa 已退回，修改中'));
    const activeBtn = treeActive.root.find((n: any) => String(n.props?.['data-testid'] ?? '').startsWith('swarm-flow-mobile-edge-'));
    activeBtn.props.onClick();
    assert.deepEqual(jumped, [3]);
  } finally {
    treeActive?.unmount();
    tree1?.unmount();
    restoreDom();
  }
});

test('#1062: multiple verifiers rejecting same worker show per-verifier counts instead of cumulative total', async () => {
  const { computeSwarmReviewSnapshot } = await import('../src/runtime/swarm/review-state.js');
  const members = [
    makeMember('dev', { role: 'worker' }),
    makeMember('qa', { role: 'verifier' }),
    makeMember('qb', { role: 'verifier' }),
  ];
  const msgs = [
    makeMsg(1, 'dev', 'handoff', ['qa'], 'v1'),
    { ...makeMsg(2, 'qa', 'verdict', ['dev'], 'fix a'), verdict: 'fail' as const, reviewed: ['dev'] },
    makeMsg(3, 'dev', 'handoff', ['qb'], 'v2'),
    { ...makeMsg(4, 'qb', 'verdict', ['dev'], 'fix b'), verdict: 'fail' as const, reviewed: ['dev'] },
  ];
  const rows = msgs.map((m) => ({
    seq: m.seq,
    author: m.author,
    kind: m.kind,
    mentions_json: JSON.stringify(m.mentions),
    verdict: (m as any).verdict ?? null,
    reviewed_json: (m as any).reviewed ? JSON.stringify((m as any).reviewed) : null,
    body: m.body,
  }));
  const snap = computeSwarmReviewSnapshot(members as any, rows);
  assert.equal(snap.totalRejectCount, 2);
  assert.equal(snap.byMember.get('dev')?.rejectCount, 2);
  assert.deepEqual(snap.byMember.get('dev')?.rejectCountByVerifier, { qa: 1, qb: 1 });

  const decorated = members.map((m) => ({ ...m, ...(snap.byMember.get(m.name) ? { review: snap.byMember.get(m.name) } : {}) }));
  const model = layout.buildSwarmFlowModel({ status: 'active', members: decorated as any, coordinatorStatus: 'idle' }, msgs as any);
  const qaEdge = model.edges.find((e) => e.fromLabel === 'dev' && e.toLabel === 'qa')!;
  const qbEdge = model.edges.find((e) => e.fromLabel === 'dev' && e.toLabel === 'qb')!;
  assert.equal(qaEdge.rejectCount, 1);
  assert.equal(qaEdge.activeReject, undefined);
  assert.equal(qbEdge.rejectCount, 1);
  assert.equal(qbEdge.activeReject, true);
  assert.equal(qbEdge.latestRejectSeq, 4);

  // Partial history (qa verdict scrolled off): server rejectCountByVerifier still yields qa=1, qb=1.
  const partialModel = layout.buildSwarmFlowModel(
    { status: 'active', members: decorated as any, coordinatorStatus: 'idle' },
    msgs.slice(2) as any,
    { hasOlder: true },
  );
  assert.equal(partialModel.edges.find((e) => e.toLabel === 'qa')?.rejectCount, 1);
  assert.equal(partialModel.edges.find((e) => e.toLabel === 'qb')?.rejectCount, 1);

  // Legacy mock without rejectCountByVerifier must not bleed cumulative total onto qb.
  const legacyMembers = members.map((m) =>
    m.name === 'dev' ? { ...m, review: { state: 'rejected' as const, rejectCount: 2, lastVerdictSeq: 4, lastVerdictBy: 'qb' } } : m,
  );
  const legacyModel = layout.buildSwarmFlowModel({ status: 'active', members: legacyMembers as any, coordinatorStatus: 'idle' }, msgs as any);
  assert.equal(legacyModel.edges.find((e) => e.toLabel === 'qa')?.rejectCount, 1);
  assert.equal(legacyModel.edges.find((e) => e.toLabel === 'qb')?.rejectCount, 1);
  assert.equal(legacyModel.edges.find((e) => e.toLabel === 'qb')?.activeReject, true);

  // Same verifier rejecting twice keeps count=2 on that verifier edge.
  const sameMsgs = [
    ...msgs.slice(0, 2),
    makeMsg(5, 'dev', 'handoff', ['qa'], 'v2'),
    { ...makeMsg(6, 'qa', 'verdict', ['dev'], 'still broken'), verdict: 'fail' as const, reviewed: ['dev'] },
  ];
  const sameRows = sameMsgs.map((m) => ({
    seq: m.seq,
    author: m.author,
    kind: m.kind,
    mentions_json: JSON.stringify(m.mentions),
    verdict: (m as any).verdict ?? null,
    reviewed_json: (m as any).reviewed ? JSON.stringify((m as any).reviewed) : null,
    body: m.body,
  }));
  const sameSnap = computeSwarmReviewSnapshot(members as any, sameRows);
  const sameMembers = members.map((m) => ({ ...m, ...(sameSnap.byMember.get(m.name) ? { review: sameSnap.byMember.get(m.name) } : {}) }));
  const sameModel = layout.buildSwarmFlowModel({ status: 'active', members: sameMembers as any, coordinatorStatus: 'idle' }, sameMsgs as any);
  assert.equal(sameModel.edges.find((e) => e.toLabel === 'qa')?.rejectCount, 2);
  assert.equal(sameModel.edges.find((e) => e.toLabel === 'qa')?.activeReject, true);
  assert.equal(sameModel.edges.find((e) => e.toLabel === 'qb')?.rejectCount, undefined);
});
