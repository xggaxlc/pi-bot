import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { validateToolArguments } from '@earendil-works/pi-ai';
import './helpers/hermetic-models.js';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-swarm-plugin-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { platform } = await import('../src/server.js');
const { createSwarmPlugin } = await import('../src/plugins/swarm.js');
const { conversationIdOf } = await import('../src/domain/conversation-id.js');
const { formatSwarmTaskId } = await import('../src/runtime/session-kind.js');

const ctx = BACKGROUND_CONTEXT;
const model = { provider: 'pi-test', modelId: 'test-catalog-levels' };

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

type ToolResult = { output: Array<{ type: string; text: string }>; isError?: boolean };
type Tool = {
  name: string;
  parameters?: { properties?: Record<string, unknown>; additionalProperties?: unknown };
  execute: (args: Record<string, unknown>, api: unknown, context: unknown) => Promise<ToolResult>;
};

const services = (platform as unknown as { services: Record<string, unknown> }).services;
const tools = (createSwarmPlugin(services as never) as unknown as { tools: Tool[] }).tools;
const swarmTool = tools.find((tool) => tool.name === 'swarm')!;
assert.ok(swarmTool, 'swarm 工具必须存在');

const apiFor = (conversationId: string) => ({
  conversationId: conversationIdOf(conversationId),
  snapshot: (doc: unknown, id: unknown, context: unknown) =>
    platform.harnessInstance.snapshot(doc as never, id as never, context as never),
});

const validateSwarmArgs = (args: Record<string, unknown>): Record<string, unknown> =>
  validateToolArguments(
    swarmTool as never,
    { type: 'toolCall', id: 'tc-swarm-test', name: 'swarm', arguments: args } as never,
  ) as Record<string, unknown>;

const callSwarm = (conversationId: string, args: Record<string, unknown>): Promise<ToolResult> =>
  swarmTool.execute(validateSwarmArgs(args), apiFor(conversationId), ctx);

const textOf = (result: ToolResult): string => result.output.map((item) => item.text).join('\n');

async function createBotDm(name: string): Promise<{ botId: string; dm: string }> {
  const bot = platform.store.createBot({ name, model });
  const dm = String((await platform.ensureDmThread(bot.id)).id);
  return { botId: bot.id, dm };
}

/** 与 acp-platform-security 同序：先写会话文档，再补派生读模型 `thread_index`。 */
async function createTaskThread(botId: string, taskId: string): Promise<string> {
  const conversation = await platform.harnessInstance.createConversation({ ownership: { kind: 'ownerless' } }, ctx);
  const cid = String(conversation.id);
  const row = await platform.harnessInstance.commit(
    async (tx) =>
      await platform.threadService.applyThread(tx, conversationIdOf(cid), {
        botId,
        kind: 'task',
        title: '任务会话',
        taskId,
      }),
    ctx,
  );
  platform.threadService.recordThread(row);
  return cid;
}

/** 某类会话实际能拿到的工具名（经扩展解析）。 */
function toolNamesFor(botId: string, thread: { kind: 'dm' | 'task' | 'group'; taskId?: string }): Set<string> {
  const bot = platform.store.getBot(botId)!;
  const exts = platform.threadService.extensionsForThread(bot, thread);
  return new Set(exts.flatMap((ext) => (ext.tools ?? []).map((tool) => tool.name)));
}

