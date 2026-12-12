// 网络抓包的纯逻辑（无 chrome.* 依赖）：CDP Network 事件 → 每标签页环形缓冲、过滤、脱敏、HAR 1.2 组装。
// service worker（sw/net.js）与 node 单测共用同一份；测试用 vm 取 globalThis.BrowserExtNet。
// 设计口径：
//   - 缓冲按 tabId 分桶（store.tabs），跨标签页互不可见；
//   - 条目在请求开始时就进环形缓冲并分配单调递增 seq，完成事件原地补齐，因此 `since` 增量是「大于这个序号」；
//   - 请求/响应头存**原样**（只活在浏览器内存的环形缓冲里，不落盘），输出层按平台开关
//     `browser.revealSensitive` 决定打不打码：关着（默认）时列表 / 详情 / HAR 里敏感头与 URL 敏感 query 一律显示
//     `[已隐藏]`，打开时原样返回并明说「这是明文」；
//   - 响应/请求体不入库（只在 detail 里惰性向 CDP 要），HAR 只带 metadata。
(function (global) {
  'use strict';

  /** 每标签页保留最近多少条请求（环形缓冲上限）。 */
  const NET_RING_CAPACITY = 500;
  /** 单次 detail 默认返回多少字符的响应体；超出时明说截断与总长度。 */
  const NET_BODY_LIMIT = 64 * 1024;
  /** 列表默认/上限条数。 */
  const NET_LIST_LIMIT = 20;
  const NET_LIST_LIMIT_MAX = 100;
  /** 多久没有 network 工具调用就自动停抓包并释放调试会话。 */
  const NET_IDLE_STOP_MS = 10 * 60 * 1000;
  /** 脱敏占位：与快照里敏感字段的占位同字。 */
  const NET_REDACTED = '[已隐藏]';
  /** 请求/响应头里一律脱敏的头名（不区分大小写）。 */
  const NET_SENSITIVE_HEADERS = new Set([
    'authorization',
    'proxy-authorization',
    'cookie',
    'set-cookie',
    'x-api-key',
    'x-auth-token',
    'x-access-token',
    'x-csrf-token',
    'x-xsrf-token',
    'x-amz-security-token',
  ]);
  /** URL query 里一律脱敏的参数名（不区分大小写）。 */
  const NET_SENSITIVE_QUERY_KEYS = new Set([
    'token',
    'access_token',
    'refresh_token',
    'id_token',
    'api_key',
    'apikey',
    'password',
    'passwd',
    'pwd',
    'sign',
    'signature',
    'secret',
    'client_secret',
    'sessionid',
    'session_id',
    'ticket',
  ]);
  /** CDP resourceType → 工具里用的类型名。 */
  const RESOURCE_TYPE_ALIASES = {
    document: 'document',
    stylesheet: 'stylesheet',
    image: 'image',
    media: 'media',
    font: 'font',
    script: 'script',
    texttrack: 'texttrack',
    xhr: 'xhr',
    fetch: 'fetch',
    prefetch: 'other',
    eventsource: 'eventsource',
    websocket: 'websocket',
    ws: 'websocket',
    manifest: 'manifest',
    other: 'other',
  };
  /** 状态码过滤条件的说明书（报错文案用同一份）。 */
  const NET_STATUS_SPEC_HELP = '200、2xx、>=400、400-499 这类写法';

  function normalizeType(type) {
    const key = String(type == null ? '' : type).trim().toLowerCase();
    if (!key) return 'other';
    return RESOURCE_TYPE_ALIASES[key] || key;
  }

  function safeDecode(text) {
    try {
      return decodeURIComponent(String(text).replace(/\+/g, ' '));
    } catch {
      return String(text);
    }
  }

  function isSensitiveHeaderName(name) {
    return NET_SENSITIVE_HEADERS.has(String(name == null ? '' : name).trim().toLowerCase());
  }

  function isSensitiveQueryKey(key) {
    return NET_SENSITIVE_QUERY_KEYS.has(String(key == null ? '' : key).trim().toLowerCase());
  }

  /**
   * 头归一成 `[{name, value}]`：名字与顺序（含同名多值，例如多条 Set-Cookie）保留。
   *
   * `mask` 决定敏感头的值怎么处理：
   *   - `true`（默认，输出层用）：值换成占位 —— 平台开关关着时看到的就是这个；
   *   - `false`（入库用）：原样保留。原始头只活在浏览器内存的环形缓冲里（不落盘、不跨标签页），
   *     要不要打码由输出层按平台开关（`browser.revealSensitive`）在**每次取数时**决定。
   *
   * 既接受 CDP 的对象形态（`{ 'content-type': '...' }`），也接受数组形态（`[{name, value}]`）。
   */
  function headerRows(headers, mask) {
    const redact = mask !== false;
    const rows = [];
    const push = (name, value) => {
      const values = Array.isArray(value) ? value : [value];
      const sensitive = redact && isSensitiveHeaderName(name);
      for (const v of values) {
        const text = String(v == null ? '' : v);
        // 同名多值在 CDP 里可能被拼成一行（Set-Cookie 之间用 \n 分隔）：拆成多条，
        // 脱敏后仍能看出「有几条 Cookie」，不会把两条并成一条。
        const parts = text.indexOf('\n') >= 0 ? text.split(/\r?\n/) : [text];
        for (const part of parts) {
          if (part === '' && parts.length > 1) continue;
          rows.push({ name: String(name == null ? '' : name), value: sensitive ? NET_REDACTED : part });
        }
      }
    };
    if (Array.isArray(headers)) {
      for (const header of headers) {
        if (!header || typeof header !== 'object') continue;
        push(header.name, header.value);
      }
      return rows;
    }
    if (headers && typeof headers === 'object') {
      for (const key of Object.keys(headers)) push(key, headers[key]);
    }
    return rows;
  }

  /** 打码版（默认）：输出层没打开开关时用它。 */
  function redactHeaders(headers) {
    return headerRows(headers, true);
  }

  /** 原样版：只给缓冲入库用（见 headerRows 的说明）。 */
  function rawHeaders(headers) {
    return headerRows(headers, false);
  }

  /** 把已归一的头行打码（缓冲里存的是原样，输出时按开关决定要不要过这一步）。 */
  function maskHeaderRows(rows) {
    return headerRows(Array.isArray(rows) ? rows : [], true);
  }

  /** URL 里敏感 query 参数的值换成占位（参数名与其余部分原样保留）。 */
  function redactUrl(rawUrl) {
    const text = String(rawUrl == null ? '' : rawUrl);
    const qIndex = text.indexOf('?');
    if (qIndex < 0) return text;
    const hashIndex = text.indexOf('#', qIndex);
    const head = text.slice(0, qIndex);
    const query = text.slice(qIndex + 1, hashIndex < 0 ? text.length : hashIndex);
    const tail = hashIndex < 0 ? '' : text.slice(hashIndex);
    if (!query) return text;
    const parts = query.split('&').map((pair) => {
      const eq = pair.indexOf('=');
      if (eq < 0) return pair;
      const key = pair.slice(0, eq);
      return isSensitiveQueryKey(safeDecode(key)) ? `${key}=${NET_REDACTED}` : pair;
    });
    return `${head}?${parts.join('&')}${tail}`;
  }

  /** URL 的 query 拆成 HAR 的 queryString 形态（默认敏感参数值脱敏；`reveal` 为 true 时原样）。 */
  function parseQueryString(rawUrl, reveal) {
    const text = String(rawUrl == null ? '' : rawUrl);
    const qIndex = text.indexOf('?');
    if (qIndex < 0) return [];
    const hashIndex = text.indexOf('#', qIndex);
    const query = text.slice(qIndex + 1, hashIndex < 0 ? text.length : hashIndex);
    if (!query) return [];
    const rows = [];
    for (const pair of query.split('&')) {
      if (!pair) continue;
      const eq = pair.indexOf('=');
      const name = safeDecode(eq < 0 ? pair : pair.slice(0, eq));
      const value = eq < 0 ? '' : safeDecode(pair.slice(eq + 1));
      rows.push({ name, value: !reveal && isSensitiveQueryKey(name) ? NET_REDACTED : value });
    }
    return rows;
  }

  /** 状态码过滤条件：200 / 2xx / >=400 / <=299 / 400-499。空值返回 null，看不懂返回 {invalid:true}。 */
  function parseStatusSpec(spec) {
    const text = String(spec == null ? '' : spec).trim().toLowerCase().replace(/\s+/g, '');
    if (!text) return null;
    let m = /^(\d{3})$/.exec(text);
    if (m) return { min: Number(m[1]), max: Number(m[1]) };
    m = /^([1-5])xx$/.exec(text);
    if (m) return { min: Number(m[1]) * 100, max: Number(m[1]) * 100 + 99 };
    m = /^(>=|<=|>|<)(\d{3})$/.exec(text);
    if (m) {
      const n = Number(m[2]);
      if (m[1] === '>=') return { min: n, max: 999 };
      if (m[1] === '<=') return { min: 0, max: n };
      if (m[1] === '>') return { min: n + 1, max: 999 };
      return { min: 0, max: n - 1 };
    }
    m = /^(\d{3})-(\d{3})$/.exec(text);
    if (m) {
      const a = Number(m[1]);
      const b = Number(m[2]);
      return { min: Math.min(a, b), max: Math.max(a, b) };
    }
    return { invalid: true };
  }

  /** 一条记录是否命中过滤条件（url 子串 / method / status 区间 / 类型，全部给定时取交集）。 */
  function matchFilter(entry, filter) {
    if (!filter) return true;
    if (filter.url) {
      const needle = String(filter.url).toLowerCase();
      if (String(entry.url || '').toLowerCase().indexOf(needle) < 0) return false;
    }
    if (filter.method) {
      if (String(entry.method || '').toUpperCase() !== String(filter.method).toUpperCase()) return false;
    }
    if (filter.type) {
      const want = normalizeType(filter.type);
      if (want !== 'all' && normalizeType(entry.type) !== want) return false;
    }
    const range = parseStatusSpec(filter.status);
    if (range && !range.invalid) {
      const status = typeof entry.status === 'number' ? entry.status : 0;
      if (!(status >= range.min && status <= range.max)) return false;
    }
    return true;
  }

  /** 把工具参数里的 filter 归一成 {url?, method?, status?, type?}（空值/空对象返回 null）。 */
  function normalizeFilter(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const filter = {};
    if (typeof raw.url === 'string' && raw.url.trim()) filter.url = raw.url.trim();
    if (typeof raw.method === 'string' && raw.method.trim()) filter.method = raw.method.trim().toUpperCase();
    if (typeof raw.status === 'number' && Number.isFinite(raw.status)) filter.status = String(Math.floor(raw.status));
    else if (typeof raw.status === 'string' && raw.status.trim()) filter.status = raw.status.trim();
    if (typeof raw.type === 'string' && raw.type.trim()) filter.type = raw.type.trim();
    return Object.keys(filter).length ? filter : null;
  }

  /** 过滤条件自检：状态码写法看不懂时给可读错误（由命令层抛）。 */
  function validateFilter(filter) {
    if (!filter) return null;
    const range = parseStatusSpec(filter.status);
    if (range && range.invalid) return `状态码过滤条件看不懂：${filter.status}（支持 ${NET_STATUS_SPEC_HELP}）`;
    if (filter.type && Object.prototype.hasOwnProperty.call(filter, 'type')) {
      const want = normalizeType(filter.type);
      if (want !== 'all' && RESOURCE_TYPE_ALIASES[want] !== want) {
        return `类型过滤条件看不懂：${filter.type}（支持 xhr/fetch/document/script/stylesheet/image/font/media/websocket/other）`;
      }
    }
    return null;
  }

  /** CDP 的 response.timing（相对 requestTime 的毫秒数）→ 可读时序；缺项给 null。 */
  function timingFromCdp(timing) {
    if (!timing || typeof timing !== 'object') return null;
    const span = (start, end) => {
      const a = timing[start];
      const b = timing[end];
      if (typeof a !== 'number' || typeof b !== 'number' || a < 0 || b < 0) return null;
      return Math.max(0, Math.round(b - a));
    };
    return {
      queued: typeof timing.dnsStart === 'number' && timing.dnsStart >= 0 ? Math.round(timing.dnsStart) : 0,
      dns: span('dnsStart', 'dnsEnd'),
      connect: span('connectStart', 'connectEnd'),
      ssl: span('sslStart', 'sslEnd'),
      send: span('sendStart', 'sendEnd'),
      ttfb: typeof timing.receiveHeadersEnd === 'number' ? Math.max(0, Math.round(timing.receiveHeadersEnd)) : null,
    };
  }

  /** 环形缓冲：按 tabId 分桶。跨标签页隔离靠这张表——查 A 的桶拿不到 B 的记录。 */
  function createStore() {
    return { tabs: new Map() };
  }

  function ensureTab(store, tabId) {
    let state = store.tabs.get(tabId);
    if (!state) {
      state = {
        tabId,
        seq: 0,
        totalSeen: 0,
        entries: [],
        active: new Map(),
        extra: new Map(),
        startedAt: Date.now(),
        lastUsedAt: Date.now(),
      };
      store.tabs.set(tabId, state);
    }
    return state;
  }

  function tabState(store, tabId) {
    return store.tabs.get(tabId) || null;
  }

  function dropTab(store, tabId) {
    return store.tabs.delete(tabId);
  }

  /** 新条目进环形缓冲：分配 seq、超上限从最旧开始淘汰。返回条目本身（后续事件原地补齐）。 */
  function beginEntry(state, fields) {
    state.seq += 1;
    state.totalSeen += 1;
    const entry = { seq: state.seq };
    for (const key of Object.keys(fields)) entry[key] = fields[key];
    state.entries.push(entry);
    while (state.entries.length > NET_RING_CAPACITY) state.entries.shift();
    return entry;
  }

  /** 距离上次 network 工具调用超过 idleMs 的标签页（调用方负责停抓包与释放会话）。 */
  function idleTabIds(store, now, idleMs) {
    const cut = (typeof now === 'number' ? now : Date.now()) - (idleMs == null ? NET_IDLE_STOP_MS : idleMs);
    const idle = [];
    for (const [tabId, state] of store.tabs) {
      if (state.lastUsedAt <= cut) idle.push(tabId);
    }
    return idle;
  }

  /**
   * 把一条 CDP `Network.*` 事件并进该标签页的缓冲，返回受影响的条目（不建条目的事件返回 null）。
   * 只处理请求级事件：握手/响应/完成/失败/重定向/WebSocket 握手与帧计数。
   */
  function applyEvent(store, tabId, method, params, now) {
    const state = ensureTab(store, tabId);
    const at = typeof now === 'number' ? now : Date.now();
    const p = params || {};
    const requestId = typeof p.requestId === 'string' ? p.requestId : '';
    if (!requestId) return null;

    if (method === 'Network.requestWillBeSent') {
      const request = p.request || {};
      const previous = state.active.get(requestId);
      // WebSocket 握手：Chrome 可能先发 webSocketCreated 再发这条，不新建条目，只补齐方法与头。
      if (previous && previous.ws) {
        previous.method = String(request.method || previous.method || 'GET').toUpperCase();
        if (!previous.requestHeaders.length) previous.requestHeaders = rawHeaders(request.headers);
        previous.url = previous.url || String(request.url || '');
        return previous;
      }
      if (previous) {
        // 重定向：同一个 requestId 复用到下一跳，先把上一跳结清（状态码在 redirectResponse 里）。
        const redirect = p.redirectResponse || null;
        previous.status = redirect && typeof redirect.status === 'number' ? redirect.status : previous.status;
        previous.statusText = redirect && redirect.statusText ? String(redirect.statusText) : previous.statusText;
        previous.mimeType = redirect && redirect.mimeType ? String(redirect.mimeType) : previous.mimeType;
        if (redirect) previous.responseHeaders = rawHeaders(redirect.headers);
        previous.endedAt = at;
        previous.durationMs = eventDuration(previous, p, at);
        previous.redirectUrl = request.url ? String(request.url) : '';
        state.active.delete(requestId);
      }
      const extra = state.extra.get(requestId) || null;
      const startedAt = typeof p.wallTime === 'number' ? Math.round(p.wallTime * 1000) : at;
      // CDP 的 timestamp 是单调秒；wallTime 是墙上时钟。耗时只能用前者算，否则跨源比较会得到 0。
      const startedMono = typeof p.timestamp === 'number' ? p.timestamp * 1000 : at;
      const entry = beginEntry(state, {
        requestId,
        method: String(request.method || 'GET').toUpperCase(),
        url: String(request.url || ''),
        type: normalizeType(p.type),
        resourceType: String(p.type || ''),
        startedAt,
        startedMono,
        endedAt: null,
        durationMs: null,
        status: 0,
        statusText: '',
        mimeType: '',
        requestHeaders: extra && extra.requestHeaders ? extra.requestHeaders : rawHeaders(request.headers),
        responseHeaders: [],
        hasPostData: request.hasPostData === true,
        postDataSize: typeof request.postData === 'string' ? request.postData.length : null,
        fromCache: false,
        encodedDataLength: null,
        remoteIPAddress: '',
        protocol: '',
        failed: '',
        redirectUrl: '',
        timing: null,
        ws: false,
        framesSent: 0,
        framesReceived: 0,
      });
      state.active.set(requestId, entry);
      if (extra) state.extra.delete(requestId);
      return entry;
    }

    if (method === 'Network.requestWillBeSentExtraInfo') {
      const headers = rawHeaders(p.headers);
      const entry = state.active.get(requestId);
      if (entry) {
        if (headers.length) entry.requestHeaders = headers;
        return entry;
      }
      const extra = state.extra.get(requestId) || {};
      extra.requestHeaders = headers;
      rememberExtra(state, requestId, extra);
      return null;
    }

    if (method === 'Network.responseReceivedExtraInfo') {
      const headers = rawHeaders(p.headers);
      const entry = state.active.get(requestId);
      if (entry) {
        if (headers.length) entry.responseHeaders = headers;
        if (!entry.status && typeof p.statusCode === 'number') entry.status = p.statusCode;
        return entry;
      }
      const extra = state.extra.get(requestId) || {};
      extra.responseHeaders = headers;
      if (typeof p.statusCode === 'number') extra.statusCode = p.statusCode;
      rememberExtra(state, requestId, extra);
      return null;
    }

    if (method === 'Network.responseReceived') {
      const entry = state.active.get(requestId);
      if (!entry) return null;
      const response = p.response || {};
      const extra = state.extra.get(requestId) || null;
      // 响应头的可信来源优先级：ExtraInfo（浏览器原始头，含 Set-Cookie）> 已经先到的 ExtraInfo 头 > responseReceived 的头。
      const headers =
        (extra && extra.responseHeaders && extra.responseHeaders.length ? extra.responseHeaders : null) ||
        (entry.responseHeaders && entry.responseHeaders.length ? entry.responseHeaders : null) ||
        rawHeaders(response.headers);
      entry.status = typeof response.status === 'number' ? response.status : entry.status || (extra && extra.statusCode) || 0;
      entry.statusText = String(response.statusText || '');
      entry.mimeType = String(response.mimeType || '');
      entry.responseHeaders = headers;
      entry.fromCache = response.fromDiskCache === true || response.fromPrefetchCache === true;
      entry.remoteIPAddress = String(response.remoteIPAddress || '');
      entry.protocol = String(response.protocol || '');
      entry.timing = timingFromCdp(response.timing);
      entry.resourceType = String(p.type || entry.resourceType || '');
      entry.type = normalizeType(p.type || entry.type);
      if (extra) state.extra.delete(requestId);
      return entry;
    }

    if (method === 'Network.loadingFinished') {
      const entry = state.active.get(requestId);
      if (!entry) return null;
      state.active.delete(requestId);
      entry.endedAt = at;
      entry.durationMs = eventDuration(entry, p, at);
      if (typeof p.encodedDataLength === 'number') entry.encodedDataLength = Math.round(p.encodedDataLength);
      return entry;
    }

    if (method === 'Network.loadingFailed') {
      const entry = state.active.get(requestId);
      if (!entry) return null;
      state.active.delete(requestId);
      entry.endedAt = at;
      entry.durationMs = eventDuration(entry, p, at);
      const reason = String(p.errorText || p.blockedReason || '加载失败');
      entry.failed = p.canceled === true ? `${reason}（已取消）` : reason;
      return entry;
    }

    if (method === 'Network.webSocketCreated') {
      const existing = state.active.get(requestId);
      if (existing) {
        existing.ws = true;
        existing.type = 'websocket';
        existing.url = existing.url || String(p.url || '');
        return existing;
      }
      const entry = beginEntry(state, {
        requestId,
        method: 'GET',
        url: String(p.url || ''),
        type: 'websocket',
        resourceType: 'WebSocket',
        startedAt: at,
        startedMono: at,
        endedAt: null,
        durationMs: null,
        status: 0,
        statusText: '',
        mimeType: 'websocket',
        requestHeaders: [],
        responseHeaders: [],
        hasPostData: false,
        postDataSize: null,
        fromCache: false,
        encodedDataLength: null,
        remoteIPAddress: '',
        protocol: '',
        failed: '',
        redirectUrl: '',
        timing: null,
        ws: true,
        framesSent: 0,
        framesReceived: 0,
      });
      state.active.set(requestId, entry);
      return entry;
    }

    if (method === 'Network.webSocketWillSendHandshakeRequest') {
      const entry = state.active.get(requestId);
      if (!entry) return null;
      const request = p.request || {};
      entry.method = String(request.method || 'GET').toUpperCase();
      entry.url = entry.url || String(request.url || '');
      const headers = rawHeaders(request.headers);
      if (headers.length) entry.requestHeaders = headers;
      if (typeof p.wallTime === 'number') entry.startedAt = Math.round(p.wallTime * 1000);
      if (typeof p.timestamp === 'number') entry.startedMono = p.timestamp * 1000;
      return entry;
    }

    if (method === 'Network.webSocketHandshakeResponseReceived') {
      const entry = state.active.get(requestId);
      if (!entry) return null;
      const response = p.response || {};
      if (typeof response.status === 'number') entry.status = response.status;
      entry.statusText = String(response.statusText || '');
      const headers = rawHeaders(response.headers);
      if (headers.length) entry.responseHeaders = headers;
      return entry;
    }

    // 帧只计数，不存内容（WebSocket 帧可能是协议数据，体积也不可控）。
    if (method === 'Network.webSocketFrameSent' || method === 'Network.webSocketFrameReceived') {
      const entry = state.active.get(requestId);
      if (!entry) return null;
      if (method === 'Network.webSocketFrameSent') entry.framesSent += 1;
      else entry.framesReceived += 1;
      return entry;
    }

    if (method === 'Network.webSocketClosed') {
      const entry = state.active.get(requestId);
      if (!entry) return null;
      state.active.delete(requestId);
      entry.endedAt = at;
      entry.durationMs = eventDuration(entry, p, at);
      return entry;
    }

    return null;
  }

  /** 结束事件 → 耗时毫秒：优先用 CDP 单调 timestamp 的差，缺了才退回本地时钟。 */
  function eventDuration(entry, params, at) {
    const startMono = typeof entry.startedMono === 'number' ? entry.startedMono : null;
    const endMono = params && typeof params.timestamp === 'number' ? params.timestamp * 1000 : at;
    if (startMono == null) return 0;
    return Math.max(0, Math.round(endMono - startMono));
  }

  function rememberExtra(state, requestId, extra) {
    state.extra.set(requestId, extra);
    while (state.extra.size > 200) {
      const oldest = state.extra.keys().next();
      if (oldest.done) break;
      state.extra.delete(oldest.value);
    }
  }

  /** 列表：只给 since 之后、命中过滤条件的记录，取最新 limit 条。 */
  function listEntries(state, options) {
    const opts = options || {};
    const since = typeof opts.since === 'number' && opts.since > 0 ? Math.floor(opts.since) : 0;
    const limitRaw = typeof opts.limit === 'number' && opts.limit > 0 ? Math.floor(opts.limit) : NET_LIST_LIMIT;
    const limit = Math.min(limitRaw, NET_LIST_LIMIT_MAX);
    const matched = [];
    for (const entry of state.entries) {
      if (entry.seq <= since) continue;
      if (!matchFilter(entry, opts.filter || null)) continue;
      matched.push(entry);
    }
    const items = matched.length > limit ? matched.slice(matched.length - limit) : matched;
    return {
      matched: matched.length,
      items,
      limited: matched.length > limit,
      newestSeq: state.entries.length ? state.entries[state.entries.length - 1].seq : state.seq,
      capacity: NET_RING_CAPACITY,
      totalSeen: state.totalSeen,
      // 回显本次的过滤条件：平台侧格式化空列表时要区分「还没请求」和「since/filter 过滤掉了」。
      since,
      filter: opts.filter || null,
    };
  }

  /** 按序号找条目（不在缓冲区时 null）。 */
  function findBySeq(state, seq) {
    if (!state) return null;
    for (const entry of state.entries) if (entry.seq === seq) return entry;
    return null;
  }

  /** 响应体截断：返回 {text, truncated, totalLength}。长度按字符数算，超了明说。 */
  function truncateBody(body, limit) {
    const text = String(body == null ? '' : body);
    const cap = typeof limit === 'number' && limit > 0 ? Math.floor(limit) : NET_BODY_LIMIT;
    if (text.length <= cap) return { text, truncated: false, totalLength: text.length };
    return { text: text.slice(0, cap), truncated: true, totalLength: text.length };
  }

  function round1(value) {
    return Math.round(value * 10) / 10;
  }

  function harTime(entry) {
    if (typeof entry.durationMs === 'number') return Math.max(0, round1(entry.durationMs));
    if (entry.startedAt && entry.endedAt) return Math.max(0, round1(entry.endedAt - entry.startedAt));
    return 0;
  }

  /** 一条记录 → HAR 1.2 的 entry（响应/请求体不内嵌：content 里写清怎么取）。
   *  `reveal` 为 true 时 URL / query / 头原样写入（平台开关打开时的预期行为，平台会在落盘结果里提示「含明文凭据」）。
   */
  function harEntry(entry, reveal) {
    const time = harTime(entry);
    const timing = entry.timing || {};
    const wait = typeof timing.ttfb === 'number' ? Math.max(0, round1(timing.ttfb)) : -1;
    const receive = wait >= 0 ? Math.max(0, round1(time - wait)) : -1;
    const num = (value) => (typeof value === 'number' ? Math.max(0, round1(value)) : -1);
    const response = {
      status: typeof entry.status === 'number' ? entry.status : 0,
      statusText: String(entry.statusText || ''),
      httpVersion: String(entry.protocol || 'HTTP/1.1'),
      cookies: [],
      headers: reveal ? entry.responseHeaders || [] : maskHeaderRows(entry.responseHeaders),
      content: {
        size: typeof entry.encodedDataLength === 'number' ? entry.encodedDataLength : 0,
        mimeType: String(entry.mimeType || ''),
        comment: '响应体未内嵌：用 browser_network_detail 按 #序号 查看',
      },
      redirectURL: String(entry.redirectUrl || ''),
      headersSize: -1,
      bodySize: typeof entry.encodedDataLength === 'number' ? entry.encodedDataLength : -1,
    };
    if (entry.failed) response._error = String(entry.failed);
    if (entry.ws) response._webSocket = { framesSent: entry.framesSent || 0, framesReceived: entry.framesReceived || 0 };
    return {
      startedDateTime: new Date(entry.startedAt || Date.now()).toISOString(),
      time,
      request: {
        method: String(entry.method || 'GET'),
        url: reveal ? String(entry.url || '') : redactUrl(entry.url || ''),
        httpVersion: String(entry.protocol || 'HTTP/1.1'),
        cookies: [],
        headers: reveal ? entry.requestHeaders || [] : maskHeaderRows(entry.requestHeaders),
        queryString: parseQueryString(entry.url || '', reveal),
        headersSize: -1,
        bodySize: typeof entry.postDataSize === 'number' ? entry.postDataSize : 0,
      },
      response,
      cache: {},
      timings: {
        blocked: -1,
        dns: num(timing.dns),
        connect: num(timing.connect),
        send: num(timing.send),
        wait,
        receive,
        ssl: num(timing.ssl),
      },
      _seq: entry.seq,
      _resourceType: normalizeType(entry.type),
    };
  }

  /** 缓冲 → HAR 1.2（log.version/creator/entries 齐备，body 不内嵌）。`options.revealSensitive` 打开时头/URL 保留明文。 */
  function buildHar(entries, options) {
    const opts = options || {};
    const reveal = opts.revealSensitive === true;
    const rows = Array.isArray(entries) ? entries : [];
    return {
      log: {
        version: '1.2',
        creator: { name: 'pi-bot browser extension', version: String(opts.version || '1.0') },
        comment: opts.pageUrl ? `导出页面：${reveal ? String(opts.pageUrl) : redactUrl(opts.pageUrl)}` : undefined,
        entries: rows.map((entry) => harEntry(entry, reveal)),
      },
    };
  }

  global.BrowserExtNet = {
    NET_RING_CAPACITY,
    NET_BODY_LIMIT,
    NET_LIST_LIMIT,
    NET_LIST_LIMIT_MAX,
    NET_IDLE_STOP_MS,
    NET_REDACTED,
    NET_SENSITIVE_HEADERS,
    NET_SENSITIVE_QUERY_KEYS,
    NET_STATUS_SPEC_HELP,
    normalizeType,
    redactHeaders,
    rawHeaders,
    maskHeaderRows,
    redactUrl,
    parseQueryString,
    parseStatusSpec,
    matchFilter,
    normalizeFilter,
    validateFilter,
    timingFromCdp,
    createStore,
    ensureTab,
    tabState,
    dropTab,
    beginEntry,
    idleTabIds,
    applyEvent,
    listEntries,
    findBySeq,
    truncateBody,
    harEntry,
    buildHar,
  };
})(globalThis);
