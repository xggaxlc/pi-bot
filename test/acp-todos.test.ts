/**
 * ACP 平台 MCP 桥待办清单（`todo_write` / `todo_update` / `todo_read`）与提醒/映射/提示词测试：
 * 1. 全 6 类 ACP 会话均开放 3 个工具，追加在 `buildToolDefinitions` 末尾不重排，schema/描述对齐原生。
 * 2. 免审批（`strict` 预设也不弹卡）增改读，直接落 `AppTodos`，与 `platform.updateTodos` 同源；非法参数返回明确错误。
 * 3. `turn-execute` 待办提醒：空列表不附；新建会话、续用会话、首次 `runtime` 失败后重开会话三条路径各附一次；
 *    只进模型 prompt，不写聊天记录/`displayText`；读取待办抛错不阻断对话。
 * 4. ACP 新话题重置清空 `AppTodos`。
 * 5. `tool-mapping` 命名冲突锁：裸名 `todo_write` / `todo_update` 保持 `acp_plan`；非平台 MCP 不误判；
 *    显式 `pibot-platform` 来源准确识别为平台工具，权限闸在 `strict` 下免审批放行。
 * 6. `acp-platform-prompt` 分会话文案：`dm` 引导 `bg_job_start` 后结束本轮勿 sleep；`assignment` 说明不唤醒自查；
 *    其余 4 类不提 `bg_job_start`，全部 6 类提示待办。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, beforeEach } from 'node:test';
import './helpers/hermetic-models.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-acp-todos-'));
const home = path.join(root, 'home');
const data = path.join(root, 'data');
fs.mkdirSync(home, { recursive: true });
fs.mkdirSync(data, { recursive: true, mode: 0o700 });
fs.mkdirSync(path.join(home, '.pi', 'agent'), { recursive: true });
fs.writeFileSync(path.join(home, '.pi', 'agent', 'models.json'), JSON.stringify({ providers: {} }));

process.env.HOME = home;
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';
delete process.env.PI_BOT_PASSWORD;

const AGENT_ID = 'mock-todo-acp';
const acpConfigPath = path.join(data, 'acp.json');
process.env.PI_ACP_CONFIG_PATH = acpConfigPath;

const { BACKGROUND_CONTEXT } = await import('@earendil-works/chord/context');
const { saveAcpConfig } = await import('../src/domain/acp-config.js');
const { conversationIdOf } = await import('../src/domain/conversation-id.js');
const { AppTodos } = await import('../src/domain/docs.js');
const { saveSecurityPolicy } = await import('../src/domain/security.js');
const { createTodoPlugin } = await import('../src/plugins/todo.js');
const { AcpClientError, globalAcpManager } = await import('../src/runtime/acp-manager.js');
const { AcpPlatformBridge } = await import('../src/runtime/acp-platform-bridge.js');
const { allowedToolsForKind } = await import('../src/runtime/acp-platform-bridge/formatting.js');
const { buildToolDefinitions } = await import('../src/runtime/acp-platform-bridge/tool-definitions/index.js');
const { buildAcpPlatformSystemPrompt } = await import('../src/runtime/acp-platform-prompt.js');
const { createAcpPermissionHandler } = await import('../src/runtime/acp/permission-gate.js');
const { extractTrustedPlatformToolName, mapAcpToolKindToRegisteredName } = await import('../src/runtime/acp/tool-mapping.js');
const { Platform } = await import('../src/runtime/platform.js');

saveAcpConfig(
  {
    acpAgents: {
      [AGENT_ID]: {
        name: 'Mock Todo ACP',
        command: 'node',
        args: ['-e', 'process.exit(0)'],
        permissionMode: 'follow_policy',
      },
    },
  },
  acpConfigPath,
);

const origRunPrompt = globalAcpManager.runPrompt.bind(globalAcpManager);
const platform = new Platform();
await platform.start();

const bot = platform.store.createBot({ id: 'acp-todo-bot', name: 'ACP Todo Bot', acpAgentId: AGENT_ID });
const dmCid = String((await platform.ensureDmThread(bot.id)).id);
const bridge = new AcpPlatformBridge(() => (platform as any).services, { acpConfigPath });

beforeEach(() => {
  saveSecurityPolicy({ preset: 'standard', backgroundApproval: 'auto_allow' });
});

after(async () => {
  globalAcpManager.runPrompt = origRunPrompt;
  await bridge.dispose();
  await platform.stop();
  fs.rmSync(root, { recursive: true, force: true });
});

async function waitFor(predicate: () => boolean | Promise<boolean>, what: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function rpc(
  method: string,
  params: Record<string, unknown>,
  sessionKind: 'dm' | 'assignment' | 'subagent' | 'routine' | 'swarm' | 'swarm_coordinator' = 'dm',
): Promise<any> {
  const { http } = await bridge.getOrCreateSessionServers({
    botId: bot.id,
    conversationId: dmCid,
    sessionKind,
    agentId: AGENT_ID,
  });
  const res = await fetch(http.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...Object.fromEntries(http.headers.map((h) => [h.name, h.value])) },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  assert.equal(res.status, 200);
  return await res.json();
}

async function callTodo(name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
  const body = await rpc('tools/call', { name, arguments: args });
  assert.ok(body.result, JSON.stringify(body));
  const text = (body.result.content ?? []).map((b: { text?: string }) => b.text ?? '').join('\n');
  return { text, isError: Boolean(body.result.isError) };
}

test('1. 全会话开放 todo 工具且追加在末尾不重排，免审批增改读并与 AppTodos / updateTodos 同源', async () => {
  const defs = buildToolDefinitions('dm');
  const names = defs.map((d) => d.name);
  assert.equal(names.length, 71);
  assert.deepEqual(names.slice(68), ['todo_write', 'todo_update', 'todo_read']);

  const nativeTools = createTodoPlugin().tools ?? [];
  for (const t of nativeTools) {
    const def = defs.find((d) => d.name === t.name)!;
    assert.equal(def.description, t.description.trim());
  }

  for (const kind of ['dm', 'assignment', 'subagent', 'routine', 'swarm', 'swarm_coordinator'] as const) {
    const allowed = allowedToolsForKind(kind);
    for (const tool of ['todo_write', 'todo_update', 'todo_read']) {
      assert.equal(allowed.has(tool), true, `${kind} should expose ${tool}`);
    }
    const listBody = await rpc('tools/list', {}, kind);
    const listed = listBody.result.tools.map((t: { name: string }) => t.name);
    for (const tool of ['todo_write', 'todo_update', 'todo_read']) {
      assert.ok(listed.includes(tool), `${kind} tools/list missing ${tool}`);
    }
  }

  // Strict preset still requires NO approval for todo tools.
  saveSecurityPolicy({ preset: 'strict', backgroundApproval: 'deny' });
  const writeRes = await callTodo('todo_write', {
    items: [
      { text: 'step one', status: 'in_progress' },
      { text: 'step two', status: 'pending' },
    ],
  });
  assert.equal(writeRes.isError, false, writeRes.text);
  assert.match(writeRes.text, /step one/);

  const readRes = await callTodo('todo_read', {});
  assert.equal(readRes.isError, false, readRes.text);
  assert.match(readRes.text, /\[~\] step one/);
  assert.match(readRes.text, /\[ \] step two/);

  const updRes = await callTodo('todo_update', { action: 'complete', id: 't1' });
  assert.equal(updRes.isError, false, updRes.text);
  assert.match(updRes.text, /\[x\] step one/);

  const doc = await platform.harness.snapshot(AppTodos, conversationIdOf(dmCid), BACKGROUND_CONTEXT);
  assert.equal(doc?.items.length, 2);
  assert.equal(doc?.items[0]?.status, 'completed');

  // Panel updateTodos operates on the same AppTodos doc.
  const panelRes = await platform.conversations.updateTodos(dmCid, { action: 'clear_completed' });
  assert.equal(panelRes.ok, true);
  if (panelRes.ok) {
    assert.equal(panelRes.todos.length, 1);
    assert.equal(panelRes.todos[0]?.text, 'step two');
  }

  const badRes = await callTodo('todo_update', { action: 'bogus' });
  assert.equal(badRes.isError, true);
});

test('2. ACP 三条会话路径待办提醒各附一次、不写聊天记录、读失败不阻断，且新话题重置清空待办', async () => {
  const seenPrompts: Array<{ sessionId?: string; prompt: string }> = [];
  let failNextWithRuntime = false;

  globalAcpManager.runPrompt = async (input) => {
    seenPrompts.push({ sessionId: input.sessionId, prompt: input.prompt });
    if (failNextWithRuntime) {
      failNextWithRuntime = false;
      throw new AcpClientError('runtime', 'stale session');
    }
    return { text: 'ok', stopReason: 'end_turn', sessionId: input.sessionId ?? 'sid-fresh' };
  };

  // 2a. Empty todos -> no reminder.
  await platform.conversations.updateTodos(dmCid, { action: 'clear' });
  await platform.sendUserMessage({ botId: bot.id, threadId: dmCid, text: 'EMPTY_TURN' });
  await waitFor(() => seenPrompts.some((p) => p.prompt.includes('EMPTY_TURN')), 'empty turn');
  assert.equal(seenPrompts.at(-1)!.prompt.includes('<current_todos>'), false);

  // Write one todo.
  await callTodo('todo_write', { items: [{ text: 'VERIFY_TODO_REMINDER', status: 'in_progress' }] });

  // 2b. Reset session so next turn opens a brand-new session — wait, first check reset clears todos!
  await platform.conversations.resetThread(dmCid);
  const afterReset = await platform.harness.snapshot(AppTodos, conversationIdOf(dmCid), BACKGROUND_CONTEXT);
  assert.deepEqual(afterReset?.items ?? [], [], 'resetThread must clear AppTodos for ACP bot');

  // Re-add todo for the three session paths.
  await callTodo('todo_write', { items: [{ text: 'VERIFY_TODO_REMINDER', status: 'in_progress' }] });

  // Path 1: New session (sessionId === undefined).
  seenPrompts.length = 0;
  await platform.sendUserMessage({ botId: bot.id, threadId: dmCid, text: 'NEW_SESSION_TURN' });
  await waitFor(() => seenPrompts.some((p) => p.prompt.includes('NEW_SESSION_TURN')), 'new session turn');
  const pNew = seenPrompts.at(-1)!;
  assert.equal(pNew.sessionId, undefined);
  assert.equal(pNew.prompt.match(/<current_todos>/g)?.length, 1);
  assert.match(pNew.prompt, /VERIFY_TODO_REMINDER/);

  // Path 2: Resumed session (sessionId === 'sid-fresh').
  await platform.sendUserMessage({ botId: bot.id, threadId: dmCid, text: 'RESUME_SESSION_TURN' });
  await waitFor(() => seenPrompts.some((p) => p.prompt.includes('RESUME_SESSION_TURN')), 'resumed session turn');
  const pResume = seenPrompts.at(-1)!;
  assert.equal(pResume.sessionId, 'sid-fresh');
  assert.equal(pResume.prompt.match(/<current_todos>/g)?.length, 1);
  assert.match(pResume.prompt, /VERIFY_TODO_REMINDER/);

  // Path 3: First attempt fails with runtime error and retries fresh (sessionId === undefined) — attached ONCE on retry too.
  seenPrompts.length = 0;
  failNextWithRuntime = true;
  await platform.sendUserMessage({ botId: bot.id, threadId: dmCid, text: 'RETRY_FRESH_TURN' });
  await waitFor(() => seenPrompts.length === 2, 'retry fresh produced 2 prompt attempts');
  assert.equal(seenPrompts[0]!.sessionId, 'sid-fresh');
  assert.equal(seenPrompts[0]!.prompt.match(/<current_todos>/g)?.length, 1);
  assert.equal(seenPrompts[1]!.sessionId, undefined);
  assert.equal(seenPrompts[1]!.prompt.match(/<current_todos>/g)?.length, 1);

  // Reminder must NOT appear in persisted app.chat transcript.
  const transcript = await platform.transcript(dmCid, 50);
  const chatEntries = transcript.filter((e) => e.kind === 'app.chat');
  for (const entry of chatEntries) {
    assert.equal(JSON.stringify(entry.data ?? '').includes('<current_todos>'), false, 'reminder must not leak into chat transcript');
  }

  // Reading AppTodos throwing must NOT fail the turn.
  const origSnapshot = platform.harness.snapshot.bind(platform.harness);
  (platform.harness as any).snapshot = async (doc: any, id: any, c: any) => {
    if (doc === AppTodos) throw new Error('todos read boom');
    return await origSnapshot(doc, id, c);
  };
  try {
    seenPrompts.length = 0;
    await platform.sendUserMessage({ botId: bot.id, threadId: dmCid, text: 'TODO_THROW_TURN' });
    await waitFor(() => seenPrompts.some((p) => p.prompt.includes('TODO_THROW_TURN')), 'turn succeeds when todos read throws');
    assert.equal(seenPrompts.at(-1)!.prompt.includes('<current_todos>'), false);
  } finally {
    (platform.harness as any).snapshot = origSnapshot;
  }
});

test('3. tool-mapping 命名冲突锁：裸名保持 acp_plan，仅显式 pibot-platform 识别为平台工具并免审', async () => {
  // Bare external CLI plan tools MUST stay acp_plan.
  assert.equal(mapAcpToolKindToRegisteredName('other', 'todo_write', 'TodoWrite'), 'acp_plan');
  assert.equal(mapAcpToolKindToRegisteredName('other', 'todo_update', 'TodoUpdate'), 'acp_plan');
  assert.equal(mapAcpToolKindToRegisteredName('other', 'TodoWrite'), 'acp_plan');
  assert.equal(extractTrustedPlatformToolName('todo_write'), undefined);
  assert.equal(extractTrustedPlatformToolName('todo_update'), undefined);
  assert.equal(extractTrustedPlatformToolName('todo_read'), undefined);

  // Non-platform MCP servers must NOT be treated as platform tools.
  assert.equal(
    mapAcpToolKindToRegisteredName('other', 'call_mcp_tool', undefined, {
      ServerName: 'other-server',
      ToolName: 'todo_write',
    }),
    'mcp_other-server_todo_write',
  );
  assert.equal(extractTrustedPlatformToolName('mcp__other__todo_write'), undefined);

  // Explicit pibot-platform calls MUST be recognized.
  assert.equal(mapAcpToolKindToRegisteredName('other', 'mcp__pibot-platform__todo_write'), 'todo_write');
  assert.equal(mapAcpToolKindToRegisteredName('other', 'mcp__pibot-platform_2__todo_update'), 'todo_update');
  assert.equal(mapAcpToolKindToRegisteredName('other', 'mcp_pibot_platform_todo_read'), 'todo_read');
  assert.equal(mapAcpToolKindToRegisteredName('other', 'pibot-platform/todo_write'), 'todo_write');
  assert.equal(
    mapAcpToolKindToRegisteredName('other', 'call_mcp_tool', undefined, {
      ServerName: 'pibot-platform',
      ToolName: 'todo_write',
    }),
    'todo_write',
  );
  assert.equal(
    mapAcpToolKindToRegisteredName('execute', '', undefined, {
      server: 'pibot-platform',
      tool: 'todo_update',
    }),
    'todo_update',
  );
  assert.equal(extractTrustedPlatformToolName('mcp__pibot-platform__todo_write'), 'todo_write');
  assert.equal(extractTrustedPlatformToolName('pibot-platform/todo_update'), 'todo_update');

  // Permission gate allows explicit pibot-platform todo_write even under strict preset without popping a card.
  saveSecurityPolicy({ preset: 'strict', backgroundApproval: 'deny' });
  const handler = createAcpPermissionHandler({
    services: (platform as any).services,
    botId: bot.id,
    agentId: AGENT_ID,
    conversationId: dmCid,
    cwd: root,
    sessionKind: 'dm',
    customAcpPath: acpConfigPath,
  });
  const outcome = await handler({
    sessionId: 's-todo-1',
    toolCall: {
      toolCallId: 'tc-todo-1',
      name: 'mcp__pibot-platform__todo_write',
      rawInput: { items: [{ text: 'hi' }] },
    } as any,
    options: [
      { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
      { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
    ],
  });
  assert.equal(outcome.outcome.outcome, 'selected');
  assert.equal((outcome.outcome as any).optionId, 'allow_once');
});

test('4. acp-platform-prompt 分会话提示词：dm/assignment 含 bg_job_start，其余 4 类不含，全部含待办', () => {
  const dmPrompt = buildAcpPlatformSystemPrompt({ bot, store: platform.store, sessionKind: 'dm' });
  assert.match(dmPrompt, /bg_job_start/);
  assert.match(dmPrompt, /结束本轮/);
  assert.match(dmPrompt, /sleep/);
  assert.match(dmPrompt, /todo_write/);

  const assignPrompt = buildAcpPlatformSystemPrompt({ bot, store: platform.store, sessionKind: 'assignment', taskId: 't-1' });
  assert.match(assignPrompt, /bg_job_start/);
  assert.match(assignPrompt, /不会自动唤醒/);
  assert.match(assignPrompt, /todo_write/);

  for (const kind of ['subagent', 'routine', 'swarm', 'swarm_coordinator'] as const) {
    const p = buildAcpPlatformSystemPrompt({ bot, store: platform.store, sessionKind: kind, taskId: 'x-1' });
    assert.equal(p.includes('bg_job_start'), false, `${kind} prompt must not mention bg_job_start`);
    assert.match(p, /todo_write/, `${kind} prompt must mention todo_write`);
  }
});
