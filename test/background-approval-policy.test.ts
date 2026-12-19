import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import './helpers/hermetic-models.js';

const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-bg-approval-'));
const dataDir = path.join(testDir, 'data');
fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });

process.env.PI_BOT_DATA = dataDir;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');
const { PATHS } = await import('../src/config.js');
const { saveSecurityPolicy } = await import('../src/domain/security.js');
const { conversationKey } = await import('../src/domain/conversation-id.js');
const { applyBackgroundApprovalPolicy, approvalSessionKindOf } = await import(
  '../src/runtime/approval-helpers.js'
);

await platform.ready;

after(async () => {
  saveSecurityPolicy({ preset: 'standard', backgroundApproval: 'auto_allow' });
  await platform.stop();
  fs.rmSync(testDir, { recursive: true, force: true });
});

async function createTaskThread(params: {
  botId: string;
  taskId: string;
  title: string;
}): Promise<string> {
  let summary: Awaited<ReturnType<typeof platform.threadService.applyThread>> | undefined;
  const conv = await platform.harnessInstance.createConversation(
    {
      ownership: { kind: 'ownerless' },
      init: async (tx, id) => {
        summary = await platform.threadService.applyThread(tx, id, {
          botId: params.botId,
          kind: 'task',
          title: params.title,
          taskId: params.taskId,
          depth: 1,
        });
      },
    },
    BACKGROUND_CONTEXT,
  );
  if (summary) platform.threadService.recordThread(summary);
  return conversationKey(conv.id);
}

test('approvalSessionKindOf 准确区分 dm / subagent / assignment / routine', () => {
  assert.equal(approvalSessionKindOf(undefined), 'dm');
  assert.equal(approvalSessionKindOf({}), 'dm');
  assert.equal(approvalSessionKindOf({ taskId: 'sa_worker1' }), 'subagent');
  assert.equal(approvalSessionKindOf({ taskId: 'task_board1' }), 'assignment');
  assert.equal(approvalSessionKindOf({ taskId: 'sched:cron1' }), 'routine');
});

test('applyBackgroundApprovalPolicy 矩阵：YOLO 放行所有 ask（含 acp.delegate/skill.promote）、永不绕过 deny、定时任务快速失败', () => {
  const askBash = { capability: 'shell.dangerous', decision: 'ask' as const, reason: 'dangerous cmd' };
  const denyOutside = { capability: 'fs.write.outside', decision: 'deny' as const, reason: 'explicit deny' };
  const askDelegate = { capability: 'acp.delegate', decision: 'ask' as const, reason: '[acp:codex] delegate' };
  const askPromote = { capability: 'skill.promote', decision: 'ask' as const, reason: 'promote skill' };

  // DM 不受后台策略影响
  assert.equal(
    applyBackgroundApprovalPolicy({ decision: askBash, sessionKind: 'dm', backgroundApproval: 'auto_allow' })
      .decision.decision,
    'ask',
  );
  assert.equal(
    applyBackgroundApprovalPolicy({ decision: askBash, sessionKind: 'dm', backgroundApproval: 'deny' })
      .decision.decision,
    'ask',
  );

  // auto_allow (YOLO 默认): 分身/任务放行所有 ask（含 acp.delegate / skill.promote），保留显式 deny
  for (const kind of ['subagent', 'assignment'] as const) {
    const allowed = applyBackgroundApprovalPolicy({
      decision: askBash,
      sessionKind: kind,
      backgroundApproval: 'auto_allow',
    });
    assert.equal(allowed.decision.decision, 'allow');
    assert.equal(allowed.autoAllowed, true);

    assert.equal(
      applyBackgroundApprovalPolicy({ decision: denyOutside, sessionKind: kind, backgroundApproval: 'auto_allow' })
        .decision.decision,
      'deny',
    );
    const allowedDelegate = applyBackgroundApprovalPolicy({
      decision: askDelegate,
      sessionKind: kind,
      backgroundApproval: 'auto_allow',
    });
    assert.equal(allowedDelegate.decision.decision, 'allow');
    assert.equal(allowedDelegate.autoAllowed, true);
    const allowedPromote = applyBackgroundApprovalPolicy({
      decision: askPromote,
      sessionKind: kind,
      backgroundApproval: 'auto_allow',
    });
    assert.equal(allowedPromote.decision.decision, 'allow');
    assert.equal(allowedPromote.autoAllowed, true);
  }

  // ask: 分身/任务保留 ask 供弹窗；deny: 分身/任务直接拒绝
  for (const kind of ['subagent', 'assignment'] as const) {
    assert.equal(
      applyBackgroundApprovalPolicy({ decision: askBash, sessionKind: kind, backgroundApproval: 'ask' })
        .decision.decision,
      'ask',
    );
    assert.equal(
      applyBackgroundApprovalPolicy({ decision: askBash, sessionKind: kind, backgroundApproval: 'deny' })
        .decision.decision,
      'deny',
    );
  }

  // routine (定时任务): 即使在 auto_allow/ask 下，所有 ask（含 acp.delegate / skill.promote）都快速失败为 deny
  for (const mode of ['auto_allow', 'ask', 'deny'] as const) {
    assert.equal(
      applyBackgroundApprovalPolicy({ decision: askBash, sessionKind: 'routine', backgroundApproval: mode })
        .decision.decision,
      'deny',
    );
    assert.equal(
      applyBackgroundApprovalPolicy({ decision: askDelegate, sessionKind: 'routine', backgroundApproval: mode })
        .decision.decision,
      'deny',
    );
    assert.equal(
      applyBackgroundApprovalPolicy({ decision: askPromote, sessionKind: 'routine', backgroundApproval: mode })
        .decision.decision,
      'deny',
    );
  }
});

