// // 页面执行通道：runInPage 注入、debugger attach/detach、鼠标/文本派发、变化等待、帧枚举与 content 消息。
// 依赖（调用时）：state（任务引用经 throwIfCancelled）、logic（文件守卫结果构造）。

async function listTabFrames(tabId, fallbackUrl) {
  try {
    const frames = await chrome.webNavigation.getAllFrames({ tabId });
    if (Array.isArray(frames) && frames.length) {
      return frames
        .filter((f) => f && typeof f.frameId === 'number')
        .sort((a, b) => a.frameId - b.frameId)
        .map((f) => ({ frameId: f.frameId, url: typeof f.url === 'string' ? f.url : '' }));
    }
  } catch {
    // webNavigation 不可用时退回主框架单帧
  }
  return [{ frameId: 0, url: fallbackUrl || '' }];
}

async function requestContentSnapshot(tabId, frameId, opts) {
  const message = { type: 'pibext:snapshot-request', opts: opts || {} };
  const options = typeof frameId === 'number' ? { frameId } : undefined;
  const replyP = chrome.tabs.sendMessage(tabId, message, options);
  const timeoutP = new Promise((resolve) => setTimeout(() => resolve(null), 4000));
  const reply = await Promise.race([Promise.resolve(replyP).catch(() => null), timeoutP]);
  if (!reply || !Array.isArray(reply.elements)) return null;
  return reply;
}

async function sendFrameMessage(tabId, frameId, message, timeoutMs) {
  const options = typeof frameId === 'number' ? { frameId } : undefined;
  const replyP = chrome.tabs.sendMessage(tabId, message, options);
  const timeoutP = new Promise((resolve) => setTimeout(() => resolve(null), timeoutMs || 1500));
  return Promise.race([Promise.resolve(replyP).catch(() => null), timeoutP]);
}

async function runInPage(tabId, func, arg, frameId) {
  if (currentTask) {
    if (!currentTask.tabId) currentTask.tabId = tabId;
    if (typeof frameId === 'number') currentTask.frameId = frameId;
  }
  let results;
  try {
    const target = typeof frameId === 'number' ? { tabId, frameIds: [frameId] } : { tabId };
    results = await chrome.scripting.executeScript({ target, func, args: [arg] });
  } catch (e) {
    throw extError('script_failed', `页面脚本执行失败（${e && e.message ? e.message : String(e)}）：该页面可能不允许扩展脚本注入（如浏览器商店页）。`);
  }
  const injected = results && results[0];
  if (injected && injected.exceptionDetails) {
    const d = injected.exceptionDetails;
    const msg = (d.exception && (d.exception.description || d.exception.value)) || d.text || 'unknown';
    throw extError('script_failed', `页面脚本执行异常：${String(msg).slice(0, 300)}`);
  }
  return injected ? injected.result : undefined;
}

// uid 映射（pibot:uidmap:<tabId>）的读写全在 sw/state.js：写与删都必须和世代决策待在同一个
// storage 写队列里（persistUidMap），别的模块裸 set/remove 会丢更新。这里只用到读。

async function getLocator(tabId, uid) {
  if (!uid) throw extError('missing_uid', 'uid 必填：先取快照拿到元素 uid 再操作。');
  const stored = await readUidMapRecord(tabId);
  const verdict = L.classifyUidLookup(stored, uid);
  if (verdict.ok) return verdict.locator;
  // uid 带世代号：世代对不上说明是上一版快照，明确说过期，不静默落到别的元素。
  if (verdict.code === 'stale_generation') {
    throw extError('stale_generation', `页面已更新，uid ${uid} 来自上一版快照，请重新取快照后再操作。`);
  }
  throw extError('stale_uid', `uid ${uid} 已失效或不存在（页面可能已导航），请重新取快照。`);
}

// 调试图会话（sw/cdp.js 引用计数）：同一个标签页只 attach 一次，最后一个使用者释放时才 detach。
// 这样抓包常驻 attach 期间，点击/填写/截图只是复用同一个会话，不再反复 attach/detach。
async function attachDebugger(tabId) {
  await cdpAcquire(tabId, CDP_OWNER_INPUT);
}

async function detachDebugger(tabId) {
  await cdpRelease(tabId, CDP_OWNER_INPUT);
}

async function dispatchClick(tabId, x, y) {
  await attachDebugger(tabId);
  try {
    await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', {
      type: 'mousePressed', x, y, button: 'left', clickCount: 1,
    });
    await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', {
      type: 'mouseReleased', x, y, button: 'left', clickCount: 1,
    });
  } finally {
    await detachDebugger(tabId);
  }
}

async function insertText(tabId, text) {
  await attachDebugger(tabId);
  try {
    await chrome.debugger.sendCommand({ tabId }, 'Input.insertText', { text });
  } finally {
    await detachDebugger(tabId);
  }
}

async function waitForChange(tabId, before, timeoutMs, frameId) {
  const deadline = Date.now() + (timeoutMs || 2000);
  let last = before;
  for (;;) {
    throwIfCancelled(currentTask);
    try {
      last = await runInPage(tabId, pibextSummaryPage, null, frameId);
    } catch {
      break;
    }
    if (!last) break;
    if (last.url !== before.url || last.snippet !== before.snippet || last.textLength !== before.textLength) break;
    if (Date.now() >= deadline) break;
    await sleepCancellable(120);
  }
  return last || before;
}

// oxlint：以下符号由 sw.js 经 importScripts 引入的其它模块（或注入页面的调用方）跨文件使用，
// 单文件分析看不到引用；这里显式引用一次，仅为消除 no-unused-vars 误报，不改变行为。
void [listTabFrames, requestContentSnapshot, sendFrameMessage, getLocator, dispatchClick, insertText, waitForChange];
