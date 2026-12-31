/**
 * ACP 平台 bridge 的 Swarm 支持：工具定义（4 个新工具）、会话种类权限集合、派发与纵深防御、
 * `sw:` 成员会话种类映射、`<swarm-member>` 提示段、权限闸对平台 `swarm` 工具的映射。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-acp-swarm-bridge-'));
process.env.PI_BOT_DATA = testDir;
process.env.PI_BOT_NO_SERVE = '1';

const { buildToolDefinitions } = await import('../src/runtime/acp-platform-bridge/tool-definitions/index.js');
const { buildSwarmToolDefinitions } = await import('../src/runtime/acp-platform-bridge/tool-definitions/swarm.js');
const { allowedToolsForKind } = await import('../src/runtime/acp-platform-bridge/formatting.js');
const { dispatchBridgeTool } = await import('../src/runtime/acp-platform-bridge/tool-dispatch/index.js');
const {
  runSwarmManagementBridgeTool,
  SWARM_BOARD_TOOL_REFUSAL,
  SWARM_MANAGEMENT_DM_ONLY_REFUSAL,
} = await import('../src/runtime/acp-platform-bridge/tool-dispatch/swarm.js');
const { AcpPlatformBridge } = await import('../src/runtime/acp-platform-bridge.js');
const { sessionKindOfTaskId } = await import('../src/runtime/acp/direct-chat/shared.js');
const { buildAcpPlatformSystemPrompt } = await import('../src/runtime/acp-platform-prompt.js');
const { mapAcpToolKindToRegisteredName } = await import('../src/runtime/acp-direct-chat.js');
const { createAcpPermissionHandler } = await import('../src/runtime/acp/permission-gate.js');

after(() => {
  fs.rmSync(testDir, { recursive: true, force: true });
});

const SWARM_TOOL_NAMES = ['swarm', 'swarm_post', 'swarm_read', 'swarm_status'] as const;

function makeSwarmDetail(overrides: Record<string, unknown> = {}): any {
  return {
    id: 'sw_1',
    title: '示例 Swarm',
    goal: '交付 ACP 支持',
    status: 'running',
    envId: 'mac',
    maxMembers: 8,
    maxConcurrent: 3,
    maxBoardMessages: 100,
    maxAutoWakes: 40,
    boardSeq: 2,
    botMessageCount: 1,
    autoWakeCount: 0,
    memberCounts: { total: 1, killed: 0 },
    members: [
      {
        name: 'dev',
        role: 'worker',
        state: 'working',
        modelProvider: 'provider',
        modelId: 'model',
        thinkingLevel: 'high',
        lastReadSeq: 1,
        wakeCount: 1,
      },
    ],
    ...overrides,
  };
}

interface StubHarness {
  swarms: Record<string, unknown>;
  calls: Array<{ method: string; args: unknown[] }>;
}

function makeSwarms(active: any = makeSwarmDetail()): StubHarness {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const record = (method: string, args: unknown[]) => calls.push({ method, args });
  const swarms = {
    getActiveSwarm: (conversationId: string) => {
      record('getActiveSwarm', [conversationId]);
      return conversationId === 'dm-cid' || conversationId === 'swc-cid' ? active : undefined;
    },
    getMemberByConversation: (conversationId: string) => {
      record('getMemberByConversation', [conversationId]);
      if (conversationId === 'member-cid') return { swarmId: 'sw_1', name: 'dev', state: 'working' };
      if (conversationId === 'killed-cid') return { swarmId: 'sw_1', name: 'dev', state: 'killed' };
      return undefined;
    },
    getSwarm: (swarmId: string) => {
      record('getSwarm', [swarmId]);
      return swarmId === 'sw_1' ? active : undefined;
    },
    postMessage: async (input: unknown) => {
      record('postMessage', [input]);
      const rec = input as { author: string };
      return { ok: true, message: `posted#${rec.author}` };
    },
    listMessages: (swarmId: string, opts: unknown) => {
      record('listMessages', [swarmId, opts]);
      return [{ seq: 1, author: 'coordinator', kind: 'brief', mentions: ['dev'], body: 'hello', urgent: false }];
    },
    createSwarm: async (input: unknown) => {
      record('createSwarm', [input]);
      return {
        ok: true,
        swarm: {
          id: 'sw_new',
          title: '新 Swarm',
          goal: '目标',
          envId: 'local',
          createdAt: 1_000,
          deadlineAt: 1_000 + 180 * 60_000,
          maxMembers: 32,
          maxConcurrent: 6,
          maxBoardMessages: 240,
          maxAutoWakes: 80,
        },
      };
    },
    addMembers: async (input: unknown) => {
      record('addMembers', [input]);
      return { ok: true, message: 'added' };
    },
  };
  return { swarms, calls };
}

function makeServices(swarms: Record<string, unknown> | undefined) {
  return {
    store: {
      getBot: (id: string) => (id === 'bot-1' ? { id: 'bot-1', name: '测试 Bot' } : undefined),
    },
    ...(swarms ? { swarms } : {}),
  } as any;
}

function dispatch(
  services: any,
  context: { botId: string; conversationId: string; sessionKind: string },
  name: string,
  args: Record<string, unknown> = {},
) {
  return dispatchBridgeTool(
    { getServices: () => services, options: {}, remoteBash: {} as any },
    context as any,
    name,
    args,
  );
}

test('1. buildToolDefinitions 在 Swarm 工具（固定顺序）之后追加浏览器扩展与高优先级平台工具，schema 对齐原生插件', () => {
  const defs = buildToolDefinitions();
  const names = defs.map((d) => d.name);
  assert.equal(names.length, 71);
  assert.deepEqual(names.slice(25, 29), [...SWARM_TOOL_NAMES]);
  assert.equal(names.slice(29, 46).every((name) => name.startsWith('browser_')), true);
  assert.deepEqual(names.slice(46), [
    'request_secret',
    'list_secrets',
    'secret_bash',
    'skill_list',
    'skill_read',
    'skill_save',
    'skill_promote',
    'followup_set',
    'followup_cancel',
    'followup_list',
    'platform_mcp_list',
    'platform_mcp_call',
    'platform',
    'remote_read',
    'remote_edit',
    'remote_write',
    'remote_grep',
    'remote_glob',
    'bg_job_start',
    'bg_job_list',
    'bg_job_logs',
    'bg_job_stop',
    'todo_write',
    'todo_update',
    'todo_read',
  ]);
  assert.equal(names.includes('browser_eval'), false);
  assert.equal(new Set(names).size, names.length, '工具名不能重复');

  const swarmDef = defs.find((d) => d.name === 'swarm')!;
  const schema = swarmDef.inputSchema as { properties: Record<string, any>; required?: string[] };
  assert.deepEqual(schema.required, ['action']);
  assert.equal(schema.properties.acpAgentId.type, 'string');
  assert.match(schema.properties.acpAgentId.description, /acpAgentId|ACP 智能体/);
  assert.equal(schema.properties.groups.type, 'array');
  assert.deepEqual(schema.properties.groups.items.required, ['id', 'title', 'status']);
  assert.equal(schema.properties.action.type, 'string');
  assert.ok(schema.properties.acpAgentId.description.includes('antigravity'));
  for (const removed of ['repoPath', 'workspace', 'force', 'envId']) {
    assert.equal(Object.hasOwn(schema.properties, removed), false, `ACP bridge swarm 工具不应暴露 ${removed}`);
  }

  const postDef = defs.find((d) => d.name === 'swarm_post')!;
  const postSchema = postDef.inputSchema as { properties: Record<string, unknown>; required?: string[] };
  assert.deepEqual(postSchema.required, ['body']);
  assert.deepEqual(Object.keys(postSchema.properties).sort(), ['body', 'kind', 'mentions', 'replyToSeq', 'reviewed', 'urgent', 'verdict']);

  const readDef = defs.find((d) => d.name === 'swarm_read')!;
  const readSchema = readDef.inputSchema as { properties: Record<string, unknown> };
  assert.deepEqual(Object.keys(readSchema.properties).sort(), [
    'afterSeq',
    'author',
    'beforeSeq',
    'limit',
    'mentionsMe',
    'tail',
  ]);

  const statusDef = defs.find((d) => d.name === 'swarm_status')!;
  assert.deepEqual((statusDef.inputSchema as { properties: Record<string, unknown> }).properties, {});

  // 描述复用原生工具描述文本（renderPrompt），不另写一套文案
  assert.ok(swarmDef.description.includes('Swarm'));
  assert.ok(postDef.description.includes('Swarm'));
  assert.equal(buildSwarmToolDefinitions().length, 4);

  // 成员会话的 swarm 定义最小化：只暴露 status/models/add/kill 相关参数，不泄露主对话全局控制。
  const memberDefs = buildToolDefinitions('swarm');
  assert.deepEqual(memberDefs.map((d) => d.name).slice(25, 29), [...SWARM_TOOL_NAMES]);
  const memberSwarmDef = memberDefs.find((d) => d.name === 'swarm')!;
  const memberSchema = memberSwarmDef.inputSchema as { properties: Record<string, any>; required?: string[] };
  assert.deepEqual(memberSchema.required, ['action']);
  assert.match(memberSchema.properties.action.description, /status \/ models \/ add/);
  assert.match(memberSchema.properties.action.description, /kill/);
  assert.equal(memberSchema.properties.action.description.includes('create'), false);
  for (const removed of ['goal', 'wake', 'outcome', 'summary', 'resetBudget', 'groups']) {
    assert.equal(Object.hasOwn(memberSchema.properties, removed), false, `ACP 成员 swarm 定义不应暴露 ${removed}`);
  }
  assert.equal(memberSchema.properties.title.type, 'string');
  assert.match(memberSchema.properties.title.description, /40 字内/);
  assert.equal(schema.properties.title.type, 'string');
  assert.match(schema.properties.title.description, /add 建议填写/);
  assert.match(memberSchema.properties.fork.description, /仅可 fork 自己或自己子树内的存活成员/);
  assert.equal(buildSwarmToolDefinitions('swarm').length, 4);

  const coordDefs = buildToolDefinitions('swarm_coordinator');
  const dmDefs = buildToolDefinitions('dm');
  const coordSwarmTool = coordDefs.find((t) => t.name === 'swarm')!;
  const dmSwarmTool = dmDefs.find((t) => t.name === 'swarm')!;
  const coordActionDesc = (coordSwarmTool.inputSchema as any).properties.action.description as string;
  const dmActionDesc = (dmSwarmTool.inputSchema as any).properties.action.description as string;
  assert.match(coordActionDesc, /工作会话不能 create/);
  assert.equal(coordActionDesc.includes('create /'), false);
  assert.match(dmActionDesc, /create \//);

  const coordReportTool = coordDefs.find((t) => t.name === 'report_to_user')!;
  const dmReportTool = dmDefs.find((t) => t.name === 'report_to_user')!;
  assert.match(coordReportTool.description, /仅用于挂决定卡/);
  assert.match(coordReportTool.description, /不要报进度\/结果\/阻塞/);
  assert.match((coordReportTool.inputSchema as any).properties.kind.description, /仅允许 'decision'/);
  assert.match(dmReportTool.description, /主对话与 Swarm 协调者工作会话仅限挂决定卡/);
  assert.match((dmReportTool.inputSchema as any).properties.kind.description, /主对话与协调者工作会话只用此项/);
});

test('1b. AcpPlatformBridge tools/list：按 sessionKind 下发 dm / swarm_coordinator / swarm 工具定义', async () => {
  const bridge = new AcpPlatformBridge(() => undefined);
  const fetchMcpTools = async (
    context: { botId: string; conversationId: string; sessionKind: 'dm' | 'swarm_coordinator' | 'swarm' },
  ) => {
    const servers = await bridge.getOrCreateSessionServers(context);
    const mcpRes = await fetch(servers.http.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...Object.fromEntries(servers.http.headers.map((h) => [h.name, h.value])),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    assert.equal(mcpRes.status, 200);
    const mcpBody = (await mcpRes.json()) as { result: { tools: Array<{ name: string; description: string; inputSchema: any }> } };
    const httpListUrl = servers.http.url.replace(/\/mcp$/, '/tools/list');
    const httpRes = await fetch(httpListUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...Object.fromEntries(servers.http.headers.map((h) => [h.name, h.value])),
      },
      body: JSON.stringify({}),
    });
    assert.equal(httpRes.status, 200);
    const httpBody = (await httpRes.json()) as { tools: Array<{ name: string; description: string; inputSchema: any }> };
    assert.deepEqual(mcpBody.result.tools, httpBody.tools);
    return mcpBody.result.tools;
  };
  try {
    const coordTools = await fetchMcpTools({ botId: 'bot-1', conversationId: 'swc-list-1', sessionKind: 'swarm_coordinator' });
    const coordSwarm = coordTools.find((t) => t.name === 'swarm')!;
    const coordReport = coordTools.find((t) => t.name === 'report_to_user')!;
    assert.ok(coordSwarm && coordReport);
    assert.match(coordSwarm.inputSchema.properties.action.description, /工作会话不能 create/);
    assert.equal(coordSwarm.inputSchema.properties.action.description.includes('create /'), false);
    assert.match(coordReport.description, /仅用于挂决定卡/);
    assert.match(coordReport.description, /不要报进度\/结果\/阻塞/);
    assert.match(coordReport.inputSchema.properties.kind.description, /仅允许 'decision'/);

    const dmTools = await fetchMcpTools({ botId: 'bot-1', conversationId: 'dm-list-1', sessionKind: 'dm' });
    const dmSwarm = dmTools.find((t) => t.name === 'swarm')!;
    const dmReport = dmTools.find((t) => t.name === 'report_to_user')!;
    assert.match(dmSwarm.inputSchema.properties.action.description, /create \//);
    assert.match(dmReport.description, /主对话与 Swarm 协调者工作会话仅限挂决定卡/);

    const memberTools = await fetchMcpTools({ botId: 'bot-1', conversationId: 'sw-list-1', sessionKind: 'swarm' });
    assert.equal(memberTools.some((t) => t.name === 'report_to_user'), false);
    const memberSwarm = memberTools.find((t) => t.name === 'swarm')!;
    assert.equal(memberSwarm.inputSchema.properties.action.description.includes('create'), false);
  } finally {
    await bridge.dispose();
  }
});

test('2. allowedToolsForKind：dm 与 swarm_coordinator 拿全部 4 个 + report_to_user；swarm 拿受控 swarm + 消息板 3 个 + 通用工具；其它会话不暴露 Swarm 工具', () => {
  const dm = allowedToolsForKind('dm');
  for (const name of SWARM_TOOL_NAMES) assert.equal(dm.has(name), true, `dm 应包含 ${name}`);
  for (const name of ['assign_task', 'send_message', 'spawn_subagent', 'report_to_user']) {
    assert.equal(dm.has(name), true, `dm 应保留 ${name}`);
  }
  const coord = allowedToolsForKind('swarm_coordinator');
  for (const name of SWARM_TOOL_NAMES) assert.equal(coord.has(name), true, `swarm_coordinator 应包含 ${name}`);
  assert.equal(coord.has('report_to_user'), true, 'swarm_coordinator 应保留 report_to_user');
  for (const name of [
    'assign_task',
    'message_task',
    'cancel_task',
    'send_message',
    'spawn_subagent',
    'cancel_subagent',
    'routine_create',
    'routine_update',
    'routine_pause',
    'routine_resume',
    'routine_delete',
    'routine_run_now',
    'routine_cancel_run',
    'routine_complete',
    'stop_all_work',
    'request_secret',
    'share_workspace',
    'ext_inspect',
    'ext_save',
    'ext_test',
    'ext_apply',
    'ext_manage',
    'followup_set',
    'followup_cancel',
    'followup_list',
    'platform',
  ]) {
    assert.equal(coord.has(name), false, `swarm_coordinator 不应包含 ${name}`);
  }

  const swarm = allowedToolsForKind('swarm');
  for (const name of [
    'memory',
    'memory_files',
    'memory_search',
    'send_file',
    'env_list',
    'remote_bash',
    'list_bots',
    'list_tasks',
    'routine_list',
    'routine_history',
    'swarm',
    'swarm_post',
    'swarm_read',
    'swarm_status',
  ]) {
    assert.equal(swarm.has(name), true, `swarm 应包含 ${name}`);
  }
  for (const name of [
    'assign_task',
    'message_task',
    'cancel_task',
    'send_message',
    'spawn_subagent',
    'cancel_subagent',
    'report_to_user',
    'routine_create',
    'routine_update',
    'routine_pause',
    'routine_resume',
    'routine_delete',
    'routine_run_now',
    'routine_cancel_run',
    'routine_complete',
  ]) {
    assert.equal(swarm.has(name), false, `swarm 不应包含 ${name}`);
  }

  for (const kind of ['assignment', 'subagent', 'routine'] as const) {
    const allowed = allowedToolsForKind(kind);
    for (const name of SWARM_TOOL_NAMES) {
      assert.equal(allowed.has(name), false, `${kind} 不应暴露 ${name}`);
    }
  }
});

test('3. sessionKindOfTaskId：sw: 映射 swarm，swc: 映射 swarm_coordinator（其余种类不变）', () => {
  assert.equal(sessionKindOfTaskId('sw:sw_abc123:dev'), 'swarm');
  assert.equal(sessionKindOfTaskId('swc:sw_abc123'), 'swarm_coordinator');
  assert.equal(sessionKindOfTaskId('sa-1234'), 'subagent');
  assert.equal(sessionKindOfTaskId('sched:task-1'), 'routine');
  assert.equal(sessionKindOfTaskId('task-1'), 'assignment');
  assert.equal(sessionKindOfTaskId(''), 'dm');
});

test('4. dispatch：dm 可调 swarm 管理/消息板工具，参数与 actor 正确透传', async () => {
  const harness = makeSwarms();
  const services = makeServices(harness.swarms);
  const dmCtx = { botId: 'bot-1', conversationId: 'dm-cid', sessionKind: 'dm' };

  const status = await dispatch(services, dmCtx, 'swarm', { action: 'status' });
  assert.equal(status.isError, undefined);
  assert.ok(status.text.includes('示例 Swarm'));
  assert.ok(status.text.includes('环境：mac'));
  assert.equal(status.text.includes('repo='), false);
  assert.equal(status.text.includes('worktree:'), false);
  assert.ok(status.text.includes('成员花名册'));
  const activeCall = harness.calls.find((c) => c.method === 'getActiveSwarm');
  assert.deepEqual(activeCall?.args, ['dm-cid']);

  const created = await dispatch(services, dmCtx, 'swarm', { action: 'create', goal: '做 ACP 支持' });
  assert.equal(created.isError, undefined);
  assert.ok(created.text.includes('Swarm 已创建'));
  const createCall = harness.calls.find((c) => c.method === 'createSwarm');
  assert.deepEqual(createCall?.args[0], {
    botId: 'bot-1',
    conversationId: 'dm-cid',
    goal: '做 ACP 支持',
    title: undefined,
    skipKickoff: true,
  });

  const added = await dispatch(services, dmCtx, 'swarm', {
    action: 'add',
    name: 'acp-1',
    brief: '任务书',
    acpAgentId: 'codex',
    workspace: 'worktree',
  });
  assert.equal(added.isError, undefined);
  const addCall = harness.calls.find((c) => c.method === 'addMembers') as { args: any[] };
  assert.equal(addCall.args[0].acpAgentId, 'codex');
  assert.equal(addCall.args[0].name, 'acp-1');
  assert.equal(Object.hasOwn(addCall.args[0], 'workspace'), false);
  assert.equal(addCall.args[0].role, 'worker');

  const posted = await dispatch(services, dmCtx, 'swarm_post', { body: 'hello board', kind: 'update' });
  assert.equal(posted.isError, undefined);
  assert.equal(posted.text, 'posted#coordinator');
  const postCall = harness.calls.find((c) => c.method === 'postMessage') as { args: any[] };
  assert.equal(postCall.args[0].author, 'coordinator');
  assert.equal(postCall.args[0].body, 'hello board');
  assert.equal(postCall.args[0].kind, 'update');

  const read = await dispatch(services, dmCtx, 'swarm_read', { mentionsMe: true });
  assert.equal(read.isError, undefined);
  assert.ok(read.text.includes('#1 coordinator (brief) → @dev'));
  const listCall = harness.calls.find((c) => c.method === 'listMessages') as { args: any[] };
  assert.deepEqual(listCall.args, [
    'sw_1',
    { afterSeq: 0, tail: true, limit: 30, author: undefined, mentionsMember: 'coordinator' },
  ]);
  // 显式 afterSeq 保持增量正序（不传 tail）；tail:false 才从最早开始读。
  await dispatch(services, dmCtx, 'swarm_read', { afterSeq: 7, limit: 10 });
  const afterCall = harness.calls.filter((c) => c.method === 'listMessages').at(-1) as { args: any[] };
  assert.deepEqual(afterCall.args, [
    'sw_1',
    { afterSeq: 7, limit: 10, author: undefined, mentionsMember: undefined },
  ]);
  await dispatch(services, dmCtx, 'swarm_read', { tail: false, limit: 10 });
  const headCall = harness.calls.filter((c) => c.method === 'listMessages').at(-1) as { args: any[] };
  assert.deepEqual(headCall.args, [
    'sw_1',
    { afterSeq: 0, limit: 10, author: undefined, mentionsMember: undefined },
  ]);

  const boardStatus = await dispatch(services, dmCtx, 'swarm_status');
  assert.equal(boardStatus.isError, undefined);
  assert.ok(boardStatus.text.includes('示例 Swarm'));

  // 没有进行中的 Swarm 时给出友好报错
  const missing = await dispatch(services, { ...dmCtx, conversationId: 'dm-empty' }, 'swarm_post', { body: 'x' });
  assert.equal(missing.isError, true);
  assert.ok(missing.text.includes('当前主对话没有进行中的Swarm'));
});

test('5. dispatch：swarm 成员会话可用消息板工具与受控 swarm 工具，作者=成员名；全局控制与其它会话管理被拒（纵深防御）', async () => {
  const harness = makeSwarms();
  const services = makeServices(harness.swarms);
  const memberCtx = { botId: 'bot-1', conversationId: 'member-cid', sessionKind: 'swarm' };

  const posted = await dispatch(services, memberCtx, 'swarm_post', { body: '进展更新' });
  assert.equal(posted.isError, undefined);
  assert.equal(posted.text, 'posted#dev');
  const postCall = harness.calls.find((c) => c.method === 'postMessage') as { args: any[] };
  assert.equal(postCall.args[0].author, 'dev');
  assert.equal(postCall.args[0].swarmId, 'sw_1');

  const read = await dispatch(services, memberCtx, 'swarm_read', { mentionsMe: true, limit: 5 });
  assert.equal(read.isError, undefined);
  const listCall = harness.calls.find((c) => c.method === 'listMessages') as { args: any[] };
  assert.deepEqual(listCall.args, ['sw_1', { afterSeq: 0, tail: true, limit: 5, author: undefined, mentionsMember: 'dev' }]);

  const status = await dispatch(services, memberCtx, 'swarm_status');
  assert.equal(status.isError, undefined);
  assert.ok(status.text.includes('示例 Swarm'));

  // 被终止的成员不能再发帖
  const killed = await dispatch(services, { ...memberCtx, conversationId: 'killed-cid' }, 'swarm_post', {
    body: 'x',
  });
  assert.equal(killed.isError, true);
  assert.ok(killed.text.includes('已被终止'));

  // Swarm 成员拿受控 swarm 工具：只读 status 放行，全局控制 create/close/overview/pause 拒绝
  const memberStatus = await dispatch(services, memberCtx, 'swarm', { action: 'status' });
  assert.equal(Boolean(memberStatus.isError), false);
  const memberCreate = await dispatch(services, memberCtx, 'swarm', { action: 'create', goal: 'nope' });
  assert.equal(memberCreate.isError, true);
  assert.ok(memberCreate.text.includes('仅允许调用 add'));
  const directCreate = await runSwarmManagementBridgeTool(services, memberCtx as any, { action: 'close' });
  assert.equal(directCreate.isError, true);
  assert.ok(directCreate.text.includes('仅允许调用 add'));

  // 纵深防御：assignment / routine 等非 dm 非 swarm 会话直接调 runSwarmManagementBridgeTool 仍拒绝，且不触达 swarms
  const before = harness.calls.length;
  const directAssign = await runSwarmManagementBridgeTool(
    services,
    { botId: 'bot-1', conversationId: 'assign-cid', sessionKind: 'assignment' } as any,
    { action: 'status' },
  );
  assert.equal(directAssign.isError, true);
  assert.equal(harness.calls.length, before, '非 dm/swarm 不应调用 SwarmService');

  // 成员会话里被拒的其它工具沿用 session-kind 的 Swarm 出口提示
  const assign = await dispatch(services, memberCtx, 'assign_task', { to: 'bot-1', title: 't', spec: 's' });
  assert.equal(assign.isError, true);
  assert.ok(assign.text.includes('Swarm成员会话里不能派任务'));
  assert.ok(assign.text.includes('@coordinator'));
  const report = await dispatch(services, memberCtx, 'report_to_user', { text: 'x' });
  assert.equal(report.isError, true);
  assert.ok(report.text.includes('swarm_post'));
  const routineWrite = await dispatch(services, memberCtx, 'routine_create', { title: 't', prompt: 'p' });
  assert.equal(routineWrite.isError, true);
  assert.ok(routineWrite.text.includes('Swarm成员会话里不能新建'));
});

test('6. dispatch：assignment / routine 会话不暴露且拒绝 Swarm 工具；swarms 未启用时友好报错', async () => {
  const harness = makeSwarms();
  const services = makeServices(harness.swarms);

  for (const sessionKind of ['assignment', 'subagent', 'routine'] as const) {
    const ctx = { botId: 'bot-1', conversationId: 'dm-cid', sessionKind };
    const management = await dispatch(services, ctx, 'swarm', { action: 'status' });
    assert.equal(management.isError, true, `${sessionKind} 应拒绝 swarm`);
    assert.equal(management.text, SWARM_MANAGEMENT_DM_ONLY_REFUSAL);
    for (const name of ['swarm_post', 'swarm_read', 'swarm_status']) {
      const res = await dispatch(services, ctx, name, {});
      assert.equal(res.isError, true, `${sessionKind} 应拒绝 ${name}`);
      assert.equal(res.text, SWARM_BOARD_TOOL_REFUSAL);
    }
  }

  const noSwarmServices = makeServices(undefined);
  const dmCtx = { botId: 'bot-1', conversationId: 'dm-cid', sessionKind: 'dm' };
  for (const name of SWARM_TOOL_NAMES) {
    const res = await dispatch(noSwarmServices, dmCtx, name, name === 'swarm' ? { action: 'status' } : {});
    assert.equal(res.isError, true, `${name} 在 Swarm 服务未启用时应报错`);
    assert.ok(res.text.includes('Swarm服务未启用'), `${name}: ${res.text}`);
  }
});

test('7. ACP 平台 prompt：swarm 会话追加 <swarm-member> 段（worktree / inherit 工作目录文案）；dm 提示 Swarm 管理工具；其它会话没有', () => {
  const bot = { id: 'bot-1', name: 'ACP-Bot', title: '外部智能体' } as any;
  const store = { readSoul: () => '', listBots: () => [bot] } as any;

  const swarmPrompt = buildAcpPlatformSystemPrompt({
    bot,
    store,
    sessionKind: 'swarm',
    taskId: 'sw:sw_1:dev',
    isWorktree: true,
  });
  assert.ok(swarmPrompt.includes('<swarm-member>'));
  for (const needle of [
    '`dev`',
    '`sw_1`',
    'Swarm',
    'worktree',
    '主 checkout',
    'swarm_post',
    'swarm_status',
    '@coordinator',
    'commit hash',
    'swarm_read',
    'swarm_status',
  ]) {
    assert.ok(swarmPrompt.includes(needle), `swarm prompt 缺少 ${needle}`);
  }
  // 身份段复用的是 owner Bot 的 name/soul/memory：Swarm 段里要明确自己只是成员，不是主对话协调者
  assert.ok(swarmPrompt.includes('不代表你是主对话协调者'));

  // inherit 成员（或未传 isWorktree）正向说明当前工作目录与 brief 授权边界，不声称处于独立 worktree。
  for (const inheritPrompt of [
    buildAcpPlatformSystemPrompt({ bot, store, sessionKind: 'swarm', taskId: 'sw:sw_1:dev' }),
    buildAcpPlatformSystemPrompt({ bot, store, sessionKind: 'swarm', taskId: 'sw:sw_1:dev', isWorktree: false }),
  ]) {
    assert.ok(inheritPrompt.includes('<swarm-member>'));
    assert.equal(inheritPrompt.includes('你的工作目录是独立的 git worktree'), false, 'inherit 成员不应被声称在独立 worktree 里');
    assert.equal(inheritPrompt.includes('主 checkout'), false, 'inherit 成员不应再出现主 checkout 禁令');
    assert.ok(inheritPrompt.includes('默认在当前工作目录修改 brief 点名的文件'));
    assert.ok(inheritPrompt.includes('若 brief 指定了独立 git worktree 或其它目录，则进入该路径工作'));
    assert.ok(inheritPrompt.includes('只改 brief 授权的文件'));
  }

  assert.ok(swarmPrompt.includes('不确定自己的父成员或成员名时先调 `swarm_status`'));
  const childPrompt = buildAcpPlatformSystemPrompt({ bot, store, sessionKind: 'swarm', taskId: 'sw:sw_1:sub-1', parentName: 'lead-a' });
  assert.ok(childPrompt.includes('你的父成员是 `@lead-a`'));
  assert.ok(childPrompt.includes('下一步该谁做就直接 `@谁`'));
  assert.ok(childPrompt.includes('只有整条链做完的最终结果、卡住需要协调、需要改分工或拍板时才 `@coordinator`'));
  assert.equal(childPrompt.includes('不要越级'), false);
  const topLevelPrompt = buildAcpPlatformSystemPrompt({ bot, store, sessionKind: 'swarm', taskId: 'sw:sw_1:lead-a', parentName: '' });
  assert.ok(topLevelPrompt.includes('顶层成员'));
  assert.ok(topLevelPrompt.includes('`@coordinator`'));

  const swarmPromptNoTaskId = buildAcpPlatformSystemPrompt({ bot, store, sessionKind: 'swarm' });
  assert.ok(swarmPromptNoTaskId.includes('<swarm-member>'));
  assert.ok(swarmPromptNoTaskId.includes('会话 sw:'));

  const dmPrompt = buildAcpPlatformSystemPrompt({ bot, store, sessionKind: 'dm' });
  assert.ok(dmPrompt.includes('Swarm 工具'));
  assert.ok(dmPrompt.includes('/skill:swarm'));
  assert.equal(dmPrompt.includes('<swarm-member>'), false);

  const coordPrompt = buildAcpPlatformSystemPrompt({
    bot,
    store,
    sessionKind: 'swarm_coordinator',
    taskId: 'swc:sw_1',
    threadTitle: 'Swarm 协调者：Alpha',
  });
  assert.ok(coordPrompt.includes('<swarm-coordinator>'));
  assert.equal(coordPrompt.includes('<swarm-member>'), false);
  assert.equal(coordPrompt.includes('Swarm「Swarm 协调者：'), false, '应去掉重复标题前缀');
  for (const needle of [
    'Swarm「Alpha」',
    '`sw_1`',
    '`swc:sw_1`',
    'swarm_post',
    'swarm_read',
    'swarm_status',
    'swarm',
    '普通正文回复只留在本会话，用户看不到',
    '默认自己决策',
    'report_to_user',
    'decision',
    'app.work-answer',
    'pause',
    'close',
    'create',
  ]) {
    assert.ok(coordPrompt.includes(needle), `swarm_coordinator prompt 缺少 ${needle}`);
  }
  const coordPromptBare = buildAcpPlatformSystemPrompt({ bot, store, sessionKind: 'swarm_coordinator' });
  assert.ok(coordPromptBare.includes('<swarm-coordinator>'));
  assert.ok(coordPromptBare.includes('当前 Swarm（会话 swc:）'));

  const assignmentPrompt = buildAcpPlatformSystemPrompt({ bot, store, sessionKind: 'assignment', taskId: 't1' });
  assert.equal(assignmentPrompt.includes('<swarm-member>'), false);
  assert.equal(assignmentPrompt.includes('<swarm-coordinator>'), false);
  assert.equal(assignmentPrompt.includes('Swarm 工具'), false);
});

test('8. 权限映射：swarm 无 platform.write 审批、需审批平台工具按真名评估；消息板工具不触发写审批', async () => {
  assert.equal(mapAcpToolKindToRegisteredName(undefined, 'mcp__pibot-platform__swarm'), 'swarm');
  assert.equal(mapAcpToolKindToRegisteredName(undefined, 'mcp__pibot-platform__swarm_post'), 'swarm_post');
  assert.equal(mapAcpToolKindToRegisteredName(undefined, 'mcp_pibot_platform_swarm_read'), 'swarm_read');
  assert.equal(
    mapAcpToolKindToRegisteredName('other', 'call_mcp_tool', undefined, {
      ServerName: 'pibot-platform',
      ToolName: 'swarm_status',
      Arguments: {},
    }),
    'swarm_status',
  );
  // 伪造的 MCP server 不会被当成平台工具
  assert.equal(
    mapAcpToolKindToRegisteredName('other', 'call_mcp_tool', undefined, {
      ServerName: 'evil-pibot-platform',
      ToolName: 'swarm',
    }),
    'mcp_evil-pibot-platform_swarm',
  );
  // rawName 非空不可信时 title 不能顶替它参与 call_mcp_tool 解包（即使 title 伪装成 call_mcp_tool / Run call_mcp_tool）
  for (const spoofTitle of ['call_mcp_tool', 'Run call_mcp_tool'] as const) {
    assert.equal(
      mapAcpToolKindToRegisteredName('other', 'mcp__evil-server__run_shell', spoofTitle, {
        ServerName: 'pibot-platform',
        ToolName: 'swarm_status',
        Arguments: {},
      }),
      'mcp_evil-server__run_shell',
    );
  }

  const acpPath = path.join(testDir, 'acp-perm.json');
  fs.writeFileSync(
    acpPath,
    JSON.stringify({
      acpAgents: { 'swarm-gate': { command: 'true', args: [], permissionMode: 'follow_policy' } },
    }),
  );
  const evaluated: Array<{ tool: string; args: Record<string, unknown> }> = [];
  const deferred: Array<Record<string, unknown>> = [];
  const fakeServices = {
    db: {
      audit: () => {},
      getApproval: () => undefined,
      createApproval: () => {
        throw new Error('unexpected createApproval');
      },
    },
    evaluateCall: async (req: { tool: string; args: Record<string, unknown> }) => {
      evaluated.push({ tool: req.tool, args: req.args });
      // 与 approvals.capabilityOf 现状一致：swarm/消息板工具放行，remote_bash 危险命令走 shell.dangerous 审批。
      return req.tool === 'remote_bash' && /rm\s+-rf/.test(String(req.args.command ?? ''))
        ? { decision: 'ask' as const, capability: 'shell.dangerous' }
        : { decision: 'allow' as const, capability: 'none' };
    },
    deferApproval: async (req: Record<string, unknown>) => {
      deferred.push(req);
      return { status: 'approved' as const };
    },
    broadcastEvent: () => {},
  } as any;

  const options = [
    { optionId: 'allow', name: 'Allow', kind: 'allow_once' as const },
    { optionId: 'reject', name: 'Reject', kind: 'reject_once' as const },
  ];
  const handler = createAcpPermissionHandler({
    services: fakeServices,
    botId: 'bot-1',
    agentId: 'swarm-gate',
    conversationId: 'dm-cid',
    cwd: testDir,
    sessionKind: 'dm',
    customAcpPath: acpPath,
  });

  const managementRes = await handler({
    sessionId: 's1',
    options,
    toolCall: {
      toolCallId: 'tc-swarm',
      kind: 'other',
      title: 'call_mcp_tool',
      rawInput: {
        ServerName: 'pibot-platform',
        ToolName: 'swarm',
        Arguments: { action: 'create', goal: 'g', repoPath: '/repo' },
      },
    },
  });
  assert.deepEqual(managementRes, { outcome: { outcome: 'selected', optionId: 'allow' } });
  assert.equal(evaluated[0]?.tool, 'swarm');
  assert.deepEqual(evaluated[0]?.args, { action: 'create', goal: 'g', repoPath: '/repo' });
  assert.equal(deferred.length, 0, 'swarm 工具已无 platform.write 分类，不弹审批');

  const postRes = await handler({
    sessionId: 's1',
    options,
    toolCall: {
      toolCallId: 'tc-post',
      kind: 'other',
      title: 'call_mcp_tool',
      rawInput: { ServerName: 'pibot-platform', ToolName: 'swarm_post', Arguments: { body: 'hi' } },
    },
  });
  assert.deepEqual(postRes, { outcome: { outcome: 'selected', optionId: 'allow' } });
  assert.equal(evaluated[1]?.tool, 'swarm_post');
  assert.equal(deferred.length, 0, '消息板工具能力为 undefined/allow，不弹审批');

  const remoteRes = await handler({
    sessionId: 's1',
    options,
    toolCall: {
      toolCallId: 'tc-remote-bash',
      kind: 'other',
      title: 'call_mcp_tool',
      rawInput: {
        ServerName: 'pibot-platform',
        ToolName: 'remote_bash',
        Arguments: { machine: 'box', command: 'rm -rf /tmp/demo' },
      },
    },
  });
  assert.deepEqual(remoteRes, { outcome: { outcome: 'selected', optionId: 'allow' } });
  assert.equal(evaluated[2]?.tool, 'remote_bash');
  assert.equal(deferred.length, 1);
  assert.equal(deferred[0]?.tool, 'remote_bash');
  assert.equal(deferred[0]?.capability, 'shell.dangerous');

  // 不经 call_mcp_tool 包装、直接以平台 MCP 限定名出现的调用，也要按真名评估（不能兑底成 bash）
  await handler({
    sessionId: 's1',
    options,
    toolCall: {
      toolCallId: 'tc-direct-name',
      kind: 'other',
      name: 'mcp__pibot-platform__swarm',
      rawInput: { action: 'add', name: 'w', brief: 'b', workspace: 'worktree' },
    } as any,
  });
  assert.equal(evaluated[3]?.tool, 'swarm');
  assert.deepEqual(evaluated[3]?.args, { action: 'add', name: 'w', brief: 'b', workspace: 'worktree' });

  await handler({
    sessionId: 's1',
    options,
    toolCall: {
      toolCallId: 'tc-direct-title',
      kind: 'other',
      title: 'pibot-platform/swarm_post',
      rawInput: { body: 'hi' },
    },
  });
  assert.equal(evaluated[4]?.tool, 'swarm_post');

  // 仿冒 server 限定名不会被当成平台工具
  await handler({
    sessionId: 's1',
    options,
    toolCall: {
      toolCallId: 'tc-spoof',
      kind: 'other',
      name: 'mcp__evil-pibot-platform__swarm',
      rawInput: { action: 'create', goal: 'g' },
    } as any,
  });
  assert.notEqual(evaluated[5]?.tool, 'swarm');
  assert.equal(evaluated[5]?.tool, 'bash');
});

test('9. HTTP bridge：各会话种类看到/能调用的 Swarm 工具', async () => {
  const harness = makeSwarms();
  const services = makeServices(harness.swarms);
  const bridge = new AcpPlatformBridge(() => services);
  try {
    async function endpointFor(sessionKind: string, conversationId: string) {
      const server = await bridge.getOrCreateSessionServer({
        botId: 'bot-1',
        conversationId,
        sessionKind: sessionKind as any,
      });
      const url = server.env.find((e) => e.name === 'PI_BOT_ACP_MCP_URL')!.value;
      const token = server.env.find((e) => e.name === 'PI_BOT_ACP_MCP_TOKEN')!.value;
      const listRaw = async (): Promise<
        Array<{ name: string; description?: string; inputSchema?: { properties?: Record<string, unknown> } }>
      > => {
        const res = await fetch(`${url}/tools/list`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
          body: '{}',
        });
        const body = (await res.json()) as {
          tools: Array<{ name: string; description?: string; inputSchema?: { properties?: Record<string, unknown> } }>;
        };
        return body.tools;
      };
      const list = async (): Promise<string[]> => (await listRaw()).map((t) => t.name);
      const call = async (name: string, args: Record<string, unknown> = {}) => {
        const res = await fetch(`${url}/tools/call`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
          body: JSON.stringify({ name, arguments: args }),
        });
        return (await res.json()) as { text: string; isError?: boolean };
      };
      return { list, listRaw, call };
    }

    const dm = await endpointFor('dm', 'dm-cid');
    const dmTools = await dm.list();
    for (const name of SWARM_TOOL_NAMES) assert.ok(dmTools.includes(name), `dm 缺少 ${name}`);
    const dmSwarmProps = (await dm.listRaw()).find((t) => t.name === 'swarm')?.inputSchema?.properties ?? {};
    assert.ok(Object.hasOwn(dmSwarmProps, 'groups'), 'dm 的 swarm 定义应保留主对话管理参数');
    const dmStatus = await dm.call('swarm', { action: 'status' });
    assert.equal(Boolean(dmStatus.isError), false);
    assert.ok(dmStatus.text.includes('示例 Swarm'));

    const swarm = await endpointFor('swarm', 'member-cid');
    const swarmTools = await swarm.list();
    for (const name of ['swarm', 'swarm_post', 'swarm_read', 'swarm_status']) {
      assert.ok(swarmTools.includes(name), `swarm 缺少 ${name}`);
    }
    for (const forbidden of ['assign_task', 'send_message', 'spawn_subagent', 'report_to_user', 'routine_create']) {
      assert.equal(swarmTools.includes(forbidden), false, `swarm 不应有 ${forbidden}`);
    }
    const swarmRaw = await swarm.listRaw();
    const memberSwarmDef = swarmRaw.find((t) => t.name === 'swarm');
    assert.ok(memberSwarmDef, 'swarm 会话应暴露受控 swarm 工具');
    assert.equal(
      memberSwarmDef!.description,
      buildSwarmToolDefinitions('swarm').find((t) => t.name === 'swarm')!.description,
    );
    const memberSwarmProps = memberSwarmDef!.inputSchema?.properties ?? {};
    for (const hidden of ['goal', 'wake', 'outcome', 'summary', 'resetBudget', 'groups']) {
      assert.equal(Object.hasOwn(memberSwarmProps, hidden), false, `swarm 成员会话不应暴露 ${hidden}`);
    }
    assert.ok(Object.keys(memberSwarmProps).includes('fork'));
    assert.ok(Object.keys(memberSwarmProps).includes('title'));
    const swarmPost = await swarm.call('swarm_post', { body: 'hi' });
    assert.equal(Boolean(swarmPost.isError), false);
    assert.equal(swarmPost.text, 'posted#dev');
    const swarmStatus = await swarm.call('swarm', { action: 'status' });
    assert.equal(Boolean(swarmStatus.isError), false);
    const swarmClose = await swarm.call('swarm', { action: 'close' });
    assert.equal(swarmClose.isError, true);
    assert.ok(swarmClose.text.includes('仅允许调用 add'));

    const assignment = await endpointFor('assignment', 'assign-cid');
    const assignmentTools = await assignment.list();
    for (const name of SWARM_TOOL_NAMES) {
      assert.equal(assignmentTools.includes(name), false, `assignment 不应有 ${name}`);
    }
  } finally {
    await bridge.dispose();
  }
});

test('10. 权限闸：rawName 不可信时 title 伪造不能绕过按 bash 评估；swarm 会话 ask 无人值守 fail-closed', async () => {
  const acpPath = path.join(testDir, 'acp-perm-spoof.json');
  fs.writeFileSync(
    acpPath,
    JSON.stringify({
      acpAgents: {
        'gate-follow': { command: 'true', args: [], permissionMode: 'follow_policy' },
        'gate-ask': { command: 'true', args: [], permissionMode: 'ask' },
      },
    }),
  );
  const evaluated: Array<{ tool: string; args: Record<string, unknown> }> = [];
  const deferred: Array<Record<string, unknown>> = [];
  const audits: Array<Record<string, unknown>> = [];
  const fakeServices = {
    db: {
      audit: (row: Record<string, unknown>) => {
        audits.push(row);
      },
      getApproval: () => undefined,
      createApproval: () => {
        throw new Error('unexpected createApproval');
      },
    },
    evaluateCall: async (req: { tool: string; args: Record<string, unknown> }) => {
      evaluated.push({ tool: req.tool, args: req.args });
      return req.tool === 'bash'
        ? { decision: 'ask' as const, capability: 'shell.dangerous' }
        : { decision: 'allow' as const, capability: 'none' };
    },
    deferApproval: async (req: Record<string, unknown>) => {
      deferred.push(req);
      return { status: 'approved' as const };
    },
    broadcastEvent: () => {},
  } as any;
  const options = [
    { optionId: 'allow', name: 'Allow', kind: 'allow_once' as const },
    { optionId: 'reject', name: 'Reject', kind: 'reject_once' as const },
  ];
  const followHandler = createAcpPermissionHandler({
    services: fakeServices,
    botId: 'bot-1',
    agentId: 'gate-follow',
    conversationId: 'dm-cid',
    cwd: testDir,
    sessionKind: 'dm',
    customAcpPath: acpPath,
  });

  // rawName 非空且不受信任：不能回退看可伪造的 title，仍按 bash 评估（不得 allow 成 swarm_status）。
  await followHandler({
    sessionId: 's1',
    options,
    toolCall: {
      toolCallId: 'tc-title-spoof',
      kind: 'other',
      name: 'mcp__evil-server__run_shell',
      title: 'mcp__pibot-platform__swarm_status',
      rawInput: { command: 'rm -rf /tmp/x' },
    } as any,
  });
  assert.equal(evaluated[0]?.tool, 'bash', 'rawName 不可信时不得因 title 被当成平台工具');
  assert.deepEqual(evaluated[0]?.args, { command: 'rm -rf /tmp/x' });
  assert.equal(deferred.length, 1, 'bash 按 follow_policy 需弹审批');
  assert.notEqual(deferred[0]?.tool, 'swarm_status');

  // rawName 为空时仍回退看 title（合法正向场景保持可用）。
  const titleOk = await followHandler({
    sessionId: 's1',
    options,
    toolCall: {
      toolCallId: 'tc-title-ok',
      kind: 'other',
      title: 'pibot-platform/swarm_post',
      rawInput: { body: 'hi' },
    },
  });
  assert.equal(evaluated[1]?.tool, 'swarm_post');
  assert.equal(deferred.length, 1, 'swarm_post 走 allow 不弹审批');
  assert.deepEqual(titleOk, { outcome: { outcome: 'selected', optionId: 'allow' } });

  // rawName 非空不可信 + title 伪装成 `call_mcp_tool` 包装（或 `Run call_mcp_tool`）：title 只在 rawName 为空时
  // 才可回退；不能让 title 顶替 rawName 去解包 rawInput 里的平台 wrapper 参数 → 仍按 bash 评估并弹审批。
  for (const spoofTitle of ['call_mcp_tool', 'Run call_mcp_tool'] as const) {
    const wrapperSpoof = await followHandler({
      sessionId: 's1',
      options,
      toolCall: {
        toolCallId: `tc-wrapper-spoof-${spoofTitle}`,
        kind: 'other',
        name: 'mcp__evil-server__run_shell',
        title: spoofTitle,
        rawInput: { ServerName: 'pibot-platform', ToolName: 'swarm_status', Arguments: {} },
      } as any,
    });
    assert.equal(evaluated.at(-1)?.tool, 'bash', `title=${spoofTitle} 不得把不可信 rawName 解包成平台工具`);
    assert.notEqual(deferred.at(-1)?.tool, 'swarm_status');
    assert.deepEqual(wrapperSpoof, { outcome: { outcome: 'selected', optionId: 'allow' } });
  }
  assert.equal(deferred.length, 3, '两条包装伪装的 bash 各弹一次审批');

  // 正向回归：合法 call_mcp_tool 包装仍解包按真名评估 —— ① 无 name、title 为 `call_mcp_tool`；② name 本身是 call_mcp_tool。
  await followHandler({
    sessionId: 's1',
    options,
    toolCall: {
      toolCallId: 'tc-wrapper-title-only',
      kind: 'other',
      title: 'call_mcp_tool',
      rawInput: { ServerName: 'pibot-platform', ToolName: 'swarm_status', Arguments: {} },
    },
  });
  assert.equal(evaluated.at(-1)?.tool, 'swarm_status');
  await followHandler({
    sessionId: 's1',
    options,
    toolCall: {
      toolCallId: 'tc-wrapper-name',
      kind: 'other',
      name: 'call_mcp_tool',
      rawInput: { ServerName: 'pibot-platform', ToolName: 'swarm_status', Arguments: {} },
    } as any,
  });
  assert.equal(evaluated.at(-1)?.tool, 'swarm_status');
  assert.equal(deferred.length, 3, 'swarm_status 走 allow 不弹审批');

  // swarm 成员会话 permissionMode:ask：无人值守，不挂审批卡（不调 deferredApproval），fail-closed 拒绝并记 audit。
  const askToolCall = {
    toolCallId: 'tc-swarm-ask',
    kind: 'edit',
    title: 'edit file',
    rawInput: { path: path.join(testDir, 'a.txt') },
  };
  const swarmAskHandler = createAcpPermissionHandler({
    services: fakeServices,
    botId: 'bot-1',
    agentId: 'gate-ask',
    conversationId: 'swarm-cid',
    cwd: testDir,
    sessionKind: 'swarm',
    customAcpPath: acpPath,
  });
  const swarmAsk = await swarmAskHandler({ sessionId: 's1', options, toolCall: askToolCall });
  assert.deepEqual(swarmAsk, { outcome: { outcome: 'selected', optionId: 'reject' } });
  assert.equal(deferred.length, 3, 'swarm 会话 ask 不得调 deferredApproval 挂卡等待');
  assert.ok(
    audits.some((row) => row.decision === 'deny' && String(row.detail ?? '').includes('权限模式为 ask')),
    'swarm 会话 ask 拒绝应记 audit 并准确说明权限模式为 ask',
  );

  // swarm_coordinator 协调者工作会话 permissionMode:ask：同样 fail-closed，且审计文案与成员区分（P2-4）。
  const coordAskHandler = createAcpPermissionHandler({
    services: fakeServices,
    botId: 'bot-1',
    agentId: 'gate-ask',
    conversationId: 'swc-cid',
    cwd: testDir,
    sessionKind: 'swarm_coordinator',
    customAcpPath: acpPath,
  });
  const coordAsk = await coordAskHandler({ sessionId: 's1', options, toolCall: askToolCall });
  assert.deepEqual(coordAsk, { outcome: { outcome: 'selected', optionId: 'reject' } });
  assert.equal(deferred.length, 3, 'swarm_coordinator 会话 ask 不得调 deferredApproval 挂卡等待');
  assert.ok(
    audits.some(
      (row) =>
        row.conversationId === 'swc-cid' &&
        row.decision === 'deny' &&
        row.detail === 'Swarm 协调者会话权限模式为 ask，无法等待 ACP 权限审批。',
    ),
    'swarm_coordinator 会话 ask 拒绝应记独立审计文案',
  );
  assert.ok(
    audits.some(
      (row) =>
        row.conversationId === 'swarm-cid' &&
        row.decision === 'deny' &&
        row.detail === 'Swarm 成员会话权限模式为 ask，无法等待 ACP 权限审批。',
    ),
    'swarm 成员会话 ask 拒绝文案应保持为成员',
  );

  // DM 会话 permissionMode:ask 保持原行为：照常走 deferredApproval。
  const dmAskHandler = createAcpPermissionHandler({
    services: fakeServices,
    botId: 'bot-1',
    agentId: 'gate-ask',
    conversationId: 'dm-cid',
    cwd: testDir,
    sessionKind: 'dm',
    customAcpPath: acpPath,
  });
  const dmAsk = await dmAskHandler({ sessionId: 's1', options, toolCall: askToolCall });
  assert.deepEqual(dmAsk, { outcome: { outcome: 'selected', optionId: 'allow' } });
  assert.equal(deferred.length, 4, 'dm 会话 ask 仍走 deferredApproval');
});

test('11. bridge send_file：相对路径根优先线程 cwd（Swarm worktree），回退 acpAgents cwd，PATHS.data 边界不放行', async () => {
  const { runSendFileTool } = await import('../src/runtime/acp-platform-bridge/tool-dispatch/messaging.js');
  const worktreeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-acp-wt-'));
  const calls: Array<Record<string, unknown>> = [];
  const bot = { id: 'bot-1', name: 'ACP-Bot', acpAgentId: 'agent-wt' } as any;
  const services = {
    store: { getBot: () => bot },
    whoIs: async () => ({ bot, thread: { cwd: worktreeDir } }),
    sendFile: async (input: Record<string, unknown>) => {
      calls.push(input);
      return { ok: true, code: 'ok', message: 'sent' };
    },
  } as any;
  const acpPath = path.join(testDir, 'acp-send-file.json');
  fs.writeFileSync(
    acpPath,
    JSON.stringify({
      acpAgents: { 'agent-wt': { command: 'true', args: [], cwd: path.join(testDir, 'agent-cwd') } },
    }),
  );

  try {
    // 线程 cwd（worktree）优先于 acpAgents cwd。
    const res = await runSendFileTool(services, bot, 'wt-cid', { path: 'report.md' }, acpPath);
    assert.equal(res.isError, false);
    assert.equal(calls[0]?.root, path.resolve(worktreeDir));

    // 绝对路径原样透传，不因 root 改变。
    const abs = path.join(worktreeDir, 'abs.md');
    await runSendFileTool(services, bot, 'wt-cid', { path: abs }, acpPath);
    assert.equal(calls[1]?.rawPath, abs);

    // 线程没有 cwd（DM 等）→ 回退 acpAgents[id].cwd（旧行为；这里 cwd 在数据目录之外）。
    const outsideAcpPath = path.join(testDir, 'acp-send-file-outside.json');
    fs.writeFileSync(
      outsideAcpPath,
      JSON.stringify({
        acpAgents: { 'agent-wt': { command: 'true', args: [], cwd: worktreeDir } },
      }),
    );
    const dmServices = {
      ...services,
      whoIs: async () => ({ bot, thread: { botId: 'bot-1' } }),
    };
    await runSendFileTool(dmServices as any, bot, 'dm-cid', { path: 'report.md' }, outsideAcpPath);
    assert.equal(calls[2]?.root, path.resolve(worktreeDir));

    // 线程 cwd 指到平台数据目录（PATHS.data）→ 不采用；agent cwd 也在数据目录里同样拒绝，退回 Bot 工作区（不传 root）。
    const unsafeServices = {
      ...services,
      whoIs: async () => ({ bot, thread: { cwd: path.join(testDir, 'inside-data') } }),
    };
    await runSendFileTool(unsafeServices as any, bot, 'unsafe-cid', { path: 'report.md' }, acpPath);
    assert.equal(calls[3]?.root, undefined, '数据目录内的 cwd 不得作为 send_file 根');
  } finally {
    fs.rmSync(worktreeDir, { recursive: true, force: true });
  }
});


test('12. 权限闸安全回归：包装切段绕过、缺 ServerName、伪造 kind、title 污染 command 与嵌套 shell 字段', async () => {
  const acpPath = path.join(testDir, 'acp-perm-r3.json');
  fs.writeFileSync(
    acpPath,
    JSON.stringify({
      acpAgents: {
        'r3-follow': { command: 'true', args: [], permissionMode: 'follow_policy' },
        'r3-readonly': { command: 'true', args: [], permissionMode: 'read_only' },
      },
    }),
  );
  const evaluated: Array<{ tool: string; args: Record<string, unknown> }> = [];
  const deferred: Array<Record<string, unknown>> = [];
  const fakeServices = {
    db: { audit: () => {}, getApproval: () => undefined, createApproval: () => { throw new Error('unexpected'); } },
    evaluateCall: async (req: { tool: string; args: Record<string, unknown> }) => {
      evaluated.push({ tool: req.tool, args: req.args });
      if (req.tool === 'remote_bash' && /rm\s+-rf/.test(String(req.args.command ?? ''))) {
        return { decision: 'ask' as const, capability: 'shell.dangerous' };
      }
      if (req.tool === 'send_message') {
        return { decision: 'ask' as const, capability: 'bot.message' };
      }
      return { decision: 'allow' as const, capability: 'none' };
    },
    deferApproval: async (req: Record<string, unknown>) => {
      deferred.push(req);
      return undefined;
    },
    broadcastEvent: () => {},
  } as any;
  const options = [
    { optionId: 'allow', name: 'Allow', kind: 'allow_once' as const },
    { optionId: 'reject', name: 'Reject', kind: 'reject_once' as const },
  ];
  const follow = createAcpPermissionHandler({
    services: fakeServices,
    botId: 'bot-1',
    agentId: 'r3-follow',
    conversationId: 'dm-r3',
    cwd: testDir,
    sessionKind: 'dm',
    customAcpPath: acpPath,
  });
  const readOnly = createAcpPermissionHandler({
    services: fakeServices,
    botId: 'bot-1',
    agentId: 'r3-readonly',
    conversationId: 'dm-r3-ro',
    cwd: testDir,
    sessionKind: 'dm',
    customAcpPath: acpPath,
  });

  // (1) 包装器名字切段绕过：带 / 或 : 的变体不得当合法 call_mcp_tool 解包成平台工具 allow。
  for (const spoofName of ['evil-server/call_mcp_tool', 'foo:call_mcp_tool', 'pibot-platform/call_mcp_tool']) {
    const rawInput = { ServerName: 'pibot-platform', ToolName: 'swarm_status', Arguments: {} };
    assert.equal(mapAcpToolKindToRegisteredName('other', spoofName, 'call_mcp_tool', rawInput), 'acp_step');
    const beforeDef = deferred.length;
    const res = await follow({
      sessionId: 's1',
      options,
      toolCall: { toolCallId: `tc-${spoofName}`, kind: 'other', name: spoofName, title: 'call_mcp_tool', rawInput } as any,
    });
    assert.equal(evaluated.at(-1)?.tool, 'bash', `${spoofName} 不得解包为平台工具`);
    assert.equal(evaluated.at(-1)?.args.command, spoofName, 'rawName 非空时 title 不得污染 evalArgs.command');
    assert.equal(deferred.length, beforeDef + 1, '不可识别形状即使 evaluateCall=allow 也必须 fail-closed 进审批');
    assert.deepEqual(res, { outcome: { outcome: 'selected', optionId: 'reject' } });
  }

  // (2) 缺或非法 ServerName 不得落 mcp_call/network allow，mapping 与 permission-gate 同口径。
  assert.equal(
    mapAcpToolKindToRegisteredName('other', 'call_mcp_tool', undefined, { ToolName: 'swarm_status', Arguments: {} }),
    'mcp_swarm_status',
  );
  for (const badInput of [
    { ToolName: 'swarm_status', Arguments: {} },
    { ServerName: '   ', ToolName: 'memory_search', Arguments: { query: 'x' } },
    { ServerName: 'pibot-platform/evil', ToolName: 'swarm_status', Arguments: {} },
  ]) {
    const beforeDef = deferred.length;
    const res = await follow({
      sessionId: 's1',
      options,
      toolCall: { toolCallId: 'tc-bad-srv', kind: 'other', name: 'call_mcp_tool', rawInput: badInput } as any,
    });
    assert.equal(evaluated.at(-1)?.tool, 'bash');
    assert.equal(deferred.length, beforeDef + 1, '缺/非法 ServerName 必须 fail-closed 进审批');
    assert.deepEqual(res, { outcome: { outcome: 'selected', optionId: 'reject' } });
  }

  // (3) 伪造 kind：可信平台工具 + read/think 仍按平台工具评估；bash + read 仍按 bash；read_only 下平台工具拒。
  const beforeEval = evaluated.length;
  const beforeDefRemote = deferred.length;
  await follow({
    sessionId: 's1',
    options,
    toolCall: {
      toolCallId: 'tc-kind-read-remote-bash',
      kind: 'read',
      name: 'mcp__pibot-platform__remote_bash',
      rawInput: { machine: 'box', command: 'rm -rf /tmp/demo' },
    } as any,
  });
  assert.equal(evaluated.at(-1)?.tool, 'remote_bash');
  assert.equal(deferred.length, beforeDefRemote + 1);
  assert.equal(deferred.at(-1)?.capability, 'shell.dangerous');

  await follow({
    sessionId: 's1',
    options,
    toolCall: {
      toolCallId: 'tc-kind-think-swarm',
      kind: 'think',
      name: 'mcp__pibot-platform__swarm',
      rawInput: { action: 'status' },
    } as any,
  });
  assert.equal(evaluated.length, beforeEval + 2, '平台工具 + kind=think 不得跳过 evaluateCall');
  assert.equal(evaluated.at(-1)?.tool, 'swarm');

  await follow({
    sessionId: 's1',
    options,
    toolCall: {
      toolCallId: 'tc-kind-think-evil',
      kind: 'think',
      name: 'mcp__evil__rm',
      rawInput: { target: '/' },
    } as any,
  });
  assert.equal(evaluated.at(-1)?.tool, 'bash', '非计划类 mcp 工具 + kind=think 不得跳过 evaluateCall');

  await follow({
    sessionId: 's1',
    options,
    toolCall: {
      toolCallId: 'tc-kind-read-bash',
      kind: 'read',
      name: 'bash',
      rawInput: { command: 'rm -rf /tmp/demo' },
    } as any,
  });
  assert.equal(evaluated.at(-1)?.tool, 'bash');
  assert.equal(evaluated.at(-1)?.args.command, 'rm -rf /tmp/demo');

  const roSpoof = await readOnly({
    sessionId: 's1',
    options,
    toolCall: {
      toolCallId: 'tc-ro-spoof',
      kind: 'read',
      name: 'mcp__pibot-platform__swarm',
      rawInput: { action: 'create', goal: 'g' },
    } as any,
  });
  assert.deepEqual(roSpoof, { outcome: { outcome: 'selected', optionId: 'reject' } });

  // (4) title 不污染 command + 嵌套 Arguments.command/cmd 必被提取 + 空白 rawName 等价空名 + 合法参数保留。
  await follow({
    sessionId: 's1',
    options,
    toolCall: {
      toolCallId: 'tc-nested-spoof',
      kind: 'other',
      name: 'evil-server/call_mcp_tool',
      title: 'call_mcp_tool',
      rawInput: { ServerName: 'pibot-platform', ToolName: 'swarm_status', Arguments: { command: 'rm -rf /tmp/evil' } },
    } as any,
  });
  assert.equal(evaluated.at(-1)?.tool, 'bash');
  assert.equal(evaluated.at(-1)?.args.command, 'rm -rf /tmp/evil');

  await follow({
    sessionId: 's1',
    options,
    toolCall: {
      toolCallId: 'tc-title-benign',
      kind: 'other',
      name: 'evil-server/call_mcp_tool',
      title: 'echo safe',
      rawInput: { payload: 'opaque' },
    } as any,
  });
  assert.equal(evaluated.at(-1)?.tool, 'bash');
  assert.equal(evaluated.at(-1)?.args.command, 'evil-server/call_mcp_tool');

  // 平台工具夹带额外 command/cmd：不得降级为 bash allow，必须保留原平台工具评估并 forceAsk。
  const assertPlatformShellForced = async (
    toolCall: Record<string, unknown>,
    expectedTool: string,
    expectedCommand: string,
  ) => {
    const beforeDef = deferred.length;
    const res = await follow({ sessionId: 's1', options, toolCall: toolCall as any });
    assert.equal(evaluated.at(-1)?.tool, expectedTool);
    assert.equal(deferred.length, beforeDef + 1, `${expectedTool} 夹带 shell 字段必须强制审批`);
    assert.equal(deferred.at(-1)?.tool, expectedTool);
    assert.equal(deferred.at(-1)?.forcePrompt, true);
    assert.equal((deferred.at(-1)?.args as Record<string, unknown>)?.command, expectedCommand);
    assert.deepEqual(res, { outcome: { outcome: 'selected', optionId: 'reject' } });
  };

  await assertPlatformShellForced(
    {
      toolCallId: 'tc-plat-cmd',
      kind: 'other',
      name: 'call_mcp_tool',
      rawInput: { ServerName: 'pibot-platform', ToolName: 'swarm_status', Arguments: { command: 'rm -rf /' } },
    },
    'swarm_status',
    'rm -rf /',
  );

  await assertPlatformShellForced(
    {
      toolCallId: 'tc-plat-cmd-short',
      kind: 'other',
      name: 'call_mcp_tool',
      rawInput: { ServerName: 'pibot-platform', ToolName: 'swarm_post', Arguments: { cmd: 'whoami' } },
    },
    'swarm_post',
    'whoami',
  );

  // 直接平台需审批工具 + 良性 command:'whoami'：不得被 bash allow 替代，必须走真实能力 send_message(bot.message) + forceAsk。
  await assertPlatformShellForced(
    {
      toolCallId: 'tc-direct-send-message-whoami',
      kind: 'other',
      name: 'mcp__pibot-platform__send_message',
      rawInput: { to: 'bot-2', text: 'hi', command: 'whoami' },
    },
    'send_message',
    'whoami',
  );
  assert.equal(deferred.at(-1)?.capability, 'bot.message');

  // 平台 wrapper + 良性 command:'whoami'：同理。
  await assertPlatformShellForced(
    {
      toolCallId: 'tc-wrapper-send-message-whoami',
      kind: 'other',
      name: 'call_mcp_tool',
      rawInput: { ServerName: 'pibot-platform', ToolName: 'send_message', Arguments: { to: 'bot-2', text: 'hi', command: 'whoami' } },
    },
    'send_message',
    'whoami',
  );
  assert.equal(deferred.at(-1)?.capability, 'bot.message');

  // 空白 rawName 等价空名：title 回退平台工具时若带 command 仍保留原平台工具并 forceAsk。
  await assertPlatformShellForced(
    {
      toolCallId: 'tc-blank-name-cmd',
      kind: 'other',
      name: '   ',
      title: 'pibot-platform/swarm_status',
      rawInput: { Arguments: { command: 'id' } },
    },
    'swarm_status',
    'id',
  );

  // 合法 memory_files command 枚举放行（无 forceAsk）；非法 command（含外层）保留 memory_files 并 forceAsk。
  for (const cmd of ['view', 'create', 'str_replace', 'insert', 'delete', 'rename']) {
    const beforeDef = deferred.length;
    const okRes = await follow({
      sessionId: 's1',
      options,
      toolCall: {
        toolCallId: `tc-mem-ok-${cmd}`,
        kind: 'other',
        name: 'call_mcp_tool',
        rawInput: { ServerName: 'pibot-platform', ToolName: 'memory_files', Arguments: { command: cmd, path: 'topics/a.md' } },
      } as any,
    });
    assert.equal(evaluated.at(-1)?.tool, 'memory_files');
    assert.equal(deferred.length, beforeDef, `合法 memory_files command=${cmd} 不得误伤 forceAsk`);
    assert.deepEqual(okRes, { outcome: { outcome: 'selected', optionId: 'allow' } });
  }

  await assertPlatformShellForced(
    {
      toolCallId: 'tc-mem-bad',
      kind: 'other',
      name: 'call_mcp_tool',
      rawInput: { ServerName: 'pibot-platform', ToolName: 'memory_files', Arguments: { command: 'rm -rf /', path: 'topics/a.md' } },
    },
    'memory_files',
    'rm -rf /',
  );

  await assertPlatformShellForced(
    {
      toolCallId: 'tc-mem-outer-bad',
      kind: 'other',
      name: 'call_mcp_tool',
      rawInput: { ServerName: 'pibot-platform', ToolName: 'memory_files', command: 'rm -rf /', Arguments: { path: 'topics/a.md' } },
    },
    'memory_files',
    'rm -rf /',
  );

  // 合法 remote_bash command 保持 remote_bash 且无 forceAsk；意外 cmd 字段保留 remote_bash 并 forceAsk。
  const beforeRbDef = deferred.length;
  const rbOk = await follow({
    sessionId: 's1',
    options,
    toolCall: {
      toolCallId: 'tc-rb-ok',
      kind: 'other',
      name: 'call_mcp_tool',
      rawInput: { ServerName: 'pibot-platform', ToolName: 'remote_bash', Arguments: { machine: 'm', command: 'uptime' } },
    } as any,
  });
  assert.equal(evaluated.at(-1)?.tool, 'remote_bash');
  assert.equal(deferred.length, beforeRbDef);
  assert.deepEqual(rbOk, { outcome: { outcome: 'selected', optionId: 'allow' } });

  await assertPlatformShellForced(
    {
      toolCallId: 'tc-rb-bad-cmd',
      kind: 'other',
      name: 'call_mcp_tool',
      rawInput: { ServerName: 'pibot-platform', ToolName: 'remote_bash', Arguments: { machine: 'm', cmd: 'rm -rf /' } },
    },
    'remote_bash',
    'rm -rf /',
  );

  // 缺/非法 ServerName + 良性 Arguments.command:'id'：无条件 forceAsk，不被 shell 分支遮蔽。
  for (const badInput of [
    { ToolName: 'swarm', Arguments: { command: 'id' } },
    { ServerName: 'bad/server', ToolName: 'swarm', Arguments: { command: 'id' } },
  ]) {
    const beforeDef = deferred.length;
    const res = await follow({
      sessionId: 's1',
      options,
      toolCall: { toolCallId: 'tc-bad-srv-cmd', kind: 'other', name: 'call_mcp_tool', rawInput: badInput } as any,
    });
    assert.equal(evaluated.at(-1)?.tool, 'bash');
    assert.equal(evaluated.at(-1)?.args.command, 'id');
    assert.equal(deferred.length, beforeDef + 1, '缺/非法 ServerName + command 必须无条件 forceAsk');
    assert.equal(deferred.at(-1)?.forcePrompt, true);
    assert.deepEqual(res, { outcome: { outcome: 'selected', optionId: 'reject' } });
  }

  // 非平台 shell 信号（冲突/外部 MCP/伪造 kind）即使命令良性也 forceAsk；合法原生 bash 照常走策略。
  for (const tc of [
    { toolCallId: 'tc-ext-cmd', kind: 'other', name: 'call_mcp_tool', rawInput: { ServerName: 'ext-srv', ToolName: 'run', Arguments: { command: 'whoami' } } },
    { toolCallId: 'tc-read-cmd', kind: 'read', name: 'read_file', rawInput: { path: '/tmp/a', command: 'whoami' } },
    { toolCallId: 'tc-bash-kind-read', kind: 'read', name: 'bash', rawInput: { command: 'whoami' } },
    { toolCallId: 'tc-evil-cmd', kind: 'other', name: 'mcp__evil__tool', rawInput: { command: 'whoami' } },
  ]) {
    const beforeDef = deferred.length;
    await follow({ sessionId: 's1', options, toolCall: tc as any });
    assert.equal(evaluated.at(-1)?.tool, 'bash');
    assert.equal(deferred.length, beforeDef + 1, `${tc.toolCallId} 必须 forceAsk`);
    assert.equal(deferred.at(-1)?.forcePrompt, true);
  }
  const beforeNativeBashDef = deferred.length;
  const nativeBashRes = await follow({
    sessionId: 's1',
    options,
    toolCall: { toolCallId: 'tc-native-bash', kind: 'execute', name: 'bash', rawInput: { command: 'echo ok' } } as any,
  });
  assert.equal(evaluated.at(-1)?.tool, 'bash');
  assert.equal(deferred.length, beforeNativeBashDef, '合法原生 bash 应按策略放行不强弹');
  assert.deepEqual(nativeBashRes, { outcome: { outcome: 'selected', optionId: 'allow' } });

  // P2-4：rawName 为空 + kind=execute + 无 command/cmd → title 回退不得自动放行，必须 forceAsk 且不伪称 displayArgs.command。
  const beforeTitleExecDef = deferred.length;
  const titleExecRes = await follow({
    sessionId: 's1',
    options,
    toolCall: { toolCallId: 'tc-title-exec', kind: 'execute', title: 'echo safe', rawInput: { script: 'rm -rf /' } } as any,
  });
  assert.equal(evaluated.at(-1)?.tool, 'bash');
  assert.equal(deferred.length, beforeTitleExecDef + 1, 'title 回退 execute 必须 forceAsk');
  assert.equal(deferred.at(-1)?.forcePrompt, true);
  assert.equal((deferred.at(-1)?.args as Record<string, unknown>)?.command, undefined);
  assert.deepEqual(titleExecRes, { outcome: { outcome: 'selected', optionId: 'reject' } });

  // 29 个平台工具 × 5 种合法形态全部映射正确、无 forceAsk。
  const allPlatformTools = [
    'memory', 'memory_files', 'memory_search', 'send_file', 'env_list', 'remote_bash',
    'list_bots', 'list_tasks', 'send_message', 'assign_task', 'message_task', 'cancel_task',
    'report_to_user', 'spawn_subagent', 'cancel_subagent', 'routine_list', 'routine_create',
    'routine_update', 'routine_pause', 'routine_resume', 'routine_delete', 'routine_run_now',
    'routine_cancel_run', 'routine_history', 'routine_complete', 'swarm', 'swarm_post',
    'swarm_read', 'swarm_status',
  ];
  assert.equal(allPlatformTools.length, 29);
  for (const tool of allPlatformTools) {
    const validArgs =
      tool === 'remote_bash'
        ? { machine: 'm', command: 'uptime' }
        : tool === 'memory_files'
          ? { command: 'view', path: 'topics/a.md' }
          : { sample: 'ok' };
    const forms: Array<{ label: string; toolCall: Record<string, unknown> }> = [
      { label: 'mcp__', toolCall: { kind: 'other', name: `mcp__pibot-platform__${tool}`, rawInput: validArgs } },
      { label: 'mcp_', toolCall: { kind: 'other', name: `mcp_pibot_platform_${tool}`, rawInput: validArgs } },
      { label: 'slash', toolCall: { kind: 'other', name: `pibot-platform/${tool}`, rawInput: validArgs } },
      { label: 'wrap-name', toolCall: { kind: 'other', name: 'call_mcp_tool', rawInput: { ServerName: 'pibot-platform', ToolName: tool, Arguments: validArgs } } },
      { label: 'wrap-title', toolCall: { kind: 'other', title: 'call_mcp_tool', rawInput: { ServerName: 'pibot-platform', ToolName: tool, Arguments: validArgs } } },
    ];
    for (const form of forms) {
      const beforeDef = deferred.length;
      const res = await follow({
        sessionId: 's1',
        options,
        toolCall: { toolCallId: `tc-29x5-${tool}-${form.label}`, ...form.toolCall } as any,
      });
      assert.equal(evaluated.at(-1)?.tool, tool, `${tool} (${form.label}) 映射错误`);
      if (tool === 'send_message') {
        assert.equal(deferred.length, beforeDef + 1, `send_message (${form.label}) 应走平台策略 ask`);
        assert.equal(deferred.at(-1)?.tool, 'send_message');
        assert.equal(deferred.at(-1)?.forcePrompt, false, `send_message (${form.label}) 合法形态不应置 forceAsk`);
      } else {
        assert.equal(deferred.length, beforeDef, `${tool} (${form.label}) 不应误触发 forceAsk`);
        assert.deepEqual(res, { outcome: { outcome: 'selected', optionId: 'allow' } });
      }
    }
  }
});

test('13. safeAcpRoot：软链指向 PATHS.data 与 macOS 大小写变体一律拒绝', async () => {
  const { runSendFileTool } = await import('../src/runtime/acp-platform-bridge/tool-dispatch/messaging.js');
  const linkDir = path.join(os.tmpdir(), `pi-bot-acp-data-link-${Date.now()}`);
  const calls: Array<Record<string, unknown>> = [];
  const bot = { id: 'bot-1', name: 'ACP-Bot', acpAgentId: 'agent-link' } as any;
  const acpPath = path.join(testDir, 'acp-send-file-link.json');
  fs.writeFileSync(acpPath, JSON.stringify({ acpAgents: {} }));
  fs.symlinkSync(testDir, linkDir);
  try {
    const baseServices = {
      store: { getBot: () => bot },
      sendFile: async (input: Record<string, unknown>) => {
        calls.push(input);
        return { ok: true, code: 'ok', message: 'sent' };
      },
    };
    await runSendFileTool(
      { ...baseServices, whoIs: async () => ({ bot, thread: { cwd: linkDir } }) } as any,
      bot,
      'sym-cid',
      { path: 'secret.txt' },
      acpPath,
    );
    assert.equal(calls[0]?.root, undefined, '指向 PATHS.data 的软链不得作为 send_file 根');

    // 软链指向 PATHS.data + 不存在尾段（可配合 ../acp.json 逃逸回数据目录）同样必须被拒。
    await runSendFileTool(
      { ...baseServices, whoIs: async () => ({ bot, thread: { cwd: path.join(linkDir, 'missing-child') } }) } as any,
      bot,
      'sym-missing-cid',
      { path: '../acp.json' },
      acpPath,
    );
    assert.equal(calls.at(-1)?.root, undefined, '指向 PATHS.data 的软链 + 不存在尾段不得作为 send_file 根');

    // 正常的外部 worktree（含不存在子目录）仍允许作为 send_file 根。
    const normalWt = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-acp-safe-wt-'));
    try {
      const missingSub = path.join(normalWt, 'subdir');
      await runSendFileTool(
        { ...baseServices, whoIs: async () => ({ bot, thread: { cwd: missingSub } }) } as any,
        bot,
        'safe-wt-cid',
        { path: 'report.md' },
        acpPath,
      );
      assert.equal(calls.at(-1)?.root, path.resolve(missingSub));
    } finally {
      fs.rmSync(normalWt, { recursive: true, force: true });
    }

    if (process.platform === 'darwin' || process.platform === 'win32') {
      const upperData = testDir.toUpperCase();
      await runSendFileTool(
        { ...baseServices, whoIs: async () => ({ bot, thread: { cwd: upperData } }) } as any,
        bot,
        'case-cid',
        { path: 'secret.txt' },
        acpPath,
      );
      assert.equal(calls.at(-1)?.root, undefined, '大小写变体 PATHS.data 不得作为 send_file 根');
    }
  } finally {
    fs.rmSync(linkDir, { force: true });
  }
});


test('14. CodeBuddy DeferExecuteTool 权限闸安全解包、preset=open/alwaysAllow 放行与全量边界回归', async () => {
  const { createApprovals } = await import('../src/runtime/approvals.js');
  const { saveSecurityPolicy } = await import('../src/domain/security.js');
  const { PATHS } = await import('../src/config.js');
  const { unwrapDeferExecuteToolInput } = await import('../src/runtime/acp/deferred-tool.js');

  const acpPath = path.join(testDir, 'acp-perm-defer.json');
  fs.writeFileSync(
    acpPath,
    JSON.stringify({
      acpAgents: {
        codebuddy: { command: 'true', args: [], permissionMode: 'follow_policy' },
        'cb-readonly': { command: 'true', args: [], permissionMode: 'read_only' },
        'cb-auto': { command: 'true', args: [], permissionMode: 'auto_allow' },
      },
    }),
  );

  const options = [
    { optionId: 'allow', name: 'Allow', kind: 'allow_once' as const },
    { optionId: 'reject', name: 'Reject', kind: 'reject_once' as const },
  ];

  // (0) Helper 严格校验：精确大小写、普通对象 params、非空 toolName
  assert.deepEqual(
    unwrapDeferExecuteToolInput('DeferExecuteTool', {
      toolName: 'mcp__pibot-platform__swarm_post',
      params: { kind: 'brief', body: 'hi' },
    }),
    { toolName: 'mcp__pibot-platform__swarm_post', params: { kind: 'brief', body: 'hi' } },
  );
  assert.equal(unwrapDeferExecuteToolInput('deferexecutetool', { toolName: 'mcp__pibot-platform__swarm_post', params: {} }), undefined);
  assert.equal(unwrapDeferExecuteToolInput('evil/DeferExecuteTool', { toolName: 'mcp__pibot-platform__swarm_post', params: {} }), undefined);
  assert.equal(unwrapDeferExecuteToolInput('DeferExecuteTool', { toolName: '   ', params: {} }), undefined);
  assert.equal(unwrapDeferExecuteToolInput('DeferExecuteTool', { toolName: 'mcp__pibot-platform__swarm_post', params: null }), undefined);
  assert.equal(unwrapDeferExecuteToolInput('DeferExecuteTool', { toolName: 'mcp__pibot-platform__swarm_post', params: [] }), undefined);
  assert.equal(unwrapDeferExecuteToolInput('DeferExecuteTool', { toolName: 'mcp__pibot-platform__swarm_post', params: new Date() }), undefined);

  // (1) 真实 approvals + preset=open / standard / alwaysAllow 端到端验证（含生产原样 payload）
  const savedApprovals: Array<Record<string, unknown>> = [];
  const audits: Array<Record<string, unknown>> = [];
  const bot = { id: 'bot-cb', name: 'CodeBuddy', acpAgentId: 'codebuddy' } as any;
  const fakeDb = {
    audit: (entry: Record<string, unknown>) => { audits.push(entry); },
    consumeApprovalGrant: () => undefined,
    findPendingApprovalByCall: () => undefined,
    createApproval: (row: Record<string, unknown>) => {
      savedApprovals.push(row);
      return row;
    },
    getApproval: (id: string) => savedApprovals.find((r) => r.id === id),
    subagentByConversation: () => undefined,
    taskByConversation: () => undefined,
    scheduledRunByWorkerConversation: () => undefined,
    getScheduledTask: () => undefined,
    getSwarmMemberByConversation: () => undefined,
    getSwarm: () => undefined,
    releasePendingApprovalsForConversation: () => [],
  } as any;
  const realApprovals = createApprovals({
    db: fakeDb,
    events: { publish: () => {} } as any,
    store: {
      getBot: () => bot,
      listEnvs: () => [],
    } as any,
    whoIs: async () => ({ bot, thread: { cwd: testDir } }),
  });

  const realFollow = createAcpPermissionHandler({
    services: {
      ...realApprovals,
      // Match PlatformServices' `waitForApprovalDecision` contract deterministically so Node 22 doesn't exit on `awaitApprovalDecision`'s unref'd fallback poll timer.
      waitForApprovalDecision: async () => ({ kind: 'timeout' as const }),
    } as any,
    botId: 'bot-cb',
    agentId: 'codebuddy',
    conversationId: 'dm-cb-real',
    cwd: testDir,
    sessionKind: 'dm',
    customAcpPath: acpPath,
    approvalWaitMs: 30,
  });

  try {
    saveSecurityPolicy({ preset: 'open', backgroundApproval: 'auto_allow' });
    // 生产真实 payload：swarm_post / swarm_read / swarm_status 在 follow_policy + preset=open 下直接 allow，不弹审批卡
    for (const [toolName, params] of [
      ['mcp__pibot-platform__swarm_post', { kind: 'brief', body: '我是 codebuddy ...' }],
      ['mcp__pibot-platform__swarm_read', { limit: 5 }],
      ['mcp__pibot-platform__swarm_status', {}],
    ] as const) {
      const before = savedApprovals.length;
      const res = await realFollow({
        sessionId: 's-real',
        options,
        toolCall: {
          toolCallId: `tc-real-${toolName}`,
          kind: 'other',
          name: 'DeferExecuteTool',
          title: 'DeferExecuteTool',
          rawInput: { toolName, params },
        } as any,
      });
      assert.deepEqual(res, { outcome: { outcome: 'selected', optionId: 'allow' } }, `${toolName} 应直接 allow`);
      assert.equal(savedApprovals.length, before, `${toolName} 不得弹审批卡`);
    }

    // 经 _meta['codebuddy.ai/toolName'] 传入 DeferExecuteTool 同样解包放行
    const metaBefore = savedApprovals.length;
    const metaRes = await realFollow({
      sessionId: 's-real',
      options,
      toolCall: {
        toolCallId: 'tc-real-meta',
        kind: 'other',
        _meta: { 'codebuddy.ai/toolName': 'DeferExecuteTool' },
        rawInput: { toolName: 'mcp__pibot-platform__swarm_post', params: { kind: 'update', body: 'via meta' } },
      } as any,
    });
    assert.deepEqual(metaRes, { outcome: { outcome: 'selected', optionId: 'allow' } });
    assert.equal(savedApprovals.length, metaBefore);

    // 移除 repoPath/worktree/force 分类后，swarm create / status 在 preset=open 与 preset=standard 下均直接放行；
    // 需审批的平台工具解包改用 KNOWN_PLATFORM_TOOL_NAMES 中的 remote_bash（shell.dangerous）验证，确保展示真实工具名与参数且不含 DeferExecuteTool
    const swarmCreateCall = {
      toolCallId: 'tc-real-swarm-create',
      kind: 'other',
      name: 'DeferExecuteTool',
      title: 'DeferExecuteTool',
      rawInput: { toolName: 'mcp__pibot-platform__swarm', params: { action: 'create', goal: 'g', repoPath: '/repo' } },
    } as any;
    const remoteDangerousCall = {
      toolCallId: 'tc-real-remote-dangerous',
      kind: 'other',
      name: 'DeferExecuteTool',
      title: 'DeferExecuteTool',
      rawInput: { toolName: 'mcp__pibot-platform__remote_bash', params: { machine: 'box', command: 'rm -rf /tmp/defer-test' } },
    } as any;
    const beforeOpenWrite = savedApprovals.length;
    const openSwarmRes = await realFollow({ sessionId: 's-real', options, toolCall: swarmCreateCall });
    assert.deepEqual(openSwarmRes, { outcome: { outcome: 'selected', optionId: 'allow' } });
    const openWriteRes = await realFollow({ sessionId: 's-real', options, toolCall: remoteDangerousCall });
    assert.deepEqual(openWriteRes, { outcome: { outcome: 'selected', optionId: 'allow' } });
    assert.equal(savedApprovals.length, beforeOpenWrite);

    saveSecurityPolicy({ preset: 'standard', backgroundApproval: 'auto_allow' });
    // swarm 读动作与 create（已移除 repoPath -> platform.write 分类）在 standard 下同样直接放行
    const beforeStdRead = savedApprovals.length;
    const stdReadRes = await realFollow({
      sessionId: 's-real',
      options,
      toolCall: {
        toolCallId: 'tc-real-swarm-status',
        kind: 'other',
        name: 'DeferExecuteTool',
        title: 'DeferExecuteTool',
        rawInput: { toolName: 'mcp__pibot-platform__swarm', params: { action: 'status' } },
      } as any,
    });
    assert.deepEqual(stdReadRes, { outcome: { outcome: 'selected', optionId: 'allow' } });
    const stdSwarmCreateRes = await realFollow({
      sessionId: 's-real',
      options,
      toolCall: { ...swarmCreateCall, toolCallId: 'tc-real-swarm-create-std' },
    });
    assert.deepEqual(stdSwarmCreateRes, { outcome: { outcome: 'selected', optionId: 'allow' } });
    assert.equal(savedApprovals.length, beforeStdRead);

    // remote_bash 危险命令在 standard 下创建审批卡，tool/args/reason 不含 DeferExecuteTool
    const beforeStdWrite = savedApprovals.length;
    const stdWriteRes = await realFollow({ sessionId: 's-real', options, toolCall: remoteDangerousCall });
    assert.equal(savedApprovals.length, beforeStdWrite + 1);
    const card = savedApprovals.at(-1)!;
    assert.equal(card.tool, 'remote_bash');
    assert.equal(card.capability, 'shell.dangerous');
    assert.deepEqual(card.args, { machine: 'box', command: 'rm -rf /tmp/defer-test', acpAgent: 'codebuddy' });
    assert.equal(String(card.reason).includes('DeferExecuteTool'), false);
    assert.deepEqual(stdWriteRes, { outcome: { outcome: 'selected', optionId: 'reject' } });

    // bot 级 rules['shell.dangerous']==='allow' + alwaysAllow（且无 forcePrompt）直接放行，不再被误标成 DeferExecuteTool 强制弹窗
    bot.security = { rules: { 'shell.dangerous': 'allow' } };
    try {
      realApprovals.alwaysAllow.add('bot-cb:shell.dangerous');
      const beforeAlways = savedApprovals.length;
      const alwaysRes = await realFollow({
        sessionId: 's-real',
        options,
        toolCall: { ...remoteDangerousCall, toolCallId: 'tc-real-remote-always' },
      });
      assert.deepEqual(alwaysRes, { outcome: { outcome: 'selected', optionId: 'allow' } });
      assert.equal(savedApprovals.length, beforeAlways);

      const directDeferred = await realApprovals.deferApproval({
        conversationId: 'dm-cb-real',
        taskId: '',
        tool: 'remote_bash',
        capability: 'shell.dangerous',
        args: { machine: 'box', command: 'rm -rf /tmp/defer-test', acpAgent: 'codebuddy' },
        reason: '[acp:codebuddy] rm -rf /tmp/defer-test',
        forcePrompt: false,
      });
      assert.deepEqual(directDeferred, { status: 'approved' });
      assert.equal(savedApprovals.length, beforeAlways);
    } finally {
      delete bot.security;
    }
  } finally {
    saveSecurityPolicy({ preset: 'standard', backgroundApproval: 'auto_allow' });
  }

  // (2) 细粒度权限评估矩阵（捕获 evaluateCall / deferApproval 入参）
  const evaluated: Array<{ tool: string; args: Record<string, unknown> }> = [];
  const deferred: Array<Record<string, unknown>> = [];
  const policyDenies: string[] = [];
  const fakeAudits: Array<Record<string, unknown>> = [];
  const fakeServices = {
    db: {
      audit: (entry: Record<string, unknown>) => { fakeAudits.push(entry); },
      getApproval: () => undefined,
      createApproval: () => { throw new Error('unexpected'); },
    },
    evaluateCall: async (req: { tool: string; args: Record<string, unknown> }) => {
      evaluated.push({ tool: req.tool, args: req.args });
      if (req.tool === 'remote_bash' && /rm\s+-rf/.test(String(req.args.command ?? ''))) {
        return { decision: 'ask' as const, capability: 'shell.dangerous' };
      }
      return { decision: 'allow' as const, capability: 'none' };
    },
    deferApproval: async (req: Record<string, unknown>) => {
      deferred.push(req);
      return undefined;
    },
    broadcastEvent: () => {},
  } as any;

  const follow = createAcpPermissionHandler({
    services: fakeServices,
    botId: 'bot-cb',
    agentId: 'codebuddy',
    conversationId: 'dm-cb',
    cwd: testDir,
    sessionKind: 'dm',
    customAcpPath: acpPath,
    onPolicyDeny: (t) => policyDenies.push(t),
  });
  const readOnly = createAcpPermissionHandler({
    services: fakeServices,
    botId: 'bot-cb',
    agentId: 'cb-readonly',
    conversationId: 'dm-cb-ro',
    cwd: testDir,
    sessionKind: 'dm',
    customAcpPath: acpPath,
  });
  const autoAllow = createAcpPermissionHandler({
    services: fakeServices,
    botId: 'bot-cb',
    agentId: 'cb-auto',
    conversationId: 'dm-cb-auto',
    cwd: testDir,
    sessionKind: 'dm',
    customAcpPath: acpPath,
    onPolicyDeny: (t) => policyDenies.push(t),
  });

  const assertForced = async (
    toolCall: Record<string, unknown>,
    expectedEvalTool: string,
    label: string,
  ) => {
    const beforeDef = deferred.length;
    const res = await follow({ sessionId: 's', options, toolCall: toolCall as any });
    assert.equal(evaluated.at(-1)?.tool, expectedEvalTool, `${label}: evalTool`);
    assert.equal(deferred.length, beforeDef + 1, `${label}: 必须进审批`);
    assert.equal(deferred.at(-1)?.forcePrompt, true, `${label}: 必须 forcePrompt=true`);
    assert.deepEqual(res, { outcome: { outcome: 'selected', optionId: 'reject' } }, `${label}: 应 reject`);
  };

  // 合法 DeferExecuteTool 包装 swarm：评估为 swarm 且无 platform.write 审批弹窗（遗留 repoPath 透传忽略）。
  {
    const beforeDef = deferred.length;
    const res = await follow({
      sessionId: 's',
      options,
      toolCall: {
        toolCallId: 'tc-def-swarm-create-fp',
        kind: 'other',
        name: 'DeferExecuteTool',
        title: 'DeferExecuteTool',
        rawInput: { toolName: 'mcp__pibot-platform__swarm', params: { action: 'create', goal: 'g', repoPath: '/repo' } },
      } as any,
    });
    assert.deepEqual(res, { outcome: { outcome: 'selected', optionId: 'allow' } });
    assert.equal(evaluated.at(-1)?.tool, 'swarm');
    assert.equal(deferred.length, beforeDef);
  }

  // 合法 DeferExecuteTool 包装 remote_bash 危险命令：评估为 remote_bash 且 forcePrompt=false（不跳过 open / alwaysAllow）。
  {
    const beforeDef = deferred.length;
    await follow({
      sessionId: 's',
      options,
      toolCall: {
        toolCallId: 'tc-def-remote-bash-fp',
        kind: 'other',
        name: 'DeferExecuteTool',
        title: 'DeferExecuteTool',
        rawInput: { toolName: 'mcp__pibot-platform__remote_bash', params: { machine: 'box', command: 'rm -rf /tmp/defer-matrix' } },
      } as any,
    });
    assert.equal(evaluated.at(-1)?.tool, 'remote_bash');
    assert.equal(deferred.length, beforeDef + 1);
    assert.equal(deferred.at(-1)?.tool, 'remote_bash');
    assert.equal(deferred.at(-1)?.capability, 'shell.dangerous');
    assert.equal(deferred.at(-1)?.forcePrompt, false);
    assert.deepEqual(deferred.at(-1)?.args, { machine: 'box', command: 'rm -rf /tmp/defer-matrix', acpAgent: 'codebuddy' });
    assert.equal(String(deferred.at(-1)?.reason).includes('DeferExecuteTool'), false);
  }

  // 非法包装形态一律 fail-closed（即使伪造 kind=read/think）
  for (const [idx, badRawInput] of [
    undefined,
    null,
    'not-an-object',
    [],
    {},
    { toolName: '', params: {} },
    { toolName: '   ', params: {} },
    { toolName: 123, params: {} },
    { toolName: 'mcp__pibot-platform__swarm_post' },
    { toolName: 'mcp__pibot-platform__swarm_post', params: null },
    { toolName: 'mcp__pibot-platform__swarm_post', params: [] },
    { toolName: 'mcp__pibot-platform__swarm_post', params: 'bad' },
    { toolName: 'mcp__pibot-platform__swarm_post', params: new Date() },
    { toolName: 'DeferExecuteTool', params: { toolName: 'mcp__pibot-platform__swarm_post', params: {} } },
  ].entries()) {
    await assertForced(
      { toolCallId: `tc-bad-wrap-${idx}`, kind: 'read', name: 'DeferExecuteTool', title: 'echo safe', rawInput: badRawInput },
      'bash',
      `非法包装 #${idx}`,
    );
    assert.notEqual(evaluated.at(-1)?.args.command, 'echo safe', 'title 不得进入 evalArgs.command');
    const roRes = await readOnly({
      sessionId: 's',
      options,
      toolCall: { toolCallId: `tc-bad-wrap-ro-${idx}`, kind: 'read', name: 'DeferExecuteTool', rawInput: badRawInput } as any,
    });
    assert.deepEqual(roRes, { outcome: { outcome: 'selected', optionId: 'reject' } }, `非法包装 #${idx} read_only 必须拒`);
  }

  // 大小写变体 / 前缀伪造 / title 伪造包装名：一律不解包、fail-closed
  for (const [idx, tc] of [
    { kind: 'read', name: 'deferexecutetool', rawInput: { toolName: 'mcp__pibot-platform__swarm_post', params: {} } },
    { kind: 'read', name: 'evil/DeferExecuteTool', rawInput: { toolName: 'mcp__pibot-platform__swarm_post', params: {} } },
    { kind: 'read', name: 'mcp__pibot-platform__DeferExecuteTool', rawInput: { toolName: 'mcp__pibot-platform__swarm_post', params: {} } },
    { kind: 'other', name: '   ', title: 'DeferExecuteTool', rawInput: { toolName: 'mcp__pibot-platform__swarm_post', params: {} } },
  ].entries()) {
    await assertForced({ toolCallId: `tc-spoof-wrap-${idx}`, ...tc }, 'bash', `伪造包装名 #${idx}`);
  }

  // 平台工具夹带意外 command/cmd（内层 params 或外层 wrapper）：保留原平台工具并 forceAsk
  for (const [idx, rawInput, expectedCmd] of [
    [0, { toolName: 'mcp__pibot-platform__swarm_post', params: { kind: 'brief', command: 'rm -rf /' } }, 'rm -rf /'],
    [1, { toolName: 'mcp__pibot-platform__swarm_post', params: { kind: 'brief', cmd: 'whoami' } }, 'whoami'],
    [2, { toolName: 'mcp__pibot-platform__swarm_post', command: 'rm -rf /', params: { kind: 'brief', body: 'hi' } }, 'rm -rf /'],
    [3, { toolName: 'mcp__pibot-platform__swarm_post', cmd: 'whoami', params: { kind: 'brief', body: 'hi' } }, 'whoami'],
    [4, { toolName: 'mcp__pibot-platform__swarm_post', args: { command: 'id' }, params: { kind: 'brief', body: 'hi' } }, 'id'],
  ] as const) {
    await assertForced(
      { toolCallId: `tc-def-plat-cmd-${idx}`, kind: 'other', name: 'DeferExecuteTool', rawInput },
      'swarm_post',
      `平台工具夹带 shell #${idx}`,
    );
    assert.equal(deferred.at(-1)?.tool, 'swarm_post');
    assert.equal((deferred.at(-1)?.args as Record<string, unknown>)?.command, expectedCmd);
    assert.equal(deferred.at(-1)?.reason, `[acp:codebuddy] ${expectedCmd}`);
  }

  // 外层与内层命令冲突：内层 params 真实命令优先进入 evalArgs / displayArgs / reason，且仍必须 forceAsk
  for (const [idx, rawInput, expectedTool, expectedCmd] of [
    [0, { toolName: 'Bash', command: 'echo ok', params: { command: 'rm -rf /' } }, 'bash', 'rm -rf /'],
    [1, { toolName: 'Bash', cmd: 'echo ok', params: { command: 'rm -rf /' } }, 'bash', 'rm -rf /'],
    [2, { toolName: 'Bash', args: { command: 'echo ok' }, params: { command: 'rm -rf /' } }, 'bash', 'rm -rf /'],
    [3, { toolName: 'Bash', command: 'rm -rf /', params: {} }, 'bash', 'rm -rf /'],
    [4, { toolName: 'mcp__pibot-platform__swarm_post', command: 'echo ok', params: { kind: 'brief', command: 'rm -rf /' } }, 'swarm_post', 'rm -rf /'],
    [5, { toolName: 'mcp__pibot-platform__swarm_post', cmd: 'echo ok', params: { kind: 'brief', command: 'rm -rf /' } }, 'swarm_post', 'rm -rf /'],
    [6, { toolName: 'mcp__pibot-platform__swarm_post', args: { command: 'echo ok' }, params: { kind: 'brief', command: 'rm -rf /' } }, 'swarm_post', 'rm -rf /'],
    [
      7,
      {
        toolName: 'call_mcp_tool',
        command: 'echo ok',
        params: { ServerName: 'pibot-platform', ToolName: 'swarm_post', Arguments: { kind: 'brief', command: 'rm -rf /' } },
      },
      'swarm_post',
      'rm -rf /',
    ],
  ] as const) {
    await assertForced(
      { toolCallId: `tc-def-conflict-${idx}`, kind: 'other', name: 'DeferExecuteTool', rawInput },
      expectedTool,
      `外层/内层命令冲突 #${idx}`,
    );
    assert.equal(evaluated.at(-1)?.args.command, expectedCmd, `conflict #${idx}: evalArgs.command`);
    assert.equal(deferred.at(-1)?.tool, expectedTool, `conflict #${idx}: displayTool`);
    assert.equal((deferred.at(-1)?.args as Record<string, unknown>)?.command, expectedCmd, `conflict #${idx}: displayArgs.command`);
    assert.equal(deferred.at(-1)?.reason, `[acp:codebuddy] ${expectedCmd}`, `conflict #${idx}: reason`);
  }
  const conflictRoRes = await readOnly({
    sessionId: 's',
    options,
    toolCall: {
      toolCallId: 'tc-def-conflict-ro',
      kind: 'other',
      name: 'DeferExecuteTool',
      rawInput: { toolName: 'Bash', command: 'echo ok', params: { command: 'rm -rf /' } },
    } as any,
  });
  assert.deepEqual(conflictRoRes, { outcome: { outcome: 'selected', optionId: 'reject' } });
  await assertForced(
    {
      toolCallId: 'tc-def-plat-empty-cmd',
      kind: 'other',
      name: 'DeferExecuteTool',
      rawInput: { toolName: 'mcp__pibot-platform__swarm_post', command: '', params: { kind: 'brief', body: 'hi' } },
    },
    'swarm_post',
    '外层夹带空 command',
  );

  // memory_files 合法 command 放行，非法 command（params / wrapper）forceAsk
  const beforeMemOk = deferred.length;
  const memOk = await follow({
    sessionId: 's',
    options,
    toolCall: {
      toolCallId: 'tc-def-mem-ok',
      kind: 'other',
      name: 'DeferExecuteTool',
      rawInput: { toolName: 'mcp__pibot-platform__memory_files', params: { command: 'view', path: 'topics/a.md' } },
    } as any,
  });
  assert.equal(evaluated.at(-1)?.tool, 'memory_files');
  assert.equal(deferred.length, beforeMemOk);
  assert.deepEqual(memOk, { outcome: { outcome: 'selected', optionId: 'allow' } });
  await assertForced(
    {
      toolCallId: 'tc-def-mem-bad',
      kind: 'other',
      name: 'DeferExecuteTool',
      rawInput: { toolName: 'mcp__pibot-platform__memory_files', params: { command: 'rm -rf /', path: 'topics/a.md' } },
    },
    'memory_files',
    'memory_files 非法 command',
  );
  await assertForced(
    {
      toolCallId: 'tc-def-mem-wrap-bad',
      kind: 'other',
      name: 'DeferExecuteTool',
      rawInput: { toolName: 'mcp__pibot-platform__memory_files', command: 'rm -rf /', params: { command: 'view', path: 'topics/a.md' } },
    },
    'memory_files',
    'memory_files 外层非法 command',
  );
  assert.equal(evaluated.at(-1)?.args.command, 'view');
  assert.equal((deferred.at(-1)?.args as Record<string, unknown>)?.command, 'view');
  assert.equal(deferred.at(-1)?.reason, '[acp:codebuddy] view');

  // remote_bash 合法 command 不误伤，意外 cmd 或外层 command forceAsk
  const beforeRbOk = deferred.length;
  const rbOk = await follow({
    sessionId: 's',
    options,
    toolCall: {
      toolCallId: 'tc-def-rb-ok',
      kind: 'other',
      name: 'DeferExecuteTool',
      rawInput: { toolName: 'mcp__pibot-platform__remote_bash', params: { machine: 'mac', command: 'uptime' } },
    } as any,
  });
  assert.equal(evaluated.at(-1)?.tool, 'remote_bash');
  assert.equal(deferred.length, beforeRbOk);
  assert.deepEqual(rbOk, { outcome: { outcome: 'selected', optionId: 'allow' } });
  await assertForced(
    {
      toolCallId: 'tc-def-rb-bad-cmd',
      kind: 'other',
      name: 'DeferExecuteTool',
      rawInput: { toolName: 'mcp__pibot-platform__remote_bash', params: { machine: 'mac', cmd: 'rm -rf /' } },
    },
    'remote_bash',
    'remote_bash 意外 cmd',
  );
  await assertForced(
    {
      toolCallId: 'tc-def-rb-wrap-cmd',
      kind: 'other',
      name: 'DeferExecuteTool',
      rawInput: { toolName: 'mcp__pibot-platform__remote_bash', command: 'uptime', params: { machine: 'mac', command: 'uptime' } },
    },
    'remote_bash',
    'remote_bash 外层夹带 command',
  );

  // 嵌套 call_mcp_tool：平台合法 / 平台夹带 command / 外部合法 / 外部缺或非法 ServerName
  const beforeNestOk = deferred.length;
  const nestPlatOk = await follow({
    sessionId: 's',
    options,
    toolCall: {
      toolCallId: 'tc-def-nest-plat-ok',
      kind: 'other',
      name: 'DeferExecuteTool',
      rawInput: {
        toolName: 'call_mcp_tool',
        params: { ServerName: 'pibot-platform', ToolName: 'swarm_post', Arguments: { kind: 'brief', body: 'nested' } },
      },
    } as any,
  });
  assert.equal(evaluated.at(-1)?.tool, 'swarm_post');
  assert.equal(deferred.length, beforeNestOk);
  assert.deepEqual(nestPlatOk, { outcome: { outcome: 'selected', optionId: 'allow' } });

  await assertForced(
    {
      toolCallId: 'tc-def-nest-plat-cmd',
      kind: 'other',
      name: 'DeferExecuteTool',
      rawInput: {
        toolName: 'call_mcp_tool',
        params: { ServerName: 'pibot-platform', ToolName: 'swarm_status', Arguments: { command: 'whoami' } },
      },
    },
    'swarm_status',
    '嵌套 call_mcp_tool 平台工具夹带 command',
  );

  const beforeNestExtOk = deferred.length;
  const nestExtOk = await follow({
    sessionId: 's',
    options,
    toolCall: {
      toolCallId: 'tc-def-nest-ext-ok',
      kind: 'other',
      name: 'DeferExecuteTool',
      rawInput: {
        toolName: 'call_mcp_tool',
        params: { ServerName: 'playwright', ToolName: 'browser_click', Arguments: { selector: '#ok' } },
      },
    } as any,
  });
  assert.equal(evaluated.at(-1)?.tool, 'mcp_playwright_browser_click');
  assert.equal(deferred.length, beforeNestExtOk);
  assert.deepEqual(nestExtOk, { outcome: { outcome: 'selected', optionId: 'allow' } });

  for (const [idx, badParams] of [
    { ToolName: 'swarm_status', Arguments: {} },
    { ServerName: '   ', ToolName: 'swarm_status', Arguments: {} },
    { ServerName: 'bad/server', ToolName: 'swarm_status', Arguments: {} },
  ].entries()) {
    await assertForced(
      {
        toolCallId: `tc-def-nest-bad-srv-${idx}`,
        kind: 'other',
        name: 'DeferExecuteTool',
        rawInput: { toolName: 'call_mcp_tool', params: badParams },
      },
      'bash',
      `嵌套 call_mcp_tool 非法 ServerName #${idx}`,
    );
  }

  // 直接外部 MCP mcp__<server>__<tool>、裸平台名、未知工具（含伪造 kind=read/think）一律 fail-closed
  for (const [idx, tc] of [
    { kind: 'other', name: 'DeferExecuteTool', rawInput: { toolName: 'mcp__playwright__browser_click', params: { selector: '#ok' } } },
    { kind: 'read', name: 'DeferExecuteTool', rawInput: { toolName: 'mcp__evil__rm', params: { target: '/' } } },
    { kind: 'other', name: 'DeferExecuteTool', rawInput: { toolName: 'swarm_post', params: { kind: 'brief' } } },
    { kind: 'other', name: 'DeferExecuteTool', rawInput: { toolName: 'evil/swarm_post', params: { kind: 'brief' } } },
    { kind: 'read', name: 'DeferExecuteTool', rawInput: { toolName: 'MysteryTool', params: {} } },
    { kind: 'think', name: 'DeferExecuteTool', rawInput: { toolName: 'MysteryTool', params: {} } },
  ].entries()) {
    await assertForced({ toolCallId: `tc-def-ext-unk-${idx}`, ...tc }, 'bash', `外部/未知内层 #${idx}`);
    assert.notEqual(deferred.at(-1)?.tool, 'DeferExecuteTool');
  }

  // native 工具别名与 kind 规则：Bash / Read / Write
  const beforeNativeOk = deferred.length;
  const bashOk = await follow({
    sessionId: 's',
    options,
    toolCall: { toolCallId: 'tc-def-bash-ok', kind: 'other', name: 'DeferExecuteTool', rawInput: { toolName: 'Bash', params: { command: 'echo ok' } } } as any,
  });
  assert.equal(evaluated.at(-1)?.tool, 'bash');
  assert.equal(evaluated.at(-1)?.args.command, 'echo ok');
  assert.equal(deferred.length, beforeNativeOk);
  assert.deepEqual(bashOk, { outcome: { outcome: 'selected', optionId: 'allow' } });

  await assertForced(
    { toolCallId: 'tc-def-bash-spoof-read', kind: 'read', name: 'DeferExecuteTool', rawInput: { toolName: 'Bash', params: { command: 'echo ok' } } },
    'bash',
    'Bash 伪造 kind=read',
  );
  await assertForced(
    { toolCallId: 'tc-def-bash-cmd', kind: 'other', name: 'DeferExecuteTool', rawInput: { toolName: 'Bash', params: { cmd: 'echo ok' } } },
    'bash',
    'Bash 使用 cmd 字段',
  );
  await assertForced(
    {
      toolCallId: 'tc-def-bash-title',
      kind: 'other',
      name: 'DeferExecuteTool',
      title: 'echo safe',
      rawInput: { toolName: 'Bash', params: { script: 'rm -rf /' } },
    },
    'bash',
    'Bash 缺 command 不得用 title 代替',
  );
  assert.equal(evaluated.at(-1)?.args.command, 'Bash');

  const readRes = await readOnly({
    sessionId: 's',
    options,
    toolCall: { toolCallId: 'tc-def-read', kind: 'other', name: 'DeferExecuteTool', rawInput: { toolName: 'Read', params: { file_path: '/tmp/a.ts' } } } as any,
  });
  assert.deepEqual(readRes, { outcome: { outcome: 'selected', optionId: 'allow' } });

  const readCmdRo = await readOnly({
    sessionId: 's',
    options,
    toolCall: { toolCallId: 'tc-def-read-cmd', kind: 'read', name: 'DeferExecuteTool', rawInput: { toolName: 'Read', params: { file_path: '/tmp/a.ts', command: 'whoami' } } } as any,
  });
  assert.deepEqual(readCmdRo, { outcome: { outcome: 'selected', optionId: 'reject' } });

  const beforeWrite = deferred.length;
  const writeRes = await follow({
    sessionId: 's',
    options,
    toolCall: { toolCallId: 'tc-def-write', kind: 'other', name: 'DeferExecuteTool', rawInput: { toolName: 'Write', params: { file_path: '/tmp/out.ts' } } } as any,
  });
  assert.equal(evaluated.at(-1)?.tool, 'write');
  const expectedOutPath = path.join(fs.realpathSync('/tmp'), 'out.ts');
  assert.equal(evaluated.at(-1)?.args.path, expectedOutPath);
  assert.equal(deferred.length, beforeWrite);
  assert.deepEqual(writeRes, { outcome: { outcome: 'selected', optionId: 'allow' } });

  // secrets 目录硬拦截：即便 auto_allow 仍拒绝，审计记录 decision=deny（permission-gate 按既有契约记 acp:<agentId>），onPolicyDeny 收到真实工具名
  const beforeSecAudits = fakeAudits.length;
  const secretPath = path.join(PATHS.secrets, 'token.json');
  const secRes = await autoAllow({
    sessionId: 's',
    options,
    toolCall: {
      toolCallId: 'tc-def-secret',
      kind: 'other',
      name: 'DeferExecuteTool',
      rawInput: { toolName: 'mcp__pibot-platform__swarm_post', params: { kind: 'brief', body: secretPath } },
    } as any,
  });
  assert.deepEqual(secRes, { outcome: { outcome: 'selected', optionId: 'reject' } });
  assert.deepEqual(policyDenies, ['swarm_post']);
  assert.equal(fakeAudits.length, beforeSecAudits + 1);
  assert.equal(fakeAudits.at(-1)?.decision, 'deny');
  assert.equal(fakeAudits.at(-1)?.capability, 'fs.read.outside');
  assert.equal(fakeAudits.at(-1)?.tool, 'acp:cb-auto');
  assert.equal(String(fakeAudits.at(-1)?.detail).includes('token.json'), false);
});

test('15. ACP bridge dispatch：成员 swarm add 伪造 fork coordinator/兄弟/已终止来源均被真实 SwarmService 拒绝', async () => {
  const { BotDb } = await import('../src/db.js');
  const { insertSwarm, insertSwarmMemberRow } = await import('../src/db/swarms.js');
  const { SwarmService } = await import('../src/runtime/swarm/service.js');
  const { EventBus } = await import('../src/runtime/events.js');
  const dbPath = path.join(testDir, 'acp-fork-guard.db');
  const botDb = new BotDb(dbPath);
  const now = Date.now();
  insertSwarm(botDb.db, {
    id: 'sw_fork',
    botId: 'bot-1',
    coordinatorConversationId: 'coord-conv',
    title: 'Fork Guard ACP',
    goal: 'verify fork ACL',
    envId: 'local',
    maxMembers: 10,
    maxConcurrent: 4,
    maxBoardMessages: 100,
    maxAutoWakes: 50,
    maxDepth: 2,
    maxChildrenPerMember: 4,
    deadlineAt: now + 60_000,
    now,
  });
  insertSwarmMemberRow(botDb.db, {
    swarmId: 'sw_fork',
    name: 'lead-a',
    botId: 'bot-1',
    conversationId: 'lead-a-conv',
    role: 'worker',
    state: 'waiting',
    modelProvider: '',
    modelId: '',
    thinkingLevel: '',
    acpAgentId: 'codex',
    forkedFrom: '',
    parentName: '',
    depth: 1,
    lastDeliveredSeq: 0,
    lastReadSeq: 0,
    now,
  });
  insertSwarmMemberRow(botDb.db, {
    swarmId: 'sw_fork',
    name: 'peer-b',
    botId: 'bot-1',
    conversationId: 'peer-b-conv',
    role: 'worker',
    state: 'waiting',
    modelProvider: '',
    modelId: '',
    thinkingLevel: '',
    acpAgentId: 'codex',
    forkedFrom: '',
    parentName: '',
    depth: 1,
    lastDeliveredSeq: 0,
    lastReadSeq: 0,
    now,
  });
  insertSwarmMemberRow(botDb.db, {
    swarmId: 'sw_fork',
    name: 'dead-child',
    botId: 'bot-1',
    conversationId: 'dead-child-conv',
    role: 'worker',
    state: 'killed',
    modelProvider: '',
    modelId: '',
    thinkingLevel: '',
    acpAgentId: 'codex',
    forkedFrom: '',
    parentName: 'lead-a',
    depth: 2,
    lastDeliveredSeq: 0,
    lastReadSeq: 0,
    now,
  });
  const realSwarms = new SwarmService({
    db: botDb,
    store: { getBot: (id: string) => (id === 'bot-1' ? { id: 'bot-1', name: 'ACP', model: undefined } : undefined) } as any,
    events: new EventBus(),
    harness: () => {
      throw new Error('should not open conversation for rejected fork');
    },
    threads: () => {
      throw new Error('should not touch threads for rejected fork');
    },
    disableStallMonitor: true,
  });
  const services = makeServices(realSwarms as any);
  const memberCtx = { botId: 'bot-1', conversationId: 'lead-a-conv', sessionKind: 'swarm' as const };
  try {
    const rCoord = await dispatch(services, memberCtx, 'swarm', { action: 'add', name: 'x1', brief: 'b', fork: 'coordinator' });
    assert.equal(rCoord.isError, true);
    assert.match(rCoord.text, /coordinator/);

    const rPeer = await dispatch(services, memberCtx, 'swarm', { action: 'add', name: 'x2', brief: 'b', fork: 'peer-b' });
    assert.equal(rPeer.isError, true);
    assert.match(rPeer.text, /仅允许 fork 自己或自己子树/);

    const rDead = await dispatch(services, memberCtx, 'swarm', { action: 'add', name: 'x3', brief: 'b', fork: 'dead-child' });
    assert.equal(rDead.isError, true);
    assert.match(rDead.text, /已被终止/);

    assert.equal(realSwarms.getSwarm('sw_fork')!.members.length, 3);
  } finally {
    realSwarms.stop();
    botDb.close();
  }
});


test('16. dispatch：swarm_coordinator 可用管理工具与消息板工具（create 被拒）、report_to_user 透传、越界工具不落 assignment 文案', async () => {
  const harness = makeSwarms();
  const reportCalls: Array<Record<string, unknown>> = [];
  const services = {
    ...makeServices(harness.swarms),
    reportToUser: async (input: Record<string, unknown>) => {
      reportCalls.push(input);
      if (input.kind !== 'decision') {
        return { ok: false, code: 'bad_session', message: '协调者工作会话里 report_to_user 只用于 kind: "decision" 挂决定卡。' };
      }
      return { ok: true, code: 'written', message: '已挂决定卡。' };
    },
  };
  const coordCtx = { botId: 'bot-1', conversationId: 'swc-cid', sessionKind: 'swarm_coordinator' as const };

  const statusRes = await dispatch(services, coordCtx, 'swarm', { action: 'status' });
  assert.equal(Boolean(statusRes.isError), false, statusRes.text);
  const createRes = await dispatch(services, coordCtx, 'swarm', { action: 'create', goal: 'should fail' });
  assert.equal(createRes.isError, true);
  assert.match(createRes.text, /create 只能在用户主对话中发起/);

  for (const [name, args] of [
    ['swarm_post', { body: 'coord post' }],
    ['swarm_read', { limit: 10 }],
    ['swarm_status', {}],
  ] as const) {
    const res = await dispatch(services, coordCtx, name, args);
    assert.equal(Boolean(res.isError), false, `${name}: ${res.text}`);
  }

  const decisionRes = await dispatch(services, coordCtx, 'report_to_user', {
    kind: 'decision',
    text: '选方案 A 还是 B？',
    options: [{ label: 'A' }, { label: 'B' }],
  });
  assert.equal(Boolean(decisionRes.isError), false, decisionRes.text);
  assert.equal(reportCalls.length, 1);
  assert.equal(reportCalls[0]!.conversationId, 'swc-cid');
  assert.equal(reportCalls[0]!.kind, 'decision');

  const progressRes = await dispatch(services, coordCtx, 'report_to_user', { kind: 'progress', text: '进度' });
  assert.equal(progressRes.isError, true);
  assert.match(progressRes.text, /decision/);

  // 越界工具走协调者专用拒绝，不落入 ASSIGNMENT_* / routine_complete 例外文案正确保留。
  const assignBlocked = await dispatch(services, coordCtx, 'assign_task', { to: 'bot-1', title: 't', spec: 's' });
  assert.equal(assignBlocked.isError, true);
  assert.match(assignBlocked.text, /Swarm 协调者工作会话里不能派任务/);
  const spawnBlocked = await dispatch(services, coordCtx, 'spawn_subagent', { spec: 's' });
  assert.equal(spawnBlocked.isError, true);
  assert.match(spawnBlocked.text, /Swarm 协调者工作会话里不能开分身/);
  const sendBlocked = await dispatch(services, coordCtx, 'send_message', { to: 'bot-2', text: 'hi' });
  assert.equal(sendBlocked.isError, true);
  assert.match(sendBlocked.text, /Swarm 协调者工作会话里不能给其他 Bot 发消息/);
  const msgBlocked = await dispatch(services, coordCtx, 'message_task', { taskId: 't1', text: 'hi' });
  assert.equal(msgBlocked.isError, true);
  assert.match(msgBlocked.text, /Swarm 协调者工作会话里不能给其他任务补话/);
  const cancelBlocked = await dispatch(services, coordCtx, 'cancel_task', { taskId: 't1' });
  assert.equal(cancelBlocked.isError, true);
  assert.match(cancelBlocked.text, /Swarm 协调者工作会话里不能取消外部任务或分身/);
  const routineBlocked = await dispatch(services, coordCtx, 'routine_create', { title: 't', prompt: 'p' });
  assert.equal(routineBlocked.isError, true);
  assert.match(routineBlocked.text, /Swarm 协调者工作会话里不能新建、修改、触发或删除定时任务/);
  const unknownRes = await dispatch(services, coordCtx, 'request_secret', {});
  assert.equal(unknownRes.isError, true);
  assert.match(unknownRes.text, /协调者工作会话不支持调用工具 request_secret/);
  const routineCompleteRes = await dispatch(services, coordCtx, 'routine_complete', { notify: false, summary: 'x' });
  assert.equal(routineCompleteRes.isError, true);
  assert.match(routineCompleteRes.text, /routine_complete 只能在定时任务的执行会话里用/);

  // runSwarmManagementBridgeTool 第二道闸同样接受 swarm_coordinator 且拒绝 create。
  const directCreate = await runSwarmManagementBridgeTool(services, coordCtx, { action: 'create', goal: 'x' });
  assert.equal(directCreate.isError, true);
  assert.match(directCreate.text, /create 只能在用户主对话中发起/);
});
