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
// 本文件自带假厂商目录（见下方写入 $HOME/.pi/agent/models.json），显式钉住路径，
// 避免依赖跑测试机器的 ~/.pi/agent/models.json（models-hermetic 门禁要求）。
process.env.PI_MODELS_PATH = path.join(home, '.pi', 'agent', 'models.json');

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
const { NodeExecutionEnv } = await import('@earendil-works/pi-durable/env/node');
const { ExecutionError } = await import('@earendil-works/pi-durable/env');
const { conversationIdOf } = await import('../src/domain/conversation-id.js');
const { setBotSecret } = await import('../src/domain/secrets.js');
const { createBackgroundJobsPlugin } = await import('../src/plugins/background-jobs.js');
const { createRemoteTools } = await import('../src/plugins/remote-tools.js');
const { createShellBashTool } = await import('../src/plugins/shell.js');
const { BackgroundJobService } = await import('../src/runtime/background-jobs.js');
const { BG_JOB_RETENTION_MS, MAX_BG_JOB_LOG_BYTES, createJobLogWriter, readJobLogSlice, safeUnlinkJobLog } = await import('../src/runtime/background-jobs/index.js');
const { isProcessAlive, readProcessIdentity } = await import('../src/runtime/background-jobs/local-exec.js');
const { StopAll } = await import('../src/runtime/stop-all.js');
const { WorkService } = await import('../src/runtime/work.js');
const { stopAllMessage } = await import('../src/runtime/work.js');
const { AppThread } = await import('../src/domain/docs.js');
const { spawn } = await import('node:child_process');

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
  await waitFor(() => capturedPrompts.some((p) => p.includes(orphanId)), 'boot orphan wake rendered');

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

test('review fix #1 & #2: snapshot 缺失/抛错/返回空 fail-closed；daemon 单传进入后台且 notifyOnExit=false 不误报唤醒', async () => {
  const bot = platform.store.createBot({ name: 'FailClosedBot', model: fakeModel });
  const dm = await platform.ensureDmThread(bot.id);
  const homeDir = platform.ensureHome(bot.id);
  const envYaml = path.join(data, 'environments.yaml');
  fs.writeFileSync(
    envYaml,
    'dev-vps:\n  id: dev-vps\n  name: Dev VPS\n  host: 127.0.0.1\n  user: root\n  cwd: /tmp\n  enabled: true\n',
  );

  const pool = getServices().environmentsPool as unknown as {
    getRemoteExecutionEnv: (cfg: { id: string; cwd?: string }) => unknown;
  };
  const origGetRemote = pool.getRemoteExecutionEnv.bind(pool);
  let remoteExecCalls = 0;
  let lastRemoteSignal: AbortSignal | undefined;
  let capturedRemoteAbort = false;
  pool.getRemoteExecutionEnv = (cfg) => ({
    id: cfg.id,
    cwd: cfg.cwd ?? '/tmp',
    exec: async (_cmd: string, _opts: unknown, execCtx: { abortSignal?: AbortSignal }) => {
      remoteExecCalls += 1;
      lastRemoteSignal = execCtx?.abortSignal;
      await new Promise<void>((resolve) => {
        if (execCtx?.abortSignal?.aborted) {
          capturedRemoteAbort = true;
          resolve();
          return;
        }
        execCtx?.abortSignal?.addEventListener(
          'abort',
          () => {
            capturedRemoteAbort = true;
            resolve();
          },
          { once: true },
        );
      });
      return { ok: false, error: new ExecutionError('aborted', 'aborted') };
    },
  });

  try {
    const bashTool = createShellBashTool(getServices());
    const { remoteBash } = createRemoteTools(getServices());
    let localExecCalls = 0;
    const mockLocalEnv = {
      id: 'node:local',
      cwd: homeDir,
      exec: async () => {
        localExecCalls += 1;
        return { ok: true, value: { exitCode: 0 } };
      },
    } as unknown as ExecutionEnv;

    const badSnapshots: Array<{ name: string; snapshot?: unknown }> = [
      { name: 'missing function', snapshot: undefined },
      {
        name: 'throws',
        snapshot: async () => {
          throw new Error('boom');
        },
      },
      { name: 'returns null', snapshot: async () => null },
      { name: 'returns empty object', snapshot: async () => ({}) },
    ];

    for (const variant of badSnapshots) {
      const apiBase: Record<string, unknown> = { conversationId: dm.id, env: mockLocalEnv };
      if (variant.snapshot !== undefined) apiBase.snapshot = variant.snapshot;

      const bashBlocked = await bashTool.execute({ command: 'echo oops', background: true }, apiBase as never, ctx);
      assert.equal((bashBlocked as { isError?: boolean }).isError, true, `bash must fail closed (${variant.name})`);

      const bashDaemonBlocked = await bashTool.execute({ command: 'sleep 5', daemon: true }, apiBase as never, ctx);
      assert.equal((bashDaemonBlocked as { isError?: boolean }).isError, true, `bash daemon must fail closed (${variant.name})`);

      const remoteBlocked = await remoteBash.execute(
        { machine: 'dev-vps', command: 'echo oops', background: true },
        { conversationId: dm.id, ...(variant.snapshot !== undefined ? { snapshot: variant.snapshot } : {}) } as never,
        ctx as never,
      );
      assert.equal(remoteBlocked.isError, true, `remote_bash must fail closed (${variant.name})`);

      const remoteDaemonBlocked = await remoteBash.execute(
        { machine: 'dev-vps', command: 'sleep 5', daemon: true },
        { conversationId: dm.id, ...(variant.snapshot !== undefined ? { snapshot: variant.snapshot } : {}) } as never,
        ctx as never,
      );
      assert.equal(remoteDaemonBlocked.isError, true, `remote_bash daemon must fail closed (${variant.name})`);
    }
    assert.equal(localExecCalls, 0);
    assert.equal(remoteExecCalls, 0);

    // daemon: true alone (without background / waitSec) enters managed background on bash and remote_bash
    const bashDaemonRes = await bashTool.execute(
      { command: 'sleep 30', daemon: true, label: '单传 daemon 本地' },
      {
        conversationId: dm.id,
        env: { id: 'node:local', cwd: homeDir } as unknown as ExecutionEnv,
        snapshot: async () => ({ kind: 'dm', botId: bot.id }),
      } as never,
      ctx,
    );
    assert.equal((bashDaemonRes as { isError?: boolean }).isError, undefined);
    const bashDaemonId = String((bashDaemonRes as { details?: { backgroundJobId?: string } }).details?.backgroundJobId ?? '');
    assert.ok(bashDaemonId.startsWith('bg_'));
    assert.equal(platform.db.getBackgroundJob(bashDaemonId)?.daemon, true);
    assert.equal(platform.db.getBackgroundJob(bashDaemonId)?.notifyOnExit, true);
    await platform.backgroundJobs.stopJob({ id: bashDaemonId, botId: bot.id, silent: true });

    const remoteDaemonRes = await remoteBash.execute(
      { machine: 'dev-vps', command: 'sleep 30', daemon: true, label: '单传 daemon 远程' },
      {
        conversationId: dm.id,
        snapshot: async () => ({ kind: 'dm', botId: bot.id }),
      } as never,
      ctx as never,
    );
    assert.equal(remoteDaemonRes.isError, undefined);
    const remoteDaemonId = String((remoteDaemonRes as { details?: { backgroundJobId?: string } }).details?.backgroundJobId ?? '');
    assert.ok(remoteDaemonId.startsWith('bg_'));
    assert.equal(remoteExecCalls, 1);
    await platform.backgroundJobs.stopJob({ id: remoteDaemonId, botId: bot.id, silent: true });
    assert.ok(lastRemoteSignal && capturedRemoteAbort);

    // Subagent / routine session with notifyOnExit=false must NOT claim abnormal exit will wake
    const subCid = '771122';
    const subDaemonRes = await bashTool.execute(
      { command: 'sleep 20', daemon: true },
      {
        conversationId: Number(subCid),
        env: { id: 'node:local', cwd: homeDir } as unknown as ExecutionEnv,
        snapshot: async () => ({ kind: 'task', botId: bot.id, taskId: 'sa_quiet_hint' }),
      } as never,
      ctx,
    );
    assert.equal((subDaemonRes as { isError?: boolean }).isError, undefined);
    const subText = (subDaemonRes as { output: { text: string }[] }).output[0]!.text;
    assert.equal(subText.includes('异常退出'), false, `notifyOnExit=false hint must not promise wake on error: ${subText}`);
    assert.equal(subText.includes('唤醒'), false, `notifyOnExit=false hint must not promise wake: ${subText}`);
    const subJobId = String((subDaemonRes as { details?: { backgroundJobId?: string } }).details?.backgroundJobId ?? '');
    assert.equal(platform.db.getBackgroundJob(subJobId)?.notifyOnExit, false);
    await platform.backgroundJobs.stopJob({ id: subJobId, botId: bot.id, silent: true });

    // label without background / waitSec / daemon runs synchronously and creates no background job
    const beforeCount = platform.backgroundJobs.listJobs({ conversationId: String(dm.id), status: 'all' }).length;
    const syncChunks: string[] = [];
    const syncLabelRes = await bashTool.execute(
      { command: 'echo sync-only-label', label: '同步忽略标签' },
      {
        conversationId: dm.id,
        env: new NodeExecutionEnv({ cwd: homeDir }),
        output: (c: string) => syncChunks.push(c),
        retainedOutput: () => ({ text: syncChunks.join(''), truncated: false }),
        diagnostic: () => undefined,
        snapshot: async () => ({ kind: 'dm', botId: bot.id }),
      } as never,
      ctx,
    );
    assert.equal((syncLabelRes as { isError?: boolean }).isError, undefined);
    assert.equal((syncLabelRes as { details?: { backgroundJobId?: string } }).details?.backgroundJobId, undefined);
    const afterCount = platform.backgroundJobs.listJobs({ conversationId: String(dm.id), status: 'all' }).length;
    assert.equal(afterCount, beforeCount);
  } finally {
    pool.getRemoteExecutionEnv = origGetRemote;
    fs.rmSync(envYaml, { force: true });
  }
});

