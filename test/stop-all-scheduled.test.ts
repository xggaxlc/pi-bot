/**
 * C1-c 「全部停止」的真门（D147）：**正在跑的定时运行不能被误杀**。
 *
 * `stop-all.test.ts` 用手写 board 行 + stub `harness.abortTask` 覆盖编排的边角（重扫、队列回放、失败上报），
 * 但它对「定时运行不受影响」这条核心约束是**空的**：那条用例只写了一条 `scheduled_runs` 行、没有任何真
 * background task 在跑，所以即使 `stopAllWork` 真的把定时运行 abort 掉，它也照样绿。
 *
 * 这里用真 harness + **真在跑的**定时任务重做一遍（QA 已实测的路径，别自己重发明）：
 *   1. 脚本化 SSE provider（本地 http，能把一个模型请求**挂住**）+ `PI_MODELS_PATH` 指向自写 models.json；
 *   2. `POST /api/schedules` → `POST /api/schedules/:id/run` → 轮询 `listScheduledTaskRuns()[0].workerConversationId`
 *      拿到运行会话，再把这次运行的**第一个模型请求挂住** —— 它现在是真的在跑；
 *   3. 同一个 Bot 再从自己的 dm 派一张工单、开一个分身，两条也各自挂在自己的模型请求上；
 *   4. 调 `stopAllWork`。
 *
 * 断言：定时运行原样（run 仍 `running`、`schedule.runningRunId` 不变、worker 会话仍有 live run、provider 侧
 * **连接没被掐**），而那个 Bot 自己的工单与分身**确实**停了（行 `cancelled` + provider 侧连接被掐）。
 *
 * 最后那条「工单/分身的连接被掐」是这条用例的**负控**：它证明「定时运行的连接没被掐」不是检测器坏了。
 * 反证（PR 里贴了输出）：临时让 `stopAllWork` 也 abort 定时运行的 runtime task，这条用例立刻变红。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-stop-all-sched-home-'));
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-stop-all-sched-data-'));
process.env.HOME = home;
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';
process.env.PI_MODELS_PATH = path.join(home, 'models.json');

// ---------------------------------------------------------------- scripted provider
//
// 三个标记分别代表三条真在跑的模型请求。命中标记的请求**一个字节都不写**：连接挂着，任务就真的在跑。
// 其它请求（dm 轮次、派发前的记忆刷新、完成汇报）立刻回一个空答案，别把用例拖住。

const MARKERS = ['SCHED-MARK', 'TASK-MARK', 'SUB-MARK'] as const;

interface HeldRequest {
  marker: string;
  res: http.ServerResponse;
  /** 对端把连接掐了（= runtime abort 打到了这条请求上）。 */
  aborted: boolean;
}

const held = new Map<string, HeldRequest>();

const answerEmpty = (res: http.ServerResponse): void => {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
  const chunk = (delta: Record<string, unknown>, finish: string | null) => ({
    id: 'chatcmpl-stop-all',
    object: 'chat.completion.chunk',
    created: 0,
    model: 'fake-1',
    choices: [{ index: 0, delta, finish_reason: finish }],
  });
  res.write(`data: ${JSON.stringify(chunk({ role: 'assistant', content: '' }, null))}\n\n`);
  res.write(`data: ${JSON.stringify(chunk({}, 'stop'))}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
};

const provider = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (chunk: Buffer) => chunks.push(chunk));
  req.on('end', () => {
    const body = Buffer.concat(chunks).toString('utf8');
    const marker = MARKERS.find((candidate) => body.includes(candidate));
    if (!marker) {
      answerEmpty(res);
      return;
    }
    const entry: HeldRequest = { marker, res, aborted: false };
    held.set(marker, entry);
    // 对端掐连接时 `close` 先到，而且 `writableEnded` 还是 false；正常写完则 `writableEnded` 为 true。
    res.on('close', () => {
      if (!res.writableEnded) entry.aborted = true;
    });
    // 故意不写任何字节：请求挂在这里，定时运行/工单/分身就都真的在跑。
  });
});

await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve));
const providerPort = (provider.address() as { port: number }).port;

fs.writeFileSync(
  process.env.PI_MODELS_PATH,
  JSON.stringify({
    providers: {
      fake: {
        name: 'Fake',
        baseUrl: `http://127.0.0.1:${providerPort}/v1`,
        api: 'openai-completions',
        apiKey: 'test-key',
        models: [{ id: 'fake-1', name: 'Fake', contextWindow: 100000, maxTokens: 1024 }],
      },
    },
  }),
  { encoding: 'utf8', mode: 0o600 },
);

const { app, platform } = await import('../src/server.js');

const fakeModel = { provider: 'fake', modelId: 'fake-1' };
const alpha = platform.store.createBot({ name: 'ALPHA', model: fakeModel });
const beta = platform.store.createBot({ name: 'BETA', model: fakeModel });
const alphaDm = String((await platform.ensureDmThread(alpha.id)).id);
await platform.ensureDmThread(beta.id);

after(async () => {
  for (const entry of held.values()) {
    try {
      entry.res.destroy();
    } catch {
      // 已经关了就算了
    }
  }
  await platform.stop();
  provider.close();
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(data, { recursive: true, force: true });
});

