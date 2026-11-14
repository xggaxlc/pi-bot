import assert from 'node:assert/strict';
import test from 'node:test';
import { importWeb, readWebSource } from './helpers/web.js';
import { findCalls, parseWebSource } from './helpers/web-ast.js';

const {
  SSE_CLOSED,
  SSE_CONNECTING,
  SSE_HEARTBEAT_STALE_MS,
  SSE_OPEN,
  SSE_RECONNECT_COOLDOWN_MS,
  SSE_RESUME_STALE_MS,
  evaluateSseRecovery,
  nextClosedRetryDelayMs,
} = await importWeb<typeof import('../web/src/lib/sseHealth.js')>('lib/sseHealth');

const baseInput = () => ({
  readyState: SSE_OPEN,
  lastActivityAt: 10_000,
  lastConnectAttemptAt: 0,
  hiddenAt: null as number | null,
  now: 15_000,
  visible: true,
  trigger: 'visibility' as const,
  persisted: false,
  authRequired: false,
});

test('切回前台（hidden -> visible）立即重连 SSE，避免移动端/桌面端半开僵尸连接失联', () => {
  const action = evaluateSseRecovery({
    ...baseInput(),
    trigger: 'visibility',
    hiddenAt: 11_000,
    now: 15_000,
  });
  assert.equal(action, 'reconnect');
});

test('同一轮唤醒连续触发 visibility / pageshow / focus / online 时在冷却期内只重连一次', () => {
  const burst = {
    ...baseInput(),
    lastConnectAttemptAt: 15_000,
    now: 15_000 + SSE_RECONNECT_COOLDOWN_MS - 1,
  };
  assert.equal(evaluateSseRecovery({ ...burst, trigger: 'pageshow', persisted: true }), 'none');
  assert.equal(evaluateSseRecovery({ ...burst, trigger: 'focus' }), 'none');
  assert.equal(evaluateSseRecovery({ ...burst, trigger: 'online' }), 'none');
  assert.equal(evaluateSseRecovery({ ...burst, trigger: 'visibility', hiddenAt: 12_000 }), 'none');

  // 但如果刚建的连接已经直接 CLOSED，network online 恢复要允许立即重连
  assert.equal(
    evaluateSseRecovery({ ...burst, trigger: 'online', readyState: SSE_CLOSED }),
    'reconnect',
  );
});

test('EventSource 非 OPEN（CONNECTING / CLOSED）切回前台或聚焦时必须重建连接', () => {
  assert.equal(
    evaluateSseRecovery({ ...baseInput(), trigger: 'visibility', readyState: SSE_CLOSED }),
    'reconnect',
  );
  assert.equal(
    evaluateSseRecovery({ ...baseInput(), trigger: 'focus', readyState: SSE_CONNECTING }),
    'reconnect',
  );
});

test('普通切窗 focus：连接健康且心跳新鲜时不发多余请求；超过一轮心跳未动则重连', () => {
  assert.equal(
    evaluateSseRecovery({
      ...baseInput(),
      trigger: 'focus',
      lastActivityAt: 10_000,
      now: 10_000 + SSE_RESUME_STALE_MS - 1,
    }),
    'none',
  );
  assert.equal(
    evaluateSseRecovery({
      ...baseInput(),
      trigger: 'focus',
      lastActivityAt: 10_000,
      now: 10_000 + SSE_RESUME_STALE_MS,
    }),
    'reconnect',
  );
});

test('pageshow 仅在 bfcache 恢复（persisted=true）时重连，首屏普通 pageshow 不重复建连', () => {
  assert.equal(evaluateSseRecovery({ ...baseInput(), trigger: 'pageshow', persisted: false }), 'none');
  assert.equal(evaluateSseRecovery({ ...baseInput(), trigger: 'pageshow', persisted: true }), 'reconnect');
});

test('cooldown 期间若连接已是 SSE_CLOSED，visibility/focus/pageshow 仍放行重连不死锁', () => {
  const closedInCooldown = {
    ...baseInput(),
    readyState: SSE_CLOSED,
    lastConnectAttemptAt: 99_500,
    now: 100_000,
  };
  assert.equal(evaluateSseRecovery({ ...closedInCooldown, trigger: 'visibility' }), 'reconnect');
  assert.equal(evaluateSseRecovery({ ...closedInCooldown, trigger: 'focus' }), 'reconnect');
  assert.equal(evaluateSseRecovery({ ...closedInCooldown, trigger: 'pageshow', persisted: true }), 'reconnect');
  assert.equal(evaluateSseRecovery({ ...closedInCooldown, trigger: 'pageshow', persisted: false }), 'none');
});

test('前台心跳看门狗：收到 ping 保活时不重连，超过两轮心跳静默或 CLOSED 时自动恢复', () => {
  assert.equal(
    evaluateSseRecovery({
      ...baseInput(),
      trigger: 'watchdog',
      lastActivityAt: 10_000,
      now: 10_000 + SSE_HEARTBEAT_STALE_MS - 1,
    }),
    'none',
  );
  assert.equal(
    evaluateSseRecovery({
      ...baseInput(),
      trigger: 'watchdog',
      lastActivityAt: 10_000,
      now: 10_000 + SSE_HEARTBEAT_STALE_MS,
    }),
    'reconnect',
  );
  assert.equal(
    evaluateSseRecovery({
      ...baseInput(),
      trigger: 'watchdog',
      readyState: SSE_CLOSED,
    }),
    'reconnect',
  );
});

test('页面不可见或处于锁屏鉴权态时绝不发起恢复/重连', () => {
  assert.equal(
    evaluateSseRecovery({ ...baseInput(), visible: false, trigger: 'online' }),
    'none',
  );
  assert.equal(
    evaluateSseRecovery({ ...baseInput(), visible: false, trigger: 'watchdog', readyState: SSE_CLOSED }),
    'none',
  );
  assert.equal(
    evaluateSseRecovery({ ...baseInput(), authRequired: true, trigger: 'visibility', hiddenAt: 10_000 }),
    'none',
  );
});

test('CLOSED 退避延迟单调递增并封顶', () => {
  const d0 = nextClosedRetryDelayMs(0);
  const d1 = nextClosedRetryDelayMs(1);
  const d10 = nextClosedRetryDelayMs(10);
  assert.ok(d0 > 0 && d1 >= d0 && d10 >= d1);
  assert.equal(nextClosedRetryDelayMs(-5), d0);
  assert.equal(nextClosedRetryDelayMs(99), d10);
});

test('useAppEvents 与 App 正确接入前后台恢复、ping 保活和 authRequired 门禁', () => {
  const eventsProgram = parseWebSource('app/useAppEvents.ts');
  assert.ok(
    findCalls(eventsProgram, 'evaluateSseRecovery').length >= 1,
    'useAppEvents 必须走 evaluateSseRecovery 统一决策',
  );

  const eventsSrc = readWebSource('app/useAppEvents.ts');
  for (const eventName of ['visibilitychange', 'pageshow', 'online', 'focus', 'ping', 'error']) {
    assert.ok(eventsSrc.includes(`'${eventName}'`), `useAppEvents 缺少 ${eventName} 事件监听`);
  }

  const appSrc = readWebSource('app/App.tsx');
  assert.match(appSrc, /authRequired:\s*auth\.required/, 'App 必须把 authRequired 传给 useAppEvents');
  assert.ok(eventsSrc.includes("if (!heartbeatTimer)"), 'action=none 时若 watchdog 已被清理需补挂');
  assert.ok(eventsSrc.includes("if (trigger === 'visibility') hiddenAt = null;"), 'visibility 命中冷却仍需清 hiddenAt');
});
