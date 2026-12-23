import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import './helpers/hermetic-models.js';

const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-acp-routine-subagent-'));
const dataDir = path.join(testDir, 'data');
const workspaceDir = path.join(testDir, 'workspace');
fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
fs.mkdirSync(workspaceDir, { recursive: true });

process.env.PI_BOT_DATA = dataDir;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');
const { closeAllAcpClients } = await import('../src/runtime/acp-manager.js');
const { pumpRoutines } = await import('./helpers/routine.js');

const fixturePath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  'fixtures/fake-acp-agent.mjs',
);

await platform.ready;

after(async () => {
  await closeAllAcpClients();
  await platform.stop();
  fs.rmSync(testDir, { recursive: true, force: true });
});

async function apiJson(
  method: string,
  urlPath: string,
  body?: unknown,
): Promise<{ status: number; data: any }> {
  const res = await app.request(urlPath, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { status: res.status, data };
}

async function waitFor<T>(
  check: () => T | Promise<T>,
  label: string,
  timeoutMs = 20_000,
): Promise<Exclude<T, false | null | undefined>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await check();
    if (val) return val as Exclude<T, false | null | undefined>;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`waitFor timed out: ${label}`);
}

async function waitForThread(
  cid: string,
  predicate: (data: any) => boolean,
  timeoutMs = 20_000,
): Promise<any> {
  let lastData: any;
  return await waitFor(async () => {
    const res = await apiJson('GET', `/api/threads/${encodeURIComponent(cid)}`);
    lastData = res.data;
    return predicate(lastData) ? lastData : false;
  }, `thread ${cid} (last entries=${JSON.stringify(lastData?.entries?.slice(-2))})`, timeoutMs);
}

async function setupFakeAgent(id: string): Promise<void> {
  const putRes = await apiJson('PUT', `/api/acp/${encodeURIComponent(id)}`, {
    name: `Agent ${id}`,
    description: 'Fake ACP Agent',
    command: process.execPath,
    args: [fixturePath],
    cwd: workspaceDir,
  });
  assert.equal(putRes.status, 200);
}

async function createAcpBot(name: string, agentId: string): Promise<string> {
  const res = await apiJson('POST', '/api/bots', { name, acpAgentId: agentId });
  assert.equal(res.status, 200);
  assert.equal(res.data.model, undefined);
  return res.data.id as string;
}

test('1. ACP Bot spawn_subagent（记录 ACP 模型且不借用原生模型、D260 隔离、模型覆写拒绝、subagent-done 回执唤醒主对话）', async () => {
  await setupFakeAgent('fake-sub-1');
  const botId = await createAcpBot('ACP-分身主控', 'fake-sub-1');
  const dm = await platform.ensureDmThread(botId);
  const dmCid = String(dm.id);

  // Attempt model override via MCP spawn_subagent: must refuse clearly without creating a row
  const badSpawnArgs = JSON.stringify({
    title: '不允许指定原生模型',
    spec: 'SHOULD_FAIL',
    model: 'openai/gpt-4o',
  });
  const badRes = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
    text: `CALL_MCP:spawn_subagent:${badSpawnArgs}`,
  });
  assert.equal(badRes.status, 200);
  const tdBad = await waitForThread(
    dmCid,
    (d) =>
      Array.isArray(d?.entries) &&
      d.entries.some((e: any) => e.role === 'assistant' && String(e.text).includes('MCP_RESULT[spawn_subagent]')) &&
      !d.live?.running,
  );
  const badReply = tdBad.entries.find((e: any) => e.role === 'assistant').text as string;
  assert.ok(badReply.includes('不在外部智能体「fake-sub-1」的可用列表中'), badReply);
  assert.ok(badReply.includes('gemini-4-neon'), badReply);
  assert.ok(badReply.includes('gemini-4-hydrogen'), badReply);
  assert.equal(platform.db.listSubagents({ botId }).length, 0);

  // Spawn valid subagent that probes system prompt & MCP tool list (no recursive CALL_MCP echo in wakeup receipt)
  const subSpec = ['LIST_MCP_TOOLS', 'ECHO_SYSTEM_PROMPT', 'SUBAGENT_FINAL_RESULT_99'].join('\n');
  const spawnArgs = JSON.stringify({
    title: '分析模块结构',
    spec: subSpec,
    done: '给出模块结论',
  });
  const okRes = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
    text: `CALL_MCP:spawn_subagent:${spawnArgs}`,
  });
  assert.equal(okRes.status, 200);

  const subRow = await waitFor(() => {
    const rows = platform.db.listSubagents({ botId });
    const row = rows[0];
    return row && row.status === 'completed' ? row : false;
  }, 'subagent completed');

  assert.deepEqual(
    subRow.model,
    { provider: 'acp:fake-sub-1', modelId: 'gemini-4-neon' },
    'ACP 分身应记录 acp:<agentId> 模型，不借用原生模型',
  );
  assert.ok(subRow.model?.provider.startsWith('acp:'), 'ACP 分身 provider 必须落在 acp: 命名空间');
  assert.equal(
    subRow.thinkingLevel,
    undefined,
    '未配置 acpThinkingLevel / defaultThinkingLevel 时不填 thinkingLevel',
  );
  assert.ok(subRow.subagentConversationId);
  assert.match(subRow.result, /SUBAGENT_FINAL_RESULT_99/);
  assert.match(subRow.result, /私有分身执行会话/);
  assert.match(subRow.result, /SYS=\[/);
  assert.equal(subRow.result.includes('MCP_TOOLS=['), true);

  // Wait for Outbox subagent-done receipt to land AND wake ACP Bot DM exactly once
  const tdAfter = await waitForThread(
    dmCid,
    (d) =>
      Array.isArray(d?.entries) &&
      d.entries.some((e: any) => e.role === 'bot-message' && e.notice === 'subagent-done' && String(e.text).includes('分析模块结构')) &&
      d.entries.some(
        (e: any) =>
          e.role === 'assistant' &&
          !String(e.text).includes('CALL_MCP:spawn_subagent') &&
          String(e.text).includes('分析模块结构'),
      ) &&
      !d.live?.running,
  );
  const wakeReplies = tdAfter.entries.filter(
    (e: any) =>
      e.role === 'assistant' &&
      !String(e.text).includes('CALL_MCP:spawn_subagent') &&
      String(e.text).includes('分析模块结构'),
  );
  assert.equal(wakeReplies.length, 1);

  // Also verify D260 refusals inside a real ACP subagent session end-to-end
  const work = (platform as any).work as {
    spawnSubagent: (input: { conversationId: string; title?: string; spec: string }) => Promise<{ ok: boolean; runId?: string }>;
  };
  const d260Sub = await work.spawnSubagent({
    conversationId: dmCid,
    title: 'D260隔离验证',
    spec: [
      'CALL_MCP:spawn_subagent:{"spec":"nested"}',
      `CALL_MCP:assign_task:${JSON.stringify({ to: botId, title: 'x', spec: 'y' })}`,
      `CALL_MCP:send_message:${JSON.stringify({ to: botId, text: 'hi' })}`,
      `CALL_MCP:routine_create:${JSON.stringify({ title: 'r', prompt: 'p', every: '5m' })}`,
      'D260_CHECK_DONE',
    ].join('\n'),
  });
  assert.equal(d260Sub.ok, true);
  const d260Row = await waitFor(() => {
    const row = platform.db.getSubagent(d260Sub.runId!);
    return row && row.status === 'completed' ? row : false;
  }, 'D260 check subagent completed');
  assert.match(d260Row.result, /分身会话里不能再开分身/);
  assert.match(d260Row.result, /分身会话里不能派任务/);
  assert.match(d260Row.result, /分身会话里不能给其他 Bot 发消息/);
  assert.match(d260Row.result, /当前会话不能修改或触发定时任务/);
  await waitForThread(
    dmCid,
    (d) =>
      Array.isArray(d?.entries) &&
      d.entries.some((e: any) => e.role === 'bot-message' && e.notice === 'subagent-done' && String(e.text).includes('D260隔离验证')) &&
      !d.live?.running,
  );
});

