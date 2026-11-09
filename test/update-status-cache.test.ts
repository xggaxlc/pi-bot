import assert from 'node:assert/strict';
import test from 'node:test';
import { Hono } from 'hono';

// 缓存与路由层都是纯逻辑（`check` / `now` 可注入），不需要数据目录、不碰磁盘、不真的 `git fetch`。
import {
  createUpdateStatusCache,
  createUpdateStatusHandler,
  isForceQuery,
  UPDATE_STATUS_ERROR_TTL_MS,
  UPDATE_STATUS_TTL_MS,
} from '../src/runtime/update-status.js';
import type { UpdateCheckResult } from '../src/cli/update.js';

const SUCCESS_TTL = UPDATE_STATUS_TTL_MS;
const ERROR_TTL = UPDATE_STATUS_ERROR_TTL_MS;

const okResult = (overrides: Partial<UpdateCheckResult> = {}): UpdateCheckResult => ({
  currentVersion: '0.1.18',
  currentCommit: 'aaaaaaa',
  latestVersion: '0.1.19',
  latestCommit: 'bbbbbbb',
  hasUpdate: true,
  commitsBehind: 3,
  changelog: ['feat: something'],
  isGitRepo: true,
  ...overrides,
});

const errorResult = (message = '检查更新失败: 无法连接远程更新源'): UpdateCheckResult =>
  okResult({ hasUpdate: false, commitsBehind: 0, changelog: [], error: message });

/** 计数器 + 可控返回值 + 可注入时钟的假 `check`。 */
function fakeCheck(result: () => UpdateCheckResult) {
  const state = { calls: 0 };
  const check = async (): Promise<UpdateCheckResult> => {
    state.calls += 1;
    return result();
  };
  return { check, state };
}

test('TTL 常量：成功 10 分钟、失败 60 秒（两者必须不同）', () => {
  assert.equal(SUCCESS_TTL, 600_000);
  assert.equal(ERROR_TTL, 60_000);
  assert.notEqual(SUCCESS_TTL, ERROR_TTL);
});

test('① 两次连续 get() 只触发一次 check（缓存命中）', async () => {
  const { check, state } = fakeCheck(() => okResult());
  const cache = createUpdateStatusCache({ check, now: () => 1_000 });

  const first = await cache.get();
  const second = await cache.get();

  assert.equal(state.calls, 1, '第二次应命中缓存，不该再跑 check');
  assert.equal(first.latestCommit, 'bbbbbbb');
  assert.equal(second, first, '缓存命中应返回同一个结果对象');
});

test('② TTL 过期后再查一次；边界上是「到期即失效」', async () => {
  const { check, state } = fakeCheck(() => okResult());
  let clock = 0;
  const cache = createUpdateStatusCache({ check, now: () => clock });

  await cache.get();
  assert.equal(state.calls, 1);

  clock = SUCCESS_TTL - 1; // 还差 1ms 到期
  await cache.get();
  assert.equal(state.calls, 1, '未到期不该重查');

  clock = SUCCESS_TTL; // 到期
  await cache.get();
  assert.equal(state.calls, 2, '到期后应重新查一次');

  clock = SUCCESS_TTL + 1;
  await cache.get();
  assert.equal(state.calls, 2, '刚查过的新结果又进入一个新的 10 分钟窗口');
});

test('③ force: true 立即绕过缓存重查', async () => {
  const { check, state } = fakeCheck(() => okResult());
  const cache = createUpdateStatusCache({ check, now: () => 5_000 });

  await cache.get();
  assert.equal(state.calls, 1);

  await cache.get({ force: true });
  assert.equal(state.calls, 2, 'force 必须绕过缓存');

  await cache.get();
  assert.equal(state.calls, 2, 'force 的结果也要落进缓存，后续普通请求直接命中');

  await cache.get({ force: false });
  assert.equal(state.calls, 2, 'force: false 等同于不 force');
});

test('④ 并发 5 个 get() 只触发 1 次 check（在途请求共享同一个 promise）', async () => {
  let resolveCheck: ((value: UpdateCheckResult) => void) | null = null;
  const state = { calls: 0 };
  const check = (): Promise<UpdateCheckResult> => {
    state.calls += 1;
    // 手工 hold 住：5 个 get() 必须在 check 还没 resolve 的时候就都发出去，才是真并发。
    return new Promise<UpdateCheckResult>((resolve) => {
      resolveCheck = resolve;
    });
  };
  const cache = createUpdateStatusCache({ check, now: () => 0 });

  const pending = [cache.get(), cache.get(), cache.get(), cache.get(), cache.get()];
  assert.equal(state.calls, 1, '5 个并发请求只该跑一次 check');
  assert.ok(resolveCheck, 'check 应该已被调用并处于在途状态');

  resolveCheck!(okResult());
  const results = await Promise.all(pending);

  assert.equal(state.calls, 1, 'resolve 之后也不该补跑');
  for (const result of results) assert.equal(result, results[0], '5 个请求应拿到同一个结果');
});

test('④b 并发的 force 请求同样共享在途 promise（不会 2 次 fetch）', async () => {
  let resolveCheck: ((value: UpdateCheckResult) => void) | null = null;
  const state = { calls: 0 };
  const check = (): Promise<UpdateCheckResult> =>
    new Promise<UpdateCheckResult>((resolve) => {
      state.calls += 1;
      resolveCheck = resolve;
    });
  const cache = createUpdateStatusCache({ check, now: () => 0 });

  const pending = [cache.get({ force: true }), cache.get({ force: true })];
  assert.equal(state.calls, 1);
  resolveCheck!(okResult());
  await Promise.all(pending);
  assert.equal(state.calls, 1);
});

