import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-home-dmself-'));
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-data-dmself-'));

process.env.HOME = home;
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';
process.env.PI_BOT_PORT = '3499';

const ctx = BACKGROUND_CONTEXT;

let requestMode: 'normal' | 'hold' = 'normal';
let releaseHold: (() => void) | undefined;
const seenPrompts: string[] = [];

// Lightweight in-process OpenAI-compatible mock server
const provider = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    seenPrompts.push(body);
    const bodyText = body;

    const respondOk = (replyText: string) => {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      const chunk = {
        id: `chunk-${seenPrompts.length}`,
        object: 'chat.completion.chunk',
        created: 0,
        model: 'fake-1',
        choices: [{ index: 0, delta: { role: 'assistant', content: replyText }, finish_reason: null }],
      };
      res.write(`data: ${JSON.stringify(chunk)}\n\n`);
      res.write(`data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    };

    const isDmReport = bodyText.includes('[后台任务');
    const isWorkerTask =
      bodyText.includes('全量编译') ||
      bodyText.includes('任务一') ||
      bodyText.includes('即将被取消') ||
      bodyText.includes('测试持久化对齐');

    if (requestMode === 'hold' && isWorkerTask) {
      releaseHold = () => respondOk('子 Agent 深度执行完毕：所有步骤已验证通过。');
      return;
    }

    if (isDmReport) {
      respondOk('收到后台任务结果，已为用户整理完毕。');
    } else {
      respondOk('子 Agent 深度执行完毕：所有步骤已验证通过。');
    }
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
        apiKey: '{{SECRET_dmself_test}}',
        models: [{ id: 'fake-1', name: 'Fake', contextWindow: 100000, maxTokens: 1024 }],
      },
    },
  }),
);

const { app, platform } = await import('../src/server.js');
const { conversationIdOf } = await import('../src/runtime/ids.js');
const { selfReportRequestId } = await import('../src/runtime/work-ids.js');

const bot = platform.store.createBot({
  name: 'DevBot',
  model: { provider: 'fake', modelId: 'fake-1' },
});

const dmThread = await platform.ensureDmThread(bot.id);
const dmId = String(dmThread.id);

const botComm = (platform as unknown as { extensions: Map<string, { tools?: { name: string; execute: Function }[] }> })
  .extensions.get('bot-comm')!;
const continueTool = botComm.tools!.find((t) => t.name === 'continue_in_background')!;

type ToolResult = { output: { text: string }[]; isError?: boolean; details?: Record<string, unknown> };

const callContinue = (args: Record<string, unknown>, conversationId = dmId): Promise<ToolResult> =>
  continueTool.execute(
    args,
    {
      conversationId: conversationIdOf(conversationId),
      snapshot: platform.harnessInstance.snapshot.bind(platform.harnessInstance),
    },
    ctx,
  ) as Promise<ToolResult>;

async function waitFor(predicate: () => boolean | Promise<boolean>, what: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
}

after(async () => {
  releaseHold?.();
  await platform.stop();
  provider.close();
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(data, { recursive: true, force: true });
});

test('unassigned normal DM calls continue_in_background: creates isolated worker, board row, and returns at once', async () => {
  requestMode = 'hold';

  const result = await callContinue({
    spec: '请在后台执行复杂的全量编译与深度单测',
    title: '后台编译与单测',
  });

  assert.equal(result.isError, undefined, result.output[0]?.text);
  assert.match(result.output[0]!.text, /已转到后台，完成后直接在这个对话里汇报/);
  const taskId = String(result.details?.taskId);
  assert.ok(taskId && taskId.startsWith('t'));

  // Board task check
  await waitFor(() => {
    const row = platform.db.getTask(taskId);
    return row !== undefined && Boolean(row.workerConversationId);
  }, 'workerConversationId allocated');

  const task = platform.db.getTask(taskId)!;
  assert.equal(task.fromBotId, bot.id);
  assert.equal(task.toBotId, bot.id);
  assert.equal(task.depth, 1);
  assert.equal(task.status, 'running');
  assert.equal(task.conversationId, dmId);
  assert.ok(task.workerConversationId, 'workerConversationId must be allocated');
  assert.notEqual(task.workerConversationId, dmId, 'worker conversation must be isolated from DM');

  // DM conversation is NOT locked, user can continue talking in DM while worker is running
  const dm = await platform.harnessInstance.conversation(conversationIdOf(dmId), ctx);
  assert.ok(dm, 'DM conversation exists');
  const userSub = await dm.submit(
    {
      type: 'input',
      content: '用户在前台顺便问了另一件事',
      whenBusy: 'followUp',
    },
    ctx,
  );
  assert.ok(userSub, 'DM accepts user messages while background worker is running');

  // Let the held background worker complete
  await waitFor(() => releaseHold !== undefined, 'worker request reaching mock server');
  assert.ok(releaseHold, 'worker should be parked waiting');
  releaseHold();
  releaseHold = undefined;
  requestMode = 'normal';

  // Wait for worker completion, board settlement, and DM report delivery
  await waitFor(() => {
    const row = platform.db.getTask(taskId);
    return row !== undefined && row.status === 'completed' && row.completedAt !== null;
  }, 'task completion');

  const completedTask = platform.db.getTask(taskId)!;
  assert.equal(completedTask.status, 'completed');
  assert.match(completedTask.result, /所有步骤已验证通过/);

  // DM receives the report as structured input and wakes up
  await waitFor(async () => {
    const transcript = await platform.transcript(dmId);
    return (
      transcript.some((e) => e.text?.includes(`[后台任务 #${taskId} 完成]`)) &&
      transcript.some((e) => e.role === 'assistant' && e.text?.includes('收到后台任务结果'))
    );
  }, 'DM report entry and assistant wake-up');

  // DM has exactly one self-report entry
  const dmTranscript = await platform.transcript(dmId);
  const reports = dmTranscript.filter((e) => e.text?.includes(`[后台任务 #${taskId} 完成]`));
  assert.equal(reports.length, 1, 'DM must receive exactly one self-report entry');

  // Replay idempotency: re-submitting with selfReportRequestId does not duplicate entry
  const replaySub = await dm.submit(
    {
      type: 'input',
      content: `[后台任务 #${taskId} 完成] 重放尝试`,
      whenBusy: 'followUp',
      requestId: selfReportRequestId(taskId),
    },
    ctx,
  );
  const replayRecord = await replaySub.status();
  assert.equal(replayRecord.status, 'done', 'duplicate request id must resolve existing submission');
  const dmTranscriptAfterReplay = await platform.transcript(dmId);
  const reportsAfterReplay = dmTranscriptAfterReplay.filter((e) => e.text?.includes(`[后台任务 #${taskId} 完成]`));
  assert.equal(reportsAfterReplay.length, 1, 'replay must not duplicate report entry in DM');

  // Check worker conversation has the full isolated execution log
  const workerTranscript = await platform.transcript(completedTask.workerConversationId!);
  assert.ok(workerTranscript.some((e) => e.text?.includes('请在后台执行复杂的全量编译与深度单测')));
  assert.ok(workerTranscript.some((e) => e.text?.includes('所有步骤已验证通过')));

  // Check DM conversation does NOT contain worker internal execution lines
  const leakedWorkerText = dmTranscriptAfterReplay.filter(
    (e) => e.role !== 'bot-message' && e.text?.includes('请在后台执行复杂的全量编译与深度单测'),
  );
  assert.equal(leakedWorkerText.length, 0, 'worker internal conversation must not pollute DM entries');
});

