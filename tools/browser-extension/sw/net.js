// 网络抓包：CDP `Network.*` 事件 → 每标签页环形缓冲（最近 500 条 metadata），响应体惰性拉取，导出 HAR 1.2。
// 职责边界：只管「什么时候 attach、事件怎么进缓冲、三个只读命令怎么取数」，不碰页面 DOM、不动请求。
// 依赖（调用时）：state（extError）、cdp（引用计数会话）、net-logic（纯逻辑 NETL）、groups（作用域与工作页）。
// 关键约束：
//   - 只读：只用 Network.enable/getResponseBody/getRequestPostData，**绝不**调用
//     Network.getAllCookies / Storage.getCookies，也不装 Fetch 域（不篡改请求）。
//   - 隔离：缓冲按 tabId 分桶；模型传的 tabId 必须属于本对话标签组，否则拒绝。
//   - 生命周期：第一个 network 工具调用隐式开始记录并常驻 attach；tab 关闭或 10 分钟没有 network 调用自动停。

const NETL = globalThis.BrowserExtNet;
const NET_CDP_OWNER = 'net';
/** 每标签页的抓包缓冲（按 tabId 分桶；停抓包时整桶丢掉）。 */
const netStore = NETL ? NETL.createStore() : { tabs: new Map() };
/** 抓包相关命令名：`lastUsedAt` 只在真正的 network 工具调用上刷新（snapshot/click 不算「还在看网络」）。 */
const NET_CMD_NAMES = new Set(['network', 'networkDetail', 'har']);
let netIdleTimer = null;

// ------------------------------------------------------------------ 目标标签页（隔离）

function netTabIdParam(params) {
  if (!params) return null;
  if (typeof params.tabId === 'number' && Number.isFinite(params.tabId)) return Math.floor(params.tabId);
  if (typeof params.tabId === 'string' && params.tabId.trim() !== '' && /^\d+$/.test(params.tabId.trim())) {
    return Number(params.tabId.trim());
  }
  return null;
}

/**
 * 解析抓包要看的标签页：默认本对话的工作页；显式 tabId 必须是本对话标签组里的页。
 * 不做「自动接管活动页」——抓包会常驻 attach，不能因为模型随口点一下就去监听用户自己的页面。
 */
async function netResolveTab(params) {
  const scope = scopeOf(params);
  const explicit = netTabIdParam(params);
  const workTab = await getValidWorkTab(scope);
  if (explicit != null) {
    if (workTab && workTab.id === explicit) return workTab;
    let tab = null;
    try {
      tab = await chrome.tabs.get(explicit);
    } catch {
      tab = null;
    }
    const ownGroup = await getScopeGroupId(scope).catch(() => null);
    if (tab && ownGroup != null && tab.groupId === ownGroup) return tab;
    throw extError('tab_not_in_group', `tabId ${explicit} 不在本对话的标签组里，读不到它的网络记录。`);
  }
  if (workTab) return workTab;
  throw extError('no_work_tab', NO_WORK_TAB_MESSAGE);
}

// ------------------------------------------------------------------ 会话生命周期

function netEnsureIdleTimer() {
  if (netIdleTimer) return;
  netIdleTimer = setInterval(() => {
    netPruneIdle().catch(() => {});
  }, 60 * 1000);
}

/** 开始（或复用）记录：拿会话 → Network.enable → 生命周期事件；返回本次是否新开的。 */
async function netEnsureStarted(tabId) {
  const existing = NETL.tabState(netStore, tabId);
  if (existing && existing.enabled && cdpIsAttached(tabId)) {
    existing.lastUsedAt = Date.now();
    return { started: false };
  }
  const state = NETL.ensureTab(netStore, tabId);
  await cdpAcquire(tabId, NET_CDP_OWNER);
  try {
    await cdpSend(tabId, 'Network.enable', {
      maxTotalBufferSize: 20 * 1024 * 1024,
      maxResourceBufferSize: 5 * 1024 * 1024,
      maxPostDataSize: 64 * 1024,
    });
    // 导航/生命周期事件不影响请求列表，但让「页面还没加载完」这类判断有依据；失败不影响抓包。
    try {
      await cdpSend(tabId, 'Page.setLifecycleEventsEnabled', { enabled: true });
    } catch {
      // Page 域不可用（如特殊页面）不算失败
    }
  } catch (e) {
    NETL.dropTab(netStore, tabId);
    await cdpRelease(tabId, NET_CDP_OWNER).catch(() => {});
    throw e;
  }
  state.enabled = true;
  state.startedAt = state.startedAt || Date.now();
  state.lastUsedAt = Date.now();
  netEnsureIdleTimer();
  return { started: true };
}

