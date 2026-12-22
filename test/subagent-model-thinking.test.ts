import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { AgentDoc } from '@earendil-works/pi-durable';
// 模型目录来自仓库夹具：不能靠跑测试那台机器的 `~/.pi/agent/models.json`。
import './helpers/hermetic-models.js';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-subagent-model-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');
const { AppThread } = await import('../src/domain/docs.js');
const { conversationIdOf } = await import('../src/domain/conversation-id.js');
const { readSubagent } = await import('../src/runtime/work-items-read.js');
const { upsertSubagentRow } = await import('../src/runtime/work-items-mutate.js');

const ctx = BACKGROUND_CONTEXT;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const waitForSubagentSession = async (runId: string): Promise<string> => {
  for (let i = 0; i < 80; i += 1) {
    const conv = platform.db.getSubagent(runId)?.subagentConversationId;
    if (conv) return conv;
    await sleep(50);
  }
  throw new Error(`分身 ${runId} 等待会话创建超时`);
};

const waitForCondition = async (label: string, check: () => Promise<boolean> | boolean): Promise<void> => {
  for (let i = 0; i < 80; i += 1) {
    if (await check()) return;
    await sleep(50);
  }
  throw new Error(`等待超时：${label}`);
};

const cancelAndWait = async (runId: string): Promise<NonNullable<ReturnType<typeof platform.db.getSubagent>>> => {
  await platform.work.cancelSubagent({ runId, fromBotId: coder.id, reason: '测试结束清理' });
  await waitForCondition(`分身 ${runId} 终止`, () => {
    const status = platform.db.getSubagent(runId)?.status;
    return status !== undefined && status !== 'queued' && status !== 'running';
  });
  return platform.db.getSubagent(runId)!;
};

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

const primaryModel = { provider: 'pi-test', modelId: 'test-catalog-levels' };
const coder = platform.store.createBot({
  name: 'Coder',
  model: primaryModel,
  thinkingLevel: 'high',
});
const coderDm = String((await platform.ensureDmThread(coder.id)).id);

test('spawnSubagent 省略 model / thinkingLevel 时继承当前 Bot 默认值并写入台账与会话', async () => {
  const spawned = await platform.work.spawnSubagent({
    conversationId: coderDm,
    spec: '按默认模型检查仓库结构。',
    title: '继承默认模型',
  });
  assert.equal(spawned.ok, true, spawned.message);
  const runId = spawned.runId!;

  const queuedRow = platform.db.getSubagent(runId)!;
  assert.deepEqual(queuedRow.model, primaryModel);
  assert.equal(queuedRow.thinkingLevel, 'high');

  const convId = await waitForSubagentSession(runId);
  const agent = await platform.harnessInstance.snapshot(AgentDoc, conversationIdOf(convId), ctx);
  assert.deepEqual(agent?.model, primaryModel);
  assert.equal(agent?.thinkingLevel, 'high');

  const live = await platform.liveState(convId);
  assert.deepEqual(live.model, primaryModel);
  assert.equal(live.thinkingLevel, 'high');
  assert.equal(live.contextWindow, 16000);

  const threadRes = await app.request(`/api/threads/${encodeURIComponent(convId)}?taskId=${encodeURIComponent(runId)}`);
  assert.equal(threadRes.status, 200);
  const threadBody = (await threadRes.json()) as { live?: { model?: unknown; thinkingLevel?: unknown } };
  assert.deepEqual(threadBody.live?.model, primaryModel);
  assert.equal(threadBody.live?.thinkingLevel, 'high');

  await cancelAndWait(runId);
});

test('spawnSubagent 指定 model 与 thinkingLevel 时独立生效且在 ensureAgentChange 后不回退', async () => {
  const spawned = await platform.work.spawnSubagent({
    conversationId: coderDm,
    spec: '用 reasoning 模型低思考深度读文件。',
    title: '自定义模型分身',
    model: 'test-reasoning',
    thinkingLevel: 'low',
  });
  assert.equal(spawned.ok, true, spawned.message);
  const runId = spawned.runId!;

  const expectedModel = { provider: 'pi-test', modelId: 'test-reasoning' };
  const row = platform.db.getSubagent(runId)!;
  assert.deepEqual(row.model, expectedModel);
  assert.equal(row.thinkingLevel, 'low');

  const subRes = await app.request(`/api/subagents/${encodeURIComponent(runId)}`);
  assert.equal(subRes.status, 200);
  const subBody = (await subRes.json()) as { model?: unknown; thinkingLevel?: unknown };
  assert.deepEqual(subBody.model, expectedModel);
  assert.equal(subBody.thinkingLevel, 'low');

  const convId = await waitForSubagentSession(runId);
  const cid = conversationIdOf(convId);
  const threadDoc = await platform.harnessInstance.snapshot(AppThread, cid, ctx);
  assert.deepEqual(threadDoc?.model, expectedModel);
  assert.equal(threadDoc?.thinkingLevel, 'low');

  const agent = await platform.harnessInstance.snapshot(AgentDoc, cid, ctx);
  assert.deepEqual(agent?.model, expectedModel);
  assert.equal(agent?.thinkingLevel, 'low');

  // 对话重同步 / 刷新不能把分身会话改回 Bot 的默认模型（test-catalog-levels / high）。
  await platform.threads.ensureAgentChange(convId);
  const afterSync = await platform.harnessInstance.snapshot(AgentDoc, cid, ctx);
  assert.deepEqual(afterSync?.model, expectedModel);
  assert.equal(afterSync?.thinkingLevel, 'low');

  const live = await platform.liveState(convId);
  assert.deepEqual(live.model, expectedModel);
  assert.equal(live.thinkingLevel, 'low');
  assert.equal(live.contextWindow, 32000);

  await cancelAndWait(runId);
});

