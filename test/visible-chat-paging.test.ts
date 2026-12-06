/**
 * D281：主聊天窗按「可见消息」分页、过程组服务端折叠摘要、以及展开时的 `[fromSeq, toSeq]` 区间懒加载。
 */
import './helpers/hermetic-models.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { serve } from '@hono/node-server';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-visible-paging-'));
const data = path.join(root, 'data');
fs.mkdirSync(data, { recursive: true });

process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');
const { TRANSCRIPT_WINDOW_DEFAULT } = await import('../src/runtime/thread-query.js');
const { PROCESS_FOLD_MIN_ENTRIES } = await import('../src/runtime/client-entry.js');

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

async function getJson(urlPath: string): Promise<{ status: number; body: any }> {
  const res = await fetch(`http://127.0.0.1:${port}${urlPath}`);
  return { status: res.status, body: await res.json() };
}

async function appendUser(conversationId: string, text: string): Promise<number> {
  return platform.harnessInstance.commit(async (tx) => {
    const rec = await tx.appendEntry(Number(conversationId) as never, {
      kind: 'app.chat',
      model: [{ role: 'user', content: text }],
      data: { author: 'user', text, at: Date.now() },
    } as never);
    return Number(rec.id);
  }, BACKGROUND_CONTEXT);
}

async function appendAssistantText(conversationId: string, text: string, thinking?: string): Promise<number> {
  return platform.harnessInstance.commit(async (tx) => {
    const content: any[] = [];
    if (thinking) content.push({ type: 'thinking', thinking });
    content.push({ type: 'text', text });
    const rec = await tx.appendEntry(Number(conversationId) as never, {
      kind: 'pi.assistant',
      model: [{ role: 'assistant', stopReason: 'stop', content }],
      data: { text, at: Date.now() },
    } as never);
    return Number(rec.id);
  }, BACKGROUND_CONTEXT);
}

async function appendAcpTool(
  conversationId: string,
  toolName: string,
  options: { output?: string; durationMs?: number; isError?: boolean; input?: Record<string, unknown> } = {},
): Promise<number> {
  return platform.harnessInstance.commit(async (tx) => {
    const rec = await tx.appendEntry(Number(conversationId) as never, {
      kind: 'app.acp-tool',
      data: {
        toolName,
        output: options.output ?? 'ok',
        durationMs: options.durationMs ?? 120,
        isError: options.isError === true,
        input: options.input ?? { command: 'echo hi' },
        at: Date.now(),
      },
    } as never);
    return Number(rec.id);
  }, BACKGROUND_CONTEXT);
}

test('D281：200 次工具调用只占 1 条折叠摘要，不把用户消息与上轮对话挤出首屏', async () => {
  assert.equal(TRANSCRIPT_WINDOW_DEFAULT, 50);
  const bot = platform.store.createBot({ name: 'Acp200Bot', model: { provider: 'mock', modelId: 'mock' } });
  const dm = await platform.ensureDmThread(bot.id);
  const cid = String(dm.id);

  await appendUser(cid, '上一轮问题');
  await appendAssistantText(cid, '上一轮回答');
  await appendUser(cid, '帮我排查并修复整个仓库');

  const toolSeqs: number[] = [];
  for (let i = 0; i < 200; i += 1) {
    const seq = await appendAcpTool(cid, i % 2 === 0 ? 'bash' : 'read', {
      durationMs: 50,
      isError: i === 7,
      input: i % 2 === 0 ? { command: `step-${i}` } : { path: `src/f-${i}.ts` },
    });
    toolSeqs.push(seq);
  }
  await appendAssistantText(cid, '已完成全部排查并给出结论');

  const first = await getJson(`/api/threads/${encodeURIComponent(cid)}`);
  assert.equal(first.status, 200);
  assert.equal(first.body.truncated, false, '4 条可见消息远低于首屏上限 50，不应截断');
  assert.equal(first.body.entriesCursor, null);

  const entries = first.body.entries as Array<any>;
  const texts = entries.filter((e) => e.role === 'user' || e.role === 'assistant').map((e) => e.text);
  assert.deepEqual(texts, [
    '上一轮问题',
    '上一轮回答',
    '帮我排查并修复整个仓库',
    '已完成全部排查并给出结论',
  ]);

  const summaries = entries.filter((e) => e.role === 'process-summary');
  assert.equal(summaries.length, 1, '200 次工具调用必须整段折成 1 条 process-summary');
  const summary = summaries[0]!;
  assert.equal(summary.processSummary.toolCount, 200);
  assert.equal(summary.processSummary.thinkingCount, 0);
  assert.equal(summary.processSummary.failedCount, 1);
  assert.equal(summary.processSummary.startSeq, toolSeqs[0]);
  assert.equal(summary.processSummary.endSeq, toolSeqs[199]);
  assert.equal(summary.processSummary.durationMs, 200 * 50);
  assert.deepEqual(
    summary.processSummary.toolSamples.map((s: { toolName: string }) => s.toolName),
    ['bash', 'read'],
  );
  assert.equal(entries.some((e) => e.role === 'tool'), false, '折入摘要的 200 条 tool 不应随首屏下发');
});

