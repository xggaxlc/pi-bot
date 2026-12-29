/**
 * 核实「切换模型并立即唤醒，下一轮实际用哪个模型 / 哪份凭证」（#4 调查回归测试）。
 *
 * 结论：
 * - Swarm 成员（原生与 ACP）调用 switchMemberModel 后模型覆写已同步落盘，唤醒后的下一轮确实用新模型；
 * - 切换后立刻又报旧凭证 401 的情形，来自 spawn_subagent(continueId)
 *   续用私有分身且未传 model，与 Swarm 成员切换无关：按既有产品契约（D149，见 test/acp-model-pin-subagent.test.ts「主 Bot 改了模型后，
 *   续用的旧分身仍用它原来的模型」），续用轮继承上一轮模型（prev.model / 会话 AgentDoc.model），
 *   主 Bot 换模型或切别的 Swarm 成员模型都不会改它的模型，所以仍打到旧凭证上。
 *
 * 覆盖真实链路（真实 platform、本地 HTTP 模型服务、真实 ACP 子进程）：
 * 1. N1–N3：Swarm 原生成员 switchMemberModel(wake:true / wake:false 后 @) 与在途请求并存时下一轮实际请求。
 * 2. S1：私有分身 continueId 不传 model（沿用旧模型 401）与显式传 model（切到新模型成功）对照。
 * 3. A1–A2：Swarm ACP 成员切模型唤醒后的真实 session/prompt 模型，以及外部智能体拒绝 set_config_option 时的回落。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-swarm-switch-wake-'));
process.env.PI_BOT_DATA = path.join(root, 'data');
process.env.PI_BOT_NO_SERVE = '1';

interface HttpHit {
  port: number;
  provider: string;
  model: string;
  authorization: string;
  sessionId: string;
  lastUser: string;
  at: number;
}

const httpHits: HttpHit[] = [];
const heldResponses: Array<{ res: http.ServerResponse; hit: HttpHit }> = [];
let holdMarker: string | null = null;

function lastUserText(body: { messages?: Array<{ role?: string; content?: unknown }> }): string {
  const users = (body.messages ?? []).filter((m) => m.role === 'user');
  const content = users[users.length - 1]?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((p) => (typeof p === 'string' ? p : typeof (p as { text?: string })?.text === 'string' ? (p as { text: string }).text : ''))
      .join('\n');
  }
  return '';
}

function sendSse(res: http.ServerResponse, model: string, text: string): void {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  res.write(`data: ${JSON.stringify({ id: 'chatcmpl-sw', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ id: 'chatcmpl-sw', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
}

function makeProvider(portLabel: string, status401: boolean, apiKey: string): Promise<http.Server> {
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += String(chunk); });
    req.on('end', () => {
      if (!req.url?.includes('chat/completions')) {
        res.writeHead(404).end('{}');
        return;
      }
      let parsed: { model?: string; messages?: Array<{ role?: string; content?: unknown }> } = {};
      try { parsed = JSON.parse(raw); } catch { parsed = {}; }
      const hit: HttpHit = {
        port: (server.address() as { port: number }).port,
        provider: portLabel,
        model: String(parsed.model ?? ''),
        authorization: String(req.headers.authorization ?? ''),
        sessionId: String(req.headers['x-session-affinity'] ?? ''),
        lastUser: lastUserText(parsed),
        at: Date.now(),
      };
      httpHits.push(hit);
      if (hit.lastUser.includes('HOLD_ME') || (holdMarker && hit.lastUser.includes(holdMarker))) {
        heldResponses.push({ res, hit });
        res.on('close', () => {
          const idx = heldResponses.findIndex((h) => h.res === res);
          if (idx >= 0) heldResponses.splice(idx, 1);
        });
        return;
      }
      if (status401 || req.headers.authorization !== `Bearer ${apiKey}`) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: `Invalid API key for ${portLabel} (${req.headers.authorization ?? 'none'})`, type: 'invalid_request_error' } }));
        return;
      }
      sendSse(res, hit.model, `OK_${portLabel}_${hit.model}`);
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

const oldServer = await makeProvider('old-provider', true, 'old-key');
const newServer = await makeProvider('new-provider', false, 'new-key');
const oldPort = (oldServer.address() as { port: number }).port;
const newPort = (newServer.address() as { port: number }).port;

const modelsPath = path.join(root, 'models.json');
fs.writeFileSync(
  modelsPath,
  JSON.stringify({
    $schema: 'https://pi.agent/models.json',
    providers: {
      'old-prov': {
        name: 'Old Provider',
        api: 'openai-completions',
        apiKey: 'old-key',
        baseUrl: `http://127.0.0.1:${oldPort}/v1`,
        models: [{ id: 'old-model', name: 'Old Model', contextWindow: 32000, compat: { sendSessionAffinityHeaders: true } }],
      },
      'new-prov': {
        name: 'New Provider',
        api: 'openai-completions',
        apiKey: 'new-key',
        baseUrl: `http://127.0.0.1:${newPort}/v1`,
        models: [{ id: 'new-model', name: 'New Model', contextWindow: 32000, compat: { sendSessionAffinityHeaders: true } }],
      },
    },
  }),
  { mode: 0o600 },
);
process.env.PI_MODELS_PATH = modelsPath;

// 自建一个最小 ACP 脚本（只在 /tmp，不改仓库夹具），支持标记文件让下一次 set_config_option 拒绝。
const acpScriptPath = path.join(root, 'minimal-acp.mjs');
const sdkUrl = import.meta.resolve('@agentclientprotocol/sdk/unstable');
fs.writeFileSync(
  acpScriptPath,
  [
    `import fs from 'node:fs';`,
    `import crypto from 'node:crypto';`,
    `import { Readable, Writable } from 'node:stream';`,
    `import { AGENT_METHODS, CLIENT_METHODS, PROTOCOL_VERSION, RequestError, agent, ndJsonStream } from ${JSON.stringify(sdkUrl)};`,
    `const modelFile = process.env.MINIMAL_ACP_MODELS_FILE;`,
    `let rejectNext = false;`,
    `const sessions = new Map();`,
    `function choices(model, list) {`,
    `  return [{ id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: model, options: list.map((m) => ({ value: m.id, name: m.name })) }];`,
    `}`,
    `function modelsList() { return JSON.parse(fs.readFileSync(modelFile, 'utf8')); }`,
    `const app = agent({ name: 'minimal-acp' })`,
    `  .onRequest(AGENT_METHODS.initialize, async () => ({ protocolVersion: PROTOCOL_VERSION, agentInfo: { name: 'minimal-acp', version: '0.1.0' }, agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} } }, authMethods: [] }))`,
    `  .onRequest(AGENT_METHODS.session_new, async () => {`,
    `    const id = 'msess-' + crypto.randomUUID().slice(0, 8);`,
    `    const list = modelsList();`,
    `    const initial = list[0].id;`,
    `    sessions.set(id, { model: initial });`,
    `    return { sessionId: id, configOptions: choices(initial, list) };`,
    `  })`,
    `  .onRequest(AGENT_METHODS.session_load, async (ctx) => {`,
    `    const st = sessions.get(ctx.params.sessionId) ?? { model: modelsList()[0].id };`,
    `    sessions.set(ctx.params.sessionId, st);`,
    `    return { configOptions: choices(st.model, modelsList()) };`,
    `  })`,
    `  .onRequest(AGENT_METHODS.session_close, async () => ({}))`,
    `  .onRequest(AGENT_METHODS.session_set_config_option, async (ctx) => {`,
    `    const promptFlag = process.env.MINIMAL_ACP_REJECT_MODEL_FILE;`,
    `    if (promptFlag && fs.existsSync(promptFlag)) { fs.unlinkSync(promptFlag); throw RequestError.invalidParams('model rejected by test script'); }`,
    `    const st = sessions.get(ctx.params.sessionId);`,
    `    if (ctx.params.configId === 'model') st.model = ctx.params.value;`,
    `    return { configOptions: choices(st.model, modelsList()) };`,
    `  })`,
    `  .onRequest(AGENT_METHODS.session_prompt, async (ctx) => {`,
    `    const st = sessions.get(ctx.params.sessionId);`,
    `    const text = (ctx.params.prompt || []).map((b) => b.text || '').join('\\n');`,
    `    const reply = 'ACP_REPLY model=' + st.model;`,
    `    await ctx.client.notify(CLIENT_METHODS.session_update, { sessionId: ctx.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } } });`,
    `    return { stopReason: 'end_turn' };`,
    `  });`,
    `app.connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));`,
  ].join('\n'),
);

const { platform } = await import('../src/server.js');
const { saveAcpConfig } = await import('../src/domain/acp-config.js');
const { conversationIdOf } = await import('../src/domain/conversation-id.js');
const { AppThread } = await import('../src/domain/docs.js');
const { ProviderDoc } = await import('@earendil-works/pi-durable');
const { closeAllAcpClients } = await import('../src/runtime/acp/manager/index.js');

const ctx = (await import('@earendil-works/chord/context')).BACKGROUND_CONTEXT;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitFor<T>(label: string, probe: () => T | undefined | false | Promise<T | undefined | false>, ms = 25_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await sleep(50);
  }
}

async function sessionProviderId(conversationId: string): Promise<string> {
  const doc = await platform.harnessInstance.snapshot(ProviderDoc, conversationIdOf(conversationId), ctx);
  return doc?.sessionId ?? '';
}

function hitsForSession(sessionId: string, sinceMs = 0): HttpHit[] {
  return httpHits.filter((h) => h.sessionId === sessionId && h.at >= sinceMs);
}

function memberRow(swarmId: string, name: string) {
  return platform.swarms.getSwarm(swarmId)?.members.find((m) => m.name === name);
}

async function waitMemberState(swarmId: string, name: string, states: string[], ms = 30_000) {
  return await waitFor(`member ${name} in ${states.join(',')}`, () => {
    const m = memberRow(swarmId, name);
    return m && states.includes(m.state) ? m : false;
  }, ms);
}

const acpModelFile = path.join(root, 'acp-models.json');
const acpRejectFile = path.join(root, 'acp-reject.flag');
fs.writeFileSync(
  acpModelFile,
  JSON.stringify([
    { id: 'alpha-model', name: 'Alpha Model' },
    { id: 'beta-model', name: 'Beta Model' },
  ]),
);
saveAcpConfig({
  acpAgents: {
    'minimal-acp': {
      name: 'Minimal ACP',
      command: process.execPath,
      args: [acpScriptPath],
      env: { MINIMAL_ACP_MODELS_FILE: acpModelFile, MINIMAL_ACP_REJECT_MODEL_FILE: acpRejectFile },
    },
  },
});

after(async () => {
  await closeAllAcpClients();
  await platform.stop();
  oldServer.closeAllConnections?.();
  newServer.closeAllConnections?.();
  await Promise.all([
    new Promise<void>((r) => oldServer.close(() => r())),
    new Promise<void>((r) => newServer.close(() => r())),
  ]);
  fs.rmSync(root, { recursive: true, force: true });
});

test('N1 原生 Swarm 成员旧模型 401 失败后 switchMemberModel(wake:true)：下一轮 HTTP 请求命中新模型和新 key', async () => {
  const bot = platform.store.createBot({ name: 'SwitchNat1', model: { provider: 'old-prov', modelId: 'old-model' } });
  const dm = String((await platform.ensureDmThread(bot.id)).id);
  const created = await platform.swarms.createSwarm({ botId: bot.id, conversationId: dm, goal: 'native switch repro', skipKickoff: true });
  assert.equal(created.ok, true, created.ok ? '' : created.message);
  const swarmId = created.ok ? created.swarm.id : '';
  const added = await platform.swarms.addMembers({
    swarmId, name: 'w1', brief: 'INITIAL_W1', model: 'old-prov/old-model',
  });
  assert.equal(added.ok, true, added.message);
  const convId = String(added.members![0]!.conversationId);
  const psid = await sessionProviderId(convId);

  const failed = await waitMemberState(swarmId, 'w1', ['stopped']);
  const oldHits = hitsForSession(psid);
  assert.ok(oldHits.length >= 1, '第一轮打到旧 provider');
  assert.ok(oldHits.every((h) => h.port === oldPort && h.model === 'old-model' && h.authorization === 'Bearer old-key'));
  assert.match(failed.error ?? '', /本轮未能完成/);

  const markerIdx = httpHits.length;
  const switched = await platform.swarms.switchMemberModel({
    swarmId, name: 'w1', model: 'new-prov/new-model', wake: true,
  });
  assert.equal(switched.ok, true, switched.message);
  const afterOk = await waitMemberState(swarmId, 'w1', ['waiting', 'stopped']);
  assert.equal(afterOk.state, 'waiting', `切模型唤醒后应成功进入 waiting，实际 error=${afterOk.error}`);

  const newHits = httpHits.slice(markerIdx).filter((h) => h.sessionId === psid);
  assert.ok(newHits.length >= 1, '切换唤醒后该会话必须发出新请求');
  assert.equal(newHits[0]!.port, newPort);
  assert.equal(newHits[0]!.model, 'new-model');
  assert.equal(newHits[0]!.authorization, 'Bearer new-key');
  assert.ok(!newHits.some((h) => h.port === oldPort), '切换唤醒后的下一轮不应再打旧 provider');

  const threadDoc = await platform.harnessInstance.snapshot(AppThread, conversationIdOf(convId), ctx);
  assert.deepEqual(threadDoc?.model, { provider: 'new-prov', modelId: 'new-model' });
  await platform.swarms.closeSwarm({ swarmId, outcome: 'completed' });
});

test('N2 原生 Swarm 成员 switchMemberModel(wake:false) 后再 postMessage @ 唤醒：下一轮用新模型', async () => {
  const bot = platform.store.createBot({ name: 'SwitchNat2', model: { provider: 'old-prov', modelId: 'old-model' } });
  const dm = String((await platform.ensureDmThread(bot.id)).id);
  const created = await platform.swarms.createSwarm({ botId: bot.id, conversationId: dm, goal: 'native switch no-wake', skipKickoff: true });
  assert.equal(created.ok, true);
  if (!created.ok) return;
  const swarmId = created.swarm.id;
  const added = await platform.swarms.addMembers({
    swarmId, name: 'w2', brief: 'INITIAL_W2', model: 'old-prov/old-model',
  });
  assert.equal(added.ok, true, added.message);
  const convId = String(added.members![0]!.conversationId);
  const psid = await sessionProviderId(convId);
  await waitMemberState(swarmId, 'w2', ['stopped']);

  const switched = await platform.swarms.switchMemberModel({
    swarmId, name: 'w2', model: 'new-prov/new-model', wake: false,
  });
  assert.equal(switched.ok, true, switched.message);
  await sleep(150);
  const beforePost = httpHits.length;
  const posted = await platform.swarms.postMessage({
    swarmId, author: 'coordinator', kind: 'brief', body: '@w2 please check wake', mentions: ['w2'],
  });
  assert.equal(posted.ok, true, posted.message);
  await waitMemberState(swarmId, 'w2', ['waiting']);
  const nextHits = httpHits.slice(beforePost).filter((h) => h.sessionId === psid);
  assert.ok(nextHits.length >= 1);
  assert.equal(nextHits[0]!.model, 'new-model');
  assert.equal(nextHits[0]!.authorization, 'Bearer new-key');
  await platform.swarms.closeSwarm({ swarmId, outcome: 'completed' });
});

test('N3 在途旧模型请求与切换并存：已在途请求用旧模型；完成后按切换后的模型跑新一轮', async () => {
  const bot = platform.store.createBot({ name: 'SwitchNat3', model: { provider: 'new-prov', modelId: 'new-model' } });
  const dm = String((await platform.ensureDmThread(bot.id)).id);
  const created = await platform.swarms.createSwarm({ botId: bot.id, conversationId: dm, goal: 'inflight switch', skipKickoff: true });
  assert.equal(created.ok, true);
  if (!created.ok) return;
  const swarmId = created.swarm.id;
  const added = await platform.swarms.addMembers({
    swarmId, name: 'w3', brief: 'INITIAL_W3', model: 'old-prov/old-model',
  });
  assert.equal(added.ok, true, added.message);
  await waitMemberState(swarmId, 'w3', ['stopped']);
  const convId = String(added.members![0]!.conversationId);

  // 直接向会话投递一个 HOLD_ME 输入（绕过 router 的 working 标记，模拟成员 state 非 working 但会话仍有旧回合在途）。
  holdMarker = 'HOLD_INFLIGHT_N3';
  const conv = await platform.harnessInstance.conversation(conversationIdOf(convId), ctx);
  assert.ok(conv);
  const sub = await conv.submit({ type: 'input', content: 'HOLD_INFLIGHT_N3 please hold', whenBusy: 'followUp' }, ctx);
  await waitFor('inflight old-model HTTP request arrived', () => heldResponses.some((h) => h.hit.lastUser.includes('HOLD_INFLIGHT_N3')));
  // 会话在跑但 swarm_members 状态仍非 working（例如超时/外部直投），switchMemberModel 能通过状态检查。
  const switched = await platform.swarms.switchMemberModel({
    swarmId, name: 'w3', model: 'new-prov/new-model', wake: false,
  });
  assert.equal(switched.ok, true, switched.message);
  // 放行在途请求
  for (let i = heldResponses.length - 1; i >= 0; i -= 1) {
    const held = heldResponses[i]!;
    if (held.hit.lastUser.includes('HOLD_INFLIGHT_N3')) sendSse(held.res, held.hit.model, 'RELEASED_OLD');
  }
  await sub.wait(ctx).catch(() => undefined);
  await sleep(150);
  const beforeNext = httpHits.length;
  const post = await platform.swarms.postMessage({
    swarmId, author: 'coordinator', kind: 'brief', body: '@w3 next turn after inflight', mentions: ['w3'],
  });
  assert.equal(post.ok, true, post.message);
  await waitMemberState(swarmId, 'w3', ['waiting']);
  const psid = await sessionProviderId(convId);
  const next = httpHits.slice(beforeNext).filter((h) => h.sessionId === psid);
  assert.ok(next.length >= 1);
  assert.equal(next[0]!.model, 'new-model', '切换完成后发起的下一轮必须用新模型');
  assert.equal(next[0]!.port, newPort);
  await platform.swarms.closeSwarm({ swarmId, outcome: 'completed' });
});

test('S1 私有分身 continueId 续用：主 Bot 切模型后，不传 model 的续用轮是否还用旧模型', async () => {
  const bot = platform.store.createBot({ name: 'SubInherit', model: { provider: 'old-prov', modelId: 'old-model' } });
  const dm = String((await platform.ensureDmThread(bot.id)).id);
  // 第 1 轮：分身旧模型，old-provider 返回 401，失败。
  const r1 = await platform.work.spawnSubagent({ conversationId: dm, title: 'D1 r1', spec: 'SUB_ROUND_ONE' });
  assert.equal(r1.ok, true, r1.message);
  const run1 = await waitFor('round1 failed', () => {
    const row = platform.db.getSubagent(r1.runId!);
    return row && row.status === 'failed' ? row : false;
  });
  assert.deepEqual(run1.model, { provider: 'old-prov', modelId: 'old-model' });
  const subConvId = String(run1.subagentConversationId);

  // 主 Bot 换到新的健康模型（模拟 UI 给主 Bot 换模型），但分身会话自己的模型没人改。
  platform.store.saveBot({ ...platform.store.getBot(bot.id)!, model: { provider: 'new-prov', modelId: 'new-model' } });

  // 第 2 轮：continueId 不传 model。
  const r2 = await platform.work.spawnSubagent({
    conversationId: dm, continueId: run1.id, title: 'D1 r2 (no model arg)', spec: 'SUB_ROUND_TWO',
  });
  assert.equal(r2.ok, true, r2.message);
  const run2 = await waitFor('round2 finished', () => {
    const row = platform.db.getSubagent(r2.runId!);
    return row && row.status === 'failed' ? row : false;
  });
  assert.deepEqual(run2.model, { provider: 'old-prov', modelId: 'old-model' }, 'continueId 不传 model 时账本继承 prev.model（旧模型）');
  const agentDoc2 = await platform.harnessInstance.snapshot(
    (await import('@earendil-works/pi-durable')).AgentDoc,
    conversationIdOf(subConvId),
    ctx,
  );
  assert.deepEqual(agentDoc2?.model, { provider: 'old-prov', modelId: 'old-model' }, '续用未传 model 时 openSubagent 不改写会话 AgentDoc.model，下一轮仍用旧模型');
  assert.match(String(run2.error), /Invalid API key for old-provider/);

  // 对照：显式传 model 后立刻换到新模型并成功。
  const r3 = await platform.work.spawnSubagent({
    conversationId: dm, continueId: run2.id, title: 'D1 r3 (explicit model)', spec: 'SUB_ROUND_THREE', model: 'new-prov/new-model',
  });
  assert.equal(r3.ok, true, r3.message);
  const run3 = await waitFor('round3 completed', () => {
    const row = platform.db.getSubagent(r3.runId!);
    return row && row.status === 'completed' ? row : false;
  });
  assert.deepEqual(run3.model, { provider: 'new-prov', modelId: 'new-model' });
  assert.match(String(run3.result), /OK_new-provider_new-model/);
});

test('A1 ACP Swarm 成员：切到会话列表内模型（wake:true），下一轮真实 session/prompt 用新模型', async () => {
  const bot = platform.store.createBot({ name: 'SwitchAcpOk', model: { provider: 'new-prov', modelId: 'new-model' } });
  const dm = String((await platform.ensureDmThread(bot.id)).id);
  const created = await platform.swarms.createSwarm({ botId: bot.id, conversationId: dm, goal: 'acp switch repro', skipKickoff: true });
  assert.equal(created.ok, true);
  if (!created.ok) return;
  const swarmId = created.swarm.id;

  // 先预探测 minimal-acp（通过一次 DM 或直接 probeAcpAgent）让模型列表可见。
  const { probeAcpAgent } = await import('../src/runtime/acp/manager/index.js');
  const probed = await probeAcpAgent('minimal-acp');
  assert.equal(probed.connected, true, `probe failed: ${probed.error ?? ''}`);
  assert.ok(probed.models?.some((m) => m.id === 'alpha-model'), JSON.stringify(probed.models));

  const added = await platform.swarms.addMembers({
    swarmId, name: 'acpw1', brief: 'ACP_INITIAL_TURN', acpAgentId: 'minimal-acp', model: 'alpha-model',
  });
  assert.equal(added.ok, true, added.message);
  const firstDone = await waitMemberState(swarmId, 'acpw1', ['waiting', 'stopped']);
  assert.equal(firstDone.state, 'waiting', `首轮 ACP 应成功，实际 ${firstDone.error}`);
  const msgsAfter1 = platform.swarms.listMessages(swarmId, {});
  const firstReply = msgsAfter1.filter((m: { author: string }) => m.author === 'acpw1').map((m: { body: string }) => m.body).join('\n');
  assert.match(firstReply, /model=alpha-model/, `首轮应使用 alpha-model，实际板面：${firstReply.slice(0, 400)}`);

  const switched = await platform.swarms.switchMemberModel({
    swarmId, name: 'acpw1', model: 'beta-model', wake: true,
  });
  assert.equal(switched.ok, true, switched.message);
  await waitFor('acpw1 second post on board', () => {
    const list = platform.swarms.listMessages(swarmId, {});
    const replies = list.filter((m) => m.author === 'acpw1' && m.body.includes('ACP_REPLY'));
    return replies.length >= 2 ? replies : false;
  });
  const allReplies = platform.swarms.listMessages(swarmId, {})
    .filter((m: { author: string }) => m.author === 'acpw1')
    .map((m: { body: string }) => m.body)
    .join('\n');
  const modelsSeen = Array.from(allReplies.matchAll(/model=(\S+)/g)).map((m) => m[1]);
  assert.equal(modelsSeen[0], 'alpha-model');
  assert.equal(modelsSeen[modelsSeen.length - 1], 'beta-model', `切换唤醒后 ACP 下一轮真实模型应为 beta-model，看到序列=${modelsSeen.join(',')}`);
  await platform.swarms.closeSwarm({ swarmId, outcome: 'completed' });
});

test('A2 ACP Swarm 成员：session/set_config_option 被拒时，下一轮实际跑在哪个模型上', async () => {
  const bot = platform.store.createBot({ name: 'SwitchAcpRej', model: { provider: 'new-prov', modelId: 'new-model' } });
  const dm = String((await platform.ensureDmThread(bot.id)).id);
  const created = await platform.swarms.createSwarm({ botId: bot.id, conversationId: dm, goal: 'acp switch reject repro', skipKickoff: true });
  assert.equal(created.ok, true);
  if (!created.ok) return;
  const swarmId = created.swarm.id;

  const added = await platform.swarms.addMembers({
    swarmId, name: 'acpw2', brief: 'ACP_REJ_INITIAL', acpAgentId: 'minimal-acp', model: 'alpha-model',
  });
  assert.equal(added.ok, true, added.message);
  await waitMemberState(swarmId, 'acpw2', ['waiting', 'stopped']);
  await waitFor('acpw2 first ACP_REPLY', () =>
    (platform.swarms.listMessages(swarmId, {})).filter((m) => m.author === 'acpw2' && m.body.includes('ACP_REPLY')).length >= 1,
  );

  fs.writeFileSync(acpRejectFile, 'reject next set_config_option');
  const switched = await platform.swarms.switchMemberModel({
    swarmId, name: 'acpw2', model: 'beta-model', wake: true,
  });
  assert.equal(switched.ok, true, switched.message);
  const replies = await waitFor('acpw2 second ACP_REPLY after reject', () => {
    const list = platform.swarms.listMessages(swarmId, {});
    const found = list.filter((m) => m.author === 'acpw2' && m.body.includes('ACP_REPLY'));
    return found.length >= 2 ? found : false;
  });
  const modelsSeen = replies.map((m) => /model=(\S+)/.exec(m.body)?.[1]);
  assert.deepEqual(modelsSeen.slice(0, 1), ['alpha-model']);
  // 记录真实行为：set_config_option 被拒后平台仍继续发 prompt（prompt.ts catch 分支），因此跑在旧模型 alpha-model 上。
  assert.equal(modelsSeen[modelsSeen.length - 1], 'alpha-model');
  await platform.swarms.closeSwarm({ swarmId, outcome: 'completed' });
});
