/**
 * G-7 用量账本（R-01 段 1）：`usage_daily` + `usage_cursor` + `recordUsageDelta()` 的三条独立判据。
 *
 * 规格 `docs/specs/remaining-work-plan.md` §1（R-01 判据③④⑤）与 §2.3。**本文件不挂 run 结束点**（那是段 2 / 段 3），
 * 所以每一例都用夹具直接造 `pi.usage` 的累积值 + 真实的 entry（`pi.assistant` / `pi.compaction`），再调账本函数。
 *
 * 数据目录是本进程私有的临时目录；`PI_BOT_NO_SERVE` 让平台起而不监听端口，全程不调任何 provider。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-usage-daily-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { createPlatform, Platform } = await import('../src/cli/create-platform.js');
const { BotDb } = await import('../src/db.js');
const { UsageDoc } = await import('@earendil-works/pi-durable');
const { recordUsageDelta, usageDayOf } = await import('../src/runtime/usage-ledger.js');

/** 没有 provider 调用；Bot 只是 `bot_id` 的来源与 dm 会话的宿主。 */
const PROVIDER = 'fixture';
const MODEL_ID = 'fixture-1';
const MODEL = { provider: PROVIDER, modelId: MODEL_ID };
/** `pi.usage.models` 的键就是 `provider/modelId`（pi-durable `recordUsage` 的拼法）。 */
const KEY = `${PROVIDER}/${MODEL_ID}`;
/** 夹具时区与时刻固定：`2026-03-01T20:00Z` 在 Tokyo 已经是 3 月 2 日，UTC 还是 3 月 1 日。 */
const TZ = 'Asia/Tokyo';
const NOW = Date.UTC(2026, 2, 1, 20, 0, 0);

type TestPlatform = InstanceType<typeof Platform>;
const platform: TestPlatform = createPlatform();
await platform.start();
after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

/** 一份 `Usage` 夹具：没给的字段补 0（provider 可以只报一部分，09-spec §2）。 */
function usageOf(part: {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  cost?: number;
  fromProvider?: boolean;
}): Record<string, unknown> {
  const input = part.input ?? 0;
  const output = part.output ?? 0;
  const cacheRead = part.cacheRead ?? 0;
  const cacheWrite = part.cacheWrite ?? 0;
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens: input + output + cacheRead + cacheWrite,
    cost: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: part.cost ?? 0,
      ...(part.fromProvider === true ? { totalFromProvider: true } : {}),
    },
  };
}

/** 一条助手响应 entry（`pi.assistant`，`model` 是 `[AssistantMessage]`，和生成器写的一致）。 */
function assistantEntry(usage: Record<string, unknown>) {
  return {
    kind: 'pi.assistant',
    model: [
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'ok' }],
        api: 'fixture',
        provider: PROVIDER,
        model: MODEL_ID,
        usage,
        stopReason: 'stop',
        timestamp: NOW,
      },
    ],
  } as never;
}

/** 一条压缩摘要 entry（`pi.compaction`，只带 `reason`，**没有**模型名）。 */
function compactionEntry() {
  return {
    kind: 'pi.compaction',
    model: [{ role: 'user', content: [{ type: 'text', text: 'summary' }], timestamp: NOW }],
    data: { reason: 'threshold' },
  } as never;
}

/**
 * 把一笔花费按 pi-durable `recordUsage` / `addUsage` 的写法累加进 `pi.usage.models`（`recordUsage` 不从包根导出）。
 * `totalFromProvider` 刻意只由**第一次**写入决定：真库的 `addUsage` 就不刷新它。
 */
async function addUsage(
  conversationId: string,
  key: string,
  usage: Record<string, unknown>,
  entry?: Record<string, unknown>,
): Promise<void> {
  await platform.harnessInstance.commit(async (tx) => {
    const doc = await tx.doc(UsageDoc, Number(conversationId) as never);
    const totals = doc.models as unknown as Record<string, Record<string, unknown>>;
    const existing = Object.hasOwn(totals, key) ? totals[key] : undefined;
    const cost = usage['cost'] as Record<string, number>;
    if (existing === undefined) {
      totals[key] = JSON.parse(JSON.stringify(usage)) as never;
    } else {
      for (const field of ['input', 'output', 'cacheRead', 'cacheWrite', 'totalTokens']) {
        existing[field] = Number(existing[field] ?? 0) + Number(usage[field] ?? 0);
      }
      const total = existing['cost'] as Record<string, unknown>;
      total['total'] = Number(total['total'] ?? 0) + cost['total'];
    }
    if (entry !== undefined) await tx.appendEntry(Number(conversationId) as never, entry as never);
  }, BACKGROUND_CONTEXT);
}

