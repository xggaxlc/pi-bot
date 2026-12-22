import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import './helpers/hermetic-models.js';

const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-acp-first-class-'));
const dataDir = path.join(testDir, 'data');
const workspaceDir = path.join(testDir, 'workspace');
fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
fs.mkdirSync(workspaceDir, { recursive: true });

process.env.PI_BOT_DATA = dataDir;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');
const { conversationIdOf } = await import('../src/domain/conversation-id.js');
const { closeAllAcpClients } = await import('../src/runtime/acp-manager.js');
const { sessionAnswer, sessionProviderError, readFirstAssistantAnswer } = await import('../src/runtime/session-probe.js');
const { AcpPlatformBridge } = await import('../src/runtime/acp-platform-bridge.js');

const fixturePath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  'fixtures/fake-acp-agent.mjs',
);

// Wait for platform readiness (boot repairs / seed).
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

async function waitForThread(
  cid: string,
  predicate: (data: any) => boolean,
  timeoutMs = 15_000,
): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  let lastData: any;
  while (Date.now() < deadline) {
    const res = await apiJson('GET', `/api/threads/${encodeURIComponent(cid)}`);
    lastData = res.data;
    if (predicate(lastData)) return lastData;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`waitForThread timed out for ${cid}; last entries=${JSON.stringify(lastData?.entries?.slice(-3))}`);
}

async function waitForTaskStatus(taskId: string, statuses: readonly string[], timeoutMs = 15_000): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  let task: any;
  while (Date.now() < deadline) {
    task = platform.db.getTask(taskId);
    if (task && statuses.includes(task.status)) return task;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`waitForTaskStatus timed out for ${taskId}; status=${task?.status}`);
}

async function setupFakeAgent(id: string, extraArgs: string[] = []): Promise<void> {
  const putRes = await apiJson('PUT', `/api/acp/${encodeURIComponent(id)}`, {
    name: `Agent ${id}`,
    description: 'Fake ACP Agent',
    command: process.execPath,
    args: [fixturePath, ...extraArgs],
    cwd: workspaceDir,
  });
  assert.equal(putRes.status, 200);
}

test('1. ACP Bot 支持模板与 SOUL.md 人设创建，不分配原生模型', async () => {
  await setupFakeAgent('fake-fc-1');
  const tplRes = await apiJson('POST', '/api/templates', {
    name: '架构审查官',
    title: '代码架构师',
    soul: '你是严谨的架构审查官。',
  });
  assert.equal(tplRes.status, 201);
  const templateId = tplRes.data.id as string;

  const botFromTpl = await apiJson('POST', '/api/bots', {
    name: 'Antigravity 审查员',
    acpAgentId: 'fake-fc-1',
    template: templateId,
  });
  assert.equal(botFromTpl.status, 200);
  assert.equal(botFromTpl.data.acpAgentId, 'fake-fc-1');
  assert.equal(botFromTpl.data.model, undefined);
  assert.equal(platform.store.readSoul(botFromTpl.data.id).trim(), '你是严谨的架构审查官。');

  const botCustomSoul = await apiJson('POST', '/api/bots', {
    name: 'Antigravity 自定义',
    acpAgentId: 'fake-fc-1',
    soul: '请始终先给出结论，再列出依据。',
  });
  assert.equal(botCustomSoul.status, 200);
  assert.equal(botCustomSoul.data.model, undefined);
  assert.equal(platform.store.readSoul(botCustomSoul.data.id).trim(), '请始终先给出结论，再列出依据。');
});

