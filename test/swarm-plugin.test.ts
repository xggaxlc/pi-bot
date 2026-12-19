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

const tools = (createSwarmPlugin((platform as any).services) as unknown as { tools: Tool[] }).tools;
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
  assert.match(text, /Kickoff 已触发/);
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

test('create 在非主对话、ACP Bot、未知环境和空 goal 时全部拒绝', async () => {
  const { botId, dm } = await createBotDm('SwarmToolReject');
  const taskThread = await createTaskThread(botId, 'task_swarm_tool_non_dm');
  const nonDm = await callSwarm(taskThread, { action: 'create', goal: 'not a dm' });
  assert.equal(nonDm.isError, true);
  assert.match(textOf(nonDm), /只能在主对话中使用/);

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
