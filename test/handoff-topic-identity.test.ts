import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { importWeb } from './helpers/web.js';

/**
 * #485（#478 复审的残留）：**重置分隔线滑出首屏窗口之后**，执行控制台还能不能认出「换了话题」。
 *
 * 现场：工单回退到执行方 dm 读轨迹（`taskConversationId` 为空，D131），dm 是一个共享会话。人到 dm 里开了新
 * 话题（`pi.reset`），又写了 200 条以上 —— 分隔线滑出「最新 200 条」的窗口，新旧窗口里都没有 `pi.reset`，
 * 两个窗口也都没有本工单的 Spec。此时前端只有两样东西可用：`entries` 与 `entriesCursor`。两者都只能说明
 * 「有更早的记录」，分不出「上一个话题」。于是：
 *
 * 1. 轮询把上一个话题的 200 条并进当前轨迹，并且留着旧话题的游标；
 * 2. 拿着旧游标点「加载更早」，服务端按话题边界拒绝（空页 + `nextCursor: null`），但已经合进界面的旧条目
 *    一条都不会被移除；
 * 3. 同一工单的旧轮询响应迟到时，会把当前窗口 / Spec 改回旧话题。
 *
 * 修法：服务端在控制台的两个读口上各带一个**与可见窗口无关**的稳定话题标识 `topicSeq`（当前话题起点那条
 * `pi.reset` 的 seq，`0` = 会话没重置过），客户端按它隔离轨迹 / 游标 / Spec，并丢弃发往旧话题的迟到响应。
 *
 * 本文件上半段钉接口契约（真起服务、真 `POST /reset`），下半段把**服务端真实返回**灌进前端状态机，钉住
 * 「不再合并旧轨迹」与「迟到响应不回写」两条行为。
 */

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-handoff-topic-identity-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');
const { applyExecutionPoll, applyEarlierPage, applyExecutionWindow } = await importWeb<any>(
  'features/chat/handoff/useBotHandoff',
);

const boss = platform.store.createBot({ name: 'Boss', model: { provider: 'nope', modelId: 'nope' } });
const executor = platform.store.createBot({ name: 'Executor', model: { provider: 'nope', modelId: 'nope' } });
const dm = (await platform.ensureDmThread(executor.id)).id as number;

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

async function request(text: string, taskId: string): Promise<void> {
  await platform.harnessInstance.commit(
    async (tx) =>
      tx.appendEntry(dm, {
        kind: 'app.bot-message',
        model: [{ role: 'user', content: [{ type: 'text', text }] }],
        data: { from: boss.id, to: executor.id, text, direction: 'request', taskId, at: Date.now() },
      } as never),
    BACKGROUND_CONTEXT,
  );
}

async function bulkChat(prefix: string, count: number): Promise<void> {
  await platform.harnessInstance.commit(async (tx) => {
    for (let step = 0; step < count; step += 1) {
      await tx.appendEntry(dm, {
        kind: 'app.chat',
        model: [{ role: 'assistant', content: [{ type: 'text', text: `${prefix} ${step}` }] }],
        data: { text: `${prefix} ${step}`, author: 'bot', at: Date.now() },
      } as never);
    }
  }, BACKGROUND_CONTEXT);
}

interface EntryDto {
  id: string;
  seq: number;
  role: string;
  kind: string;
  text: string;
}

interface DetailDto {
  entries: EntryDto[];
  truncated: boolean;
  specEntry?: EntryDto | null;
  entriesCursor?: string | null;
  topicSeq?: number | null;
}

interface PageDto {
  entries: EntryDto[];
  nextCursor: string | null;
  topicSeq?: number | null;
}

const detail = async (taskId: string): Promise<DetailDto> => {
  const response = await app.request(`/api/threads/${dm}?taskId=${taskId}`);
  if (response.status !== 200) assert.equal(response.status, 200, await response.text());
  return (await response.json()) as DetailDto;
};

const page = async (taskId: string, cursor: string, limit = 200): Promise<PageDto> => {
  const response = await app.request(
    `/api/threads/${dm}/entries?taskId=${encodeURIComponent(taskId)}&limit=${limit}` +
      `&cursor=${encodeURIComponent(cursor)}`,
  );
  if (response.status !== 200) assert.equal(response.status, 200, await response.text());
  return (await response.json()) as PageDto;
};

