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

test('createSwarm allows ACP bot via skipKickoff tool path, rejects native kickoff path and non-DM conversation', async () => {
  const rejected = await platform.swarms.createSwarm({
    botId: acpBot.id,
    conversationId: acpDm,
    goal: 'acp native kickoff path should be rejected',
  });
  assert.equal(rejected.ok, false);
  if (!rejected.ok) {
    assert.equal(rejected.code, 'bad_args');
    assert.match(rejected.message, /\/skill:swarm|swarm 工具/);
  }
  assert.equal(platform.swarms.getActiveSwarm(acpDm), undefined, '拒绝后不应留下 active Swarm');

  const acpRes = await platform.swarms.createSwarm({
    botId: acpBot.id,
    conversationId: acpDm,
    goal: 'acp coordinator should start a swarm',
    skipKickoff: true,
  });
  assert.equal(acpRes.ok, true, acpRes.ok ? '' : acpRes.message);
  if (acpRes.ok) {
    assert.equal(acpRes.swarm.botId, acpBot.id);
    assert.equal(acpRes.swarm.status, 'active');
  }

  const nonDmRes = await platform.swarms.createSwarm({
    botId: nativeBot.id,
    conversationId: '999999',
    goal: 'not a dm',
  });
  assert.equal(nonDmRes.ok, false);
  if (!nonDmRes.ok) assert.equal(nonDmRes.code, 'not_dm');
});

test('createSwarm skipKickoff writes anchor card without kickoff input; default keeps kickoff', async () => {
  const skipBot = platform.store.createBot({ name: 'SwarmSkipKickoffBot', model: primaryModel });
  const skipDm = String((await platform.ensureDmThread(skipBot.id)).id);
  const createdSkip = await platform.swarms.createSwarm({
    botId: skipBot.id,
    conversationId: skipDm,
    goal: 'tool create should not resubmit kickoff',
    skipKickoff: true,
  });
  assert.equal(createdSkip.ok, true);
  if (!createdSkip.ok) return;
  const skipId = createdSkip.swarm.id;
  const skipConv = await platform.harnessInstance.conversation(conversationIdOf(skipDm), ctx);
  assert.ok(skipConv);
  const skipEntries = await skipConv.entries({ order: 'ascending' }, 200, undefined, ctx);
  assert.ok(
    skipEntries.items.some(
      (entry) => entry.kind === 'app.swarm-card' && (entry.data as { swarmId?: string } | undefined)?.swarmId === skipId,
    ),
    'skipKickoff 仍应写入主对话 Swarm 锚点卡',
  );
  assert.equal(
    skipEntries.items.some((entry) => entry.kind === 'app.swarm-kickoff'),
    false,
    'skipKickoff 不应提交 kickoff 输入',
  );

  const defaultBot = platform.store.createBot({ name: 'SwarmDefaultKickoffBot', model: primaryModel });
  const defaultDm = String((await platform.ensureDmThread(defaultBot.id)).id);
  const createdDefault = await platform.swarms.createSwarm({
    botId: defaultBot.id,
    conversationId: defaultDm,
    goal: 'default create still triggers kickoff',
  });
  assert.equal(createdDefault.ok, true);
  if (!createdDefault.ok) return;
  const defaultConv = await platform.harnessInstance.conversation(conversationIdOf(defaultDm), ctx);
  assert.ok(defaultConv);
  const defaultEntries = await defaultConv.entries({ order: 'ascending' }, 200, undefined, ctx);
  assert.ok(
    defaultEntries.items.some((entry) => entry.kind === 'app.swarm-card'),
    '默认路径仍应写入主对话 Swarm 锚点卡',
  );
  assert.ok(
    defaultEntries.items.some((entry) => entry.kind === 'app.swarm-kickoff'),
    '默认路径仍应提交 kickoff 输入',
  );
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

  // Built-in defaults: 48 / 8 / 400 / 160 / 2 / 6.
  const defRes = await platform.swarms.createSwarm({
    botId: bot2.id,
    conversationId: dm2,
    goal: 'verify default settings and large batch',
  });
  assert.equal(defRes.ok, true);
  if (!defRes.ok) return;
  assert.equal(defRes.swarm.maxMembers, 48);
  assert.equal(defRes.swarm.maxConcurrent, 8);
  assert.equal(defRes.swarm.maxBoardMessages, 400);
  assert.equal(defRes.swarm.maxAutoWakes, 160);
  assert.equal(defRes.swarm.maxDepth, 2);
  assert.equal(defRes.swarm.maxChildrenPerMember, 6);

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
    'swarm.maxMembers': 60,
    'swarm.maxConcurrent': 10,
    'swarm.maxBoardMessages': 500,
    'swarm.maxAutoWakes': 200,
    'swarm.maxDepth': 3,
    'swarm.maxChildrenPerMember': 8,
    'swarm.deadlineMin': 240,
  });
  const globalRes = await platform.swarms.createSwarm({
    botId: bot2.id,
    conversationId: dm2,
    goal: 'verify global settings override',
  });
  assert.equal(globalRes.ok, true);
  if (!globalRes.ok) return;
  assert.equal(globalRes.swarm.maxMembers, 60);
  assert.equal(globalRes.swarm.maxConcurrent, 10);
  assert.equal(globalRes.swarm.maxBoardMessages, 500);
  assert.equal(globalRes.swarm.maxAutoWakes, 200);
  assert.equal(globalRes.swarm.maxDepth, 3);
  assert.equal(globalRes.swarm.maxChildrenPerMember, 8);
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
  assert.equal(botRes.swarm.maxBoardMessages, 500);
  assert.equal(botRes.swarm.maxAutoWakes, 200);
  assert.equal(botRes.swarm.maxDepth, 3);
  assert.equal(botRes.swarm.maxChildrenPerMember, 8);
  await platform.swarms.closeSwarm({ swarmId: botRes.swarm.id, outcome: 'completed' });
});

test('F2/F3/F5/F7/F9/F13/F16/F17/F18: swarm review fixes end-to-end', async () => {
  const { SWARM_MEMBER_CAPABILITY_VIEW } = await import('../src/runtime/capabilities.js');
  const { isHiddenInternalEntry } = await import('../src/runtime/live-view-entries.js');
  const { upsertEnvironment } = await import('../src/domain/environments.js');
  const { createFollowUpPlugin } = await import('../src/plugins/followup.js');
  const { createBotCommPlugin } = await import('../src/plugins/bot-comm.js');
  const { createPlatformPlugin } = await import('../src/plugins/platform.js');
  const { createExtensionsMgmtPlugin } = await import('../src/plugins/extensions-mgmt.js');
  const { insertSwarm } = await import('../src/db/swarms.js');
  const { SWARM_MAX_DEADLINE_MIN } = await import('../src/runtime/swarm/types.js');

  // F16: kickoff entry is hidden internal entry.
  assert.equal(isHiddenInternalEntry({ kind: 'app.swarm-kickoff', data: { wake: true } }), true);
  assert.equal(isHiddenInternalEntry({ kind: 'app.swarm-kickoff', data: {} }), false);

  // F18: capability view omits followup_*, platform, ext_*, acp_run, skill_promote (acp_list stays read-only allowed).
  for (const name of ['followup_set', 'followup_cancel', 'followup_list', 'platform', 'ext_inspect', 'ext_save', 'ext_test', 'ext_apply', 'ext_manage', 'cancel_task', 'cancel_subagent', 'request_secret', 'acp_run', 'skill_promote']) {
    assert.equal(SWARM_MEMBER_CAPABILITY_VIEW.omit?.has(name), true, `expected ${name} omitted`);
  }
  assert.equal(SWARM_MEMBER_CAPABILITY_VIEW.omit?.has('acp_list'), false, 'acp_list（只读）保留');

  // F17: unknown / disabled / readOnly remote env rejected even when repoPath is empty (derived from bot defaultEnv / thread env).
  const botFix = platform.store.createBot({ name: 'SwarmFixBot', model: primaryModel });
  const dmFix = String((await platform.ensureDmThread(botFix.id)).id);
  const botUnknownEnv = platform.store.createBot({ name: 'SwarmUnknownEnvBot', model: primaryModel, defaultEnv: 'no-such-env' });
  const dmUnknownEnv = String((await platform.ensureDmThread(botUnknownEnv.id)).id);
  const badUnknown = await platform.swarms.createSwarm({ botId: botUnknownEnv.id, conversationId: dmUnknownEnv, goal: 'bad env' });
  assert.equal(badUnknown.ok, false);
  upsertEnvironment({ id: 'ro-env', name: 'ReadOnly', description: '', host: '127.0.0.1', port: 22, user: 'ubuntu', cwd: '/tmp', enabled: true, readOnly: true });
  const botRoEnv = platform.store.createBot({ name: 'SwarmRoEnvBot', model: primaryModel, defaultEnv: 'ro-env' });
  const dmRoEnv = String((await platform.ensureDmThread(botRoEnv.id)).id);
  const badRo = await platform.swarms.createSwarm({ botId: botRoEnv.id, conversationId: dmRoEnv, goal: 'ro env' });
  assert.equal(badRo.ok, false);

  // F5: createSwarm ignores legacy repoPath, all members stay inherit without thread cwd.
  {
    const created = await platform.swarms.createSwarm({
      botId: botFix.id,
      conversationId: dmFix,
      goal: 'verify fixes',
      ...({ repoPath: '/tmp/legacy-ignored-repo' } as Record<string, unknown>),
      maxBoardMessages: 10,
      maxAutoWakes: 4,
    });
    assert.equal(created.ok, true);
    if (!created.ok) return;
    assert.equal('repoPath' in created.swarm, false);
    const swarmId = created.swarm.id;

    // F13: direct UNIQUE collision handled cleanly if insertSwarm hits idx_swarms_active_dm.
    assert.throws(() =>
      insertSwarm(platform.db.db, {
        id: 'sw_dup_test',
        botId: botFix.id,
        coordinatorConversationId: dmFix,
        title: 'dup',
        goal: 'dup',
        now: Date.now(),
      }),
    );

    const addedWt = await platform.swarms.addMembers({
      swarmId,
      name: 'wt',
      brief: 'work in shared dir',
      ...({ workspace: 'worktree' } as Record<string, unknown>),
    });
    assert.equal(addedWt.ok, true, addedWt.message);
    const wtMember = addedWt.members![0]!;
    assert.equal('workspaceMode' in wtMember, false);
    assert.equal('workspacePath' in wtMember, false);
    assert.equal('workspaceBranch' in wtMember, false);
    assert.equal('baseCommit' in wtMember, false);
    const wtThread = await platform.harnessInstance.snapshot(AppThread, conversationIdOf(wtMember.conversationId), ctx);
    assert.equal(wtThread?.cwd ?? '', '');

    await platform.threadService.refreshMemory(wtMember.conversationId);
    const wtAgentAfterRefresh = await platform.harnessInstance.snapshot(AgentDoc, conversationIdOf(wtMember.conversationId), ctx);
    assert.ok(wtAgentAfterRefresh);

    // Seed an entry on wt member so fork works.
    const wtConv = await platform.harnessInstance.conversation(conversationIdOf(wtMember.conversationId), ctx);
    await (await wtConv!.submit({ type: 'write', entry: { kind: 'app.note', data: { text: 'seed', level: 'info', at: Date.now() } } }, ctx)).wait(ctx);

    const forkedInherit = await platform.swarms.addMembers({
      swarmId,
      name: 'inh',
      brief: 'inherit mode',
      fork: 'wt',
    });
    assert.equal(forkedInherit.ok, true, forkedInherit.message);
    const inhMember = forkedInherit.members![0]!;
    assert.equal('workspaceMode' in inhMember, false);
    const inhThread = await platform.harnessInstance.snapshot(AppThread, conversationIdOf(inhMember.conversationId), ctx);
    assert.equal(inhThread?.cwd ?? '', '');

    // F2 + F18: tool guards refuse followup_*, cancel_task, cancel_subagent, platform, ext_inspect in sw: session.
    const fakeApi = {
      conversationId: conversationIdOf(wtMember.conversationId),
      snapshot: async () => inhThread,
    } as any;
    const followupExt = createFollowUpPlugin({} as any);
    for (const toolName of ['followup_set', 'followup_cancel', 'followup_list']) {
      const tool = followupExt.tools!.find((t) => t.name === toolName)!;
      const out = await tool.execute({ reason: 'x', delaySec: 60, id: 'f1' } as any, fakeApi, ctx as any);
      assert.equal(out.isError, true, `${toolName} should be rejected in sw:`);
    }
    const botCommExt = createBotCommPlugin({} as any);
    for (const toolName of ['cancel_task', 'cancel_subagent']) {
      const tool = botCommExt.tools!.find((t) => t.name === toolName)!;
      const out = await tool.execute({ taskId: 't1', runId: 'sa1' } as any, fakeApi, ctx as any);
      assert.equal(out.isError, true, `${toolName} should be rejected in sw:`);
    }
    const platformExt = createPlatformPlugin({} as any);
    const platTool = platformExt.tools!.find((t) => t.name === 'platform')!;
    const platOut = await platTool.execute({ action: 'bots.list' } as any, fakeApi, ctx as any);
    assert.equal(platOut.isError, true);
    const extMgmt = createExtensionsMgmtPlugin({} as any);
    const extOut = await extMgmt.tools!.find((t) => t.name === 'ext_inspect')!.execute({} as any, fakeApi, ctx as any);
    assert.equal(extOut.isError, true);

    // F2: pauseSwarm cancels pending member follow-ups.
    const fu = await platform.followUps.scheduleFollowUp({
      botId: botFix.id,
      conversationId: wtMember.conversationId,
      reason: 'check later',
      delaySec: 300,
    });
    assert.equal(fu.ok, true);
    await platform.swarms.pauseSwarm(swarmId, 'user_paused');
    const pendingAfterPause = platform.followUps.listFollowUps({ conversationId: wtMember.conversationId, status: 'pending' });
    assert.equal(pendingAfterPause.length, 0);
    await platform.swarms.resumeSwarm(swarmId, { resetBudget: true });

    // F7: switchMemberModel({ wake: true }) counts toward autoWakeCount.
    const beforeWake = platform.swarms.getSwarm(swarmId)!.autoWakeCount;
    const swModel = await platform.swarms.switchMemberModel({
      swarmId,
      name: 'inh',
      model: 'test-catalog-levels',
      thinkingLevel: 'low',
      wake: true,
    });
    assert.equal(swModel.ok, true);
    assert.equal(platform.swarms.getSwarm(swarmId)!.autoWakeCount, beforeWake + 1);

    // F3 + F9: board_limit pause refuses resume without resetBudget, bad postHumanMessage does not mutate state, resetBudget clears botMessageCount.
    platform.db.db.prepare("UPDATE swarms SET status = 'paused', pause_reason = 'board_limit', bot_message_count = max_board_messages, auto_wake_count = 3 WHERE id = ?").run(swarmId);
    const badHuman = await platform.swarms.postHumanMessage({ swarmId, body: '   ', autoResume: true });
    assert.equal(badHuman.ok, false);
    const stillPaused = platform.swarms.getSwarm(swarmId)!;
    assert.equal(stillPaused.status, 'paused');
    assert.equal(stillPaused.autoWakeCount, 3);

    const noReset = await platform.swarms.resumeSwarm(swarmId, { resetBudget: false });
    assert.equal(noReset.ok, false);
    const withReset = await platform.swarms.resumeSwarm(swarmId, { resetBudget: true, extendDeadlineMs: 1e300 });
    assert.equal(withReset.ok, true);
    assert.equal(withReset.swarm!.botMessageCount, 0);
    assert.equal(withReset.swarm!.autoWakeCount, 0);
    assert.ok((withReset.swarm!.deadlineAt ?? 0) <= Date.now() + (SWARM_MAX_DEADLINE_MIN + 1) * 60_000);

    // F1: listPendingApprovals enriches swarm approval source.
    platform.db.createApproval({
      id: `ap_sw_${Date.now()}`,
      botId: botFix.id,
      conversationId: wtMember.conversationId,
      taskId: `sw:${swarmId}:wt`,
      tool: 'bash',
      capability: 'shell.dangerous',
      args: {},
      reason: 'test',
      status: 'pending',
      createdAt: Date.now(),
    });
    const enrichedAp = platform.approvals.listApprovals('pending').find((a) => a.conversationId === wtMember.conversationId);
    assert.equal(enrichedAp?.source?.kind, 'swarm');
    assert.equal(enrichedAp?.source?.id, `${swarmId}:wt`);

    // F11: killMember on a working member aborts and marks it killed directly without force.
    platform.db.db.prepare("UPDATE swarm_members SET state = 'working' WHERE swarm_id = ? AND name = 'wt'").run(swarmId);
    const killRes = await platform.swarms.killMember({ swarmId, name: 'wt' });
    assert.equal(killRes.ok, true);
    assert.equal(platform.swarms.getSwarm(swarmId)!.members.find((m) => m.name === 'wt')?.state, 'killed');

    // F9: decision card returns 409 on terminal swarm.
    const dmConv = await platform.harnessInstance.conversation(conversationIdOf(dmFix), ctx);
    const cardEntry = await (await dmConv!.submit({
      type: 'write',
      entry: {
        kind: 'app.work-progress',
        data: { workId: `swarm:${swarmId}`, kind: 'decision', text: 'stale', options: [{ id: 'resume_reset', label: 'go' }], at: Date.now() },
      },
    }, ctx)).wait(ctx);
    const progressId = String((cardEntry as any).entry);
    platform.db.insertWorkDecision({ progressId, workId: `swarm:${swarmId}`, parentConversationId: dmFix, askerConversationId: dmFix, createdAt: Date.now() });
    await platform.swarms.closeSwarm({ swarmId, outcome: 'completed' });
    const ans = await platform.answerWorkDecision({ workId: `swarm:${swarmId}`, progressId, optionId: 'resume_reset' });
    assert.equal(ans.status, 409);

    // F9: WorkDecisions rolls back answer when onSwarmDecision returns ok: false.
    const { WorkDecisions } = await import('../src/runtime/work-decisions.js');
    const rollbackEntry = await (await dmConv!.submit({
      type: 'write',
      entry: {
        kind: 'app.work-progress',
        data: { workId: 'swarm:sw_rb', kind: 'decision', text: 'rb', options: [{ id: 'resume_reset', label: 'go' }], at: Date.now() },
      },
    }, ctx)).wait(ctx);
    const rbId = String((rollbackEntry as any).entry);
    platform.db.insertWorkDecision({ progressId: rbId, workId: 'swarm:sw_rb', parentConversationId: dmFix, askerConversationId: dmFix, createdAt: Date.now() });
    const wd = new WorkDecisions({
      db: platform.db,
      events: platform.events,
      harness: () => platform.harnessInstance,
      entryOf: async (conv, eid) => {
        const page = await conv.entries({ order: 'descending' }, 50, undefined, ctx);
        return page.items.find((e) => String(e.id) === eid);
      },
      swarmStatusOf: () => 'running',
      onSwarmDecision: async () => ({ ok: false, error: 'budget exhausted' }),
    });
    const rbRes = await wd.answerWorkDecision({ workId: 'swarm:sw_rb', progressId: rbId, optionId: 'resume_reset' });
    assert.equal(rbRes.status, 409);
    assert.equal(rbRes.body.error, 'budget exhausted');
    assert.equal(platform.db.getWorkDecision(rbId)?.answer, undefined);
  }
});

