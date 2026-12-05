/**
 * #536：`list_tasks` 的跨 Bot 查询从 `scope: 'all'` 换成显式的 `botId`。
 *
 * 改这条的理由是**信息面**：旧签名传 `scope: 'all'` 就把 `botId` 置空，任何 Bot 一个词就能捞出全平台所有任务
 * 的标题 / 进度 / 错误原文。新签名下：
 *   1. 不传 `botId` → 只列自己的（`services.listTasks({ botId })` 两边都算：`executor_bot_id` / `owner_bot_id`）；
 *   2. 传 `botId` → 只列那一个 Bot 的；
 *   3. 传不存在的 `botId` → 空结果、不报错、不编；
 *   4. 旧参数 `scope` → 显式报错并提示改用 `botId`（不留两个入口，也不静默降级成「只列自己」）；
 *   5. 负对照用的断言（①②）故意写死「谁的任务必须出现 / 必须不出现」，把 `botId` 忽略回置空就变红。
 *
 * 数据目录要在 `src/config.ts` 第一次 import 之前就绪（同 `prompt-stability.test.ts`）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-list-tasks-bot-id-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { platform } = await import('../src/server.js');
const { conversationIdOf } = await import('../src/domain/conversation-id.js');

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

const ctx = BACKGROUND_CONTEXT;
const noModel = { provider: 'nope', modelId: 'nope' };

type ToolResult = { output: { text: string }[]; isError?: boolean; details?: { count?: number } };

/** `bot-comm` 上真正注册的那个工具，`api` 只给会话 id（同 `prompt-stability.test.ts`）。 */
function botCommTool(name: string): { execute: (args: unknown, api: unknown, context: unknown) => Promise<ToolResult> } {
  const extensions = (platform as unknown as { extensions: Map<string, { tools?: { name: string }[] }> }).extensions;
  const found = (extensions.get('bot-comm')?.tools ?? []).find((candidate) => candidate.name === name);
  assert.ok(found, `bot-comm 上没有 ${name}`);
  return found as unknown as ReturnType<typeof botCommTool>;
}

const textOf = (result: ToolResult): string => result.output.map((part) => part.text).join('\n');

/** 一张已终态的工单：`from` 派出、`to` 执行。 */
function insertTask(input: { id: string; title: string; from: string; to: string; at?: number }): void {
  const at = input.at ?? Date.now();
  const conversationId = `dm-${input.from}`;
  platform.db.upsertTask({
    id: input.id,
    title: input.title,
    spec: `${input.title} 的规格正文`,
    priority: 'normal',
    status: 'completed',
    fromBotId: input.from,
    fromConversationId: conversationId,
    toBotId: input.to,
    conversationId,
    taskConversationId: `session-${input.id}`,
    runtimeTaskId: null,
    depth: 1,
    progress: '已完成',
    result: '结论：做完了。',
    error: '',
    createdAt: at,
    updatedAt: at,
    completedAt: at,
  });
}

const caller = platform.store.createBot({ name: '查询方', model: noModel });
const peer = platform.store.createBot({ name: '同伴', model: noModel });
const third = platform.store.createBot({ name: '第三方', model: noModel });
const callerDm = String((await platform.ensureDmThread(caller.id)).id);

// 三条边各一张：caller 派出 / 派给 caller / 与 caller 无关。
insertTask({ id: 'tout', title: '查询方派出去的', from: caller.id, to: peer.id, at: Date.now() - 3000 });
insertTask({ id: 'tin', title: '派给查询方的', from: third.id, to: caller.id, at: Date.now() - 2000 });
insertTask({ id: 'tother', title: '跟查询方无关的', from: peer.id, to: third.id, at: Date.now() - 1000 });

const api = { conversationId: conversationIdOf(callerDm) };

test('① 不传 botId：只列自己的 —— 派出去的（from）与派给自己的（to）都在，别人的一条都没有', async () => {
  const result = await botCommTool('list_tasks').execute({}, api, ctx);
  const text = textOf(result);
  assert.equal(result.isError, undefined, `不该报错：${text}`);
  assert.equal(result.details?.count, 2, `只该有自己那两条，实际：\n${text}`);
  for (const id of ['#tout', '#tin']) assert.ok(text.includes(id), `少了 ${id}：\n${text}`);
  assert.equal(text.includes('#tother'), false, `别人的任务漏出来了：\n${text}`);
});

test('② 传 botId：只列指定 Bot 的（它派出的 + 派给它的），调用方自己的不再出现', async () => {
  const result = await botCommTool('list_tasks').execute({ botId: peer.id }, api, ctx);
  const text = textOf(result);
  assert.equal(result.isError, undefined, `不该报错：${text}`);
  assert.equal(result.details?.count, 2, `同伴名下两条，实际：\n${text}`);
  for (const id of ['#tout', '#tother']) assert.ok(text.includes(id), `少了 ${id}：\n${text}`);
  assert.equal(text.includes('#tin'), false, `调用方自己的任务混进来了：\n${text}`);
});

test('③ 传不存在的 botId：空结果、不报错、不编', async () => {
  const result = await botCommTool('list_tasks').execute({ botId: 'bot-不存在' }, api, ctx);
  assert.equal(result.isError, undefined, '空结果不是错误');
  assert.equal(textOf(result), '(没有任务)');
});

test('④ 旧参数 scope：显式拒绝并提示改用 botId（不静默降级，也不返回任何任务）', async () => {
  const result = await botCommTool('list_tasks').execute({ scope: 'all' }, api, ctx);
  const text = textOf(result);
  assert.equal(result.isError, true, `scope 必须被拒：${text}`);
  assert.ok(text.includes('botId'), `报错要说清改用 botId：${text}`);
  for (const id of ['#tout', '#tin', '#tother']) assert.equal(text.includes(id), false, `拒绝时不许带数据：${text}`);
});

test('⑤ status 过滤在 botId 之上仍然生效', async () => {
  const result = await botCommTool('list_tasks').execute({ botId: peer.id, status: 'running' }, api, ctx);
  assert.equal(result.isError, undefined);
  assert.equal(textOf(result), '(没有任务)', '这批夹具全是 completed，running 应当为空');
});