test('2. ACP 分身 continueId：运行中插话（spawn_subagent + messageSubagent）与完成后第 2 轮复用热会话及 MCP 令牌', async () => {
  await setupFakeAgent('fake-sub-2');
  const botId = await createAcpBot('ACP-分身续用', 'fake-sub-2');
  const dm = await platform.ensureDmThread(botId);
  const dmCid = String(dm.id);
  const work = (platform as any).work as {
    spawnSubagent: (input: { conversationId: string; title?: string; spec: string; continueId?: string; mode?: string }) => Promise<{ ok: boolean; message: string; runId?: string }>;
  };

  // Start slow round 1
  const round1Start = await work.spawnSubagent({
    conversationId: dmCid,
    title: '慢分身第1轮',
    spec: 'DELAY_MS:800 ROUND1_BODY',
  });
  assert.equal(round1Start.ok, true);
  const run1Id = round1Start.runId!;

  const runningRow = await waitFor(async () => {
    const r = platform.db.getSubagent(run1Id);
    if (!r || r.status !== 'running' || !r.subagentConversationId) return false;
    return (await platform.liveState(r.subagentConversationId)).running ? r : false;
  }, 'round 1 running');

  // Steer while live via continueId AND via messageSubagent HTTP/service path
  const liveSteer = await work.spawnSubagent({
    conversationId: dmCid,
    continueId: run1Id,
    spec: 'LIVE_CONTINUE_STEER_1',
    mode: 'steer',
  });
  assert.equal(liveSteer.ok, true);
  assert.ok(liveSteer.message.includes('已插话到分身'));

  const httpSteer = await apiJson('POST', `/api/subagents/${encodeURIComponent(run1Id)}/message`, {
    text: 'HTTP_MESSAGE_STEER_2',
    mode: 'followUp',
  });
  assert.equal(httpSteer.status, 200);
  assert.equal(httpSteer.data.ok, true);

  const settled1 = await waitFor(() => {
    const r = platform.db.getSubagent(run1Id);
    return r && r.status === 'completed' ? r : false;
  }, 'round 1 completed after steers');
  assert.ok(settled1.result.includes('HTTP_MESSAGE_STEER_2') || settled1.result.includes('LIVE_CONTINUE_STEER_1'));

  const subConv = await platform.transcriptWindow(runningRow.subagentConversationId!, 50);
  const allReplies = subConv.entries.filter((e) => e.role === 'assistant').map((e) => e.text).join('\n');
  assert.ok(allReplies.includes('ROUND1_BODY'));
  assert.ok(allReplies.includes('LIVE_CONTINUE_STEER_1'));
  assert.ok(allReplies.includes('HTTP_MESSAGE_STEER_2'));

  // Now round 1 is finished -> call MCP spawn_subagent with continueId to start round 2 in the SAME session + warm MCP bridge!
  const continueArgs = JSON.stringify({
    continueId: run1Id,
    title: '续用第2轮',
    spec: `CALL_MCP:memory:${JSON.stringify({ action: 'add', scope: 'bot', content: '分身第2轮热会话写入记忆' })}\nROUND2_CONTINUED_OK`,
  });
  const dmAsk = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
    text: `CALL_MCP:spawn_subagent:${continueArgs}`,
  });
  assert.equal(dmAsk.status, 200);

  const run2 = await waitFor(() => {
    const child = platform.db.subagentContinuedBy(run1Id);
    return child && child.status === 'completed' ? child : false;
  }, 'round 2 completed');

  assert.equal(run2.round, 2);
  assert.equal(run2.continueOf, run1Id);
  assert.equal(run2.subagentConversationId, settled1.subagentConversationId);
  assert.ok(run2.result.includes('ROUND2_CONTINUED_OK'));
  assert.ok(run2.result.includes('"isError":false'), '第 2 轮复用同一 MCP 桥接令牌不应报 401');
  const mem = platform.memory.read('bot', platform.store.requireBot(botId));
  assert.ok(mem.text.includes('分身第2轮热会话写入记忆'));
});