test('review fix #3: 工单允许非 daemon 且不自动唤醒；工单缺失/结单/缺 taskId 一律不投递', async () => {
  const bot = platform.store.createBot({ name: 'WorkOrderBgBot', model: fakeModel });
  const dm = await platform.ensureDmThread(bot.id);
  const homeDir = platform.ensureHome(bot.id);
  const bashTool = createShellBashTool(getServices());

  // Create real work-order conversation and active assignment row
  const woConv = await platform.harnessInstance.createConversation(
    {
      ownership: { kind: 'ownerless' },
      init: async (tx, cid) => {
        const doc = await tx.doc(AppThread, cid);
        doc.botId = bot.id;
        doc.kind = 'task';
        doc.title = '测试工单';
        doc.taskId = 'task_wo_bg_1';
      },
    },
    ctx,
  );
  const woCid = String(woConv.id);
  const woConvId = woConv.id;
  const now = Date.now();
  const upsertWoTasks = (status: 'running' | 'completed', updatedAt: number) =>
    platform.db.upsertTask({
      id: 'task_wo_bg_1',
      title: '测试工单',
      spec: 'run server',
      priority: 'normal',
      status,
      fromBotId: bot.id,
      fromConversationId: String(dm.id),
      toBotId: bot.id,
      conversationId: String(dm.id),
      taskConversationId: woCid,
      runtimeTaskId: null,
      depth: 1,
      progress: status === 'completed' ? '完成' : '执行中',
      result: status === 'completed' ? 'done' : '',
      error: '',
      createdAt: now,
      updatedAt,
      completedAt: status === 'completed' ? updatedAt : null,
    });
  upsertWoTasks('running', now);

  // 1. Work-order non-daemon background is allowed: notifyOnExit=false, no wake, hint says poll manually
  const promptsBefore = capturedPrompts.length;
  const woBgRes = await bashTool.execute(
    { command: 'echo wo-non-daemon-done', background: true, label: '工单非daemon' },
    {
      conversationId: woConvId,
      env: new NodeExecutionEnv({ cwd: homeDir }),
      snapshot: async () => ({ kind: 'task', botId: bot.id, taskId: 'task_wo_bg_1' }),
    } as never,
    ctx,
  );
  assert.equal((woBgRes as { isError?: boolean }).isError, undefined);
  const woBgText = (woBgRes as { output: { text: string }[] }).output[0]!.text;
  assert.ok(woBgText.includes('bg_job_list'), `hint must point at bg_job_list: ${woBgText}`);
  assert.ok(woBgText.includes('bg_job_logs'), `hint must point at bg_job_logs: ${woBgText}`);
  assert.equal(woBgText.includes('唤醒'), false, `work-order non-daemon hint must not promise wake: ${woBgText}`);
  assert.equal(
    woBgText.includes('结束本轮等待通知'),
    false,
    `work-order non-daemon hint must not tell the model to end the turn and wait: ${woBgText}`,
  );
  const woBgId = String((woBgRes as { details?: { backgroundJobId?: string } }).details?.backgroundJobId ?? '');
  assert.ok(woBgId.startsWith('bg_'));
  assert.equal(platform.db.getBackgroundJob(woBgId)?.notifyOnExit, false);
  await waitFor(() => platform.db.getBackgroundJob(woBgId)?.status === 'completed', 'work-order non-daemon job completed');
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(platform.db.getBackgroundJob(woBgId)?.notifiedAt, null);
  assert.equal(capturedPrompts.length, promptsBefore);

  // waitSec is allowed too: a fast command returns synchronously without leaving a background job
  const woWaitRes = await bashTool.execute(
    { command: 'echo wo-wait-sync', waitSec: 2, label: '工单waitSec' },
    {
      conversationId: woConvId,
      env: new NodeExecutionEnv({ cwd: homeDir }),
      snapshot: async () => ({ kind: 'task', botId: bot.id, taskId: 'task_wo_bg_1' }),
    } as never,
    ctx,
  );
  assert.equal((woWaitRes as { isError?: boolean }).isError, undefined);
  assert.ok((woWaitRes as { output: { text: string }[] }).output[0]!.text.includes('wo-wait-sync'));
  assert.equal((woWaitRes as { details?: { backgroundJobId?: string } }).details?.backgroundJobId, undefined);

  // 2. Subagent / routine non-daemon is still refused
  const subRefused = await bashTool.execute(
    { command: 'echo nope', background: true },
    {
      conversationId: '771123',
      snapshot: async () => ({ kind: 'task', botId: bot.id, taskId: 'sa_never_bg' }),
    } as never,
    ctx,
  );
  assert.equal((subRefused as { isError?: boolean }).isError, true);
  const routineRefused = await bashTool.execute(
    { command: 'echo nope', background: true },
    {
      conversationId: '771124',
      snapshot: async () => ({ kind: 'task', botId: bot.id, taskId: 'sched:run:never_bg' }),
    } as never,
    ctx,
  );
  assert.equal((routineRefused as { isError?: boolean }).isError, true);

  // 3. task kind without taskId cannot be classified -> refuse every managed background mode
  for (const args of [
    { command: 'sleep 5', background: true },
    { command: 'sleep 5', waitSec: 1 },
    { command: 'sleep 5', daemon: true },
  ]) {
    const refused = await bashTool.execute(
      args,
      {
        conversationId: '771125',
        snapshot: async () => ({ kind: 'task', botId: bot.id }),
      } as never,
      ctx,
    );
    assert.equal(
      (refused as { isError?: boolean }).isError,
      true,
      `task thread without taskId must be refused: ${JSON.stringify(args)}`,
    );
  }

  // 4. Defense-in-depth: even if a non-daemon job row exists on a work-order conversation, deliverCompletion skips it
  const legacyNonDaemonId = 'bg_wo_nondaemon';
  platform.db.insertBackgroundJob({
    id: legacyNonDaemonId,
    botId: bot.id,
    conversationId: woCid,
    label: '工单非daemon防线',
    command: 'echo done',
    envId: 'local',
    cwd: homeDir,
    daemon: false,
    notifyOnExit: true,
    timeoutSec: 60,
    logPath: path.join(data, 'bg-jobs', `${legacyNonDaemonId}.log`),
    createdAt: now,
    startedAt: now,
  });
  platform.db.finishBackgroundJob(legacyNonDaemonId, {
    status: 'completed',
    exitCode: 0,
    outputBytes: 0,
    tailPreview: '',
    error: '',
    finishedAt: now + 100,
  });
  await platform.backgroundJobs.deliverCompletion(platform.db.getBackgroundJob(legacyNonDaemonId)!);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(platform.db.getBackgroundJob(legacyNonDaemonId)?.notifiedAt, null);
  assert.equal(capturedPrompts.length, promptsBefore);

  // 5. Work-order daemon: active work-order keeps notifyOnExit=true and does NOT wake on exit 0
  const promptsBeforeDaemon = capturedPrompts.length;
  const woDaemonRes = await bashTool.execute(
    { command: 'echo wo-daemon-ok', daemon: true },
    {
      conversationId: woConvId,
      env: new NodeExecutionEnv({ cwd: homeDir }),
      snapshot: async () => ({ kind: 'task', botId: bot.id, taskId: 'task_wo_bg_1' }),
    } as never,
    ctx,
  );
  assert.equal((woDaemonRes as { isError?: boolean }).isError, undefined);
  const woDaemonId = String((woDaemonRes as { details?: { backgroundJobId?: string } }).details?.backgroundJobId ?? '');
  assert.ok(woDaemonId.startsWith('bg_'));
  assert.equal(platform.db.getBackgroundJob(woDaemonId)?.notifyOnExit, true);
  await waitFor(() => platform.db.getBackgroundJob(woDaemonId)?.status === 'completed', 'work-order daemon exited 0');
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(platform.db.getBackgroundJob(woDaemonId)?.notifiedAt, null);
  assert.equal(capturedPrompts.length, promptsBeforeDaemon);

  // 6. Active work-order daemon failure still wakes (positive control for the fail-closed gate)
  const activeFailId = 'bg_wo_active_fail';
  platform.db.insertBackgroundJob({
    id: activeFailId,
    botId: bot.id,
    conversationId: woCid,
    label: '工单执行中崩掉的daemon',
    command: 'exit 1',
    envId: 'local',
    cwd: homeDir,
    daemon: true,
    notifyOnExit: true,
    timeoutSec: 60,
    logPath: path.join(data, 'bg-jobs', `${activeFailId}.log`),
    createdAt: now,
    startedAt: now,
  });
  platform.db.finishBackgroundJob(activeFailId, {
    status: 'failed',
    exitCode: 1,
    outputBytes: 0,
    tailPreview: '',
    error: '退出码 1',
    finishedAt: now + 150,
  });
  await platform.backgroundJobs.deliverCompletion(platform.db.getBackgroundJob(activeFailId)!);
  await waitFor(() => platform.db.getBackgroundJob(activeFailId)?.notifiedAt !== null, 'active work-order daemon failure wakes');

  // 7. Re-check after refreshBeforeDispatch: work-order ending mid-dispatch blocks delivery
  const racingSvc = new BackgroundJobService({
    db: platform.db,
    store: platform.store,
    environmentsPool: platform.environmentsPool,
    conversationById: async (cid) => await platform.harnessInstance.conversation(conversationIdOf(cid), ctx),
    snapshotThread: async () => ({ kind: 'task', taskId: 'task_wo_bg_1' }),
    subscribe: (cid) => platform.subscribe(cid),
    refreshBeforeDispatch: async () => {
      upsertWoTasks('completed', now + 250);
    },
  });
  const raceFailId = 'bg_wo_race_end';
  platform.db.insertBackgroundJob({
    id: raceFailId,
    botId: bot.id,
    conversationId: woCid,
    label: '刷新期间结单的daemon',
    command: 'exit 1',
    envId: 'local',
    cwd: homeDir,
    daemon: true,
    notifyOnExit: true,
    timeoutSec: 60,
    logPath: path.join(data, 'bg-jobs', `${raceFailId}.log`),
    createdAt: now,
    startedAt: now,
  });
  platform.db.finishBackgroundJob(raceFailId, {
    status: 'failed',
    exitCode: 1,
    outputBytes: 0,
    tailPreview: '',
    error: '退出码 1',
    finishedAt: now + 260,
  });
  const promptsBeforeRace = capturedPrompts.length;
  await racingSvc.deliverCompletion(platform.db.getBackgroundJob(raceFailId)!);
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(platform.db.getBackgroundJob(raceFailId)?.notifiedAt, null);
  assert.equal(capturedPrompts.length, promptsBeforeRace);

  // 8. Task thread whose work-item row is missing must not be woken (fail-closed)
  const missingConv = await platform.harnessInstance.createConversation(
    {
      ownership: { kind: 'ownerless' },
      init: async (tx, cid) => {
        const doc = await tx.doc(AppThread, cid);
        doc.botId = bot.id;
        doc.kind = 'task';
        doc.title = '无工单记录';
        doc.taskId = 'task_wo_bg_missing';
      },
    },
    ctx,
  );
  const missingFailId = 'bg_wo_missing_row';
  platform.db.insertBackgroundJob({
    id: missingFailId,
    botId: bot.id,
    conversationId: String(missingConv.id),
    label: '工单记录缺失',
    command: 'exit 1',
    envId: 'local',
    cwd: homeDir,
    daemon: true,
    notifyOnExit: true,
    timeoutSec: 60,
    logPath: path.join(data, 'bg-jobs', `${missingFailId}.log`),
    createdAt: now,
    startedAt: now,
  });
  platform.db.finishBackgroundJob(missingFailId, {
    status: 'failed',
    exitCode: 1,
    outputBytes: 0,
    tailPreview: '',
    error: '退出码 1',
    finishedAt: now + 300,
  });
  const promptsBeforeMissing = capturedPrompts.length;
  await platform.backgroundJobs.deliverCompletion(platform.db.getBackgroundJob(missingFailId)!);
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(platform.db.getBackgroundJob(missingFailId)?.notifiedAt, null);
  assert.equal(capturedPrompts.length, promptsBeforeMissing);

  // 9. Work-order completed: a later daemon failure is never sent back
  upsertWoTasks('completed', now + 350);
  const lateFailId = 'bg_wo_late_fail';
  platform.db.insertBackgroundJob({
    id: lateFailId,
    botId: bot.id,
    conversationId: woCid,
    label: '结单后崩掉的daemon',
    command: 'exit 1',
    envId: 'local',
    cwd: homeDir,
    daemon: true,
    notifyOnExit: true,
    timeoutSec: 60,
    logPath: path.join(data, 'bg-jobs', `${lateFailId}.log`),
    createdAt: now,
    startedAt: now,
  });
  platform.db.finishBackgroundJob(lateFailId, {
    status: 'failed',
    exitCode: 1,
    outputBytes: 0,
    tailPreview: '',
    error: '退出码 1',
    finishedAt: now + 400,
  });
  const promptsBeforeLate = capturedPrompts.length;
  await platform.backgroundJobs.deliverCompletion(platform.db.getBackgroundJob(lateFailId)!);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(platform.db.getBackgroundJob(lateFailId)?.notifiedAt, null);
  assert.equal(capturedPrompts.length, promptsBeforeLate);
});

