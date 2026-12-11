// popup：单列状态行（点 + 一行式文案 + 断开连接）、按需显示的停止按钮、直出的连接表单。
// 登录 = 填 pi-bot 地址 + 登录密码；换 token、存地址、连接全部交给 service worker，密码不落 storage。
(function () {
  const SERVER_URL_KEY = 'pibot:serverUrl';
  const BROWSER_LABEL_KEY = 'pibot:browserLabel';
  const L = globalThis.BrowserExtLogic;
  const nameEl = document.getElementById('browserName');
  const nameErrorEl = document.getElementById('nameError');
  const serverUrlEl = document.getElementById('serverUrl');
  const passwordEl = document.getElementById('password');
  const statusEl = document.getElementById('status');
  const statusIcon = document.getElementById('statusIcon');
  const statusLine = document.getElementById('statusLine');
  const disconnectBtn = document.getElementById('disconnectBtn');
  const stopRow = document.getElementById('stopRow');
  const stopBtn = document.getElementById('stopBtn');
  const connectBtn = document.getElementById('connectBtn');
  const connectPanel = document.getElementById('connectPanel');
  const urlHintEl = document.getElementById('urlHint');
  const loginErrorEl = document.getElementById('loginError');

  const ERROR_TEXT = {
    empty: '请填写 pi-bot 地址',
    invalid_url: '地址格式不正确',
    unsupported_protocol: '地址必须以 http:// 或 https:// 开头',
    public_http_forbidden: '公网地址必须使用 https://（http 仅允许本机或局域网地址）',
    password_required: '请输入访问密码',
    invalid_password: '密码错误，请重试',
    too_many_attempts: '密码尝试次数过多，请稍后再试',
    instance_required: '扩展实例标识缺失，请重新加载扩展',
    invalid_instance: '扩展实例标识异常，请重新加载扩展',
    browser_pair_unavailable: '平台暂不支持扩展登录，请升级 pi-bot',
    unreachable: '地址不可达：请确认 pi-bot 地址可访问、服务已启动',
    bad_response: '平台返回异常，请确认地址指向 pi-bot',
    storage_failed: '扩展存储不可用，请重新加载扩展',
    http_error: '连接失败，请检查地址和密码',
    name_required: '给这台浏览器起个名字，Bot 靠它找浏览器',
  };
  const NAME_REQUIRED_TEXT = '给这台浏览器起个名字，Bot 靠它找浏览器';

  function setStatus(text, state) {
    statusEl.textContent = text;
    const iconClass =
      state === 'ok' ? 'status-icon ok' : state === 'connecting' ? 'status-icon connecting' : 'status-icon';
    statusIcon.setAttribute('class', iconClass);
    statusLine.setAttribute('class', state === 'ok' || state === 'connecting' ? `status-line ${state}` : 'status-line');
  }

  function updateUrlHint() {
    const normalized = L.normalizeServerUrl(serverUrlEl.value);
    if (!normalized.ok) {
      urlHintEl.textContent = normalized.code === 'public_http_forbidden' ? ERROR_TEXT.public_http_forbidden : '';
      return;
    }
    urlHintEl.textContent = normalized.insecureLan ? '局域网明文连接（http），仅建议在可信网络使用。' : '';
  }

  async function refreshStatus() {
    let res = null;
    try {
      res = await chrome.runtime.sendMessage({ type: 'pibot:status' });
    } catch {
      res = null;
    }
    const connected = !!(res && res.connected);
    const label = res && typeof res.label === 'string' ? res.label.trim() : '';
    if (connected) {
      setStatus(label ? `已连接 · ${label}` : '已连接', 'ok');
      connectPanel.hidden = true;
    } else if (res && res.connecting) {
      setStatus('连接中…', 'connecting');
      connectPanel.hidden = true;
    } else {
      setStatus(res ? '未连接' : 'service worker 未响应', 'idle');
      connectPanel.hidden = false;
    }
    disconnectBtn.hidden = !connected;
    stopRow.hidden = !(res && res.taskRunning);
    stopBtn.disabled = !(res && res.taskRunning);
  }

  async function login() {
    loginErrorEl.textContent = '';
    nameEl.removeAttribute('aria-invalid');
    const nameResult = L.normalizeBrowserName(nameEl.value);
    if (!nameResult.ok) {
      nameErrorEl.textContent = NAME_REQUIRED_TEXT;
      nameEl.setAttribute('aria-invalid', 'true');
      nameEl.focus();
      return;
    }
    nameErrorEl.textContent = '';
    nameEl.value = nameResult.name;
    const normalized = L.normalizeServerUrl(serverUrlEl.value);
    if (!normalized.ok) {
      loginErrorEl.textContent = ERROR_TEXT[normalized.code] || ERROR_TEXT.invalid_url;
      return;
    }
    connectBtn.disabled = true;
    connectBtn.textContent = '连接中…';
    let res = null;
    try {
      res = await chrome.runtime.sendMessage({
        type: 'pibot:login',
        serverUrl: normalized.baseUrl,
        password: passwordEl.value,
        label: nameResult.name,
      });
    } catch {
      res = { ok: false, code: 'unreachable' };
    } finally {
      passwordEl.value = '';
      connectBtn.disabled = false;
      connectBtn.textContent = '连接';
    }
    if (res && res.ok) {
      connectPanel.hidden = true;
      setStatus('连接中…', 'connecting');
      setTimeout(refreshStatus, 500);
      return;
    }
    const code = res && res.code ? res.code : 'http_error';
    if (code === 'name_required') {
      nameErrorEl.textContent = NAME_REQUIRED_TEXT;
      nameEl.setAttribute('aria-invalid', 'true');
      nameEl.focus();
      return;
    }
    loginErrorEl.textContent = ERROR_TEXT[code] || (res && res.error) || ERROR_TEXT.http_error;
  }

  connectBtn.addEventListener('click', () => void login());
  nameEl.addEventListener('input', () => {
    nameErrorEl.textContent = '';
    nameEl.removeAttribute('aria-invalid');
  });
  serverUrlEl.addEventListener('input', updateUrlHint);
  passwordEl.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') {
      ev.preventDefault();
      void login();
    }
  });

  disconnectBtn.addEventListener('click', async () => {
    disconnectBtn.disabled = true;
    try {
      await chrome.runtime.sendMessage({ type: 'pibot:disconnect' });
    } finally {
      disconnectBtn.disabled = false;
      await refreshStatus();
    }
  });

  stopBtn.addEventListener('click', async () => {
    stopBtn.disabled = true;
    await chrome.runtime.sendMessage({ type: 'pibot:stop' });
    setTimeout(refreshStatus, 300);
  });

  (async () => {
    const s = await chrome.storage.local.get([SERVER_URL_KEY, BROWSER_LABEL_KEY]);
    if (typeof s[SERVER_URL_KEY] === 'string') serverUrlEl.value = s[SERVER_URL_KEY];
    const storedName = L.normalizeBrowserName(s[BROWSER_LABEL_KEY]);
    nameEl.value = storedName.ok ? storedName.name : L.defaultBrowserName(navigator.userAgentData);
    updateUrlHint();
    await refreshStatus();
    setInterval(refreshStatus, 1200);
  })();
})();
