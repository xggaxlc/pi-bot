import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import './helpers/hermetic-models.js';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-swarm-coord-session-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');
const { conversationIdOf } = await import('../src/domain/conversation-id.js');
const { AppThread } = await import('../src/domain/docs.js');
const {
  appendSwarmMessageTx,
  enqueueOrCoalesceSwarmWakeTx,
  getActiveSwarmByConversation,
  getSwarmByWorkConversation,
  getSwarmRow,
  insertSwarmMemberRow,
  listSwarmCoordinatorConversationIds,
  markSwarmWakeRunning,
  settleSwarmWake,
  updateSwarmMemberStateRow,
} = await import('../src/db/swarms.js');
const {
  SWARM_COORDINATOR_ASSIGN_REFUSAL,
  SWARM_COORDINATOR_BLOCKED_TOOLS,
  SWARM_COORDINATOR_CANCEL_REFUSAL,
  SWARM_COORDINATOR_MESSAGE_TASK_REFUSAL,
  SWARM_COORDINATOR_REPORT_TO_USER_REFUSAL,
  SWARM_COORDINATOR_ROUTINE_REFUSAL,
  SWARM_COORDINATOR_SEND_MESSAGE_REFUSAL,
  SWARM_COORDINATOR_SPAWN_REFUSAL,
  formatSwarmCoordinatorTaskId,
  isAssignmentSession,
  isSwarmCoordinatorSession,
  isTaskOrSubagentSession,
} = await import('../src/runtime/session-kind.js');
const { SWARM_COORDINATOR_DECISION_WORK_PREFIX } = await import('../src/runtime/collab-service/report.js');
const { createSwarmTurnTask } = await import('../src/runtime/swarm/turn-task.js');
const { SwarmService } = await import('../src/runtime/swarm/service.js');
const { runSwarmManagementTool } = await import('../src/runtime/swarm/tool-actions.js');
const { SWARM_COORDINATOR_CAPABILITY_VIEW } = await import('../src/runtime/capabilities.js');
const { buildThreadInstructions } = await import('../src/runtime/thread-instructions.js');
const { SWARM_COORDINATOR_EXTENSION, SWARM_WORKER_EXTENSION } = await import('../src/runtime/threads/extensions.js');
const {
  applyBackgroundApprovalPolicy,
  approvalSessionKindLabel,
  approvalSessionKindOf,
  resolveApprovalSource,
} = await import('../src/runtime/approval-helpers.js');
const { formatThreadEntry } = await import('../src/runtime/live-view-entries.js');

const ctx = BACKGROUND_CONTEXT;
const model = { provider: 'pi-test', modelId: 'test-catalog-levels' };
const noModel = { provider: 'nope', modelId: 'nope' };
let nameSeq = 0;

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

async function createBotDm(
  label: string,
  botModel: { provider: string; modelId: string } = model,
): Promise<{ bot: ReturnType<typeof platform.store.createBot>; botId: string; dm: string }> {
  const bot = platform.store.createBot({ name: `${label}-${nameSeq++}`, model: botModel });
  const dm = String((await platform.ensureDmThread(bot.id)).id);
  return { bot, botId: bot.id, dm };
}

async function createSwarm(
  label: string,
  botModel: { provider: string; modelId: string } = model,
): Promise<{
  bot: ReturnType<typeof platform.store.createBot>;
  botId: string;
  dm: string;
  swarmId: string;
}> {
  const { bot, botId, dm } = await createBotDm(label, botModel);
  const created = await platform.swarms.createSwarm({
    botId,
    conversationId: dm,
    title: `Coord ${label}`,
    goal: `coordinator session test ${label}`,
    skipKickoff: true,
  });
  assert.equal(created.ok, true, created.ok ? '' : created.message);
  if (!created.ok) throw new Error(created.message);
  return { bot, botId, dm, swarmId: created.swarm.id };
}

async function entriesOf(conversationId: string): Promise<any[]> {
  const conv = await platform.harnessInstance.conversation(conversationIdOf(conversationId), ctx);
  assert.ok(conv, `conversation ${conversationId} should exist`);
  const page = await conv!.entries({ order: 'ascending' }, 500, undefined, ctx);
  return page.items as any[];
}

async function notesOf(conversationId: string): Promise<Array<{ text: string; swarmNotice?: any }>> {
  return (await entriesOf(conversationId))
    .filter((entry) => entry.kind === 'app.note')
    .map((entry) => ({ text: String(entry.data?.text ?? ''), ...(entry.data?.swarmNotice ? { swarmNotice: entry.data.swarmNotice } : {}) }));
}

