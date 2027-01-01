/**
 * ACP 桥工具参数校验与兼容兜底回归：
 * 1. 外部 ACP 传非字符串参数（如 `{ to: 123 }`、`{ action: 123 }`）返回工具级 `isError` 结果，不抛 TypeError → JSON-RPC `-32000`；
 *    底层 `services` 副作用方法不被调用。
 * 2. `list_tasks` 的 `scope` 定制拒绝文案在恢复 schema 校验后保留；旧 3 参调用 `runListTasksTool` 不会对真实 `whoIs` 传 `''`。
 * 3. `report_to_user` 的 `kind: ''` 兜底 `'progress'`，`memory` / `memory_files` 的 `scope: ''` 兜底 `'bot'`。
 * 4. `routine_create` / `routine_update` 把解析归一化后的 `model` / `thinkingLevel` 写回传给原生调度工具，
 *    同时其余字段仍按原生 schema 校验；`routine_complete` 校验开启后正常路径仍回调 `onRoutineComplete`。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import type { BotConfig } from '../src/domain/types.js';
import { AcpPlatformBridge } from '../src/runtime/acp-platform-bridge/bridge.js';
import type { AcpBridgeSessionKind, AcpBridgeSessionContext } from '../src/runtime/acp-platform-bridge/types.js';
import {
  runMemoryFilesTool,
  runMemoryTool,
} from '../src/runtime/acp-platform-bridge/tool-dispatch/memory.js';
import { runReportToUserTool } from '../src/runtime/acp-platform-bridge/tool-dispatch/messaging.js';
import {
  runRoutineCompleteTool,
  runRoutineCreateTool,
  runRoutinePauseTool,
  runRoutineUpdateTool,
} from '../src/runtime/acp-platform-bridge/tool-dispatch/routines.js';
import { runListTasksTool } from '../src/runtime/acp-platform-bridge/tool-dispatch/tasks.js';
import type { PluginServices } from '../src/runtime/services.js';

const BOT = { id: 'bot-1', name: 'ACP Bot', acpAgentId: '' } as BotConfig;

interface FakeServicesOptions {
  whoIs?: (conversationId: string) => Promise<{ bot: BotConfig; thread: Record<string, unknown> }>;
}

function makeFakeServices(options: FakeServicesOptions = {}) {
  const calls = {
    sendBotMessage: [] as Array<Record<string, unknown>>,
    reportToUser: [] as Array<Record<string, unknown>>,
    listTasks: [] as Array<Record<string, unknown>>,
    whoIs: [] as string[],
    memoryApply: [] as Array<{ scope: string; action: string }>,
    readTopic: [] as Array<{ scope: string; name: string }>,
    createScheduledTask: [] as Array<Record<string, unknown>>,
    updateScheduledTask: [] as Array<Record<string, unknown>>,
  };
  const schedule = {
    id: 'st_1',
    title: '任务',
    scheduleSummary: '每 10 分钟',
    timezone: 'Asia/Shanghai',
    enabled: false,
    nextRunAt: null,
    deliver: 'card',
    kind: 'every',
    cronExpr: undefined,
    atMs: undefined,
    everyMs: 600_000,
    runCount: 0,
    prompt: 'p',
    createdAt: 1,
    updatedAt: 1,
  };
  const services = {
    store: {
      getBot: (id: string) => (id === BOT.id ? BOT : undefined),
      resolveCwd: () => '/tmp',
      listBots: () => [BOT],
    },
    whoIs:
      options.whoIs ??
      (async (conversationId: string) => {
        calls.whoIs.push(conversationId);
        return { bot: BOT, thread: { botId: BOT.id, kind: 'dm', taskId: '' } };
      }),
    sendBotMessage: async (input: Record<string, unknown>) => {
      calls.sendBotMessage.push(input);
      return { ok: true, message: '已发送' };
    },
    reportToUser: async (input: Record<string, unknown>) => {
      calls.reportToUser.push(input);
      return { ok: true, message: '已上报' };
    },
    listTasks: (input: Record<string, unknown>) => {
      calls.listTasks.push(input);
      return [];
    },
    memory: {
      apply: (scope: string, op: { action: string }) => {
        calls.memoryApply.push({ scope, action: op.action });
        return { ok: true, message: 'ok', view: { used: 0, limit: 1000, topics: [], entries: [] } };
      },
      readTopic: (scope: string, name: string) => {
        calls.readTopic.push({ scope, name });
        return 'topic content';
      },
    },
    lastUserMessage: async () => 'user text',
    createScheduledTask: async (input: Record<string, unknown>) => {
      calls.createScheduledTask.push(input);
      return { ok: true as const, schedule: { ...schedule, title: String(input.title ?? '任务') } };
    },
    updateScheduledTask: async (id: string, patch: Record<string, unknown>) => {
      calls.updateScheduledTask.push({ id, patch });
      return { ok: true as const, schedule: { ...schedule, id } };
    },
    pauseScheduledTask: async () => ({ ok: true as const, schedule }),
  } as unknown as PluginServices;

  return { services, calls };
}

type RpcResponse = {
  error?: { code: number; message: string };
  result?: { isError?: boolean; content?: Array<{ text?: string }>; text?: string };
};

async function callBridgeRpc(
  services: PluginServices,
  toolName: string,
  args: Record<string, unknown>,
  sessionKind: AcpBridgeSessionKind = 'dm',
): Promise<RpcResponse> {
  const bridge = new AcpPlatformBridge(() => services);
  try {
    const context: AcpBridgeSessionContext = {
      botId: BOT.id,
      conversationId: 'conv-1',
      sessionKind,
      agentId: 'agent-1',
    };
    const dispatch = (
      bridge as unknown as {
        dispatchSingleMcpJsonRpc: (msg: unknown, ctx: AcpBridgeSessionContext) => Promise<RpcResponse>;
      }
    ).dispatchSingleMcpJsonRpc.bind(bridge);
    return await dispatch(
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: toolName, arguments: args } },
      context,
    );
  } finally {
    await bridge.dispose();
  }
}

test('ACP 非字符串参数走 JSON-RPC tools/call 返回 isError 文本而不是 -32000，且不触发底层副作用', async () => {
  const { services, calls } = makeFakeServices();
  const cases: Array<[string, Record<string, unknown>]> = [
    ['send_message', { to: 123, text: 'hi' }],
    ['send_message', { to: 'bot-2', text: 123 }],
    ['memory', { action: 123 }],
    ['memory', { action: 'add', content: 123 }],
    ['memory_files', { command: 123, path: 'a.md' }],
    ['memory_files', { command: 'view', path: 123 }],
    ['assign_task', { to: 123, title: 't', spec: 's' }],
    ['list_tasks', { status: 123 }],
    ['report_to_user', { text: 123 }],
    ['routine_create', { title: 123, prompt: 'p' }],
    ['routine_pause', { id: 123 }],
  ];

  for (const [toolName, args] of cases) {
    const res = await callBridgeRpc(services, toolName, args);
    assert.equal(res.error, undefined, `${toolName} 不应返回 JSON-RPC 协议错误：${JSON.stringify(res)}`);
    assert.ok(res.result, `${toolName} 应有 result`);
    assert.equal(res.result.isError, true, `${toolName} 应返回 isError:true`);
    const text = (res.result.content ?? []).map((b) => b.text ?? '').join('');
    assert.ok(text.length > 0, `${toolName} 应返回可读错误文本`);
  }

  assert.equal(calls.sendBotMessage.length, 0);
  assert.equal(calls.memoryApply.length, 0);
  assert.equal(calls.readTopic.length, 0);
  assert.equal(calls.listTasks.length, 0);
  assert.equal(calls.createScheduledTask.length, 0);
});

test('list_tasks 保留 scope 定制拒绝文案，旧 3 参调用不对真实 whoIs 传空串', async () => {
  const { services, calls } = makeFakeServices({
    whoIs: async (conversationId: string) => {
      calls.whoIs.push(conversationId);
      if (!conversationId) throw new Error('whoIs must not be called with empty conversationId');
      return { bot: BOT, thread: { botId: BOT.id, kind: 'dm', taskId: '' } };
    },
  });

  for (const scope of ['all', 123]) {
    const refused = await runListTasksTool(services, BOT.id, { scope }, 'conv-1');
    assert.equal(refused.isError, true);
    assert.equal(refused.text, 'scope 参数已移除：要查别人的任务请用 botId 显式指定 Bot id；省略 botId 只列自己的。');
  }
  assert.equal(calls.listTasks.length, 0);

  // Legacy 3-argument direct call with real-like services (whoIs defined): falls back to passed botId.
  const legacy = await runListTasksTool(services, BOT.id, {});
  assert.equal(legacy.isError, undefined, legacy.text);
  assert.equal(legacy.text, '(没有任务)');
  assert.deepEqual(calls.listTasks[0], { botId: BOT.id, status: undefined });
  assert.deepEqual(calls.whoIs, [], '未传 conversationId 时不应调用底层 whoIs');

  // Normal 4-argument call resolves caller through conversationId.
  const scoped = await runListTasksTool(services, BOT.id, { botId: 'bot-2' }, 'conv-42');
  assert.equal(scoped.isError, undefined, scoped.text);
  assert.deepEqual(calls.whoIs, ['conv-42']);
  assert.deepEqual(calls.listTasks[1], { botId: 'bot-2', status: undefined });
});

test('空串兜底恢复：report_to_user kind 空串→progress，memory/memory_files scope 空串→bot', async () => {
  const { services, calls } = makeFakeServices();

  const report = await runReportToUserTool(services, BOT.id, 'conv-1', { text: '进展', kind: '' });
  assert.equal(report.isError, undefined, report.text);
  assert.equal(calls.reportToUser[0]?.kind, 'progress');

  const badKind = await runReportToUserTool(services, BOT.id, 'conv-1', { text: '进展', kind: 123 });
  assert.equal(badKind.isError, true);
  assert.equal(calls.reportToUser.length, 1, '非字符串 kind 不再静默兜底或抛异常，而是返回参数不合法');

  const mem = await runMemoryTool(services, BOT, 'conv-1', { action: '', scope: '' });
  assert.equal(mem.isError, undefined, mem.text);
  assert.deepEqual(calls.memoryApply[0], { scope: 'bot', action: 'view' });

  const memFiles = await runMemoryFilesTool(services, BOT, 'conv-1', { command: '', path: 'topics/a.md', scope: '' });
  assert.equal(memFiles.isError, undefined, memFiles.text);
  assert.deepEqual(calls.readTopic[0], { scope: 'bot', name: 'topics/a.md' });
});

test('routine_create/update 写回 model/thinkingLevel 归一化值，其余字段仍做 schema 校验', async () => {
  const { services, calls } = makeFakeServices();

  const created = await runRoutineCreateTool(services, BOT, {
    title: 'T',
    prompt: 'P',
    every: '10m',
    // extraKey 必须被 parseBridgeModelArg 归一化剥掉：透传原始 args 而不是 parsedModel.value 会带上它
    model: { provider: 'openai', modelId: 'gpt-1', extraKey: 'raw-must-be-normalized-away' },
    thinkingLevel: 'high',
  });
  assert.equal(created.isError, undefined, created.text);
  assert.equal(calls.createScheduledTask.length, 1);
  assert.deepEqual(calls.createScheduledTask[0]?.model, { provider: 'openai', modelId: 'gpt-1' });
  assert.equal(calls.createScheduledTask[0]?.thinkingLevel, 'high');

  const updated = await runRoutineUpdateTool(services, BOT, {
    id: 'st_1',
    model: null,
    thinkingLevel: null,
  });
  assert.equal(updated.isError, undefined, updated.text);
  assert.equal(calls.updateScheduledTask.length, 1);
  const patch = calls.updateScheduledTask[0]?.patch as Record<string, unknown>;
  assert.ok('model' in patch && patch.model === null, 'model:null 解析结果必须写回');
  assert.ok('thinkingLevel' in patch && patch.thinkingLevel === null, 'thinkingLevel:null 解析结果必须写回');

  // Non-string fields other than model/thinkingLevel are still rejected by schema validation.
  const badTitle = await runRoutineCreateTool(services, BOT, { title: 123, prompt: 'P', model: 'openai/gpt-1' });
  assert.equal(badTitle.isError, true);
  const badPatchTitle = await runRoutineUpdateTool(services, BOT, { id: 123, model: 'openai/gpt-1' });
  assert.equal(badPatchTitle.isError, true);
  const pausedBad = await runRoutinePauseTool(services, BOT, { id: 123 });
  assert.equal(pausedBad.isError, true);
  assert.equal(calls.createScheduledTask.length, 1, '字段非法时不应调用 createScheduledTask');
  assert.equal(calls.updateScheduledTask.length, 1, '字段非法时不应调用 updateScheduledTask');
});

test('routine_complete 开启校验后：合法入参仍触发 onRoutineComplete，非法类型返回 isError', async () => {
  const events: Array<{ notify: boolean; summary: string }> = [];
  const ok = await runRoutineCompleteTool('conv-r', { notify: true, summary: '做完了' }, (_cid, completion) => {
    events.push(completion);
  });
  assert.equal(ok.isError, undefined, ok.text);
  assert.deepEqual(events, [{ notify: true, summary: '做完了' }]);

  const badNotify = await runRoutineCompleteTool('conv-r', { notify: 'yes', summary: 'x' }, (_cid, c) => {
    events.push(c);
  });
  assert.equal(badNotify.isError, true);
  assert.equal(events.length, 1, '非法 notify 不应触发回调');
});