test('3. ACP cancel_subagent 中止与 stop_all_work（停分身、不停正在执行的 ACP 定时任务）', async () => {
  await setupFakeAgent('fake-sub-stop');
  const botId = await createAcpBot('ACP-停止隔离', 'fake-sub-stop');
  const dm = await platform.ensureDmThread(botId);
  const dmCid = String(dm.id);
  const work = (platform as any).work as {
    spawnSubagent: (input: { conversationId: string; title?: string; spec: string }) => Promise<{ ok: boolean; runId?: string }>;
  };

  // Start slow ACP subagent and cancel via MCP cancel_subagent
  const s1 = await work.spawnSubagent({
    conversationId: dmCid,
    title: '将被取消的分身',
    spec: 'DELAY_MS:10000 WILL_BE_CANCELLED',
  });
  assert.equal(s1.ok, true);
  await waitFor(async () => {
    const r = platform.db.getSubagent(s1.runId!);
    if (!r || r.status !== 'running' || !r.subagentConversationId) return false;
    return (await platform.liveState(r.subagentConversationId)).running;
  }, 's1 active in ACP');

  const cancelCall = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
    text: `CALL_MCP:cancel_subagent:${JSON.stringify({ runId: s1.runId, reason: '测试取消' })}`,
  });
  assert.equal(cancelCall.status, 200);
  const cancelledSub = await waitFor(() => {
    const r = platform.db.getSubagent(s1.runId!);
    return r && r.status === 'cancelled' ? r : false;
  }, 's1 cancelled');
  assert.equal(cancelledSub.status, 'cancelled');

  // Wait for DM turn from cancelCall to finish first
  await waitForThread(
    dmCid,
    (d) => Array.isArray(d?.entries) && d.entries.some((e: any) => e.role === 'assistant' && String(e.text).includes('MCP_RESULT[cancel_subagent]')) && !d.live?.running,
  );

  // Now launch BOTH a slow ACP subagent AND a slow ACP scheduled run, then invoke stopAllWork
  const s2 = await work.spawnSubagent({
    conversationId: dmCid,
    title: '将被全部停止清掉的分身',
    spec: 'DELAY_MS:10000 STOP_ALL_SUB',
  });
  assert.equal(s2.ok, true);
  await waitFor(async () => {
    const r = platform.db.getSubagent(s2.runId!);
    if (!r || r.status !== 'running' || !r.subagentConversationId) return false;
    return (await platform.liveState(r.subagentConversationId)).running;
  }, 's2 active in ACP');

  const createdSched = await platform.createScheduledTask({
    botId,
    title: '运行中的定时任务',
    prompt: 'DELAY_MS:10000 ROUTINE_MUST_SURVIVE_STOP_ALL',
    kind: 'every',
    every: '10m',
    enabled: false,
    deliver: 'card',
  });
  assert.equal(createdSched.ok, true);
  if (!createdSched.ok) return;
  const schedId = createdSched.schedule.id;

  const triggered = await platform.triggerScheduledTaskNow(schedId, botId);
  assert.equal(triggered.ok, true);
  if (!triggered.ok) return;
  const runId = triggered.run.id;

  await waitFor(async () => {
    const run = platform.db.getScheduledTaskRun(runId);
    if (!run || run.status !== 'running' || !run.workerConversationId) return false;
    return (await platform.liveState(run.workerConversationId)).running;
  }, 'scheduled run active in ACP');

  const stopRes = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/stop-all`, {
    conversationId: dmCid,
    reason: '停止测试',
  });
  assert.equal(stopRes.status, 200);
  assert.equal(stopRes.data.stopped.subagents.length, 1);
  assert.equal(stopRes.data.stopped.subagents[0].id, s2.runId);
  assert.equal(stopRes.data.stopped.routines.length, 0);
  assert.equal(stopRes.data.kept.routines.length, 1);
  assert.equal(stopRes.data.kept.routines[0].id, schedId);

  const s2Stopped = await waitFor(() => {
    const r = platform.db.getSubagent(s2.runId!);
    return r && r.status === 'cancelled' ? r : false;
  }, 's2 cancelled by stopAll');
  assert.equal(s2Stopped.status, 'cancelled');

  // Verify the scheduled run stayed alive, then cancel it cleanly for test teardown
  const stillRunning = platform.db.getScheduledTaskRun(runId);
  assert.equal(stillRunning?.status, 'running');
  const cancelRunRes = await platform.cancelScheduledTaskRun(schedId, botId);
  assert.equal(cancelRunRes.ok, true);
  await waitFor(async () => {
    const r = platform.db.getScheduledTaskRun(runId);
    if (!r || r.status !== 'cancelled') return false;
    return !r.workerConversationId || !(await platform.liveState(r.workerConversationId)).running;
  }, 'scheduled run stopped cleanly');
});

test('4. ACP 定时任务 MCP 全流程、routine_complete（notify:false 静默 / notify:true 送卡+叫醒）、D230 隔离与 context=continue 热会话跨轮不串扰', async () => {
  await setupFakeAgent('fake-sched');
  const botId = await createAcpBot('ACP-定时专员', 'fake-sched');
  const dm = await platform.ensureDmThread(botId);
  const dmCid = String(dm.id);

  // Create schedule via MCP (deliver: if_needed, enabled: false so only explicit runs trigger)
  const silentPrompt = [
    'LIST_MCP_TOOLS',
    'CALL_MCP:routine_create:{"title":"r","prompt":"p","every":"5m"}',
    'CALL_MCP:spawn_subagent:{"spec":"x"}',
    `CALL_MCP:assign_task:${JSON.stringify({ to: botId, title: 'x', spec: 'y' })}`,
    `CALL_MCP:send_message:${JSON.stringify({ to: botId, text: 'hi' })}`,
    'CALL_MCP:routine_complete:{"notify":false,"summary":"系统巡检一切正常"}',
  ].join('\n');
  const createCallArgs = JSON.stringify({
    title: 'ACP 巡检计划',
    prompt: silentPrompt,
    kind: 'every',
    every: '10m',
    enabled: false,
    deliver: 'if_needed',
  });
  const mCreate = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
    text: `CALL_MCP:routine_create:${createCallArgs}\nCALL_MCP:routine_list:{}`,
  });
  assert.equal(mCreate.status, 200);
  await waitForThread(
    dmCid,
    (d) =>
      Array.isArray(d?.entries) &&
      d.entries.some((e: any) => e.role === 'assistant' && String(e.text).includes('MCP_RESULT[routine_list]')) &&
      !d.live?.running,
  );

  const schedules = platform.db.listScheduledTasks({ botId });
  assert.equal(schedules.length, 1);
  const schedId = schedules[0]!.id;

  // Trigger silent run via MCP routine_run_now
  const entriesBeforeSilent = (await platform.transcriptWindow(dmCid, 100)).entries.length;
  const mRun1 = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
    text: `CALL_MCP:routine_run_now:${JSON.stringify({ id: schedId })}`,
  });
  assert.equal(mRun1.status, 200);
  await waitForThread(
    dmCid,
    (d) =>
      Array.isArray(d?.entries) &&
      d.entries.some((e: any) => e.role === 'assistant' && String(e.text).includes('MCP_RESULT[routine_run_now]')) &&
      !d.live?.running,
  );

  const run1 = await waitFor(() => {
    const runs = platform.db.listScheduledTaskRuns({ scheduleId: schedId });
    return runs[0] && runs[0].status === 'completed' ? runs[0] : false;
  }, 'silent routine run completed');
  assert.equal(run1.notify, false);
  assert.equal(run1.result, '系统巡检一切正常');
  assert.equal(run1.notifiedAt, null);
  assert.equal(run1.wokenAt, null);

  // Verify D230/D260 guards held inside the routine worker conversation
  const workerEntries1 = (await platform.transcriptWindow(run1.workerConversationId!, 50)).entries;
  const workerReply1 = workerEntries1.find((e) => e.role === 'assistant')?.text ?? '';
  assert.ok(workerReply1.includes('routine_complete'));
  assert.ok(workerReply1.includes('不能在定时任务执行会话内部新建'));
  assert.ok(workerReply1.includes('定时任务的执行会话里不能开分身'));
  assert.ok(workerReply1.includes('定时任务的执行会话里不能派任务'));
  assert.ok(workerReply1.includes('定时任务的执行会话里不能给其他 Bot 发消息'));

  // Wait briefly to confirm NO report card or wake was emitted to DM
  await new Promise((r) => setTimeout(r, 150));
  const afterSilentEntries = (await platform.transcriptWindow(dmCid, 100)).entries;
  assert.equal(
    afterSilentEntries.slice(entriesBeforeSilent).some((e) => e.role === 'scheduled-report'),
    false,
    'notify: false 不应投递卡片到主对话',
  );

  // Update schedule prompt to notify: true -> run -> expect report card + DM wake
  const alertPrompt = 'CALL_MCP:routine_complete:{"notify":true,"summary":"发现 2 个异常告警需处理"}';
  const updRes = await platform.updateScheduledTask(schedId, { prompt: alertPrompt }, botId);
  assert.equal(updRes.ok, true);
  const run2Trig = await platform.triggerScheduledTaskNow(schedId, botId);
  assert.equal(run2Trig.ok, true);
  if (!run2Trig.ok) return;

  const run2 = await waitFor(() => {
    const r = platform.db.getScheduledTaskRun(run2Trig.run.id);
    return r && r.status === 'completed' && r.wokenAt !== null ? r : false;
  }, 'notify=true run delivered and woken');
  assert.equal(run2.notify, true);
  assert.equal(run2.result, '发现 2 个异常告警需处理');
  assert.ok(run2.notifiedAt !== null);

  const dmAlert = await waitForThread(
    dmCid,
    (d) =>
      Array.isArray(d?.entries) &&
      d.entries.some((e: any) => e.role === 'scheduled-report' && String(e.text).includes('发现 2 个异常告警需处理')) &&
      d.entries.some((e: any) => e.role === 'assistant' && String(e.text).includes('发现 2 个异常告警需处理')) &&
      !d.live?.running,
  );
  const alertWakeReplies = dmAlert.entries.filter(
    (e: any) => e.role === 'assistant' && String(e.text).includes('发现 2 个异常告警需处理'),
  );
  assert.equal(alertWakeReplies.length, 1);

  // Test routine_history, routine_pause, routine_delete via MCP
  const mHistoryPause = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
    text: `CALL_MCP:routine_history:${JSON.stringify({ id: schedId })}\nCALL_MCP:routine_pause:${JSON.stringify({ id: schedId })}`,
  });
  assert.equal(mHistoryPause.status, 200);
  const tdHist = await waitForThread(
    dmCid,
    (d) =>
      Array.isArray(d?.entries) &&
      d.entries.some((e: any) => e.role === 'assistant' && String(e.text).includes('MCP_RESULT[routine_pause]')) &&
      !d.live?.running,
  );
  const histReply = tdHist.entries.find(
    (e: any) => e.role === 'assistant' && String(e.text).includes('MCP_RESULT[routine_history]'),
  ).text as string;
  assert.ok(histReply.includes('系统巡检一切正常'));
  assert.ok(histReply.includes('发现 2 个异常告警需处理'));
  assert.ok(histReply.includes(`已暂停定时任务「ACP 巡检计划」（\`${schedId}\`）`), 'routine_pause 在 DM 应返回成功并保持 dm 会话隔离');
  assert.equal(platform.db.getScheduledTask(schedId)?.enabled, false);

  const mDel = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
    text: `CALL_MCP:routine_delete:${JSON.stringify({ id: schedId })}`,
  });
  assert.equal(mDel.status, 200);
  const tdDel = await waitForThread(
    dmCid,
    (d) =>
      Array.isArray(d?.entries) &&
      d.entries.some((e: any) => e.role === 'assistant' && String(e.text).includes('MCP_RESULT[routine_delete]')) &&
      !d.live?.running,
  );
  const delReply = tdDel.entries.find(
    (e: any) => e.role === 'assistant' && String(e.text).includes('MCP_RESULT[routine_delete]'),
  ).text as string;
  assert.ok(delReply.includes(`已删除定时任务「ACP 巡检计划」（#${schedId}）`));
  assert.equal(platform.db.getScheduledTask(schedId), undefined);

  // Test context: 'continue' routine across 2 rounds:
  // Round 1 sets notify: false; Round 2 uses memory MCP tool WITHOUT calling routine_complete ->
  // must keep same worker conversation, succeed with MCP token (no 401), NOT leak Round 1 notify=false!
  const contCreate = await platform.createScheduledTask({
    botId,
    title: '连续上下文巡检',
    prompt: 'CALL_MCP:routine_complete:{"notify":false,"summary":"连续第1轮无事"}',
    kind: 'every',
    every: '10m',
    enabled: false,
    context: 'continue',
    deliver: 'wake',
  });
  assert.equal(contCreate.ok, true);
  if (!contCreate.ok) return;
  const contId = contCreate.schedule.id;

  const cr1 = await platform.triggerScheduledTaskNow(contId, botId);
  assert.equal(cr1.ok, true);
  if (!cr1.ok) return;
  const contRun1 = await waitFor(() => {
    const r = platform.db.getScheduledTaskRun(cr1.run.id);
    return r && r.status === 'completed' ? r : false;
  }, 'continue round 1 done');
  assert.equal(contRun1.notify, false);
  assert.equal(contRun1.notifiedAt, null);

  await platform.updateScheduledTask(
    contId,
    { prompt: `CALL_MCP:memory:${JSON.stringify({ action: 'add', scope: 'bot', content: '连续定时任务第2轮记忆' })}\nCONTINUE_ROUND_2_OUTPUT` },
    botId,
  );
  const cr2 = await platform.triggerScheduledTaskNow(contId, botId);
  assert.equal(cr2.ok, true);
  if (!cr2.ok) return;
  const contRun2 = await waitFor(() => {
    const r = platform.db.getScheduledTaskRun(cr2.run.id);
    return r && r.status === 'completed' && r.wokenAt !== null ? r : false;
  }, 'continue round 2 delivered and woken');

  assert.equal(contRun2.workerConversationId, contRun1.workerConversationId, '应复用同一条定时工作会话');
  assert.equal(contRun2.notify, undefined, '第 1 轮的 notify:false 不应泄漏到第 2 轮');
  assert.ok(contRun2.result.includes('CONTINUE_ROUND_2_OUTPUT'));
  assert.ok(contRun2.result.includes('turn=2'));
  assert.ok(contRun2.result.includes('"isError":false'), '第 2 轮调用 MCP 不应 401');
  assert.ok(platform.memory.read('bot', platform.store.requireBot(botId)).text.includes('连续定时任务第2轮记忆'));
});