const taskId = 'topic-identity';
platform.db.upsertTask({
  id: taskId,
  title: 'topic identity',
  spec: '工单正文（弹窗不显示它）',
  priority: 'normal',
  status: 'running',
  fromBotId: boss.id,
  toBotId: executor.id,
  conversationId: String(dm),
  taskConversationId: null,
  runtimeTaskId: '777',
  depth: 1,
  progress: '',
  result: '',
  error: '',
  createdAt: Date.now(),
  updatedAt: Date.now(),
  completedAt: null,
} as never);

// —— 话题 A：另一个工单的派活指令 + 210 条步骤（本工单在这条话题里没有 Spec）——
await request('【别的工单】不属于本工单的派活指令', 'other-task');
await bulkChat('旧话题步骤', 210);
const topicA = await detail(taskId);

// —— 切话题：`pi.reset` 之后再写 210 条，分隔线滑出「最新 200 条」的窗口 ——
const resetResponse = await app.request(`/api/threads/${dm}/reset`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({}),
});
assert.equal(resetResponse.status, 200, 'POST /reset');
await bulkChat('新话题步骤', 210);
const topicB = await detail(taskId);

const ids = (entries: { id: string }[]): string[] => entries.map((entry) => entry.id);
const hasReset = (entries: EntryDto[]): boolean => entries.some((entry) => entry.kind === 'pi.reset');

test('the two windows really are the shape from #485: no divider, no Spec, cursor still there', () => {
  assert.equal(hasReset(topicA.entries), false, '话题 A 的窗口里看不到分隔线');
  assert.equal(hasReset(topicB.entries), false, '话题 B 的窗口里也看不到分隔线（重置线已滑出首屏）');
  assert.equal(topicB.entries.length, 200, '窗口仍是「最新 200 条」');
  assert.equal(topicA.specEntry ?? null, null, '话题 A 里没有本工单的指令');
  assert.equal(topicB.specEntry ?? null, null, '话题 B 里也没有本工单的指令');
  assert.equal(typeof topicA.entriesCursor, 'string');
  assert.equal(typeof topicB.entriesCursor, 'string', '新窗口仍可向前翻页 —— 旧逻辑正是在这里认不出话题变化');
});

test('both console reads carry a window-independent topicSeq (0 = no reset, else the reset seq)', async () => {
  assert.equal(topicA.topicSeq, 0, '话题 A 之前没有重置：标识是 0');

  const topics = await platform.topics(String(dm));
  assert.equal(topics.ok, true);
  const current = topics.ok ? topics.topics.find((topic: { isCurrent: boolean }) => topic.isCurrent) : undefined;
  assert.ok(current, '当前话题必须能在话题列表里找到');
  assert.equal(topicB.topicSeq, Number(current.id), '话题标识 = 当前话题起点那条 pi.reset 的 seq');
  assert.ok(Number(topicB.topicSeq) > 0, '话题 B 的标识必须是正数');
  assert.ok(
    topicB.entries.every((entry) => entry.seq >= Number(topicB.topicSeq)),
    '话题 B 的窗口里没有一条属于上一个话题',
  );

  const olderPage = await page(taskId, String(topicB.entriesCursor));
  assert.equal(olderPage.topicSeq, topicB.topicSeq, '「更早一页」读口带同一个话题标识');
  assert.equal(olderPage.entries[0]?.kind, 'pi.reset', '翻到话题起点时那条分隔线本身也在页里');
  assert.equal(olderPage.nextCursor, null);
});

test('a cursor from the previous topic is refused by the server, and the page says which topic it is', async () => {
  const stale = await page(taskId, String(topicA.entriesCursor));
  assert.deepEqual(stale.entries, [], '旧话题游标不能翻出新话题边界之前的记录');
  assert.equal(stale.nextCursor, null);
  assert.equal(stale.topicSeq, topicB.topicSeq, '空页也要带上当前话题标识，客户端才知道自己该不该认这一页');
});

