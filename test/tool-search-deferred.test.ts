/**
 * P-d（D174）：12 个工具改成**延迟载入**，`tool_search` 常驻（10-spec-phase3 §2）。
 *
 * 这个文件锁四件事，都是规格里「没证明就不合」的那几条：
 *   1. **`tool_search` 真能把一个延迟工具载入下一次请求**——真 harness + 脚本化 provider，抓两次**实际发给模型的**
 *      请求体：第一次 tools 里没有 `web_fetch`，第二次有。这条用例的断言消息就是「搜索前 / 搜索后」两份名单。
 *   2. **常驻的那一档不许被顺手延迟**：`stop_all_work` / `list_tasks` / `assign_task` … 仍在当轮 tools 里
 *      （评测「全部停掉」直接调 `stop_all_work`，不是先搜索）。
 *   3. **直接调用未提供的工具记 `unoffered`，不自动 `addTools`**：一次幻觉不许把工具永久挂上；
 *      结果在原句后追加一条英文「先 `tool_search` 再调」的 `info` 诊断（`afterTool`，原句保留）。
 *   4. **`tool-search` 插件 `alwaysOn`，且不出现在 `plugins.json` 的开关里**：关掉它等于把延迟工具藏死。
 *
 * 为什么用真 harness 而不是对 `control.addTools` 打桩：加载写的是会话的 `modelTools.add`，压缩成功后在下一次请求前清掉压缩开始前载入的（同一任务），新话题在 reset 时清；压缩没落地（切不出/失败）不清；只在请求体上
 * 能看出「下一轮真的多了一个工具」，桩调用证明不了这件事（spec 的原话是「载入下一次 `agent().tools`」）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-deferred-home-'));
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-deferred-data-'));
process.env.HOME = home;
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

// ---------------------------------------------------------------- 脚本化 provider

/** 一次请求：`tools` 是**当轮提供**的工具名（顺序即请求里的顺序），`messages` 用来找工具结果。 */
interface Captured {
  key: string;
  index: number;
  tools: string[];
  messages: string;
}

const captured: Captured[] = [];
const counts = new Map<string, number>();

const sse = (res: http.ServerResponse): void => {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
};

