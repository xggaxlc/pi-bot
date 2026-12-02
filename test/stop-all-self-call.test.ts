import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

/**
 * G-60（`docs/archive/refactor/09-gaps.md` 2k）：**模型在 DM 里调 `stop_all_work` 会自锁**。
 *
 * 出事的是「发起停止的这一轮」：`Platform.stopAllWork` 第一步曾无条件
 * `await conversation.abort(ctx)`，而 `Conversation.abort()` 的合同是「撤掉排队输入、把这一轮标记中止，**等到
 * idle 才 resolve**」——正在执行这个工具的那只 tool task 就是它要等的那批 work 之一，于是自己等自己：这一轮永远
 * `running=true`、provider 只收到 1 次请求、界面像卡死（实测 4 分钟不返回）。别的活确实停了。
 *
 * `test/stop-all.test.ts` 从头到尾没有覆盖这条路径：它走的是界面按钮那条（`platform.stopAllWork(...)`），
 * 调用方**不在**那一轮里，`abort()` 等得到 idle。所以这里用**脚本化 provider + 真 harness**：模型在第一次请求里
 * 真的调 `stop_all_work`，断言的是「这一轮自己」的四件事：
 *
 * | # | 断言 | 旧写法会怎样 |
 * |---|---|---|
 * | ① | 工具调用 **2 秒内**返回（工具结果落进 transcript） | 永不返回（用例超时） |
 * | ② | 返回后这一轮**结束**（`running === false`），且没有再要第二次模型请求 | 永远运行中 |
 * | ③ | 别的在途工作（工单 / 分身）已 `cancelled` | 停在 `abort()` 上，后面几步根本走不到 |
 * | ④ | 排队的两条用户消息**一条不少、顺序不变**，随后照原序被处理（D118） | 同上 |
 *
 * ④ 的口径刻意写成「不撤回」：自调用路径不再 abort 本会话，队列原地不动 —— 没有撤回就没有可丢的，比
 * 「撤回再按原序回放」更硬。界面按钮那条路仍然走 `abortWithQueueRecovery`，一个字没改（`test/stop-all.test.ts` 锁着）。
 *
 * 端口与网络：provider 是 `127.0.0.1` 上一个本地 http 服务（`listen(0)`），模型目录写在临时 `HOME` 里，
 * `PI_BOT_NO_SERVE=1` 不起 pi-bot 自己的 HTTP 服务。
 */

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-g60-home-'));
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-g60-data-'));
process.env.HOME = home;
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

// ---------------------------------------------------------------- 脚本化 provider

/** 这条请求属于哪个用例：认会话里第一条用户消息里的记号；认不出来的是背景噪声。 */
function routeKey(messages: { role?: string; content?: unknown }[]): string {
  const first = messages.find((message) => message.role === 'user');
  const marker = textOf(first?.content).match(/G60-[A-Z0-9]+-1/);
  return marker ? marker[0] : 'background';
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) =>
        typeof part === 'object' && part && 'text' in part ? String((part as { text: string }).text) : '',
      )
      .join('\n');
  }
  return '';
}

function sse(res: http.ServerResponse): void {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
}

function chunk(res: http.ServerResponse, delta: Record<string, unknown>, finish: string | null): void {
  res.write(
    `data: ${JSON.stringify({
      id: 'chatcmpl-g60',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'fake-g60',
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`,
  );
}

function answer(res: http.ServerResponse, text: string): void {
  sse(res);
  chunk(res, { role: 'assistant', content: text }, null);
  chunk(res, {}, 'stop');
  res.write('data: [DONE]\n\n');
  res.end();
}

function toolCall(res: http.ServerResponse, call: { name: string; args: unknown }): void {
  sse(res);
  chunk(
    res,
    {
      role: 'assistant',
      content: '',
      tool_calls: [
        {
          index: 0,
          id: `call_${Math.random().toString(36).slice(2, 8)}`,
          type: 'function',
          function: { name: call.name, arguments: JSON.stringify(call.args) },
        },
      ],
    },
    null,
  );
  chunk(res, {}, 'tool_calls');
  res.write('data: [DONE]\n\n');
  res.end();
}

/** 每一次请求：属于哪个用例、是第几次、什么时候到（①的时间基准）。 */
const requestLog: { key: string; index: number; at: number }[] = [];
const counts = new Map<string, number>();
/** 回答**之前**要做的副作用：用来在模型干活时往队列里塞用户消息（真实场景就是这样排上队的）。 */
const beforeReply = new Map<string, () => Promise<void>>();

