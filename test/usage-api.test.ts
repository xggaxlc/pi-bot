/**
 * G-7 用量接口（R-02）：`GET /api/usage` 的窗口、聚合、两个派生值，与三种失败形状。
 *
 * 判据来自 remaining-work-plan §1（R-02）与 §2（G-7）：① 默认今天闭区间、带 `timezone`（也支持显式多天闭区间）；
 * ② `from` / `to` 非法或 `from > to` → 400 且 body 有固定 `code`；③ `totalTokens` = 四列相加、`cacheHitRatio`
 * 分母为 0 时是 `null`；④ 读失败时 body **不含** SQLite 原文（G-16 的教训）。
 *
 * 夹具直接往 `usage_daily` 插行（写侧是 R-01 的账本，由 `test/usage-daily.test.ts` 钉着）：这一层测的是读，不是采集。
 * 数据目录是本进程私有的临时目录，`PI_BOT_NO_SERVE` 让平台起而不监听端口，全程不调 provider。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-usage-api-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');
const { resolveDefaultTimezone } = await import('../src/domain/cron.js');
const { createUsageSchema, shiftUsageDay, usageDayOf, USAGE_DEFAULT_DAYS } = await import(
  '../src/runtime/usage-ledger.js'
);

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

/** 服务端时区与「今天」按同一个函数算，测试与路由不会各算一天。 */
const TZ = resolveDefaultTimezone();
const TODAY = usageDayOf(Date.now(), TZ);

interface Plant {
  day: string;
  botId?: string;
  model?: string;
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  calls?: number;
}