function postDecision(workId: string, progressId: string, body: unknown) {
  return app.request(`/api/work/${encodeURIComponent(workId)}/decisions/${encodeURIComponent(progressId)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function seedWake(
  swarmId: string,
  memberName: string,
  wakeId: string,
  body: string,
  now = Date.now(),
): { seq: number; wakeId: string } {
  const message = appendSwarmMessageTx(platform.db.db, {
    swarmId,
    author: memberName === 'coordinator' ? 'user' : 'coordinator',
    kind: memberName === 'coordinator' ? 'user_note' : 'brief',
    mentions: [memberName],
    body,
    now,
  }).message;
  const { wake } = enqueueOrCoalesceSwarmWakeTx(platform.db.db, {
    id: wakeId,
    swarmId,
    memberName,
    fromSeq: message.seq,
    toSeq: message.seq,
    now,
  });
  markSwarmWakeRunning(platform.db.db, wake.id, now);
  if (memberName !== 'coordinator') {
    updateSwarmMemberStateRow(platform.db.db, swarmId, memberName, {
      state: 'working',
      activeWakeId: wake.id,
      now,
    });
  }
  return { seq: message.seq, wakeId: wake.id };
}

interface TurnOptions {
  swarmId: string;
  wakeId: string;
  memberName: string;
  behavior?: 'ok' | 'unanswered' | 'throw';
  missingConversations?: string[];
  persistEntryFor?: string;
  signal?: AbortSignal;
  now?: number;
  notifyFailure?: (...args: any[]) => Promise<void>;
  runAcpTurn?: (input: any) => Promise<{ status: 'completed' | 'failed' | 'timeout' | 'cancelled'; text: string; error?: string }>;
}

async function runTurn(opts: TurnOptions): Promise<{
  terminal: any;
  writes: Array<{ conversationId: string; input: any }>;
}> {
  const now = opts.now ?? Date.now();
  const writes: Array<{ conversationId: string; input: any }> = [];
  const missing = new Set(opts.missingConversations ?? []);
  const harness = {
    async conversation(cid: unknown) {
      const id = String(cid);
      if (missing.has(id)) return undefined;
      return {
        async submit(input: any) {
          writes.push({ conversationId: id, input });
          if (input.type === 'write') return { async wait() { return { entry: 1 }; } };
          if (opts.persistEntryFor === id && input.entry) {
            const real = await platform.harnessInstance.conversation(conversationIdOf(id), ctx);
            if (real) await real.submit({ type: 'write', entry: input.entry }, ctx);
          }
          if (opts.behavior === 'throw') throw new Error('model exploded');
          if (opts.behavior === 'unanswered') return { async wait() { return { status: 'unanswered' }; } };
          return { async wait() { return { status: 'answered', entry: 1 }; } };
        },
        async abort() {},
        async entries() { return { items: [] }; },
      };
    },
  };
  const routerNotify = platform.swarms.router.callbacks.notifyWakeFailure;
  const task = createSwarmTurnTask({
    db: platform.db,
    store: platform.store,
    harness: () => harness as never,
    threads: () => ({ ensureAgentChange: async () => false, refreshMemory: async () => {} }) as never,
    callbacks: {
      onWakeSettled: async () => {},
      autoPostFallbackReply: async () => {},
      publishEvent: () => {},
      notifyWakeFailure: async (...args: any[]) => {
        if (opts.notifyFailure) await opts.notifyFailure(...args);
        else if (routerNotify) await routerNotify(...(args as [string, string, string]));
      },
    },
    ...(opts.runAcpTurn ? { runAcpTurn: opts.runAcpTurn } : {}),
    now: () => now,
    turnTimeoutMs: 60_000,
  } as never);
  let terminal: any;
  await task.definition.phases.run(
    { input: { swarmId: opts.swarmId, wakeId: opts.wakeId, memberName: opts.memberName }, state: { checkpoint: { phase: 'run', startedAt: now } } } as never,
    {
      commit: async (fn: any) => {
        terminal = fn();
      },
      setTimer: () => () => {},
    } as never,
    { abortSignal: opts.signal ?? new AbortController().signal } as never,
  );
  return { terminal, writes };
}

const formatDeps = {
  attachmentsFor: () => undefined,
  markAttachmentHidden: () => {},
  decisionOf: () => undefined,
  dispatchToolName: 'swarm',
};

test('首次协调者唤醒懒建独立工作会话、投递到工作会话且 DM 不写 swarm-wake；再次复用同一会话', async () => {
  const { bot, dm, swarmId } = await createSwarm('Delivery');
  assert.equal(getSwarmRow(platform.db.db, swarmId)?.coordinatorWorkConversationId, '');

  const workCid = await platform.swarms.ensureCoordinatorWorkConversation(swarmId);
  assert.notEqual(workCid, dm);
  assert.equal(getSwarmRow(platform.db.db, swarmId)?.coordinatorWorkConversationId, workCid);
  assert.equal(await platform.swarms.ensureCoordinatorWorkConversation(swarmId), workCid);

  const workDoc = await platform.harnessInstance.snapshot(AppThread, conversationIdOf(workCid), ctx);
  assert.ok(workDoc);
  assert.equal(workDoc!.kind, 'task');
  assert.equal(workDoc!.taskId, formatSwarmCoordinatorTaskId(swarmId));
  assert.equal(workDoc!.botId, bot.id);
  assert.equal((await platform.listThreads(bot.id)).some((t) => String(t.id) === workCid), false, '工作会话不进侧栏');

  const workThreads = (platform.db.db
    .prepare("SELECT conversation_id FROM thread_index WHERE task_id = ?")
    .all(formatSwarmCoordinatorTaskId(swarmId)) as Array<{ conversation_id: string }>);
  assert.deepEqual(workThreads.map((row) => row.conversation_id), [workCid], '单飞/CAS 只建一个会话');

  const { seq, wakeId } = seedWake(swarmId, 'coordinator', `wk_delivery_${swarmId}`, 'please review board');
  const { terminal, writes } = await runTurn({
    swarmId,
    wakeId,
    memberName: 'coordinator',
    persistEntryFor: workCid,
  });
  assert.equal(terminal.outcome.result.status, 'done');
  assert.equal(writes.length, 1);
  assert.equal(writes[0]!.conversationId, workCid, '协调者唤醒投递到独立工作会话');
  assert.equal(writes[0]!.input.entry.kind, 'app.swarm-wake');
  assert.match(String(writes[0]!.input.content), /<event kind="swarm_board"/);

  const workEntries = await entriesOf(workCid);
  assert.ok(workEntries.some((e) => e.kind === 'app.swarm-wake'), '工作会话里有 app.swarm-wake');
  const dmEntries = await entriesOf(dm);
  assert.equal(dmEntries.some((e) => e.kind === 'app.swarm-wake'), false, 'DM 里没有 app.swarm-wake');

  const view = platform.swarms.getSwarm(swarmId)!;
  assert.equal(view.coordinatorWorkConversationId, workCid);
  assert.equal(view.coordinatorStatus, 'idle');
  assert.equal(view.coordinatorWakeCount, 1);
  assert.equal(view.coordinatorLastDeliveredSeq, seq);
  assert.equal(view.coordinatorLastError, undefined);
});

test('旧数据无工作会话回退 DM；ensure 失败回退 DM；工作会话丢失自愈后下轮重建', async () => {
  // 1) 旧数据（列空）投 DM。
  {
    const { dm, swarmId } = await createSwarm('LegacyFallback');
    const { wakeId } = seedWake(swarmId, 'coordinator', `wk_legacy_${swarmId}`, 'legacy board message');
    const { writes, terminal } = await runTurn({ swarmId, wakeId, memberName: 'coordinator' });
    assert.equal(terminal.outcome.result.status, 'done');
    assert.equal(writes[0]!.conversationId, dm);
    assert.equal(getSwarmRow(platform.db.db, swarmId)?.coordinatorWorkConversationId, '');
  }

  // 2) 创建失败回退 DM，不抛错。
  {
    const { botId, dm } = await createBotDm('EnsureFail');
    const throwHarness = new Proxy(platform.harnessInstance, {
      get(target, prop, receiver) {
        if (prop === 'createConversation') {
          return async () => {
            throw new Error('createConversation exploded');
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const svc = new SwarmService({
      db: platform.db,
      store: platform.store,
      events: platform.events,
      models: platform.models,
      harness: () => throwHarness,
      threads: () => platform.threads,
      isBotDm: (id, cid) => platform.isBotDm(id, cid),
      disableStallMonitor: true,
    });
    const created = await svc.createSwarm({ botId, conversationId: dm, goal: 'ensure failure fallback', skipKickoff: true });
    assert.equal(created.ok, true);
    const id = created.ok ? created.swarm.id : '';
    assert.equal(await svc.ensureCoordinatorWorkConversation(id), dm);
    assert.equal(getSwarmRow(platform.db.db, id)?.coordinatorWorkConversationId, '');
  }

  // 2b) Phase 2 ACP Bot 同样懒建并使用独立协调者工作会话。
  {
    const acpBot = platform.store.createBot({ name: `CoordAcp-${nameSeq++}`, model, acpAgentId: 'fake-acp' });
    const acpDm = String((await platform.ensureDmThread(acpBot.id)).id);
    const created = await platform.swarms.createSwarm({
      botId: acpBot.id,
      conversationId: acpDm,
      goal: 'phase2 acp coordinator uses work session',
      skipKickoff: true,
    });
    assert.equal(created.ok, true);
    if (created.ok) {
      const workCid = await platform.swarms.ensureCoordinatorWorkConversation(created.swarm.id);
      assert.notEqual(workCid, acpDm);
      assert.equal(getSwarmRow(platform.db.db, created.swarm.id)?.coordinatorWorkConversationId, workCid);
    }
  }

  // 3) 工作会话丢失自愈：清列 + failed，下轮重建新会话。
  {
    const { dm, swarmId } = await createSwarm('LostSession');
    const oldWorkCid = await platform.swarms.ensureCoordinatorWorkConversation(swarmId);
    assert.notEqual(oldWorkCid, dm);
    const { wakeId } = seedWake(swarmId, 'coordinator', `wk_lost_${swarmId}`, 'lost session wake');
    const failures: Array<{ message: string; options: any }> = [];
    const { terminal } = await runTurn({
      swarmId,
      wakeId,
      memberName: 'coordinator',
      missingConversations: [oldWorkCid],
      notifyFailure: async (_swarmId, _member, message, options) => {
        failures.push({ message, options });
      },
    });
    assert.equal(terminal.outcome.result.status, 'failed');
    assert.equal(getSwarmRow(platform.db.db, swarmId)?.coordinatorWorkConversationId, '');
    assert.equal(failures.length, 1);
    assert.equal(failures[0]!.message, '协调者工作会话丢失');
    assert.equal(failures[0]!.options?.dedicatedCoordinator, true);
    const nextWorkCid = await platform.swarms.ensureCoordinatorWorkConversation(swarmId);
    assert.notEqual(nextWorkCid, dm);
    assert.notEqual(nextWorkCid, oldWorkCid);
  }

  // 4) 工作会话丢失自愈触发真实 notifyWakeFailure 时，DM coordinator_failed 通知 hasWorkSession 必须为 false；
  //    而工作会话仍在时必须为 true。
  {
    const { notifyWakeFailure, resetCoordinatorFailureNotice } = await import('../src/runtime/swarm/router-notices.js');
    const makeNoteHarness = (notes: Array<Record<string, unknown>>) => ({
      async conversation() {
        return {
          async submit(draft: any) {
            if (draft?.type === 'write' && draft.entry?.kind === 'app.note') {
              notes.push(draft.entry.data);
            }
            return { async wait() { return { entry: 1 }; } };
          },
        };
      },
    });

    const { swarmId: lostId } = await createSwarm('LostNoticeHasWork');
    const lostWorkCid = await platform.swarms.ensureCoordinatorWorkConversation(lostId);
    const { wakeId: lostWakeId } = seedWake(lostId, 'coordinator', `wk_lost_notice_${lostId}`, 'lost notice');
    const lostNotes: Array<Record<string, unknown>> = [];
    const { terminal } = await runTurn({
      swarmId: lostId,
      wakeId: lostWakeId,
      memberName: 'coordinator',
      missingConversations: [lostWorkCid],
      notifyFailure: async (sid, member, message, options) => {
        resetCoordinatorFailureNotice(sid);
        await notifyWakeFailure(
          {
            db: platform.db,
            now: () => Date.now(),
            publishEvent: () => {},
            coordinatorDeliveredSeq: () => 0,
            enqueueWake: () => {},
            harness: () => makeNoteHarness(lostNotes) as never,
          },
          sid,
          member,
          message,
          options,
        );
      },
    });
    assert.equal(terminal.outcome.result.status, 'failed');
    assert.equal(getSwarmRow(platform.db.db, lostId)?.coordinatorWorkConversationId, '');
    assert.equal(lostNotes.length, 1);
    assert.equal((lostNotes[0]!.swarmNotice as any)?.event, 'coordinator_failed');
    assert.equal((lostNotes[0]!.swarmNotice as any)?.hasWorkSession, false);

    const { swarmId: liveId } = await createSwarm('LiveNoticeHasWork');
    await platform.swarms.ensureCoordinatorWorkConversation(liveId);
    const liveNotes: Array<Record<string, unknown>> = [];
    resetCoordinatorFailureNotice(liveId);
    await notifyWakeFailure(
      {
        db: platform.db,
        now: () => Date.now(),
        publishEvent: () => {},
        coordinatorDeliveredSeq: () => 0,
        enqueueWake: () => {},
        harness: () => makeNoteHarness(liveNotes) as never,
      },
      liveId,
      'coordinator',
      'transient error',
      { dedicatedCoordinator: true },
    );
    assert.equal(liveNotes.length, 1);
    assert.equal((liveNotes[0]!.swarmNotice as any)?.event, 'coordinator_failed');
    assert.equal((liveNotes[0]!.swarmNotice as any)?.hasWorkSession, true);
  }
});

test('水位跨回退/切工作会话连续：旧 DM 已投 seq1 后，工作会话只投增量 seq2', async () => {
  const { dm, swarmId } = await createSwarm('Watermark');
  const first = seedWake(swarmId, 'coordinator', `wk_wm1_${swarmId}`, 'legacy-first', Date.now());
  const r1 = await runTurn({ swarmId, wakeId: first.wakeId, memberName: 'coordinator' });
  assert.equal(r1.terminal.outcome.result.status, 'done');
  assert.equal(r1.writes[0]!.conversationId, dm);
  assert.match(String(r1.writes[0]!.input.content), /legacy-first/);

  const workCid = await platform.swarms.ensureCoordinatorWorkConversation(swarmId);
  const second = seedWake(swarmId, 'coordinator', `wk_wm2_${swarmId}`, 'work-second', Date.now() + 10);
  const r2 = await runTurn({ swarmId, wakeId: second.wakeId, memberName: 'coordinator' });
  assert.equal(r2.terminal.outcome.result.status, 'done');
  assert.equal(r2.writes[0]!.conversationId, workCid);
  const delivered = String(r2.writes[0]!.input.content);
  assert.match(delivered, /work-second/);
  assert.doesNotMatch(delivered, /legacy-first/, '已投递的旧消息不重投');
  assert.equal(platform.swarms.getSwarm(swarmId)!.coordinatorLastDeliveredSeq, second.seq);
});

test('工具反查与拒绝点：工作会话 status/post/read 成功、create 被拒、report_to_user 专用拒绝、D260 不误判', async () => {
  const { bot, botId, dm, swarmId } = await createSwarm('Tools');
  const workCid = await platform.swarms.ensureCoordinatorWorkConversation(swarmId);
  const workDoc = await platform.harnessInstance.snapshot(AppThread, conversationIdOf(workCid), ctx);
  assert.ok(workDoc);
  assert.equal(isSwarmCoordinatorSession(workDoc), true);
  assert.equal(isAssignmentSession(workDoc), false);
  assert.equal(isTaskOrSubagentSession(workDoc), false);

  const status = await runSwarmManagementTool(platform.swarms, { botId, conversationId: workCid, fromCoordinatorSession: true }, { action: 'status' });
  assert.equal(Boolean(status.isError), false, status.text);
  assert.match(status.text, /Coord Tools/);

  const created = await runSwarmManagementTool(platform.swarms, { botId, conversationId: workCid, fromCoordinatorSession: true }, { action: 'create', goal: 'nested swarm' });
  assert.equal(created.isError, true);
  assert.match(created.text, /create 只能在用户主对话中发起/);
  assert.equal(getActiveSwarmByConversation(platform.db.db, workCid)?.id, swarmId, 'create 被拒后没有新建 Swarm');

  const { runSwarmPostTool, runSwarmReadTool } = await import('../src/runtime/swarm/tool-actions.js');
  const posted = await runSwarmPostTool(platform.swarms, { botId, conversationId: workCid, fromCoordinatorSession: true }, { body: 'coord board post' });
  assert.equal(Boolean(posted.isError), false, posted.text);
  assert.equal(platform.swarms.listMessages(swarmId).some((m) => m.author === 'coordinator' && m.body === 'coord board post'), true);
  const read = await runSwarmReadTool(platform.swarms, { botId, conversationId: workCid, fromCoordinatorSession: true }, { limit: 20 });
  assert.equal(Boolean(read.isError), false, read.text);
  assert.match(read.text, /coord board post/);

  // DM 里 status 仍成功（两处都能管同一个 Swarm）。
  const dmStatus = await runSwarmManagementTool(platform.swarms, { botId, conversationId: dm }, { action: 'status' });
  assert.equal(Boolean(dmStatus.isError), false, dmStatus.text);

  // 非协调者会话仍拒绝，报错走 DM 文案。
  const otherDm = (await createBotDm('OtherDm')).dm;
  const rejected = await runSwarmManagementTool(platform.swarms, { botId, conversationId: otherDm }, { action: 'status' });
  assert.equal(rejected.isError, true);
  assert.match(rejected.text, /当前主对话没有进行中的Swarm/);

  // report_to_user 仅放行 decision；其它 kind 明确拒绝并提示改用 swarm_post / close / pause。
  assert.match(SWARM_COORDINATOR_REPORT_TO_USER_REFUSAL, /swarm_post/);
  assert.match(SWARM_COORDINATOR_REPORT_TO_USER_REFUSAL, /close/);
  assert.match(SWARM_COORDINATOR_REPORT_TO_USER_REFUSAL, /pause/);
  for (const kind of ['progress', 'result', 'blocked', 'plan_change'] as const) {
    const reported = await platform.reportToUser({
      fromBotId: botId,
      conversationId: workCid,
      text: 'should be refused',
      kind,
    } as never);
    assert.equal(reported.ok, false, kind);
    assert.equal(reported.code, 'bad_session', kind);
    assert.equal(reported.message, SWARM_COORDINATOR_REPORT_TO_USER_REFUSAL, kind);
  }
  const defaultKind = await platform.reportToUser({
    fromBotId: botId,
    conversationId: workCid,
    text: 'default kind is progress',
  } as never);
  assert.equal(defaultKind.ok, false);
  assert.equal(defaultKind.code, 'bad_session');
  assert.equal(defaultKind.message, SWARM_COORDINATOR_REPORT_TO_USER_REFUSAL);
  assert.equal((await entriesOf(dm)).some((e) => e.kind === 'app.work-progress'), false, '非 decision 不写卡片');

  // 协调者工作会话禁止 send_message / assign_task / message_task / spawn_subagent / cancel_* / routine 写入工具。
  const sent = await platform.collab.sendBotMessage({
    fromBotId: botId,
    toBotId: 'no-such-bot-id',
    text: 'probe blocked',
    mode: 'followUp',
    fromConversationId: workCid,
  });
  assert.equal(sent.ok, false);
  assert.equal(sent.message, SWARM_COORDINATOR_SEND_MESSAGE_REFUSAL);
  const assigned = await platform.work.assignTask({
    fromConversationId: workCid,
    toBotId: botId,
    title: 't',
    spec: 's',
  });
  assert.equal(assigned.ok, false);
  assert.equal(assigned.message, SWARM_COORDINATOR_ASSIGN_REFUSAL);
  const messaged = await platform.work.messageTask({
    fromBotId: botId,
    fromConversationId: workCid,
    taskId: 't_fake',
    text: 'hi',
  });
  assert.equal(messaged.ok, false);
  assert.equal(messaged.message, SWARM_COORDINATOR_MESSAGE_TASK_REFUSAL);
  const spawned = await platform.work.spawnSubagent({
    conversationId: workCid,
    spec: 'sub',
  });
  assert.equal(spawned.ok, false);
  assert.equal(spawned.message, SWARM_COORDINATOR_SPAWN_REFUSAL);
  const { createBotCommPlugin } = await import('../src/plugins/bot-comm.js');
  const { createSchedulePlugin } = await import('../src/plugins/schedule.js');
  const workDocSnap = await platform.harnessInstance.snapshot(AppThread, conversationIdOf(workCid), ctx);
  const coordApi = { conversationId: conversationIdOf(workCid), snapshot: async () => workDocSnap } as any;
  const botCommExt = createBotCommPlugin({ whoIs: (cid: string) => platform.whoIs(cid) } as any);
  for (const name of ['cancel_task', 'cancel_subagent'] as const) {
    const tool = botCommExt.tools!.find((t) => t.name === name)!;
    const out = await tool.execute({ taskId: 't1', runId: 'sa1' } as any, coordApi, ctx as any);
    assert.equal(out.isError, true, name);
    assert.equal((out.output[0] as any).text, SWARM_COORDINATOR_CANCEL_REFUSAL);
  }
  const schedExt = createSchedulePlugin({} as any);
  for (const name of ['routine_create', 'routine_update', 'routine_pause', 'routine_resume', 'routine_delete', 'routine_run_now', 'routine_cancel_run'] as const) {
    const tool = schedExt.tools!.find((t) => t.name === name)!;
    const out = await tool.execute({ id: 'r1', title: 't', prompt: 'p' } as any, coordApi, ctx as any);
    assert.equal(out.isError, true, name);
    assert.equal((out.output[0] as any).text, SWARM_COORDINATOR_ROUTINE_REFUSAL);
  }

  // 已收口工作会话给出明确错误。
  const closed = await platform.swarms.closeSwarm({ swarmId, outcome: 'completed' });
  assert.equal(closed.ok, true);
  const afterClose = await runSwarmManagementTool(platform.swarms, { botId, conversationId: workCid, fromCoordinatorSession: true }, { action: 'status' });
  assert.equal(afterClose.isError, true);
  assert.match(afterClose.text, /已收口，无法再操作/);
  assert.equal(getSwarmByWorkConversation(platform.db.db, workCid)?.id, swarmId);
  void bot;
});

test('协调者工作会话决定卡：挂到用户主对话、点选/自由输入回到工作会话、Swarm 终态自动关闭', async () => {
  // 用无模型 Bot：回答投进工作会话后立即失败回 idle，不阻塞下一张卡的 app.work-answer 入账。
  const { botId, dm, swarmId } = await createSwarm('DecisionCard', noModel);
  const workCid = await platform.swarms.ensureCoordinatorWorkConversation(swarmId);
  const workId = `${SWARM_COORDINATOR_DECISION_WORK_PREFIX}${swarmId}`;

  // 1) 工作会话通过 report_to_user(kind:'decision') 挂卡：落在用户主对话 app.work-progress，可答。
  const created = await platform.reportToUser({
    fromBotId: botId,
    conversationId: workCid,
    text: '请选择发布方式',
    kind: 'decision',
    options: [
      { label: '蓝绿发布', description: '零停机切换', recommended: true },
      { label: '停机更新', description: '维护窗口重启' },
    ],
  });
  assert.equal(created.ok, true, created.message);
  assert.equal(created.terminate, true);
  assert.match(created.message, /已在用户主对话挂出决定卡/);
  const progressId = created.progressId!;
  assert.ok(progressId);

  const dmProgress = (await entriesOf(dm)).filter((entry) => entry.kind === 'app.work-progress');
  assert.equal(dmProgress.length, 1, '决定卡落在用户主对话');
  assert.equal(String(dmProgress[0]!.id), progressId);
  const cardData = dmProgress[0]!.data as any;
  assert.equal(cardData.workId, workId);
  assert.equal(cardData.kind, 'decision');
  assert.equal(cardData.sourceConversationId, workCid);
  assert.deepEqual(cardData.options.map((option: any) => option.label), ['蓝绿发布', '停机更新']);

  const stored = platform.db.getWorkDecision(progressId)!;
  assert.equal(stored.workId, workId);
  assert.equal(stored.parentConversationId, dm);
  assert.equal(stored.askerConversationId, workCid);
  assert.equal(platform.decisionOf(progressId)?.closedReason, undefined, 'Swarm 运行中可答');

  // 2) 用户点选：回答经 app.work-answer 投递回工作会话（含所选选项文字）。
  const picked = await postDecision(workId, progressId, { optionId: 'o1' });
  assert.equal(picked.status, 200);
  const pickedBody = (await picked.json()) as { answer: { optionId?: string } };
  assert.equal(pickedBody.answer.optionId, 'o1');
  assert.equal(platform.decisionOf(progressId)?.answeredWith?.optionId, 'o1');

  const workEntries = await entriesOf(workCid);
  const answers = workEntries.filter((entry) => entry.kind === 'app.work-answer');
  assert.equal(answers.length, 1);
  const latest = answers[0]!;
  assert.equal((latest.data as any).progressId, progressId);
  assert.equal((latest.data as any).workId, workId);
  assert.equal((latest.data as any).optionId, 'o1');
  assert.equal((latest.model as any)?.[0]?.content, '用户选择了「蓝绿发布」。按这个继续，不要再问一遍。');
  // 不走 onSwarmDecision：回答不会改 Swarm 状态。
  assert.equal(getSwarmRow(platform.db.db, swarmId)?.status, 'active');

  // 3) 自由输入：再挂一张卡，用文字回答也投递回工作会话。
  const second = await platform.reportToUser({
    fromBotId: botId,
    conversationId: workCid,
    text: '还需要别的调整吗？',
    kind: 'decision',
    options: [{ label: '不需要' }, { label: '需要' }],
  });
  assert.equal(second.ok, true, second.message);
  const secondId = second.progressId!;
  const textRes = await postDecision(workId, secondId, { text: '先灰度再全量' });
  assert.equal(textRes.status, 200);
  const afterTextEntries = await entriesOf(workCid);
  const textAnswers = afterTextEntries.filter((entry) => entry.kind === 'app.work-answer');
  assert.equal(textAnswers.length, 2);
  const textAnswer = textAnswers.at(-1)!;
  assert.equal((textAnswer.data as any).progressId, secondId);
  assert.equal((textAnswer.data as any).workId, workId);
  assert.equal((textAnswer.data as any).text, '先灰度再全量');
  assert.equal((textAnswer.model as any)?.[0]?.content, '用户写了「先灰度再全量」。按这个继续，不要再问一遍。');

  // 4) Swarm 终态后未回答的卡自动关闭（projection 带 closedReason，再答 409 且不投递）。
  const third = await platform.reportToUser({
    fromBotId: botId,
    conversationId: workCid,
    text: '收口前最后确认',
    kind: 'decision',
    options: [{ label: '确认' }, { label: '取消' }],
  });
  assert.equal(third.ok, true, third.message);
  const thirdId = third.progressId!;
  assert.equal(platform.decisionOf(thirdId)?.closedReason, undefined);
  const closed = await platform.swarms.closeSwarm({ swarmId, outcome: 'completed', summary: 'done' });
  assert.equal(closed.ok, true, closed.message);
  assert.equal(platform.decisionOf(thirdId)?.closedReason, 'completed');
  const closedRes = await postDecision(workId, thirdId, { optionId: 'o1' });
  assert.equal(closedRes.status, 409);
  assert.equal(((await closedRes.json()) as any).closedReason, 'completed');
  assert.equal(
    (await entriesOf(workCid)).filter((entry) => entry.kind === 'app.work-answer').length,
    2,
    '终态后回答不投递',
  );

  // 5) 取消终态映射为 stopped。
  const cancelled = await createSwarm('DecisionCardCancelled', noModel);
  const cancelledWork = await platform.swarms.ensureCoordinatorWorkConversation(cancelled.swarmId);
  const cancelledCard = await platform.reportToUser({
    fromBotId: cancelled.botId,
    conversationId: cancelledWork,
    text: '取消前确认',
    kind: 'decision',
    options: [{ label: '继续' }, { label: '取消' }],
  });
  assert.equal(cancelledCard.ok, true, cancelledCard.message);
  assert.equal((await platform.swarms.closeSwarm({ swarmId: cancelled.swarmId, outcome: 'cancelled' })).ok, true);
  assert.equal(platform.decisionOf(cancelledCard.progressId!)?.closedReason, 'stopped');
});

test('扩展/能力/提示/审批分类：swc: 常驻工具、能力清单、协调者角色提示、审批后台策略与来源', async () => {
  const { bot, dm, swarmId } = await createSwarm('Catalog');
  const workCid = await platform.swarms.ensureCoordinatorWorkConversation(swarmId);
  const thread = { kind: 'task' as const, taskId: formatSwarmCoordinatorTaskId(swarmId), title: `Coord ${swarmId}`, depth: 0 };

  const botConfig = platform.store.getBot(bot.id)!;
  const exts = platform.threadService.extensionsForThread(botConfig, thread);
  assert.equal(exts.some((e) => e.name === SWARM_COORDINATOR_EXTENSION), true);
  assert.equal(exts.some((e) => e.name === SWARM_WORKER_EXTENSION), false);
  assert.equal(exts.some((e) => e.name === 'swarm'), false);

  const registry = (platform as any).registry;
  const snap = registry.snapshot();
  const coordinatorExt = snap.extension(SWARM_COORDINATOR_EXTENSION);
  assert.ok(coordinatorExt);
  const toolNames = new Set((coordinatorExt.tools ?? []).map((t: any) => t.name));
  for (const name of ['swarm', 'swarm_post', 'swarm_read']) {
    assert.equal(toolNames.has(name), true, `coordinator extension should have ${name}`);
  }
  for (const tool of coordinatorExt.tools ?? []) {
    assert.notEqual((tool as any).deferred, true, `${(tool as any).name} 必须常驻（非 deferred）`);
  }

  assert.deepEqual(
    [...(SWARM_COORDINATOR_CAPABILITY_VIEW.omit ?? [])].sort(),
    [...SWARM_COORDINATOR_BLOCKED_TOOLS].sort(),
  );
  for (const kept of ['report_to_user', 'swarm', 'swarm_post', 'swarm_read', 'routine_list', 'routine_history']) {
    assert.equal(SWARM_COORDINATOR_CAPABILITY_VIEW.omit?.has(kept), false);
  }

  const instructions = buildThreadInstructions({
    bot: botConfig,
    thread,
    extensions: exts,
    cwd: process.cwd(),
    facts: { peers: '', remote: '' },
  });
  assert.match(instructions, /协调者工作会话/);
  assert.match(instructions, /<event kind="swarm_board"/);
  assert.doesNotMatch(instructions, /这是任务 #/);
  assert.doesNotMatch(instructions, /这是你与用户的主对话/);
  assert.match(instructions, /Swarm 协调者：管理当前 Swarm/);
  assert.match(instructions, /report_to_user（仅用于向用户发起交互决定卡/);
  assert.match(instructions, /默认自己决策/);
  assert.match(instructions, /app\.work-answer/);
  assert.match(instructions, /pause` 仅用于非决策原因的止损或待人工处理/);

  const dmInstructions = buildThreadInstructions({
    bot: botConfig,
    thread: { kind: 'dm', title: botConfig.name, depth: 0 },
    extensions: platform.threadService.extensionsForThread(botConfig, { kind: 'dm', title: botConfig.name, depth: 0 }),
    cwd: process.cwd(),
    facts: { peers: '', remote: '' },
  });
  assert.match(dmInstructions, /常规细节由协调者自决，重大事项才挂决定卡/);

  assert.equal(approvalSessionKindOf({ taskId: `swc:${swarmId}` }), 'swarm_coordinator');
  assert.equal(approvalSessionKindLabel('swarm_coordinator'), 'Swarm 协调者');
  const ask = { capability: 'shell.dangerous', decision: 'ask' as const, reason: 'dangerous' };
  const deny = { capability: 'fs.write.outside', decision: 'deny' as const, reason: 'deny' };
  assert.equal(applyBackgroundApprovalPolicy({ decision: ask, sessionKind: 'swarm_coordinator', backgroundApproval: 'auto_allow' }).decision.decision, 'allow');
  assert.equal(applyBackgroundApprovalPolicy({ decision: ask, sessionKind: 'swarm_coordinator', backgroundApproval: 'ask' }).decision.decision, 'ask');
  assert.equal(applyBackgroundApprovalPolicy({ decision: ask, sessionKind: 'swarm_coordinator', backgroundApproval: 'deny' }).decision.decision, 'deny');
  assert.equal(applyBackgroundApprovalPolicy({ decision: deny, sessionKind: 'swarm_coordinator', backgroundApproval: 'auto_allow' }).decision.decision, 'deny');

  const fakeDb = {
    subagentByConversation: () => undefined,
    taskByConversation: () => undefined,
    scheduledRunByWorkerConversation: () => undefined,
    getScheduledTask: () => undefined,
    swarmMemberByConversation: () => undefined,
    swarmByWorkConversation: (cid: string) =>
      cid === workCid ? { id: swarmId, title: `Coord ${swarmId}` } : undefined,
    getSwarm: () => undefined,
  };
  assert.deepEqual(resolveApprovalSource(fakeDb as never, workCid), {
    kind: 'swarm',
    id: `${swarmId}:coordinator`,
    title: `Coord ${swarmId} · 协调者`,
  });

  assert.equal(listSwarmCoordinatorConversationIds(platform.db.db, bot.id).includes(workCid), true);
  void dm;
});

