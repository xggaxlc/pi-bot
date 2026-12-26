import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { LiveStateView } from '../src/contracts/thread.js';
import type { SwarmMemberActivity } from '../src/contracts/swarm.js';
import {
  SwarmActivityTracker,
  createSwarmActivitySubscriber,
  extractSwarmMemberActivity,
} from '../src/runtime/swarm/activity.js';
import { buildSwarmDetailView, decorateSwarmMemberActivity } from '../src/runtime/swarm/coordinator-model.js';
import { BotDb } from '../src/db.js';
import { DomainStore } from '../src/domain/store.js';
import { EventBus } from '../src/runtime/events.js';
import { insertSwarm, insertSwarmMemberRow, getSwarmRow, updateSwarmMemberStateRow, updateSwarmStatusRow } from '../src/db/swarms.js';
import { SwarmService } from '../src/runtime/swarm/service.js';

function makeLive(overrides: Partial<LiveStateView> = {}): LiveStateView {
  return {
    conversationId: 'c1',
    running: true,
    partial: '',
    partialThinking: '',
    tools: [],
    ...overrides,
  };
}

test('extractSwarmMemberActivity: maps native and ACP tools cleanly and never invents unknown steps', () => {
  assert.equal(extractSwarmMemberActivity(makeLive({ running: false }), 100), null);
  assert.equal(extractSwarmMemberActivity(undefined, 100), null);

  // Thinking when running with no active tool and no statusHint.
  assert.deepEqual(
    extractSwarmMemberActivity(makeLive({ partialThinking: 'secret chain of thought reasoning' }), 100),
    { kind: 'thinking', at: 100 },
  );

  // ACP session/load statusHint suppresses fabricated thinking.
  assert.equal(
    extractSwarmMemberActivity(makeLive({ statusHint: '正在加载会话...' }), 100),
    null,
  );

  // Unknown ACP tool returns null rather than guessing.
  assert.equal(
    extractSwarmMemberActivity(
      makeLive({ tools: [{ callId: 't1', name: 'acp_step', status: 'running', args: { title: 'mystery' } }] }),
      100,
    ),
    null,
  );

  // File read/edit strip directory paths and keep only basename.
  assert.deepEqual(
    extractSwarmMemberActivity(
      makeLive({
        tools: [
          { callId: 't1', name: 'read_file', status: 'running', args: { Path: '/workspace/demo/private/src/creator.ts' } },
        ],
      }),
      200,
    ),
    { kind: 'reading', label: 'creator.ts', at: 200 },
  );

  assert.deepEqual(
    extractSwarmMemberActivity(
      makeLive({
        tools: [
          {
            callId: 't2',
            name: 'edit_file',
            status: 'running',
            args: { TargetFile: 'C:\\secret-repo\\src\\flow.tsx', Replacement: 'TOKEN=super-secret-value' },
          },
        ],
      }),
      250,
    ),
    { kind: 'editing', label: 'flow.tsx', at: 250 },
  );

  // Messaging tools (including trusted MCP prefix).
  assert.deepEqual(
    extractSwarmMemberActivity(
      makeLive({
        tools: [
          {
            callId: 't3',
            name: 'mcp__pibot-platform__swarm_post',
            status: 'running',
            args: { body: 'private board body payload' },
          },
        ],
      }),
      300,
    ),
    { kind: 'messaging', at: 300 },
  );

  // Testing vs general command classification inspects command only in memory.
  assert.deepEqual(
    extractSwarmMemberActivity(
      makeLive({
        tools: [
          {
            callId: 't4',
            name: 'bash',
            status: 'running',
            args: { command: 'LC_ALL=C npm run check:fast --TOKEN=sk-secret-999' },
            output: 'PASS output line secret',
          },
        ],
      }),
      350,
    ),
    { kind: 'testing', at: 350 },
  );

  assert.deepEqual(
    extractSwarmMemberActivity(
      makeLive({
        tools: [
          {
            callId: 't5',
            name: 'remote_bash',
            status: 'running',
            args: { command: 'curl -H "Authorization: Bearer tok_live_abc" https://internal.example/api' },
          },
        ],
      }),
      400,
    ),
    { kind: 'command', at: 400 },
  );

  // Common test commands with env vars containing $(...) or quoted spaces must match testing.
  const envCmds = [
    'PI_BOT_TEST=1 PI_BOT_DATA=$(mktemp -d) npx tsx --test --import ./test/helpers/tmp-cleanup.ts test/foo.test.ts',
    'PI_BOT_DATA="${PI_BOT_DATA:-$(mktemp -d)}" PI_BOT_TEST=1 npx tsx --test --import ./test/helpers/tmp-cleanup.ts test/*.test.ts',
    'FOO="hello world" BAR=\'baz qux\' npm test',
    'PI_BOT_DATA=$(mktemp -d)/sub npx tsx --test',
    'FOO=$(echo $(mktemp -d)) pytest',
    'cd /repo && PI_BOT_TEST=1 PI_BOT_DATA=$(mktemp -d) npx tsx --test',
  ];
  for (const command of envCmds) {
    assert.deepEqual(
      extractSwarmMemberActivity(
        makeLive({ tools: [{ callId: 't-env', name: 'bash', status: 'running', args: { command } }] }),
        420,
      ),
      { kind: 'testing', at: 420 },
      `expected testing for: ${command}`,
    );
  }

  // Non-test commands and quoted strings mentioning npm test must NOT false-positive.
  for (const command of [
    'echo "npm test"',
    "echo 'npm test'",
    'echo "FOO=$(mktemp -d) npm test"',
    'echo "a; npm test"',
    'PI_BOT_DATA=$(mktemp -d) echo ok',
  ]) {
    assert.deepEqual(
      extractSwarmMemberActivity(
        makeLive({ tools: [{ callId: 't6', name: 'bash', status: 'running', args: { command } }] }),
        450,
      ),
      { kind: 'command', at: 450 },
      `expected command for: ${command}`,
    );
  }

  // Long pathological commands must stay linear and fast (no catastrophic backtracking).
  const started = performance.now();
  for (const command of [
    'A=1 '.repeat(20_000) + 'echo ok',
    'A=$(x '.repeat(5_000),
    'A="'.repeat(10_000),
    'A=' + 'a'.repeat(50_000) + ' npm test',
  ]) {
    assert.equal(
      extractSwarmMemberActivity(
        makeLive({ tools: [{ callId: 't-perf', name: 'bash', status: 'running', args: { command } }] }),
        460,
      )?.kind,
      'command',
    );
  }
  assert.ok(performance.now() - started < 500, 'isTestCommand took too long on pathological input');

  // Completed tool falls back to thinking when still running.
  assert.deepEqual(
    extractSwarmMemberActivity(
      makeLive({ tools: [{ callId: 't7', name: 'bash', status: 'done', args: { command: 'npm test' } }] }),
      500,
    ),
    { kind: 'thinking', at: 500 },
  );
});

