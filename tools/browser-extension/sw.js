// pi-bot 浏览器扩展 service worker 入口：只负责按依赖序装配模块与注册监听。
// 拆分说明：原单文件 sw.js 按职责切分为 sw/*.js，模块间只许通过全局函数在调用时协作、禁止循环
// 顶层执行依赖；全部 const/let 状态集中在 sw/state.js 且最先加载。页面内函数必须自包含
// （经 scripting.executeScript 的 func 序列化进页面，不能引用扩展作用域）。纯逻辑在 lib/logic.js。
importScripts('lib/logic.js', 'lib/cursor-motion.js', 'content/collector.js', 'sw/state.js', 'sw/groups.js', 'sw/page-probe.js', 'sw/upload.js', 'sw/cursor.js', 'sw/guard.js', 'sw/runtime.js', 'sw/task.js', 'sw/commands.js', 'sw/connection.js');

if (chrome.commands && chrome.commands.onCommand) {
  chrome.commands.onCommand.addListener((command) => {
    if (command === 'pi-bot-stop') stopCurrentBrowserTask().catch(() => {});
  });
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') return undefined;
  if (msg.type === 'pibext:console' && sender.tab && typeof sender.tab.id === 'number') {
    const key = consoleKey(sender.tab.id);
    chrome.storage.session
      .get(key)
      .then((s) => chrome.storage.session.set({ [key]: L.pushConsoleError(s[key] || [], msg.entry || {}, 50) }))
      .catch(() => {});
    return undefined;
  }
  if (msg.type === 'pibot:status') {
    sendResponse({
      connected: !!ws && ws.readyState === 1,
      connecting: !!ws && ws.readyState === 0,
      assetId: confirmedAssetId || '',
      label: confirmedLabel || '',
      manualDisconnect,
      taskRunning: !!currentTask,
      taskTool: currentTask ? currentTask.tool : '',
    });
    return undefined;
  }
  if (msg.type === 'pibot:connect') {
    manualDisconnect = false;
    ensureConnection();
    sendResponse({ ok: true });
    return undefined;
  }
  if (msg.type === 'pibot:disconnect') {
    manualDisconnect = true;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (ws) {
      const sock = ws;
      ws = null;
      try {
        sock.close();
      } catch {
        // ignore
      }
    }
    sendResponse({ ok: true });
    return undefined;
  }
  if (msg.type === 'pibot:stop') {
    stopCurrentBrowserTask()
      .then((r) => sendResponse({ ok: true, ...r }))
      .catch((e) => sendResponse({ ok: false, error: e && e.message ? e.message : String(e) }));
    return true;
  }
  if (msg.type === 'pibot:takeover') {
    takeoverActiveTab()
      .then((r) => sendResponse({ ok: true, ...r }))
      .catch((e) => sendResponse({ ok: false, error: e && e.message ? e.message : String(e) }));
    return true;
  }
  return undefined;
});

// 网页一键配对：只接受本机平台页（externally_connectable matches 已限定，这里再验 sender.url 与消息结构）。
chrome.runtime.onMessageExternal.addListener((msg, sender, sendResponse) => {
  if (!L.isAllowedPairingOrigin(sender && sender.url)) {
    sendResponse({ ok: false, error: '配对来源不被允许：仅本机平台页（localhost / 127.0.0.1）可发起配对' });
    return;
  }
  // 同浏览器重配凭据：只交给与已存 wsUrl 同端口的平台页，避免其它本地页面读到旧 token。
  if (msg && msg.type === 'pibext:pair-credentials') {
    chrome.storage.local
      .get([LOCAL_WS_URL_KEY, LOCAL_TOKEN_KEY, LOCAL_ASSET_ID_KEY])
      .then((s) => {
        const token = typeof s[LOCAL_TOKEN_KEY] === 'string' ? s[LOCAL_TOKEN_KEY] : '';
        const wsUrl = typeof s[LOCAL_WS_URL_KEY] === 'string' ? s[LOCAL_WS_URL_KEY] : '';
        if (!token || !L.isSameLoopbackOrigin(sender.url, wsUrl)) {
          sendResponse({ ok: true });
          return;
        }
        sendResponse({
          ok: true,
          token,
          assetId: typeof s[LOCAL_ASSET_ID_KEY] === 'string' ? s[LOCAL_ASSET_ID_KEY] : '',
        });
      })
      .catch((e) => sendResponse({ ok: false, error: e && e.message ? e.message : String(e) }));
    return true;
  }
  const checked = L.validatePairMessage(msg);
  if (!checked.ok) {
    sendResponse({ ok: false, error: checked.message });
    return;
  }
  (async () => {
    const next = { [LOCAL_WS_URL_KEY]: checked.wsUrl, [LOCAL_TOKEN_KEY]: checked.token };
    if (checked.assetId) next[LOCAL_ASSET_ID_KEY] = checked.assetId;
    await chrome.storage.local.set(next);
    manualDisconnect = false;
    if (ws) {
      const sock = ws;
      ws = null;
      try {
        sock.close();
      } catch {
        // ignore
      }
    }
    ensureConnection();
    sendResponse({ ok: true });
  })().catch((e) => sendResponse({ ok: false, error: e && e.message ? e.message : String(e) }));
  return true;
});

chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create('pibot:keepalive', { periodInMinutes: 0.5 });
  ensureConnection();
});
chrome.runtime.onStartup.addListener(() => ensureConnection());
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'pibot:keepalive') ensureConnection();
});
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.url) {
    chrome.storage.session.remove(uidmapKey(tabId)).catch(() => {});
  }
});
chrome.tabs.onRemoved.addListener((tabId) => {
  chrome.storage.session
    .remove([uidmapKey(tabId), consoleKey(tabId)])
    .catch(() => {});
  clearWorkTabRecord(null, tabId).catch(() => {});
});

ensureConnection();
