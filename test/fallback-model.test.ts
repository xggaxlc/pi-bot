import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

// Isolated temporary data directory: never touch the real ~/.pi-bot.
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-fallback-test-'));
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-fallback-home-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';
// 段 2 要真的跑一轮：用自己的 HOME + 自己的模型目录，不读开发机上的 `~/.pi/agent/models.json`。
process.env.HOME = home;
process.env.PI_MODELS_PATH = path.join(home, 'models.json');

// ---------------------------------------------------------------- 脚本化 provider（R-14 段 2）
//
// 真 harness 打这个端口，绝不联网。`mode` 决定这一轮怎么回：
// - `ok`：一段最短的 OpenAI 兼容 SSE（「聊起来」的会话靠它产生）；
// - `unavailable`：传输层故障。pi-ai 的 `isRetryableAssistantError` 名单里没有 `ECONNRESET`，所以底座不会
//   先空转 2+4+8 秒的三次重试 —— 用例才快得到能进 `npm test`。503 那条判据由 `classifyModelFailure` 的纯函数
//   用例守着（同一个分支），真 503 的实例演练见 PR 回执；
// - `quota`：429 + `insufficient_quota`（pi-ai 认它不可重试，我们认它「额度类，不置标记」）。
type ProviderMode = 'ok' | 'unavailable' | 'quota';
let mode: ProviderMode = 'ok';
/** 每次请求落在哪个模型上：证明「切了」不是只写在文档里。 */
const requests: string[] = [];

const provider = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (part) => (raw += part));
  req.on('end', () => {
    let model = '';
    try {
      model = String((JSON.parse(raw) as { model?: unknown }).model ?? '');
    } catch {
      // 空 body / 非 JSON：仍算一次请求，模型名留空。
    }
    requests.push(model);
    if (mode === 'unavailable') {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end('ECONNRESET');
      return;
    }
    if (mode === 'quota') {
      res.writeHead(429, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'insufficient_quota', message: 'You exceeded your current quota.' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    const chunk = (delta: Record<string, unknown>, finish: string | null): void => {
      res.write(
        `data: ${JSON.stringify({
          id: 'chatcmpl-fallback',
          object: 'chat.completion.chunk',
          created: 1,
          model,
          choices: [{ index: 0, delta, finish_reason: finish }],
        })}\n\n`,
      );
    };
    chunk({ role: 'assistant', content: '收到。' }, null);
    chunk({}, 'stop');
    res.write('data: [DONE]\n\n');
    res.end();
  });
});
await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve));
const providerPort = (provider.address() as { port: number }).port;

/** 主模型支持到 `xhigh`；备用模型只到 `medium` —— 切过去之后思考档必须被重钳。 */
const MAIN = { provider: 'fake', modelId: 'fb-main' };
const SPARE = { provider: 'fake', modelId: 'fb-spare' };
const SPARE_REF = 'fake/fb-spare';
fs.writeFileSync(
  process.env.PI_MODELS_PATH,
  JSON.stringify({
    providers: {
      fake: {
        name: 'Fake',
        baseUrl: `http://127.0.0.1:${providerPort}/v1`,
        api: 'openai-completions',
        apiKey: 'not-a-real-key',
        models: [
          {
            id: 'fb-main',
            name: 'FB Main',
            contextWindow: 32_000,
            reasoning: true,
            thinkingLevels: ['off', 'low', 'medium', 'high', 'xhigh'],
          },
          {
            id: 'fb-spare',
            name: 'FB Spare',
            contextWindow: 32_000,
            reasoning: true,
            thinkingLevels: ['off', 'low', 'medium'],
          },
        ],
      },
    },
  }),
  { mode: 0o600 },
);

const { app, platform } = await import('../src/server.js');
const { DomainStore } = await import('../src/domain/store.js');
const { AgentDoc, LiveDoc } = await import('@earendil-works/pi-durable');
const { BACKGROUND_CONTEXT } = await import('@earendil-works/chord/context');
const { conversationIdOf } = await import('../src/runtime/ids.js');
const { classifyModelFailure } = await import('../src/runtime/model-fallback.js');
const ctx = BACKGROUND_CONTEXT;

