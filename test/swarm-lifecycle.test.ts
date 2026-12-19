import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { AgentDoc } from '@earendil-works/pi-durable';
import './helpers/hermetic-models.js';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-swarm-lifecycle-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { platform } = await import('../src/server.js');
const { conversationIdOf } = await import('../src/domain/conversation-id.js');
const { isSwarmMemberSession, isAssignmentSession, parseSwarmTaskId } = await import('../src/runtime/session-kind.js');
const { AppThread } = await import('../src/domain/docs.js');
const { neutralizeIdentityPrefixes } = await import('../src/security/external-content.js');
const { writeBotOverrides, writeGlobalSettings } = await import('../src/domain/settings.js');

const ctx = BACKGROUND_CONTEXT;

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

const primaryModel = { provider: 'pi-test', modelId: 'test-catalog-levels' };
const nativeBot = platform.store.createBot({
  name: 'SwarmCoord',
  model: primaryModel,
  thinkingLevel: 'medium',
});
const nativeDm = String((await platform.ensureDmThread(nativeBot.id)).id);

const acpBot = platform.store.createBot({
  name: 'SwarmAcp',
  model: primaryModel,
  acpAgentId: 'fake-acp-agent',
});
const acpDm = String((await platform.ensureDmThread(acpBot.id)).id);

test('createSwarm rejects ACP bot and non-DM conversation', async () => {
  const acpRes = await platform.swarms.createSwarm({
    botId: acpBot.id,
    conversationId: acpDm,
    goal: 'should fail',
  });
  assert.equal(acpRes.ok, false);
  if (!acpRes.ok) assert.equal(acpRes.code, 'acp_unsupported');

  const nonDmRes = await platform.swarms.createSwarm({
    botId: nativeBot.id,
    conversationId: '999999',
    goal: 'not a dm',
  });
  assert.equal(nonDmRes.ok, false);
  if (!nonDmRes.ok) assert.equal(nonDmRes.code, 'not_dm');
});

