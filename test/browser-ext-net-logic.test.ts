import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

// 扩展的 lib/net-logic.js 是给经典 service worker 的脚本（挂 globalThis.BrowserExtNet），这里用 vm 原样执行
// 同一份文件验证纯逻辑（环形缓冲、增量、过滤、脱敏、HAR、跨 tab 隔离、自动停），不复制实现。
const here = path.dirname(fileURLToPath(import.meta.url));
const netSource = fs.readFileSync(path.join(here, '..', 'tools/browser-extension/lib/net-logic.js'), 'utf8');
// 用 runInThisContext 而不是 runInNewContext：脚本还是原样执行，但对象留在本 realm，
// 免得 `assert.deepStrictEqual` 因为跨 realm 的原型不同而判不相等。
vm.runInThisContext(netSource, { filename: 'browser-extension/lib/net-logic.js' });

type Entry = {
  seq: number;
  method: string;
  url: string;
  status: number;
  type: string;
  durationMs: number | null;
  requestHeaders: Array<{ name: string; value: string }>;
  responseHeaders: Array<{ name: string; value: string }>;
  timing: Record<string, number | null> | null;
  failed: string;
  framesSent: number;
  framesReceived: number;
};
type State = { entries: Entry[]; seq: number; totalSeen: number; lastUsedAt: number };
type Filter = { url?: string; method?: string; status?: string | number; type?: string };
type Har = {
  log: {
    version: string;
    creator: { name: string; version: string };
    entries: Array<{
      startedDateTime: string;
      time: number;
      request: { method: string; url: string; headers: Array<{ name: string; value: string }>; queryString: Array<{ name: string; value: string }>; httpVersion: string };
      response: { status: number; statusText: string; headers: Array<{ name: string; value: string }>; content: { size: number; mimeType: string } };
      timings: Record<string, number>;
    }>;
  };
};
const N = (globalThis as unknown as { BrowserExtNet: unknown }).BrowserExtNet as {
  NET_RING_CAPACITY: number;
  NET_BODY_LIMIT: number;
  NET_IDLE_STOP_MS: number;
  NET_REDACTED: string;
  createStore: () => { tabs: Map<number, State> };
  tabState: (store: { tabs: Map<number, State> }, tabId: number) => State | null;
  ensureTab: (store: { tabs: Map<number, State> }, tabId: number) => State;
  applyEvent: (store: { tabs: Map<number, State> }, tabId: number, method: string, params: unknown, now?: number) => Entry | null;
  listEntries: (state: State, options: { since?: number; limit?: number; filter?: Filter }) => { matched: number; items: Entry[]; limited: boolean; newestSeq: number };
  findBySeq: (state: State | null, seq: number) => Entry | null;
  truncateBody: (body: unknown, limit?: number) => { text: string; truncated: boolean; totalLength: number };
  idleTabIds: (store: { tabs: Map<number, State> }, now: number, idleMs?: number) => number[];
  redactHeaders: (headers: unknown) => Array<{ name: string; value: string }>;
  parseQueryString: (url: unknown) => Array<{ name: string; value: string }>;
  parseStatusSpec: (spec: unknown) => { min: number; max: number; invalid?: boolean } | null;
  normalizeFilter: (raw: unknown) => Filter | null;
  validateFilter: (filter: Filter | null) => string | null;
  rawHeaders: (headers: unknown) => Array<{ name: string; value: string }>;
  maskHeaderRows: (rows: unknown) => Array<{ name: string; value: string }>;
  outputHeaders: (rows: unknown, reveal?: boolean) => Array<{ name: string; value: string }>;
  buildHar: (entries: Entry[], options: { version?: string; pageUrl?: string; revealSensitive?: boolean }) => Har;
};

const request = (id: string, url: string, extra: Record<string, unknown> = {}) => ({
  requestId: id,
  type: 'XHR',
  request: { method: 'GET', url, headers: { 'content-type': 'application/json' }, hasPostData: false },
  wallTime: 1_700_000_000,
  ...extra,
});

// ---------------------------------------------------------------- 环形缓冲