const REF = 'home/opencode-go/deepseek-v4.1-flash';
const yamlOf = (botId: string): string => fs.readFileSync(path.join(data, 'bots', botId, 'bot.yaml'), 'utf-8');
const hasKey = (text: string): boolean => /^fallbackModel:/m.test(text);

after(async () => {
  await platform.stop();
  provider.close();
  fs.rmSync(data, { recursive: true, force: true });
  fs.rmSync(home, { recursive: true, force: true });
});

test('反控：没配 fallbackModel 时 getBot 没有这个键，bot.yaml 也不多一行', () => {
  const bot = platform.store.createBot({ name: '无备用模型' });
  const loaded = platform.store.getBot(bot.id);
  assert.ok(loaded);
  assert.equal(loaded.fallbackModel, undefined);
  assert.equal(hasKey(yamlOf(bot.id)), false, 'bot.yaml 里不该凭空出现 fallbackModel');

  // 改一个别的字段再存：不能「顺手」把这个键写进去。
  platform.store.saveBot({ ...loaded, name: '无备用模型改名' });
  const saved = platform.store.getBot(bot.id);
  assert.equal(saved?.name, '无备用模型改名');
  assert.equal(saved?.fallbackModel, undefined);
  assert.equal(hasKey(yamlOf(bot.id)), false, '改别的字段也不许写出这个键');
});

test('配了 fallbackModel：读出来与写进去逐字相同（含冷启动）', () => {
  const bot = platform.store.createBot({ name: '带备用模型' });
  platform.store.saveBot({ ...platform.store.requireBot(bot.id), fallbackModel: REF });

  assert.equal(platform.store.getBot(bot.id)?.fallbackModel, REF);
  assert.match(yamlOf(bot.id), /^fallbackModel: home\/opencode-go\/deepseek-v4\.1-flash$/m);

  // 新的 DomainStore 只读盘，确认这份值真的落在 yaml 里。
  const fresh = new DomainStore();
  assert.equal(fresh.getBot(bot.id)?.fallbackModel, REF);
});