test('端到端 evaluateCall / deferApproval 与 ApprovalRequest.source 来源归因', async () => {
  const bot = platform.store.createBot({
    name: 'BackgroundPolicyBot',
    security: {
      preset: 'standard',
      rules: {
        'fs.write.outside': 'deny',
        'shell.dangerous': 'ask',
      },
    },
  });
  const dm = await platform.ensureDmThread(bot.id);
  const now = Date.now();

  const subConv = await createTaskThread({
    botId: bot.id,
    taskId: 'sa_bg_1',
    title: '代码排查分身',
  });
  platform.db.upsertSubagent({
    id: 'sa_bg_1',
    botId: bot.id,
    parentConversationId: conversationKey(dm.id),
    subagentConversationId: subConv,
    runtimeTaskId: 'rt-sub-1',
    title: '代码排查分身',
    spec: 'inspect code',
    round: 1,
    status: 'running',
    progress: '',
    result: '',
    error: '',
    createdAt: now,
    updatedAt: now,
    completedAt: null,
  });

  const assignConv = await createTaskThread({
    botId: bot.id,
    taskId: 'task_bg_1',
    title: '跨 Bot 修 Bug 任务',
  });
  platform.db.upsertTask({
    id: 'task_bg_1',
    title: '跨 Bot 修 Bug 任务',
    spec: 'fix bug',
    priority: 'normal',
    status: 'running',
    fromBotId: bot.id,
    fromConversationId: conversationKey(dm.id),
    toBotId: bot.id,
    conversationId: assignConv,
    taskConversationId: assignConv,
    runtimeTaskId: 'rt-bg-1',
    depth: 1,
    progress: '',
    result: '',
    error: '',
    createdAt: now,
    updatedAt: now,
    completedAt: null,
  });

  const routineConv = await createTaskThread({
    botId: bot.id,
    taskId: 'sched:sched_bg_1',
    title: '[定时] 每日巡检',
  });

  // 1. 默认 backgroundApproval: auto_allow -> 分身/任务高危 shell 自动放行；secrets/ 与 deny 规则照旧阻断；定时任务 deny
  saveSecurityPolicy({ preset: 'standard', backgroundApproval: 'auto_allow' });

  const subDangerAuto = await platform.evaluateCall({
    conversationId: subConv,
    taskId: 't-sub-danger-auto',
    tool: 'bash',
    args: { command: 'rm -rf /tmp/scratch' },
  });
  assert.equal(subDangerAuto.decision, 'allow');

  const assignDangerAuto = await platform.evaluateCall({
    conversationId: assignConv,
    taskId: 't-assign-danger-auto',
    tool: 'bash',
    args: { command: 'rm -rf /tmp/scratch' },
  });
  assert.equal(assignDangerAuto.decision, 'allow');

  const subDenyRule = await platform.evaluateCall({
    conversationId: subConv,
    taskId: 't-sub-deny-rule',
    tool: 'write',
    args: { path: '/tmp/outside-forbidden.txt', content: 'x' },
  });
  assert.equal(subDenyRule.decision, 'deny');

  const subSecrets = await platform.evaluateCall({
    conversationId: subConv,
    taskId: 't-sub-secrets',
    tool: 'read',
    args: { path: path.join(PATHS.secrets, 'bot.key') },
  });
  assert.equal(subSecrets.decision, 'deny');

  const subDelegate = await platform.evaluateCall({
    conversationId: subConv,
    taskId: 't-sub-delegate',
    tool: 'acp_run',
    args: { agent: 'codex', prompt: 'run' },
  });
  assert.equal(subDelegate.decision, 'allow', 'auto_allow 放行 acp.delegate');

  const subPromote = await platform.evaluateCall({
    conversationId: subConv,
    taskId: 't-sub-promote',
    tool: 'skill_promote',
    args: { name: 'demo-skill' },
  });
  assert.equal(subPromote.decision, 'allow', 'auto_allow 放行 skill.promote');

  const routineDelegate = await platform.evaluateCall({
    conversationId: routineConv,
    taskId: 't-routine-delegate',
    tool: 'acp_run',
    args: { agent: 'codex', prompt: 'run' },
  });
  assert.equal(routineDelegate.decision, 'deny', '定时任务在 auto_allow 下对 acp.delegate 的 ask 快速拒绝');

  const routinePromote = await platform.evaluateCall({
    conversationId: routineConv,
    taskId: 't-routine-promote',
    tool: 'skill_promote',
    args: { name: 'demo-skill' },
  });
  assert.equal(routinePromote.decision, 'deny', '定时任务在 auto_allow 下对 skill.promote 的 ask 快速拒绝');

  const routineDanger = await platform.evaluateCall({
    conversationId: routineConv,
    taskId: 't-routine-danger',
    tool: 'bash',
    args: { command: 'rm -rf /tmp/scratch' },
  });
  assert.equal(routineDanger.decision, 'deny', '定时任务在 auto_allow 下对 ask 快速拒绝');

  // 2. backgroundApproval: ask -> deferApproval 创建待审批卡并携带正确 source 归因，经 HTTP API 可见
  saveSecurityPolicy({ preset: 'standard', backgroundApproval: 'ask' });

  const subAsk = await platform.evaluateCall({
    conversationId: subConv,
    taskId: 't-sub-ask',
    tool: 'bash',
    args: { command: 'rm -rf /tmp/scratch' },
  });
  assert.equal(subAsk.decision, 'ask');

  const subDefer = await platform.approvals.deferApproval({
    conversationId: subConv,
    taskId: 't-sub-defer',
    tool: 'bash',
    capability: 'shell.dangerous',
    args: { command: 'rm -rf /tmp/scratch' },
    reason: '执行高危命令',
  });
  assert.equal(subDefer.status, 'deferred');
  assert.deepEqual(subDefer.approval?.source, {
    kind: 'subagent',
    id: 'sa_bg_1',
    title: '代码排查分身',
  });

  const assignDefer = await platform.approvals.deferApproval({
    conversationId: assignConv,
    taskId: 't-assign-defer',
    tool: 'bash',
    capability: 'shell.dangerous',
    args: { command: 'rm -rf /tmp/scratch' },
    reason: '执行高危命令',
  });
  assert.equal(assignDefer.status, 'deferred');
  assert.deepEqual(assignDefer.approval?.source, {
    kind: 'assignment',
    id: 'task_bg_1',
    title: '跨 Bot 修 Bug 任务',
  });

  const listRes = await app.request('http://localhost/api/approvals?status=pending');
  assert.equal(listRes.status, 200);
  const pendingList = (await listRes.json()) as Array<{ id: string; source?: { kind: string; title?: string } }>;
  assert.equal(
    pendingList.find((a) => a.id === subDefer.approval!.id)?.source?.title,
    '代码排查分身',
  );
  assert.equal(
    pendingList.find((a) => a.id === assignDefer.approval!.id)?.source?.kind,
    'assignment',
  );

  platform.approvals.decideApproval(subDefer.approval!.id, 'deny');
  platform.approvals.decideApproval(assignDefer.approval!.id, 'deny');

  // 3. backgroundApproval: deny -> 分身与任务对 ask 操作直接拒绝
  saveSecurityPolicy({ preset: 'standard', backgroundApproval: 'deny' });
  const subDenied = await platform.evaluateCall({
    conversationId: subConv,
    taskId: 't-sub-denied',
    tool: 'bash',
    args: { command: 'rm -rf /tmp/scratch' },
  });
  assert.equal(subDenied.decision, 'deny');
  const assignDenied = await platform.evaluateCall({
    conversationId: assignConv,
    taskId: 't-assign-denied',
    tool: 'bash',
    args: { command: 'rm -rf /tmp/scratch' },
  });
  assert.equal(assignDenied.decision, 'deny');
});