test('5. ACP watch 计划检查相位：notify:false 静默不建主运行；notify:true 触发主运行并送达主对话', async () => {
  await setupFakeAgent('fake-watch');
  const botId = await createAcpBot('ACP-哨兵', 'fake-watch');
  await platform.ensureDmThread(botId);

  for (const row of platform.db.listScheduledTasks()) {
    if (row.runningRunId !== null || (row.checkRunId ?? null) !== null) {
      platform.db.upsertScheduledTask({ ...row, runningRunId: null, checkRunId: null });
    }
  }

  const created = await platform.createScheduledTask({
    botId,
    title: 'ACP Watch 监控',
    prompt: 'CALL_MCP:routine_complete:{"notify":false,"summary":"watch检查无变化"}',
    kind: 'watch',
    every: '10m',
    enabled: false,
    deliver: 'if_needed',
  });
  assert.equal(created.ok, true);
  if (!created.ok) return;
  const scheduleId = created.schedule.id;

  // Due slot 1: silent check
  const slot1 = Date.now();
  const s1 = platform.db.getScheduledTask(scheduleId)!;
  platform.db.upsertScheduledTask({ ...s1, enabled: true, nextRunAt: slot1 });
  await pumpRoutines(platform);

  const check1 = await waitFor(() => {
    const runs = platform.db.listScheduledTaskRuns({ scheduleId });
    return runs.find((r) => r.id.startsWith('sr_check_') && r.status === 'completed');
  }, 'watch check 1 completed');
  assert.equal(check1.result, 'watch检查无变化');
  assert.equal(check1.notify, false);

  const mainRunsAfterSilent = platform.db
    .listScheduledTaskRuns({ scheduleId })
    .filter((r) => !r.id.startsWith('sr_check_') && r.status !== 'skipped');
  assert.equal(mainRunsAfterSilent.length, 0, 'watch notify:false 不得启动主运行');

  // Update watch prompt so check returns notify: true -> launches main run
  await platform.updateScheduledTask(
    scheduleId,
    { prompt: 'CALL_MCP:routine_complete:{"notify":true,"summary":"检测到ACP WATCH异常事件"}' },
    botId,
  );
  const slot2 = Date.now() + 10;
  const s2 = platform.db.getScheduledTask(scheduleId)!;
  platform.db.upsertScheduledTask({ ...s2, enabled: true, nextRunAt: slot2 });
  await pumpRoutines(platform);

  const mainRun = await waitFor(() => {
    const runs = platform.db.listScheduledTaskRuns({ scheduleId });
    return runs.find((r) => !r.id.startsWith('sr_check_') && r.status === 'completed' && r.wokenAt !== null);
  }, 'watch main run completed and woken');
  assert.equal(mainRun.result, '检测到ACP WATCH异常事件');
  assert.equal(mainRun.notify, true);

  const dm = await platform.ensureDmThread(botId);
  const dmThread = await waitForThread(
    String(dm.id),
    (d) =>
      Array.isArray(d?.entries) &&
      d.entries.some((e: any) => e.role === 'scheduled-report' && String(e.text).includes('检测到ACP WATCH异常事件')) &&
      !d.live?.running,
  );
  assert.ok(dmThread.entries.some((e: any) => e.role === 'assistant' && String(e.text).includes('检测到ACP WATCH异常事件')));
});

