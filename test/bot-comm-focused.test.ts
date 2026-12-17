import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-comm-focused-'));
process.env.PI_BOT_DATA = data;

const { createBotCommPlugin } = await import('../src/plugins/bot-comm.js');

after(() => fs.rmSync(data, { recursive: true, force: true }));

const CONV = 'dm-bot-a';
const api = { conversationId: CONV } as never;
const ctx = { abortSignal: new AbortController().signal } as never;

function toolOf(services: Record<string, unknown>, name: string) {
  const ext = createBotCommPlugin(services as never);
  const tool = ext.tools?.find((item) => item.name === name);
  assert.ok(tool, `bot-comm 必须注册 ${name}`);
  return tool;
}

const textOf = (result: unknown): string =>
  ((result as { output: Array<{ text?: string }> }).output ?? []).map((item) => item.text ?? '').join('');

const whoIs = async () => ({ bot: { id: 'bot-a' } });

test('message_task: 服务拒绝（非当事人）时映射为 isError，并把调用方 Bot 与会话传给服务', async () => {
  const calls: Array<Record<string, unknown>> = [];
  const tool = toolOf(
    {
      whoIs,
      messageTask: async (input: Record<string, unknown>) => {
        calls.push(input);
        return { ok: false, message: `没有任务 ${String(input.taskId)}` };
      },
    },
    'message_task',
  );
  const result = await tool.execute({ taskId: ' t-1 ', text: ' 改一下 ' }, api, ctx);
  assert.equal(result.isError, true);
  assert.equal(textOf(result), '没有任务 t-1');
  assert.deepEqual(calls, [
    { taskId: 't-1', text: '改一下', mode: 'interrupt', fromBotId: 'bot-a', fromConversationId: CONV },
  ]);
});

test('message_task: 非法 mode 回落到默认 interrupt，合法 mode 原样传递', async () => {
  const modes: unknown[] = [];
  const tool = toolOf(
    {
      whoIs,
      messageTask: async (input: { mode: unknown }) => {
        modes.push(input.mode);
        return { ok: true, message: 'ok' };
      },
    },
    'message_task',
  );
  for (const mode of ['bogus', 'steer', 'followUp', 'interrupt', undefined]) {
    const result = await tool.execute({ taskId: 't', text: 'x', ...(mode ? { mode } : {}) }, api, ctx);
    assert.equal(result.isError, false);
  }
  assert.deepEqual(modes, ['interrupt', 'steer', 'followUp', 'interrupt', 'interrupt']);
});

test('message_task: whoIs 失败时不调用 messageTask，错误向上抛出', async () => {
  let called = 0;
  const tool = toolOf(
    {
      whoIs: async () => {
        throw new Error('unknown conversation');
      },
      messageTask: async () => {
        called += 1;
        return { ok: true, message: 'ok' };
      },
    },
    'message_task',
  );
  await assert.rejects(() => tool.execute({ taskId: 't', text: 'x' }, api, ctx), /unknown conversation/);
  assert.equal(called, 0);
});

test('cancel_task: 服务拒绝映射为 isError，并带上调用方 Bot', async () => {
  const calls: Array<Record<string, unknown>> = [];
  const tool = toolOf(
    {
      whoIs,
      cancelTask: async (input: Record<string, unknown>) => {
        calls.push(input);
        return { ok: false, message: '没有任务 t-9' };
      },
    },
    'cancel_task',
  );
  const result = await tool.execute({ taskId: 't-9', reason: '不需要了' }, api, ctx);
  assert.equal(result.isError, true);
  assert.deepEqual(calls, [{ taskId: 't-9', reason: '不需要了', fromBotId: 'bot-a' }]);
});

test('assign_task: 服务失败时 isError，details 不伪造任务', async () => {
  const tool = toolOf(
    {
      assignTask: async () => ({ ok: false, message: '目标 Bot 不存在' }),
    },
    'assign_task',
  );
  const result = (await tool.execute({ to: 'ghost', title: 't', spec: 's', priority: 'urgent' }, api, ctx)) as {
    isError?: boolean;
    details?: Record<string, unknown>;
  };
  assert.equal(result.isError, true);
  assert.deepEqual(result.details, { taskId: null, to: null, title: null });
});

test('assign_task: 并发调用各自独立，互不串结果', async () => {
  let n = 0;
  const tool = toolOf(
    {
      assignTask: async (input: { title: string }) => {
        const i = ++n;
        await new Promise((r) => setTimeout(r, i % 2 === 0 ? 5 : 15));
        return { ok: true, message: `assigned ${input.title}`, task: { id: `task-${input.title}`, toBotId: 'bot-b', title: input.title } };
      },
    },
    'assign_task',
  );
  const results = (await Promise.all(
    ['a', 'b', 'c', 'd'].map((title) => tool.execute({ to: 'bot-b', title, spec: 's' }, api, ctx)),
  )) as Array<{ details: { taskId: string } }>;
  assert.deepEqual(results.map((r) => r.details.taskId), ['task-a', 'task-b', 'task-c', 'task-d']);
});

test('stop_all_work: 非主对话拒绝且不调用 stopAllWork', async () => {
  let called = 0;
  const tool = toolOf(
    {
      whoIs,
      isBotDm: async () => false,
      stopAllWork: async () => {
        called += 1;
        return {};
      },
    },
    'stop_all_work',
  );
  const result = await tool.execute({}, api, ctx);
  assert.equal(result.isError, true);
  assert.match(textOf(result), /只能从主对话调用/);
  assert.equal(called, 0);
});

test('stop_all_work: 主对话调用标记 fromOwnRun 并结束本轮', async () => {
  const calls: Array<Record<string, unknown>> = [];
  const tool = toolOf(
    {
      whoIs,
      isBotDm: async () => true,
      stopAllWork: async (input: Record<string, unknown>) => {
        calls.push(input);
        return { stopped: { tasks: [], subagents: [], backgroundJobs: [] }, turn: false, truncated: false };
      },
    },
    'stop_all_work',
  );
  const result = (await tool.execute({ reason: ' 停 ' }, api, ctx)) as { control?: { terminate?: boolean } };
  assert.equal(result.control?.terminate, true);
  assert.deepEqual(calls, [{ botId: 'bot-a', conversationId: CONV, reason: '停', fromOwnRun: true }]);
});
