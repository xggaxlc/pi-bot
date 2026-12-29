/**
 * `tool_search` 精确名只载入 1 个工具 + 已在工具表时不重复载入。
 *
 * 分两层：
 * - 包装函数单测（mock `api.agent`）：精确名、前后空白、大小写归一唯一、同名大小写冲突、回退原搜索、
 *   已在工具表、空 query 报错、默认 8 / 上限 12 不变、`api.agent` 抛错回退。
 * - 真 harness + 本地假 provider：抓实际发给模型的相邻请求体，验证 `query: 'web_fetch'` 后下一轮
 *   `tools` 只多出 `web_fetch`（不会顺带挂上 `browser_network`），再搜一次不重复载入也不误挂别的工具。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { AgentDoc, type ToolRegistration } from '@earendil-works/pi-durable';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-tool-exact-home-'));
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-tool-exact-data-'));
process.env.HOME = home;
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

// ---------------------------------------------------------------- 本地假 provider

interface Captured {
  key: string;
  index: number;
  tools: string[];
  toolMessages: string[];
}

const captured: Captured[] = [];
const counts = new Map<string, number>();

function sse(res: http.ServerResponse): void {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
}

function chunk(res: http.ServerResponse, delta: Record<string, unknown>, finish: string | null): void {
  res.write(
    `data: ${JSON.stringify({
      id: 'chatcmpl-exact',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'fake-exact',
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

function toolCall(res: http.ServerResponse, name: string, args: unknown): void {
  sse(res);
  chunk(
    res,
    {
      role: 'assistant',
      content: '',
      tool_calls: [
        {
          index: 0,
          id: `call_${Math.random().toString(36).slice(2, 10)}`,
          type: 'function',
          function: { name, arguments: JSON.stringify(args) },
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
    return content
      .map((part) =>
        typeof part === 'object' && part !== null && 'text' in part ? String((part as { text: unknown }).text) : '',
      )
      .join('\n');
  }
  return '';
}

const provider = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (part) => (raw += part));
  req.on('end', () => {
    let body: { messages?: Array<{ role?: string; content?: unknown }>; tools?: Array<{ function?: { name?: string } }> } = {};
    try {
      body = JSON.parse(raw);
    } catch {
      // fall through with {}
    }
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const firstUser = textOf(messages.find((m) => m.role === 'user')?.content);
    const key = firstUser.includes('EXACT-HARNESS-1')
      ? 'EXACT-HARNESS-1'
      : firstUser.includes('CASE-HARNESS-FWD')
        ? 'CASE-HARNESS-FWD'
        : firstUser.includes('CASE-HARNESS-REV')
          ? 'CASE-HARNESS-REV'
          : 'background';
    const index = (counts.get(key) ?? 0) + 1;
    counts.set(key, index);
    captured.push({
      key,
      index,
      tools: (Array.isArray(body.tools) ? body.tools : [])
        .map((tool) => tool?.function?.name)
        .filter((name): name is string => typeof name === 'string'),
      toolMessages: messages.filter((m) => m.role === 'tool').map((m) => textOf(m.content)),
    });

    if (key === 'EXACT-HARNESS-1' && index === 1) {
      toolCall(res, 'tool_search', { query: 'web_fetch' });
      return;
    }
    if (key === 'EXACT-HARNESS-1' && index === 2) {
      // 第二次搜索同一个名字：此时它已在工具表里，不该再重载，也不该顺手把别的模糊匹配工具挂进来。
      toolCall(res, 'tool_search', { query: 'web_fetch' });
      return;
    }
    if (key === 'CASE-HARNESS-FWD' && index === 1) {
      toolCall(res, 'tool_search', { query: 'mcp_demo_Data_Sync' });
      return;
    }
    if (key === 'CASE-HARNESS-FWD' && index === 2) {
      toolCall(res, 'tool_search', { query: 'mcp_demo_data_sync' });
      return;
    }
    if (key === 'CASE-HARNESS-REV' && index === 1) {
      toolCall(res, 'tool_search', { query: 'mcp_demo_data_sync' });
      return;
    }
    if (key === 'CASE-HARNESS-REV' && index === 2) {
      toolCall(res, 'tool_search', { query: 'mcp_demo_Data_Sync' });
      return;
    }
    answer(res, '好。');
  });
});

await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve));
const providerPort = (provider.address() as import('node:net').AddressInfo).port;
fs.mkdirSync(path.join(home, '.pi', 'agent'), { recursive: true });
fs.writeFileSync(
  path.join(home, '.pi', 'agent', 'models.json'),
  JSON.stringify({
    providers: {
      fake: {
        name: 'FakeExact',
        baseUrl: `http://127.0.0.1:${providerPort}/v1`,
        api: 'openai-completions',
        apiKey: 'test-key',
        models: [{ id: 'fake-exact', name: 'FakeExact', contextWindow: 100_000, maxTokens: 2048 }],
      },
    },
  }),
);
process.env.PI_MODELS_PATH = path.join(home, '.pi', 'agent', 'models.json');

const { platform } = await import('../src/server.js');
const { buildExtensions, matchOfferedTools, TOOL_SEARCH_TRUNCATED_HINT } = await import('../src/plugins/index.js');
const { mcpTools, sanitizeMcpToolName } = await import('../src/plugins/mcp.js');

const extensions = buildExtensions(platform);
const ctx = BACKGROUND_CONTEXT;

after(async () => {
  await platform.stop();
  await new Promise<void>((resolve) => provider.close(() => resolve()));
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(data, { recursive: true, force: true });
});

function toolFrom(extName: string, name: string): ToolRegistration {
  const tool = extensions.get(extName)?.tools?.find((t) => t.name === name);
  assert.ok(tool, `tool ${extName}/${name} must exist`);
  return tool;
}

const toolSearch = toolFrom('tool-search', 'tool_search');
const webFetch = toolFrom('web', 'web_fetch');
const browserNetwork = toolFrom('browser-ext', 'browser_network');
const browserNetworkDetail = toolFrom('browser-ext', 'browser_network_detail');
const bash = toolFrom('shell', 'bash');
const read = toolFrom('coding', 'read');
const listBots = toolFrom('bot-comm', 'list_bots');

function stubTool(name: string, description: string): ToolRegistration {
  return {
    name,
    description,
    parameters: { type: 'object', properties: {} },
    execute: async () => ({ output: [{ type: 'text' as const, text: 'ok' }] }),
  } as ToolRegistration;
}

function fakeApi(agent: { tools: ToolRegistration[]; deferred: ToolRegistration[] }) {
  return { agent: async () => agent } as never;
}

function textResult(result: { output?: Array<{ type: string; text?: string }> }): string {
  return (result.output ?? []).map((part) => (part.type === 'text' ? (part.text ?? '') : '')).join('\n');
}

function loadedOf(result: { details?: unknown }): string[] {
  return (result.details as { loaded?: string[] } | undefined)?.loaded ?? [];
}

test('tool_search 精确名只载入这 1 个延迟工具，不顺带载入模糊匹配到的其它工具', async () => {
  const deferred = [webFetch, browserNetwork, browserNetworkDetail, listBots];
  const api = fakeApi({ tools: [toolSearch, bash, read], deferred });

  for (const query of ['web_fetch', '  web_fetch  ', 'web_fetch\n']) {
    const res = await toolSearch.execute({ query }, api, ctx);
    assert.deepEqual(loadedOf(res), ['web_fetch'], `query=${JSON.stringify(query)} 只应载入 web_fetch`);
    assert.deepEqual(res.control?.addTools, ['web_fetch'], 'control.addTools 只含精确命中的 1 个');
    assert.equal('toolsRemoved' in (res.control ?? {}), false);
    const firstLine = (webFetch.description ?? '').trim().split(/\r?\n/)[0];
    assert.equal(textResult(res), `Loaded 1 tool. They are available from your next call:\n- web_fetch: ${firstLine}`);
  }

  // tool_search 自身不在延迟候选、且原有提示排除自身：行为与基线一致（返回 No matching tools found.，不 addTools）。
  const selfQuery = await toolSearch.execute({ query: 'tool_search' }, fakeApi({ tools: [toolSearch, bash], deferred: [] }), ctx);
  assert.equal(textResult(selfQuery), 'No matching tools found.');
  assert.equal(selfQuery.control, undefined);
});

test('tool_search 大小写：唯一不区分大小写命中直接载入；多个同名只按大小写精确匹配；无唯一大小写精确匹配回退原搜索', async () => {
  // 1) 候选里只有一个大小写变体，查询大小写不同 → 只载入这 1 个
  const ciRes = await toolSearch.execute(
    { query: 'WEB_FETCH' },
    fakeApi({ tools: [toolSearch], deferred: [webFetch, browserNetwork] }),
    ctx,
  );
  assert.deepEqual(loadedOf(ciRes), ['web_fetch']);
  assert.deepEqual(ciRes.control?.addTools, ['web_fetch']);

  // 2) 大小写归一后有两个候选：优先与 query 大小写完全一致的那个
  const upper = stubTool('Data_Sync', 'sync upper payload');
  const lower = stubTool('data_sync', 'sync lower payload');
  const collisionApi = fakeApi({ tools: [toolSearch], deferred: [upper, lower, browserNetwork] });

  const upperRes = await toolSearch.execute({ query: 'Data_Sync' }, collisionApi, ctx);
  assert.deepEqual(loadedOf(upperRes), ['Data_Sync']);
  assert.deepEqual(upperRes.control?.addTools, ['Data_Sync']);

  const lowerRes = await toolSearch.execute({ query: 'data_sync' }, collisionApi, ctx);
  assert.deepEqual(loadedOf(lowerRes), ['data_sync']);
  assert.deepEqual(lowerRes.control?.addTools, ['data_sync']);

  // 3) 大小写归一有多个、但没有任何一个大小写完全相等 → 走原 BM25 搜索（两个都命中）
  const ambiguous = await toolSearch.execute({ query: 'DATA_SYNC' }, collisionApi, ctx);
  const ambiguousLoaded = loadedOf(ambiguous);
  assert.ok(ambiguousLoaded.includes('Data_Sync') && ambiguousLoaded.includes('data_sync'), `应回退原搜索：${ambiguousLoaded}`);
});

test('tool_search 名字已在当前工具表：保持「已在工具表」提示且不重复载入、不误挂模糊匹配工具', async () => {
  // web_fetch 已经被上一轮 tool_search 挂进 tools；deferred 里还有其它 browser_* / 名称相近工具。
  const offeredExtra = toolFrom('browser-ext', 'browser_navigate');
  const api = fakeApi({
    tools: [toolSearch, bash, read, webFetch],
    deferred: [browserNetwork, browserNetworkDetail, offeredExtra, listBots],
  });

  const res = await toolSearch.execute({ query: 'web_fetch' }, api, ctx);
  assert.equal(res.control, undefined, '已在工具表的工具不得再返回 control.addTools');
  assert.deepEqual(loadedOf(res), []);
  const text = textResult(res);
  assert.match(text, /未找到新的延迟工具，但以下工具已在当前可用工具列表中，可直接调用（无需 tool_search）：/);
  assert.match(text, /^- web_fetch: /m);
  assert.equal(text.includes('- browser_network:'), false, '不应顺带提示或载入 browser_network');
  assert.equal(text.includes('- browser_navigate:'), false, '不应顺带提示或载入 browser_navigate');

  // 大小写不同的写法指向已在工具表的名字：同样不重复载入。
  const ciOffered = await toolSearch.execute({ query: 'WEB_FETCH' }, api, ctx);
  assert.equal(ciOffered.control, undefined);
  assert.match(textResult(ciOffered), /已在当前可用工具列表中，可直接调用/);
});

test('tool_search 非精确查询、默认 8 / 上限 12、空 query 与 api.agent 异常回退保持原行为', async () => {
  // 非精确查询仍走 BM25，默认载入 8 个，上限 12 个并追加截断提示。
  const many = Array.from({ length: 20 }, (_, i) => stubTool(`alpha_tool_${i}`, `alpha helper tool ${i}`));
  const api = fakeApi({ tools: [toolSearch], deferred: many });

  const byDesc = await toolSearch.execute({ query: 'helper' }, api, ctx);
  assert.equal(loadedOf(byDesc).length, 8, '非精确查询默认仍载入 8 个');

  const capped = await toolSearch.execute({ query: 'alpha_tool' , limit: 200 }, api, ctx);
  assert.equal(loadedOf(capped).length, 12, '非精确查询 limit 200 仍封顶 12');
  assert.ok(textResult(capped).includes(TOOL_SEARCH_TRUNCATED_HINT));

  // 空 query 仍抛上游的 query must not be empty
  await assert.rejects(() => toolSearch.execute({ query: '   ' }, api, ctx), /query must not be empty/);

  // 第一次 api.agent 抛错（精确名预检拿不到 agent）→ 回退上游调用；上游再读一次成功则正常返回。
  let calls = 0;
  const flakyApi = {
    agent: async () => {
      calls += 1;
      if (calls === 1) throw new Error('agent snapshot temporarily unavailable');
      return { tools: [toolSearch], deferred: [webFetch, browserNetwork] };
    },
  } as never;
  const fallback = await toolSearch.execute({ query: 'web_fetch' }, flakyApi, ctx);
  assert.equal(calls, 2, '预检失败后回退走原 tool.execute 路径');
  assert.ok(loadedOf(fallback).length >= 1);
  assert.ok(loadedOf(fallback).includes('web_fetch'));
});

test('真 harness：tool_search(web_fetch) 下一轮请求只新增 web_fetch，再搜一次不重复载入也不误挂别的工具', async () => {
  const bot = platform.store.createBot({
    name: 'ExactHarnessBot',
    model: { provider: 'fake', modelId: 'fake-exact' },
  });
  const dm = await platform.ensureDmThread(bot.id);
  const conversationId = String(dm.id);
  const handle = await platform.harnessInstance.conversation(dm.id, ctx);
  assert.ok(handle);

  await handle.submit({ type: 'input', content: 'EXACT-HARNESS-1 查一下网页' }, ctx);
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const state = await platform.liveState(conversationId);
    if (!state.running && captured.filter((c) => c.key === 'EXACT-HARNESS-1').length >= 3) break;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }

  const reqs = captured.filter((c) => c.key === 'EXACT-HARNESS-1').slice(0, 3);
  assert.equal(reqs.length, 3, '应当发生三轮模型请求（初始 → 第 1 次搜索后 → 第 2 次搜索后）');

  const [r1, r2, r3] = reqs;
  assert.ok(!r1.tools.includes('web_fetch'), '初始请求不应直接提供 web_fetch');
  assert.ok(r1.tools.includes('tool_search'), 'tool_search 常驻');

  const added1 = r2.tools.filter((name) => !r1.tools.includes(name));
  assert.deepEqual(added1, ['web_fetch'], `精确名搜索后下一轮只应多 web_fetch（实际新增：${added1.join(', ')}）`);
  assert.ok(r2.tools.includes('tool_search'), 'tool_search 常驻不被顶掉');

  // 第二次搜索同一个已在工具表的名字：工具表不再增加任何工具。
  const added2 = r3.tools.filter((name) => !r2.tools.includes(name));
  assert.deepEqual(added2, [], `重复搜索已载入工具不应再新增任何工具（实际新增：${added2.join(', ')}）`);
  assert.ok(r3.tools.includes('web_fetch'), 'web_fetch 仍在工具表里');
  assert.ok(
    r3.toolMessages.some((m) => m.includes('已在当前可用工具列表中，可直接调用') && m.includes('- web_fetch:')),
    `第二次搜索应返回已在工具表提示：${JSON.stringify(r3.toolMessages)}`,
  );

  // 会话持久化的 modelTools.add 里也只有 web_fetch。
  const doc = await platform.harnessInstance.snapshot(AgentDoc, dm.id, ctx);
  const modelTools = doc?.modelTools;
  const addList = Array.isArray(modelTools) ? modelTools : (modelTools?.add ?? []);
  assert.deepEqual([...addList].sort(), ['web_fetch']);
});

test('tool_search 同名大小写变体：已加载变体不得遮住延迟列表里的精确匹配 (#1194)', async () => {
  const upperName = sanitizeMcpToolName('demo', 'Data_Sync');
  const lowerName = sanitizeMcpToolName('demo', 'data_sync');
  assert.equal(upperName, 'mcp_demo_Data_Sync');
  assert.equal(lowerName, 'mcp_demo_data_sync');
  const upper = { ...stubTool(upperName, 'sync upper payload'), deferred: true };
  const lower = { ...stubTool(lowerName, 'sync lower payload'), deferred: true };

  // 1) 两个工具都未加载时，精确搜索仍正确区分
  const bothDeferred = fakeApi({ tools: [toolSearch, bash], deferred: [upper, lower, browserNetwork] });
  const pickUpper = await toolSearch.execute({ query: upperName }, bothDeferred, ctx);
  assert.deepEqual(loadedOf(pickUpper), [upperName]);
  assert.deepEqual(pickUpper.control?.addTools, [upperName]);
  const pickLower = await toolSearch.execute({ query: lowerName }, bothDeferred, ctx);
  assert.deepEqual(loadedOf(pickLower), [lowerName]);
  assert.deepEqual(pickLower.control?.addTools, [lowerName]);

  // 2) 先加载 mcp_demo_Data_Sync，再精确搜 mcp_demo_data_sync → 必须载入后者，不能被前者遮住
  const upperOfferedApi = fakeApi({ tools: [toolSearch, bash, upper], deferred: [lower, browserNetwork] });
  const loadLower = await toolSearch.execute({ query: lowerName }, upperOfferedApi, ctx);
  assert.deepEqual(loadedOf(loadLower), [lowerName], '已加载 Data_Sync 不应遮住延迟的 data_sync');
  assert.deepEqual(loadLower.control?.addTools, [lowerName]);
  assert.match(textResult(loadLower), /Loaded 1 tool\./);
  assert.match(textResult(loadLower), /^- mcp_demo_data_sync: sync lower payload$/m);

  // 再精确搜已加载的 mcp_demo_Data_Sync → 提示已在工具表，不重复载入也不载入 data_sync
  const repeatUpper = await toolSearch.execute({ query: upperName }, upperOfferedApi, ctx);
  assert.equal(repeatUpper.control, undefined);
  assert.deepEqual(loadedOf(repeatUpper), []);
  assert.match(textResult(repeatUpper), /未找到新的延迟工具，但以下工具已在当前可用工具列表中，可直接调用（无需 tool_search）：/);
  assert.match(textResult(repeatUpper), /^- mcp_demo_Data_Sync: /m);
  assert.equal(textResult(repeatUpper).includes(`- ${lowerName}:`), false);

  // 3) 逆序：先加载 mcp_demo_data_sync，再精确搜 mcp_demo_Data_Sync → 必须载入前者
  const lowerOfferedApi = fakeApi({ tools: [toolSearch, bash, lower], deferred: [upper, browserNetwork] });
  const loadUpper = await toolSearch.execute({ query: upperName }, lowerOfferedApi, ctx);
  assert.deepEqual(loadedOf(loadUpper), [upperName], '已加载 data_sync 不应遮住延迟的 Data_Sync');
  assert.deepEqual(loadUpper.control?.addTools, [upperName]);
  assert.match(textResult(loadUpper), /Loaded 1 tool\./);
  assert.match(textResult(loadUpper), /^- mcp_demo_Data_Sync: sync upper payload$/m);

  // 4) 跨列表歧义（查询大小写与两处都不同）→ 不应误报「未找到新的延迟工具」，应回退上游路径载入剩余延迟工具
  const crossAmbiguous = await toolSearch.execute({ query: 'MCP_DEMO_DATA_SYNC' }, upperOfferedApi, ctx);
  assert.deepEqual(loadedOf(crossAmbiguous), [lowerName], '跨列表无精确匹配时应回退上游路径');
  assert.deepEqual(crossAmbiguous.control?.addTools, [lowerName]);

  // 5) 仅存在大小写不同且已在工具表里的那一个时，原有「已在工具表」提示行为不变
  const onlyUpperOffered = fakeApi({ tools: [toolSearch, bash, upper], deferred: [browserNetwork] });
  const ciOnlyOffered = await toolSearch.execute({ query: lowerName }, onlyUpperOffered, ctx);
  assert.equal(ciOnlyOffered.control, undefined);
  assert.deepEqual(loadedOf(ciOnlyOffered), []);
  assert.match(textResult(ciOnlyOffered), /已在当前可用工具列表中，可直接调用/);
  assert.match(textResult(ciOnlyOffered), /^- mcp_demo_Data_Sync: /m);
});

test('真 harness：先加载 mcp_demo_Data_Sync 再搜 mcp_demo_data_sync（及逆序）均能加入工具表 (#1194)', async () => {
  const upperName = sanitizeMcpToolName('demo', 'Data_Sync');
  const lowerName = sanitizeMcpToolName('demo', 'data_sync');
  const upper = { ...stubTool(upperName, 'sync upper payload'), deferred: true };
  const lower = { ...stubTool(lowerName, 'sync lower payload'), deferred: true };
  const prevLen = mcpTools.length;
  mcpTools.push(upper, lower);
  try {
    const runCase = async (key: 'CASE-HARNESS-FWD' | 'CASE-HARNESS-REV', first: string, second: string) => {
      const bot = platform.store.createBot({
        name: `CaseHarness-${key}`,
        model: { provider: 'fake', modelId: 'fake-exact' },
      });
      const dm = await platform.ensureDmThread(bot.id);
      const conversationId = String(dm.id);
      const handle = await platform.harnessInstance.conversation(dm.id, ctx);
      assert.ok(handle);

      await handle.submit({ type: 'input', content: `${key} 依次载入两个大小写变体` }, ctx);
      const deadline = Date.now() + 30_000;
      while (Date.now() < deadline) {
        const state = await platform.liveState(conversationId);
        if (!state.running && captured.filter((c) => c.key === key).length >= 3) break;
        await new Promise((resolve) => setTimeout(resolve, 40));
      }

      const reqs = captured.filter((c) => c.key === key).slice(0, 3);
      assert.equal(reqs.length, 3, `${key}: 应当发生三轮模型请求`);
      const [r1, r2, r3] = reqs;
      assert.equal(r1.tools.includes(first), false, `${key}: 初始请求不应含 ${first}`);
      assert.equal(r1.tools.includes(second), false, `${key}: 初始请求不应含 ${second}`);

      assert.deepEqual(
        r2.tools.filter((name) => !r1.tools.includes(name)),
        [first],
        `${key}: 第 1 次精确搜索后只应新增 ${first}`,
      );
      assert.deepEqual(
        r3.tools.filter((name) => !r2.tools.includes(name)),
        [second],
        `${key}: 第 2 次精确搜索后应新增 ${second}（不被已加载的 ${first} 遮住）`,
      );
      assert.ok(
        r3.toolMessages.some((m) => m.includes(`Loaded 1 tool.`) && m.includes(`- ${second}:`)),
        `${key}: 第 2 次搜索工具回执应载入 ${second}: ${JSON.stringify(r3.toolMessages)}`,
      );

      const doc = await platform.harnessInstance.snapshot(AgentDoc, dm.id, ctx);
      const modelTools = doc?.modelTools;
      const addList = Array.isArray(modelTools) ? modelTools : (modelTools?.add ?? []);
      assert.deepEqual([...addList].sort(), [lowerName, upperName].sort());
    };

    await runCase('CASE-HARNESS-FWD', upperName, lowerName);
    await runCase('CASE-HARNESS-REV', lowerName, upperName);
  } finally {
    mcpTools.splice(prevLen);
  }
});

test('matchOfferedTools：大小写完全相等的候选优先于仅忽略大小写变体 (#1216)', () => {
  const upperName = sanitizeMcpToolName('demo', 'Data_Sync');
  const lowerName = sanitizeMcpToolName('demo', 'data_sync');
  const upper = stubTool(upperName, `sync upper payload (alias of ${lowerName})`);
  const lower = stubTool(lowerName, 'sync lower payload');

  // 即使前者在顺序和 description 关键词加分上都占优，精确大小写匹配也必须排第一并在 limit=1 时命中。
  assert.deepEqual(matchOfferedTools(lowerName, [upper, lower], 1), [
    { name: lowerName, firstLine: 'sync lower payload' },
  ]);
  assert.deepEqual(matchOfferedTools(`  ${lowerName}  `, [upper, lower], 1), [
    { name: lowerName, firstLine: 'sync lower payload' },
  ]);

  // 交换顺序并查询另一精确名。
  assert.deepEqual(matchOfferedTools(upperName, [lower, upper], 1), [
    { name: upperName, firstLine: `sync upper payload (alias of ${lowerName})` },
  ]);

  // 无精确大小写匹配时保留原有按分数和原顺序排序（upper 因 description 命中更高分；同分时靠前优先）。
  const upperPlain = stubTool(upperName, 'sync upper payload');
  assert.deepEqual(matchOfferedTools('MCP_DEMO_DATA_SYNC', [upperPlain, lower], 1), [
    { name: upperName, firstLine: 'sync upper payload' },
  ]);
  assert.deepEqual(matchOfferedTools('MCP_DEMO_DATA_SYNC', [lower, upperPlain], 1), [
    { name: lowerName, firstLine: 'sync lower payload' },
  ]);
});

test('tool_search 两个大小写变体均已加载时，精确搜索 limit=1 只提示大小写完全相等的工具 (#1216)', async () => {
  const upperName = sanitizeMcpToolName('demo', 'Data_Sync');
  const lowerName = sanitizeMcpToolName('demo', 'data_sync');
  const upper = stubTool(upperName, 'sync upper payload');
  const lower = stubTool(lowerName, 'sync lower payload');

  const bulletLines = (text: string) => text.split('\n').filter((line) => line.startsWith('- '));

  for (const [label, offeredVariants] of [
    ['[upper, lower]', [upper, lower]],
    ['[lower, upper]', [lower, upper]],
  ] as const) {
    const api = fakeApi({ tools: [toolSearch, bash, ...offeredVariants], deferred: [browserNetwork] });

    for (const [query, other] of [
      [lowerName, upperName],
      [upperName, lowerName],
    ] as const) {
      const res = await toolSearch.execute({ query, limit: 1 }, api, ctx);
      assert.equal(res.control, undefined, `${label} query=${query}: 已加载工具不得返回 control`);
      assert.deepEqual(loadedOf(res), [], `${label} query=${query}: 不得载入新工具`);
      const text = textResult(res);
      assert.match(text, /未找到新的延迟工具，但以下工具已在当前可用工具列表中，可直接调用（无需 tool_search）：/);
      const bullets = bulletLines(text);
      assert.equal(bullets.length, 1, `${label} query=${query} limit=1 只应提示 1 个工具，实际：${JSON.stringify(bullets)}`);
      assert.ok(bullets[0].startsWith(`- ${query}: `), `${label} query=${query} 应命中精确项，实际：${bullets[0]}`);
      assert.equal(text.includes(`- ${other}:`), false, `${label} query=${query} 不得提示错误变体 ${other}`);
    }

    // 不传 limit 时精确项也应排在首位。
    const defaultRes = await toolSearch.execute({ query: lowerName }, api, ctx);
    const defaultBullets = bulletLines(textResult(defaultRes));
    assert.ok(
      defaultBullets[0]?.startsWith(`- ${lowerName}: `),
      `${label} 默认 limit 首条应为精确项 ${lowerName}，实际：${JSON.stringify(defaultBullets)}`,
    );
  }
});