test('a poll from the new topic replaces the trace and the cursor instead of merging the old topic (#485)', () => {
  const state = {
    entries: topicA.entries,
    olderCursor: topicA.entriesCursor ?? null,
    specEntry: topicA.specEntry ?? null,
    topicSeq: topicA.topicSeq ?? null,
  };
  const polled = applyExecutionPoll(
    state,
    {
      entries: topicB.entries,
      entriesCursor: topicB.entriesCursor ?? null,
      specEntry: topicB.specEntry ?? null,
      topicSeq: topicB.topicSeq ?? null,
    },
    { requestedTopicSeq: state.topicSeq },
  );
  const newIds = new Set(ids(topicB.entries));
  assert.deepEqual(
    ids(polled.entries).filter((id) => !newIds.has(id)),
    [],
    '上一个话题的 200 条一条都不许并进当前轨迹（旧逻辑会把两个窗口直接并集）',
  );
  assert.equal(polled.entries.length, topicB.entries.length);
  assert.equal(polled.olderCursor, topicB.entriesCursor, '游标必须是新话题的，不能留着旧话题那个');
  assert.equal(polled.topicSeq, topicB.topicSeq);
  assert.equal(polled.specEntry ?? null, null);
});

test('a late poll issued before the reset does not write back (#485, second boundary)', () => {
  const state = {
    entries: topicB.entries,
    olderCursor: topicB.entriesCursor ?? null,
    specEntry: topicB.specEntry ?? null,
    topicSeq: topicB.topicSeq ?? null,
  };
  // 这轮响应是重置之前发出的（`requestedTopicSeq` = 话题 A），现在才回来。
  const late = applyExecutionPoll(
    state,
    {
      entries: topicA.entries,
      entriesCursor: topicA.entriesCursor ?? null,
      specEntry: topicA.specEntry ?? null,
      topicSeq: topicA.topicSeq ?? null,
    },
    { requestedTopicSeq: topicA.topicSeq ?? null },
  );
  assert.deepEqual(ids(late.entries), ids(state.entries), '迟到的旧响应不能把轨迹改回旧话题');
  assert.equal(late.olderCursor, state.olderCursor, '游标也不能被旧响应改回去');
  assert.equal(late.topicSeq, state.topicSeq);
  assert.equal(late.specEntry, state.specEntry);
});

test('a late earlier-page from the previous topic is dropped whole, not merged (#485)', () => {
  const state = {
    entries: topicB.entries,
    olderCursor: topicB.entriesCursor ?? null,
    topicSeq: topicB.topicSeq ?? null,
  };
  const late = applyEarlierPage(state, {
    entries: topicA.entries,
    nextCursor: 'cursor-from-old-topic',
    topicSeq: topicA.topicSeq ?? null,
  });
  assert.deepEqual(ids(late.entries), ids(state.entries), '旧话题的分页一条都不能并进来');
  assert.equal(late.olderCursor, state.olderCursor, '游标不动，等下一次轮询把当前话题带回来');
  assert.equal(late.topicSeq, state.topicSeq);
});

test('the server refusing an old cursor collapses the button but never removes what is on screen', async () => {
  const state = {
    entries: topicB.entries,
    olderCursor: String(topicB.entriesCursor),
    topicSeq: topicB.topicSeq ?? null,
  };
  const stale = await page(taskId, String(topicA.entriesCursor));
  const after = applyEarlierPage(state, stale);
  assert.deepEqual(ids(after.entries), ids(state.entries), '空页不能让已经显示的新话题轨迹消失');
  assert.equal(after.olderCursor, null, '服务端说到头了，按钮收起');
});

test('applyExecutionWindow drops entries older than a known topicSeq', () => {
  const loaded = [
    { id: 'a1', seq: 10, role: 'assistant', kind: 'app.chat', text: '上一条话题' },
    { id: 'b2', seq: 25, role: 'assistant', kind: 'app.chat', text: '当前话题 1' },
  ];
  const incoming = [
    { id: 'b3', seq: 30, role: 'assistant', kind: 'app.chat', text: '当前话题 2' },
    { id: 'a4', seq: 12, role: 'assistant', kind: 'app.chat', text: '上一个话题的另一条' },
  ];
  assert.deepEqual(
    applyExecutionWindow(loaded, incoming, 20).map((entry: { seq: number }) => entry.seq),
    [25, 30],
    'seq < topicSeq 的条目属于上一个话题，分隔线在不在都一样',
  );
  // 标识未知（旧服务端 / 没读到）：行为与 #472 一致，仍然只是并集。
  assert.deepEqual(
    applyExecutionWindow(loaded, incoming).map((entry: { id: string }) => entry.id),
    ['a1', 'a4', 'b2', 'b3'],
  );
});