test('concurrency quota rejects excessive self-run requests in DM', async () => {
  // Set concurrency limit to 1
  const botConfig = platform.store.requireBot(bot.id);
  platform.store.saveBot({
    ...botConfig,
    overrides: { ...botConfig.overrides, 'runtime.concurrency': 1 },
  });

  // Start one task and hold it
  requestMode = 'hold';
  const first = await callContinue({
    spec: '任务一',
    title: '任务一',
  });
  assert.equal(first.isError, undefined);
  const firstTaskId = String(first.details?.taskId);

  // Try to start second task while first is running
  const second = await callContinue({
    spec: '任务二',
    title: '任务二',
  });
  assert.equal(second.isError, true, 'second task should be rejected due to concurrency limit');
  assert.match(second.output[0]!.text, /并发上限 1/);

  // Release first
  await waitFor(() => releaseHold !== undefined, 'first worker reaching mock server');
  if (releaseHold) {
    releaseHold();
    releaseHold = undefined;
  }
  requestMode = 'normal';

  await waitFor(() => {
    const row = platform.db.getTask(firstTaskId);
    return row !== undefined && row.status === 'completed';
  }, 'first task completion');

  // Restore concurrency setting
  const restoredConfig = platform.store.requireBot(bot.id);
  platform.store.saveBot({
    ...restoredConfig,
    overrides: { ...restoredConfig.overrides, 'runtime.concurrency': 2 },
  });
});

