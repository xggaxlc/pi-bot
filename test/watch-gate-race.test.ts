/**
 * G-61：`watch` 的并发名额闸门不能被「判定」与「真的占住」之间的那个 `await` 穿透。
 *
 * S-f（D182）把闸门放在 `wait` 的判定体里（`inFlightOthersOf()`，同步），名额真正落到盘上
 * （`setCheckRunId`）却在 `check` 相位，中间隔着 `runtime.commit()`（`wait` → `check` 的那次相位切换）。
 * 四只 `watch` 在**同一瞬间自然到点**时，四只判定都能在任何人占住名额之前数到 0 → 四个模型同时被拉起来，
 * 突破 `MAX_CONCURRENT_SCHEDULED_RUNS`。这条用例钉的就是这个：四只同时到点，同时在飞的检查数不许超过 3。
 *
 * **到点是真时钟**：四只闹钟的 `sleepUntil` 都被拨到同一个 `slot`（`pokeRoutines()` 是唯一合法的「换一只、
 * 让它在那个时刻醒」接口，只在这里用一次做**布置**），之后没有任何 poke、没有任何手动触发——四只是自己醒的。
 *
 * 断言口径选「假 provider 上同时开着的模型请求数」而不是「采样 `countRunningScheduledTasks()`」：前者是被闸门
 * 保护的那个资源本身（模型轮），后者是记账列；两个都数，资源那个必须恰好等于上限（少一个就说明这条用例没把四只
 * 都推到点上，成了空过）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-watch-gate-race-home-'));
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-watch-gate-race-data-'));
process.env.HOME = home;
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

/** `true` 时模型请求挂住不回：在飞数量才量得准（回了就掉下去了）。 */
let hold = false;
/** 现在有几个请求「已经收到、还没回」。 */
let open = 0;
/** 上面那个的高水位。 */
let maxOpen = 0;
const held: Array<() => void> = [];

const provider = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (chunk: Buffer) => chunks.push(chunk));
  req.on('end', () => {
    open += 1;
    if (open > maxOpen) maxOpen = open;
    let done = false;
    const respond = () => {
      if (done) return;
      done = true;
      open -= 1;
      if (res.destroyed || res.writableEnded) return;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const chunk = {
        id: `chunk-${Date.now()}`,
        object: 'chat.completion.chunk',
        created: 0,
        model: 'fake-1',
        // 每只 watch 的检查都说「没事」（空正文，D220）：这样不会开主运行，量到的并发只来自检查本身（G-61 的闸门）。
        choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }],
      };
      res.write(`data: ${JSON.stringify(chunk)}\n\n`);
      res.write(`data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    };
    if (hold) {
      held.push(respond);
      return;
    }
    respond();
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
        apiKey: 'fake-key',
        models: [{ id: 'fake-1', name: 'Fake', contextWindow: 100000, maxTokens: 1024 }],
      },
    },
  }),
);

const { app, platform } = await import('../src/server.js');
const { MAX_CONCURRENT_SCHEDULED_RUNS } = await import('../src/runtime/scheduler.js');
const { settleRoutines } = await import('./helpers/routine.js');

const fakeModel = { provider: 'fake', modelId: 'fake-1' };

async function newBot(name: string): Promise<string> {
  const bot = platform.store.createBot({ name, model: fakeModel });
  await platform.ensureDmThread(bot.id);
  return bot.id;
}

/** 建一只 `watch` 计划（N=10 分钟，先停着；用例自己把 `next_run_at` 拨到同一档）。 */
async function createWatch(botId: string, prompt: string): Promise<string> {
  const res = await app.request('/api/schedules', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ botId, kind: 'watch', every: '10m', enabled: false, timezone: 'UTC', title: prompt, prompt }),
  });
  assert.equal(res.status, 200, `create failed: ${await res.clone().text()}`);
  return ((await res.json()) as { id: string }).id;
}

/** 采样窗口里 `countRunningScheduledTasks()` 的高水位（记账列口径）。 */
async function sampleSlots(until: number): Promise<number> {
  let peak = 0;
  while (Date.now() < until) {
    peak = Math.max(peak, platform.db.countRunningScheduledTasks());
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return peak;
}

after(async () => {
  hold = false;
  while (held.length > 0) held.shift()!();
  provider.closeAllConnections();
  provider.close();
  await platform.stop();
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(data, { recursive: true, force: true });
});

test(`G-61 · 4 只 watch 同时自然到点：同时在飞的检查 ≤ ${MAX_CONCURRENT_SCHEDULED_RUNS}`, async () => {
  const botId = await newBot('watch-gate-race');
  const scheduleIds: string[] = [];
  for (let index = 0; index < MAX_CONCURRENT_SCHEDULED_RUNS + 1; index += 1) {
    scheduleIds.push(await createWatch(botId, `同时到点 ${index}`));
  }

  // 布置：四只的下一档 = 同一个未来时刻（1.5 秒后），然后**只在这里** poke 一次——它按计划行把四只闹钟换成
  // 新的，新的第一拍就是「还没到点 → 睡到 slot」。之后到点完全是真时钟：没有任何手动触发 / 再 poke。
  const slot = Date.now() + 1_500;
  for (const scheduleId of scheduleIds) {
    const row = platform.db.getScheduledTask(scheduleId)!;
    platform.db.upsertScheduledTask({ ...row, enabled: true, nextRunAt: slot });
  }
  await platform.scheduler.pokeRoutines();
  await settleRoutines(platform);

  // 四只都得真的睡到那个 slot（否则下面量到的并发不是「同时到点」）。
  const armed = scheduleIds.map((scheduleId) => platform.db.getScheduledTask(scheduleId)!);
  assert.equal(armed.filter((row) => row.nextRunAt === slot).length, 4, 'four plans wait for the same slot');

  hold = true;
  const peakSlots = await sampleSlots(slot + 2_500);

  const rows = scheduleIds.map((scheduleId) => platform.db.getScheduledTask(scheduleId)!);
  const checking = rows.filter((row) => (row.checkRunId ?? null) !== null).length;
  const detail =
    `model requests in flight = ${maxOpen} (limit ${MAX_CONCURRENT_SCHEDULED_RUNS}), ` +
    `peak scheduled slots = ${peakSlots}, plans holding a check slot = ${checking}`;

  // 资源闸门本身：同时在跑的模型轮不超过上限。旧写法这里会是 4（四只都过了闸才各自占位）。
  assert.equal(maxOpen, MAX_CONCURRENT_SCHEDULED_RUNS, `too many checks started at once: ${detail}`);
  // 记账列同一件事；顺带钉住「同一只计划只占一个名额」。
  assert.ok(peakSlots <= MAX_CONCURRENT_SCHEDULED_RUNS, `scheduled slots over the limit: ${detail}`);
  // 反空过：第 4 只**确实**被判过（它现在没有名额，正在等下一拍）。
  assert.equal(checking, MAX_CONCURRENT_SCHEDULED_RUNS, `the 4th plan must be waiting, not vanished: ${detail}`);
});
