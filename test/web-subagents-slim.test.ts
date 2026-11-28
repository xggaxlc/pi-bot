/**
 * D265 前端行为测试：
 * - `fetchSubagentsForBot` 并发去重（同 Bot 合并为 1 次请求，不同 Bot 隔离）+ 锁屏清空；
 * - `subagentAsTask` 透传 `specChars` / `resultChars`；
 * - `HandoffOutcomeCards` 在精简列表先打开（`result: ''` + `resultChars > 0`）时渲染加载态、加载失败可重试、无结果回落默认交付文案。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { h, importWeb, renderUi } from './helpers/web.js';

const { fetchSubagentsForBot, clearSubagentInflightCache } = await importWeb<{
  fetchSubagentsForBot: (botId: string, options?: any) => Promise<any[] | null>;
  clearSubagentInflightCache: () => void;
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