/** 往日表插一行（表结构与写侧同一份，见 `createUsageSchema()`）。 */
function plant(part: Plant): void {
  platform.db.db
    .prepare(
      `INSERT OR REPLACE INTO usage_daily
         (day, bot_id, model, input, output, cache_read, cache_write, cost, calls, estimated)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      part.day,
      part.botId ?? 'bot-1',
      part.model ?? 'fixture/model-1',
      part.input ?? 0,
      part.output ?? 0,
      part.cacheRead ?? 0,
      part.cacheWrite ?? 0,
      0,
      part.calls ?? 0,
      0,
    );
}

interface UsageBody {
  timezone: string;
  from: string;
  to: string;
  botId?: string;
  rows: Array<{
    day: string;
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    calls: number;
    totalTokens: number;
    cacheHitRatio: number | null;
  }>;
  total: UsageBody['rows'][number];
  bots: Array<{
    botId: string;
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    calls: number;
    totalTokens: number;
    cacheHitRatio: number | null;
  }>;
  models: Array<{
    model: string;
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    calls: number;
    totalTokens: number;
    cacheHitRatio: number | null;
  }>;
}

async function get(query = ''): Promise<{ status: number; body: UsageBody }> {
  const response = await app.request(`/api/usage${query}`);
  return { status: response.status, body: (await response.json()) as UsageBody };
}

test('日历日加减跨月 / 跨年 / 闰日（默认窗口的算术基座）', () => {
  assert.equal(USAGE_DEFAULT_DAYS, 1);
  assert.equal(shiftUsageDay('2026-03-01', -1), '2026-02-28');
  assert.equal(shiftUsageDay('2026-01-01', -1), '2025-12-31');
  assert.equal(shiftUsageDay('2024-03-01', -1), '2024-02-29', '闰年 2 月 29 日不能算丢');
  assert.equal(shiftUsageDay('2026-11-12', -(USAGE_DEFAULT_DAYS - 1)), '2026-11-12');
  assert.equal(shiftUsageDay('2026-11-12', -6), '2026-11-06');
});

test('默认窗口：今天（当天闭区间）、带 timezone；显式 7 天闭区间不含第 8 天', async () => {
  plant({ day: TODAY, botId: 'bot-window', input: 100, output: 20, cacheRead: 30, cacheWrite: 5, calls: 3 });
  plant({ day: shiftUsageDay(TODAY, -3), botId: 'bot-window', input: 10, output: 2, cacheRead: 0, cacheWrite: 0 });
  plant({ day: shiftUsageDay(TODAY, -6), botId: 'bot-window', input: 1, output: 1, cacheRead: 0, cacheWrite: 0 });
  plant({ day: shiftUsageDay(TODAY, -7), botId: 'bot-window', input: 999, output: 999, cacheRead: 999, cacheWrite: 999 });

  // 不带 from/to：默认只查今天
  const { status, body } = await get();
  assert.equal(status, 200);
  assert.equal(body.timezone, TZ, '时区名要带回去：切天用的是服务端时区');
  assert.equal(body.to, TODAY, 'to 默认是今天');
  assert.equal(body.from, TODAY, 'from 默认也是今天（只看当天）');
  assert.deepEqual(
    body.rows.map((row) => row.day),
    [TODAY],
    '默认窗口只返回今天一行',
  );
  assert.equal(body.botId, undefined, '没给 botId 就不回这个键');
  assert.equal(body.rows[0]!.calls, 3);
  assert.equal(body.total.calls, 3);

  // 显式最近 7 天闭区间：含今天与往前 6 天，排除第 8 天
  const week = await get(`?from=${shiftUsageDay(TODAY, -6)}&to=${TODAY}`);
  assert.equal(week.status, 200);
  assert.deepEqual(
    week.body.rows.map((row) => row.day),
    [TODAY, shiftUsageDay(TODAY, -3), shiftUsageDay(TODAY, -6)],
    '一天一行、按天倒序；第 8 天不在窗口里',
  );
});

test('聚合与 totalTokens：一天一行（跨 Bot / 跨模型求和），total 是各列求和', async () => {
  // 同一天两个模型 + 两个 Bot，接口按天折叠成一行；四列 token 各自相加。
  plant({ day: '2026-01-10', botId: 'bot-a', model: 'p/m1', input: 100, output: 20, cacheRead: 30, cacheWrite: 5, calls: 2 });
  plant({ day: '2026-01-10', botId: 'bot-b', model: 'p/m2', input: 10, output: 2, cacheRead: 3, cacheWrite: 1, calls: 1 });
  plant({ day: '2026-01-11', botId: 'bot-a', model: 'p/m1', input: 7, output: 3, cacheRead: 1, cacheWrite: 0, calls: 1 });

  const { status, body } = await get('?from=2026-01-10&to=2026-01-11');
  assert.equal(status, 200);
  assert.deepEqual(body.rows.map((row) => row.day), ['2026-01-11', '2026-01-10']);

  const day10 = body.rows[1]!;
  assert.equal(day10.input, 110);
  assert.equal(day10.output, 22);
  assert.equal(day10.cacheRead, 33);
  assert.equal(day10.cacheWrite, 6);
  assert.equal(day10.calls, 3);
  assert.equal(day10.totalTokens, 110 + 22 + 33 + 6, 'totalTokens = input + output + cacheRead + cacheWrite');

  assert.equal(body.total.input, 117);
  assert.equal(body.total.output, 25);
  assert.equal(body.total.cacheRead, 34);
  assert.equal(body.total.cacheWrite, 6);
  assert.equal(body.total.calls, 4);
  assert.equal(body.total.totalTokens, 117 + 25 + 34 + 6);
  assert.equal(
    body.total.totalTokens,
    body.rows.reduce((sum, row) => sum + row.totalTokens, 0),
    'total 必须是各行相加，不是另一套口径',
  );
});

test('cacheHitRatio：分母为 0 时是 null（不是 0、不是 NaN）', async () => {
  // 2026-02-01：只有 output，prompt 侧三列全 0 → 分母 0。
  plant({ day: '2026-02-01', botId: 'bot-ratio', input: 0, output: 500, cacheRead: 0, cacheWrite: 0, calls: 1 });
  // 2026-02-02：prompt = 20 + 80 + 0 = 100，命中 80 → 0.8。
  plant({ day: '2026-02-02', botId: 'bot-ratio', input: 20, output: 5, cacheRead: 80, cacheWrite: 0, calls: 1 });

  const { status, body } = await get('?from=2026-02-01&to=2026-02-02');
  assert.equal(status, 200);
  const day1 = body.rows[1]!;
  const day2 = body.rows[0]!;
  assert.equal(day1.totalTokens, 500, 'output 单独也计入总 token');
  assert.equal(day1.cacheHitRatio, null, '没有 prompt token 时命中率是 null，不是 0');
  assert.equal(day2.cacheHitRatio, 0.8);
  assert.equal(body.total.cacheHitRatio, 0.8, 'total 的比例用求和的分子分母重算（80 / 100）');

  // 全零窗口：two 天都不带 prompt token 时，total 也必须是 null。
  plant({ day: '2026-02-03', botId: 'bot-ratio', input: 0, output: 1, cacheRead: 0, cacheWrite: 0 });
  const zero = await get('?from=2026-02-03&to=2026-02-03');
  assert.equal(zero.body.rows[0]!.cacheHitRatio, null);
  assert.equal(zero.body.total.cacheHitRatio, null, '分母为 0 的 total 也不能退化成 0');
  assert.ok(!Number.isNaN(zero.body.total.cacheHitRatio as number), 'NaN 不是 null 的替身');
});

test('?botId= 只筛 Bot、不换分组；未知 Bot 是空结果不是报错', async () => {
  plant({ day: '2026-03-05', botId: 'bot-x', input: 10, output: 1, cacheRead: 0, cacheWrite: 0, calls: 1 });
  plant({ day: '2026-03-05', botId: 'bot-y', input: 20, output: 2, cacheRead: 0, cacheWrite: 0, calls: 2 });

  const all = await get('?from=2026-03-05&to=2026-03-05');
  assert.equal(all.body.rows.length, 1, '两个 Bot 同一天 → 仍是一行');
  assert.equal(all.body.rows[0]!.input, 30);
  assert.equal(all.body.rows[0]!.calls, 3);

  const filtered = await get('?from=2026-03-05&to=2026-03-05&botId=bot-x');
  assert.equal(filtered.status, 200);
  assert.equal(filtered.body.botId, 'bot-x');
  assert.equal(filtered.body.rows.length, 1);
  assert.equal(filtered.body.rows[0]!.input, 10, '筛过之后只剩这个 Bot 的数');
  assert.equal(filtered.body.total.calls, 1);

  const unknown = await get('?botId=bot-nobody');
  assert.equal(unknown.status, 200, '筛一个不存在的 Bot 是空结果（它不是路径参数，不发明 404）');
  assert.deepEqual(unknown.body.rows, []);
  assert.equal(unknown.body.total.totalTokens, 0);
  assert.equal(unknown.body.total.cacheHitRatio, null);
});

test('排名：bots / models 按窗口总 token 从高到低（同分按 id 升序），?botId= 后两边只剩该 Bot', async () => {
  // 跨两天、三个 Bot、三个模型。bot-b 与 bot-c 总 token 同为 200（bot-b 在前）；
  // mid/model-c 与 zeta/model-b 同为 200（mid 在前）。数字特意让「各天比例平均」与「求和后重算」不等。
  plant({ day: '2026-04-10', botId: 'bot-a', model: 'alpha/model-a', input: 100, output: 20, cacheRead: 30, cacheWrite: 5, calls: 2 });
  plant({ day: '2026-04-10', botId: 'bot-b', model: 'zeta/model-b', input: 50, output: 10, cacheRead: 40, cacheWrite: 0, calls: 2 });
  plant({ day: '2026-04-10', botId: 'bot-c', model: 'mid/model-c', input: 0, output: 100, cacheRead: 0, cacheWrite: 0, calls: 5 });
  plant({ day: '2026-04-11', botId: 'bot-a', model: 'zeta/model-b', input: 10, output: 5, cacheRead: 85, cacheWrite: 0, calls: 1 });
  plant({ day: '2026-04-11', botId: 'bot-c', model: 'alpha/model-a', input: 100, output: 0, cacheRead: 0, cacheWrite: 0, calls: 1 });
  plant({ day: '2026-04-11', botId: 'bot-b', model: 'mid/model-c', input: 20, output: 20, cacheRead: 60, cacheWrite: 0, calls: 4 });

  const { status, body } = await get('?from=2026-04-10&to=2026-04-11');
  assert.equal(status, 200);

  // 按天的 rows 仍是原来的倒序与合计，不因新增排名而改变。
  assert.deepEqual(body.rows.map((row) => row.day), ['2026-04-11', '2026-04-10']);
  assert.equal(body.rows[1]!.totalTokens, 355);
  assert.equal(body.rows[0]!.totalTokens, 300);
  assert.equal(body.total.totalTokens, 655);
  assert.equal(body.total.calls, 15);

  assert.deepEqual(
    body.bots.map((bot) => bot.botId),
    ['bot-a', 'bot-b', 'bot-c'],
    'bots 按总 token 从高到低；bot-b / bot-c 同为 200 时按 botId 升序',
  );
  assert.deepEqual(body.bots.map((bot) => bot.totalTokens), [255, 200, 200]);
  assert.equal(body.bots[0]!.input, 110);
  assert.equal(body.bots[0]!.cacheRead, 115);
  assert.equal(body.bots[0]!.calls, 3);
  assert.equal(body.bots[0]!.cacheHitRatio, 0.5, '命中率由窗口求和的分子分母重算（115 / 230），不是各天比例平均');
  assert.equal(body.bots[1]!.cacheHitRatio, 100 / 170);
  assert.equal(body.bots[2]!.cacheHitRatio, 0, '分母大于 0 但零命中是真 0，不是 null');

  assert.deepEqual(
    body.models.map((model) => model.model),
    ['alpha/model-a', 'mid/model-c', 'zeta/model-b'],
    'models 按总 token 从高到低；同为 200 时按 model 字符串升序；名字是库里存的供应商/模型原样',
  );
  assert.deepEqual(body.models.map((model) => model.totalTokens), [255, 200, 200]);
  assert.equal(body.models[0]!.calls, 3);
  assert.equal(body.models[1]!.cacheHitRatio, 0.75);
  assert.equal(body.models[2]!.cacheHitRatio, 125 / 185);

  // ?botId= 只是筛选：按天、bots、models 三边都只剩这个 Bot 的数（bots 只剩一行）。
  const filtered = await get('?from=2026-04-10&to=2026-04-11&botId=bot-a');
  assert.equal(filtered.status, 200);
  assert.deepEqual(filtered.body.bots.map((bot) => bot.botId), ['bot-a']);
  assert.equal(filtered.body.bots[0]!.totalTokens, 255);
  assert.deepEqual(
    filtered.body.models.map((model) => [model.model, model.totalTokens]),
    [
      ['alpha/model-a', 155],
      ['zeta/model-b', 100],
    ],
    '筛了 bot-a 后，models 只算 bot-a 的用量（alpha 不再是跨 Bot 的 255）',
  );
  assert.deepEqual(filtered.body.rows.map((row) => row.day), ['2026-04-11', '2026-04-10']);
  assert.equal(filtered.body.total.totalTokens, 255);
});

test('from / to 非法 → 400 + 固定 code（invalid_from / invalid_to）', async () => {
  const badFrom = await app.request('/api/usage?from=2026-13-01');
  assert.equal(badFrom.status, 400);
  const badFromBody = (await badFrom.json()) as { error: string; code: string };
  assert.equal(badFromBody.code, 'invalid_from');
  assert.ok(badFromBody.error.length > 0, '给一句人话，但前端只按 code 分支');

  const calendar = await app.request('/api/usage?from=2026-02-31');
  assert.equal(calendar.status, 400, '2 月 31 日不是合法日历日，不能被 Date 进位糊过去');
  assert.equal(((await calendar.json()) as { code: string }).code, 'invalid_from');

  const badTo = await app.request('/api/usage?to=yesterday');
  assert.equal(badTo.status, 400);
  assert.equal(((await badTo.json()) as { code: string }).code, 'invalid_to');
});

test('from > to → 400 + invalid_range；from === to 是合法的一天', async () => {
  const inverted = await app.request('/api/usage?from=2026-03-02&to=2026-03-01');
  assert.equal(inverted.status, 400);
  const body = (await inverted.json()) as { error: string; code: string };
  assert.equal(body.code, 'invalid_range');

  const same = await get('?from=2026-03-05&to=2026-03-05');
  assert.equal(same.status, 200, '闭区间的边界：同一天是合法的（不能把 from === to 也拦掉）');
  assert.equal(same.body.rows.length, 1);

  const empty = await get('?from=&to=');
  assert.equal(empty.status, 200, '空串按「没给」处理，回落默认窗口');
  assert.equal(empty.body.from, TODAY);
  assert.equal(empty.body.to, TODAY);
});

test('读失败：500 + 固定 code，正文不含 SQLite 原文（G-16 的教训）', async () => {
  // 正控：表在的时候这条路由是 200，下面那次 500 才归因得到「表没了」。
  assert.equal((await get('?from=2026-03-05&to=2026-03-05')).status, 200);
  platform.db.db.exec('DROP TABLE usage_daily');
  try {
    const response = await app.request('/api/usage?from=2026-03-05&to=2026-03-05');
    assert.equal(response.status, 500);
    const text = await response.text();
    assert.ok(!/SQLITE_/i.test(text), `SQLITE_* 不外泄：${text}`);
    assert.ok(!/no such table/i.test(text), `「no such table」不外泄：${text}`);
    assert.ok(!/usage_daily/.test(text), '连表名都不给');
    const body = JSON.parse(text) as { error: string; code: string };
    assert.equal(body.code, 'usage_unavailable');
    assert.equal(typeof body.error, 'string');
    assert.ok(body.error.length > 0);
  } finally {
    createUsageSchema(platform.db.db);
  }
  // 表补回来之后同一条路由恢复 200：证明那次 500 只跟读失败有关，不是参数或路由的问题。
  const recovered = await app.request('/api/usage?from=2026-03-05&to=2026-03-05');
  assert.equal(recovered.status, 200);
});
