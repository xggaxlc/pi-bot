/**
 * 验证非当前选中 Bot 的运行状态同步：
 * 1. 当 Bot A 在 DM 对话中正在思考/回复时，`platform.botStatuses()[botA]` 为 `'busy'`，
 *    且总线发布 `{ type: 'bot_status', data: { botId: botA, status: 'busy' } }`；
 * 2. 即使此时通过另一个 Bot（Bot B）的会话打开 `/api/events?conversationId=<botBDm>`，
 *    `connected` 事件快照里的 `statuses[botA]` 也是 `'busy'`；
 * 3. DM 轮次结束后，`platform.botStatuses()[botA]` 回到 `'idle'`，并发布 `bot_status` `'idle'`。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

import { serve } from '@hono/node-server';
import type { PlatformEvent } from '../src/runtime/events.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-status-live-'));
const data = path.join(root, 'data');
fs.mkdirSync(data, { recursive: true });

let releaseAnswer: (() => void) | null = null;
let inFlightReachedProvider: (() => void) | null = null;
let holdNextRequest = false;

function armProviderHold(): Promise<void> {
  holdNextRequest = true;
  return new Promise<void>((resolve) => {
    inFlightReachedProvider = resolve;
  });
}

const provider = http.createServer((req, res) => {
  req.on('data', () => {});
  req.on('end', async () => {
    if (res.destroyed || res.writableEnded) return;
    if (holdNextRequest) {
      holdNextRequest = false;
      inFlightReachedProvider?.();
      inFlightReachedProvider = null;

      await new Promise<void>((resolve) => {
        releaseAnswer = resolve;
      });
    }

    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    const chunk = (delta: unknown, finish: string | null) =>
      res.write(
        `data: ${JSON.stringify({
          id: 'chatcmpl-status-live',
          object: 'chat.completion.chunk',
          created: 1,
          model: 'scripted-1',
          choices: [{ index: 0, delta, finish_reason: finish }],
        })}\n\n`,
      );
    chunk({ role: 'assistant', content: '处理完成' }, null);
    chunk({}, 'stop');
    res.write(
      `data: ${JSON.stringify({
        id: 'chatcmpl-status-live',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'scripted-1',
        choices: [],
        usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
      })}\n\n`,
    );
    res.write('data: [DONE]\n\n');
    res.end();
  });
});
await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', () => resolve()));
const providerPort = (provider.address() as import('node:net').AddressInfo).port;

const modelsPath = path.join(root, 'models.json');
fs.writeFileSync(
  modelsPath,
  JSON.stringify({
    $schema: 'https://pi.agent/models.json',
    providers: {
      scripted: {
        name: 'Scripted provider',
        api: 'openai-completions',
        apiKey: 'plain-test-key',
        baseUrl: `http://127.0.0.1:${providerPort}/v1`,
        models: [{ id: 'scripted-1', name: 'Scripted 1', contextWindow: 200000, maxTokens: 4096 }],
      },
    },
  }),
  { mode: 0o600 },
);

process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';
process.env.PI_MODELS_PATH = modelsPath;

const { app, platform } = await import('../src/server.js');

after(async () => {
  releaseAnswer?.();
  await platform.stop();
  provider.close();
  fs.rmSync(root, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(label: string, check: () => boolean | Promise<boolean>, ms = 15_000): Promise<void> {
  const start = Date.now();
  for (;;) {
    if (await check()) return;
    if (Date.now() - start > ms) assert.fail(`超时：${label}`);
    await sleep(25);
  }
}

test('DM 对话运行中会广播 bot_status 且切到其他 Bot 的 connected 快照仍准确', async () => {
  const botA = platform.store.createBot({
    name: 'PM',
    model: { provider: 'scripted', modelId: 'scripted-1' },
  });
  const botB = platform.store.createBot({
    name: 'Architect',
    model: { provider: 'scripted', modelId: 'scripted-1' },
  });
  const dmB = await platform.ensureDmThread(botB.id);

  const statusEvents: Array<{ botId: string; status: 'idle' | 'busy' | 'waiting' }> = [];
  const off = platform.events.subscribe((event: PlatformEvent) => {
    if (event.type === 'bot_status') statusEvents.push(event.data);
  });

  try {
    const providerEntered = armProviderHold();

    await platform.sendUserMessage({ botId: botA.id, text: '帮我看下进度' });
    await providerEntered;

    await waitFor('botA 进入 busy 且发出 bot_status', () => {
      return (
        platform.botStatuses()[botA.id] === 'busy' &&
        statusEvents.some((ev) => ev.botId === botA.id && ev.status === 'busy')
      );
    });
    assert.equal(platform.botStatuses()[botB.id], 'idle');

    // 验证 /api/bootstrap 返回的 statuses 同样把 DM 运行中的 botA 标为 busy
    const bootRes = await app.request('http://localhost/api/bootstrap');
    assert.equal(bootRes.status, 200);
    const bootData = (await bootRes.json()) as { statuses?: Record<string, string> };
    assert.equal(bootData.statuses?.[botA.id], 'busy');
    assert.equal(bootData.statuses?.[botB.id], 'idle');

    // 模拟用户从 Bot A 切换到 Bot B：连真实 HTTP SSE 流打开 Bot B 会话，验证 connected 携带的 statuses 包含 botA: 'busy'
    const sseServer = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' });
    await new Promise<void>((resolve) => sseServer.once('listening', resolve));
    const ssePort = (sseServer.address() as import('node:net').AddressInfo).port;
    const sseBuffer = await new Promise<string>((resolve, reject) => {
      const req = http.get(
        `http://127.0.0.1:${ssePort}/api/events?conversationId=${encodeURIComponent(String(dmB.id))}`,
        (res) => {
          let buf = '';
          res.setEncoding('utf8');
          res.on('data', (chunk: string) => {
            buf += chunk;
            if (buf.includes('event: connected') && /\ndata: \{[^\n]+\}\n/.test(buf.slice(buf.indexOf('event: connected')))) {
              req.destroy();
              res.destroy();
              resolve(buf);
            }
          });
          res.on('error', () => {
            if (buf.includes('event: connected')) resolve(buf);
          });
        },
      );
      req.on('error', (err) => {
        if (!req.destroyed) reject(err);
      });
    });
    sseServer.closeAllConnections?.();
    await new Promise<void>((resolve) => sseServer.close(() => resolve()));

    const connectedDataMatch = sseBuffer.match(/event: connected\r?\ndata: ([^\r\n]+)/);
    assert.ok(connectedDataMatch, `SSE 响应中未找到 connected data: ${sseBuffer}`);
    const connectedPayload = JSON.parse(connectedDataMatch[1]) as { statuses?: Record<string, string> };
    assert.equal(connectedPayload.statuses?.[botA.id], 'busy');
    assert.equal(connectedPayload.statuses?.[botB.id], 'idle');

    // 放行回答，验证 botA 回到 idle 且发出 bot_status: idle
    releaseAnswer?.();
    await waitFor('botA 回到 idle 且发出 bot_status: idle', () => {
      const lastForA = [...statusEvents].reverse().find((ev) => ev.botId === botA.id);
      return platform.botStatuses()[botA.id] === 'idle' && lastForA?.status === 'idle';
    });
  } finally {
    off();
  }
});

test('分身生命周期 queued->running->completed 同样经 WorkRuntime apply 实时推送 bot_status 与 subagent SSE 事件', async () => {
  const botC = platform.store.createBot({
    name: 'WorkerBot',
    model: { provider: 'scripted', modelId: 'scripted-1' },
  });
  const dmC = await platform.ensureDmThread(botC.id);

  const statusEvents: Array<{ botId: string; status: 'idle' | 'busy' | 'waiting' }> = [];
  const subagentEvents: Array<{ id: string; botId: string; status: string; title: string }> = [];
  const off = platform.events.subscribe((event: PlatformEvent) => {
    if (event.type === 'bot_status') statusEvents.push(event.data);
    if (event.type === 'subagent' && event.data.botId === botC.id) subagentEvents.push(event.data);
  });

  // 同时挂一条真实 HTTP /api/events SSE 流，确认分身事件直推给未展开分身面板的前端
  const sseServer = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise<void>((resolve) => sseServer.once('listening', resolve));
  const ssePort = (sseServer.address() as import('node:net').AddressInfo).port;
  let sseBuffer = '';
  const sseReq = http.get(
    `http://127.0.0.1:${ssePort}/api/events?conversationId=${encodeURIComponent(String(dmC.id))}`,
    (res) => {
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        sseBuffer += chunk;
      });
    },
  );
  sseReq.on('error', () => {});

  try {
    await waitFor('SSE 连接就绪', () => sseBuffer.includes('event: connected'));
    assert.equal(platform.botStatuses()[botC.id], 'idle');
    const subagentEntered = armProviderHold();
    const spawned = await platform.work.spawnSubagent({
      conversationId: String(dmC.id),
      spec: '检查子代理状态同步',
      title: '分身状态测试',
    });
    assert.equal(spawned.ok, true, spawned.message);
    await subagentEntered;

    await waitFor('分身进入 running 后 botC 变为 busy 且发出 bot_status: busy 与 running subagent 事件', () => {
      return (
        platform.botStatuses()[botC.id] === 'busy' &&
        statusEvents.some((ev) => ev.botId === botC.id && ev.status === 'busy') &&
        subagentEvents.some((ev) => ev.status === 'running' && ev.title === '分身状态测试') &&
        sseBuffer.includes('event: subagent')
      );
    });

    releaseAnswer?.();
    await waitFor('分身结束后 botC 回到 idle 且发出 completed subagent 事件', () => {
      const lastForC = [...statusEvents].reverse().find((ev) => ev.botId === botC.id);
      const lastSub = [...subagentEvents].reverse()[0];
      return platform.botStatuses()[botC.id] === 'idle' && lastForC?.status === 'idle' && lastSub?.status === 'completed';
    });

    assert.ok(subagentEvents.some((ev) => ev.status === 'queued'), '派发时应发出 queued 事件');
    assert.ok(subagentEvents.some((ev) => ev.status === 'running'), '开始执行应发出 running 事件');
    assert.ok(subagentEvents.some((ev) => ev.status === 'completed'), '完成后应发出 completed 事件');
  } finally {
    sseReq.destroy();
    sseServer.closeAllConnections?.();
    await new Promise<void>((resolve) => sseServer.close(() => resolve()));
    off();
  }
});
