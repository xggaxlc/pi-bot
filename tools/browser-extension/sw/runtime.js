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

async function readUidMapRecord(tabId) {
  const key = uidmapKey(tabId);
  try {
    const stored = (await chrome.storage.session.get(key))[key];
    return stored && typeof stored === 'object' ? stored : null;
  } catch {
    return null;
  }
}

async function writeUidMapRecord(tabId, record) {
  try {
    await chrome.storage.session.set({ [uidmapKey(tabId)]: record });
    return true;
  } catch {
    return false;
  }
}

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

async function attachDebugger(tabId) {
  try {
    await chrome.debugger.attach({ tabId }, '1.3');
  } catch (e) {
    const msg = e && e.message ? e.message : String(e);
    if (!/already attached/i.test(msg)) {
      throw extError('debugger_attach_failed', `无法接管调试通道（${msg}）。若浏览器弹出调试提示请点允许后重试。`);
    }
  }
}

async function detachDebugger(tabId) {
  try {
    await chrome.debugger.detach({ tabId });
  } catch {
    // ignore
  }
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
