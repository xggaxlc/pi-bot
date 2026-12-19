/**
 * `acp_run` 后台执行 v1（`background` / `waitSec`）的后端回归。
 *
 * 全部用**注入的假 `run`**：不启动真 ACP CLI，也不经过模型。覆盖规格 §6 的六条：
 *   1. 落库 kind=acp / agent / cwd / command 摘要；日志收到 onOutput；sessionId 即时落库；完成后 completed。
 *   2. waitSec 窗口内完成 → completed_sync；窗口外 → backgrounded。
 *   3. stopJob → run 的 signal 被 abort、状态 cancelled、error 是原因。
 *   4. 会话种类闸门：分身 / 定时拒绝；工单 notifyOnExit=false 不投递；主对话投递一次且 data.kind='acp'。
 *   5. background:true 时权限 ask 被拒并审计（不建 approval、不等待）；allow / deny 照常。
 *   6. 配额与 timeout / waitSec 参数校验。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-acp-bg-home-'));
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-acp-bg-data-'));
process.env.HOME = home;
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { BotDb } = await import('../src/db.js');
const { BackgroundJobService } = await import('../src/runtime/background-jobs.js');
const { MAX_RUNNING_BG_JOBS_PER_CONVERSATION } = await import('../src/runtime/background-jobs/types.js');
const { resolveBackgroundSessionPolicy } = await import('../src/plugins/background-session.js');
const { createAcpPermissionHandler } = await import('../src/runtime/acp/permission-gate.js');
const { saveAcpConfig } = await import('../src/domain/acp-config.js');

const CONV = '910001';
const BOT = 'bot-acp-bg';


interface CapturedSubmission {
  type?: string;
  content?: string;
  entry?: { kind?: string; data?: Record<string, unknown> };
}

/** One service on its own temp db + log dir; `submit` of the target conversation is captured, never sent. */
function makeService(overrides: {
  notifyConversationId?: string;
  threadDoc?: { kind?: string; taskId?: string };
  onSubmission?: (draft: CapturedSubmission) => void;
} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-acp-bg-svc-'));
  const db = new BotDb(path.join(dir, 'bot.db'));
  const bgJobsDir = path.join(dir, 'bg-jobs');
  const submissions: CapturedSubmission[] = [];
  const changes: Array<{ botId: string; conversationId: string; jobs: Array<{ id: string; acpSessionId: string }> }> = [];
  const conversation = {
    id: CONV,
    submit: async (draft: CapturedSubmission) => {
      submissions.push(draft);
      overrides.onSubmission?.(draft);
      return { id: `sub-${submissions.length}` };
    },
  };
  const service = new BackgroundJobService({
    db,
    store: { getBot: (id: string) => ({ id, name: 'AcpBgBot' }) } as never,
    environmentsPool: {} as never,
    bgJobsDir,
    conversationById: async () => conversation as never,
    snapshotThread: async () => overrides.threadDoc,
    subscribe: () => () => {},
    refreshBeforeDispatch: async () => {},
    onChanged: (payload) => changes.push(payload as never),
  });
  return { service, db, bgJobsDir, submissions, changes, dir };
}

