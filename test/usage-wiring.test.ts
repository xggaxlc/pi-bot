/**
 * G-7 用量采集接线（R-01 段 2）：三个入口各跑**真的一轮**，看 `usage_daily` 有没有数、能不能累加、会不会重复。
 *
 * 段 1（`test/usage-daily.test.ts`）钉的是差量函数本身；本文件钉的是「谁在什么时候调它」：
 *
 * | 用例 | 钉的是 |
 * |---|---|
 * | DM 一轮 | `generation.afterRun` 钩子 → 一行，`calls` = 助手响应次数 |
 * | 重放同一轮 | 游标挡住：`calls` 与四个 token 列都不动 |
 * | 第二轮 | 差量**累加**到同一行（不是覆盖） |
 * | 压缩 | 一轮里压缩那次调用也进差量（`calls` > 1） |
 * | 定时运行 | 另一个入口（`deliverRoutineWork`）也出一行 |
 *
 * 模型是**脚本化 provider**（本地 `http` + openai-completions SSE，每请求固定 `usage`），不打任何真 provider。
 * token 数固定 1000/100，所以断言是算术，不是「大约多少」。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-usage-wiring-'));
const data = path.join(root, 'data');
fs.mkdirSync(data, { recursive: true });

// ------------------------------------------------------------------ scripted provider
/** 每个请求都报这一份 usage：`input` 是 prompt 减去 cache 之后的值（pi-ai 的 `parseChunkUsage` 口径）。 */
const PROMPT_TOKENS = 1200;
const COMPLETION_TOKENS = 120;
const CACHE_READ_TOKENS = 200;
/** 日表该记的 input = 1200 − 200（cacheRead 单列一桶，不重复算）。 */
const INPUT_PER_CALL = PROMPT_TOKENS - CACHE_READ_TOKENS;

/** 定时运行那一轮的提示词里带上它 → provider 答空正文（D220：没调收尾工具且正文为空 = 不找人，见 `shouldDeliverRunResult`）。 */
const SILENT_RUN_MARKER = 'SILENT-RUN-7F';

let requestSeq = 0;
const requests: { seq: number; userText: string }[] = [];

const lastUserText = (body: unknown): string => {
  const messages = (body as { messages?: { role?: string; content?: unknown }[] })?.messages ?? [];
  const users = messages.filter((message) => message.role === 'user');
  const last = users[users.length - 1];
  const content = last?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((part) => (typeof part === 'string' ? part : (part as { text?: string }).text ?? '')).join('\n');
  }
  return '';
};

