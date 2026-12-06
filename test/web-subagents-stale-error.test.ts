/**
 * issue #726：分身列表重新读取成功后，旧请求迟到失败仍把错误写回 store。
 *
 * 现场是 #649 的同一条链：初始化窗口里发出的请求 A 早于 `connected` 后的补拉 B，B 读到了最新
 * （可能是空）列表并把 `error` 清成 null；A 随后网络失败。旧的 `catch` 只检查登录周期
 * （`epoch`），于是把 B 已经清掉的错误又写回去 —— 界面显示「后台分身读取失败」，但最新查询其实成功了。
 *
 * 修复是给每个去重键记「最近一次真实发起」的序号：失败时若同键已有更新的请求，就直接丢弃这次
 * 错误回写。判定落在 store 的最终状态（`metaByBotId[botId].error` / `loadMoreError`），
 * 不是 `onError` 被调了几次 —— 后者会在「写回去了又被覆盖」时给出假绿。
 *
 * 负对照：撤掉 `subagentsFetch.ts` catch 里的取代判断，第 1 / 3 / 4 例会红在
 * store 里残留旧请求的错误文案；把每个键的「最近发起」记录改成在首个请求结束时就删掉，
 * 第 1 / 3 例会红 —— 说明只查在途表不够，必须把记录留到该键全部在途结束。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { importWeb } from './helpers/web.js';

const { clearSubagentInflightCache, fetchSubagentsPage, markSubagentRealtimeReady } = await importWeb<{
  clearSubagentInflightCache: () => void;
  fetchSubagentsPage: (botId: string, options?: any) => Promise<any>;
  markSubagentRealtimeReady: () => void;
}>('lib/subagentsFetch');

const { resetStore, setSubagentPageLoadingMore, store } = await importWeb<{
  resetStore: () => void;
  setSubagentPageLoadingMore: (botId: string, loadingMore: boolean) => void;
  store: { get(): any };
}>('store/state');

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface PendingRequest extends Deferred<any> {
  path: string;
}

/** 每次真实请求都留一个句柄：测试自己决定谁先成功、谁后失败。 */
function captureApi(): { pending: PendingRequest[]; apiImpl: <T>(path: string) => Promise<T> } {
  const pending: PendingRequest[] = [];
  const apiImpl = <T,>(path: string): Promise<T> => {
    const request = deferred<T>();
    pending.push({ path, promise: request.promise, resolve: request.resolve, reject: request.reject });
    return request.promise;
  };
  return { pending, apiImpl };
}

const emptyPage = () => ({
  active: [],
  items: [],
  nextCursor: null,
  counts: { total: 0, active: 0, archived: 0 },
});

const subagentMeta = (botId: string) => store.get().subagents.metaByBotId[botId];

test('#726：B 成功清空错误后，A 迟到失败不得把错误写回 store', async () => {
  resetStore();
  clearSubagentInflightCache();
  const botId = 'bot-stale-success';
  const { pending, apiImpl } = captureApi();

  // A = 初始化窗口内发出；`markSubagentRealtimeReady()` 之后 B 不再复用 A（#649 的新鲜度门槛）。
  const a = fetchSubagentsPage(botId, { apiImpl });
  markSubagentRealtimeReady();
  const b = fetchSubagentsPage(botId, { apiImpl, requirePostInitSnapshot: true });
  assert.equal(pending.length, 2, '前置条件：A 与 B 必须是两次真实请求');

  pending[1]!.resolve(emptyPage());
  await b;
  const meta = subagentMeta(botId);
  assert.ok(meta, 'B 成功后 store 里必须已有分页 meta');
  assert.equal(meta.error, null, 'B 成功后首屏错误应为 null');

  pending[0]!.reject(new Error('A 网络失败'));
  assert.equal(await a, null, '迟到的失败请求返回 null，不向上抛');
  assert.equal(subagentMeta(botId).error, null, '被取代的 A 迟到失败不得把 B 清掉的错误写回去');
});

test('#726：没有任何更新请求时，首屏失败照常写入 error', async () => {
  resetStore();
  clearSubagentInflightCache();
  const botId = 'bot-only-request';
  const { pending, apiImpl } = captureApi();

  const a = fetchSubagentsPage(botId, { apiImpl });
  pending[0]!.reject(new Error('首屏读取失败'));
  assert.equal(await a, null);

  assert.equal(subagentMeta(botId)?.error, '首屏读取失败', '最新且唯一的一发失败必须提示');
  assert.equal(subagentMeta(botId)?.loadMoreError ?? null, null, '首屏失败不写翻页错误');
});

test('#726：A、B 都失败且 B 先失败时，迟到的 A 不得覆盖 B 的错误', async () => {
  resetStore();
  clearSubagentInflightCache();
  const botId = 'bot-both-fail';
  const { pending, apiImpl } = captureApi();

  const a = fetchSubagentsPage(botId, { apiImpl });
  markSubagentRealtimeReady();
  const b = fetchSubagentsPage(botId, { apiImpl, requirePostInitSnapshot: true });
  assert.equal(pending.length, 2, '前置条件：A 与 B 必须是两次真实请求');

  // 先让更新的一发 B 失败：它自己必须报错。
  pending[1]!.reject(new Error('B 读取失败'));
  assert.equal(await b, null);
  assert.equal(subagentMeta(botId)?.error, 'B 读取失败', '最新一发失败必须提示');

  // A 后失败：它已被 B 取代，最终错误仍是 B 的文案。
  pending[0]!.reject(new Error('A 读取失败'));
  assert.equal(await a, null);
  assert.equal(subagentMeta(botId).error, 'B 读取失败', 'A 迟到失败只能保留最新一发 B 的错误');
});