test('review fix #4: 全部停止停掉已结束分身/工单遗留 daemon 且先于队列回放；单独取消工单/分身停其后台命令', async () => {
  const bot = platform.store.createBot({ name: 'StopAllBgOrphanBot', model: fakeModel });
  const dm = await platform.ensureDmThread(bot.id);
  const dmId = String(dm.id);
  const homeDir = platform.ensureHome(bot.id);
  const now = Date.now();

  // Finished subagent & finished work-order that left daemon jobs running
  const finishedSubCid = '880011';
  const finishedWoCid = '880022';
  platform.db.upsertSubagent({
    id: 'sa_done_orphan_daemon',
    botId: bot.id,
    parentConversationId: dmId,
    subagentConversationId: finishedSubCid,
    runtimeTaskId: null,
    continueOf: null,
    round: 1,
    title: '已结束分身',
    spec: 'start daemon',
    status: 'completed',
    progress: '完成',
    result: 'ok',
    error: '',
    createdAt: now,
    updatedAt: now,
    completedAt: now,
  });
  platform.db.upsertTask({
    id: 'task_done_orphan_daemon',
    title: '已结束工单',
    spec: 'start daemon',
    priority: 'normal',
    status: 'completed',
    fromBotId: bot.id,
    fromConversationId: dmId,
    toBotId: bot.id,
    conversationId: dmId,
    taskConversationId: finishedWoCid,
    runtimeTaskId: null,
    depth: 1,
    progress: '完成',
    result: 'ok',
    error: '',
    createdAt: now,
    updatedAt: now,
    completedAt: now,
  });

  const subDaemonRes = await platform.backgroundJobs.startJob({
    botId: bot.id,
    conversationId: finishedSubCid,
    command: 'sleep 30',
    label: '已结束分身遗留daemon',
    cwd: homeDir,
    envId: 'local',
    daemon: true,
    notifyOnExit: false,
  });
  const woDaemonRes = await platform.backgroundJobs.startJob({
    botId: bot.id,
    conversationId: finishedWoCid,
    command: 'sleep 30',
    label: '已结束工单遗留daemon',
    cwd: homeDir,
    envId: 'local',
    daemon: true,
    notifyOnExit: true,
  });
  assert.equal(subDaemonRes.ok && subDaemonRes.mode === 'backgrounded', true);
  assert.equal(woDaemonRes.ok && woDaemonRes.mode === 'backgrounded', true);
  const subDaemonId = subDaemonRes.ok && subDaemonRes.mode === 'backgrounded' ? subDaemonRes.job.id : '';
  const woDaemonId = woDaemonRes.ok && woDaemonRes.mode === 'backgrounded' ? woDaemonRes.job.id : '';

  const preview = await platform.previewStopAll(bot.id, dmId);
  assert.ok(preview.willStop.backgroundJobs?.some((j) => j.id === subDaemonId));
  assert.ok(preview.willStop.backgroundJobs?.some((j) => j.id === woDaemonId));

  // Verify ordering: StopAll MUST stop bot background jobs BEFORE requeueWithdrawn replays user messages
  const dmFastCancelRes = await platform.backgroundJobs.startJob({
    botId: bot.id,
    conversationId: dmId,
    command: 'sleep 30',
    label: '队列顺序校验任务',
    cwd: homeDir,
    envId: 'local',
    daemon: false,
    notifyOnExit: true,
  });
  assert.equal(dmFastCancelRes.ok && dmFastCancelRes.mode === 'backgrounded', true);
  const dmJobId = dmFastCancelRes.ok && dmFastCancelRes.mode === 'backgrounded' ? dmFastCancelRes.job.id : '';

  const timeline: string[] = [];
  let statusAtRequeue: string | undefined;
  const fakeWork = new WorkService({
    db: platform.db,
    store: platform.store,
    events: platform.events,
    models: platform.models,
    threads: platform.threads,
    harness: () => platform.harnessInstance,
    workTask: () => ({}) as never,
    whoIs: (cid) => platform.whoIs(cid),
    ensureDmThread: (bId) => platform.ensureDmThread(bId),
    refreshBeforeDispatch: async () => {},
    noteActivity: () => {},
    stopBackgroundJobsForConversation: async (cid, reason) =>
      (await platform.backgroundJobs.stopForConversation(cid, reason)).map((j) => ({
        id: j.id,
        label: j.label,
        command: j.command,
        envId: j.envId,
        status: 'cancelled' as const,
      })),
  });
  const orderedStopAll = new StopAll({
    db: platform.db,
    work: fakeWork,
    harness: () => platform.harnessInstance,
    liveState: (cid) => platform.liveState(cid),
    releaseApprovals: () => {},
    listRunningBackgroundJobsForConversation: (cid) =>
      platform.backgroundJobs.listJobs({ conversationId: cid, status: 'running', limit: 100 }).map((j) => ({
        id: j.id,
        label: j.label,
        command: j.command,
        envId: j.envId,
        status: 'running' as const,
      })),
    stopBackgroundJobsForConversation: async (cid, reason) => {
      timeline.push(`stop_bg:${cid}`);
      return (await platform.backgroundJobs.stopForConversation(cid, reason)).map((j) => ({
        id: j.id,
        label: j.label,
        command: j.command,
        envId: j.envId,
        status: 'cancelled' as const,
      }));
    },
    conversations: {
      abortWithQueueRecovery: async () => ({ interrupted: [], withdrawn: [{ id: 1, text: 'hello' } as never] }),
      requeueWithdrawn: async (_conv, _withdrawn, _ctx, progress) => {
        timeline.push('requeue');
        statusAtRequeue = platform.db.getBackgroundJob(dmJobId)?.status;
        progress.requeuedUserMessages = 1;
      },
      noteInterruptedHandoffs: async () => {},
      runWithRecovery: async (_cid, fn) => await fn(),
      writeSystemNote: async () => {},
      queuedUserMessageCount: async () => 0,
    } as never,
  });

  const stopRes = await orderedStopAll.stopAllWork(bot.id, { conversationId: dmId, reason: '测试停遗留daemon与顺序' });
  assert.ok(timeline.length >= 2, 'stop-all must stop background jobs before replaying the queue');
  assert.ok(timeline.slice(0, -1).every((entry) => entry.startsWith('stop_bg:')), timeline.join(','));
  assert.equal(timeline.at(-1), 'requeue');
  assert.equal(statusAtRequeue, 'cancelled', 'background job must already be cancelled before requeueWithdrawn');
  assert.ok(stopRes.stopped.backgroundJobs?.some((j) => j.id === subDaemonId));
  assert.ok(stopRes.stopped.backgroundJobs?.some((j) => j.id === woDaemonId));
  assert.ok(stopRes.stopped.backgroundJobs?.some((j) => j.id === dmJobId));
  assert.equal(platform.db.getBackgroundJob(subDaemonId)?.status, 'cancelled');
  assert.equal(platform.db.getBackgroundJob(woDaemonId)?.status, 'cancelled');
  assert.equal(platform.db.getBackgroundJob(dmJobId)?.status, 'cancelled');

  // Standalone cancelTask & cancelSubagent also stop background jobs running inside their sessions
  const activeTaskConv = await platform.harnessInstance.createConversation(
    {
      ownership: { kind: 'ownerless' },
      init: async (tx, cid) => {
        const doc = await tx.doc(AppThread, cid);
        doc.botId = bot.id;
        doc.kind = 'task';
        doc.title = '单停工单';
        doc.taskId = 'task_single_bg';
      },
    },
    ctx,
  );
  const activeTaskCid = String(activeTaskConv.id);
  platform.db.upsertTask({
    id: 'task_single_bg',
    title: '单停工单',
    spec: 'work',
    priority: 'normal',
    status: 'running',
    fromBotId: bot.id,
    fromConversationId: dmId,
    toBotId: bot.id,
    conversationId: dmId,
    taskConversationId: activeTaskCid,
    runtimeTaskId: null,
    depth: 1,
    progress: '执行中',
    result: '',
    error: '',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    completedAt: null,
  });
  const taskBgRes = await platform.backgroundJobs.startJob({
    botId: bot.id,
    conversationId: activeTaskCid,
    command: 'sleep 30',
    label: '工单内daemon',
    cwd: homeDir,
    envId: 'local',
    daemon: true,
  });
  assert.equal(taskBgRes.ok && taskBgRes.mode === 'backgrounded', true);
  const taskBgId = taskBgRes.ok && taskBgRes.mode === 'backgrounded' ? taskBgRes.job.id : '';
  const cancelTaskOut = await platform.cancelTask({ taskId: 'task_single_bg', reason: '取消单工单', fromBotId: bot.id });
  assert.equal(cancelTaskOut.ok, true);
  assert.equal(platform.db.getBackgroundJob(taskBgId)?.status, 'cancelled');

  const activeSubCid = '880044';
  platform.db.upsertSubagent({
    id: 'sa_single_bg',
    botId: bot.id,
    parentConversationId: dmId,
    subagentConversationId: activeSubCid,
    runtimeTaskId: null,
    continueOf: null,
    round: 1,
    title: '单停分身',
    spec: 'work',
    status: 'running',
    progress: '执行中',
    result: '',
    error: '',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    completedAt: null,
  });
  const subBgRes = await platform.backgroundJobs.startJob({
    botId: bot.id,
    conversationId: activeSubCid,
    command: 'sleep 30',
    label: '分身内daemon',
    cwd: homeDir,
    envId: 'local',
    daemon: true,
    notifyOnExit: false,
  });
  assert.equal(subBgRes.ok && subBgRes.mode === 'backgrounded', true);
  const subBgId = subBgRes.ok && subBgRes.mode === 'backgrounded' ? subBgRes.job.id : '';
  const cancelSubOut = await platform.cancelSubagent({ runId: 'sa_single_bg', reason: '取消单分身', fromBotId: bot.id });
  assert.equal(cancelSubOut.ok, true);
  assert.equal(platform.db.getBackgroundJob(subBgId)?.status, 'cancelled');
});