test('net r19: 环形缓冲上限 500 条，超出后从最旧开始淘汰（seq 保持单调）', () => {
  const store = N.createStore();
  for (let i = 1; i <= 505; i += 1) {
    N.applyEvent(store, 7, 'Network.requestWillBeSent', request(`r${i}`, `https://app.test/item/${i}`), 1_000 + i);
  }
  const state = N.tabState(store, 7)!;
  assert.equal(N.NET_RING_CAPACITY, 500);
  assert.equal(state.entries.length, 500, '缓冲不许超过 500 条');
  assert.equal(state.entries[0].seq, 6, '淘汰的是最旧的 5 条');
  assert.equal(state.entries[499].seq, 505);
  assert.equal(state.totalSeen, 505, '累计条数要记全（列表用它说明「共记录过多少」）');
});

test('net r19: since 做增量，只返回序号更大的记录', () => {
  const store = N.createStore();
  const state = N.ensureTab(store, 3);
  for (let i = 1; i <= 5; i += 1) {
    N.applyEvent(store, 3, 'Network.requestWillBeSent', request(`r${i}`, `https://app.test/${i}`), 1_000 + i);
  }
  assert.equal(N.listEntries(state, {}).items.length, 5);
  assert.equal(N.listEntries(state, { since: 3 }).items.length, 2, 'since=3 只给 #4 #5');
  assert.equal(N.listEntries(state, { since: 5 }).items.length, 0);
  assert.equal(N.listEntries(state, {}).newestSeq, 5);
  // 回显过滤条件：平台侧靠这个区分「还没请求」和「被 since/filter 过滤掉」。
  assert.equal(N.listEntries(state, { since: 3 }).since, 3);
  assert.equal(N.listEntries(state, { since: 3 }).filter, null);
  assert.deepEqual(N.listEntries(state, { filter: { url: 'app' } }).filter, { url: 'app' });
});

test('net r19: limit 默认 20、上限 100，超出时给最新的那些', () => {
  const store = N.createStore();
  const state = N.ensureTab(store, 4);
  for (let i = 1; i <= 130; i += 1) {
    N.applyEvent(store, 4, 'Network.requestWillBeSent', request(`r${i}`, `https://app.test/${i}`), 1_000 + i);
  }
  const byDefault = N.listEntries(state, {});
  assert.equal(byDefault.items.length, 20);
  assert.equal(byDefault.limited, true);
  assert.equal(byDefault.items[19].seq, 130, '默认给最新 20 条');
  assert.equal(N.listEntries(state, { limit: 500 }).items.length, 100, 'limit 上限 100');
});

// ---------------------------------------------------------------- 过滤

test('net r19: filter 组合（url 子串 / method / 状态码范围 / 类型）取交集', () => {
  const store = N.createStore();
  const tabId = 9;
  N.applyEvent(store, tabId, 'Network.requestWillBeSent', {
    requestId: 'a', type: 'XHR', request: { method: 'GET', url: 'https://app.test/api/items', headers: {} }, wallTime: 1,
  });
  N.applyEvent(store, tabId, 'Network.responseReceived', {
    requestId: 'a', response: { status: 200, statusText: 'OK', mimeType: 'application/json', headers: {} },
  });
  N.applyEvent(store, tabId, 'Network.requestWillBeSent', {
    requestId: 'b', type: 'Fetch', request: { method: 'POST', url: 'https://app.test/api/login', headers: {} }, wallTime: 1,
  });
  N.applyEvent(store, tabId, 'Network.responseReceived', {
    requestId: 'b', response: { status: 415, statusText: 'Unsupported Media Type', mimeType: 'application/json', headers: {} },
  });
  N.applyEvent(store, tabId, 'Network.requestWillBeSent', {
    requestId: 'c', type: 'Document', request: { method: 'GET', url: 'https://app.test/api/boom', headers: {} }, wallTime: 1,
  });
  N.applyEvent(store, tabId, 'Network.responseReceived', {
    requestId: 'c', response: { status: 500, statusText: 'Internal Server Error', mimeType: 'text/html', headers: {} },
  });
  const state = N.tabState(store, tabId)!;

  assert.equal(N.listEntries(state, { filter: { url: 'API' } }).items.length, 3, 'url 子串不区分大小写');
  assert.equal(N.listEntries(state, { filter: { method: 'post' } }).items.length, 1);
  assert.equal(N.listEntries(state, { filter: { status: '2xx' } }).items.length, 1);
  assert.equal(N.listEntries(state, { filter: { status: '>=400' } }).items.length, 2);
  assert.equal(N.listEntries(state, { filter: { status: '400-499' } }).items.length, 1);
  assert.equal(N.listEntries(state, { filter: { status: 415 } }).items.length, 1, '数字状态也接受');
  assert.equal(N.listEntries(state, { filter: { type: 'fetch', url: 'login' } }).items.length, 1, '类型 + url 取交集');
  assert.equal(N.listEntries(state, { filter: { type: 'xhr' } }).items.length, 1);
  assert.equal(N.listEntries(state, { filter: { method: 'POST', status: '2xx' } }).items.length, 0);

  assert.equal(N.parseStatusSpec('4xx')!.min, 400);
  assert.equal(N.parseStatusSpec('<=299')!.max, 299);
  assert.deepEqual(N.normalizeFilter({ url: '  a  ', method: 'get', status: 200, type: 'XHR' }), {
    url: 'a',
    method: 'GET',
    status: '200',
    type: 'XHR',
  });
  assert.equal(N.normalizeFilter({}), null);
  assert.match(N.validateFilter({ status: '两百' })!, /状态码过滤条件看不懂/);
  assert.match(N.validateFilter({ type: 'json' })!, /类型过滤条件看不懂/);
  assert.equal(N.validateFilter({ status: '2xx', type: 'xhr' }), null);
});