const provider = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (part) => (raw += part));
  req.on('end', () => {
    if (res.destroyed || res.writableEnded) return;
    requestSeq += 1;
    const seq = requestSeq;
    let body: unknown = {};
    try {
      body = JSON.parse(raw);
    } catch {
      // 保持 {}：下面的答案不依赖它
    }
    const userText = lastUserText(body);
    requests.push({ seq, userText });
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    const chunk = (delta: unknown, finish: string | null) =>
      res.write(
        `data: ${JSON.stringify({
          id: 'chatcmpl-scripted',
          object: 'chat.completion.chunk',
          created: 1,
          model: 'scripted-1',
          choices: [{ index: 0, delta, finish_reason: finish }],
        })}\n\n`,
      );
    // 定时运行那一例要它**静默**（空正文 = 不叫醒所属 Bot）：否则收尾会往 DM 交一轮叫醒，多出一次请求。
    const content = userText.includes(SILENT_RUN_MARKER) ? '' : `第 ${seq} 次响应`;
    chunk({ role: 'assistant', content }, null);
    chunk({}, 'stop');
    // `include_usage` 的那一个块：choices 为空、usage 在顶层（pi-ai 读的就是它）。
    res.write(
      `data: ${JSON.stringify({
        id: 'chatcmpl-scripted',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'scripted-1',
        choices: [],
        usage: {
          prompt_tokens: PROMPT_TOKENS,
          completion_tokens: COMPLETION_TOKENS,
          total_tokens: PROMPT_TOKENS + COMPLETION_TOKENS,
          prompt_tokens_details: { cached_tokens: CACHE_READ_TOKENS },
        },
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
        apiKey: 'test-key',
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

const { platform } = await import('../src/server.js');
/**
 * 收口本身（`AppThread` 读 + 差量函数）挂在 `Platform` 的私有字段 `usagePost` 上：M-g 的用例把 `Platform` 的公开方法
 * 逐个钉死（`test/mg-memory-service.test.ts`），所以这里不为测试加一个公开方法，按 `compaction-gate.test.ts` 的先例
 * 从字段上取——测的是**真**收口，不是复制一份。
 */
const usagePost = (platform as unknown as { usagePost: (conversationId: string) => Promise<unknown> }).usagePost;
const { conversationIdOf } = await import('../src/domain/conversation-id.js');
const ctx = BACKGROUND_CONTEXT;
const PROVIDER = 'scripted';
const MODEL_ID = 'scripted-1';
/** `pi.usage.models` 的键就是 `provider/modelId`（pi-durable `recordUsage` 的拼法）。 */
const MODEL_KEY = `${PROVIDER}/${MODEL_ID}`;

// ------------------------------------------------------------------ helpers
interface UsageRow {
  day: string;
  bot_id: string;
  model: string;
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
  cost: number;
  calls: number;
  estimated: number;
}

/** `usage_daily` 里这个 Bot 的行（主键 day+bot+model；用例都是同一天、同一个模型）。 */
function usageRows(botId: string): UsageRow[] {
  return platform.db.db
    .prepare(
      `SELECT day, bot_id, model, input, output, cache_read, cache_write, cost, calls, estimated
         FROM usage_daily WHERE bot_id = ? ORDER BY model`,
    )
    .all(botId) as unknown as UsageRow[];
}

/** `usage_cursor` 的水位（`last_entry_id`）：第二轮必须往前走，重放必须不动。 */
function cursorOf(conversationId: string): { models: string; lastEntryId: number } | undefined {
  const row = platform.db.db
    .prepare('SELECT models, last_entry_id FROM usage_cursor WHERE conversation_id = ?')
    .get(conversationId) as { models?: unknown; last_entry_id?: unknown } | undefined;
  if (!row) return undefined;
  return { models: String(row.models ?? ''), lastEntryId: Number(row.last_entry_id ?? 0) };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(label: string, check: () => boolean | Promise<boolean>, ms = 30_000): Promise<void> {
  const start = Date.now();
  for (;;) {
    if (await check()) return;
    if (Date.now() - start > ms) assert.fail(`超时：${label}`);
    await sleep(25);
  }
}

/** 一条 DM / 一轮的收尾：答案进转录 **且** 这个 Bot 回到 idle（`afterRun` 钩子在 run 结束前跑完）。 */
async function waitRound(botId: string, conversationId: string, needle: string): Promise<void> {
  await waitFor(`「${needle}」这一轮跑完`, async () => {
    const entries = await platform.transcript(conversationId, 200);
    const answered = entries.some((entry) => entry.text.includes(needle));
    return answered && platform.botStatuses()[botId] === 'idle';
  });
}

let botSeq = 0;
async function newBot(
  label: string,
  extra?: { plugins?: { config?: Record<string, Record<string, unknown>> } },
): Promise<{ botId: string; dmId: string }> {
  botSeq += 1;
  const bot = platform.store.createBot({
    name: `${label}-${botSeq}`,
    model: { provider: PROVIDER, modelId: MODEL_ID },
    ...(extra?.plugins ? { plugins: extra.plugins } : {}),
  });
  const dm = await platform.ensureDmThread(bot.id);
  return { botId: bot.id, dmId: String(dm.id) };
}

after(async () => {
  await platform.stop();
  provider.close();
  fs.rmSync(root, { recursive: true, force: true });
});

// ------------------------------------------------------------------ 1. DM 一轮
/** 用例 1/2/3 共用同一只 Bot 与同一只 DM（累加与重放都在这一份 `pi.usage` 上看）。 */
const dmCase = { botId: '', dmId: '' };

test('DM 一轮：收口处记一行，calls = 助手响应次数', async () => {
  const { botId, dmId } = await newBot('USAGE-DM');
  dmCase.botId = botId;
  dmCase.dmId = dmId;

  const expected = requestSeq + 1;
  await platform.sendUserMessage({ botId, text: '第一轮' });
  await waitRound(botId, dmId, `第 ${expected} 次响应`);

  const rows = usageRows(botId);
  assert.equal(rows.length, 1, `一轮只该有一行：${JSON.stringify(rows)}`);
  const row = rows[0]!;
  assert.equal(row.model, MODEL_KEY);
  assert.equal(row.input, INPUT_PER_CALL);
  assert.equal(row.output, COMPLETION_TOKENS);
  assert.equal(row.cache_read, CACHE_READ_TOKENS);
  assert.equal(row.cache_write, 0);
  assert.equal(row.calls, 1, 'calls 是助手响应次数');
  assert.equal(row.estimated, 1, '目录估价（provider 没实报 cost）就是 1');
  assert.ok(cursorOf(dmId)!.lastEntryId > 0, '游标要落在会话的水位上');
  assert.equal(requests.filter((request) => request.userText.includes('第一轮')).length, 1, '一轮只有一次请求');
});

// ------------------------------------------------------------------ 2. 重放同一轮
test('重放同一轮的收口：游标挡住，calls 与四个 token 列都不动', async () => {
  const before = usageRows(dmCase.botId)[0]!;
  const cursorBefore = cursorOf(dmCase.dmId)!;

  // 收尾跑两次 = 同一轮被重放两次（`afterRun` 与 `deliverTerminalWork` 就是这么叠加的）。
  await usagePost(dmCase.dmId);
  await usagePost(dmCase.dmId);

  const after = usageRows(dmCase.botId)[0]!;
  assert.equal(after.calls, before.calls, 'calls 不能被重放加一遍');
  assert.equal(after.input, before.input);
  assert.equal(after.output, before.output);
  assert.equal(after.cache_read, before.cache_read);
  assert.equal(after.cache_write, before.cache_write);
  assert.deepEqual(cursorOf(dmCase.dmId)!.lastEntryId, cursorBefore.lastEntryId, '重放不推进游标');
});

// ------------------------------------------------------------------ 3. 第二轮累加
test('第二轮：差量累加到同一行，游标往前走到新的水位', async () => {
  const before = usageRows(dmCase.botId)[0]!;
  const cursorBefore = cursorOf(dmCase.dmId)!;

  const expected = requestSeq + 1;
  await platform.sendUserMessage({ botId: dmCase.botId, text: '第二轮' });
  await waitRound(dmCase.botId, dmCase.dmId, `第 ${expected} 次响应`);

  const rows = usageRows(dmCase.botId);
  assert.equal(rows.length, 1, '同一天同一个模型还是一行（不是新行）');
  const row = rows[0]!;
  assert.equal(row.calls, before.calls + 1, '第二轮的 1 次响应加在旧行上');
  assert.equal(row.input, before.input + INPUT_PER_CALL, 'token 累加，不覆盖');
  assert.equal(row.output, before.output + COMPLETION_TOKENS);
  assert.equal(row.cache_read, before.cache_read + CACHE_READ_TOKENS);
  assert.ok(cursorOf(dmCase.dmId)!.lastEntryId > cursorBefore.lastEntryId, '游标要前进');
});

// ------------------------------------------------------------------ 4. 一轮里发生压缩
test('一轮里发生压缩：压缩那次调用也进差量（calls > 1）', async () => {
  // 关闭后台 DM 蒸馏，避免压缩前的 distill-dm 并发额外记入同一天行，隔离验证压缩本身的账本差量。
  const { botId, dmId } = await newBot('USAGE-COMPACT', { plugins: { config: { memory: { autoReview: 'off' } } } });
  const expected = requestSeq + 1;
  await platform.sendUserMessage({ botId, text: '压缩前的一轮' });
  await waitRound(botId, dmId, `第 ${expected} 次响应`);

  const before = usageRows(botId)[0]!;
  assert.equal(before.calls, 1);

  // 真压缩：`Conversation.compact()` 是**一次真的模型调用**（脚本化 provider 照常报 usage），并写 `pi.compaction`
  // 条目。压缩条目不携带模型名，账本把它归到本批花费最大的桶——所以 `calls` 变成 2（1 次响应 + 1 次压缩）。
  // 压缩要有「可压缩的东西」：默认 `keepRecentTokens` 是两万 token，这一小段转录根本切不出 cut（`selectCut`
  // 返回 undefined = 没有可压缩的，任务直接完成、**不调模型**）。把它压到 1 才能真的跑一次摘要调用。
  const { saveCompactionSettings } = await import('../src/domain/compaction.js');
  saveCompactionSettings({ enabled: true, reserveTokens: 16384, keepRecentTokens: 1, backgroundTokens: 0 });

  const conversation = await platform.harnessInstance.conversation(conversationIdOf(dmId), ctx);
  assert.ok(conversation, 'DM 会话应该在');
  const compacting = await conversation!.compact(undefined, ctx);
  await platform.harnessInstance.waitForTask(compacting, ctx);

  await usagePost(dmId);

  const rows = usageRows(botId);
  assert.equal(rows.length, 1);
  const after = rows[0]!;
  assert.equal(after.calls, before.calls + 1, '压缩那次调用算一次响应');
  assert.equal(after.input, before.input + INPUT_PER_CALL, '压缩的 token 也在同一桶里');
  assert.equal(after.output, before.output + COMPLETION_TOKENS);
});

// ------------------------------------------------------------------ 5. 定时运行
test('定时运行：另一个入口也记一行（deliverRoutineWork）', async () => {
  const { botId } = await newBot('USAGE-ROUTINE');
  const created = await platform.createScheduledTask({
    botId,
    title: '用量巡检',
    // 提示词里带标记 → provider 答空正文 → 这一轮不叫醒所属 Bot（否则 DM 那一轮会多记一次，断言就没法算准）。
    prompt: `只回一句 ${SILENT_RUN_MARKER}`,
    kind: 'every',
    everyMs: 600_000,
    timezone: 'UTC',
    enabled: false,
  });
  assert.equal(created.ok, true, created.ok === false ? created.message : '');
  const scheduleId = (created as { ok: true; schedule: { id: string } }).schedule.id;

  const launched = await platform.scheduler.triggerNow(scheduleId);
  assert.equal(launched.ok, true, launched.ok === false ? launched.message : '');
  await waitFor('定时运行收尾', () => platform.db.getScheduledTask(scheduleId)?.runningRunId === null);
  await waitFor('日表出一行', () => usageRows(botId).length === 1);

  const row = usageRows(botId)[0]!;
  assert.equal(row.model, MODEL_KEY);
  assert.equal(row.calls, 1, '一轮定时运行 = 1 次响应（静默，没有叫醒那一轮）');
  assert.equal(row.input, INPUT_PER_CALL);
  assert.equal(row.output, COMPLETION_TOKENS);
});

// ------------------------------------------------------------------ 6. 工单 / 分身
test('工单 / 分身会话一轮：deliverTerminalWork 也记一行（第三个入口）', async () => {
  const { botId, dmId } = await newBot('USAGE-SUBAGENT');
  const spawned = await platform.work.spawnSubagent({ conversationId: dmId, spec: '写一句话', title: '用量子任务' });
  assert.equal(spawned.ok, true, spawned.message);

  await waitFor('工单 / 分身入口出一行', () => usageRows(botId).length === 1);
  const row = usageRows(botId)[0]!;
  // 回执会再在父 DM 里跑一轮（那是模型调用，也该记），所以这里只钉**不变式**：每次响应一行 token。
  assert.ok(row.calls >= 1, '至少这一轮的执行会话被记上了');
  assert.equal(row.input, row.calls * INPUT_PER_CALL, 'input 与 calls 同比例（没有重复计、也没有漏）');
  assert.equal(row.output, row.calls * COMPLETION_TOKENS);
});