test('F1: sw: Swarm member kind, label, 3-state backgroundApproval matrix, and resolveApprovalSource', () => {
  assert.equal(approvalSessionKindOf({ taskId: 'sw:sw_abc:dev' }), 'swarm');
  const askBash = { capability: 'shell.dangerous', decision: 'ask' as const, reason: 'dangerous cmd' };
  const denyOutside = { capability: 'fs.write.outside', decision: 'deny' as const, reason: 'explicit deny' };
  const askPromote = { capability: 'skill.promote', decision: 'ask' as const, reason: 'promote skill' };

  const allowed = applyBackgroundApprovalPolicy({
    decision: askBash,
    sessionKind: 'swarm',
    backgroundApproval: 'auto_allow',
  });
  assert.equal(allowed.decision.decision, 'allow');
  assert.equal(allowed.autoAllowed, true);
  assert.equal(
    applyBackgroundApprovalPolicy({ decision: denyOutside, sessionKind: 'swarm', backgroundApproval: 'auto_allow' })
      .decision.decision,
    'deny',
  );
  const swarmPromote = applyBackgroundApprovalPolicy({
    decision: askPromote,
    sessionKind: 'swarm',
    backgroundApproval: 'auto_allow',
  });
  assert.equal(swarmPromote.decision.decision, 'allow');
  assert.equal(swarmPromote.autoAllowed, true);
  assert.equal(
    applyBackgroundApprovalPolicy({ decision: askBash, sessionKind: 'swarm', backgroundApproval: 'ask' })
      .decision.decision,
    'ask',
  );
  assert.equal(
    applyBackgroundApprovalPolicy({ decision: askBash, sessionKind: 'swarm', backgroundApproval: 'deny' })
      .decision.decision,
    'deny',
  );
});

