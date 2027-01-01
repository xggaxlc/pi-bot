import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import './helpers/hermetic-models.js';
import { h, importWeb, installSsrDialogPortal, readWebSource, renderUi } from './helpers/web.js';

installSsrDialogPortal();

const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-acp-queue-'));
const dataDir = path.join(testDir, 'data');
const workspaceDir = path.join(testDir, 'workspace');
fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
fs.mkdirSync(workspaceDir, { recursive: true });

process.env.PI_BOT_DATA = dataDir;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');
const { closeAllAcpClients } = await import('../src/runtime/acp-manager.js');
const { QueuedMessageRow } = await importWeb<{ QueuedMessageRow: any }>('features/chat/QueuedMessageRow');
const { TooltipProvider } = await importWeb<{ TooltipProvider: any }>('components/Tooltip');

const fixturePath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  'fixtures/fake-acp-agent.mjs',
);

const dummyPng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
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
  fn: () => Promise<T | false | undefined> | T | false | undefined,
  label: string,
  timeoutMs = 15_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`waitFor timed out: ${label}`);
}

async function waitForThread(
  cid: string,
  predicate: (data: any) => boolean,
  timeoutMs = 15_000,
): Promise<any> {
  let lastData: any;
  try {
    return await waitFor(
      async () => {
        const res = await apiJson('GET', `/api/threads/${encodeURIComponent(cid)}`);
        lastData = res.data;
        return predicate(lastData) ? lastData : false;
      },
      `thread ${cid}`,
      timeoutMs,
    );
  } catch {
    throw new Error(
      `waitForThread timed out for ${cid}; live=${JSON.stringify(lastData?.live)} entries=${JSON.stringify(lastData?.entries?.slice(-4))}`,
    );
  }
}

async function setupAcpBot(agentId: string, name: string): Promise<{ botId: string; cid: string }> {
  const putRes = await apiJson('PUT', `/api/acp/${encodeURIComponent(agentId)}`, {
    name: `Agent ${agentId}`,
    description: 'Fake ACP Agent',
    command: process.execPath,
    args: [fixturePath],
    cwd: workspaceDir,
  });
  assert.equal(putRes.status, 200);

  const createRes = await apiJson('POST', '/api/bots', {
    name,
    acpAgentId: agentId,
  });
  assert.equal(createRes.status, 200);
  const botId = createRes.data.id as string;
  const dm = await platform.ensureDmThread(botId);
  return { botId, cid: String(dm.id) };
}

test('1. ACP 排队消息不提前写入 app.chat，取消后不复活且不执行', async () => {
  const { botId, cid } = await setupAcpBot('fake-q-cancel', 'ACP取消队列测试');

  const first = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
    text: 'DELAY_MS:300 FIRST_TURN',
  });
  assert.equal(first.status, 200);

  await waitForThread(cid, (d) => Boolean(d?.live?.running));

  const second = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
    text: 'SECOND_SHOULD_CANCEL',
    mode: 'followUp',
  });
  assert.equal(second.status, 200);
  const secondId = second.data.submissionId as string;
  assert.ok(secondId.startsWith('acp-'));

  const duringRun = await waitForThread(
    cid,
    (d) => Array.isArray(d?.live?.queue) && d.live.queue.some((q: any) => q.id === secondId),
  );
  assert.equal(duringRun.live.queue[0].text, 'SECOND_SHOULD_CANCEL');
  assert.equal(duringRun.live.queue[0].mode, 'followUp');
  assert.equal(
    duringRun.entries.some((e: any) => e.role === 'user' && String(e.text).includes('SECOND_SHOULD_CANCEL')),
    false,
    '排队中的 ACP 消息不得提前写入持久化聊天记录',
  );

  const cancelRes = await apiJson(
    'DELETE',
    `/api/threads/${encodeURIComponent(cid)}/queue/${encodeURIComponent(secondId)}`,
  );
  assert.equal(cancelRes.status, 200);
  assert.deepEqual(cancelRes.data, { ok: true });

  const afterCancelWhileRunning = (await apiJson('GET', `/api/threads/${encodeURIComponent(cid)}`)).data;
  assert.equal(afterCancelWhileRunning.live?.queue?.length ?? 0, 0);

  const duplicateCancel = await apiJson(
    'DELETE',
    `/api/threads/${encodeURIComponent(cid)}/queue/${encodeURIComponent(secondId)}`,
  );
  assert.equal(duplicateCancel.status, 200);
  assert.deepEqual(duplicateCancel.data, { ok: false });

  const settled = await waitForThread(
    cid,
    (d) =>
      !d?.live?.running &&
      Array.isArray(d?.entries) &&
      d.entries.some((e: any) => e.role === 'assistant' && String(e.text).includes('FIRST_TURN')),
  );
  assert.equal(settled.live?.queue?.length ?? 0, 0);
  assert.equal(
    settled.entries.some((e: any) => String(e.text).includes('SECOND_SHOULD_CANCEL')),
    false,
    '已取消的 ACP 排队消息既不应在下一轮出现，也不应被模型执行',
  );
});

