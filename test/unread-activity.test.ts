/**
 * R-07（D198）段 1：`activity` 事件。
 *
 * 侧栏未读以前是前端每 60 秒拉一次 `/api/unread`（`src/routes/threads.ts:26`）：一条回复最多等一分钟才亮，
 * 白烧请求。段 1 在「会改变未读数」的写路径上推一条 `activity`，段 2 才摘轮询——所以这里**只说后端**，
 * `web/` 一个字都不动，`/api/unread` 的语义与形状也不动。
 *
 * 四个挂点（`events.publish` 与 D187 的 `task` 事件同一个模式，不另造广播机制）：
 * 1. 一条**算未读**的 entry 落到某个 dm 上（助手一轮结束、跨 Bot 消息、定时结果卡 —— 都由
 *    `ConversationService.subscribe` 的追加回调叫 `onUnreadAppended`）；
 * 2. 工单 `queued→running`（`WorkService.markRunning`）；
 * 3. 工单终态（`markSettled` / `markCancelled` / `markFailed`）—— 2、3 共用 `notifyStatusChange`；
 * 4. 工单回执入库就是 1：回执是父会话（派单方 dm）里的 `app.bot-message`，同一条追加路径。
 *
 * 这张表是要钉住的东西（不许「只发个空壳让前端自己猜」）：
 *
 * | 用例 | 判定 |
 * |---|---|
 * | 1 | 助手回复落库 → 真 SSE 流里收到 `activity`，行里的未读从 0 变 1，且与 `/api/unread` 的行逐字相同 |
 * | 2 | 反控：用户自己发的 `app.chat` 已经落库，但不推 `activity`（未读是「给我看的回复」） |
 * | 3 | 工单 `queued→running` 推 `reason:'task'`；回执入库推 `reason:'entry'` |
 * | 4 | `/api/unread` 返回结构不变（老页面 / 断线重连还要用它） |
 *
 * 假 provider 是为了让「助手回复」真的落库（`watch-check.test.ts` 同一套写法）；
 * 实例是**真的监听了一个端口**的：`fetch` 读 `/api/events` 的字节流，这条用例要证明的是「事件过网络」，
 * 不是「`events.publish` 被调过」。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { serve } from '@hono/node-server';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-unread-activity-home-'));
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-unread-activity-data-'));
process.env.HOME = home;
process.env.PI_BOT_DATA = data;
// `PI_BOT_NO_SERVE` 必须留 `'1'`：这个文件自己起监听（见下面 `serve({ port: 0 })`），平台再去绑 3210 就会撞端口。
process.env.PI_BOT_NO_SERVE = '1';

/** 模型这一轮说什么。每条用例自己改。 */
let replyText = '收到。';
/** 非空时，provider 的回包等这个闸门 —— 用来造「用户那条已落库、助手那条还没来」的窗口（反控要用）。 */
let gate: Promise<void> | undefined;