test('create 在 DM 下按默认预算创建 Swarm，并让 active 生效', async () => {
  const { dm } = await createBotDm('SwarmToolDefault');
  const res = await callSwarm(dm, { action: 'create', goal: '  Ship feature alpha  \nwith tests  ' });
  assert.equal(Boolean(res.isError), false, textOf(res));

  const active = platform.swarms.getActiveSwarm(dm);
  assert.ok(active, '创建后当前主对话应当有 active Swarm');
  assert.equal(active.title, 'Ship feature alpha', '未传 title 时默认取 goal 首行');
  assert.equal(active.goal, 'Ship feature alpha  \nwith tests');
  assert.equal(active.envId, 'local');
  assert.equal('repoPath' in active, false);
  assert.equal(active.maxMembers, 48);
  assert.equal(active.maxConcurrent, 8);
  assert.equal(active.maxBoardMessages, 400);
  assert.equal(active.maxAutoWakes, 160);
  assert.equal(active.maxDepth, 2);
  assert.equal(active.maxChildrenPerMember, 6);
  assert.ok(active.deadlineAt, '默认预算应当带截止时间');
  assert.equal(active.deadlineAt! - active.createdAt, 180 * 60_000);

  const text = textOf(res);
  assert.match(text, new RegExp(active.id));
  assert.match(text, /Ship feature alpha/);
  assert.match(text, /环境：local/);
  assert.match(text, /预算：成员上限 48 · 并发上限 8 · 层级上限 2 · 单成员下级上限 6 · Bot 消息上限 400 · 连续自动唤醒上限 160/);
  assert.match(text, /已写入主对话 Swarm 锚点卡/);
  assert.match(text, /skill_read\("swarm"\)/);
  assert.doesNotMatch(text, /Kickoff 已触发/);
  assert.match(text, /尚未启动协调者工作会话/);
  assert.match(text, /立刻在当前回合.*action:\s*"add"/);
  assert.match(text, /不要 sleep 或轮询 status/);
  assert.match(text, /懒创建/);

  const conv = await platform.harnessInstance.conversation(conversationIdOf(dm), ctx);
  assert.ok(conv);
  const entries = await conv.entries({ order: 'ascending' }, 200, undefined, ctx);
  assert.ok(
    entries.items.some(
      (entry) => entry.kind === 'app.swarm-card' && (entry.data as { swarmId?: string } | undefined)?.swarmId === active.id,
    ),
    '工具 create 仍应写入主对话 Swarm 锚点卡',
  );
  assert.equal(
    entries.items.some((entry) => entry.kind === 'app.swarm-kickoff'),
    false,
    '工具 create 不应再提交 kickoff 输入',
  );
});

test('工具 schema 不暴露 envId/repoPath/workspace/force，遗留参数忽略且所有成员统一 inherit', async () => {
  const { buildSwarmToolDefinitions } = await import('../src/runtime/acp-platform-bridge/tool-definitions/swarm.js');
  const nativeProps = swarmTool.parameters?.properties ?? {};
  const bridgeSwarm = buildSwarmToolDefinitions().find((def) => def.name === 'swarm')!;
  const bridgeProps = (bridgeSwarm.inputSchema as { properties?: Record<string, unknown> }).properties ?? {};
  for (const key of ['envId', 'repoPath', 'workspace', 'force']) {
    assert.equal(Object.hasOwn(nativeProps, key), false, `原生 swarm 工具不应暴露 ${key}`);
    assert.equal(Object.hasOwn(bridgeProps, key), false, `ACP bridge swarm 工具不应暴露 ${key}`);
  }
  assert.notEqual(swarmTool.parameters?.additionalProperties, false, '原生 swarm schema 需开放以忽略遗留参数');

  // 合法参数仍能通过真实校验链；缺必填或已知字段类型错误仍会被 validateToolArguments 拒绝。
  assert.doesNotThrow(() => validateSwarmArgs({ action: 'status' }));
  assert.throws(() => validateSwarmArgs({}), /action/i);
  assert.throws(() => validateSwarmArgs({ action: 'add', name: 'w', brief: 'b', n: 'bad' }), /n/i);

  const { dm } = await createBotDm('SwarmToolRepo');
  const res = await callSwarm(dm, {
    action: 'create',
    goal: 'Work without managed worktree',
    title: 'Shared Room',
    repoPath: '/tmp/legacy-ignored-repo',
    workspace: 'worktree',
    force: true,
    envId: 'no-such-env',
  });
  assert.equal(Boolean(res.isError), false, textOf(res));
  const active = platform.swarms.getActiveSwarm(dm);
  assert.ok(active);
  assert.equal(active.title, 'Shared Room');
  assert.equal(active.envId, 'local');
  assert.equal('repoPath' in active, false);
  assert.doesNotMatch(textOf(res), /仓库：/);

  const addRes = await callSwarm(dm, {
    action: 'add',
    name: 'worker-a',
    brief: 'shared workspace',
    workspace: 'worktree',
    repoPath: '/tmp/legacy-ignored-repo',
    force: true,
    envId: 'no-such-env',
  });
  assert.equal(Boolean(addRes.isError), false, textOf(addRes));
  const detail = platform.swarms.getActiveSwarm(dm)!;
  const member = detail.members.find((m) => m.name === 'worker-a')!;
  assert.equal('workspaceMode' in member, false);
  assert.equal('workspacePath' in member, false);
  assert.equal('workspaceBranch' in member, false);
  assert.equal('baseCommit' in member, false);

  const statusRes = await callSwarm(dm, { action: 'status' });
  assert.equal(Boolean(statusRes.isError), false, textOf(statusRes));
  assert.match(textOf(statusRes), /环境：local/);
  assert.doesNotMatch(textOf(statusRes), /worktree:/);
  assert.doesNotMatch(textOf(statusRes), /repo=/);

  const killRes = await callSwarm(dm, {
    action: 'kill',
    name: 'worker-a',
    force: true,
    repoPath: '/tmp/legacy-ignored-repo',
    workspace: 'worktree',
    envId: 'no-such-env',
  });
  assert.equal(Boolean(killRes.isError), false, textOf(killRes));
  assert.equal(platform.swarms.getActiveSwarm(dm)!.members.find((m) => m.name === 'worker-a')?.state, 'killed');

  const conflict = await callSwarm(dm, { action: 'create', goal: 'duplicate' });
  assert.equal(conflict.isError, true);
  assert.match(textOf(conflict), /已有未结束 Swarm/);
  assert.match(textOf(conflict), /直接继续用 status\/add\/swarm_post 即可，无需新建/);
});