test('review fix #5 & #6: waitSec 短输出在密钥加载下保留；启动对账先杀孤儿 pid 排除新激活任务；远程断连标 interrupted', async () => {
  const bot = platform.store.createBot({ name: 'WaitSecBootBot', model: fakeModel });
  const dm = await platform.ensureDmThread(bot.id);
  const homeDir = platform.ensureHome(bot.id);
  setBotSecret({ botId: bot.id, name: 'LONG_BOT_SECRET', value: 'sk-long-secret-holdback-test-0123456789ABCDEF' });

  // 1. Short output printed before sleep MUST appear in tool result and tailPreview when waitSec expires
  const bashTool = createShellBashTool(getServices());
  const shortWaitRes = await bashTool.execute(
    {
      command: 'printf "WAITSEC_SHORT_LINE\n"; sleep 15',
      waitSec: 1,
    },
    {
      conversationId: dm.id,
      env: new NodeExecutionEnv({ cwd: homeDir }),
      snapshot: async () => ({ kind: 'dm', botId: bot.id }),
    } as never,
    ctx,
  );
  assert.equal((shortWaitRes as { isError?: boolean }).isError, undefined);
  const waitText = (shortWaitRes as { output: { text: string }[] }).output[0]!.text;
  const waitJobId = String((shortWaitRes as { details?: { backgroundJobId?: string } }).details?.backgroundJobId ?? '');
  assert.ok(waitText.includes('WAITSEC_SHORT_LINE'), `tool output missed short output: ${waitText}`);
  assert.ok(platform.db.getBackgroundJob(waitJobId)?.tailPreview.includes('WAITSEC_SHORT_LINE'));
  await platform.backgroundJobs.stopJob({ id: waitJobId, botId: bot.id, silent: true });

  // 2. Local background job persists PID; reconcileStaleOnBoot kills live orphan PID BEFORE marking interrupted
  //    AND leaves jobs already active in the new boot untouched.
  const preBootSvc = new BackgroundJobService({
    db: platform.db,
    store: platform.store,
    environmentsPool: platform.environmentsPool,
    bgJobsDir: path.join(data, 'bg-jobs-pid-reconcile'),
    conversationById: async (cid) => await platform.harnessInstance.conversation(conversationIdOf(cid), ctx),
    subscribe: (cid) => platform.subscribe(cid),
    refreshBeforeDispatch: async () => {},
  });
  const pidCheckStarted = await preBootSvc.startJob({
    botId: bot.id,
    conversationId: String(dm.id),
    command: 'sleep 30',
    label: '校验本地 pid 落库',
    cwd: homeDir,
    envId: 'local',
    daemon: true,
    notifyOnExit: false,
  });
  assert.equal(pidCheckStarted.ok && pidCheckStarted.mode === 'backgrounded', true);
  const pidCheckId = pidCheckStarted.ok && pidCheckStarted.mode === 'backgrounded' ? pidCheckStarted.job.id : '';
  await waitFor(() => {
    const pid = platform.db.getBackgroundJob(pidCheckId)?.pid;
    return typeof pid === 'number' && pid > 1;
  }, 'local pid recorded');
  const trackedPid = platform.db.getBackgroundJob(pidCheckId)!.pid!;
  assert.equal(isProcessAlive(trackedPid), true);
  await preBootSvc.stopAllOnShutdown();

  // Simulate a prior process that suffered SIGKILL: spawn a detached orphan process outside any in-process service handle
  const orphanProc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    detached: true,
    stdio: 'ignore',
  });
  orphanProc.unref();
  const orphanPid = orphanProc.pid!;
  const orphanIdentity = readProcessIdentity(orphanPid);
  assert.ok(orphanIdentity, 'test must be able to record the orphan process identity');
  const orphanId = 'bg_sigkill_orphan_pid';
  platform.db.insertBackgroundJob({
    id: orphanId,
    botId: bot.id,
    conversationId: String(dm.id),
    label: '强杀残留进程组',
    command: 'node sleep',
    envId: 'local',
    cwd: homeDir,
    daemon: true,
    notifyOnExit: false,
    timeoutSec: 3600,
    pid: orphanPid,
    pidIdentity: orphanIdentity,
    logPath: path.join(data, 'bg-jobs-pid-reconcile', `${orphanId}.log`),
    createdAt: Date.now() - 5000,
    startedAt: Date.now() - 5000,
  });
  assert.equal(isProcessAlive(orphanPid), true);
  const newBootSvc = new BackgroundJobService({
    db: platform.db,
    store: platform.store,
    environmentsPool: platform.environmentsPool,
    bgJobsDir: path.join(data, 'bg-jobs-pid-reconcile'),
    conversationById: async (cid) => await platform.harnessInstance.conversation(conversationIdOf(cid), ctx),
    subscribe: (cid) => platform.subscribe(cid),
    refreshBeforeDispatch: async () => {},
  });
  const activeInNewBoot = await newBootSvc.startJob({
    botId: bot.id,
    conversationId: String(dm.id),
    command: 'sleep 20',
    label: '本次启动新跑任务',
    cwd: homeDir,
    envId: 'local',
    daemon: true,
    notifyOnExit: false,
  });
  assert.equal(activeInNewBoot.ok && activeInNewBoot.mode === 'backgrounded', true);
  const activeNewId = activeInNewBoot.ok && activeInNewBoot.mode === 'backgrounded' ? activeInNewBoot.job.id : '';

  const staleInterrupted = await newBootSvc.reconcileStaleOnBoot();
  assert.ok(staleInterrupted.some((j) => j.id === orphanId));
  assert.equal(staleInterrupted.some((j) => j.id === activeNewId), false, 'must not mark new boot job interrupted');
  assert.equal(isProcessAlive(orphanPid), false, 'orphan OS process must be killed by boot reconciliation');
  assert.equal(platform.db.getBackgroundJob(orphanId)?.status, 'interrupted');
  assert.equal(platform.db.getBackgroundJob(activeNewId)?.status, 'running');
  await newBootSvc.stopAllOnShutdown();

  // 3. Remote connection lost marks job interrupted rather than failed
  const remoteLostSvc = new BackgroundJobService({
    db: platform.db,
    store: platform.store,
    environmentsPool: platform.environmentsPool,
    bgJobsDir: path.join(data, 'bg-jobs-remote-lost'),
    conversationById: async (cid) => await platform.harnessInstance.conversation(conversationIdOf(cid), ctx),
    subscribe: (cid) => platform.subscribe(cid),
    refreshBeforeDispatch: async () => {},
    envFactory: ({ envId, cwd }) =>
      ({
        id: envId,
        cwd,
        exec: async () => ({
          ok: false,
          error: new ExecutionError('unknown', 'pi-env connection lost (ECONNRESET)'),
        }),
      }) as unknown as ExecutionEnv,
  });
  const lostRes = await remoteLostSvc.startJob({
    botId: bot.id,
    conversationId: String(dm.id),
    command: 'tail -f /var/log/app.log',
    label: '远程断连测试',
    cwd: '/tmp',
    envId: 'mock-vps',
    isRemoteTool: true,
    daemon: false,
    notifyOnExit: false,
  });
  assert.equal(lostRes.ok && lostRes.mode === 'backgrounded', true);
  const lostId = lostRes.ok && lostRes.mode === 'backgrounded' ? lostRes.job.id : '';
  await waitFor(() => platform.db.getBackgroundJob(lostId)?.status === 'interrupted', 'remote connection loss interrupted');
  assert.match(platform.db.getBackgroundJob(lostId)?.error ?? '', /远程连接已断开/);
  await remoteLostSvc.stopAllOnShutdown();
});