test('F1: resolveApprovalSource and enrichApproval attribute swarm member approvals', async () => {
  const { resolveApprovalSource, enrichApproval, approvalSessionKindLabel } = await import(
    '../src/runtime/approval-helpers.js'
  );
  assert.equal(approvalSessionKindLabel('swarm'), 'Swarm 成员');
  const fakeDb = {
    subagentByConversation: () => undefined,
    taskByConversation: () => undefined,
    scheduledRunByWorkerConversation: () => undefined,
    getScheduledTask: () => undefined,
    swarmMemberByConversation: (cid: string) =>
      cid === 'conv_sw_m1'
        ? {
            swarmId: 'sw_1',
            name: 'dev',
            botId: 'b1',
            conversationId: 'conv_sw_m1',
            role: 'worker' as const,
            state: 'working' as const,
            workspaceMode: 'inherit' as const,
            workspacePath: '',
            workspaceBranch: '',
            baseCommit: '',
            lastDeliveredSeq: 0,
            lastReadSeq: 0,
            wakeCount: 0,
            error: '',
            createdAt: 0,
            updatedAt: 0,
          }
        : undefined,
    getSwarm: (id: string) => (id === 'sw_1' ? ({ title: 'PR Fix Room' } as any) : undefined),
  };
  const src = resolveApprovalSource(fakeDb, 'conv_sw_m1');
  assert.deepEqual(src, { kind: 'swarm', id: 'sw_1:dev', title: 'PR Fix Room · dev' });
  const enriched = enrichApproval(fakeDb, {
    id: 'ap_sw_1',
    botId: 'b1',
    conversationId: 'conv_sw_m1',
    taskId: 'sw:sw_1:dev',
    tool: 'bash',
    capability: 'shell.dangerous',
    args: {},
    reason: 'test',
    status: 'pending',
    createdAt: Date.now(),
  });
  assert.deepEqual(enriched.source, { kind: 'swarm', id: 'sw_1:dev', title: 'PR Fix Room · dev' });
});
