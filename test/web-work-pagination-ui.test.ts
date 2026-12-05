import assert from 'node:assert/strict';
import test from 'node:test';
import { h, importWeb, readWebSource, renderUi } from './helpers/web.js';

const {
  appendWorkPage,
  mergeWorkPage1,
  upsertPagedWorkRow,
} = await importWeb<{
  appendWorkPage: (existing: any[] | undefined, meta: any, page: any) => { rows: any[]; meta: any };
  mergeWorkPage1: (existing: any[] | undefined, meta: any, page: any, startedAt?: number) => { rows: any[]; meta: any };
  upsertPagedWorkRow: (existing: any[] | undefined, meta: any, next: any) => { rows: any[]; meta: any };
}>('lib/workPaging');

const {
  appendCollaborationPage,
  appendSubagentPage,
  clearBoardCollaborations,
  resetStore,
  setCollaborationPageError,
  setCollaborationPageLoadingMore,
  setSubagentPageError,
  setSubagentPageLoadingMore,
  store,
  syncCollaborationPage,
  syncSubagentPage,
  upsertCollaborationTask,
  upsertSubagent,
} = await importWeb<{
  appendCollaborationPage: (botId: string, page: any) => void;
  appendSubagentPage: (botId: string, page: any) => void;
  clearBoardCollaborations: () => void;
  resetStore: () => void;
  setCollaborationPageError: (botId: string, error: string | null, isMore?: boolean) => void;
  setCollaborationPageLoadingMore: (botId: string, loading: boolean) => void;
  setSubagentPageError: (botId: string, error: string | null, isMore?: boolean) => void;
  setSubagentPageLoadingMore: (botId: string, loading: boolean) => void;
  store: { get(): any };
  syncCollaborationPage: (botId: string, page: any, startedAt?: number) => void;
  syncSubagentPage: (botId: string, page: any, startedAt?: number) => void;
  upsertCollaborationTask: (task: any) => void;
  upsertSubagent: (run: any) => void;
}>('store/state');

const {
  clearSubagentInflightCache,
  fetchCollaborationsPage,
  fetchSubagentsPage,
} = await importWeb<{
  clearSubagentInflightCache: () => void;
  fetchCollaborationsPage: (botId: string, opts?: any) => Promise<any>;
  fetchSubagentsPage: (botId: string, opts?: any) => Promise<any>;
}>('lib/subagentsFetch');

const { SubagentsSection } = await importWeb<{ SubagentsSection: any }>('features/inspector/SubagentsSection');
const { CollaborationsSection } = await importWeb<{ CollaborationsSection: any }>(
  'features/inspector/CollaborationsSection',
);
const { WorkHistoryArchive } = await importWeb<{ WorkHistoryArchive: any }>(
  'features/inspector/WorkHistoryArchive',
);

const BOT = { id: 'bot-a', name: 'Alpha', title: '', avatar: { icon: 'robot', color: 'emerald', shape: 'squircle' } };
const PEER = { id: 'bot-b', name: 'Beta', title: '', avatar: { icon: 'robot', color: 'sky', shape: 'squircle' } };

const mkSubagent = (id: string, status: string, createdAt: number, updatedAt = createdAt) => ({
  id,
  botId: BOT.id,
  parentConversationId: 'dm-a',
  subagentConversationId: `conv-${id}`,
  runtimeTaskId: null,
  continueOf: null,
  round: 1,
  title: `分身 ${id}`,
  spec: '',
  status,
  progress: '',
  result: '',
  error: '',
  createdAt,
  updatedAt,
  completedAt: status === 'running' || status === 'queued' ? null : updatedAt,
});

const mkTask = (id: string, status: string, createdAt: number, updatedAt = createdAt, fromBotId = BOT.id, toBotId = PEER.id) => ({
  id,
  title: `协作 ${id}`,
  spec: '',
  priority: 'normal',
  status,
  fromBotId,
  fromConversationId: `dm-${fromBotId}`,
  toBotId,
  conversationId: `dm-${toBotId}`,
  taskConversationId: `wo-${id}`,
  runtimeTaskId: null,
  depth: 1,
  progress: '',
  result: '',
  error: '',
  createdAt,
  updatedAt,
  completedAt: status === 'running' || status === 'queued' ? null : updatedAt,
});