test('cancel_task aborts self-run task and worker, leaving DM alive', async () => {
  requestMode = 'hold';
  const started = await callContinue({
    spec: '即将被取消的耗时任务',
    title: '待取消任务',
  });
  assert.equal(started.isError, undefined, started.output[0]?.text);
  const taskId = String(started.details?.taskId);
  assert.ok(taskId);

  await waitFor(() => {
    const row = platform.db.getTask(taskId);
    return row !== undefined && Boolean(row.workerConversationId);
  }, 'worker allocated');

  // Cancel it
  const cancelResult = await platform.cancelTask({
    taskId,
    reason: '用户主动中止',
    fromBotId: bot.id,
  });
  assert.equal(cancelResult.ok, true, cancelResult.message);

  // Board row updated to cancelled
  const row = platform.db.getTask(taskId)!;
  assert.equal(row.status, 'cancelled');

  // DM gets warning note
  await waitFor(async () => {
    const transcript = await platform.transcript(dmId);
    return transcript.some((e) => e.role === 'note' && e.text?.includes(`后台任务 #${taskId}「待取消任务」已取消`));
  }, 'cancellation note in DM');

  requestMode = 'normal';
});

test('startup reconciliation leaves running self-run tasks with live harness tasks alone', async () => {
  requestMode = 'hold';
  const started = await callContinue({
    spec: '测试持久化对齐的任务',
    title: '对齐测试',
  });
  const taskId = String(started.details?.taskId);
  assert.ok(taskId);

  await waitFor(() => {
    const row = platform.db.getTask(taskId);
    return row !== undefined && Boolean(row.runtimeTaskId);
  }, 'runtimeTaskId allocated');

  // Run reconciliation
  await platform.reconcileBoardTasks();

  // Task row must still be running, not marked failed
  const row = platform.db.getTask(taskId)!;
  assert.equal(row.status, 'running', 'live self-run task must remain running after reconciliation');

  // Release and settle
  await waitFor(() => releaseHold !== undefined, 'worker request reaching mock server');
  if (releaseHold) {
    releaseHold();
    releaseHold = undefined;
  }
  requestMode = 'normal';

  await waitFor(() => {
    const r = platform.db.getTask(taskId);
    return r !== undefined && r.status === 'completed';
  }, 'task completion');

  await waitFor(async () => {
    const transcript = await platform.transcript(dmId);
    return transcript.some((e) => e.role === 'assistant' && e.text?.includes('收到后台任务结果'));
  }, 'DM assistant wake-up after reconciliation test');
});

test('optimization 2: message sender distinction and instructions iron rule', async () => {
  // 1. Verify instructions prompt injects the audience iron rule
  const instructions = platform.threads.instructionsFor(bot, {
    kind: 'dm',
    title: '直接对话',
    depth: 0,
  });
  assert.ok(
    instructions.includes(
      '明确对话主体：当消息带有 `[来自系统真实用户本人]` 时，对话对象是用户本人，直接向用户交差交流，严禁对用户说“请向用户汇报”；只有收到 `[来自同伴智能体 XX 的委派任务]` 时，才作为子任务协作者输出供其向用户汇报的技术回执。',
    ),
    'instructions must contain audience distinction iron rule',
  );

  // 2. Verify platform.sendUserMessage explicitly prefixes content with [来自系统真实用户本人]：\n
  const msgResult = await platform.sendUserMessage({
    botId: bot.id,
    text: '你好，帮我执行一个任务',
    mode: 'followUp',
  });
  assert.ok(msgResult.submissionId);

  // The model prompt receives the explicit [来自系统真实用户本人] prefix
  await waitFor(() => {
    return seenPrompts.some((p) => p.includes('[来自系统真实用户本人]：\\n你好，帮我执行一个任务') || p.includes('[来自系统真实用户本人]：\n你好，帮我执行一个任务'));
  }, 'model sees [来自系统真实用户本人] prefix');

  // But the transcript bubble seen by UI/user remains clean
  const transcript = await platform.transcript(dmId);
  const userEntry = transcript.find((e) => e.role === 'user' && e.text === '你好，帮我执行一个任务');
  assert.ok(userEntry, 'transcript entry text must remain clean user input without internal prefix');
  assert.equal(userEntry.text?.includes('[来自系统真实用户本人]'), false);
});