const provider = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (chunk: Buffer) => chunks.push(chunk));
  req.on('end', () => {
    void (async () => {
      if (gate) await gate;
      if (res.destroyed || res.writableEnded) return;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const chunk = {
        id: `chunk-${Date.now()}`,
        object: 'chat.completion.chunk',
        created: 0,
        model: 'fake-1',
        choices: [{ index: 0, delta: { role: 'assistant', content: replyText }, finish_reason: null }],
      };
      res.write(`data: ${JSON.stringify(chunk)}\n\n`);
      res.write(`data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    })();
  });
});

await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve));
const providerPort = (provider.address() as AddressInfo).port;
fs.mkdirSync(path.join(home, '.pi', 'agent'), { recursive: true });
fs.writeFileSync(
  path.join(home, '.pi', 'agent', 'models.json'),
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
);

const { app, platform } = await import('../src/server.js');

// 真监听一个端口（0 = 让内核挑）：`/api/events` 的字节流必须真的从 socket 上读回来。
const listener = serve({ fetch: app.fetch, port: 0 });
await new Promise<void>((resolve, reject) => {
  listener.once('listening', () => resolve());
  listener.once('error', reject);
});
const base = `http://127.0.0.1:${(listener.address() as AddressInfo).port}`;

after(async () => {
  // 一条活着的 SSE 不会自己结束（服务端只每 20 秒 ping 一次）：先掐掉连接，否则 `close()` 会一直等它。
  listener.closeAllConnections();
  await new Promise<void>((resolve) => listener.close(() => resolve()));
  await platform.stop();
  provider.closeAllConnections();
  provider.close();
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(data, { recursive: true, force: true });
});

const fakeModel = { provider: 'fake', modelId: 'fake-1' };

/** The row `/api/unread` hands out for one bot (`{ bots: [...] }`). */
interface UnreadRow {
  botId: string;
  conversationId: string;
  latestSeq: number;
  recentSeqs: number[];
  latestAt?: number;
  readSeq?: number;
}

interface ReadPayload {
  botId: string;
  readSeq: number;
  updatedAt: number;
}

/** 事件体（`ActivityEvent`，`src/runtime/events.ts`）。回执里的形状与它一致。 */
interface ActivityPayload {
  bots: UnreadRow[];
  total: number;
  reason: 'entry' | 'task';
}

/**
 * 前端 `web/src/lib/unread.ts` 的 `unreadCount()`，逐字抄一份（判据必须与浏览器同源，否则「0 → 1」说的不是同一件事）：
 * 水线之前的一律不算；`recentSeqs` 全被水线盖住时，用 `latestSeq` 兜一条。服务端不存水线（那是 localStorage）。
 */
const unreadCount = (row: UnreadRow, watermark: number): number => {
  const count = row.recentSeqs.filter((seq) => seq > watermark).length;
  if (count > 0) return count;
  return row.latestSeq > watermark ? 1 : 0;
};

/**
 * 一律用 `node:http` + `agent: false`，不用 `fetch`：全局 fetch 的 undici 连接池会把空闲 socket 留在池里，
 * 文件跑完（平台已 stop、server 已 close）进程还不退出。`agent: false` = 一个请求一个连接，响应完就关。
 */
function request(method: string, url: string, body?: unknown): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body), 'utf8');
    const req = http.request(
      `${base}${url}`,
      {
        method,
        agent: false,
        headers: payload ? { 'content-type': 'application/json', 'content-length': String(payload.length) } : {},
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }));
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function getJson<T>(url: string): Promise<T> {
  const response = await request('GET', url);
  assert.equal(response.status, 200, `GET ${url}`);
  return JSON.parse(response.text) as T;
}

async function postJson(url: string, body: unknown): Promise<{ status: number; text: string }> {
  return await request('POST', url, body);
}

/** `/api/unread` 里某只 Bot 的那一行（没有就是全零的一行）。 */
async function unreadRow(botId: string): Promise<UnreadRow> {
  const body = await getJson<{ bots: UnreadRow[] }>('/api/unread');
  return body.bots.find((row) => row.botId === botId) ?? { botId, conversationId: '', latestSeq: 0, recentSeqs: [] };
}

interface Stream {
  activities: ActivityPayload[];
  reads: ReadPayload[];
  close: () => void;
}

/**
 * 读 `/api/events` 的原始 SSE 流，把 `activity` 事件攒起来。
 *
 * 刻意**不过滤 `conversationId`**：侧栏那条流本来就不是「盯着一个会话」的（D45：一条连接同时带会话与全局事件），
 * 这里要的正是「别的 Bot 的回复也能从这条流上收到」。字节是按 `\n\n` 分帧、`event:` / `data:` 两行读的 ——
 * 走的就是浏览器 EventSource 看到的那份协议。
 */
function openStream(): Promise<Stream> {
  return new Promise((resolve, reject) => {
    const activities: ActivityPayload[] = [];
    const reads: ReadPayload[] = [];
    let buffer = '';
    const req = http.get(`${base}/api/events`, { agent: false }, (res) => {
      assert.equal(res.statusCode, 200);
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        buffer += chunk;
        let at = buffer.indexOf('\n\n');
        while (at >= 0) {
          const block = buffer.slice(0, at);
          buffer = buffer.slice(at + 2);
          const event = /^event: (.+)$/m.exec(block)?.[1];
          const payload = /^data: (.+)$/m.exec(block)?.[1];
          if (event === 'activity' && payload) activities.push(JSON.parse(payload) as ActivityPayload);
          if (event === 'read' && payload) reads.push(JSON.parse(payload) as ReadPayload);
          at = buffer.indexOf('\n\n');
        }
      });
      // 关流之后 ECONNRESET 之类的错误不该冒成未处理异常。
      res.on('error', () => {});
      resolve({ activities, reads, close: () => req.destroy() });
    });
    req.on('error', (error) => reject(error));
  });
}

