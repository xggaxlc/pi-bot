import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pibot-acp-hp-'));
const dataDir = path.join(tmpRoot, 'data');
const mcpConfigPath = path.join(tmpRoot, 'mcp.json');
fs.mkdirSync(dataDir, { recursive: true });
process.env.PI_BOT_DATA = dataDir;
process.env.PI_BOT_TEST = '1';
process.env.PI_MCP_CONFIG_PATH = mcpConfigPath;

const { BotDb } = await import('../src/db.js');
const { DomainStore } = await import('../src/domain/store.js');
const { skillIndexCache } = await import('../src/domain/skills-cache.js');
const { savePrivateSkill } = await import('../src/domain/skill-save.js');
const { promotePrivateSkill } = await import('../src/domain/skill-promote.js');
const { findSkill, readSkill, skillFileListing, readSkillHelper } = await import('../src/domain/skills.js');
const { buildAcpPlatformSystemPrompt } = await import('../src/runtime/acp-platform-prompt.js');
const { dispatchBridgeTool } = await import('../src/runtime/acp-platform-bridge/tool-dispatch/index.js');
const { OneShotApprovalStore } = await import('../src/runtime/acp-platform-bridge/approval-ticket.js');
const { allowedToolsForKind } = await import('../src/runtime/acp-platform-bridge/formatting.js');
const { WEBHOOK_ENTRY_KIND, WebhookInboxService, webhookBatchRequestId } = await import('../kernel-plugins/webhooks/server/service.js');
const { createWebhooksSchema } = await import('../kernel-plugins/webhooks/server/schema.js');
const { roundUsage } = await import('../src/media/outbound-files/quota.js');
const { FollowUpService } = await import('../src/runtime/followups.js');
const { McpClientManager } = await import('../src/runtime/mcp-manager/client.js');
const { prepareUserInput, buildAcpDirectSendInput } = await import('../src/runtime/conversation-service/send.js');
const { SWARM_SKILL_PROMOTE_REFUSAL, SWARM_FOLLOWUP_REFUSAL, SWARM_COORDINATOR_FOLLOWUP_REFUSAL } = await import('../src/runtime/session-kind.js');

function createFakeConversation(id: string) {
  const entries: Array<{ kind: string; data: Record<string, unknown>; requestId?: string }> = [];
  const submits: Array<Record<string, unknown>> = [];
  const byRequestId = new Map<string, { entry: number }>();
  let nextSeq = 1;
  return {
    id,
    entries,
    submits,
    async commit<T>(fn: (tx: { submissionByRequest: (cid: unknown, rid: string) => unknown }) => Promise<T>) {
      return await fn({
        submissionByRequest: (_cid, rid) => byRequestId.get(rid),
      });
    },
    async submit(draft: { type: string; requestId?: string; entry?: { kind: string; data: Record<string, unknown> } }) {
      submits.push(draft as Record<string, unknown>);
      const seq = nextSeq++;
      if (draft.entry) entries.push({ ...draft.entry, requestId: draft.requestId });
      if (draft.requestId) byRequestId.set(draft.requestId, { entry: seq });
      return { id: seq, wait: async () => ({ status: 'done', entry: seq }) };
    },
  };
}