test('启动清理保护与全部停止范围：referencedConversationIds / ownWorkSessionConversationIds 含工作会话', async () => {
  const { bot, botId, swarmId } = await createSwarm('Cleanup');
  const workCid = await platform.swarms.ensureCoordinatorWorkConversation(swarmId);
  assert.equal(platform.db.referencedConversationIds().has(workCid), true);
  assert.equal(platform.db.ownWorkSessionConversationIds(botId).has(workCid), true);
  const otherBotId = (await createBotDm('OtherCleanup')).botId;
  assert.equal(platform.db.ownWorkSessionConversationIds(otherBotId).has(workCid), false, '按 Bot 过滤工作会话');
  await platform.threads.hideLegacyTaskThreads();
  const rows = platform.db.db
    .prepare('SELECT conversation_id FROM thread_index WHERE conversation_id = ?')
    .all(workCid) as Array<{ conversation_id: string }>;
  assert.equal(rows.length, 1, 'hideLegacyTaskThreads 不应摘掉协调者工作会话索引行');
  void bot;
});

test('审批：listPendingApprovals 并入工作会话，pause/close 释放工作会话待审批与待跟进', async () => {
  const { botId, swarmId, dm } = await createSwarm('Approvals');
  const workCid = await platform.swarms.ensureCoordinatorWorkConversation(swarmId);
  const approvalId = `ap_coord_${Date.now()}_${nameSeq++}`;
  platform.db.createApproval({
    id: approvalId,
    botId,
    conversationId: workCid,
    taskId: formatSwarmCoordinatorTaskId(swarmId),
    tool: 'bash',
    capability: 'shell.dangerous',
    args: {},
    reason: 'pending on coordinator work session',
    status: 'pending',
    createdAt: Date.now(),
  });
  const pending = platform.approvals.listApprovals('pending').find((a: any) => a.id === approvalId);
  assert.ok(pending, '工作会话待审批应被 listApprovals 富化返回');
  assert.equal(pending!.source?.kind, 'swarm');
  assert.equal(pending!.source?.id, `${swarmId}:coordinator`);

  const follow = await platform.followUps.scheduleFollowUp({
    botId,
    conversationId: workCid,
    reason: 'check coordinator',
    delaySec: 300,
  });
  assert.equal(follow.ok, true);

  const paused = await platform.swarms.pauseSwarm(swarmId, 'user_paused');
  assert.equal(paused.ok, true);
  assert.notEqual(platform.db.getApproval(approvalId)?.status, 'pending');
  assert.equal(platform.followUps.listFollowUps({ conversationId: workCid, status: 'pending' }).length, 0);
  const afterPause = platform.approvals.listApprovals('pending');
  assert.equal(afterPause.some((a: any) => a.id === approvalId), false);

  // close 也释放待审批（另一 Swarm）。
  const s2 = await createSwarm('ApprovalsClose');
  const work2 = await platform.swarms.ensureCoordinatorWorkConversation(s2.swarmId);
  const ap2 = `ap_coord_close_${Date.now()}_${nameSeq++}`;
  platform.db.createApproval({
    id: ap2,
    botId: s2.botId,
    conversationId: work2,
    taskId: formatSwarmCoordinatorTaskId(s2.swarmId),
    tool: 'bash',
    capability: 'shell.dangerous',
    args: {},
    reason: 'pending before close',
    status: 'pending',
    createdAt: Date.now(),
  });
  const closed = await platform.swarms.closeSwarm({ swarmId: s2.swarmId, outcome: 'completed' });
  assert.equal(closed.ok, true);
  assert.notEqual(platform.db.getApproval(ap2)?.status, 'pending');
  void dm;
});