test('工单 / 分身 / 定时会话拿不到 swarm 管理工具；sw: 成员只挂受控 swarm-worker，主对话管理入口仍被拒', async () => {
  const { botId, dm } = await createBotDm('SwarmToolNonDm');
  const dmTools = toolNamesFor(botId, { kind: 'dm' });
  assert.equal(dmTools.has('swarm'), true, '主对话应当拿到 swarm 管理工具');
  assert.equal(dmTools.has('swarm_post'), true, '主对话应当拿到 swarm_post');
  assert.equal(dmTools.has('swarm_read'), true, '主对话应当拿到 swarm_read');

  const scenarios: Array<{
    label: string;
    taskId: string;
    memberTools?: string[];
  }> = [
    { label: '工单会话', taskId: 'task_swarm_tool_non_dm' },
    { label: '分身会话', taskId: `sa_swarm_tool_${Date.now()}` },
    { label: '定时任务会话', taskId: `sched:swarm_tool_${Date.now()}` },
    {
      label: 'Swarm 成员会话',
      taskId: formatSwarmTaskId('sw_tool', 'worker'),
      memberTools: ['swarm', 'swarm_post', 'swarm_read', 'swarm_status'],
    },
  ];
  for (const scenario of scenarios) {
    const names = toolNamesFor(botId, { kind: 'task', taskId: scenario.taskId });
    if (scenario.memberTools) {
      assert.equal(names.has('swarm'), true, `${scenario.label}应拿到受控 swarm 工具`);
    } else {
      assert.equal(names.has('swarm'), false, `${scenario.label}不能拿到 swarm 管理工具`);
    }
    if (scenario.memberTools) {
      for (const workerTool of scenario.memberTools) {
        assert.equal(names.has(workerTool), true, `${scenario.label}应当保留成员协作工具 ${workerTool}`);
      }
    } else {
      assert.equal(names.has('swarm_post'), false, `${scenario.label}不应拿到协调者 swarm_post`);
      assert.equal(names.has('swarm_read'), false, `${scenario.label}不应拿到协调者 swarm_read`);
    }

    const cid = await createTaskThread(botId, scenario.taskId);
    const res = await callSwarm(cid, { action: 'create', goal: `${scenario.label} should be rejected` });
    assert.equal(res.isError, true, `${scenario.label}的 swarm create 必须被拒`);
    assert.match(textOf(res), /只能在主对话中使用/, scenario.label);
  }
  assert.equal(platform.swarms.getActiveSwarm(dm), undefined, '非主对话被拒后不应留下 active Swarm');

  // 对照：同一 Bot 的主对话里 create 仍然成功。
  const ok = await callSwarm(dm, { action: 'create', goal: 'DM still creates swarm' });
  assert.equal(Boolean(ok.isError), false, textOf(ok));
  assert.ok(platform.swarms.getActiveSwarm(dm), '主对话 create 后应当有 active Swarm');
});

