// popup：填 ws 地址 / botId / 配对 token 并保存，连接与状态全走 service worker。
(function () {
  const wsUrlEl = document.getElementById('wsUrl');
  const botIdEl = document.getElementById('botId');
  const tokenEl = document.getElementById('token');
  const statusEl = document.getElementById('status');
  const tabInfoEl = document.getElementById('tabInfo');

  function setStatus(text, ok) {
    statusEl.textContent = `状态：${text}`;
    statusEl.className = ok ? 'ok' : '';
  }

  async function refreshStatus() {
    try {
      const res = await chrome.runtime.sendMessage({ type: 'pibot:status' });
      if (res && res.connected) {
        setStatus(`已连接${res.botId ? `（Bot ${res.botId}）` : ''}`, true);
      } else if (res && res.connecting) {
        setStatus('连接中…（地址或 token 不对时会持续重试）', false);
      } else {
        setStatus('未连接', false);
      }
    } catch {
      setStatus('service worker 未响应', false);
    }
  }

  async function showActiveTab() {
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (tab) {
        tabInfoEl.textContent = `当前标签页：${tab.title || ''} ${tab.url || ''}`;
      }
    } catch {
      // ignore
    }
  }

  document.getElementById('connectBtn').addEventListener('click', async () => {
    await chrome.storage.local.set({
      'pibot:wsUrl': wsUrlEl.value.trim(),
      'pibot:token': tokenEl.value.trim(),
      'pibot:botId': botIdEl.value.trim(),
    });
    await chrome.runtime.sendMessage({ type: 'pibot:connect' });
    setTimeout(refreshStatus, 700);
  });

  document.getElementById('disconnectBtn').addEventListener('click', async () => {
    await chrome.runtime.sendMessage({ type: 'pibot:disconnect' });
    refreshStatus();
  });

  document.getElementById('takeoverBtn').addEventListener('click', async () => {
    const res = await chrome.runtime.sendMessage({ type: 'pibot:takeover' });
    if (res && res.ok) {
      tabInfoEl.textContent = `已接管：${res.title || ''} ${res.url || ''}（tabId=${res.tabId}，组=${res.groupId}）`;
    } else {
      tabInfoEl.textContent = `接管失败：${(res && res.error) || '未知错误'}`;
    }
  });

  (async () => {
    const s = await chrome.storage.local.get(['pibot:wsUrl', 'pibot:token', 'pibot:botId']);
    wsUrlEl.value = s['pibot:wsUrl'] || '';
    tokenEl.value = s['pibot:token'] || '';
    botIdEl.value = s['pibot:botId'] || '';
    await refreshStatus();
    await showActiveTab();
  })();
})();
