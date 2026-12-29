import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { Hono } from 'hono';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-acp-wakes-'));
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

const { globalAcpManager } = await import('../src/runtime/acp-manager.js');
const { Platform } = await import('../src/runtime/platform.js');
const { registerThreadLifecycle } = await import('../src/routes/threads/lifecycle.js');
const { registerThreadQueue } = await import('../src/routes/threads/queue.js');
const { steerQueueItem: steerQueueItemImpl, trySteerActiveTurn: trySteerActiveTurnImpl } = await import('../src/runtime/acp/direct-chat/queue.js');
const { resolveBotSecretsForExecution } = await import('../src/domain/secrets.js');
const { followUpWakeRequestId } = await import('../src/runtime/work-ids.js');
const { BACKGROUND_CONTEXT } = await import('@earendil-works/chord/context');
const { insertWebhookEvent } = await import('../kernel-plugins/webhooks/server/db.js');
const {
  WEBHOOK_ENTRY_KIND,
  WEBHOOK_WAKE_SOURCE_KIND,
  webhookBatchRequestId,
} = await import('../kernel-plugins/webhooks/server/service.js');

function webhooksOf(p: InstanceType<typeof Platform>) {
  const svc = (p.kernel.root as { webhooks?: { service: import('../kernel-plugins/webhooks/server/service.js').WebhookInboxService } }).webhooks?.service;
  assert.ok(svc, 'webhooks plugin service must be active');
  return svc;
}

function webhooksDbOf(p: InstanceType<typeof Platform>) {
  return p.kernel.storage.openDb('webhooks', 'webhooks.db');
}

const origRunPrompt = globalAcpManager.runPrompt.bind(globalAcpManager);
const origSteerSession = globalAcpManager.steerSession.bind(globalAcpManager);
const origEvictSession = globalAcpManager.evictSession.bind(globalAcpManager);

after(() => {
  globalAcpManager.runPrompt = origRunPrompt;
  globalAcpManager.steerSession = origSteerSession;
  globalAcpManager.evictSession = origEvictSession;
  fs.rmSync(root, { recursive: true, force: true });
});