/** 停掉某个标签页的抓包并释放会话（幂等）。 */
async function netStop(tabId) {
  const state = NETL.tabState(netStore, tabId);
  NETL.dropTab(netStore, tabId);
  if (state && state.enabled) {
    try {
      await cdpSend(tabId, 'Network.disable', {});
    } catch {
      // 会话已经没了就不用 disable
    }
  }
  await cdpRelease(tabId, NET_CDP_OWNER).catch(() => {});
}

/** 10 分钟没有 network 命令的标签页 → 自动停并释放会话。 */
async function netPruneIdle(now) {
  const idle = NETL.idleTabIds(netStore, typeof now === 'number' ? now : Date.now(), NETL.NET_IDLE_STOP_MS);
  for (const tabId of idle) await netStop(tabId);
  return idle;
}

/** tab 关闭：缓冲与会话都不必再留。 */
function netOnTabRemoved(tabId) {
  NETL.dropTab(netStore, tabId);
  cdpForgetTab(tabId);
}

/** 会话被外部断掉（用户开 DevTools、浏览器断开）：丢掉该页缓冲，下一次 network 调用会重新开始。 */
function netOnCdpDetach(tabId) {
  NETL.dropTab(netStore, tabId);
}

// ------------------------------------------------------------------ CDP 事件

function netHandleCdpEvent(tabId, method, params) {
  if (typeof method !== 'string' || method.indexOf('Network.') !== 0) return;
  if (!NETL.tabState(netStore, tabId)) return; // 没在抓这个标签页
  NETL.applyEvent(netStore, tabId, method, params);
}

// ------------------------------------------------------------------ 输出整形

function netListRow(entry) {
  return {
    seq: entry.seq,
    method: entry.method || 'GET',
    // URL 原样保留：靠猜参数名打码是假防护（门禁只在标准敏感头上）。
    url: String(entry.url || ''),
    status: typeof entry.status === 'number' ? entry.status : 0,
    type: NETL.normalizeType(entry.type),
    mimeType: entry.mimeType || '',
    durationMs: typeof entry.durationMs === 'number' ? entry.durationMs : null,
    failed: entry.failed || '',
    fromCache: entry.fromCache === true,
    ws: entry.ws === true,
    startedAt: entry.startedAt || 0,
  };
}

function netBodyLimit(params) {
  const raw = params && typeof params.bodyLimit === 'number' ? Math.floor(params.bodyLimit) : 0;
  if (!(raw > 0)) return NETL.NET_BODY_LIMIT;
  return Math.min(raw, 512 * 1024);
}

/** base64 的响应体解成文本（二进制内容会出现替换字符，编码如实标在结果里）。 */
function netDecodeBody(body, base64Encoded) {
  const text = String(body == null ? '' : body);
  if (!base64Encoded) return { text, encoding: 'text' };
  try {
    const binary = atob(text);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return { text: new TextDecoder().decode(bytes), encoding: 'base64' };
  } catch {
    return { text, encoding: 'base64' };
  }
}

// ------------------------------------------------------------------ 命令

/**
 * 平台开关 `browser.revealSensitive` 是否打开：每个命令都带下来（平台在每次调用时现读设置）。
 * 它只决定请求/响应头打不打码：不开（默认）时标准敏感头的值显示 `[已隐藏]`，打开时原样返回，
 * 由平台在结果里明说「这是明文」。列表行的 URL/query（netListRow）与 HAR 的 URL 本来就原样，
 * 不随这个开关变 —— 打码只做在头部这一条线上（见 lib/net-logic.js 文件头的设计口径）。
 * 不管哪种，都不碰 cookie 库（见文件头的关键约束）。
 */
function netRevealSensitive(params) {
  return !!(params && params.revealSensitive === true);
}

async function cmdNetwork(params) {
  const tab = await netResolveTab(params);
  const { started } = await netEnsureStarted(tab.id);
  const state = NETL.tabState(netStore, tab.id);
  state.lastUsedAt = Date.now();
  const reveal = netRevealSensitive(params);
  const filter = NETL.normalizeFilter(params.filter);
  const problem = NETL.validateFilter(filter);
  if (problem) throw extError('bad_filter', problem);
  const listed = NETL.listEntries(state, { since: params.since, limit: params.limit, filter });
  return {
    tabId: tab.id,
    url: tab.url || '',
    title: tab.title || '',
    started,
    recording: true,
    total: state.entries.length,
    totalSeen: state.totalSeen,
    capacity: NETL.NET_RING_CAPACITY,
    matched: listed.matched,
    limited: listed.limited,
    newestSeq: listed.newestSeq,
    since: listed.since,
    filter: listed.filter,
    revealSensitive: reveal,
    items: listed.items.map((entry) => netListRow(entry)),
  };
}

