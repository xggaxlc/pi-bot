/** ACP 分身与 Swarm 成员选中模型时记下显示名，列表漂移或主 Bot 改模型后仍能按名字找回；旧记录保持只按 id。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import './helpers/hermetic-models.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-acp-pin-subagent-'));
const dataDir = path.join(root, 'data');
const workspaceDir = path.join(root, 'workspace');
fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
fs.mkdirSync(workspaceDir, { recursive: true });

process.env.PI_BOT_DATA = dataDir;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');
const { saveAcpConfig } = await import('../src/domain/acp-config.js');
const { closeAllAcpClients } = await import('../src/runtime/acp-manager.js');
const { AppThread } = await import('../src/domain/docs.js');
const { conversationIdOf } = await import('../src/domain/conversation-id.js');
const { persistProbeSummary, flushAcpProbeCache } = await import('../src/runtime/acp/probe-cache.js');
const { resolveSubagentModelAndThinking } = await import('../src/runtime/work-subagent-model.js');
const { resolveTurnAcpModelAndThinking } = await import('../src/runtime/acp/direct-chat/shared.js');

const ctx = BACKGROUND_CONTEXT;
const fixturePath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/fake-acp-agent.mjs');
const modelsFile = path.join(root, 'models.json');
const AGENT = 'pin-agent';

const LIST_A = [
  { id: 'default', name: 'Default (recommended)' },
  { id: 'opus', name: 'Opus 5.6' },
  { id: 'claude-opus-5-5', name: 'Opus 5.5' },
];
const LIST_B = [
  { id: 'default', name: 'Default (recommended)' },
  { id: 'opus', name: 'Opus 5.5' },
  { id: 'claude-opus-5-6', name: 'Opus 5.6' },
];
const LIST_C = [
  { id: 'default', name: 'Default (recommended)' },
  { id: 'opus', name: 'Opus 5.4' },
  { id: 'claude-opus-5-5', name: 'Opus 5.5' },
  { id: 'claude-opus-5-6', name: 'Opus 5.6' },
];
const LIST_NONE = [
  { id: 'default', name: 'Default (recommended)' },
  { id: 'opus', name: 'Opus 5.5' },
];

const writeModels = (list: typeof LIST_A) =>
  fs.writeFileSync(modelsFile, JSON.stringify(list.map(({ id, name }) => ({ value: id, name }))));
writeModels(LIST_A);

saveAcpConfig({
  acpAgents: {
    [AGENT]: {
      name: 'Pin ACP',
      command: process.execPath,
      args: [fixturePath],
      cwd: workspaceDir,
      env: { FAKE_ACP_MODELS_FILE: modelsFile },
    },
  },
});
await platform.ready;

after(async () => {
  await closeAllAcpClients();
  await platform.stop();
  fs.rmSync(root, { recursive: true, force: true });
});

async function apiJson(method: string, urlPath: string, body?: unknown): Promise<{ status: number; data: any }> {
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

async function waitFor<T>(check: () => T | Promise<T>, label: string, timeoutMs = 25_000): Promise<Exclude<T, false | null | undefined>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value as Exclude<T, false | null | undefined>;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`waitFor timed out: ${label}`);
}

async function waitForThread(cid: string, predicate: (data: any) => boolean, timeoutMs = 25_000): Promise<any> {
  let lastData: any;
  return await waitFor(
    async () => {
      const res = await apiJson('GET', `/api/threads/${encodeURIComponent(cid)}`);
      lastData = res.data;
      return predicate(lastData) ? lastData : false;
    },
    `thread ${cid} (last=${JSON.stringify(lastData?.entries?.slice(-1))})`,
    timeoutMs,
  );
}

async function probeWith(list: typeof LIST_A): Promise<void> {
  writeModels(list);
  await closeAllAcpClients();
  const res = await apiJson('POST', `/api/acp/${AGENT}/test`);
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(res.data.ok, true, JSON.stringify(res.data));
}

function createAcpBot(name: string, pin: { agentId: string; id: string; name: string }): string {
  const bot = platform.store.createBot({
    name,
    acpAgentId: AGENT,
    acpModel: 'opus',
    acpModelPin: pin,
  });
  return bot.id;
}

async function spawnSubagentAndWait(
  dmCid: string,
  input: { title: string; spec: string; model?: string; continueId?: string },
): Promise<NonNullable<ReturnType<typeof platform.db.getSubagent>>> {
  const res = await platform.work.spawnSubagent({ conversationId: dmCid, ...input });
  assert.equal(res.ok, true, res.message);
  const runId = res.runId!;
  return await waitFor(() => {
    const row = platform.db.getSubagent(runId);
    if (!row) return undefined;
    if (row.status === 'completed') return row;
    if (row.status === 'failed' || row.status === 'timeout' || row.status === 'cancelled') {
      throw new Error(`subagent ${runId} ${row.status}: ${row.error || row.result}`);
    }
    return undefined;
  }, `subagent ${runId} completed`);
}

async function waitReceiptSettled(dmCid: string, title: string): Promise<void> {
  await waitForThread(
    dmCid,
    (data) =>
      Array.isArray(data?.entries) &&
      data.entries.some(
        (entry: any) =>
          entry.role === 'bot-message' && entry.notice === 'subagent-done' && String(entry.text).includes(title),
      ) &&
      !data.live?.running,
  );
}

async function entriesOf(conversationId: string): Promise<any[]> {
  const conv = await platform.harnessInstance.conversation(conversationIdOf(conversationId), ctx);
  assert.ok(conv, `conversation ${conversationId} should exist`);
  const page = await conv.entries({ order: 'ascending' }, 500, undefined, ctx);
  return page.items as any[];
}

async function threadDocOf(conversationId: string) {
  return await platform.harnessInstance.snapshot(AppThread, conversationIdOf(conversationId), ctx);
}

async function waitMemberIdle(swarmId: string, name: string): Promise<void> {
  await waitFor(
    () => {
      const member = platform.swarms.getSwarm(swarmId)?.members.find((m) => m.name === name);
      return member && member.state !== 'working' ? member : undefined;
    },
    `member ${name} idle`,
  );
}

test('继承 opus（5.6）的分身：列表变化后续用仍按名字找回 5.6', async () => {
  await probeWith(LIST_A);
  const botId = createAcpBot('PinInherit', { agentId: AGENT, id: 'opus', name: 'Opus 5.6' });
  const dmCid = String((await platform.ensureDmThread(botId)).id);

  const run1 = await spawnSubagentAndWait(dmCid, { title: 'pin-inherit-r1', spec: 'INHERIT_ROUND_ONE' });
  assert.deepEqual(run1.model, { provider: `acp:${AGENT}`, modelId: 'opus' });
  assert.equal(run1.modelName, 'Opus 5.6');
  assert.match(run1.result, /model=opus\b/);
  await waitReceiptSettled(dmCid, 'pin-inherit-r1');

  await probeWith(LIST_B);
  const run2 = await spawnSubagentAndWait(dmCid, {
    title: 'pin-inherit-r2',
    spec: 'INHERIT_ROUND_TWO',
    continueId: run1.id,
  });
  assert.deepEqual(run2.model, { provider: `acp:${AGENT}`, modelId: 'opus' });
  assert.equal(run2.modelName, 'Opus 5.6');
  assert.match(run2.result, /model=claude-opus-5-6\b/, '续用应按 Opus 5.6 的名字找回完整 id');
  await waitReceiptSettled(dmCid, 'pin-inherit-r2');
});

test('主 Bot 改了模型后，续用的旧分身仍用它原来的模型', async () => {
  await probeWith(LIST_A);
  const botId = createAcpBot('PinOwnerChanged', { agentId: AGENT, id: 'opus', name: 'Opus 5.6' });
  const dmCid = String((await platform.ensureDmThread(botId)).id);

  const run1 = await spawnSubagentAndWait(dmCid, { title: 'pin-owner-r1', spec: 'OWNER_ROUND_ONE' });
  assert.equal(run1.modelName, 'Opus 5.6');
  await waitReceiptSettled(dmCid, 'pin-owner-r1');

  await probeWith(LIST_B);
  const stored = platform.store.requireBot(botId);
  platform.store.saveBot({
    ...stored,
    acpModel: 'claude-opus-5-6',
    acpModelPin: { agentId: AGENT, id: 'claude-opus-5-6', name: 'Opus 5.6' },
  });

  const run2 = await spawnSubagentAndWait(dmCid, {
    title: 'pin-owner-r2',
    spec: 'OWNER_ROUND_TWO',
    continueId: run1.id,
  });
  assert.deepEqual(run2.model, { provider: `acp:${AGENT}`, modelId: 'opus' });
  assert.equal(run2.modelName, 'Opus 5.6');
  assert.match(run2.result, /model=claude-opus-5-6\b/, '主 Bot 换模型后旧分身仍应跑原来的 Opus 5.6');
  const threadDoc = await threadDocOf(run2.subagentConversationId!);
  assert.deepEqual(threadDoc?.model, { provider: `acp:${AGENT}`, modelId: 'opus' });
  assert.equal(threadDoc?.modelName, 'Opus 5.6');
  await waitReceiptSettled(dmCid, 'pin-owner-r2');
});

test('主 Bot 重选了同 id、名字不同的模型后，续用的旧分身仍用它原来的模型', async () => {
  await probeWith(LIST_A);
  const botId = createAcpBot('PinSameId', { agentId: AGENT, id: 'opus', name: 'Opus 5.6' });
  const dmCid = String((await platform.ensureDmThread(botId)).id);
  const run1 = await spawnSubagentAndWait(dmCid, { title: 'pin-same-id-r1', spec: 'SAME_ID_ROUND_ONE' });
  await waitReceiptSettled(dmCid, 'pin-same-id-r1');

  await probeWith(LIST_B);
  platform.store.saveBot({
    ...platform.store.requireBot(botId),
    acpModelPin: { agentId: AGENT, id: 'opus', name: 'Opus 5.5' },
  });
  const run2 = await spawnSubagentAndWait(dmCid, {
    title: 'pin-same-id-r2',
    spec: 'SAME_ID_ROUND_TWO',
    continueId: run1.id,
  });
  assert.equal(run2.modelName, 'Opus 5.6');
  assert.match(run2.result, /model=claude-opus-5-6\b/);
  await waitReceiptSettled(dmCid, 'pin-same-id-r2');
});

test('显式指定的模型与主 Bot 同 id 但名字不同：跑显式指定的那个', async () => {
  await probeWith(LIST_B);
  const botId = createAcpBot('PinExplicit', { agentId: AGENT, id: 'opus', name: 'Opus 5.6' });
  const dmCid = String((await platform.ensureDmThread(botId)).id);

  const run1 = await spawnSubagentAndWait(dmCid, {
    title: 'pin-explicit-r1',
    spec: 'EXPLICIT_ROUND_ONE',
    model: 'opus',
  });
  assert.deepEqual(run1.model, { provider: `acp:${AGENT}`, modelId: 'opus' });
  assert.equal(run1.modelName, 'Opus 5.5', '显式选择取当前列表的名字，不套用主 Bot 的旧绑定');
  assert.match(run1.result, /model=opus\b/);
  const threadDoc1 = await threadDocOf(run1.subagentConversationId!);
  assert.deepEqual(threadDoc1?.model, { provider: `acp:${AGENT}`, modelId: 'opus' });
  assert.equal(threadDoc1?.modelName, 'Opus 5.5');
  await waitReceiptSettled(dmCid, 'pin-explicit-r1');

  await probeWith(LIST_C);
  const run2 = await spawnSubagentAndWait(dmCid, {
    title: 'pin-explicit-r2',
    spec: 'EXPLICIT_ROUND_TWO',
    continueId: run1.id,
  });
  assert.equal(run2.modelName, 'Opus 5.5');
  assert.match(run2.result, /model=claude-opus-5-5\b/, '续用应按显式选中时的名字找回 Opus 5.5');
  await waitReceiptSettled(dmCid, 'pin-explicit-r2');
});

test('旧记录没有名字：保持只按 id，不借用主 Bot 的绑定去猜', async () => {
  const tmpDir = fs.mkdtempSync(path.join(root, 'old-record-'));
  const customAcpPath = path.join(tmpDir, 'acp.json');
  try {
    saveAcpConfig(
      { acpAgents: { 'old-agent': { name: 'Old', command: process.execPath, args: [], cwd: tmpDir, enabled: true } } },
      customAcpPath,
    );
    persistProbeSummary(customAcpPath, 'old-agent', {
      connected: true,
      authenticated: 'ok',
      needsAuth: false,
      authMethods: [],
      supportsLogout: false,
      supportsLoadSession: true,
      supportsCloseSession: true,
      models: [
        { id: 'opus', name: 'Opus 5.5', thinkingLevels: [] },
        { id: 'claude-opus-5-6', name: 'Opus 5.6', thinkingLevels: [{ id: 'high', name: 'High' }] },
      ],
      initialModel: 'opus',
      thinkingLevels: [{ id: 'high', name: 'High' }],
      lastCheckedAt: Date.now(),
    });
    flushAcpProbeCache();

    const bot = {
      id: 'b-old',
      acpAgentId: 'old-agent',
      acpModel: 'opus',
      acpModelPin: { agentId: 'old-agent', id: 'opus', name: 'Opus 5.6' },
      acpThinkingLevel: 'high',
    } as never;
    const resolved = resolveSubagentModelAndThinking({
      models: undefined,
      bot,
      inheritedModel: { provider: 'acp:old-agent', modelId: 'opus' },
      customAcpPath,
    });
    assert.equal(resolved.ok, true);
    if (!resolved.ok) return;
    assert.deepEqual(resolved.model, { provider: 'acp:old-agent', modelId: 'opus' });
    assert.equal(resolved.modelName, undefined);
    assert.equal(resolved.sessionModelName, undefined);
    assert.equal(
      resolved.thinkingLevel,
      undefined,
      '旧记录无名字时按 id 选到 opus(5.5)，不借用主 Bot 的 Opus 5.6 绑定',
    );

    const turn = resolveTurnAcpModelAndThinking({
      sessionKind: 'subagent',
      agentId: 'old-agent',
      bot,
      threadDoc: { model: { provider: 'acp:old-agent', modelId: 'opus' } },
      acpStatus: {
        models: [
          { id: 'opus', name: 'Opus 5.5', thinkingLevels: [] },
          { id: 'claude-opus-5-6', name: 'Opus 5.6', thinkingLevels: [{ id: 'high' }] },
        ],
      },
    });
    assert.equal(turn.acpModelName, undefined);
    assert.equal(turn.noThinkingSupported, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Swarm ACP 成员：显式模型记下名字，列表变化后仍按名字找回', async () => {
  await probeWith(LIST_A);
  const botId = createAcpBot('PinSwarm', { agentId: AGENT, id: 'opus', name: 'Opus 5.6' });
  const dmCid = String((await platform.ensureDmThread(botId)).id);
  const created = await platform.swarms.createSwarm({
    botId,
    conversationId: dmCid,
    goal: 'pin swarm',
    skipKickoff: true,
  });
  assert.equal(created.ok, true, created.ok ? '' : created.message);
  if (!created.ok) return;
  const swarmId = created.swarm.id;

  const added = await platform.swarms.addMembers({
    swarmId,
    name: 'pin-w',
    brief: 'do pin work',
    acpAgentId: AGENT,
    model: 'opus',
  });
  assert.equal(added.ok, true, added.message);
  const member = added.members![0]!;
  assert.equal(member.acpAgentId, AGENT);
  assert.equal(member.modelId, 'opus');
  const threadDoc1 = await threadDocOf(member.conversationId);
  assert.deepEqual(threadDoc1?.model, { provider: `acp:${AGENT}`, modelId: 'opus' });
  assert.equal(threadDoc1?.modelName, 'Opus 5.6');
  await waitFor(
    async () => (await entriesOf(member.conversationId)).some((entry) => entry.kind === 'app.acp-reply') || undefined,
    'initial member wake reply',
  );
  await waitMemberIdle(swarmId, 'pin-w');

  await probeWith(LIST_B);
  const post = await platform.swarms.postMessage({
    swarmId,
    author: 'coordinator',
    body: '@pin-w PIN_SWARM_CHECK',
  });
  assert.equal(post.ok, true, post.message);
  await waitFor(
    async () =>
      (await entriesOf(member.conversationId)).some(
        (entry) => entry.kind === 'app.acp-reply' && String(entry.data?.text ?? '').includes('model=claude-opus-5-6'),
      ) || undefined,
    'swarm member runs Opus 5.6 by stored name',
  );
  await waitMemberIdle(swarmId, 'pin-w');

  const switched = await platform.swarms.switchMemberModel({
    swarmId,
    name: 'pin-w',
    model: 'claude-opus-5-6',
    wake: false,
  });
  assert.equal(switched.ok, true, switched.message);
  const threadDoc2 = await threadDocOf(member.conversationId);
  assert.deepEqual(threadDoc2?.model, { provider: `acp:${AGENT}`, modelId: 'claude-opus-5-6' });
  assert.equal(threadDoc2?.modelName, 'Opus 5.6');
});

test('所选模型真的不可用：沿用回落提示，不静默', async () => {
  await probeWith(LIST_A);
  const botId = createAcpBot('PinFallback', { agentId: AGENT, id: 'opus', name: 'Opus 5.6' });
  const dmCid = String((await platform.ensureDmThread(botId)).id);

  const run1 = await spawnSubagentAndWait(dmCid, {
    title: 'pin-fallback-r1',
    spec: 'FALLBACK_ROUND_ONE',
    model: 'opus',
  });
  assert.equal(run1.modelName, 'Opus 5.6');
  await waitReceiptSettled(dmCid, 'pin-fallback-r1');

  await probeWith(LIST_NONE);
  const run2 = await spawnSubagentAndWait(dmCid, {
    title: 'pin-fallback-r2',
    spec: 'FALLBACK_ROUND_TWO',
    continueId: run1.id,
  });
  assert.match(run2.result, /model=opus\b/);
  const entries = await entriesOf(run2.subagentConversationId!);
  const notes = entries.filter(
    (entry) =>
      entry.kind === 'app.note' && String(entry.data?.text ?? '').includes('所选模型「Opus 5.6」当前不可用'),
  );
  assert.equal(notes.length, 1, `expected one model fallback note, got ${JSON.stringify(notes)}`);
  assert.equal(notes[0]!.data.level, 'warn');
  assert.match(String(notes[0]!.data.text), /Opus 5\.5/);
  await waitReceiptSettled(dmCid, 'pin-fallback-r2');
});