test('2. ACP steer 请求如实回落为排队，且 /queue/:id/steer 返回 ok:false', async () => {
  const { botId, cid } = await setupAcpBot('fake-q-steer', 'ACP-Steer诚实回落');

  const first = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
    text: 'DELAY_MS:300 TURN_ONE_STEER_CHECK',
  });
  assert.equal(first.status, 200);
  await waitForThread(cid, (d) => Boolean(d?.live?.running));

  const second = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
    text: 'REQUESTED_AS_STEER',
    mode: 'steer',
  });
  assert.equal(second.status, 200);
  const secondId = second.data.submissionId as string;

  const queuedView = await waitForThread(
    cid,
    (d) => Array.isArray(d?.live?.queue) && d.live.queue.some((q: any) => q.id === secondId),
  );
  assert.equal(
    queuedView.live.queue[0].mode,
    'followUp',
    'ACP 排队条目不应谎称「干预中 (steer)」，而应如实标记为 followUp',
  );

  const steerSwitch = await apiJson(
    'POST',
    `/api/threads/${encodeURIComponent(cid)}/queue/${encodeURIComponent(secondId)}/steer`,
  );
  assert.equal(steerSwitch.status, 200);
  assert.deepEqual(steerSwitch.data, { ok: false });

  const settled = await waitForThread(
    cid,
    (d) =>
      !d?.live?.running &&
      Array.isArray(d?.entries) &&
      d.entries.some((e: any) => e.role === 'assistant' && String(e.text).includes('REQUESTED_AS_STEER')),
  );
  const replies = settled.entries.filter((e: any) => e.role === 'assistant').map((e: any) => String(e.text));
  assert.equal(replies.length, 2);
  assert.ok(replies[0].includes('TURN_ONE_STEER_CHECK'));
  assert.ok(replies[1].includes('REQUESTED_AS_STEER'));
});

test('3. ACP 排队消息支持编辑文本与移除图片附件（PATCH /queue/:id）', async () => {
  const { botId, cid } = await setupAcpBot('fake-q-edit', 'ACP编辑队列测试');

  const first = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
    text: 'DELAY_MS:300 TURN_ONE_FOR_EDIT',
  });
  assert.equal(first.status, 200);
  await waitForThread(cid, (d) => Boolean(d?.live?.running));

  const second = await platform.sendUserMessage({
    botId,
    text: 'BEFORE_EDIT',
    mode: 'followUp',
    files: [
      { name: 'img1.png', mime: 'image/png', bytes: dummyPng },
      { name: 'img2.png', mime: 'image/png', bytes: dummyPng },
    ],
  });
  const queuedView = await waitForThread(
    cid,
    (d) => Array.isArray(d?.live?.queue) && d.live.queue.some((q: any) => q.id === second.submissionId),
  );
  const beforeAttachments = queuedView.live.queue[0].attachments as Array<{ name: string; url: string }>;
  assert.equal(beforeAttachments.length, 2);

  const patchRes = await apiJson(
    'PATCH',
    `/api/threads/${encodeURIComponent(cid)}/queue/${encodeURIComponent(second.submissionId)}`,
    {
      text: 'AFTER_EDIT',
      keepImageUrls: [beforeAttachments[1]!.url],
    },
  );
  assert.equal(patchRes.status, 200);
  assert.deepEqual(patchRes.data, { ok: true });

  const afterPatch = (await apiJson('GET', `/api/threads/${encodeURIComponent(cid)}`)).data;
  if (afterPatch.live?.queue?.length > 0) {
    assert.equal(afterPatch.live.queue[0].text, 'AFTER_EDIT');
    assert.equal(afterPatch.live.queue[0].attachments?.length, 1);
    assert.equal(afterPatch.live.queue[0].attachments?.[0]?.name, 'img2.png');
  }

  const settled = await waitForThread(
    cid,
    (d) =>
      !d?.live?.running &&
      Array.isArray(d?.entries) &&
      d.entries.some((e: any) => e.role === 'assistant' && String(e.text).includes('AFTER_EDIT')),
  );
  const userTurn2 = settled.entries.find(
    (e: any) => e.role === 'user' && String(e.text).includes('AFTER_EDIT'),
  );
  assert.ok(userTurn2, '编辑后的用户气泡应在开始执行时落盘');
  assert.equal(userTurn2.attachments?.length, 1);
  assert.equal(userTurn2.attachments?.[0]?.name, 'img2.png');
  assert.equal(
    settled.entries.some((e: any) => String(e.text).includes('BEFORE_EDIT')),
    false,
    '改前文本不应出现',
  );
  const replyTurn2 = settled.entries.find(
    (e: any) => e.role === 'assistant' && String(e.text).includes('AFTER_EDIT'),
  );
  assert.equal(String(replyTurn2.text).match(/IMAGE_RECEIVED:/g)?.length ?? 0, 1);
});