test('往返：只改 name 保存后 fallbackModel 与其它字段都还在', async () => {
  const bot = platform.store.createBot({ name: '往返Bot', title: '标题' });
  platform.store.saveBot({
    ...platform.store.requireBot(bot.id),
    fallbackModel: REF,
    thinkingLevel: 'medium',
    defaultEnv: 'dev-vps',
    plugins: { 'bot-comm': { scope: 'global' } },
    overrides: { 'runtime.concurrency': 2 },
  });

  const res = await app.request(`http://localhost/api/bots/${bot.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: '往返Bot改名' }),
  });
  assert.equal(res.status, 200);

  const saved = platform.store.getBot(bot.id);
  assert.equal(saved?.name, '往返Bot改名');
  assert.equal(saved?.fallbackModel, REF, '改别的字段不能把备用模型抹掉');
  assert.equal(saved?.thinkingLevel, 'medium');
  assert.equal(saved?.defaultEnv, 'dev-vps');
  assert.deepEqual(saved?.overrides, { 'runtime.concurrency': 2 });

  const fresh = new DomainStore();
  assert.equal(fresh.getBot(bot.id)?.fallbackModel, REF);
});

test('手写未知类型 fallbackModel: 123 不崩，按「没配」处理', () => {
  const bot = platform.store.createBot({ name: '脏值Bot' });
  const file = path.join(data, 'bots', bot.id, 'bot.yaml');
  fs.appendFileSync(file, '\nfallbackModel: 123\n');

  const fresh = new DomainStore();
  const loaded = fresh.getBot(bot.id);
  assert.ok(loaded);
  assert.equal(loaded.fallbackModel, undefined, '数字不是模型引用，按没配处理');

  // 选择：脏值当没配，不在读取时改文件；下一次保存自然把这一行丢掉（与 `pinned: "yes"` 的既有口径一致）。
  fresh.saveBot({ ...loaded, name: '脏值Bot改名' });
  assert.equal(hasKey(fs.readFileSync(file, 'utf-8')), false);
});

test('空串 / 纯空白 = 没配：读出来是 undefined，写口也不落盘', () => {
  const bot = platform.store.createBot({ name: '空串Bot' });
  const file = path.join(data, 'bots', bot.id, 'bot.yaml');
  fs.appendFileSync(file, '\nfallbackModel: "   "\n');

  const fresh = new DomainStore();
  const loaded = fresh.getBot(bot.id);
  assert.ok(loaded);
  assert.equal(loaded.fallbackModel, undefined);

  // 写口同样收口：非字符串脏值（路由会把请求体直接摊进 BotConfig）不许落到 yaml。
  fresh.saveBot({ ...loaded, fallbackModel: 123 as unknown as string });
  assert.equal(hasKey(fs.readFileSync(file, 'utf-8')), false);
  assert.equal(fresh.getBot(bot.id)?.fallbackModel, undefined);
});

// ---------------------------------------------------------------- R-14 段 2：线程层真正切换
//
// 段 2 的三件事都在这里按「真 harness + 脚本化 provider」验：`pi.agent.model` 记的是**真正用的**那个模型、
// 思考档按新模型的上限重钳、时间线里那句话。三条反控（没配 / 已经聊起来 / 额度类）各自钉一条，因为它们的失败
// 方式正好相反：多切一次比少切一次贵得多。

/** 这个 Bot 的 DM 会话 id。 */
async function dmOf(botId: string): Promise<string> {
  return String((await platform.ensureDmThread(botId)).id);
}

const agentOf = (conversationId: string) => platform.harnessInstance.snapshot(AgentDoc, conversationIdOf(conversationId), ctx);
const liveOf = (conversationId: string) => platform.harnessInstance.snapshot(LiveDoc, conversationIdOf(conversationId), ctx);

/** `fake/fb-main` 这种可读形状，断言失败时一眼看得出是哪个模型。 */
function modelOf(agent: { model?: { provider: string; modelId: string } } | undefined): string | undefined {
  return agent?.model ? `${agent.model.provider}/${agent.model.modelId}` : undefined;
}

async function waitFor(predicate: () => Promise<boolean>, what: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail(`timed out waiting for ${what}`);
}

/**
 * 时间线上「失败的助手轮」有几条。
 *
 * 不用 `pi.live.runFailure` 判「这一轮失败了没有」：它一直留到**下一次** run 开始才清，发完消息立刻读会读到
 * 上一轮留下的那条。
 */
async function errorTurns(conversationId: string): Promise<number> {
  const { entries } = await platform.transcriptWindow(conversationId);
  return entries.filter((entry) => entry.role === 'assistant' && Boolean(entry.error)).length;
}

/** 时间线上「正常产出过内容」的助手轮有几条（`live-view` 的 `isError` 的反面）。 */
async function answerTurns(conversationId: string): Promise<number> {
  const { entries } = await platform.transcriptWindow(conversationId);
  return entries.filter((entry) => entry.role === 'assistant' && !entry.error).length;
}

async function notesOf(conversationId: string): Promise<string[]> {
  const { entries } = await platform.transcriptWindow(conversationId);
  return entries.filter((entry) => entry.role === 'note').map((entry) => entry.text);
}

/** 走真实路由（`POST /api/bots/:id/messages`），与用户点发送是同一条路。 */
async function send(botId: string, text: string): Promise<void> {
  const res = await app.request(`http://localhost/api/bots/${botId}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text }),
  });
  const body = await res.text();
  assert.equal(res.status, 200, body);
}

