import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { Hono } from 'hono';
import './helpers/hermetic-models.js';
import { importWeb } from './helpers/web.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-acp-live-fu-'));
const home = path.join(root, 'home');
const data = path.join(root, 'data');
fs.mkdirSync(home, { recursive: true });
fs.mkdirSync(data, { recursive: true, mode: 0o700 });
fs.mkdirSync(path.join(home, '.pi', 'agent'), { recursive: true });
fs.writeFileSync(path.join(home, '.pi', 'agent', 'models.json'), JSON.stringify({ providers: {} }));

process.env.HOME = home;
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';
delete process.env.PI_BOT_PASSWORD;

const AGENT_ID = 'mock-acp-live-fu';
const acpConfigPath = path.join(data, 'acp.json');
process.env.PI_ACP_CONFIG_PATH = acpConfigPath;

const { saveAcpConfig } = await import('../src/domain/acp-config.js');
const { conversationIdOf } = await import('../src/domain/conversation-id.js');
const { AppTodos } = await import('../src/domain/docs.js');
const { globalAcpManager } = await import('../src/runtime/acp-manager.js');
const { Platform } = await import('../src/runtime/platform.js');
const { registerEvents } = await import('../src/routes/events.js');
const { createLiveView } = await import('../src/runtime/live-view.js');
const { toBackgroundJobView } = await import('../src/runtime/background-jobs/types.js');

const { handleSnapshot, handleLive, handleFollowup, handleBgJob } = await importWeb<{
  handleSnapshot: (e: { data: string }, ctx: any, scope: { es: unknown }) => void;
  handleLive: (e: { data: string }, ctx: any, scope: { es: unknown }) => void;
  handleFollowup: (e: { data: string }, ctx: any, scope: { es: unknown }) => void;
  handleBgJob: (e: { data: string }, ctx: any, scope: { es: unknown }) => void;
}>('app/events/transcriptHandlers');

const { mergeLiveState } = await importWeb<{
  mergeLiveState: (prev: any, data: any) => any;
}>('app/appEventHelpers');

const { setLiveState } = await importWeb<{
  setLiveState: (next: unknown) => void;
}>('app/appStore');

const { store } = await importWeb<{
  store: { get: () => { threads: { conversationId: string | null; live: any } } };
}>('store/state');

const { actions } = await importWeb<{
  actions: { threads: (fn: (prev: any) => any) => void };
}>('store/state');

saveAcpConfig(
  {
    acpAgents: {
      [AGENT_ID]: {
        name: 'Mock ACP Live FollowUps',
        command: 'node',
        args: ['-e', 'process.exit(0)'],
        permissionMode: 'follow_policy',
      },
    },
  },
  acpConfigPath,
);

const origRunPrompt = globalAcpManager.runPrompt.bind(globalAcpManager);
const origSteerSession = globalAcpManager.steerSession.bind(globalAcpManager);
const origEvictSession = globalAcpManager.evictSession.bind(globalAcpManager);

after(() => {
  globalAcpManager.runPrompt = origRunPrompt;
  globalAcpManager.steerSession = origSteerSession;
  globalAcpManager.evictSession = origEvictSession;
  setLiveState(null);
  fs.rmSync(root, { recursive: true, force: true });
});

function createLatch() {
  let release!: () => void;
  const promise = new Promise<void>((r) => {
    release = r;
  });
  return { promise, release };
}

async function waitFor(predicate: () => boolean | Promise<boolean>, label: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 15));
  }
}

interface ParsedSseEvent {
  event: string;
  data: string;
}

