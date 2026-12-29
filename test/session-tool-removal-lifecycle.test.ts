/**
 * 按会话移除工具的存量升级幂等、压缩/新话题稳定性、真模型回合与执行期守卫保留验证。
 */
import assert from 'node:assert/strict';
import { configure } from '@earendil-works/pi-durable';
import test from 'node:test';
import {
  AgentDoc,
  agentOf,
  AppSkills,
  botConfig,
  createTaskThread,
  botId,
  conversationIdOf,
  ctx,
  expectedRemoveFor,
  EXT_TOOLS,
  fakeModel,
  fixtureOf,
  namesOf,
  platform,
  runInConversation,
  runTool,
} from './helpers/session-tool-removal.js';

// 共享一个懒初始化的 HTTP provider 计数器（辅助模块已导出其请求数组的读取接口）
import { capturedRequests } from './helpers/session-tool-removal.js';

test('存量非主对话幂等：第一次 ensureAgentChange 同一次提交补 tools.remove、instructions 与技能重冻，第二轮起零 commit，压缩/新话题后稳定', async () => {
  const { cid } = await fixtureOf('routine');
  const conv = await platform.harnessInstance.conversation(conversationIdOf(cid), ctx);
  assert.ok(conv);
  await conv!.configure({ tools: null }, ctx);
  await platform.harnessInstance.commit(async (tx) => {
    await configure(tx, conversationIdOf(cid), { instructions: 'legacy stale instructions' });
  }, ctx);

  assert.equal(await platform.threadService.ensureAgentChange(cid), true, '存量会话第一次 ensureAgentChange 应写入');
  const afterFirstDoc = await platform.harnessInstance.snapshot(AgentDoc, conversationIdOf(cid), ctx);
  assert.deepEqual(afterFirstDoc?.tools, { remove: expectedRemoveFor('routine') }, '落盘 tools.remove 为排序后的名字数组');

  const skillsAfterFirst = await platform.harnessInstance.snapshot(AppSkills, conversationIdOf(cid), ctx);
  assert.ok(skillsAfterFirst && skillsAfterFirst.takenAt > 0);
  assert.equal(skillsAfterFirst!.text.includes('- subagent-coding ('), false, '移除 spawn_subagent 的会话不再列 subagent-coding 技能行');
  assert.ok(skillsAfterFirst!.text.includes('- fast-coding ('), '其它技能索引行原样保留');
  assert.equal(skillsAfterFirst!.count, skillsAfterFirst!.text.split('\n').filter((l) => l.startsWith('- ')).length);
  const instructionsAfterFirst = afterFirstDoc?.instructions;
  assert.equal(afterFirstDoc?.tools && 'remove' in afterFirstDoc.tools ? afterFirstDoc.tools.remove.length : 0, 18);

  let commits = 0;
  const harness = platform.harnessInstance as unknown as { commit: (fn: never, c: unknown) => Promise<unknown> };
  const origCommit = harness.commit.bind(platform.harnessInstance);
  harness.commit = async (fn: never, c: unknown) => {
    commits += 1;
    return origCommit(fn, c);
  };
  try {
    assert.equal(await platform.threadService.ensureAgentChange(cid), false, '第二次 ensureAgentChange 必须无 diff 直接返回 false');
    assert.equal(commits, 0, '第二次 ensureAgentChange 不得发起任何 commit');
    assert.equal(await platform.threadService.ensureAgentChange(cid), false);
    assert.equal(commits, 0);
  } finally {
    harness.commit = origCommit;
  }

  const afterAgent1 = await agentOf(cid);
  const afterSkills1 = await platform.harnessInstance.snapshot(AppSkills, conversationIdOf(cid), ctx);
  assert.equal(afterAgent1.instructions, instructionsAfterFirst, '第二次调用后系统提示词逐字不变');
  assert.equal(afterSkills1?.takenAt, skillsAfterFirst?.takenAt, '第二次调用后技能快照 takenAt 不变');

  // 真压缩一轮（假 provider 会对摘要调用回一段文本）
  const taskId = await conv!.compact(undefined, ctx);
  await platform.harnessInstance.waitForTask(taskId, ctx);
  assert.equal(await platform.threadService.ensureAgentChange(cid), false, '压缩后 ensureAgentChange 仍幂等无写入');

  // 新话题（resetThread）与 refreshMemory 冻结点
  await platform.resetThread(cid);
  await platform.refreshMemory(cid);
  const afterReset = await agentOf(cid);
  const afterResetDoc = await platform.harnessInstance.snapshot(AgentDoc, conversationIdOf(cid), ctx);
  assert.deepEqual(afterResetDoc?.tools, { remove: expectedRemoveFor('routine') }, 'reset/refresh 后 tools.remove 保持不变');
  assert.equal(afterReset.instructions, instructionsAfterFirst, 'reset/refresh 后系统提示词逐字不变');
  for (const name of expectedRemoveFor('routine')) {
    assert.equal(namesOf(afterReset.tools).includes(name), false, `reset 后 ${name} 仍不在工具表`);
    assert.equal(namesOf(afterReset.deferred).includes(name), false, `reset 后 ${name} 仍不在延迟候选`);
  }
});