test('DM 结构化通知：收口/工作会话暂停写入 swarmNotice，text 兼容，投影透传；DM 暂停不写；删 Bot 收口不写', async () => {
  const format = (record: any) => formatThreadEntry(record as never, formatDeps as never);

  // 收口 completed（有工作会话，写 summary）。
  {
    const { dm, swarmId } = await createSwarm('CloseNote');
    const workCid = await platform.swarms.ensureCoordinatorWorkConversation(swarmId);
    assert.ok(workCid);
    const res = await platform.swarms.closeSwarm({ swarmId, outcome: 'completed', summary: 'all done' });
    assert.equal(res.ok, true);
    const notes = await notesOf(dm);
    const closed = notes.find((n) => n.swarmNotice?.event === 'closed');
    assert.ok(closed, '收口后 DM 应有 closed 通知');
    assert.match(closed!.text, /Coord CloseNote/);
    assert.match(closed!.text, /all done/);
    assert.equal(closed!.swarmNotice.swarmId, swarmId);
    assert.equal(closed!.swarmNotice.outcome, 'completed');
    assert.equal(closed!.swarmNotice.summary, 'all done');
    assert.equal(closed!.swarmNotice.hasWorkSession, true);
    assert.equal(typeof closed!.swarmNotice.at, 'number');

    const raw = (await entriesOf(dm)).find((e) => e.kind === 'app.note' && e.data?.swarmNotice?.event === 'closed');
    assert.equal(raw.data.level, 'info', '正常收口 completed 通知 level 应为 info');
    const projected = format(raw);
    assert.equal(projected?.role, 'note');
    assert.equal(projected?.text, raw.data.text);
    assert.deepEqual(projected?.swarmNotice, raw.data.swarmNotice);

    // 普通 app.note 无 swarmNotice 时投影不多出字段。
    const plain = format({ id: 1, conversationId: dm, kind: 'app.note', data: { text: 'plain note', level: 'warn', at: Date.now() } });
    assert.equal(plain?.role, 'note');
    assert.equal(plain?.text, 'plain note');
    assert.equal(plain?.swarmNotice, undefined);
    // 非法 swarmNotice 被丢弃但 text 保留。
    const malformed = format({ id: 2, conversationId: dm, kind: 'app.note', data: { text: 'still visible', swarmNotice: { event: 'weird' } } });
    assert.equal(malformed?.text, 'still visible');
    assert.equal(malformed?.swarmNotice, undefined);
  }

  // 收口 cancelled（无工作会话）。
  {
    const { dm, swarmId } = await createSwarm('CloseNoteNoWork');
    const res = await platform.swarms.closeSwarm({ swarmId, outcome: 'cancelled', summary: 'stopped' });
    assert.equal(res.ok, true);
    const notes = await notesOf(dm);
    const closed = notes.find((n) => n.swarmNotice?.event === 'closed');
    assert.ok(closed);
    assert.equal(closed!.swarmNotice.outcome, 'cancelled');
    assert.equal(closed!.swarmNotice.summary, 'stopped');
    assert.equal(closed!.swarmNotice.hasWorkSession, false);
    const rawCancelled = (await entriesOf(dm)).find(
      (e) => e.kind === 'app.note' && e.data?.swarmNotice?.event === 'closed' && e.data?.swarmNotice?.outcome === 'cancelled',
    );
    assert.equal(rawCancelled.data.level, 'warn', '取消/停止通知 level 保持 warn');
  }

  // 工作会话激活的 pause 写 paused 通知；DM 里 pause 不写。
  {
    const { botId, dm, swarmId } = await createSwarm('PauseNote');
    const workCid = await platform.swarms.ensureCoordinatorWorkConversation(swarmId);
    const paused = await runSwarmManagementTool(
      platform.swarms,
      { botId, conversationId: workCid, fromCoordinatorSession: true },
      { action: 'pause', reason: 'need user decision' },
    );
    assert.equal(Boolean(paused.isError), false, paused.text);
    const notes = await notesOf(dm);
    const pausedNote = notes.find((n) => n.swarmNotice?.event === 'paused');
    assert.ok(pausedNote, '工作会话暂停后 DM 应有 paused 通知');
    assert.match(pausedNote!.text, /已由协调者暂停/);
    assert.match(pausedNote!.text, /need user decision/);
    assert.equal(pausedNote!.swarmNotice.swarmId, swarmId);
    assert.equal(pausedNote!.swarmNotice.pauseReason, 'need user decision');
    assert.equal(pausedNote!.swarmNotice.hasWorkSession, true);
    const projected = format((await entriesOf(dm)).find((e) => e.kind === 'app.note' && e.data?.swarmNotice?.event === 'paused'));
    assert.equal(projected?.swarmNotice?.event, 'paused');
    assert.equal(projected?.swarmNotice?.pauseReason, 'need user decision');
  }
  {
    const { botId, dm } = await createSwarm('PauseFromDm');
    const paused = await runSwarmManagementTool(
      platform.swarms,
      { botId, conversationId: dm },
      { action: 'pause', reason: 'user in dm' },
    );
    assert.equal(Boolean(paused.isError), false, paused.text);
    const notes = await notesOf(dm);
    assert.equal(notes.some((n) => n.swarmNotice?.event === 'paused'), false, '用户主对话里暂停不重复发 DM 通知');
  }

  // 删 Bot 批量收口 notifyDm:false 不写通知。
  {
    const { botId, dm, swarmId } = await createSwarm('DeleteBotNote');
    await platform.swarms.ensureCoordinatorWorkConversation(swarmId);
    assert.equal(await platform.swarms.stopSwarmsForBot(botId), 1);
    const notes = await notesOf(dm);
    assert.equal(notes.some((n) => n.swarmNotice?.event === 'closed'), false, 'stopSwarmsForBot 不发收口 DM 通知');
  }
});

test('协调者失败 DM 通知去重：同一故障周期最多 1 条，wake done / resume 重置；cancelled 与成员失败不发', async () => {
  const { dm, swarmId } = await createSwarm('FailureNotice');
  const workCid = await platform.swarms.ensureCoordinatorWorkConversation(swarmId);
  const failedNotes = async () => (await notesOf(dm)).filter((n) => n.swarmNotice?.event === 'coordinator_failed');

  // 1) 第一次失败 → 1 条。
  seedWake(swarmId, 'coordinator', `wk_f1_${swarmId}`, 'fail board 1');
  const r1 = await runTurn({ swarmId, wakeId: `wk_f1_${swarmId}`, memberName: 'coordinator', behavior: 'unanswered' });
  assert.equal(r1.terminal.outcome.result.status, 'failed');
  let notes = await failedNotes();
  assert.equal(notes.length, 1, '首次失败应写 1 条 DM 通知');
  assert.match(notes[0]!.text, /协调者本轮唤醒失败/);
  assert.ok(notes[0]!.text.includes(swarmId), 'text 应含 swarmId');
  assert.equal(notes[0]!.swarmNotice.swarmId, swarmId);
  assert.equal(notes[0]!.swarmNotice.hasWorkSession, true);
  assert.equal(typeof notes[0]!.swarmNotice.summary, 'string');
  assert.equal(typeof notes[0]!.swarmNotice.at, 'number');
  const view = platform.swarms.getSwarm(swarmId)!;
  assert.equal(view.coordinatorStatus, 'failed');
  assert.match(view.coordinatorLastError ?? '', /本轮未能完成/);
  assert.equal(view.coordinatorWakeCount, 1);

  // 2) 同一故障周期连续失败 → 仍 1 条。
  seedWake(swarmId, 'coordinator', `wk_f2_${swarmId}`, 'fail board 2');
  const r2 = await runTurn({ swarmId, wakeId: `wk_f2_${swarmId}`, memberName: 'coordinator', behavior: 'unanswered' });
  assert.equal(r2.terminal.outcome.result.status, 'failed');
  assert.equal((await failedNotes()).length, 1, '同一故障周期不重复 DM 通知');

  // 3) resume 重置周期 → 再失败可再发 1 条。
  assert.equal((await platform.swarms.pauseSwarm(swarmId, 'user_paused')).ok, true);
  // 放一条 running 占位 wake，避免 resume 触发真实后台协调者任务（测试中不希望跑模型）。
  const blocker = seedWake(swarmId, 'coordinator', `wk_block_${swarmId}`, 'resume blocker');
  const resumed = await platform.swarms.resumeSwarm(swarmId, { resetBudget: true });
  assert.equal(resumed.ok, true);
  settleSwarmWake(platform.db.db, blocker.wakeId, 'cancelled', Date.now(), 'test cleanup');
  seedWake(swarmId, 'coordinator', `wk_f3_${swarmId}`, 'fail board 3');
  const r3 = await runTurn({ swarmId, wakeId: `wk_f3_${swarmId}`, memberName: 'coordinator', behavior: 'unanswered' });
  assert.equal(r3.terminal.outcome.result.status, 'failed');
  assert.equal((await failedNotes()).length, 2, 'resume 后新故障周期应再发 1 条');

  // 4) 下一次协调者 wake 结算 done 重置周期 → 再失败可再发。
  seedWake(swarmId, 'coordinator', `wk_ok_${swarmId}`, 'recover board');
  const ok = await runTurn({ swarmId, wakeId: `wk_ok_${swarmId}`, memberName: 'coordinator' });
  assert.equal(ok.terminal.outcome.result.status, 'done');
  assert.equal(platform.swarms.getSwarm(swarmId)!.coordinatorStatus, 'idle');
  seedWake(swarmId, 'coordinator', `wk_f4_${swarmId}`, 'fail board 4');
  const r4 = await runTurn({ swarmId, wakeId: `wk_f4_${swarmId}`, memberName: 'coordinator', behavior: 'unanswered' });
  assert.equal(r4.terminal.outcome.result.status, 'failed');
  notes = await failedNotes();
  assert.equal(notes.length, 3, 'wake done 后再失败应再发 1 条');
  assert.deepEqual(notes.map((n) => n.swarmNotice.swarmId), [swarmId, swarmId, swarmId]);

  // 5) 未迁工作会话（legacy DM）失败不发 DM 通知。
  {
    const legacy = await createSwarm('LegacyFailNoNote');
    seedWake(legacy.swarmId, 'coordinator', `wk_legacy_fail_${legacy.swarmId}`, 'legacy fail');
    const lr = await runTurn({ swarmId: legacy.swarmId, wakeId: `wk_legacy_fail_${legacy.swarmId}`, memberName: 'coordinator', behavior: 'unanswered' });
    assert.equal(lr.terminal.outcome.result.status, 'failed');
    assert.equal((await notesOf(legacy.dm)).some((n) => n.swarmNotice?.event === 'coordinator_failed'), false);
  }

  // 6) cancelled（暂停/中止）不发通知。
  {
    const cancelled = await createSwarm('CancelledNoNote');
    await platform.swarms.ensureCoordinatorWorkConversation(cancelled.swarmId);
    seedWake(cancelled.swarmId, 'coordinator', `wk_cancel_${cancelled.swarmId}`, 'cancel this wake');
    const controller = new AbortController();
    controller.abort();
    const cr = await runTurn({
      swarmId: cancelled.swarmId,
      wakeId: `wk_cancel_${cancelled.swarmId}`,
      memberName: 'coordinator',
      signal: controller.signal,
      behavior: 'ok',
    });
    assert.equal(getSwarmRow(platform.db.db, cancelled.swarmId)?.status, 'active');
    assert.equal(cr.terminal.outcome.status, 'aborted');
    assert.equal(platform.db.db
      .prepare("SELECT status FROM swarm_wakes WHERE id = ?")
      .get(`wk_cancel_${cancelled.swarmId}`)?.status, 'cancelled');
    assert.equal((await notesOf(cancelled.dm)).some((n) => n.swarmNotice?.event === 'coordinator_failed'), false);
  }

  // 7) 成员失败仍不写 DM（仅 #936 板面 system 消息）。
  {
    const memberCase = await createSwarm('MemberFailNoNote');
    await platform.swarms.ensureCoordinatorWorkConversation(memberCase.swarmId);
    const memberCid = `${Number(dm) + 9000 + nameSeq++}`;
    insertSwarmMemberRow(platform.db.db, {
      swarmId: memberCase.swarmId,
      name: 'worker1',
      botId: memberCase.botId,
      conversationId: memberCid,
      role: 'worker',
      now: Date.now(),
    });
    seedWake(memberCase.swarmId, 'worker1', `wk_member_fail_${memberCase.swarmId}`, 'member fail');
    const mr = await runTurn({
      swarmId: memberCase.swarmId,
      wakeId: `wk_member_fail_${memberCase.swarmId}`,
      memberName: 'worker1',
      behavior: 'unanswered',
    });
    assert.equal(mr.terminal.outcome.result.status, 'failed');
    const boardMsg = platform.swarms.listMessages(memberCase.swarmId).find((m) => m.author === 'system' && /成员 worker1 本轮执行失败/.test(m.body));
    assert.ok(boardMsg, '成员失败仍写板面 system 消息');
    assert.equal((await notesOf(memberCase.dm)).some((n) => n.swarmNotice?.event === 'coordinator_failed'), false);
  }
  void workCid;
});