function createSseReader(response: Response) {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const queue: ParsedSseEvent[] = [];

  const pump = async (): Promise<ParsedSseEvent | null> => {
    while (queue.length === 0) {
      const { value, done } = await reader.read();
      if (done) return null;
      buffer += decoder.decode(value, { stream: true });
      for (;;) {
        const idx = buffer.indexOf('\n\n');
        if (idx < 0) break;
        const block = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        let event = 'message';
        const dataLines: string[] = [];
        for (const line of block.split('\n')) {
          if (line.startsWith('event:')) event = line.slice(6).trim();
          else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
        }
        if (dataLines.length > 0) queue.push({ event, data: dataLines.join('\n') });
      }
    }
    return queue.shift() ?? null;
  };

  const readUntil = async (predicate: (ev: ParsedSseEvent) => boolean, label: string, timeoutMs = 5_000) => {
    const deadline = Date.now() + timeoutMs;
    const seen: ParsedSseEvent[] = [];
    while (Date.now() < deadline) {
      const next = await Promise.race([
        pump(),
        new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), Math.max(20, deadline - Date.now()))),
      ]);
      if (next === 'timeout' || next === null) break;
      seen.push(next);
      if (predicate(next)) return { match: next, seen };
    }
    throw new Error(`timed out waiting for SSE ${label}; saw: ${seen.map((s) => s.event).join(',')}`);
  };

  return {
    readUntil,
    close: async () => {
      await reader.cancel().catch(() => {});
    },
  };
}

function makeFrontendCtx(conversationId: string) {
  const es = {};
  actions.threads((prev) => ({
    ...prev,
    conversationId,
    entries: [],
    truncated: false,
    entriesCursor: null,
    topicSeq: null,
    live: null,
  }));
  const ctx = {
    conversationId,
    live: { disposed: false, currentEs: es },
    sseLiveRef: { current: null as string | null },
    touchActivity: () => {},
  };
  return { ctx, scope: { es } };
}

function applyFrontendEvent(ev: ParsedSseEvent, ctx: any, scope: { es: unknown }): void {
  if (ev.event === 'snapshot') handleSnapshot({ data: ev.data }, ctx, scope);
  else if (ev.event === 'live') handleLive({ data: ev.data }, ctx, scope);
  else if (ev.event === 'followup') handleFollowup({ data: ev.data }, ctx, scope);
  else if (ev.event === 'bg_job') handleBgJob({ data: ev.data }, ctx, scope);
}

