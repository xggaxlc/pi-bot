/**
 * D264：主窗首屏约 100 条、思考正文延期加载、往上翻页停在当前话题、SSE 快照与首屏同窗。
 */
import './helpers/hermetic-models.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { serve } from '@hono/node-server';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-chat-load-'));
const data = path.join(root, 'data');
fs.mkdirSync(data, { recursive: true });

process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');
const { TRANSCRIPT_WINDOW_DEFAULT } = await import('../src/runtime/thread-query.js');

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

async function appendChat(conversationId: string, text: string): Promise<number> {
  return platform.harnessInstance.commit(async (tx) => {
    const record = await tx.appendEntry(Number(conversationId) as never, {
      kind: 'app.chat',
      model: [{ role: 'user', content: text }],
      data: { author: 'user', text, at: Date.now() },
    } as never);
    return Number(record.id);
  }, BACKGROUND_CONTEXT);
}

async function appendAssistantWithThinking(
  conversationId: string,
  text: string,
  thinking: string,
): Promise<{ seq: number; id: string }> {
  return platform.harnessInstance.commit(async (tx) => {
    const record = await tx.appendEntry(Number(conversationId) as never, {
      kind: 'pi.assistant',
      model: [
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking },
            { type: 'text', text },
          ],
        },
      ],
      data: { text, at: Date.now() },
    } as never);
    return { seq: Number(record.id), id: String(record.id) };
  }, BACKGROUND_CONTEXT);
}

async function getJson(urlPath: string): Promise<{ status: number; body: any }> {
  const res = await fetch(`http://127.0.0.1:${port}${urlPath}`);
  return { status: res.status, body: await res.json() };
}

interface SseEvent {
  event: string;
  data: unknown;
}

async function readSseUntilConnected(urlPath: string, timeoutMs = 8000): Promise<SseEvent[]> {
  const raw = await new Promise<string>((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const req = http.get(`http://127.0.0.1:${port}${urlPath}`, (res) => {
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        buf += chunk;
        if (buf.includes('event: connected')) {
          // 再等一小会儿把 snapshot / entries 收完
          setTimeout(() => finish(() => { res.destroy(); resolve(buf); }), 80);
        }
      });
      res.on('error', (err) => finish(() => reject(err)));
    });
    req.on('error', (err) => finish(() => reject(err)));
    const timer = setTimeout(() => finish(() => { req.destroy(); resolve(''); }), timeoutMs);
  });
  const events: SseEvent[] = [];
  const blocks = raw.split('\n\n');
  for (const block of blocks) {
    const eventMatch = block.match(/^event:\s*(.+)$/m);
    const dataMatch = block.match(/^data:\s*(.*)$/m);
    if (!eventMatch) continue;
    let data: unknown = dataMatch?.[1] ?? '';
    if (typeof data === 'string' && (data.startsWith('{') || data.startsWith('['))) {
      try {
        data = JSON.parse(data);
      } catch {
        /* keep raw */
      }
    }
    events.push({ event: eventMatch[1].trim(), data });
  }
  return events;
}

test('D264/D281：主窗首屏 50 条可见消息，带 entriesCursor，往上翻页停在 pi.reset 且不跨话题', async () => {
  assert.equal(TRANSCRIPT_WINDOW_DEFAULT, 50);
  const bot = platform.store.createBot({ name: 'ChatLoadBot', model: { provider: 'mock', modelId: 'mock' } });
  const dm = await platform.ensureDmThread(bot.id);
  const cid = String(dm.id);

  for (let i = 0; i < 40; i += 1) {
    await appendChat(cid, `topic-1-${i}`);
  }
  await platform.resetThread(cid);
  for (let i = 0; i < 130; i += 1) {
    await appendChat(cid, `topic-2-${i}`);
  }

  const first = await getJson(`/api/threads/${encodeURIComponent(cid)}`);
  assert.equal(first.status, 200);
  assert.equal(first.body.truncated, true, '当前话题长于 50 条可见消息时首屏必须截断');
  assert.equal(first.body.entries.length, 50, '主窗首屏窗口是 50');
  assert.equal(typeof first.body.entriesCursor, 'string', '截断的首屏必须给出往更早翻的游标');
  assert.equal(typeof first.body.topicSeq, 'number', '首屏必须带 topicSeq 供客户端裁剪话题边界');
  const firstTexts: string[] = first.body.entries.map((entry: { text: string }) => entry.text);
  assert.ok(firstTexts.every((text) => text.startsWith('topic-2-')), '首屏不得跨过 pi.reset 带上一个话题');
  assert.ok(firstTexts.includes('topic-2-129'), '首屏应包含当前话题最新一条');
  assert.equal(firstTexts.includes('topic-2-0'), false, '首屏不应已经包含当前话题最早一条');

  let cursor = first.body.entriesCursor as string;
  const earlierTexts: string[] = [];
  let pages = 0;
  let lastNext: string | null = cursor;
  while (lastNext && pages < 10) {
    pages += 1;
    const page = await getJson(
      `/api/threads/${encodeURIComponent(cid)}/entries?withinTopic=1&limit=50&cursor=${encodeURIComponent(lastNext)}`,
    );
    assert.equal(page.status, 200);
    for (const entry of page.body.entries as Array<{ text: string; kind: string }>) {
      earlierTexts.push(entry.text);
      assert.notEqual(entry.kind === 'app.chat' && entry.text.startsWith('topic-1-'), true, 'withinTopic 不得翻进上一个话题的用户消息');
    }
    lastNext = page.body.nextCursor ?? null;
  }
  assert.equal(lastNext, null, '翻到话题头后 nextCursor 必须是 null');
  assert.ok(earlierTexts.includes('topic-2-0'), '往上翻应读到当前话题最早的用户消息');
  assert.equal(
    earlierTexts.some((text) => text.startsWith('topic-1-')),
    false,
    '所有更早页都不得出现上一个话题的正文',
  );
});