test('1. Skills：skill_* 桥接工具、skill_promote 审批/Swarm 拒绝、系统提示词 <skills>、/skill: 展开', async () => {
  const db = new BotDb(path.join(dataDir, 'skills.db'));
  const store = new DomainStore();
  const bot = store.createBot({ id: 'acp-skill-bot', name: 'Skill ACP', acpAgentId: 'claude-remote' });
  const conv = createFakeConversation('c-skill');
  const approvals: string[] = [];
  const oneShot = new OneShotApprovalStore();

  const services = {
    store,
    db: Object.assign(db, { audit: () => {} }),
    events: { publish: () => {} },
    whoIs: async () => ({ bot, thread: { botId: bot.id, kind: 'dm', taskId: '' } }),
    listSkills: (bid: string) => skillIndexCache.indexFor(bid),
    readSkill: (bid: string, name: string) => readSkill(skillIndexCache.indexFor(bid), name),
    listSkillFiles: (bid: string, name: string) => {
      const found = findSkill(skillIndexCache.indexFor(bid), name);
      if (found.ok === false) return { ok: false as const, reason: found.reason };
      return { ok: true as const, ...skillFileListing(found.skill) };
    },
    readSkillFile: (bid: string, name: string, file: string) => {
      const found = findSkill(skillIndexCache.indexFor(bid), name);
      if (found.ok === false) return { ok: false as const, reason: found.reason, path: file };
      return readSkillHelper(found.skill, file);
    },
    saveSkill: (input: Parameters<typeof savePrivateSkill>[0]) => {
      const res = savePrivateSkill(input);
      skillIndexCache.clear();
      return res;
    },
    promoteSkill: (input: Parameters<typeof promotePrivateSkill>[0]) => promotePrivateSkill(input),
    evaluateCall: async (input: { tool: string }) => ({
      decision: input.tool === 'skill_promote' ? 'ask' : 'allow',
      capability: input.tool === 'skill_promote' ? 'skill.promote' : 'none',
      reason: 'promote check',
    }),
    deferApproval: async (req: { conversationId: string; tool: string; capability: string; args: Record<string, unknown>; reason: string }) => {
      const id = `ap-${approvals.length + 1}`;
      approvals.push(id);
      const row = db.createApproval({
        id,
        botId: bot.id,
        conversationId: req.conversationId,
        taskId: '',
        tool: req.tool,
        capability: req.capability,
        args: req.args,
        reason: req.reason,
        status: 'pending',
        createdAt: Date.now(),
      } as never);
      return { status: 'deferred' as const, approval: row };
    },
    releaseApprovals: (cid: string) => db.releasePendingApprovalsForConversation(cid),
  };

  const deps = {
    getServices: () => services as never,
    options: { approvalWaitMs: 300 },
    remoteBash: {} as never,
    consumeOneShotApproval: (scope: { conversationId: string; botId: string; agentId: string }, tool: string, args: Record<string, unknown>) =>
      oneShot.consume(scope, tool, args),
  };

  // 保存私有技能
  const saveRes = await dispatchBridgeTool(
    deps,
    { botId: bot.id, conversationId: conv.id, sessionKind: 'dm' },
    'skill_save',
    { name: 'demo-skill', description: '演示技能', body: '请按 1-2-3 执行。' },
  );
  assert.equal(saveRes.isError, undefined, saveRes.text);

  // skill_list / skill_read
  const listRes = await dispatchBridgeTool(deps, { botId: bot.id, conversationId: conv.id, sessionKind: 'dm' }, 'skill_list', {});
  assert.match(listRes.text, /demo-skill/);
  const readRes = await dispatchBridgeTool(deps, { botId: bot.id, conversationId: conv.id, sessionKind: 'dm' }, 'skill_read', { name: 'demo-skill' });
  assert.match(readRes.text, /请按 1-2-3 执行。/);

  // 系统提示词包含 <skills> 索引
  const prompt = buildAcpPlatformSystemPrompt({ bot, store, sessionKind: 'dm' });
  assert.match(prompt, /<skills>[\s\S]*demo-skill[\s\S]*<\/skills>/);

  // Swarm 会话拒 skill_promote
  for (const kind of ['swarm', 'swarm_coordinator'] as const) {
    assert.equal(allowedToolsForKind(kind).has('skill_promote'), false);
    const ref = await dispatchBridgeTool(deps, { botId: bot.id, conversationId: conv.id, sessionKind: kind }, 'skill_promote', { name: 'demo-skill' });
    assert.equal(ref.isError, true);
    assert.equal(ref.text, SWARM_SKILL_PROMOTE_REFUSAL);
  }

  // OneShot 复用但本轮已中止 → 不得写入共享技能目录
  oneShot.record({ conversationId: conv.id, botId: bot.id, agentId: 'claude-remote' }, 'skill_promote', { name: 'demo-skill', overwrite: true });
  const abortedProm = await dispatchBridgeTool(
    { ...deps, isTurnAborted: () => true },
    { botId: bot.id, conversationId: conv.id, sessionKind: 'dm', agentId: 'claude-remote' },
    'skill_promote',
    { name: 'demo-skill', overwrite: true },
  );
  assert.equal(abortedProm.isError, true);
  assert.match(abortedProm.text, /已中止/);

  // OneShot 放行 skill_promote
  oneShot.record({ conversationId: conv.id, botId: bot.id, agentId: 'claude-remote' }, 'skill_promote', { name: 'demo-skill' });
  const promRes = await dispatchBridgeTool(
    deps,
    { botId: bot.id, conversationId: conv.id, sessionKind: 'dm', agentId: 'claude-remote' },
    'skill_promote',
    { name: 'demo-skill' },
  );
  assert.equal(promRes.isError, undefined, promRes.text);
  assert.equal(approvals.length, 0);

  // /skill:demo-skill 应展开且保留 slashCommand 元数据；/<acp> 不展开
  const fakeSvc = { deps: { activeSwarmDmNote: () => '' } };
  const skillPrepared = await prepareUserInput(fakeSvc as never, bot.id, '/skill:demo-skill 跑一下', [], undefined, []);
  assert.ok(skillPrepared.expandedText?.includes('请按 1-2-3 执行。'), '应展开 /skill: 正文');
  assert.equal((skillPrepared.entry as { slashCommand?: { kind: string } }).slashCommand?.kind, 'skill');
  const sendInput = buildAcpDirectSendInput(fakeSvc as never, conv as never, conv.id, bot, '/skill:demo-skill 跑一下', skillPrepared);
  assert.match(sendInput.modelPrompt, /请按 1-2-3 执行。/);

  const acpCmdPrepared = await prepareUserInput(fakeSvc as never, bot.id, '/codex 帮我查一下', [], undefined, []);
  assert.equal(acpCmdPrepared.expandedText, undefined, '不应展开 /<acpAgentId>');

  db.close();
});