test('extractSwarmMemberActivity: strict sanitization blocks commands, args, outputs, thinking, dirs, and newlines', () => {
  const secretCmd = 'SECRET_KEY=sk-live-DO-NOT-LEAK curl https://example.com';
  const secretOut = 'OUTPUT_SECRET_XYZ';
  const secretThink = 'THINKING_SECRET_ABC';
  const secretDir = '/Users/alice/private-folder';
  const secretPattern = 'PASSWORD_PATTERN_123';

  const cases: LiveStateView[] = [
    makeLive({
      partialThinking: secretThink,
      partial: 'PARTIAL_SECRET',
      tools: [
        {
          callId: 'c1',
          name: 'bash',
          status: 'running',
          args: { command: secretCmd, path: `${secretDir}/file.ts`, foo: secretPattern },
          output: secretOut,
        },
      ],
    }),
    makeLive({
      tools: [
        {
          callId: 'c2',
          name: 'grep',
          status: 'running',
          args: { query: secretPattern, path: secretDir },
          output: secretOut,
        },
      ],
    }),
    makeLive({
      tools: [
        {
          callId: 'c3',
          name: 'web_fetch',
          status: 'running',
          args: { url: `https://secret.example/?token=${secretPattern}`, path: 'https://secret.example/x' },
          output: secretOut,
        },
      ],
    }),
    makeLive({
      tools: [
        {
          callId: 'c4',
          name: 'write_file',
          status: 'running',
          args: { path: `${secretDir}/sub/ev\nil\r\nfile.ts`, content: secretCmd },
          output: secretOut,
        },
      ],
    }),
    makeLive({
      tools: [
        {
          callId: 'c5',
          name: 'read_file',
          status: 'running',
          args: { path: `${secretDir}/${'a'.repeat(120)}.ts` },
        },
      ],
    }),
  ];

  for (const live of cases) {
    const activity = extractSwarmMemberActivity(live, 1234);
    const json = JSON.stringify(activity);
    assert.equal(json.includes(secretCmd), false);
    assert.equal(json.includes(secretOut), false);
    assert.equal(json.includes(secretThink), false);
    assert.equal(json.includes(secretDir), false);
    assert.equal(json.includes(secretPattern), false);
    assert.equal(json.includes('PARTIAL_SECRET'), false);
    assert.equal(json.includes('\n'), false);
    assert.equal(json.includes('\r'), false);
    if (activity?.label) {
      assert.ok(Array.from(activity.label).length <= 64);
      assert.equal(activity.label.includes('/'), false);
      assert.equal(activity.label.includes('\\'), false);
    }
  }
});