test('协调者工作会话插件守卫：swarm-coordinator 插件接受 swc: 会话、其他会话被拒；DM 插件兜底也接受 swc:', async () => {
  const { createSwarmCoordinatorPlugin, createSwarmPlugin } = await import('../src/plugins/swarm.js');
  const { botId, dm, swarmId } = await createSwarm('PluginGuard');
  const workCid = await platform.swarms.ensureCoordinatorWorkConversation(swarmId);
  const pluginServices = (platform as unknown as { services: Record<string, unknown> }).services;
  const planner = createSwarmCoordinatorPlugin(pluginServices as never) as unknown as { tools: Array<{ name: string; execute: (args: any, api: any, ctx: any) => Promise<any> }> };
  const apiFor = (cid: string) => ({
    conversationId: conversationIdOf(cid),
    snapshot: (doc: unknown, id: unknown, context: unknown) => platform.harnessInstance.snapshot(doc as never, id as never, context as never),
  });
  const swarmTool = planner.tools.find((t) => t.name === 'swarm')!;
  const postTool = planner.tools.find((t) => t.name === 'swarm_post')!;
  const readTool = planner.tools.find((t) => t.name === 'swarm_read')!;
  assert.ok(swarmTool && postTool && readTool);

  const okStatus = await swarmTool.execute({ action: 'status' }, apiFor(workCid), ctx);
  assert.equal(Boolean(okStatus.isError), false, okStatus.output.map((i: any) => i.text).join('\n'));
  const okPost = await postTool.execute({ body: 'plugin coordinator post' }, apiFor(workCid), ctx);
  assert.equal(Boolean(okPost.isError), false);
  const okRead = await readTool.execute({ limit: 10 }, apiFor(workCid), ctx);
  assert.equal(Boolean(okRead.isError), false);
  assert.match(okRead.output.map((i: any) => i.text).join('\n'), /plugin coordinator post/);
  const refusedCreate = await swarmTool.execute({ action: 'create', goal: 'from work session' }, apiFor(workCid), ctx);
  assert.equal(refusedCreate.isError, true);
  assert.match(refusedCreate.output.map((i: any) => i.text).join('\n'), /create 只能在用户主对话中发起/);

  const refusedDm = await swarmTool.execute({ action: 'status' }, apiFor(dm), ctx);
  assert.equal(refusedDm.isError, true);
  assert.match(refusedDm.output.map((i: any) => i.text).join('\n'), /这个工具只能在 Swarm 协调者会话里调用/);

  // DM 插件守卫也兜底接受同 Bot 的 swc: 工作会话。
  const dmPlugin = createSwarmPlugin(pluginServices as never) as unknown as { tools: Array<{ name: string; execute: (args: any, api: any, ctx: any) => Promise<any> }> };
  const dmSwarm = dmPlugin.tools.find((t) => t.name === 'swarm')!;
  const dmStatusOnWork = await dmSwarm.execute({ action: 'status' }, apiFor(workCid), ctx);
  assert.equal(Boolean(dmStatusOnWork.isError), false, dmStatusOnWork.output.map((i: any) => i.text).join('\n'));
  void botId;
});

test('原生→ACP 切换：Phase 2 ACP 协调者继续使用独立工作会话（sessionKind swarm_coordinator）', async () => {
  const { botId, dm, swarmId } = await createSwarm('NativeToAcp');
  const workCid = await platform.swarms.ensureCoordinatorWorkConversation(swarmId);
  assert.notEqual(workCid, dm);
  assert.equal(getSwarmRow(platform.db.db, swarmId)?.coordinatorWorkConversationId, workCid);

  platform.store.saveBot({ ...platform.store.getBot(botId)!, acpAgentId: 'fake-acp' });
  assert.equal(await platform.swarms.ensureCoordinatorWorkConversation(swarmId), workCid, 'ACP Bot 继续使用工作会话');
  assert.equal(getSwarmRow(platform.db.db, swarmId)?.coordinatorWorkConversationId, workCid);

  const { wakeId } = seedWake(swarmId, 'coordinator', `wk_switch_${swarmId}`, 'after switching to acp');
  const calls: any[] = [];
  const { terminal, writes } = await runTurn({
    swarmId,
    wakeId,
    memberName: 'coordinator',
    runAcpTurn: async (input) => {
      calls.push(input);
      return { status: 'completed', text: 'coordinator acp done' };
    },
  });
  assert.equal(terminal.outcome.result.status, 'done');
  assert.equal(writes.length, 1);
  assert.equal(writes[0]!.conversationId, workCid, 'ACP 回合继续投进 workCid');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].conversationId, workCid);
  assert.equal(calls[0].sessionKind, 'swarm_coordinator');
  assert.equal(calls[0].cancelOnTimeout, true);
  assert.ok(calls[0].signal instanceof AbortSignal, '独立工作会话应透传 abort signal');
  assert.equal(calls[0].taskId, `swc:${swarmId}`);
  assert.equal(calls[0].acpAgentId, 'fake-acp');
});

test('暂停/收口中止协调者工作会话回合并停后台作业（含存活成员、锁外执行与失败容错）；协调者工具内自暂停豁免自身', async () => {
  const eventsOrder: string[] = [];
  const aborted: string[] = [];
  const acpAborted: string[] = [];
  const stoppedJobs: Array<{ conversationId: string; reason?: string }> = [];
  let onStopBg: ((cid: string) => Promise<void>) | undefined;
  const fakeHarness = {
    async conversation(cid: unknown) {
      const id = String(cid);
      return {
        async abort() {
          eventsOrder.push(`abort:${id}`);
          aborted.push(id);
        },
        async submit() {
          return { async wait() { return { entry: 1 }; } };
        },
      };
    },
  };
  const svc = new SwarmService({
    db: platform.db,
    store: platform.store,
    events: platform.events,
    models: platform.models,
    harness: () => fakeHarness as never,
    threads: () => platform.threads,
    isBotDm: (id, cid) => platform.isBotDm(id, cid),
    abortAcpConversation: async (cid) => {
      acpAborted.push(cid);
    },
    stopBackgroundJobsForConversation: async (cid, reason) => {
      eventsOrder.push(`stopBg:${cid}`);
      stoppedJobs.push({ conversationId: cid, ...(reason ? { reason } : {}) });
      await onStopBg?.(cid);
    },
    disableStallMonitor: true,
  });

  // 1) 用户暂停：中止工作会话回合（native conv.abort + ACP abort）+ 锁外先中止再停工作会话及存活成员后台作业 + 跳过 killed 与 DM。
  {
    const { botId, dm, swarmId } = await createSwarm('AbortPause');
    const workCid = await platform.swarms.ensureCoordinatorWorkConversation(swarmId);
    const aliveCid = `sw:${swarmId}:alive`;
    const killedCid = `sw:${swarmId}:killed`;
    insertSwarmMemberRow(platform.db.db, {
      swarmId,
      name: 'alive',
      botId,
      conversationId: aliveCid,
      role: 'worker',
      now: Date.now(),
    });
    insertSwarmMemberRow(platform.db.db, {
      swarmId,
      name: 'dead',
      botId,
      conversationId: killedCid,
      role: 'worker',
      now: Date.now(),
    });
    updateSwarmMemberStateRow(platform.db.db, swarmId, 'dead', { state: 'killed', now: Date.now() });
    eventsOrder.length = 0;
    aborted.length = 0;
    acpAborted.length = 0;
    stoppedJobs.length = 0;
    let nestedPauseChanged: boolean | undefined;
    let sawLockFree = false;
    onStopBg = async (cid) => {
      if (cid === workCid && !sawLockFree) {
        sawLockFree = true;
        // 若停后台作业仍在变更锁内，这里会永久死锁。
        const nested = await svc.pauseSwarm(swarmId, 'nested');
        nestedPauseChanged = nested.changed;
      }
      if (cid === aliveCid) {
        throw new Error('simulated bg stop failure');
      }
    };
    const paused = await svc.pauseSwarm(swarmId, 'user_paused');
    onStopBg = undefined;
    assert.equal(paused.ok, true);
    assert.equal(paused.changed, true);
    assert.equal(sawLockFree, true);
    assert.equal(nestedPauseChanged, false, '停后台作业必须在 Swarm 变更锁之外执行');
    assert.ok(aborted.includes(workCid), 'pause 应中止协调者工作会话回合');
    assert.ok(acpAborted.includes(workCid), 'pause 应清协调者工作会话 ACP 回合');
    const abortIdx = eventsOrder.indexOf(`abort:${workCid}`);
    const stopIdx = eventsOrder.indexOf(`stopBg:${workCid}`);
    assert.ok(abortIdx >= 0 && stopIdx > abortIdx, 'pause 应先中止回合再停后台作业');
    assert.ok(
      stoppedJobs.some((job) => job.conversationId === workCid && job.reason === 'Swarm已暂停'),
      'pause 应停协调者工作会话后台作业',
    );
    assert.ok(
      stoppedJobs.some((job) => job.conversationId === aliveCid && job.reason === 'Swarm已暂停'),
      'pause 应停存活成员后台作业',
    );
    assert.equal(stoppedJobs.some((job) => job.conversationId === killedCid), false, 'pause 跳过已终止成员');
    assert.equal(aborted.includes(dm), false, 'pause 不碰用户主对话');
    assert.equal(acpAborted.includes(dm), false);
    assert.equal(stoppedJobs.some((job) => job.conversationId === dm), false, 'pause 不停用户主对话后台作业');
  }

  // 2) 协调者工具内自暂停（excludeMember: 'coordinator'）：不中止工作会话、不停工作会话后台作业，但仍停存活成员后台作业。
  {
    const { botId, swarmId } = await createSwarm('AbortSelfPause');
    const workCid = await platform.swarms.ensureCoordinatorWorkConversation(swarmId);
    const aliveCid = `sw:${swarmId}:self-alive`;
    insertSwarmMemberRow(platform.db.db, {
      swarmId,
      name: 'alive',
      botId,
      conversationId: aliveCid,
      role: 'worker',
      now: Date.now(),
    });
    eventsOrder.length = 0;
    aborted.length = 0;
    acpAborted.length = 0;
    stoppedJobs.length = 0;
    const res = await runSwarmManagementTool(
      svc,
      { botId, conversationId: workCid, fromCoordinatorSession: true },
      { action: 'pause', reason: 'self pause' },
    );
    assert.equal(Boolean(res.isError), false, res.text);
    assert.equal(aborted.includes(workCid), false, '协调者自暂停不自杀工作会话');
    assert.equal(acpAborted.includes(workCid), false);
    assert.equal(stoppedJobs.some((job) => job.conversationId === workCid), false, '协调者自暂停不停工作会话后台作业');
    assert.ok(
      stoppedJobs.some((job) => job.conversationId === aliveCid && job.reason === 'Swarm已暂停'),
      '协调者自暂停仍应停存活成员后台作业',
    );
  }

  // 3) 收口：中止工作会话回合 + 停工作会话后台作业（reject 仅记日志不影响收口成功）。
  {
    const { swarmId } = await createSwarm('AbortClose');
    const workCid = await platform.swarms.ensureCoordinatorWorkConversation(swarmId);
    eventsOrder.length = 0;
    aborted.length = 0;
    acpAborted.length = 0;
    stoppedJobs.length = 0;
    onStopBg = async () => {
      throw new Error('simulated close bg stop failure');
    };
    const closed = await svc.closeSwarm({ swarmId, outcome: 'completed', summary: 'done' });
    onStopBg = undefined;
    assert.equal(closed.ok, true);
    assert.ok(aborted.includes(workCid), 'close 应中止协调者工作会话回合');
    assert.ok(acpAborted.includes(workCid), 'close 应清协调者工作会话 ACP 回合');
    assert.ok(
      stoppedJobs.some((job) => job.conversationId === workCid && job.reason === 'Swarm已结束'),
      'close 应停协调者工作会话后台作业',
    );
  }
  svc.stop();
});