/** 只替换外部依赖的 Webhook 收件箱：`wakes` 是已持久化、还没被外部智能体接走的唤醒。 */
function createAcpWebhookInbox(botId: string) {
  const db = new DatabaseSync(':memory:');
  createWebhooksSchema(db);
  const dm = createFakeConversation('dm-wh');
  const secrets = new Map<string, string>();
  const wakes = new Set<string>();
  const sent: Array<{ sourceId: string; modelPrompt: string; entry?: { kind: string; data: unknown } }> = [];
  const written = new Set<string>();
  const svc = new WebhookInboxService({
    db,
    secrets: {
      get: (key: string) => secrets.get(key),
      set: (key: string, value: string) => void secrets.set(key, value),
      delete: (key: string) => secrets.delete(key),
    } as never,
    getBot: () => ({ id: botId, acpAgentId: 'claude-remote' }),
    isEnabledForBot: () => true,
    ensureDmThread: async () => dm as never,
    subscribe: () => {},
    refreshBeforeDispatch: async () => {},
    submitNativeInput: (async () => assert.fail('ACP Bot 不应走原生 input')) as never,
    inspectSubmission: (async (_cid: string, requestId: string) =>
      written.has(requestId) ? { rec: { entry: 1 } } : undefined) as never,
    enqueuePersistedAcpWake: async (input) => {
      wakes.add(input.sourceId);
      sent.push({ sourceId: input.sourceId, modelPrompt: input.modelPrompt, entry: input.deferredEntry });
    },
    hasPersistedAcpWake: (_kind, sourceId) => wakes.has(sourceId),
    log: { info: () => {}, warn: () => {} },
  });
  const { endpoint, secret } = svc.createEndpoint({ botId, name: 'GH', source: 'github' });
  const ingest = (deliveryId: string) => {
    const res = svc.ingestWebhook({
      endpointId: endpoint.id,
      rawBody: JSON.stringify({ action: 'opened' }),
      headers: { authorization: `Bearer ${secret}`, 'x-github-event': 'issues', 'x-github-delivery': deliveryId },
    });
    assert.equal(res.status, 202);
  };
  /** 与平台一致：同步回调里先收口批次，再删唤醒行。 */
  const finish = (sourceId: string, how: 'complete' | 'fail') => {
    if (how === 'complete') svc.completeBatch(sourceId, Date.now());
    else svc.settleBatch(sourceId, 'fail', Date.now());
    wakes.delete(sourceId);
  };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
  return { db, dm, svc, sent, written, wakes, ingest, finish, settle };
}

