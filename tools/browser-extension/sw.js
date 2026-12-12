// pi-bot 浏览器扩展 service worker 入口：只负责按依赖序装配模块与注册监听。
// 拆分说明：原单文件 sw.js 按职责切分为 sw/*.js，模块间只许通过全局函数在调用时协作、禁止循环
// 顶层执行依赖；全部 const/let 状态集中在 sw/state.js 且最先加载。页面内函数必须自包含
// （经 scripting.executeScript 的 func 序列化进页面，不能引用扩展作用域）。纯逻辑在 lib/logic-fields.js、lib/logic-snapshot.js、lib/logic-interact.js、lib/logic.js（合并为同一份 BrowserExtLogic）。
importScripts('lib/logic-fields.js', 'lib/logic-snapshot.js', 'lib/logic-interact.js', 'lib/logic.js', 'lib/cursor-motion.js', 'lib/net-logic.js', 'content/collector.js', 'sw/state.js', 'sw/groups.js', 'sw/page-probe.js', 'sw/upload.js', 'sw/cursor.js', 'sw/guard.js', 'sw/cdp.js', 'sw/runtime.js', 'sw/task.js', 'sw/net.js', 'sw/emulate.js', 'sw/cmd-eval.js', 'sw/nav-wait.js', 'sw/commands.js', 'sw/connection.js');

// 调试通道事件：会话层（sw/cdp.js）负责引用计数与 attach/detach，抓包（sw/net.js）负责 Network 域。
chrome.debugger.onDetach.addListener((source, reason) => cdpHandleDetach(source, reason));
chrome.debugger.onEvent.addListener((source, method, params) => cdpForwardEvent(source, method, params));

if (chrome.commands && chrome.commands.onCommand) {
  chrome.commands.onCommand.addListener((command) => {
    if (command === 'pi-bot-stop') stopCurrentBrowserTask().catch(() => {});
  });
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') return undefined;
  if (msg.type === 'pibext:console' && sender.tab && typeof sender.tab.id === 'number') {
    // 环形缓冲是「读 → 截断 → 写回」：两条错误几乎同时到达时不排队，后写会覆盖先写（丢一条）。
    recordConsoleError(sender.tab.id, msg.entry || {}).catch(() => {});
    return undefined;
  }
  if (msg.type === 'pibot:status') {
    chrome.storage.local
      .get(LOCAL_SERVER_URL_KEY)
      .then((stored) => {
        sendResponse({
          connected: !!ws && ws.readyState === 1,
          connecting: !!ws && ws.readyState === 0,
          assetId: confirmedAssetId || '',
          label: confirmedLabel || '',
          serverUrl: typeof stored[LOCAL_SERVER_URL_KEY] === 'string' ? stored[LOCAL_SERVER_URL_KEY] : '',
          taskRunning: !!currentTask,
          taskTool: currentTask ? currentTask.tool : '',
        });
      })
      .catch(() =>
        sendResponse({
          connected: false,
          connecting: false,
          assetId: '',
          label: '',
          serverUrl: '',
          taskRunning: !!currentTask,
          taskTool: currentTask ? currentTask.tool : '',
        }),
      );
    return true;
  }
  if (msg.type === 'pibot:connect') {
    ensureConnection();
    sendResponse({ ok: true });
    return undefined;
  }
  if (msg.type === 'pibot:login') {
    loginAndConnect(msg.serverUrl, msg.password, msg.label)
      .then((r) => sendResponse(r))
      .catch((e) => sendResponse({ ok: false, code: 'error', error: e && e.message ? e.message : String(e) }));
    return true;
  }
  if (msg.type === 'pibot:disconnect') {
    disconnectLocal()
      .then((r) => sendResponse(r))
      .catch((e) => sendResponse({ ok: false, error: e && e.message ? e.message : String(e) }));
    return true;
  }
  if (msg.type === 'pibot:stop') {
    stopCurrentBrowserTask()
      .then((r) => sendResponse({ ok: true, ...r }))
      .catch((e) => sendResponse({ ok: false, error: e && e.message ? e.message : String(e) }));
    return true;
  }
  return undefined;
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
    // 地址变了旧 uid 映射作废：删表 + 推进世代计数器（走同键写队列，否则会和进行中的快照写交错）；
    // 计数器跨导航保留，新页第一个元素是 e1g<旧世代+1>，导航前的 uid 一定 stale（#842）。
    invalidateUidMapForNavigation(tabId).catch(() => {});
  }
});
chrome.tabs.onRemoved.addListener((tabId) => {
  netOnTabRemoved(tabId);
  emulateOnTabRemoved(tabId);
  // 关标签页：uid 表与世代计数器（pibot:uidgen:*）一起删。
  removeUidMapRecord(tabId).catch(() => {});
  removeConsoleRecord(tabId).catch(() => {});
  clearWorkTabRecord(null, tabId).catch(() => {});
});

ensureConnection();