// ---------------------------------------------------------------- 脱敏

test('net r19: 敏感头一律脱敏，头名与顺序（含多条 Set-Cookie）保留', () => {
  const rows = N.redactHeaders([
    { name: 'Content-Type', value: 'application/json' },
    { name: 'Authorization', value: 'Bearer sk-live-123' },
    { name: 'set-cookie', value: 'sid=abc; Path=/; HttpOnly' },
    { name: 'Set-Cookie', value: 'theme=dark; Path=/' },
    { name: 'Cookie', value: 'a=1; b=2' },
    { name: 'X-Api-Key', value: 'k-123' },
    { name: 'Proxy-Authorization', value: 'Basic zzz' },
  ]);
  assert.deepEqual(
    rows.map((row) => [row.name, row.value]),
    [
      ['Content-Type', 'application/json'],
      ['Authorization', N.NET_REDACTED],
      ['set-cookie', N.NET_REDACTED],
      ['Set-Cookie', N.NET_REDACTED],
      ['Cookie', N.NET_REDACTED],
      ['X-Api-Key', N.NET_REDACTED],
      ['Proxy-Authorization', N.NET_REDACTED],
    ],
  );
  assert.equal(N.NET_REDACTED, '[已隐藏]');
  // CDP 的对象形态（同名多值在 Chrome 里是换行拼起来的字符串）
  const objectForm = N.redactHeaders({ 'Content-Type': 'text/html', 'Set-Cookie': 'a=1' });
  assert.deepEqual(objectForm, [
    { name: 'Content-Type', value: 'text/html' },
    { name: 'Set-Cookie', value: '[已隐藏]' },
  ]);
  // 换行拼起来的多条 Set-Cookie：拆回多条，条数不丢
  const newlineJoined = N.redactHeaders({
    'set-cookie': 'a=1\nb=2\nc=3; Path=/',
  });
  assert.deepEqual(newlineJoined, [
    { name: 'set-cookie', value: '[已隐藏]' },
    { name: 'set-cookie', value: '[已隐藏]' },
    { name: 'set-cookie', value: '[已隐藏]' },
  ]);
});

test('net r19: outputHeaders 是唯一判定点 —— 关着打码、打开明文，多条与大小写都各自处理', () => {
  const value = 'TESTONLY';
  const rows = [
    { name: 'Content-Type', value: 'application/json' },
    { name: 'Authorization', value: `Bearer ${value}` },
    { name: 'set-cookie', value: `a=${value}; Path=/` },
    { name: 'Set-Cookie', value: `b=${value}; Path=/` },
    { name: 'COOKIE', value: `c=${value}` },
    { name: 'x-api-key', value: value },
  ];

  // 关着（默认）：标准敏感头的值打码，其余原样；同名多值逐条处理
  const off = N.outputHeaders(rows, false);
  assert.deepEqual(
    off.map((row) => [row.name, row.value]),
    [
      ['Content-Type', 'application/json'],
      ['Authorization', N.NET_REDACTED],
      ['set-cookie', N.NET_REDACTED],
      ['Set-Cookie', N.NET_REDACTED],
      ['COOKIE', N.NET_REDACTED],
      ['x-api-key', N.NET_REDACTED],
    ],
  );
  // 脏值 / 未传一律按关闭处理（fail closed）
  assert.deepEqual(N.outputHeaders(rows).map((row) => row.value), off.map((row) => row.value));
  assert.deepEqual(N.outputHeaders(rows, 'yes' as unknown as boolean).map((row) => row.value), off.map((row) => row.value));

  // 打开：全部原样（含多条 Set-Cookie 与大小写混合的头名）
  const on = N.outputHeaders(rows, true);
  assert.deepEqual(on.map((row) => [row.name, row.value]), rows.map((row) => [row.name, row.value]));
});

