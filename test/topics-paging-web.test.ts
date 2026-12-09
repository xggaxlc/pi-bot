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

const { appendTopics, setTopicsQuery } = await importWeb<typeof import('../web/src/app/appStore.js')>('app/appStore');
const { resolveNextTopicId, cutTopicEntries } = await importWeb<
  typeof import('../web/src/lib/topicBoundary.js')
>('lib/topicBoundary');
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
    /\/api\/threads\/\$\{encodeURIComponent\(cid\)\}\/topics\?paged=1&limit=\$\{TOPIC_PAGE_SIZE\}\$\{qParam\}/,
    '首屏必须走分页接口，且带上页大小与可选搜索词 —— 不带 paged 就是旧的「一次拿全量」',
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
  assert.ok(topicsSectionSource.includes("t('ws.topics.loadMoreCount', { shown: topics.length, total: totalCount })"), '按钮用 loadMoreCount key 并传 shown/total');
  const zhHansWorkspacePanelsSrc = readWebSource('lib/i18n/locales/zh-Hans/workspacePanels.ts');
  assert.ok(zhHansWorkspacePanelsSrc.includes(`'ws.topics.loadMoreCount': "加载更多（已显示 {shown} / {total}）"`), 'zh-Hans 模板带 shown/total 占位且含已显示');
  assert.match(topicsSectionSource, /hasMore \?/, '按钮只在还有更老话题时出现');
  assert.match(topicsSectionSource, /onLoadMore\?\.\(\)/, '按钮真的接到加载更多');
});

test('topic queries sync incrementally via dm_topics and support search wiring', () => {
  // 服务端源码在 web/src 之外，`readWebSource` 只放行前端模块，所以这里直接读。
  const source = fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'runtime', 'thread-query', 'topics.ts'), 'utf8');
  assert.match(source, /syncDmTopics\(/, '使用基于 scanned_seq 水位的增量同步');
  assert.match(source, /queryDmTopicsPage\(/, '分页与搜索走持久化派生表 SQL 查询');
  assert.match(topicsSectionSource, /data-testid="topics-search-input"/, '历史话题面板提供搜索框');
  setTopicsQuery('测试');
  assert.equal(store.get().threads.topicsQuery, '测试');
  setTopicsQuery('');
});

test('resolveNextTopicId picks the chronologically newer topic even when topics are sorted newest-first', () => {
  // PR #612 将前端数组反转为新→旧（[#3, #2, #1]），旧实现 `topics[idx + 1]` 会错拿到更老的 #1。
  const newestFirst: Topic[] = [
    { id: 'e30', index: 3, startedAt: null, entryCount: 4, preview: 't3', isCurrent: true },
    { id: 'e20', index: 2, startedAt: null, entryCount: 3, preview: 't2', isCurrent: false },
    { id: 'e10', index: 1, startedAt: null, entryCount: 2, preview: 't1', isCurrent: false },
  ];
  assert.equal(resolveNextTopicId(newestFirst[1]!, newestFirst), 'e30', '回退逻辑按 index+1 找更新话题');
  assert.equal(resolveNextTopicId(newestFirst[0]!, newestFirst), null, '当前话题没有下一段');

  const withServerNext: Topic & { nextTopicId?: string | null } = {
    ...newestFirst[2]!,
    nextTopicId: 'e20',
  };
  assert.equal(resolveNextTopicId(withServerNext, [withServerNext]), 'e20', '即使未加载全表也优先使用服务端 nextTopicId');

  const controllerSource = readWebSource('features/chat/area/useChatAreaController.ts');
  assert.match(controllerSource, /resolveNextTopicId\(openTopic,\s*topicsPanel\?\.topics\)/);
});

test('cutTopicEntries stops at nextTopicId or a subsequent pi.reset after content, keeping leading empty resets merged', () => {
  const mixed = [
    { id: '10', kind: 'pi.reset' },
    { id: '11', kind: 'pi.reset' },
    { id: '12', kind: 'app.chat' },
    { id: '13', kind: 'pi.assistant' },
    { id: '20', kind: 'pi.reset' },
    { id: '21', kind: 'app.chat' },
  ];
  const cutById = cutTopicEntries(mixed, '20', false);
  assert.equal(cutById.stopped, true);
  assert.deepEqual(
    cutById.entries.map((e) => e.id),
    ['10', '11', '12', '13'],
    '段首连续空 reset 保留，遇到 nextTopicId 截断',
  );

  // 即使没有 nextTopicId，内容之后再次遇到 pi.reset 也应防串台截断；但第二页全是后续内容时已 seenContent=true。
  const cutFallback = cutTopicEntries(mixed, null, false);
  assert.equal(cutFallback.stopped, true);
  assert.deepEqual(
    cutFallback.entries.map((e) => e.id),
    ['10', '11', '12', '13'],
  );

  const page2 = [{ id: '14', kind: 'pi.assistant' }, { id: '20', kind: 'pi.reset' }];
  const cutPage2 = cutTopicEntries(page2, null, true);
  assert.equal(cutPage2.stopped, true);
  assert.deepEqual(cutPage2.entries.map((e) => e.id), ['14']);
});