test('6. ACP 定时任务返回 stopReason:cancelled → 真实交付链 settleWorkRun(countRun:false)、runCount 不增、DM 卡片 cancelled', async () => {
  await setupFakeAgent('fake-sched-cancel');
  const botId = await createAcpBot('ACP-取消专员', 'fake-sched-cancel');
  const dm = await platform.ensureDmThread(botId);
  const dmCid = String(dm.id);

  const settleCalls: Array<Record<string, unknown>> = [];
  const origSettleWorkRun = platform.scheduler.settleWorkRun.bind(platform.scheduler);
  platform.scheduler.settleWorkRun = async (info) => {
    settleCalls.push({ ...info });
    return origSettleWorkRun(info);
  };

  try {
    const created = await platform.createScheduledTask({
      botId,
      title: 'ACP 自取消定时任务',
      prompt: 'SIGNAL_READY RETURN_CANCELLED',
      kind: 'every',
      every: '10m',
      enabled: false,
      deliver: 'card',
    });
    assert.equal(created.ok, true);
    if (!created.ok) return;
    const scheduleId = created.schedule.id;
    const beforeCount = platform.db.getScheduledTask(scheduleId)!.runCount;

    const triggered = await platform.triggerScheduledTaskNow(scheduleId, botId);
    assert.equal(triggered.ok, true);
    if (!triggered.ok) return;
    const runId = triggered.run.id;

    const run = await waitFor(() => {
      const current = platform.db.getScheduledTaskRun(runId);
      return current?.status === 'cancelled' ? current : false;
    }, 'acp routine run cancelled');
    assert.equal(run.result, '');

    await waitFor(
      () => platform.db.getScheduledTask(scheduleId)?.runningRunId === null,
      'schedule slot released after cancel',
    );

    const afterSchedule = platform.db.getScheduledTask(scheduleId)!;
    assert.equal(afterSchedule.runCount, beforeCount, '取消不得增加 runCount');
    assert.equal(afterSchedule.lastStatus, 'cancelled');

    const settle = settleCalls.find((c) => c.runId === runId);
    assert.ok(settle, '必须经过真实 deliverRoutineWork 调到 settleWorkRun');
    assert.equal(settle.status, 'cancelled');
    assert.equal(settle.countRun, false);
    assert.equal(settle.result, '');
    assert.equal(settle.error, '');

    const events = platform.db.db
      .prepare('SELECT event_key FROM work_item_events WHERE work_id = ? ORDER BY id')
      .all(runId) as { event_key: string }[];
    assert.deepEqual(
      events.map((row) => row.event_key),
      ['cancel'],
    );

    const dmThread = await waitForThread(
      dmCid,
      (d) =>
        Array.isArray(d?.entries) &&
        d.entries.some((e: any) => e.role === 'scheduled-report' && e.runId === runId && e.status === 'cancelled'),
    );
    const card = dmThread.entries.find((e: any) => e.role === 'scheduled-report' && e.runId === runId);
    assert.equal(card.status, 'cancelled');
    assert.equal(dmThread.entries.some((e: any) => e.role === 'assistant'), false, 'deliver:card 不得唤醒主对话');
  } finally {
    platform.scheduler.settleWorkRun = origSettleWorkRun;
  }
});