function chunk(res: http.ServerResponse, delta: Record<string, unknown>, finish: string | null): void {
  res.write(
    `data: ${JSON.stringify({
      id: 'chatcmpl-deferred',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'fake-1',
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

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((part) => (typeof part === 'object' && part && 'text' in part ? String((part as { text: string }).text) : '')).join('\n');
  }
  return '';
}

/** 这条请求属于哪个用例：认用户第一条消息里的记号，认不出来就当背景噪声（记忆提炼等）给一句话。 */
function routeKey(messages: { role?: string; content?: unknown }[]): string {
  const first = messages.find((message) => message.role === 'user');
  const text = textOf(first?.content);
  const marker = text.match(/COMPACTFAIL-1|COMPACTNONE-1|COMPACT-1|NOSNAP-1|LOAD-1|UNOFFERED-1|RESET-1|HANG-1/);
  return marker ? marker[0] : 'background';
}

const provider = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (part) => (raw += part));
  req.on('end', () => {
    let body: any = {};
    try {
      body = JSON.parse(raw);
    } catch {
      // 解析不了也照常回一句，别让一次坏请求把整轮跑挂
    }
    const messages: any[] = Array.isArray(body?.messages) ? body.messages : [];
    const key = routeKey(messages);
    const index = (counts.get(key) ?? 0) + 1;
    counts.set(key, index);
    const tools: string[] = (Array.isArray(body?.tools) ? body.tools : [])
      .map((tool: any) => tool?.function?.name)
      .filter((name: unknown): name is string => typeof name === 'string');
    captured.push({ key, index, tools, messages: JSON.stringify(messages) });

    // 摘要请求（压缩的 summarizer 调用）：系统提示是 summarizer，只答摘要文本、绝不调工具
    // （否则会把 tool_search 误触发进摘要）。COMPACTFAIL-1 故意回空正文让摘要生成失败。
    const isSummary = messages.some(
      (message) => message?.role === 'system' && textOf(message.content).includes('summarization assistant'),
    );
    if (isSummary) {
      if (key === 'COMPACTFAIL-1') {
        sse(res);
        chunk(res, { role: 'assistant', content: '' }, null);
        chunk(res, {}, 'stop');
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      answer(res, '## Goal\n测试摘要');
      return;
    }
    // 压缩三组用例的载入/重搜：认最后一条 user 消息的开头（转录里引用了旧文本不算数）。
    const lastUserText = textOf([...messages].reverse().find((message) => message?.role === 'user')?.content);
    if (
      messages.at(-1)?.role === 'user' &&
      (lastUserText.startsWith('COMPACT-1 加载阶段') ||
        lastUserText.startsWith('COMPACT-1 重新搜索') ||
        lastUserText.startsWith('COMPACTFAIL-1 加载阶段') ||
        lastUserText.startsWith('NOSNAP-1 加载阶段') ||
        lastUserText.startsWith('COMPACTNONE-1 加载阶段'))
    ) {
      toolCall(res, { name: 'tool_search', args: { query: 'fetch a web page url' } });
      return;
    }

    if (key === 'LOAD-1' && index === 1) {
      // 模型按提示词那句「列表里没有的先 tool_search」先搜索，而不是直接编一个 web_fetch。
      toolCall(res, { name: 'tool_search', args: { query: 'fetch a web page url' } });
      return;
    }
    if (key === 'RESET-1' && index === 1) {
      // 跟 LOAD-1 一样：先 tool_search 把 web_fetch 载入，再回答。
      toolCall(res, { name: 'tool_search', args: { query: 'fetch a web page url' } });
      return;
    }
    if (key === 'UNOFFERED-1' && index === 1) {
      // 反面：跳过搜索直接调一个当轮没有的工具。它必须被记成 unoffered，且**不许**因此被挂上。
      toolCall(res, { name: 'web_fetch', args: { url: 'https://example.com' } });
      return;
    }
    if (key === 'HANG-1' && index === 1) {
      // 正跑着开新话题：首个请求先挂住，不要立刻回 tool_search。这个挂起点必须跨过 resetThread——
      // resetThread 能在挂起期间返回，靠的是它先 abort 把这次生成取消掉（连接关闭）。只清 add、不先停
      // 的话，reset 只会排进 inbox 等这一轮结束；这一轮结束后补回的 tool_search 会让下一轮带上
      // web_fetch。所以不要把挂起点挪到 reset 返回之后（那测不到「先停」），也不要在 reset 返回后才回。
      // 看到连接关闭就结束挂起：socket 已没，不回 tool_search，abort 也不会死等。
      const release = () => {
        // 兜底只管 socket 还开着的泄漏情形（after 清理也要靠它收尾）；abort 关掉连接后
        // res.destroyed 为真，这里什么都不写——正确的那条路径上它不会补回 tool_search。
        if (!res.destroyed && !res.writableEnded) {
          toolCall(res, { name: 'tool_search', args: { query: 'fetch a web page url' } });
        }
      };
      const fallback = setTimeout(release, 20_000);
      fallback.unref?.();
      res.on('close', () => clearTimeout(fallback));
      return;
    }
    answer(res, '好。');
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
        models: [{ id: 'fake-1', name: 'Fake', contextWindow: 100_000, maxTokens: 2048 }],
      },
    },
  }),
);

const { platform } = await import('../src/server.js');
const { PLUGIN_META } = await import('../src/plugins/index.js');
const { resolvePluginIds } = await import('../src/domain/plugins.js');
const { loadPluginsFile } = await import('../src/domain/plugins.js');

const ctx = BACKGROUND_CONTEXT;
const fakeModel = { provider: 'fake', modelId: 'fake-1' };

after(async () => {
  await platform.stop();
  await new Promise<void>((resolve) => provider.close(() => resolve()));
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(data, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitFor(what: string, check: () => boolean | Promise<boolean>, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`等不到${what}（${timeoutMs / 1000}s 超时）`);
    await sleep(30);
  }
}

/** 发一条用户消息，等这一轮跑完（`liveState().running` 回 false）。 */
async function runOnce(botId: string, text: string): Promise<string> {
  const conversation = await platform.ensureDmThread(botId);
  const conversationId = String(conversation.id);
  const handle = await platform.harnessInstance.conversation(conversation.id, ctx);
  await handle!.submit({ type: 'input', content: text }, ctx);
  await waitFor(`${text} 这一轮跑完`, async () => !(await platform.liveState(conversationId)).running);
  return conversationId;
}

/** 延迟的那一档（本文件关心其中几个）。`remote_bash` 已晋升常驻，`stop_all_work` 保持常驻（应急停止），另外 6 个低频工具（`skill_save` / `skill_list` /
 * `share_workspace` / `list_bots` / `todo_read` / `session_read`）下沉到延迟。测试与门禁共用这一份名单。 */
const DEFERRED_TOOLS = [
  'routine_create',
  'routine_update',
  'routine_pause',
  'routine_resume',
  'routine_delete',
  'routine_run_now',
  'routine_cancel_run',
  'routine_history',
  'platform',
  'web_fetch',
  'message_task',
  'cancel_task',
  'cancel_subagent',
  'list_bots',
  'share_workspace',
  'session_read',
  'todo_read',
  'skill_list',
  'skill_save',
  // P-c 漏掉的那个（D168 决定 5 把它推到 P-d），跟 MCP 块一起做。
  'env_list',
  // 浏览器扩展的十七个工具（deferred：按需搜索载入，见 src/plugins/browser-ext.ts 与 browser-ext-net.ts / browser-ext-emulate.ts）。
  'browser_snapshot',
  'browser_find',
  'browser_select',
  'browser_click',
  'browser_fill',
  'browser_upload',
  'browser_read',
  'browser_scroll',
  'browser_navigate',
  'browser_close',
  'browser_screenshot',
  'browser_wait',
  'browser_act',
  'browser_network',
  'browser_network_detail',
  'browser_har',
  'browser_emulate',
];

/** 一个用例的请求，按发生顺序。 */
function requestsOf(key: string): Captured[] {
  return captured.filter((request) => request.key === key);
}

// ---------------------------------------------------------------- 1. 载入

test('tool_search 把延迟工具载入下一次请求：搜索前没有 web_fetch，搜索后有', async () => {
  const bot = platform.store.createBot({ name: 'Deferred-Load', model: fakeModel });
  await runOnce(bot.id, 'LOAD-1 查个网页，读一下 example.com 的说明');

  await waitFor('两次请求都到位', () => requestsOf('LOAD-1').length >= 2);
  const [before, after_] = requestsOf('LOAD-1');

  // ← PR 里的证据就是这两行：同一会话、相邻两次请求的 tools 名单。
  assert.deepEqual(
    before.tools.filter((name) => name === 'web_fetch' || name === 'tool_search'),
    ['tool_search'],
    `搜索前不该有 web_fetch（当轮 tools：${before.tools.join(', ')}）`,
  );
  assert.ok(after_.tools.includes('web_fetch'), `搜索后才出现（当轮 tools：${after_.tools.join(', ')}）`);
  assert.ok(after_.tools.includes('tool_search'), 'tool_search 自己常驻，加载别的工具不会把它顶掉');

  // 加载是**加**，不是换名单：原有常驻工具一个都不能少。
  const lost = before.tools.filter((name) => !after_.tools.includes(name));
  assert.deepEqual(lost, [], '载入延迟工具不许把常驻工具挤掉');
  const added = after_.tools.filter((name) => !before.tools.includes(name));
  assert.ok(added.includes('web_fetch'), `搜索后要多出 web_fetch（新增：${added.join(', ') || '无'}）`);
  assert.deepEqual(
    added.filter((name) => !DEFERRED_TOOLS.includes(name)),
    [],
    `能新增的只能是延迟的那一档（新增：${added.join(', ')}）`,
  );
  assert.equal(after_.tools.length, before.tools.length + added.length, '新增数就是名单变长的长度');
  // 延迟的那一档仍然不在（没被搜索到的不会被一起挂上）。
  for (const name of ['list_bots', 'routine_create', 'platform', 'cancel_task']) {
    assert.equal(after_.tools.includes(name), false, `${name} 没被搜索到，不该出现`);
  }

  // 加载写进会话的 `modelTools.add`，所以下一轮（同一个会话的新消息）它仍然在。
  await runOnce(bot.id, 'LOAD-1 再说一句');
  await waitFor('第三次请求', () => requestsOf('LOAD-1').length >= 3);
  assert.ok(requestsOf('LOAD-1')[2].tools.includes('web_fetch'), '载入之后同一会话的下一轮仍提供');
});

// ---------------------------------------------------------------- 1b. 新话题清掉已载入的延迟工具

test('新话题清掉已载入的延迟工具：reset 后不再提供 web_fetch，常驻工具仍在', async () => {
  const bot = platform.store.createBot({ name: 'Deferred-Reset', model: fakeModel });
  const conversationId = await runOnce(bot.id, 'RESET-1 查个网页，读一下 example.com 的说明');

  await waitFor('RESET-1 两次请求都到位', () => requestsOf('RESET-1').length >= 2);
  const [, afterSearch] = requestsOf('RESET-1');
  assert.ok(afterSearch.tools.includes('web_fetch'), `搜索后应载入 web_fetch（当轮 tools：${afterSearch.tools.join(', ')}）`);
  assert.ok(afterSearch.tools.includes('tool_search'), 'tool_search 常驻');
  assert.ok(afterSearch.tools.includes('bash'), 'bash 常驻');

  await platform.resetThread(conversationId);
  await runOnce(bot.id, 'RESET-1 新话题再说一句');

  // reset 会顺带排队记忆提炼，它的请求正文带着上一话题的转录、也会被认成 RESET-1，
  // 所以认第二条消息本身，不要按「第几条 RESET-1 请求」数。
  await waitFor('reset 后的请求到位', () => requestsOf('RESET-1').some((request) => request.messages.includes('新话题再说一句')));
  const afterReset = requestsOf('RESET-1').findLast((request) => request.messages.includes('新话题再说一句'));
  assert.ok(afterReset, '应有一条带着新话题消息的请求');
  assert.equal(afterReset.tools.includes('web_fetch'), false, `新话题不该还带着上一话题搜索载入的 web_fetch（当轮 tools：${afterReset.tools.join(', ')}）`);
  assert.ok(afterReset.tools.includes('tool_search'), `tool_search 常驻，新话题后仍在（当轮 tools：${afterReset.tools.join(', ')}）`);
  assert.ok(afterReset.tools.includes('bash'), `bash 常驻，新话题后仍在（当轮 tools：${afterReset.tools.join(', ')}）`);
});

// ---------------------------------------------------------------- 1c. 正跑着开新话题：先停再清

test('正跑着开新话题：挂起期间 resetThread 先停掉这一轮，tool_search 不会漏进新话题', async () => {
  const bot = platform.store.createBot({ name: 'Deferred-Busy-Reset', model: fakeModel });
  const conversation = await platform.ensureDmThread(bot.id);
  const conversationId = String(conversation.id);
  const handle = await platform.harnessInstance.conversation(conversation.id, ctx);
  await handle!.submit({ type: 'input', content: 'HANG-1 查个网页，读一下 example.com 的说明' }, ctx);

  // 首个请求先挂在 provider 上（见上面 HANG-1 分支）：等请求到了、且这一轮确实在跑，再开新话题。
  await waitFor('HANG-1 首个请求到达 provider', () => requestsOf('HANG-1').length >= 1);
  await waitFor('HANG-1 这一轮正在跑', async () => (await platform.liveState(conversationId)).running);

  // provider 还挂着时 resetThread 就必须返回：它先 abort 取消这次生成，然后 reset 立刻落上、再清 add。
  await platform.resetThread(conversationId);

  await runOnce(bot.id, 'HANG-1 新话题再说一句');

  // reset 的记忆提炼请求正文带着上一话题的转录、也会被认成 HANG-1，所以认第二条消息本身，不要按请求数。
  await waitFor('reset 后的请求到位', () => requestsOf('HANG-1').some((request) => request.messages.includes('HANG-1 新话题再说一句')));
  const afterReset = requestsOf('HANG-1').findLast((request) => request.messages.includes('HANG-1 新话题再说一句'));
  assert.ok(afterReset, '应有一条带着新话题消息的请求');
  assert.equal(afterReset.tools.includes('web_fetch'), false, `先停再清后新话题不该带上被取消那一轮的 tool_search 结果（当轮 tools：${afterReset.tools.join(', ')}）`);
  assert.ok(afterReset.tools.includes('tool_search'), `tool_search 常驻，新话题后仍在（当轮 tools：${afterReset.tools.join(', ')}）`);
  assert.ok(afterReset.tools.includes('bash'), `bash 常驻，新话题后仍在（当轮 tools：${afterReset.tools.join(', ')}）`);
});

// ---------------------------------------------------------------- 1d. 压缩成功后清掉压缩前载入的

/** 长文本填充：把转录量推过 `keepRecentTokens`，太短时 `selectCut` 切不出摘要（`compact()` 直接完成、不写条目）。 */
const BULK = 'lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor '.repeat(80);

/** 真实手动压缩：`Conversation.compact()` 等摘要任务终结（成功写条目 / 失败都没有下一次请求同步的信号，只能等它收尾）。 */
async function compactNow(botId: string): Promise<void> {
  const conversation = await platform.ensureDmThread(botId);
  const handle = await platform.harnessInstance.conversation(conversation.id, ctx);
  assert.ok(handle, '会话应该在');
  const taskId = await handle!.compact(undefined, ctx);
  await platform.harnessInstance.waitForTask(taskId, ctx);
}

test('压缩成功后清掉压缩前载入的延迟工具：下一次请求没有 web_fetch，重新 tool_search 又回来', async () => {
  const { loadCompactionSettings, saveCompactionSettings } = await import('../src/domain/compaction.js');
  const original = loadCompactionSettings();
  // keepRecentTokens 压到下限 1000（再小会被钳回去）才切得出摘要；下面用填充消息把转录推过这条线。
  saveCompactionSettings({ ...original, enabled: true, keepRecentTokens: 1000, backgroundTokens: 0 });
  try {
    const bot = platform.store.createBot({ name: 'Deferred-Compact', model: fakeModel });
    await runOnce(bot.id, 'COMPACT-1 加载阶段 查个网页，读一下 example.com 的说明');
    await waitFor('COMPACT-1 载入后的请求到位', () => requestsOf('COMPACT-1').length >= 2);
    assert.ok(requestsOf('COMPACT-1')[1]!.tools.includes('web_fetch'), '前提：压缩前 web_fetch 已载入');
    await runOnce(bot.id, `COMPACT-1 填充一 ${BULK}`);
    await runOnce(bot.id, `COMPACT-1 填充二 ${BULK}`);

    await compactNow(bot.id);

    await runOnce(bot.id, 'COMPACT-1 压缩后检查 再说一句');
    // 压缩后第一条 user 消息变成摘要本身，routeKey 按第一条 user 认标记会落到 background，
    // 所以这两段按消息文本本身在全部捕获里找（文本是本用例独有的）。
    await waitFor('压缩后检查的请求到位', () => captured.some((r) => r.messages.includes('压缩后检查')));
    const afterCompact = captured.findLast((r) => r.messages.includes('压缩后检查'));
    assert.ok(afterCompact, '应有一条压缩后检查的请求');
    assert.equal(
      afterCompact.tools.includes('web_fetch'),
      false,
      `压缩成功后的下一次请求不该带压缩前载入的 web_fetch（当轮 tools：${afterCompact.tools.join(', ')}）`,
    );
    assert.ok(afterCompact.tools.includes('tool_search'), `tool_search 常驻，压缩后仍在（当轮 tools：${afterCompact.tools.join(', ')}）`);
    assert.ok(afterCompact.tools.includes('bash'), `bash 常驻，压缩后仍在（当轮 tools：${afterCompact.tools.join(', ')}）`);

    await runOnce(bot.id, 'COMPACT-1 重新搜索 查个网页');
    await waitFor('重新搜索的两条请求到位', () => captured.filter((r) => r.messages.includes('重新搜索')).length >= 2);
    const research = captured.filter((r) => r.messages.includes('重新搜索'));
    assert.equal(research[0]!.tools.includes('web_fetch'), false, '重新搜索前这一轮还没有 web_fetch');
    assert.ok(
      research.at(-1)!.tools.includes('web_fetch'),
      `tool_search 之后 web_fetch 回来（当轮 tools：${research.at(-1)!.tools.join(', ')}）`,
    );
  } finally {
    saveCompactionSettings(original);
  }
});

// ---------------------------------------------------------------- 1e. 压缩没落地：不清

test('压缩没落地（切不出摘要 / 摘要生成失败）：已载入的工具都还在', async () => {
  const { loadCompactionSettings, saveCompactionSettings } = await import('../src/domain/compaction.js');
  const original = loadCompactionSettings();
  try {
    // (a) 切不出摘要：keepRecentTokens 拉满 → selectCut 无解，压缩任务直接完成、不写摘要条目。
    saveCompactionSettings({ ...original, enabled: true, keepRecentTokens: 500_000, backgroundTokens: 0 });
    const noneBot = platform.store.createBot({ name: 'Deferred-CompactNone', model: fakeModel });
    await runOnce(noneBot.id, 'COMPACTNONE-1 加载阶段 查个网页');
    await waitFor('COMPACTNONE-1 载入到位', () => requestsOf('COMPACTNONE-1').length >= 2);
    await compactNow(noneBot.id);
    await runOnce(noneBot.id, 'COMPACTNONE-1 检查还在 再说一句');
    await waitFor('COMPACTNONE-1 检查请求到位', () => requestsOf('COMPACTNONE-1').some((r) => r.messages.includes('检查还在')));
    const noneAfter = requestsOf('COMPACTNONE-1').findLast((r) => r.messages.includes('检查还在'));
    assert.ok(noneAfter, '应有一条检查请求');
    assert.ok(
      noneAfter.tools.includes('web_fetch'),
      `没落地的压缩不该清名单（当轮 tools：${noneAfter.tools.join(', ')}）`,
    );

    // (b) 摘要生成失败：provider 对摘要请求回空正文 → 任务失败、不写条目。
    saveCompactionSettings({ ...original, enabled: true, keepRecentTokens: 1000, backgroundTokens: 0 });
    const failBot = platform.store.createBot({ name: 'Deferred-CompactFail', model: fakeModel });
    await runOnce(failBot.id, 'COMPACTFAIL-1 加载阶段 查个网页');
    await waitFor('COMPACTFAIL-1 载入到位', () => requestsOf('COMPACTFAIL-1').length >= 2);
    await runOnce(failBot.id, `COMPACTFAIL-1 填充 ${BULK}`);
    await compactNow(failBot.id);
    await runOnce(failBot.id, 'COMPACTFAIL-1 检查还在 再说一句');
    await waitFor('COMPACTFAIL-1 检查请求到位', () => requestsOf('COMPACTFAIL-1').some((r) => r.messages.includes('检查还在')));
    const failAfter = requestsOf('COMPACTFAIL-1').findLast((r) => r.messages.includes('检查还在'));
    assert.ok(failAfter, '应有一条检查请求');
    assert.ok(
      failAfter.tools.includes('web_fetch'),
      `摘要失败不该清名单（当轮 tools：${failAfter.tools.join(', ')}）`,
    );
  } finally {
    saveCompactionSettings(original);
  }
});

// ---------------------------------------------------------------- 1f. 快照缺失 / 对不上：不清

test('快照缺失或 firstKept 对不上：已载入的延迟工具原封不动（不按当前名单全清）', async () => {
  const { conversationIdOf, conversationKey } = await import('../src/domain/conversation-id.js');
  const { noteCompactionPlaced, recordCompactionToolSnapshot } = await import('../src/runtime/deferred-tool-clear.js');

  const bot = platform.store.createBot({ name: 'Deferred-NoSnapshot', model: fakeModel });
  const conversationId = await runOnce(bot.id, 'NOSNAP-1 加载阶段 查个网页，读一下 example.com 的说明');
  await waitFor('NOSNAP-1 载入后的请求到位', () => requestsOf('NOSNAP-1').length >= 2);
  assert.ok(requestsOf('NOSNAP-1')[1]!.tools.includes('web_fetch'), '前提：web_fetch 已载入');
  const key = conversationKey(conversationIdOf(conversationId));

  // (a) 没有快照：进程重启后内存表本来就是空的。压缩条目落地不该产生任何「待清」，
  //     旧实现会在这时排一个「全清」，下一次请求按当前文档名单把 web_fetch 摘掉。
  noteCompactionPlaced(key, 1);
  await runOnce(bot.id, 'NOSNAP-1 没有快照后检查 再说一句');
  await waitFor('没有快照后的请求到位', () =>
    requestsOf('NOSNAP-1').some((request) => request.messages.includes('没有快照后检查')),
  );
  const noSnapshot = requestsOf('NOSNAP-1').findLast((request) => request.messages.includes('没有快照后检查'));
  assert.ok(noSnapshot, '应有一条带「没有快照后检查」的请求');
  assert.ok(
    noSnapshot.tools.includes('web_fetch'),
    `没有快照时不许清名单（当轮 tools：${noSnapshot.tools.join(', ')}）`,
  );

  // (b) 快照对不上：记下的 firstKept 和落地的 head 不是同一条压缩（重启 / 两次压缩重叠 / 读快照失败）。
  recordCompactionToolSnapshot(key, 999, ['web_fetch']);
  noteCompactionPlaced(key, 3);
  await runOnce(bot.id, 'NOSNAP-1 对不上后检查 再说一句');
  await waitFor('对不上后的请求到位', () =>
    requestsOf('NOSNAP-1').some((request) => request.messages.includes('对不上后检查')),
  );
  const mismatch = requestsOf('NOSNAP-1').findLast((request) => request.messages.includes('对不上后检查'));
  assert.ok(mismatch, '应有一条带「对不上后检查」的请求');
  assert.ok(
    mismatch.tools.includes('web_fetch'),
    `firstKept 对不上时不许清名单（当轮 tools：${mismatch.tools.join(', ')}）`,
  );
  assert.ok(mismatch.tools.includes('tool_search'), 'tool_search 常驻，不受影响');
});

// ---------------------------------------------------------------- 2. unoffered

test('直接调用未提供的工具：记 unoffered、报 not available、不自动挂上', async () => {
  const bot = platform.store.createBot({ name: 'Deferred-Unffered', model: fakeModel });
  await runOnce(bot.id, 'UNOFFERED-1 直接抓 https://example.com');

  await waitFor('两次请求都到位', () => requestsOf('UNOFFERED-1').length >= 2);
  const [before, after_] = requestsOf('UNOFFERED-1');
  assert.equal(before.tools.includes('web_fetch'), false, '前提：第一次请求里没有 web_fetch');
  assert.match(before.messages, /UNOFFERED-1/);

  // 模型看到的是一个明确的「没有这个工具」，不是成功、也不是静默空结果。
  const unavailableAt = after_.messages.indexOf('Tool web_fetch is not available');
  assert.ok(unavailableAt >= 0, 'unoffered 的调用要以 tool_unavailable 回给模型');
  // 原句之后还要有一句英文下一步：没挂载不等于被删，用 tool_search 载入；搜不到才是不存在。整段不混中文。
  const hint = "Not in this turn's tool list. If it is deferred or MCP, call tool_search and retry next turn. If search finds nothing, it does not exist.";
  const hintAt = after_.messages.indexOf(hint);
  assert.ok(hintAt > unavailableAt, '英文说明要排在原句之后，不能抢在 Tool … is not available 前面');
  const harnessStart = after_.messages.lastIndexOf('<harness>', hintAt);
  const harnessEnd = after_.messages.indexOf('</harness>', hintAt);
  assert.ok(
    harnessStart >= 0 && harnessStart < unavailableAt && harnessEnd > hintAt,
    '原句与说明要在同一条工具结果的 <harness> 块里',
  );
  assert.equal(/[\u4e00-\u9fff]/.test(after_.messages.slice(unavailableAt, harnessEnd)), false, '这段工具结果不要混中文');
  // 关键：**不因为被调过一次就挂上**（一次幻觉会把工具永久留在 `modelTools.add` 里）。
  assert.equal(after_.tools.includes('web_fetch'), false, `不许自动 addTools（当轮 tools：${after_.tools.join(', ')}）`);
  assert.equal(after_.tools.length, before.tools.length, '工具名单一个都没变');
});

// ---------------------------------------------------------------- 3. 常驻那一档

test('点过名要常驻的工具仍当轮提供，延迟的那一档只在 deferred 里', async () => {
  const bot = platform.store.createBot({ name: 'Deferred-Resident', model: fakeModel });
  const conversation = await platform.ensureDmThread(bot.id);
  const agent = await conversation.agent(ctx);
  const offered = new Set(agent.tools.map((tool) => tool.name));
  const deferred = new Set(agent.deferred.map((tool) => tool.name));

  // 「全部停掉」的评测要求：直接在当轮名单里，先搜索就多一轮。
  for (const name of ['stop_all_work', 'tool_search', 'bash', 'remote_bash', 'read', 'write', 'edit', 'list_dir', 'grep', 'glob', 'assign_task', 'spawn_subagent', 'list_tasks', 'get_task', 'send_message', 'send_file', 'report_to_user', 'skill_read', 'todo_write', 'todo_update']) {
    assert.ok(offered.has(name), `${name} 必须常驻`);
    assert.equal(deferred.has(name), false, `${name} 不许延迟`);
  }

  for (const name of DEFERRED_TOOLS) {
    assert.ok(deferred.has(name), `${name} 必须延迟`);
    assert.equal(offered.has(name), false, `${name} 不许出现在当轮 tools 里`);
  }
});

// ---------------------------------------------------------------- 4. 插件开关

test('tool-search 插件 alwaysOn，且不进 plugins.json 的开关', () => {
  const meta = PLUGIN_META.find((plugin) => plugin.id === 'tool-search');
  assert.ok(meta, 'PLUGIN_META 里要有 tool-search');
  assert.equal(meta!.alwaysOn, true, '关掉它等于把延迟工具藏死，所以不能关');

  // `alwaysOn` 的插件不参与 `plugins.json` 的判定：文件里写 off 也照样装。
  const bot = platform.store.createBot({ name: 'Deferred-Switch', model: fakeModel });
  const saved = loadPluginsFile();
  try {
    fs.writeFileSync(path.join(data, 'plugins.json'), JSON.stringify({ 'tool-search': { scope: 'off' } }, null, 2));
    assert.ok(resolvePluginIds({ bot, known: PLUGIN_META }).includes('tool-search'), 'plugins.json 里写 off 也还在');
    const extension = (platform as unknown as { extensions: Map<string, { tools?: { name: string }[] }> }).extensions.get('tool-search');
    assert.deepEqual((extension?.tools ?? []).map((tool) => tool.name), ['tool_search'], '装的就是上游那一个工具');
  } finally {
    fs.writeFileSync(path.join(data, 'plugins.json'), JSON.stringify(saved, null, 2));
  }
});
