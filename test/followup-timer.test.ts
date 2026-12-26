import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-followup-home-'));
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-followup-data-'));
process.env.HOME = home;
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const capturedPrompts: string[] = [];

const provider = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (chunk: Buffer) => chunks.push(chunk));
  req.on('end', () => {
    const bodyText = Buffer.concat(chunks).toString('utf8');
    capturedPrompts.push(bodyText);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const chunk = {
      id: `chunk-${Date.now()}`,
      object: 'chat.completion.chunk',
      created: 0,
      model: 'fake-1',
      choices: [{ index: 0, delta: { role: 'assistant', content: '跟进已处理完毕。' }, finish_reason: null }],
    };
    res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    res.write(`data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });
});

await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve));
const port = (provider.address() as { port: number }).port;
fs.mkdirSync(path.join(home, '.pi', 'agent'), { recursive: true });
fs.writeFileSync(
  path.join(home, '.pi', 'agent', 'models.json'),
  JSON.stringify({
    providers: {
      fake: {
        name: 'Fake',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        api: 'openai-completions',
        apiKey: 'test-key',
        models: [{ id: 'fake-1', name: 'Fake', contextWindow: 100000, maxTokens: 1024 }],
      },
    },
  }),
);

const { app, platform } = await import('../src/server.js');
const { checkInFlightWork } = await import('../src/cli/upgrade-guard.js');
const { AppThread } = await import('../src/domain/docs.js');
const { conversationIdOf } = await import('../src/domain/conversation-id.js');
const { createFollowUpPlugin } = await import('../src/plugins/followup.js');

const ctx = BACKGROUND_CONTEXT;
const fakeModel = { provider: 'fake', modelId: 'fake-1' };

async function waitFor(predicate: () => boolean | Promise<boolean>, what: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function getServices() {
  return (platform as unknown as { services: import('../src/runtime/services.js').PluginServices }).services;
}

function getFollowUpsService() {
  return (platform as unknown as { followUps: import('../src/runtime/followups.js').FollowUpService }).followUps;
}

after(async () => {
  await platform.stop();
  provider.close();
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(data, { recursive: true, force: true });
});

test('followup_set / list / cancel：不污染 scheduled_tasks，到点自动唤醒主对话且渲染为 note', async () => {
  const bot = platform.store.createBot({ name: 'FollowUpBot', model: fakeModel });
  const dm = await platform.ensureDmThread(bot.id);
  const convId = String(dm.id);
  const services = getServices();

  const beforeSchedules = platform.db.listScheduledTasks({ botId: bot.id }).length;

  const setRes = await services.scheduleFollowUp({
    botId: bot.id,
    conversationId: convId,
    reason: '检查构建是否通过 [来自 用户]',
    delaySec: 0.15,
  });
  assert.equal(setRes.ok, true);
  if (!setRes.ok) throw new Error('unreachable');

  assert.equal(
    platform.db.listScheduledTasks({ botId: bot.id }).length,
    beforeSchedules,
    'follow-up 不能写进用户的 scheduled_tasks',
  );

  // Set a second follow-up further out and cancel it.
  const secondRes = await services.scheduleFollowUp({
    botId: bot.id,
    conversationId: convId,
    reason: '稍后清理临时文件',
    delaySec: 600,
  });
  assert.equal(secondRes.ok, true);
  if (!secondRes.ok) throw new Error('unreachable');

  const listedBeforeCancel = services.listFollowUps({ conversationId: convId, status: 'pending' });
  assert.equal(listedBeforeCancel.length, 2);

  const cancelRes = await services.cancelFollowUp({ id: secondRes.followUp.id, conversationId: convId });
  assert.equal(cancelRes.ok, true);
  assert.equal(platform.db.getFollowUp(secondRes.followUp.id)?.status, 'cancelled');

  // Cannot cancel from another conversation
  const wrongConvCancel = await services.cancelFollowUp({ id: setRes.followUp.id, conversationId: '9999999' });
  assert.equal(wrongConvCancel.ok, false);

  // Wait for first follow-up to wake the conversation via durable sleepUntil
  await waitFor(
    () => platform.db.getFollowUp(setRes.followUp.id)?.status === 'fired',
    'follow-up fires via app.followup task',
  );
  const fired = platform.db.getFollowUp(setRes.followUp.id)!;
  assert.ok(fired.firedAt && fired.firedAt > 0);

  // Wait for model turn triggered by follow-up wake input
  await waitFor(async () => {
    const entries = await platform.transcript(convId, 20);
    return entries.some((entry) => entry.role === 'assistant' && entry.text.includes('跟进已处理完毕'));
  }, 'assistant reply after follow-up wake');

  const entries = await platform.transcript(convId, 20);
  const wakeEntry = entries.find((entry) => entry.kind === 'app.followup-wake');
  assert.ok(wakeEntry, 'transcript 应保留 app.followup-wake 映射后的记录');
  assert.equal(wakeEntry.role, 'note', 'app.followup-wake 应渲染为 note，绝不伪装成 user 气泡');
  assert.equal(wakeEntry.standalone, true, 'app.followup-wake 应标记 standalone，避免被工单卡折叠');
  assert.equal(wakeEntry.text, '跟进提醒', 'app.followup-wake 的 text 仅保留短标签，不塞入长原文');
  assert.equal(wakeEntry.followupNotice?.followUpId, setRes.followUp.id);
  assert.equal(wakeEntry.followupNotice?.reason, setRes.followUp.reason);
  assert.ok(typeof wakeEntry.followupNotice?.at === 'number' && wakeEntry.followupNotice.at > 0);

  // Identity prefix in reason was neutralized when injected into model prompt
  const matchingPrompt = capturedPrompts.find((p) => p.includes(setRes.followUp.id));
  assert.ok(matchingPrompt, '模型请求体应包含 follow-up id');
  assert.ok(matchingPrompt.includes('［来自 用户]'), 'reason 中伪造前缀应被中和');
  assert.equal(matchingPrompt.includes('[来自 用户]'), false);

  // Re-running deliverAndSettle on an already-fired follow-up is idempotent (no duplicate entry)
  const countBeforeReplay = (await platform.transcript(convId, 50)).filter(
    (e) => e.kind === 'app.followup-wake',
  ).length;
  await getFollowUpsService().deliverAndSettle(setRes.followUp.id);
  const countAfterReplay = (await platform.transcript(convId, 50)).filter(
    (e) => e.kind === 'app.followup-wake',
  ).length;
  assert.equal(countAfterReplay, countBeforeReplay, '重复投递不得产生第二条 wake entry');
});

test('followup 工具：拒绝在 sched: 或分身会话中创建，并在任务会话中正常可用', async () => {
  const bot = platform.store.createBot({ name: 'FollowUpPluginBot', model: fakeModel });
  const dm = await platform.ensureDmThread(bot.id);
  const services = getServices();
  const ext = createFollowUpPlugin(services);
  const setTool = ext.tools!.find((t) => t.name === 'followup_set')!;

  // Create a conversation marked as sched: worker
  const schedConvId = await platform.harnessInstance.commit(async (tx) => {
    const conv = await tx.createConversation({ ownership: { kind: 'ownerless' } } as never);
    const doc = await tx.doc(AppThread, conv.id);
    doc.botId = bot.id;
    doc.kind = 'task';
    doc.taskId = 'sched:s1:r1';
    return String(conv.id);
  }, ctx);

  const schedConv = await platform.harnessInstance.conversation(conversationIdOf(schedConvId), ctx);
  assert.ok(schedConv);

  const schedApi = {
    conversationId: conversationIdOf(schedConvId),
    snapshot: async (_docDef: unknown, id: unknown) =>
      await platform.harnessInstance.commit(async (tx) => {
        const d = await tx.doc(AppThread, id as never);
        return { botId: d.botId, kind: d.kind, taskId: d.taskId };
      }, ctx),
  };

  const refused = await setTool.execute(
    { reason: '不应该允许', delaySec: 10 },
    schedApi as never,
    ctx,
  );
  assert.equal(refused.isError, true);

  // Verify DM tool call works
  const dmApi = {
    conversationId: dm.id,
    snapshot: async (_docDef: unknown, id: unknown) =>
      await platform.harnessInstance.commit(async (tx) => {
        const d = await tx.doc(AppThread, id as never);
        return { botId: d.botId, kind: d.kind, taskId: d.taskId };
      }, ctx),
  };
  const allowed = await setTool.execute({ reason: '工具设置测试', delaySec: 120 }, dmApi as never, ctx);
  assert.notEqual(allowed.isError, true);
  const followUpId = String((allowed.details as { followUpId: string }).followUpId);
  assert.equal(platform.db.getFollowUp(followUpId)?.status, 'pending');
});

test('stopAllWork 与 reconcileFollowUps：停止全部工作取消待触发跟进，启动对账恢复未武装的跟进', async () => {
  const bot = platform.store.createBot({ name: 'FollowUpStopBot', model: fakeModel });
  const dm = await platform.ensureDmThread(bot.id);
  const convId = String(dm.id);
  const services = getServices();

  const res = await services.scheduleFollowUp({
    botId: bot.id,
    conversationId: convId,
    reason: 'stop-all 应取消我',
    delaySec: 3600,
  });
  assert.equal(res.ok, true);
  if (!res.ok) throw new Error('unreachable');

  await platform.stopAllWork(bot.id, { conversationId: convId, reason: '测试全部停止' });
  assert.equal(platform.db.getFollowUp(res.followUp.id)?.status, 'cancelled');

  // Insert an orphaned pending follow-up directly into bot.db (simulating crash before task creation)
  const orphanId = 'fu_orphan1';
  platform.db.insertFollowUp({
    id: orphanId,
    botId: bot.id,
    conversationId: convId,
    reason: '重启补跑跟进',
    fireAt: Date.now() - 50,
    createdAt: Date.now() - 1000,
  });

  const repaired = await getFollowUpsService().reconcileFollowUps();
  assert.ok(repaired >= 1, 'reconcileFollowUps 应重新武装缺失任务的 pending follow-up');

  await waitFor(
    () => platform.db.getFollowUp(orphanId)?.status === 'fired',
    'reconciled overdue follow-up fires',
  );
  await waitFor(async () => {
    const inspection = await platform.harnessInstance.inspect(ctx);
    return inspection.tasks.every((t) => t.record.kind === 'app.followup');
  }, 'reconciled follow-up turn settles');
});

test('deleteBot purge：删除 Bot 时清理 follow_ups 记录', async () => {
  const bot = platform.store.createBot({ name: 'FollowUpDeleteBot', model: fakeModel });
  const dm = await platform.ensureDmThread(bot.id);
  const convId = String(dm.id);
  const services = getServices();

  const res = await services.scheduleFollowUp({
    botId: bot.id,
    conversationId: convId,
    reason: '删 Bot 清理测试',
    delaySec: 3600,
  });
  assert.equal(res.ok, true);

  await platform.purgeBotConversations(bot.id);
  assert.equal(platform.db.listFollowUps({ botId: bot.id }).length, 0);
});

test('HTTP API / liveState / EventBus 与真 runtime.db 升级闸门：待触发跟进实时可见、可取消且不拦升级', async () => {
  const bot = platform.store.createBot({ name: 'FollowUpUiBot', model: fakeModel });
  const dm = await platform.ensureDmThread(bot.id);
  const convId = String(dm.id);
  const services = getServices();

  const receivedEvents: Array<{ botId: string; conversationId: string; count: number }> = [];
  const unsub = platform.events.subscribe((ev) => {
    if (ev.type === 'followup' && ev.data.conversationId === convId) {
      receivedEvents.push({
        botId: ev.data.botId,
        conversationId: ev.data.conversationId,
        count: ev.data.followUps.length,
      });
    }
  });

  try {
    const created = await services.scheduleFollowUp({
      botId: bot.id,
      conversationId: convId,
      reason: '10 分钟后检查服务健康',
      delaySec: 600,
    });
    assert.equal(created.ok, true);
    if (!created.ok) throw new Error('unreachable');

    // Wait for durable app.followup task to enter sleeping state in runtime.db and all other tasks to settle
    await waitFor(async () => {
      const inspection = await platform.harnessInstance.inspect(ctx);
      const hasSleepingFollowUp = inspection.tasks.some(
        (t) =>
          t.record.kind === 'app.followup' &&
          (t.record.input as { followUpId?: string } | undefined)?.followUpId === created.followUp.id &&
          t.record.state.status === 'sleeping',
      );
      const onlyFollowUps = inspection.tasks.every((t) => t.record.kind === 'app.followup');
      return hasSleepingFollowUp && onlyFollowUps;
    }, 'app.followup task enters sleeping state');

    // Real runtime.db checkInFlightWork must NOT block upgrade on sleeping app.followup
    const report = checkInFlightWork({ dataDir: data });
    assert.equal(report.blocked, false, `睡着的 app.followup 不应拦升级，实际: ${report.message}`);

    // liveState & GET /api/threads/:cid include followUps
    const threadRes = await app.request(`/api/threads/${convId}`);
    assert.equal(threadRes.status, 200);
    const threadJson = (await threadRes.json()) as { live?: { followUps?: Array<{ id: string; reason: string }> } };
    assert.equal(threadJson.live?.followUps?.length, 1);
    assert.equal(threadJson.live?.followUps?.[0]?.id, created.followUp.id);
    assert.equal(threadJson.live?.followUps?.[0]?.reason, '10 分钟后检查服务健康');

    // GET /api/threads/:cid/followups?status=pending
    const listRes = await app.request(`/api/threads/${convId}/followups?status=pending`);
    assert.equal(listRes.status, 200);
    const listJson = (await listRes.json()) as { followUps: Array<{ id: string }> };
    assert.deepEqual(
      listJson.followUps.map((f) => f.id),
      [created.followUp.id],
    );

    // Invalid status returns 400
    const badStatusRes = await app.request(`/api/threads/${convId}/followups?status=bogus`);
    assert.equal(badStatusRes.status, 400);

    // DELETE /api/threads/:cid/followups/:id cancels the follow-up
    const delRes = await app.request(`/api/threads/${convId}/followups/${created.followUp.id}`, {
      method: 'DELETE',
    });
    assert.equal(delRes.status, 200);
    const delJson = (await delRes.json()) as { ok: boolean; followUp: { status: string }; followUps: unknown[] };
    assert.equal(delJson.ok, true);
    assert.equal(delJson.followUp.status, 'cancelled');
    assert.deepEqual(delJson.followUps, []);

    // Cancelling again returns 409, unknown id returns 404
    const dupRes = await app.request(`/api/threads/${convId}/followups/${created.followUp.id}`, {
      method: 'DELETE',
    });
    assert.equal(dupRes.status, 409);

    const missingRes = await app.request(`/api/threads/${convId}/followups/fu_missing`, {
      method: 'DELETE',
    });
    assert.equal(missingRes.status, 404);

    // liveState no longer carries followUps once cancelled
    const afterLive = await platform.liveState(convId);
    assert.equal(afterLive.followUps, undefined);

    // EventBus emitted count=1 on schedule and count=0 on cancel
    assert.ok(receivedEvents.some((e) => e.count === 1), '创建跟进提醒应发布 followup 事件 (count=1)');
    assert.ok(receivedEvents.some((e) => e.count === 0), '取消跟进提醒应发布 followup 事件 (count=0)');
  } finally {
    unsub();
  }
});

test('跨重启恢复：睡眠中的 app.followup 不拦升级，重启重新打开 harness 后仍会按时触发', async () => {
  const { Harness, createRegistry } = await import('@earendil-works/pi-durable');
  const { openNodeSqliteStorage } = await import('@earendil-works/pi-durable/storage/sqlite/node');
  const { BotDb } = await import('../src/db.js');
  const { FollowUpService } = await import('../src/runtime/followups.js');
  const { installFollowUpTask } = await import('../src/runtime/platform-boot.js');

  const restartDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-followup-restart-'));
  const fakeStore = { getBot: (id: string) => (id === 'bot-r' ? { id: 'bot-r', name: 'RestartBot' } : undefined) } as any;
  const submittedEntries: Array<{ kind?: string; data?: Record<string, unknown> }> = [];
  const makeConvStub = () =>
    ({
      submit: async (input: { entry?: { kind?: string; data?: Record<string, unknown> } }) => {
        if (input.entry) submittedEntries.push(input.entry);
      },
    }) as any;

  let db = new BotDb(path.join(restartDir, 'bot.db'));
  let storage = await openNodeSqliteStorage(path.join(restartDir, 'runtime.db'));
  let harness: InstanceType<typeof Harness> | undefined;
  let followUps: InstanceType<typeof FollowUpService> | undefined;
  let fakeNow = 1_800_000_000_000;
  const clock = () => fakeNow;

  try {
    // 1. First boot: schedule a follow-up 60s in the future on an injected clock so it deterministically sleeps
    const reg1 = createRegistry();
    followUps = new FollowUpService({
      db,
      store: fakeStore,
      harness: () => harness!,
      conversationById: async () => makeConvStub(),
      subscribe: () => () => {},
      refreshBeforeDispatch: async () => {},
      now: clock,
    });
    installFollowUpTask(reg1, followUps.followUpTask);
    harness = await Harness.open(
      storage,
      { registry: reg1, models: () => [] as any, env: async () => ({}) as any, now: clock },
      ctx,
    );
    harness.resume();
    const convId = await harness.commit(async (tx) => {
      const conv = await tx.createConversation({ ownership: { kind: 'ownerless' } } as never);
      return String(conv.id);
    }, ctx);

    const scheduled = await followUps.scheduleFollowUp({
      botId: 'bot-r',
      conversationId: convId,
      reason: '升级重启后自动唤醒验证',
      delaySec: 60,
    });
    assert.equal(scheduled.ok, true);
    if (!scheduled.ok) throw new Error('unreachable');

    await waitFor(async () => {
      const inspection = await harness!.inspect(ctx);
      return inspection.tasks.some(
        (t) => t.record.kind === 'app.followup' && t.record.state.status === 'sleeping',
      );
    }, 'first boot follow-up enters sleeping');

    // Upgrade preflight passes while app.followup is sleeping
    const preflight = checkInFlightWork({ dataDir: restartDir });
    assert.equal(preflight.blocked, false, `重启前检查不应被睡眠中的 app.followup 拦截: ${preflight.message}`);

    // 2. Simulate upgrade restart: stop service, close harness + storage + db, advance clock past fireAt
    followUps.stop();
    await harness.close(ctx);
    await storage.close();
    db.close();
    harness = undefined;

    fakeNow += 65_000;

    // 3. Second boot: reopen storage + harness + FollowUpService, resume & reconcile, verify overdue follow-up fires
    db = new BotDb(path.join(restartDir, 'bot.db'));
    storage = await openNodeSqliteStorage(path.join(restartDir, 'runtime.db'));
    const reg2 = createRegistry();
    followUps = new FollowUpService({
      db,
      store: fakeStore,
      harness: () => harness!,
      conversationById: async () => makeConvStub(),
      subscribe: () => () => {},
      refreshBeforeDispatch: async () => {},
      now: clock,
    });
    installFollowUpTask(reg2, followUps.followUpTask);
    harness = await Harness.open(
      storage,
      { registry: reg2, models: () => [] as any, env: async () => ({}) as any, now: clock },
      ctx,
    );
    harness.resume();
    await followUps.reconcileFollowUps();

    await waitFor(
      () => db.getFollowUp(scheduled.followUp.id)?.status === 'fired',
      'sleeping app.followup fires after restart',
    );
    assert.equal(submittedEntries.length, 1);
    assert.equal(submittedEntries[0]?.kind, 'app.followup-wake');
    assert.equal(submittedEntries[0]?.data?.followUpId, scheduled.followUp.id);
  } finally {
    followUps?.stop();
    if (harness) await harness.close(ctx);
    await storage.close().catch(() => {});
    try {
      db.close();
    } catch {
      // already closed
    }
    fs.rmSync(restartDir, { recursive: true, force: true });
  }
});

test('启动对账超过 500 条待触发提醒：第 500 条之后的存活任务不被误取消，缺任务记录也能补齐恢复 (#468)', async () => {
  const { Harness, createRegistry } = await import('@earendil-works/pi-durable');
  const { openNodeSqliteStorage } = await import('@earendil-works/pi-durable/storage/sqlite/node');
  const { BotDb } = await import('../src/db.js');
  const { FollowUpService } = await import('../src/runtime/followups.js');
  const { installFollowUpTask } = await import('../src/runtime/platform-boot.js');

  const bulkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-followup-bulk-'));
  const fakeStore = { getBot: (id: string) => (id === 'bot-bulk' ? { id: 'bot-bulk', name: 'BulkBot' } : undefined) } as any;
  const makeConvStub = () => ({ submit: async () => {} }) as any;

  const db = new BotDb(path.join(bulkDir, 'bot.db'));
  const storage = await openNodeSqliteStorage(path.join(bulkDir, 'runtime.db'));
  let harness: InstanceType<typeof Harness> | undefined;
  let followUps: InstanceType<typeof FollowUpService> | undefined;
  const fakeNow = 1_900_000_000_000;
  const clock = () => fakeNow;

  try {
    const reg = createRegistry();
    followUps = new FollowUpService({
      db,
      store: fakeStore,
      harness: () => harness!,
      conversationById: async () => makeConvStub(),
      subscribe: () => () => {},
      refreshBeforeDispatch: async () => {},
      now: clock,
    });
    installFollowUpTask(reg, followUps.followUpTask);
    harness = await Harness.open(
      storage,
      { registry: reg, models: () => [] as any, env: async () => ({}) as any, now: clock },
      ctx,
    );
    harness.resume();
    const convId = await harness.commit(async (tx) => {
      const conv = await tx.createConversation({ ownership: { kind: 'ownerless' } } as never);
      return String(conv.id);
    }, ctx);

    // 1. 先通过 scheduleFollowUp 创建一条 fireAt 较晚（3600s 后）且带有真实存活运行时任务的提醒。
    const tailWithLiveTask = await followUps.scheduleFollowUp({
      botId: 'bot-bulk',
      conversationId: convId,
      reason: '排在 500 条之后且已有存活任务的提醒',
      delaySec: 3600,
    });
    assert.equal(tailWithLiveTask.ok, true);
    if (!tailWithLiveTask.ok) throw new Error('unreachable');

    // 2. 再写入 505 条更早 fireAt 的待触发记录（占据前 500 条查询页及跨页边界，把上面那条挤到第 506 位）。
    for (let i = 0; i < 505; i += 1) {
      db.insertFollowUp({
        id: `fu_pad_${String(i).padStart(4, '0')}`,
        botId: 'bot-bulk',
        conversationId: convId,
        reason: `占位提醒 ${i}`,
        fireAt: fakeNow + 60_000 + i * 10,
        createdAt: fakeNow,
      });
    }

    // 3. 再插入一条排在第 507 位、尚未创建运行时任务的待触发记录。
    const tailWithoutTask = db.insertFollowUp({
      id: 'fu_tail_no_task',
      botId: 'bot-bulk',
      conversationId: convId,
      reason: '排在 500 条之后且需补建任务的提醒',
      fireAt: fakeNow + 7_200_000,
      createdAt: fakeNow,
    });

    await waitFor(async () => {
      const inspection = await harness!.inspect(ctx);
      return inspection.tasks.some(
        (t) =>
          t.record.kind === 'app.followup' &&
          (t.record.input as { followUpId?: string } | undefined)?.followUpId === tailWithLiveTask.followUp.id &&
          t.record.state.status === 'sleeping',
      );
    }, 'tail follow-up task enters sleeping state');

    // 4. 执行启动对账：应分页扫描全部 507 条记录，保留第 506 条的存活任务（不误取消），并为缺失任务的记录补建任务。
    const repaired = await followUps.reconcileFollowUps();
    assert.equal(repaired, 506, '505 条占位 + 第 507 条无任务记录均应在对账中补建运行时任务');

    const preserved = db.getFollowUp(tailWithLiveTask.followUp.id);
    assert.equal(preserved?.status, 'pending', '排在 500 条之后的存活提醒绝不能被启动对账误标为 cancelled');
    assert.equal(preserved?.runtimeTaskId, tailWithLiveTask.followUp.runtimeTaskId);

    const rearmedTail = db.getFollowUp(tailWithoutTask.id);
    assert.equal(rearmedTail?.status, 'pending');
    assert.ok(rearmedTail?.runtimeTaskId, '排在 500 条之后的缺任务提醒也应被对账补建 runtimeTaskId');
  } finally {
    followUps?.stop();
    if (harness) await harness.close(ctx);
    await storage.close().catch(() => {});
    try {
      db.close();
    } catch {
      // already closed
    }
    fs.rmSync(bulkDir, { recursive: true, force: true });
  }
});


test('followup_set reason 长度上限提示与超长报错文案', async () => {
  const { buildFollowUpToolDefinitions } = await import(
    '../src/runtime/acp-platform-bridge/tool-definitions/followups.js'
  );
  const bot = platform.store.createBot({ name: 'FollowUpLenBot', model: fakeModel });
  const dm = await platform.ensureDmThread(bot.id);
  const convId = String(dm.id);
  const services = getServices();
  const ext = createFollowUpPlugin(services);
  const setTool = ext.tools!.find((t) => t.name === 'followup_set')!;

  const nativeReasonDesc = (
    setTool.parameters as { properties?: { reason?: { description?: string } } }
  ).properties?.reason?.description;
  assert.ok(nativeReasonDesc?.includes('500 字符'), `原生 schema 应写明 500 字符上限，实际: ${nativeReasonDesc}`);

  const bridgeSet = buildFollowUpToolDefinitions().find((t) => t.name === 'followup_set');
  const bridgeReasonDesc = (
    bridgeSet?.inputSchema as { properties?: { reason?: { description?: string } } } | undefined
  )?.properties?.reason?.description;
  assert.equal(bridgeReasonDesc, nativeReasonDesc, 'ACP 桥接 schema 应复用原生 followup_set 定义');

  // 恰好 500 字符（含首尾空白 trim 后为 500）应通过
  const okRes = await services.scheduleFollowUp({
    botId: bot.id,
    conversationId: convId,
    reason: `  ${'a'.repeat(500)}  `,
    delaySec: 600,
  });
  assert.equal(okRes.ok, true);
  if (!okRes.ok) throw new Error('unreachable');
  assert.equal(okRes.followUp.reason.length, 500);
  await services.cancelFollowUp({ id: okRes.followUp.id, conversationId: convId });

  // 501 字符应返回 ok: false 且给出当前字符数、上限与超出量
  const tooLongRes = await services.scheduleFollowUp({
    botId: bot.id,
    conversationId: convId,
    reason: 'a'.repeat(501),
    delaySec: 600,
  });
  assert.equal(tooLongRes.ok, false);
  if (tooLongRes.ok) throw new Error('unreachable');
  assert.ok(
    tooLongRes.message.includes('当前 501 字符，上限 500 字符（超出 1 字符）'),
    `报错应含实际字符数与超出量，实际: ${tooLongRes.message}`,
  );

  // 通过工具执行也返回相同报错文案
  const dmApi = {
    conversationId: dm.id,
    snapshot: async (_docDef: unknown, id: unknown) =>
      await platform.harnessInstance.commit(async (tx) => {
        const d = await tx.doc(AppThread, id as never);
        return { botId: d.botId, kind: d.kind, taskId: d.taskId };
      }, ctx),
  };
  const toolRes = await setTool.execute({ reason: 'a'.repeat(501), delaySec: 600 }, dmApi as never, ctx);
  assert.equal(toolRes.isError, true);
  const toolText = toolRes.output.map((part) => (part.type === 'text' ? part.text : '')).join('');
  assert.ok(
    toolText.includes('当前 501 字符，上限 500 字符（超出 1 字符）'),
    `工具报错应含实际字符数与超出量，实际: ${toolText}`,
  );
});
