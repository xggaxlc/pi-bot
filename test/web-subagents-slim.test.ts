/**
 * D265 前端行为测试：
 * - `fetchSubagentsForBot` 并发去重（同 Bot 合并为 1 次请求，不同 Bot 隔离）+ 锁屏清空；
 * - `subagentAsTask` 透传 `specChars` / `resultChars`；
 * - `HandoffOutcomeCards` 在精简列表先打开（`result: ''` + `resultChars > 0`）时渲染加载态、加载失败可重试、无结果回落默认交付文案。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { h, importWeb, renderUi } from './helpers/web.js';

const {
  fetchSubagentsForBot,
  fetchSubagentsPage,
  clearSubagentInflightCache,
  markSubagentRealtimeReady,
  normalizeSubagentsQuery,
} = await importWeb<{
  fetchSubagentsForBot: (botId: string, options?: any) => Promise<any[] | null>;
  fetchSubagentsPage: (botId: string, options?: any) => Promise<any>;
  clearSubagentInflightCache: () => void;
  markSubagentRealtimeReady: () => void;
  normalizeSubagentsQuery: (query?: Record<string, unknown>) => string;
}>('lib/subagentsFetch');

const { markAuthRequired, resetAuthState } = await importWeb<{
  markAuthRequired: () => void;
  resetAuthState: () => void;
}>('lib/auth');

const { subagentAsTask } = await importWeb<{
  subagentAsTask: (run: any) => any;
}>('features/chat/handoff/handoffDescribe');

const { HandoffOutcomeCards } = await importWeb<{ HandoffOutcomeCards: any }>(
  'features/chat/handoff/HandoffOutcomeCards',
);

const BOT = {
  id: 'bot-a',
  name: 'Alpha',
  provider: 'openai',
  modelId: 'gpt-5',
  avatarColor: '#000',
};

test('fetchSubagentsForBot: 并发同 botId 复用单次请求，不同 botId 相互独立，锁屏期间跳过写回', async () => {
  clearSubagentInflightCache();
  resetAuthState();

  const calls: string[] = [];
  const synced: Array<{ botId: string; count: number }> = [];
  let resolveA!: (rows: any[]) => void;

  const apiMock = async <T,>(path: string): Promise<T> => {
    calls.push(path);
    if (path.includes('bot-a')) {
      return (await new Promise<any[]>((resolve) => {
        resolveA = resolve;
      })) as T;
    }
    return [{ id: 'sa_b1', botId: 'bot-b' }] as unknown as T;
  };

  const p1 = fetchSubagentsForBot('bot-a', {
    apiImpl: apiMock,
    onSync: (botId: string, runs: any[]) => synced.push({ botId, count: runs.length }),
  });
  const p2 = fetchSubagentsForBot('bot-a', {
    apiImpl: apiMock,
    onSync: (botId: string, runs: any[]) => synced.push({ botId, count: runs.length }),
  });
  const pB = fetchSubagentsForBot('bot-b', {
    apiImpl: apiMock,
    onSync: (botId: string, runs: any[]) => synced.push({ botId, count: runs.length }),
  });

  assert.equal(calls.length, 2, '同一 bot-a 的两次并发调用只发 1 次请求，bot-b 独立发送');
  assert.deepEqual(await pB, [{ id: 'sa_b1', botId: 'bot-b' }]);

  resolveA([{ id: 'sa_a1', botId: 'bot-a' }]);
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.deepEqual(r1, [{ id: 'sa_a1', botId: 'bot-a' }]);
  assert.deepEqual(r2, [{ id: 'sa_a1', botId: 'bot-a' }]);
  assert.equal(synced.filter((s) => s.botId === 'bot-a').length, 1, '合并请求只写回一次 store');

  // Call 1 被取消而并发的 Call 2 仍然活跃：合并请求落地时仍必须用 Call 2 写回 store
  let resolveSecond!: (rows: any[]) => void;
  let cancelFirst = false;
  let syncCalls = 0;
  const reqMock = async <T,>() =>
    (await new Promise<any[]>((resolve) => {
      resolveSecond = resolve;
    })) as T;
  const c1 = fetchSubagentsForBot('bot-c', {
    apiImpl: reqMock,
    shouldSkipSync: () => cancelFirst,
    onSync: () => { syncCalls += 1; },
  });
  const c2 = fetchSubagentsForBot('bot-c', {
    apiImpl: reqMock,
    shouldSkipSync: () => false,
    onSync: () => { syncCalls += 1; },
  });
  cancelFirst = true;
  resolveSecond([{ id: 'sa_c1', botId: 'bot-c' }]);
  const [res1, res2] = await Promise.all([c1, c2]);
  assert.equal(res1, null, '已取消的 Call 1 返回 null，不误标记 fetched');
  assert.deepEqual(res2, [{ id: 'sa_c1', botId: 'bot-c' }], '仍活跃的 Call 2 拿到结果');
  assert.equal(syncCalls, 1, '即使 Call 1 已取消，只要 Call 2 仍活跃就必须落一次 store');

  // 锁屏后清空在途池且即使解锁再收到旧在途响应也不得写回
  let resolveLocked!: (rows: any[]) => void;
  const pLocked = fetchSubagentsForBot('bot-a', {
    apiImpl: async <T,>() =>
      (await new Promise<any[]>((resolve) => {
        resolveLocked = resolve;
      })) as T,
    shouldSkipSync: () => false,
    onSync: (botId: string, runs: any[]) => synced.push({ botId, count: runs.length }),
  });
  markAuthRequired();
  resetAuthState();
  resolveLocked([{ id: 'sa_stale', botId: 'bot-a' }]);
  assert.equal(await pLocked, null, '跨锁屏周期返回的历史响应必须丢弃');
  assert.equal(synced.filter((s) => s.botId === 'bot-a').length, 1, '锁屏周期前的响应不得在解锁后写回 store');
  resetAuthState();
});

/**
 * #649 的负向保护：给 `connected` 补拉加了「不能复用初始化窗口内旧请求」的门槛之后，
 * **同一时刻的两个真实重复请求仍然只能打一次 HTTP**。如果实现改成「带门槛就永远新发」，
 * 这条会红在 `calls === 2`。
 */