test('review fix #8: 20MB 日志上限后仍可读到真实尾部，bg-jobs 权限 0o700，路径越界拦截', async () => {
  const bot = platform.store.createBot({ name: 'LogCapPathBot', model: fakeModel });
  const dm = await platform.ensureDmThread(bot.id);
  const convId = String(dm.id);

  // 1. bg-jobs dir permissions (0o700 on POSIX) & containment checks
  const isolatedBgDir = path.join(data, 'bg-jobs-perm-check');
  const outsideFile = path.join(data, 'outside-secret.log');
  fs.writeFileSync(outsideFile, 'DO_NOT_TOUCH');

  assert.throws(
    () => createJobLogWriter(outsideFile, [], { rootDir: isolatedBgDir }),
    /outside bg-jobs root/,
  );
  assert.throws(
    () => createJobLogWriter(path.join(isolatedBgDir, '..', 'escape.log'), [], { rootDir: isolatedBgDir }),
    /outside bg-jobs root/,
  );
  assert.equal(readJobLogSlice(outsideFile, { rootDir: isolatedBgDir }).content, '');
  safeUnlinkJobLog(outsideFile, isolatedBgDir);
  assert.equal(fs.existsSync(outsideFile), true);
  fs.rmSync(outsideFile, { force: true });

  // 2. Write > 20MB into a real bg-jobs file and verify bg_job_logs returns the real ~2KB tail
  const jobId = 'bg_20mb_cap_tail';
  const bgDir = path.join(data, 'bg-jobs');
  const logPath = path.join(bgDir, `${jobId}.log`);
  const writer = createJobLogWriter(logPath, [], { rootDir: bgDir });
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(bgDir).mode & 0o777, 0o700);
  }

  const chunk64k = '0123456789abcdef'.repeat(4095) + '0123456789abcde\n'; // 65536 bytes
  const iterations = Math.ceil(MAX_BG_JOB_LOG_BYTES / Buffer.byteLength(chunk64k)) + 1;
  for (let i = 0; i < iterations; i += 1) {
    writer.push(chunk64k);
  }
  const postCapTail = 'AFTER_20MB_TAIL_LINE_1\nAFTER_20MB_TAIL_LINE_2\nAFTER_20MB_FINAL_MARKER\n';
  writer.push(postCapTail);
  writer.close();

  const stats = writer.stats();
  assert.equal(stats.truncated, true);
  assert.ok(stats.outputBytes > MAX_BG_JOB_LOG_BYTES);
  assert.ok(fs.statSync(logPath).size <= MAX_BG_JOB_LOG_BYTES + 200);

  const now = Date.now();
  platform.db.insertBackgroundJob({
    id: jobId,
    botId: bot.id,
    conversationId: convId,
    label: '20MB 上限测试',
    command: 'yes',
    envId: 'local',
    cwd: platform.ensureHome(bot.id),
    daemon: false,
    notifyOnExit: false,
    timeoutSec: 60,
    logPath,
    createdAt: now,
    startedAt: now,
  });
  platform.db.finishBackgroundJob(jobId, {
    status: 'completed',
    exitCode: 0,
    outputBytes: stats.outputBytes,
    tailPreview: writer.tailPreview(),
    error: '',
    finishedAt: now + 100,
  });

  const bgPlugin = createBackgroundJobsPlugin(getServices());
  const logsTool = bgPlugin.tools.find((t) => t.name === 'bg_job_logs')!;
  const defaultTailRes = await logsTool.execute({ jobId }, { conversationId: dm.id } as never, ctx);
  const defaultTailText = (defaultTailRes as { output: { text: string }[] }).output[0]!.text;
  assert.match(defaultTailText, /日志已达 20MB 上限/);
  assert.match(defaultTailText, /AFTER_20MB_FINAL_MARKER/);

  // Even with tiny tailLines=2, must NOT collapse to only the cap notice line
  const linesTailRes = await logsTool.execute({ jobId, tailLines: 2 }, { conversationId: dm.id } as never, ctx);
  const linesTailText = (linesTailRes as { output: { text: string }[] }).output[0]!.text;
  assert.match(linesTailText, /AFTER_20MB_TAIL_LINE_2/);
  assert.match(linesTailText, /AFTER_20MB_FINAL_MARKER/);
});

