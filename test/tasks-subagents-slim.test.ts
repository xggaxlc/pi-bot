/**
 * D265：`/api/tasks`、`/api/subagents` 与 SSE 列表/事件投影剥离大段 `spec` / `result`，
 * 仅保留 `specChars` / `resultChars` 与元数据；单条详情接口 `GET /api/tasks/:id` 与
 * `GET /api/subagents/:id` 仍返回完整正文。
 */
import './helpers/hermetic-models.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { serve } from '@hono/node-server';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-work-slim-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');

const listener = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' });
await new Promise<void>((resolve, reject) => {
  listener.once('listening', () => resolve());
  listener.once('error', reject);
});
const port = (listener.address() as AddressInfo).port;

after(async () => {
  listener.closeAllConnections?.();
  await new Promise<void>((resolve) => listener.close(() => resolve()));
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

async function readSseEventsUntil(
  urlPath: string,
  trigger: () => void,
  targetEvent: string,
): Promise<Array<{ event: string; data: any }>> {
  return new Promise((resolve, reject) => {
    const events: Array<{ event: string; data: any }> = [];
    const req = http.get(`http://127.0.0.1:${port}${urlPath}`, (res) => {
      res.setEncoding('utf8');
      let buf = '';
      let triggered = false;
      const timer = setTimeout(() => {
        req.destroy();
        reject(new Error(`SSE timeout waiting for ${targetEvent}`));
      }, 5000);
      res.on('data', (chunk: string) => {
        buf += chunk;
        while (true) {
          const splitAt = buf.indexOf('\n\n');
          if (splitAt === -1) break;
          const block = buf.slice(0, splitAt);
          buf = buf.slice(splitAt + 2);
          let eventName = 'message';
          const dataLines: string[] = [];
          for (const line of block.split('\n')) {
            if (line.startsWith('event:')) eventName = line.slice(6).trim();
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
          }
          if (dataLines.length > 0) {
            try {
              const parsed = JSON.parse(dataLines.join('\n'));
              events.push({ event: eventName, data: parsed });
              if (eventName === 'connected' && !triggered) {
                triggered = true;
                trigger();
              }
              if (eventName === targetEvent) {
                clearTimeout(timer);
                req.destroy();
                resolve(events);
                return;
              }
            } catch {
              // ignore ping/comment blocks
            }
          }
        }
      });
      res.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
    req.on('error', reject);
  });
}

test('GET /api/tasks 与 GET /api/subagents 省略大段 spec/result 并保留元数据与详情接口全量返回', async () => {
  const bigSpec = '这是很长的任务指令 '.repeat(500);
  const bigResult = '这是很长的执行结论报告 '.repeat(600);
  const now = 1_750_000_000_000;

  for (let i = 0; i < 4; i += 1) {
    platform.db.upsertTask({
      id: `task-slim-${i}`,
      title: `精简任务-${i}`,
      spec: bigSpec,
      priority: 'high',
      status: i === 3 ? 'running' : 'completed',
      fromBotId: 'bot-a',
      fromConversationId: 'conv-a',
      toBotId: 'bot-b',
      conversationId: 'conv-b',
      taskConversationId: `conv-task-${i}`,
      runtimeTaskId: null,
      depth: 1,
      progress: i === 3 ? '处理第 2 步' : '已完成',
      result: i === 3 ? '' : bigResult,
      error: '',
      failureReason: i === 2 ? 'turn_limit' : '',
      createdAt: now + i,
      updatedAt: now + i,
      completedAt: i === 3 ? null : now + i + 10,
      model: { provider: 'openai', modelId: 'gpt-5' },
      thinkingLevel: 'medium',
      contextTokens: 1200,
      contextWindow: 128000,
    });
  }

  for (let i = 0; i < 4; i += 1) {
    platform.db.upsertSubagent({
      id: `sa_slim_${i}`,
      botId: 'bot-b',
      parentConversationId: 'conv-b',
      subagentConversationId: `conv-sa-${i}`,
      runtimeTaskId: null,
      continueOf: null,
      round: 1,
      title: `精简分身-${i}`,
      spec: bigSpec,
      status: i === 3 ? 'running' : 'completed',
      progress: i === 3 ? '检索代码中' : '完成',
      result: i === 3 ? '' : bigResult,
      error: '',
      createdAt: now + i,
      updatedAt: now + i,
      completedAt: i === 3 ? null : now + i + 10,
      model: { provider: 'anthropic', modelId: 'claude-sonnet' },
      thinkingLevel: 'high',
      contextTokens: 2400,
      contextWindow: 200000,
    });
  }

  // 1. 列表接口去掉 spec/result，保留 specChars/resultChars 及所有元数据
  const tasksRes = await app.request('http://localhost/api/tasks?limit=2');
  assert.equal(tasksRes.status, 200);
  const taskList = (await tasksRes.json()) as Array<any>;
  assert.equal(taskList.length, 2);
  const runningTask = taskList.find((t) => t.id === 'task-slim-3');
  const doneTask = taskList.find((t) => t.id === 'task-slim-2');
  assert.ok(runningTask && doneTask);
  assert.equal(runningTask.spec, '');
  assert.equal(runningTask.specChars, bigSpec.trim().length);
  assert.equal(runningTask.result, '');
  assert.equal(runningTask.resultChars, undefined);
  assert.equal(doneTask.spec, '');
  assert.equal(doneTask.result, '');
  assert.equal(doneTask.resultChars, bigResult.trim().length);
  assert.equal(doneTask.failureReason, 'turn_limit');
  assert.deepEqual(doneTask.model, { provider: 'openai', modelId: 'gpt-5' });
  assert.equal(doneTask.contextTokens, 1200);

  // 2. 分身列表支持 status=active / 具体终态 与 limit
  const activeSaRes = await app.request('http://localhost/api/subagents?botId=bot-b&status=active');
  assert.equal(activeSaRes.status, 200);
  const activeSa = (await activeSaRes.json()) as Array<any>;
  assert.deepEqual(activeSa.map((r) => r.id), ['sa_slim_3']);
  assert.equal(activeSa[0].spec, '');
  assert.equal(activeSa[0].specChars, bigSpec.trim().length);

  const limitedSaRes = await app.request('http://localhost/api/subagents?botId=bot-b&limit=2');
  assert.equal(limitedSaRes.status, 200);
  const limitedSa = (await limitedSaRes.json()) as Array<any>;
  assert.equal(limitedSa.length, 2);
  const doneSa = limitedSa.find((r) => r.id === 'sa_slim_2');
  assert.equal(doneSa.result, '');
  assert.equal(doneSa.resultChars, bigResult.trim().length);
  assert.equal(doneSa.thinkingLevel, 'high');
  assert.equal(doneSa.contextWindow, 200000);

  // 3. 非法 query 返回 400
  const badTaskLimit = await app.request('http://localhost/api/tasks?limit=0');
  assert.equal(badTaskLimit.status, 400);
  assert.equal(((await badTaskLimit.json()) as { code: string }).code, 'invalid_limit');

  const badSaStatus = await app.request('http://localhost/api/subagents?status=bogus');
  assert.equal(badSaStatus.status, 400);
  assert.equal(((await badSaStatus.json()) as { code: string }).code, 'invalid_status');

  // 4. 空白 spec/result 不产生多余 chars 字段，limit 超上限时自动钳位，且单条详情接口照常返回完整 spec 与 result
  platform.db.upsertTask({
    id: 'task-whitespace',
    title: '空白正文任务',
    spec: '   \n\t ',
    priority: 'normal',
    status: 'completed',
    fromBotId: 'bot-a',
    fromConversationId: 'conv-a',
    toBotId: 'bot-b',
    conversationId: 'conv-b',
    runtimeTaskId: null,
    depth: 1,
    progress: '完成',
    result: '   ',
    error: '',
    createdAt: now + 100,
    updatedAt: now + 100,
    completedAt: now + 100,
  });
  const wsRes = await app.request('http://localhost/api/tasks?limit=9999');
  assert.equal(wsRes.status, 200);
  const wsRow = ((await wsRes.json()) as Array<any>).find((t) => t.id === 'task-whitespace');
  assert.ok(wsRow);
  assert.equal(wsRow.spec, '');
  assert.equal(wsRow.result, '');
  assert.equal(wsRow.specChars, undefined);
  assert.equal(wsRow.resultChars, undefined);

  const clampedSa = await app.request('http://localhost/api/subagents?botId=bot-b&limit=9999');
  assert.equal(clampedSa.status, 200);
  assert.equal(((await clampedSa.json()) as Array<any>).length, 4);

  const detailTaskRes = await app.request('http://localhost/api/tasks/task-slim-2');
  assert.equal(detailTaskRes.status, 200);
  const detailTask = (await detailTaskRes.json()) as any;
  assert.equal(detailTask.spec, bigSpec);
  assert.equal(detailTask.result, bigResult);

  const detailSaRes = await app.request('http://localhost/api/subagents/sa_slim_2');
  assert.equal(detailSaRes.status, 200);
  const detailSa = (await detailSaRes.json()) as any;
  assert.equal(detailSa.spec, bigSpec);
  assert.equal(detailSa.result, bigResult);
});

test('SSE 推送 task 与 subagent 事件同样投影省去大段 spec/result', async () => {
  const bigSpec = 'SSE 长指令 '.repeat(100);
  const bigResult = 'SSE 长结果 '.repeat(120);

  const taskEvents = await readSseEventsUntil(
    '/api/events',
    () => {
      platform.events.publish({
        type: 'task',
        data: {
          id: 'task-sse-1',
          title: 'SSE 任务',
          spec: bigSpec,
          priority: 'normal',
          status: 'completed',
          fromBotId: 'bot-a',
          fromConversationId: 'conv-a',
          toBotId: 'bot-b',
          conversationId: 'conv-b',
          runtimeTaskId: null,
          depth: 1,
          progress: '完成',
          result: bigResult,
          error: '',
          createdAt: 1,
          updatedAt: 2,
          completedAt: 2,
        },
      });
    },
    'task',
  );
  const pushedTask = taskEvents.find((e) => e.event === 'task')?.data;
  assert.ok(pushedTask);
  assert.equal(pushedTask.spec, '');
  assert.equal(pushedTask.result, '');
  assert.equal(pushedTask.specChars, bigSpec.trim().length);
  assert.equal(pushedTask.resultChars, bigResult.trim().length);

  const saEvents = await readSseEventsUntil(
    '/api/events',
    () => {
      platform.events.publish({
        type: 'subagent',
        data: {
          id: 'sa_sse_1',
          botId: 'bot-b',
          parentConversationId: 'conv-b',
          subagentConversationId: 'conv-sa-sse',
          runtimeTaskId: null,
          continueOf: null,
          round: 1,
          title: 'SSE 分身',
          spec: bigSpec,
          status: 'completed',
          progress: '完成',
          result: bigResult,
          error: '',
          createdAt: 1,
          updatedAt: 2,
          completedAt: 2,
        },
      });
    },
    'subagent',
  );
  const pushedSa = saEvents.find((e) => e.event === 'subagent')?.data;
  assert.ok(pushedSa);
  assert.equal(pushedSa.spec, '');
  assert.equal(pushedSa.result, '');
  assert.equal(pushedSa.specChars, bigSpec.trim().length);
  assert.equal(pushedSa.resultChars, bigResult.trim().length);
});
