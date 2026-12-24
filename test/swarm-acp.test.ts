import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { fileURLToPath } from 'node:url';
import './helpers/hermetic-models.js';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-swarm-acp-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { platform } = await import('../src/server.js');
const { saveAcpConfig } = await import('../src/domain/acp-config.js');
const { saveEnvironments } = await import('../src/domain/environments.js');
const { AppThread } = await import('../src/domain/docs.js');
const { createSwarmPlugin } = await import('../src/plugins/swarm.js');
const {
  runSwarmPostTool,
  runSwarmReadTool,
  runSwarmStatusTool,
} = await import('../src/runtime/swarm/tool-actions.js');

const ctx = BACKGROUND_CONTEXT;
const model = { provider: 'pi-test', modelId: 'test-catalog-levels' };
const fixturePath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/fake-acp-agent.mjs');

saveAcpConfig({
  acpAgents: {
    'fake-acp-agent': { name: 'Fake ACP', command: process.execPath, args: [fixturePath] },
    'disabled-acp': { name: 'Disabled ACP', command: process.execPath, args: [fixturePath], enabled: false },
  },
});

after(async () => {
  const { closeAllAcpClients } = await import('../src/runtime/acp/manager/index.js');
  await closeAllAcpClients();
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

async function newSwarm(name: string, envId?: string): Promise<{ botId: string; dm: string; swarmId: string }> {
  const bot = platform.store.createBot({ name, model, ...(envId ? { defaultEnv: envId } : {}) });
  const dm = String((await platform.ensureDmThread(bot.id)).id);
  const created = await platform.swarms.createSwarm({
    botId: bot.id,
    conversationId: dm,
    goal: `ACP swarm ${name}`,
    skipKickoff: true,
  });
  assert.equal(created.ok, true, created.ok ? '' : created.message);
  if (!created.ok) throw new Error(created.message);
  return { botId: bot.id, dm, swarmId: created.swarm.id };
}

type ToolResult = { output: Array<{ type: string; text: string }>; isError?: boolean };
type Tool = { name: string; execute: (args: Record<string, unknown>, api: unknown, context: unknown) => Promise<ToolResult> };

async function waitMemberIdle(swarmId: string, name: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const member = platform.swarms.getSwarm(swarmId)?.members.find((m) => m.name === name);
    if (member && member.state !== 'working') return;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`member ${name} stayed working in ${swarmId}`);
}

const services = (platform as unknown as { services: Record<string, unknown> }).services;

test('addMembers(acpAgentId): fork / 未知 / 停用 / 跨智能体前缀 校验', async () => {
  const { swarmId } = await newSwarm('AcpAddValidation');

  const crossPrefix = await platform.swarms.addMembers({
    swarmId, name: 'a0', brief: 'b', acpAgentId: 'fake-acp-agent', model: 'acp:other-agent/foo',
  });
  assert.equal(crossPrefix.ok, false);
  assert.match(crossPrefix.message, /不能跨智能体/);

  const withFork = await platform.swarms.addMembers({
    swarmId, name: 'a3', brief: 'b', acpAgentId: 'fake-acp-agent', fork: 'coordinator',
  });
  assert.equal(withFork.ok, false);
  assert.match(withFork.message, /fork/);
  assert.match(withFork.message, /暂不支持/);

  const unknown = await platform.swarms.addMembers({
    swarmId, name: 'a4', brief: 'b', acpAgentId: 'ghost-acp',
  });
  assert.equal(unknown.ok, false);
  assert.match(unknown.message, /未知的 ACP 智能体「ghost-acp」/);
  assert.match(unknown.message, /fake-acp-agent/);
  assert.doesNotMatch(unknown.message, /disabled-acp/, '可用列表只列启用的 id');

  const disabled = await platform.swarms.addMembers({
    swarmId, name: 'a5', brief: 'b', acpAgentId: 'disabled-acp',
  });
  assert.equal(disabled.ok, false);
  assert.match(disabled.message, /停用/);

  assert.equal(platform.swarms.getSwarm(swarmId)!.members.length, 0, '校验失败不应留下成员行');
});

test('addMembers(acpAgentId): 原型链键（toString / constructor / valueOf / hasOwnProperty）按未知智能体拒绝、不落行', async () => {
  const { swarmId } = await newSwarm('AcpProtoKeys');
  for (const key of ['toString', 'constructor', 'valueOf', 'hasOwnProperty']) {
    const res = await platform.swarms.addMembers({
      swarmId, name: `p-${key.toLowerCase()}`, brief: 'b', acpAgentId: key,
    });
    assert.equal(res.ok, false, `${key} 不能被当成合法 ACP 智能体`);
    assert.match(res.message, new RegExp(`未知的 ACP 智能体「${key}」`));
    assert.match(res.message, /fake-acp-agent/, '错误里应列出可用 id');
  }
  assert.equal(platform.swarms.getSwarm(swarmId)!.members.length, 0, '原型链键不应落成员行');
});

test('addMembers(acpAgentId): 远程环境 Swarm 拒绝 ACP 成员（不落行、不建会话），遗留 workspace 与批量都一样', async () => {
  saveEnvironments({
    'mock-swarm-remote': {
      id: 'mock-swarm-remote',
      name: '模拟远端',
      description: 'Mock SSH host',
      host: '127.0.0.1',
      port: 2222,
      user: 'tester',
      cwd: '/srv/app',
      enabled: true,
    },
  });
  const { swarmId } = await newSwarm('AcpRemoteEnv', 'mock-swarm-remote');
  assert.equal(platform.swarms.getSwarm(swarmId)!.envId, 'mock-swarm-remote', 'Swarm 确实建在远程环境上');

  for (const extra of [{}, { workspace: 'worktree' }] as const) {
    const label = 'workspace' in extra ? 'legacy-worktree' : 'default';
    const rejected = await platform.swarms.addMembers({
      swarmId, name: `acp-${label}`, brief: 'do acp work', acpAgentId: 'fake-acp-agent',
      ...(extra as Record<string, unknown>),
    });
    assert.equal(rejected.ok, false, `远程环境 (${label}) 不应接受 ACP 成员`);
    assert.match(rejected.message, /只支持本机环境（local）/);
    assert.match(rejected.message, /mock-swarm-remote/);
    assert.match(rejected.message, /model/);
  }

  // 批量（n / tasks）：整批拒绝，不会先建出前几个成员。
  const byCount = await platform.swarms.addMembers({
    swarmId, name: 'acp-count', brief: 'b', acpAgentId: 'fake-acp-agent', n: 2,
  });
  assert.equal(byCount.ok, false);
  assert.match(byCount.message, /只支持本机环境（local）/);
  const byTasks = await platform.swarms.addMembers({
    swarmId, name: 'acp-shard', brief: 'b', acpAgentId: 'fake-acp-agent', tasks: ['a', 'b'],
  });
  assert.equal(byTasks.ok, false);
  assert.match(byTasks.message, /只支持本机环境（local）/);

  assert.equal(platform.swarms.getSwarm(swarmId)!.members.length, 0, '远程环境拒绝后不应留下成员行');
  const memberThreads = platform.db.db
    .prepare('SELECT COUNT(*) AS n FROM thread_index WHERE task_id LIKE ?')
    .get(`sw:${swarmId}:%`) as { n: number };
  assert.equal(memberThreads.n, 0, '被拒的 ACP 成员不应建出成员会话');
});

test('addMembers(acpAgentId): 合法添加落空模型字段、保存 acpAgentId、会话不传 model/thinkingLevel', async () => {
  const { swarmId } = await newSwarm('AcpAddOk');
  const added = await platform.swarms.addMembers({
    swarmId,
    name: 'acp-w1',
    brief: 'do acp work',
    acpAgentId: '  fake-acp-agent  ',
  });
  assert.equal(added.ok, true, added.message);
  const member = added.members![0]!;
  assert.equal(member.acpAgentId, 'fake-acp-agent');
  assert.equal(member.modelProvider, undefined);
  assert.equal(member.modelId, undefined);
  assert.equal(member.thinkingLevel, undefined);

  const detail = platform.swarms.getSwarm(swarmId)!;
  const listed = detail.members.find((m) => m.name === 'acp-w1')!;
  assert.equal(listed.acpAgentId, 'fake-acp-agent');
  assert.equal(listed.modelId, undefined);

  const row = platform.db.db
    .prepare("SELECT acp_agent_id, model_provider, model_id, thinking_level FROM swarm_members WHERE swarm_id = ? AND name = 'acp-w1'")
    .get(swarmId) as { acp_agent_id: string; model_provider: string; model_id: string; thinking_level: string };
  assert.equal(row.acp_agent_id, 'fake-acp-agent');
  assert.equal(row.model_provider, '');
  assert.equal(row.model_id, '');
  assert.equal(row.thinking_level, '');

  const thread = await platform.harnessInstance.snapshot(AppThread, (await import('../src/domain/conversation-id.js')).conversationIdOf(member.conversationId), ctx);
  assert.ok(thread, '成员会话线程文档应存在');
  assert.equal(thread!.model, undefined, 'ACP 成员会话不应写入原生模型覆盖');
  assert.equal(thread!.thinkingLevel, undefined, 'ACP 成员会话不应写入思考等级覆盖');

  // 原生成员对照：照旧解析模型并落字段。
  const native = await platform.swarms.addMembers({ swarmId, name: 'nat-w1', brief: 'native work' });
  assert.equal(native.ok, true, native.message);
  const nativeMember = native.members![0]!;
  assert.equal(nativeMember.acpAgentId, undefined);
  assert.ok(nativeMember.modelId, '原生成员仍应解析模型');
});

test('addMembers 与 switchMemberModel 支持 ACP 成员指定与切换模型/思考等级（未探测放行，跨前缀拒绝）', async () => {
  const { swarmId } = await newSwarm('AcpSwitchModel');
  const added = await platform.swarms.addMembers({
    swarmId,
    name: 'acp-w',
    brief: 'do acp work',
    acpAgentId: 'fake-acp-agent',
    model: 'gemini-4-neon',
    thinkingLevel: 'xhigh',
  });
  assert.equal(added.ok, true, added.message);
  const initial = added.members![0]!;
  assert.equal(initial.acpAgentId, 'fake-acp-agent');
  assert.equal(initial.modelProvider, 'acp:fake-acp-agent');
  assert.equal(initial.modelId, 'gemini-4-neon');
  assert.equal(initial.thinkingLevel, 'xhigh');

  const initialThread = await platform.harnessInstance.snapshot(
    AppThread,
    (await import('../src/domain/conversation-id.js')).conversationIdOf(initial.conversationId),
    ctx,
  );
  assert.deepEqual(initialThread!.model, { provider: 'acp:fake-acp-agent', modelId: 'gemini-4-neon' });
  assert.equal(initialThread!.thinkingLevel, 'xhigh');

  await waitMemberIdle(swarmId, 'acp-w');
  const crossSwitch = await platform.swarms.switchMemberModel({
    swarmId, name: 'acp-w', model: 'acp:other-agent/foo',
  });
  assert.equal(crossSwitch.ok, false);
  assert.match(crossSwitch.message, /不能跨智能体/);

  const res = await platform.swarms.switchMemberModel({
    swarmId, name: 'acp-w', model: 'gemini-4-hydrogen', thinkingLevel: 'low', wake: false,
  });
  assert.equal(res.ok, true, res.message);
  const after = platform.swarms.getSwarm(swarmId)!.members.find((m) => m.name === 'acp-w')!;
  assert.equal(after.acpAgentId, 'fake-acp-agent');
  assert.equal(after.modelProvider, 'acp:fake-acp-agent');
  assert.equal(after.modelId, 'gemini-4-hydrogen');
  assert.equal(after.thinkingLevel, 'low');

  const switchedThread = await platform.harnessInstance.snapshot(
    AppThread,
    (await import('../src/domain/conversation-id.js')).conversationIdOf(after.conversationId),
    ctx,
  );
  assert.deepEqual(switchedThread!.model, { provider: 'acp:fake-acp-agent', modelId: 'gemini-4-hydrogen' });
  assert.equal(switchedThread!.thinkingLevel, 'low');

  const statusText = await runSwarmStatusTool(platform.swarms, {
    botId: after.botId,
    conversationId: platform.swarms.getSwarm(swarmId)!.coordinatorConversationId,
  });
  assert.match(statusText.text, /ACP:fake-acp-agent\/gemini-4-hydrogen/);
  assert.match(statusText.text, /思考:low/);
});

test('swarm 管理工具 add 透传 acpAgentId（tool-actions 委托）', async () => {
  const { botId, dm, swarmId } = await newSwarm('AcpToolAdd');
  const tools = (createSwarmPlugin(services as never) as unknown as { tools: Tool[] }).tools;
  const swarmTool = tools.find((tool) => tool.name === 'swarm')!;
  const api = {
    conversationId: (await import('../src/domain/conversation-id.js')).conversationIdOf(dm),
    snapshot: (doc: unknown, id: unknown, context: unknown) =>
      platform.harnessInstance.snapshot(doc as never, id as never, context as never),
  };
  const res = await swarmTool.execute(
    { action: 'add', name: 'acp-tool', brief: 'acp via tool', acpAgentId: 'fake-acp-agent' },
    api,
    ctx,
  );
  assert.equal(Boolean(res.isError), false, res.output.map((o) => o.text).join('\n'));
  const member = platform.swarms.getSwarm(swarmId)!.members.find((m) => m.name === 'acp-tool')!;
  assert.equal(member.acpAgentId, 'fake-acp-agent');
  assert.equal(member.botId, botId);
});

test('createSwarm 对 ACP Bot 拒绝原生 kickoff 路径，skipKickoff 工具路径成功且不写原生 input', async () => {
  const acpBot = platform.store.createBot({ name: 'AcpCoord', model, acpAgentId: 'fake-acp-agent' });
  const acpDm = String((await platform.ensureDmThread(acpBot.id)).id);

  const rejected = await platform.swarms.createSwarm({ botId: acpBot.id, conversationId: acpDm, goal: 'no native kickoff' });
  assert.equal(rejected.ok, false);
  if (!rejected.ok) {
    assert.equal(rejected.code, 'bad_args');
    assert.match(rejected.message, /\/skill:swarm/);
    assert.match(rejected.message, /swarm 工具/);
  }
  assert.equal(platform.swarms.getActiveSwarm(acpDm), undefined);

  const created = await platform.swarms.createSwarm({
    botId: acpBot.id,
    conversationId: acpDm,
    goal: 'acp coordinator via tool',
    skipKickoff: true,
  });
  assert.equal(created.ok, true, created.ok ? '' : created.message);
  if (created.ok) assert.equal(created.swarm.botId, acpBot.id);
  const conv = await platform.harnessInstance.conversation(
    (await import('../src/domain/conversation-id.js')).conversationIdOf(acpDm),
    ctx,
  );
  assert.ok(conv);
  const entries = await conv!.entries({ order: 'ascending' }, 200, undefined, ctx);
  assert.ok(entries.items.some((entry) => entry.kind === 'app.swarm-card'), '仍应写入锚点卡');
  assert.equal(entries.items.some((entry) => entry.kind === 'app.swarm-kickoff'), false, 'ACP 协调者不得写原生 kickoff input');
});

test('共享工具动作按会话上下文分派：DM=coordinator，成员=成员名；killed 成员被拒', async () => {
  const { botId, dm, swarmId } = await newSwarm('AcpToolActions');
  const added = await platform.swarms.addMembers({
    swarmId, name: 'acp-w', brief: 'initial brief', acpAgentId: 'fake-acp-agent',
  });
  assert.equal(added.ok, true, added.message);
  const member = added.members![0]!;
  const dmActor = { botId, conversationId: dm };
  const memberActor = { botId, conversationId: member.conversationId };

  const dmPost = await runSwarmPostTool(platform.swarms as never, dmActor, { body: 'coordinator note', kind: 'update' });
  assert.equal(dmPost.isError, undefined, dmPost.text);

  const memberPost = await runSwarmPostTool(platform.swarms as never, memberActor, { body: 'member report @coordinator' });
  assert.equal(memberPost.isError, undefined, memberPost.text);
  const board = platform.swarms.listMessages(swarmId, {});
  assert.equal(board.find((m) => m.body === 'coordinator note')?.author, 'coordinator');
  assert.equal(board.find((m) => m.body === 'member report @coordinator')?.author, 'acp-w');

  const memberRead = await runSwarmReadTool(platform.swarms as never, memberActor, { afterSeq: 0, limit: 20 });
  assert.match(memberRead.text, /coordinator note/);
  const memberOnly = await runSwarmReadTool(platform.swarms as never, memberActor, { mentionsMe: true });
  assert.match(memberOnly.text, /coordinator/);
  assert.doesNotMatch(memberOnly.text, /member report/);

  const dmRead = await runSwarmReadTool(platform.swarms as never, dmActor, { afterSeq: 0, limit: 20 });
  assert.match(dmRead.text, /member report @coordinator/);
  const dmMentionsMe = await runSwarmReadTool(platform.swarms as never, dmActor, { mentionsMe: true });
  assert.match(dmMentionsMe.text, /member report @coordinator/);

  const dmStatus = await runSwarmStatusTool(platform.swarms as never, dmActor, {});
  assert.equal(dmStatus.isError, undefined, dmStatus.text);
  assert.match(dmStatus.text, /AcpToolActions/);
  const memberStatus = await runSwarmStatusTool(platform.swarms as never, memberActor, {});
  assert.equal(memberStatus.isError, undefined, memberStatus.text);
  assert.match(memberStatus.text, /AcpToolActions/);
  assert.match(memberStatus.text, /模型:ACP:fake-acp-agent/);

  const killed = await platform.swarms.killMember({ swarmId, name: 'acp-w', reason: 'done' });
  assert.equal(killed.ok, true, killed.message);
  const killedPost = await runSwarmPostTool(platform.swarms as never, memberActor, { body: 'still here' });
  assert.equal(killedPost.isError, true);
  assert.match(killedPost.text, /已被终止/);
});

test('ACP Bot 开 Swarm：默认继承主 Bot ACP 引擎与模型/思考等级，显式原生 model 走原生，跨引擎清空，探测后校验并清理不支持思考的档位', async () => {
  const { probeAcpAgent } = await import('../src/runtime/acp/manager/index.js');
  const { conversationIdOf } = await import('../src/domain/conversation-id.js');
  saveAcpConfig({
    acpAgents: {
      'fake-acp-agent': { name: 'Fake ACP', command: process.execPath, args: [fixturePath] },
      'other-acp-agent': { name: 'Other ACP', command: process.execPath, args: [fixturePath] },
      'disabled-acp': { name: 'Disabled ACP', command: process.execPath, args: [fixturePath], enabled: false },
    },
  });
  const probed = await probeAcpAgent('fake-acp-agent');
  assert.ok((probed.models ?? []).length >= 3, 'fake-acp-agent probe should populate model catalog');

  const acpBot = platform.store.createBot({
    name: 'AcpInheritOwner',
    model,
    acpAgentId: 'fake-acp-agent',
    acpModel: 'gemini-4-neon',
    acpThinkingLevel: 'xhigh',
  });
  const acpDm = String((await platform.ensureDmThread(acpBot.id)).id);
  const created = await platform.swarms.createSwarm({
    botId: acpBot.id,
    conversationId: acpDm,
    goal: 'acp inherit test',
    skipKickoff: true,
  });
  assert.equal(created.ok, true, created.ok ? '' : created.message);
  if (!created.ok) return;
  const swarmId = created.swarm.id;

  // models 动作同时列出主 Bot ACP 可用模型与原生模型。
  const modelsRes = platform.swarms.listAvailableModels(acpBot.id);
  assert.equal(modelsRes.ok, true);
  if (modelsRes.ok) {
    assert.match(modelsRes.text, /acp:fake-acp-agent\/gemini-4-neon/);
    assert.match(modelsRes.text, /acp:fake-acp-agent\/no-think-model（No Think Model）（不支持思考等级）/);
    assert.match(modelsRes.text, /可用原生模型/);
  }

  // 1) 省略 acpAgentId 与 model：默认继承主 Bot 的 ACP 引擎；线程不写覆写以随主 Bot 动态变化。
  const inheritedRes = await platform.swarms.addMembers({
    swarmId,
    name: 'inh-1',
    brief: 'inherit everything',
  });
  assert.equal(inheritedRes.ok, true, inheritedRes.message);
  const inh = inheritedRes.members![0]!;
  assert.equal(inh.acpAgentId, 'fake-acp-agent');
  assert.equal(inh.modelProvider, 'acp:fake-acp-agent');
  assert.equal(inh.modelId, 'gemini-4-neon');
  assert.equal(inh.thinkingLevel, 'xhigh');
  const inhThread = await platform.harnessInstance.snapshot(AppThread, conversationIdOf(inh.conversationId), ctx);
  assert.equal(inhThread!.model, undefined, '未覆写时应留空以继承主 Bot 最新配置');
  assert.equal(inhThread!.thinkingLevel, undefined);

  // 2) 省略 acpAgentId 但显式传原生目录模型：保持原生成员。
  const nativeRes = await platform.swarms.addMembers({
    swarmId,
    name: 'nat-1',
    brief: 'explicit native',
    model: 'pi-test/test-catalog-levels',
  });
  assert.equal(nativeRes.ok, true, nativeRes.message);
  const nat = nativeRes.members![0]!;
  assert.equal(nat.acpAgentId, undefined);
  assert.equal(nat.modelProvider, 'pi-test');
  assert.equal(nat.modelId, 'test-catalog-levels');

  // 3) 省略 acpAgentId 且传入命中 ACP 目录的模型名：继承主 Bot ACP 引擎并写入线程覆写。
  const acpModelOnlyRes = await platform.swarms.addMembers({
    swarmId,
    name: 'acp-m1',
    brief: 'explicit acp model',
    model: 'gemini-4-hydrogen',
  });
  assert.equal(acpModelOnlyRes.ok, true, acpModelOnlyRes.message);
  const acpM1 = acpModelOnlyRes.members![0]!;
  assert.equal(acpM1.acpAgentId, 'fake-acp-agent');
  assert.equal(acpM1.modelId, 'gemini-4-hydrogen');
  const acpM1Thread = await platform.harnessInstance.snapshot(AppThread, conversationIdOf(acpM1.conversationId), ctx);
  assert.deepEqual(acpM1Thread!.model, { provider: 'acp:fake-acp-agent', modelId: 'gemini-4-hydrogen' });

  // 4) 未知模型既不在原生目录也不在主 Bot ACP 列表：明确拒绝。
  const badModelRes = await platform.swarms.addMembers({
    swarmId,
    name: 'bad-m1',
    brief: 'bad',
    model: 'nonexistent-model-xyz',
  });
  assert.equal(badModelRes.ok, false);
  assert.match(badModelRes.message, /既不在原生模型目录中，也不在主 Bot ACP 智能体/);

  // 5) 跨引擎成员：不继承主 Bot 的 gemini-4-neon / xhigh。
  const crossRes = await platform.swarms.addMembers({
    swarmId,
    name: 'cross-1',
    brief: 'cross engine',
    acpAgentId: 'other-acp-agent',
  });
  assert.equal(crossRes.ok, true, crossRes.message);
  const cross = crossRes.members![0]!;
  assert.equal(cross.acpAgentId, 'other-acp-agent');
  assert.equal(cross.modelId, undefined);
  assert.equal(cross.thinkingLevel, undefined);

  // 6) 切换至不支持思考等级的模型时，清空 app.thread.thinkingLevel 与成员行 thinkingLevel。
  await waitMemberIdle(swarmId, 'acp-m1');
  const toNoThink = await platform.swarms.switchMemberModel({
    swarmId,
    name: 'acp-m1',
    model: 'no-think-model',
  });
  assert.equal(toNoThink.ok, true, toNoThink.message);
  assert.equal(toNoThink.member!.modelId, 'no-think-model');
  assert.equal(toNoThink.member!.thinkingLevel, undefined);
  const noThinkThread = await platform.harnessInstance.snapshot(AppThread, conversationIdOf(acpM1.conversationId), ctx);
  assert.deepEqual(noThinkThread!.model, { provider: 'acp:fake-acp-agent', modelId: 'no-think-model' });
  assert.equal(noThinkThread!.thinkingLevel, undefined);

  // 7) 远程环境上的 ACP Bot 省略 acpAgentId：保持原生成员，不阻塞远端 Swarm。
  saveEnvironments({
    'mock-swarm-remote': {
      id: 'mock-swarm-remote',
      name: '模拟远端',
      description: 'Mock SSH host',
      host: '127.0.0.1',
      port: 2222,
      user: 'tester',
      cwd: '/srv/app',
      enabled: true,
    },
  });
  const remoteAcpBot = platform.store.createBot({
    name: 'AcpRemoteOwner',
    model,
    acpAgentId: 'fake-acp-agent',
    defaultEnv: 'mock-swarm-remote',
  });
  const remoteDm = String((await platform.ensureDmThread(remoteAcpBot.id)).id);
  const remoteCreated = await platform.swarms.createSwarm({
    botId: remoteAcpBot.id,
    conversationId: remoteDm,
    goal: 'remote acp owner fallback native',
    skipKickoff: true,
  });
  assert.equal(remoteCreated.ok, true, remoteCreated.ok ? '' : remoteCreated.message);
  if (remoteCreated.ok) {
    const remoteMemberRes = await platform.swarms.addMembers({
      swarmId: remoteCreated.swarm.id,
      name: 'rem-nat',
      brief: 'remote native',
    });
    assert.equal(remoteMemberRes.ok, true, remoteMemberRes.message);
    assert.equal(remoteMemberRes.members![0]!.acpAgentId, undefined);
    assert.ok(remoteMemberRes.members![0]!.modelId);
  }
});

test('Slice C1 回归：未探测 ACP Bot 省略 acpAgentId 传裸模型报引导错；显式不支持思考等级被拒；switchMemberModel 拦截停用/原生模型/snapshot 异常', async () => {
  const { resolveAndApplyMemberSwitchModel, SWARM_MODEL_DESC_MANAGER, SWARM_MODEL_DESC_MEMBER } =
    await import('../src/runtime/swarm/member-spawn.js');
  const { buildSwarmToolDefinitions } = await import('../src/runtime/acp-platform-bridge/tool-definitions/swarm.js');
  const { probeAcpAgent } = await import('../src/runtime/acp/manager/index.js');
  const { conversationIdOf } = await import('../src/domain/conversation-id.js');

  // 1) 注册一个从未探测过的 ACP 智能体（other-acp-agent 已在上一用例运行过并写入探测缓存）
  saveAcpConfig({
    acpAgents: {
      'fake-acp-agent': { name: 'Fake ACP', command: process.execPath, args: [fixturePath] },
      'other-acp-agent': { name: 'Other ACP', command: process.execPath, args: [fixturePath] },
      'never-probed-acp': { name: 'Never Probed ACP', command: process.execPath, args: [fixturePath] },
      'disabled-acp': { name: 'Disabled ACP', command: process.execPath, args: [fixturePath], enabled: false },
    },
  });
  const unprobedBot = platform.store.createBot({ name: 'UnprobedAcpOwner', model, acpAgentId: 'never-probed-acp' });
  const unprobedDm = String((await platform.ensureDmThread(unprobedBot.id)).id);
  const unprobedCreated = await platform.swarms.createSwarm({
    botId: unprobedBot.id,
    conversationId: unprobedDm,
    goal: 'unprobed bare model',
    skipKickoff: true,
  });
  assert.equal(unprobedCreated.ok, true, unprobedCreated.ok ? '' : unprobedCreated.message);
  if (!unprobedCreated.ok) return;
  const bareRes = await platform.swarms.addMembers({
    swarmId: unprobedCreated.swarm.id,
    name: 'bare-m',
    brief: 'should error cleanly',
    model: 'some-unprobed-acp-model',
  });
  assert.equal(bareRes.ok, false);
  assert.match(bareRes.message, /尚未探测/);
  assert.match(bareRes.message, /acpAgentId="never-probed-acp"/);
  assert.match(bareRes.message, /acp:never-probed-acp\/some-unprobed-acp-model/);

  // 2) 未探测 ACP 成员 switchMemberModel 遇原生 provider/modelId -> 明确拒绝跨引擎
  // （addMembers 会立即启动 fake-acp-agent 并写探测缓存，所以这里用另一个尚未启动过的 agent 直接测切换路径）
  saveAcpConfig({
    acpAgents: {
      'fake-acp-agent': { name: 'Fake ACP', command: process.execPath, args: [fixturePath] },
      'other-acp-agent': { name: 'Other ACP', command: process.execPath, args: [fixturePath] },
      'never-probed-acp': { name: 'Never Probed ACP', command: process.execPath, args: [fixturePath] },
      'never-probed-switch': { name: 'Never Probed Switch', command: process.execPath, args: [fixturePath] },
      'disabled-acp': { name: 'Disabled ACP', command: process.execPath, args: [fixturePath], enabled: false },
    },
  });
  const unprobedMemberAdd = await platform.swarms.addMembers({
    swarmId: unprobedCreated.swarm.id,
    name: 'unp-w',
    brief: 'unprobed acp member',
    acpAgentId: 'never-probed-acp',
  });
  assert.equal(unprobedMemberAdd.ok, true, unprobedMemberAdd.message);
  await waitMemberIdle(unprobedCreated.swarm.id, 'unp-w');
  const nativeSwitch = await resolveAndApplyMemberSwitchModel({
    deps: {
      models: platform.models,
      harness: () => platform.harnessInstance,
      threads: () => (platform as unknown as { threads: unknown }).threads as never,
    },
    bot: unprobedBot,
    member: { conversationId: String(conversationIdOf(unprobedMemberAdd.members![0]!.conversationId)), acpAgentId: 'never-probed-switch' },
    model: 'pi-test/test-catalog-levels',
  });
  assert.equal(nativeSwitch.ok, false);
  if (!nativeSwitch.ok) assert.match(nativeSwitch.message, /不支持跨引擎切换到原生模型/);

  // 3) 已探测 fake-acp-agent：显式传不支持/无法对齐的 thinkingLevel -> 明确拒绝
  await probeAcpAgent('fake-acp-agent');
  const noThinkExplicit = await platform.swarms.addMembers({
    swarmId: unprobedCreated.swarm.id,
    name: 'nt-bad',
    brief: 'explicit thinking on no-think model',
    acpAgentId: 'fake-acp-agent',
    model: 'no-think-model',
    thinkingLevel: 'low',
  });
  assert.equal(noThinkExplicit.ok, false);
  assert.match(noThinkExplicit.message, /不支持思考等级/);

  // 显式传入无法对齐的 thinkingLevel 被拒；继承的同值自动降级/清除不阻塞。
  const { resolveSubagentModelAndThinking } = await import('../src/runtime/work-subagent-model.js');
  const { persistProbeSummary, flushAcpProbeCache } = await import('../src/runtime/acp/probe-cache.js');
  const probeTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-swarm-probe-'));
  const customAcpPath = path.join(probeTmp, 'acp.json');
  try {
    saveAcpConfig({ acpAgents: { 'high-only-acp': { name: 'High Only', command: process.execPath, args: [], enabled: true } } }, customAcpPath);
    persistProbeSummary(customAcpPath, 'high-only-acp', {
      connected: true,
      authenticated: 'ok',
      needsAuth: false,
      authMethods: [],
      supportsLogout: false,
      supportsLoadSession: true,
      supportsCloseSession: true,
      models: [{ id: 'high-only', name: 'High Only Model', thinkingLevels: [{ id: 'high', name: 'High' }] }],
      initialModel: 'high-only',
      thinkingLevels: [{ id: 'high', name: 'High' }],
      lastCheckedAt: Date.now(),
    });
    flushAcpProbeCache();
    const unalignedExplicit = resolveSubagentModelAndThinking({
      models: undefined,
      bot: { id: 'b-ua', acpAgentId: 'high-only-acp', acpModel: 'high-only' } as never,
      rawThinking: 'off',
      customAcpPath,
    });
    assert.equal(unalignedExplicit.ok, false);
    if (!unalignedExplicit.ok) {
      assert.match(unalignedExplicit.message, /不支持思考等级「off」/);
      assert.match(unalignedExplicit.message, /支持：high/);
    }
    const unalignedInherited = resolveSubagentModelAndThinking({
      models: undefined,
      bot: { id: 'b-ua-inh', acpAgentId: 'high-only-acp', acpModel: 'high-only' } as never,
      inheritedThinking: 'off',
      customAcpPath,
    });
    assert.equal(unalignedInherited.ok, true);
    if (unalignedInherited.ok) assert.equal(unalignedInherited.thinkingLevel, undefined);
  } finally {
    fs.rmSync(probeTmp, { recursive: true, force: true });
  }

  // 4) switchMemberModel 在 member.acpAgentId 被停用后拒绝切换
  saveAcpConfig({
    acpAgents: {
      'fake-acp-agent': { name: 'Fake ACP', command: process.execPath, args: [fixturePath] },
      'other-acp-agent': { name: 'Other ACP', command: process.execPath, args: [fixturePath] },
      'never-probed-acp': { name: 'Never Probed ACP', command: process.execPath, args: [fixturePath], enabled: false },
      'disabled-acp': { name: 'Disabled ACP', command: process.execPath, args: [fixturePath], enabled: false },
    },
  });
  const disabledSwitch = await platform.swarms.switchMemberModel({
    swarmId: unprobedCreated.swarm.id,
    name: 'unp-w',
    model: 'gemini-4-neon',
  });
  assert.equal(disabledSwitch.ok, false);
  assert.match(disabledSwitch.message, /已停用/);

  // 恢复 other-acp-agent 启用状态以免影响后续
  saveAcpConfig({
    acpAgents: {
      'fake-acp-agent': { name: 'Fake ACP', command: process.execPath, args: [fixturePath] },
      'other-acp-agent': { name: 'Other ACP', command: process.execPath, args: [fixturePath] },
      'disabled-acp': { name: 'Disabled ACP', command: process.execPath, args: [fixturePath], enabled: false },
    },
  });

  // 5) resolveAndApplyMemberSwitchModel 不吞 harness().snapshot 异常，防止脑裂
  let overrideCalled = false;
  const snapFail = await resolveAndApplyMemberSwitchModel({
    deps: {
      models: platform.models,
      harness: () => ({
        snapshot: async () => { throw new Error('disk io boom'); },
      }) as never,
      threads: () => ({
        setThreadAgentOverrides: async () => {
          overrideCalled = true;
          return {};
        },
      }) as never,
    },
    bot: unprobedBot,
    member: { conversationId: String(conversationIdOf(unprobedMemberAdd.members![0]!.conversationId)), acpAgentId: 'fake-acp-agent' },
    model: 'gemini-4-hydrogen',
  });
  assert.equal(snapFail.ok, false);
  if (!snapFail.ok) assert.match(snapFail.message, /读取成员会话状态失败.*disk io boom/);
  assert.equal(overrideCalled, false, 'snapshot 失败时不得继续写线程覆写');

  // 6) Swarm 工具描述常量与 ACP 桥接定义对齐
  const dmDef = buildSwarmToolDefinitions('dm').find((d) => d.name === 'swarm')!;
  const memberDef = buildSwarmToolDefinitions('swarm').find((d) => d.name === 'swarm')!;
  assert.equal((dmDef.inputSchema as { properties: { model: { description: string } } }).properties.model.description, SWARM_MODEL_DESC_MANAGER);
  assert.equal((memberDef.inputSchema as { properties: { model: { description: string } } }).properties.model.description, SWARM_MODEL_DESC_MEMBER);
  assert.match(SWARM_MODEL_DESC_MANAGER, /acp:<agentId>\/<modelId>/);
  assert.match(SWARM_MODEL_DESC_MANAGER, /同引擎内切换/);
});