test('D264：列表 / 窗口省略思考正文，展开走 thinking 接口；非法 withinTopic 组合返回 400', async () => {
  const bot = platform.store.createBot({ name: 'ThinkingOmitBot', model: { provider: 'mock', modelId: 'mock' } });
  const dm = await platform.ensureDmThread(bot.id);
  const cid = String(dm.id);
  const thinking = '这是不应随首屏下发的长思考正文';
  const assistant = await appendAssistantWithThinking(cid, '可见回复', thinking);

  const first = await getJson(`/api/threads/${encodeURIComponent(cid)}`);
  assert.equal(first.status, 200);
  const entry = (first.body.entries as Array<any>).find((item) => item.id === assistant.id);
  assert.ok(entry, '助手条目应在首屏');
  assert.equal(entry.thinking, undefined, '窗口投影不得带 thinking 正文');
  assert.equal(entry.thinkingChars, thinking.length);

  const fetched = await getJson(
    `/api/threads/${encodeURIComponent(cid)}/entries/${encodeURIComponent(assistant.id)}/thinking`,
  );
  assert.equal(fetched.status, 200);
  assert.equal(fetched.body.thinking, thinking);

  const padded = await appendAssistantWithThinking(cid, '可见回复2', '  两侧空白的思考  ');
  const paddedFirst = await getJson(`/api/threads/${encodeURIComponent(cid)}`);
  const paddedEntry = (paddedFirst.body.entries as Array<any>).find((item) => item.id === padded.id);
  const paddedFetched = await getJson(
    `/api/threads/${encodeURIComponent(cid)}/entries/${encodeURIComponent(padded.id)}/thinking`,
  );
  assert.equal(paddedFetched.body.thinking, '两侧空白的思考');
  assert.equal(paddedEntry.thinkingChars, paddedFetched.body.thinking.length, 'thinkingChars 必须与接口返回的 trim 后正文长度一致');

  const missing = await getJson(`/api/threads/${encodeURIComponent(cid)}/entries/no-such-entry/thinking`);
  assert.equal(missing.status, 404);

  const aroundAndTopic = await getJson(
    `/api/threads/${encodeURIComponent(cid)}/entries?withinTopic=1&around=${encodeURIComponent(assistant.id)}`,
  );
  assert.equal(aroundAndTopic.status, 400);
  assert.equal(aroundAndTopic.body.code, 'invalid_query');

  const taskAndTopic = await getJson(
    `/api/threads/${encodeURIComponent(cid)}/entries?withinTopic=1&taskId=task-x`,
  );
  assert.equal(taskAndTopic.status, 400);
  assert.equal(taskAndTopic.body.code, 'invalid_query');
});