test('G1/G2/G3/G8(F13)/G9: registry installs swarm-worker, local env preserved, tool pause/close safe, conflict caught, terminal guards enforced', async () => {
  const { SWARM_WORKER_EXTENSION } = await import('../src/runtime/threads/extensions.js');
  const { formatSwarmTaskId } = await import('../src/runtime/session-kind.js');
  const { resolveConversationEnvId } = await import('../src/runtime/conversation-env.js');
  const { upsertEnvironment } = await import('../src/domain/environments.js');
  const { createSwarmPlugin } = await import('../src/plugins/swarm.js');
  const { BotDb } = await import('../src/db.js');
  const { SwarmService } = await import('../src/runtime/swarm/service.js');
  const { enqueueOrCoalesceSwarmWakeTx, getSwarmWakeRow, listQueuedSwarmWakes, markSwarmWakeRunning } = await import('../src/db/swarms.js');

  // G1: platform registry installs swarm-worker and resolves its 3 tools for a Swarm member session.
  const registry = (platform as any).registry;
  const snap = registry.snapshot();
  const workerExt = snap.extension(SWARM_WORKER_EXTENSION);
  assert.ok(workerExt, 'platform registry must install swarm-worker extension');
  const memberExts = platform.threadService.extensionsForThread(nativeBot, {
    kind: 'task',
    taskId: formatSwarmTaskId('sw_g1', 'worker'),
  });
  assert.equal(memberExts.some((e) => e.name === SWARM_WORKER_EXTENSION), true);
  assert.equal(memberExts.some((e) => e.name === 'swarm'), false);
  const allToolNames = new Set<string>();
  for (const ext of memberExts) {
    const installed = snap.extension(ext.name);
    if (!installed) continue;
    for (const tool of installed.tools ?? []) allToolNames.add(tool.name);
  }
  assert.ok(workerExt.tools && workerExt.tools.length === 4);
  for (const toolName of ['swarm', 'swarm_post', 'swarm_read', 'swarm_status']) {
    assert.equal(allToolNames.has(toolName), true, `resolved member tools must include ${toolName}`);
  }

  // G3: swarm uses platform resolveConversationEnvId(thread.env, bot.defaultEnv); legacy explicit envId is ignored.
  upsertEnvironment({
    id: 'remote-def-g3',
    name: 'RemoteDefaultG3',
    description: '',
    host: '127.0.0.1',
    port: 22,
    user: 'ubuntu',
    cwd: '/srv/default',
    enabled: true,
    readOnly: false,
  });
  const remoteBot = platform.store.createBot({
    name: 'SwarmRemoteDef',
    model: primaryModel,
    defaultEnv: 'remote-def-g3',
  });
  const remoteDm = String((await platform.ensureDmThread(remoteBot.id)).id);
  const remoteSwarmRes = await platform.swarms.createSwarm({
    botId: remoteBot.id,
    conversationId: remoteDm,
    goal: 'inherits bot defaultEnv and ignores legacy envId',
    ...({ envId: 'local' } as Record<string, unknown>),
  });
  assert.equal(remoteSwarmRes.ok, true);
  if (!remoteSwarmRes.ok) return;
  assert.equal(remoteSwarmRes.swarm.envId, 'remote-def-g3');
  const g3SwarmId = remoteSwarmRes.swarm.id;
  const remoteAdd = await platform.swarms.addMembers({ swarmId: g3SwarmId, name: 'loc', brief: 'inherit remote default' });
  assert.equal(remoteAdd.ok, true, remoteAdd.message);
  const locThread = await platform.harnessInstance.snapshot(AppThread, conversationIdOf(remoteAdd.members![0]!.conversationId), ctx);
  assert.equal(locThread?.env, 'remote-def-g3');
  assert.equal(resolveConversationEnvId(locThread?.env, remoteBot.defaultEnv), 'remote-def-g3');

  // Coordinator thread env beats bot.defaultEnv and still ignores legacy explicit envId.
  const threadLocalBot = platform.store.createBot({
    name: 'SwarmThreadEnvWins',
    model: primaryModel,
    defaultEnv: 'remote-def-g3',
  });
  const threadLocalDm = String((await platform.ensureDmThread(threadLocalBot.id)).id);
  await platform.harnessInstance.commit(async (tx) => {
    const doc = await tx.doc(AppThread, conversationIdOf(threadLocalDm));
    doc.env = 'local';
  }, ctx);
  const threadLocalRes = await platform.swarms.createSwarm({
    botId: threadLocalBot.id,
    conversationId: threadLocalDm,
    goal: 'thread env beats bot defaultEnv',
    ...({ envId: 'remote-def-g3' } as Record<string, unknown>),
  });
  assert.equal(threadLocalRes.ok, true);
  if (!threadLocalRes.ok) return;
  assert.equal(threadLocalRes.swarm.envId, 'local');
  const threadLocalAdd = await platform.swarms.addMembers({ swarmId: threadLocalRes.swarm.id, name: 'loc2', brief: 'inherit thread local' });
  assert.equal(threadLocalAdd.ok, true, threadLocalAdd.message);
  const loc2Thread = await platform.harnessInstance.snapshot(AppThread, conversationIdOf(threadLocalAdd.members![0]!.conversationId), ctx);
  assert.equal(loc2Thread?.env, 'local');

  // G8 (F13): createSwarm conflict path both normally and when bypassing pre-check to hit UNIQUE constraint catch.
  const normalConflict = await platform.swarms.createSwarm({
    botId: remoteBot.id,
    conversationId: remoteDm,
    goal: 'duplicate swarm',
  });
  assert.equal(normalConflict.ok, false);
  if (!normalConflict.ok) assert.equal(normalConflict.code, 'conflict');

  const raceDb = new BotDb(path.join(data, 'f13-race.db'));
  try {
    const rawSql = raceDb.db;
    const proxySql = new Proxy(rawSql, {
      get(target, prop) {
        if (prop === 'prepare') {
          return (query: string) => {
            if (query.includes("status IN ('active', 'paused', 'closing')")) {
              return { get: () => undefined };
            }
            return target.prepare(query);
          };
        }
        const val = Reflect.get(target, prop, target);
        return typeof val === 'function' ? val.bind(target) : val;
      },
    });
    const fakeRaceService = new SwarmService({
      db: { db: proxySql } as any,
      store: platform.store,
      events: platform.events,
      harness: () => platform.harnessInstance,
      threads: () => platform.threadService,
      isBotDm: async () => true,
    });
    const firstRace = await fakeRaceService.createSwarm({ botId: remoteBot.id, conversationId: '999991', goal: 'first' });
    assert.equal(firstRace.ok, true);
    const secondRace = await fakeRaceService.createSwarm({ botId: remoteBot.id, conversationId: '999991', goal: 'second' });
    assert.equal(secondRace.ok, false);
    if (!secondRace.ok) assert.equal(secondRace.code, 'conflict');
  } finally {
    raceDb.close();
  }

  // G2: coordinator `swarm` tool pause/close does not cancel its own running wake.
  const coordWake = enqueueOrCoalesceSwarmWakeTx(platform.db.db, {
    id: 'wk_g2_tool_c',
    swarmId: g3SwarmId,
    memberName: 'coordinator',
    fromSeq: 1,
    toSeq: 1,
    now: Date.now(),
  }).wake;
  markSwarmWakeRunning(platform.db.db, coordWake.id, Date.now());
  const swarmExt = createSwarmPlugin((platform as any).services);
  const swarmTool = swarmExt.tools!.find((t: any) => t.name === 'swarm')!;
  const toolApi = {
    conversationId: conversationIdOf(remoteDm),
    snapshot: async (doc: unknown, id: unknown) => platform.harnessInstance.snapshot(doc as any, id as any, ctx),
  };
  const pauseOut = await (swarmTool as any).execute({ action: 'pause', reason: 'self pause' }, toolApi, ctx);
  assert.equal(Boolean(pauseOut.isError), false);
  assert.equal(getSwarmWakeRow(platform.db.db, coordWake.id)?.status, 'running');

  // G9: paused swarm rejects switchMemberModel({ wake: true }).
  const pausedWakeSwitch = await platform.swarms.switchMemberModel({
    swarmId: g3SwarmId,
    name: 'loc',
    model: 'test-catalog-levels',
    wake: true,
  });
  assert.equal(pausedWakeSwitch.ok, false);
  assert.equal(listQueuedSwarmWakes(platform.db.db, g3SwarmId).length, 0);

  const closeOut = await (swarmTool as any).execute({ action: 'close', outcome: 'completed', summary: 'done' }, toolApi, ctx);
  assert.equal(Boolean(closeOut.isError), false);
  assert.equal(getSwarmWakeRow(platform.db.db, coordWake.id)?.status, 'running');

  // G9: completed swarm rejects switchMemberModel (with or without wake) and updateOverview.
  const msgCountBefore = platform.swarms.listMessages(g3SwarmId).length;
  const closedSwitch = await platform.swarms.switchMemberModel({
    swarmId: g3SwarmId,
    name: 'loc',
    model: 'test-catalog-levels',
    wake: true,
  });
  assert.equal(closedSwitch.ok, false);
  const closedOverview = platform.swarms.updateOverview({
    swarmId: g3SwarmId,
    summary: 'should be blocked',
    groups: [],
  });
  assert.equal(closedOverview.ok, false);
  assert.equal(platform.swarms.listMessages(g3SwarmId).length, msgCountBefore);
  assert.equal(listQueuedSwarmWakes(platform.db.db, g3SwarmId).length, 0);
  assert.equal(platform.swarms.getSwarm(g3SwarmId)?.overview?.summary, undefined);
  assert.equal(platform.swarms.getSwarm(g3SwarmId)?.overview?.closeSummary, 'done');
});