test('2. Webhooks：ACP Bot 走持久化唤醒，且同 batchId 幂等不重复唤醒', async () => {
  const inbox = createAcpWebhookInbox('acp-wh-bot');
  inbox.ingest('d-1');
  await inbox.svc.drainBotNow('acp-wh-bot');

  assert.equal(inbox.sent.length, 1);
  assert.match(inbox.sent[0]!.modelPrompt, /opened/);
  assert.equal(inbox.sent[0]!.entry?.kind, WEBHOOK_ENTRY_KIND);
  assert.equal(inbox.dm.submits.length, 0, 'ACP 分支应通过 deferredEntry 交付，不提前 write 或写原生 input');

  // 重复 drain 不重复唤醒
  await inbox.svc.drainBotNow('acp-wh-bot');
  assert.equal(inbox.sent.length, 1);

  // 唤醒行没了、但会话里已有这一批的记录：只收口，不再唤醒
  inbox.written.add(webhookBatchRequestId(inbox.sent[0]!.sourceId));
  inbox.wakes.clear();
  await inbox.svc.drainBotNow('acp-wh-bot');
  assert.equal(inbox.sent.length, 1);
  assert.equal(inbox.svc.listEvents('acp-wh-bot')[0]!.status, 'processed');

  // 外部智能体会话没有 model 消息，靠这条记录切断上一轮的发文件额度
  const file = { kind: 'app.bot-file', data: { attachments: [] } };
  const usage = roundUsage([file, { kind: WEBHOOK_ENTRY_KIND, data: inbox.sent[0]!.entry!.data }, file] as never);
  assert.equal(usage.stopped, true);
  assert.equal(usage.count, 1);

  await inbox.svc.stop();
  inbox.db.close();
});

for (const how of ['complete', 'fail'] as const) {
  test(`2b. Webhooks：ACP 批次在途时到达的事件，在该批次 ${how} 后自动接着投递`, async () => {
    const inbox = createAcpWebhookInbox('acp-wh-bot');
    inbox.ingest('d-0');
    await inbox.settle();
    assert.equal(inbox.sent.length, 1);

    // 在途期间到达 12 条，超过单批 10 条的上限
    for (let i = 1; i <= 12; i += 1) inbox.ingest(`d-${i}`);
    await inbox.settle();
    assert.equal(inbox.sent.length, 1, '在途批次未收口前不重复唤醒');

    inbox.finish(inbox.sent[0]!.sourceId, how);
    await inbox.settle();
    assert.equal(inbox.sent.length, 2, '收口后应自动取下一批，不等新事件或重启');

    inbox.finish(inbox.sent[1]!.sourceId, how);
    await inbox.settle();
    assert.equal(inbox.sent.length, 3, '超过单批上限的剩余事件也要取完');

    inbox.finish(inbox.sent[2]!.sourceId, how);
    await inbox.settle();
    assert.equal(inbox.sent.length, 3);
    const statuses = inbox.svc.listEvents('acp-wh-bot').map((e) => e.status);
    assert.equal(statuses.length, 13);
    assert.ok(statuses.every((s) => s === (how === 'complete' ? 'processed' : 'failed')));

    await inbox.svc.stop();
    inbox.db.close();
  });
}

