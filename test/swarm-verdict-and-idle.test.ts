import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { BOT_DB_SCHEMA_VERSION, migrateBotDb } from '../src/db/schema.js';
import {
  appendSwarmMessageTx,
  insertSwarm,
  insertSwarmMemberRow,
  listSwarmMessageRows,
} from '../src/db/swarms.js';
import { SwarmActivityTracker } from '../src/runtime/swarm/activity.js';
import { buildDmSwarmProgressNote, DmProgressNoteTracker } from '../src/runtime/swarm/dm-progress-note.js';
import { affectedReviewMemberNames, computeSwarmReviewSnapshot, loadSwarmReviewSnapshot, loadTotalRejectCountsBySwarm } from '../src/runtime/swarm/review-state.js';
import { buildSwarmToolDefinitions } from '../src/runtime/acp-platform-bridge/tool-definitions/swarm.js';
import { runSwarmPostBridgeTool } from '../src/runtime/acp-platform-bridge/tool-dispatch/swarm.js';
import { runSwarmPostTool } from '../src/runtime/swarm/tool-actions.js';
import { formatVerdictHeaderTag, validateAndResolveVerdict } from '../src/runtime/swarm/verdict.js';
import { createSwarmPlugin, createSwarmWorkerPlugin } from '../src/plugins/swarm.js';
import { conversationIdOf } from '../src/domain/conversation-id.js';
import type { SwarmMemberView } from '../src/contracts/swarm.js';
import type { SwarmService } from '../src/runtime/swarm/service.js';

function makeMembers(): SwarmMemberView[] {
  const base = {
    swarmId: 'sw_v',
    botId: 'bot-1',
    state: 'waiting' as const,
    lastDeliveredSeq: 0,
    lastReadSeq: 0,
    wakeCount: 0,
    error: '',
    createdAt: 1000,
    updatedAt: 1000,
  };
  return [
    { ...base, name: 'coder-a', conversationId: 'c1', role: 'worker' },
    { ...base, name: 'coder-b', conversationId: 'c2', role: 'worker' },
    { ...base, name: 'qa', conversationId: 'c3', role: 'verifier' },
  ];
}

function seedSwarmDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-sw-verdict-'));
  const db = new DatabaseSync(path.join(dir, 'bot.db'));
  migrateBotDb(db);
  insertSwarm(db, {
    id: 'sw_v',
    botId: 'bot-1',
    coordinatorConversationId: 'dm-1',
    title: 'Verdict Test',
    goal: 'verify structured verdicts',
    envId: 'local',
    workDir: '',
    status: 'active',
    maxMembers: 10,
    maxConcurrent: 4,
    maxBoardMessages: 100,
    maxAutoWakes: 50,
    maxDepth: 2,
    maxChildrenPerMember: 4,
    now: 1000,
  });
  for (const m of makeMembers()) {
    insertSwarmMemberRow(db, {
      swarmId: m.swarmId,
      name: m.name,
      botId: m.botId,
      conversationId: m.conversationId,
      role: m.role,
      state: m.state,
      modelProvider: '',
      modelId: '',
      thinkingLevel: '',
      forkedFrom: '',
      now: 1000,
    });
  }
  return {
    db,
    cleanup: () => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('validateAndResolveVerdict enforces member-only, pass/fail, reviewed rules, and @all non-expansion', () => {
  const members = makeMembers();

  // Coordinator/user/system refused
  for (const author of ['coordinator', 'user', 'system']) {
    const r1 = validateAndResolveVerdict({ author, rawVerdict: 'pass', rawReviewed: ['coder-a'], body: 'ok', members });
    assert.equal(r1.ok, false);
    const r2 = validateAndResolveVerdict({ author, rawVerdict: undefined, rawReviewed: ['coder-a'], body: 'ok', members });
    assert.equal(r2.ok, false);
  }

  // Invalid verdict values
  for (const bad of ['ok', 'approved', '', '   ', 123, null]) {
    const r = validateAndResolveVerdict({ author: 'qa', rawVerdict: bad, rawReviewed: undefined, body: 'bad', members });
    assert.equal(r.ok, false);
  }

  // reviewed without verdict refused
  assert.equal(
    validateAndResolveVerdict({ author: 'qa', rawVerdict: undefined, rawReviewed: ['coder-a'], body: 'x', members }).ok,
    false,
  );

  // Explicit invalid reviewed entries refused
  for (const bad of [[], 'coder-a', ['unknown'], ['qa'], ['coordinator'], ['all'], [42]]) {
    const r = validateAndResolveVerdict({ author: 'qa', rawVerdict: 'fail', rawReviewed: bad, body: 'fix', members });
    assert.equal(r.ok, false, `expected reject for reviewed=${JSON.stringify(bad)}`);
  }

  // Self-reviewed refused even for worker author
  assert.equal(
    validateAndResolveVerdict({ author: 'coder-a', rawVerdict: 'pass', rawReviewed: ['coder-a'], body: 'lgtm', members }).ok,
    false,
  );

  // Case normalization + @ prefix + deduplication
  const norm = validateAndResolveVerdict({
    author: 'qa',
    rawVerdict: 'FAIL',
    rawReviewed: ['@Coder-A', 'coder-a', 'CODER-B'],
    body: 'issues',
    members,
  });
  assert.equal(norm.ok, true);
  assert.equal(norm.verdict, 'fail');
  assert.deepEqual(norm.reviewed, ['coder-a', 'coder-b']);

  // Omitted reviewed on fail infers mentioned workers only (no coordinator/verifier/@all/self)
  const inferred = validateAndResolveVerdict({
    author: 'qa',
    rawVerdict: 'fail',
    rawReviewed: undefined,
    body: '@coder-a @coordinator @qa @all please fix this (`@coder-b` in code ignored)',
    members,
  });
  assert.equal(inferred.ok, true);
  assert.deepEqual(inferred.reviewed, ['coder-a']);

  // Omitted reviewed on pass does NOT guess and includes hint
  const passNoTarget = validateAndResolveVerdict({
    author: 'qa',
    rawVerdict: 'pass',
    rawReviewed: undefined,
    body: '@coder-a looks good',
    members,
  });
  assert.equal(passNoTarget.ok, true);
  assert.equal(passNoTarget.verdict, 'pass');
  assert.equal(passNoTarget.reviewed, undefined);
  assert.ok(passNoTarget.hint?.includes('reviewed'));

  assert.equal(formatVerdictHeaderTag({ kind: 'verdict' }), 'verdict');
  assert.equal(formatVerdictHeaderTag({ kind: 'verdict', verdict: 'fail', reviewed: ['coder-a'] }), 'verdict:fail, reviewed=coder-a');
});

test('native plugin and ACP bridge both pass raw verdict/reviewed and reject invalid calls consistently', async () => {
  const captured: Array<Record<string, unknown>> = [];
  const fakeMember: SwarmMemberView = makeMembers()[2]!;
  const fakeSwarms = {
    getMemberByConversation: (cid: string) => (cid === 'c3' ? fakeMember : undefined),
    getSwarm: () => ({ id: 'sw_v', botId: 'bot-1', coordinatorConversationId: 'dm-1', members: makeMembers(), status: 'active' }),
    getActiveSwarm: (cid: string) => (cid === 'dm-1' ? { id: 'sw_v', botId: 'bot-1', coordinatorConversationId: 'dm-1', coordinatorWorkConversationId: 'swc-1', members: makeMembers(), status: 'active' } : undefined),
    postMessage: async (input: Record<string, unknown>) => {
      captured.push(input);
      const res = validateAndResolveVerdict({
        author: String(input.author),
        rawVerdict: input.verdict,
        rawReviewed: input.reviewed,
        body: String(input.body ?? ''),
        explicitMentions: input.mentions as string[] | undefined,
        members: makeMembers(),
      });
      if (!res.ok) return { ok: false, message: res.error };
      return { ok: true, message: 'ok' };
    },
  } as unknown as SwarmService;

  // ACP tool definitions expose verdict + reviewed
  const defs = buildSwarmToolDefinitions('swarm');
  const acpPostDef = defs.find((d) => d.name === 'swarm_post');
  assert.ok(acpPostDef?.inputSchema.properties && 'verdict' in acpPostDef.inputSchema.properties);
  assert.ok(acpPostDef?.inputSchema.properties && 'reviewed' in acpPostDef.inputSchema.properties);

  // ACP bridge path: valid fail with kind overridden at router level
  const acpOk = await runSwarmPostBridgeTool(
    { swarms: fakeSwarms } as any,
    { botId: 'bot-1', conversationId: 'c3', sessionKind: 'swarm' } as any,
    { body: 'fix bug @coder-a', kind: 'question', verdict: 'fail', reviewed: ['CODER-A'] },
  );
  assert.ok(!acpOk.isError);
  assert.equal(captured.at(-1)?.verdict, 'fail');
  assert.deepEqual(captured.at(-1)?.reviewed, ['CODER-A']);

  // ACP bridge path: coordinator rejected
  const acpCoord = await runSwarmPostBridgeTool(
    { swarms: fakeSwarms } as any,
    { botId: 'bot-1', conversationId: 'dm-1', sessionKind: 'dm' } as any,
    { body: 'pass', verdict: 'pass', reviewed: ['coder-a'] },
  );
  assert.equal(acpCoord.isError, true);

  // Native worker plugin path: matches ACP bridge behavior
  const workerExt = createSwarmWorkerPlugin({ swarms: fakeSwarms } as any);
  const nativeWorkerPost = workerExt.tools!.find((t) => t.name === 'swarm_post')!;
  const mockApi = {
    conversationId: conversationIdOf('c3'),
    snapshot: async () => ({ kind: 'task', botId: 'bot-1', taskId: 'sw:sw_v:qa' }),
  } as any;
  const nativeOk = await nativeWorkerPost.execute(
    { body: 'lgtm', verdict: 'pass', reviewed: ['coder-a'] } as any,
    mockApi,
    {} as any,
  );
  assert.equal(nativeOk.isError, false);
  assert.equal(captured.at(-1)?.verdict, 'pass');
  assert.deepEqual(captured.at(-1)?.reviewed, ['coder-a']);

  const nativeBad = await nativeWorkerPost.execute(
    { body: 'oops', verdict: 'maybe' } as any,
    mockApi,
    {} as any,
  );
  assert.equal(nativeBad.isError, true);

  // Native DM/coordinator plugin path: schema includes verdict/reviewed and refuses
  const dmExt = createSwarmPlugin({ swarms: fakeSwarms, isBotDm: async () => true } as any);
  const nativeDmPost = dmExt.tools!.find((t) => t.name === 'swarm_post')!;
  const dmRefusal = await nativeDmPost.execute(
    { body: 'cannot verdict', verdict: 'pass', reviewed: ['coder-a'] } as any,
    {
      conversationId: conversationIdOf('dm-1'),
      snapshot: async () => ({ kind: 'dm', botId: 'bot-1' }),
    } as any,
    {} as any,
  );
  assert.equal(dmRefusal.isError, true);

  // Shared runSwarmPostTool refuses reviewed without verdict
  const missingVerdict = await runSwarmPostTool(fakeSwarms, { botId: 'bot-1', conversationId: 'c3' }, {
    body: 'forgot verdict',
    reviewed: ['coder-a'],
  });
  assert.equal(missingVerdict.isError, true);
});

test('v22 -> v23 migration adds nullable verdict/reviewed_json idempotently and keeps legacy rows null', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-sw-mig23-'));
  const db = new DatabaseSync(path.join(dir, 'legacy.db'));
  try {
    migrateBotDb(db);
    db.exec('DROP INDEX IF EXISTS idx_swarm_messages_review');
    db.exec('ALTER TABLE swarm_messages DROP COLUMN verdict');
    db.exec('ALTER TABLE swarm_messages DROP COLUMN reviewed_json');
    db.exec('PRAGMA user_version = 22');

    db.prepare(
      `INSERT INTO swarms (id, bot_id, coordinator_conversation_id, title, goal, status, created_at, updated_at)
       VALUES ('sw_leg', 'bot-1', 'dm-leg', 'Legacy', 'Goal', 'completed', 10, 20)`,
    ).run();
    db.prepare(
      `INSERT INTO swarm_messages (swarm_id, seq, author, kind, mentions_json, urgent, body, created_at)
       VALUES ('sw_leg', 1, 'qa', 'verdict', '["coder"]', 0, 'legacy neutral verdict', 15)`,
    ).run();

    migrateBotDb(db);
    migrateBotDb(db);
    const uv = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
    assert.equal(uv, BOT_DB_SCHEMA_VERSION);
    assert.equal(BOT_DB_SCHEMA_VERSION, 25);

    const rows = listSwarmMessageRows(db, 'sw_leg');
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.kind, 'verdict');
    assert.equal(rows[0]!.verdict, undefined);
    assert.equal(rows[0]!.reviewed, undefined);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('review state transitions: fail -> auto-fallback ignored -> handoff -> pending_review -> fail #2 -> pass -> new brief keeps rejectCount', () => {
  const { db, cleanup } = seedSwarmDb();
  try {
    const members = makeMembers();
    // 1. Fail coder-a and coder-b (coder-a listed twice must count once!)
    appendSwarmMessageTx(db, {
      swarmId: 'sw_v',
      author: 'qa',
      kind: 'verdict',
      verdict: 'fail',
      reviewed: ['coder-a', 'coder-a', 'coder-b'],
      mentions: ['coder-a', 'coder-b'],
      body: 'please fix null checks',
      now: 2000,
    });
    let snap = loadSwarmReviewSnapshot(db, 'sw_v', members);
    assert.equal(snap.byMember.get('coder-a')?.state, 'rejected');
    assert.equal(snap.byMember.get('coder-a')?.rejectCount, 1);
    assert.equal(snap.byMember.get('coder-b')?.rejectCount, 1);
    assert.equal(snap.byMember.get('qa')?.failCount, 1);
    assert.equal(snap.totalRejectCount, 2);

    // 2. Auto-fallback reply must NOT transition rejected -> pending_review
    appendSwarmMessageTx(db, {
      swarmId: 'sw_v',
      author: 'coder-a',
      kind: 'update',
      mentions: ['qa'],
      body: '@qa [自动代发] 分身 coder-a 本轮结束未主动发帖，以下是最终回复摘要：\n\nfixed it',
      now: 2100,
    });
    // Also test fake handoff carrying strict auto-fallback template is still update-only / unrelated handoff stays rejected
    appendSwarmMessageTx(db, {
      swarmId: 'sw_v',
      author: 'coder-a',
      kind: 'handoff',
      mentions: ['coder-b'],
      body: '@coder-b hey check this',
      now: 2200,
    });
    snap = loadSwarmReviewSnapshot(db, 'sw_v', members);
    assert.equal(snap.byMember.get('coder-a')?.state, 'rejected');

    // 3. Real handoff to verifier transitions to pending_review
    appendSwarmMessageTx(db, {
      swarmId: 'sw_v',
      author: 'coder-a',
      kind: 'handoff',
      mentions: ['qa'],
      body: '@qa fixed null check, ready for recheck',
      now: 2300,
    });
    snap = loadSwarmReviewSnapshot(db, 'sw_v', members);
    assert.equal(snap.byMember.get('coder-a')?.state, 'pending_review');
    assert.equal(snap.byMember.get('coder-a')?.rejectCount, 1);

    // 4. Fail coder-a again -> rejectCount becomes 2, state back to rejected
    appendSwarmMessageTx(db, {
      swarmId: 'sw_v',
      author: 'qa',
      kind: 'verdict',
      verdict: 'fail',
      reviewed: ['coder-a'],
      mentions: ['coder-a'],
      body: 'edge case still broken',
      now: 2400,
    });
    snap = loadSwarmReviewSnapshot(db, 'sw_v', members);
    assert.equal(snap.byMember.get('coder-a')?.state, 'rejected');
    assert.equal(snap.byMember.get('coder-a')?.rejectCount, 2);
    assert.equal(snap.byMember.get('qa')?.failCount, 2);

    // 5. Pass coder-a -> passed, rejectCount stays 2
    appendSwarmMessageTx(db, {
      swarmId: 'sw_v',
      author: 'qa',
      kind: 'verdict',
      verdict: 'pass',
      reviewed: ['coder-a'],
      mentions: ['coordinator'],
      body: 'looks good now',
      now: 2500,
    });
    snap = loadSwarmReviewSnapshot(db, 'sw_v', members);
    assert.equal(snap.byMember.get('coder-a')?.state, 'passed');
    assert.equal(snap.byMember.get('coder-a')?.rejectCount, 2);
    assert.equal(snap.byMember.get('qa')?.passCount, 1);
    assert.equal(snap.byMember.get('qa')?.failCount, 2);

    // 6. New brief clears passed state while retaining rejectCount = 2
    appendSwarmMessageTx(db, {
      swarmId: 'sw_v',
      author: 'coordinator',
      kind: 'brief',
      mentions: ['coder-a'],
      body: 'next task for coder-a',
      now: 2600,
    });
    snap = loadSwarmReviewSnapshot(db, 'sw_v', members);
    assert.equal(snap.byMember.get('coder-a')?.state, undefined);
    assert.equal(snap.byMember.get('coder-a')?.rejectCount, 2);

    // 7. Batched reject count query matches totalRejectCount even when message pagination only loads latest 1 message
    const partial = listSwarmMessageRows(db, 'sw_v', { tail: true, limit: 1 });
    assert.equal(partial.length, 1);
    const batched = loadTotalRejectCountsBySwarm(db, ['sw_v']);
    assert.equal(batched.get('sw_v'), 3);
    assert.equal(snap.totalRejectCount, 3);

    // 8. Pure compute check ignores legacy verdict without structured verdict field
    const legacySnap = computeSwarmReviewSnapshot(members, [
      { seq: 1, author: 'qa', kind: 'verdict', mentions_json: '["coder-a"]', verdict: null, reviewed_json: null, body: 'fail in text' },
    ]);
    assert.equal(legacySnap.totalRejectCount, 0);
    assert.equal(legacySnap.byMember.get('qa'), undefined);
  } finally {
    cleanup();
  }
});

test('SwarmActivityTracker throttles heartbeat pushes to 30s, tracks hasActiveTool, and cleans up on release', async () => {
  let nowMs = 100_000;
  const heartbeats: Array<{ cid: string; lastActivityAt: number; hasActiveTool: boolean }> = [];
  const tracker = new SwarmActivityTracker({
    lastActivityThrottleMs: 30_000,
    onMemberHeartbeat: (cid, hb) => heartbeats.push({ cid, ...hb }),
  });

  let emit!: (signal?: any) => void;
  const sub = tracker.wrap((_cid, onActivity) => {
    emit = onActivity;
    return () => {};
  }, () => nowMs);

  const unsub = sub('conv-hb', () => {});
  // First event pushes immediately
  emit({ live: { running: true, tools: [] } });
  assert.equal(heartbeats.length, 1);
  assert.equal(heartbeats[0]!.lastActivityAt, 100_000);
  assert.equal(heartbeats[0]!.hasActiveTool, false);

  // Rapid burst within 30s does NOT spam pushes
  nowMs = 105_000;
  emit({ live: { running: true, tools: [{ id: 't1', name: 'bash', status: 'running', args: { command: 'sleep 10' } }] } });
  nowMs = 112_000;
  emit({ live: { running: true, tools: [{ id: 't1', name: 'bash', status: 'running', args: { command: 'sleep 10' } }] } });
  assert.equal(heartbeats.length, 1);
  assert.equal(tracker.getHeartbeat('conv-hb')?.lastActivityAt, 112_000);
  assert.equal(tracker.getHeartbeat('conv-hb')?.hasActiveTool, true);

  // After 30s elapses, next event pushes immediately
  nowMs = 131_000;
  emit({ live: { running: true, tools: [] } });
  assert.equal(heartbeats.length, 2);
  assert.equal(heartbeats[1]!.lastActivityAt, 131_000);
  assert.equal(heartbeats[1]!.hasActiveTool, false);

  // Release cleans up memory completely
  unsub();
  assert.equal(tracker.getHeartbeat('conv-hb'), undefined);
  tracker.stop();
});

test('dm-progress-note includes safe activity for unposted working member, review tags, and excludes activity from signature', () => {
  const { db, cleanup } = seedSwarmDb();
  try {
    const tracker = new DmProgressNoteTracker();
    db.prepare("UPDATE swarm_members SET state = 'working' WHERE swarm_id = 'sw_v' AND name = 'coder-a'").run();
    appendSwarmMessageTx(db, {
      swarmId: 'sw_v',
      author: 'qa',
      kind: 'verdict',
      verdict: 'fail',
      reviewed: ['coder-a'],
      mentions: ['coder-a'],
      body: 'fix validation',
      now: 2000,
    });

    const note1 = tracker.build({ db }, 'dm-1', 10_000, (cid) =>
      cid === 'c1' ? { kind: 'command', at: 9000 } : undefined,
    );
    assert.ok(note1.includes('已退回'), `expected rejected tag in: ${note1}`);
    assert.ok(note1.includes('正在执行命令'), `expected safe command activity in: ${note1}`);
    assert.ok(Array.from(note1).length <= 1200);

    // Changing ONLY activity must keep signature unchanged -> deduped short note!
    const note2 = tracker.build({ db }, 'dm-1', 15_000, (cid) =>
      cid === 'c1' ? { kind: 'editing', label: 'router.ts', at: 14_000 } : undefined,
    );
    assert.ok(note2.includes('进展与上次快照相同'), `activity change must not invalidate signature: ${note2}`);

    // Direct signature test confirms activity changes don't alter signature
    const s1 = buildDmSwarmProgressNote({
      swarm: { id: 'sw_v', botId: 'bot-1', coordinatorConversationId: 'dm-1', coordinatorWorkConversationId: '', title: 'T', goal: 'G', envId: 'local', workDir: '', status: 'active', pauseReason: '', maxMembers: 10, maxConcurrent: 4, maxBoardMessages: 100, botMessageCount: 0, maxAutoWakes: 50, autoWakeCount: 0, maxDepth: 2, maxChildrenPerMember: 4, boardSeq: 0, createdAt: 1000, updatedAt: 1000 },
      conversationId: 'dm-1',
      members: [{ ...makeMembers()[0]!, state: 'working' }],
      coordSummary: { status: 'idle', lastError: '', wakeCount: 0, lastDeliveredSeq: 0 },
      openDecisionIds: [],
      runningWakeStartedAt: new Map(),
      summaryByMember: new Map(),
      getMemberActivity: () => ({ kind: 'reading', label: 'a.ts', at: 1 }),
      now: 10_000,
    });
    const s2 = buildDmSwarmProgressNote({
      swarm: { id: 'sw_v', botId: 'bot-1', coordinatorConversationId: 'dm-1', coordinatorWorkConversationId: '', title: 'T', goal: 'G', envId: 'local', workDir: '', status: 'active', pauseReason: '', maxMembers: 10, maxConcurrent: 4, maxBoardMessages: 100, maxAutoWakes: 50, autoWakeCount: 0, maxDepth: 2, maxChildrenPerMember: 4, boardSeq: 0, createdAt: 1000, updatedAt: 1000 },
      conversationId: 'dm-1',
      members: [{ ...makeMembers()[0]!, state: 'working' }],
      coordSummary: { status: 'idle', lastError: '', wakeCount: 0, lastDeliveredSeq: 0 },
      openDecisionIds: [],
      runningWakeStartedAt: new Map(),
      summaryByMember: new Map(),
      getMemberActivity: () => ({ kind: 'testing', at: 2 }),
      now: 10_000,
    });
    assert.equal(s1.signature, s2.signature);
    assert.ok(s1.fullNote.includes('正在读 a.ts'));
    assert.ok(s2.fullNote.includes('正在跑测试'));
  } finally {
    cleanup();
  }
});

test('v23 -> v24 migration widens idx_swarm_messages_review to include update idempotently', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-sw-mig24-'));
  const db = new DatabaseSync(path.join(dir, 'v23.db'));
  try {
    migrateBotDb(db);
    db.exec('DROP INDEX IF EXISTS idx_swarm_messages_review');
    db.exec("CREATE INDEX idx_swarm_messages_review ON swarm_messages(swarm_id, seq) WHERE kind IN ('verdict', 'handoff', 'brief')");
    db.exec('PRAGMA user_version = 23');

    migrateBotDb(db);
    migrateBotDb(db);

    const uv = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
    assert.equal(uv, BOT_DB_SCHEMA_VERSION);
    const idx = db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_swarm_messages_review'")
      .get() as { sql?: string } | undefined;
    assert.ok(idx?.sql?.includes("'update'"), `expected update in index sql, got: ${idx?.sql}`);
    assert.ok(idx?.sql?.includes("'handoff'"));
    assert.ok(idx?.sql?.includes("'verdict'"));
    assert.ok(idx?.sql?.includes("'brief'"));
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('review state transitions: rejected accepts non-fallback update to verifier or rejector, ignores question and auto-fallback', () => {
  const { db, cleanup } = seedSwarmDb();
  try {
    const members = makeMembers();
    // 1. Verifier rejects coder-a; non-verifier coder-b rejects coder-a as well? Test separately with coder-b.
    appendSwarmMessageTx(db, {
      swarmId: 'sw_v',
      author: 'qa',
      kind: 'verdict',
      verdict: 'fail',
      reviewed: ['coder-a'],
      mentions: ['coder-a'],
      body: 'fix bug A',
      now: 2000,
    });
    // Question @qa must NOT transition rejected -> pending_review
    const qMsg = appendSwarmMessageTx(db, {
      swarmId: 'sw_v',
      author: 'coder-a',
      kind: 'question',
      mentions: ['qa'],
      body: '@qa should I keep old signature?',
      now: 2010,
    }).message;
    assert.equal(loadSwarmReviewSnapshot(db, 'sw_v', members).byMember.get('coder-a')?.state, 'rejected');
    assert.equal(affectedReviewMemberNames(members, qMsg).size, 0);

    // Auto-fallback update @qa must NOT transition rejected -> pending_review
    const fbMsg = appendSwarmMessageTx(db, {
      swarmId: 'sw_v',
      author: 'coder-a',
      kind: 'update',
      mentions: ['qa'],
      body: '@qa [自动代发] 分身 coder-a 本轮结束未主动发帖，以下是最终回复摘要：\n\nworking on it',
      now: 2020,
    }).message;
    assert.equal(loadSwarmReviewSnapshot(db, 'sw_v', members).byMember.get('coder-a')?.state, 'rejected');
    assert.equal(affectedReviewMemberNames(members, fbMsg).size, 0);

    // Update @coder-b (neither verifier nor rejector) must NOT transition
    appendSwarmMessageTx(db, {
      swarmId: 'sw_v',
      author: 'coder-a',
      kind: 'update',
      mentions: ['coder-b'],
      body: '@coder-b fyi',
      now: 2030,
    });
    assert.equal(loadSwarmReviewSnapshot(db, 'sw_v', members).byMember.get('coder-a')?.state, 'rejected');

    // Non-fallback update @qa MUST transition rejected -> pending_review and trigger SSE refresh
    const updMsg = appendSwarmMessageTx(db, {
      swarmId: 'sw_v',
      author: 'coder-a',
      kind: 'update',
      mentions: ['qa'],
      body: '@qa fixed bug A, please recheck',
      now: 2040,
    }).message;
    assert.equal(loadSwarmReviewSnapshot(db, 'sw_v', members).byMember.get('coder-a')?.state, 'pending_review');
    assert.ok(affectedReviewMemberNames(members, updMsg).has('coder-a'));

    // Non-verifier rejector (coder-b) followed by update @coder-b also transitions to pending_review
    appendSwarmMessageTx(db, {
      swarmId: 'sw_v',
      author: 'coder-b',
      kind: 'verdict',
      verdict: 'fail',
      reviewed: ['coder-a'],
      mentions: ['coder-a'],
      body: 'still missing test',
      now: 2050,
    });
    assert.equal(loadSwarmReviewSnapshot(db, 'sw_v', members).byMember.get('coder-a')?.state, 'rejected');
    appendSwarmMessageTx(db, {
      swarmId: 'sw_v',
      author: 'coder-a',
      kind: 'update',
      mentions: ['coder-b'],
      body: '@coder-b added test',
      now: 2060,
    });
    assert.equal(loadSwarmReviewSnapshot(db, 'sw_v', members).byMember.get('coder-a')?.state, 'pending_review');
  } finally {
    cleanup();
  }
});