test('SwarmActivityTracker: deduplicates identical actions, throttles to 3s with trailing flush, clears on release/stop', async () => {
  let clock = 10_000;
  const emitted: Array<{ cid: string; activity: SwarmMemberActivity | undefined; at: number }> = [];
  const tracker = new SwarmActivityTracker({
    throttleMs: 60,
    onMemberActivity: (cid, activity) => {
      emitted.push({ cid, activity, at: clock });
    },
  });

  let listener: { onLive(s: LiveStateView): void; onEntries(e: never[]): void } | undefined;
  const rawSubscribe = createSwarmActivitySubscriber((_cid, l) => {
    listener = l;
    return () => {
      listener = undefined;
    };
  });
  const wrapped = tracker.wrap(rawSubscribe, () => clock);
  const off = wrapped('conv-1', () => {});

  // First event emits immediately.
  listener!.onLive(makeLive({ tools: [{ callId: 't1', name: 'read_file', status: 'running', args: { path: '/a/one.ts' } }] }));
  assert.equal(emitted.length, 1);
  assert.deepEqual(emitted[0]!.activity, { kind: 'reading', label: 'one.ts', at: 10_000 });

  // Same action repeated keeps original start timestamp across push & getActivity, while lastActivityAt advances.
  clock += 10;
  listener!.onLive(makeLive({ tools: [{ callId: 't1', name: 'read_file', status: 'running', args: { path: '/b/one.ts' } }] }));
  assert.equal(emitted.length, 1);
  assert.deepEqual(tracker.getActivity('conv-1'), { kind: 'reading', label: 'one.ts', at: 10_000 });
  assert.equal(tracker.getLastActivityAt(['conv-1']), 10_010);

  // Changing action inside throttle window updates getActivity immediately; repeating it keeps new start timestamp.
  clock += 10;
  listener!.onLive(makeLive({ tools: [{ callId: 't2', name: 'edit_file', status: 'running', args: { path: '/a/two.ts' } }] }));
  assert.equal(emitted.length, 1);
  assert.deepEqual(tracker.getActivity('conv-1'), { kind: 'editing', label: 'two.ts', at: 10_020 });
  clock += 15;
  listener!.onLive(makeLive({ tools: [{ callId: 't2', name: 'edit_file', status: 'running', args: { path: '/a/two.ts' } }] }));
  assert.deepEqual(tracker.getActivity('conv-1'), { kind: 'editing', label: 'two.ts', at: 10_020 });

  await new Promise((r) => setTimeout(r, 90));
  assert.equal(emitted.length, 2);
  assert.deepEqual(emitted[1]!.activity, { kind: 'editing', label: 'two.ts', at: 10_020 });
  assert.deepEqual(tracker.getActivity('conv-1'), emitted[1]!.activity);

  // Repeating same action 5 minutes later still preserves original start timestamp while advancing lastActivityAt.
  clock += 300_000;
  listener!.onLive(makeLive({ tools: [{ callId: 't2', name: 'edit_file', status: 'running', args: { path: '/a/two.ts' } }] }));
  assert.equal(emitted.length, 2);
  assert.deepEqual(tracker.getActivity('conv-1'), { kind: 'editing', label: 'two.ts', at: 10_020 });
  assert.equal(tracker.getLastActivityAt(['conv-1']), 310_035);

  // Emit a fresh action to start a new throttle window, then flicker and revert inside it.
  clock += 10;
  listener!.onLive(makeLive({ tools: [{ callId: 't3', name: 'read_file', status: 'running', args: { path: '/a/three.ts' } }] }));
  assert.equal(emitted.length, 3);
  assert.deepEqual(emitted[2]!.activity, { kind: 'reading', label: 'three.ts', at: 310_045 });
  clock += 10;
  listener!.onLive(makeLive({ tools: [{ callId: 't4', name: 'bash', status: 'running', args: { command: 'ls' } }] }));
  assert.equal(tracker.getActivity('conv-1')?.kind, 'command');
  clock += 10;
  listener!.onLive(makeLive({ tools: [{ callId: 't3', name: 'read_file', status: 'running', args: { path: '/a/three.ts' } }] }));
  assert.equal(emitted.length, 3);
  assert.deepEqual(tracker.getActivity('conv-1'), { kind: 'reading', label: 'three.ts', at: 310_045 });

  // Releasing clears activity and emits clear notification once.
  off();
  assert.equal(tracker.getActivity('conv-1'), undefined);
  assert.equal(emitted.length, 4);
  assert.equal(emitted[3]!.activity, undefined);

  // Calling stop() clears without throwing.
  tracker.stop();
  assert.equal(tracker.getActivity('conv-1'), undefined);

  // Default 3s throttle window suppresses rapid action changes until 3000ms elapses.
  let dClock = 1_000;
  const dEmitted: Array<SwarmMemberActivity | undefined> = [];
  const dTracker = new SwarmActivityTracker({ onMemberActivity: (_c, a) => dEmitted.push(a) });
  let dListener: { onLive(s: LiveStateView): void; onEntries(e: never[]): void } | undefined;
  const dOff = dTracker.wrap(
    createSwarmActivitySubscriber((_cid, l) => {
      dListener = l;
      return () => { dListener = undefined; };
    }),
    () => dClock,
  )('conv-default', () => {});
  dListener!.onLive(makeLive({ tools: [{ callId: 'a', name: 'read_file', status: 'running', args: { path: '/x/a.ts' } }] }));
  assert.equal(dEmitted.length, 1);
  dClock += 2_999;
  dListener!.onLive(makeLive({ tools: [{ callId: 'b', name: 'edit_file', status: 'running', args: { path: '/x/b.ts' } }] }));
  assert.equal(dEmitted.length, 1);
  dClock += 1;
  dListener!.onLive(makeLive({ tools: [{ callId: 'c', name: 'edit_file', status: 'running', args: { path: '/x/c.ts' } }] }));
  assert.equal(dEmitted.length, 2);
  assert.equal(dEmitted[1]?.label, 'c.ts');
  dOff();
  dTracker.stop();
});