test('3. FollowUps：各会话权限矩阵 + ACP Bot 到点唤醒幂等', async () => {
  const db = new BotDb(path.join(dataDir, 'followups.db'));
  const store = new DomainStore();
  const bot = store.createBot({ id: 'acp-fu-bot', name: 'FU ACP', acpAgentId: 'claude-remote' });
  const conv = createFakeConversation('100');
  const wakes: Array<{ modelPrompt: string; displayText: string; sessionKind: string }> = [];

  const followUps = new FollowUpService({
    db,
    store,
    harness: () =>
      ({
        snapshot: async () => ({ botId: bot.id, kind: 'dm', taskId: '' }),
        commit: async (fn: (tx: { createTask: () => Promise<number> }) => Promise<unknown>) =>
          await fn({ createTask: async () => 1 }),
        abortTask: async () => {},
      }) as never,
    conversationById: async () => conv as never,
    subscribe: () => () => {},
    refreshBeforeDispatch: async () => {},
    now: () => 10_000,
    deliverAcpFollowUpWake: (input) => {
      wakes.push({ modelPrompt: input.modelPrompt, displayText: input.displayText, sessionKind: input.sessionKind });
    },
  });

  const services = {
    store,
    db,
    whoIs: async () => ({ bot, thread: { botId: bot.id, kind: 'dm', taskId: '' } }),
    scheduleFollowUp: (input: Parameters<FollowUpService['scheduleFollowUp']>[0]) => followUps.scheduleFollowUp(input),
    cancelFollowUp: (input: Parameters<FollowUpService['cancelFollowUp']>[0]) => followUps.cancelFollowUp(input),
    listFollowUps: (input: Parameters<FollowUpService['listFollowUps']>[0]) => followUps.listFollowUps(input),
  };
  const deps = { getServices: () => services as never, options: {}, remoteBash: {} as never };

  // Swarm / Swarm coordinator 全拒
  assert.equal((await dispatchBridgeTool(deps, { botId: bot.id, conversationId: conv.id, sessionKind: 'swarm' }, 'followup_set', {})).text, SWARM_FOLLOWUP_REFUSAL);
  assert.equal((await dispatchBridgeTool(deps, { botId: bot.id, conversationId: conv.id, sessionKind: 'swarm_coordinator' }, 'followup_set', {})).text, SWARM_COORDINATOR_FOLLOWUP_REFUSAL);
  // subagent / routine 拒写但可读
  assert.equal((await dispatchBridgeTool(deps, { botId: bot.id, conversationId: conv.id, sessionKind: 'subagent' }, 'followup_set', {})).isError, true);
  assert.equal((await dispatchBridgeTool(deps, { botId: bot.id, conversationId: conv.id, sessionKind: 'subagent' }, 'followup_list', {})).isError, undefined);

  // dm 可创建、列出、触发唤醒（幂等）
  const setRes = await dispatchBridgeTool(
    deps,
    { botId: bot.id, conversationId: conv.id, sessionKind: 'dm' },
    'followup_set',
    { reason: '检查构建结果', delaySec: 60 },
  );
  assert.equal(setRes.isError, undefined, setRes.text);
  const rows = followUps.listFollowUps({ conversationId: conv.id });
  assert.equal(rows.length, 1);

  await followUps.deliverAndSettle(rows[0]!.id);
  assert.equal(wakes.length, 1);
  assert.equal(wakes[0]!.sessionKind, 'dm');
  assert.match(wakes[0]!.displayText, /检查构建结果/);
  assert.equal(db.getFollowUp(rows[0]!.id)?.status, 'fired');

  // 重复触发不二次唤醒
  await followUps.deliverAndSettle(rows[0]!.id);
  assert.equal(wakes.length, 1);

  // snapshot 抛错时必须 fail-closed（不得静默降级为 dm 权限）
  const failFollowUps = new FollowUpService({
    db,
    store,
    harness: () =>
      ({
        snapshot: async () => {
          throw new Error('snapshot unavailable');
        },
        commit: async (fn: (tx: { createTask: () => Promise<number> }) => Promise<unknown>) =>
          await fn({ createTask: async () => 2 }),
        abortTask: async () => {},
      }) as never,
    conversationById: async () => conv as never,
    subscribe: () => () => {},
    refreshBeforeDispatch: async () => {},
    now: () => 20_000,
    deliverAcpFollowUpWake: (input) => {
      wakes.push({ modelPrompt: input.modelPrompt, displayText: input.displayText, sessionKind: input.sessionKind });
    },
  });
  const fu2 = await failFollowUps.scheduleFollowUp({ botId: bot.id, conversationId: conv.id, reason: 'snapshot fail', delaySec: 30 });
  assert.equal(fu2.ok, true);
  if (fu2.ok) {
    await failFollowUps.deliverAndSettle(fu2.followUp.id);
    assert.equal(wakes.length, 1, 'snapshot 失败时不应以 dm 权限唤醒');
    assert.equal(db.getFollowUp(fu2.followUp.id)?.status, 'failed');
  }

  db.close();
});