test('段 2 / 切换：主模型不可用的新会话 → 下一轮起用备用模型（模型 / 思考档 / note / 真打到备用）', async () => {
  const bot = platform.store.createBot({ name: '切换Bot', model: MAIN, thinkingLevel: 'xhigh' });
  platform.store.saveBot({ ...platform.store.requireBot(bot.id), fallbackModel: SPARE_REF });
  const dm = await dmOf(bot.id);
  assert.equal(modelOf(await agentOf(dm)), 'fake/fb-main');
  assert.equal((await agentOf(dm))?.thinkingLevel, 'xhigh');

  mode = 'unavailable';
  const failed = await errorTurns(dm);
  await send(bot.id, '主模型挂了');
  await waitFor(async () => (await errorTurns(dm)) > failed, '主模型那一轮失败');

  // 失败的那一轮里**不换**（规格 §3：底座先 appendAssistant 再标 model_error，中途换模型转录里已经错位）。
  assert.equal(modelOf(await agentOf(dm)), 'fake/fb-main', '失败发生时不改 pi.agent');
  assert.deepEqual(await notesOf(dm), [], '这一刻还没有那句话');

  // 「再试一次」：下一轮 run 开始前切到备用模型，这一轮真的打到备用模型上。
  const sent = requests.length;
  const failedAgain = await errorTurns(dm);
  await send(bot.id, '再来一次');
  assert.equal(modelOf(await agentOf(dm)), 'fake/fb-spare', 'pi.agent.model 记的是真正用的那个模型');
  assert.equal((await agentOf(dm))?.thinkingLevel, 'medium', '思考档按备用模型的上限重钳（xhigh → medium）');
  await waitFor(async () => (await errorTurns(dm)) > failedAgain, '备用模型那一轮也失败（provider 仍然坏着）');
  assert.equal(
    requests.slice(sent).some((model) => model === 'fb-spare'),
    true,
    '备用模型真的被调用了，不是只写在文档里',
  );
  assert.deepEqual(await notesOf(dm), ['主模型不可用，这个会话用 fake/fb-spare。'], '时间线只留一句人话，不贴 provider 原文');
  assert.equal(platform.threads.fallbackActive(bot.id), true, '标记置上了：后面的新会话直接生在备用模型上');

  // 标记的用处就在这条：**新建的**会话（这里走真工单线）直接生在备用模型上，并带同一句话。
  const pm = platform.store.createBot({ name: '切换Bot派单方', model: MAIN });
  const pmDm = await dmOf(pm.id);
  const dispatched = await platform.assignTask({
    fromConversationId: pmDm,
    toBotId: bot.id,
    title: '生在备用模型上',
    spec: '随便做点什么',
  });
  assert.equal(dispatched.ok, true, dispatched.message);
  const taskId = dispatched.task!.id;
  await waitFor(async () => Boolean(platform.db.getTask(taskId)?.taskConversationId), '工单会话建出来');
  const worker = String(platform.db.getTask(taskId)!.taskConversationId);
  assert.equal(modelOf(await agentOf(worker)), 'fake/fb-spare', '新会话直接生在备用模型上');
  assert.equal((await agentOf(worker))?.thinkingLevel, 'medium', '新会话的思考档也是钳过的');
  assert.deepEqual(await notesOf(worker), ['主模型不可用，这个会话用 fake/fb-spare。'], '新会话同样带那句话');
});

test('段 2 / 反控 A：没配 fallbackModel → 与现在逐字一致（不换、没有 note、标记不置）', async () => {
  const bot = platform.store.createBot({ name: '无备用Bot', model: MAIN, thinkingLevel: 'xhigh' });
  const dm = await dmOf(bot.id);

  mode = 'unavailable';
  const failed = await errorTurns(dm);
  await send(bot.id, '主模型挂了');
  await waitFor(async () => (await errorTurns(dm)) > failed, '第一次失败');

  const sent = requests.length;
  const failedAgain = await errorTurns(dm);
  await send(bot.id, '再试一次');
  await waitFor(async () => (await errorTurns(dm)) > failedAgain, '第二次也失败');

  assert.equal(modelOf(await agentOf(dm)), 'fake/fb-main', '没配备用模型：模型一个字节都不变');
  assert.equal((await agentOf(dm))?.thinkingLevel, 'xhigh', '思考档也不动');
  assert.deepEqual(await notesOf(dm), [], '没有那句话');
  assert.equal(platform.threads.fallbackActive(bot.id), false, '标记都不该有');
  assert.equal(
    requests.slice(sent).every((model) => model === 'fb-main'),
    true,
    '每一次都还打主模型',
  );
});

test('段 2 / 反控 A（工单线）：没配备用模型时 failure_reason 仍是 provider_error', async () => {
  const pm = platform.store.createBot({ name: '派单PM', model: MAIN });
  const dev = platform.store.createBot({ name: '接单Dev', model: MAIN });
  const pmDm = await dmOf(pm.id);
  mode = 'unavailable';

  const dispatched = await platform.assignTask({
    fromConversationId: pmDm,
    toBotId: dev.id,
    title: '备用模型反控',
    spec: '随便做点什么',
  });
  assert.equal(dispatched.ok, true, dispatched.message);
  const taskId = dispatched.task!.id;
  await waitFor(async () => platform.db.getTask(taskId)?.status === 'failed', '工单失败');

  const task = platform.db.getTask(taskId)!;
  assert.equal(task.failureReason, 'provider_error', '失败原因仍是 provider_error（本单没碰这个判定）');
  assert.match(task.error, /^模型服务出错：/);
  assert.equal(platform.threads.fallbackActive(dev.id), false);
});