test('D281：重工具多轮长会话按可见消息计页，翻页不断裂过程组、不漏不重、停在 pi.reset', async () => {
  const bot = platform.store.createBot({ name: 'MultiTurnHeavyBot', model: { provider: 'mock', modelId: 'mock' } });
  const dm = await platform.ensureDmThread(bot.id);
  const cid = String(dm.id);

  await appendUser(cid, 'old-topic-msg');
  await platform.resetThread(cid);

  // 当前话题：35 轮 × (1 user + 10 tools + 1 assistant) = 70 条可见消息 + 350 条工具调用 + 1 条 pi.reset
  const expectedVisibleTexts: string[] = [];
  for (let turn = 0; turn < 35; turn += 1) {
    const uText = `u-${turn}`;
    expectedVisibleTexts.push(uText);
    await appendUser(cid, uText);
    for (let t = 0; t < 10; t += 1) {
      await appendAcpTool(cid, 'bash', { durationMs: 10 });
    }
    const aText = `a-${turn}`;
    expectedVisibleTexts.push(aText);
    await appendAssistantText(cid, aText);
  }

  const first = await getJson(`/api/threads/${encodeURIComponent(cid)}`);
  assert.equal(first.status, 200);
  assert.equal(first.body.truncated, true);
  assert.equal(typeof first.body.entriesCursor, 'string');

  const firstEntries = first.body.entries as Array<any>;
  const firstVisible = firstEntries.filter((e) => e.role !== 'process-summary');
  assert.equal(firstVisible.length, 50, '首屏恰好返回 50 条可见消息');
  // 50 条 = 25 轮 (u-10..a-34)，每轮 10 条工具折成 1 条 process-summary => 25 条 summary
  const firstSummaries = firstEntries.filter((e) => e.role === 'process-summary');
  assert.equal(firstSummaries.length, 25, '首屏 25 轮的工具组全部完整保留且未被劈开');
  assert.ok(firstSummaries.every((s) => s.processSummary.toolCount === 10));

  const collectedVisible: any[] = [...firstVisible];
  const collectedSummaries: any[] = [...firstSummaries];
  let cursor: string | null = first.body.entriesCursor;
  let pages = 0;
  while (cursor) {
    pages += 1;
    assert.ok(pages < 10, '分页应有限收敛');
    const page = await getJson(
      `/api/threads/${encodeURIComponent(cid)}/entries?withinTopic=1&limit=50&cursor=${encodeURIComponent(cursor)}`,
    );
    assert.equal(page.status, 200);
    const pageEntries = page.body.entries as Array<any>;
    for (const e of pageEntries) {
      if (e.role === 'process-summary') collectedSummaries.push(e);
      else collectedVisible.push(e);
    }
    cursor = page.body.nextCursor ?? null;
  }

  // 验证：总可见消息 = 1 (pi.reset) + 70 (u/a) = 71，不重不漏、不含 old-topic-msg
  const visibleIds = collectedVisible.map((e) => e.id);
  assert.equal(new Set(visibleIds).size, 71, '所有可见消息应恰好出现 1 次');
  assert.equal(collectedVisible.length, 71);
  assert.equal(
    collectedVisible.some((e) => e.text === 'old-topic-msg'),
    false,
    'withinTopic 不得越过 pi.reset 读入旧话题',
  );
  const actualTexts = collectedVisible
    .filter((e) => e.role === 'user' || e.role === 'assistant')
    .sort((a, b) => a.seq - b.seq)
    .map((e) => e.text);
  assert.deepEqual(actualTexts, expectedVisibleTexts);

  // 验证：35 轮工具组全部完整（每组 10 次，无任何拆分）
  assert.equal(collectedSummaries.length, 35);
  assert.ok(collectedSummaries.every((s) => s.processSummary.toolCount === 10));
});