test('4. ACP 排队消息支持打断优先插队（POST /queue/:id/interrupt）并保留其余顺序', async () => {
  const { botId, cid } = await setupAcpBot('fake-q-interrupt', 'ACP打断队列测试');

  const first = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
    text: 'SLEEP_FOR_CANCEL FIRST_INTERRUPTED',
  });
  assert.equal(first.status, 200);
  await waitForThread(cid, (d) => Boolean(d?.live?.running));

  const second = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
    text: 'SECOND_IN_ORDER',
    mode: 'followUp',
  });
  const third = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
    text: 'THIRD_JUMP_TO_FRONT',
    mode: 'followUp',
  });
  assert.equal(second.status, 200);
  assert.equal(third.status, 200);

  await waitForThread(
    cid,
    (d) =>
      Array.isArray(d?.live?.queue) &&
      d.live.queue.length === 2 &&
      d.live.queue[1]?.id === third.data.submissionId,
  );

  const interruptRes = await apiJson(
    'POST',
    `/api/threads/${encodeURIComponent(cid)}/queue/${encodeURIComponent(third.data.submissionId)}/interrupt`,
  );
  assert.equal(interruptRes.status, 200);
  assert.deepEqual(interruptRes.data, { ok: true });

  const settled = await waitForThread(
    cid,
    (d) =>
      !d?.live?.running &&
      Array.isArray(d?.entries) &&
      d.entries.some((e: any) => e.role === 'assistant' && String(e.text).includes('SECOND_IN_ORDER')),
  );
  assert.ok(
    settled.entries.some((e: any) => e.role === 'note' && String(e.text).includes('已停止外部 ACP 智能体执行')),
  );
  const replies = settled.entries.filter((e: any) => e.role === 'assistant').map((e: any) => String(e.text));
  const jumpIdx = replies.findIndex((t: string) => t.includes('THIRD_JUMP_TO_FRONT'));
  const secondIdx = replies.findIndex((t: string) => t.includes('SECOND_IN_ORDER'));
  assert.ok(jumpIdx >= 0 && secondIdx > jumpIdx, '被打断提前的消息应先于原队列中的上一条执行');
});