/** 把某个桶**改成**给定值：`replace` / 回滚 / 压缩重写之后累积值变小的样子。 */
async function rewriteUsage(conversationId: string, key: string, usage: Record<string, unknown>): Promise<void> {
  await platform.harnessInstance.commit(async (tx) => {
    const doc = await tx.doc(UsageDoc, Number(conversationId) as never);
    (doc.models as unknown as Record<string, Record<string, unknown>>)[key] = JSON.parse(JSON.stringify(usage)) as never;
  }, BACKGROUND_CONTEXT);
}

/** 调账本：模拟「这一次 run 的收尾」，一次真 commit（只读 `pi.usage`，写 `bot.db`）。 */
async function settle(conversationId: string, botId: string, now = NOW) {
  return platform.harnessInstance.commit(
    (tx) => recordUsageDelta({ db: platform.db.db, tx, conversationId, botId, now, timezone: TZ }),
    BACKGROUND_CONTEXT,
  );
}

/** 日表里这个 Bot 的行（按 model 排序，方便逐字对拍）。 */
function rowsOf(botId: string): Record<string, unknown>[] {
  return platform.db.db
    .prepare(
      `SELECT day, bot_id, model, input, output, cache_read, cache_write, cost, calls, estimated
         FROM usage_daily WHERE bot_id = ? ORDER BY model`,
    )
    .all(botId) as unknown as Record<string, unknown>[];
}

/** 收走 stderr：「负差量只写一行 warn」要能数，而不是靠肉眼看 `npm test` 的输出。 */
async function captureWarnings<T>(run: () => Promise<T>): Promise<{ result: T; warnings: string[] }> {
  const warnings: string[] = [];
  const original = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: unknown) => {
    warnings.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  try {
    return { result: await run(), warnings };
  } finally {
    process.stderr.write = original;
  }
}

test('③ 同一 run 重放两次：calls 与四列 token 都不变（幂等键是游标）', async () => {
  const bot = platform.store.createBot({ name: 'Replay', model: MODEL });
  const dm = await platform.ensureDmThread(bot.id);
  const cid = String(dm.id);

  await addUsage(
    cid,
    KEY,
    usageOf({ input: 100, output: 40, cacheRead: 30, cacheWrite: 10, cost: 0.25, fromProvider: true }),
    assistantEntry(usageOf({ input: 100, output: 40, cacheRead: 30, cacheWrite: 10, cost: 0.25, fromProvider: true })),
  );

  const first = await settle(cid, bot.id);
  assert.equal(first.day, '2026-03-02', 'day 按 timezone 切，不是 UTC 日期');
  assert.equal(first.timezone, TZ);
  assert.equal(first.rows.length, 1);
  assert.deepEqual(
    { ...first.rows[0] },
    {
      model: KEY,
      input: 100,
      output: 40,
      cacheRead: 30,
      cacheWrite: 10,
      cost: 0.25,
      calls: 1,
      estimated: 0,
    },
    'calls = 助手响应次数，四个 token 列与花费是这一轮的增量',
  );

  const before = rowsOf(bot.id);
  assert.equal(before.length, 1);
  assert.equal(before[0]?.['calls'], 1);

  // 同一次 commit 之后再读一遍：差量恒为 0，日表一个数都不动。
  const second = await settle(cid, bot.id);
  assert.deepEqual(second.rows, [], '重放没有新差量');
  assert.deepEqual(second.skipped, []);
  assert.deepEqual(rowsOf(bot.id), before, '重放之后日表逐字不变（calls 不会变成 2）');
});