test('ACP 运行中提醒/待办/后台任务跨流式帧、空闲帧、取消/触发/清空与切会话/SSE 重连均一致', async () => {
  const turns = new Map<
    string,
    {
      started: ReturnType<typeof createLatch>;
      gate: ReturnType<typeof createLatch>;
      emit?: (ev: any) => void;
    }
  >();

  globalAcpManager.evictSession = async () => {};
  globalAcpManager.steerSession = async () => false;
  globalAcpManager.runPrompt = async (options) => {
    const key = options.sessionScope ?? '';
    const slot = turns.get(key);
    options.onSessionId?.(`sid-${key}`);
    if (slot) {
      slot.emit = options.onUpdate;
      slot.started.release();
      await slot.gate.promise;
    }
    return { text: 'done', sessionId: `sid-${key}`, stopReason: 'end_turn' };
  };

  const platform = new Platform();
  await platform.start();
  const app = new Hono();
  registerEvents(app, platform);

  const followUpsSvc = (platform as unknown as { followUps: any }).followUps;
  const conversations = (platform as unknown as { conversations: any }).conversations;
  let followUpRefreshCalls = 0;
  const origDbListFollowUps = platform.db.listFollowUps.bind(platform.db);

  const botA = platform.store.createBot({ id: 'acp-live-a', name: 'ACP-A', acpAgentId: AGENT_ID });
  const botB = platform.store.createBot({ id: 'acp-live-b', name: 'ACP-B', acpAgentId: AGENT_ID });
  const convA = String((await platform.ensureDmThread(botA.id)).id);
  const convB = String((await platform.ensureDmThread(botB.id)).id);

  platform.db.listFollowUps = ((opts: any) => {
    if (opts?.conversationId === convA && opts?.status === 'pending') followUpRefreshCalls += 1;
    return origDbListFollowUps(opts);
  }) as typeof platform.db.listFollowUps;

  // Set up active turns for A and B
  const turnA = { started: createLatch(), gate: createLatch(), emit: undefined as any };
  const turnA2 = { started: createLatch(), gate: createLatch(), emit: undefined as any };
  const turnB = { started: createLatch(), gate: createLatch(), emit: undefined as any };
  turns.set(convA, turnA);
  turns.set(convB, turnB);

  const acpFramesA: any[] = [];
  const fuEventsA: any[] = [];
  const bgEventsA: any[] = [];
  const unsubBus = platform.events.subscribe((ev) => {
    if (ev.type === 'followup' && ev.data.conversationId === convA) {
      fuEventsA.push(ev.data);
    }
    if (ev.type === 'bg_job' && ev.data.conversationId === convA) {
      bgEventsA.push(ev.data);
    }
  });

  const feA = makeFrontendCtx(convA);
  const unsubA = platform.subscribe(convA, {
    onEntries: () => {},
    onLive: (live) => {
      acpFramesA.push(live);
      handleLive({ data: JSON.stringify(live) }, feA.ctx, feA.scope);
    },
  });

  // Trigger follow-up/bg_job events through frontend as real SSE delivers them
  const unsubFeBus = platform.events.subscribe((ev) => {
    if (ev.type === 'followup' && ev.data.conversationId === convA) {
      handleFollowup({ data: JSON.stringify(ev.data) }, feA.ctx, feA.scope);
    }
    if (ev.type === 'bg_job' && ev.data.conversationId === convA) {
      handleBgJob({ data: JSON.stringify(ev.data) }, feA.ctx, feA.scope);
    }
  });

  let sseA: ReturnType<typeof createSseReader> | undefined;
  let sseB: ReturnType<typeof createSseReader> | undefined;
  let sseAReconnect: ReturnType<typeof createSseReader> | undefined;

  try {
    // 1. Start ACP turn on A
    await platform.sendUserMessage({ botId: botA.id, text: 'hold A', threadId: convA });
    await turnA.started.promise;
    await waitFor(() => acpFramesA.some((f) => f.running === true), 'initial ACP running frame on A');

    // Warm up followUps cache via one streaming frame before measuring steady-state DB queries
    turnA.emit?.({ type: 'text', text: 'w' });
    await waitFor(() => acpFramesA.some((f) => f.partial === 'w'), 'warmup frame on A');

    // Schedule follow-up while ACP turn A is running
    const fuRes = await followUpsSvc.scheduleFollowUp({
      botId: botA.id,
      conversationId: convA,
      reason: 'ACP 运行中提醒',
      delaySec: 600,
    });
    assert.equal(fuRes.ok, true);
    const fuId = fuRes.followUp.id;
    assert.equal(store.get().threads.live?.followUps?.length, 1);
    assert.equal(store.get().threads.live?.followUps?.[0]?.id, fuId);

    // Also write todos while ACP turn A is running -> commit-observer -> pushLive
    const convObjA = await platform.harnessInstance.conversation(conversationIdOf(convA), BACKGROUND_CONTEXT);
    assert.ok(convObjA);
    await platform.harnessInstance.commit(async (tx) => {
      const doc = await tx.doc(AppTodos, conversationIdOf(convA));
      doc.items = [{ id: 't1', text: '排查 live 帧', status: 'in_progress' }];
    }, BACKGROUND_CONTEXT);
    await waitFor(() => store.get().threads.live?.todos?.length === 1, 'todo appears during ACP run');

    // Also add a visible background job row and notify cache (simulating BackgroundJobService.emitChanged)
    const now = Date.now();
    const jobRow = platform.db.insertBackgroundJob({
      id: 'bg_acp_live_1',
      botId: botA.id,
      conversationId: convA,
      kind: 'shell',
      label: '后台构建',
      command: 'echo hi',
      envId: 'local',
      cwd: '/tmp',
      daemon: false,
      notifyOnExit: true,
      timeoutSec: 60,
      logPath: path.join(data, 'bg.log'),
      createdAt: now,
      startedAt: now,
    });
    const jobView = toBackgroundJobView(jobRow);
    conversations.noteBackgroundJobsChanged(convA, [jobView]);
    platform.events.publish({ type: 'bg_job', data: { botId: botA.id, conversationId: convA, jobs: [jobView] } });
    assert.equal(store.get().threads.live?.backgroundJobs?.[0]?.id, jobRow.id);

    // Push multiple streaming frames and assert 0 follow_ups SQLite queries per streaming frame
    const queriesBeforeStream = followUpRefreshCalls;
    const framesBeforeStream = acpFramesA.length;
    turnA.emit?.({ type: 'text', text: ' chunk1' });
    await waitFor(() => acpFramesA.length > framesBeforeStream, 'stream frame 1');
    const framesAfter1 = acpFramesA.length;
    turnA.emit?.({ type: 'text', text: ' chunk2' });
    await waitFor(() => acpFramesA.length > framesAfter1, 'stream frame 2');
    const framesAfter2 = acpFramesA.length;
    turnA.emit?.({ type: 'text', text: ' chunk3' });
    await waitFor(() => acpFramesA.length > framesAfter2, 'stream frame 3');

    assert.equal(
      followUpRefreshCalls - queriesBeforeStream,
      0,
      'streaming frames must serve followUps from cache with zero SQLite queries',
    );
    assert.equal(store.get().threads.live?.followUps?.[0]?.id, fuId, 'followUps survives streaming frames');
    assert.equal(store.get().threads.live?.todos?.[0]?.id, 't1', 'todos survives streaming frames');
    assert.equal(store.get().threads.live?.backgroundJobs?.[0]?.id, jobRow.id, 'backgroundJobs survives streaming frames');

    // Update todo during ACP run
    const updatedTodoRes = await platform.updateTodos(convA, { action: 'complete', id: 't1' });
    assert.equal(updatedTodoRes.ok, true);
    await waitFor(() => store.get().threads.live?.todos?.[0]?.status === 'completed', 'todo update pushed during ACP run');

    // Check conversation B concurrency and switching A -> B -> A via real liveState() + GET /api/events
    await platform.sendUserMessage({ botId: botB.id, text: 'hold B', threadId: convB });
    await turnB.started.promise;
    const fuB = await followUpsSvc.scheduleFollowUp({
      botId: botB.id,
      conversationId: convB,
      reason: '会话 B 提醒',
      delaySec: 600,
    });
    assert.equal(fuB.ok, true);
    await platform.harnessInstance.commit(async (tx) => {
      const doc = await tx.doc(AppTodos, conversationIdOf(convB));
      doc.items = [{ id: 'tb1', text: '会话 B 待办', status: 'pending' }];
    }, BACKGROUND_CONTEXT);

    // liveState(A) and liveState(B) carry their own data and do not leak across conversations
    const liveA = await platform.liveState(convA);
    const liveB = await platform.liveState(convB);
    assert.equal(liveA.running, true);
    assert.deepEqual(liveA.followUps?.map((f: any) => f.id), [fuId]);
    assert.deepEqual(liveA.todos?.map((t: any) => t.id), ['t1']);
    assert.deepEqual(liveA.backgroundJobs?.map((j: any) => j.id), [jobRow.id]);

    assert.equal(liveB.running, true);
    assert.deepEqual(liveB.followUps?.map((f: any) => f.id), [fuB.followUp.id]);
    assert.deepEqual(liveB.todos?.map((t: any) => t.id), ['tb1']);
    assert.equal(liveB.backgroundJobs, undefined);

    // Switch frontend from A -> B via real GET /api/events SSE
    const sseBRes = await app.request(`/api/events?conversationId=${encodeURIComponent(convB)}&botId=${encodeURIComponent(botB.id)}`);
    sseB = createSseReader(sseBRes);
    const feB = makeFrontendCtx(convB);
    const snapB = await sseB.readUntil((ev) => ev.event === 'snapshot', 'snapshot for B');
    applyFrontendEvent(snapB.match, feB.ctx, feB.scope);
    assert.deepEqual(store.get().threads.live?.followUps?.map((f: any) => f.id), [fuB.followUp.id]);
    assert.deepEqual(store.get().threads.live?.todos?.map((t: any) => t.id), ['tb1']);
    assert.equal(store.get().threads.live?.backgroundJobs, undefined);

    // Switch back to A via real GET /api/events SSE reconnect (sinceSeq)
    const sseARes = await app.request(`/api/events?conversationId=${encodeURIComponent(convA)}&botId=${encodeURIComponent(botA.id)}`);
    sseA = createSseReader(sseARes);
    const feA2 = makeFrontendCtx(convA);
    const snapA = await sseA.readUntil((ev) => ev.event === 'snapshot', 'snapshot for A');
    applyFrontendEvent(snapA.match, feA2.ctx, feA2.scope);
    assert.deepEqual(store.get().threads.live?.followUps?.map((f: any) => f.id), [fuId]);
    assert.deepEqual(store.get().threads.live?.todos?.map((t: any) => t.id), ['t1']);
    assert.deepEqual(store.get().threads.live?.backgroundJobs?.map((j: any) => j.id), [jobRow.id]);

    const sseARecRes = await app.request(`/api/events?conversationId=${encodeURIComponent(convA)}&botId=${encodeURIComponent(botA.id)}&sinceSeq=1`);
    sseAReconnect = createSseReader(sseARecRes);
    const feARec = makeFrontendCtx(convA);
    const liveRec = await sseAReconnect.readUntil((ev) => ev.event === 'live' || ev.event === 'snapshot', 'reconnect live for A');
    applyFrontendEvent(liveRec.match, feARec.ctx, feARec.scope);
    assert.deepEqual(store.get().threads.live?.followUps?.map((f: any) => f.id), [fuId]);
    assert.deepEqual(store.get().threads.live?.todos?.map((t: any) => t.id), ['t1']);
    assert.deepEqual(store.get().threads.live?.backgroundJobs?.map((j: any) => j.id), [jobRow.id]);

    // Finish ACP turn A -> idle closing frame must STILL retain followUps, todos, backgroundJobs
    turnA.gate.release();
    await waitFor(() => acpFramesA.some((f) => f.running === false), 'idle closing frame on A');
    const idleFrameA = acpFramesA.findLast((f) => f.running === false);
    assert.deepEqual(idleFrameA?.followUps?.map((f: any) => f.id), [fuId], 'idle closing frame retains followUps');
    assert.deepEqual(idleFrameA?.todos?.map((t: any) => t.id), ['t1'], 'idle closing frame retains todos');
    assert.deepEqual(idleFrameA?.backgroundJobs?.map((j: any) => j.id), [jobRow.id], 'idle closing frame retains backgroundJobs');
    assert.deepEqual(store.get().threads.live?.followUps?.map((f: any) => f.id), [fuId]);
    assert.deepEqual(store.get().threads.live?.todos?.map((t: any) => t.id), ['t1']);
    assert.deepEqual(store.get().threads.live?.backgroundJobs?.map((j: any) => j.id), [jobRow.id]);

    // 2. Start a second turn on A to verify cancel & fire & todo clear during streaming do not resurrect
    turns.set(convA, turnA2);
    await platform.sendUserMessage({ botId: botA.id, text: 'hold A2', threadId: convA });
    await turnA2.started.promise;

    // Cancel follow-up -> disappears immediately and never resurrects on subsequent frames
    const cancelled = await followUpsSvc.cancelFollowUp({ conversationId: convA, id: fuId });
    assert.equal(cancelled.ok, true);
    assert.equal(store.get().threads.live?.followUps, undefined);

    const beforeCancelStream = acpFramesA.length;
    turnA2.emit?.({ type: 'text', text: ' after-cancel' });
    await waitFor(() => acpFramesA.length > beforeCancelStream, 'stream frame after cancel');
    assert.equal(acpFramesA.at(-1)?.followUps, undefined, 'cancelled follow-up omitted from backend live frame');
    assert.equal(store.get().threads.live?.followUps, undefined, 'cancelled follow-up must not resurrect');

    // Schedule another follow-up and test firing + clearing WITHOUT relying on frontend handleFollowup
    const fuFireRes = await followUpsSvc.scheduleFollowUp({
      botId: botA.id,
      conversationId: convA,
      reason: '即将触发的提醒',
      delaySec: 600,
    });
    assert.equal(fuFireRes.ok, true);
    const fuFireId = fuFireRes.followUp.id;
    assert.deepEqual(store.get().threads.live?.followUps?.map((f: any) => f.id), [fuFireId]);

    // Real deliverAndSettle queues an ACP persisted wake during turnA2; finish turnA2 so wake settles -> fired
    await followUpsSvc.deliverAndSettle(fuFireId);
    // Clear todos during ACP run -> disappears immediately and never resurrects on subsequent frames or idle frame
    const clearTodosRes = await platform.updateTodos(convA, { action: 'clear' });
    assert.equal(clearTodosRes.ok, true);
    await waitFor(() => store.get().threads.live?.todos === undefined, 'todos cleared during ACP run');

    const beforeClearStream = acpFramesA.length;
    turnA2.emit?.({ type: 'text', text: ' after-clear-todo' });
    await waitFor(() => acpFramesA.length > beforeClearStream, 'stream frame after todo clear');
    assert.equal(acpFramesA.at(-1)?.todos, undefined);
    assert.equal(store.get().threads.live?.todos, undefined);

    // Finish turnA2 -> queued follow-up wake runs and completes -> followUp marked fired and cleared in live/SSE
    turnA2.gate.release();
    turnB.gate.release();
    await waitFor(
      () => platform.db.getFollowUp(fuFireId)?.status === 'fired' && !conversations.hasActiveAcpRun(convA) && !conversations.hasActiveAcpRun(convB),
      'follow-up fired and turns finish',
    );
    assert.equal(store.get().threads.live?.followUps, undefined, 'fired follow-up disappears immediately');
    assert.equal(acpFramesA.at(-1)?.followUps, undefined, 'idle frame after wake completion omits fired follow-up');
    assert.equal(acpFramesA.at(-1)?.todos, undefined);

    // Also verify backend-driven disappearance even if frontend handleFollowup is bypassed:
    const fuBypass = await followUpsSvc.scheduleFollowUp({
      botId: botA.id,
      conversationId: convA,
      reason: '绕过 followup SSE 验证',
      delaySec: 600,
    });
    assert.equal(fuBypass.ok, true);
    assert.deepEqual(store.get().threads.live?.followUps?.map((f: any) => f.id), [fuBypass.followUp.id]);
    const liveWithBypass = await platform.liveState(convA);
    assert.deepEqual(liveWithBypass.followUps?.map((f: any) => f.id), [fuBypass.followUp.id]);
    // Directly mark fired + sync backend cache only (do NOT emit handleFollowup to frontend)
    assert.equal(platform.db.markFollowUpFired(fuBypass.followUp.id, Date.now()), true);
    conversations.noteFollowUpsChanged(convA, []);
    const liveAfterBypassFire = await platform.liveState(convA);
    assert.equal(liveAfterBypassFire.followUps, undefined);
    handleLive({ data: JSON.stringify(liveAfterBypassFire) }, feA.ctx, feA.scope);
    assert.equal(store.get().threads.live?.followUps, undefined, 'backend live frame alone clears followUps');

    // Check follow-up and bg_job events fired through platform EventBus
    assert.ok(fuEventsA.length >= 2);
    assert.ok(bgEventsA.length >= 1);
  } finally {
    turnA.gate.release();
    turnA2.gate.release();
    turnB.gate.release();
    await sseA?.close();
    await sseB?.close();
    await sseAReconnect?.close();
    unsubA();
    unsubBus();
    unsubFeBus();
    platform.db.listFollowUps = origDbListFollowUps;
    await platform.stop();
  }
});