test('5. ACP 分身会话中取消排队追加指示不写入时间线也不执行', async () => {
  const { botId } = await setupAcpBot('fake-q-subagent', 'ACP分身取消队列');
  const dm = await platform.ensureDmThread(botId);
  const work = (platform as any).work as {
    spawnSubagent: (input: { conversationId: string; title?: string; spec: string }) => Promise<{ ok: boolean; runId?: string }>;
  };

  const spawned = await work.spawnSubagent({
    conversationId: String(dm.id),
    title: 'ACP排队取消测试分身',
    spec: 'DELAY_MS:300 SUBAGENT_PRIMARY_TURN',
  });
  assert.equal(spawned.ok, true);
  const runId = spawned.runId!;

  const runningRow = await waitFor(async () => {
    const r = platform.db.getSubagent(runId);
    if (!r || r.status !== 'running' || !r.subagentConversationId) return false;
    return (await platform.liveState(r.subagentConversationId)).running ? r : false;
  }, 'ACP subagent running');
  const subConvId = runningRow.subagentConversationId!;

  const addRes = await apiJson('POST', `/api/subagents/${encodeURIComponent(runId)}/message`, {
    text: 'SUBAGENT_CANCELLED_ADDENDUM',
    mode: 'steer',
  });
  assert.equal(addRes.status, 200);
  assert.equal(addRes.data.ok, true);
  assert.match(String(addRes.data.message), /不支持回合中干预/);

  const during = await waitForThread(
    subConvId,
    (d) => Array.isArray(d?.live?.queue) && d.live.queue.length === 1,
  );
  assert.equal(during.live.queue[0].mode, 'followUp');
  assert.equal(
    during.entries.some((e: any) => String(e.text).includes('SUBAGENT_CANCELLED_ADDENDUM')),
    false,
    '分身排队中的追加指示不得提前写进时间线',
  );

  const cancelRes = await apiJson(
    'DELETE',
    `/api/threads/${encodeURIComponent(subConvId)}/queue/${encodeURIComponent(during.live.queue[0].id)}`,
  );
  assert.equal(cancelRes.status, 200);
  assert.deepEqual(cancelRes.data, { ok: true });

  const done = await waitFor(() => {
    const r = platform.db.getSubagent(runId);
    return r && r.status === 'completed' ? r : false;
  }, 'ACP subagent completed');
  assert.ok(done.result.includes('SUBAGENT_PRIMARY_TURN'));
  assert.equal(done.result.includes('SUBAGENT_CANCELLED_ADDENDUM'), false);

  const finalView = (await apiJson('GET', `/api/threads/${encodeURIComponent(subConvId)}`)).data;
  assert.equal(
    finalView.entries.some((e: any) => String(e.text).includes('SUBAGENT_CANCELLED_ADDENDUM')),
    false,
  );
  await waitForThread(String(dm.id), (d) => !d?.live?.running);
});

test('7. ACP 任务 message_task 默认 interrupt 打断当前轮并把新输入插到队首', async () => {
  const { botId } = await setupAcpBot('fake-task-interrupt', 'ACP任务打断测试');
  const delegator = platform.store.createBot({
    name: 'ACP任务委托方',
    model: { provider: 'nope', modelId: 'nope' },
  });
  const delegatorDm = String((await platform.ensureDmThread(delegator.id)).id);
  const assigned = await platform.assignTask({
    fromConversationId: delegatorDm,
    toBotId: botId,
    title: 'ACP 任务打断',
    spec: 'SLEEP_FOR_CANCEL OLD_ACP_TASK',
  });
  assert.equal(assigned.ok, true, assigned.message);
  const taskId = assigned.task!.id;

  const running = await waitFor(async () => {
    const row = platform.db.getTask(taskId);
    if (!row?.taskConversationId) return false;
    const live = await platform.liveState(row.taskConversationId);
    return live.running ? row : false;
  }, 'ACP task running');
  const taskConvId = running.taskConversationId!;

  const res = await platform.messageTask({
    taskId,
    text: 'NEW_ACP_TASK_JUMP',
    fromBotId: delegator.id,
    fromConversationId: delegatorDm,
  });
  assert.equal(res.ok, true, res.message);
  assert.match(res.message, /（interrupt）/);
  assert.match(res.message, /已打断它当前这一轮/);

  await waitFor(() => {
    const row = platform.db.getTask(taskId);
    return row && row.status === 'completed' ? row : false;
  }, 'ACP task completed after interrupt');
  const done = platform.db.getTask(taskId)!;
  assert.ok(done.result.includes('NEW_ACP_TASK_JUMP'), done.result);
  assert.equal(done.result.includes('OLD_ACP_TASK'), false, '被打断的旧轮不应产出回答');

  await waitForThread(
    taskConvId,
    (d) =>
      !d?.live?.running &&
      Array.isArray(d?.entries) &&
      d.entries.some((e: any) => e.role === 'note' && String(e.text).includes('已停止外部 ACP 智能体执行')),
  );
});