test('协调者决定卡生命周期：终态/收口拒绝挂卡、DM 文本不误关、closing 不可答、终态广播 decision_resolved', async () => {
  // 1) DM 普通文字消息不得静默关闭 swcoord: 决定卡。
  {
    const { botId, dm, swarmId } = await createSwarm('DecisionDmText', noModel);
    const workCid = await platform.swarms.ensureCoordinatorWorkConversation(swarmId);
    const card = await platform.reportToUser({
      fromBotId: botId,
      conversationId: workCid,
      text: 'dm text should not close',
      kind: 'decision',
      options: [{ label: 'A' }, { label: 'B' }],
    });
    assert.equal(card.ok, true, card.message);
    assert.equal(platform.closeDecisionsAnsweredByText(dm), 0, 'DM 普通文字不得关闭协调者决定卡');
    assert.equal(platform.decisionOf(card.progressId!)?.closedReason, undefined);
    assert.equal(platform.db.getWorkDecision(card.progressId!)?.storedClosedReason, undefined);
    await platform.swarms.closeSwarm({ swarmId, outcome: 'completed' });
  }

  // 2) 终态拒绝再挂卡；收口后广播 swcoord/swarm 仍 open 决定卡的 decision_resolved。
  {
    const { botId, dm, swarmId } = await createSwarm('DecisionTerminal', noModel);
    const workCid = await platform.swarms.ensureCoordinatorWorkConversation(swarmId);
    const card = await platform.reportToUser({
      fromBotId: botId,
      conversationId: workCid,
      text: 'terminal card',
      kind: 'decision',
      options: [{ label: 'A' }, { label: 'B' }],
    });
    assert.equal(card.ok, true, card.message);
    const swarmProgressId = `prog_terminal_swarm_${swarmId}`;
    platform.db.insertWorkDecision({
      progressId: swarmProgressId,
      workId: `swarm:${swarmId}`,
      parentConversationId: dm,
      askerConversationId: dm,
      createdAt: Date.now(),
    });
    const events: Array<{ workId?: string; progressId?: string; closedReason?: string; conversationId?: string }> = [];
    const off = platform.events.subscribe((ev) => {
      if (ev.type === 'decision_resolved') events.push(ev.data as (typeof events)[number]);
    });
    let closedRes;
    try {
      closedRes = await platform.swarms.closeSwarm({ swarmId, outcome: 'completed', summary: 'done' });
    } finally {
      off();
    }
    assert.equal(closedRes.ok, true);
    assert.ok(
      events.some(
        (e) =>
          e.progressId === card.progressId &&
          e.closedReason === 'completed' &&
          e.workId === `swcoord:${swarmId}` &&
          e.conversationId === dm,
      ),
      '终态广播 swcoord 决定卡 completed',
    );
    assert.ok(
      events.some(
        (e) =>
          e.progressId === swarmProgressId && e.closedReason === 'completed' && e.workId === `swarm:${swarmId}`,
      ),
      '终态广播 swarm 自动暂停卡 completed',
    );

    const progressBefore = (await entriesOf(dm)).filter((e) => e.kind === 'app.work-progress').length;
    const rejected = await platform.reportToUser({
      fromBotId: botId,
      conversationId: workCid,
      text: 'too late',
      kind: 'decision',
      options: [{ label: 'A' }, { label: 'B' }],
    });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.code, 'bad_session');
    assert.match(rejected.message, /已结束|收口/);
    const progressAfter = (await entriesOf(dm)).filter((e) => e.kind === 'app.work-progress').length;
    assert.equal(progressAfter, progressBefore, '终态不得再写决定卡');
  }

  // 3) closing 不可答、拒绝挂卡；cancelled 终态广播 stopped。
  {
    const { botId, swarmId } = await createSwarm('DecisionClosing', noModel);
    const workCid = await platform.swarms.ensureCoordinatorWorkConversation(swarmId);
    const workId = `${SWARM_COORDINATOR_DECISION_WORK_PREFIX}${swarmId}`;
    const card = await platform.reportToUser({
      fromBotId: botId,
      conversationId: workCid,
      text: 'closing card',
      kind: 'decision',
      options: [{ label: 'A' }, { label: 'B' }],
    });
    assert.equal(card.ok, true, card.message);
    platform.db.db.prepare("UPDATE swarms SET status = 'closing' WHERE id = ?").run(swarmId);
    assert.equal(platform.decisionOf(card.progressId!)?.closedReason, 'stopped', 'closing 不映射为可作答 running');
    const answer = await postDecision(workId, card.progressId!, { optionId: 'o1' });
    assert.equal(answer.status, 409);
    assert.equal(((await answer.json()) as any).closedReason, 'stopped');
    const rejected = await platform.reportToUser({
      fromBotId: botId,
      conversationId: workCid,
      text: 'during closing',
      kind: 'decision',
      options: [{ label: 'A' }, { label: 'B' }],
    });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.code, 'bad_session');

    const cancelledEvents: Array<{ progressId?: string; closedReason?: string; workId?: string }> = [];
    const off = platform.events.subscribe((ev) => {
      if (ev.type === 'decision_resolved') cancelledEvents.push(ev.data as any);
    });
    let closedRes;
    try {
      closedRes = await platform.swarms.closeSwarm({ swarmId, outcome: 'cancelled' });
    } finally {
      off();
    }
    assert.equal(closedRes.ok, true);
    assert.ok(
      cancelledEvents.some(
        (e) => e.progressId === card.progressId && e.closedReason === 'stopped' && e.workId === workId,
      ),
      'cancelled 终态广播 stopped',
    );
  }
});

test('协调者暂停并发只发一条 DM 通知；pause reason 空白折叠与裁剪', async () => {
  {
    const { botId, dm, swarmId } = await createSwarm('PauseRace');
    const workCid = await platform.swarms.ensureCoordinatorWorkConversation(swarmId);
    const results = await Promise.all([
      runSwarmManagementTool(
        platform.swarms,
        { botId, conversationId: workCid, fromCoordinatorSession: true },
        { action: 'pause', reason: '  race   reason  ' },
      ),
      runSwarmManagementTool(
        platform.swarms,
        { botId, conversationId: workCid, fromCoordinatorSession: true },
        { action: 'pause', reason: '  race   reason  ' },
      ),
    ]);
    for (const result of results) assert.equal(Boolean(result.isError), false, result.text);
    const notes = (await notesOf(dm)).filter((n) => n.swarmNotice?.event === 'paused');
    assert.equal(notes.length, 1, '并发暂停只发一条 DM 通知');
    assert.equal(notes[0]!.swarmNotice.pauseReason, 'race reason');
    assert.equal(platform.swarms.getSwarm(swarmId)!.pauseReason, 'race reason');
    const again = await platform.swarms.pauseSwarm(swarmId, 'other');
    assert.equal(again.ok, true);
    assert.equal(again.changed, false, '幂等暂停不报告跃迁');
  }

  {
    const { botId, dm, swarmId } = await createSwarm('PauseClip');
    const workCid = await platform.swarms.ensureCoordinatorWorkConversation(swarmId);
    const longReason = `  line1\n\n  line2   ${'x'.repeat(400)}  `;
    const clipped = await runSwarmManagementTool(
      platform.swarms,
      { botId, conversationId: workCid, fromCoordinatorSession: true },
      { action: 'pause', reason: longReason },
    );
    assert.equal(Boolean(clipped.isError), false, clipped.text);
    const reason = platform.swarms.getSwarm(swarmId)!.pauseReason;
    assert.ok(reason.startsWith('line1 line2 '), reason);
    assert.doesNotMatch(reason, /\n/);
    assert.ok(Array.from(reason).length <= 301, '裁剪为 300 字符 + 省略号');
    const pausedNote = (await notesOf(dm)).find((n) => n.swarmNotice?.event === 'paused');
    assert.equal(pausedNote?.swarmNotice.pauseReason, reason);
  }
});

test('协调者运行摘要：queued/cancelled wake 不掩盖最近 failed', async () => {
  const { swarmId } = await createSwarm('WakeSummary');
  await platform.swarms.ensureCoordinatorWorkConversation(swarmId);
  seedWake(swarmId, 'coordinator', `wk_sum_fail_${swarmId}`, 'fail board');
  const failed = await runTurn({
    swarmId,
    wakeId: `wk_sum_fail_${swarmId}`,
    memberName: 'coordinator',
    behavior: 'unanswered',
  });
  assert.equal(failed.terminal.outcome.result.status, 'failed');
  assert.equal(platform.swarms.getSwarm(swarmId)!.coordinatorStatus, 'failed');

  const now = Date.now() + 1000;
  const msg = appendSwarmMessageTx(platform.db.db, {
    swarmId,
    author: 'user',
    kind: 'user_note',
    mentions: ['coordinator'],
    body: 'queued after failure',
    now,
  }).message;
  const queuedWakeId = `wk_sum_queued_${swarmId}`;
  enqueueOrCoalesceSwarmWakeTx(platform.db.db, {
    id: queuedWakeId,
    swarmId,
    memberName: 'coordinator',
    fromSeq: msg.seq,
    toSeq: msg.seq,
    now,
  });
  assert.equal(platform.swarms.getSwarm(swarmId)!.coordinatorStatus, 'failed', 'queued wake 不掩盖 failed');

  settleSwarmWake(platform.db.db, queuedWakeId, 'cancelled', now + 1000, 'cancelled');
  assert.equal(platform.swarms.getSwarm(swarmId)!.coordinatorStatus, 'failed', 'cancelled wake 不掩盖 failed');
  assert.equal(
    platform.swarms.getSwarm(swarmId)!.coordinatorWakeCount,
    1,
    'queued -> cancelled (never started) wake must not increment coordinatorWakeCount',
  );
});