test('异步读取 AppTodos 时发生新提交不会导致旧快照倒退，且冷启动读取完成会补推', async () => {
  const turns = new Map<string, { started: ReturnType<typeof createLatch>; gate: ReturnType<typeof createLatch>; emit?: (ev: any) => void }>();
  globalAcpManager.evictSession = async () => {};
  globalAcpManager.steerSession = async () => false;
  globalAcpManager.runPrompt = async (options) => {
    const key = options.sessionScope ?? '';
    const slot = turns.get(key);
    options.onSessionId?.(`sid-race-${key}`);
    if (slot) {
      slot.emit = options.onUpdate;
      slot.started.release();
      await slot.gate.promise;
    }
    return { text: 'ok', sessionId: `sid-race-${key}`, stopReason: 'end_turn' };
  };

  const platform = new Platform();
  await platform.start();
  const bot = platform.store.createBot({ id: 'acp-live-race', name: 'ACP-Race', acpAgentId: AGENT_ID });
  const convId = String((await platform.ensureDmThread(bot.id)).id);
  const cid = conversationIdOf(convId);

  // Seed initial todo [old]
  await platform.harnessInstance.commit(async (tx) => {
    const doc = await tx.doc(AppTodos, cid);
    doc.items = [{ id: 'old', text: '旧待办', status: 'pending' }];
  }, BACKGROUND_CONTEXT);

  const origSnapshot = platform.harnessInstance.snapshot.bind(platform.harnessInstance);
  const snapshotStarted = createLatch();
  const releaseSnapshot = createLatch();
  let interceptNextTodos = true;
  let snapshotCalls = 0;

  platform.harnessInstance.snapshot = (async (docDef: any, id: any, ctx: any) => {
    if (docDef === AppTodos && String(id) === String(cid)) {
      snapshotCalls += 1;
      if (interceptNextTodos) {
        interceptNextTodos = false;
        snapshotStarted.release();
        const staleDoc = await origSnapshot(docDef, id, ctx);
        await releaseSnapshot.promise;
        return staleDoc;
      }
    }
    return await origSnapshot(docDef, id, ctx);
  }) as typeof platform.harnessInstance.snapshot;

  const turn = { started: createLatch(), gate: createLatch(), emit: undefined as any };
  turns.set(convId, turn);

  const frames: any[] = [];
  const unsub = platform.subscribe(convId, {
    onEntries: () => {},
    onLive: (live) => frames.push(live),
  });

  try {
    // 1. Subscribe started an async AppTodos snapshot which is currently paused on [old]
    await snapshotStarted.promise;

    // 2. Start ACP run and emit a cold-start frame while snapshot is still pending
    await platform.sendUserMessage({ botId: bot.id, text: 'race test', threadId: convId });
    await turn.started.promise;
    turn.emit?.({ type: 'text', text: 'cold' });
    await waitFor(() => frames.some((f) => f.partial === 'cold'), 'cold start frame');

    // 3. Commit a newer todo update (clear) while the old snapshot [old] is still paused
    await platform.updateTodos(convId, { action: 'clear' });
    await waitFor(() => frames.length >= 2 && frames.at(-1)?.todos === undefined, 'clear pushed');

    // 4. Release the stale snapshot [old] -> must NOT overwrite the cleared state
    releaseSnapshot.release();
    const liveAfterStale = await platform.liveState(convId);
    assert.equal(liveAfterStale.todos, undefined, 'stale AppTodos snapshot must not resurrect cleared todos');

    const beforeNext = frames.length;
    turn.emit?.({ type: 'text', text: ' post-stale' });
    await waitFor(() => frames.length > beforeNext, 'frame after stale snapshot resolves');
    assert.equal(frames.at(-1)?.todos, undefined, 'subsequent streaming frame must stay cleared');

    // 5. Cold-start load completion pushes newly loaded todos onto an active ACP run
    const bot2 = platform.store.createBot({ id: 'acp-live-cold', name: 'ACP-Cold', acpAgentId: AGENT_ID });
    const conv2 = String((await platform.ensureDmThread(bot2.id)).id);
    const conv2Id = conversationIdOf(conv2);
    await platform.harnessInstance.commit(async (tx) => {
      const doc = await tx.doc(AppTodos, conv2Id);
      doc.items = [{ id: 'cold-1', text: '冷启动待办', status: 'in_progress' }];
    }, BACKGROUND_CONTEXT);

    const coldStarted = createLatch();
    const coldRelease = createLatch();
    let interceptCold = true;
    platform.harnessInstance.snapshot = (async (docDef: any, id: any, ctx: any) => {
      if (docDef === AppTodos && String(id) === String(conv2Id) && interceptCold) {
        interceptCold = false;
        coldStarted.release();
        const doc = await origSnapshot(docDef, id, ctx);
        await coldRelease.promise;
        return doc;
      }
      return await origSnapshot(docDef, id, ctx);
    }) as typeof platform.harnessInstance.snapshot;

    const turn2 = { started: createLatch(), gate: createLatch(), emit: undefined as any };
    turns.set(conv2, turn2);
    const frames2: any[] = [];
    const unsub2 = platform.subscribe(conv2, {
      onEntries: () => {},
      onLive: (live) => frames2.push(live),
    });
    try {
      await coldStarted.promise;
      await platform.sendUserMessage({ botId: bot2.id, text: 'cold load', threadId: conv2 });
      await turn2.started.promise;
      turn2.emit?.({ type: 'text', text: 'hi' });
      await waitFor(() => frames2.some((f) => f.partial === 'hi'), 'cold ACP frame before snapshot resolves');
      coldRelease.release();
      await waitFor(
        () => frames2.some((f) => f.todos?.[0]?.id === 'cold-1'),
        'onTodosLoaded re-pushes ACP live with cold-loaded todo',
      );
      const countBeforeStream = snapshotCalls;
      const fCount = frames2.length;
      turn2.emit?.({ type: 'text', text: ' more' });
      await waitFor(() => frames2.length > fCount, 'warm ACP frame');
      assert.equal(snapshotCalls, countBeforeStream, 'warm streaming frames must not re-read AppTodos snapshot');
      assert.equal(frames2.at(-1)?.todos?.[0]?.id, 'cold-1');
    } finally {
      coldRelease.release();
      turn2.gate.release();
      unsub2();
    }
  } finally {
    releaseSnapshot.release();
    turn.gate.release();
    platform.harnessInstance.snapshot = origSnapshot;
    unsub();
    await platform.stop();
  }
});