test('swc: 协调者工作会话拿到常驻 swarm-coordinator 工具；create 被拒；守卫只接受协调者会话', async () => {
  const { createSwarmCoordinatorPlugin } = await import('../src/plugins/swarm.js');
  const { formatSwarmCoordinatorTaskId } = await import('../src/runtime/session-kind.js');
  const { botId, dm } = await createBotDm('SwarmToolCoordinator');
  const created = await callSwarm(dm, { action: 'create', goal: 'coordinator work session tools', skipKickoff: true });
  assert.equal(Boolean(created.isError), false, textOf(created));
  const active = platform.swarms.getActiveSwarm(dm);
  assert.ok(active);
  const workCid = await platform.swarms.ensureCoordinatorWorkConversation(active!.id);
  assert.notEqual(workCid, dm);

  const names = toolNamesFor(botId, { kind: 'task', taskId: formatSwarmCoordinatorTaskId(active!.id) });
  for (const toolName of ['swarm', 'swarm_post', 'swarm_read']) {
    assert.equal(names.has(toolName), true, `协调者工作会话应拿到 ${toolName}`);
  }
  const exts = platform.threadService.extensionsForThread(platform.store.getBot(botId)!, {
    kind: 'task',
    taskId: formatSwarmCoordinatorTaskId(active!.id),
  });
  assert.equal(exts.some((e) => e.name === 'swarm-coordinator'), true);
  assert.equal(exts.some((e) => e.name === 'swarm'), false);

  const coordinatorTools = (createSwarmCoordinatorPlugin(services as never) as unknown as { tools: Tool[] }).tools;
  for (const tool of coordinatorTools) {
    assert.notEqual((tool as any).deferred, true, `${tool.name} 应为常驻（非 deferred）`);
  }
  const coordSwarm = coordinatorTools.find((tool) => tool.name === 'swarm')!;
  const coordPost = coordinatorTools.find((tool) => tool.name === 'swarm_post')!;
  const coordRead = coordinatorTools.find((tool) => tool.name === 'swarm_read')!;
  const coordActionDesc = ((coordSwarm as any).parameters?.properties?.action?.description ?? '') as string;
  assert.match(coordActionDesc, /工作会话不能 create/);
  assert.equal(coordActionDesc.includes('create /'), false);
  const realApi = (conversationId: string) => ({
    conversationId: conversationIdOf(conversationId),
    snapshot: (doc: unknown, id: unknown, context: unknown) =>
      platform.harnessInstance.snapshot(doc as never, id as never, context as never),
  });

  const refusedCreate = await coordSwarm.execute({ action: 'create', goal: 'nested from work' }, realApi(workCid), ctx);
  assert.equal(refusedCreate.isError, true);
  assert.match(textOf(refusedCreate), /create 只能在用户主对话中发起/);
  assert.equal(platform.swarms.listSwarms({ botId }).length, 1, '工作会话 create 被拒后不应新建 Swarm');

  const statusRes = await coordSwarm.execute({ action: 'status' }, realApi(workCid), ctx);
  assert.equal(Boolean(statusRes.isError), false, textOf(statusRes));
  const posted = await coordPost.execute({ body: 'coordinator plugin post' }, realApi(workCid), ctx);
  assert.equal(Boolean(posted.isError), false, textOf(posted));
  const readRes = await coordRead.execute({ limit: 10 }, realApi(workCid), ctx);
  assert.equal(Boolean(readRes.isError), false, textOf(readRes));
  assert.match(textOf(readRes), /coordinator plugin post/);

  const refusedDm = await coordSwarm.execute({ action: 'status' }, realApi(dm), ctx);
  assert.equal(refusedDm.isError, true);
  assert.match(textOf(refusedDm), /这个工具只能在 Swarm 协调者会话里调用/);

  const dmTools = (createSwarmPlugin(services as never) as unknown as { tools: Tool[] }).tools;
  const dmSwarmOnly = dmTools.find((tool) => tool.name === 'swarm')!;
  const dmActionDesc = ((dmSwarmOnly as any).parameters?.properties?.action?.description ?? '') as string;
  assert.match(dmActionDesc, /create \//);
  const dmFallbackOnWork = await dmSwarmOnly.execute({ action: 'status' }, realApi(workCid), ctx);
  assert.equal(Boolean(dmFallbackOnWork.isError), false, textOf(dmFallbackOnWork));
});

test('会话文档 kind=dm 但不是该 Bot 的主对话时仍被 isBotDm 拒绝', async () => {
  const { dm } = await createBotDm('SwarmToolNotBotDm');
  const guarded = createSwarmPlugin({
    ...services,
    isBotDm: async () => false,
  } as never) as unknown as { tools: Tool[] };
  const guardedTool = guarded.tools.find((tool) => tool.name === 'swarm')!;
  const res = await guardedTool.execute({ action: 'create', goal: 'should reject non-bot-dm' }, apiFor(dm), ctx);
  assert.equal(res.isError, true);
  assert.match(textOf(res), /只能在主对话中使用/);
  assert.equal(platform.swarms.getActiveSwarm(dm), undefined, 'isBotDm 拒绝后不应创建 Swarm');

  for (const [name, args] of [
    ['swarm_post', { body: 'should reject non-bot-dm' }],
    ['swarm_read', {}],
  ] as const) {
    const tool = guarded.tools.find((item) => item.name === name)!;
    const out = await tool.execute(args, apiFor(dm), ctx);
    assert.equal(out.isError, true, `${name} 应被 isBotDm 拒绝`);
    assert.match(textOf(out), /当前会话不是主对话协调者/);
  }
});

test('create 在只读远程环境时拒绝（从 Bot defaultEnv / 会话 env 推导）', async () => {
  const { upsertEnvironment } = await import('../src/domain/environments.js');
  const { AppThread } = await import('../src/domain/docs.js');
  upsertEnvironment({
    id: 'ro-env-tool',
    name: 'ReadOnlyToolEnv',
    description: '',
    host: '127.0.0.1',
    port: 22,
    user: 'ubuntu',
    cwd: '/tmp',
    enabled: true,
    readOnly: true,
  });
  const roBot = platform.store.createBot({ name: 'SwarmToolReadOnlyEnv', model, defaultEnv: 'ro-env-tool' });
  const roDm = String((await platform.ensureDmThread(roBot.id)).id);
  const res = await callSwarm(roDm, { action: 'create', goal: 'readonly env should fail', envId: 'local' });
  assert.equal(res.isError, true);
  assert.match(textOf(res), /只读/);
  assert.match(textOf(res), /ReadOnlyToolEnv/);
  assert.equal(platform.swarms.getActiveSwarm(roDm), undefined, '只读环境拒绝后不应留下 active Swarm');

  // 会话 env 优先于 Bot defaultEnv：设为 local 后允许创建，即使多传只读 envId 也会被忽略。
  await platform.harnessInstance.commit(async (tx) => {
    const doc = await tx.doc(AppThread, conversationIdOf(roDm));
    doc.env = 'local';
  }, ctx);
  const allowed = await callSwarm(roDm, { action: 'create', goal: 'thread env local wins', envId: 'ro-env-tool' });
  assert.equal(Boolean(allowed.isError), false, textOf(allowed));
  assert.equal(platform.swarms.getActiveSwarm(roDm)?.envId, 'local');
});

test('create 在 ACP Bot 成功，在未知环境和空 goal 时拒绝，且忽略多余 envId', async () => {
  const { dm } = await createBotDm('SwarmToolReject');

  const acpBot = platform.store.createBot({ name: 'SwarmToolAcp', model, acpAgentId: 'fake-acp' });
  const acpDm = String((await platform.ensureDmThread(acpBot.id)).id);
  const acp = await callSwarm(acpDm, { action: 'create', goal: 'acp coordinator creates swarm' });
  assert.equal(Boolean(acp.isError), false, textOf(acp));
  assert.ok(platform.swarms.getActiveSwarm(acpDm), 'ACP Bot 主对话应能创建 Swarm');

  const unknownBot = platform.store.createBot({ name: 'SwarmToolUnknownEnv', model, defaultEnv: 'no-such-env' });
  const unknownDm = String((await platform.ensureDmThread(unknownBot.id)).id);
  const badEnv = await callSwarm(unknownDm, { action: 'create', goal: 'bad env', envId: 'local' });
  assert.equal(badEnv.isError, true);
  assert.match(textOf(badEnv), /未知远程环境/);
  assert.equal(platform.swarms.getActiveSwarm(unknownDm), undefined, '未知环境拒绝后不应留下 active Swarm');

  for (const args of [{ action: 'create' }, { action: 'create', goal: '   ' }]) {
    const empty = await callSwarm(dm, args);
    assert.equal(empty.isError, true);
    assert.match(textOf(empty), /goal/);
  }
  assert.equal(platform.swarms.getActiveSwarm(dm), undefined, '拒绝时不应留下 active Swarm');

  // 回归：工具和服务层即使收到遗留多传的 envId，也一律忽略并继承当前会话环境。
  for (const extraEnvId of ['mac', 'ro-env-tool', 'no-such-env']) {
    const { dm: igDm } = await createBotDm(`SwarmToolIgnore-${extraEnvId}`);
    const ok = await callSwarm(igDm, { action: 'create', goal: `ignore ${extraEnvId}`, envId: extraEnvId });
    assert.equal(Boolean(ok.isError), false, textOf(ok));
    assert.equal(platform.swarms.getActiveSwarm(igDm)?.envId, 'local');
  }
  const { botId: svcBotId, dm: svcDm } = await createBotDm('SwarmSvcIgnoreEnv');
  const svcRes = await platform.swarms.createSwarm({
    botId: svcBotId,
    conversationId: svcDm,
    goal: 'service ignores legacy envId',
    ...({ envId: 'no-such-env' } as Record<string, unknown>),
  });
  assert.equal(svcRes.ok, true, svcRes.ok ? '' : svcRes.message);
  if (svcRes.ok) assert.equal(svcRes.swarm.envId, 'local');
});

test('A4: swarm tool actions no longer classify removed repoPath/worktree/force branches as platform.write', () => {
  const { approvals: createApprovals } = (platform as unknown as { approvals: { capabilityOf: (...args: unknown[]) => { capability?: string; reason: string } } });
  const capOf = (tool: string, args: Record<string, unknown>, remote?: unknown) =>
    createApprovals.capabilityOf(tool, args, '/tmp/ws', '/tmp/uploads', [], remote);

  assert.equal(capOf('swarm', { action: 'create', goal: 'g', repoPath: '/opt/repo' }, { id: 'dev-box' }).capability, undefined);
  assert.equal(capOf('swarm', { action: 'create', goal: 'plain' }).capability, undefined);
  assert.equal(capOf('swarm', { action: 'add', name: 'w', brief: 'b', workspace: 'worktree', repoPath: '/opt/repo' }, { id: 'dev-box' }).capability, undefined);
  assert.equal(capOf('swarm', { action: 'add', name: 'w', brief: 'b' }).capability, undefined);
  assert.equal(capOf('swarm', { action: 'kill', name: 'w', force: true }).capability, undefined);
  assert.equal(capOf('swarm', { action: 'kill', name: 'w' }).capability, undefined);
  assert.equal(capOf('swarm', { action: 'status' }).capability, undefined);
  assert.equal(capOf('swarm', { action: 'close' }).capability, undefined);
});

test('P2: overview preserves groups when omitted, clips long fields, terminal guards close/kill, and goal/brief/maxMembers checks trigger early', async () => {
  const { botId, dm } = await createBotDm('SwarmReviewP2');
  const hugeGoal = 'x'.repeat(9000);
  const badGoal = await callSwarm(dm, { action: 'create', goal: hugeGoal });
  assert.equal(badGoal.isError, true);

  const created = await callSwarm(dm, { action: 'create', goal: 'review p2 checks' });
  assert.equal(Boolean(created.isError), false, textOf(created));
  const active = platform.swarms.getActiveSwarm(dm)!;

  const setOverview = await callSwarm(dm, {
    action: 'overview',
    summary: 's'.repeat(1200),
    groups: [{ id: 'g'.repeat(80), title: 't'.repeat(150), status: 'in_progress', note: 'n'.repeat(700) }],
  });
  assert.equal(Boolean(setOverview.isError), false, textOf(setOverview));
  const afterSet = platform.swarms.getSwarm(active.id)!;
  assert.equal(afterSet.overview!.summary!.length, 1000);
  assert.equal(afterSet.overview!.groups[0]!.id.length, 64);
  assert.equal(afterSet.overview!.groups[0]!.title.length, 120);
  assert.equal(afterSet.overview!.groups[0]!.note!.length, 500);

  const summaryOnly = await callSwarm(dm, { action: 'overview', summary: 'updated summary' });
  assert.equal(Boolean(summaryOnly.isError), false);
  assert.equal(platform.swarms.getSwarm(active.id)!.overview!.groups.length, 1);

  const tooMany = await platform.swarms.addMembers({ swarmId: active.id, name: 'm', brief: 'hi', n: 999 });
  assert.equal(tooMany.ok, false);
  assert.match(tooMany.message, /超出成员上限/);

  const tooLongBrief = await platform.swarms.addMembers({ swarmId: active.id, name: 'm', brief: 'b'.repeat(8200) });
  assert.equal(tooLongBrief.ok, false);
  assert.match(tooLongBrief.message, /8192/);

  // Worker 3 tools execute smoke check.
  const { createSwarmWorkerPlugin } = await import('../src/plugins/swarm.js');
  const added = await platform.swarms.addMembers({ swarmId: active.id, name: 'wk', brief: 'initial brief' });
  assert.equal(added.ok, true, added.message);
  const member = added.members![0]!;
  const workerTools = (createSwarmWorkerPlugin(services as never) as unknown as { tools: Tool[] }).tools;
  const wStatus = workerTools.find((t) => t.name === 'swarm_status')!;
  const wPost = workerTools.find((t) => t.name === 'swarm_post')!;
  const wRead = workerTools.find((t) => t.name === 'swarm_read')!;
  assert.equal(Boolean((await wStatus.execute({}, apiFor(member.conversationId), ctx)).isError), false);
  assert.equal(Boolean((await wPost.execute({ body: 'hello @coordinator', kind: 'brief' }, apiFor(member.conversationId), ctx)).isError), false);
  const readRes = await wRead.execute({ afterSeq: 0, limit: 10 }, apiFor(member.conversationId), ctx);
  assert.equal(Boolean(readRes.isError), false);
  assert.match(textOf(readRes), /hello @coordinator/);

  // Terminal guards on closeSwarm and killMember.
  const closed1 = await platform.swarms.closeSwarm({ swarmId: active.id, outcome: 'completed' });
  assert.equal(closed1.ok, true);
  const closed2 = await platform.swarms.closeSwarm({ swarmId: active.id, outcome: 'completed' });
  assert.equal(closed2.ok, false);
  const killClosed = await platform.swarms.killMember({ swarmId: active.id, name: 'wk' });
  assert.equal(killClosed.ok, false);

  // stopSwarmsForBot cancels active swarms for a deleted bot.
  const created2 = await callSwarm(dm, { action: 'create', goal: 'second swarm' });
  assert.equal(Boolean(created2.isError), false);
  const active2 = platform.swarms.getActiveSwarm(dm)!;
  assert.equal(await platform.swarms.stopSwarmsForBot(botId), 1);
  assert.equal(platform.swarms.getSwarm(active2.id)?.status, 'cancelled');
});

test('swarm-worker 原生插件：受限 add/kill 端到端，越权 kill 与伪造 fork 被服务端拒绝', async () => {
  const { botId, dm } = await createBotDm('SwarmWorkerE2E');
  const created = await platform.swarms.createSwarm({
    botId,
    conversationId: dm,
    title: 'Worker E2E',
    goal: 'Verify native worker plugin tree operations',
    maxDepth: 2,
    maxChildrenPerMember: 2,
    maxMembers: 6,
    skipKickoff: true,
  });
  assert.equal(created.ok, true);
  if (!created.ok) return;
  const swId = created.swarm.id;
  const lead = (await platform.swarms.addMembers({ swarmId: swId, name: 'lead', brief: 'lead task' })).members![0]!;
  const peer = (await platform.swarms.addMembers({ swarmId: swId, name: 'peer', brief: 'peer task' })).members![0]!;

  const { createSwarmWorkerPlugin } = await import('../src/plugins/swarm.js');
  const workerTools = (createSwarmWorkerPlugin(services as never) as unknown as { tools: Tool[] }).tools;
  const scoped = workerTools.find((t) => t.name === 'swarm')!;
  const scopedProps = scoped.parameters?.properties ?? {};
  assert.equal(Object.hasOwn(scopedProps, 'fork'), true);
  assert.match(
    String((scopedProps.fork as { description?: string } | undefined)?.description ?? ''),
    /仅可 fork 自己或自己子树内的存活成员/,
  );
  const callWorker = (conversationId: string, args: Record<string, unknown>) =>
    scoped.execute(args, apiFor(conversationId), ctx);

  const added = await callWorker(lead.conversationId, { action: 'add', name: 'sub-1', brief: 'child task' });
  assert.equal(Boolean(added.isError), false, textOf(added));
  const child = platform.swarms.getSwarm(swId)!.members.find((m) => m.name === 'sub-1')!;
  assert.equal(child.parentName, 'lead');
  assert.equal(child.depth, 2);

  const killPeer = await callWorker(lead.conversationId, { action: 'kill', name: peer.name });
  assert.equal(killPeer.isError, true);
  assert.match(textOf(killPeer), /无权终止/);

  const forgedFork = await callWorker(lead.conversationId, {
    action: 'add',
    name: 'evil',
    brief: 'forge fork',
    fork: 'coordinator',
  });
  assert.equal(forgedFork.isError, true);
  assert.match(textOf(forgedFork), /coordinator/);

  const globalAction = await callWorker(lead.conversationId, { action: 'close' });
  assert.equal(globalAction.isError, true);
  assert.match(textOf(globalAction), /仅允许调用 add/);

  const killOwn = await callWorker(lead.conversationId, { action: 'kill', name: 'sub-1', reason: 'done' });
  assert.equal(Boolean(killOwn.isError), false, textOf(killOwn));
  assert.equal(platform.swarms.getSwarm(swId)!.members.find((m) => m.name === 'sub-1')?.state, 'killed');

  // Re-adding after kill and killing the new child works cleanly.
  const second = await callWorker(lead.conversationId, { action: 'add', name: 'sub-2', brief: 'second child' });
  assert.equal(Boolean(second.isError), false, textOf(second));
  const cascade = await callWorker(lead.conversationId, { action: 'kill', name: 'sub-2' });
  assert.equal(Boolean(cascade.isError), false, textOf(cascade));
  assert.equal(platform.swarms.getSwarm(swId)!.members.find((m) => m.name === 'sub-2')?.state, 'killed');
  await platform.swarms.closeSwarm({ swarmId: swId, outcome: 'completed' });
});

test('stopSwarmsForBot waits for busy mutation lock and only counts closed swarms', async () => {
  const { withSwarmMutationLock } = await import('../src/runtime/swarm/service-controls.js');
  const { botId, dm } = await createBotDm('SwarmStopBusy');
  const created = await platform.swarms.createSwarm({
    botId,
    conversationId: dm,
    title: 'StopBusy',
    goal: 'stop while lock busy',
    skipKickoff: true,
  });
  assert.equal(created.ok, true);
  if (!created.ok) return;
  const swarmId = created.swarm.id;

  let releaseLock!: () => void;
  let lockEntered!: () => void;
  const entered = new Promise<void>((resolve) => {
    lockEntered = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    releaseLock = resolve;
  });
  const holding = withSwarmMutationLock(platform.db.db, swarmId, async () => {
    lockEntered();
    await gate;
  });
  await entered;
  let stopSettled = false;
  const stopPromise = platform.swarms.stopSwarmsForBot(botId).then((count) => {
    stopSettled = true;
    return count;
  });
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(stopSettled, false, 'stopSwarmsForBot must wait for the busy mutation lock instead of giving up');
  releaseLock();
  await holding;
  assert.equal(await stopPromise, 1);
  assert.equal(platform.swarms.getSwarm(swarmId)?.status, 'cancelled');
});