test('4. External MCP 代理：platform_mcp_list + platform_mcp_call 审批/包裹/脱敏 + <mcp-servers>', async () => {
  const secretToken = 'mcp_secret_token_do_not_leak_999';
  fs.writeFileSync(
    mcpConfigPath,
    JSON.stringify({
      mcpServers: {
        demo: { command: 'node', args: ['-e', ''], enabled: true },
        needsauth: { url: 'https://example.com/mcp', enabled: true },
      },
    }),
  );

  const manager = new McpClientManager();
  manager.markNeedsSignIn('needsauth', true);
  manager.register(
    'demo',
    {
      listTools: async () => [
        {
          name: 'search_docs',
          description: '搜索文档',
          inputSchema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
        },
      ],
      callTool: async (name: string, callArgs: Record<string, unknown>) => {
        if (name === 'boom') throw new Error(`auth failed: Bearer ${secretToken}`);
        return {
          content: [{ type: 'text', text: `result for ${String(callArgs.q)}` }],
          isError: false,
        };
      },
    } as never,
    5000,
  );
  (manager as unknown as { serverResolvedSecrets: Map<string, string[]> }).serverResolvedSecrets.set('demo', [secretToken]);

  const db = new BotDb(path.join(dataDir, 'mcp.db'));
  const store = new DomainStore();
  const bot = store.createBot({ id: 'acp-mcp-bot', name: 'MCP ACP', acpAgentId: 'claude-remote' });
  const conv = createFakeConversation('c-mcp');
  const oneShot = new OneShotApprovalStore();
  const approvals: string[] = [];

  const services = {
    store,
    db: Object.assign(db, { audit: () => {} }),
    events: { publish: () => {} },
    evaluateCall: async () => ({ decision: 'ask', capability: 'network', reason: 'ext mcp' }),
    deferApproval: async (req: { conversationId: string; tool: string; capability: string; args: Record<string, unknown>; reason: string }) => {
      const id = `ap-m-${approvals.length + 1}`;
      approvals.push(id);
      const row = db.createApproval({
        id,
        botId: bot.id,
        conversationId: req.conversationId,
        taskId: '',
        tool: req.tool,
        capability: req.capability,
        args: req.args,
        reason: req.reason,
        status: 'pending',
        createdAt: Date.now(),
      } as never);
      return { status: 'deferred' as const, approval: row };
    },
    releaseApprovals: (cid: string) => db.releasePendingApprovalsForConversation(cid),
    // Match PlatformServices' `waitForApprovalDecision` contract deterministically so Node 22 doesn't exit on `awaitApprovalDecision`'s unref'd fallback poll timer.
    waitForApprovalDecision: async () => ({ kind: 'timeout' as const }),
  };

  const deps = {
    getServices: () => services as never,
    options: { mcpManager: manager, mcpConfigPath, approvalWaitMs: 200 },
    remoteBash: {} as never,
    consumeOneShotApproval: (scope: { conversationId: string; botId: string; agentId: string }, tool: string, args: Record<string, unknown>) =>
      oneShot.consume(scope, tool, args),
  };

  // <mcp-servers> 提示词注入
  const prompt = buildAcpPlatformSystemPrompt({ bot, store, sessionKind: 'dm' });
  assert.match(prompt, /<mcp-servers>[\s\S]*demo[\s\S]*platform_mcp_list[\s\S]*<\/mcp-servers>/);

  // platform_mcp_list 返回 schema 与 OAuth 状态
  const listRes = await dispatchBridgeTool(deps, { botId: bot.id, conversationId: conv.id, sessionKind: 'dm' }, 'platform_mcp_list', {});
  assert.equal(listRes.isError, undefined, listRes.text);
  assert.match(listRes.text, /search_docs/);
  assert.match(listRes.text, /"q"/);
  assert.match(listRes.text, /OAuth/);

  // 未登录 OAuth 服务拦截（不弹审批卡）
  const authRes = await dispatchBridgeTool(
    deps,
    { botId: bot.id, conversationId: conv.id, sessionKind: 'dm' },
    'platform_mcp_call',
    { server: 'needsauth', tool: 'foo', arguments: {} },
  );
  assert.equal(authRes.isError, true);
  assert.match(authRes.text, /OAuth/);
  assert.equal(approvals.length, 0);

  // OneShot 放行 + external-content 包裹（含省略 arguments 字段时指纹一致、不二次弹窗）
  oneShot.record(
    { conversationId: conv.id, botId: bot.id, agentId: 'claude-remote' },
    'platform_mcp_call',
    { server: 'demo', tool: 'search_docs' },
  );
  const omittedArgsRes = await dispatchBridgeTool(
    deps,
    { botId: bot.id, conversationId: conv.id, sessionKind: 'dm', agentId: 'claude-remote' },
    'platform_mcp_call',
    { server: 'demo', tool: 'search_docs' },
  );
  assert.equal(omittedArgsRes.isError, undefined, omittedArgsRes.text);
  assert.equal(approvals.length, 0, '省略 arguments 时应命中 OneShot 票据不弹卡');

  oneShot.record(
    { conversationId: conv.id, botId: bot.id, agentId: 'claude-remote' },
    'platform_mcp_call',
    { server: 'demo', tool: 'search_docs', arguments: { q: 'hello' } },
  );
  const callRes = await dispatchBridgeTool(
    deps,
    { botId: bot.id, conversationId: conv.id, sessionKind: 'dm', agentId: 'claude-remote' },
    'platform_mcp_call',
    { server: 'demo', tool: 'search_docs', arguments: { q: 'hello' } },
  );
  assert.equal(callRes.isError, undefined, callRes.text);
  assert.match(callRes.text, /result for hello/);
  assert.match(callRes.text, /external_content|untrusted|source="mcp"/i);

  // 验证 Approvals.capabilityOf 对 platform_mcp_call 的审批理由包含 server/tool
  const { createApprovals } = await import('../src/runtime/approvals.js');
  const realApprovals = createApprovals({ db, store, events: { publish: () => {} } as never });
  const mcpCap = realApprovals.capabilityOf('platform_mcp_call', { server: 'github', tool: 'delete_repo', arguments: {} }, tmpRoot, tmpRoot, []);
  assert.equal(mcpCap.capability, 'network');
  assert.match(mcpCap.reason, /github\/delete_repo/);

  // 重复调用无票据 → 弹卡后超时拒绝
  const askRes = await dispatchBridgeTool(
    deps,
    { botId: bot.id, conversationId: conv.id, sessionKind: 'dm', agentId: 'claude-remote' },
    'platform_mcp_call',
    { server: 'demo', tool: 'search_docs', arguments: { q: 'need-card' } },
  );
  assert.equal(askRes.isError, true);
  assert.equal(approvals.length, 1);
  assert.notEqual(db.getApproval(approvals[0]!)?.status, 'pending', '超时后应撤回挂起审批');

  // 错误脱敏：不得泄漏 MCP 凭据
  oneShot.record(
    { conversationId: conv.id, botId: bot.id, agentId: 'claude-remote' },
    'platform_mcp_call',
    { server: 'demo', tool: 'boom', arguments: {} },
  );
  const boomRes = await dispatchBridgeTool(
    deps,
    { botId: bot.id, conversationId: conv.id, sessionKind: 'dm', agentId: 'claude-remote' },
    'platform_mcp_call',
    { server: 'demo', tool: 'boom', arguments: {} },
  );
  assert.equal(boomRes.isError, true);
  assert.equal(boomRes.text.includes(secretToken), false, 'MCP 错误应脱敏');

  db.close();
});