test('P2: addMembers rejects fractional n below 1 at maxMembers cap, and updateOverview preserves summary when omitted', async () => {
  const bot = platform.store.createBot({ name: 'SwarmP2CapBot', model: primaryModel });
  const convId = String((await platform.ensureDmThread(bot.id)).id);
  const created = await platform.swarms.createSwarm({
    botId: bot.id,
    conversationId: convId,
    title: 'CapTest',
    goal: 'Test fractional n and overview summary fallback',
    maxMembers: 1,
    skipKickoff: true,
  });
  assert.equal(created.ok, true);
  if (!created.ok) return;
  const swId = created.swarm.id;

  const first = await platform.swarms.addMembers({ swarmId: swId, name: 'm1', brief: 'one' });
  assert.equal(first.ok, true);
  const frac = await platform.swarms.addMembers({ swarmId: swId, name: 'm2', brief: 'frac', n: 0.5 });
  assert.equal(frac.ok, false);

  const ov1 = platform.swarms.updateOverview({ swarmId: swId, summary: 'Keep me' });
  assert.equal(ov1.ok, true);
  const ov2 = platform.swarms.updateOverview({
    swarmId: swId,
    groups: [{ id: 'g1', title: 'Group 1', status: 'in_progress' }],
  });
  assert.equal(ov2.ok, true);
  assert.equal(ov2.swarm?.overview?.summary, 'Keep me');
  assert.equal(ov2.swarm?.overview?.groups.length, 1);

  const closed = await platform.swarms.closeSwarm({ swarmId: swId, outcome: 'completed' });
  assert.equal(closed.ok, true);
  assert.equal(closed.swarm?.overview?.summary, 'Keep me');
  assert.equal(closed.swarm?.overview?.groups.length, 1);
  assert.equal(closed.swarm?.overview?.groups.filter((g) => g.status === 'done').length, 1);
});

test('closeSwarm normalizes overview.groups, emits updated event, and legacy terminal rows read normalized', async () => {
  const { getSwarmRow, updateSwarmOverviewRow, updateSwarmStatusRow } = await import('../src/db/swarms.js');
  const bot = platform.store.createBot({ name: 'SwarmOverviewCloseBot', model: primaryModel });
  const convId = String((await platform.ensureDmThread(bot.id)).id);

  // 1) completed: pending / in_progress / blocked all become done, persisted in DB, and SSE updated emitted.
  const c1 = await platform.swarms.createSwarm({
    botId: bot.id,
    conversationId: convId,
    title: 'CloseCompleteOverview',
    goal: 'Normalize on complete',
    skipKickoff: true,
  });
  assert.equal(c1.ok, true);
  if (!c1.ok) return;
  const ov1 = platform.swarms.updateOverview({
    swarmId: c1.swarm.id,
    summary: 'Complete summary',
    groups: [
      { id: 'g1', title: 'Group 1', status: 'in_progress', members: ['dev'], note: 'coding' },
      { id: 'g2', title: 'Group 2', status: 'pending', members: ['qa'], note: 'waiting' },
      { id: 'g3', title: 'Group 3', status: 'blocked', note: 'env' },
    ],
  });
  assert.equal(ov1.ok, true);

  const events1: Array<{ kind: string; swarm: { status: string; overview?: { summary?: string; groups: Array<{ status: string }> } } }> = [];
  const off1 = platform.events.subscribe((ev) => {
    if (ev.type === 'swarm') {
      const data = ev.data as { swarmId?: string; kind: string; swarm: { status: string; overview?: { summary?: string; groups: Array<{ status: string }> } } };
      if (data.swarmId === c1.swarm.id) events1.push({ kind: data.kind, swarm: data.swarm });
    }
  });
  let closed1;
  try {
    closed1 = await platform.swarms.closeSwarm({ swarmId: c1.swarm.id, outcome: 'completed' });
  } finally {
    off1();
  }
  assert.equal(closed1.ok, true);
  assert.equal(closed1.swarm?.overview?.summary, 'Complete summary');
  assert.equal(closed1.swarm?.overview?.updatedAt, closed1.swarm?.closedAt);
  assert.deepEqual(closed1.swarm?.overview?.groups, [
    { id: 'g1', title: 'Group 1', status: 'done', members: ['dev'], note: 'coding' },
    { id: 'g2', title: 'Group 2', status: 'done', members: ['qa'], note: 'waiting' },
    { id: 'g3', title: 'Group 3', status: 'done', note: 'env' },
  ]);
  const dbRow1 = getSwarmRow(platform.db.db, c1.swarm.id);
  assert.ok(dbRow1?.overview?.groups.every((g) => g.status === 'done'));
  assert.equal(dbRow1?.overview?.updatedAt, closed1.swarm?.closedAt);
  const updatedEvent1 = events1.find((e) => e.kind === 'updated');
  assert.ok(updatedEvent1);
  assert.equal(updatedEvent1.swarm.status, 'completed');
  assert.ok(updatedEvent1.swarm.overview?.groups.every((g) => g.status === 'done'));

  // 2) cancelled: in_progress -> pending, blocked/pending/done preserved, summary preserved.
  const c2 = await platform.swarms.createSwarm({
    botId: bot.id,
    conversationId: convId,
    title: 'CloseCancelOverview',
    goal: 'Normalize on cancel',
    skipKickoff: true,
  });
  assert.equal(c2.ok, true);
  if (!c2.ok) return;
  platform.swarms.updateOverview({
    swarmId: c2.swarm.id,
    summary: 'Cancel summary',
    groups: [
      { id: 'g1', title: 'In Progress', status: 'in_progress', members: ['dev'], note: 'half' },
      { id: 'g2', title: 'Blocked', status: 'blocked', note: 'dep' },
      { id: 'g3', title: 'Pending', status: 'pending' },
      { id: 'g4', title: 'Done', status: 'done' },
    ],
  });
  const events2: Array<{ kind: string; swarm: { status: string; overview?: { groups: Array<{ status: string }> } } }> = [];
  const off2 = platform.events.subscribe((ev) => {
    if (ev.type === 'swarm') {
      const data = ev.data as { swarmId?: string; kind: string; swarm: { status: string; overview?: { groups: Array<{ status: string }> } } };
      if (data.swarmId === c2.swarm.id) events2.push({ kind: data.kind, swarm: data.swarm });
    }
  });
  let closed2;
  try {
    closed2 = await platform.swarms.closeSwarm({ swarmId: c2.swarm.id, outcome: 'cancelled' });
  } finally {
    off2();
  }
  assert.equal(closed2.ok, true);
  assert.equal(closed2.swarm?.overview?.summary, 'Cancel summary');
  assert.equal(closed2.swarm?.overview?.updatedAt, closed2.swarm?.closedAt);
  assert.deepEqual(closed2.swarm?.overview?.groups, [
    { id: 'g1', title: 'In Progress', status: 'pending', members: ['dev'], note: 'half' },
    { id: 'g2', title: 'Blocked', status: 'blocked', note: 'dep' },
    { id: 'g3', title: 'Pending', status: 'pending' },
    { id: 'g4', title: 'Done', status: 'done' },
  ]);
  const dbRow2 = getSwarmRow(platform.db.db, c2.swarm.id);
  assert.equal(dbRow2?.overview?.groups.some((g) => g.status === 'in_progress'), false);
  const updatedEvent2 = events2.find((e) => e.kind === 'updated');
  assert.ok(updatedEvent2);
  assert.equal(updatedEvent2.swarm.status, 'cancelled');
  assert.equal(updatedEvent2.swarm.overview?.groups.some((g) => g.status === 'in_progress'), false);

  // 3) summary-only overview (empty groups) keeps summary and original updatedAt untouched.
  const c3 = await platform.swarms.createSwarm({
    botId: bot.id,
    conversationId: convId,
    title: 'SummaryOnlyClose',
    goal: 'Keep summary without groups',
    skipKickoff: true,
  });
  assert.equal(c3.ok, true);
  if (!c3.ok) return;
  const ov3 = platform.swarms.updateOverview({ swarmId: c3.swarm.id, summary: 'Only summary' });
  const ov3At = ov3.swarm?.overview?.updatedAt;
  const closed3 = await platform.swarms.closeSwarm({ swarmId: c3.swarm.id, outcome: 'completed' });
  assert.equal(closed3.ok, true);
  assert.equal(closed3.swarm?.overview?.summary, 'Only summary');
  assert.deepEqual(closed3.swarm?.overview?.groups, []);
  assert.equal(closed3.swarm?.overview?.updatedAt, ov3At);

  // 4) legacy un-normalized terminal rows read normalized via getSwarm and listSwarms.
  const c4 = await platform.swarms.createSwarm({
    botId: bot.id,
    conversationId: convId,
    title: 'LegacyReadComplete',
    goal: 'Read legacy completed row',
    skipKickoff: true,
  });
  assert.equal(c4.ok, true);
  if (!c4.ok) return;
  updateSwarmOverviewRow(
    platform.db.db,
    c4.swarm.id,
    { summary: 'Old', groups: [{ id: 'g1', title: 'Legacy G1', status: 'in_progress' }], updatedAt: 1000 },
    1000,
  );
  updateSwarmStatusRow(platform.db.db, c4.swarm.id, { status: 'completed', closedAt: 2000, now: 2000 });
  assert.equal(getSwarmRow(platform.db.db, c4.swarm.id)?.overview?.groups[0]?.status, 'in_progress');
  assert.equal(platform.swarms.getSwarm(c4.swarm.id)?.overview?.groups[0]?.status, 'done');
  assert.equal(platform.swarms.listSwarms({ conversationId: convId }).find((s) => s.id === c4.swarm.id)?.overview?.groups[0]?.status, 'done');
});