test('⑤ 带 error 的结果用短 TTL：60s 内不重查、超过 60s 重查；成功结果 60s 时不重查', async () => {
  // 同一份注入时钟，唯一的变量是 check 的返回值：证明两种 TTL 真的不同。
  let clock = 0;

  // 失败结果：60 秒内命中缓存
  const failing = fakeCheck(() => errorResult());
  const failCache = createUpdateStatusCache({ check: failing.check, now: () => clock });

  const first = await failCache.get();
  assert.equal(first.error !== undefined, true, '前置：这次结果是失败结果');
  assert.equal(failing.state.calls, 1);

  clock = ERROR_TTL - 1;
  await failCache.get();
  assert.equal(failing.state.calls, 1, '失败结果在 60s 内不该重查');

  clock = ERROR_TTL; // 刚好 60s → 到期
  await failCache.get();
  assert.equal(failing.state.calls, 2, '失败结果超过 60s 必须重查（否则角标十分钟不出现）');

  // 成功结果：同样的 60 秒不应该触发重查
  clock = 0;
  const succeeding = fakeCheck(() => okResult());
  const okCache = createUpdateStatusCache({ check: succeeding.check, now: () => clock });

  await okCache.get();
  assert.equal(succeeding.state.calls, 1);

  clock = ERROR_TTL; // 60s
  await okCache.get();
  assert.equal(succeeding.state.calls, 1, '成功结果在 60s 时仍应命中缓存（成功 TTL 是 10 分钟）');

  clock = SUCCESS_TTL; // 10 分钟
  await okCache.get();
  assert.equal(succeeding.state.calls, 2, '成功结果到 10 分钟才重查');
});

test('⑥ 失败之后成功：成功的结论立刻覆盖短 TTL 的失败结论', async () => {
  let clock = 0;
  let fail = true;
  const state = { calls: 0 };
  const check = async (): Promise<UpdateCheckResult> => {
    state.calls += 1;
    return fail ? errorResult() : okResult();
  };
  const cache = createUpdateStatusCache({ check, now: () => clock });

  await cache.get();

  clock = ERROR_TTL; // 失败结果到期
  fail = false;
  const result = await cache.get();
  assert.equal(result.hasUpdate, true);
  assert.equal(state.calls, 2);

  clock = ERROR_TTL + 1;
  await cache.get();
  assert.equal(state.calls, 2, '成功结果应享受 10 分钟 TTL，而不是沿用短 TTL');
});

test('check 抛错时不缓存，下一次 get() 会重试（异常不吞）', async () => {
  const state = { calls: 0 };
  const check = async (): Promise<UpdateCheckResult> => {
    state.calls += 1;
    throw new Error('boom');
  };
  const cache = createUpdateStatusCache({ check, now: () => 0 });

  await assert.rejects(() => cache.get(), /boom/, '异常要向外冒，不能静默变成空结果');
  await assert.rejects(() => cache.get(), /boom/);
  assert.equal(state.calls, 2, '失败不该写进缓存，下一次请求应该重试');
});

test('reset() 丢掉缓存', async () => {
  const { check, state } = fakeCheck(() => okResult());
  const cache = createUpdateStatusCache({ check, now: () => 0 });

  await cache.get();
  cache.reset();
  await cache.get();
  assert.equal(state.calls, 2);
});

test('isForceQuery：只认 1 / true', () => {
  assert.equal(isForceQuery('1'), true);
  assert.equal(isForceQuery('true'), true);
  assert.equal(isForceQuery('0'), false);
  assert.equal(isForceQuery('false'), false);
  assert.equal(isForceQuery(''), false);
  assert.equal(isForceQuery(undefined), false);
  assert.equal(isForceQuery(null), false);
  assert.equal(isForceQuery('yes'), false);
});

// ---------------------------------------------------------------- 路由层
// 用空 Hono 挂真实 handler：验证查询串解析 + 缓存调用的接线，不起整个 server.ts。
function mountRoute(cache: Parameters<typeof createUpdateStatusHandler>[0]) {
  const app = new Hono();
  app.get('/api/system/update-status', createUpdateStatusHandler(cache));
  return app;
}

test('路由：不带 force 时命中缓存，?force=1 绕过，?refresh=1 也绕过', async () => {
  const { check, state } = fakeCheck(() => okResult());
  const cache = createUpdateStatusCache({ check, now: () => 0 });
  const app = mountRoute(cache);

  const plain = await app.request('/api/system/update-status');
  assert.equal(plain.status, 200);
  const body = (await plain.json()) as UpdateCheckResult;
  assert.equal(body.hasUpdate, true);
  assert.equal(state.calls, 1);

  await app.request('/api/system/update-status');
  assert.equal(state.calls, 1, '同样的无 force 请求应命中缓存');

  await app.request('/api/system/update-status?force=1');
  assert.equal(state.calls, 2, '?force=1 应绕过缓存');

  await app.request('/api/system/update-status?refresh=1');
  assert.equal(state.calls, 3, '?refresh=1 也应绕过缓存');

  await app.request('/api/system/update-status?force=0');
  assert.equal(state.calls, 3, '?force=0 不算 force');

  await app.request('/api/system/update-status?force=true');
  assert.equal(state.calls, 4, '?force=true 也算 force');
});

test('路由：失败结果也会返回 200 + error（角标自己判断，不用状态码表达）', async () => {
  const { check } = fakeCheck(() => errorResult('网络超时'));
  const cache = createUpdateStatusCache({ check, now: () => 0 });
  const app = mountRoute(cache);

  const res = await app.request('/api/system/update-status');
  assert.equal(res.status, 200);
  const body = (await res.json()) as UpdateCheckResult;
  assert.equal(body.hasUpdate, false);
  assert.equal(body.error, '网络超时');
});