test('net r19: URL 原样保留，不猜参数名打码（靠猜的假防护不做）', () => {
  const value = 'TESTONLY';
  const url = `https://app.test/cb?access_token=${value}&api_key=${value}&password=${value}&page=2#frag`;
  const query = N.parseQueryString(url);
  assert.deepEqual(query[0], { name: 'access_token', value }, 'URL 参数值原样返回，不按名字猜');
  assert.deepEqual(query[1], { name: 'api_key', value });
  assert.deepEqual(query[2], { name: 'password', value });
  assert.deepEqual(query[3], { name: 'page', value: '2' });
  assert.deepEqual(N.parseQueryString('https://app.test/a'), []);
});

// ---------------------------------------------------------------- 详情：时序 / 状态 / 生命周期

test('net r19: 请求生命周期（请求→响应→完成）补齐状态码、耗时与时序；ExtraInfo 的 Set-Cookie 优先', () => {
  const store = N.createStore();
  const tabId = 11;
  N.applyEvent(store, tabId, 'Network.requestWillBeSent', {
    requestId: 'x1',
    type: 'Fetch',
    request: { method: 'POST', url: 'https://app.test/api/login', headers: { authorization: 'Bearer t' }, hasPostData: true, postData: '{"u":"a"}' },
    wallTime: 1_700_000_000,
  }, 1_000);
  // ExtraInfo 事件顺序不保证：先到的先存，后到的合并。
  N.applyEvent(store, tabId, 'Network.responseReceivedExtraInfo', {
    requestId: 'x1',
    statusCode: 415,
    headers: { 'content-type': 'application/json', 'set-cookie': 'sid=abc; Path=/; HttpOnly' },
  }, 1_100);
  N.applyEvent(store, tabId, 'Network.responseReceived', {
    requestId: 'x1',
    type: 'Fetch',
    response: {
      status: 415,
      statusText: 'Unsupported Media Type',
      mimeType: 'application/json',
      headers: { 'content-type': 'application/json' },
      timing: { requestTime: 10, dnsStart: 0, dnsEnd: 1.5, connectStart: 1.5, connectEnd: 3, sendStart: 3, sendEnd: 3.5, receiveHeadersEnd: 42.2, sslStart: 2, sslEnd: 2.5 },
    },
  }, 1_042);
  N.applyEvent(store, tabId, 'Network.loadingFinished', { requestId: 'x1', encodedDataLength: 512 }, 1_090);

  const state = N.tabState(store, tabId)!;
  const entry = N.findBySeq(state, 1)!;
  assert.equal(entry.status, 415);
  assert.equal(entry.statusText, 'Unsupported Media Type');
  assert.equal(entry.durationMs, 90);
  assert.equal(entry.requestHeaders[0].value, 'Bearer t', '缓冲存 CDP 原样（只在浏览器内存、不落盘）；打码在输出层按开关做');
  assert.deepEqual(
    entry.responseHeaders.map((row) => [row.name, row.value]),
    [
      ['content-type', 'application/json'],
      ['set-cookie', 'sid=abc; Path=/; HttpOnly'],
    ],
    '响应头取 ExtraInfo（原始头，含 Set-Cookie），缓冲里保留原样',
  );
  // 输出层：开关关着（默认）时一律打码 —— 缓冲里是原样，不代表模型能看到。
  assert.deepEqual(N.maskHeaderRows(entry.responseHeaders), [
    { name: 'content-type', value: 'application/json' },
    { name: 'set-cookie', value: '[已隐藏]' },
  ]);
  assert.deepEqual(entry.timing, { queued: 0, dns: 2, connect: 2, ssl: 1, send: 1, ttfb: 42 });
  assert.equal(N.findBySeq(state, 99), null);
});

