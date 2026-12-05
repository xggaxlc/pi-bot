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
  resolveSseConnectUrl,
} = await importWeb<typeof import('../web/src/lib/sseHealth.js')>('lib/sseHealth');
const { applyTranscriptEntries } = await importWeb<typeof import('../web/src/lib/transcriptSync.js')>(
  'lib/transcriptSync',
);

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
  assert.ok(
    findCalls(eventsProgram, 'resolveSseConnectUrl').length >= 1,
    'useAppEvents 必须走 resolveSseConnectUrl 计算 ?sinceSeq=',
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

test('resolveSseConnectUrl：同会话且有真实水位时首次建连也带 sinceSeq；跨会话残留、乐观气泡仍不带', () => {
  const baseUrl = '/api/events?conversationId=conv-1';
  const entry = (seq: number, id = String(seq)): any => ({
    id,
    conversationId: 'conv-1',
    kind: 'app.chat',
    role: 'user',
    text: `m-${seq}`,
    ts: 1000,
    seq,
  });

  // 1. 首次建连（isReconnect=false）：HTTP 首屏已经拉过水位，也必须带 sinceSeq（D264，避免再传一份整窗 snapshot）
  assert.equal(
    resolveSseConnectUrl({
      baseUrl,
      conversationId: 'conv-1',
      isReconnect: false,
      storeConversationId: 'conv-1',
      entries: [entry(10), entry(25)],
    }),
    '/api/events?conversationId=conv-1&sinceSeq=25',
  );

  // 2. 跨会话切换窗口（store 里还是旧会话 conv-old 的条目）：绝不把旧会话水位带到新会话
  assert.equal(
    resolveSseConnectUrl({
      baseUrl,
      conversationId: 'conv-1',
      isReconnect: true,
      storeConversationId: 'conv-old',
      entries: [entry(999)],
    }),
    baseUrl,
  );

  // 3. 只有乐观占位气泡（seq = Number.MAX_SAFE_INTEGER）或空列表：watermark=0，不带 sinceSeq
  assert.equal(
    resolveSseConnectUrl({
      baseUrl,
      conversationId: 'conv-1',
      isReconnect: true,
      storeConversationId: 'conv-1',
      entries: [entry(Number.MAX_SAFE_INTEGER, 'temp-1')],
    }),
    baseUrl,
  );

  // 4. 同一会话重连且有真实条目 + 乐观气泡：忽略 MAX_SAFE_INTEGER，精确取最高真实 seq
  assert.equal(
    resolveSseConnectUrl({
      baseUrl,
      conversationId: 'conv-1',
      isReconnect: true,
      storeConversationId: 'conv-1',
      entries: [entry(12), entry(42), entry(Number.MAX_SAFE_INTEGER, 'temp-2')],
    }),
    '/api/events?conversationId=conv-1&sinceSeq=42',
  );

  // 5. 增量 entries 合并：只增不删、按 seq 升序去重，并认领乐观气泡
  const initialWindow = {
    entries: [entry(12), entry(42)],
    truncated: true,
    live: null,
  };
  const merged = applyTranscriptEntries(
    initialWindow,
    [entry(42), entry(43), entry(44)],
    2000,
  ).window;
  assert.equal(merged.truncated, true, '增量 entries 合并保持 truncated 标记');
  assert.deepEqual(
    merged.entries.map((e) => e.seq),
    [12, 42, 43, 44],
  );
});


test('useAppEvents 在 EventSource error 时立刻 close，改由应用侧重连（D264）', () => {
  const eventsSrc = readWebSource('app/useAppEvents.ts');
  assert.ok(eventsSrc.includes("es.addEventListener('error'"), '必须监听 EventSource error');
  assert.ok(eventsSrc.includes('handleError(event, ctx, scope)'), 'error 监听必须交给 handleError');
  const handlers = readWebSource('app/events/systemHandlers.ts');
  const errorAt = handlers.indexOf('export function handleError');
  assert.ok(errorAt > 0);
  const errorBlock = handlers.slice(errorAt);
  assert.ok(errorBlock.includes('.close()'), 'error 时必须立刻 close，避免浏览器复用旧 URL 自动重连');
  assert.ok(errorBlock.includes('scheduleClosedRetry()'), 'close 之后由应用侧 connect(true) 用当前水位重建');
  const connectedAt = handlers.indexOf('export function handleConnected');
  assert.ok(connectedAt > 0);
  const connectedBlock = handlers.slice(connectedAt, errorAt);
  assert.equal(
    connectedBlock.includes('refreshTranscriptRef.current()'),
    false,
    'connected 重复握手不得再整窗 refreshTranscript（无本地窗口时的 sync 路径仍可 refresh）',
  );
  const wiringConnected = eventsSrc.slice(
    eventsSrc.indexOf("es.addEventListener('connected'"),
    eventsSrc.indexOf("es.addEventListener('error'"),
  );
  assert.equal(
    wiringConnected.includes('refreshTranscriptRef.current()'),
    false,
    '注册壳里的 connected 回调也不许整窗 refreshTranscript',
  );
});