test('spawnSubagent 按目标模型钳制不支持的 thinkingLevel，并拒绝未知模型与非法等级', async () => {
  const unknownModel = await platform.work.spawnSubagent({
    conversationId: coderDm,
    spec: '跑一个不存在的模型',
    model: 'nope/missing-model',
  });
  assert.equal(unknownModel.ok, false);
  assert.match(unknownModel.message, /不在已配置的模型目录里/);

  const badThinking = await platform.work.spawnSubagent({
    conversationId: coderDm,
    spec: '传非法思考等级',
    thinkingLevel: 'ultra',
  });
  assert.equal(badThinking.ok, false);
  assert.match(badThinking.message, /无效的思考等级/);

  // `pi-test/test-plain` 的 reasoning: false（仅支持 off）；继承 Bot 的 high 必须钳成 off。
  const clamped = await platform.work.spawnSubagent({
    conversationId: coderDm,
    spec: '跑无推理模型',
    model: 'pi-test/test-plain',
  });
  assert.equal(clamped.ok, true, clamped.message);
  const runId = clamped.runId!;
  const row = platform.db.getSubagent(runId)!;
  assert.deepEqual(row.model, { provider: 'pi-test', modelId: 'test-plain' });
  assert.equal(row.thinkingLevel, 'off');

  const convId = await waitForSubagentSession(runId);
  const agent = await platform.harnessInstance.snapshot(AgentDoc, conversationIdOf(convId), ctx);
  assert.deepEqual(agent?.model, { provider: 'pi-test', modelId: 'test-plain' });
  assert.equal(agent?.thinkingLevel, 'off');

  await cancelAndWait(runId);
});

test('continueId：运行中不允许换模/换档；已结束续用保留或切换模型与思考等级', async () => {
  // 先起一个不发真网络的运行中分身行：直接写一条 running 状态且挂着真会话的行来测运行中拦截。
  const base = await platform.work.spawnSubagent({
    conversationId: coderDm,
    spec: '第 1 轮',
    title: '分身续用测试',
    model: 'pi-test/test-reasoning',
    thinkingLevel: 'low',
  });
  assert.equal(base.ok, true, base.message);
  const round1Id = base.runId!;
  const convId = await waitForSubagentSession(round1Id);
  await cancelAndWait(round1Id);

  // 造一个同会话的“正在运行”状态来测插话拦截（避免靠网络竞态）。
  const r1 = platform.db.getSubagent(round1Id)!;
  platform.db.upsertSubagent({ ...r1, status: 'running', completedAt: null, updatedAt: Date.now() });
  const liveChange = await platform.work.spawnSubagent({
    conversationId: coderDm,
    continueId: round1Id,
    spec: '中途强行换模型',
    model: 'pi-test/test-plain',
  });
  assert.equal(liveChange.ok, false);
  assert.match(liveChange.message, /插话不能更换/);
  platform.db.upsertSubagent(r1);

  // 第 2 轮省略参数：继承第 1 轮的模型与思考等级（test-reasoning / low）。
  const round2 = await platform.work.spawnSubagent({
    conversationId: coderDm,
    continueId: round1Id,
    spec: '第 2 轮继续查',
  });
  assert.equal(round2.ok, true, round2.message);
  const round2Row = platform.db.getSubagent(round2.runId!)!;
  assert.deepEqual(round2Row.model, { provider: 'pi-test', modelId: 'test-reasoning' });
  assert.equal(round2Row.thinkingLevel, 'low');
  await waitForCondition(`第 2 轮 ${round2.runId} 启动`, () => platform.db.getSubagent(round2.runId!)?.status !== 'queued');
  await cancelAndWait(round2.runId!);

  // 第 3 轮显式切换模型与思考等级：同步写回复用会话的 AppThread 与 AgentDoc。
  const round3 = await platform.work.spawnSubagent({
    conversationId: coderDm,
    continueId: round2.runId!,
    spec: '第 3 轮切模型复核',
    model: 'pi-test/test-catalog-levels',
    thinkingLevel: 'medium',
  });
  assert.equal(round3.ok, true, round3.message);
  const round3Id = round3.runId!;
  const round3Row = platform.db.getSubagent(round3Id)!;
  assert.deepEqual(round3Row.model, { provider: 'pi-test', modelId: 'test-catalog-levels' });
  assert.equal(round3Row.thinkingLevel, 'medium');

  const cid = conversationIdOf(convId);
  await waitForCondition(`第 3 轮 ${round3Id} 同步会话模型与思考等级`, async () => {
    const a = await platform.harnessInstance.snapshot(AgentDoc, cid, ctx);
    const t = await platform.harnessInstance.snapshot(AppThread, cid, ctx);
    return (
      a?.model?.modelId === 'test-catalog-levels' &&
      a?.thinkingLevel === 'medium' &&
      t?.model?.modelId === 'test-catalog-levels' &&
      t?.thinkingLevel === 'medium'
    );
  });
  const threadDoc = await platform.harnessInstance.snapshot(AppThread, cid, ctx);
  assert.deepEqual(threadDoc?.model, { provider: 'pi-test', modelId: 'test-catalog-levels' });
  assert.equal(threadDoc?.thinkingLevel, 'medium');
  const agent = await platform.harnessInstance.snapshot(AgentDoc, cid, ctx);
  assert.deepEqual(agent?.model, { provider: 'pi-test', modelId: 'test-catalog-levels' });
  assert.equal(agent?.thinkingLevel, 'medium');
  await cancelAndWait(round3Id);
});