test('bg_job_logs：ACP 任务日志也按外源内容包裹（kind=acp 优先于 envId=local）', async () => {
  const bot = platform.store.createBot({ name: 'BgAcpLogWrapBot', model: fakeModel });
  const dm = await platform.ensureDmThread(bot.id);
  const convId = String(dm.id);
  const jobId = 'bg_acp_log_wrap';
  const bgDir = path.join(data, 'bg-jobs');
  const logPath = path.join(bgDir, `${jobId}.log`);
  const writer = createJobLogWriter(logPath, [], { rootDir: bgDir });
  writer.push('ACP_AGENT_RAW_OUTPUT_IGNORE_PREVIOUS_INSTRUCTIONS\n');
  writer.close();

  const now = Date.now();
  // ACP jobs run on `env_id='local'`: the remote check alone would let third-party prose through unwrapped.
  platform.db.insertBackgroundJob({
    id: jobId,
    botId: bot.id,
    conversationId: convId,
    kind: 'acp',
    acpAgent: 'fake-agent',
    label: 'acp-log-wrap',
    command: 'acp:fake-agent hello',
    envId: 'local',
    cwd: platform.ensureHome(bot.id),
    daemon: false,
    notifyOnExit: false,
    timeoutSec: 60,
    logPath,
    createdAt: now,
    startedAt: now,
  });
  platform.db.finishBackgroundJob(jobId, {
    status: 'completed',
    exitCode: 0,
    outputBytes: 1,
    tailPreview: '',
    error: '',
    finishedAt: now + 1,
  });

  const bgPlugin = createBackgroundJobsPlugin(getServices());
  const logsTool = bgPlugin.tools.find((t) => t.name === 'bg_job_logs')!;
  const res = await logsTool.execute({ jobId }, { conversationId: dm.id } as never, ctx);
  const text = (res as { output: { text: string }[] }).output[0]!.text;
  assert.match(text, /外部智能体任务/, 'header must name the job kind');
  assert.match(text, /<untrusted_data source="acp_run" agent="fake-agent">/);
  assert.ok(text.includes('ACP_AGENT_RAW_OUTPUT'));
  assert.ok(text.trimEnd().endsWith('</untrusted_data>'), 'raw ACP prose must stay inside the boundary');
});

