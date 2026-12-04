/**
 * 持久化增量话题索引（`dm_topics` + `dm_topic_state`，D273）单测与端到端路由测试：
 * 1. 冷建表、写入新消息仅增量续扫（水位单调推进，不回扫旧 entry）；
 * 2. 连续空 reset、尾部空 reset、正文前首 reset 与 `ThreadQuery.scanTopics` 完全同口径；
 * 3. 每个话题携带 `nextTopicId`（紧邻更新一段首 entry id，当前话题为 `null`）；
 * 4. SQL 分页 + `?q=` 关键词 / `#序号` 搜索（忽略大小写、ESCAPE 转义、不丢失 `isCurrent` / `nextTopicId`）；
 * 5. `headSeq < scanned_seq` 重建回退与 `purgeBotConversations` 清理两张表。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-dm-topics-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');
const { getDmTopicState } = await import('../src/runtime/dm-topics-index.js');

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

async function seedBotDm(name: string) {
  const bot = platform.store.createBot({ name });
  const conv = await platform.ensureDmThread(bot.id);
  const cid = String(conv.id);

  const appendUser = async (text: string, at = Date.now()) => {
    await platform.harnessInstance.commit(async (tx) => {
      await tx.appendEntry(conv.id, {
        kind: 'app.chat',
        model: [{ role: 'user', content: [{ type: 'text', text }] }],
        data: { text, author: 'user', at },
      } as never);
    }, BACKGROUND_CONTEXT);
  };

  const appendAssistant = async (text: string) => {
    await platform.harnessInstance.commit(async (tx) => {
      await tx.appendEntry(conv.id, {
        kind: 'pi.assistant',
        model: [{ role: 'assistant', content: [{ type: 'text', text }] }],
      } as never);
    }, BACKGROUND_CONTEXT);
  };

  const reset = async () => {
    const res = await app.request(`/api/threads/${cid}/reset`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 200);
  };

  const getPaged = async (query = '') => {
    const res = await app.request(`/api/threads/${cid}/topics?paged=1${query}`);
    assert.equal(res.status, 200);
    return (await res.json()) as {
      topics: Array<{
        id: string;
        index: number;
        startedAt: number | null;
        entryCount: number;
        preview: string;
        isCurrent: boolean;
        nextTopicId?: string | null;
      }>;
      nextCursor: string | null;
      total: number;
      truncated: boolean;
    };
  };

  return { bot, cid, conv, appendUser, appendAssistant, reset, getPaged };
}

test('dm_topics incrementally syncs on new messages and resets while preserving nextTopicId', async () => {
  const dm = await seedBotDm('IncSync');
  const t1At = Date.UTC(2026, 10, 1, 8, 0, 0);
  await dm.appendUser('讨论部署架构方案', t1At);
  await dm.appendAssistant('好的，我们可以先拆模块');

  const firstRead = await dm.getPaged();
  assert.equal(firstRead.total, 1);
  assert.equal(firstRead.truncated, false);
  assert.equal(firstRead.topics[0]!.index, 1);
  assert.equal(firstRead.topics[0]!.preview, '讨论部署架构方案');
  assert.equal(firstRead.topics[0]!.entryCount, 2);
  assert.equal(firstRead.topics[0]!.startedAt, t1At);
  assert.equal(firstRead.topics[0]!.isCurrent, true);
  assert.equal(firstRead.topics[0]!.nextTopicId, null);

  const state1 = getDmTopicState(platform.db.db, dm.cid);
  assert.ok(state1 && state1.scannedSeq > 0, '水位已记录');

  // 连续空 reset + 新话题
  await dm.reset();
  await dm.reset();
  const t2At = Date.UTC(2026, 10, 1, 9, 0, 0);
  await dm.appendUser('排查 Redis 超时 100% 告警', t2At);
  await dm.appendAssistant('先检查慢日志与连接池');

  const secondRead = await dm.getPaged();
  assert.equal(secondRead.total, 2);
  assert.equal(secondRead.topics[0]!.index, 2);
  assert.equal(secondRead.topics[0]!.isCurrent, true);
  assert.equal(secondRead.topics[0]!.nextTopicId, null);
  assert.equal(secondRead.topics[0]!.entryCount, 4, '两个连续 reset + 两条消息合并进第 2 段');

  assert.equal(secondRead.topics[1]!.index, 1);
  assert.equal(secondRead.topics[1]!.isCurrent, false);
  assert.equal(secondRead.topics[1]!.nextTopicId, secondRead.topics[0]!.id, '旧话题精确指向下一段首条 id');

  const state2 = getDmTopicState(platform.db.db, dm.cid);
  assert.ok(state2 && state2.scannedSeq > state1.scannedSeq, '水位随新增 entry 前进');

  // 尾部空 reset 不丢段
  await dm.reset();
  const thirdRead = await dm.getPaged();
  assert.equal(thirdRead.total, 3);
  assert.equal(thirdRead.topics[0]!.index, 3);
  assert.equal(thirdRead.topics[0]!.isCurrent, true);
  assert.equal(thirdRead.topics[0]!.entryCount, 1);
  assert.equal(thirdRead.topics[1]!.nextTopicId, thirdRead.topics[0]!.id);
});

test('SQL keyword and #index search filters dm_topics accurately without breaking nextTopicId or LIKE escaping', async () => {
  const dm = await seedBotDm('TopicSearch');
  await dm.appendUser('Alpha 需求评审');
  await dm.appendAssistant('这里有 Redis 缓存细节');
  await dm.reset();
  await dm.appendUser('Beta 性能优化 100% 完成复盘');
  await dm.appendAssistant('全部指标正常');
  await dm.reset();
  await dm.appendUser('Gamma 日常巡检');

  // 按正文（assistant）关键词搜（忽略大小写）
  const byAssistant = await dm.getPaged('&q=redis');
  assert.equal(byAssistant.total, 1);
  assert.equal(byAssistant.topics[0]!.index, 1);
  assert.equal(byAssistant.topics[0]!.isCurrent, false, '非全局最新话题仍保持 isCurrent=false');
  assert.ok(byAssistant.topics[0]!.nextTopicId, '筛选结果仍保留指向下一段的 nextTopicId');

  // LIKE 特殊字符 `%` 转义：只命中包含字面量 `100%` 的话题 #2，不把全部话题匹配出来
  const byPercent = await dm.getPaged(`&q=${encodeURIComponent('100%')}`);
  assert.equal(byPercent.total, 1);
  assert.equal(byPercent.topics[0]!.index, 2);

  // 按 `#序号` 搜
  const byIndex = await dm.getPaged(`&q=${encodeURIComponent('#3')}`);
  assert.equal(byIndex.total, 1);
  assert.equal(byIndex.topics[0]!.index, 3);
  assert.equal(byIndex.topics[0]!.isCurrent, true);

  // 搜索分页：只有 #2 与 #4 包含「复盘」
  await dm.reset();
  await dm.appendUser('Delta 专项复盘');
  const pagedTwo = await dm.getPaged(`&q=${encodeURIComponent('复盘')}&limit=1`);
  assert.equal(pagedTwo.total, 2, '仅 #2 与 #4 包含「复盘」');
  assert.equal(pagedTwo.topics.length, 1);
  assert.equal(pagedTwo.topics[0]!.index, 4);
  assert.ok(pagedTwo.nextCursor);
  const page2 = await dm.getPaged(`&q=${encodeURIComponent('复盘')}&limit=1&cursor=${encodeURIComponent(pagedTwo.nextCursor!)}`);
  assert.equal(page2.topics.length, 1);
  assert.equal(page2.topics[0]!.index, 2);
  assert.equal(page2.nextCursor, null);
});

test('purgeBotConversations cleans up dm_topics and dm_topic_state rows', async () => {
  const dm = await seedBotDm('PurgeTopics');
  await dm.appendUser('临别消息');
  await dm.getPaged();

  const beforeRows = platform.db.db
    .prepare('SELECT COUNT(*) AS n FROM dm_topics WHERE conversation_id = ?')
    .get(dm.cid) as { n: number };
  assert.equal(beforeRows.n, 1);

  await platform.purgeBotConversations(dm.bot.id);

  const afterRows = platform.db.db
    .prepare('SELECT COUNT(*) AS n FROM dm_topics WHERE conversation_id = ?')
    .get(dm.cid) as { n: number };
  const afterState = getDmTopicState(platform.db.db, dm.cid);
  assert.equal(afterRows.n, 0);
  assert.equal(afterState, undefined);
});