test('net r19: 失败请求记失败原因；重定向把上一跳结清', () => {
  const store = N.createStore();
  const tabId = 12;
  N.applyEvent(store, tabId, 'Network.requestWillBeSent', {
    requestId: 'y1', type: 'Document', request: { method: 'GET', url: 'https://app.test/old', headers: {} }, wallTime: 1,
  }, 1_000);
  N.applyEvent(store, tabId, 'Network.requestWillBeSent', {
    requestId: 'y1',
    type: 'Document',
    request: { method: 'GET', url: 'https://app.test/new', headers: {} },
    redirectResponse: { status: 302, statusText: 'Found', mimeType: 'text/html', headers: {} },
    wallTime: 1,
  }, 1_020);
  N.applyEvent(store, tabId, 'Network.loadingFailed', { requestId: 'y1', errorText: 'net::ERR_ABORTED' }, 1_050);
  const state = N.tabState(store, tabId)!;
  assert.equal(state.entries.length, 2, '重定向是两条记录');
  assert.equal(state.entries[0].status, 302);
  assert.equal(state.entries[0].durationMs, 20);
  assert.equal(state.entries[1].failed, 'net::ERR_ABORTED');
});

test('net r19: WebSocket 只记握手与帧数，不存帧内容', () => {
  const store = N.createStore();
  const tabId = 13;
  N.applyEvent(store, tabId, 'Network.webSocketCreated', { requestId: 'w1', url: 'wss://app.test/socket' }, 1_000);
  N.applyEvent(store, tabId, 'Network.webSocketHandshakeResponseReceived', {
    requestId: 'w1',
    response: { status: 101, statusText: 'Switching Protocols', headers: { upgrade: 'websocket' } },
  }, 1_010);
  N.applyEvent(store, tabId, 'Network.webSocketFrameSent', { requestId: 'w1', response: { opcode: 1, payloadData: 'secret-frame' } }, 1_020);
  N.applyEvent(store, tabId, 'Network.webSocketFrameSent', { requestId: 'w1', response: { opcode: 1, payloadData: 'x' } }, 1_030);
  N.applyEvent(store, tabId, 'Network.webSocketFrameReceived', { requestId: 'w1', response: { opcode: 1, payloadData: 'y' } }, 1_040);
  N.applyEvent(store, tabId, 'Network.webSocketClosed', { requestId: 'w1' }, 1_060);

  const state = N.tabState(store, tabId)!;
  const entry = state.entries[0];
  assert.equal(entry.type, 'websocket');
  assert.equal(entry.status, 101);
  assert.equal(entry.framesSent, 2);
  assert.equal(entry.framesReceived, 1);
  assert.equal(entry.durationMs, 60);
  assert.equal(JSON.stringify(entry).includes('secret-frame'), false, '帧内容不许留在缓冲里');
});

// ---------------------------------------------------------------- body 截断

test('net r19: 响应体默认/指定上限，超出明说截断与总长度', () => {
  const long = 'a'.repeat(100_000);
  const defaulted = N.truncateBody(long);
  assert.equal(defaulted.totalLength, 100_000);
  assert.equal(defaulted.truncated, true);
  assert.equal(defaulted.text.length, N.NET_BODY_LIMIT);
  assert.equal(N.NET_BODY_LIMIT, 64 * 1024);

  const small = N.truncateBody('{"ok":true}', 1024);
  assert.deepEqual(small, { text: '{"ok":true}', truncated: false, totalLength: 11 });

  const limited = N.truncateBody(long, 10);
  assert.equal(limited.text, 'a'.repeat(10));
  assert.equal(limited.totalLength, 100_000);
  assert.equal(N.truncateBody(null).text, '');
});

// ---------------------------------------------------------------- HAR

