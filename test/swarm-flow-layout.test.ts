import assert from 'node:assert/strict';
import test from 'node:test';
import { h, importWeb, renderUi } from './helpers/web.js';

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
    ],
  );
  assert.equal(common.hasVerifiers, true);
  assert.equal(common.verdictCountByVerifier.get('qa'), 2);
  const apiEdge = common.edges.find((e) => e.fromLabel === 'api' && e.toLabel === 'qa')!;
  const uiEdge = common.edges.find((e) => e.fromLabel === 'ui' && e.toLabel === 'qa')!;
  const qaCoordEdge = common.edges.find((e) => e.fromLabel === 'qa' && e.toLabel === 'coordinator')!;
  assert.equal(apiEdge.state, 'handed_off');
  assert.equal(apiEdge.activeFlow, true);
  assert.equal(apiEdge.latestSeq, 1);
  assert.equal(uiEdge.state, 'pending');
  assert.equal(uiEdge.latestSeq, undefined);
  assert.equal(qaCoordEdge.state, 'handed_off');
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
