/**
 * issue #646 的一半：`/api/events` 的**初始化窗口**里发生的记忆写入不能丢。
 *
 * 病根（`src/server.ts` 的 SSE handler）：连接一建立就先订阅 EventBus，然后异步读快照。这段窗口里
 * `initializing === true`，只缓冲 `ext_card` / `ext_state` / `followup` / `memory` 这几种「前端没有别的补拉
 * 通道」的事件；`memory` 原先不在其中，于是「打开工作台 → 模型正好用 `memory` 工具写了一条」这一下，
 * 这条连接永远收不到，卡片上的用量就停在旧值（前端只在挂载和收到事件时取数，而补拉只在重连时发生）。
 *
 * 这条用例把窗口真的撑开（`platform.transcriptWindow` 卡在一个手动放行的 Promise 上），在窗口里落盘一条
 * 记忆，然后检查这条连接的字节流里有没有 `memory` 帧。
 *
 * 负对照（已手工跑过 mutation）：把 `'memory'` 从 `src/server.ts` 的缓冲白名单里删掉 → 本文件唯一的用例红
 * （`memory` 帧一个都没有，因为 `initializing` 期间非白名单事件直接 return，不会补发）。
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

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-memory-init-'));
const data = path.join(root, 'data');
fs.mkdirSync(data, { recursive: true });

process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');
type Platform = (typeof import('../src/runtime/platform.js'))['Platform'];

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
  fs.rmSync(root, { recursive: true, force: true });
});

interface SseEvent {
  event: string;
  data: unknown;
}

/** 读到 `connected` 为止（`connected` 是初始化的最后一步：快照 + 缓冲区重放都在它前面）。 */
async function readSseUntilConnected(urlPath: string, timeoutMs = 8000): Promise<SseEvent[]> {
  const raw = await new Promise<string>((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const req = http.get(`http://127.0.0.1:${port}${urlPath}`, (res) => {
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        buf += chunk;
        // `connected` 的 data 是 JSON（`{"at":…}`），等到它整帧到齐再收网，别把同批字节截断。
        if (/event: connected\ndata: \{[\s\S]*?\n\n/.test(buf)) {
          req.destroy();
          res.destroy();
          finish(() => resolve(buf));
        }
      });
      res.on('end', () => finish(() => resolve(buf)));
      res.on('error', () => finish(() => resolve(buf)));
    });
    req.on('error', (err) => finish(() => reject(err)));
    const timer = setTimeout(() => {
      req.destroy();
      finish(() => reject(new Error(`readSseUntilConnected timed out after ${timeoutMs}ms for ${urlPath}`)));
    }, timeoutMs);
  });

  const events: SseEvent[] = [];
  for (const frame of raw.split(/\r?\n\r?\n/)) {
    const lines = frame.split(/\r?\n/).filter(Boolean);
    let event = 'message';
    const dataLines: string[] = [];
    for (const line of lines) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    if (dataLines.length === 0) continue;
    const joined = dataLines.join('\n');
    try {
      events.push({ event, data: JSON.parse(joined) });
    } catch {
      events.push({ event, data: joined });
    }
  }
  return events;
}

test('/api/events：初始化窗口（等快照）里落盘的 memory 事件被缓冲并重放，不会丢', async () => {
  const bot = platform.store.createBot({ name: 'MemoryInitWindowBot', model: { provider: 'mock', modelId: 'mock' } });
  const dm = await platform.ensureDmThread(bot.id);
  const cid = String(dm.id);

  let releaseInit!: () => void;
  const initGate = new Promise<void>((resolve) => {
    releaseInit = resolve;
  });
  let markEntered!: () => void;
  const enteredInit = new Promise<void>((resolve) => {
    markEntered = resolve;
  });

  const originalWindow = platform.transcriptWindow.bind(platform);
  (platform as unknown as { transcriptWindow: Platform['transcriptWindow'] }).transcriptWindow = (async (
    ...args: Parameters<Platform['transcriptWindow']>
  ) => {
    markEntered();
    await initGate;
    return originalWindow(...args);
  }) as Platform['transcriptWindow'];

  try {
    const reading = readSseUntilConnected(`/api/events?conversationId=${encodeURIComponent(cid)}`);

    // 走到这里说明：这条 SSE 已经订阅了 EventBus（订阅在快照读之前），并且卡在快照里 ——
    // 也就是 `initializing === true` 的真实窗口，不是模拟出来的布尔量。
    await enteredInit;

    const write = platform.memory.apply(
      'bot',
      { action: 'add', content: '初始化窗口里写下的一条记忆' },
      bot,
      { botId: bot.id, conversationId: cid, source: 'tool' },
    );
    assert.equal(write.ok, true, '记忆必须真的落盘（否则没有可重放的事件）');

    releaseInit();
    const events = await reading;
    const names = events.map((event) => event.event);
    assert.ok(names.includes('snapshot'), `连接仍然先收到快照：${names.join(',')}`);

    const memoryFrames = events.filter((event) => event.event === 'memory');
    assert.equal(memoryFrames.length, 1, `初始化窗口里的 memory 事件必须重放一次，实际帧序列：${names.join(',')}`);
    assert.deepEqual(
      memoryFrames[0]!.data,
      { scope: 'bot', botId: bot.id },
      '重放的事件体与总线上的事件体一致（前端据此决定谁来刷新）',
    );

    // 顺序：远在 `connected` 之前重放，前端在 connected 的处理里做的补拉不会和它打架。
    assert.ok(
      names.indexOf('memory') < names.indexOf('connected'),
      `memory 帧必须在 connected 之前到达：${names.join(',')}`,
    );
  } finally {
    // 万一断言炸在中间，别把 gate 留成永远吊着的 Promise
    releaseInit();
    (platform as unknown as { transcriptWindow: Platform['transcriptWindow'] }).transcriptWindow = originalWindow;
  }
});
