// 调试通道会话（引用计数）：同一标签页只 attach 一次，最后一个使用者释放时才 detach。
// 为什么要有这一层：抓包（sw/net.js）要常驻 attach；点击/填写如果还按老写法「每次 attach→send→detach」，
// 就会把抓包会话顶掉（同一标签页只能挂一个调试器），而且 detach/attach 的竞态会互相报「已被占用」。
// 依赖（调用时）：state（extError）。监听器由 sw.js 统一注册（本文件只提供处理函数）。
// 使用者用 owner 字符串登记（'input' 点击/填写、'net' 抓包），**按次计数**：同一个 owner 取用几次就要释放几次。
// 为什么必须按次：两条并发命令都用 'input' 时，先结束的那条 release 若直接把 owner 划掉，
// 就会把另一条还在用的会话 detach 掉（实测 attach → detach → detach）。

/** 标签页已被别的调试器（开发者工具）占用时的可读错误。 */
const CDP_BUSY_MESSAGE = '该页面已被开发者工具占用，请在同一地址打开新标签页再试。';
const CDP_OWNER_INPUT = 'input';
const CDP_OWNER_NET = 'net';

/** tabId -> { tabId, owners:Map<string, number>, attached:boolean, lock:Promise, lastUsedAt:number } */
const cdpSessions = new Map();
/** 会话消失（tab 关闭、用户开 DevTools、浏览器断连）时的通知钩子：抓包靠它清状态。 */
const cdpDetachHooks = new Set();

function cdpRecord(tabId) {
  let record = cdpSessions.get(tabId);
  if (!record) {
    record = { tabId, owners: new Map(), attached: false, lock: Promise.resolve(), lastUsedAt: Date.now() };
    cdpSessions.set(tabId, record);
  }
  return record;
}

