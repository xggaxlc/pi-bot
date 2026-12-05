import './helpers/hermetic-models.js';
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

const { app, platform } = await import('../src/server.js');
const { createTodoPlugin, todoReminderHook } = await import('../src/plugins/todo.js');
const { AppTodos } = await import('../src/domain/docs.js');
const { conversationIdOf } = await import('../src/domain/conversation-id.js');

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
type ToolResult = { output: Array<{ type: string; text: string }>; details: { count: number }; isError?: boolean };
type Tool = { name: string; execute: (args: unknown, api: unknown, context: unknown) => Promise<ToolResult> };

const tools = (createTodoPlugin() as unknown as { tools: Tool[] }).tools;
const writeTool = tools.find((tool) => tool.name === 'todo_write')!;
const updateTool = tools.find((tool) => tool.name === 'todo_update')!;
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
const update = (conversationId: string, args: unknown): Promise<ToolResult> =>
  updateTool.execute(args, apiFor(conversationId), ctx);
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

test('todo_write 强制同时最多一条 in_progress：多余的自动退回 pending', async () => {
  await write(dm, [
    { text: '第一项', status: 'in_progress' },
    { text: '第二项', status: 'in_progress' },
    { text: '第三项', status: 'in_progress' },
  ]);

  assert.deepEqual(await persisted(dm), [
    { id: 't1', text: '第一项', status: 'in_progress' },
    { id: 't2', text: '第二项', status: 'pending' },
    { id: 't3', text: '第三项', status: 'pending' },
  ]);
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

test('todo_update 增量改待办：start 单一进行中、按 id/text 变更、add/remove/clear_completed/clear 与错误处理', async () => {
  const validator = compile((updateTool as unknown as { parameters: never }).parameters);
  assert.equal(validator.check({ action: 'start', id: 't1' }), true);
  assert.equal(validator.check({ action: 'clear' }), true);
  assert.equal(validator.check({ action: 'invalid_action' }), false);

  await write(dm, [
    { text: '调研接口', status: 'in_progress' },
    { text: '实现服务端' },
    { text: '补测试用例' },
  ]);

  // start t2：t2 变成 in_progress，原 t1 自动退回 pending
  const r1 = await update(dm, { action: 'start', id: 't2' });
  assert.equal(r1.isError, undefined);
  assert.match(textOf(r1), /- \[t2\] \[~\] 实现服务端/);
  assert.deepEqual(await persisted(dm), [
    { id: 't1', text: '调研接口', status: 'pending' },
    { id: 't2', text: '实现服务端', status: 'in_progress' },
    { id: 't3', text: '补测试用例', status: 'pending' },
  ]);

  // 按文本唯一匹配 complete t1，再用 pending 退回 t1
  const r2 = await update(dm, { action: 'complete', text: '调研' });
  assert.equal((await persisted(dm))[0]!.status, 'completed');
  assert.match(textOf(r2), /- \[t1\] \[x\] 调研接口/);
  await update(dm, { action: 'pending', id: 't1' });
  assert.equal((await persisted(dm))[0]!.status, 'pending');

  // 完成 t1、删除 t2、新增一条（id 应继续递增为 t4，不与残留 id 冲突）
  await update(dm, { action: 'complete', id: 't1' });
  await update(dm, { action: 'remove', id: 't2' });
  await update(dm, { action: 'add', text: '提交审核' });
  assert.deepEqual(await persisted(dm), [
    { id: 't1', text: '调研接口', status: 'completed' },
    { id: 't3', text: '补测试用例', status: 'pending' },
    { id: 't4', text: '提交审核', status: 'pending' },
  ]);

  // clear_completed 只清除已完成
  await update(dm, { action: 'clear_completed' });
  assert.deepEqual(await persisted(dm), [
    { id: 't3', text: '补测试用例', status: 'pending' },
    { id: 't4', text: '提交审核', status: 'pending' },
  ]);

  // 错误处理：找不到 id / add 缺文本 返回 isError: true
  const missing = await update(dm, { action: 'complete', id: 't99' });
  assert.equal(missing.isError, true);
  assert.match(textOf(missing), /可用 id：t3, t4/);

  const emptyAdd = await update(dm, { action: 'add', text: '   ' });
  assert.equal(emptyAdd.isError, true);

  // clear 清空整份
  const cleared = await update(dm, { action: 'clear' });
  assert.equal(cleared.details.count, 0);
  assert.deepEqual(await persisted(dm), []);
});

test('todoReminderHook 在非空待办时只注入末尾 user/toolResult 消息，空待办不注入且不改原消息', async () => {
  const beforeRequest = (todoReminderHook as unknown as {
    handlers: {
      beforeRequest: (
        req: { messages: readonly Record<string, unknown>[] },
        api: unknown,
        ctx: unknown,
      ) => Promise<{ messages: readonly Record<string, unknown>[] } | undefined>;
    };
  }).handlers.beforeRequest;

  await write(dm, []);
  const emptyRun = await beforeRequest(
    { messages: [{ role: 'system', content: 'sys', timestamp: 1 }, { role: 'user', content: '你好', timestamp: 2 }] },
    apiFor(dm),
    ctx,
  );
  assert.equal(emptyRun, undefined, '空待办时零额外注入');

  // 1) 末尾是带数组内容的 user 消息，且后面还跟了系统追加消息
  await write(dm, [
    { text: '第一步', status: 'completed' },
    { text: '第二步', status: 'in_progress' },
  ]);
  const sysMsg = { role: 'system', content: 'base', timestamp: 1 };
  const userMsg = { role: 'user', content: [{ type: 'text', text: '继续' }], timestamp: 2 };
  const tailSys = { role: 'system', content: 'note', timestamp: 3 };
  const messages = [sysMsg, userMsg, tailSys];

  const injected = await beforeRequest({ messages }, apiFor(dm), ctx);
  assert.ok(injected, '非空待办必须返回改写后的 messages');
  assert.equal(injected!.messages[0], sysMsg, '前置 system 消息引用完全不变，保住 KV 前缀缓存');
  assert.equal(injected!.messages[2], tailSys, '末尾 system 消息保持原样');
  assert.equal((userMsg.content as unknown[]).length, 1, '不能原地修改原消息对象');
  const rewrittenUser = injected!.messages[1] as { content: Array<{ text: string }> };
  assert.equal(rewrittenUser.content.length, 2);
  assert.match(rewrittenUser.content[1]!.text, /<current_todos>/);
  assert.match(rewrittenUser.content[1]!.text, /\[t2\] \[~\] 第二步/);

  // 2) 工具调用链：末尾是 toolResult，且全部完成时提示调用 clear
  await write(dm, [{ text: '收尾项', status: 'completed' }]);
  const toolResultMsg = {
    role: 'toolResult',
    toolCallId: 'c1',
    toolName: 'bash',
    content: [{ type: 'text', text: 'ok' }],
    isError: false,
    timestamp: 4,
  };
  const injectedTool = await beforeRequest({ messages: [sysMsg, toolResultMsg] }, apiFor(dm), ctx);
  const rewrittenTool = injectedTool!.messages[1] as { content: Array<{ text: string }> };
  assert.match(rewrittenTool.content[1]!.text, /todo_update（action="clear"）/);
});

test('PATCH /api/threads/:conversationId/todos 支持切换、删除、清除已完成与清空并校验非法参数', async () => {
  await write(dm, [
    { text: '界面操作一', status: 'pending' },
    { text: '界面操作二', status: 'in_progress' },
  ]);

  const patch = (cid: string, body: unknown) =>
    app.request(`http://localhost/api/threads/${cid}/todos`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  // toggle t1: pending -> completed
  const r1 = await patch(dm, { action: 'toggle', id: 't1' });
  assert.equal(r1.status, 200);
  const b1 = (await r1.json()) as { ok: boolean; todos: TodoItem[] };
  assert.equal(b1.ok, true);
  assert.equal(b1.todos[0]!.status, 'completed');

  // clear_completed 只删 t1，留 t2
  const r2 = await patch(dm, { action: 'clear_completed' });
  assert.equal(r2.status, 200);
  const b2 = (await r2.json()) as { ok: boolean; todos: TodoItem[] };
  assert.deepEqual(b2.todos, [{ id: 't2', text: '界面操作二', status: 'in_progress' }]);

  // clear 清空
  const r3 = await patch(dm, { action: 'clear' });
  assert.equal(r3.status, 200);
  const b3 = (await r3.json()) as { ok: boolean; todos: TodoItem[] };
  assert.deepEqual(b3.todos, []);
  assert.deepEqual(await persisted(dm), []);

  // 错误校验：非正整数 id / 科学计数法或带空格 id / 缺条目 id / 非法 action / 找不到条目 / 会话不存在
  for (const invalidCid of ['abc', '0', '-1', '1.5', '1e2', ' 1 ']) {
    const badCid = await patch(invalidCid, { action: 'clear' });
    assert.equal(badCid.status, 400, `${invalidCid} 必须返回 400`);
    assert.equal(((await badCid.json()) as { code: string }).code, 'invalid_conversation');
  }

  const badAction = await patch(dm, { action: 'add' });
  assert.equal(badAction.status, 400);

  const missingId = await patch(dm, { action: 'toggle' });
  assert.equal(missingId.status, 400);
  assert.equal(((await missingId.json()) as { code: string }).code, 'missing_todo_id');

  const notFoundItem = await patch(dm, { action: 'complete', id: 't999' });
  assert.equal(notFoundItem.status, 400);
  assert.equal(((await notFoundItem.json()) as { code: string }).code, 'invalid_todo_update');

  // start / complete / pending / remove 全动作闭环
  await write(dm, [
    { text: '第一件事', status: 'pending' },
    { text: '第二件事', status: 'pending' },
  ]);
  const started = await patch(dm, { action: 'start', id: 't2' });
  assert.equal(started.status, 200);
  assert.equal(((await started.json()) as { todos: TodoItem[] }).todos[1]!.status, 'in_progress');

  const completed = await patch(dm, { action: 'complete', id: 't2' });
  assert.equal(completed.status, 200);
  assert.equal(((await completed.json()) as { todos: TodoItem[] }).todos[1]!.status, 'completed');

  const reverted = await patch(dm, { action: 'pending', id: 't2' });
  assert.equal(reverted.status, 200);
  assert.equal(((await reverted.json()) as { todos: TodoItem[] }).todos[1]!.status, 'pending');

  const removed = await patch(dm, { action: 'remove', id: 't1' });
  assert.equal(removed.status, 200);
  assert.deepEqual(((await removed.json()) as { todos: TodoItem[] }).todos, [
    { id: 't2', text: '第二件事', status: 'pending' },
  ]);

  const notFound = await patch('9999999', { action: 'clear' });
  assert.equal(notFound.status, 404);
  assert.equal(((await notFound.json()) as { code: string }).code, 'conversation_not_found');
});

test('todo_update 与 todoReminderHook 边界分支：上限拦截、数字/大小写 id、歧义文本、字符串用户消息与空消息列表', async () => {
  const { applyTodoUpdate } = await import('../src/runtime/todos.js');

  // 1) 上限拦截
  const full = Array.from({ length: 30 }, (_, i) => ({
    id: `t${i + 1}`,
    text: `事项 ${i + 1}`,
    status: 'pending' as const,
  }));
  const overflow = applyTodoUpdate(full, { action: 'add', text: '第31条' });
  assert.equal(overflow.ok, false);

  // 2) 数字简写 id、大小写不敏感 id、重复 start 不产生 changed、歧义模糊文本拒绝
  const base: TodoItem[] = [
    { id: 't1', text: '重构模块 Alpha', status: 'in_progress' },
    { id: 't2', text: '重构模块 Beta', status: 'pending' },
  ];
  const sameStart = applyTodoUpdate(base, { action: 'start', id: 'T1' });
  assert.equal(sameStart.ok, true);
  if (sameStart.ok) assert.equal(sameStart.changed, false);

  const numericComplete = applyTodoUpdate(base, { action: 'complete', id: '2' });
  assert.equal(numericComplete.ok, true);
  if (numericComplete.ok) assert.equal(numericComplete.items[1]!.status, 'completed');

  const ambiguous = applyTodoUpdate(base, { action: 'complete', text: '重构模块' });
  assert.equal(ambiguous.ok, false);

  // toggle：in_progress -> completed -> pending
  const toggled = applyTodoUpdate(base, { action: 'toggle', id: 't1' });
  assert.equal(toggled.ok, true);
  if (toggled.ok) {
    assert.equal(toggled.items[0]!.status, 'completed');
    const toggledBack = applyTodoUpdate(toggled.items, { action: 'toggle', id: 't1' });
    assert.equal(toggledBack.ok, true);
    if (toggledBack.ok) assert.equal(toggledBack.items[0]!.status, 'pending');
  }

  // 3) todoReminderHook 对 string 类型 user.content 与无目标消息的处理
  const beforeRequest = (todoReminderHook as unknown as {
    handlers: {
      beforeRequest: (
        req: { messages: readonly Record<string, unknown>[] },
        api: unknown,
        ctx: unknown,
      ) => Promise<{ messages: readonly Record<string, unknown>[] } | undefined>;
    };
  }).handlers.beforeRequest;

  await write(dm, [{ text: '写完单测', status: 'in_progress' }]);
  assert.equal(await beforeRequest({ messages: [] }, apiFor(dm), ctx), undefined);
  assert.equal(
    await beforeRequest({ messages: [{ role: 'system', content: 'sys', timestamp: 1 }] }, apiFor(dm), ctx),
    undefined,
  );

  const strUser = { role: 'user', content: '开始吧', timestamp: 2 };
  const injectedStr = await beforeRequest({ messages: [strUser] }, apiFor(dm), ctx);
  assert.ok(injectedStr);
  assert.match(String(injectedStr!.messages[0]!.content), /^开始吧\n\n<current_todos>/);

  const emptyStrUser = { role: 'user', content: '', timestamp: 3 };
  const injectedEmptyStr = await beforeRequest({ messages: [emptyStrUser] }, apiFor(dm), ctx);
  assert.ok(injectedEmptyStr);
  assert.match(String(injectedEmptyStr!.messages[0]!.content), /^<current_todos>/);
});

test("todo_update 歧义匹配防护：同名待办必须拒绝并要求 id 指定，避免改错条目", async () => {
  // 造两条同文本待办，状态一 pending 一 in_progress
  await write(dm, [
    { text: "修复登录", status: "pending" },
    { text: "修复登录", status: "in_progress" },
  ]);

  // ① complete 不带 id → 必须报错且两条状态都不变
  const ambiguousRes = await update(dm, { action: "complete", text: "修复登录" });
  assert.equal(ambiguousRes.isError, true, "同名待办未传 id 必须报错拒绝");
  assert.match(textOf(ambiguousRes), /有多条同名待办，请用 id 指定/);
  assert.match(textOf(ambiguousRes), /t1/);
  assert.match(textOf(ambiguousRes), /t2/);
  assert.deepEqual(await persisted(dm), [
    { id: "t1", text: "修复登录", status: "pending" },
    { id: "t2", text: "修复登录", status: "in_progress" },
  ]);

  // ② 带正确 id → 只有目标那条变化
  const targetedRes = await update(dm, { action: "complete", id: "t1", text: "修复登录" });
  assert.equal(targetedRes.isError, undefined, "带正确 id 必须成功执行");
  assert.deepEqual(await persisted(dm), [
    { id: "t1", text: "修复登录", status: "completed" },
    { id: "t2", text: "修复登录", status: "in_progress" },
  ]);

  // 纯数字简写 id 也应能准确指定目标条目（t2）
  const numericRes = await update(dm, { action: "complete", id: "2" });
  assert.equal(numericRes.isError, undefined);
  assert.deepEqual(await persisted(dm), [
    { id: "t1", text: "修复登录", status: "completed" },
    { id: "t2", text: "修复登录", status: "completed" },
  ]);

  // ③ 部分匹配歧义 → 报错
  await write(dm, [
    { text: "重构前端导航栏" },
    { text: "重构后端路由表" },
  ]);
  const partialAmbiguousRes = await update(dm, { action: "complete", text: "重构" });
  assert.equal(partialAmbiguousRes.isError, true, "部分匹配有多条候选时必须拒绝");
  assert.match(textOf(partialAmbiguousRes), /歧义/);
  assert.match(textOf(partialAmbiguousRes), /t1/);
  assert.match(textOf(partialAmbiguousRes), /t2/);
  assert.deepEqual(await persisted(dm), [
    { id: "t1", text: "重构前端导航栏", status: "pending" },
    { id: "t2", text: "重构后端路由表", status: "pending" },
  ]);
});