/** 轮询到 `probe` 返回真值为止。 */
async function waitFor<T>(what: string, probe: () => Promise<T | undefined | false> | T | undefined | false, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value) return value as T;
    if (Date.now() > deadline) throw new Error(`超时：等不到 ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** `platform.work` 是 private：分身只能从这里开（`spawn_subagent` 工具走的是同一个方法）。 */
const workService = (platform as unknown as {
  work: {
    spawnSubagent(input: { conversationId: string; spec: string }): Promise<{
      ok: boolean;
      message: string;
      runId?: string;
    }>;
  };
}).work;

test('全部停止不会误杀正在跑的定时运行；同一个 Bot 的工单与分身确实被停掉', async () => {
  // 1. 定时任务：建 + 手动触发（`enabled: false`，别让调度器自己插一脚）
  const created = await app.request('/api/schedules', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      botId: alpha.id,
      title: 'SCHED-MARK 巡检',
      prompt: 'SCHED-MARK 检查所有服务是否健康',
      kind: 'every',
      every: '1h',
      timezone: 'UTC',
      enabled: false,
    }),
  });
  assert.equal(created.status, 200, await created.clone().text());
  const schedule = (await created.json()) as { id: string };

  const triggered = await app.request(`/api/schedules/${schedule.id}/run`, { method: 'POST' });
  assert.equal(triggered.status, 200, await triggered.clone().text());

  const run = await waitFor('定时运行拿到 worker 会话', () => {
    const row = platform.db.listScheduledTaskRuns({ scheduleId: schedule.id })[0];
    return row?.workerConversationId ? row : undefined;
  });
  const workerConversationId = run.workerConversationId!;

  // 2. 把这个运行的第一个模型请求挂住 —— 从这里开始它是真的在跑
  await waitFor('定时运行打到 provider', () => held.get('SCHED-MARK'));
  await waitFor('定时运行的 worker 会话进入 running', async () => (await platform.liveState(workerConversationId)).running);

  // 3. 同一个 Bot 自己的工单 + 分身，各自也挂在自己的模型请求上
  const assigned = await platform.assignTask({
    fromConversationId: alphaDm,
    toBotId: beta.id,
    title: 'TASK-MARK 工单',
    spec: 'TASK-MARK 读一下 README，总结三条要点',
  });
  assert.equal(assigned.ok, true, assigned.message);
  const taskId = assigned.task!.id;

  const spawned = await workService.spawnSubagent({ conversationId: alphaDm, spec: 'SUB-MARK 查一下最近的日志' });
  assert.equal(spawned.ok, true, spawned.message);
  const subagentId = spawned.runId!;

  await waitFor('工单进入 running 且打到 provider', () => {
    const row = platform.db.getTask(taskId);
    return row?.status === 'running' && row.runtimeTaskId !== null ? held.get('TASK-MARK') : undefined;
  });
  await waitFor('分身进入 running 且打到 provider', () => {
    const row = platform.db.getSubagent(subagentId);
    return row?.status === 'running' && row.runtimeTaskId !== null ? held.get('SUB-MARK') : undefined;
  });

  // 停之前的状态：定时运行确实在跑
  assert.equal(platform.db.getScheduledTaskRun(run.id)!.status, 'running');
  assert.equal(platform.db.getScheduledTask(schedule.id)!.runningRunId, run.id);

  // 4. 全部停止
  const result = await platform.stopAllWork(alpha.id, { conversationId: alphaDm });

  // ---- 定时运行原样（C1-1 = B / D147）
  assert.deepEqual(result.stopped.routines, [], 'C1-1 = B：没有「停掉的定时任务」这种说法');
  assert.deepEqual(
    result.kept.routines.map((routine) => [routine.id, routine.runId]),
    [[schedule.id, run.id]],
    '定时运行应当出现在 kept.routines 里',
  );
  assert.equal(platform.db.getScheduledTaskRun(run.id)!.status, 'running', '定时运行的 run 必须还在跑');
  assert.equal(platform.db.getScheduledTask(schedule.id)!.runningRunId, run.id, 'schedule 必须仍指着这次运行');
  assert.equal(platform.db.getScheduledTask(schedule.id)!.lastStatus, 'running');
  assert.equal(
    (await platform.liveState(workerConversationId)).running,
    true,
    '定时运行的 worker 会话被 abort 了 = 定时运行被误杀',
  );

  // ---- 同一个 Bot 的工单与分身确实停了
  assert.ok(
    result.stopped.tasks.some((task) => task.id === taskId),
    `stopped.tasks 里没有工单 ${taskId}：${JSON.stringify(result.stopped.tasks.map((task) => task.id))}`,
  );
  assert.equal(platform.db.getTask(taskId)!.status, 'cancelled');
  assert.deepEqual(
    result.stopped.subagents.map((subagent) => [subagent.id, subagent.status]),
    [[subagentId, 'cancelled']],
  );
  assert.equal(platform.db.getSubagent(subagentId)!.status, 'cancelled');

  // ---- provider 侧：定时运行的连接还开着；工单/分身的连接被掐（负控）
  await new Promise((resolve) => setTimeout(resolve, 400));
  const scheduled = held.get('SCHED-MARK')!;
  assert.equal(scheduled.aborted, false, '定时运行的模型请求被掐断了 = 定时运行被误杀');
  assert.equal(scheduled.res.writableEnded, false, '定时运行的模型请求应当还挂着');
  assert.equal(held.get('TASK-MARK')!.aborted, true, '负控：工单的模型请求必须被掐断，否则检测器是瞎的');
  assert.equal(held.get('SUB-MARK')!.aborted, true, '负控：分身的模型请求必须被掐断');
});