const provider = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (part) => (raw += part));
  req.on('end', async () => {
    let body: any = {};
    try {
      body = JSON.parse(raw);
    } catch {
      // 解析不了也照常回一句，别让一次坏请求把整轮跑挂。
    }
    const messages: any[] = Array.isArray(body?.messages) ? body.messages : [];
    const key = routeKey(messages);
    const index = (counts.get(key) ?? 0) + 1;
    counts.set(key, index);
    requestLog.push({ key, index, at: Date.now() });

    const hook = index === 2 ? beforeReply.get(key) : undefined;
    if (hook) {
      beforeReply.delete(key);
      await hook();
    }
    // `stop_all_work` 是延迟载入工具：第一次先 `tool_search`，第二次调 `stop_all_work`。之后（排队的消息被接着处理）正常答一句。
    if (index === 1 && key !== 'background') {
      toolCall(res, { name: 'tool_search', args: { query: 'stop_all_work' } });
      return;
    }
    if (index === 2 && key !== 'background') {
      toolCall(res, { name: 'stop_all_work', args: { reason: '用户说全停掉' } });
      return;
    }
    answer(res, '收到。');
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
        apiKey: 'test-key',
        models: [{ id: 'fake-g60', name: 'Fake', contextWindow: 100_000, maxTokens: 2048 }],
      },
    },
  }),
);

const { platform } = await import('../src/server.js');

const ctx = BACKGROUND_CONTEXT;
const fakeModel = { provider: 'fake', modelId: 'fake-g60' };
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * 夹具行上的 `runtime_task_id` 指向不存在的 harness 任务（这里没有真跑工单），`cancelTask` 会去 abort 它；
 * 与 `test/stop-all.test.ts` 同一个做法：把它换成记录器，判定仍走生产那条 `cancelTask` 递归。
 */
const aborted: string[] = [];
const harness = platform.harnessInstance;
const originalAbortTask = harness.abortTask.bind(harness);
(harness as unknown as { abortTask: unknown }).abortTask = async (id: number) => {
  aborted.push(String(id));
  return 'marked';
};

after(async () => {
  (harness as unknown as { abortTask: unknown }).abortTask = originalAbortTask;
  await platform.stop();
  await new Promise<void>((resolve) => provider.close(() => resolve()));
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(data, { recursive: true, force: true });
});

async function waitFor(what: string, check: () => boolean | Promise<boolean>, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`等不到${what}（${timeoutMs / 1000}s 超时）`);
    await sleep(20);
  }
}

/** 这个 Bot 的 dm 会话语柄：发出的用户消息就是走它。 */
async function dmHandle(botId: string) {
  const conversation = await platform.ensureDmThread(botId);
  const handle = await platform.harnessInstance.conversation(conversation.id, ctx);
  assert.ok(handle, 'the dm conversation exists');
  return { conversationId: String(conversation.id), handle: handle! };
}

/** `stop_all_work` 的工具结果（模型读到的那条 toolResult，也是「工具调用返回」的时刻）。 */
const stopAllResults = async (conversationId: string) =>
  (await platform.transcript(conversationId)).filter(
    (entry) => entry.role === 'tool' && entry.toolName === 'stop_all_work',
  );

const requestOf = (key: string, index: number) => {
  const hit = requestLog.find((request) => request.key === key && request.index === index);
  assert.ok(hit, `没有第 ${index} 次请求（${key}）：实际 ${JSON.stringify(requestLog.map((r) => [r.key, r.index]))}`);
  return hit;
};

/** 别的在途工作：一条本 Bot 从这个 DM 派出去的工单（带下游）+ 一只分身。 */
function seedOtherWork(botId: string, dmConversationId: string): void {
  const now = Date.now();
  platform.db.upsertTask({
    id: 't-g60-root',
    title: 'G-60 夹具工单',
    spec: 'fixture',
    priority: 'normal',
    status: 'running',
    fromBotId: botId,
    fromConversationId: dmConversationId,
    toBotId: botId,
    conversationId: dmConversationId,
    taskConversationId: null,
    runtimeTaskId: '4101',
    depth: 1,
    progress: '执行中',
    result: '',
    error: '',
    createdAt: now,
    updatedAt: now,
    completedAt: null,
  });
  platform.db.upsertSubagent({
    id: 'sa-g60',
    botId,
    parentConversationId: dmConversationId,
    subagentConversationId: null,
    runtimeTaskId: '4102',
    title: 'G-60 夹具分身',
    spec: 'fixture',
    status: 'running',
    progress: '执行中',
    result: '',
    error: '',
    createdAt: now,
    updatedAt: now,
    completedAt: null,
  });
}

// ---------------------------------------------------------------- ①②③