test('fetchSubagentsPage: 初始化结束后的并发补拉仍只打一次 HTTP（新鲜度门槛不拆去重）', async () => {
  clearSubagentInflightCache();
  resetAuthState();
  markSubagentRealtimeReady();

  let calls = 0;
  let release!: (page: any) => void;
  const apiMock = async <T,>(_path: string): Promise<T> => {
    calls += 1;
    return (await new Promise<any>((resolve) => {
      release = resolve;
    })) as T;
  };
  const synced: any[] = [];
  const options = {
    apiImpl: apiMock,
    requirePostInitSnapshot: true,
    onSync: (_botId: string, page: any) => synced.push(page),
  };
  const p1 = fetchSubagentsPage('bot-dupe', options);
  const p2 = fetchSubagentsPage('bot-dupe', options);
  assert.equal(calls, 1, '同一时刻两个组件补拉同一份列表只能发 1 次 HTTP');

  release({
    active: [{ id: 'sa_dupe', botId: 'bot-dupe', status: 'running', updatedAt: 2 }],
    items: [],
    nextCursor: null,
    counts: { total: 1, active: 1, archived: 0 },
  });
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(calls, 1, '合并后的请求不能再补发');
  assert.equal(synced.length, 1, '合并请求只落一次 store');
  assert.deepEqual(r1, r2);
  assert.equal(r1.active[0].id, 'sa_dupe');
  resetAuthState();
});


/**
 * #547 review B2：去重键必须包含 query。
 *
 * 原来键只有 `botId`，URL 写死在函数里；今天三个调用方参数一致所以安全，但将来谁加一个 `?status=active`
 * 就会静默拿到另一个调用方的**全量**列表（键相同 → 复用在途请求 → A 的结果被当成 B 的写回）。
 * 下面这条用例就是那个「将来」：两个不同 query 并发，必须各发各的、各自拿自己的结果。
 */
