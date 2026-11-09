import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { compile } from '@earendil-works/pi-schema';

// In-process server + throwaway data dir; no listener, no network (same harness as `topics.test.ts`).
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-todo-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { platform } = await import('../src/server.js');
const { createTodoPlugin } = await import('../src/plugins/todo.js');
const { AppTodos } = await import('../src/runtime/docs.js');
const { conversationIdOf } = await import('../src/runtime/ids.js');

const ctx = BACKGROUND_CONTEXT;

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

/**
 * `todo_write` / `todo_read` 的写入路径原先没有任何用例（行覆盖 59%、函数覆盖 25%）：列表怎么落盘、重复写是覆盖还是
 * 追加、状态怎么切换、脏输入怎么处理，全都只靠模型自己「用得对」。这里跑的是插件的真 `execute`，api 里的
 * `commit` / `snapshot` 直接接真 durable harness，所以断言读的是**真落进会话文档里的数据**，不是内存里的假 store。
 */
const noModel = { provider: 'nope', modelId: 'nope' };
const bot = platform.store.createBot({ name: 'TODO-bot', model: noModel });
const dm = String((await platform.ensureDmThread(bot.id)).id);
const otherBot = platform.store.createBot({ name: 'TODO-other', model: noModel });
const otherDm = String((await platform.ensureDmThread(otherBot.id)).id);

type TodoItem = { id: string; text: string; status: 'pending' | 'in_progress' | 'completed' };
type ToolResult = { output: Array<{ type: string; text: string }>; details: { count: number } };
type Tool = { name: string; execute: (args: unknown, api: unknown, context: unknown) => Promise<ToolResult> };

const tools = (createTodoPlugin() as unknown as { tools: Tool[] }).tools;
const writeTool = tools.find((tool) => tool.name === 'todo_write')!;
const readTool = tools.find((tool) => tool.name === 'todo_read')!;

/** 工具真正用到的那几个 api 成员，背后是生产用的那套 durable 存储。 */
const apiFor = (conversationId: string) => ({
  conversationId: conversationIdOf(conversationId),
  commit: (change: (tx: unknown) => unknown, context: unknown) =>
    platform.harnessInstance.commit(change as never, context as never),
  snapshot: (token: unknown, id: unknown, context: unknown) =>
    platform.harnessInstance.snapshot(token as never, id as never, context as never),
});

const write = (conversationId: string, items: unknown): Promise<ToolResult> =>
  writeTool.execute({ items }, apiFor(conversationId), ctx);
const read = (conversationId: string): Promise<ToolResult> => readTool.execute({}, apiFor(conversationId), ctx);

/** 绕开工具直接读会话文档：证明数据真的落到存储里，而不是只出现在返回值里。 */
const persisted = async (conversationId: string): Promise<TodoItem[]> =>
  ((await platform.harnessInstance.snapshot(
    AppTodos,
    conversationIdOf(conversationId),
    ctx,
  )) as unknown as { items: TodoItem[] } | undefined)?.items ?? [];

const textOf = (result: ToolResult): string => result.output.map((item) => item.text).join('\n');

test('todo_write 把列表写进会话文档：id 按顺序生成、text 去空白、状态原样保留', async () => {
  const result = await write(dm, [
    { text: '  读一遍 audit 报告 ', status: 'in_progress' },
    { text: '补 A-1 的断言' },
    { text: '发 PR', status: 'completed' },
  ]);

  const items = await persisted(dm);
  assert.deepEqual(items, [
    { id: 't1', text: '读一遍 audit 报告', status: 'in_progress' },
    { id: 't2', text: '补 A-1 的断言', status: 'pending' },
    { id: 't3', text: '发 PR', status: 'completed' },
  ]);
  assert.equal(result.details.count, 3, 'count 与落盘条数一致');
  assert.match(textOf(result), /\[~\] 读一遍 audit 报告/, '返回给模型的是渲染后的清单');
  assert.match(textOf(result), /\[x\] 发 PR/);
});

test('todo_write 是覆盖而不是追加：第二次写只剩第二次的条目', async () => {
  await write(dm, [{ text: '第一条' }, { text: '第二条' }]);
  assert.equal((await persisted(dm)).length, 2);

  await write(dm, [{ text: '只剩这一条' }]);
  const items = await persisted(dm);
  assert.deepEqual(items.map((item) => item.text), ['只剩这一条'], '同一会话的列表被整体替换');
});