/** 同一标签页的 attach/detach 串行化：并发调用排队，不会两个 attach 撞在一起。 */
function cdpLocked(tabId, task) {
  const record = cdpRecord(tabId);
  const run = record.lock.then(task, task);
  record.lock = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

async function cdpAttachRecord(record) {
  if (record.attached) return;
  if (!chrome.debugger || typeof chrome.debugger.attach !== 'function') {
    throw extError('debugger_unavailable', '当前浏览器不支持调试通道（chrome.debugger），无法抓请求。');
  }
  try {
    await chrome.debugger.attach({ tabId: record.tabId }, '1.3');
  } catch (e) {
    const message = e && e.message ? String(e.message) : String(e);
    if (/another debugger is already attached/i.test(message)) throw extError('debugger_busy', CDP_BUSY_MESSAGE);
    throw extError('debugger_attach_failed', `无法接管调试通道（${message}）。若浏览器弹出调试提示请点允许后重试。`);
  }
  record.attached = true;
  record.lastUsedAt = Date.now();
}

async function cdpDetachRecord(record) {
  record.attached = false;
  try {
    await chrome.debugger.detach({ tabId: record.tabId });
  } catch {
    // 已经断开（tab 没了 / 用户关掉了 DevTools）就当断开成功
  }
}

/** 取用会话：必要时 attach；同一 owner 每次取用都加一次计数（配对的 release 必须一样多）。 */
async function cdpAcquire(tabId, owner) {
  return cdpLocked(tabId, async () => {
    const record = cdpRecord(tabId);
    const held = record.owners.get(owner) || 0;
    if (held > 0) {
      record.owners.set(owner, held + 1);
      record.lastUsedAt = Date.now();
      return;
    }
    await cdpAttachRecord(record);
    record.owners.set(owner, 1);
    record.lastUsedAt = Date.now();
  });
}

/** 释放会话：这个 owner 的次数减到 0、且没有别的 owner，才真正 detach。 */
async function cdpRelease(tabId, owner) {
  return cdpLocked(tabId, async () => {
    const record = cdpSessions.get(tabId);
    if (!record) return;
    const held = record.owners.get(owner) || 0;
    if (held <= 0) return;
    if (held > 1) {
      record.owners.set(owner, held - 1);
      return;
    }
    record.owners.delete(owner);
    if (record.owners.size > 0) return;
    await cdpDetachRecord(record);
    cdpSessions.delete(tabId);
  });
}

/** 一条命令内用完即还的语法糖：抓包常驻期间复用同一个会话，不再 attach/detach。 */
async function cdpWithSession(tabId, owner, task) {
  await cdpAcquire(tabId, owner);
  try {
    return await task();
  } finally {
    await cdpRelease(tabId, owner).catch(() => {});
  }
}

async function cdpSend(tabId, method, params) {
  const record = cdpSessions.get(tabId);
  if (!record || !record.attached) {
    throw extError('debugger_not_attached', '调试通道还没连上这个标签页（先调用 browser_network 开始记录，或重试一次）。');
  }
  record.lastUsedAt = Date.now();
  try {
    return await chrome.debugger.sendCommand({ tabId }, method, params || {});
  } catch (e) {
    const message = e && e.message ? String(e.message) : String(e);
    if (/not attached/i.test(message)) {
      cdpHandleDetach({ tabId }, 'not_attached');
      throw extError('debugger_detached', '调试通道已断开（页面可能已关闭或打开了开发者工具），请重试。');
    }
    throw extError('debugger_command_failed', `${method} 失败：${message}`);
  }
}

function cdpIsAttached(tabId) {
  const record = cdpSessions.get(tabId);
  return !!(record && record.attached);
}

/** 强制断开（急停用）：不管还有几个使用者。 */
async function cdpForceDetach(tabId) {
  return cdpLocked(tabId, async () => {
    const record = cdpSessions.get(tabId);
    if (!record) return;
    record.owners.clear();
    await cdpDetachRecord(record);
    cdpSessions.delete(tabId);
  });
}

/** tab 关闭：chrome 自己会断，这里只清本地状态并通知钩子。 */
function cdpForgetTab(tabId) {
  const record = cdpSessions.get(tabId);
  if (record) {
    record.attached = false;
    record.owners.clear();
    cdpSessions.delete(tabId);
  }
  cdpNotifyDetach(tabId, 'tab_closed');
}

function cdpNotifyDetach(tabId, reason) {
  for (const hook of cdpDetachHooks) {
    try {
      hook(tabId, reason || '');
    } catch {
      // 钩子自己的错不许把调试事件流打挂
    }
  }
}

/** 注册会话消失钩子（抓包模块用），返回取消函数。 */
function onCdpDetach(handler) {
  cdpDetachHooks.add(handler);
  return () => cdpDetachHooks.delete(handler);
}

/** chrome.debugger.onDetach 的处理函数（监听器在 sw.js 注册）。 */
function cdpHandleDetach(source, reason) {
  const tabId = source && typeof source.tabId === 'number' ? source.tabId : null;
  if (tabId == null) return;
  const record = cdpSessions.get(tabId);
  if (record) {
    record.attached = false;
    record.owners.clear();
    cdpSessions.delete(tabId);
  }
  cdpNotifyDetach(tabId, reason || 'detached');
}

/** chrome.debugger.onEvent 的处理函数（监听器在 sw.js 注册）。 */
function cdpForwardEvent(source, method, params) {
  if (!source || typeof source.tabId !== 'number') return;
  netHandleCdpEvent(source.tabId, method, params);
}

// oxlint：以下符号由 sw.js 经 importScripts 引入的其它模块（或注入页面的调用方）跨文件使用，
// 单文件分析看不到引用；这里显式引用一次，仅为消除 no-unused-vars 误报，不改变行为。
void [CDP_OWNER_INPUT, CDP_OWNER_NET, cdpWithSession, cdpSend, cdpIsAttached, cdpForceDetach, cdpForgetTab, onCdpDetach, cdpForwardEvent];