test('workPaging: 翻页后首页轮询保留已加载第 2 页与末尾游标，且不丢失在途 SSE 更新', () => {
  const p1 = {
    active: [mkSubagent('sa_run', 'running', 500, 500)],
    items: [mkSubagent('sa_50', 'completed', 200, 200), mkSubagent('sa_49', 'completed', 199, 199)],
    nextCursor: 'cur-p2',
    counts: { total: 121, active: 1, archived: 120 },
  };
  const step1 = mergeWorkPage1(undefined, undefined, p1, 490);
  assert.equal(step1.rows.length, 3);
  assert.equal(step1.meta.nextCursor, 'cur-p2');
  assert.deepEqual(step1.meta.counts, { total: 121, active: 1, archived: 120 });

  // 追加第 2 页
  const step2 = appendWorkPage(step1.rows, step1.meta, {
    active: [],
    items: [mkSubagent('sa_48', 'completed', 150, 150)],
    nextCursor: 'cur-p3',
    counts: { total: 121, active: 1, archived: 120 },
  });
  assert.equal(step2.rows.length, 4);
  assert.equal(step2.meta.hasMorePagesLoaded, true);
  assert.equal(step2.meta.nextCursor, 'cur-p3');

  // 请求在途期间 SSE 推送：sa_run 已完成（updatedAt=600），且新增了 sa_brand_new（updatedAt=610）
  const step3 = upsertPagedWorkRow(step2.rows, step2.meta, mkSubagent('sa_run', 'completed', 500, 600));
  const step4 = upsertPagedWorkRow(step3.rows, step3.meta, mkSubagent('sa_brand_new', 'running', 610, 610));
  assert.deepEqual(step4.meta.counts, { total: 122, active: 1, archived: 121 });

  // 此时过时的首页轮询快照回来（startedAt=550，还没包含 sa_run 完成与 sa_brand_new）
  const step5 = mergeWorkPage1(
    step4.rows,
    step4.meta,
    {
      active: [mkSubagent('sa_run', 'running', 500, 500)],
      items: [mkSubagent('sa_50', 'completed', 200, 200), mkSubagent('sa_49', 'completed', 199, 199)],
      nextCursor: 'cur-p2',
      counts: { total: 121, active: 1, archived: 120 },
    },
    550,
  );
  // 已翻出的第 2 页 sa_48 仍保留，且末尾游标仍是 cur-p3；sa_run 保留终态，sa_brand_new 也保留
  assert.deepEqual(
    step5.rows.map((r: any) => `${r.id}:${r.status}`),
    ['sa_brand_new:running', 'sa_run:completed', 'sa_50:completed', 'sa_49:completed', 'sa_48:completed'],
  );
  assert.equal(step5.meta.nextCursor, 'cur-p3');
  assert.deepEqual(step5.meta.counts, { total: 122, active: 1, archived: 121 });
});

test('workPaging: 未翻到的老页终态记录晚到 SSE 不误插入、不虚增 total', () => {
  const step1 = mergeWorkPage1(undefined, undefined, {
    active: [],
    items: [mkSubagent('sa_200', 'completed', 200, 200), mkSubagent('sa_151', 'completed', 151, 151)],
    nextCursor: 'cur-more',
    counts: { total: 100, active: 0, archived: 100 },
  });
  // 收到一条比当前最老 sa_151 更早的老归档事件（本就在第 2 页以后）
  const after = upsertPagedWorkRow(step1.rows, step1.meta, mkSubagent('sa_010', 'completed', 10, 999));
  assert.equal(after.rows.length, 2);
  assert.deepEqual(after.meta.counts, { total: 100, active: 0, archived: 100 });
});