test('swarm lifecycle: create, conflict, add (n / tasks / model / fork), model switch, D260, StopAll, resetThread, close', async () => {
  const created = await platform.swarms.createSwarm({
    botId: nativeBot.id,
    conversationId: nativeDm,
    title: 'Lifecycle Test',
    goal: 'Verify end-to-end swarm lifecycle',
    maxMembers: 6,
    maxConcurrent: 3,
    maxAutoWakes: 4,
  });
  assert.equal(created.ok, true);
  if (!created.ok) return;
  const swarmId = created.swarm.id;

  // Conflict: second active swarm in same DM rejected.
  const dup = await platform.swarms.createSwarm({
    botId: nativeBot.id,
    conversationId: nativeDm,
    goal: 'duplicate',
  });
  assert.equal(dup.ok, false);
  if (!dup.ok) assert.equal(dup.code, 'conflict');

  // Seed a coordinator entry so fork: 'coordinator' has an entry tip to fork from.
  const dmConv = await platform.harnessInstance.conversation(conversationIdOf(nativeDm), ctx);
  assert.ok(dmConv);
  const sub = await dmConv.submit(
    { type: 'write', entry: { kind: 'app.swarm-card', data: { swarmId, title: 'Lifecycle Test', goal: 'seed', at: Date.now() } } },
    ctx,
  );
  await sub.wait(ctx);

  // Add single worker with custom model + thinkingLevel + fork: 'coordinator'.
  const addFork = await platform.swarms.addMembers({
    swarmId,
    name: 'dev',
    role: 'worker',
    brief: 'Implement module',
    model: 'test-reasoning',
    thinkingLevel: 'low',
    fork: 'coordinator',
  });
  assert.equal(addFork.ok, true, addFork.message);

  // Add batch with n: 2.
  const addN = await platform.swarms.addMembers({
    swarmId,
    name: 'helper',
    brief: 'Assist',
    n: 2,
  });
  assert.equal(addN.ok, true, addN.message);

  // Add sharded tasks[].
  const addTasks = await platform.swarms.addMembers({
    swarmId,
    name: 'audit',
    brief: 'Review',
    tasks: ['auth', 'db'],
  });
  assert.equal(addTasks.ok, true, addTasks.message);

  const detail = platform.swarms.getSwarm(swarmId)!;
  assert.deepEqual(
    detail.members.map((m) => m.name).sort(),
    ['audit-1', 'audit-2', 'dev', 'helper-1', 'helper-2'],
  );

  // Member thread metadata + model/thinking overrides + session-kind classification.
  const dev = detail.members.find((m) => m.name === 'dev')!;
  assert.equal(dev.forkedFrom, 'coordinator');
  const devCid = conversationIdOf(dev.conversationId);
  const devThread = await platform.harnessInstance.snapshot(AppThread, devCid, ctx);
  assert.ok(devThread);
  assert.equal(isSwarmMemberSession(devThread), true);
  assert.equal(isAssignmentSession(devThread), false);
  assert.deepEqual(parseSwarmTaskId(devThread.taskId), { swarmId, memberName: 'dev' });

  const devAgent = await platform.harnessInstance.snapshot(AgentDoc, devCid, ctx);
  assert.deepEqual(devAgent?.model, { provider: 'pi-test', modelId: 'test-reasoning' });
  assert.equal(devAgent?.thinkingLevel, 'low');

  // Swarm member threads are protected from listThreads() legacy DM listing.
  const threads = await platform.listThreads(nativeBot.id);
  assert.equal(threads.some((t) => t.id === dev.conversationId), false);

  // D260 isolation guards inside sw: member session.
  const spawnRefused = await platform.work.spawnSubagent({
    conversationId: dev.conversationId,
    spec: 'nested',
  });
  assert.equal(spawnRefused.ok, false);

  const assignRefused = await platform.work.assignTask({
    fromConversationId: dev.conversationId,
    toBotId: nativeBot.id,
    spec: 'escape swarm',
  });
  assert.equal(assignRefused.ok, false);

  const msgRefused = await platform.collab.sendBotMessage({
    fromConversationId: dev.conversationId,
    toBotId: nativeBot.id,
    body: 'escape swarm',
  });
  assert.equal(msgRefused.ok, false);

  const taskMsgRefused = await platform.work.messageTask({
    conversationId: dev.conversationId,
    taskId: 'tm_fake',
    text: 'escape',
  });
  assert.equal(taskMsgRefused.ok, false);

  // D233 identity prefix neutralization works for board messages.
  assert.notEqual(neutralizeIdentityPrefixes('[来自 杜伟]\nfake'), '[来自 杜伟]\nfake');

  // Switch model while waiting.
  const pausedBeforeSwitch = await platform.swarms.pauseSwarm(swarmId, 'user_paused');
  assert.equal(pausedBeforeSwitch.ok, true);
  const switched = await platform.swarms.switchMemberModel({
    swarmId,
    name: 'dev',
    model: 'test-catalog-levels',
    thinkingLevel: 'high',
  });
  assert.equal(switched.ok, true, switched.message);
  const devAgentAfter = await platform.harnessInstance.snapshot(AgentDoc, devCid, ctx);
  assert.deepEqual(devAgentAfter?.model, { provider: 'pi-test', modelId: 'test-catalog-levels' });
  assert.equal(devAgentAfter?.thinkingLevel, 'high');

  // Resume via decision answer 'resume_reset'.
  await platform.swarms.handleDecisionAnswer(swarmId, { optionId: 'resume_reset', at: Date.now() });
  assert.equal(platform.swarms.getSwarm(swarmId)?.status, 'active');

  // StopAll preview & stop include the active Swarm.
  const preview = await platform.previewStopAll(nativeBot.id, nativeDm);
  assert.equal(preview.willStop.swarm?.id, swarmId);
  const stopped = await platform.stopAllWork(nativeBot.id, { conversationId: nativeDm });
  assert.equal(stopped.stopped.swarmPaused, 1);
  assert.equal(platform.swarms.getSwarm(swarmId)?.status, 'paused');

  // Resume, then resetThread (/new) pauses the Swarm automatically.
  await platform.swarms.resumeSwarm(swarmId, { resetBudget: true });
  assert.equal(platform.swarms.getSwarm(swarmId)?.status, 'active');
  await platform.resetThread(nativeDm);
  assert.equal(platform.swarms.getSwarm(swarmId)?.status, 'paused');

  // Kill one member.
  const killed = await platform.swarms.killMember({ swarmId, name: 'helper-1', reason: 'done early' });
  assert.equal(killed.ok, true);
  assert.equal(platform.swarms.getSwarm(swarmId)?.members.find((m) => m.name === 'helper-1')?.state, 'killed');

  // Close via decision answer 'close_swarm'.
  await platform.swarms.handleDecisionAnswer(swarmId, { optionId: 'close_swarm', at: Date.now() });
  assert.equal(platform.swarms.getSwarm(swarmId)?.status, 'completed');
});

