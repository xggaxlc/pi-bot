// 浏览器扩展的纯逻辑（无 DOM / chrome.* 依赖）：service worker 与 node 测试共用同一份。
// 测试里用 vm 把本文件当经典脚本跑一遍取 globalThis.BrowserExtLogic（见 test/browser-ext-logic.test.ts）。
(function (global) {
  'use strict';

  function isPasswordField(field) {
    return !!field && String(field.tag || '').toLowerCase() === 'input' && String(field.type || '').toLowerCase() === 'password';
  }

  // 元素可见名称：aria-label > 关联 label > 自身文本 > placeholder > value（密码框永不取 value，也不取任何文本）。
  function elementName(field) {
    if (isPasswordField(field)) return '';
    const pick = (v) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '');
    return (
      pick(field.ariaLabel) ||
      pick(field.labelText) ||
      pick(field.text) ||
      pick(field.placeholder) ||
      (String(field.tag || '').toLowerCase() === 'input' || String(field.tag || '').toLowerCase() === 'textarea'
        ? pick(field.value)
        : '')
    );
  }

  // 快照行序列化：只留 Bot 需要的字段，定位信息（locator）不外泄到结果里。
  function serializeSnapshotElement(raw, uid) {
    const base = {
      uid,
      tag: String(raw.tag || '').toLowerCase(),
      role: String(raw.role || ''),
      name: elementName(raw),
      type: String(raw.type || ''),
      disabled: raw.disabled === true,
      inViewport: raw.inViewport === true,
    };
    if (base.type === 'file') {
      base.kind = 'file';
      base.accept = String(raw.accept || '').slice(0, 120);
    }
    return base;
  }

  // 页面侧返回的祖先链段 [{tag, id, nth}]（从当前元素往上）拼成 CSS 路径；带 id 的段用 #id 捷径。
  function cssPathFromSegments(segments) {
    const parts = [];
    for (const seg of segments || []) {
      const tag = String(seg.tag || '').toLowerCase();
      if (!tag) continue;
      if (seg.id) parts.push(`${tag}#${CSS.escapeId(seg.id)}`);
      else if (typeof seg.nth === 'number' && seg.nth > 1) parts.push(`${tag}:nth-of-type(${seg.nth})`);
      else parts.push(tag);
    }
    return parts.join(' > ');
  }

  const CSS = {
    escapeId(id) {
      return String(id).replace(/[^a-zA-Z0-9_-]/g, (c) => `\\${c}`);
    },
  };

  function truncateText(text, max) {
    const s = typeof text === 'string' ? text : '';
    if (s.length <= max) return { text: s, truncated: false };
    return { text: s.slice(0, max), truncated: true };
  }

  function pushConsoleError(buffer, entry, cap) {
    const limit = typeof cap === 'number' && cap > 0 ? cap : 50;
    const next = [...(Array.isArray(buffer) ? buffer : []), entry];
    return next.length > limit ? next.slice(next.length - limit) : next;
  }

  function backoffDelay(attempt, baseMs, maxMs) {
    const base = typeof baseMs === 'number' && baseMs > 0 ? baseMs : 1000;
    const max = typeof maxMs === 'number' && maxMs > base ? maxMs : 30000;
    const n = typeof attempt === 'number' && attempt > 0 ? Math.floor(attempt) : 0;
    return Math.min(max, base * 2 ** n);
  }

  function isSupportedUrl(url) {
    if (typeof url !== 'string') return false;
    const u = url.trim();
    return /^https?:\/\//i.test(u) || u === 'about:blank';
  }

  // popup 里填的地址可能是完整 ws 地址、也可能只填到主机部分；统一成完整连接地址。
  function buildWsUrl(baseUrl, token, botId) {
    const raw = String(baseUrl || '').trim();
    if (!raw) throw new Error('ws 地址不能为空');
    const normalized = raw
      .replace(/^http:\/\//i, 'ws://')
      .replace(/^https:\/\//i, 'wss://');
    let url;
    try {
      url = new URL(normalized);
    } catch {
      throw new Error(`ws 地址不合法：${raw}`);
    }
    if (url.protocol !== 'ws:' && url.protocol !== 'wss:') {
      throw new Error(`ws 地址协议不支持：${url.protocol}`);
    }
    if (url.pathname === '/' || url.pathname === '') url.pathname = '/api/ext/ws';
    if (token) url.searchParams.set('token', String(token));
    if (botId) url.searchParams.set('botId', String(botId));
    return url.toString();
  }

  // 目标标签页决策（纯逻辑）：有工作页就复用；没有时只有 navigate 自动新建，
  // 其余动作回人话错误（由扩展文案给出下一步）。
  function decideWorkTabAction(input) {
    const hasWorkTab = !!(input && input.hasWorkTab);
    const tool = input && typeof input.tool === 'string' ? input.tool : '';
    if (hasWorkTab) return 'use';
    return tool === 'navigate' ? 'create' : 'error';
  }

  // 作用域键：调用方对话 id 原样用（平台注入）；拿不到时退回固定 default 作用域。
  function scopeKeyForConversation(conversationId) {
    if (conversationId == null) return 'default';
    const text = String(conversationId).trim();
    return text ? text.slice(0, 120) : 'default';
  }

  // 作用域 → 工作页记录的纯决策：命中作用域且记录合法才返回记录，否则 null。
  function workTabForScope(map, scope) {
    if (!map || typeof map !== 'object') return null;
    const rec = map[scope];
    return rec && typeof rec.tabId === 'number' ? rec : null;
  }

  // 网页配对来源校验：只放行本机平台页（http://localhost[:port] / http://127.0.0.1[:port]）。
  function isAllowedPairingOrigin(urlString) {
    let u;
    try {
      u = new URL(String(urlString || ''));
    } catch {
      return false;
    }
    if (u.protocol !== 'http:') return false;
    return u.hostname === 'localhost' || u.hostname === '127.0.0.1';
  }

  // 配对消息结构校验（平台页 → 扩展 onMessageExternal）：{type:'pibext:pair', token, wsUrl}。
  function validatePairMessage(msg) {
    if (!msg || typeof msg !== 'object') return { ok: false, message: '配对消息为空' };
    if (msg.type !== 'pibext:pair') return { ok: false, message: '配对消息类型不对' };
    if (typeof msg.token !== 'string' || !msg.token.trim()) return { ok: false, message: '配对 token 缺失' };
    if (typeof msg.wsUrl !== 'string' || !msg.wsUrl.trim()) return { ok: false, message: 'wsUrl 缺失' };
    let u;
    try {
      u = new URL(msg.wsUrl);
    } catch {
      return { ok: false, message: 'wsUrl 不合法' };
    }
    if (u.protocol !== 'ws:' && u.protocol !== 'wss:') {
      return { ok: false, message: 'wsUrl 必须以 ws:// 或 wss:// 开头' };
    }
    return { ok: true, token: msg.token.trim(), wsUrl: msg.wsUrl.trim() };
  }

  // 文件控件判定（纯函数）：tag=input 且 type=file（大小写不敏感）。
  function isFileInput(raw) {
    return !!raw && String(raw.tag || '').toLowerCase() === 'input' && String(raw.type || '').toLowerCase() === 'file';
  }

  // 赋值后回读的文件列表归一化（纯函数）：只留 name/size/type，剔除无名条目。
  function summarizeFileSelection(files) {
    if (!Array.isArray(files)) return [];
    const out = [];
    for (const f of files) {
      if (!f || typeof f !== 'object') continue;
      const name = String(f.name || '');
      if (!name) continue;
      out.push({
        name: name.slice(0, 255),
        size: typeof f.size === 'number' && Number.isFinite(f.size) && f.size >= 0 ? f.size : 0,
        type: String(f.type || ''),
      });
    }
    return out;
  }

  // base64 分块解码为字节（atobFn 可注入便于测试）：先解成二进制字符串，再分块填 Uint8Array，避免大数组展开爆栈。
  function decodeBase64Chunked(base64, atobFn) {
    const decode = typeof atobFn === 'function' ? atobFn : globalThis.atob;
    const bin = decode(String(base64 || ''));
    const bytes = new Uint8Array(bin.length);
    const CHUNK = 0x8000;
    for (let i = 0; i < bin.length; i += CHUNK) {
      const sub = bin.slice(i, i + CHUNK);
      for (let j = 0; j < sub.length; j += 1) bytes[i + j] = sub.charCodeAt(j);
    }
    return bytes;
  }

  global.BrowserExtLogic = {
    isPasswordField,
    elementName,
    serializeSnapshotElement,
    isFileInput,
    summarizeFileSelection,
    decodeBase64Chunked,
    cssPathFromSegments,
    truncateText,
    pushConsoleError,
    backoffDelay,
    isSupportedUrl,
    buildWsUrl,
    decideWorkTabAction,
    scopeKeyForConversation,
    workTabForScope,
    isAllowedPairingOrigin,
    validatePairMessage,
  };
})(globalThis);
