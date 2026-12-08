import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { ExecutionEnv } from '@earendil-works/pi-durable/env';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-bg-home-'));
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-bg-data-'));
process.env.HOME = home;
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const capturedPrompts: string[] = [];

const provider = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (chunk: Buffer) => chunks.push(chunk));
  req.on('end', () => {
    capturedPrompts.push(Buffer.concat(chunks).toString('utf8'));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const chunk = {
      id: `chunk-${Date.now()}`,
      object: 'chat.completion.chunk',
      created: 0,
      model: 'fake-1',
      choices: [{ index: 0, delta: { role: 'assistant', content: '后台命令已收到。' }, finish_reason: null }],
    };
    res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    res.write(`data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });
});

await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve));
const port = (provider.address() as { port: number }).port;
fs.mkdirSync(path.join(home, '.pi', 'agent'), { recursive: true });
fs.writeFileSync(
  path.join(home, '.pi', 'agent', 'models.json'),
  JSON.stringify({
    providers: {
      fake: {
        name: 'Fake',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        api: 'openai-completions',
        apiKey: 'test-key',
        models: [{ id: 'fake-1', name: 'Fake', contextWindow: 100000, maxTokens: 1024 }],
      },
    },
  }),
);

const { app, platform } = await import('../src/server.js');
const { AppThread } = await import('../src/domain/docs.js');
const { conversationIdOf } = await import('../src/domain/conversation-id.js');
const { setBotSecret } = await import('../src/domain/secrets.js');
const { createBackgroundJobsPlugin } = await import('../src/plugins/background-jobs.js');
const { createRemoteTools } = await import('../src/plugins/remote-tools.js');
const { createShellBashTool } = await import('../src/plugins/shell.js');
const { BackgroundJobService } = await import('../src/runtime/background-jobs.js');
const { BG_JOB_RETENTION_MS, readJobLogSlice } = await import('../src/runtime/background-jobs/index.js');
const { stopAllMessage } = await import('../src/runtime/work.js');

const ctx = BACKGROUND_CONTEXT;
const fakeModel = { provider: 'fake', modelId: 'fake-1' };

async function waitFor(predicate: () => boolean | Promise<boolean>, what: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function getServices() {
  return (platform as unknown as { services: import('../src/runtime/services.js').PluginServices }).services;
}

after(async () => {
  await platform.stop();
  provider.close();
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(data, { recursive: true, force: true });
});

test('bash background=true：立刻返回 jobId，流式脱敏写日志，结束后唤醒对话且渲染为 note', async () => {
  const bot = platform.store.createBot({ name: 'BgBot1', model: fakeModel });
  const dm = await platform.ensureDmThread(bot.id);
  const convId = String(dm.id);
  const secretVal = 'super-secret-token-99887766';
  setBotSecret({ botId: bot.id, name: 'MY_BG_SECRET', value: secretVal });

  const services = getServices();
  const bashTool = createShellBashTool(services);
  const execRes = await bashTool.execute(
    {
      command: 'printf "token=%s\\n" "$MY_BG_SECRET"; echo "bg-finished-ok"',
      background: true,
      label: '秘钥脱敏测试',
    },
    {
      conversationId: dm.id,
      env: { id: 'node:local', cwd: platform.ensureHome(bot.id) } as unknown as ExecutionEnv,
      snapshot: async () => ({ kind: 'dm', botId: bot.id }),
    } as never,
    ctx,
  );

  assert.equal((execRes as { isError?: boolean }).isError, undefined);
  const jobId = String((execRes as { details?: { backgroundJobId?: string } }).details?.backgroundJobId ?? '');
  assert.ok(jobId.startsWith('bg_'), `expected bg_ id, got ${jobId}`);

  await waitFor(() => {
    const row = platform.db.getBackgroundJob(jobId);
    return row?.status === 'completed' && row.notifiedAt !== null;
  }, 'background job completed and notified');

  const finished = platform.db.getBackgroundJob(jobId)!;
  assert.equal(finished.exitCode, 0);
  assert.ok(finished.tailPreview.includes('bg-finished-ok'));
  assert.equal(finished.tailPreview.includes(secretVal), false, 'tailPreview must redact bot secret');

  const logText = fs.readFileSync(finished.logPath, 'utf8');
  assert.ok(logText.includes('bg-finished-ok'));
  assert.equal(logText.includes(secretVal), false, 'disk log must redact bot secret');

  const transcript = await platform.transcript(convId, 50);
  const noteEntry = transcript.find((e) => e.kind === 'app.bg-job-done');
  assert.ok(noteEntry, 'expected app.bg-job-done entry in transcript');
  assert.equal(noteEntry.role, 'note');
  assert.ok(noteEntry.text.includes('秘钥脱敏测试'));
  assert.equal(noteEntry.text.includes(secretVal), false);

  await waitFor(
    () => capturedPrompts.some((body) => body.includes(jobId) && body.includes('bg_job_done')),
    'bg_job_done XML event delivered to model',
  );
  const wakePrompt = capturedPrompts.find((body) => body.includes(jobId) && body.includes('bg_job_done'));
  assert.ok(wakePrompt, 'expected bg_job_done XML event delivered to model');
  assert.equal(wakePrompt.includes(secretVal), false, 'wake prompt must not leak secret');
});

test('waitSec：快命令同步返回不唤醒，慢命令超时转后台后异步唤醒，调用方中止即杀进程', async () => {
  const bot = platform.store.createBot({ name: 'BgWaitBot', model: fakeModel });
  const dm = await platform.ensureDmThread(bot.id);
  const convId = String(dm.id);
  const services = getServices();

  // 1) Fast sync completion
  const fast = await services.startBackgroundJob!({
    botId: bot.id,
    conversationId: convId,
    command: 'echo "sync-fast-ok"',
    cwd: platform.ensureHome(bot.id),
    envId: 'local',
    waitSec: 5,
  });
  assert.equal(fast.ok, true);
  assert.equal(fast.mode, 'completed_sync');
  if (fast.ok && fast.mode === 'completed_sync') {
    assert.ok(fast.output.includes('sync-fast-ok'));
    assert.equal(fast.job.notifiedAt, null);
  }
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(
    (await platform.transcript(convId, 50)).some((e) => e.kind === 'app.bg-job-done'),
    false,
    'completed_sync must not submit completion wake',
  );

  // 2) Slow command transitions to background after waitSec
  const slow = await services.startBackgroundJob!({
    botId: bot.id,
    conversationId: convId,
    command: 'sleep 0.35 && echo "slow-after-wait"',
    label: '慢命令转后台',
    cwd: platform.ensureHome(bot.id),
    envId: 'local',
    waitSec: 0.08,
  });
  assert.equal(slow.ok, true);
  assert.equal(slow.mode, 'backgrounded');
  if (slow.ok && slow.mode === 'backgrounded') {
    await waitFor(() => {
      const row = platform.db.getBackgroundJob(slow.job.id);
      return row?.status === 'completed' && row.notifiedAt !== null;
    }, 'slow waitSec job completed and notified');
    const row = platform.db.getBackgroundJob(slow.job.id)!;
    assert.ok(row.tailPreview.includes('slow-after-wait'));
  }

  // 3) Caller abort during waitSec kills job without wake
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 70);
  const aborted = await services.startBackgroundJob!({
    botId: bot.id,
    conversationId: convId,
    command: 'sleep 10',
    label: '同步期中止测试',
    cwd: platform.ensureHome(bot.id),
    envId: 'local',
    waitSec: 5,
    callerSignal: ac.signal,
  });
  assert.equal(aborted.ok, true);
  assert.equal(aborted.mode, 'aborted');
  if (aborted.ok && aborted.mode === 'aborted' && aborted.job) {
    assert.equal(aborted.job.status, 'cancelled');
    assert.equal(aborted.job.notifiedAt, null);
  }
});

test('超时与 daemon 模式：超时杀进程组并唤醒；daemon 手动停止不唤醒，非零退出唤醒', async () => {
  const bot = platform.store.createBot({ name: 'BgDaemonBot', model: fakeModel });
  const dm = await platform.ensureDmThread(bot.id);
  const convId = String(dm.id);
  const services = getServices();

  // Timeout
  const timedOut = await services.startBackgroundJob!({
    botId: bot.id,
    conversationId: convId,
    command: 'sleep 10',
    label: '超时任务',
    cwd: platform.ensureHome(bot.id),
    envId: 'local',
    timeoutSec: 0.15,
  });
  assert.equal(timedOut.ok, true);
  if (timedOut.ok && timedOut.mode === 'backgrounded') {
    await waitFor(() => {
      const row = platform.db.getBackgroundJob(timedOut.job.id);
      return row?.status === 'timeout' && row.notifiedAt !== null;
    }, 'timeout job settled and notified');
  }

  // Daemon manual stop -> no wake
  const daemonStop = await services.startBackgroundJob!({
    botId: bot.id,
    conversationId: convId,
    command: 'sleep 10',
    label: '常驻服务停止',
    cwd: platform.ensureHome(bot.id),
    envId: 'local',
    daemon: true,
  });
  assert.equal(daemonStop.ok, true);
  if (daemonStop.ok && daemonStop.mode === 'backgrounded') {
    const stopped = await services.stopBackgroundJob!({ id: daemonStop.job.id, conversationId: convId });
    assert.equal(stopped.ok, true);
    await new Promise((r) => setTimeout(r, 80));
    const row = platform.db.getBackgroundJob(daemonStop.job.id)!;
    assert.equal(row.status, 'cancelled');
    assert.equal(row.notifiedAt, null);
  }

  // Daemon crash -> wakes
  const daemonCrash = await services.startBackgroundJob!({
    botId: bot.id,
    conversationId: convId,
    command: 'echo "fatal-crash" && exit 3',
    label: '常驻服务异常退出',
    cwd: platform.ensureHome(bot.id),
    envId: 'local',
    daemon: true,
  });
  assert.equal(daemonCrash.ok, true);
  if (daemonCrash.ok && daemonCrash.mode === 'backgrounded') {
    await waitFor(() => {
      const row = platform.db.getBackgroundJob(daemonCrash.job.id);
      return row?.status === 'failed' && row.notifiedAt !== null;
    }, 'daemon crash notified');
  }
});

test('bg_job_list / bg_job_logs / bg_job_stop 工具权限隔离、子会话限制与危险命令审批门禁', async () => {
  const bot = platform.store.createBot({ name: 'BgToolsBot', model: fakeModel });
  const dm = await platform.ensureDmThread(bot.id);
  const convId = String(dm.id);
  const services = getServices();

  // Security gate: dangerous command with background=true still asks under standard preset
  const decision = await platform.evaluateCall({
    botId: bot.id,
    conversationId: convId,
    tool: 'bash',
    args: { command: 'rm -rf /', background: true },
  });
  assert.equal(decision.decision, 'ask');
  assert.equal(decision.capability, 'shell.dangerous');

  // Routine/subagent refusal for non-daemon background bash, while daemon=true is permitted
  const bashTool = createShellBashTool(services);
  const refused = await bashTool.execute(
    { command: 'echo blocked', background: true },
    {
      conversationId: dm.id,
      env: { id: 'node:local', cwd: platform.ensureHome(bot.id) } as unknown as ExecutionEnv,
      snapshot: async () => ({ kind: 'task', botId: bot.id, taskId: 'sched:123' }),
    } as never,
    ctx,
  );
  assert.equal((refused as { isError?: boolean }).isError, true);

  // Start a running job and exercise bg_job_list / bg_job_logs / bg_job_stop
  const started = await services.startBackgroundJob!({
    botId: bot.id,
    conversationId: convId,
    command: 'echo "line-1"; echo "line-2"; echo "padding-beyond-redaction-holdback-window-abcdefghijklmnopqrstuvwxyz"; sleep 10',
    label: '工具管理测试',
    cwd: platform.ensureHome(bot.id),
    envId: 'local',
  });
  assert.equal(started.ok && started.mode === 'backgrounded', true);
  const jobId = started.ok && started.mode === 'backgrounded' ? started.job.id : '';

  await waitFor(
    () => {
      const row = platform.db.getBackgroundJob(jobId);
      return Boolean(row && fs.existsSync(row.logPath) && fs.readFileSync(row.logPath, 'utf8').includes('line-2'));
    },
    'log output written',
  );

  const plugin = createBackgroundJobsPlugin(services);
  const tools = new Map((plugin.tools ?? []).map((t) => [t.name, t]));
  const listTool = tools.get('bg_job_list')!;
  const logsTool = tools.get('bg_job_logs')!;
  const stopTool = tools.get('bg_job_stop')!;

  const listRes = await listTool.execute({ status: 'running' }, { conversationId: dm.id } as never, ctx);
  assert.ok(String((listRes as { output: { text: string }[] }).output[0]?.text).includes(jobId));

  const logsRes = await logsTool.execute({ jobId, tailLines: 10 }, { conversationId: dm.id } as never, ctx);
  assert.ok(String((logsRes as { output: { text: string }[] }).output[0]?.text).includes('line-2'));

  // Cross-conversation isolation
  const crossRes = await logsTool.execute({ jobId }, { conversationId: conversationIdOf('999999') } as never, ctx);
  assert.equal((crossRes as { isError?: boolean }).isError, true);

  const stopRes = await stopTool.execute({ jobId, reason: '测试终止' }, { conversationId: dm.id } as never, ctx);
  assert.equal((stopRes as { isError?: boolean }).isError, undefined);
  assert.equal(platform.db.getBackgroundJob(jobId)?.status, 'cancelled');
});

test('HTTP 接口、stopAllWork 与重启对账 reconcileOnBoot / stopAllOnShutdown', async () => {
  const bot = platform.store.createBot({ name: 'BgHttpBot', model: fakeModel });
  const dm = await platform.ensureDmThread(bot.id);
  const convId = String(dm.id);
  const services = getServices();

  // Start a long job
  const started = await services.startBackgroundJob!({
    botId: bot.id,
    conversationId: convId,
    command: 'echo "http-log-line"; sleep 10',
    label: 'HTTP与全部停止测试',
    cwd: platform.ensureHome(bot.id),
    envId: 'local',
  });
  assert.equal(started.ok && started.mode === 'backgrounded', true);
  const jobId = started.ok && started.mode === 'backgrounded' ? started.job.id : '';

  const listHttp = await app.request(`/api/threads/${convId}/bg-jobs`);
  assert.equal(listHttp.status, 200);
  const listJson = (await listHttp.json()) as { jobs: { id: string }[] };
  assert.ok(listJson.jobs.some((j) => j.id === jobId));

  const logsHttp = await app.request(`/api/threads/${convId}/bg-jobs/${jobId}/logs?tail=1`);
  assert.equal(logsHttp.status, 200);
  const logsJson = (await logsHttp.json()) as { job: { id: string } };
  assert.equal(logsJson.job.id, jobId);

  const missingLogsHttp = await app.request(`/api/threads/${convId}/bg-jobs/bg_missing/logs`);
  assert.equal(missingLogsHttp.status, 404);

  // StopAll preview & execution
  const preview = await platform.previewStopAll(bot.id, convId);
  assert.equal(preview.willStop.backgroundJobs?.length, 1);

  const stopAllRes = await platform.stopAllWork(bot.id, { conversationId: convId, reason: '一键停完' });
  assert.equal(stopAllRes.stopped.backgroundJobs?.length, 1);
  assert.equal(platform.db.getBackgroundJob(jobId)?.status, 'cancelled');
  assert.equal(
    stopAllMessage({ tasks: 0, subagents: 0, turn: false, truncated: false, backgroundJobs: 1 }),
    '已停止：1 个后台命令。定时任务没有停。',
  );

  // Stopping an already stopped job via HTTP returns 409
  const stopAgainHttp = await app.request(`/api/threads/${convId}/bg-jobs/${jobId}/stop`, { method: 'POST' });
  assert.equal(stopAgainHttp.status, 409);

  // Boot reconcile marks orphaned running row interrupted and wakes DM
  const orphanId = 'bg_orphan_1';
  const now = Date.now();
  platform.db.insertBackgroundJob({
    id: orphanId,
    botId: bot.id,
    conversationId: convId,
    label: '重启中断测试',
    command: 'sleep 999',
    envId: 'local',
    cwd: platform.ensureHome(bot.id),
    daemon: false,
    notifyOnExit: true,
    timeoutSec: 3600,
    logPath: path.join(data, 'bg-jobs', `${orphanId}.log`),
    createdAt: now - 5000,
    startedAt: now - 5000,
  });
  const repaired = await platform.backgroundJobs.reconcileOnBoot();
  assert.equal(repaired, 1);
  const orphanRow = platform.db.getBackgroundJob(orphanId)!;
  assert.equal(orphanRow.status, 'interrupted');
  assert.ok(orphanRow.notifiedAt !== null);

  // Standalone stopAllOnShutdown aborts without waking
  const standalone = new BackgroundJobService({
    db: platform.db,
    store: platform.store,
    environmentsPool: platform.environmentsPool,
    bgJobsDir: path.join(data, 'bg-jobs-standalone'),
    conversationById: async (cid) => await platform.harnessInstance.conversation(conversationIdOf(cid), ctx),
    subscribe: (cid) => platform.subscribe(cid),
    refreshBeforeDispatch: async () => {},
  });
  const sStarted = await standalone.startJob({
    botId: bot.id,
    conversationId: convId,
    command: 'sleep 10',
    label: '停机测试',
    cwd: platform.ensureHome(bot.id),
    envId: 'local',
  });
  assert.equal(sStarted.ok && sStarted.mode === 'backgrounded', true);
  const sId = sStarted.ok && sStarted.mode === 'backgrounded' ? sStarted.job.id : '';
  await standalone.stopAllOnShutdown();
  const sRow = platform.db.getBackgroundJob(sId)!;
  assert.equal(sRow.status, 'interrupted');
  assert.equal(sRow.notifiedAt, null);
});

test('UTF-8 跨块切片不乱码、日志初始化失败结构化返回、pruneFinished 清理过期行与文件', async () => {
  // 1. UTF-8 multi-byte boundary slicing (min maxBytes = 256)
  const logFile = path.join(data, 'utf8-slice-test.log');
  const repeated = 'A'.repeat(254) + '中文边界' + 'Z'.repeat(20);
  fs.writeFileSync(logFile, repeated, 'utf8');
  const firstSlice = readJobLogSlice(logFile, { offsetBytes: 0, maxBytes: 256 });
  assert.equal(firstSlice.content.includes('\uFFFD'), false);
  assert.equal(firstSlice.content, 'A'.repeat(254));
  const secondOffset = firstSlice.offsetBytes + Buffer.byteLength(firstSlice.content, 'utf8');
  const secondSlice = readJobLogSlice(logFile, { offsetBytes: secondOffset, maxBytes: 256 });
  assert.equal(secondSlice.content.includes('\uFFFD'), false);
  assert.equal(firstSlice.content + secondSlice.content, repeated);

  // 2. Log file open failure returns structured error instead of throwing
  const bot = platform.store.createBot({ name: 'BgEdgeBot', model: fakeModel });
  const dm = await platform.ensureDmThread(bot.id);
  const blockedDir = path.join(data, 'bg-jobs-file-blocker');
  fs.writeFileSync(blockedDir, 'not-a-directory');
  const badSvc = new BackgroundJobService({
    db: platform.db,
    store: platform.store,
    environmentsPool: platform.environmentsPool,
    bgJobsDir: blockedDir,
    conversationById: async (cid) => await platform.harnessInstance.conversation(conversationIdOf(cid), ctx),
    subscribe: (cid) => platform.subscribe(cid),
    refreshBeforeDispatch: async () => {},
  });
  const initFail = await badSvc.startJob({
    botId: bot.id,
    conversationId: String(dm.id),
    command: 'echo hi',
    cwd: platform.ensureHome(bot.id),
    envId: 'local',
  });
  assert.equal(initFail.ok, false);
  if (initFail.ok === false) {
    assert.equal(initFail.code, 'log_init_failed');
  }

  // 3. pruneFinished deletes expired finished rows and their log files, keeping recent ones
  const oldLog = path.join(data, 'bg-jobs', 'bg_old_prune.log');
  const freshLog = path.join(data, 'bg-jobs', 'bg_fresh_keep.log');
  fs.mkdirSync(path.dirname(oldLog), { recursive: true });
  fs.writeFileSync(oldLog, 'old');
  fs.writeFileSync(freshLog, 'fresh');
  const now = Date.now();
  platform.db.insertBackgroundJob({
    id: 'bg_old_prune',
    botId: bot.id,
    conversationId: String(dm.id),
    label: '过期任务',
    command: 'echo old',
    envId: 'local',
    cwd: platform.ensureHome(bot.id),
    daemon: false,
    notifyOnExit: true,
    timeoutSec: 60,
    logPath: oldLog,
    createdAt: now - BG_JOB_RETENTION_MS - 10_000,
    startedAt: now - BG_JOB_RETENTION_MS - 10_000,
  });
  platform.db.finishBackgroundJob('bg_old_prune', {
    status: 'completed',
    exitCode: 0,
    outputBytes: 3,
    tailPreview: 'old',
    error: '',
    finishedAt: now - BG_JOB_RETENTION_MS - 5_000,
  });
  platform.db.insertBackgroundJob({
    id: 'bg_fresh_keep',
    botId: bot.id,
    conversationId: String(dm.id),
    label: '近期任务',
    command: 'echo fresh',
    envId: 'local',
    cwd: platform.ensureHome(bot.id),
    daemon: false,
    notifyOnExit: true,
    timeoutSec: 60,
    logPath: freshLog,
    createdAt: now - 1000,
    startedAt: now - 1000,
  });
  platform.db.finishBackgroundJob('bg_fresh_keep', {
    status: 'completed',
    exitCode: 0,
    outputBytes: 5,
    tailPreview: 'fresh',
    error: '',
    finishedAt: now - 500,
  });

  const removedCount = platform.backgroundJobs.pruneFinished(now);
  assert.ok(removedCount >= 1);
  assert.equal(platform.db.getBackgroundJob('bg_old_prune'), undefined);
  assert.equal(fs.existsSync(oldLog), false);
  assert.ok(platform.db.getBackgroundJob('bg_fresh_keep'));
  assert.equal(fs.existsSync(freshLog), true);
});

test('notifyOnExit=false 不唤醒完成对话；StopAll 覆盖分身后台命令；remote_bash snapshot 失败阻断；删 Bot 停掉后台命令', async () => {
  const bot = platform.store.createBot({ name: 'BgScopeBot', model: fakeModel });
  const dm = await platform.ensureDmThread(bot.id);
  const dmId = String(dm.id);

  // 1. notifyOnExit=false (used by subagent/routine worker daemons) does not wake on failure
  const promptsBefore = capturedPrompts.length;
  const silentFailRes = await platform.backgroundJobs.startJob({
    botId: bot.id,
    conversationId: dmId,
    command: 'exit 2',
    label: '静默异常测试',
    cwd: platform.ensureHome(bot.id),
    envId: 'local',
    daemon: true,
    notifyOnExit: false,
  });
  assert.equal(silentFailRes.ok && silentFailRes.mode === 'backgrounded', true);
  const silentId = silentFailRes.ok && silentFailRes.mode === 'backgrounded' ? silentFailRes.job.id : '';
  await waitFor(() => platform.db.getBackgroundJob(silentId)?.status === 'failed', 'silent daemon fail');
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(capturedPrompts.length, promptsBefore);
  assert.equal(platform.db.getBackgroundJob(silentId)?.notifiedAt, null);

  // 2. StopAll includes and stops running background jobs inside subagent conversations
  const subCid = '999999';
  const runId = 'sa_bg_stop_test';
  platform.db.upsertSubagent({
    id: runId,
    botId: bot.id,
    parentConversationId: dmId,
    subagentConversationId: subCid,
    runtimeTaskId: null,
    continueOf: null,
    round: 1,
    title: '后台分身',
    spec: 'run background job',
    status: 'running',
    progress: '',
    result: '',
    error: '',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    completedAt: null,
  });
  const subJobRes = await platform.backgroundJobs.startJob({
    botId: bot.id,
    conversationId: subCid,
    command: 'sleep 30',
    label: '分身内常驻进程',
    cwd: platform.ensureHome(bot.id),
    envId: 'local',
    daemon: true,
    notifyOnExit: false,
  });
  assert.equal(subJobRes.ok && subJobRes.mode === 'backgrounded', true);
  const subJobId = subJobRes.ok && subJobRes.mode === 'backgrounded' ? subJobRes.job.id : '';

  const preview = await platform.previewStopAll(bot.id, dmId);
  assert.ok(preview.willStop.backgroundJobs?.some((j) => j.id === subJobId));

  const stoppedAll = await platform.stopAllWork(bot.id, { conversationId: dmId, reason: '测试停分身后台命令' });
  assert.ok(stoppedAll.stopped.backgroundJobs?.some((j) => j.id === subJobId));
  assert.equal(platform.db.getBackgroundJob(subJobId)?.status, 'cancelled');

  // 3. remote_bash fails closed when api.snapshot throws
  const envYaml = path.join(data, 'environments.yaml');
  fs.writeFileSync(
    envYaml,
    'dev-vps:\n  id: dev-vps\n  name: Dev VPS\n  host: 127.0.0.1\n  user: root\n  cwd: /tmp\n  enabled: true\n',
  );
  try {
    const { remoteBash } = createRemoteTools(getServices());
    const blockedRes = await remoteBash.execute(
      { machine: 'dev-vps', command: 'echo ok', background: true },
      {
        conversationId: dm.id,
        snapshot: async () => {
          throw new Error('snapshot unavailable');
        },
      } as unknown as Parameters<typeof remoteBash.execute>[1],
      ctx as unknown as Parameters<typeof remoteBash.execute>[2],
    );
    assert.equal(blockedRes.isError, true);
    assert.match(blockedRes.output[0]!.text, /拒绝启动后台命令/);
  } finally {
    fs.rmSync(envYaml, { force: true });
  }

  // 4. DELETE /api/bots/:id (default purgeConversations=0) stops running background jobs
  const delBot = platform.store.createBot({ name: 'BgDeleteBot', model: fakeModel });
  const delDm = await platform.ensureDmThread(delBot.id);
  const delJobRes = await platform.backgroundJobs.startJob({
    botId: delBot.id,
    conversationId: String(delDm.id),
    command: 'sleep 30',
    label: '删Bot停止测试',
    cwd: platform.ensureHome(delBot.id),
    envId: 'local',
  });
  assert.equal(delJobRes.ok && delJobRes.mode === 'backgrounded', true);
  const delJobId = delJobRes.ok && delJobRes.mode === 'backgrounded' ? delJobRes.job.id : '';

  const delResp = await app.request(`/api/bots/${delBot.id}`, { method: 'DELETE' });
  assert.equal(delResp.status, 200);
  await waitFor(() => platform.db.getBackgroundJob(delJobId)?.status === 'cancelled', 'job stopped on bot delete');
  assert.equal(platform.db.countRunningBackgroundJobs({ botId: delBot.id }), 0);
});