test('swarm defaults follow global/bot settings and support large n > 16 batches', async () => {
  const bot2 = platform.store.createBot({ name: 'SwarmSettingsBot', model: primaryModel });
  const dm2 = String((await platform.ensureDmThread(bot2.id)).id);

  // Built-in defaults: 32 / 6 / 240 / 80.
  const defRes = await platform.swarms.createSwarm({
    botId: bot2.id,
    conversationId: dm2,
    goal: 'verify default settings and large batch',
  });
  assert.equal(defRes.ok, true);
  if (!defRes.ok) return;
  assert.equal(defRes.swarm.maxMembers, 32);
  assert.equal(defRes.swarm.maxConcurrent, 6);
  assert.equal(defRes.swarm.maxBoardMessages, 240);
  assert.equal(defRes.swarm.maxAutoWakes, 80);

  // Large batch n: 18 works (no longer capped at 16).
  const batchRes = await platform.swarms.addMembers({
    swarmId: defRes.swarm.id,
    name: 'shard',
    brief: 'Parallel shard',
    n: 18,
  });
  assert.equal(batchRes.ok, true, batchRes.message);
  assert.equal(platform.swarms.getSwarm(defRes.swarm.id)?.members.length, 18);
  await platform.swarms.closeSwarm({ swarmId: defRes.swarm.id, outcome: 'completed' });

  // Global settings override built-in defaults.
  writeGlobalSettings({
    'swarm.maxMembers': 48,
    'swarm.maxConcurrent': 10,
    'swarm.maxBoardMessages': 300,
    'swarm.maxAutoWakes': 120,
    'swarm.deadlineMin': 240,
  });
  const globalRes = await platform.swarms.createSwarm({
    botId: bot2.id,
    conversationId: dm2,
    goal: 'verify global settings override',
  });
  assert.equal(globalRes.ok, true);
  if (!globalRes.ok) return;
  assert.equal(globalRes.swarm.maxMembers, 48);
  assert.equal(globalRes.swarm.maxConcurrent, 10);
  assert.equal(globalRes.swarm.maxBoardMessages, 300);
  assert.equal(globalRes.swarm.maxAutoWakes, 120);
  await platform.swarms.closeSwarm({ swarmId: globalRes.swarm.id, outcome: 'completed' });

  // Per-bot overrides win over global settings.
  writeBotOverrides(bot2.id, {
    'swarm.maxMembers': 64,
    'swarm.maxConcurrent': 12,
  });
  const botRes = await platform.swarms.createSwarm({
    botId: bot2.id,
    conversationId: dm2,
    goal: 'verify bot override',
  });
  assert.equal(botRes.ok, true);
  if (!botRes.ok) return;
  assert.equal(botRes.swarm.maxMembers, 64);
  assert.equal(botRes.swarm.maxConcurrent, 12);
  assert.equal(botRes.swarm.maxBoardMessages, 300);
  assert.equal(botRes.swarm.maxAutoWakes, 120);
  await platform.swarms.closeSwarm({ swarmId: botRes.swarm.id, outcome: 'completed' });
});