test('decorateSwarmMemberActivity & SwarmService: attaches only to working members of active swarm, omits on restart/non-working/terminal', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-act-'));
  const db = new BotDb(path.join(tmpDir, 'bot.db'));
  const store = new DomainStore(tmpDir);
  const events = new EventBus();
  const published: Array<{ type: string; data: any }> = [];
  events.subscribe((ev) => published.push(ev));

  let listener: { onLive(s: LiveStateView): void; onEntries(e: never[]): void } | undefined;
  const service = new SwarmService({
    db,
    store,
    events,
    harness: () => ({} as any),
    threads: () => ({} as any),
    subscribeActivity: createSwarmActivitySubscriber((_cid, l) => {
      listener = l;
      return () => {
        listener = undefined;
      };
    }),
    disableStallMonitor: true,
    now: () => 50_000,
  });

  try {
    insertSwarm(db.db, {
      id: 'sw-act',
      botId: 'bot-a',
      coordinatorConversationId: 'dm-1',
      title: 'Act',
      goal: 'Track live member activity',
      now: 50_000,
    });
    const member = insertSwarmMemberRow(db.db, {
      swarmId: 'sw-act',
      name: 'coder',
      botId: 'bot-a',
      conversationId: 'conv-coder',
      role: 'worker',
      state: 'working',
      now: 50_000,
    });

    // Cold/restarted state (no live data yet) omits activity without error.
    assert.equal(service.getSwarm('sw-act')?.members[0]?.activity, undefined);

    // Simulate turn subscription emitting a file edit with sensitive command/args stripped.
    const unsub = (service as any).activityTracker.wrap(
      createSwarmActivitySubscriber((_cid, l) => {
        listener = l;
        return () => {
          listener = undefined;
        };
      }),
      () => 50_000,
    )('conv-coder', () => {});

    listener!.onLive(
      makeLive({
        tools: [
          {
            callId: 't1',
            name: 'edit',
            status: 'running',
            args: { path: '/workspace/secret/repo/src/creator.ts', content: 'API_KEY=DO_NOT_EXPOSE' },
            output: 'RAW_OUTPUT_NO',
          },
        ],
      }),
    );

    const sse = published.find((e) => e.type === 'swarm' && e.data?.kind === 'member');
    assert.ok(sse);
    assert.deepEqual(sse!.data.member.activity, { kind: 'editing', label: 'creator.ts', at: 50_000 });
    assert.equal(JSON.stringify(sse).includes('DO_NOT_EXPOSE'), false);
    assert.equal(JSON.stringify(sse).includes('/workspace/secret'), false);
    assert.equal(JSON.stringify(sse).includes('RAW_OUTPUT_NO'), false);

    // getSwarm attaches live activity with the same start timestamp as the pushed SSE event.
    assert.deepEqual(service.getSwarm('sw-act')?.members[0]?.activity, {
      kind: 'editing',
      label: 'creator.ts',
      at: 50_000,
    });
    // Subsequent live updates for the same action keep at=50_000 across push & getSwarm.
    let serviceNow = 350_000;
    const prevNow = (service as any).deps.now;
    (service as any).deps.now = () => serviceNow;
    const unsub2 = (service as any).activityTracker.wrap(
      createSwarmActivitySubscriber((_cid, l) => {
        listener = l;
        return () => { listener = undefined; };
      }),
      () => serviceNow,
    )('conv-coder', () => {});
    listener!.onLive(
      makeLive({
        tools: [{ callId: 't1', name: 'edit', status: 'running', args: { path: '/workspace/secret/repo/src/creator.ts' } }],
      }),
    );
    assert.equal(service.getSwarm('sw-act')?.members[0]?.activity?.at, 50_000);
    assert.equal((service as any).activityTracker.getLastActivityAt(['conv-coder']), 350_000);
    unsub2();
    (service as any).deps.now = prevNow;

    // Non-working member or paused/completed swarm strips activity.
    const waitingView = decorateSwarmMemberActivity(
      { ...member, state: 'waiting', activity: { kind: 'editing', label: 'creator.ts', at: 50_000 } },
      'active',
      () => ({ kind: 'editing', label: 'creator.ts', at: 50_000 }),
    );
    assert.equal('activity' in waitingView, false);

    updateSwarmStatusRow(db.db, 'sw-act', { status: 'paused', pauseReason: 'user_paused', now: 51_000 });
    const pausedDetail = buildSwarmDetailView(
      { db, store },
      getSwarmRow(db.db, 'sw-act')!,
      () => ({ kind: 'editing', label: 'creator.ts', at: 50_000 }),
    );
    assert.equal(pausedDetail.members[0]?.activity, undefined);

    // Turn release clears tracker state.
    updateSwarmStatusRow(db.db, 'sw-act', { status: 'active', pauseReason: '', now: 52_000 });
    updateSwarmMemberStateRow(db.db, 'sw-act', 'coder', { state: 'waiting', activeWakeId: '', now: 52_000 });
    unsub();
    assert.equal(service.getSwarm('sw-act')?.members[0]?.activity, undefined);
  } finally {
    service.stop();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});