test('fetchSubagentsPage 与 fetchCollaborationsPage 默认 limit=50&paged=1 且按 Bot 同步 store', async () => {
  clearSubagentInflightCache();
  resetStore();
  const requestedPaths: string[] = [];

  const mockApi = async <T,>(path: string): Promise<T> => {
    requestedPaths.push(path);
    if (path.includes('/api/subagents')) {
      return {
        active: [],
        items: [mkSubagent('sa_1', 'completed', 100)],
        nextCursor: 'sa-cur-2',
        counts: { total: 235, active: 0, archived: 235 },
      } as unknown as T;
    }
    return {
      active: [mkTask('t_1', 'running', 200)],
      items: [mkTask('t_2', 'completed', 100)],
      nextCursor: null,
      counts: { total: 2, active: 1, archived: 1 },
    } as unknown as T;
  };

  await Promise.all([
    fetchSubagentsPage(BOT.id, { apiImpl: mockApi }),
    fetchSubagentsPage(BOT.id, { apiImpl: mockApi }),
    fetchCollaborationsPage(BOT.id, { apiImpl: mockApi }),
  ]);

  assert.equal(requestedPaths.length, 2, '同一 Bot 并发只发 1 次，协作与分身独立');
  assert.ok(requestedPaths.some((p) => p === '/api/subagents?botId=bot-a&limit=50&paged=1'));
  assert.ok(requestedPaths.some((p) => p === '/api/tasks?botId=bot-a&crossBot=1&limit=50&paged=1'));
  assert.deepEqual(store.get().subagents.metaByBotId[BOT.id]?.counts, { total: 235, active: 0, archived: 235 });
  assert.deepEqual(store.get().board.collaborationMetaByBotId[BOT.id]?.counts, { total: 2, active: 1, archived: 1 });

  // SSE 跨 Bot 任务更新只写入参与方、跳过自派任务
  upsertCollaborationTask(mkTask('t_self', 'completed', 300, 300, BOT.id, BOT.id));
  assert.equal(store.get().board.collaborationMetaByBotId[BOT.id]?.counts.total, 2, '自派任务不计入跨 Bot 协作');

  upsertCollaborationTask(mkTask('t_1', 'completed', 200, 400));
  assert.deepEqual(store.get().board.collaborationMetaByBotId[BOT.id]?.counts, { total: 2, active: 0, archived: 2 });

  // SSE 分身事件同步更新 runsByBotId 与 metaByBotId 真实计数
  upsertSubagent(mkSubagent('sa_live_new', 'running', 500, 500));
  assert.deepEqual(store.get().subagents.metaByBotId[BOT.id]?.counts, { total: 236, active: 1, archived: 235 });
  upsertSubagent(mkSubagent('sa_live_new', 'completed', 500, 600));
  assert.deepEqual(store.get().subagents.metaByBotId[BOT.id]?.counts, { total: 236, active: 0, archived: 236 });

  clearBoardCollaborations();
  assert.deepEqual(store.get().board.collaborationsByBotId, {});
});

