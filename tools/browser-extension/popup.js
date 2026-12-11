// popup：默认只显示连接状态（配对去平台网页点「连接此浏览器」）；
// ws 地址 / 配对 token 的手动连接与「把当前页交给 Bot 操作」收在折叠区里，连接状态全走 service worker。
(function () {
  const WS_URL_KEY = 'pibot:wsUrl';
  const TOKEN_KEY = 'pibot:token';
  const CURSOR_FX_KEY = 'pibot:cursorFx';
  const wsUrlEl = document.getElementById('wsUrl');
  const tokenEl = document.getElementById('token');
  const statusEl = document.getElementById('status');
  const tabInfoEl = document.getElementById('tabInfo');
  const disconnectBtn = document.getElementById('disconnectBtn');
  const takeoverBtn = document.getElementById('takeoverBtn');
  const takeoverHintEl = document.getElementById('takeoverHint');
  const cursorFxToggle = document.getElementById('cursorFxToggle');
  const stopBtn = document.getElementById('stopBtn');

  // 与扩展侧 isSupportedUrl 同口径：仅 http/https 与 about:blank 可操作，其余页（如 chrome://）不可接管。
  function isOperableTabUrl(url) {
    return url === 'about:blank' || url.startsWith('http://') || url.startsWith('https://');
  }

  function setStatus(text, state) {
    statusEl.textContent = `状态：${text}`;
    statusEl.className = state === 'ok' ? 'pill ok' : state === 'connecting' ? 'pill connecting' : 'pill';
  }

  async function refreshStatus() {
    let res = null;
    try {
      res = await chrome.runtime.sendMessage({ type: 'pibot:status' });
      if (res && res.connected) {
        disconnectBtn.style.display = '';
        disconnectBtn.disabled = false;
        setStatus(`已连接${res.label ? `（${res.label}）` : res.assetId ? `（资产 ${res.assetId}）` : ''}`, 'ok');
      } else if (res && res.connecting) {
        disconnectBtn.style.display = '';
        disconnectBtn.disabled = false;
        setStatus('连接中…（地址或 token 不对时会持续重试）', 'connecting');
      } else {
        disconnectBtn.style.display = 'none';
        disconnectBtn.disabled = true;
        setStatus('未连接：在平台网页点「连接此浏览器」即可配对', 'idle');
      }
    } catch {
      setStatus('service worker 未响应', 'idle');
    }
    stopBtn.disabled = !(res && res.taskRunning);
  }

  async function showActiveTab() {
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (tab) {
        tabInfoEl.textContent = `当前标签页：${tab.title || ''} ${tab.url || ''}`;
        const operable = typeof tab.url === 'string' && isOperableTabUrl(tab.url);
        takeoverBtn.disabled = !operable;
        takeoverHintEl.textContent = operable ? '' : '当前页面不可操作（仅支持 http/https 页面），无法交给 Bot 操作。';
      }
    } catch {
      // ignore
    }
  }

  document.getElementById('connectBtn').addEventListener('click', async () => {
    await chrome.storage.local.set({
      [WS_URL_KEY]: wsUrlEl.value.trim(),
      [TOKEN_KEY]: tokenEl.value.trim(),
    });
    await chrome.runtime.sendMessage({ type: 'pibot:connect' });
    setTimeout(refreshStatus, 700);
  });

  disconnectBtn.addEventListener('click', async () => {
    await chrome.runtime.sendMessage({ type: 'pibot:disconnect' });
    refreshStatus();
  });

  stopBtn.addEventListener('click', async () => {
    stopBtn.disabled = true;
    await chrome.runtime.sendMessage({ type: 'pibot:stop' });
    setTimeout(refreshStatus, 300);
  });

  cursorFxToggle.addEventListener('change', async () => {
    await chrome.storage.local.set({ [CURSOR_FX_KEY]: cursorFxToggle.checked });
  });

  takeoverBtn.addEventListener('click', async () => {
    const res = await chrome.runtime.sendMessage({ type: 'pibot:takeover' });
    if (res && res.ok) {
      tabInfoEl.textContent = `已接管：${res.title || ''} ${res.url || ''}（tabId=${res.tabId}，组=${res.groupId}）`;
    } else {
      tabInfoEl.textContent = `接管失败：${(res && res.error) || '未知错误'}`;
    }
  });

  (async () => {
    const s = await chrome.storage.local.get([WS_URL_KEY, TOKEN_KEY, CURSOR_FX_KEY]);
    wsUrlEl.value = s[WS_URL_KEY] || '';
    tokenEl.value = s[TOKEN_KEY] || '';
    cursorFxToggle.checked = s[CURSOR_FX_KEY] !== false;
    await refreshStatus();
    await showActiveTab();
    setInterval(refreshStatus, 1200);
  })();
})();