test('模型在 DM 里调 stop_all_work：2 秒内返回、这一轮结束、别的工作已取消', async () => {
  const bot = platform.store.createBot({ name: 'G60-Stop', model: fakeModel });
  const { conversationId, handle } = await dmHandle(bot.id);
  seedOtherWork(bot.id, conversationId);

  await handle.submit({ type: 'input', content: 'G60-STOP-1 把你手上的活全停掉。' }, ctx);

  // ① 工具调用 2 秒内返回。旧写法永远等不到这条工具结果（`abort()` 在等正在跑它的那只 tool task）。
  await waitFor(
    'stop_all_work 的工具结果',
    async () => (await stopAllResults(conversationId)).length > 0,
    10_000,
  );
  const returnedAt = Date.now();
  const issuedAt = requestOf('G60-STOP-1', 2).at;
  const [result] = await stopAllResults(conversationId);
  assert.ok(returnedAt - issuedAt < 2000, `工具调用必须 2 秒内返回，实际 ${returnedAt - issuedAt}ms`);
  assert.equal(result.failed, false, `工具本身不该报错：${result.text}`);
  // 模型读到的就是用户在提示里看到的那一句（同一个 `stopAllMessage`）。
  assert.match(result.text, /已停止：1 个任务、1 个分身。/);

  // ② 这一轮真的结束：`running` 回到 false，而且**在 stop_all_work 之后没有下一次模型请求**（不是继续跑到模型自己收尾）。
  await waitFor('这一轮结束', async () => !(await platform.liveState(conversationId)).running, 3000);
  assert.equal((await platform.liveState(conversationId)).running, false, '发起停止的这一轮必须真的结束');
  assert.equal(
    requestLog.filter((request) => request.key === 'G60-STOP-1').length,
    2,
    '终止在工具边界上，stop_all_work 之后不再向模型要下一次请求',
  );

  // ③ 别的在途工作已取消（工单 + 分身），而且真的打到了运行时。
  assert.equal(platform.db.getTask('t-g60-root')!.status, 'cancelled');
  assert.equal(platform.db.getSubagent('sa-g60')!.status, 'cancelled');
  assert.deepEqual(aborted.sort(), ['4101', '4102']);

  // 用户侧也留了同一句话（`app.note`），不是只写在模型读得到的地方。
  const note = (await platform.transcript(conversationId)).find((entry) => entry.role === 'note');
  assert.ok(note, '停止要在会话里说一句');
  assert.match(note.text, /已停止：1 个任务、1 个分身。/);
});

// ---------------------------------------------------------------- ④

test('模型调 stop_all_work 不吃掉排队的消息：一条不少、原序，随后照原序被处理', async () => {
  const bot = platform.store.createBot({ name: 'G60-Queue', model: fakeModel });
  const { conversationId } = await dmHandle(bot.id);

  // 用户在模型干活时又敲了两条（走产品那条 `sendUserMessage`）：它们排在 inbox 里，正是「停止」最可能吃掉的那批（D118）。
  beforeReply.set('G60-QUEUE-1', async () => {
    await platform.sendUserMessage({ botId: bot.id, text: '排队第一条' });
    await platform.sendUserMessage({ botId: bot.id, text: '排队第二条' });
  });

  await platform.sendUserMessage({ botId: bot.id, text: 'G60-QUEUE-1 全停掉' });
  await waitFor(
    'stop_all_work 的工具结果',
    async () => (await stopAllResults(conversationId)).length > 0,
    10_000,
  );
  const [result] = await stopAllResults(conversationId);
  // 自调用路径不 abort 本会话：一条都没撤回，所以也没有可丢的（turn=true 说的是「这一轮要停」）。
  assert.match(result.text, /已停止这一轮回答。/);

  // 工具返回的那一刻：两条在道上的去处（已放在这一轮末尾的 / 还在队列里的）合起来就是用户敲的那两条，顺序不变。
  // 写成「合起来」是因为这一刻正好是终止边界：队列模式一次只放一条，所以可能一条已入场、一条排队中。
  const placed = (await platform.transcript(conversationId))
    .filter((entry) => entry.role === 'user' && /^排队第[一二]条$/.test(entry.text))
    .map((entry) => entry.text);
  const queued = ((await platform.liveState(conversationId)).queue ?? [])
    .map((item) => item.text)
    .filter((text) => /^排队第[一二]条$/.test(text));
  assert.deepEqual(
    [...placed, ...queued],
    ['排队第一条', '排队第二条'],
    '停止不许吃掉排队的消息（D118）：一条都没少、顺序也没乱',
  );

  // 这一轮停下之后它们被接着处理，各一次、按原序。
  await waitFor(
    '两条排队的消息都有回答',
    async () =>
      (await platform.transcript(conversationId)).filter(
        (entry) => entry.role === 'assistant' && entry.text.includes('收到。'),
      ).length >= 2,
    10_000,
  );
  const transcript = await platform.transcript(conversationId);
  assert.deepEqual(
    transcript.filter((entry) => entry.role === 'user').map((entry) => entry.text),
    ['G60-QUEUE-1 全停掉', '排队第一条', '排队第二条'],
    '三条输入一条不少、顺序不变（这里根本没撤回，更谈不上回放乱序）',
  );
});