test('SubagentsSection 与 CollaborationsSection 显示数据库真实总数（突破 200）并支持分页加载按钮状态', async () => {
  resetStore();
  const saItems = Array.from({ length: 50 }, (_, i) => mkSubagent(`sa_${i}`, 'completed', 1000 - i));
  syncSubagentPage(BOT.id, {
    active: [],
    items: saItems,
    nextCursor: 'sa-next',
    counts: { total: 243, active: 0, archived: 243 },
  });

  const coItems = Array.from({ length: 50 }, (_, i) => mkTask(`co_${i}`, 'completed', 2000 - i));
  syncCollaborationPage(BOT.id, {
    active: [],
    items: coItems,
    nextCursor: 'co-next',
    counts: { total: 518, active: 0, archived: 518 },
  });

  // 折叠摘要与 badge 展示真实计数（243 与 518，而非当前页 50 或旧上限 200）
  const saCollapsed = await renderUi(
    h(SubagentsSection, {
      tasks: [],
      allBots: [BOT],
      activeBot: BOT,
      onSelectTask: () => {},
    }),
  );
  assert.ok(saCollapsed.includes('空闲 · 243 条历史分身记录'));
  assert.ok(saCollapsed.includes('0 / 243'));

  const coCollapsed = await renderUi(
    h(CollaborationsSection, {
      tasks: [],
      allBots: [BOT, PEER],
      activeBot: BOT,
      onSelectTask: () => {},
    }),
  );
  assert.ok(coCollapsed.includes('空闲 · 518 条历史协作'));
  assert.ok(coCollapsed.includes('0 / 518'));

  // 展开分组后的历史折叠区标题也展示真实总数
  const saOpen = await renderUi(
    h(SubagentsSection, {
      tasks: [],
      allBots: [BOT],
      activeBot: BOT,
      defaultOpen: true,
      onSelectTask: () => {},
    }),
  );
  assert.ok(saOpen.includes('查看历史子 Agent'));
  assert.ok(saOpen.includes('(243 条)'));

  const coOpen = await renderUi(
    h(CollaborationsSection, {
      tasks: [],
      allBots: [BOT, PEER],
      activeBot: BOT,
      defaultOpen: true,
      onSelectTask: () => {},
    }),
  );
  assert.ok(coOpen.includes('查看历史协作'));
  assert.ok(coOpen.includes('(518 条)'));

  // 历史分页控件：剩余条数 / 加载中 / 错误重试 / 已显示全部
  const moreHtml = await renderUi(
    h(WorkHistoryArchive, {
      label: '查看历史子 Agent',
      items: saItems,
      archivedCount: 243,
      open: true,
      onToggle: () => {},
      renderCard: (item: any) => h('div', { key: item.id }, item.title),
      hasMore: true,
      loadingMore: false,
      loadMoreError: null,
      onLoadMore: () => {},
      testIdPrefix: 'subagent',
    }),
  );
  assert.match(moreHtml, /data-testid="subagent-load-more"/);
  assert.ok(moreHtml.includes('加载更早记录（还有 193 条）'));

  const loadingHtml = await renderUi(
    h(WorkHistoryArchive, {
      label: '查看历史协作',
      items: coItems,
      archivedCount: 518,
      open: true,
      onToggle: () => {},
      renderCard: (item: any) => h('div', { key: item.id }, item.title),
      hasMore: true,
      loadingMore: true,
      loadMoreError: null,
      onLoadMore: () => {},
      testIdPrefix: 'collab',
    }),
  );
  assert.ok(loadingHtml.includes('正在加载更早记录…'));
  assert.match(loadingHtml, /disabled=""/);

  const errHtml = await renderUi(
    h(WorkHistoryArchive, {
      label: '查看历史协作',
      items: coItems,
      archivedCount: 518,
      open: true,
      onToggle: () => {},
      renderCard: (item: any) => h('div', { key: item.id }, item.title),
      hasMore: true,
      loadingMore: false,
      loadMoreError: '看板暂时不可用',
      onLoadMore: () => {},
      testIdPrefix: 'collab',
    }),
  );
  assert.match(errHtml, /data-testid="collab-load-more-error"/);
  assert.ok(errHtml.includes('重试加载更多（还有 468 条）'));

  const allItems = Array.from({ length: 120 }, (_, i) => mkSubagent(`sa_all_${i}`, 'completed', 2000 - i));
  const doneHtml = await renderUi(
    h(WorkHistoryArchive, {
      label: '查看历史子 Agent',
      items: allItems,
      archivedCount: 120,
      open: true,
      onToggle: () => {},
      renderCard: (item: any) => h('div', { key: item.id }, item.title),
      hasMore: false,
      loadingMore: false,
      loadMoreError: null,
      onLoadMore: () => {},
      testIdPrefix: 'subagent',
    }),
  );
  assert.doesNotMatch(doneHtml, /data-testid="subagent-load-more"/);
  assert.match(doneHtml, /data-testid="subagent-history-all-loaded"/);
  assert.ok(doneHtml.includes('已显示全部 120 条历史记录'));

  // 翻页 action 与错误/loading 标记
  setSubagentPageLoadingMore(BOT.id, true);
  assert.equal(store.get().subagents.metaByBotId[BOT.id].loadingMore, true);
  setSubagentPageError(BOT.id, '网络错误', true);
  assert.equal(store.get().subagents.metaByBotId[BOT.id].loadMoreError, '网络错误');
  appendSubagentPage(BOT.id, {
    active: [],
    items: [mkSubagent('sa_extra', 'completed', 10)],
    nextCursor: null,
    counts: { total: 243, active: 0, archived: 243 },
  });
  assert.equal(store.get().subagents.metaByBotId[BOT.id].loadMoreError, null);
  assert.equal(store.get().subagents.metaByBotId[BOT.id].nextCursor, null);

  setCollaborationPageLoadingMore(BOT.id, true);
  assert.equal(store.get().board.collaborationMetaByBotId[BOT.id].loadingMore, true);
  setCollaborationPageError(BOT.id, '翻页失败', true);
  assert.equal(store.get().board.collaborationMetaByBotId[BOT.id].loadMoreError, '翻页失败');
  appendCollaborationPage(BOT.id, {
    active: [],
    items: [mkTask('co_extra', 'completed', 10)],
    nextCursor: null,
    counts: { total: 518, active: 0, archived: 518 },
  });
  assert.equal(store.get().board.collaborationMetaByBotId[BOT.id].loadMoreError, null);
});

test('接线守卫：useAppEvents 与 ChatMessageList 已统一接入分页接口与协作 SSE 实时增量', () => {
  const eventsSrc = readWebSource('app/useAppEvents.ts');
  assert.match(eventsSrc, /fetchSubagentsPage\(/);
  assert.match(eventsSrc, /fetchCollaborationsPage\(/);
  assert.match(readWebSource('app/events/boardHandlers.ts'), /upsertCollaborationTask\(next\)/);

  const listSrc = readWebSource('features/chat/ChatMessageList.tsx');
  assert.match(listSrc, /fetchSubagentsPage\(/);
  assert.doesNotMatch(listSrc, /fetchSubagentsForBot\(/);
});