test('D264/D281：无 sinceSeq 的 SSE 快照也只带 50 条可见消息，且不含 thinking 正文', async () => {
  const bot = platform.store.createBot({ name: 'SseWindowBot', model: { provider: 'mock', modelId: 'mock' } });
  const dm = await platform.ensureDmThread(bot.id);
  const cid = String(dm.id);
  for (let i = 0; i < 120; i += 1) {
    await appendChat(cid, `sse-${i}`);
  }
  const thinking = '快照里也不该出现的思考';
  const assistant = await appendAssistantWithThinking(cid, 'sse-tail', thinking);

  const events = await readSseUntilConnected(`/api/events?conversationId=${encodeURIComponent(cid)}`);
  const snap = events.find((event) => event.event === 'snapshot');
  assert.ok(snap, '无 sinceSeq 时应有 snapshot');
  const entries = (snap!.data as { entries: Array<any> }).entries;
  assert.equal(entries.length, 50, 'SSE 快照窗口必须与首屏 50 对齐');
  const snapData = snap!.data as { topicSeq?: number; entriesCursor?: string | null; truncated?: boolean };
  assert.equal(typeof snapData.topicSeq, 'number', 'SSE 快照必须带 topicSeq');
  assert.ok('entriesCursor' in snapData, 'SSE 快照必须带 entriesCursor（与首屏同口径）');
  const projected = entries.find((item) => item.id === assistant.id);
  assert.ok(projected, '快照应包含最新助手条目');
  assert.equal(projected.thinking, undefined, '快照不得带 thinking 正文');
  assert.equal(projected.thinkingChars, thinking.length);
});

test('优化一/二/三：bootstrap 带 dmConversationIds；?sinceSeq= 走 delta 与回退；tool/compaction 正文按需读取', async () => {
  const bot = platform.store.createBot({ name: 'FastLoadBot', model: { provider: 'mock', modelId: 'mock' } });
  const dm = await platform.ensureDmThread(bot.id);
  const cid = String(dm.id);

  const u1 = await appendChat(cid, '第一句');
  // 写入一条非派单 toolResult、一条派单 toolResult 和一条压缩摘要
  const toolEntry = await platform.harnessInstance.commit(async (tx) => {
    const rec = await tx.appendEntry(Number(cid) as never, {
      kind: 'pi.tool-result',
      model: [
        {
          role: 'toolResult',
          toolName: 'bash',
          isError: false,
          content: [{ type: 'text', text: '这是很长的 bash 输出正文' }],
        },
      ],
      data: { at: Date.now() },
    } as never);
    return { id: String(rec.id), seq: Number(rec.id) };
  }, BACKGROUND_CONTEXT);

  const dispatchEntry = await platform.harnessInstance.commit(async (tx) => {
    const rec = await tx.appendEntry(Number(cid) as never, {
      kind: 'pi.tool-result',
      model: [
        {
          role: 'toolResult',
          toolName: 'assign_task',
          isError: false,
          details: { taskId: 'task-1', to: 'bot-b', title: '子任务' },
          content: [{ type: 'text', text: '已派给 bot-b' }],
        },
      ],
      data: { at: Date.now() },
    } as never);
    return { id: String(rec.id), seq: Number(rec.id) };
  }, BACKGROUND_CONTEXT);

  const compactionEntry = await platform.harnessInstance.commit(async (tx) => {
    const rec = await tx.appendEntry(Number(cid) as never, {
      kind: 'pi.compaction',
      head: Number(u1) as never,
      model: [{ role: 'user', content: [{ type: 'text', text: '## 压缩摘要\n总结了前面 50 轮对话' }] }],
      data: { at: Date.now() },
    } as never);
    return { id: String(rec.id), seq: Number(rec.id) };
  }, BACKGROUND_CONTEXT);

  // 1. /api/bootstrap 带 dmConversationIds
  const boot = await getJson('/api/bootstrap');
  assert.equal(boot.status, 200);
  assert.equal(boot.body.dmConversationIds?.[bot.id], cid);

  // 2. 首屏窗口：非派单 tool 与 compaction 省略正文改带 textChars；派单 tool 保留正文
  const full = await getJson(`/api/threads/${encodeURIComponent(cid)}`);
  assert.equal(full.status, 200);
  const fullTool = (full.body.entries as Array<any>).find((e) => e.id === toolEntry.id);
  const fullDispatch = (full.body.entries as Array<any>).find((e) => e.id === dispatchEntry.id);
  const fullCompaction = (full.body.entries as Array<any>).find((e) => e.id === compactionEntry.id);
  assert.equal(fullTool.text, '');
  assert.equal(fullTool.textChars, '这是很长的 bash 输出正文'.length);
  assert.equal(fullDispatch.text, '已派给 bot-b');
  assert.equal(fullDispatch.textChars, undefined);
  assert.equal(fullCompaction.text, '');
  assert.ok(fullCompaction.textChars > 0);

  // 3. 按需读取 /content 接口返回完整正文
  const toolContent = await getJson(
    `/api/threads/${encodeURIComponent(cid)}/entries/${encodeURIComponent(toolEntry.id)}/content`,
  );
  assert.equal(toolContent.status, 200);
  assert.equal(toolContent.body.text, '这是很长的 bash 输出正文');

  const compactContent = await getJson(
    `/api/threads/${encodeURIComponent(cid)}/entries/${encodeURIComponent(compactionEntry.id)}/content`,
  );
  assert.equal(compactContent.status, 200);
  assert.ok(compactContent.body.text.includes('总结了前面 50 轮对话'));

  const missingContent = await getJson(`/api/threads/${encodeURIComponent(cid)}/entries/no-such/content`);
  assert.equal(missingContent.status, 404);

  // 4. GET /api/threads/:cid?sinceSeq= 增量命中与无新消息
  const upToDate = await getJson(`/api/threads/${encodeURIComponent(cid)}?sinceSeq=${compactionEntry.seq}`);
  assert.equal(upToDate.status, 200);
  assert.equal(upToDate.body.delta, true);
  assert.deepEqual(upToDate.body.entries, []);

  const u2 = await appendChat(cid, '增量新消息');
  const deltaRes = await getJson(`/api/threads/${encodeURIComponent(cid)}?sinceSeq=${compactionEntry.seq}`);
  assert.equal(deltaRes.status, 200);
  assert.equal(deltaRes.body.delta, true);
  assert.equal(deltaRes.body.entries.length, 1);
  assert.equal(deltaRes.body.entries[0].text, '增量新消息');

  // 5. 跨 pi.reset 后 ?sinceSeq= 必须回退到完整窗口（delta: false）
  await platform.resetThread(cid);
  await appendChat(cid, '新话题消息');
  const resetFallback = await getJson(`/api/threads/${encodeURIComponent(cid)}?sinceSeq=${u2}`);
  assert.equal(resetFallback.status, 200);
  assert.equal(resetFallback.body.delta, false);
  assert.ok(resetFallback.body.entries.some((e: { text: string }) => e.text === '新话题消息'));
  assert.equal(resetFallback.body.entries.some((e: { text: string }) => e.text === '第一句'), false);
});

