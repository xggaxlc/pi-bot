/**
 * 按会话真正移除「在该会话里必被拒」的工具（`AgentChange.tools.remove`），同时：
 * - `CapabilityView.omit` 不变：只负责提示词能力清单隐藏；`hideOnly` 标出的名字只在提示词隐藏，仍留在工具表 / 延迟候选里；
 * - 任务、分身保留 `report_to_user`；协调者（`swc:`）保留 `report_to_user`（挂决定卡）；Swarm 成员的 `swarm` 工具组照常可用；
 * - 主对话（DM）工具表、系统提示词、codemode `callable` 一个工具都不少；
 * - 存量会话只更新一次 `tools.remove` 与冻结技能索引，之后 `ensureAgentChange` 返回 false、不重复写库；
 * - 执行期拒绝守卫原样保留（即使绕开工具表直接调 execute / service 仍被拒）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { AgentDoc, type Agent } from '@earendil-works/pi-durable';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-tool-removal-home-'));
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-tool-removal-data-'));
process.env.HOME = home;
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

// ---------------------------------------------------------------- 本地假 provider（验证模型真调被移除工具时的请求体与工具结果）

const captured: Array<{ key: string; index: number; tools: string[]; messages: string }> = [];
const counts = new Map<string, number>();

function sse(res: http.ServerResponse): void {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
}
function chunk(res: http.ServerResponse, delta: Record<string, unknown>, finish: string | null): void {
  res.write(
    `data: ${JSON.stringify({
      id: 'chatcmpl-removal',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'fake-removal',
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`,
  );
}
function answer(res: http.ServerResponse, text: string): void {
  sse(res);
  chunk(res, { role: 'assistant', content: text }, null);
  chunk(res, {}, 'stop');
  res.write('data: [DONE]\n\n');
  res.end();
}
function toolCall(res: http.ServerResponse, name: string, args: unknown): void {
  sse(res);
  chunk(
    res,
    {
      role: 'assistant',
      content: '',
      tool_calls: [
        {
          index: 0,
          id: `call_${Math.random().toString(36).slice(2, 10)}`,
          type: 'function',
          function: { name, arguments: JSON.stringify(args) },
        },
      ],
    },
    null,
  );
  chunk(res, {}, 'tool_calls');
  res.write('data: [DONE]\n\n');
  res.end();
}
function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) =>
        typeof part === 'object' && part !== null && 'text' in part ? String((part as { text: unknown }).text) : '',
      )
      .join('\n');
  }
  return '';
}

const provider = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (part) => (raw += part));
  req.on('end', () => {
    let body: { messages?: Array<{ role?: string; content?: unknown }>; tools?: Array<{ function?: { name?: string } }> } = {};
    try {
      body = JSON.parse(raw);
    } catch {
      // fall through with {}
    }
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const firstUser = textOf(messages.find((m) => m.role === 'user')?.content);
    const marker = /REMOVE-E2E-(?:TASK|SEARCH|DM)-1/.exec(firstUser)?.[0] ?? 'background';
    const index = (counts.get(marker) ?? 0) + 1;
    counts.set(marker, index);
    captured.push({
      key: marker,
      index,
      tools: (Array.isArray(body.tools) ? body.tools : [])
        .map((tool) => tool?.function?.name)
        .filter((name): name is string => typeof name === 'string'),
      messages: JSON.stringify(messages),
    });

    if (marker === 'REMOVE-E2E-TASK-1' && index === 1) {
      toolCall(res, 'assign_task', { to: 'nonexistent-bot', title: 'E2E 不该派出', spec: 'must not run' });
      return;
    }
    if (marker === 'REMOVE-E2E-SEARCH-1') {
      if (index === 1) {
        toolCall(res, 'tool_search', { query: 'message_task' });
        return;
      }
      if (index === 2) {
        toolCall(res, 'message_task', { taskId: 't-nonexistent', text: 'must not send' });
        return;
      }
    }
    if (marker === 'REMOVE-E2E-DM-1' && index === 1) {
      toolCall(res, 'tool_search', { query: 'message_task' });
      return;
    }
    answer(res, 'done.');
  });
});

await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve));
const providerPort = (provider.address() as import('node:net').AddressInfo).port;
fs.mkdirSync(path.join(home, '.pi', 'agent'), { recursive: true });
const modelsPath = path.join(home, '.pi', 'agent', 'models.json');
fs.writeFileSync(
  modelsPath,
  JSON.stringify({
    providers: {
      fake: {
        name: 'FakeRemoval',
        baseUrl: `http://127.0.0.1:${providerPort}/v1`,
        api: 'openai-completions',
        apiKey: 'test-key',
        models: [{ id: 'fake-removal', name: 'FakeRemoval', contextWindow: 100_000, maxTokens: 2048 }],
      },
    },
  }),
  { mode: 0o600 },
);
process.env.PI_MODELS_PATH = modelsPath;

const { platform } = await import('../../src/server.js');
const { buildExtensions } = await import('../../src/plugins/index.js');
const { AppSkills, AppThread } = await import('../../src/domain/docs.js');
const { conversationIdOf, conversationKey } = await import('../../src/domain/conversation-id.js');
const { discoveryCatalog } = await import('@earendil-works/pi-durable/codemode');
const { discover } = await import('@earendil-works/pi-codemode/discovery');

const ctx = BACKGROUND_CONTEXT;
const extensions = buildExtensions(platform);
export const fakeModel = { provider: 'fake', modelId: 'fake-removal' };

after(async () => {
  await platform.stop();
  await new Promise<void>((resolve) => provider.close(() => resolve()));
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(data, { recursive: true, force: true });
});

// ------------------------------------------------------------------ 写死的每类会话预期（不取自实现）

export const BASELINE_DM_OFFERED = [
  'tool_search', 'memory', 'memory_files', 'memory_search', 'read', 'write', 'edit', 'list_dir', 'grep', 'glob',
  'bash', 'remote_bash', 'todo_write', 'todo_update', 'skill_read', 'assign_task', 'stop_all_work', 'spawn_subagent',
  'list_tasks', 'get_task', 'send_message', 'send_file', 'report_to_user', 'request_secret', 'routine_list',
];

export const EXT_TOOLS = ['ext_inspect', 'ext_save', 'ext_test', 'ext_apply', 'ext_manage'] as const;

export const EXPECTED_REMOVE: Record<string, string[]> = {
  task: [
    'assign_task',
    'message_task',
    'send_message',
    'share_workspace',
    'spawn_subagent',
    'stop_all_work',
    'swarm',
    'swarm_post',
    'swarm_read',
    'swarm_status',
  ],
  routine: [
    'assign_task',
    'message_task',
    'report_to_user',
    'request_secret',
    'routine_cancel_run',
    'routine_create',
    'routine_delete',
    'routine_pause',
    'routine_resume',
    'routine_run_now',
    'routine_update',
    'share_workspace',
    'spawn_subagent',
    'stop_all_work',
    'swarm',
    'swarm_post',
    'swarm_read',
    'swarm_status',
  ],
  sw: [
    'acp_run',
    'assign_task',
    'cancel_subagent',
    'cancel_task',
    'ext_apply',
    'ext_inspect',
    'ext_manage',
    'ext_save',
    'ext_test',
    'followup_cancel',
    'followup_list',
    'followup_set',
    'message_task',
    'platform',
    'report_to_user',
    'request_secret',
    'routine_cancel_run',
    'routine_create',
    'routine_delete',
    'routine_pause',
    'routine_resume',
    'routine_run_now',
    'routine_update',
    'send_message',
    'share_workspace',
    'skill_promote',
    'spawn_subagent',
    'stop_all_work',
  ],
  swc: [
    'acp_run',
    'assign_task',
    'cancel_subagent',
    'cancel_task',
    'ext_apply',
    'ext_inspect',
    'ext_manage',
    'ext_save',
    'ext_test',
    'followup_cancel',
    'followup_list',
    'followup_set',
    'message_task',
    'platform',
    'request_secret',
    'routine_cancel_run',
    'routine_create',
    'routine_delete',
    'routine_pause',
    'routine_resume',
    'routine_run_now',
    'routine_update',
    'send_message',
    'share_workspace',
    'skill_promote',
    'spawn_subagent',
    'stop_all_work',
  ],
};

export const ALL_KINDS = ['dm', 'task', 'subagent', 'routine', 'sw', 'swc'] as const;
export type Kind = (typeof ALL_KINDS)[number];

export function expectedRemoveFor(kind: Kind): string[] {
  if (kind === 'dm') return [];
  if (kind === 'subagent') return [...EXPECTED_REMOVE.task];
  return [...EXPECTED_REMOVE[kind]];
}

export function namesOf(list: readonly { name: string }[]): string[] {
  return list.map((t) => t.name);
}

// ------------------------------------------------------------------ 会话与工具直调辅助

let seq = 0;
const bot = platform.store.createBot({ name: 'RemovalBot', model: fakeModel });
export const botId = bot.id;
export const botConfig = platform.store.getBot(botId)!;

async function createTaskThread(taskId: string, title: string, targetBotId = botId): Promise<string> {
  let summary: Awaited<ReturnType<typeof platform.threadService.applyThread>> | undefined;
  const conv = await platform.harnessInstance.createConversation(
    {
      ownership: { kind: 'ownerless' },
      init: async (tx, id) => {
        summary = await platform.threadService.applyThread(tx, id, {
          botId: targetBotId,
          kind: 'task',
          title,
          taskId,
          depth: 1,
        });
      },
    },
    ctx,
  );
  if (summary) platform.threadService.recordThread(summary);
  return conversationKey(conv.id);
}

interface ThreadFixture {
  cid: string;
  dmCid?: string;
}

const cacheThreads = new Map<Kind, ThreadFixture>();

export async function fixtureOf(kind: Kind): Promise<ThreadFixture> {
  const cached = cacheThreads.get(kind);
  if (cached) return cached;
  const tag = `tr-${++seq}-${kind}`;
  let fixture: ThreadFixture;
  if (kind === 'dm') {
    fixture = { cid: String((await platform.ensureDmThread(botId)).id) };
  } else if (kind === 'task') {
    fixture = { cid: await createTaskThread(`task-removal-${tag}`, '任务会话') };
  } else if (kind === 'subagent') {
    fixture = { cid: await createTaskThread(`sa-removal-${tag}`, '分身会话') };
  } else if (kind === 'routine') {
    fixture = { cid: await createTaskThread(`sched:removal-${tag}`, '定时执行会话') };
  } else if (kind === 'sw' || kind === 'swc') {
    const owner = platform.store.createBot({ name: `SwarmOwner-${tag}`, model: fakeModel });
    const ownerDm = String((await platform.ensureDmThread(owner.id)).id);
    const created = await platform.swarms.createSwarm({
      botId: owner.id,
      conversationId: ownerDm,
      title: `RemovalSwarm-${tag}`,
      goal: 'tool removal test',
      skipKickoff: true,
    });
    assert.equal(created.ok, true);
    const swarmId = created.swarm.id;
    if (kind === 'swc') {
      const workCid = await platform.swarms.ensureCoordinatorWorkConversation(swarmId);
      fixture = { cid: workCid, dmCid: ownerDm };
    } else {
      const cid = await createTaskThread(`sw:${swarmId}:worker`, 'Swarm 成员');
      const { insertSwarmMemberRow } = await import('../../src/db/swarms.js');
      insertSwarmMemberRow(platform.db.db, {
        swarmId,
        name: 'worker',
        botId: owner.id,
        conversationId: cid,
        role: 'worker',
        now: Date.now(),
      });
      fixture = { cid, dmCid: ownerDm };
    }
  } else {
    throw new Error(`unknown kind ${kind}`);
  }
  cacheThreads.set(kind, fixture);
  return fixture;
}

export async function agentOf(cid: string): Promise<Agent> {
  const conv = await platform.harnessInstance.conversation(conversationIdOf(cid), ctx);
  assert.ok(conv, `conversation ${cid} exists`);
  return conv!.agent(ctx);
}

export async function threadIdentityOf(cid: string) {
  const doc = await platform.harnessInstance.snapshot(AppThread, conversationIdOf(cid), ctx);
  return { kind: doc?.kind ?? 'task', title: doc?.title ?? '', depth: doc?.depth ?? 1, taskId: doc?.taskId };
}

async function conversationExtensions(cid: string) {
  const identity = await threadIdentityOf(cid);
  const change = platform.threadService.agentChangeFor(botConfig, identity as never, { peers: '', remote: '' });
  const map = new Map(extensions);
  for (const ext of change.extensions ?? []) map.set(ext.name, ext);
  return map;
}

export async function runTool(cid: string, extName: string, toolName: string, args: Record<string, unknown>) {
  const agent = await agentOf(cid);
  const ext = (await conversationExtensions(cid)).get(extName);
  const tool = ext?.tools?.find((t) => t.name === toolName);
  assert.ok(tool, `tool ${extName}/${toolName} registered in extensions`);
  const result = (await tool.execute(args as never, {
    conversationId: conversationIdOf(cid),
    agent: async () => agent,
    snapshot: (doc: never, id: never, context: never) => platform.harnessInstance.snapshot(doc, id, context),
  } as never, ctx)) as {
    output?: Array<{ type: string; text?: string }>;
    isError?: boolean;
    details?: { loaded?: string[] };
    control?: { addTools?: string[] };
  };
  const text = (result.output ?? []).map((part) => part.text ?? '').join('\n');
  return { text, isError: Boolean(result.isError), details: result.details, control: result.control };
}

export async function runInConversation(cid: string, text: string, expectedRounds: number): Promise<void> {
  const conv = await platform.harnessInstance.conversation(conversationIdOf(cid), ctx);
  assert.ok(conv);
  await conv!.submit({ type: 'input', content: text }, ctx);
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const state = await platform.liveState(cid);
    const firstUserPrefix = text.slice(0, 22);
    const seen = captured.filter((c) => c.messages.includes(firstUserPrefix)).length;
    if (!state.running && seen >= expectedRounds) return;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error(`timed out running turn in ${cid}: ${text}`);
}

export {
  platform,
  extensions,
  AgentDoc,
  AppSkills,
  AppThread,
  conversationIdOf,
  discoveryCatalog,
  discover,
  ctx,
};

export { createTaskThread };

export function capturedRequests(): Array<{ key: string; index: number; tools: string[]; messages: string }> {
  return captured;
}