test('D281：entries 区间接口支持懒加载明细、预热首条 toolArgs、分页与参数校验', async () => {
  const bot = platform.store.createBot({ name: 'RangeLoadBot', model: { provider: 'mock', modelId: 'mock' } });
  const dm = await platform.ensureDmThread(bot.id);
  const cid = String(dm.id);

  await appendUser(cid, 'run tools');
  // 写入一条纯 toolCall（无正文无思考，toThreadEntry 会过滤掉）紧接 12 条 toolResult
  const toolResultSeqs: number[] = [];
  await platform.harnessInstance.commit(async (tx) => {
    const calls = Array.from({ length: 12 }, (_, idx) => ({
      type: 'toolCall',
      id: `call-${idx}`,
      name: 'bash',
      arguments: { command: `cmd-${idx}` },
    }));
    await tx.appendEntry(Number(cid) as never, {
      kind: 'pi.assistant',
      model: [{ role: 'assistant', stopReason: 'toolUse', content: calls }],
      data: { at: Date.now() },
    } as never);
    for (let idx = 0; idx < 12; idx += 1) {
      const rec = await tx.appendEntry(Number(cid) as never, {
        kind: 'pi.tool-result',
        model: [
          {
            role: 'toolResult',
            toolCallId: `call-${idx}`,
            toolName: 'bash',
            isError: false,
            content: [{ type: 'text', text: `out-${idx}` }],
          },
        ],
        data: { at: Date.now() },
      } as never);
      toolResultSeqs.push(Number(rec.id));
    }
  }, BACKGROUND_CONTEXT);
  await appendAssistantText(cid, 'done');

  const fromSeq = toolResultSeqs[0]!;
  const toSeq = toolResultSeqs[11]!;

  // 1. 分页拉取 [fromSeq, toSeq]，limit=5；即使 pi.assistant 在 fromSeq 之前，首条 toolArgs 也必须被预热还原
  const p1 = await getJson(
    `/api/threads/${encodeURIComponent(cid)}/entries?fromSeq=${fromSeq}&toSeq=${toSeq}&limit=5`,
  );
  assert.equal(p1.status, 200);
  assert.equal(p1.body.entries.length, 5);
  assert.equal(p1.body.hasMore, true);
  assert.equal(p1.body.nextFromSeq, toolResultSeqs[4]! + 1);
  assert.deepEqual(p1.body.entries[0].toolArgs, { command: 'cmd-0' }, '前置 pi.assistant 的 toolArgs 必须预热成功');

  const p2 = await getJson(
    `/api/threads/${encodeURIComponent(cid)}/entries?fromSeq=${p1.body.nextFromSeq}&toSeq=${toSeq}&limit=5`,
  );
  assert.equal(p2.status, 200);
  assert.equal(p2.body.entries.length, 5);
  assert.equal(p2.body.hasMore, true);

  const p3 = await getJson(
    `/api/threads/${encodeURIComponent(cid)}/entries?fromSeq=${p2.body.nextFromSeq}&toSeq=${toSeq}&limit=5`,
  );
  assert.equal(p3.status, 200);
  assert.equal(p3.body.entries.length, 2);
  assert.equal(p3.body.hasMore, false);
  assert.equal(p3.body.nextFromSeq, null);

  const allSeqs = [...p1.body.entries, ...p2.body.entries, ...p3.body.entries].map((e) => e.seq);
  assert.deepEqual(allSeqs, toolResultSeqs);

  // 2. 非法参数返回 400 / 不存在的会话返回 404
  assert.equal((await getJson(`/api/threads/${encodeURIComponent(cid)}/entries?fromSeq=${fromSeq}`)).status, 400);
  assert.equal((await getJson(`/api/threads/${encodeURIComponent(cid)}/entries?fromSeq=${toSeq}&toSeq=${fromSeq}`)).status, 400);
  assert.equal((await getJson(`/api/threads/${encodeURIComponent(cid)}/entries?fromSeq=0&toSeq=${toSeq}`)).status, 400);
  assert.equal(
    (await getJson(`/api/threads/${encodeURIComponent(cid)}/entries?fromSeq=${fromSeq}&toSeq=${toSeq}&withinTopic=1`)).status,
    400,
  );
  assert.equal(
    (await getJson(`/api/threads/${encodeURIComponent(cid)}/entries?fromSeq=${fromSeq}&toSeq=${toSeq}&limit=0`)).status,
    400,
  );
  // limit 与 fromSeq/toSeq 一样按「规范化字符串回比」校验：不接受 parseInt 只吃前缀的写法。
  assert.equal(
    (await getJson(`/api/threads/${encodeURIComponent(cid)}/entries?fromSeq=${fromSeq}&toSeq=${toSeq}&limit=200junk`))
      .status,
    400,
  );
  assert.equal(
    (await getJson(`/api/threads/${encodeURIComponent(cid)}/entries?fromSeq=${fromSeq}&toSeq=${toSeq}&limit=1e3`)).status,
    400,
  );
  assert.equal((await getJson(`/api/threads/999999/entries?fromSeq=1&toSeq=10`)).status, 404);
});