test('#726：A 先失败、B 后失败时，最终显示 B 的错误', async () => {
  resetStore();
  clearSubagentInflightCache();
  const botId = 'bot-fail-then-fail';
  const { pending, apiImpl } = captureApi();

  const a = fetchSubagentsPage(botId, { apiImpl });
  markSubagentRealtimeReady();
  const b = fetchSubagentsPage(botId, { apiImpl, requirePostInitSnapshot: true });

  pending[0]!.reject(new Error('A 读取失败'));
  assert.equal(await a, null);
  assert.equal(subagentMeta(botId)?.error ?? null, null, '已被 B 取代的 A 不得先把错误露出来');

  pending[1]!.reject(new Error('B 读取失败'));
  assert.equal(await b, null);
  assert.equal(subagentMeta(botId)?.error, 'B 读取失败', '最新一发 B 失败必须提示');
});

test('#726：加载更多失败照常写 loadMoreError，不受同 Bot 更新首屏请求影响', async () => {
  resetStore();
  clearSubagentInflightCache();
  const botId = 'bot-load-more';
  const { pending, apiImpl } = captureApi();

  const head = fetchSubagentsPage(botId, { apiImpl });
  pending[0]!.resolve({ ...emptyPage(), nextCursor: 'cursor-1', counts: { total: 2, active: 1, archived: 1 } });
  await head;
  assert.equal(subagentMeta(botId).nextCursor, 'cursor-1');

  const more = fetchSubagentsPage(botId, { apiImpl, cursor: 'cursor-1' });
  const refresh = fetchSubagentsPage(botId, { apiImpl });
  assert.equal(pending.length, 3, '翻页与首屏刷新各发一次');
  assert.ok(!pending[2]!.path.includes('cursor='), '第三次是首屏刷新，不是翻页');

  // 首屏刷新先成功，翻页请求随后失败：翻页错误仍必须落到 loadMoreError。
  pending[2]!.resolve(emptyPage());
  await refresh;
  pending[1]!.reject(new Error('翻页读取失败'));
  assert.equal(await more, null);

  assert.equal(subagentMeta(botId).loadMoreError, '翻页读取失败', '翻页失败必须照常提示');
  assert.equal(subagentMeta(botId).error ?? null, null, '翻页失败不写首屏错误');
});

test('#731：翻页失败被「同键更新请求」判断拦住时，loadingMore 仍必须复位', async () => {
  resetStore();
  clearSubagentInflightCache();
  const botId = 'bot-load-more-superseded';
  const { pending, apiImpl } = captureApi();

  // 首页成功，拿到 cursor，界面随「加载更多」把 loadingMore 置为 true（真实 UI 的 handleLoadMore 同序）。
  const head = fetchSubagentsPage(botId, { apiImpl });
  pending[0]!.resolve({ ...emptyPage(), nextCursor: 'cursor-1', counts: { total: 2, active: 1, archived: 1 } });
  await head;
  assert.equal(subagentMeta(botId).nextCursor, 'cursor-1');
  setSubagentPageLoadingMore(botId, true);
  assert.equal(subagentMeta(botId).loadingMore, true, '前置条件：翻页中');

  // 同一个 cursor 发两次真实请求：A 在初始化窗口内发起，B 带 requirePostInitSnapshot 另发一次（不复用 A）。
  const a = fetchSubagentsPage(botId, { apiImpl, cursor: 'cursor-1', shouldSkipSync: () => false });
  markSubagentRealtimeReady();
  const b = fetchSubagentsPage(botId, {
    apiImpl,
    cursor: 'cursor-1',
    requirePostInitSnapshot: true,
    // 模拟取消：B 的副作用被 shouldSkipSync 拦住，失败也不会写回（不会替用户复位 loadingMore）。
    shouldSkipSync: () => true,
  });
  assert.equal(pending.length, 3, '前置条件：首页 + 同一 cursor 的两次真实翻页请求');

  pending[2]!.reject(new Error('B 翻页失败但已取消'));
  assert.equal(await b, null);
  assert.equal(subagentMeta(botId).loadingMore, true, '被取消的 B 不写回，loadingMore 暂时仍为 true');

  // A 迟到失败：它已被 B 取代，但翻页错误不能因为「被取代」而丢弃——否则 loadingMore 永远停在 true。
  pending[1]!.reject(new Error('A 翻页失败'));
  assert.equal(await a, null);
  const meta = subagentMeta(botId);
  assert.equal(meta.loadingMore, false, '被取代的翻页失败也必须复位 loadingMore，按钮不能永久 disabled');
  assert.equal(meta.loadMoreError, 'A 翻页失败', '翻页失败要能让用户看到并重试');
});