test('旧版非主对话已冻结会话（frozenAt>0、AppSkills 已冻结）在升级首轮即补写 tools.remove 并重冻技能索引一次', async () => {
  const { cid } = await fixtureOf('task');
  await platform.harnessInstance.commit(async (tx) => {
    await configure(tx, conversationIdOf(cid), { tools: null });
  }, ctx);
  // 模拟旧版冻结好的技能索引（含 subagent-coding 行、takenAt>0、frozenAt>0）
  await platform.harnessInstance.commit(async (tx) => {
    const doc = await tx.doc(AppSkills, conversationIdOf(cid));
    doc.text = doc.text.includes('- subagent-coding (') ? doc.text : `${doc.text}\n- subagent-coding (builtin): fixture`;
  }, ctx);
  assert.equal(await platform.threadService.ensureAgentChange(cid), true, 'frozen 存量会话第一次 ensureAgentChange 必须写入');
  const doc = await platform.harnessInstance.snapshot(AgentDoc, conversationIdOf(cid), ctx);
  assert.deepEqual(doc?.tools, { remove: expectedRemoveFor('task') });
  const skills = await platform.harnessInstance.snapshot(AppSkills, conversationIdOf(cid), ctx);
  assert.equal(skills?.text.includes('- subagent-coding ('), false);
  assert.equal(await platform.threadService.ensureAgentChange(cid), false, '第二轮不再写入');
});

test('移除集为空的会话（主对话）：不写 tools、不触发技能索引重冻，系统提示词与基线一致', async () => {
  const { cid } = await fixtureOf('dm');
  assert.equal(await platform.threadService.ensureAgentChange(cid), false, '新建 DM 初始已冻结，ensureAgentChange 直接幂等');
  assert.equal(await platform.threadService.ensureAgentChange(cid), false);

  const conv = await platform.harnessInstance.conversation(conversationIdOf(cid), ctx);
  assert.ok(conv);
  await conv!.configure({ instructions: 'legacy dm instructions' }, ctx);
  const beforeSkills = await platform.harnessInstance.snapshot(AppSkills, conversationIdOf(cid), ctx);
  assert.equal(await platform.threadService.ensureAgentChange(cid), true, 'instructions 不同仍会更新一次');
  const afterDoc = await platform.harnessInstance.snapshot(AgentDoc, conversationIdOf(cid), ctx);
  assert.equal(afterDoc?.tools, undefined, 'DM 更新 instructions 时不写 { remove: [] }');
  const afterSkills = await platform.harnessInstance.snapshot(AppSkills, conversationIdOf(cid), ctx);
  assert.equal(afterSkills?.takenAt, beforeSkills?.takenAt, 'DM 不因 tools 变化触发技能索引重冻');
  assert.ok(afterSkills?.text.includes('- subagent-coding ('), 'DM 技能索引仍含 subagent-coding');

  const dmChange = platform.threadService.agentChangeFor(
    botConfig,
  createTaskThread,
    { kind: 'dm', title: botConfig.name, depth: 0 },
    { peers: '', remote: '' },
  );
  const dmInstructions = String(dmChange.instructions);
  assert.ok(dmInstructions.includes('`report_to_user` 只传 `text` 与 `kind`'));
  assert.ok(dmInstructions.includes('调用 request_secret'));
  assert.ok(dmInstructions.includes('## 凭据与密钥'));
});