test('8. ACP 分身 continueId 默认 interrupt 打断当前轮并把新输入插到队首', async () => {
  const { botId } = await setupAcpBot('fake-sub-interrupt', 'ACP分身打断测试');
  const dm = await platform.ensureDmThread(botId);
  const dmCid = String(dm.id);
  const work = (platform as any).work as {
    spawnSubagent: (input: {
      conversationId: string;
      title?: string;
      spec: string;
      continueId?: string;
    }) => Promise<{ ok: boolean; message: string; runId?: string }>;
  };

  const spawned = await work.spawnSubagent({
    conversationId: dmCid,
    title: '慢分身打断',
    spec: 'SLEEP_FOR_CANCEL OLD_ACP_SUB',
  });
  assert.equal(spawned.ok, true, spawned.message);
  const runId = spawned.runId!;
  const runningRow = await waitFor(async () => {
    const row = platform.db.getSubagent(runId);
    if (!row || row.status !== 'running' || !row.subagentConversationId) return false;
    return (await platform.liveState(row.subagentConversationId)).running ? row : false;
  }, 'ACP subagent running');

  const res = await work.spawnSubagent({
    conversationId: dmCid,
    continueId: runId,
    title: '追加要求',
    spec: 'NEW_ACP_SUB_JUMP',
  });
  assert.equal(res.ok, true, res.message);
  assert.match(res.message, /（interrupt）/);
  assert.match(res.message, /已打断它当前这一轮/);

  await waitFor(() => {
    const row = platform.db.getSubagent(runId);
    return row && row.status === 'completed' ? row : false;
  }, 'ACP subagent completed after interrupt');
  const done = platform.db.getSubagent(runId)!;
  assert.ok(done.result.includes('NEW_ACP_SUB_JUMP'), done.result);
  assert.equal(done.result.includes('OLD_ACP_SUB'), false, '被打断的旧轮不应产出回答');
  await waitForThread(
    runningRow.subagentConversationId!,
    (d) =>
      !d?.live?.running &&
      Array.isArray(d?.entries) &&
      d.entries.some((e: any) => e.role === 'note' && String(e.text).includes('已停止外部 ACP 智能体执行')),
  );
});

test('6. 前端：不支持 steering 的 ACP Bot 隐藏干预按钮并严格校验队列接口 ok 状态', async () => {
  const chatArea = readWebSource('features/chat/ChatArea.tsx');
  const composerDock = readWebSource('features/chat/area/ChatComposerDock.tsx');
  assert.match(chatArea, /a\.id === activeBot\.acpAgentId && a\.supportsSteering === true/);
  assert.match(composerDock, /onSteerQueue=\{canSteerQueue \? onSteerQueue : undefined\}/);

  const handoffDialog = readWebSource('features/chat/BotHandoffDialog.tsx');
  assert.match(handoffDialog, /a\.id === executorBot\.acpAgentId && a\.supportsSteering === true/);
  assert.match(handoffDialog, /onSteerQueue=\{canSteerQueue \? handleSteerQueue : undefined\}/);

  const threadActions = readWebSource('app/useThreadActions.ts');
  for (const fnName of ['handleSteerQueue', 'handleCancelQueue', 'handleEditQueue', 'handleInterruptQueue']) {
    const idx = threadActions.indexOf(`const ${fnName} = useCallback`);
    assert.ok(idx >= 0, `${fnName} must exist`);
    const slice = threadActions.slice(idx, idx + 800);
    assert.match(slice, /if \(!res\?\.ok\)/, `${fnName} 必须检查服务端 ok 字段，不能吞掉静默失败`);
  }

  const html = await renderUi(
    h(
      TooltipProvider,
      null,
      h(QueuedMessageRow, {
        item: { id: 'acp-1', text: '排队中的消息', mode: 'followUp', origin: 'user' },
        allBots: [],
        onSteerQueue: undefined,
        onInterruptQueue: async () => {},
        onCancelQueue: async () => {},
        onSaveEdit: async () => {},
      }),
    ),
  );
  assert.match(html, /排队中/);
  assert.match(html, /编辑/);
  assert.match(html, /打断/);
  assert.match(html, /取消/);
  assert.equal(html.includes('干预'), false, 'ACP Bot 隐藏干预按钮时不得渲染「干预」或「干预中」');
});
