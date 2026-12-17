// // 中继连接：设置读取、登录换令牌、WebSocket 收发、退避重连。
// 依赖（调用时）：task 的 handleCommand、logic 的地址归一与 buildWsUrl。连接状态变量在 state.js 单一声明。

async function readSettings() {
  const s = await chrome.storage.local.get([LOCAL_WS_URL_KEY, LOCAL_TOKEN_KEY]);
  return {
    wsUrl: typeof s[LOCAL_WS_URL_KEY] === 'string' ? s[LOCAL_WS_URL_KEY] : '',
    token: typeof s[LOCAL_TOKEN_KEY] === 'string' ? s[LOCAL_TOKEN_KEY] : '',
  };
}

function scheduleReconnect() {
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
  if (ws && (ws.readyState === 0 || ws.readyState === 1)) return;
  readSettings()
    .then(({ wsUrl, token }) => {
      if (ws && (ws.readyState === 0 || ws.readyState === 1)) return;
      if (!wsUrl || !token) return;
      let url;
      let protocols;
      try {
        url = L.buildWsUrl(wsUrl);
        protocols = [L.wsTokenProtocol(token)];
      } catch {
        scheduleReconnect();
        return;
      }
      let sock;
      try {
        sock = new WebSocket(url, protocols);
      } catch {
        scheduleReconnect();
        return;
      }
      ws = sock;
      sock.onopen = () => {
        reconnectAttempt = 0;
        // 连上第一帧就把自己这份 manifest 的版本报给平台：设置页据此显示「当前版本」并与
        // 平台内置包版本比较，旧了提示更新。老版本扩展不发这一帧，平台按 unknown 处理。
        sendWs({ kind: 'hello', version: chrome.runtime.getManifest().version });
      };
      sock.onmessage = onWsMessage;
      sock.onclose = () => {
        if (ws === sock) ws = null;
        // 断连后排队中的命令即使跑完也送不回去，且可能作用在已经换人的页面上：直接作废。
        cancelQueuedCommands('disconnected');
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

// ------------------------------------------------------------------ login + lifecycle

function newInstanceId() {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

async function getOrCreateInstanceId() {
  const s = await chrome.storage.local.get(LOCAL_INSTANCE_ID_KEY);
  const existing = typeof s[LOCAL_INSTANCE_ID_KEY] === 'string' ? s[LOCAL_INSTANCE_ID_KEY].trim() : '';
  if (/^[A-Za-z0-9_-]{8,128}$/.test(existing)) return existing;
  const generated = newInstanceId();
  await chrome.storage.local.set({ [LOCAL_INSTANCE_ID_KEY]: generated });
  return generated;
}

/**
 * 弹窗登录：用 pi-bot 地址 + 登录密码换资产 token，存 wsUrl/token 后立刻连接。
 * 密码只在本次消息与请求体里出现，不落 storage；地址存 pibot:serverUrl 供下次预填。
 * 浏览器名称随 pair 发送：`label` 是本次名称，`baseLabel` 是上次同步名（服务端三态改名用）；
 * 服务端返回最终生效的 label，写回本地供下次弹窗预填与 baseLabel。
 */
async function loginAndConnect(rawServerUrl, rawPassword, rawLabel) {
  const normalized = L.normalizeServerUrl(rawServerUrl);
  if (!normalized.ok) return { ok: false, code: normalized.code };
  const nameResult = L.normalizeBrowserName(rawLabel);
  if (!nameResult.ok) return { ok: false, code: nameResult.code };
  let instanceId;
  let baseLabel = '';
  try {
    instanceId = await getOrCreateInstanceId();
    const stored = await chrome.storage.local.get(LOCAL_BROWSER_LABEL_KEY);
    baseLabel = typeof stored[LOCAL_BROWSER_LABEL_KEY] === 'string' ? stored[LOCAL_BROWSER_LABEL_KEY] : '';
  } catch {
    return { ok: false, code: 'storage_failed' };
  }
  let resp;
  try {
    resp = await fetch(`${normalized.baseUrl}/api/auth/browser-pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(
        L.buildPairRequestBody({
          instanceId,
          password: typeof rawPassword === 'string' ? rawPassword : '',
          label: nameResult.name,
          baseLabel,
        }),
      ),
      credentials: 'omit',
    });
  } catch {
    return { ok: false, code: 'unreachable' };
  }
  let body = null;
  try {
    body = await resp.json();
  } catch {
    body = null;
  }
  if (!resp.ok) {
    return {
      ok: false,
      status: resp.status,
      code: body && typeof body.code === 'string' ? body.code : 'http_error',
      error: body && typeof body.error === 'string' ? body.error : '',
    };
  }
  const token = body && typeof body.token === 'string' ? body.token.trim() : '';
  if (!token) return { ok: false, code: 'bad_response' };
  const label =
    body && typeof body.label === 'string' && body.label.trim() ? body.label.trim() : nameResult.name;
  await chrome.storage.local.set({
    [LOCAL_SERVER_URL_KEY]: normalized.baseUrl,
    [LOCAL_WS_URL_KEY]: normalized.wsUrl,
    [LOCAL_TOKEN_KEY]: token,
    [LOCAL_BROWSER_LABEL_KEY]: label,
  });
  reconnectAttempt = 0;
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
  return {
    ok: true,
    assetId: body && typeof body.assetId === 'string' ? body.assetId : '',
    label,
    enabled: !body || body.enabled !== false,
  };
}

/**
 * 弹窗「断开连接」：只清本地连接状态（token/wsUrl），平台侧随 WS 关闭变为未连接。
 * instanceId 保留，下次登录复用同一浏览器记录；serverUrl 保留用于预填地址。
 */
async function disconnectLocal() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  reconnectAttempt = 0;
  const sock = ws;
  ws = null;
  confirmedAssetId = '';
  confirmedLabel = '';
  // 先删 token 再关连接：避免 onclose 触发重连时又用旧 token 连回去。
  await chrome.storage.local.remove([LOCAL_TOKEN_KEY, LOCAL_WS_URL_KEY]);
  if (sock) {
    try {
      sock.close();
    } catch {
      // ignore
    }
  }
  return { ok: true };
}

// oxlint：以下符号由 sw.js 经 importScripts 引入的其它模块（或注入页面的调用方）跨文件使用，
// 单文件分析看不到引用；这里显式引用一次，仅为消除 no-unused-vars 误报，不改变行为。
void [loginAndConnect, disconnectLocal];