test('真 harness 模型回合：任务会话直调被移除的 assign_task 返回不可用且零副作用；tool_search 搜不回已移除 message_task；DM 照常能搜到', async () => {
  const taskCid = await createTaskThread('task-e2e-assign-removed', '模型回合任务会话');
  await runInConversation(taskCid, 'REMOVE-E2E-TASK-1 试着派个活', 2);
  const taskReqs = capturedRequests().filter((c) => c.key === 'REMOVE-E2E-TASK-1');
  assert.ok(taskReqs.length >= 2, `任务会话应有至少两轮请求（实际 ${taskReqs.length}）`);
  assert.equal(taskReqs[0]!.tools.includes('assign_task'), false, '任务会话请求体 tools 不含 assign_task');
  assert.ok(taskReqs[1]!.messages.includes('Tool assign_task is not available'), `直调被移除工具应返回不可用：${taskReqs[1]!.messages.slice(-600)}`);
  assert.deepEqual(
    taskReqs[1]!.tools.filter((name) => !taskReqs[0]!.tools.includes(name)),
    [],
    'unavailable 不会把工具挂进下一轮工具表',
  );
  assert.equal(platform.db.listTasks({ limit: 500 }).filter((row) => row.title === 'E2E 不该派出').length, 0);

  const searchCid = await createTaskThread('task-e2e-search-msg', '模型回合补话搜索会话');
  await runInConversation(searchCid, 'REMOVE-E2E-SEARCH-1 先搜再补话', 3);
  const searchReqs = capturedRequests().filter((c) => c.key === 'REMOVE-E2E-SEARCH-1');
  assert.ok(searchReqs.length >= 3, `搜索会话应有至少三轮请求（实际 ${searchReqs.length}）`);
  for (const req of searchReqs) {
    assert.equal(req.tools.includes('message_task'), false, '任何一轮请求体 tools 都不含 message_task');
  }
  assert.ok(searchReqs[1]!.messages.includes('message_task') === false || !searchReqs[1]!.messages.includes('message_task:'), 'tool_search 结果没有载入 message_task');
  assert.ok(searchReqs[2]!.messages.includes('Tool message_task is not available'));

  const dmCid = String((await platform.ensureDmThread(botId)).id);
  await runInConversation(dmCid, 'REMOVE-E2E-DM-1 主对话搜 message_task', 2);
  const dmReqs = capturedRequests().filter((c) => c.key === 'REMOVE-E2E-DM-1');
  assert.ok(dmReqs.length >= 2);
  assert.ok(dmReqs[1]!.tools.includes('message_task'), 'DM 工具表未裁剪，message_task 仍可正常搜索载入');
});

