import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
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

const callSwarm = (conversationId: string, args: Record<string, unknown>): Promise<ToolResult> =>
  swarmTool.execute(args, apiFor(conversationId), ctx);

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
  assert.equal(active.repoPath, '');
  assert.equal(active.maxMembers, 32);
  assert.equal(active.maxConcurrent, 6);
  assert.equal(active.maxBoardMessages, 240);
  assert.equal(active.maxAutoWakes, 80);
  assert.ok(active.deadlineAt, '默认预算应当带截止时间');
  assert.equal(active.deadlineAt! - active.createdAt, 180 * 60_000);

  const text = textOf(res);
  assert.match(text, new RegExp(active.id));
  assert.match(text, /Ship feature alpha/);
  assert.match(text, /环境：local/);
  assert.match(text, /预算：成员上限 32 · 并发上限 6 · Bot 消息上限 240 · 连续自动唤醒上限 80/);
  assert.match(text, /已写入主对话 Swarm 锚点卡/);
  assert.doesNotMatch(text, /Kickoff 已触发/);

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

test('create 支持 title / repoPath / envId，且冲突时返回服务端 message', async () => {
  const { dm } = await createBotDm('SwarmToolRepo');
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-swarm-plugin-repo-'));
  try {
    execFileSync('git', ['init', '-b', 'main'], { cwd: repo });
    const res = await callSwarm(dm, {
      action: 'create',
      goal: 'Work inside repo',
      title: 'Repo Room',
      repoPath: repo,
      envId: 'local',
    });
    assert.equal(Boolean(res.isError), false, textOf(res));
    const active = platform.swarms.getActiveSwarm(dm);
    assert.ok(active);
    assert.equal(active.title, 'Repo Room');
    assert.equal(active.envId, 'local');
    assert.equal(active.repoPath, fs.realpathSync(repo));
    assert.match(textOf(res), /仓库：/);

    const conflict = await callSwarm(dm, { action: 'create', goal: 'duplicate' });
    assert.equal(conflict.isError, true);
    assert.match(textOf(conflict), /已有一个未结束的Swarm/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('任务 / 分身 / sw: 成员 / 定时会话拿不到 swarm 管理工具且 create 被拒', async () => {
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
      memberTools: ['swarm_post', 'swarm_read', 'swarm_status'],
    },
  ];
  for (const scenario of scenarios) {
    const names = toolNamesFor(botId, { kind: 'task', taskId: scenario.taskId });
    assert.equal(names.has('swarm'), false, `${scenario.label}不能拿到 swarm 管理工具`);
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

test('create 在只读远程环境时拒绝', async () => {
  const { upsertEnvironment } = await import('../src/domain/environments.js');
  const { dm } = await createBotDm('SwarmToolReadOnlyEnv');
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
  const res = await callSwarm(dm, { action: 'create', goal: 'readonly env should fail', envId: 'ro-env-tool' });
  assert.equal(res.isError, true);
  assert.match(textOf(res), /只读/);
  assert.match(textOf(res), /ReadOnlyToolEnv/);
  assert.equal(platform.swarms.getActiveSwarm(dm), undefined, '只读环境拒绝后不应留下 active Swarm');
});

test('create 在 ACP Bot、未知环境和空 goal 时全部拒绝', async () => {
  const { dm } = await createBotDm('SwarmToolReject');

  const acpBot = platform.store.createBot({ name: 'SwarmToolAcp', model, acpAgentId: 'fake-acp' });
  const acpDm = String((await platform.ensureDmThread(acpBot.id)).id);
  const acp = await callSwarm(acpDm, { action: 'create', goal: 'acp should fail' });
  assert.equal(acp.isError, true);
  assert.match(textOf(acp), /ACP/);

  const badEnv = await callSwarm(dm, { action: 'create', goal: 'bad env', envId: 'no-such-env' });
  assert.equal(badEnv.isError, true);
  assert.match(textOf(badEnv), /未知远程环境/);

  for (const args of [{ action: 'create' }, { action: 'create', goal: '   ' }]) {
    const empty = await callSwarm(dm, args);
    assert.equal(empty.isError, true);
    assert.match(textOf(empty), /goal/);
  }
  assert.equal(platform.swarms.getActiveSwarm(dm), undefined, '拒绝时不应留下 active Swarm');
});