async function cmdNetworkDetail(params) {
  const tab = await netResolveTab(params);
  const state = NETL.tabState(netStore, tab.id);
  if (!state || !state.enabled) {
    throw extError(
      'net_not_started',
      '当前标签页还没开始记录网络请求：先调用一次 browser_network（它会自动开始记录），再复现这个请求。',
    );
  }
  const seq = typeof params.seq === 'number' ? Math.floor(params.seq) : Number(params.seq);
  if (!Number.isFinite(seq) || seq <= 0) {
    throw extError('bad_seq', 'seq 必须是正整数：用 browser_network 列表里 # 后面的序号。');
  }
  const entry = NETL.findBySeq(state, seq);
  if (!entry) {
    throw extError(
      'seq_not_found',
      `#${seq} 不在缓冲里：只保留最近 ${NETL.NET_RING_CAPACITY} 条，且序号在本次记录内从 1 递增。`,
    );
  }
  state.lastUsedAt = Date.now();
  const reveal = netRevealSensitive(params);
  const limit = netBodyLimit(params);
  const timing = entry.timing || {};
  const detail = {
    seq: entry.seq,
    method: entry.method || 'GET',
    url: String(entry.url || ''),
    status: typeof entry.status === 'number' ? entry.status : 0,
    statusText: entry.statusText || '',
    type: NETL.normalizeType(entry.type),
    mimeType: entry.mimeType || '',
    startedAt: entry.startedAt || 0,
    durationMs: typeof entry.durationMs === 'number' ? entry.durationMs : null,
    failed: entry.failed || '',
    fromCache: entry.fromCache === true,
    remoteIPAddress: entry.remoteIPAddress || '',
    protocol: entry.protocol || '',
    ws: entry.ws === true,
    framesSent: entry.framesSent || 0,
    framesReceived: entry.framesReceived || 0,
    revealSensitive: reveal,
    requestHeaders: NETL.outputHeaders(entry.requestHeaders, reveal),
    responseHeaders: NETL.outputHeaders(entry.responseHeaders, reveal),
    timing: {
      queued: typeof timing.queued === 'number' ? timing.queued : null,
      dns: typeof timing.dns === 'number' ? timing.dns : null,
      connect: typeof timing.connect === 'number' ? timing.connect : null,
      ssl: typeof timing.ssl === 'number' ? timing.ssl : null,
      send: typeof timing.send === 'number' ? timing.send : null,
      ttfb: typeof timing.ttfb === 'number' ? timing.ttfb : null,
      duration: typeof entry.durationMs === 'number' ? entry.durationMs : null,
    },
    bodyLimit: limit,
    requestBody: null,
    requestBodyError: '',
    requestBodyOmitted: entry.hasPostData !== true,
    responseBody: null,
    responseBodyError: '',
  };

  if (entry.hasPostData === true) {
    try {
      const res = await cdpSend(tab.id, 'Network.getRequestPostData', { requestId: entry.requestId });
      const truncated = NETL.truncateBody(res && res.postData, limit);
      detail.requestBody = { text: truncated.text, truncated: truncated.truncated, totalLength: truncated.totalLength, encoding: 'text' };
    } catch (e) {
      detail.requestBodyError = `请求体拿不到（可能已被浏览器回收）：${e && e.message ? e.message : String(e)}`;
    }
  }

  try {
    const res = await cdpSend(tab.id, 'Network.getResponseBody', { requestId: entry.requestId });
    const decoded = netDecodeBody(res && res.body, !!(res && res.base64Encoded));
    const truncated = NETL.truncateBody(decoded.text, limit);
    detail.responseBody = {
      text: truncated.text,
      truncated: truncated.truncated,
      totalLength: truncated.totalLength,
      encoding: decoded.encoding,
    };
  } catch (e) {
    detail.responseBodyError = `响应体拿不到（请求可能还在进行，或已被浏览器回收）：${e && e.message ? e.message : String(e)}`;
  }
  return detail;
}

async function cmdHar(params) {
  const tab = await netResolveTab(params);
  const state = NETL.tabState(netStore, tab.id);
  if (!state || !state.entries.length) {
    throw extError(
      'net_empty',
      '当前标签页还没有可导出的网络记录：先调用一次 browser_network 开始记录，触发页面请求后再导出。',
    );
  }
  state.lastUsedAt = Date.now();
  const version = chrome.runtime && chrome.runtime.getManifest ? chrome.runtime.getManifest().version : '1.0';
  const reveal = netRevealSensitive(params);
  const har = NETL.buildHar(state.entries, { version, pageUrl: tab.url || '', revealSensitive: reveal });
  return {
    tabId: tab.id,
    url: tab.url || '',
    title: tab.title || '',
    entries: har.log.entries.length,
    revealSensitive: reveal,
    har,
  };
}

onCdpDetach((tabId) => netOnCdpDetach(tabId));

// oxlint：以下符号由 sw.js 经 importScripts 引入的其它模块（或注入页面的调用方）跨文件使用，
// 单文件分析看不到引用；这里显式引用一次，仅为消除 no-unused-vars 误报，不改变行为。
void [NET_CMD_NAMES, netOnTabRemoved, netHandleCdpEvent, cmdNetwork, cmdNetworkDetail, cmdHar];