test('8. ACP 分身按次指定模型与思考等级（E2E：DM 暴露可选模型、按显示名切换、continueId 继承/换模/no-think 清档、非法与跨智能体拒绝）', async () => {
  await setupFakeAgent('fake-sub-model');
  const probeRes = await apiJson('POST', '/api/acp/fake-sub-model/test');
  assert.equal(probeRes.status, 200, JSON.stringify(probeRes.data));

  const botId = await createAcpBot('ACP-分身切模', 'fake-sub-model');
  const patchParent = await apiJson('PATCH', `/api/bots/${encodeURIComponent(botId)}`, {
    acpModel: 'gemini-4-neon',
    acpThinkingLevel: 'medium',
  });
  assert.equal(patchParent.status, 200, JSON.stringify(patchParent.data));

  const dm = await platform.ensureDmThread(botId);
  const dmCid = String(dm.id);

  // 1) DM system prompt exposes available ACP models, and MCP rejects invalid thinkingLevel & cross-agent model
  const probePromptArgs = JSON.stringify({
    title: '无效思考等级',
    spec: 'SHOULD_FAIL',
    thinkingLevel: 'bogus',
  });
  const dmRes = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
    text: `ECHO_SYSTEM_PROMPT\nCALL_MCP:spawn_subagent:${probePromptArgs}`,
  });
  assert.equal(dmRes.status, 200);
  const dmTurn1 = await waitForThread(
    dmCid,
    (d) =>
      Array.isArray(d?.entries) &&
      d.entries.some((e: any) => e.role === 'assistant' && String(e.text).includes('MCP_RESULT[spawn_subagent]')) &&
      !d.live?.running,
  );
  const dmReply1 = dmTurn1.entries.find((e: any) => e.role === 'assistant').text as string;
  assert.match(dmReply1, /gemini-4-neon/);
  assert.match(dmReply1, /gemini-4-hydrogen/);
  assert.match(dmReply1, /no-think-model/);
  assert.match(dmReply1, /无效的思考等级/);
  assert.equal(platform.db.listSubagents({ botId }).length, 0);

  // Cross-agent model refusal via MCP
  const crossArgs = JSON.stringify({
    title: '跨智能体拒绝',
    spec: 'SHOULD_FAIL',
    model: 'acp:other-agent/gemini-4-neon',
  });
  const crossRes = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
    text: `CALL_MCP:spawn_subagent:${crossArgs}`,
  });
  assert.equal(crossRes.status, 200);
  const dmTurn2 = await waitForThread(
    dmCid,
    (d) =>
      Array.isArray(d?.entries) &&
      d.entries.filter((e: any) => e.role === 'assistant' && String(e.text).includes('MCP_RESULT[spawn_subagent]')).length >= 2 &&
      !d.live?.running,
  );
  const crossReply = dmTurn2.entries.filter((e: any) => e.role === 'assistant').slice(-1)[0].text as string;
  assert.match(crossReply, /不能跨智能体指定/);
  assert.equal(platform.db.listSubagents({ botId }).length, 0);

  // 2) Spawn subagent via MCP using display name 'Gemini 4 Hydrogen' and thinkingLevel 'low'
  const spawnArgs = JSON.stringify({
    title: 'Hydrogen低思考分身',
    spec: 'HYDROGEN_ROUND_1',
    model: 'Gemini 4 Hydrogen',
    thinkingLevel: 'low',
  });
  const spawnRes = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
    text: `CALL_MCP:spawn_subagent:${spawnArgs}`,
  });
  assert.equal(spawnRes.status, 200);

  const run1 = await waitFor(() => {
    const row = platform.db.listSubagents({ botId })[0];
    return row && row.status === 'completed' ? row : false;
  }, 'hydrogen round 1 completed');

  assert.deepEqual(run1.model, { provider: 'acp:fake-sub-model', modelId: 'gemini-4-hydrogen' });
  assert.equal(run1.thinkingLevel, 'low');
  assert.match(run1.result, /model=gemini-4-hydrogen thinking=low/);
  assert.ok(run1.subagentConversationId);

  const { AppThread } = await import('../src/domain/docs.js');
  const { conversationIdOf } = await import('../src/domain/conversation-id.js');
  const { BACKGROUND_CONTEXT } = await import('@earendil-works/chord/context');
  const subCid = conversationIdOf(run1.subagentConversationId);
  const t1 = await platform.harnessInstance.snapshot(AppThread, subCid, BACKGROUND_CONTEXT);
  assert.deepEqual(t1?.model, { provider: 'acp:fake-sub-model', modelId: 'gemini-4-hydrogen' });
  assert.equal(t1?.thinkingLevel, 'low');

  // Parent Bot remains on gemini-4-neon / medium
  const parentBot = platform.store.requireBot(botId);
  assert.equal(parentBot.acpModel, 'gemini-4-neon');
  assert.equal(parentBot.acpThinkingLevel, 'medium');

  // Wait for round 1 wakeup to settle before mutating parent bot
  await waitForThread(
    dmCid,
    (d) =>
      Array.isArray(d?.entries) &&
      d.entries.some((e: any) => e.role === 'bot-message' && e.notice === 'subagent-done' && String(e.text).includes('Hydrogen低思考分身')) &&
      !d.live?.running,
  );

  // 3) continueId round 2 omitting model/thinkingLevel inherits round 1 even if parent Bot changed
  const patchParent2 = await apiJson('PATCH', `/api/bots/${encodeURIComponent(botId)}`, {
    acpModel: 'gemini-4-neon',
    acpThinkingLevel: 'xhigh',
  });
  assert.equal(patchParent2.status, 200);

  const work = (platform as any).work as {
    spawnSubagent: (input: {
      conversationId: string;
      title?: string;
      spec: string;
      continueId?: string;
      model?: string;
      thinkingLevel?: string;
    }) => Promise<{ ok: boolean; message: string; runId?: string }>;
  };

  const r2Start = await work.spawnSubagent({
    conversationId: dmCid,
    continueId: run1.id,
    title: '继承第2轮',
    spec: 'HYDROGEN_ROUND_2',
  });
  assert.equal(r2Start.ok, true, r2Start.message);
  const run2 = await waitFor(() => {
    const row = platform.db.getSubagent(r2Start.runId!);
    return row && row.status === 'completed' ? row : false;
  }, 'round 2 completed');
  assert.deepEqual(run2.model, { provider: 'acp:fake-sub-model', modelId: 'gemini-4-hydrogen' });
  assert.equal(run2.thinkingLevel, 'low');
  assert.match(run2.result, /model=gemini-4-hydrogen thinking=low/);

  // 4) continueId round 3 switches warm ACP session to gemini-4-neon / xhigh
  const r3Start = await work.spawnSubagent({
    conversationId: dmCid,
    continueId: run2.id,
    title: '切换Neon第3轮',
    spec: 'NEON_ROUND_3',
    model: 'gemini-4-neon',
    thinkingLevel: 'xhigh',
  });
  assert.equal(r3Start.ok, true, r3Start.message);
  const run3 = await waitFor(() => {
    const row = platform.db.getSubagent(r3Start.runId!);
    return row && row.status === 'completed' ? row : false;
  }, 'round 3 completed');
  assert.deepEqual(run3.model, { provider: 'acp:fake-sub-model', modelId: 'gemini-4-neon' });
  assert.equal(run3.thinkingLevel, 'xhigh');
  assert.match(run3.result, /model=gemini-4-neon thinking=xhigh/);

  // 5) continueId round 4 switches to no-think-model and clears thinkingLevel on ledger and AppThread
  const r4Start = await work.spawnSubagent({
    conversationId: dmCid,
    continueId: run3.id,
    title: '切换NoThink第4轮',
    spec: 'NOTHINK_ROUND_4',
    model: 'no-think-model',
  });
  assert.equal(r4Start.ok, true, r4Start.message);
  const run4 = await waitFor(() => {
    const row = platform.db.getSubagent(r4Start.runId!);
    return row && row.status === 'completed' ? row : false;
  }, 'round 4 completed');
  assert.deepEqual(run4.model, { provider: 'acp:fake-sub-model', modelId: 'no-think-model' });
  assert.equal(run4.thinkingLevel, undefined);
  assert.match(run4.result, /model=no-think-model/);
  const t4 = await platform.harnessInstance.snapshot(AppThread, subCid, BACKGROUND_CONTEXT);
  assert.deepEqual(t4?.model, { provider: 'acp:fake-sub-model', modelId: 'no-think-model' });
  assert.equal(t4?.thinkingLevel, undefined);
  const { AgentDoc } = await import('@earendil-works/pi-durable');
  const a4 = await platform.harnessInstance.snapshot(AgentDoc, subCid, BACKGROUND_CONTEXT);
  assert.equal(a4?.thinkingLevel, undefined);

  // Also verify parent DM turn stayed on gemini-4-neon (subagent switch never leaks)
  const dmCheckRes = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
    text: 'PARENT_MODEL_CHECK',
  });
  assert.equal(dmCheckRes.status, 200);
  const dmAfter = await waitForThread(
    dmCid,
    (d) =>
      Array.isArray(d?.entries) &&
      d.entries.some((e: any) => e.role === 'assistant' && String(e.text).includes('PARENT_MODEL_CHECK')) &&
      !d.live?.running,
  );
  const parentReply = dmAfter.entries
    .filter((e: any) => e.role === 'assistant' && String(e.text).includes('PARENT_MODEL_CHECK'))
    .slice(-1)[0].text as string;
  assert.match(parentReply, /model=gemini-4-neon/);
});