async function waitFor(predicate: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test('1. startAcpJob 落库 kind/acpAgent/cwd/command 摘要，日志收到 onOutput，sessionId 即时落库，完成状态 completed', async () => {
  const { service, db } = makeService();
  const workCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-acp-cwd-'));
  let releaseRun!: () => void;
  const res = await service.startAcpJob({
    botId: BOT,
    conversationId: CONV,
    agentId: 'fake-agent',
    label: 'mcode · 建模',
    cwd: workCwd,
    promptHead: '第一行任务说明\n第二行不该进库',
    timeoutSec: 600,
    notifyOnExit: false,
    run: async ({ onOutput, onSessionId }) => {
      onOutput('agent says hello\n');
      onSessionId('sess-immediate');
      // 停在半路，让测试在 run 还挂着的时候读库（带一个不阻塞进程的兼底，断言失败也不会把整份文件拖成取消）。
      await new Promise<void>((resolve) => {
        releaseRun = resolve;
        const failsafe = setTimeout(resolve, 3000);
        failsafe.unref?.();
      });
      onOutput('agent says bye\n');
      return { status: 'completed', sessionId: 'sess-immediate', stopReason: 'end_turn' };
    },
  });
  assert.equal(res.ok, true);
  if (!res.ok) return;
  assert.equal(res.mode, 'backgrounded');
  assert.equal(res.job.kind, 'acp');
  assert.equal(res.job.acpAgent, 'fake-agent');
  assert.equal(res.job.envId, 'local');
  assert.equal(res.job.daemon, false);
  assert.equal(res.job.cwd, workCwd);
  assert.equal(res.job.command.startsWith('acp:fake-agent 第一行任务说明'), true, res.job.command);
  assert.equal(res.job.command.includes('第二行不该进库'), false, 'command 只存摘要首行');

  // sessionId 即时落库：run 还没结束就已经在行里。
  await waitFor(
    () => db.getBackgroundJob(res.job.id)?.acpSessionId === 'sess-immediate',
    'sessionId persisted mid-flight',
  );
  assert.equal(db.getBackgroundJob(res.job.id)?.status, 'running');
  releaseRun();

  await waitFor(() => db.getBackgroundJob(res.job.id)?.status === 'completed', 'job completed');
  const finished = db.getBackgroundJob(res.job.id)!;
  assert.equal(finished.acpSessionId, 'sess-immediate');
  assert.equal(finished.notifiedAt, null, 'notifyOnExit=false 不投递');

  const log = fs.readFileSync(finished.logPath, 'utf8');
  assert.ok(log.includes('[acp] agent=fake-agent cwd='), 'log header');
  assert.ok(log.includes('agent says hello'));
  assert.ok(log.includes('agent says bye'));
  assert.ok(
    log.includes('[acp] status=completed sessionId=sess-immediate stopReason=end_turn'),
    `log footer: ${log}`,
  );
});

test('2. waitSec：窗口内完成 → completed_sync 带输出；窗口外 → backgrounded', async () => {
  const { service, db } = makeService();
  const fast = await service.startAcpJob({
    botId: BOT,
    conversationId: CONV,
    agentId: 'fake-agent',
    label: 'fast',
    cwd: fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-acp-cwd-')),
    promptHead: 'fast task',
    timeoutSec: 600,
    notifyOnExit: false,
    waitSec: 5,
    run: async ({ onOutput }) => {
      onOutput('FAST_OUTPUT_LINE\n');
      return { status: 'completed', sessionId: 'sess-fast' };
    },
  });
  assert.equal(fast.ok, true);
  if (fast.ok && fast.mode === 'completed_sync') {
    assert.ok(fast.output.includes('FAST_OUTPUT_LINE'), 'sync window returns the log tail');
    assert.equal(fast.job.status, 'completed');
  } else {
    assert.fail(`expected completed_sync, got ${JSON.stringify(fast)}`);
  }

  let aborted = false;
  // `awaitSyncWindow` 的计时器是 unref 的（生产里服务自己撑着事件循环）；单元测试里得自己撑住，
  // 否则事件循环空转会让测试框架直接取消这个 await。
  const keepAlive = setInterval(() => {}, 50);
  const slow = await service
    .startAcpJob({
      botId: BOT,
      conversationId: CONV,
      agentId: 'fake-agent',
      label: 'slow',
      cwd: fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-acp-cwd-')),
      promptHead: 'slow task',
      timeoutSec: 600,
      notifyOnExit: false,
      waitSec: 1,
      run: async ({ signal }) => {
        await new Promise<void>((resolve) => {
          signal.addEventListener(
            'abort',
            () => {
              aborted = true;
              resolve();
            },
            { once: true },
          );
        });
        return { status: 'cancelled' };
      },
    })
    .finally(() => clearInterval(keepAlive));
  assert.equal(slow.ok, true);
  if (!slow.ok) return;
  assert.equal(slow.mode, 'backgrounded', '窗口外必须转后台');
  assert.equal(db.getBackgroundJob(slow.job.id)?.status, 'running');

  await service.stopJob({ id: slow.job.id, botId: BOT, reason: '测试收尾', silent: true });
  assert.equal(aborted, true);
});

test('3. stopJob → run 的 signal 被 abort，状态 cancelled，error 是原因', async () => {
  const { service, db } = makeService();
  let aborted = false;
  const started = await service.startAcpJob({
    botId: BOT,
    conversationId: CONV,
    agentId: 'fake-agent',
    label: 'stoppable',
    cwd: fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-acp-cwd-')),
    promptHead: 'stoppable task',
    timeoutSec: 600,
    notifyOnExit: false,
    run: async ({ signal }) => {
      await new Promise<void>((resolve) => {
        signal.addEventListener('abort', () => {
          aborted = true;
          resolve();
        }, { once: true });
      });
      return { status: 'cancelled' };
    },
  });
  assert.equal(started.ok, true);
  if (!started.ok) return;

  const stopped = await service.stopJob({ id: started.job.id, botId: BOT, reason: '用户手动终止' });
  assert.equal(stopped.ok, true);
  assert.equal(aborted, true, 'run 必须收到 abort');
  const row = db.getBackgroundJob(started.job.id)!;
  assert.equal(row.status, 'cancelled');
  assert.equal(row.error, '用户手动终止');
});

test('4. 会话种类闸门：分身 / 定时拒绝非常驻后台，工单不投递，主对话投递一次且 data.kind=acp', async () => {
  const ctx = BACKGROUND_CONTEXT;
  const fakeApi = (doc: unknown) =>
    ({ conversationId: CONV, snapshot: async () => doc }) as never;

  const subagent = await resolveBackgroundSessionPolicy(
    fakeApi({ kind: 'task', taskId: 'sa123' }),
    ctx,
    false,
    'acp_run',
  );
  assert.equal(subagent.ok, false);
  assert.ok(!subagent.ok && subagent.message.includes('同步 acp_run'), subagent.ok ? '' : subagent.message);

  const routine = await resolveBackgroundSessionPolicy(
    fakeApi({ kind: 'task', taskId: 'sched:abc' }),
    ctx,
    false,
    'acp_run',
  );
  assert.equal(routine.ok, false);

  const assignment = await resolveBackgroundSessionPolicy(
    fakeApi({ kind: 'task', taskId: 'tk_1' }),
    ctx,
    false,
    'acp_run',
  );
  assert.equal(assignment.ok, true);
  assert.equal(assignment.ok && assignment.notifyOnExit, false, '工单会话不自动唤醒');

  const dm = await resolveBackgroundSessionPolicy(fakeApi({ kind: 'dm', botId: BOT }), ctx, false, 'acp_run');
  assert.equal(dm.ok, true);
  assert.equal(dm.ok && dm.notifyOnExit, true);

  // 工单会话（notifyOnExit=false）：跑完不投递。
  const taskRun = makeService({ threadDoc: { kind: 'task', taskId: 'tk_1' } });
  const quiet = await taskRun.service.startAcpJob({
    botId: BOT,
    conversationId: CONV,
    agentId: 'fake-agent',
    label: 'quiet',
    cwd: fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-acp-cwd-')),
    promptHead: 'quiet task',
    timeoutSec: 600,
    notifyOnExit: false,
    run: async () => ({ status: 'completed', sessionId: 'sess-quiet' }),
  });
  assert.equal(quiet.ok, true);
  if (!quiet.ok) return;
  await waitFor(() => taskRun.db.getBackgroundJob(quiet.job.id)?.status === 'completed', 'quiet job done');
  assert.equal(taskRun.submissions.length, 0, '工单会话不得收到完成唤醒');
  assert.equal(taskRun.db.getBackgroundJob(quiet.job.id)?.notifiedAt, null);

  // 主对话（notifyOnExit=true）：投递一次，entry 仍是 app.bg-job-done，data.kind='acp'。
  const dmRun = makeService({ threadDoc: { kind: 'dm', botId: BOT } });
  const loud = await dmRun.service.startAcpJob({
    botId: BOT,
    conversationId: CONV,
    agentId: 'fake-agent',
    label: 'loud',
    cwd: fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-acp-cwd-')),
    promptHead: 'loud task',
    timeoutSec: 600,
    notifyOnExit: true,
    run: async ({ onOutput }) => {
      onOutput('LOUD_TAIL_LINE\n');
      return { status: 'completed', sessionId: 'sess-loud' };
    },
  });
  assert.equal(loud.ok, true);
  if (!loud.ok) return;
  await waitFor(() => dmRun.submissions.length > 0, 'completion wake delivered');
  assert.equal(dmRun.submissions.length, 1);
  const draft = dmRun.submissions[0]!;
  assert.equal(draft.entry?.kind, 'app.bg-job-done');
  assert.equal(draft.entry?.data?.kind, 'acp');
  assert.equal(draft.entry?.data?.acpAgent, 'fake-agent');
  assert.equal(draft.entry?.data?.acpSessionId, 'sess-loud');
  assert.ok(String(draft.content).includes('外部智能体任务'), '正文按 kind 区分，不写后台命令');
  assert.ok(String(draft.content).includes('sess-loud'));
  assert.ok(String(draft.content).includes('LOUD_TAIL_LINE'));
  await waitFor(() => dmRun.db.getBackgroundJob(loud.job.id)?.notifiedAt !== null, 'notifiedAt stamped');
});

test('5. background:true 时权限 ask 自动拒绝并审计（不建 approval、不等待）；allow / deny 照常', async () => {
  const acpPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-acp-perm-')), 'acp.json');
  saveAcpConfig(
    {
      acpAgents: {
        'bg-agent': { command: 'fake', args: [], permissionMode: 'follow_policy' },
      },
    } as never,
    acpPath,
  );

  const audited: Array<{ decision?: string; detail?: string; tool?: string }> = [];
  const denied: string[] = [];
  const policyDenied: string[] = [];
  let deferCalls = 0;
  let verdict: 'allow' | 'ask' | 'deny' = 'ask';
  const fakeServices = {
    db: { audit: (entry: { decision?: string; detail?: string; tool?: string }) => audited.push(entry) },
    evaluateCall: async () => ({ decision: verdict, capability: 'shell', reason: 'test' }),
    deferApproval: async () => {
      deferCalls += 1;
      return { status: 'deferred', approval: { id: 'approval-1' } };
    },
    waitForApprovalDecision: async () => ({ kind: 'decided', approval: { id: 'approval-1', status: 'denied' } }),
    releaseApprovals: () => {},
  } as never;

  const options = [
    { optionId: 'allow', name: 'Allow', kind: 'allow_once' as const },
    { optionId: 'reject', name: 'Reject', kind: 'reject_once' as const },
  ];
  const params = {
    sessionId: 's1',
    options,
    toolCall: { toolCallId: 'c1', kind: 'execute', title: 'npm test', rawInput: { command: 'npm test' } },
  } as never;

  const makeHandler = (background: boolean) =>
    createAcpPermissionHandler({
      services: fakeServices,
      botId: BOT,
      agentId: 'bg-agent',
      conversationId: CONV,
      cwd: home,
      sessionKind: 'dm',
      customAcpPath: acpPath,
      ...(background
        ? {
            background: true,
            onBackgroundDeny: (tool: string) => denied.push(tool),
            onPolicyDeny: (tool: string) => policyDenied.push(tool),
          }
        : {}),
    });

  // ask + background → 拒绝、审计、不建 approval、写日志行。
  assert.deepEqual(await makeHandler(true)(params), { outcome: { outcome: 'selected', optionId: 'reject' } });
  assert.equal(deferCalls, 0, '后台执行不得创建 approval');
  assert.equal(audited.length, 1);
  assert.equal(audited[0]!.decision, 'deny');
  assert.ok(String(audited[0]!.detail).includes('后台执行无人值守'), audited[0]!.detail);
  assert.deepEqual(denied, ['bash']);

  // 同一个 ask，非后台 → 照旧走审批（deferApproval 被调用）。
  assert.deepEqual(await makeHandler(false)(params), { outcome: { outcome: 'selected', optionId: 'reject' } });
  assert.equal(deferCalls, 1);

  // allow 在后台模式下照常放行，不审计。
  verdict = 'allow';
  audited.length = 0;
  assert.deepEqual(await makeHandler(true)(params), { outcome: { outcome: 'selected', optionId: 'allow' } });
  assert.equal(audited.length, 0);

  // deny 照常拒绝；后台模式下也要在任务日志里留一行，否则排障只看到 agent 莫名被拒。
  // 这条日志必须说明「安全策略拒绝」，不能复用「后台无人审批」那句话——原因不同。
  verdict = 'deny';
  denied.length = 0;
  policyDenied.length = 0;
  assert.deepEqual(await makeHandler(true)(params), { outcome: { outcome: 'selected', optionId: 'reject' } });
  assert.equal(deferCalls, 1, 'deny 不经过 approval');
  assert.deepEqual(denied, [], '策略 deny 不属于「无人审批」');
  assert.deepEqual(policyDenied, ['bash'], '策略 deny 要写一条策略拒绝日志行');
});

test('7. 停止后迟到的 sessionId 回调不会改写已终结的行（CAS）', async () => {
  const { service, db } = makeService();
  let lateSession: ((sid: string) => void) | undefined;
  const started = await service.startAcpJob({
    botId: BOT,
    conversationId: CONV,
    agentId: 'fake-agent',
    label: 'late-session',
    cwd: fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-acp-cwd-')),
    promptHead: 'late session',
    timeoutSec: 600,
    notifyOnExit: false,
    run: async ({ signal, onSessionId }) => {
      lateSession = onSessionId;
      await new Promise<void>((resolve) => {
        signal.addEventListener('abort', () => resolve(), { once: true });
      });
      return { status: 'cancelled' };
    },
  });
  assert.equal(started.ok, true);
  if (!started.ok) return;

  const stopped = await service.stopJob({ id: started.job.id, botId: BOT, reason: '迟到回调测试' });
  assert.equal(stopped.ok, true);
  const before = db.getBackgroundJob(started.job.id)!.acpSessionId;
  lateSession?.('sess-arrived-after-stop');
  await new Promise((resolve) => setTimeout(resolve, 20));
  const after = db.getBackgroundJob(started.job.id)!.acpSessionId;
  assert.equal(after, before, '已终结的行不得被迟到的 sessionId 改写');
  assert.equal(db.getBackgroundJob(started.job.id)!.status, 'cancelled');
});

test('8. 运行中拿到 sessionId 立即写库并广播变更（不必等收尾）', async () => {
  const { service, db, changes } = makeService();
  let report: ((sid: string) => void) | undefined;
  const started = await service.startAcpJob({
    botId: BOT,
    conversationId: CONV,
    agentId: 'fake-agent',
    label: 'live-session',
    cwd: fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-acp-cwd-')),
    promptHead: 'live session',
    timeoutSec: 600,
    notifyOnExit: false,
    run: async ({ signal, onSessionId }) => {
      report = onSessionId;
      await new Promise<void>((resolve) => {
        signal.addEventListener('abort', () => resolve(), { once: true });
      });
      return { status: 'cancelled' };
    },
  });
  assert.equal(started.ok, true);
  if (!started.ok) return;
  const id = started.job.id;
  await waitFor(() => report !== undefined, 'onSessionId exposed');

  const before = changes.length;
  report?.('sess-live-1');
  assert.equal(db.getBackgroundJob(id)!.acpSessionId, 'sess-live-1', 'sessionId 必须立刻落库');
  assert.ok(changes.length > before, 'sessionId 到位后要广播一次变更供 UI 刷新');
  const live = changes[changes.length - 1]!;
  assert.ok(
    live.jobs.some((job) => job.id === id && job.acpSessionId === 'sess-live-1'),
    '广播的视图里必须已经带上新 sessionId',
  );
  assert.equal(db.getBackgroundJob(id)!.status, 'running', '此时任务仍在运行');
  await service.stopJob({ id, botId: BOT, reason: '收尾' });
});

test('6. 配额与 timeout / waitSec 参数校验', async () => {
  const { service, db } = makeService();
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-acp-cwd-'));
  const base = {
    botId: BOT,
    conversationId: CONV,
    agentId: 'fake-agent',
    label: 'x',
    cwd,
    promptHead: 'x',
    notifyOnExit: false,
    run: async () => ({ status: 'completed' as const }),
  };

  const badTimeout = await service.startAcpJob({ ...base, timeoutSec: 0 });
  assert.equal(badTimeout.ok, false);
  assert.equal(!badTimeout.ok && badTimeout.code, 'invalid_timeout');

  const badWait = await service.startAcpJob({ ...base, timeoutSec: 600, waitSec: 999 });
  assert.equal(badWait.ok, false);
  assert.equal(!badWait.ok && badWait.code, 'invalid_wait_sec');

  // 配额：占满当前对话的运行中额度后拒绝。
  const now = Date.now();
  for (let i = 0; i < MAX_RUNNING_BG_JOBS_PER_CONVERSATION; i += 1) {
    db.insertBackgroundJob({
      id: `bg_quota_${i}`,
      botId: BOT,
      conversationId: CONV,
      label: 'quota',
      command: 'sleep 1',
      envId: 'local',
      cwd,
      daemon: false,
      notifyOnExit: false,
      timeoutSec: 60,
      logPath: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-acp-quota-')), `${i}.log`),
      createdAt: now,
      startedAt: now,
    });
  }
  const quota = await service.startAcpJob({ ...base, timeoutSec: 600 });
  assert.equal(quota.ok, false);
  assert.equal(!quota.ok && quota.code, 'quota_exceeded');
});