test('upsertSubagentRow 与 readSubagent：meta 写入且后续状态更新不抹掉，历史 {} 行安全省略字段', () => {
  const id = 'sa_meta_roundtrip_test';
  const now = Date.now();
  upsertSubagentRow(platform.db.db, {
    id,
    botId: coder.id,
    parentConversationId: coderDm,
    subagentConversationId: null,
    runtimeTaskId: null,
    continueOf: null,
    round: 1,
    title: 'meta 持久化测试',
    spec: 'spec',
    status: 'queued',
    progress: '排队中',
    result: '',
    error: '',
    model: { provider: 'pi-test', modelId: 'test-reasoning' },
    thinkingLevel: 'high',
    createdAt: now,
    updatedAt: now,
    completedAt: null,
  });

  // 即使二次 upsert 传了一个没带 model / thinkingLevel 的状态更新，原 meta 也不丢失。
  upsertSubagentRow(platform.db.db, {
    id,
    botId: coder.id,
    parentConversationId: coderDm,
    subagentConversationId: '99',
    runtimeTaskId: '1',
    continueOf: null,
    round: 1,
    title: 'meta 持久化测试',
    spec: 'spec',
    status: 'completed',
    progress: '已完成',
    result: 'ok',
    error: '',
    createdAt: now,
    updatedAt: now + 10,
    completedAt: now + 10,
  });

  const saved = platform.db.getSubagent(id)!;
  assert.deepEqual(saved.model, { provider: 'pi-test', modelId: 'test-reasoning' });
  assert.equal(saved.thinkingLevel, 'high');

  const legacy = readSubagent({
    id: 'sa_legacy',
    kind: 'subagent',
    owner_bot_id: coder.id,
    executor_bot_id: coder.id,
    parent_work_id: null,
    origin_conversation_id: coderDm,
    executor_dm_id: null,
    session_conversation_id: null,
    runtime_task_id: null,
    status: 'completed',
    continue_of: null,
    round: 1,
    title: '历史分身',
    spec: '',
    progress: '',
    result: '',
    error: '',
    turns: null,
    cost: null,
    priority: null,
    pending_change_id: null,
    schedule_id: null,
    started_at: null,
    deadline_at: null,
    delivered_at: null,
    created_at: now,
    updated_at: now,
    completed_at: now,
    meta: '{}',
  });
  assert.equal('model' in legacy, false);
  assert.equal('thinkingLevel' in legacy, false);

  const maxRow = readSubagent({
    id: 'sa_max_thinking',
    kind: 'subagent',
    owner_bot_id: coder.id,
    executor_bot_id: coder.id,
    parent_work_id: null,
    origin_conversation_id: coderDm,
    executor_dm_id: null,
    session_conversation_id: null,
    runtime_task_id: null,
    status: 'completed',
    continue_of: null,
    round: 1,
    title: 'max 等级分身',
    spec: '',
    progress: '',
    result: '',
    error: '',
    turns: null,
    cost: null,
    priority: null,
    pending_change_id: null,
    schedule_id: null,
    started_at: null,
    deadline_at: null,
    delivered_at: null,
    created_at: now,
    updated_at: now,
    completed_at: now,
    meta: JSON.stringify({ model: { provider: 'pi-test', modelId: 'test-reasoning' }, thinkingLevel: 'max' }),
  });
  assert.equal(maxRow.thinkingLevel, 'max');
  assert.deepEqual(maxRow.model, { provider: 'pi-test', modelId: 'test-reasoning' });
});