test('closeSwarm re-reads latest overview after awaits so concurrent updates are preserved and normalized', async () => {
  const { SwarmService } = await import('../src/runtime/swarm/service.js');
  const { getSwarmRow } = await import('../src/db/swarms.js');
  const bot = platform.store.createBot({ name: 'SwarmCloseRaceBot', model: primaryModel });
  const convId = String((await platform.ensureDmThread(bot.id)).id);
  const created = await platform.swarms.createSwarm({
    botId: bot.id,
    conversationId: convId,
    title: 'CloseRace',
    goal: 'Do not clobber concurrent overview updates',
    skipKickoff: true,
  });
  assert.equal(created.ok, true);
  if (!created.ok) return;

  const added = await platform.swarms.addMembers({ swarmId: created.swarm.id, name: 'dev', brief: 'work' });
  assert.equal(added.ok, true);
  platform.swarms.updateOverview({
    swarmId: created.swarm.id,
    summary: 'Stale summary',
    groups: [{ id: 'g1', title: 'Initial', status: 'in_progress', members: ['dev'] }],
  });

  const racingService = new SwarmService({
    db: platform.db,
    store: platform.store,
    events: platform.events,
    models: platform.models,
    harness: () => platform.harnessInstance,
    threads: () => platform.threadService,
    disableStallMonitor: true,
    stopBackgroundJobsForConversation: async () => {
      // Simulate a concurrent overview write already in DB while closeSwarm awaits member cleanup.
      const { updateSwarmOverviewRow } = await import('../src/db/swarms.js');
      const now = Date.now();
      updateSwarmOverviewRow(
        platform.db.db,
        created.swarm.id,
        {
          summary: 'Concurrent summary',
          groups: [
            { id: 'g1', title: 'Initial', status: 'done', members: ['dev'] },
            { id: 'g2', title: 'Followup', status: 'in_progress', members: ['dev'] },
          ],
          updatedAt: now,
        },
        now,
      );
    },
  });
  try {
    const closed = await racingService.closeSwarm({ swarmId: created.swarm.id, outcome: 'completed' });
    assert.equal(closed.ok, true);
    assert.equal(closed.swarm?.overview?.summary, 'Concurrent summary');
    assert.deepEqual(closed.swarm?.overview?.groups, [
      { id: 'g1', title: 'Initial', status: 'done', members: ['dev'] },
      { id: 'g2', title: 'Followup', status: 'done', members: ['dev'] },
    ]);
    const dbRow = getSwarmRow(platform.db.db, created.swarm.id);
    assert.equal(dbRow?.overview?.summary, 'Concurrent summary');
    assert.deepEqual(dbRow?.overview?.groups, [
      { id: 'g1', title: 'Initial', status: 'done', members: ['dev'] },
      { id: 'g2', title: 'Followup', status: 'done', members: ['dev'] },
    ]);
  } finally {
    racingService.stop();
  }
});

test('#930 concurrent closeSwarm calls cannot overwrite each other across cleanup awaits', async () => {
  const { SwarmService } = await import('../src/runtime/swarm/service.js');
  const { getSwarmRow } = await import('../src/db/swarms.js');
  const bot = platform.store.createBot({ name: 'SwarmCloseConcurrentBot', model: primaryModel });
  const convId = String((await platform.ensureDmThread(bot.id)).id);
  const created = await platform.swarms.createSwarm({
    botId: bot.id,
    conversationId: convId,
    title: 'CloseConcurrent',
    goal: 'Only one close may win across awaits',
    skipKickoff: true,
  });
  assert.equal(created.ok, true);
  if (!created.ok) return;
  const added = await platform.swarms.addMembers({ swarmId: created.swarm.id, name: 'dev', brief: 'work' });
  assert.equal(added.ok, true);

  let releaseCleanup!: () => void;
  let cleanupStarted!: () => void;
  const cleanupEntered = new Promise<void>((resolve) => {
    cleanupStarted = resolve;
  });
  const cleanupGate = new Promise<void>((resolve) => {
    releaseCleanup = resolve;
  });
  const service = new SwarmService({
    db: platform.db,
    store: platform.store,
    events: platform.events,
    models: platform.models,
    harness: () => platform.harnessInstance,
    threads: () => platform.threadService,
    disableStallMonitor: true,
    stopBackgroundJobsForConversation: async () => {
      cleanupStarted();
      await cleanupGate;
    },
  });
  try {
    const firstPromise = service.closeSwarm({ swarmId: created.swarm.id, outcome: 'completed', summary: 'first' });
    await cleanupEntered;
    // Second close arrives while the first is suspended inside member cleanup.
    const second = await service.closeSwarm({ swarmId: created.swarm.id, outcome: 'cancelled', summary: 'second' });
    assert.equal(second.ok, false);
    assert.match(second.message, /正在收口|此前已/);
    releaseCleanup();
    const first = await firstPromise;
    assert.equal(first.ok, true);
    assert.equal(first.swarm?.status, 'completed');
    const row = getSwarmRow(platform.db.db, created.swarm.id);
    assert.equal(row?.status, 'completed');
    const closeMessages = platform.swarms
      .listMessages(created.swarm.id, { limit: 200 })
      .filter(
        (m) =>
          m.author === 'system' &&
          (m.body.startsWith('Swarm已收口完成') || m.body.startsWith('Swarm已取消')),
      );
    assert.equal(closeMessages.length, 1);
    assert.match(closeMessages[0]!.body, /收口完成：first/);
    const third = await service.closeSwarm({ swarmId: created.swarm.id, outcome: 'cancelled' });
    assert.equal(third.ok, false);
    assert.match(third.message, /此前已/);
  } finally {
    releaseCleanup();
    service.stop();
  }
});

test('closeSwarm persists closeSummary into overview with and without prior overview', async () => {
  const { getSwarmRow } = await import('../src/db/swarms.js');
  const bot = platform.store.createBot({ name: 'SwarmCloseSummaryBot', model: primaryModel });
  const convId = String((await platform.ensureDmThread(bot.id)).id);

  // Case A: prior overview exists -> preserve overview.summary and record closeSummary.
  const first = await platform.swarms.createSwarm({
    botId: bot.id,
    conversationId: convId,
    title: 'CloseSummaryA',
    goal: 'Keep initial overview summary and persist final close summary',
    skipKickoff: true,
  });
  assert.equal(first.ok, true);
  if (!first.ok) return;
  platform.swarms.updateOverview({
    swarmId: first.swarm.id,
    summary: 'Initial kickoff summary',
    groups: [{ id: 'g1', title: 'Phase 1', status: 'in_progress' }],
  });
  const closedA = await platform.swarms.closeSwarm({
    swarmId: first.swarm.id,
    outcome: 'completed',
    summary: 'Final measured conclusion: 573 tests.',
  });
  assert.equal(closedA.ok, true);
  const rowA = getSwarmRow(platform.db.db, first.swarm.id);
  assert.equal(rowA?.overview?.summary, 'Initial kickoff summary');
  assert.equal(rowA?.overview?.closeSummary, 'Final measured conclusion: 573 tests.');
  assert.equal(rowA?.overview?.groups[0]?.status, 'done');

  // Case B: no prior overview -> still creates overview JSON carrying closeSummary.
  const second = await platform.swarms.createSwarm({
    botId: bot.id,
    conversationId: convId,
    title: 'CloseSummaryB',
    goal: 'Close summary without prior overview',
    skipKickoff: true,
  });
  assert.equal(second.ok, true);
  if (!second.ok) return;
  const closedB = await platform.swarms.closeSwarm({
    swarmId: second.swarm.id,
    outcome: 'cancelled',
    summary: 'Cancelled by user request.',
  });
  assert.equal(closedB.ok, true);
  const rowB = getSwarmRow(platform.db.db, second.swarm.id);
  assert.equal(rowB?.overview?.closeSummary, 'Cancelled by user request.');
  assert.deepEqual(rowB?.overview?.groups, []);

  // Case C: exactly 1000 code points (multibyte emoji) -> stored verbatim without ellipsis.
  const exactSummary = '🎉'.repeat(1000);
  const third = await platform.swarms.createSwarm({
    botId: bot.id,
    conversationId: convId,
    title: 'CloseSummaryExact1000',
    goal: 'Verify exact 1000 code points do not truncate',
    skipKickoff: true,
  });
  assert.equal(third.ok, true);
  if (!third.ok) return;
  const closedC = await platform.swarms.closeSwarm({
    swarmId: third.swarm.id,
    outcome: 'completed',
    summary: exactSummary,
  });
  assert.equal(closedC.ok, true);
  const rowC = getSwarmRow(platform.db.db, third.swarm.id);
  assert.equal(rowC?.overview?.closeSummary, exactSummary);
  assert.equal(rowC?.overview?.closeSummary?.endsWith('…'), false);

  // Case D: 1005 code points crossing boundary with surrogate-pair emoji -> truncated to 1000 + '…' without lone surrogates.
  const overSummary = '甲'.repeat(999) + '🚀'.repeat(6);
  const fourth = await platform.swarms.createSwarm({
    botId: bot.id,
    conversationId: convId,
    title: 'CloseSummaryTruncate',
    goal: 'Verify >1000 code points truncate safely with ellipsis',
    skipKickoff: true,
  });
  assert.equal(fourth.ok, true);
  if (!fourth.ok) return;
  const closedD = await platform.swarms.closeSwarm({
    swarmId: fourth.swarm.id,
    outcome: 'completed',
    summary: overSummary,
  });
  assert.equal(closedD.ok, true);
  const rowD = getSwarmRow(platform.db.db, fourth.swarm.id);
  assert.equal(rowD?.overview?.closeSummary, Array.from(overSummary).slice(0, 1000).join('') + '…');
  assert.equal(Array.from(rowD?.overview?.closeSummary ?? '').length, 1001);
  assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(rowD?.overview?.closeSummary ?? ''), false);

  // Case E: whitespace-only summary without prior overview -> does not create overview.
  const fifth = await platform.swarms.createSwarm({
    botId: bot.id,
    conversationId: convId,
    title: 'CloseSummaryEmptyNoOverview',
    goal: 'Verify empty summary does not create overview',
    skipKickoff: true,
  });
  assert.equal(fifth.ok, true);
  if (!fifth.ok) return;
  const closedE = await platform.swarms.closeSwarm({
    swarmId: fifth.swarm.id,
    outcome: 'completed',
    summary: '   ',
  });
  assert.equal(closedE.ok, true);
  const rowE = getSwarmRow(platform.db.db, fifth.swarm.id);
  assert.equal(rowE?.overview, undefined);

  // Case F: whitespace-only summary with prior overview -> preserves summary, does not set closeSummary.
  const sixth = await platform.swarms.createSwarm({
    botId: bot.id,
    conversationId: convId,
    title: 'CloseSummaryEmptyWithOverview',
    goal: 'Verify empty summary does not overwrite overview',
    skipKickoff: true,
  });
  assert.equal(sixth.ok, true);
  if (!sixth.ok) return;
  platform.swarms.updateOverview({
    swarmId: sixth.swarm.id,
    summary: 'Existing summary',
    groups: [{ id: 'g1', title: 'Phase 1', status: 'in_progress' }],
  });
  const closedF = await platform.swarms.closeSwarm({
    swarmId: sixth.swarm.id,
    outcome: 'completed',
    summary: '   ',
  });
  assert.equal(closedF.ok, true);
  const rowF = getSwarmRow(platform.db.db, sixth.swarm.id);
  assert.equal(rowF?.overview?.summary, 'Existing summary');
  assert.equal(rowF?.overview?.closeSummary, undefined);
});

test('swarm hierarchy: scoped L1->L2 spawn, maxDepth & maxChildrenPerMember caps, parent-aware brief/fallback, subtree kill, cascade kill', async () => {
  const { runSwarmMemberManagementTool } = await import('../src/runtime/swarm/tool-actions.js');
  const bot = platform.store.createBot({ name: 'SwarmHierarchyBot', model: primaryModel });
  const convId = String((await platform.ensureDmThread(bot.id)).id);
  const created = await platform.swarms.createSwarm({
    botId: bot.id,
    conversationId: convId,
    title: 'Hierarchy',
    goal: 'Test 2-level worker splitting',
    maxDepth: 2,
    maxChildrenPerMember: 2,
    maxMembers: 10,
    skipKickoff: true,
  });
  assert.equal(created.ok, true);
  if (!created.ok) return;
  const swId = created.swarm.id;

  const l1a = await platform.swarms.addMembers({ swarmId: swId, name: 'lead-a', brief: 'Own area A' });
  const l1b = await platform.swarms.addMembers({ swarmId: swId, name: 'peer-b', brief: 'Own area B' });
  assert.equal(l1a.ok && l1b.ok, true);
  const leadA = l1a.members![0]!;
  const peerB = l1b.members![0]!;
  assert.equal(leadA.depth, 1);
  assert.equal(leadA.parentName, '');

  const spawn1 = await runSwarmMemberManagementTool(
    platform.swarms,
    { botId: bot.id, conversationId: leadA.conversationId },
    { action: 'add', name: 'sub-a1', brief: 'Check sub A1' },
  );
  assert.equal(Boolean(spawn1.isError), false, spawn1.text);
  const spawn2 = await runSwarmMemberManagementTool(
    platform.swarms,
    { botId: bot.id, conversationId: leadA.conversationId },
    { action: 'add', name: 'sub-a2', brief: 'Check sub A2' },
  );
  assert.equal(Boolean(spawn2.isError), false, spawn2.text);

  const subA1 = platform.swarms.getSwarm(swId)!.members.find((m) => m.name === 'sub-a1')!;
  assert.equal(subA1.parentName, 'lead-a');
  assert.equal(subA1.depth, 2);

  const briefMsg = platform.swarms
    .listMessages(swId)
    .find((m) => m.kind === 'brief' && m.mentions.includes('sub-a1'));
  assert.equal(briefMsg?.author, 'lead-a');

  await platform.swarms.router.autoPostFallbackReply(swId, 'sub-a1', 'Sub A1 result.');
  const fallbackMsg = platform.swarms
    .listMessages(swId)
    .find((m) => m.author === 'sub-a1' && m.body.includes('[自动代发]'));
  assert.ok(fallbackMsg);
  assert.deepEqual(fallbackMsg!.mentions, ['lead-a']);
  assert.match(fallbackMsg!.body, /^@lead-a \[自动代发\]/);

  const spawn3 = await runSwarmMemberManagementTool(
    platform.swarms,
    { botId: bot.id, conversationId: leadA.conversationId },
    { action: 'add', name: 'sub-a3', brief: 'Over per-member cap' },
  );
  assert.equal(spawn3.isError, true);
  assert.match(spawn3.text, /单成员下级上限/);

  const spawnL3 = await runSwarmMemberManagementTool(
    platform.swarms,
    { botId: bot.id, conversationId: subA1.conversationId },
    { action: 'add', name: 'sub-l3', brief: 'Too deep' },
  );
  assert.equal(spawnL3.isError, true);
  assert.match(spawnL3.text, /最大分裂层级/);

  for (const forbidden of [
    { action: 'pause' },
    { action: 'close' },
    { action: 'overview', summary: 'hack' },
    { action: 'create', goal: 'nested' },
  ]) {
    const r = await runSwarmMemberManagementTool(
      platform.swarms,
      { botId: bot.id, conversationId: leadA.conversationId },
      forbidden,
    );
    assert.equal(r.isError, true);
  }
  const killSibling = await runSwarmMemberManagementTool(
    platform.swarms,
    { botId: bot.id, conversationId: leadA.conversationId },
    { action: 'kill', name: peerB.name },
  );
  assert.equal(killSibling.isError, true);
  assert.match(killSibling.text, /无权终止/);

  const killOwn = await runSwarmMemberManagementTool(
    platform.swarms,
    { botId: bot.id, conversationId: leadA.conversationId },
    { action: 'kill', name: 'sub-a2', reason: 'no longer needed' },
  );
  assert.equal(Boolean(killOwn.isError), false, killOwn.text);
  assert.equal(platform.swarms.getSwarm(swId)!.members.find((m) => m.name === 'sub-a2')?.state, 'killed');

  const cascade = await platform.swarms.killMember({ swarmId: swId, name: 'lead-a', reason: 'stop branch' });
  assert.equal(cascade.ok, true);
  assert.deepEqual(cascade.killedDescendants, ['sub-a1']);
  assert.match(cascade.message, /同时级联终止下级：sub-a1/);
  const cascadeMsg = platform.swarms
    .listMessages(swId)
    .filter((m) => m.author === 'system' && m.body.includes('成员 lead-a 已被终止'))
    .at(-1);
  assert.ok(cascadeMsg);
  assert.match(cascadeMsg!.body, /同时级联终止下级：sub-a1/);
  assert.match(cascadeMsg!.body, /原因：stop branch/);
  const finalMembers = platform.swarms.getSwarm(swId)!.members;
  assert.equal(finalMembers.find((m) => m.name === 'lead-a')?.state, 'killed');
  assert.equal(finalMembers.find((m) => m.name === 'sub-a1')?.state, 'killed');
  assert.notEqual(finalMembers.find((m) => m.name === 'peer-b')?.state, 'killed');
  await platform.swarms.closeSwarm({ swarmId: swId, outcome: 'completed' });
});