test('④ 负差量：只 warn、该笔不入账、已有行不变，游标照常推进', async () => {
  const bot = platform.store.createBot({ name: 'Negative', model: MODEL });
  const dm = await platform.ensureDmThread(bot.id);
  const cid = String(dm.id);

  const usage = usageOf({ input: 100, output: 20, cost: 0.5, fromProvider: true });
  await addUsage(cid, KEY, usage, assistantEntry(usage));
  const first = await settle(cid, bot.id);
  assert.equal(first.rows.length, 1);
  const before = rowsOf(bot.id);
  assert.equal(before[0]?.['input'], 100);

  // replace / 回滚 / 压缩重写之后累积值变小：这一笔不能照加，否则今天已有的行会被抹掉。
  await rewriteUsage(cid, KEY, usageOf({ input: 40, output: 5, cost: 0.1, fromProvider: true }));
  const { result, warnings } = await captureWarnings(() => settle(cid, bot.id));
  assert.deepEqual(result.rows, [], '负差量不入账');
  assert.deepEqual(result.skipped, [KEY]);
  assert.equal(
    warnings.filter((line) => line.includes('went negative')).length,
    1,
    '每个负差量桶只写一行 warn，不刷屏',
  );
  assert.deepEqual(rowsOf(bot.id), before, '已有行一个数都不动');

  // 游标照常推进：下一笔正常花费仍然按增量入账（不会被负差量卡住）。
  await addUsage(cid, KEY, usageOf({ input: 5, output: 1, cost: 0.01 }));
  const third = await settle(cid, bot.id);
  assert.equal(third.rows.length, 1);
  assert.equal(third.rows[0]?.input, 5, '增量从负差量之后的新水位起算');
  assert.equal(third.rows[0]?.output, 1);
  assert.equal(rowsOf(bot.id)[0]?.['input'], 105, '负差量那一笔没有把那 60 个 input 减掉');
});

test('⑤ 中间发生压缩：差量里含压缩调用（calls 与 token 都算它，`tools` 桶不进表）', async () => {
  const bot = platform.store.createBot({ name: 'Compaction', model: MODEL });
  const dm = await platform.ensureDmThread(bot.id);
  const cid = String(dm.id);

  const assistant = usageOf({ input: 100, output: 20, cost: 0.1, fromProvider: true });
  const compaction = usageOf({ input: 900, output: 60, cacheRead: 400, cost: 0.4, fromProvider: true });
  await addUsage(cid, KEY, compaction, compactionEntry());
  await addUsage(cid, KEY, assistant, assistantEntry(assistant));
  // 工具桶：有花费、有 `calls`，但**不进表**（09-spec §2）。
  await addUsage(cid, 'tools', usageOf({ input: 0, output: 0 }));
  await platform.harnessInstance.commit(async (tx) => {
    const doc = await tx.doc(UsageDoc, Number(cid) as never);
    (doc.tools as unknown as Record<string, Record<string, unknown>>)['bash'] = usageOf({ output: 1000, cost: 9 }) as never;
  }, BACKGROUND_CONTEXT);

  const result = await settle(cid, bot.id, NOW + 1000);
  assert.equal(result.rows.length, 1, '只有 models 桶进表');
  const row = result.rows[0];
  assert.equal(row?.model, KEY);
  assert.equal(row?.calls, 2, '助手响应 + 压缩调用各一次');
  assert.equal(row?.input, 1000, '压缩的 900 个 input 进了差量');
  assert.equal(row?.output, 80);
  assert.equal(row?.cacheRead, 400);
  assert.equal(row?.cost, 0.5);
  const rows = rowsOf(bot.id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.['model'], KEY, '工具桶没有写成一行');
  assert.equal(rows[0]?.['calls'], 2);
});

test('老库自动补：两张表被 DROP 之后再 open 一次，migrate() 自己建回来（不停机）', () => {
  const file = path.join(data, 'legacy', 'bot.db');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const first = new BotDb(file);
  first.db.exec('DROP TABLE usage_daily; DROP TABLE usage_cursor;');
  const gone = first.db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'usage_%'")
    .all() as unknown as { name: string }[];
  assert.deepEqual(gone, [], '夹具：两张表先删掉，形如改动之前的老库');
  first.close();

  const reopened = new BotDb(file);
  try {
    const names = (
      reopened.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'usage_%' ORDER BY name")
        .all() as unknown as { name: string }[]
    ).map((row) => row.name);
    assert.deepEqual(names, ['usage_cursor', 'usage_daily'], '老的 bot.db 原地补齐两张表');
  } finally {
    reopened.close();
  }
});

test('day 切分与 `resolveDefaultTimezone` 无关的部分：同一时刻两个时区是两天', () => {
  assert.equal(usageDayOf(NOW, 'Asia/Tokyo'), '2026-03-02');
  assert.equal(usageDayOf(NOW, 'UTC'), '2026-03-01');
});