test('P1-1: 5 newly blocked coordinator tool families + skill_promote refused in swc:/sw: and omitted from capability/ACP lists', async () => {
  const { allowedToolsForKind } = await import('../src/runtime/acp-platform-bridge/formatting.js');
  const { createPlatformPlugin } = await import('../src/plugins/platform.js');
  const { createExtensionsMgmtPlugin } = await import('../src/plugins/extensions-mgmt.js');
  const { createAcpPlugin } = await import('../src/plugins/acp.js');
  const { createFollowUpPlugin } = await import('../src/plugins/followup.js');
  const { createSkillsPlugin } = await import('../src/plugins/skills.js');
  const {
    SWARM_COORDINATOR_ACP_REFUSAL,
    SWARM_COORDINATOR_EXT_REFUSAL,
    SWARM_COORDINATOR_FOLLOWUP_REFUSAL,
    SWARM_COORDINATOR_PLATFORM_REFUSAL,
    SWARM_SKILL_PROMOTE_REFUSAL,
  } = await import('../src/runtime/session-kind.js');

  const { botId, swarmId } = await createSwarm('P1Guards');
  const workCid = await platform.swarms.ensureCoordinatorWorkConversation(swarmId);
  const added = await platform.swarms.addMembers({ swarmId, name: 'w1', brief: 'check skill_promote' });
  assert.equal(added.ok, true, added.message);
  const memberCid = added.members![0]!.conversationId;

  // 1) Every blocked tool is omitted from SWARM_COORDINATOR_CAPABILITY_VIEW and ACP allowedToolsForKind.
  const acpAllowed = allowedToolsForKind('swarm_coordinator');
  for (const name of SWARM_COORDINATOR_BLOCKED_TOOLS) {
    assert.equal(SWARM_COORDINATOR_CAPABILITY_VIEW.omit?.has(name), true, `${name} must be omitted from capability view`);
    assert.equal(acpAllowed.has(name), false, `${name} must be omitted from ACP swarm_coordinator allowlist`);
  }

  // 2) Runtime guards reject the 5 newly blocked families in swc: (and skill_promote in both sw: & swc:).
  const apiFor = (cid: string) => ({
    conversationId: cid,
    snapshot: async (_doc: unknown, id: string) => {
      if (id === workCid) return { kind: 'task', botId, taskId: `swc:${swarmId}` };
      if (id === memberCid) return { kind: 'task', botId, taskId: `sw:${swarmId}:w1` };
      return undefined;
    },
  });
  const fakeServices = {
    getExtensionAuthoring: () => { throw new Error('must not be reached'); },
    promoteSkill: () => { throw new Error('must not be reached'); },
    whoIs: async () => ({ bot: { id: botId } }),
  } as any;

  const platformTool = createPlatformPlugin(fakeServices).tools!.find((t: any) => t.name === 'platform')!;
  const pRes = await platformTool.execute({ action: 'bots.list' }, apiFor(workCid) as any, {} as any);
  assert.equal(pRes.isError, true);
  assert.equal((pRes.output[0] as any).text, SWARM_COORDINATOR_PLATFORM_REFUSAL);

  const extTools = createExtensionsMgmtPlugin(fakeServices).tools!;
  for (const name of ['ext_inspect', 'ext_save', 'ext_test', 'ext_apply', 'ext_manage']) {
    const tool = extTools.find((t: any) => t.name === name)!;
    const res = await tool.execute({ id: 'demo' }, apiFor(workCid) as any, {} as any);
    assert.equal(res.isError, true, `${name} must be blocked in swc:`);
    assert.equal((res.output[0] as any).text, SWARM_COORDINATOR_EXT_REFUSAL);
  }

  const acpRunTool = createAcpPlugin(fakeServices).tools!.find((t: any) => t.name === 'acp_run')!;
  const acpRes = await acpRunTool.execute({ agent: 'codex', prompt: 'hi' }, apiFor(workCid) as any, {} as any);
  assert.equal(acpRes.isError, true);
  assert.equal((acpRes.output[0] as any).text, SWARM_COORDINATOR_ACP_REFUSAL);

  const followTools = createFollowUpPlugin(fakeServices).tools!;
  for (const [name, args] of [
    ['followup_set', { reason: 'later', delaySec: 60 }],
    ['followup_cancel', { id: 'fu_1' }],
    ['followup_list', {}],
  ] as const) {
    const tool = followTools.find((t: any) => t.name === name)!;
    const res = await tool.execute(args as any, apiFor(workCid) as any, {} as any);
    assert.equal(res.isError, true, `${name} must be blocked in swc:`);
    assert.equal((res.output[0] as any).text, SWARM_COORDINATOR_FOLLOWUP_REFUSAL);
  }

  const skillPromoteTool = createSkillsPlugin(fakeServices).tools!.find((t: any) => t.name === 'skill_promote')!;
  for (const cid of [workCid, memberCid]) {
    const res = await skillPromoteTool.execute({ name: 'demo' }, apiFor(cid) as any, {} as any);
    assert.equal(res.isError, true, `skill_promote must be blocked in ${cid}`);
    assert.equal((res.output[0] as any).text, SWARM_SKILL_PROMOTE_REFUSAL);
  }
});

test('Followup Commit 2: deliverSwarmDmNotice wakes native/ACP DM on swc close, falls back on submit error, and skips wake on manual UI close', async () => {
  const { deliverSwarmDmNotice } = await import('../src/runtime/swarm/dm-receipt.js');
  const { closeSwarmControl } = await import('../src/runtime/swarm/service-close.js');
  const { SwarmRouter } = await import('../src/runtime/swarm/router.js');
  const { SwarmStallMonitor } = await import('../src/runtime/swarm/monitor.js');
  const { EventBus } = await import('../src/runtime/events.js');
  const { setSwarmCoordinatorWorkConversation } = await import('../src/db/swarms.js');

  const submitted: Array<Record<string, unknown>> = [];
  const acpReceipts: Array<Record<string, unknown>> = [];
  let failInput = false;
  let existingSubmission = false;

  const makeFakeHarness = () => ({
    async conversation() {
      return {
        async submit(payload: Record<string, unknown>) {
          if (payload.type === 'input' && failInput) throw new Error('no model configured');
          submitted.push(payload);
          return { id: submitted.length };
        },
      };
    },
    async commit(fn: any) {
      return await fn({
        submissionByRequest: async () => (existingSubmission ? { entry: 99 } : undefined),
      });
    },
  });

  // 1) Native close from swc: (excludeMember: 'coordinator') submits type: 'input' followUp wake.
  const nativeBot = platform.store.createBot({ name: 'CloseReceiptNative', model });
  const nativeDm = String((await platform.ensureDmThread(nativeBot.id)).id);
  const c1 = await platform.swarms.createSwarm({
    botId: nativeBot.id,
    conversationId: nativeDm,
    title: 'NativeReceipt',
    goal: 'wake main bot',
    skipKickoff: true,
  });
  assert.equal(c1.ok, true);
  if (!c1.ok) return;
  setSwarmCoordinatorWorkConversation(platform.db.db, c1.swarm.id, `swc:${c1.swarm.id}`, Date.now());
  const depsNative = {
    db: platform.db,
    store: platform.store,
    events: new EventBus(),
    harness: () => makeFakeHarness() as any,
    threads: () => platform.threadService,
    deliverAcpReceipt: async (inp: any) => { acpReceipts.push(inp); },
  };
  const router1 = new SwarmRouter(
    { db: platform.db, events: depsNative.events, harness: depsNative.harness },
    async () => '1',
  );
  const mon1 = new SwarmStallMonitor({ db: platform.db, notifyCoordinatorStall: async () => {} });
  await closeSwarmControl(
    { deps: depsNative, router: router1, monitor: mon1, now: () => Date.now() },
    { swarmId: c1.swarm.id, outcome: 'completed', summary: 'all done', excludeMember: 'coordinator' },
  );
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0]!.type, 'input');
  assert.equal(submitted[0]!.whenBusy, 'followUp');
  assert.match(String(submitted[0]!.content), /<event kind="swarm_closed"/);
  assert.match(String(submitted[0]!.content), /all done/);
  assert.equal(acpReceipts.length, 0);

  // 2) Manual UI close (no excludeMember) and explicit wakeDm: false stay write-only (no DM wake).
  submitted.length = 0;
  const c2 = await platform.swarms.createSwarm({
    botId: nativeBot.id,
    conversationId: nativeDm,
    title: 'ManualClose',
    goal: 'no wake',
    skipKickoff: true,
  });
  assert.equal(c2.ok, true);
  if (!c2.ok) return;
  setSwarmCoordinatorWorkConversation(platform.db.db, c2.swarm.id, `swc:${c2.swarm.id}`, Date.now());
  await closeSwarmControl(
    { deps: depsNative, router: router1, monitor: mon1, now: () => Date.now() },
    { swarmId: c2.swarm.id, outcome: 'cancelled', summary: 'manual stop' },
  );
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0]!.type, 'write');

  submitted.length = 0;
  const c2b = await platform.swarms.createSwarm({
    botId: nativeBot.id,
    conversationId: nativeDm,
    title: 'ExplicitNoWake',
    goal: 'explicit wakeDm false',
    skipKickoff: true,
  });
  assert.equal(c2b.ok, true);
  if (!c2b.ok) return;
  setSwarmCoordinatorWorkConversation(platform.db.db, c2b.swarm.id, `swc:${c2b.swarm.id}`, Date.now());
  await closeSwarmControl(
    { deps: depsNative, router: router1, monitor: mon1, now: () => Date.now() },
    { swarmId: c2b.swarm.id, outcome: 'completed', summary: 'dm closed', excludeMember: 'coordinator', wakeDm: false },
  );
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0]!.type, 'write');

  // 2c) runSwarmManagementTool keeps excludeMember='coordinator' for both DM and swc: self-close,
  //     and forwards wakeDm=false from DM vs wakeDm=true from swc:.
  const recordedCloseArgs: Array<Record<string, unknown>> = [];
  const fakeSwarmsForTool = {
    getActiveSwarm: () => ({ id: 'sw_tool_close', botId: nativeBot.id, title: 'ToolClose', status: 'active' }),
    closeSwarm: async (inp: Record<string, unknown>) => {
      recordedCloseArgs.push(inp);
      return { ok: true, message: 'closed' };
    },
  } as any;
  await runSwarmManagementTool(
    fakeSwarmsForTool,
    { botId: nativeBot.id, conversationId: nativeDm, fromCoordinatorSession: false },
    { action: 'close', outcome: 'completed', summary: 'from dm' },
  );
  await runSwarmManagementTool(
    fakeSwarmsForTool,
    { botId: nativeBot.id, conversationId: `swc:sw_tool_close`, fromCoordinatorSession: true },
    { action: 'close', outcome: 'completed', summary: 'from swc' },
  );
  assert.equal(recordedCloseArgs.length, 2);
  assert.equal(recordedCloseArgs[0]!.excludeMember, 'coordinator');
  assert.equal(recordedCloseArgs[0]!.wakeDm, false);
  assert.equal(recordedCloseArgs[1]!.excludeMember, 'coordinator');
  assert.equal(recordedCloseArgs[1]!.wakeDm, true);

  // 3) Native submit('input') failure falls back cleanly to type: 'write'.
  submitted.length = 0;
  failInput = true;
  await deliverSwarmDmNotice({
    deps: depsNative,
    botId: nativeBot.id,
    dmConversationId: nativeDm,
    text: 'fallback note',
    at: Date.now(),
    requestId: 'swarm:fb:closed-notice',
    wakePrompt: 'wake me',
    swarmNotice: { swarmId: 'sw_fb', event: 'closed', outcome: 'completed' },
  });
  failInput = false;
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0]!.type, 'write');

  // 4) ACP bot writes app.note once and triggers deliverAcpReceipt only when not already written.
  submitted.length = 0;
  const acpBot = platform.store.createBot({ name: 'CloseReceiptAcp', acpAgentId: 'codex' });
  const acpDm = String((await platform.ensureDmThread(acpBot.id)).id);
  await deliverSwarmDmNotice({
    deps: depsNative,
    botId: acpBot.id,
    dmConversationId: acpDm,
    text: 'acp closed',
    at: Date.now(),
    requestId: 'swarm:acp1:closed-notice',
    wakePrompt: 'acp summary prompt',
    swarmNotice: { swarmId: 'sw_acp1', event: 'closed', outcome: 'completed' },
  });
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0]!.type, 'write');
  assert.equal(acpReceipts.length, 1);
  assert.equal(acpReceipts[0]!.modelPrompt, 'acp summary prompt');

  existingSubmission = true;
  await deliverSwarmDmNotice({
    deps: depsNative,
    botId: acpBot.id,
    dmConversationId: acpDm,
    text: 'acp closed dup',
    at: Date.now(),
    requestId: 'swarm:acp1:closed-notice',
    wakePrompt: 'acp summary prompt',
    swarmNotice: { swarmId: 'sw_acp1', event: 'closed', outcome: 'completed' },
  });
  assert.equal(acpReceipts.length, 1, 'idempotent ACP receipt must not enqueue twice');
});