test('完成状态可以在原地来回切换（pending → in_progress → completed → pending）', async () => {
  const setStatus = async (status: string): Promise<string> => {
    await write(dm, [{ text: '切换状态', status }]);
    return (await persisted(dm))[0]!.status;
  };

  assert.equal(await setStatus('pending'), 'pending');
  assert.equal(await setStatus('in_progress'), 'in_progress');
  assert.equal(await setStatus('completed'), 'completed');
  // 退回去也必须生效：模型常常误标完成，得能改回来。
  assert.equal(await setStatus('pending'), 'pending');
});

test('todo_read 读到的是刚才写进去的东西（渲染文本 + count 都对）', async () => {
  await write(dm, [
    { text: '已完成的事', status: 'completed' },
    { text: '待办的事' },
  ]);

  const result = await read(dm);
  assert.equal(result.details.count, 2);
  assert.equal(textOf(result), '[x] 已完成的事\n[ ] 待办的事');
});

test('没有写过 todo 的会话读出来是空列表，渲染成「(空)」而不是报错', async () => {
  const result = await read(otherDm);
  assert.equal(result.details.count, 0);
  assert.equal(textOf(result), '(空)');
  assert.deepEqual(await persisted(otherDm), []);
});

test('脏输入：空文本 / 纯空格 / 缺 text 的条目被丢掉，未知状态回落 pending', async () => {
  const result = await write(dm, [
    { text: '' },
    { text: '   ' },
    { text: '真的一条', status: 'done' },
    // 缺 text 的条目（schema 层会拒，但 execute 自己的兜底也不能漏成空条目）
    { status: 'completed' },
  ]);

  assert.deepEqual(await persisted(dm), [{ id: 't1', text: '真的一条', status: 'pending' }]);
  assert.equal(result.details.count, 1, 'count 数的是过滤后的条数');

  // 写空 = 清空，不是「保留上一次的清单」。
  await write(dm, []);
  assert.deepEqual(await persisted(dm), []);
});

test('非字符串 text 在 schema 层就被拒：execute 只拿得到合法入参', async () => {
  // 为什么这条重要：`execute` 里的过滤是 `(item.text ?? '').trim()`，喂一个数字进去会直接抛 TypeError。
  // 生产路径靠的是工具 parameters 的校验（harness 在 execute 前跑），所以这里断的就是那个契约：
  // 非字符串 text / items 不是数组 / 缺 text，全都不合规 —— 模型给错参数时得到的是「参数非法」，不是插件崩。
  const validator = compile(
    (writeTool as unknown as { parameters: never }).parameters,
  );
  assert.equal(validator.check({ items: [{ text: 'ok', status: 'pending' }, { text: '没有状态也行' }] }), true);
  assert.equal(validator.check({ items: [] }), true, '空清单是合法的');
  for (const bad of [{ items: [{ text: 42 }] }, { items: [{ status: 'completed' }] }, { items: 'nope' }, {}]) {
    assert.equal(validator.check(bad), false, `schema 必须拒绝 ${JSON.stringify(bad)}`);
  }
});

test('items 缺失时的兜底：按空列表清空（不抛错、不残留旧条目）', async () => {
  // schema 已经要求 `items` 存在，所以这条路生产上走不到；但 `execute` 里的 `args.items ?? []` 就是兜底，
  // 断一下免得哪天它变成「抛错」或者「什么都不改」。
  await write(dm, [{ text: '先放两条' }, { text: '再放一条' }]);
  const result = await writeTool.execute({}, apiFor(dm), ctx);
  assert.deepEqual(await persisted(dm), [], '没有 items = 清空');
  assert.equal(result.details.count, 0);
});

test('超过 30 条的输入被截断到 30 条（描述里要求的「保持短清单」）', async () => {
  const many = Array.from({ length: 40 }, (_, index) => ({ text: `条目 ${index + 1}` }));
  const result = await write(dm, many);

  const items = await persisted(dm);
  assert.equal(items.length, 30, '只保留前 30 条');
  assert.equal(items[29]!.text, '条目 30');
  assert.equal(result.details.count, 30);
});

test('不同会话的列表互不影响（文档按 conversationId 分开）', async () => {
  await write(dm, [{ text: 'dm 的待办' }]);
  await write(otherDm, [{ text: 'other 的待办', status: 'completed' }]);

  assert.deepEqual((await persisted(dm)).map((item) => item.text), ['dm 的待办']);
  assert.deepEqual((await persisted(otherDm)).map((item) => item.text), ['other 的待办']);
  assert.equal(textOf(await read(dm)), '[ ] dm 的待办');
  assert.equal(textOf(await read(otherDm)), '[x] other 的待办');
});