async function waitFor(predicate: () => boolean | Promise<boolean>, what: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

function createLatch() {
  let release!: () => void;
  const promise = new Promise<void>((r) => { release = r; });
  return { promise, release };
}

async function flushEventLoop(): Promise<void> {
  await new Promise<void>((r) => setImmediate(r));
  await new Promise<void>((r) => setImmediate(r));
}

test('#979: 排队中的 Webhook / 跟进提醒 / 凭据回答重启后继续交付且不重复、clearQueue 不复活、无法恢复不误标', async () => {
  const SECRET_VALUE = 'sk_test_never_persist_plaintext_979';
  const prompts1: string[] = [];
  const turn1Started = createLatch();
  const turn1Gate = createLatch();

  globalAcpManager.evictSession = async () => {};
  globalAcpManager.steerSession = async () => false;
  globalAcpManager.runPrompt = async (options) => {
    prompts1.push(options.prompt);
    options.onSessionId?.('sid-wakes-1');
    if (options.prompt.includes('hold-first-turn')) {
      turn1Started.release();
      await new Promise<void>((resolve) => {
        const done = () => resolve();
        options.signal?.addEventListener('abort', done, { once: true });
        void turn1Gate.promise.then(done);
      });
      if (options.signal?.aborted) {
        return { text: '', sessionId: 'sid-wakes-1', stopReason: 'cancelled' };
      }
    }
    return { text: 'ok', sessionId: 'sid-wakes-1', stopReason: 'end_turn' };
  };

  // --- Platform instance 1: hang turn 1 and enqueue webhook + followup + secret answer ---
  const p1 = new Platform();
  await p1.start();
  await p1.kernel.updatePluginState('webhooks', { enabled: true });

  let botId = '';
  let dmId = '';
  let followUpId = '';
  let secretReqId = '';
  let webhookEventId = '';

  try {
    const bot = p1.store.createBot({ id: 'acp-wake-bot', name: 'WakeBot', acpAgentId: 'fake-acp' });
    botId = bot.id;
    const dm = await p1.ensureDmThread(bot.id);
    dmId = String(dm.id);
    p1.subscribe(dmId);

    // Start first turn and hold it open.
    await p1.sendUserMessage({ botId: bot.id, threadId: dmId, text: 'hold-first-turn' });
    await turn1Started.promise;

    // 1. Webhook
    const { endpoint, secret } = webhooksOf(p1).createEndpoint({ botId: bot.id, name: 'GH', source: 'github' });
    const whRes = webhooksOf(p1).ingestWebhook({
      endpointId: endpoint.id,
      rawBody: JSON.stringify({ action: 'opened', marker: 'wh-979-marker' }),
      headers: { authorization: `Bearer ${secret}`, 'x-github-event': 'issues', 'x-github-delivery': 'wh-deliv-979' },
    });
    assert.equal(whRes.status, 202);
    webhookEventId = whRes.body.eventId!;
    await webhooksOf(p1).drainBotNow(bot.id);

    // 2. Follow-up
    const fuRes = await p1.followUps.scheduleFollowUp({
      botId: bot.id,
      conversationId: dmId,
      reason: 'fu-979-marker',
      delaySec: 120,
    });
    assert.equal(fuRes.ok, true);
    followUpId = fuRes.followUp.id;
    await p1.followUps.deliverAndSettle(followUpId);

    // 3. Secret request + answer
    const srCreate = await p1.secretRequests.requestSecret({
      botId: bot.id,
      conversationId: dmId,
      name: 'WAKE_TOKEN_979',
      label: 'Wake Token',
      reason: 'Verify wake recovery',
      envId: 'local',
    });
    assert.equal(srCreate.ok, true);
    secretReqId = srCreate.id;
    const srSubmit = await p1.secretRequests.submitSecretRequest({
      id: secretReqId,
      value: SECRET_VALUE,
    });
    assert.equal(srSubmit.status, 200);
    assert.equal(resolveBotSecretsForExecution(bot.id).env.WAKE_TOKEN_979, SECRET_VALUE);

    // Verify all 3 are persisted & queued while turn 1 is still held.
    const pendingBeforeRestart = p1.db.listAcpPendingWakes();
    assert.deepEqual(
      pendingBeforeRestart.map((r) => r.sourceKind),
      [WEBHOOK_WAKE_SOURCE_KIND, 'followup', 'secret_answer'],
    );
    assert.equal(
      JSON.stringify(pendingBeforeRestart).includes(SECRET_VALUE),
      false,
      'acp_pending_wakes 不得存储凭据明文',
    );
    const live = await p1.liveState(dmId);
    assert.equal((live.queue ?? []).length, 3, '三条唤醒应处于内存队列中');

    // Verify source statuses are honest before transcript entry lands.
    const whBefore = webhooksOf(p1).listEvents(bot.id).find((e) => e.id === webhookEventId);
    assert.equal(whBefore?.status, 'processing', '入 transcript 前 webhook 不得显示 processed');
    assert.equal(p1.db.getFollowUp(followUpId)?.status, 'pending', '入 transcript 前 followup 不得显示 fired');
    assert.equal(p1.db.getSecretRequest(secretReqId)?.status, 'provided');

    // None of the wake entries are in transcript yet.
    const txBefore = await p1.transcript(dmId, 200);
    assert.equal(txBefore.filter((e) => e.kind === WEBHOOK_ENTRY_KIND).length, 0);
    assert.equal(txBefore.filter((e) => e.kind === 'app.followup-wake').length, 0);
    assert.equal(txBefore.filter((e) => e.kind === 'app.secret-answer').length, 0);
  } finally {
    turn1Gate.release();
    await p1.stop();
  }

  // --- Platform instance 2: boot on same dataDir, recover all 3 wakes in order ---
  const prompts2: string[] = [];
  globalAcpManager.runPrompt = async (options) => {
    prompts2.push(options.prompt);
    return { text: `recovered:${prompts2.length}`, sessionId: 'sid-wakes-2', stopReason: 'end_turn' };
  };

  const p2 = new Platform();
  await p2.start();
  try {
    await waitFor(
      () => p2.db.listAcpPendingWakes().length === 0 && prompts2.length === 3,
      'all 3 recovered wakes executed',
    );

    assert.match(prompts2[0]!, /wh-979-marker/);
    assert.match(prompts2[1]!, /fu-979-marker/);
    assert.match(prompts2[2]!, /WAKE_TOKEN_979/);
    assert.equal(prompts2[2]!.includes(SECRET_VALUE), false, '恢复后的凭据回执不得包含明文');

    const whAfter = webhooksOf(p2).listEvents(botId).find((e) => e.id === webhookEventId);
    assert.equal(whAfter?.status, 'processed');
    assert.equal(p2.db.getFollowUp(followUpId)?.status, 'fired');
    assert.equal(p2.db.getSecretRequest(secretReqId)?.status, 'provided');

    const txAfter = await p2.transcript(dmId, 200);
    assert.equal(txAfter.filter((e) => e.kind === WEBHOOK_ENTRY_KIND).length, 1);
    assert.equal(txAfter.filter((e) => e.kind === 'app.followup-wake').length, 1);
    const dm2 = await p2.ensureDmThread(botId);
    const secEntry = await dm2.commit(async (tx) => tx.submissionByRequest(dm2.id, `secret-req:${secretReqId}`), BACKGROUND_CONTEXT);
    assert.ok(secEntry?.entry, 'app.secret-answer 应已持久化进 runtime.db transcript');
  } finally {
    await p2.stop();
  }

  // --- Platform instance 3: restart again -> zero duplicates ---
  const prompts3: string[] = [];
  globalAcpManager.runPrompt = async (options) => {
    prompts3.push(options.prompt);
    return { text: 'should-not-run', sessionId: 'sid-wakes-3', stopReason: 'end_turn' };
  };

  const p3 = new Platform();
  await p3.start();
  try {
    const stats3 = await p3.conversations.recoverAcpPendingWakes();
    assert.deepEqual(stats3, { recovered: 0, deduped: 0, settled: 0, failed: 0 });
    await webhooksOf(p3).drainBotNow(botId);
    await flushEventLoop();
    assert.equal(p3.conversations.hasActiveAcpRun(dmId), false);
    assert.equal(prompts3.length, 0, '再次重启不得重复执行');
    assert.equal(p3.db.listAcpPendingWakes().length, 0);

    // --- Idempotency when transcript entry already exists ---
    const whDb3 = webhooksDbOf(p3);
    const whDup = insertWebhookEvent(whDb3, {
      id: 'whev_already_written',
      botId,
      endpointId: 'ep_x',
      source: 'github',
      externalEventId: 'ext-already',
      eventType: 'push',
      summary: 'dup',
      headersJson: '{}',
      payloadJson: '{}',
      createdAt: Date.now(),
    });
    assert.equal(whDup.inserted, true);
    const batchDupId = 'whbatch_already_written';
    whDb3.prepare("UPDATE webhook_events SET status = 'processing', batch_id = ? WHERE id = ?").run(batchDupId, 'whev_already_written');
    const dupReqId = webhookBatchRequestId(batchDupId);
    const dm3 = await p3.ensureDmThread(botId);
    await dm3.submit(
      {
        type: 'write',
        requestId: dupReqId,
        entry: { kind: WEBHOOK_ENTRY_KIND, data: { batchId: batchDupId, count: 1, sources: ['github'], summary: 'dup', at: Date.now() } },
      },
      BACKGROUND_CONTEXT,
    );
    p3.db.insertAcpPendingWake({
      botId,
      conversationId: dmId,
      requestId: dupReqId,
      sourceKind: WEBHOOK_WAKE_SOURCE_KIND,
      sourceId: batchDupId,
      sessionKind: 'dm',
      modelPrompt: 'dup-prompt',
      displayText: 'dup',
      entryKind: WEBHOOK_ENTRY_KIND,
      entryDataJson: JSON.stringify({ batchId: batchDupId, count: 1, sources: ['github'], summary: 'dup', at: Date.now() }),
      createdAt: Date.now(),
    });
    const dedupStats = await p3.conversations.recoverAcpPendingWakes();
    assert.equal(dedupStats.deduped, 1);
    assert.equal(prompts3.length, 0, 'transcript 已有 entry 时不得重跑');
    assert.equal(p3.db.listAcpPendingWakes().length, 0);
    assert.equal(webhooksOf(p3).listEvents(botId).find((e) => e.id === 'whev_already_written')?.status, 'processed');

    // --- Unrecoverable wakes (deleted bot & deleted conversation) settle terminal, never processed/fired ---
    const followUpEvents: Array<{ conversationId: string }> = [];
    const unsub = p3.events.subscribe((ev) => {
      if (ev.type === 'followup') followUpEvents.push({ conversationId: ev.data.conversationId });
    });
    try {
      insertWebhookEvent(whDb3, {
        id: 'whev_missing_bot',
        botId: 'bot-deleted-979',
        endpointId: 'ep_del',
        source: 'github',
        externalEventId: 'ext-del',
        eventType: 'push',
        summary: 'del',
        headersJson: '{}',
        payloadJson: '{}',
        createdAt: Date.now(),
      });
      whDb3.prepare("UPDATE webhook_events SET status = 'processing', batch_id = ? WHERE id = ?").run('whbatch_del', 'whev_missing_bot');
      p3.db.insertAcpPendingWake({
        botId: 'bot-deleted-979',
        conversationId: '999999',
        requestId: webhookBatchRequestId('whbatch_del'),
        sourceKind: WEBHOOK_WAKE_SOURCE_KIND,
        sourceId: 'whbatch_del',
        sessionKind: 'dm',
        modelPrompt: 'del-wh',
        displayText: 'del-wh',
        entryKind: WEBHOOK_ENTRY_KIND,
        entryDataJson: '{}',
        createdAt: Date.now(),
      });

      p3.db.insertFollowUp({
        id: 'fu_missing_conv',
        botId,
        conversationId: '999999',
        reason: 'missing-conv',
        fireAt: Date.now(),
        createdAt: Date.now(),
      });
      p3.db.insertAcpPendingWake({
        botId,
        conversationId: '999999',
        requestId: followUpWakeRequestId('fu_missing_conv'),
        sourceKind: 'followup',
        sourceId: 'fu_missing_conv',
        sessionKind: 'dm',
        modelPrompt: 'del-fu',
        displayText: 'del-fu',
        entryKind: 'app.followup-wake',
        entryDataJson: '{}',
        createdAt: Date.now(),
      });

      const unrecStats = await p3.conversations.recoverAcpPendingWakes();
      assert.equal(unrecStats.settled, 2);
      assert.equal(p3.db.listAcpPendingWakes().length, 0);
      assert.equal(webhooksOf(p3).listEvents('bot-deleted-979').find((e) => e.id === 'whev_missing_bot')?.status, 'failed');
      assert.equal(p3.db.getFollowUp('fu_missing_conv')?.status, 'cancelled');
      assert.ok(followUpEvents.some((e) => e.conversationId === '999999'), 'followup 取消应触发 emitChanged');
    } finally {
      unsub();
    }
  } finally {
    await p3.stop();
  }

  // --- clearQueue cancels queued wakes so restart does NOT resurrect them ---
  const clearPrompts: string[] = [];
  const clearTurnStarted = createLatch();
  const clearTurnGate = createLatch();
  globalAcpManager.runPrompt = async (options) => {
    clearPrompts.push(options.prompt);
    options.onSessionId?.('sid-wakes-clear');
    if (options.prompt.includes('hold-for-clear')) {
      clearTurnStarted.release();
      await new Promise<void>((resolve) => {
        const done = () => resolve();
        options.signal?.addEventListener('abort', done, { once: true });
        void clearTurnGate.promise.then(done);
      });
      return { text: '', sessionId: 'sid-wakes-clear', stopReason: 'cancelled' };
    }
    return { text: 'unexpected', sessionId: 'sid-wakes-clear', stopReason: 'end_turn' };
  };

  let clearedWebhookId = '';
  let clearedFollowUpId = '';
  const p4 = new Platform();
  await p4.start();
  try {
    const bot = p4.store.getBot(botId)!;
    const dm = await p4.ensureDmThread(bot.id);
    dmId = String(dm.id);
    await p4.sendUserMessage({ botId: bot.id, threadId: dmId, text: 'hold-for-clear' });
    await clearTurnStarted.promise;

    const { endpoint: ep2, secret: sec2 } = webhooksOf(p4).createEndpoint({ botId: bot.id, name: 'GH2', source: 'github' });
    const wh = webhooksOf(p4).ingestWebhook({
      endpointId: ep2.id,
      rawBody: JSON.stringify({ action: 'closed', marker: 'wh-clear-979' }),
      headers: { authorization: `Bearer ${sec2}`, 'x-github-event': 'issues', 'x-github-delivery': 'wh-clear-979' },
    });
    assert.equal(wh.status, 202);
    clearedWebhookId = wh.body.eventId!;
    await webhooksOf(p4).drainBotNow(bot.id);

    const fu = await p4.followUps.scheduleFollowUp({
      botId: bot.id,
      conversationId: dmId,
      reason: 'fu-clear-979',
      delaySec: 120,
    });
    assert.equal(fu.ok, true);
    clearedFollowUpId = fu.followUp.id;
    await p4.followUps.deliverAndSettle(clearedFollowUpId);

    assert.equal(p4.db.listAcpPendingWakes().length, 2);

    await p4.conversations.abortAcpIfActive(dmId, { clearQueue: true });
    clearTurnGate.release();

    assert.equal(p4.db.listAcpPendingWakes().length, 0, 'clearQueue 后应删除待执行唤醒记录');
    assert.equal(webhooksOf(p4).listEvents(bot.id).find((e) => e.id === clearedWebhookId)?.status, 'failed');
    assert.equal(p4.db.getFollowUp(clearedFollowUpId)?.status, 'cancelled');
  } finally {
    clearTurnGate.release();
    await p4.stop();
  }

  const p5Prompts: string[] = [];
  globalAcpManager.runPrompt = async (options) => {
    p5Prompts.push(options.prompt);
    return { text: 'should-not-resurrect', sessionId: 'sid-wakes-5', stopReason: 'end_turn' };
  };
  const p5 = new Platform();
  await p5.start();
  try {
    const stats5 = await p5.conversations.recoverAcpPendingWakes();
    assert.deepEqual(stats5, { recovered: 0, deduped: 0, settled: 0, failed: 0 });
    await webhooksOf(p5).drainBotNow(botId);
    await flushEventLoop();
    assert.equal(p5.conversations.hasActiveAcpRun(dmId), false);
    assert.equal(p5Prompts.length, 0, 'clearQueue 取消的唤醒重启后不得复活');
  } finally {
    await p5.stop();
  }
});

test('#980 HTTP reset route: POST /api/threads/:id/reset 期间在途直接 steer 返回 false 不落入新话题', async () => {
  const prompts: string[] = [];
  const turn1Started = createLatch();
  const turn1Gate = createLatch();
  const steerStarted = createLatch();
  const steerGate = createLatch();

  globalAcpManager.evictSession = async () => {};
  globalAcpManager.runPrompt = async (options) => {
    prompts.push(options.prompt);
    options.onSessionId?.('sid-http-980');
    if (options.prompt.includes('http-first')) {
      turn1Started.release();
      await new Promise<void>((resolve) => {
        const done = () => resolve();
        options.signal?.addEventListener('abort', done, { once: true });
        void turn1Gate.promise.then(done);
      });
      return { text: '', sessionId: 'sid-http-980', stopReason: 'cancelled' };
    }
    return { text: 'unexpected', sessionId: 'sid-http-980', stopReason: 'end_turn' };
  };
  globalAcpManager.steerSession = async () => {
    steerStarted.release();
    await steerGate.promise;
    return false;
  };

  const p = new Platform();
  await p.start();
  const app = new Hono();
  registerThreadLifecycle(app, p);
  try {
    const bot = p.store.createBot({ id: 'acp-http-980', name: 'Http980', acpAgentId: 'fake-acp' });
    const dm = await p.ensureDmThread(bot.id);
    const dmId = String(dm.id);

    await p.sendUserMessage({ botId: bot.id, threadId: dmId, text: 'http-first' });
    await turn1Started.promise;

    const steerP = p.sendUserMessage({ botId: bot.id, threadId: dmId, text: 'http-stale-steer', mode: 'steer' });
    await steerStarted.promise;

    const resetP = app.request(`/api/threads/${dmId}/reset`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    turn1Gate.release();
    const resetRes = await resetP;
    assert.equal(resetRes.status, 200);

    steerGate.release();
    const steerRes = await steerP;
    assert.equal(steerRes.conversationId, dmId);
    assert.equal(steerRes.interruptedTasks, 0);

    await flushEventLoop();
    assert.equal(prompts.length, 1, 'HTTP reset 后在途 steer 不得在新话题启动新回合');
    assert.equal(p.conversations.hasActiveAcpRun(dmId), false);
    const entries = await p.transcript(dmId, 200);
    const resetIdx = entries.findIndex((e) => e.kind === 'pi.reset');
    assert.ok(resetIdx >= 0, '应存在 pi.reset 条目');
    assert.equal(
      entries.slice(resetIdx + 1).some((e) => e.kind === 'app.chat'),
      false,
      'pi.reset 后不得存在旧 steer 的 app.chat 条目',
    );
  } finally {
    turn1Gate.release();
    steerGate.release();
    await p.stop();
  }
});

test('P2-1: HTTP steer 拒绝 system wake；trySteerActiveTurn 写 entry 失败丢弃 wake 不重复执行；steerQueueItem 取消分支保底清理', async () => {
  const turn1Started = createLatch();
  const turn1Gate = createLatch();
  const prompts: string[] = [];
  globalAcpManager.evictSession = async () => {};
  globalAcpManager.steerSession = async () => true;
  globalAcpManager.runPrompt = async (options) => {
    prompts.push(options.prompt);
    options.onSessionId?.('sid-p2-1');
    if (options.prompt.includes('hold-p2-1')) {
      turn1Started.release();
      await turn1Gate.promise;
    }
    return { text: 'ok', sessionId: 'sid-p2-1', stopReason: 'end_turn' };
  };

  const p = new Platform();
  await p.start();
  const app = new Hono();
  registerThreadQueue(app, p);
  try {
    const bot = p.store.createBot({ id: 'acp-p2-1', name: 'P2One', acpAgentId: 'fake-acp' });
    const dm = await p.ensureDmThread(bot.id);
    const dmId = String(dm.id);
    await p.sendUserMessage({ botId: bot.id, threadId: dmId, text: 'hold-p2-1' });
    await turn1Started.promise;

    const { endpoint, secret } = webhooksOf(p).createEndpoint({ botId: bot.id, name: 'WH', source: 'github' });
    const wh = webhooksOf(p).ingestWebhook({
      endpointId: endpoint.id,
      rawBody: JSON.stringify({ marker: 'wh-p2-1' }),
      headers: { authorization: `Bearer ${secret}`, 'x-github-event': 'push', 'x-github-delivery': 'deliv-p2-1' },
    });
    assert.equal(wh.status, 202);
    await webhooksOf(p).drainBotNow(bot.id);

    const live = await p.liveState(dmId);
    const wakeQueueId = live.queue?.[0]?.id;
    assert.ok(wakeQueueId);

    const steerRes = await app.request(`/api/threads/${dmId}/queue/${wakeQueueId}/steer`, { method: 'POST' });
    assert.equal(steerRes.status, 200);
    assert.deepEqual(await steerRes.json(), { ok: false });
    assert.equal(p.db.listAcpPendingWakes().length, 1, '被拒的 system wake 应继续留在库与队列中');
    assert.equal((await p.liveState(dmId)).queue?.length, 1);

    turn1Gate.release();
    await waitFor(() => p.db.listAcpPendingWakes().length === 0 && prompts.length === 2, 'webhook wake runs normally');
    assert.equal(webhooksOf(p).listEvents(bot.id).find((e) => e.id === wh.body.eventId)?.status, 'processed');
  } finally {
    turn1Gate.release();
    await p.stop();
  }

  // Unit: trySteerActiveTurn writeDeferredEntry failure fails wake instead of leaving it for restart
  const discarded: Array<{ reason: string; disposition?: string }> = [];
  const steerStarted = createLatch();
  const steerGate = createLatch();
  const wakeRef = { conversationId: 'c-w', requestId: 'req-w', sourceKind: WEBHOOK_WAKE_SOURCE_KIND, sourceId: 'wb-1', botId: 'b-1' };
  const fakeItem = {
    id: 'acp-sys-1', modelPrompt: 'p', mode: 'followUp' as const, displayText: 'p', origin: 'system' as const,
    deferredEntry: { kind: WEBHOOK_ENTRY_KIND, requestId: 'req-w', data: {} },
    persistedWake: wakeRef,
  };
  const fakeRun = {
    botId: 'b-1', sessionKind: 'dm' as const, queue: [fakeItem], activeAgentId: 'a', activeSessionId: 's',
    cancelRequested: false, clearQueueRequested: false, clearEpoch: 0, roundSettlements: [],
    holdCount: 0, idleWatchdogWakers: new Set(), partial: '', partialThinking: '', toolOrder: [],
    toolsById: new Map(), turnSettledResolvers: [],
    conversation: { submit: async () => { throw new Error('disk busy'); } },
  };
  const fakeState = {
    runs: new Map([['c-w', fakeRun]]),
    manager: { steerSession: async () => { steerStarted.release(); await steerGate.promise; return true; } },
    projector: { emitNow: () => {} },
    wakeRetryTimers: new Map(),
    wakeRetryAttempts: new Map(),
    disposed: false,
    deps: {
      pendingWakes: {
        failOrCancel: (arg: { reason: string; disposition?: string }) => { discarded.push({ reason: arg.reason, disposition: arg.disposition }); },
        recordError: () => {},
        defaultDiscardDisposition: () => 'fail',
      },
    },
  };
  const steeredOk = await (async () => {
    const pSteer = trySteerActiveTurnImpl(fakeState as never, 'c-w', fakeRun as never, fakeItem as never);
    await steerStarted.promise;
    steerGate.release();
    return await pSteer;
  })();
  assert.equal(steeredOk, true);
  assert.equal(discarded.length, 1);
  assert.equal(discarded[0]?.disposition, 'fail');
  assert.match(discarded[0]!.reason, /disk busy/);

  // Unit: steerQueueItem cancel branch (clearEpoch 在 steer 期间变化) 不把消息塞回队列且仍保底 discardPersistedWake
  const cancelDiscarded: string[] = [];
  let bypassWakeReads = 0;
  const bypassItem = {
    ...fakeItem,
    origin: 'user' as const,
    // 入口 guard 先读一次 persistedWake（真实路径带 wake 的项本来会被挡住，这里模拟守卫被绕过）；
    // 取消分支里的 discardPersistedWake 再读时返回真实 ref，以便观察这次保底丢弃。
    get persistedWake() {
      bypassWakeReads += 1;
      return bypassWakeReads === 1 ? undefined : wakeRef;
    },
  };
  const cancelRun = { ...fakeRun, queue: [bypassItem], clearEpoch: 0, clearQueueRequested: false };
  const cancelState = {
    runs: new Map([['c-w', cancelRun]]),
    projector: { emitNow: () => {} },
    manager: { steerSession: async () => { cancelRun.clearEpoch = 1; return false; } },
    wakeRetryTimers: new Map(),
    wakeRetryAttempts: new Map(),
    disposed: false,
    deps: {
      pendingWakes: {
        failOrCancel: (arg: { reason: string }) => { cancelDiscarded.push(arg.reason); },
      },
    },
  };
  const resCancel = await steerQueueItemImpl(cancelState as never, 'c-w', 'acp-sys-1');
  assert.equal(resCancel, false);
  assert.equal(cancelRun.queue.length, 0, '取消分支不得把消息塞回队列');
  assert.equal(cancelDiscarded.length, 1, '取消分支必须保底调用 discardPersistedWake');
});

test('P2-2: secret answer 与 resolve 同事务落 wake（模拟崩溃不丢回执）、existing 清理、失败原子回滚', async () => {
  const SECRET_VAL = 'sk_atomic_p2_2_never_persist';
  const p1 = new Platform();
  await p1.start();
  let botId = '';
  let dmId = '';
  let srCrashId = '';
  let srDeclineId = '';
  try {
    const bot = p1.store.createBot({ id: 'acp-p2-2', name: 'P2Two', acpAgentId: 'fake-acp' });
    botId = bot.id;
    const dm = await p1.ensureDmThread(bot.id);
    dmId = String(dm.id);

    // 1. Crash window simulation: wake row already committed before deliverAcpSecretAnswer runs
    const sr1 = await p1.secretRequests.requestSecret({
      botId, conversationId: dmId, name: 'CRASH_KEY_P22', label: 'Crash', reason: 'test', envId: 'local',
    });
    assert.equal(sr1.ok, true);
    srCrashId = sr1.id;
    const origDeliver = p1.conversations.deliverAcpSecretAnswer.bind(p1.conversations);
    let sawAtomicWake = false;
    p1.conversations.deliverAcpSecretAnswer = async () => {
      const wakes = p1.db.listAcpPendingWakes().filter((w) => w.sourceKind === 'secret_answer' && w.sourceId === srCrashId);
      assert.equal(wakes.length, 1, 'resolve 后、deliver 执行前 wake 行必须已在库');
      assert.equal(JSON.stringify(wakes).includes(SECRET_VAL), false, '不得落凭据明文');
      assert.equal(p1.db.getSecretRequest(srCrashId)?.status, 'provided');
      sawAtomicWake = true;
    };
    const sub1 = await p1.secretRequests.submitSecretRequest({ id: srCrashId, value: SECRET_VAL });
    assert.equal(sub1.status, 200);
    assert.equal(sawAtomicWake, true);

    // 2. Existing transcript entry cleans stale wake row without calling deliverAcpSecretAnswer
    const sr2 = await p1.secretRequests.requestSecret({
      botId, conversationId: dmId, name: 'DUP_KEY_P22', label: 'Dup', reason: 'test', envId: 'local',
    });
    assert.equal(sr2.ok, true);
    await dm.submit(
      { type: 'write', requestId: `secret-req:${sr2.id}`, entry: { kind: 'app.secret-answer', data: { requestId: sr2.id, keyName: 'DUP_KEY_P22', status: 'provided', at: Date.now() } } },
      BACKGROUND_CONTEXT,
    );
    p1.db.insertAcpPendingWake({
      botId, conversationId: dmId, requestId: `secret-req:${sr2.id}`, sourceKind: 'secret_answer', sourceId: sr2.id,
      sessionKind: 'dm', modelPrompt: 'stale', displayText: 'stale', entryKind: 'app.secret-answer', entryDataJson: '{}', createdAt: Date.now(),
    });
    let calledDeliverOnDup = false;
    p1.conversations.deliverAcpSecretAnswer = async () => { calledDeliverOnDup = true; };
    const sub2 = await p1.secretRequests.submitSecretRequest({ id: sr2.id, decline: true });
    assert.equal(sub2.status, 200);
    assert.equal(calledDeliverOnDup, false);
    assert.equal(p1.db.hasAcpPendingWake('secret_answer', sr2.id), false, 'existing 分支必须清理陈旧 wake 行');

    // 3. Deliver failure rolls back secret_requests + wake row + vault atomically
    const sr3 = await p1.secretRequests.requestSecret({
      botId, conversationId: dmId, name: 'ROLLBACK_KEY_P22', label: 'Rb', reason: 'test', envId: 'local',
    });
    assert.equal(sr3.ok, true);
    p1.conversations.deliverAcpSecretAnswer = async () => { throw new Error('deliver failed'); };
    const sub3 = await p1.secretRequests.submitSecretRequest({ id: sr3.id, value: 'sk_rb_value' });
    assert.equal(sub3.status, 500);
    assert.equal(p1.db.getSecretRequest(sr3.id)?.status, 'pending');
    assert.equal(p1.db.hasAcpPendingWake('secret_answer', sr3.id), false, 'deliver 失败回滚必须删除 wake 行');
    assert.equal(resolveBotSecretsForExecution(botId).env.ROLLBACK_KEY_P22, undefined);

    // 4. Decline inserts wake atomically as well
    const sr4 = await p1.secretRequests.requestSecret({
      botId, conversationId: dmId, name: 'DEC_KEY_P22', label: 'Dec', reason: 'test', envId: 'local',
    });
    assert.equal(sr4.ok, true);
    srDeclineId = sr4.id;
    p1.conversations.deliverAcpSecretAnswer = async () => {};
    const sub4 = await p1.secretRequests.submitSecretRequest({ id: srDeclineId, decline: true });
    assert.equal(sub4.status, 200);
    assert.equal(p1.db.hasAcpPendingWake('secret_answer', srDeclineId), true);
    p1.conversations.deliverAcpSecretAnswer = origDeliver;
  } finally {
    await p1.stop();
  }

  // Restart recovers both crashed secret_answer wakes once with no plaintext
  const recoveredPrompts: string[] = [];
  globalAcpManager.runPrompt = async (options) => {
    recoveredPrompts.push(options.prompt);
    return { text: 'ok', sessionId: 'sid-p2-2', stopReason: 'end_turn' };
  };
  const p2 = new Platform();
  await p2.start();
  try {
    await waitFor(() => p2.db.listAcpPendingWakes().length === 0 && recoveredPrompts.length === 2, 'recover secret wakes');
    assert.match(recoveredPrompts[0]!, /CRASH_KEY_P22/);
    assert.equal(recoveredPrompts[0]!.includes(SECRET_VAL), false);
    assert.match(recoveredPrompts[1]!, /DEC_KEY_P22/);
    assert.match(recoveredPrompts[1]!, /拒绝/);
  } finally {
    await p2.stop();
  }
});