test('PR946 review: T1 service.checkStalls wires escalateSwarmStallToDm, B4 close phase1 handles throws without stranding closing, A2/V3 sanitizes close/fail notices', async () => {
  const { closeSwarmControl } = await import('../src/runtime/swarm/service-close.js');
  const { notifyWakeFailure } = await import('../src/runtime/swarm/router-notices.js');
  const { SwarmStallMonitor } = await import('../src/runtime/swarm/monitor.js');
  const { setSwarmCoordinatorWorkConversation } = await import('../src/db/swarms.js');

  // T1 wiring: SwarmService.checkStalls -> service.ts escalateStallToDm -> escalateSwarmStallToDm -> DM app.note.
  let clock = Date.now();
  const { bot: monBot, dm: monDm } = await createBotDm('StallWire');
  const svc = new SwarmService({
    db: platform.db,
    store: platform.store,
    events: platform.events,
    harness: () => platform.harnessInstance,
    threads: () => (platform as any).threads,
    now: () => clock,
    stallTimeoutMs: 1_000,
    disableStallMonitor: true,
  });
  const createdMon = await platform.swarms.createSwarm({
    botId: monBot.id,
    conversationId: monDm,
    title: 'WireStall\nTitle',
    goal: 'verify service.ts escalateStallToDm wiring',
    skipKickoff: true,
  });
  assert.equal(createdMon.ok, true, createdMon.ok ? '' : createdMon.message);
  platform.db.db.prepare('UPDATE swarms SET created_at = ?, updated_at = ? WHERE id = ?').run(clock, clock, createdMon.swarm.id);
  if (!createdMon.ok) throw new Error(createdMon.message);
  setSwarmCoordinatorWorkConversation(platform.db.db, createdMon.swarm.id, `swc:${createdMon.swarm.id}`, clock);
  clock += 1_500;
  await svc.checkStalls(); // Tier 1 board reminder
  clock += 1_500;
  await svc.checkStalls(); // Tier 2 DM escalation via escalateSwarmStallToDm
  const stalledNotes = (await notesOf(monDm)).filter((n) => n.swarmNotice?.event === 'stalled');
  assert.equal(stalledNotes.length, 1);
  assert.equal(stalledNotes[0]!.swarmNotice.swarmId, createdMon.swarm.id);
  assert.equal(stalledNotes[0]!.swarmNotice.hasWorkSession, true);
  assert.doesNotMatch(stalledNotes[0]!.text, /\n/);
  // Simulate restart: a fresh SwarmService checkStalls must hit the same requestId and NOT write a duplicate stalled note.
  const svc2 = new SwarmService({
    db: platform.db,
    store: platform.store,
    events: platform.events,
    harness: () => platform.harnessInstance,
    threads: () => (platform as any).threads,
    now: () => clock + 5_000,
    stallTimeoutMs: 1_000,
    disableStallMonitor: true,
  });
  clock += 5_000;
  await svc2.checkStalls();
  assert.equal((await notesOf(monDm)).filter((n) => n.swarmNotice?.event === 'stalled').length, 1, 'restart must not duplicate stalled DM note');
  svc.stop();
  svc2.stop();

  // A2/V3: router-notices coordinator_failed uses safeTitle and sanitized summary.
  const { dm: failDm, swarmId: failSwarmId } = await createSwarm('FailSanitize');
  platform.db.db.prepare('UPDATE swarms SET title = ? WHERE id = ?').run('Fail\nTitle\v\u0085X', failSwarmId);
  setSwarmCoordinatorWorkConversation(platform.db.db, failSwarmId, `swc:${failSwarmId}`, Date.now());
  await notifyWakeFailure(
    {
      db: platform.db,
      now: () => Date.now(),
      publishEvent: () => {},
      coordinatorDeliveredSeq: () => 0,
      enqueueWake: () => {},
      harness: () => platform.harnessInstance,
    },
    failSwarmId,
    'coordinator',
    'err\nline2\v\f\u0085end',
    { dedicatedCoordinator: true },
  );
  const failNotes = (await notesOf(failDm)).filter((n) => n.swarmNotice?.event === 'coordinator_failed');
  assert.equal(failNotes.length, 1);
  assert.ok(failNotes[0]!.text.includes('Swarm「Fail Title X」'));
  assert.doesNotMatch(failNotes[0]!.text, /[\r\n\v\f\u0085]/);
  assert.doesNotMatch(failNotes[0]!.swarmNotice.summary, /[\r\n\v\f\u0085]/);

  // A2/V3: service-close DM notice text uses safeTitle.
  const { dm: closeDm, swarmId: closeSwarmId } = await createSwarm('CloseSanitize');
  platform.db.db.prepare('UPDATE swarms SET title = ? WHERE id = ?').run('Close\nTitle\v\u0085Y', closeSwarmId);
  const closed = await platform.swarms.closeSwarm({ swarmId: closeSwarmId, outcome: 'completed', summary: 'done' });
  assert.equal(closed.ok, true);
  const closeNotes = (await notesOf(closeDm)).filter((n) => n.swarmNotice?.event === 'closed');
  assert.equal(closeNotes.length, 1);
  assert.ok(closeNotes[0]!.text.includes('Swarm「Close Title Y」'));
  assert.doesNotMatch(closeNotes[0]!.text, /[\r\n\v\f\u0085]/);

  // B4a: releaseApprovals throwing in phase1 logs and still completes close (never stranded in closing).
  const { swarmId: b4aId, botId: b4aBotId } = await createSwarm('B4ReleaseThrow');
  insertSwarmMemberRow(platform.db.db, {
    swarmId: b4aId,
    name: 'm1',
    botId: b4aBotId,
    conversationId: `sw:${b4aId}:m1`,
    role: 'worker',
    now: Date.now(),
  });
  const b4aRes = await closeSwarmControl(
    {
      deps: {
        db: platform.db,
        store: platform.store,
        events: platform.events,
        harness: () => platform.harnessInstance,
        threads: () => (platform as any).threads,
        releaseApprovals: () => { throw new Error('approval release boom'); },
      },
      router: (platform.swarms as any).router,
      monitor: new SwarmStallMonitor({ db: platform.db, notifyCoordinatorStall: async () => {} }),
      now: () => Date.now(),
    },
    { swarmId: b4aId, outcome: 'completed', notifyDm: false },
  );
  assert.equal(b4aRes.ok, true);
  assert.equal(getSwarmRow(platform.db.db, b4aId)?.status, 'completed');

  // B4b: unexpected error in phase1 rolls back closing -> prevStatus (paused) and executes any collected runtime aborts.
  const { swarmId: b4bId } = await createSwarm('B4Rollback');
  await platform.swarms.pauseSwarm(b4bId, 'user_paused');
  let executedAbortPlan = 0;
  const fakeRouter = Object.create((platform.swarms as any).router);
  fakeRouter.collectRunningWakeAbortsForMember = () => {
    throw new Error('phase1 db boom');
  };
  fakeRouter.executeRuntimeAbortPlan = async () => {
    executedAbortPlan += 1;
  };
  await assert.rejects(
    () =>
      closeSwarmControl(
        {
          deps: {
            db: platform.db,
            store: platform.store,
            events: platform.events,
            harness: () => platform.harnessInstance,
            threads: () => (platform as any).threads,
          },
          router: fakeRouter,
          monitor: new SwarmStallMonitor({ db: platform.db, notifyCoordinatorStall: async () => {} }),
          now: () => Date.now(),
        },
        { swarmId: b4bId, outcome: 'cancelled', notifyDm: false },
      ),
    /phase1 db boom/,
  );
  const rolledBack = getSwarmRow(platform.db.db, b4bId);
  assert.equal(rolledBack?.status, 'paused', 'phase1 failure must roll back closing to previous paused status');
  assert.equal(rolledBack?.pauseReason, 'user_paused');
  assert.equal(executedAbortPlan, 0);
  // Subsequent real close succeeds immediately (not stuck in closing).
  const retryClose = await platform.swarms.closeSwarm({ swarmId: b4bId, outcome: 'cancelled', notifyDm: false });
  assert.equal(retryClose.ok, true);
  assert.equal(getSwarmRow(platform.db.db, b4bId)?.status, 'cancelled');
});

test('issue #1050: counts swcoord and swarm decision cards in DM snapshot, views, and live updated events', async () => {
  const { writePauseDecisionCard } = await import('../src/runtime/swarm/router-notices.js');
  const { botId, dm, swarmId } = await createSwarm('DecisionCount1050', noModel);
  const workCid = await platform.swarms.ensureCoordinatorWorkConversation(swarmId);
  const coordWorkId = `${SWARM_COORDINATOR_DECISION_WORK_PREFIX}${swarmId}`;

  const updatedEvents: Array<{ kind: string; swarm: any }> = [];
  const off = platform.events.subscribe((ev) => {
    if (ev.type === 'swarm' && ev.data.swarmId === swarmId && ev.data.kind === 'updated') {
      updatedEvents.push({ kind: ev.data.kind, swarm: ev.data.swarm });
    }
  });

  try {
    // Seed initial DM snapshot with 0 open decision cards.
    const initialSnap = platform.swarms.activeDmAntiSplitBrainNote(dm);
    assert.match(initialSnap, /\[进展快照\]/);
    assert.equal(initialSnap.includes('未回答决定卡'), false);
    assert.equal(platform.swarms.getSwarm(swarmId)?.openDecisionCount, undefined);
    assert.equal((platform.swarms as any).router.viewOf(swarmId)?.openDecisionCount, undefined);

    // 1) Hang coordinator decision card via real report_to_user path.
    updatedEvents.length = 0;
    const coordCard = await platform.reportToUser({
      fromBotId: botId,
      conversationId: workCid,
      text: 'Choose release mode',
      kind: 'decision',
      options: [
        { label: 'Canary', description: 'Gradual rollout', recommended: true },
        { label: 'Full', description: 'All at once' },
      ],
    });
    assert.equal(coordCard.ok, true, coordCard.message);
    assert.equal(platform.swarms.getSwarm(swarmId)?.openDecisionCount, 1);
    assert.equal((platform.swarms as any).router.viewOf(swarmId)?.openDecisionCount, 1);
    assert.equal(updatedEvents.at(-1)?.swarm.openDecisionCount, 1, 'hanging swcoord card must emit updated event with count 1');

    const afterCoordSnap = platform.swarms.activeDmAntiSplitBrainNote(dm);
    assert.match(afterCoordSnap, /\[进展快照\]/, 'signature must change when swcoord card opens');
    assert.match(afterCoordSnap, /未回答决定卡：1 张/);

    // 2) Also pause swarm and hang auto-pause card (swarm:<id>) -> total 2 open decision cards.
    await platform.swarms.pauseSwarm(swarmId, 'auto_wake_limit');
    updatedEvents.length = 0;
    await writePauseDecisionCard(
      { db: platform.db, harness: () => platform.harnessInstance },
      swarmId,
      dm,
      'auto_wake_limit',
      Date.now(),
      () => (platform.swarms as any).router.publishEvent(swarmId, 'updated'),
    );
    assert.equal(platform.swarms.getSwarm(swarmId)?.openDecisionCount, 2);
    assert.equal((platform.swarms as any).router.viewOf(swarmId)?.openDecisionCount, 2);
    assert.equal(updatedEvents.at(-1)?.swarm.openDecisionCount, 2, 'hanging swarm pause card must emit updated event with count 2');

    const bothSnap = platform.swarms.activeDmAntiSplitBrainNote(dm);
    assert.match(bothSnap, /\[进展快照\]/);
    assert.match(bothSnap, /未回答决定卡：2 张/);

    // 3) Answer coordinator decision card -> drops from 2 to 1 and resends snapshot.
    updatedEvents.length = 0;
    const answered = await postDecision(coordWorkId, coordCard.progressId!, { optionId: 'o1' });
    assert.equal(answered.status, 200);
    assert.equal(platform.swarms.getSwarm(swarmId)?.openDecisionCount, 1);
    assert.equal((platform.swarms as any).router.viewOf(swarmId)?.openDecisionCount, 1);
    assert.equal(updatedEvents.at(-1)?.swarm.openDecisionCount, 1, 'answering swcoord card must emit updated event with count 1');

    const afterAnswerSnap = platform.swarms.activeDmAntiSplitBrainNote(dm);
    assert.match(afterAnswerSnap, /\[进展快照\]/, 'signature must change when swcoord card is answered');
    assert.match(afterAnswerSnap, /未回答决定卡：1 张/);

    // 4) Resume swarm (closes swarm: pause card) -> drops to 0 / omitted and resends snapshot.
    updatedEvents.length = 0;
    const resumed = await platform.swarms.resumeSwarm(swarmId, { resetBudget: true });
    assert.equal(resumed.ok, true);
    assert.equal(platform.swarms.getSwarm(swarmId)?.openDecisionCount, undefined);
    assert.equal((platform.swarms as any).router.viewOf(swarmId)?.openDecisionCount, undefined);
    assert.ok(updatedEvents.length > 0, 'resuming and closing pause card must emit updated event');
    assert.equal(updatedEvents.at(-1)?.swarm.openDecisionCount, undefined);

    const afterResumeSnap = platform.swarms.activeDmAntiSplitBrainNote(dm);
    assert.match(afterResumeSnap, /\[进展快照\]/);
    assert.equal(afterResumeSnap.includes('未回答决定卡'), false);

    // 5) Hang another swcoord card and close swarm terminally -> openDecisionCount must be omitted (0).
    const coordCard2 = await platform.reportToUser({
      fromBotId: botId,
      conversationId: workCid,
      text: 'Second decision before close',
      kind: 'decision',
      options: [
        { label: 'Option A' },
        { label: 'Option B' },
      ],
    });
    assert.equal(coordCard2.ok, true);
    assert.equal(platform.swarms.getSwarm(swarmId)?.openDecisionCount, 1);

    updatedEvents.length = 0;
    const closed = await platform.swarms.closeSwarm({ swarmId, outcome: 'completed', notifyDm: false });
    assert.equal(closed.ok, true);
    assert.equal(platform.swarms.getSwarm(swarmId)?.openDecisionCount, undefined);
    assert.equal((platform.swarms as any).router.viewOf(swarmId)?.openDecisionCount, undefined);
    assert.equal(updatedEvents.at(-1)?.swarm.openDecisionCount, undefined);
  } finally {
    off();
  }
});
