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
const { resolveBotSecretsForExecution } = await import('../src/domain/secrets.js');
const { webhookBatchRequestId, followUpWakeRequestId } = await import('../src/runtime/work-ids.js');
const { BACKGROUND_CONTEXT } = await import('@earendil-works/chord/context');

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
    const { endpoint, secret } = p1.webhooks.createEndpoint({ botId: bot.id, name: 'GH', source: 'github' });
    const whRes = p1.webhooks.ingestWebhook({
      endpointId: endpoint.id,
      rawBody: JSON.stringify({ action: 'opened', marker: 'wh-979-marker' }),
      headers: { authorization: `Bearer ${secret}`, 'x-github-event': 'issues', 'x-github-delivery': 'wh-deliv-979' },
    });
    assert.equal(whRes.status, 202);
    webhookEventId = whRes.body.eventId!;
    await p1.webhooks.drainBotNow(bot.id);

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
      ['webhook_batch', 'followup', 'secret_answer'],
    );
    assert.equal(
      JSON.stringify(pendingBeforeRestart).includes(SECRET_VALUE),
      false,
      'acp_pending_wakes 不得存储凭据明文',
    );
    const live = await p1.liveState(dmId);
    assert.equal((live.queue ?? []).length, 3, '三条唤醒应处于内存队列中');

    // Verify source statuses are honest before transcript entry lands.
    const whBefore = p1.db.listWebhookEvents(bot.id).find((e) => e.id === webhookEventId);
    assert.equal(whBefore?.status, 'processing', '入 transcript 前 webhook 不得显示 processed');
    assert.equal(p1.db.getFollowUp(followUpId)?.status, 'pending', '入 transcript 前 followup 不得显示 fired');
    assert.equal(p1.db.getSecretRequest(secretReqId)?.status, 'provided');

    // None of the wake entries are in transcript yet.
    const txBefore = await p1.transcript(dmId, 200);
    assert.equal(txBefore.filter((e) => e.kind === 'app.webhook-event').length, 0);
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

    const whAfter = p2.db.listWebhookEvents(botId).find((e) => e.id === webhookEventId);
    assert.equal(whAfter?.status, 'processed');
    assert.equal(p2.db.getFollowUp(followUpId)?.status, 'fired');
    assert.equal(p2.db.getSecretRequest(secretReqId)?.status, 'provided');

    const txAfter = await p2.transcript(dmId, 200);
    assert.equal(txAfter.filter((e) => e.kind === 'app.webhook-event').length, 1);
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
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(prompts3.length, 0, '再次重启不得重复执行');
    assert.equal(p3.db.listAcpPendingWakes().length, 0);

    // --- Idempotency when transcript entry already exists ---
    const whDup = p3.db.insertWebhookEvent({
      id: 'whev_already_written',
      botId,
      endpointId: 'ep_x',
      source: 'github',
      externalEventId: 'ext-already',
      eventType: 'push',
      headersJson: '{}',
      payloadJson: '{}',
      createdAt: Date.now(),
    });
    assert.equal(whDup.inserted, true);
    const batchDupId = 'whbatch_already_written';
    p3.db.db.prepare("UPDATE webhook_events SET status = 'processing', batch_id = ? WHERE id = ?").run(batchDupId, 'whev_already_written');
    const dupReqId = webhookBatchRequestId(batchDupId);
    const dm3 = await p3.ensureDmThread(botId);
    await dm3.submit(
      {
        type: 'write',
        requestId: dupReqId,
        entry: { kind: 'app.webhook-event', data: { batchId: batchDupId, count: 1, sources: ['github'], summary: 'dup', at: Date.now() } },
      },
      BACKGROUND_CONTEXT,
    );
    p3.db.insertAcpPendingWake({
      botId,
      conversationId: dmId,
      requestId: dupReqId,
      sourceKind: 'webhook_batch',
      sourceId: batchDupId,
      sessionKind: 'dm',
      modelPrompt: 'dup-prompt',
      displayText: 'dup',
      entryKind: 'app.webhook-event',
      entryDataJson: JSON.stringify({ batchId: batchDupId, count: 1, sources: ['github'], summary: 'dup', at: Date.now() }),
      createdAt: Date.now(),
    });
    const dedupStats = await p3.conversations.recoverAcpPendingWakes();
    assert.equal(dedupStats.deduped, 1);
    assert.equal(prompts3.length, 0, 'transcript 已有 entry 时不得重跑');
    assert.equal(p3.db.listAcpPendingWakes().length, 0);
    assert.equal(p3.db.listWebhookEvents(botId).find((e) => e.id === 'whev_already_written')?.status, 'processed');

    // --- Unrecoverable wakes (deleted bot & deleted conversation) settle terminal, never processed/fired ---
    const followUpEvents: Array<{ conversationId: string }> = [];
    const unsub = p3.events.subscribe((ev) => {
      if (ev.type === 'followup') followUpEvents.push({ conversationId: ev.data.conversationId });
    });
    try {
      p3.db.insertWebhookEvent({
        id: 'whev_missing_bot',
        botId: 'bot-deleted-979',
        endpointId: 'ep_del',
        source: 'github',
        externalEventId: 'ext-del',
        eventType: 'push',
        headersJson: '{}',
        payloadJson: '{}',
        createdAt: Date.now(),
      });
      p3.db.db.prepare("UPDATE webhook_events SET status = 'processing', batch_id = ? WHERE id = ?").run('whbatch_del', 'whev_missing_bot');
      p3.db.insertAcpPendingWake({
        botId: 'bot-deleted-979',
        conversationId: '999999',
        requestId: webhookBatchRequestId('whbatch_del'),
        sourceKind: 'webhook_batch',
        sourceId: 'whbatch_del',
        sessionKind: 'dm',
        modelPrompt: 'del-wh',
        displayText: 'del-wh',
        entryKind: 'app.webhook-event',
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
      assert.equal(p3.db.listWebhookEvents('bot-deleted-979').find((e) => e.id === 'whev_missing_bot')?.status, 'failed');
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

    const { endpoint: ep2, secret: sec2 } = p4.webhooks.createEndpoint({ botId: bot.id, name: 'GH2', source: 'github' });
    const wh = p4.webhooks.ingestWebhook({
      endpointId: ep2.id,
      rawBody: JSON.stringify({ action: 'closed', marker: 'wh-clear-979' }),
      headers: { authorization: `Bearer ${sec2}`, 'x-github-event': 'issues', 'x-github-delivery': 'wh-clear-979' },
    });
    assert.equal(wh.status, 202);
    clearedWebhookId = wh.body.eventId!;
    await p4.webhooks.drainBotNow(bot.id);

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
    assert.equal(p4.db.listWebhookEvents(bot.id).find((e) => e.id === clearedWebhookId)?.status, 'failed');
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
    await new Promise((r) => setTimeout(r, 30));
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

    await new Promise((r) => setTimeout(r, 25));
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