test('D281：低于折叠阈值与紧邻 bot-file 的 send_file 不折进新摘要', async () => {
  assert.equal(PROCESS_FOLD_MIN_ENTRIES, 4);
  const bot = platform.store.createBot({ name: 'ThresholdAndFileBot', model: { provider: 'mock', modelId: 'mock' } });
  const dm = await platform.ensureDmThread(bot.id);
  const cid = String(dm.id);

  await appendUser(cid, '发文件给我');
  // 3 条工具 (< 4) 不折叠
  for (let i = 0; i < 3; i += 1) {
    await appendAcpTool(cid, 'read', { durationMs: 20 });
  }
  await platform.harnessInstance.commit(async (tx) => {
    await tx.appendEntry(Number(cid) as never, {
      kind: 'app.bot-file',
      data: {
        text: '请查收文件',
        attachments: [{ name: 'report.txt', storedName: 'rand-report.txt', kind: 'text' }],
        at: Date.now(),
      },
    } as never);
    await tx.appendEntry(Number(cid) as never, {
      kind: 'pi.tool-result',
      model: [{ role: 'toolResult', toolName: 'send_file', isError: false, content: [{ type: 'text', text: 'sent' }] }],
      data: { at: Date.now() },
    } as never);
  }, BACKGROUND_CONTEXT);
  // 紧跟 send_file 后的 4 条工具应折叠成 1 条摘要，而 send_file 保持独立以便前端与 bot-file 对齐
  for (let i = 0; i < 4; i += 1) {
    await appendAcpTool(cid, 'bash', { durationMs: 30 });
  }
  await appendAssistantText(cid, '文件已发出');

  const res = await getJson(`/api/threads/${encodeURIComponent(cid)}`);
  assert.equal(res.status, 200);
  const entries = res.body.entries as Array<any>;
  const tools = entries.filter((e) => e.role === 'tool');
  assert.equal(tools.length, 4, '3 条短过程 + 1 条 send_file 应保持展开');
  assert.equal(tools[3]?.toolName, 'send_file');
  const summaries = entries.filter((e) => e.role === 'process-summary');
  assert.equal(summaries.length, 1);
  assert.equal(summaries[0]?.processSummary.toolCount, 4);
});