test('段 2 / 反控 B：已经聊起来的会话不换（有成功的助手消息）', async () => {
  const bot = platform.store.createBot({ name: '已聊Bot', model: MAIN, thinkingLevel: 'xhigh' });
  platform.store.saveBot({ ...platform.store.requireBot(bot.id), fallbackModel: SPARE_REF });
  const dm = await dmOf(bot.id);

  // 先正常聊一轮：这就是「已有助手消息」。
  mode = 'ok';
  const answered = await answerTurns(dm);
  await send(bot.id, '你好');
  await waitFor(async () => (await answerTurns(dm)) > answered, '正常回答一轮');

  mode = 'unavailable';
  const failed = await errorTurns(dm);
  await send(bot.id, '现在挂了');
  await waitFor(async () => (await errorTurns(dm)) > failed, '这一轮失败');

  const sent = requests.length;
  const failedAgain = await errorTurns(dm);
  await send(bot.id, '再试');
  await waitFor(async () => (await errorTurns(dm)) > failedAgain, '还是失败');

  assert.equal(modelOf(await agentOf(dm)), 'fake/fb-main', '换模型会让前后模型错位，这种会话不许换');
  assert.deepEqual(await notesOf(dm), [], '也不该留那句话');
  assert.equal(
    requests.slice(sent).every((model) => model === 'fb-main'),
    true,
    '还在打主模型',
  );
});

test('段 2 / 反控 C：额度类（insufficient_quota / 402）不换、不置标记', async () => {
  const bot = platform.store.createBot({ name: '额度Bot', model: MAIN, thinkingLevel: 'xhigh' });
  platform.store.saveBot({ ...platform.store.requireBot(bot.id), fallbackModel: SPARE_REF });
  const dm = await dmOf(bot.id);

  mode = 'quota';
  const failed = await errorTurns(dm);
  await send(bot.id, '额度用完了');
  await waitFor(async () => (await errorTurns(dm)) > failed, '配额那一轮失败');
  assert.equal((await liveOf(dm))?.runFailure?.reason, 'model_error', '底座照样标 model_error');

  // 判据在下一轮 run 开始时才用得上：再发一条，确认这一轮也没换、标记始终没置。
  const sent = requests.length;
  const failedAgain = await errorTurns(dm);
  await send(bot.id, '再试');
  await waitFor(async () => (await errorTurns(dm)) > failedAgain, '第二次也失败');

  assert.equal(modelOf(await agentOf(dm)), 'fake/fb-main', '额度类不换：换模型还是那把钥匙');
  assert.equal(platform.threads.fallbackActive(bot.id), false, '额度类不置标记');
  assert.deepEqual(await notesOf(dm), []);
  assert.equal(
    requests.slice(sent).every((model) => model === 'fb-main'),
    true,
    '还在打主模型',
  );
});

test('段 2 / 判据：503 这类服务不可用可切，额度 / 鉴权 / 窗口溢出不可切', () => {
  assert.equal(classifyModelFailure('503 Service Unavailable'), 'switchable');
  assert.equal(classifyModelFailure('{"error":{"message":"The model is currently overloaded"}}'), 'switchable');
  assert.equal(classifyModelFailure('fetch failed: connect ECONNREFUSED 10.0.0.1:8080'), 'switchable');
  assert.equal(classifyModelFailure('ECONNRESET'), 'switchable');
  assert.equal(
    classifyModelFailure('{"error":{"code":"insufficient_quota","message":"You exceeded your current quota."}}'),
    'quota',
  );
  assert.equal(classifyModelFailure('401 Unauthorized: invalid api key'), 'quota');
  assert.equal(classifyModelFailure('402 Payment Required'), 'quota');
  assert.equal(classifyModelFailure('maximum context length exceeded'), 'quota');
  assert.equal(classifyModelFailure(''), 'other');
});
