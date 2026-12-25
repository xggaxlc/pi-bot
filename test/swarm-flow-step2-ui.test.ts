import assert from 'node:assert/strict';
import test from 'node:test';
import { h, importWeb } from './helpers/web.js';
import { installMinimalDom, renderer } from './helpers/web-render.js';

function textOfNode(node: any): string {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOfNode).join('');
  return (node.children ?? []).map(textOfNode).join('');
}
const loadReactTestRenderer = async () => renderer;
import type { SwarmDetailView, SwarmMemberView, SwarmMessageView } from '../src/contracts/swarm.js';

function makeMember(overrides: Partial<SwarmMemberView> & { name: string }): SwarmMemberView {
  return {
    swarmId: 'sw-ui',
    botId: 'bot-1',
    conversationId: `conv-${overrides.name}`,
    role: 'worker',
    state: 'waiting',
    lastDeliveredSeq: 0,
    lastReadSeq: 0,
    wakeCount: 1,
    error: '',
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

function makeSwarm(members: SwarmMemberView[], overrides: Partial<SwarmDetailView> = {}): SwarmDetailView {
  return {
    id: 'sw-ui',
    botId: 'bot-1',
    coordinatorConversationId: 'dm-ui',
    title: 'Step2 Flow',
    goal: 'verify step 2 UI',
    envId: 'local',
    status: 'active',
    pauseReason: '',
    maxMembers: 16,
    maxConcurrent: 6,
    maxBoardMessages: 100,
    botMessageCount: 5,
    maxAutoWakes: 50,
    autoWakeCount: 4,
    boardSeq: 5,
    coordinatorStatus: 'idle',
    memberCounts: {
      total: members.length,
      working: members.filter((m) => m.state === 'working').length,
      waiting: members.filter((m) => m.state === 'waiting').length,
      stopped: members.filter((m) => m.state === 'stopped').length,
      killed: members.filter((m) => m.state === 'killed').length,
    },
    createdAt: 1000,
    updatedAt: 2000,
    members,
    ...overrides,
  };
}

test('idle thresholds (5m / 10m), post-restart no false alarm, clock skew, and shared timer stop cleanly', async () => {
  const {
    SWARM_MEMBER_IDLE_THRESHOLD_MS,
    SWARM_MEMBER_TOOL_IDLE_THRESHOLD_MS,
    evaluateMemberIdle,
  } = await importWeb('features/swarm/swarmIdle.ts');
  const {
    getServerNow,
    getSwarmIdleClockStateForTest,
    resetServerClockOffsetForTest,
    subscribeSwarmIdleTick,
    updateServerClockOffset,
  } = await importWeb('features/swarm/swarmIdleClock.ts');

  const now = 1_000_000;
  assert.equal(SWARM_MEMBER_IDLE_THRESHOLD_MS, 5 * 60_000);
  assert.equal(SWARM_MEMBER_TOOL_IDLE_THRESHOLD_MS, 10 * 60_000);

  // No lastActivityAt (post-restart) -> never yellow
  assert.equal(evaluateMemberIdle(makeMember({ name: 'a', state: 'working' }), 'active', now).isIdle, false);

  // Non-working or non-active -> never yellow even if very old
  assert.equal(
    evaluateMemberIdle(makeMember({ name: 'a', state: 'waiting', lastActivityAt: 1 }), 'active', now).isIdle,
    false,
  );
  assert.equal(
    evaluateMemberIdle(makeMember({ name: 'a', state: 'stopped', lastActivityAt: 1 }), 'active', now).isIdle,
    false,
  );
  assert.equal(
    evaluateMemberIdle(makeMember({ name: 'a', state: 'working', lastActivityAt: 1 }), 'paused', now).isIdle,
    false,
  );
  assert.equal(
    evaluateMemberIdle(makeMember({ name: 'a', state: 'working', lastActivityAt: 1 }), 'completed', now).isIdle,
    false,
  );

  // Without tool: < 5m false, >= 5m true
  assert.equal(
    evaluateMemberIdle(makeMember({ name: 'a', state: 'working', lastActivityAt: now - 4 * 60_000 }), 'active', now).isIdle,
    false,
  );
  const idleNoTool = evaluateMemberIdle(
    makeMember({ name: 'a', state: 'working', lastActivityAt: now - 6 * 60_000 }),
    'active',
    now,
  );
  assert.equal(idleNoTool.isIdle, true);
  assert.equal(idleNoTool.minutes, 6);
  assert.equal(idleNoTool.hasActiveTool, false);

  // With active tool: 7m false, 11m true
  assert.equal(
    evaluateMemberIdle(
      makeMember({ name: 'a', state: 'working', lastActivityAt: now - 7 * 60_000, hasActiveTool: true }),
      'active',
      now,
    ).isIdle,
    false,
  );
  const idleTool = evaluateMemberIdle(
    makeMember({ name: 'a', state: 'working', lastActivityAt: now - 11 * 60_000, hasActiveTool: true }),
    'active',
    now,
  );
  assert.equal(idleTool.isIdle, true);
  assert.equal(idleTool.minutes, 11);
  assert.equal(idleTool.hasActiveTool, true);

  // Server clock offset keeps idle calculation immune to client clock skew
  updateServerClockOffset(5_000_000, 1_000_000);
  assert.equal(getServerNow(1_000_000), 5_000_000);
  resetServerClockOffsetForTest();

  // Shared timer starts on subscribe and stops completely when all unsubscribed
  const unsub1 = subscribeSwarmIdleTick(() => {});
  const unsub2 = subscribeSwarmIdleTick(() => {});
  assert.equal(getSwarmIdleClockStateForTest().subscriberCount, 2);
  assert.equal(getSwarmIdleClockStateForTest().timerActive, true);
  unsub1();
  assert.equal(getSwarmIdleClockStateForTest().subscriberCount, 1);
  assert.equal(getSwarmIdleClockStateForTest().timerActive, true);
  unsub2();
  assert.equal(getSwarmIdleClockStateForTest().subscriberCount, 0);
  assert.equal(getSwarmIdleClockStateForTest().timerActive, false);
});

test('selectMiniCardMembers caps at 6 and prioritizes idle > rejected > working > pending > waiting', async () => {
  const { selectMiniCardMembers } = await importWeb('features/swarm/swarmCardModel.ts');
  const now = 2_000_000;
  const members: SwarmMemberView[] = [
    makeMember({ name: 'w-wait1', state: 'waiting' }),
    makeMember({ name: 'w-wait2', state: 'waiting' }),
    makeMember({ name: 'w-wait3', state: 'waiting' }),
    makeMember({ name: 'w-work1', state: 'working', lastActivityAt: now - 10_000 }),
    makeMember({ name: 'w-work2', state: 'working', lastActivityAt: now - 10_000 }),
    makeMember({ name: 'w-pend', state: 'waiting', review: { state: 'pending_review', rejectCount: 1 } }),
    makeMember({ name: 'w-rej', state: 'working', review: { state: 'rejected', rejectCount: 2 }, lastActivityAt: now - 10_000 }),
    makeMember({ name: 'w-idle', state: 'working', lastActivityAt: now - 7 * 60_000 }),
    makeMember({ name: 'qa', role: 'verifier', state: 'working', lastActivityAt: now - 10_000 }),
  ];

  const sel = selectMiniCardMembers(members, 'active', now);
  const pickedNames = [...sel.workers, ...sel.verifiers].map((x) => x.member.name);
  assert.equal(pickedNames.length, 6);
  assert.equal(sel.hiddenCount, 3);
  assert.equal(sel.totalAlive, 9);
  assert.ok(pickedNames.includes('w-idle'));
  assert.ok(pickedNames.includes('w-rej'));
  assert.ok(pickedNames.includes('w-work1'));
  assert.ok(pickedNames.includes('w-work2'));
  assert.ok(pickedNames.includes('qa'));
  assert.ok(pickedNames.includes('w-pend'));
  assert.ok(!pickedNames.includes('w-wait1'));
});

test('SwarmCard fetches detail ONLY for active swarms, renders no nested buttons, and shows terminal duration + reject count', async () => {
  const prevFetch = globalThis.fetch;
  const restoreDom = installMinimalDom();
  const requestedUrls: string[] = [];
  globalThis.fetch = (async (url: string | URL) => {
    const s = String(url);
    requestedUrls.push(s);
    return new Response(
      JSON.stringify(
        makeSwarm(
          [
            makeMember({ name: 'w1', state: 'working', activity: { kind: 'editing', label: 'a.ts', at: 1000 } }),
            makeMember({ name: 'qa', role: 'verifier', state: 'waiting' }),
          ],
          { id: 'sw-act' },
        ),
      ),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }) as typeof fetch;

  try {
    const renderer = await loadReactTestRenderer();
    const store = await importWeb('store/swarmStore.ts');
    const i18n = await importWeb('lib/i18n/index.ts');
    const { SwarmCard } = await importWeb('features/swarm/SwarmCard.tsx');
    i18n.setLocalePreference('zh-Hans');
    store.resetSwarmStoreForTest();

    // Seed summary list with 1 completed swarm (with totalRejectCount=3) and 1 active swarm (NO detail loaded yet)
    store.applySwarmEvent({
      botId: 'bot-1',
      conversationId: 'dm-ui',
      swarmId: 'sw-old',
      kind: 'updated',
      swarm: {
        ...makeSwarm([], { id: 'sw-old', status: 'completed', createdAt: 10_000, closedAt: 190_000, totalRejectCount: 3 }),
        memberCounts: { total: 4, working: 0, waiting: 0, stopped: 0, killed: 0 },
      },
    });
    store.applySwarmEvent({
      botId: 'bot-1',
      conversationId: 'dm-ui',
      swarmId: 'sw-act',
      kind: 'updated',
      swarm: {
        ...makeSwarm([], { id: 'sw-act', status: 'active' }),
        memberCounts: { total: 2, working: 1, waiting: 1, stopped: 0, killed: 0 },
      },
    });

    const entryOf = (id: string) => ({
      id: `e-${id}`,
      conversationId: 'dm-ui',
      kind: 'app.swarm-card',
      role: 'swarm-card',
      text: '',
      ts: 10_000,
      seq: 1,
      swarmCard: { swarmId: id, botId: 'bot-1', title: id, goal: 'goal', at: 10_000 },
    });

    // Old terminal card: ZERO fetch requests, shows duration + total reject count
    let oldTree: any;
    await renderer.act(async () => {
      oldTree = renderer.create(h(SwarmCard, { entry: entryOf('sw-old') }));
    });
    assert.equal(requestedUrls.length, 0, 'completed card must NOT fetch detail');
    assert.ok(textOfNode(oldTree.root.find((n: any) => n.props?.['data-testid'] === 'swarm-card-duration')).includes('3'));
    assert.ok(textOfNode(oldTree.root.find((n: any) => n.props?.['data-testid'] === 'swarm-card-rejects')).includes('3'));

    // Active card: fetches detail once and has NO nested <button>
    let actTree: any;
    await renderer.act(async () => {
      actTree = renderer.create(h(SwarmCard, { entry: entryOf('sw-act') }));
    });
    assert.ok(requestedUrls.some((u) => u.includes('/api/swarms/sw-act')));
    assert.equal(requestedUrls.some((u) => u.includes('sw-old')), false);

    const buttons = actTree.root.findAll((n: any) => n.type === 'button');
    for (const btn of buttons) {
      const nested = btn.findAll((child: any) => child !== btn && child.type === 'button');
      assert.equal(nested.length, 0, 'SwarmCard must never nest <button> inside <button>');
    }

    await renderer.act(async () => {
      oldTree.unmount();
      actTree.unmount();
    });
  } finally {
    globalThis.fetch = prevFetch;
    restoreDom();
  }
});

test('bypass arc avoids verifier card top-right corner with clearance', async () => {
  const { computeEdgeCurve } = await importWeb('features/swarm/swarmFlowLayout.ts');
  const from = { x: 0, y: 120, width: 220, height: 80 };
  const verifier = { x: 288, y: 100, width: 200, height: 110 };
  const coord = { x: 556, y: 115, width: 190, height: 80 };
  const curve = computeEdgeCurve(
    {
      id: 'worker-coordinator:w1->coordinator',
      fromKey: 'member:w1',
      toKey: 'coordinator',
      fromLabel: 'w1',
      toLabel: 'coordinator',
      lane: 'worker-coordinator',
      state: 'handed_off',
      activeFlow: false,
      isBypass: true,
    },
    from,
    coord,
    { containerHeight: 320, bypassLaneIndex: 0, useBottomArch: false, obstacleRects: [verifier] },
  );

  // Sample path segments (M, C, L, C) and ensure no point enters verifier rect padded by 6px
  const nums = curve.path.match(/-?\d+(?:\.\d+)?/g)!.map(Number);
  const [mx, my, c1x, c1y, c2x, c2y, lx1, ly1, lx2, ly2, c3x, c3y, c4x, c4y, ex, ey] = nums as number[];
  const cubic = (p0: number, p1: number, p2: number, p3: number, t: number) => {
    const m = 1 - t;
    return m * m * m * p0 + 3 * m * m * t * p1 + 3 * m * t * t * p2 + t * t * t * p3;
  };
  const points: Array<[number, number]> = [];
  for (let i = 0; i <= 40; i += 1) {
    const t = i / 40;
    points.push([cubic(mx!, c1x!, c2x!, lx1!, t), cubic(my!, c1y!, c2y!, ly1!, t)]);
    points.push([lx1! + (lx2! - lx1!) * t, ly1! + (ly2! - ly1!) * t]);
    points.push([cubic(lx2!, c3x!, c4x!, ex!, t), cubic(ly2!, c3y!, c4y!, ey!, t)]);
  }
  const pad = 6;
  for (const [px, py] of points) {
    const hits =
      px > verifier.x - pad &&
      px < verifier.x + verifier.width + pad &&
      py > verifier.y - pad &&
      py < verifier.y + verifier.height + pad;
    assert.equal(hits, false, `bypass path point (${px.toFixed(1)}, ${py.toFixed(1)}) intersects padded verifier card`);
  }
});

test('SwarmMessageBadge renders pass, fail, and legacy neutral labels', async () => {
  const renderer = await loadReactTestRenderer();
  const i18n = await importWeb('lib/i18n/index.ts');
  const { SwarmMessageBadge } = await importWeb('features/swarm/SwarmMessageBadge.tsx');
  i18n.setLocalePreference('zh-Hans');
  const t = (k: any, p?: any) => i18n.t(k, p);

  const passTree = renderer.create(h(SwarmMessageBadge, { msg: { kind: 'verdict', verdict: 'pass' } as SwarmMessageView, t }));
  assert.ok(textOfNode(passTree.root).includes('通过'));

  const failTree = renderer.create(h(SwarmMessageBadge, { msg: { kind: 'verdict', verdict: 'fail' } as SwarmMessageView, t }));
  assert.ok(textOfNode(failTree.root).includes('退回'));

  const legacyTree = renderer.create(h(SwarmMessageBadge, { msg: { kind: 'verdict' } as SwarmMessageView, t }));
  assert.ok(textOfNode(legacyTree.root).includes('结论'));
});