test('2. 系统提示词、长期记忆（剥离元数据）、同行清单注入与无能力回退路径', async () => {
  await setupFakeAgent('fake-cap');
  await setupFakeAgent('fake-nocap', ['--no-capabilities']);

  const peerNative = platform.store.createBot({ name: '原生搭档', title: '数据分析师' });
  const acpCapRes = await apiJson('POST', '/api/bots', {
    name: 'ACP-能力版',
    acpAgentId: 'fake-cap',
    soul: '你是资深系统架构师。',
  });
  assert.equal(acpCapRes.status, 200);
  const botCapId = acpCapRes.data.id as string;
  const botCap = platform.store.requireBot(botCapId);

  // Write memory entries (user + bot) including metadata comment (pin) to verify stripEntryMeta
  platform.memory.apply('user', { action: 'add', content: '用户偏好中文简洁回答' }, botCap, {
    botId: botCapId,
    source: 'http',
    userText: '记住我喜欢中文简洁回答',
  });
  platform.memory.apply('bot', { action: 'add', content: '当前项目使用 TypeScript 与 Hono' }, botCap, {
    botId: botCapId,
    source: 'http',
  });

  // Path A: _meta.antigravity.systemPrompt.append
  const m1 = await apiJson('POST', `/api/bots/${encodeURIComponent(botCapId)}/messages`, {
    text: 'ECHO_SYSTEM_PROMPT',
  });
  assert.equal(m1.status, 200);
  const cid1 = m1.data.conversationId as string;
  const td1 = await waitForThread(
    cid1,
    (d) => Array.isArray(d?.entries) && d.entries.some((e: any) => e.role === 'assistant' && e.text.includes('SYS=[')) && !d.live?.running,
  );
  const reply1 = td1.entries.find((e: any) => e.role === 'assistant').text as string;
  assert.ok(reply1.includes('你是资深系统架构师。'));
  assert.ok(reply1.includes('<memory-guide>'));
  assert.ok(reply1.includes('该记：'));
  assert.ok(reply1.includes('用户偏好中文简洁回答'));
  assert.ok(reply1.includes('当前项目使用 TypeScript 与 Hono'));
  assert.ok(reply1.includes(peerNative.id));
  assert.equal(reply1.includes('<!-- pin -->'), false, '记忆元数据注释绝不能进提示词');
  assert.equal(reply1.includes('<pi-bot-context>'), false, '支持 _meta 时应走 _meta.antigravity.systemPrompt.append');

  // Path B: agent without systemPrompt capability falls back to <pi-bot-context> on turn 1 only
  const acpNoCapRes = await apiJson('POST', '/api/bots', {
    name: 'ACP-无能力回退版',
    acpAgentId: 'fake-nocap',
    soul: '我是回退模式人设。',
  });
  assert.equal(acpNoCapRes.status, 200);
  const botNoCapId = acpNoCapRes.data.id as string;

  const m2 = await apiJson('POST', `/api/bots/${encodeURIComponent(botNoCapId)}/messages`, {
    text: '你好回退测试',
  });
  assert.equal(m2.status, 200);
  const cid2 = m2.data.conversationId as string;
  const td2 = await waitForThread(
    cid2,
    (d) => Array.isArray(d?.entries) && d.entries.some((e: any) => e.role === 'assistant' && e.text.includes('你好回退测试')) && !d.live?.running,
  );
  const reply2Turn1 = td2.entries.find((e: any) => e.role === 'assistant').text as string;
  assert.ok(reply2Turn1.includes('<pi-bot-context>'));
  assert.ok(reply2Turn1.includes('我是回退模式人设。'));

  // Turn 2 on warm session should NOT repeat <pi-bot-context>
  const m3 = await apiJson('POST', `/api/bots/${encodeURIComponent(botNoCapId)}/messages`, {
    text: '第二句问候',
  });
  assert.equal(m3.status, 200);
  const td3 = await waitForThread(
    cid2,
    (d) => Array.isArray(d?.entries) && d.entries.some((e: any) => e.role === 'assistant' && e.text.includes('turn=2')) && !d.live?.running,
  );
  const reply2Turn2 = td3.entries.find((e: any) => e.role === 'assistant' && e.text.includes('turn=2')).text as string;
  assert.equal(reply2Turn2.includes('<pi-bot-context>'), false);
});

