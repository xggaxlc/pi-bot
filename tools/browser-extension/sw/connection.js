// // 中继连接：设置读取、WebSocket 收发、退避重连、首次连接弹窗接管。
// 依赖（调用时）：task 的 handleCommand、groups 的接管绑定。连接状态变量在 state.js 单一声明。

async function readSettings() {
  const s = await chrome.storage.local.get([LOCAL_WS_URL_KEY, LOCAL_TOKEN_KEY]);
  return {
    wsUrl: typeof s[LOCAL_WS_URL_KEY] === 'string' ? s[LOCAL_WS_URL_KEY] : '',
    token: typeof s[LOCAL_TOKEN_KEY] === 'string' ? s[LOCAL_TOKEN_KEY] : '',
  };
}

function scheduleReconnect() {
  if (manualDisconnect) return;
  if (reconnectTimer) return;
  const delay = L.backoffDelay(reconnectAttempt, 1000, 30000);
  reconnectAttempt += 1;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    ensureConnection();
  }, delay);
}

function sendWs(payload) {
  if (ws && ws.readyState === 1) {
    try {
      ws.send(JSON.stringify(payload));
    } catch {
      // ignore：close 事件会触发重连
    }
  }
}

function onWsMessage(ev) {
  let msg;
  try {
    msg = JSON.parse(String(ev.data));
  } catch {
    return;
  }
  if (!msg || typeof msg !== 'object') return;
  if (msg.kind === 'welcome') {
    confirmedAssetId = typeof msg.assetId === 'string' ? msg.assetId : '';
    confirmedLabel = typeof msg.label === 'string' ? msg.label : '';
    // 记住平台确认的资产，下次一键配对时作为同浏览器凭据的提示（真正校验靠 token 哈希）。
    if (confirmedAssetId) {
      chrome.storage.local.set({ [LOCAL_ASSET_ID_KEY]: confirmedAssetId }).catch(() => {});
    }
    return;
  }
  if (msg.kind !== 'command' || typeof msg.id !== 'string') return;
  handleCommand(msg)
    .then((result) => sendWs({ kind: 'result', id: msg.id, ok: true, result }))
    .catch((e) =>
      sendWs({
        kind: 'result',
        id: msg.id,
        ok: false,
        error: { code: (e && e.extCode) || 'error', message: e && e.message ? e.message : String(e) },
      }),
    );
}

function ensureConnection() {
  if (manualDisconnect) return;
  if (ws && (ws.readyState === 0 || ws.readyState === 1)) return;
  readSettings()
    .then(({ wsUrl, token }) => {
      if (manualDisconnect) return;
      if (ws && (ws.readyState === 0 || ws.readyState === 1)) return;
      if (!wsUrl || !token) return;
      let url;
      try {
        url = L.buildWsUrl(wsUrl, token);
      } catch {
        scheduleReconnect();
        return;
      }
      let sock;
      try {
        sock = new WebSocket(url);
      } catch {
        scheduleReconnect();
        return;
      }
      ws = sock;
      sock.onopen = () => {
        reconnectAttempt = 0;
      };
      sock.onmessage = onWsMessage;
      sock.onclose = () => {
        if (ws === sock) ws = null;
        scheduleReconnect();
      };
      sock.onerror = () => {
        try {
          sock.close();
        } catch {
          // ignore
        }
      };
    })
    .catch(() => scheduleReconnect());
}

// ------------------------------------------------------------------ takeover + lifecycle

async function takeoverActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) throw new Error('找不到当前活跃标签页。');
  const groupId = await ensureTabInWorkGroup(tab, 'default', null);
  await setWorkTabRecord('default', tab.id, groupId);
  return { tabId: tab.id, groupId, url: tab.url || '', title: tab.title || '' };
}