test('Fix 3: ACP 分身持久化 provider=acp:<agentId> 与 thinkingLevel', () => {
  const now = Date.now();
  const acpRow = readSubagent({
    id: 'sa_acp_model',
    kind: 'subagent',
    owner_bot_id: 'bot-acp',
    executor_bot_id: 'bot-acp',
    parent_work_id: null,
    origin_conversation_id: 'dm-acp',
    executor_dm_id: null,
    session_conversation_id: null,
    runtime_task_id: null,
    status: 'completed',
    continue_of: null,
    round: 1,
    title: 'ACP 分身',
    spec: '',
    progress: '',
    result: '',
    error: '',
    turns: null,
    cost: null,
    priority: null,
    pending_change_id: null,
    schedule_id: null,
    started_at: null,
    deadline_at: null,
    delivered_at: null,
    created_at: now,
    updated_at: now,
    completed_at: now,
    meta: JSON.stringify({ model: { provider: 'acp:cc-remote', modelId: 'opus' }, thinkingLevel: 'high' }),
  });
  assert.deepEqual(acpRow.model, { provider: 'acp:cc-remote', modelId: 'opus' });
  assert.equal(acpRow.thinkingLevel, 'high');
});

test('Fix 3: resolveSubagentModelAndThinking 直接测试 ACP 分支（显式配置、customAcpPath 探测缓存、拒绝覆写）', async () => {
  const { resolveSubagentModelAndThinking } = await import('../src/runtime/work-subagent.js');
  const { saveAcpConfig } = await import('../src/domain/acp-config.js');
  const { persistProbeSummary, flushAcpProbeCache } = await import('../src/runtime/acp/probe-cache.js');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-acp-subagent-model-'));
  const customAcpPath = path.join(tmpDir, 'acp.json');
  try {
    saveAcpConfig(
      {
        acpAgents: {
          'custom-cc': {
            name: 'Custom CC',
            command: process.execPath,
            args: [],
            cwd: tmpDir,
            permissionMode: 'follow_policy',
            enabled: true,
            defaultThinkingLevel: 'high',
          },
        },
      },
      customAcpPath,
    );
    persistProbeSummary(customAcpPath, 'custom-cc', {
      connected: true,
      authenticated: 'ok',
      needsAuth: false,
      authMethods: [],
      supportsLogout: false,
      supportsLoadSession: true,
      supportsCloseSession: true,
      models: [{ id: 'opus', name: 'Opus 5.6' }],
      initialModel: 'opus',
      thinkingLevels: [{ id: 'high', name: 'High' }],
      lastCheckedAt: Date.now(),
    });
    flushAcpProbeCache();

    // 1) Explicit bot acpModel / acpThinkingLevel
    const explicit = resolveSubagentModelAndThinking({
      models: undefined,
      bot: { id: 'b1', acpAgentId: 'custom-cc', acpModel: 'sonnet', acpThinkingLevel: 'medium' } as never,
      customAcpPath,
    });
    assert.equal(explicit.ok, true);
    if (explicit.ok) {
      assert.deepEqual(explicit.model, { provider: 'acp:custom-cc', modelId: 'sonnet' });
      assert.equal(explicit.thinkingLevel, 'medium');
    }

    // 2) Inherit from probe cache under customAcpPath
    const inherited = resolveSubagentModelAndThinking({
      models: undefined,
      bot: { id: 'b2', acpAgentId: 'custom-cc' } as never,
      customAcpPath,
    });
    assert.equal(inherited.ok, true);
    if (inherited.ok) {
      assert.deepEqual(inherited.model, { provider: 'acp:custom-cc', modelId: 'opus' });
      assert.equal(inherited.thinkingLevel, 'high');
    }

    // 3) Reject rawModel / rawThinking override on ACP bot
    const deniedModel = resolveSubagentModelAndThinking({
      models: undefined,
      bot: { id: 'b3', acpAgentId: 'custom-cc' } as never,
      rawModel: 'gpt-5',
      customAcpPath,
    });
    assert.equal(deniedModel.ok, false);
    const deniedThinking = resolveSubagentModelAndThinking({
      models: undefined,
      bot: { id: 'b4', acpAgentId: 'custom-cc' } as never,
      rawThinking: 'high',
      customAcpPath,
    });
    assert.equal(deniedThinking.ok, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