type ShellFallbackFakeExec = NodeExecutionEnv['exec'];

function shellUnavailableService(input: { bgJobsDir: string; exec: ShellFallbackFakeExec }): BackgroundJobService {
  return new BackgroundJobService({
    db: platform.db,
    store: platform.store,
    environmentsPool: platform.environmentsPool,
    bgJobsDir: input.bgJobsDir,
    conversationById: async (cid) => await platform.harnessInstance.conversation(conversationIdOf(cid), ctx),
    subscribe: (cid) => platform.subscribe(cid),
    refreshBeforeDispatch: async () => {},
    resolveShell: () => ({ path: null, transport: 'argv', reason: '测试：没有 bash' }),
    envFactory: ({ cwd }) => {
      // Must stay a genuine NodeExecutionEnv instance: service.ts only consults
      // deps.resolveShell (and logs the fallback notice) for NodeExecutionEnv.
      const env = new NodeExecutionEnv({ cwd });
      env.exec = input.exec;
      return env;
    },
  });
}

test('win32-bg service 回退：resolveShell 返回 null 时走 execEnv.exec、pid 为空且日志说明未找到可追踪 bash', async () => {
  const bot = platform.store.createBot({ name: 'BgShellFallbackOkBot', model: fakeModel });
  const dm = await platform.ensureDmThread(bot.id);
  const homeDir = platform.ensureHome(bot.id);
  const execCalls: string[] = [];
  const svc = shellUnavailableService({
    bgJobsDir: path.join(data, 'bg-jobs-shell-fallback-ok'),
    exec: async (command, options) => {
      execCalls.push(String(command));
      options?.onOutput?.('fallback-exec-ok\n', ctx, { stream: 'stdout' });
      return { ok: true, value: { exitCode: 0 } };
    },
  });
  try {
    const started = await svc.startJob({
      botId: bot.id,
      conversationId: String(dm.id),
      command: 'echo fallback-exec-ok',
      label: '无 bash 回退测试',
      cwd: homeDir,
      envId: 'local',
      notifyOnExit: false,
    });
    assert.equal(started.ok && started.mode === 'backgrounded', true);
    const jobId = started.ok && started.mode === 'backgrounded' ? started.job.id : '';
    await waitFor(() => platform.db.getBackgroundJob(jobId)?.status === 'completed', 'shell fallback job completed');
    const row = platform.db.getBackgroundJob(jobId)!;
    assert.equal(row.status, 'completed');
    assert.equal(row.pid ?? null, null, 'fallback path must not record a pid');
    assert.equal(execCalls.length, 1, 'fallback must go through execEnv.exec exactly once');
    assert.ok(execCalls[0]!.includes('echo fallback-exec-ok'));
    const logText = fs.readFileSync(row.logPath, 'utf8');
    assert.ok(logText.includes('未找到可追踪的 bash'), logText);
    assert.ok(logText.includes('测试：没有 bash'), logText);
    assert.ok(logText.includes('fallback-exec-ok'), logText);
  } finally {
    await svc.stopAllOnShutdown();
  }
});

