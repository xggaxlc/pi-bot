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
const services = (platform as unknown as { services: Record<string, unknown> }).services;

test('addMembers(acpAgentId): 互斥 / fork / 未知 / 停用 校验', async () => {
  const { swarmId } = await newSwarm('AcpAddValidation');

  const withModel = await platform.swarms.addMembers({
    swarmId, name: 'a1', brief: 'b', acpAgentId: 'fake-acp-agent', model: 'test-catalog-levels',
  });
  assert.equal(withModel.ok, false);
  assert.match(withModel.message, /互斥/);

  const withThinking = await platform.swarms.addMembers({
    swarmId, name: 'a2', brief: 'b', acpAgentId: 'fake-acp-agent', thinkingLevel: 'high',
  });
  assert.equal(withThinking.ok, false);
  assert.match(withThinking.message, /互斥/);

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

test('switchMemberModel 对 ACP 成员明确拒绝', async () => {
  const { swarmId } = await newSwarm('AcpSwitchModel');
  const added = await platform.swarms.addMembers({
    swarmId, name: 'acp-w', brief: 'do acp work', acpAgentId: 'fake-acp-agent',
  });
  assert.equal(added.ok, true, added.message);
  const res = await platform.swarms.switchMemberModel({
    swarmId, name: 'acp-w', model: 'test-catalog-levels', thinkingLevel: 'high', wake: true,
  });
  assert.equal(res.ok, false);
  assert.match(res.message, /ACP 智能体/);
  assert.match(res.message, /不能切换/);
  const after = platform.swarms.getSwarm(swarmId)!.members.find((m) => m.name === 'acp-w')!;
  assert.equal(after.acpAgentId, 'fake-acp-agent');
  assert.equal(after.modelId, undefined);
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