test('#1061: standalone coordinator emits heartbeat when switching between thinking and tool execution with both production callbacks wired', async () => {
  const { publishSwarmMemberActivity, publishSwarmMemberHeartbeat } = await import('../src/runtime/swarm/coordinator-model.js');
  const { getSwarmByWorkConversation } = await import('../src/db/swarms.js');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-coord-hb-'));
  const db = new BotDb(path.join(tmpDir, 'bot.db'));
  let nowMs = 1_000_000;
  const publishedKinds: Array<{ swarmId: string; kind: string; coordHb?: { at?: number; tool?: boolean } }> = [];
  const fakeRouter = {
    publishEvent(swarmId: string, kind: 'member' | 'updated') {
      const hb = tracker.getHeartbeat('swc:sw-coord-hb');
      publishedKinds.push({ swarmId, kind, coordHb: hb ? { at: hb.lastActivityAt, tool: hb.hasActiveTool } : undefined });
    },
  };
  const tracker = new SwarmActivityTracker({
    lastActivityThrottleMs: 30_000,
    onMemberActivity: (cid, act) => publishSwarmMemberActivity({ db }, fakeRouter, cid, act),
    onMemberHeartbeat: (cid, hb) =>
      publishSwarmMemberHeartbeat({ db }, fakeRouter, cid, hb, (wcid) => getSwarmByWorkConversation(db.db, wcid)),
  });

  try {
    insertSwarm(db.db, {
      id: 'sw-coord-hb',
      botId: 'bot-a',
      coordinatorConversationId: 'dm-coord',
      title: 'CoordHB',
      goal: 'Coordinator heartbeat',
      now: nowMs,
    });
    db.db.prepare("UPDATE swarms SET coordinator_work_conversation_id = ? WHERE id = ?").run('swc:sw-coord-hb', 'sw-coord-hb');

    let listener: { onLive(s: LiveStateView): void; onEntries(e: never[]): void } | undefined;
    const sub = tracker.wrap(
      createSwarmActivitySubscriber((_cid, l) => {
        listener = l;
        return () => { listener = undefined; };
      }),
      () => nowMs,
    );
    const unsub = sub('swc:sw-coord-hb', () => {});

    // 1) Initial thinking event must NOT be swallowed by publishSwarmMemberActivity returning void.
    listener!.onLive(makeLive({ partialThinking: 'planning', tools: [] }));
    assert.equal(publishedKinds.length, 1);
    assert.equal(publishedKinds[0]!.kind, 'updated');
    assert.deepEqual(publishedKinds[0]!.coordHb, { at: 1_000_000, tool: false });

    // 2) Switch thinking -> running tool after 35s: must emit updated with hasActiveTool=true (10-min idle threshold).
    nowMs = 1_035_000;
    listener!.onLive(makeLive({ tools: [{ callId: 'c1', name: 'bash', status: 'running', args: { command: 'ls' } }] }));
    assert.equal(publishedKinds.length, 2);
    assert.deepEqual(publishedKinds[1]!.coordHb, { at: 1_035_000, tool: true });

    // 3) Finish tool -> back to thinking after another 35s: must emit hasActiveTool=false (5-min threshold).
    nowMs = 1_070_000;
    listener!.onLive(makeLive({ partialThinking: 'done', tools: [{ callId: 'c1', name: 'bash', status: 'done' }] }));
    assert.equal(publishedKinds.length, 3);
    assert.deepEqual(publishedKinds[2]!.coordHb, { at: 1_070_000, tool: false });

    unsub();
    assert.equal(tracker.getHeartbeat('swc:sw-coord-hb'), undefined);
  } finally {
    tracker.stop();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('#1061: coordinator tool start inside throttle window schedules trailing heartbeat instead of cancelling it', async () => {
  const { publishSwarmMemberActivity, publishSwarmMemberHeartbeat } = await import('../src/runtime/swarm/coordinator-model.js');
  const { getSwarmByWorkConversation } = await import('../src/db/swarms.js');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-coord-thr-'));
  const db = new BotDb(path.join(tmpDir, 'bot.db'));
  let nowMs = 2_000_000;
  const pushed: Array<{ hasActiveTool: boolean; at: number }> = [];
  const fakeRouter = {
    publishEvent() {
      const hb = tracker.getHeartbeat('swc:sw-coord-thr');
      if (hb) pushed.push({ hasActiveTool: hb.hasActiveTool, at: hb.lastActivityAt });
    },
  };
  const tracker = new SwarmActivityTracker({
    throttleMs: 0,
    lastActivityThrottleMs: 40,
    onMemberActivity: (cid, act) => publishSwarmMemberActivity({ db }, fakeRouter, cid, act),
    onMemberHeartbeat: (cid, hb) =>
      publishSwarmMemberHeartbeat({ db }, fakeRouter, cid, hb, (wcid) => getSwarmByWorkConversation(db.db, wcid)),
  });

  try {
    insertSwarm(db.db, {
      id: 'sw-coord-thr',
      botId: 'bot-a',
      coordinatorConversationId: 'dm-thr',
      title: 'CoordThr',
      goal: 'Throttle flush',
      now: nowMs,
    });
    db.db.prepare("UPDATE swarms SET coordinator_work_conversation_id = ? WHERE id = ?").run('swc:sw-coord-thr', 'sw-coord-thr');

    let listener: { onLive(s: LiveStateView): void; onEntries(e: never[]): void } | undefined;
    const unsub = tracker.wrap(
      createSwarmActivitySubscriber((_cid, l) => {
        listener = l;
        return () => { listener = undefined; };
      }),
      () => nowMs,
    )('swc:sw-coord-thr', () => {});

    listener!.onLive(makeLive({ partialThinking: 'think', tools: [] }));
    assert.deepEqual(pushed, [{ hasActiveTool: false, at: 2_000_000 }]);

    nowMs = 2_000_005;
    listener!.onLive(makeLive({ tools: [{ callId: 'c1', name: 'bash', status: 'running', args: { command: 'pwd' } }] }));
    assert.equal(pushed.length, 1);

    await new Promise((r) => setTimeout(r, 80));
    assert.deepEqual(pushed, [
      { hasActiveTool: false, at: 2_000_000 },
      { hasActiveTool: true, at: 2_000_005 },
    ]);
    unsub();
  } finally {
    tracker.stop();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