test('net r19: HAR 1.2 结构（entries/request/response/timings 必填字段齐备，敏感头打码、URL 原样）', () => {
  const store = N.createStore();
  const tabId = 21;
  N.applyEvent(store, tabId, 'Network.requestWillBeSent', {
    requestId: 'h1',
    type: 'XHR',
    request: { method: 'GET', url: `https://app.test/api/items?${['token=tok-1', 'page=2'].join('&')}`, headers: { authorization: 'Bearer t' } },
    wallTime: 1_700_000_000,
    // CDP 的 timestamp 是单调秒：耗时必须用它算（wallTime 是墙上时钟，拿它减本地时钟会得 0）。
    timestamp: 1_000,
  }, 1_000);
  N.applyEvent(store, tabId, 'Network.responseReceived', {
    requestId: 'h1',
    type: 'XHR',
    response: {
      status: 200,
      statusText: 'OK',
      mimeType: 'application/json',
      headers: { 'content-type': 'application/json' },
      timing: { requestTime: 10, dnsStart: 0, dnsEnd: 1, connectStart: 1, connectEnd: 2, sendStart: 2, sendEnd: 2.5, receiveHeadersEnd: 30 },
    },
  }, 1_030);
  N.applyEvent(store, tabId, 'Network.loadingFinished', { requestId: 'h1', encodedDataLength: 2048, timestamp: 1_000.048 }, 1_048);

  const har = N.buildHar(N.tabState(store, tabId)!.entries, { version: '9.9.9', pageUrl: 'https://app.test/' });
  assert.equal(har.log.version, '1.2');
  assert.equal(har.log.creator.name, 'pi-bot browser extension');
  assert.equal(har.log.creator.version, '9.9.9');
  assert.equal(har.log.entries.length, 1);
  const entry = har.log.entries[0];
  assert.match(entry.startedDateTime, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(entry.time, 48);
  assert.equal(entry.request.method, 'GET');
  assert.equal(entry.request.httpVersion, 'HTTP/1.1');
  // URL 原样：不猜参数名打码（只有标准敏感头才打码）
  assert.equal(entry.request.url, 'https://app.test/api/items?token=tok-1&page=2');
  assert.deepEqual(entry.request.queryString, [
    { name: 'token', value: 'tok-1' },
    { name: 'page', value: '2' },
  ]);
  assert.deepEqual(entry.request.headers, [{ name: 'authorization', value: '[已隐藏]' }]);
  assert.equal(entry.response.status, 200);
  assert.equal(entry.response.statusText, 'OK');
  assert.equal(entry.response.content.mimeType, 'application/json');
  assert.equal(entry.response.content.size, 2048);
  assert.equal(entry.response.headers[0].value, 'application/json');
  for (const key of ['blocked', 'dns', 'connect', 'send', 'wait', 'receive', 'ssl']) {
    assert.equal(typeof entry.timings[key], 'number', `timings.${key} 必须是数字`);
  }
  // 能原样序列化成合法 JSON（HAR 文件就是这份东西）
  assert.doesNotThrow(() => JSON.parse(JSON.stringify(har)));
  assert.equal(JSON.stringify(har).includes('Bearer t'), false, 'HAR 里不许出现凭据明文');
});

// ---------------------------------------------------------------- 隔离与生命周期

test('net r19: 抓包数据按 tabId 分桶，A 标签页看不到 B 标签页的记录', () => {
  const store = N.createStore();
  N.applyEvent(store, 101, 'Network.requestWillBeSent', request('a1', 'https://a.test/only-a'), 1_000);
  N.applyEvent(store, 202, 'Network.requestWillBeSent', request('b1', 'https://b.test/only-b'), 1_000);
  const a = N.tabState(store, 101)!;
  const b = N.tabState(store, 202)!;
  assert.equal(a.entries.length, 1);
  assert.equal(b.entries.length, 1);
  assert.equal(N.listEntries(a, {}).items[0].url, 'https://a.test/only-a');
  assert.equal(N.findBySeq(a, 1)!.url, 'https://a.test/only-a');
  assert.equal(N.tabState(store, 303), null, '没记录过的标签页拿不到状态');
});

test('net r19: 10 分钟没有调用才自动停（到点算停、差 1ms 不算），只停空闲的那些', () => {
  const store = N.createStore();
  const a = N.ensureTab(store, 11);
  a.lastUsedAt = 1_000;
  const b = N.ensureTab(store, 22);
  b.lastUsedAt = 700_000;
  assert.equal(N.NET_IDLE_STOP_MS, 10 * 60 * 1000);
  assert.deepEqual(N.idleTabIds(store, 1_000 + N.NET_IDLE_STOP_MS - 1, N.NET_IDLE_STOP_MS), []);
  assert.deepEqual(N.idleTabIds(store, 1_000 + N.NET_IDLE_STOP_MS, N.NET_IDLE_STOP_MS), [11]);
  assert.deepEqual(N.idleTabIds(store, 1_400_000, N.NET_IDLE_STOP_MS), [11, 22]);
});