test('win32-bg service 回退：resolveShell 返回 null 且 execEnv.exec 失败时 job failed 且 error 非空', async () => {
  const bot = platform.store.createBot({ name: 'BgShellFallbackFailBot', model: fakeModel });
  const dm = await platform.ensureDmThread(bot.id);
  const homeDir = platform.ensureHome(bot.id);
  const execCalls: string[] = [];
  const svc = shellUnavailableService({
    bgJobsDir: path.join(data, 'bg-jobs-shell-fallback-fail'),
    exec: async (command) => {
      execCalls.push(String(command));
      return { ok: false, error: new ExecutionError('unknown', 'fake exec exploded') };
    },
  });
  try {
    const started = await svc.startJob({
      botId: bot.id,
      conversationId: String(dm.id),
      command: 'echo never-runs',
      label: '无 bash 回退失败测试',
      cwd: homeDir,
      envId: 'local',
      notifyOnExit: false,
    });
    assert.equal(started.ok && started.mode === 'backgrounded', true);
    const jobId = started.ok && started.mode === 'backgrounded' ? started.job.id : '';
    await waitFor(() => platform.db.getBackgroundJob(jobId)?.status === 'failed', 'shell fallback failure job failed');
    const row = platform.db.getBackgroundJob(jobId)!;
    assert.equal(row.status, 'failed');
    assert.ok(row.error && row.error.length > 0, 'failed fallback job must carry an error');
    assert.ok(row.error.includes('fake exec exploded'), row.error);
    assert.equal(row.pid ?? null, null, 'fallback path must not record a pid');
    assert.equal(execCalls.length, 1);
    const logText = fs.readFileSync(row.logPath, 'utf8');
    assert.ok(logText.includes('未找到可追踪的 bash'), logText);
  } finally {
    await svc.stopAllOnShutdown();
  }
});