test('原生 liveFrom 与 mergeLiveState 语义保持一致（缺字段清空 followUps/todos，保留 backgroundJobs）', () => {
  const view = createLiveView({
    store: { getBot: () => undefined },
    models: { contextWindow: () => undefined, defaultModelRef: () => 'none/none' },
    threads: { botIdOf: () => undefined },
    memoryDb: { indexChunk: () => {}, indexChunksBatch: () => {} },
    pendingFollowUpsOf: (cid: string) =>
      cid === '1'
        ? [{ id: 'f1', botId: 'b1', conversationId: '1', reason: 'r', fireAt: 10, status: 'pending', createdAt: 1 }]
        : [],
    backgroundJobsOf: (cid: string) =>
      cid === '1'
        ? [{ id: 'bg1', botId: 'b1', conversationId: '1', kind: 'shell', acpAgent: '', acpSessionId: '', label: 'l', command: 'c', envId: 'local', daemon: false, status: 'running', exitCode: null, outputBytes: 0, tailPreview: '', error: '', createdAt: 1, startedAt: 1, finishedAt: null }]
        : [],
  } as unknown as Parameters<typeof createLiveView>[0]);

  const nativeWithExtras = view.liveFrom(
    { conversation: { id: 1 }, entries: [], docs: { 'app.todos': { items: [{ id: 't1', text: 'a', status: 'pending' }] } } } as any,
  );
  assert.deepEqual(nativeWithExtras.todos?.map((t) => t.id), ['t1']);
  assert.deepEqual(nativeWithExtras.followUps?.map((f) => f.id), ['f1']);
  assert.deepEqual(nativeWithExtras.backgroundJobs?.map((j) => j.id), ['bg1']);

  const nativeEmpty = view.liveFrom({ conversation: { id: 2 }, entries: [], docs: {} } as any);
  assert.equal(nativeEmpty.todos, undefined);
  assert.equal(nativeEmpty.followUps, undefined);
  assert.equal(nativeEmpty.backgroundJobs, undefined);

  // mergeLiveState clears followUps/todos when absent in incoming frame, while preserving backgroundJobs for same conversation
  const merged = mergeLiveState(nativeWithExtras, {
    conversationId: '1',
    running: true,
    partial: 'next',
    tools: [],
  });
  assert.equal(merged.followUps, undefined);
  assert.equal(merged.todos, undefined);
  assert.deepEqual(merged.backgroundJobs?.map((j: any) => j.id), ['bg1']);
});