async function waitFor(predicate: () => boolean | Promise<boolean>, what: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A fresh bot on the fake provider, plus its dm conversation id. */
async function newBot(name: string): Promise<{ id: string; dm: string }> {
  const bot = platform.store.createBot({ name, model: fakeModel });
  const dm = String((await platform.ensureDmThread(bot.id)).id);
  return { id: bot.id, dm };
}

// ---------------------------------------------------------------- 1. 正控：助手回复
test('助手回复落库 → SSE 流里收到 activity，未读数 0 → 1', async () => {
  gate = undefined;
  replyText = '这是助手的一轮回复。';
  const bot = await newBot('ActivityReply');
  assert.equal(unreadCount(await unreadRow(bot.id), 0), 0, '发之前没有未读');

  const stream = await openStream();
  try {
    const response = await postJson(`/api/bots/${bot.id}/messages`, { text: '在吗' });
    assert.equal(response.status, 200);
    await waitFor(() => stream.activities.length > 0, '助手回复的 activity');
    const event = stream.activities[0]!;
    assert.equal(event.total, 1);
    assert.equal(event.reason, 'entry');
    assert.equal(event.bots.length, 1);
    const row = event.bots[0]!;
    assert.equal(row.botId, bot.id);
    assert.equal(row.conversationId, bot.dm);
    assert.equal(row.recentSeqs.length, 1, '一条回复 = 一条未读（用户那句不算）');
    assert.ok(row.latestSeq > 0);
    assert.equal(unreadCount(row, 0), 1, '水线 0 时未读数就是 1');
    // 事件里的行必须与「再去拉一次 /api/unread」逐字相同 —— 段 2 摘掉轮询之后，前端就靠这个等价性。
    assert.deepEqual(await unreadRow(bot.id), row);
  } finally {
    stream.close();
  }
});

// ---------------------------------------------------------------- 2. 反控：自己说的话
test('反控：用户自己发的 app.chat 落库了，但不推 activity', async () => {
  replyText = '闸门放开之后才有这一条。';
  const bot = await newBot('ActivityUser');
  let release!: () => void;
  gate = new Promise<void>((resolve) => {
    release = () => {
      gate = undefined;
      resolve();
    };
  });
  const stream = await openStream();
  try {
    assert.equal((await postJson(`/api/bots/${bot.id}/messages`, { text: '我自己说的一句' })).status, 200);
    // 用户那条**真的落库了**：同一个写入路径跑过，钩子有机会被叫 —— 它只是不算未读。
    await waitFor(
      async () => (await platform.transcript(bot.dm)).some((entry) => entry.role === 'user'),
      '用户消息落库',
    );
    assert.equal(unreadCount(await unreadRow(bot.id), 0), 0, '自己说的话不涨未读');
    await sleep(500);
    assert.equal(stream.activities.length, 0, '自己说的话不推 activity');

    release();
    await waitFor(() => stream.activities.length > 0, '闸门放开后的回复');
    const row = stream.activities.at(-1)!.bots[0]!;
    assert.equal(row.recentSeqs.length, 1, '只有助手那条算未读');
    assert.equal(unreadCount(row, 0), 1);
  } finally {
    stream.close();
    release();
  }
});

// ---------------------------------------------------------------- 3. 工单：状态变化 + 回执入库
test('工单 queued→running 与终态推 reason:task；回执入库推 reason:entry', async () => {
  gate = undefined;
  replyText = '执行完毕，结论见正文。';
  const delegator = await newBot('ActivityRequester');
  const executor = await newBot('ActivityExecutor');

  const stream = await openStream();
  try {
    const response = await postJson('/api/tasks', {
      fromBotId: delegator.id,
      toBotId: executor.id,
      title: 'R-07 回执用例',
      spec: '读一遍规格，然后回一句话。',
    });
    assert.equal(response.status, 200);
    const { task } = JSON.parse(response.text) as { task: { id: string } };

    // 挂点 2：queued→running。受影响的两行都在（执行方那一行在跑，派单方那一行等回执）。
    await waitFor(
      () => stream.activities.some((event) => event.reason === 'task'),
      '工单状态变化的 activity',
    );
    const statusEvent = stream.activities.find((event) => event.reason === 'task')!;
    const botIds = statusEvent.bots.map((row) => row.botId);
    assert.deepEqual(botIds.sort(), [delegator.id, executor.id].sort());
    assert.equal(statusEvent.total, 2, 'total = 这次事件里带了几行');

    // 挂点 3：终态（D249 完成即直投，随后即产生回执入库 activity）。
    await waitFor(async () => {
      const status = platform.db.getTask(task.id)?.status;
      return status === 'completed' || status === 'failed' || status === 'timeout' || status === 'cancelled';
    }, '工单终态');

    // 挂点 4：回执入库 —— 父会话（派单方 dm）里的 app.bot-message。
    await waitFor(
      () => stream.activities.some((event) => event.reason === 'entry' && event.bots.some((row) => row.botId === delegator.id)),
      '回执入库的 activity',
    );
    const receiptEvent = stream.activities.find(
      (event) => event.reason === 'entry' && event.bots.some((row) => row.botId === delegator.id),
    )!;
    const receiptRow = receiptEvent.bots.find((row) => row.botId === delegator.id)!;
    assert.equal(receiptRow.conversationId, delegator.dm);
    assert.ok(receiptRow.recentSeqs.length >= 1, '回执自己就是一条未读');
    // 回执叫醒了派单方，它还会回一句 —— 所以这里不咬死「行相同」，只咬死「事件里的那些 seq 都在」。
    const later = await unreadRow(delegator.id);
    assert.ok(later.latestSeq >= receiptRow.latestSeq);
    for (const seq of receiptRow.recentSeqs) assert.ok(later.recentSeqs.includes(seq), `seq ${seq} 在 /api/unread 里也在`);
  } finally {
    stream.close();
  }
});

// ---------------------------------------------------------------- 4. 回归：/api/unread 不动
test('/api/unread 的返回结构不变（老页面 / 断线重连还要用）', async () => {
  const body = await getJson<Record<string, unknown>>('/api/unread');
  assert.deepEqual(Object.keys(body), ['bots'], '顶层只有 bots');
  const rows = body.bots as UnreadRow[];
  assert.ok(rows.length > 0);
  const allowedKeys = new Set(['botId', 'conversationId', 'latestSeq', 'recentSeqs', 'latestAt', 'readSeq']);
  for (const row of rows) {
    for (const key of ['botId', 'conversationId', 'latestSeq', 'recentSeqs']) {
      assert.ok(key in row, `缺少必需字段 ${key}`);
    }
    for (const key of Object.keys(row)) {
      assert.ok(allowedKeys.has(key), `出现未预期字段 ${key}`);
    }
    assert.equal(typeof row.latestSeq, 'number');
    assert.ok(Array.isArray(row.recentSeqs));
    if (row.latestSeq > 0) {
      assert.equal(typeof row.latestAt, 'number', '有消息时应带 latestAt');
      assert.ok((row.latestAt ?? 0) > 0, 'latestAt 应为正毫秒时间戳');
    } else if (row.latestAt !== undefined) {
      assert.equal(typeof row.latestAt, 'number');
      assert.ok(row.latestAt > 0);
    }
  }
});

// ---------------------------------------------------------------- 5. 跨端已读水线：POST /api/bots/:id/read + read SSE + /api/unread
test('POST /api/bots/:id/read 参数与未知 Bot 校验', async () => {
  const missing = await postJson('/api/bots/no-such-bot/read', { seq: 1 });
  assert.equal(missing.status, 404);

  const bot = await newBot('read-validate');
  const negative = await postJson(`/api/bots/${encodeURIComponent(bot.id)}/read`, { seq: -1 });
  assert.equal(negative.status, 400);

  const nonInt = await postJson(`/api/bots/${encodeURIComponent(bot.id)}/read`, { seq: 1.5 });
  assert.equal(nonInt.status, 400);

  const badBody = await postJson(`/api/bots/${encodeURIComponent(bot.id)}/read`, {});
  assert.equal(badBody.status, 400);
});

test('POST /api/bots/:id/read 单调落库、广播 SSE read 且随 /api/unread 与 activity 返回', async () => {
  gate = undefined;
  replyText = '第一条回复';
  const bot = await newBot('read-sync');
  const stream = await openStream();
  try {
    const firstSend = await postJson(`/api/bots/${encodeURIComponent(bot.id)}/messages`, { text: '你好' });
    assert.equal(firstSend.status, 200);
    await waitFor(
      () => stream.activities.some((event) => event.bots.some((row) => row.botId === bot.id)),
      '第一条回复 activity',
    );
    const firstRow = await unreadRow(bot.id);
    assert.equal(firstRow.readSeq, undefined);
    assert.ok(firstRow.latestSeq > 0);

    // 1. 推进到 firstRow.latestSeq：返回 200、推 SSE read、/api/unread 带上 readSeq
    const mark1 = await postJson(`/api/bots/${encodeURIComponent(bot.id)}/read`, { seq: firstRow.latestSeq });
    assert.equal(mark1.status, 200);
    const parsed1 = JSON.parse(mark1.text) as { ok: boolean; botId: string; readSeq: number; updatedAt: number };
    assert.equal(parsed1.ok, true);
    assert.equal(parsed1.botId, bot.id);
    assert.equal(parsed1.readSeq, firstRow.latestSeq);
    assert.ok(parsed1.updatedAt > 0);

    await waitFor(
      () => stream.reads.some((event) => event.botId === bot.id && event.readSeq === firstRow.latestSeq),
      '第一次 SSE read 事件',
    );
    const afterMark1 = await unreadRow(bot.id);
    assert.equal(afterMark1.readSeq, firstRow.latestSeq);
    assert.equal(unreadCount(afterMark1, afterMark1.readSeq ?? 0), 0);

    // 2. 过期/更低 seq：单调不倒退，不重复推 SSE read
    const readsBeforeStale = stream.reads.filter((event) => event.botId === bot.id).length;
    const stale = await postJson(`/api/bots/${encodeURIComponent(bot.id)}/read`, {
      seq: Math.max(0, firstRow.latestSeq - 1),
    });
    assert.equal(stale.status, 200);
    const parsedStale = JSON.parse(stale.text) as { ok: boolean; botId: string; readSeq: number; updatedAt: number };
    assert.equal(parsedStale.readSeq, firstRow.latestSeq);
    assert.equal(parsedStale.updatedAt, parsed1.updatedAt);
    await sleep(150);
    assert.equal(stream.reads.filter((event) => event.botId === bot.id).length, readsBeforeStale);

    // 3. 下一条回复触发的 activity 也保留 readSeq=firstRow.latestSeq，然后再次推进到新 latestSeq
    replyText = '第二条回复';
    const secondSend = await postJson(`/api/bots/${encodeURIComponent(bot.id)}/messages`, { text: '再来一句' });
    assert.equal(secondSend.status, 200);
    await waitFor(
      () =>
        stream.activities.some((event) =>
          event.bots.some((row) => row.botId === bot.id && row.latestSeq > firstRow.latestSeq),
        ),
      '第二条回复 activity',
    );
    const secondActivity = stream.activities.find((event) =>
      event.bots.some((row) => row.botId === bot.id && row.latestSeq > firstRow.latestSeq),
    )!;
    const secondRow = secondActivity.bots.find((row) => row.botId === bot.id)!;
    assert.equal(secondRow.readSeq, firstRow.latestSeq);
    assert.equal(unreadCount(secondRow, secondRow.readSeq), 1);

    const mark2 = await postJson(`/api/bots/${encodeURIComponent(bot.id)}/read`, { seq: secondRow.latestSeq });
    assert.equal(mark2.status, 200);
    await waitFor(
      () => stream.reads.some((event) => event.botId === bot.id && event.readSeq === secondRow.latestSeq),
      '第二次 SSE read 事件',
    );
    assert.equal((await unreadRow(bot.id)).readSeq, secondRow.latestSeq);
  } finally {
    stream.close();
  }
});

// ---------------------------------------------------------------- 6. 原生 pi.assistant latestAt
test('原生 pi.assistant 回复（无 data.at）时 latestAt 取 model[0].timestamp，晚于用户消息', async () => {
  replyText = '延迟后的原生助手回复。';
  const bot = await newBot('ActivityLatestAt');
  let release!: () => void;
  gate = new Promise<void>((resolve) => {
    release = () => {
      gate = undefined;
      resolve();
    };
  });
  const stream = await openStream();
  try {
    assert.equal((await postJson(`/api/bots/${bot.id}/messages`, { text: '先发一条用户消息' })).status, 200);
    await waitFor(
      async () => (await platform.transcript(bot.dm)).some((entry) => entry.role === 'user'),
      '用户消息落库',
    );
    const userEntry = (await platform.transcript(bot.dm)).find((entry) => entry.role === 'user')!;
    const userTs = userEntry.ts;
    assert.ok(userTs > 0, '用户消息应有正时间戳');

    await sleep(80);
    release();
    await waitFor(
      () => stream.activities.some((event) => event.bots.some((row) => row.botId === bot.id && row.latestSeq > 0)),
      '延迟后的原生助手回复 activity',
    );
    const event = stream.activities.find((e) => e.bots.some((r) => r.botId === bot.id && r.latestSeq > 0))!;
    const sseRow = event.bots.find((r) => r.botId === bot.id)!;
    const apiRow = await unreadRow(bot.id);
    assert.ok(
      typeof sseRow.latestAt === 'number' && sseRow.latestAt > userTs,
      `SSE latestAt (${sseRow.latestAt}) 应晚于用户消息 ts (${userTs})`,
    );
    assert.ok(
      typeof apiRow.latestAt === 'number' && apiRow.latestAt > userTs,
      `/api/unread latestAt (${apiRow.latestAt}) 应晚于用户消息 ts (${userTs})`,
    );
  } finally {
    stream.close();
    release();
  }
});