test('3. 本地 MCP 桥: server/discover 握手、memory、send_file、list_bots、热会话复用与 D260 作用域隔离', async () => {
  await setupFakeAgent('fake-mcp');
  const botRes = await apiJson('POST', '/api/bots', {
    name: 'ACP-MCP验证',
    acpAgentId: 'fake-mcp',
  });
  assert.equal(botRes.status, 200);
  const botId = botRes.data.id as string;

  // P2：`send_file` 的相对路径跟着外部智能体的 cwd 走（`acpAgents[<id>].cwd`，这里就是 workspaceDir），
  // 因为那才是它写文件的地方；不再以 Bot 自己的工作区为基准。
  const botWorkspace = platform.store.resolveCwd(platform.store.requireBot(botId));
  fs.mkdirSync(botWorkspace, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });
  const sampleFile = path.join(workspaceDir, 'report-sample.txt');
  fs.writeFileSync(sampleFile, 'hello from acp send_file\n', 'utf8');

  // Turn 1: list tools + call memory add + send_file
  const callMemoryArgs = JSON.stringify({ action: 'add', scope: 'bot', content: 'ACP 通过 MCP 记下的事实' });
  const callFileArgs = JSON.stringify({ path: 'report-sample.txt', caption: '分析报告' });
  const msg1 = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
    text: `LIST_MCP_TOOLS\nCALL_MCP:memory:${callMemoryArgs}\nCALL_MCP:send_file:${callFileArgs}`,
  });
  assert.equal(msg1.status, 200);
  const cid = msg1.data.conversationId as string;

  const td1 = await waitForThread(
    cid,
    (d) => Array.isArray(d?.entries) && d.entries.some((e: any) => e.role === 'assistant' && e.text.includes('turn=1')) && !d.live?.running,
  );
  const reply1 = td1.entries.find((e: any) => e.role === 'assistant').text as string;
  assert.ok(reply1.includes('MCP_TOOLS=['));
  assert.ok(reply1.includes('send_message'));
  assert.ok(reply1.includes('assign_task'));
  assert.ok(reply1.includes('send_file'));
  // P2：主对话也能用 `report_to_user`（它写进当前对话本身，`collab-service` 的 dm 分支就是这么落的）。
  assert.ok(reply1.includes('report_to_user'), 'DM 会话现在也暴露 report_to_user');
  assert.ok(td1.entries.some((e: any) => e.role === 'bot-file' && e.attachments?.[0]?.name === 'report-sample.txt'));
  assert.ok(td1.entries.some((e: any) => e.role === 'tool' && e.toolName === 'memory'));
  assert.ok(td1.entries.some((e: any) => e.role === 'tool' && e.toolName === 'send_file'));

  const memView = platform.memory.read('bot', platform.store.requireBot(botId));
  assert.ok(memView.text.includes('ACP 通过 MCP 记下的事实'));

  // Turn 2 on SAME warm session: MCP token must still work!
  const msg2 = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
    text: 'CALL_MCP:list_bots:{}',
  });
  assert.equal(msg2.status, 200);
  const td2 = await waitForThread(
    cid,
    (d) => Array.isArray(d?.entries) && d.entries.some((e: any) => e.role === 'assistant' && e.text.includes('turn=2')) && !d.live?.running,
  );
  const reply2 = td2.entries.find((e: any) => e.role === 'assistant' && e.text.includes('turn=2')).text as string;
  assert.ok(reply2.includes(botId));

  // Direct AcpPlatformBridge check: assignment session hides send_message/assign_task/message_task/cancel_task and refuses direct calls, plus token revocation works
  const bridge = new AcpPlatformBridge(() => (platform as any).services);
  try {
    const server = await bridge.getOrCreateSessionServer({
      botId,
      conversationId: 'assign-cid-check',
      sessionKind: 'assignment',
    });
    const urlEnv = server.env.find((e) => e.name === 'PI_BOT_ACP_MCP_URL')!.value;
    const tokEnv = server.env.find((e) => e.name === 'PI_BOT_ACP_MCP_TOKEN')!.value;

    const listRes = await fetch(`${urlEnv}/tools/list`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${tokEnv}` },
      body: '{}',
    });
    assert.equal(listRes.status, 200);
    const listed = (await listRes.json()) as { tools: Array<{ name: string }> };
    const names = listed.tools.map((t) => t.name);
    assert.ok(names.includes('report_to_user'));
    assert.equal(names.includes('assign_task'), false);
    assert.equal(names.includes('send_message'), false);
    assert.equal(names.includes('message_task'), false);
    assert.equal(names.includes('cancel_task'), false);

    const refusedRes = await fetch(`${urlEnv}/tools/call`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${tokEnv}` },
      body: JSON.stringify({ name: 'assign_task', arguments: { to: botId, title: 'x', spec: 'y' } }),
    });
    const refusedBody = (await refusedRes.json()) as { text: string; isError?: boolean };
    assert.equal(refusedBody.isError, true);

    bridge.revokeConversation('assign-cid-check');
    const afterRevoke = await fetch(`${urlEnv}/tools/list`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${tokEnv}` },
      body: '{}',
    });
    assert.equal(afterRevoke.status, 401);
  } finally {
    await bridge.dispose();
  }
});

test('4. 上下文用量圆环（usage_update -> liveState -> 重载持久化 -> reset 清零）与图片多模态附件透传', async () => {
  await setupFakeAgent('fake-ring');
  const botRes = await apiJson('POST', '/api/bots', {
    name: 'ACP-用量与图片',
    acpAgentId: 'fake-ring',
  });
  assert.equal(botRes.status, 200);
  const botId = botRes.data.id as string;

  // Upload a valid 16x16 PNG image via streaming stage endpoint, then send JSON with stagedUploads
  const pngBuffer = await sharp({
    create: { width: 16, height: 16, channels: 4, background: { r: 30, g: 144, b: 255, alpha: 1 } },
  })
    .png()
    .toBuffer();
  const stageRes = await app.request(`/api/bots/${encodeURIComponent(botId)}/uploads/stage`, {
    method: 'POST',
    headers: {
      'content-type': 'application/octet-stream',
      'x-upload-filename': 'pixel.png',
      'x-upload-mime': 'image/png',
    },
    body: pngBuffer,
  });
  assert.equal(stageRes.status, 200);
  const stageJson = (await stageRes.json()) as { stageId: string };
  assert.ok(stageJson.stageId);

  const sendRes = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, {
    text: 'USAGE:4096/1048576 请帮我分析图片',
    stagedUploads: [stageJson.stageId],
  });
  assert.equal(sendRes.status, 200);
  const cid = sendRes.data.conversationId as string;

  const td = await waitForThread(
    cid,
    (d) => Array.isArray(d?.entries) && d.entries.some((e: any) => e.role === 'assistant') && !d.live?.running,
  );
  const reply = td.entries.find((e: any) => e.role === 'assistant').text as string;
  assert.ok(reply.includes('IMAGE_RECEIVED:image/png:'));
  assert.equal(td.live.contextTokens, 4096);
  assert.equal(td.live.contextWindow, 1048576);

  // Clear in-memory caches to simulate process/live-view reload and re-read from persisted entry!
  (platform as any).live.clearContextTokens();
  const reloadedLive = await platform.liveState(cid);
  assert.equal(reloadedLive.contextTokens, 4096);
  assert.equal(reloadedLive.contextWindow, 1048576);

  // Reset clears usage ring
  const resetRes = await apiJson('POST', `/api/threads/${encodeURIComponent(cid)}/reset`, {});
  assert.equal(resetRes.status, 200);
  const afterResetLive = await platform.liveState(cid);
  assert.equal(afterResetLive.contextTokens, undefined);
  assert.equal(afterResetLive.contextWindow, undefined);
});

test('5. 双向传话（Native -> ACP 与 ACP -> Native）及连发熔断阈值（BOT_MESSAGE_MAX_STREAK）', async () => {
  await setupFakeAgent('fake-msg');
  const nativeBot = platform.store.createBot({ name: '原生发起方' });
  const acpRes = await apiJson('POST', '/api/bots', { name: 'ACP-消息收发', acpAgentId: 'fake-msg' });
  const acpBotId = acpRes.data.id as string;

  // Native -> ACP via CollabService / Platform
  const nativeDm = await platform.ensureDmThread(nativeBot.id);
  const send1 = await platform.sendBotMessage({
    fromBotId: nativeBot.id,
    toBotId: acpBotId,
    text: '请查一下主分支构建状态',
    mode: 'followUp',
    fromConversationId: String(nativeDm.id),
  });
  assert.equal(send1.ok, true);

  const acpDm = await platform.ensureDmThread(acpBotId);
  const acpCid = String(acpDm.id);
  const td1 = await waitForThread(
    acpCid,
    (d) => Array.isArray(d?.entries) && d.entries.some((e: any) => e.role === 'assistant' && e.text.includes('请查一下主分支构建状态')) && !d.live?.running,
  );
  assert.ok(td1.entries.some((e: any) => e.role === 'bot-message' && e.from === nativeBot.id && e.to === acpBotId));

  // ACP -> Native via MCP send_message
  const callSendArgs = JSON.stringify({ to: nativeBot.id, text: '主分支构建已绿，请悉知', mode: 'followUp' });
  const userAsk = await apiJson('POST', `/api/bots/${encodeURIComponent(acpBotId)}/messages`, {
    text: `CALL_MCP:send_message:${callSendArgs}`,
  });
  assert.equal(userAsk.status, 200);
  await waitForThread(
    acpCid,
    (d) => Array.isArray(d?.entries) && d.entries.some((e: any) => e.role === 'assistant' && e.text.includes('MCP_RESULT[send_message]')) && !d.live?.running,
  );

  // Verify Native DM recorded the inbound bot-message from ACP Bot
  const nativeEntries = await platform.transcriptWindow(String(nativeDm.id), 50);
  assert.ok(
    nativeEntries.entries.some(
      (e) => e.role === 'bot-message' && e.from === acpBotId && e.to === nativeBot.id && e.text.includes('主分支构建已绿'),
    ),
  );

  // Send a fresh user message on ACP DM after userAsk settles to reset streak to 0 cleanly, then test BOT_MESSAGE_MAX_STREAK (4 allowed, 5th blocked)
  const resetStreakMsg = await apiJson('POST', `/api/bots/${encodeURIComponent(acpBotId)}/messages`, {
    text: 'reset streak counter',
  });
  assert.equal(resetStreakMsg.status, 200);
  await waitForThread(
    acpCid,
    (d) => Array.isArray(d?.entries) && d.entries.some((e: any) => e.role === 'assistant' && e.text.includes('reset streak counter')) && !d.live?.running,
  );
  const senderDm = await platform.ensureDmThread(acpBotId);
  for (let i = 1; i <= 4; i += 1) {
    const r = await platform.sendBotMessage({
      fromBotId: acpBotId,
      toBotId: nativeBot.id,
      text: `ping-${i}`,
      mode: 'followUp',
      fromConversationId: String(senderDm.id),
    });
    assert.equal(r.ok, true);
  }
  const blocked = await platform.sendBotMessage({
    fromBotId: acpBotId,
    toBotId: nativeBot.id,
    text: 'ping-5',
    mode: 'followUp',
    fromConversationId: String(senderDm.id),
  });
  assert.equal(blocked.ok, false);
  assert.ok(blocked.message.includes('已连续传话 4 次'));
});

test('6. 双向工单委派（Native -> ACP, ACP -> ACP 回执唤醒, message_task 插话, cancel_task 取消与 session-probe）', async () => {
  await setupFakeAgent('fake-work');
  const nativeDelegator = platform.store.createBot({ name: '原生派单官' });
  const acpA = (await apiJson('POST', '/api/bots', { name: 'ACP-派单方A', acpAgentId: 'fake-work' })).data;
  const acpB = (await apiJson('POST', '/api/bots', { name: 'ACP-执行方B', acpAgentId: 'fake-work' })).data;

  // A) Native -> ACP assign_task (verified on hermetic zero-native-model runtime)
  const nativeDm = await platform.ensureDmThread(nativeDelegator.id);
  const assign1 = await platform.assignTask({
    fromConversationId: String(nativeDm.id),
    toBotId: acpB.id,
    title: 'ACP 工单执行验证',
    spec: '请完成工单计算并输出 FINAL_ACP_WORK_ANSWER',
    fromTool: true,
  });
  assert.equal(assign1.ok, true);
  assert.ok(assign1.task?.id);
  assert.equal(assign1.task?.model, undefined, 'ACP 工单不借用原生默认模型');

  const settled1 = await waitForTaskStatus(assign1.task!.id, ['completed', 'failed', 'timeout', 'cancelled']);
  assert.equal(settled1.status, 'completed');
  assert.ok(settled1.result.includes('FINAL_ACP_WORK_ANSWER'));
  assert.ok(settled1.taskConversationId);

  // Verify session-probe helpers directly against ACP worker conversation
  const workerConv = await platform.harnessInstance.conversation(conversationIdOf(settled1.taskConversationId), BACKGROUND_CONTEXT);
  assert.ok(workerConv);
  const probedAnswer = await sessionAnswer((q, c) => workerConv.entries(q, 50, c, BACKGROUND_CONTEXT));
  assert.ok(probedAnswer.includes('FINAL_ACP_WORK_ANSWER'));
  const exactFirst = await readFirstAssistantAnswer(
    async (id) => (await workerConv.entries({ minEntryId: id, maxEntryId: id }, 1, undefined, BACKGROUND_CONTEXT)).items,
    async (limit) => (await workerConv.entries({ order: 'ascending' }, limit, undefined, BACKGROUND_CONTEXT)).items,
    undefined,
  );
  assert.ok(exactFirst.includes('FINAL_ACP_WORK_ANSWER'));
  const noErr = await sessionProviderError((q, c) => workerConv.entries(q, 50, c, BACKGROUND_CONTEXT));
  assert.equal(noErr, '');

  // Verify outbound task card + receipt landed in Native Delegator DM
  const nativeHistory = await platform.transcriptWindow(String(nativeDm.id), 50);
  assert.ok(nativeHistory.entries.some((e) => e.role === 'bot-message' && e.direction === 'reply' && e.taskId === settled1.id));

  // B) message_task + cancel_task against an in-flight ACP work order
  const assignSlow = await platform.assignTask({
    fromConversationId: String(nativeDm.id),
    toBotId: acpB.id,
    title: '慢任务测试插话与取消',
    spec: 'DELAY_MS:3000 慢慢跑',
    fromTool: true,
  });
  assert.equal(assignSlow.ok, true);
  const slowId = assignSlow.task!.id;
  await waitForTaskStatus(slowId, ['running']);

  const steerRes = await platform.messageTask({
    taskId: slowId,
    text: '补充最新验收标准',
    mode: 'followUp',
    fromBotId: nativeDelegator.id,
    fromConversationId: String(nativeDm.id),
  });
  assert.equal(steerRes.ok, true);

  const cancelRes = await platform.cancelTask({
    taskId: slowId,
    reason: '需求取消',
    fromBotId: nativeDelegator.id,
  });
  assert.equal(cancelRes.ok, true);
  const cancelledRow = await waitForTaskStatus(slowId, ['cancelled']);
  assert.equal(cancelledRow.status, 'cancelled');

  // C) ACP -> ACP via MCP assign_task -> worker finishes -> receipt wakes ACP delegator DM!
  const assignMcpArgs = JSON.stringify({
    to: acpB.id,
    title: 'MCP 跨 ACP 派单',
    spec: '执行 MCP_CROSS_ACP_RESULT 并汇报',
  });
  const acpADmRes = await apiJson('POST', `/api/bots/${encodeURIComponent(acpA.id)}/messages`, {
    text: `CALL_MCP:assign_task:${assignMcpArgs}`,
  });
  assert.equal(acpADmRes.status, 200);
  const acpACid = acpADmRes.data.conversationId as string;

  // Wait for turn 1 (MCP assign_task call) AND turn 2 (woken by WorkReceipts when acpB finishes!)
  const acpAThread = await waitForThread(
    acpACid,
    (d) =>
      Array.isArray(d?.entries) &&
      d.entries.some((e: any) => e.role === 'bot-message' && e.direction === 'reply' && String(e.text).includes('MCP_CROSS_ACP_RESULT')) &&
      d.entries.some(
        (e: any) =>
          e.role === 'assistant' &&
          !String(e.text).includes('CALL_MCP:assign_task') &&
          String(e.text).includes('MCP_CROSS_ACP_RESULT'),
      ) &&
      !d.live?.running,
    20_000,
  );
  assert.ok(acpAThread.entries.some((e: any) => e.role === 'tool' && e.toolName === 'assign_task' && e.isDispatch === true));
  const wakeReplies = acpAThread.entries.filter(
    (e: any) =>
      e.role === 'assistant' &&
      !String(e.text).includes('CALL_MCP:assign_task') &&
      String(e.text).includes('MCP_CROSS_ACP_RESULT'),
  );
  assert.equal(wakeReplies.length, 1, 'Outbox 回执只能唤醒 ACP 派单方 DM 一次（幂等）');
});

test('7. ACP Bot 远程机器工具（env_list / remote_bash + prompt <remote-environments> 注入与外源边界包装）', async () => {
  await setupFakeAgent('fake-remote');
  const { saveEnvironments } = await import('../src/domain/environments.js');
  const { buildAcpPlatformSystemPrompt } = await import('../src/runtime/acp-platform-prompt.js');
  const { mapAcpToolKindToRegisteredName } = await import('../src/runtime/acp-direct-chat.js');

  assert.equal(mapAcpToolKindToRegisteredName(undefined, 'mcp__pibot_platform__env_list'), 'env_list');
  assert.equal(mapAcpToolKindToRegisteredName(undefined, 'mcp__pibot_platform__remote_bash'), 'remote_bash');
  assert.equal(mapAcpToolKindToRegisteredName('other', undefined, 'Run update_steps'), 'acp_plan');
  assert.equal(mapAcpToolKindToRegisteredName('other', 'ask_question', 'Run ask_question'), 'acp_ask');
  assert.equal(mapAcpToolKindToRegisteredName(undefined, 'invoke_subagent', 'Run invoke_subagent'), 'acp_subagent');
  assert.equal(mapAcpToolKindToRegisteredName(undefined, 'mcp__playwright__browser_click'), 'mcp_playwright__browser_click');
  assert.equal(mapAcpToolKindToRegisteredName('think', undefined, '规划步骤'), 'acp_plan');
  assert.equal(mapAcpToolKindToRegisteredName('switch_mode', undefined, '切换模式'), 'acp_switch_mode');
  assert.equal(mapAcpToolKindToRegisteredName('other', undefined, 'Custom unknown tool'), 'acp_step');

  saveEnvironments({
    'mock-prod': {
      id: 'mock-prod',
      name: '模拟部署机',
      host: '127.0.0.1',
      port: 2222,
      user: 'tester',
      cwd: '/srv/app',
      description: 'Mock SSH host for ACP test',
      enabled: true,
    },
    'mock-disabled': {
      id: 'mock-disabled',
      name: '已停用机器',
      host: '127.0.0.1',
      port: 2223,
      user: 'tester',
      cwd: '/srv/disabled',
      enabled: false,
    },
  });

  const acpBotRes = await apiJson('POST', '/api/bots', { name: 'ACP-远程运维', acpAgentId: 'fake-remote' });
  assert.equal(acpBotRes.status, 200);
  const acpBot = platform.store.getBot(acpBotRes.data.id)!;

  const peerRes = await apiJson('POST', '/api/bots', { name: 'ACP-对端校验' });
  assert.equal(peerRes.status, 200);

  const renderedPrompt = buildAcpPlatformSystemPrompt({
    bot: acpBot,
    store: platform.store,
    memory: platform.memory,
    sessionKind: 'dm',
  });
  assert.ok(renderedPrompt.includes('<peer-bots>'), 'ACP 主对话应包含 <peer-bots>');
  assert.ok(renderedPrompt.includes('<remote-environments>'));
  assert.ok(renderedPrompt.includes('- mock-prod (模拟部署机): Mock SSH host for ACP test'));
  assert.equal(renderedPrompt.includes('/srv/app'), false);
  assert.equal(renderedPrompt.includes('mock-disabled'), false);
  assert.ok(renderedPrompt.includes('env_list'));
  assert.ok(renderedPrompt.includes('remote_bash'));
  assert.ok(renderedPrompt.includes('不要写成 `file://` 或相对路径的 Markdown 链接'));
  assert.ok(renderedPrompt.includes('<memory-guide>'));
  assert.equal((renderedPrompt.match(/^<memory-guide>$/gm) ?? []).length, 1, 'ACP prompt <memory-guide> 只有一层');
  assert.equal((renderedPrompt.match(/^<\/memory-guide>$/gm) ?? []).length, 1, 'ACP prompt </memory-guide> 只有一层');
  assert.ok(renderedPrompt.includes('外部 CLI 本地私有记忆'));

  const { buildMemoryToolDefinitions } = await import('../src/runtime/acp-platform-bridge/tool-definitions/memory.js');
  const acpMemoryDef = buildMemoryToolDefinitions().find((t) => t.name === 'memory')!;
  assert.ok(acpMemoryDef, 'ACP memory tool definition exists');
  assert.ok(acpMemoryDef.description.includes('读写 Bot 长期记忆'));
  assert.equal(acpMemoryDef.description.includes('沉淀纪律：'), false, 'MCP memory tool description 不应重复完整 memory-guide');

  for (const sessionKind of ['assignment', 'subagent', 'routine', 'swarm', 'swarm_coordinator'] as const) {
    const nonDmPrompt = buildAcpPlatformSystemPrompt({
      bot: acpBot,
      store: platform.store,
      memory: platform.memory,
      sessionKind,
    });
    assert.equal(nonDmPrompt.includes('<peer-bots>'), false, `ACP ${sessionKind} 不应注入 <peer-bots>`);
  }

  const { buildPlatformToolDefinitions } = await import('../src/runtime/acp-platform-bridge/tool-definitions/platform.js');
  const acpRemoteBashDef = buildPlatformToolDefinitions().find((t) => t.name === 'remote_bash')!;
  assert.ok(acpRemoteBashDef, 'ACP remote_bash tool definition exists');
  assert.match(acpRemoteBashDef.description, /返回合并的 stdout\/stderr/);
  assert.match(acpRemoteBashDef.description, /远程 shell 不带 Bot 凭据，需要时用会话绑定的 bash/);
  for (const forbiddenParam of ['background', 'waitSec', 'daemon']) {
    assert.equal(
      Object.prototype.hasOwnProperty.call(acpRemoteBashDef.inputSchema.properties ?? {}, forbiddenParam),
      false,
      `ACP remote_bash schema must not expose ${forbiddenParam}`,
    );
    assert.equal(
      acpRemoteBashDef.description.includes(forbiddenParam),
      false,
      `ACP remote_bash description must not mention ${forbiddenParam}`,
    );
  }

  // Call env_list over MCP bridge directly
  const acpDm = await platform.ensureDmThread(acpBot.id);
  const envCallRes = await apiJson('POST', `/api/bots/${encodeURIComponent(acpBot.id)}/messages`, {
    text: 'CALL_MCP:env_list:{}',
  });
  assert.equal(envCallRes.status, 200);
  const envThread = await waitForThread(
    String(acpDm.id),
    (d) =>
      Array.isArray(d?.entries) &&
      d.entries.some((e: any) => e.role === 'assistant' && String(e.text).includes('MCP_RESULT[env_list]')) &&
      !d.live?.running,
  );
  const envReply = envThread.entries.find(
    (e: any) => e.role === 'assistant' && String(e.text).includes('MCP_RESULT[env_list]'),
  ).text as string;
  assert.ok(envReply.includes('mock-prod（模拟部署机）'));

  // Mock environmentsPool.getRemoteExecutionEnv so remote_bash never dials real SSH!
  const pool = (platform as any).services.environmentsPool;
  const origGetRemote = pool.getRemoteExecutionEnv.bind(pool);
  let capturedCmd = '';
  let capturedId = '';
  pool.getRemoteExecutionEnv = (cfg: any) => {
    capturedId = cfg.id;
    return {
      exec: async (cmd: string, opts: any) => {
        capturedCmd = cmd;
        opts?.onOutput?.('MOCK_REMOTE_OK\n');
        return { ok: true, value: { exitCode: 0 } };
      },
    };
  };

  try {
    const remoteArgs = JSON.stringify({ machine: 'mock-prod', command: 'uptime' });
    const remoteRes = await apiJson('POST', `/api/bots/${encodeURIComponent(acpBot.id)}/messages`, {
      text: `CALL_MCP:remote_bash:${remoteArgs}`,
    });
    assert.equal(remoteRes.status, 200);
    const remoteThread = await waitForThread(
      String(acpDm.id),
      (d) =>
        Array.isArray(d?.entries) &&
        d.entries.some((e: any) => e.role === 'assistant' && String(e.text).includes('MCP_RESULT[remote_bash]')) &&
        !d.live?.running,
    );
    const remoteReply = remoteThread.entries.find(
      (e: any) => e.role === 'assistant' && String(e.text).includes('MCP_RESULT[remote_bash]'),
    ).text as string;
    assert.equal(capturedId, 'mock-prod');
    assert.equal(capturedCmd, 'uptime');
    assert.ok(remoteReply.includes('MOCK_REMOTE_OK'));
    assert.ok(remoteReply.includes('source=\\"remote_bash\\"'));
  } finally {
    pool.getRemoteExecutionEnv = origGetRemote;
    saveEnvironments({});
  }
});

test('Fix 6: Task / Agent 及带 subagent_type 的 think 工具映射为 acp_subagent', async () => {
  const { mapAcpToolKindToRegisteredName } = await import('../src/runtime/acp/tool-mapping.js');
  assert.equal(mapAcpToolKindToRegisteredName('other', 'Task', 'Task'), 'acp_subagent');
  assert.equal(mapAcpToolKindToRegisteredName('other', 'Agent', 'Agent'), 'acp_subagent');
  assert.equal(
    mapAcpToolKindToRegisteredName('think', 'custom_tool', 'Run subagent', { subagent_type: 'Explore' }),
    'acp_subagent',
  );
  // todo_write / TaskCreate / plain think 仍为 acp_plan
  assert.equal(mapAcpToolKindToRegisteredName('other', 'todo_write', 'TodoWrite'), 'acp_plan');
  assert.equal(mapAcpToolKindToRegisteredName('other', 'TaskCreate', 'TaskCreate'), 'acp_plan');
  assert.equal(mapAcpToolKindToRegisteredName('think', 'thinking', 'Thinking', {}), 'acp_plan');
});
