/**
 * 「历史话题」服务端分页的**前端**半边：首屏 50 条 + 「加载更多」。
 *
 * 后端排序与游标由 `test/topics-paging.test.ts` 钉；这里钉三件只看前端就能证明的事：
 *  1. 首屏请求必须带 `paged=1&limit=50`（否则又变成全量拉取，分页等于没做）；
 *  2. 「加载更多」按**服务端给的游标**取下一页，并把结果**追加**在尾部（不是替换，也不是重排）；
 *  3. `appendTopics` 用 id 去重，重复点两次或翻页期间有新话题写进来都不会画两遍。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { importWeb, readWebSource } from './helpers/web.js';

const { appendTopics } = await importWeb<typeof import('../web/src/app/appStore.js')>('app/appStore');
const bootstrapSource = readWebSource('app/useAppBootstrap.ts');

// `appendTopics` 写的是真 store；这里注入一个最小 seam，让测试跑**真实实现**而不是复刻一份逻辑。
const { store, actions, writeTopics, readTopics } = await (async () => {
  const stateModule = await importWeb<any>('store/state');
  return {
    store: stateModule.store,
    actions: stateModule.actions,
    readTopics: () => stateModule.store.get().threads.topics as Topic[],
    writeTopics: (next: Topic[]) => stateModule.actions.threads((threads: any) => ({ ...threads, topics: next })),
  };
})();
const topicsSectionSource = readWebSource('features/inspector/TopicsSection.tsx');

interface Topic {
  id: string;
  index: number;
  startedAt: number | null;
  entryCount: number;
  preview: string;
  isCurrent: boolean;
}

const topic = (index: number): Topic => ({
  id: `e${index}`,
  index,
  startedAt: null,
  entryCount: index,
  preview: `t${index}`,
  isCurrent: index === 7,
});

test('the first page is requested with paged=1 and the 50-row page size', () => {
  assert.match(
    bootstrapSource,
    /\/api\/threads\/\$\{encodeURIComponent\(cid\)\}\/topics\?paged=1&limit=\$\{TOPIC_PAGE_SIZE\}/,
    '首屏必须走分页接口，且带上页大小 —— 不带 paged 就是旧的「一次拿全量」',
  );
  assert.match(bootstrapSource, /export const TOPIC_PAGE_SIZE = 50;/, '首页 50 条');
});

test('“load more” pages on the server cursor and appends instead of replacing', () => {
  assert.match(bootstrapSource, /cursor=\$\{encodeURIComponent\(cursor\)\}/, '下一页必须用服务端给的游标');
  assert.match(bootstrapSource, /appendTopics\(data\.topics \?\? \[\]\)/, '追加，不是整段替换');
  assert.match(
    bootstrapSource,
    /const seq = topicsReqSeqRef\.current;[\s\S]{0,400}?if \(seq !== topicsReqSeqRef\.current \|\| store\.get\(\)\.threads\.conversationId !== cid\) return;/,
    '响应回来时会话已切走 / 首屏被重拉时整页丢弃，不能把上一个会话的话题追到当前列表',
  );
});

test('appendTopics keeps the server order and drops ids that are already loaded', () => {
  const firstPage = [topic(7), topic(6), topic(5)];
  const secondPage = [topic(4), topic(3)];

  /** Run the real `appendTopics` against a minimal store seam and read the slice back. */
  const append = (loaded: Topic[], next: Topic[]): Topic[] => {
    writeTopics(loaded);
    appendTopics(next);
    return readTopics();
  };

  assert.deepEqual(
    append(firstPage, secondPage).map((item) => item.index),
    [7, 6, 5, 4, 3],
    '第二页接在第一页后面，新→旧次序不变',
  );
  assert.deepEqual(
    append(firstPage, [topic(6), topic(5)]).map((item) => item.index),
    [7, 6, 5],
    '重复的一页不会把同一话题画两遍',
  );
  assert.deepEqual(
    append(firstPage, []).map((item) => item.index),
    [7, 6, 5],
    '空页不改动已加载内容',
  );

  // 实现确实按 id 去重（而不是按 index 或整段替换）。
  assert.match(
    readWebSource('app/appStore.ts'),
    /const appended = next\.filter\(\(topic\) => !seen\.has\(topic\.id\)\);/,
    'appendTopics 按 id 去重',
  );
});

test('the section shows the server total and a load-more affordance, not the loaded count', () => {
  assert.match(topicsSectionSource, /const totalCount = total > 0 \? total : topics\.length;/, '角标用真实总数');
  assert.match(topicsSectionSource, /加载更多（已显示 \$\{topics\.length\} \/ \$\{totalCount\}）/, '按钮说明已显示多少 / 共多少');
  assert.match(topicsSectionSource, /hasMore \?/, '按钮只在还有更老话题时出现');
  assert.match(topicsSectionSource, /onLoadMore\?\.\(\)/, '按钮真的接到加载更多');
});

test('the topic cache key includes the newest entry, so a write cannot serve a stale list', () => {
  // 服务端源码在 web/src 之外，`readWebSource` 只放行前端模块，所以这里直接读。
  const source = fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'runtime', 'thread-query.ts'), 'utf8');
  assert.match(
    source,
    /const key = `\$\{conversationId\}\\u0000\$\{String\(newest\.items\[0\]\?\.id \?\? ''\)\}\\u0000\$\{maxRecords\}`;/,
    '缓存键 = 会话 + 最新 entry id + 上限：entries 只追加，任何写入都会推走这个键',
  );
});