test('fetchSubagentsForBot: 去重键含规范化后的 query —— 同 botId 不同 query 各发各的', async () => {
  clearSubagentInflightCache();
  resetAuthState();

  const calls: string[] = [];
  const apiMock = async <T,>(path: string): Promise<T> => {
    calls.push(path);
    await new Promise((resolve) => setTimeout(resolve, 5));
    return (path.includes('status=active')
      ? [{ id: 'sa_active', botId: 'bot-a' }]
      : [
          { id: 'sa_active', botId: 'bot-a' },
          { id: 'sa_done', botId: 'bot-a' },
        ]) as unknown as T;
  };

  const activeOnly = fetchSubagentsForBot('bot-a', { apiImpl: apiMock, query: { status: 'active' }, onSync: () => {} });
  const everything = fetchSubagentsForBot('bot-a', { apiImpl: apiMock, onSync: () => {} });
  const [activeRuns, allRuns] = await Promise.all([activeOnly, everything]);

  assert.equal(calls.length, 2, `不同 query 必须各发一次请求（实际：${JSON.stringify(calls)}）`);
  assert.deepEqual(activeRuns, [{ id: 'sa_active', botId: 'bot-a' }], '带 query 的调用只能拿到自己的结果');
  assert.deepEqual(
    allRuns,
    [
      { id: 'sa_active', botId: 'bot-a' },
      { id: 'sa_done', botId: 'bot-a' },
    ],
    '不带 query 的调用拿全量，绝不复用/污染另一个 query 的在途请求',
  );
  assert.ok(
    calls.some((path) => path.includes('status=active')),
    'query 要进 URL，而不是只进键',
  );

  // 同一份 query 的两次并发调用仍然只发一次（键序不同也算同一份：排序后规范化）。
  clearSubagentInflightCache();
  calls.length = 0;
  let releaseSlow!: (rows: any[]) => void;
  const slowMock = async <T,>(path: string): Promise<T> => {
    calls.push(path);
    return (await new Promise<any[]>((resolve) => {
      releaseSlow = resolve;
    })) as T;
  };
  const first = fetchSubagentsForBot('bot-a', { apiImpl: slowMock, query: { status: 'active', limit: 5 }, onSync: () => {} });
  const second = fetchSubagentsForBot('bot-a', { apiImpl: slowMock, query: { limit: 5, status: 'active' }, onSync: () => {} });
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(calls.length, 1, '同一份 query（键序不同）只发一次');
  releaseSlow([{ id: 'sa_active', botId: 'bot-a' }]);
  assert.deepEqual(await first, [{ id: 'sa_active', botId: 'bot-a' }]);
  assert.deepEqual(await second, [{ id: 'sa_active', botId: 'bot-a' }]);
});

test('normalizeSubagentsQuery: 空值丢、键排序、值编码（键与 URL 用同一份字符串）', () => {
  assert.equal(normalizeSubagentsQuery(), '');
  assert.equal(normalizeSubagentsQuery({ a: undefined, b: null }), '');
  assert.equal(normalizeSubagentsQuery({ b: 2, a: 1 }), 'a=1&b=2', '键序不影响命中');
  assert.equal(normalizeSubagentsQuery({ note: 'a b&c' }), 'note=a%20b%26c', '值要编码');
  assert.equal(normalizeSubagentsQuery({ flag: false }), 'flag=false', 'false 是有效值，不能当空丢掉');
});

test('subagentAsTask: 保留 specChars 与 resultChars 供详情弹窗按需补全', () => {
  const mapped = subagentAsTask({
    id: 'sa_1',
    botId: 'bot-a',
    parentConversationId: '1',
    subagentConversationId: '2',
    runtimeTaskId: null,
    continueOf: null,
    round: 1,
    title: '检索日志',
    spec: '',
    specChars: 420,
    status: 'completed',
    progress: '已完成',
    result: '',
    resultChars: 1280,
    error: '',
    createdAt: 10,
    updatedAt: 20,
    completedAt: 20,
  });
  assert.equal(mapped.spec, '');
  assert.equal(mapped.specChars, 420);
  assert.equal(mapped.result, '');
  assert.equal(mapped.resultChars, 1280);
});

test('HandoffOutcomeCards: 精简行缺正文但 resultChars>0 时显示加载中，不误闪默认交付文案，失败可重试', async () => {
  const baseTask = {
    id: 't1',
    title: '生成报告',
    spec: '',
    specChars: 200,
    priority: 'normal' as const,
    status: 'completed' as const,
    fromBotId: 'bot-a',
    fromConversationId: '1',
    toBotId: 'bot-b',
    conversationId: '2',
    taskConversationId: '3',
    runtimeTaskId: null,
    depth: 1,
    progress: '已完成',
    result: '',
    resultChars: 512,
    error: '',
    createdAt: 100,
    updatedAt: 200,
    completedAt: 200,
  };

  const loadingHtml = await renderUi(
    h(HandoffOutcomeCards, { current: baseTask, allBots: [BOT], resultLoading: true }),
  );
  assert.match(loadingHtml, /正在加载执行结论/);
  assert.doesNotMatch(loadingHtml, /已顺利交付目标产物/);

  const errorHtml = await renderUi(
    h(HandoffOutcomeCards, {
      current: baseTask,
      allBots: [BOT],
      resultError: true,
      onRetryResult: () => {},
    }),
  );
  assert.match(errorHtml, /执行结论加载失败/);
  assert.match(errorHtml, /重试/);

  const hydratedHtml = await renderUi(
    h(HandoffOutcomeCards, {
      current: { ...baseTask, result: '最终结论：已完成 3 项检查' },
      allBots: [BOT],
    }),
  );
  assert.match(hydratedHtml, /最终结论：已完成 3 项检查/);

  const trulyEmptyHtml = await renderUi(
    h(HandoffOutcomeCards, {
      current: { ...baseTask, result: '', resultChars: undefined },
      allBots: [BOT],
    }),
  );
  assert.match(trulyEmptyHtml, /已顺利交付目标产物/);
});