test('swarm concurrency: parallel addMembers respects maxChildrenPerMember and maxMembers under async delay', async () => {
  const { SwarmService } = await import('../src/runtime/swarm/service.js');
  const bot = platform.store.createBot({ name: 'SwarmRaceAddBot', model: primaryModel });
  const convId = String((await platform.ensureDmThread(bot.id)).id);
  const realHarness = platform.harnessInstance;
  let gate: Promise<void> | null = null;
  let openCalls = 0;
  const delayedHarness = new Proxy(realHarness, {
    get(target, prop, receiver) {
      if (prop === 'createConversation') {
        return async (...args: unknown[]) => {
          openCalls += 1;
          if (gate) await gate;
          else await new Promise((resolve) => setTimeout(resolve, 15));
          return await (target.createConversation as (...a: unknown[]) => Promise<unknown>)(...args);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const svc = new SwarmService({
    db: platform.db,
    store: platform.store,
    events: platform.events,
    models: platform.models,
    harness: () => delayedHarness,
    threads: () => platform.threads,
    isBotDm: (botId, cid) => platform.isBotDm(botId, cid),
    disableStallMonitor: true,
  });

  try {
    const created = await svc.createSwarm({
      botId: bot.id,
      conversationId: convId,
      title: 'Concurrency Room',
      goal: 'Enforce limits under concurrent add',
      maxDepth: 2,
      maxChildrenPerMember: 2,
      maxMembers: 4,
      skipKickoff: true,
    });
    assert.equal(created.ok, true);
    if (!created.ok) return;
    const swId = created.swarm.id;

    const lead = await svc.addMembers({ swarmId: swId, name: 'lead', brief: 'lead task' });
    assert.equal(lead.ok, true);

    // 4 concurrent child adds under maxChildrenPerMember=2 must admit at most 2.
    const childResults = await Promise.all([
      svc.addMembers({ swarmId: swId, parentName: 'lead', name: 'c1', brief: 'b1' }),
      svc.addMembers({ swarmId: swId, parentName: 'lead', name: 'c2', brief: 'b2' }),
      svc.addMembers({ swarmId: swId, parentName: 'lead', name: 'c3', brief: 'b3' }),
      svc.addMembers({ swarmId: swId, parentName: 'lead', name: 'c4', brief: 'b4' }),
    ]);
    assert.equal(childResults.filter((r) => r.ok).length, 2);
    const afterChildren = svc.getSwarm(swId)!.members.filter((m) => m.state !== 'killed');
    assert.equal(afterChildren.filter((m) => m.parentName === 'lead').length, 2);
    assert.equal(afterChildren.length, 3);

    // 3 concurrent top-level adds with only 1 remaining slot (maxMembers=4) must admit at most 1.
    const topResults = await Promise.all([
      svc.addMembers({ swarmId: swId, name: 't1', brief: 'tb1' }),
      svc.addMembers({ swarmId: swId, name: 't2', brief: 'tb2' }),
      svc.addMembers({ swarmId: swId, name: 't3', brief: 'tb3' }),
    ]);
    assert.equal(topResults.filter((r) => r.ok).length, 1);
    assert.equal(svc.getSwarm(swId)!.members.filter((m) => m.state !== 'killed').length, 4);

    // Re-check after await: if swarm transitions to paused/completed during openMemberConversation, no row is inserted.
    const bot2 = platform.store.createBot({ name: 'SwarmRacePauseBot', model: primaryModel });
    const convId2 = String((await platform.ensureDmThread(bot2.id)).id);
    const created2 = await svc.createSwarm({
      botId: bot2.id,
      conversationId: convId2,
      title: 'Pause While Adding',
      goal: 'Reject late insert after external pause',
      maxDepth: 2,
      maxMembers: 6,
      skipKickoff: true,
    });
    assert.equal(created2.ok, true);
    if (!created2.ok) return;
    const swId2 = created2.swarm.id;
    const { updateSwarmStatusRow } = await import('../src/db/swarms.js');
    let releaseGate!: () => void;
    gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const beforeOpens = openCalls;
    const pausedAddPromise = svc.addMembers({ swarmId: swId2, name: 'late', brief: 'should not land' });
    while (openCalls === beforeOpens) await Promise.resolve();
    updateSwarmStatusRow(platform.db.db, swId2, { status: 'paused', pauseReason: 'external_pause', now: Date.now() });
    releaseGate();
    gate = null;
    const pausedAdd = await pausedAddPromise;
    assert.equal(pausedAdd.ok, false);
    assert.equal(svc.getSwarm(swId2)!.members.length, 0);

    // Adding to already paused or closed swarm must fail with no new rows.
    const addWhilePaused = await svc.addMembers({ swarmId: swId2, name: 'nope', brief: 'paused' });
    assert.equal(addWhilePaused.ok, false);
    await svc.closeSwarm({ swarmId: swId2, outcome: 'completed' });
    const addWhileClosed = await svc.addMembers({ swarmId: swId2, name: 'nope2', brief: 'closed' });
    assert.equal(addWhileClosed.ok, false);
    assert.equal(svc.getSwarm(swId2)!.members.length, 0);

    await svc.closeSwarm({ swarmId: swId, outcome: 'completed' });
  } finally {
    svc.stop();
  }
});

test('P1: pause/kill/close release per-swarm lock before awaiting conversation.abort (no deadlock with pending member add)', async () => {
  const { SwarmService } = await import('../src/runtime/swarm/service.js');
  const { insertSwarmMemberRow } = await import('../src/db/swarms.js');
  const realHarness = platform.harnessInstance;

  const withTimeout = async <T>(promise: Promise<T>, label: string): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`${label} deadlocked`)), 1200);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  let seq = 0;
  const setup = async (label: string): Promise<string> => {
    const bot = platform.store.createBot({ name: `SwarmP1${label}${++seq}`, model: primaryModel });
    const dm = String((await platform.ensureDmThread(bot.id)).id);
    const created = await platform.swarms.createSwarm({
      botId: bot.id,
      conversationId: dm,
      title: `P1 ${label}`,
      goal: 'lock deadlock regression',
      skipKickoff: true,
    });
    assert.equal(created.ok, true, created.ok ? '' : created.message);
    if (!created.ok) throw new Error(created.message);
    insertSwarmMemberRow(platform.db.db, {
      swarmId: created.swarm.id,
      name: 'dev',
      botId: bot.id,
      conversationId: String(900_000_000 + seq),
      role: 'worker',
      state: 'working',
      now: Date.now(),
    });
    return created.swarm.id;
  };

  const makeService = (pendingRef: { current?: Promise<unknown> }, aborted: string[]) => {
    const harness = new Proxy(realHarness, {
      get(target, prop, receiver) {
        if (prop === 'conversation') {
          return async (cid: unknown) => {
            // A real Conversation.abort waits for the conversation scope to become idle, including in-flight tool tasks.
            // Simulate that wait on the pending member addMembers (which needs the same per-swarm mutation lock).
            return {
              abort: async () => {
                aborted.push(String(cid));
                if (pendingRef.current) await pendingRef.current;
              },
            };
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    return new SwarmService({
      db: platform.db,
      store: platform.store,
      events: platform.events,
      models: platform.models,
      harness: () => harness,
      threads: () => platform.threadService,
      isBotDm: (botId, cid) => platform.isBotDm(botId, cid),
      disableStallMonitor: true,
    });
  };

  // pauseSwarmControl must release the lock before conv.abort so a queued addMembers fails fast.
  {
    const swarmId = await setup('Pause');
    const pendingRef: { current?: Promise<unknown> } = {};
    const aborted: string[] = [];
    const svc = makeService(pendingRef, aborted);
    try {
      const control = svc.pauseSwarm(swarmId, 'user_paused');
      const pendingAdd = svc.addMembers({ swarmId, name: 'late', brief: 'must not be added after pause' });
      pendingRef.current = pendingAdd;
      const res = await withTimeout(control, 'pauseSwarmControl');
      const addRes = await withTimeout(pendingAdd, 'pending add after pause');
      assert.equal(res.ok, true);
      assert.equal(platform.swarms.getSwarm(swarmId)?.status, 'paused');
      assert.equal(addRes.ok, false);
      assert.match(addRes.message, /paused/);
      assert.equal(platform.swarms.getSwarm(swarmId)?.members.some((m) => m.name === 'late'), false);
      assert.ok(aborted.length >= 1, 'pauseSwarmControl should still call conv.abort after lock release');
    } finally {
      svc.stop();
    }
  }

  // killMemberControl must mark killed + release lock before conv.abort so a queued child add sees the dead parent.
  {
    const swarmId = await setup('Kill');
    const pendingRef: { current?: Promise<unknown> } = {};
    const aborted: string[] = [];
    const svc = makeService(pendingRef, aborted);
    try {
      const control = svc.killMember({ swarmId, name: 'dev', reason: 'stop' });
      const pendingAdd = svc.addMembers({
        swarmId,
        parentName: 'dev',
        name: 'late-child',
        brief: 'must not become an orphan after kill',
      });
      pendingRef.current = pendingAdd;
      const res = await withTimeout(control, 'killMemberControl');
      const addRes = await withTimeout(pendingAdd, 'pending add after kill');
      assert.equal(res.ok, true);
      const members = platform.swarms.getSwarm(swarmId)!.members;
      assert.equal(members.find((m) => m.name === 'dev')?.state, 'killed');
      assert.equal(addRes.ok, false);
      assert.match(addRes.message, /已被终止/);
      assert.equal(members.some((m) => m.name === 'late-child'), false);
      assert.ok(aborted.length >= 1, 'killMemberControl should still call conv.abort after lock release');
    } finally {
      svc.stop();
    }
  }

  // closeSwarmControl must finalize terminal status + release lock before conv.abort so a queued add sees closed swarm.
  {
    const swarmId = await setup('Close');
    const pendingRef: { current?: Promise<unknown> } = {};
    const aborted: string[] = [];
    const svc = makeService(pendingRef, aborted);
    try {
      const control = svc.closeSwarm({ swarmId, outcome: 'completed', summary: 'P1 close' });
      const pendingAdd = svc.addMembers({ swarmId, name: 'late', brief: 'must not be added after close' });
      pendingRef.current = pendingAdd;
      const res = await withTimeout(control, 'closeSwarmControl');
      const addRes = await withTimeout(pendingAdd, 'pending add after close');
      assert.equal(res.ok, true);
      assert.equal(platform.swarms.getSwarm(swarmId)?.status, 'completed');
      assert.equal(addRes.ok, false);
      assert.match(addRes.message, /收口|completed/);
      assert.equal(platform.swarms.getSwarm(swarmId)?.members.some((m) => m.name === 'late'), false);
      assert.ok(aborted.length >= 1, 'closeSwarmControl should still call conv.abort after lock release');
    } finally {
      svc.stop();
    }
  }
});

test('swarm concurrency: killMember racing with child addMembers never leaves live orphans', async () => {
  const { SwarmService } = await import('../src/runtime/swarm/service.js');
  const bot = platform.store.createBot({ name: 'SwarmRaceKillBot', model: primaryModel });
  const convId = String((await platform.ensureDmThread(bot.id)).id);
  const realHarness = platform.harnessInstance;
  let releaseCreate!: () => void;
  let createEntered = false;
  let createGate: Promise<void> | null = null;
  const delayedHarness = new Proxy(realHarness, {
    get(target, prop, receiver) {
      if (prop === 'createConversation') {
        return async (...args: unknown[]) => {
          createEntered = true;
          if (createGate) await createGate;
          return await (target.createConversation as (...a: unknown[]) => Promise<unknown>)(...args);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const svc = new SwarmService({
    db: platform.db,
    store: platform.store,
    events: platform.events,
    models: platform.models,
    harness: () => delayedHarness,
    threads: () => platform.threads,
    isBotDm: (botId, cid) => platform.isBotDm(botId, cid),
    disableStallMonitor: true,
  });

  try {
    const created = await svc.createSwarm({
      botId: bot.id,
      conversationId: convId,
      title: 'Kill vs Add',
      goal: 'No orphan children after parent kill',
      maxDepth: 2,
      maxChildrenPerMember: 4,
      maxMembers: 8,
      skipKickoff: true,
    });
    assert.equal(created.ok, true);
    if (!created.ok) return;
    const swId = created.swarm.id;

    // Case 1: add acquires lock first, pauses inside openMemberConversation, kill arrives concurrently.
    // Kill waits for lock, then cascades to the newly inserted child — zero live orphans.
    const parentRes = await svc.addMembers({ swarmId: swId, name: 'parent-a', brief: 'root a' });
    assert.equal(parentRes.ok, true);
    createEntered = false;
    createGate = new Promise<void>((resolve) => {
      releaseCreate = resolve;
    });
    const addPromise = svc.addMembers({ swarmId: swId, parentName: 'parent-a', name: 'child-a', brief: 'child' });
    while (!createEntered) await Promise.resolve();
    const killPromise = svc.killMember({ swarmId: swId, name: 'parent-a', reason: 'abort branch' });
    await new Promise((resolve) => setTimeout(resolve, 15));
    releaseCreate();
    createGate = null;
    const [addRes, killRes] = await Promise.all([addPromise, killPromise]);
    assert.equal(killRes.ok, true);
    assert.equal(addRes.ok, true);
    assert.deepEqual(killRes.killedDescendants, ['child-a']);
    const membersAfter1 = svc.getSwarm(swId)!.members;
    assert.equal(membersAfter1.find((m) => m.name === 'parent-a')?.state, 'killed');
    assert.equal(membersAfter1.find((m) => m.name === 'child-a')?.state, 'killed');

    // Case 2: kill acquires lock first, add arrives while kill is running -> add sees parent killed and refuses.
    const parentRes2 = await svc.addMembers({ swarmId: swId, name: 'parent-b', brief: 'root b' });
    assert.equal(parentRes2.ok, true);
    const killB = svc.killMember({ swarmId: swId, name: 'parent-b', reason: 'kill first' });
    const addB = svc.addMembers({ swarmId: swId, parentName: 'parent-b', name: 'child-b', brief: 'late child' });
    const [killResB, addResB] = await Promise.all([killB, addB]);
    assert.equal(killResB.ok, true);
    assert.equal(addResB.ok, false);
    assert.match(addResB.message, /已被终止/);
    assert.equal(svc.getSwarm(swId)!.members.find((m) => m.name === 'child-b'), undefined);

    // Case 3: external direct parent kill during openMemberConversation -> post-await recheck refuses insert.
    const parentRes3 = await svc.addMembers({ swarmId: swId, name: 'parent-c', brief: 'root c' });
    assert.equal(parentRes3.ok, true);
    const { updateSwarmMemberStateRow } = await import('../src/db/swarms.js');
    createEntered = false;
    createGate = new Promise<void>((resolve) => {
      releaseCreate = resolve;
    });
    const addCPromise = svc.addMembers({ swarmId: swId, parentName: 'parent-c', name: 'child-c', brief: 'orphan check' });
    while (!createEntered) await Promise.resolve();
    updateSwarmMemberStateRow(platform.db.db, swId, 'parent-c', {
      state: 'killed',
      activeWakeId: '',
      killedAt: Date.now(),
      now: Date.now(),
    });
    releaseCreate();
    createGate = null;
    const addCRes = await addCPromise;
    assert.equal(addCRes.ok, false);
    assert.equal(svc.getSwarm(swId)!.members.find((m) => m.name === 'child-c'), undefined);

    await svc.closeSwarm({ swarmId: swId, outcome: 'completed' });
  } finally {
    svc.stop();
  }
});

test('kill member cancels queued/running wakes, trims reason, and preserves sibling wakes', async () => {
  const {
    enqueueOrCoalesceSwarmWakeTx,
    getSwarmWakeRow,
    listQueuedSwarmWakes,
    markSwarmWakeRunning,
    updateSwarmMemberStateRow,
  } = await import('../src/db/swarms.js');
  const bot = platform.store.createBot({ name: 'SwarmKillWakeBot', model: primaryModel });
  const convId = String((await platform.ensureDmThread(bot.id)).id);
  const created = await platform.swarms.createSwarm({
    botId: bot.id,
    conversationId: convId,
    title: 'Kill Wake Settle',
    goal: 'Settle running and queued wakes when killing a child',
    maxDepth: 2,
    maxChildrenPerMember: 4,
    maxMembers: 8,
    skipKickoff: true,
  });
  assert.equal(created.ok, true);
  if (!created.ok) return;
  const swId = created.swarm.id;
  const parent = (await platform.swarms.addMembers({ swarmId: swId, name: 'parent-a', brief: 'parent task' })).members![0]!;
  const childA = (
    await platform.swarms.addMembers({ swarmId: swId, parentName: 'parent-a', name: 'child-a', brief: 'child a' })
  ).members![0]!;
  const childB = (
    await platform.swarms.addMembers({ swarmId: swId, parentName: 'parent-a', name: 'child-b', brief: 'child b' })
  ).members![0]!;
  assert.equal(parent.state, 'waiting');
  assert.equal(childA.depth, 2);
  assert.equal(childB.depth, 2);

  const now = Date.now();
  enqueueOrCoalesceSwarmWakeTx(platform.db.db, {
    id: 'wk_kill_running',
    swarmId: swId,
    memberName: 'child-a',
    fromSeq: 1,
    toSeq: 1,
    urgent: true,
    now,
  });
  assert.equal(markSwarmWakeRunning(platform.db.db, 'wk_kill_running', now), true);
  enqueueOrCoalesceSwarmWakeTx(platform.db.db, {
    id: 'wk_kill_queued',
    swarmId: swId,
    memberName: 'child-a',
    fromSeq: 2,
    toSeq: 2,
    urgent: false,
    now,
  });
  enqueueOrCoalesceSwarmWakeTx(platform.db.db, {
    id: 'wk_sibling_queued',
    swarmId: swId,
    memberName: 'child-b',
    fromSeq: 1,
    toSeq: 1,
    urgent: false,
    now,
  });
  updateSwarmMemberStateRow(platform.db.db, swId, 'child-a', {
    state: 'working',
    activeWakeId: 'wk_kill_running',
    now,
  });

  const killRes = await platform.swarms.killMember({ swarmId: swId, name: 'child-a', reason: '  stop child  ' });
  assert.equal(killRes.ok, true, killRes.message);
  assert.equal(killRes.member?.state, 'killed');
  assert.equal(killRes.member?.error, 'stop child');
  assert.deepEqual(killRes.killedDescendants, []);
  assert.equal(getSwarmWakeRow(platform.db.db, 'wk_kill_running')?.status, 'cancelled');
  assert.equal(getSwarmWakeRow(platform.db.db, 'wk_kill_queued')?.status, 'cancelled');
  assert.equal(getSwarmWakeRow(platform.db.db, 'wk_sibling_queued')?.status, 'queued');
  assert.equal(listQueuedSwarmWakes(platform.db.db, swId).some((w) => w.memberName === 'child-a'), false);

  const updated = platform.swarms.getSwarm(swId)!.members;
  assert.equal(updated.find((m) => m.name === 'child-a')?.state, 'killed');
  assert.notEqual(updated.find((m) => m.name === 'parent-a')?.state, 'killed');
  assert.notEqual(updated.find((m) => m.name === 'child-b')?.state, 'killed');
  const sysMsg = platform.swarms
    .listMessages(swId)
    .filter((m) => m.author === 'system' && m.body.includes('成员 child-a 已被终止'))
    .at(-1);
  assert.ok(sysMsg);
  assert.match(sysMsg!.body, /原因：stop child/);
  assert.equal(sysMsg!.body.includes('  stop child'), false, '系统消息里的原因应 trim');

  await platform.swarms.closeSwarm({ swarmId: swId, outcome: 'completed' });
});

test('swarm member fork restriction (native tool & service) and parentName prompt injection', async () => {
  const { createSwarmWorkerPlugin } = await import('../src/plugins/swarm.js');
  const { runSwarmMemberManagementTool } = await import('../src/runtime/swarm/tool-actions.js');
  const { buildThreadInstructions } = await import('../src/runtime/thread-instructions.js');
  const bot = platform.store.createBot({ name: 'SwarmForkGuardBot', model: primaryModel });
  const convId = String((await platform.ensureDmThread(bot.id)).id);
  const coordConv = await platform.harnessInstance.conversation(conversationIdOf(convId), ctx);
  await coordConv!.submit({ type: 'write', entry: { kind: 'app.note', data: { text: 'secret dm', at: Date.now() } } }, ctx);

  // Worker swarm tool schema exposes fork with the same restricted ACL as ACP/SKILL.
  const workerExt = createSwarmWorkerPlugin({ swarms: platform.swarms } as never) as unknown as {
    tools: Array<{ name: string; parameters?: { properties?: Record<string, unknown> } }>;
  };
  const workerSwarmTool = workerExt.tools.find((t) => t.name === 'swarm')!;
  const workerProps = workerSwarmTool.parameters?.properties ?? {};
  assert.equal(Object.hasOwn(workerProps, 'fork'), true);
  assert.match(
    String((workerProps.fork as { description?: string } | undefined)?.description ?? ''),
    /仅可 fork 自己或自己子树内的存活成员/,
  );

  const created = await platform.swarms.createSwarm({
    botId: bot.id,
    conversationId: convId,
    title: 'Fork Guard',
    goal: 'Block unauthorized member forks',
    maxDepth: 2,
    maxChildrenPerMember: 4,
    maxMembers: 10,
    skipKickoff: true,
  });
  assert.equal(created.ok, true);
  if (!created.ok) return;
  const swId = created.swarm.id;

  const leadA = (await platform.swarms.addMembers({ swarmId: swId, name: 'lead-a', brief: 'branch a' })).members![0]!;
  const peerB = (await platform.swarms.addMembers({ swarmId: swId, name: 'peer-b', brief: 'branch b' })).members![0]!;
  const subKilled = (
    await platform.swarms.addMembers({ swarmId: swId, parentName: 'lead-a', name: 'sub-dead', brief: 'temp' })
  ).members![0]!;
  await platform.swarms.killMember({ swarmId: swId, name: subKilled.name, reason: 'done' });

  // Forged fork arguments via native member tool path must be rejected server-side.
  const forkCoord = await runSwarmMemberManagementTool(
    platform.swarms,
    { botId: bot.id, conversationId: leadA.conversationId },
    { action: 'add', name: 'evil-1', brief: 'steal dm', fork: 'coordinator' },
  );
  assert.equal(forkCoord.isError, true);
  assert.match(forkCoord.text, /coordinator/);

  const forkSibling = await runSwarmMemberManagementTool(
    platform.swarms,
    { botId: bot.id, conversationId: leadA.conversationId },
    { action: 'add', name: 'evil-2', brief: 'steal peer', fork: peerB.name },
  );
  assert.equal(forkSibling.isError, true);
  assert.match(forkSibling.text, /仅允许 fork 自己或自己子树/);

  const forkDead = await runSwarmMemberManagementTool(
    platform.swarms,
    { botId: bot.id, conversationId: leadA.conversationId },
    { action: 'add', name: 'evil-3', brief: 'fork killed', fork: subKilled.name },
  );
  assert.equal(forkDead.isError, true);
  assert.match(forkDead.text, /已被终止/);

  // Native swarmWorker plugin end-to-end: scoped add/kill work through the real plugin execution path.
  const workerTool = workerSwarmTool as unknown as {
    execute: (
      args: Record<string, unknown>,
      api: { conversationId: unknown; snapshot: (doc: unknown, id: unknown, context: unknown) => Promise<unknown> },
      context: unknown,
    ) => Promise<{ output: Array<{ type: string; text: string }>; isError?: boolean }>;
  };
  const workerApi = (cid: string) => ({
    conversationId: conversationIdOf(cid),
    snapshot: (doc: unknown, id: unknown, context: unknown) =>
      platform.harnessInstance.snapshot(doc as never, id as never, context as never),
  });
  const workerAdd = await workerTool.execute(
    { action: 'add', name: 'worker-child', brief: 'child from native worker' },
    workerApi(leadA.conversationId),
    ctx,
  );
  assert.equal(Boolean(workerAdd.isError), false, workerAdd.output.map((o) => o.text).join('\n'));
  const workerChild = platform.swarms.getSwarm(swId)!.members.find((m) => m.name === 'worker-child')!;
  assert.equal(workerChild.parentName, 'lead-a');
  assert.equal(workerChild.depth, 2);
  const workerKillOwn = await workerTool.execute(
    { action: 'kill', name: 'worker-child', reason: 'done' },
    workerApi(leadA.conversationId),
    ctx,
  );
  assert.equal(Boolean(workerKillOwn.isError), false, workerKillOwn.output.map((o) => o.text).join('\n'));
  assert.equal(platform.swarms.getSwarm(swId)!.members.find((m) => m.name === 'worker-child')?.state, 'killed');
  const workerKillPeer = await workerTool.execute(
    { action: 'kill', name: peerB.name },
    workerApi(leadA.conversationId),
    ctx,
  );
  assert.equal(workerKillPeer.isError, true);
  assert.match(workerKillPeer.output.map((o) => o.text).join('\n'), /无权终止/);
  const workerForkCoord = await workerTool.execute(
    { action: 'add', name: 'evil-worker', brief: 'steal dm', fork: 'coordinator' },
    workerApi(leadA.conversationId),
    ctx,
  );
  assert.equal(workerForkCoord.isError, true);
  assert.match(workerForkCoord.output.map((o) => o.text).join('\n'), /coordinator/);

  // ACP bridge end-to-end with the real SwarmService: restricted add/kill and forged fork rejection.
  const { dispatchBridgeTool } = await import('../src/runtime/acp-platform-bridge/tool-dispatch/index.js');
  const bridgeServices = (platform as unknown as { services: Record<string, unknown> }).services;
  const bridgeDeps = { getServices: () => bridgeServices as never, options: {}, remoteBash: {} as never };
  const memberCtx = { botId: bot.id, conversationId: leadA.conversationId, sessionKind: 'swarm' as const };
  const acpAdd = await dispatchBridgeTool(bridgeDeps, memberCtx, 'swarm', {
    action: 'add',
    name: 'acp-child',
    brief: 'child from acp',
  });
  assert.equal(Boolean(acpAdd.isError), false, acpAdd.text);
  const acpChild = platform.swarms.getSwarm(swId)!.members.find((m) => m.name === 'acp-child')!;
  assert.equal(acpChild.parentName, 'lead-a');
  assert.equal(acpChild.depth, 2);
  const acpKillOwn = await dispatchBridgeTool(bridgeDeps, memberCtx, 'swarm', {
    action: 'kill',
    name: 'acp-child',
    reason: 'done',
  });
  assert.equal(Boolean(acpKillOwn.isError), false, acpKillOwn.text);
  assert.equal(platform.swarms.getSwarm(swId)!.members.find((m) => m.name === 'acp-child')?.state, 'killed');
  const acpKillPeer = await dispatchBridgeTool(bridgeDeps, memberCtx, 'swarm', { action: 'kill', name: peerB.name });
  assert.equal(acpKillPeer.isError, true);
  assert.match(acpKillPeer.text, /无权终止/);
  const acpForkCoord = await dispatchBridgeTool(bridgeDeps, memberCtx, 'swarm', {
    action: 'add',
    name: 'acp-evil',
    brief: 'steal dm',
    fork: 'coordinator',
  });
  assert.equal(acpForkCoord.isError, true);
  assert.match(acpForkCoord.text, /coordinator/);

  // Capability prompt lists the restricted swarm tool for member sessions instead of omitting/marketing DM actions.
  const { SWARM_MEMBER_CAPABILITY_VIEW } = await import('../src/runtime/capabilities.js');
  assert.equal(SWARM_MEMBER_CAPABILITY_VIEW.omit?.has('swarm'), false);
  assert.ok(SWARM_MEMBER_CAPABILITY_VIEW.summaries?.swarm?.includes('仅允许 status/models/add'));
  const memberInstructions = String(
    platform.threadService.agentChangeFor(platform.store.getBot(bot.id)!, {
      kind: 'task',
      taskId: `sw:${swId}:lead-a`,
      title: 'lead-a',
      depth: 1,
      parentName: '',
    }).instructions,
  );
  assert.match(memberInstructions, /- Swarm：swarm（成员受限子集：仅允许 status\/models\/add/);

  // Verify AppThread.parentName persisted and thread/swarm-member renders exact parent vs top-level vs unknown.
  const leadDoc = await platform.harnessInstance.snapshot(AppThread, conversationIdOf(leadA.conversationId), ctx);
  const subDoc = await platform.harnessInstance.snapshot(AppThread, conversationIdOf(subKilled.conversationId), ctx);
  assert.equal(leadDoc?.parentName, '');
  assert.equal(subDoc?.parentName, 'lead-a');

  const childPrompt = buildThreadInstructions({
    bot,
    thread: { kind: 'task', title: 'sub', depth: 2, taskId: `sw:${swId}:sub-1`, parentName: 'lead-a' },
    extensions: [],
    cwd: process.cwd(),
    facts: { peers: '', remote: '' },
  });
  assert.ok(childPrompt.includes('`@lead-a`'));
  assert.equal(childPrompt.includes('不确定父成员'), false);
  assert.equal(childPrompt.includes('不要越级'), false);
  assert.ok(childPrompt.includes('直接 `@谁`'));

  const topPrompt = buildThreadInstructions({
    bot,
    thread: { kind: 'task', title: 'lead', depth: 1, taskId: `sw:${swId}:lead-a`, parentName: '' },
    extensions: [],
    cwd: process.cwd(),
    facts: { peers: '', remote: '' },
  });
  assert.ok(topPrompt.includes('顶层成员'));
  assert.ok(topPrompt.includes('`@coordinator`'));

  const unknownPrompt = buildThreadInstructions({
    bot,
    thread: { kind: 'task', title: 'legacy', depth: 1, taskId: `sw:${swId}:legacy` },
    extensions: [],
    cwd: process.cwd(),
    facts: { peers: '', remote: '' },
  });
  assert.ok(unknownPrompt.includes('swarm_status'));

  await platform.swarms.closeSwarm({ swarmId: swId, outcome: 'completed' });
});

test('P1-H/I: pause/resume idempotent, resume closes open decision cards and reports resetParts; paused errors hint resume', async () => {
  const bot = platform.store.createBot({ name: 'SwarmIdemBot', model: primaryModel });
  const dm = String((await platform.ensureDmThread(bot.id)).id);
  const created = await platform.swarms.createSwarm({
    botId: bot.id,
    conversationId: dm,
    goal: 'idempotent pause/resume',
    skipKickoff: true,
  });
  assert.equal(created.ok, true);
  if (!created.ok) return;
  const swarmId = created.swarm.id;
  const added = await platform.swarms.addMembers({ swarmId, name: 'dev', brief: 'work' });
  assert.equal(added.ok, true);

  const firstPause = await platform.swarms.pauseSwarm(swarmId, 'custom_reason');
  assert.equal(firstPause.ok, true);
  const systemCountAfterPause = platform.swarms
    .listMessages(swarmId, { limit: 100 })
    .filter((m) => m.author === 'system').length;
  platform.db.db.prepare('UPDATE swarms SET auto_wake_count = 5, bot_message_count = 3 WHERE id = ?').run(swarmId);
  const secondPause = await platform.swarms.pauseSwarm(swarmId, 'other_reason');
  assert.equal(secondPause.ok, true);
  const pausedRow = platform.swarms.getSwarm(swarmId)!;
  assert.equal(pausedRow.status, 'paused');
  assert.equal(pausedRow.pauseReason, 'custom_reason', 'repeated pause must not overwrite pauseReason');
  assert.equal(pausedRow.autoWakeCount, 5, 'repeated pause must not reset counters');
  assert.equal(pausedRow.botMessageCount, 3);
  assert.equal(
    platform.swarms.listMessages(swarmId, { limit: 100 }).filter((m) => m.author === 'system').length,
    systemCountAfterPause,
    'repeated pause must not append another system message',
  );

  const addPaused = await platform.swarms.addMembers({ swarmId, name: 'late', brief: 'x' });
  assert.equal(addPaused.ok, false);
  assert.match(addPaused.message, /恢复运行（resume）/);
  const postPaused = await platform.swarms.postMessage({ swarmId, author: 'dev', body: 'blocked' });
  assert.equal(postPaused.ok, false);
  assert.match(postPaused.message, /恢复运行（resume）/);

  const progressId = 'prog_swarm_idem_1';
  platform.db.insertWorkDecision({
    progressId,
    workId: `swarm:${swarmId}`,
    parentConversationId: dm,
    askerConversationId: dm,
    createdAt: Date.now(),
  });
  const resolvedEvents: Array<Record<string, unknown>> = [];
  const off = platform.events.subscribe((ev) => {
    if (ev.type === 'decision_resolved') resolvedEvents.push(ev.data as Record<string, unknown>);
  });
  let resumed;
  try {
    resumed = await platform.swarms.resumeSwarm(swarmId, { resetBudget: true, extendDeadlineMs: 60_000 });
  } finally {
    off();
  }
  assert.equal(resumed.ok, true);
  assert.match(resumed.message, /自动唤醒预算已重置/);
  assert.match(resumed.message, /截止时间已顺延/);
  assert.equal(resumed.swarm?.status, 'active');
  assert.equal(resumed.swarm?.autoWakeCount, 0);
  assert.equal(platform.db.getWorkDecision(progressId)?.storedClosedReason, 'superseded');
  assert.ok(resolvedEvents.some((e) => e.progressId === progressId && e.closedReason === 'superseded'));

  platform.db.db.prepare('UPDATE swarms SET auto_wake_count = 7 WHERE id = ?').run(swarmId);
  const systemBeforeActiveResume = platform.swarms
    .listMessages(swarmId, { limit: 100 })
    .filter((m) => m.author === 'system').length;
  const activeResume = await platform.swarms.resumeSwarm(swarmId, { resetBudget: true });
  assert.equal(activeResume.ok, true);
  assert.equal(platform.swarms.getSwarm(swarmId)?.autoWakeCount, 7, 'resume on active must not reset budget');
  assert.equal(
    platform.swarms.listMessages(swarmId, { limit: 100 }).filter((m) => m.author === 'system').length,
    systemBeforeActiveResume,
    'resume on active must not append another system message',
  );

  await platform.swarms.pauseSwarm(swarmId, 'user_paused');
  const progressId2 = 'prog_swarm_idem_2';
  platform.db.insertWorkDecision({
    progressId: progressId2,
    workId: `swarm:${swarmId}`,
    parentConversationId: dm,
    askerConversationId: dm,
    createdAt: Date.now(),
  });
  const humanRes = await platform.swarms.postHumanMessage({ swarmId, body: 'continue please', autoResume: true });
  assert.equal(humanRes.ok, true);
  assert.equal(platform.swarms.getSwarm(swarmId)?.status, 'active');
  assert.equal(platform.db.getWorkDecision(progressId2)?.storedClosedReason, 'superseded');
  await platform.swarms.closeSwarm({ swarmId, outcome: 'completed' });
});

test('P1-D: closeSwarm enters closing during cleanup and rejects late post/add/pause/resume; stale closing is rejected', async () => {
  const { SwarmService } = await import('../src/runtime/swarm/service.js');
  const { updateSwarmStatusRow } = await import('../src/db/swarms.js');
  const bot = platform.store.createBot({ name: 'SwarmClosingBot', model: primaryModel });
  const dm = String((await platform.ensureDmThread(bot.id)).id);
  const created = await platform.swarms.createSwarm({
    botId: bot.id,
    conversationId: dm,
    goal: 'closing gate',
    skipKickoff: true,
  });
  assert.equal(created.ok, true);
  if (!created.ok) return;
  const swarmId = created.swarm.id;
  const added = await platform.swarms.addMembers({ swarmId, name: 'dev', brief: 'work' });
  assert.equal(added.ok, true);

  let release!: () => void;
  let entered!: () => void;
  const enteredP = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const service = new SwarmService({
    db: platform.db,
    store: platform.store,
    events: platform.events,
    models: platform.models,
    harness: () => platform.harnessInstance,
    threads: () => platform.threadService,
    disableStallMonitor: true,
    stopBackgroundJobsForConversation: async () => {
      entered();
      await gate;
    },
  });
  try {
    const closeP = service.closeSwarm({ swarmId, outcome: 'completed', summary: 'closing gate' });
    await enteredP;
    assert.equal(platform.swarms.getSwarm(swarmId)?.status, 'closing');
    const latePost = await service.postMessage({
      swarmId,
      author: 'dev',
      body: 'late',
      mentions: ['coordinator'],
    });
    assert.equal(latePost.ok, false);
    assert.match(latePost.message, /收口/);
    const lateHuman = await platform.swarms.postHumanMessage({ swarmId, body: 'late human' });
    assert.equal(lateHuman.ok, false);
    assert.match(lateHuman.message, /收口/);
    const addP = service.addMembers({ swarmId, name: 'late', brief: 'x' });
    const pauseP = service.pauseSwarm(swarmId, 'user_paused');
    const resumeP = service.resumeSwarm(swarmId);
    release();
    const [closed, addRes, pauseRes, resumeRes] = await Promise.all([closeP, addP, pauseP, resumeP]);
    assert.equal(closed.ok, true);
    assert.equal(closed.swarm?.status, 'completed');
    assert.equal(addRes.ok, false);
    assert.match(addRes.message, /收口|状态/);
    assert.equal(pauseRes.ok, false);
    assert.match(pauseRes.message, /结束|收口/);
    assert.equal(resumeRes.ok, false);
    assert.match(resumeRes.message, /结束|收口/);
    const closeMsgs = platform.swarms
      .listMessages(swarmId, { limit: 100 })
      .filter((m) => m.author === 'system' && m.body.startsWith('Swarm已收口完成'));
    assert.equal(closeMsgs.length, 1);
  } finally {
    release();
    service.stop();
  }

  const bot2 = platform.store.createBot({ name: 'SwarmStaleClosingBot', model: primaryModel });
  const dm2 = String((await platform.ensureDmThread(bot2.id)).id);
  const c2 = await platform.swarms.createSwarm({
    botId: bot2.id,
    conversationId: dm2,
    goal: 'stale closing',
    skipKickoff: true,
  });
  assert.equal(c2.ok, true);
  if (!c2.ok) return;
  updateSwarmStatusRow(platform.db.db, c2.swarm.id, { status: 'closing', now: Date.now() });
  const sp = await platform.swarms.postMessage({ swarmId: c2.swarm.id, author: 'coordinator', body: 'late' });
  assert.equal(sp.ok, false);
  assert.match(sp.message, /收口/);
  const sh = await platform.swarms.postHumanMessage({ swarmId: c2.swarm.id, body: 'late' });
  assert.equal(sh.ok, false);
  assert.match(sh.message, /收口/);
  const sa = await platform.swarms.addMembers({ swarmId: c2.swarm.id, name: 'dev', brief: 'x' });
  assert.equal(sa.ok, false);
  assert.match(sa.message, /收口/);
  const spause = await platform.swarms.pauseSwarm(c2.swarm.id, 'user_paused');
  assert.equal(spause.ok, false);
  assert.match(spause.message, /收口/);
  const sresume = await platform.swarms.resumeSwarm(c2.swarm.id);
  assert.equal(sresume.ok, false);
  assert.match(sresume.message, /收口/);
  const finalClose = await platform.swarms.closeSwarm({ swarmId: c2.swarm.id, outcome: 'cancelled' });
  assert.equal(finalClose.ok, true);
  assert.equal(finalClose.swarm?.status, 'cancelled');
});

test('Commit 1: overview guards, stopSwarmsForConversation count, fork killed/ACP rejection, and CoordinatorWorkSession env handling', async () => {
  const { updateSwarmStatusRow } = await import('../src/db/swarms.js');
  const { CoordinatorWorkSession } = await import('../src/runtime/swarm/coordinator-work-session.js');
  const { saveEnvironments } = await import('../src/domain/environments.js');
  const { AppThread } = await import('../src/domain/docs.js');
  const { conversationIdOf } = await import('../src/domain/conversation-id.js');

  const bot = platform.store.createBot({ name: 'SwarmCommit1Bot', model: primaryModel });
  const dm = String((await platform.ensureDmThread(bot.id)).id);
  const created = await platform.swarms.createSwarm({
    botId: bot.id,
    conversationId: dm,
    goal: 'commit 1 lifecycle checks',
    skipKickoff: true,
  });
  assert.equal(created.ok, true);
  if (!created.ok) return;
  const swId = created.swarm.id;

  // Brief prose containing @all / @killed / @ghost must not fail or cross-wake.
  const devRes = await platform.swarms.addMembers({
    swarmId: swId,
    name: 'dev',
    brief: 'please ignore @all @ghost in prose',
  });
  assert.equal(devRes.ok, true, devRes.message);
  await platform.swarms.killMember({ swarmId: swId, name: 'dev', reason: 'done' });
  const afterKill = await platform.swarms.addMembers({
    swarmId: swId,
    name: 'dev2',
    brief: 'do not wake @dev or @all',
  });
  assert.equal(afterKill.ok, true, afterKill.message);
  // Coordinator fork of killed member must fail.
  const forkKilled = await platform.swarms.addMembers({
    swarmId: swId,
    name: 'dev3',
    brief: 'fork killed',
    fork: 'dev',
  });
  assert.equal(forkKilled.ok, false);
  assert.match(forkKilled.message, /已被终止/);

  // Coordinator fork of ACP member must fail.
  const { insertSwarmMemberRow } = await import('../src/db/swarms.js');
  insertSwarmMemberRow(platform.db.db, {
    swarmId: swId,
    name: 'acpdev',
    botId: bot.id,
    conversationId: `sw:${swId}:acpdev`,
    role: 'worker',
    state: 'waiting',
    acpAgentId: 'codex',
    now: Date.now(),
  });
  const forkAcp = await platform.swarms.addMembers({
    swarmId: swId,
    name: 'dev4',
    brief: 'fork acp',
    fork: 'acpdev',
  });
  assert.equal(forkAcp.ok, false);
  assert.match(forkAcp.message, /ACP/);

  // updateOverview rejects invalid group status and closing status.
  const badStatus = platform.swarms.updateOverview({
    swarmId: swId,
    groups: [{ id: 'g1', title: 'Bad', status: 'bogus' as any }],
  });
  assert.equal(badStatus.ok, false);
  assert.match(badStatus.message, /无效的分组状态/);

  updateSwarmStatusRow(platform.db.db, swId, { status: 'closing', now: Date.now() });
  const closingOv = platform.swarms.updateOverview({ swarmId: swId, summary: 'late' });
  assert.equal(closingOv.ok, false);
  assert.match(closingOv.message, /收口/);

  // stopSwarmsForConversation returns 1 on pause and 0 when already paused.
  updateSwarmStatusRow(platform.db.db, swId, { status: 'active', now: Date.now() });
  assert.equal(await platform.swarms.stopSwarmsForConversation(dm, 'stop_all'), 1);
  assert.equal(await platform.swarms.stopSwarmsForConversation(dm, 'stop_all'), 0);

  // CoordinatorWorkSession prefers swarm.envId over live DM env, and falls back to DM on missing/disabled/read-only remote env.
  saveEnvironments([
    { id: 'env-ro', name: 'ReadOnly', host: '127.0.0.1', port: 22, username: 'u', authType: 'agent', enabled: true, readOnly: true },
  ] as any);
  const coordBot = platform.store.createBot({ name: 'SwarmCoordEnvBot', model: primaryModel });
  const coordDm = String((await platform.ensureDmThread(coordBot.id)).id);
  const envSwarm = await platform.swarms.createSwarm({
    botId: coordBot.id,
    conversationId: coordDm,
    goal: 'env pinning check',
    skipKickoff: true,
  });
  assert.equal(envSwarm.ok, true);
  if (!envSwarm.ok) return;
  // Mutate DM doc env after swarm creation — CoordinatorWorkSession must still use swarm.envId ('local').
  await platform.harnessInstance.commit(async (tx) => {
    const doc = await tx.doc(AppThread, conversationIdOf(coordDm));
    doc.env = 'env-missing';
  }, ctx);
  const openedCid = await platform.swarms.ensureCoordinatorWorkConversation(envSwarm.swarm.id);
  assert.notEqual(openedCid, coordDm, 'must use swarm.envId (local), not mutated live DM env');
  const openedDoc = await platform.harnessInstance.snapshot(AppThread, conversationIdOf(openedCid), ctx);
  assert.equal(openedDoc?.env, 'local');

  // Non-local missing/read-only swarm.envId falls back gracefully to DM without throwing.
  const roBot = platform.store.createBot({ name: 'SwarmCoordRoBot', model: primaryModel });
  const roDm = String((await platform.ensureDmThread(roBot.id)).id);
  const { insertSwarm } = await import('../src/db/swarms.js');
  insertSwarm(platform.db.db, {
    id: 'sw_ro_env',
    botId: roBot.id,
    coordinatorConversationId: roDm,
    title: 'RoEnv',
    goal: 'fallback to dm',
    envId: 'env-ro',
    now: Date.now(),
  });
  const cws = new CoordinatorWorkSession({
    db: platform.db,
    store: platform.store,
    events: platform.events,
    harness: () => platform.harnessInstance,
    threads: () => platform.threadService,
  });
  assert.equal(await cws.ensure('sw_ro_env'), roDm);
});

test('Commit 3: workDir propagates into addMembers brief without duplication and DM anti-split-brain note gates on active dedicated coordinator', async () => {
  const { setSwarmCoordinatorWorkConversation } = await import('../src/db/swarms.js');
  const { formatMemberBriefBody } = await import('../src/runtime/swarm/coordinator-kickoff.js');
  const bot = platform.store.createBot({ name: 'SwarmCommit3WorkDirBot', model: primaryModel });
  const dm = String((await platform.ensureDmThread(bot.id)).id);

  // No active swarm -> empty DM note.
  assert.equal(platform.swarms.activeDmAntiSplitBrainNote(dm), '');

  const created = await platform.swarms.createSwarm({
    botId: bot.id,
    conversationId: dm,
    goal: 'verify workDir and anti-split-brain note',
    workDir: '/tmp/shared-anchor',
    skipKickoff: true,
  });
  assert.equal(created.ok, true);
  if (!created.ok) return;
  const swId = created.swarm.id;
  assert.equal(created.swarm.workDir, '/tmp/shared-anchor');

  // Active swarm without coordinatorWorkConversationId yet -> adjusted reminder + progress snapshot.
  const preWorkNote = platform.swarms.activeDmAntiSplitBrainNote(dm);
  assert.match(preWorkNote, /尚未创建独立协调者会话/);
  assert.doesNotMatch(preWorkNote, /正由独立协调者工作会话驱动/);
  assert.match(preWorkNote, /\[进展快照\]/);

  // Once dedicated coordinator session exists -> dedicated reminder + progress snapshot appears.
  setSwarmCoordinatorWorkConversation(platform.db.db, swId, `swc:${swId}`, Date.now());
  const note = platform.swarms.activeDmAntiSplitBrainNote(dm);
  assert.match(note, /正由独立协调者工作会话驱动/);
  assert.match(note, /swarm_post/);
  assert.match(note, /\[进展快照\]/);

  // ConversationService actually prepends the note into model input for active dedicated-coordinator DM (and omits when absent).
  const preparedWithNote = await (platform.conversations as any).prepareUserInput(
    bot.id,
    'check progress',
    [],
    undefined,
    [],
    { extraPrefix: note },
  );
  const textWithNote = typeof preparedWithNote.content === 'string'
    ? preparedWithNote.content
    : JSON.stringify(preparedWithNote.content);
  assert.match(textWithNote, /\[Swarm 运行中\]/);
  const preparedPlain = await (platform.conversations as any).prepareUserInput(bot.id, 'check progress', []);
  const textPlain = typeof preparedPlain.content === 'string'
    ? preparedPlain.content
    : JSON.stringify(preparedPlain.content);
  assert.doesNotMatch(textPlain, /\[Swarm 运行中\]/);

  // addMembers prepends workDir when absent, does not duplicate when already in brief.
  const m1 = await platform.swarms.addMembers({ swarmId: swId, name: 'dev-a', brief: 'implement feature' });
  assert.equal(m1.ok, true, m1.message);
  const msg1 = platform.swarms.listMessages(swId, { limit: 20 }).find((m) => m.author === 'coordinator' && m.mentions.includes('dev-a'));
  assert.ok(msg1?.body.includes('工作目录：/tmp/shared-anchor'));
  assert.equal(formatMemberBriefBody('dev-b', 'work in /tmp/shared-anchor directly', '/tmp/shared-anchor'), '@dev-b work in /tmp/shared-anchor directly');

  // Paused swarm keeps reminder + pause reason + snapshot; closed swarm clears the note.
  await platform.swarms.pauseSwarm(swId, 'user_paused');
  const pausedNote = platform.swarms.activeDmAntiSplitBrainNote(dm);
  assert.match(pausedNote, /\[Swarm 已暂停\]/);
  assert.match(pausedNote, /Swarm已暂停/);
  assert.match(pausedNote, /\[进展快照\]/);
  const repeatedPausedNote = platform.swarms.activeDmAntiSplitBrainNote(dm);
  assert.match(repeatedPausedNote, /进展与上次快照相同；上文找不到快照时用 swarm 工具（action=status）查询。/);
  await platform.conversations.resetThread(dm);
  const afterResetPausedNote = platform.swarms.activeDmAntiSplitBrainNote(dm);
  assert.match(afterResetPausedNote, /\[进展快照\]/);

  // Commit 4 (P2-2): multiline/NUL/overlong workDir is sanitized and capped at 512 chars; extended deadline is not paused.
  const { resolveSwarmEnvAndWorkDir } = await import('../src/runtime/swarm/create-swarm-io.js');
  const sanitized = resolveSwarmEnvAndWorkDir({
    envId: 'local',
    explicitWorkDir: `/tmp/dir\nwith\r\0injected/${'x'.repeat(600)}`,
    bot,
    store: platform.store,
  });
  assert.equal(sanitized.ok, true);
  if (sanitized.ok) {
    assert.equal(/[\r\n\0]/.test(sanitized.workDir), false);
    assert.equal(Array.from(sanitized.workDir).length, 512);
  }
  const { extendSwarmDeadline } = await import('../src/db/swarms.js');
  await platform.swarms.resumeSwarm(swId);
  extendSwarmDeadline(platform.db.db, swId, Date.now() + 60_000, Date.now());
  await (platform.swarms.monitor as any).deps.onDeadlineReached(swId);
  assert.equal(platform.swarms.getSwarm(swId)?.status, 'active', 're-check must skip pausing when deadline was extended');
});