test('长会话翻页不漏上下文压缩分隔条（即使 anchorSeq 跨页边界前移）', async () => {
  const bot = platform.store.createBot({ name: 'CompactionPageBot', model: { provider: 'mock', modelId: 'mock' } });
  const dm = await platform.ensureDmThread(bot.id);
  const cid = String(dm.id);

  // 制造跨 3 页边界的场景：在第 125、215 条后插入 pi.compaction，并将 head 指回距其 80 条之前
  const chatSeqs: number[] = [];
  const compactionIds: string[] = [];
  for (let i = 0; i < 240; i += 1) {
    const seq = await appendChat(cid, `msg-${i}`);
    chatSeqs.push(seq);
    if (i === 125 || i === 215) {
      const headTarget = chatSeqs[Math.max(0, chatSeqs.length - 80)]!;
      const compId = await platform.harnessInstance.commit(async (tx) => {
        const rec = await tx.appendEntry(Number(cid) as never, {
          kind: 'pi.compaction',
          head: Number(headTarget) as never,
          model: [{ role: 'user', content: [{ type: 'text', text: `summary-at-${i}` }] }],
          data: { at: Date.now() },
        } as never);
        return String(rec.id);
      }, BACKGROUND_CONTEXT);
      compactionIds.push(compId);
    }
  }

  const collectedIds: string[] = [];
  const first = await getJson(`/api/threads/${encodeURIComponent(cid)}`);
  assert.equal(first.status, 200);
  collectedIds.push(...(first.body.entries as Array<{ id: string }>).map((e) => e.id));

  let cursor = first.body.entriesCursor as string | null;
  let pages = 0;
  while (cursor) {
    pages += 1;
    assert.ok(pages < 10, '分页应有限收敛');
    const page = await getJson(
      `/api/threads/${encodeURIComponent(cid)}/entries?withinTopic=1&cursor=${encodeURIComponent(cursor)}&limit=${TRANSCRIPT_WINDOW_DEFAULT}`,
    );
    assert.equal(page.status, 200);
    collectedIds.push(...(page.body.entries as Array<{ id: string }>).map((e) => e.id));
    cursor = page.body.nextCursor ?? null;
  }

  // 每条消息和每条压缩分隔条都应恰好出现 1 次（0 丢失、0 重复）
  const expectedTotal = chatSeqs.length + compactionIds.length;
  assert.equal(collectedIds.length, expectedTotal, '翻完所有页总条数应与真实条数一致');
  assert.equal(new Set(collectedIds).size, expectedTotal, '不应有重复条目或漏页');
  for (const cidComp of compactionIds) {
    assert.ok(collectedIds.includes(cidComp), `压缩分隔条 ${cidComp} 不得在翻页切片时漏掉`);
  }
});