test('执行期守卫全部原样保留：report_to_user 各会话真实可达性 + 所有被移除工具直接调用仍被守卫拒绝', async () => {
  const dmCid = (await fixtureOf('dm')).cid;

  // 1. report_to_user 真实可达性
  const dmReport = await platform.reportToUser(
    { fromBotId: botId, conversationId: dmCid, text: '主对话拍板测试', kind: 'decision', options: [{ label: 'A' }, { label: 'B' }] },
    { now: Date.now() },
  );
  assert.equal(dmReport.ok, true, `DM decision 应可用：${dmReport.message}`);
  const dmReportTool = await runTool(dmCid, 'bot-comm', 'report_to_user', { text: '普通进展', kind: 'progress' });
  assert.equal(dmReportTool.isError, true, 'DM 非 decision 经 tool 仍被拒');

  const other = platform.store.createBot({ name: `ReportTarget-${Date.now()}`, model: fakeModel });
  const taskAssigned = await platform.assignTask({ fromConversationId: dmCid, toBotId: other.id, title: 'Removal 任务 A', spec: '验证 report_to_user' });
  assert.equal(taskAssigned.ok, true, taskAssigned.message);
  let taskCid = platform.db.getTask(taskAssigned.task!.id)?.taskConversationId ?? '';
  for (let i = 0; i < 50 && !taskCid; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    taskCid = platform.db.getTask(taskAssigned.task!.id)?.taskConversationId ?? '';
  }
  assert.ok(taskCid, 'assignTask 建出任务执行会话');
  const taskReport = await runTool(taskCid, 'bot-comm', 'report_to_user', { text: '任务进展汇报', kind: 'result' });
  assert.equal(taskReport.isError, false, `任务会话 report_to_user 工具必须可用：${taskReport.text}`);

  const subSpawned = await platform.work.spawnSubagent({ conversationId: dmCid, spec: 'Removal 分身 A', title: 'Removal 分身 A' });
  assert.equal(subSpawned.ok, true, subSpawned.message);
  let subCid = platform.db.getSubagent(subSpawned.runId!)?.subagentConversationId ?? '';
  for (let i = 0; i < 50 && !subCid; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    subCid = platform.db.getSubagent(subSpawned.runId!)?.subagentConversationId ?? '';
  }
  assert.ok(subCid, 'spawnSubagent 建出分身会话');
  const subReport = await runTool(subCid, 'bot-comm', 'report_to_user', { text: '分身结果汇报', kind: 'result' });
  assert.equal(subReport.isError, false, `分身会话 report_to_user 工具必须可用：${subReport.text}`);

  // swc: 关联到一个有 coordinatorConversationId 的活动 Swarm（把刚建的 Swarm 的 coordinator_work_conversation_id 指到测试会话）
  const swc = await fixtureOf('swc');
  const swcProgress = await runTool(swc.cid, 'bot-comm', 'report_to_user', { text: '进展', kind: 'progress' });
  assert.equal(swcProgress.isError, true);
  assert.match(swcProgress.text, /协调者工作会话/);

  // 用 fixtureOf('swc') 创建时 ensureCoordinatorWorkConversation 写回的 workConversationId 已被 getSwarmByWorkConversation 识别；
  // 若 ensureCoordinatorWorkConversation 返回的是 DM fallback，则手动建一个绑定该 cid 的 Swarm 行来验证 decision 分支。
  let swcDecision = await runTool(swc.cid, 'bot-comm', 'report_to_user', {
    text: '要不要继续？',
    kind: 'decision',
    options: [{ label: '继续' }, { label: '停止' }],
  });
  if (swcDecision.text.includes('所属的 Swarm 不存在或已失效')) {
    const owner = platform.store.createBot({ name: `CoordOwner-${cidShort(swc.cid)}`, model: fakeModel });
    const ownerDm = String((await platform.ensureDmThread(owner.id)).id);
    const created = await platform.swarms.createSwarm({
      botId: owner.id,
      conversationId: ownerDm,
      title: `CoordFix-${cidShort(swc.cid)}`,
      goal: 'decision branch test',
      skipKickoff: true,
    });
    assert.equal(created.ok, true);
    const swarmId = created.swarm.id;
    const { setSwarmCoordinatorWorkConversation } = await import('../src/db/swarms.js');
    assert.equal(typeof setSwarmCoordinatorWorkConversation, 'function');
    platform.db.db.exec('UPDATE swarms SET coordinator_work_conversation_id = ? WHERE id = ?', swc.cid, swarmId);
    void setSwarmCoordinatorWorkConversation;
    swcDecision = await runTool(swc.cid, 'bot-comm', 'report_to_user', {
      text: '要不要继续？',
      kind: 'decision',
      options: [{ label: '继续' }, { label: '停止' }],
    });
  }
  assert.equal(swcDecision.isError, false, `swc: decision 工具调用必须成功：${swcDecision.text}`);

  const routine = await fixtureOf('routine');
  // routine：通过真实 createScheduledTask + triggerNow 跑出一条 scheduledRun 行，验证 report_to_user 真守卫
  const createdSched = await platform.createScheduledTask({
    botId,
    title: '守卫验证定时任务',
    prompt: '只回一句话',
    kind: 'every',
    every: '5m',
    enabled: false,
  });
  assert.equal(createdSched.ok, true, createdSched.ok ? '' : createdSched.message);
  const schedId = createdSched.ok ? createdSched.schedule.id : '';
  // 用一个独立的运行中行（直接写入 work_items 的 routine_run，workerConversationId 指向本测试会话）避免后台跑模型干扰
  const routineCidValue = routine.cid;
  const now = Date.now();
  const runRow = {
    id: `run-guard-${now}`,
    scheduleId: schedId,
    botId,
    trigger: 'manual' as const,
    status: 'running' as const,
    workerConversationId: routineCidValue,
    runtimeTaskId: null,
    startedAt: now,
    completedAt: null,
    result: '',
    error: '',
    notifiedAt: null,
    scheduledAt: null,
  };
  platform.db.upsertScheduledTaskRun(runRow);

  for (const kind of ['progress', 'decision'] as const) {
    const r = await runTool(routineCidValue, 'bot-comm', 'report_to_user', {
      text: '不该发出',
      kind,
      ...(kind === 'decision' ? { options: [{ label: 'A' }, { label: 'B' }] } : {}),
    });
    assert.equal(r.isError, true, `routine report_to_user(${kind}) 工具层仍被拒`);
    assert.match(r.text, /定时任务里/);
    const viaService = await platform.reportToUser({
      fromBotId: botId,
      conversationId: routineCidValue,
      text: '不该发出',
      kind,
      ...(kind === 'decision' ? { options: [{ label: 'A' }, { label: 'B' }] } : {}),
    });
    assert.equal(viaService.ok, false, `routine reportToUser(${kind}) 服务层守卫仍拒绝`);
  }
  const sw = await fixtureOf('sw');
  const swReport = await runTool(sw.cid, 'bot-comm', 'report_to_user', { text: '不该发出', kind: 'progress' });
  assert.equal(swReport.isError, true);
  assert.match(swReport.text, /Swarm 成员会话/);

  // 2. Swarm 成员 / 协调者 ext_* 直调仍被 extensions-mgmt guardSession 拒
  for (const name of EXT_TOOLS) {
    const inSw = await runTool(sw.cid, 'extensions-mgmt', name, { kind: 'kernel', id: 'probe' });
    assert.equal(inSw.isError, true, `sw: ${name} 直调仍被拒`);
    assert.match(inSw.text, /Swarm 成员会话里不能检查或修改功能扩展/);
    const inSwc = await runTool(swc.cid, 'extensions-mgmt', name, { kind: 'kernel', id: 'probe' });
    assert.equal(inSwc.isError, true, `swc: ${name} 直调仍被拒`);
    assert.match(inSwc.text, /Swarm 协调者工作会话里不能检查或修改功能扩展/);
  }

  // 3. schedule 7 个写工具在 sched: / sw: / swc: 直调仍被拒
  const scheduleTools = [
    'routine_create',
    'routine_update',
    'routine_pause',
    'routine_resume',
    'routine_delete',
    'routine_run_now',
    'routine_cancel_run',
  ];
  for (const name of scheduleTools) {
    const rRoutine = await runTool(routine.cid, 'schedule', name, { id: 's1', title: 'x' });
    assert.equal(rRoutine.isError, true, `sched: ${name} 直调被拒`);
    assert.match(rRoutine.text, /定时任务执行会话内部/);
    const rSw = await runTool(sw.cid, 'schedule', name, { id: 's1', title: 'x' });
    assert.equal(rSw.isError, true, `sw: ${name} 直调被拒`);
    assert.match(rSw.text, /Swarm成员会话/);
    const rSwc = await runTool(swc.cid, 'schedule', name, { id: 's1', title: 'x' });
    assert.equal(rSwc.isError, true, `swc: ${name} 直调被拒`);
    assert.match(rSwc.text, /Swarm 协调者工作会话/);
  }

  // 4. routine 其余移除工具直调守卫仍拒
  for (const [extName, name, args] of [
    ['bot-comm', 'assign_task', { to: botId, title: 't', spec: 's' }],
    ['bot-comm', 'spawn_subagent', { spec: 's' }],
    ['bot-comm', 'message_task', { taskId: 't-none', text: 'hi' }],
    ['bot-comm', 'stop_all_work', {}],
    ['bot-comm', 'share_workspace', { path: '/tmp' }],
    ['bot-comm', 'request_secret', { name: 'FOO_BAR', label: 'Foo', reason: 'need it' }],
  ] as Array<[string, string, Record<string, unknown>]>) {
    const res = await runTool(routine.cid, extName, name, args);
    assert.equal(res.isError, true, `routine: ${name} 守卫仍拒（${res.text.slice(0, 80)}）`);
  }

  // 5. Swarm 其余 omit 工具守卫在 sw / swc 直调全部被拒（平台原生 Swarm 管理扩展不在 sw:/swc: 挂载，这里只测实际挂载的插件工具）
  const swarmGuardChecks: Array<[string, string, Record<string, unknown>]> = [
    ['bot-comm', 'cancel_task', { taskId: 't-none' }],
    ['bot-comm', 'cancel_subagent', { runId: 'sa-none' }],
    ['bot-comm', 'send_message', { to: botId, text: 'hi' }],
    ['bot-comm', 'request_secret', { name: 'FOO_BAR', label: 'Foo', reason: 'need it' }],
    ['bot-comm', 'share_workspace', { path: '/tmp' }],
    ['bot-comm', 'stop_all_work', {}],
    ['platform', 'platform', { action: 'bots.list' }],
    ['acp', 'acp_run', { agent: 'nonexistent', prompt: 'hi' }],
    ['skills', 'skill_promote', { name: 'foo' }],
    ['followup', 'followup_set', { reason: 'later', delaySec: 60 }],
    ['followup', 'followup_cancel', { id: 'fu-1' }],
    ['followup', 'followup_list', {}],
    ['bot-comm', 'message_task', { taskId: 't-none', text: 'hi' }],
    ['bot-comm', 'assign_task', { to: botId, title: 't', spec: 's' }],
    ['bot-comm', 'spawn_subagent', { spec: 's' }],
  ];
  for (const kind of ['sw', 'swc'] as const) {
    const target = await fixtureOf(kind);
    for (const [extName, name, args] of swarmGuardChecks) {
      const res = await runTool(target.cid, extName, name, args);
      assert.equal(res.isError, true, `${kind}: ${name} 守卫仍拒（${res.text.slice(0, 80)}）`);
    }
  }

  // 6. 任务 / 分身 omit 守卫直调仍拒
  for (const kind of ['task', 'subagent'] as const) {
    const target = await fixtureOf(kind);
    for (const [extName, name, args] of [
      ['bot-comm', 'send_message', { to: botId, text: 'hi' }],
      ['bot-comm', 'request_secret', { name: 'FOO_BAR', label: 'Foo', reason: 'need it' }],
      ['bot-comm', 'share_workspace', { path: '/tmp' }],
      ['bot-comm', 'stop_all_work', {}],
      ['bot-comm', 'message_task', { taskId: 't-none', text: 'hi' }],
      ['bot-comm', 'assign_task', { to: botId, title: 't', spec: 's' }],
      ['bot-comm', 'spawn_subagent', { spec: 's' }],
    ] as Array<[string, string, Record<string, unknown>]>) {
      const res = await runTool(target.cid, extName, name, args);
      assert.equal(res.isError, true, `${kind}: ${name} 守卫仍拒（${res.text.slice(0, 80)}）`);
    }
  }
});

function cidShort(cid: string): string {
  return cid.replace(/[^a-zA-Z0-9]/g, '').slice(-6);
}
