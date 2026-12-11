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

  // 可填写判定（纯函数）：文本类输入框/textarea/select/contenteditable 且未禁用、未只读。
  // 密码框、文件框、勾选/按钮类不算可填（密码有单独拒绝、文件走上传路径）。
  const TEXTUAL_INPUT_TYPES = new Set([
    '',
    'text',
    'search',
    'email',
    'tel',
    'url',
    'number',
    'date',
    'month',
    'week',
    'time',
    'datetime-local',
  ]);
  function isValueSettableField(raw) {
    if (!raw || typeof raw !== 'object') return false;
    if (raw.disabled === true || raw.readOnly === true) return false;
    const ce = raw.contentEditable === true || ['true', 'plaintext-only'].includes(String(raw.contentEditable || '').toLowerCase());
    if (ce) return true;
    const tag = String(raw.tag || '').toLowerCase();
    if (tag === 'textarea' || tag === 'select') return true;
    if (tag === 'input') return TEXTUAL_INPUT_TYPES.has(String(raw.type || '').toLowerCase());
    return false;
  }

  // 稳定 identity（纯函数）：role|type|name|结构路径——快照数值 uid 之外，给 Bot 一个跨快照可对照的稳定组合。
  function stableIdentityForElement(raw) {
    const r = raw && typeof raw === 'object' ? raw : {};
    const role = String(r.role || '').toLowerCase() || String(r.tag || '').toLowerCase();
    const type = String(r.type || '').toLowerCase();
    const name = elementName(r).replace(/[|\n]/g, '/').slice(0, 60);
    let structure = '';
    if (Array.isArray(r.segments) && r.segments.length) {
      structure = r.segments
        .map((seg) => {
          const tag = String((seg && seg.tag) || '').toLowerCase();
          if (!tag) return '';
          if (seg.id) return `${tag}#${seg.id}`;
          return typeof seg.nth === 'number' && seg.nth > 1 ? `${tag}:nth-of-type(${seg.nth})` : tag;
        })
        .filter(Boolean)
        .join('>');
    } else if (typeof r.locatorPath === 'string' && r.locatorPath) {
      const parts = r.locatorPath.split(' >>> ');
      structure = parts[parts.length - 1] || '';
    }
    return `${role}|${type}|${name}|${structure.slice(0, 160)}`;
  }

  // 定位路径（纯函数）：页面侧给的 locatorPath（含影子穿透的 >>> 分隔）优先，否则由祖先链段拼 CSS 路径。
  function locatorCssPathForElement(spec) {
    if (spec && typeof spec.locatorPath === 'string' && spec.locatorPath) return spec.locatorPath;
    return cssPathFromSegments(spec && spec.segments);
  }

  // 快照行序列化：只留 Bot 需要的字段，定位信息（locator 字符串本身不外泄，稳定 identity 供跨快照对照）。
  function serializeSnapshotElement(raw, uid) {
    const base = {
      uid,
      tag: String(raw.tag || '').toLowerCase(),
      role: String(raw.role || ''),
      name: elementName(raw),
      type: String(raw.type || ''),
      disabled: raw.disabled === true,
      readOnly: raw.readOnly === true,
      isValueSettable: isValueSettableField(raw),
      identity: stableIdentityForElement(raw),
      inViewport: raw.inViewport === true,
    };
    if (base.type === 'file') {
      base.kind = 'file';
      base.accept = String(raw.accept || '').slice(0, 120);
      if (raw.fileHidden === true) base.fileHidden = true;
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
    return { ok: true, token: msg.token.trim(), wsUrl: msg.wsUrl.trim(), assetId: typeof msg.assetId === 'string' ? msg.assetId.trim() : '' };
  }

  // loopback 页面地址与已存 wsUrl 是否同一平台实例：主机都算 loopback（localhost / 127.0.0.1 / [::1]），端口必须一致。
  // 用于「把旧 token 交给页面」这类读取操作，避免任意其它本地端口页面也能拿到凭据。
  function isSameLoopbackOrigin(pageUrl, wsUrl) {
    const page = loopbackPort(pageUrl, ['http:', 'https:']);
    const sock = loopbackPort(wsUrl, ['ws:', 'wss:']);
    return page != null && sock != null && page === sock;
  }

  function loopbackPort(raw, protocols) {
    let u;
    try {
      u = new URL(String(raw || ''));
    } catch {
      return null;
    }
    if (!protocols.includes(u.protocol)) return null;
    const host = u.hostname.toLowerCase();
    if (host !== 'localhost' && host !== '127.0.0.1' && host !== '::1' && host !== '[::1]') return null;
    const secure = u.protocol === 'https:' || u.protocol === 'wss:';
    return u.port || (secure ? '443' : '80');
  }

  // 文件控件判定（纯函数）：tag=input 且 type=file（大小写不敏感）。
  function isFileInput(raw) {
    return !!raw && String(raw.tag || '').toLowerCase() === 'input' && String(raw.type || '').toLowerCase() === 'file';
  }

  const FILE_CHOOSER_MESSAGE = '该元素是文件选择口，请改用 browser_upload 工具并提供工作区文件路径。';

  // 会截断 <label> 激活链路的交互控件：点击这些子元素时不会激活外层 <label>.control。
  function isInteractiveLabelBarrier(raw) {
    if (!raw || typeof raw !== 'object') return false;
    const tag = String(raw.tag || '').toLowerCase();
    if (tag === 'button' || tag === 'select' || tag === 'textarea' || tag === 'summary') return true;
    if (tag === 'a') return raw.hasHref !== false;
    if (tag === 'input') return !isFileInput(raw);
    return false;
  }

  // 点击目标链命中判定（纯函数）：入参为由内到外（如 composedPath）的轻量元素描述符数组；
  // 命中 <input type="file"> 本身/内部、或非交互子元素包裹的关联 <label>（其 control 为 file input）时返回拦截描述。
  function classifyFileChooserPath(chain) {
    if (!Array.isArray(chain) || chain.length === 0) return null;
    for (let i = 0; i < chain.length; i += 1) {
      const node = chain[i];
      if (!node || typeof node !== 'object') continue;
      if (isFileInput(node)) {
        return {
          blocked: true,
          trigger: i === 0 ? 'file_input' : 'file_input_descendant',
          accept: String(node.accept || ''),
          inputId: String(node.id || ''),
          disabled: node.disabled === true,
        };
      }
      if (isInteractiveLabelBarrier(node)) break;
      if (String(node.tag || '').toLowerCase() === 'label' && isFileInput(node.control)) {
        return {
          blocked: true,
          trigger: 'label_for_file',
          accept: String(node.control.accept || ''),
          inputId: String(node.control.id || ''),
          disabled: node.control.disabled === true,
        };
      }
    }
    return null;
  }

  // 组装被拦截后的 browser_click 结构化结果，避免上层把未执行的点击误判为已点击。
  function buildFileChooserBlockedResult(input) {
    const opts = input && typeof input === 'object' ? input : {};
    const hit = opts.hit && typeof opts.hit === 'object' ? opts.hit : {};
    const urlBefore = typeof opts.urlBefore === 'string' ? opts.urlBefore : '';
    return {
      uid: typeof opts.uid === 'string' ? opts.uid : '',
      clicked: false,
      blocked: true,
      blockedReason: 'file_chooser',
      trigger: typeof hit.trigger === 'string' && hit.trigger ? hit.trigger : 'file_input',
      suggestedTool: 'browser_upload',
      message: FILE_CHOOSER_MESSAGE,
      accept: typeof hit.accept === 'string' ? hit.accept : '',
      inputId: typeof hit.inputId === 'string' ? hit.inputId : '',
      disabled: hit.disabled === true,
      changed: {
        urlBefore,
        urlAfter: urlBefore,
        urlChanged: false,
        textChanged: false,
      },
      newTextSnippet: '',
    };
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

  // 快照时间盒（纯函数）：软预算到达后停在已收集部分并标截断；硬上限是单帧遍历的绝对天花板。
  const SNAPSHOT_SOFT_BUDGET_MS = 1500;
  const SNAPSHOT_HARD_BUDGET_MS = 3000;
  function snapshotBudgetState(elapsedMs) {
    const elapsed = typeof elapsedMs === 'number' && Number.isFinite(elapsedMs) && elapsedMs > 0 ? elapsedMs : 0;
    if (elapsed >= SNAPSHOT_HARD_BUDGET_MS) return { phase: 'hard', exceeded: true };
    if (elapsed >= SNAPSHOT_SOFT_BUDGET_MS) return { phase: 'soft', exceeded: true };
    return { phase: 'within', exceeded: false };
  }

  // 多框架快照聚合（纯函数）：各框架元素规格合并成一份；主框架 uid 为 eN、子框架为 f{frameId}eN；
  // 超上限截断并标记；不可达框架只记账不失败。行内保留 locatorPath 供 background 存 uid 映射（background 下发前删掉）。
  function mergeFrameSnapshots(frameResults, maxElements) {
    const cap = typeof maxElements === 'number' && maxElements > 0 ? Math.floor(maxElements) : 200;
    const list = Array.isArray(frameResults) ? frameResults : [];
    const elements = [];
    const frames = [];
    let counter = 0;
    let truncated = false;
    let totalElements = 0;
    for (const fr of list) {
      const frameId = fr && typeof fr.frameId === 'number' ? fr.frameId : 0;
      const url = fr && typeof fr.url === 'string' ? fr.url : '';
      const reachable = !!(fr && fr.reachable);
      const specs = reachable && Array.isArray(fr.elements) ? fr.elements : [];
      totalElements += fr && typeof fr.totalElements === 'number' ? fr.totalElements : specs.length;
      if (fr && fr.truncated === true) truncated = true;
      let count = 0;
      for (const spec of specs) {
        if (!spec || typeof spec !== 'object' || isPasswordField(spec)) continue;
        if (elements.length >= cap) {
          truncated = true;
          continue;
        }
        counter += 1;
        const uid = frameId === 0 ? `e${counter}` : `f${frameId}e${counter}`;
        const row = serializeSnapshotElement(spec, uid);
        row.frameId = frameId;
        if (frameId !== 0) row.frameUrl = url;
        row.locatorPath = locatorCssPathForElement(spec);
        elements.push(row);
        count += 1;
      }
      frames.push({ frameId, url, reachable, count });
    }
    if (elements.length >= cap && totalElements > elements.length) truncated = true;
    return { elements, frames, truncated, totalElements };
  }

  const TAB_GROUP_COLORS = ['grey', 'blue', 'red', 'yellow', 'green', 'pink', 'purple', 'cyan'];

  // 标签组标题（展开自 Bot 显示名）：剔控制字符、去首尾空白、限长 40 字；为空回退 'pi-bot'。
  function sanitizeGroupLabel(label) {
    const text = String(label == null ? '' : label);
    let kept = '';
    for (let i = 0; i < text.length; i += 1) {
      const code = text.charCodeAt(i);
      if (code >= 32 && code !== 127) kept += text[i];
    }
    const cleaned = kept.trim().slice(0, 40).trim();
    return cleaned || 'pi-bot';
  }

  // 按组标题稳定选色（FNV-1a 低字节哈希）：同名同色，重启不变。
  function groupColorForLabel(label) {
    const s = sanitizeGroupLabel(label);
    let h = 2166136261;
    for (let i = 0; i < s.length; i += 1) {
      h ^= s.charCodeAt(i) & 0xff;
      h = Math.imul(h, 16777619) >>> 0;
    }
    return TAB_GROUP_COLORS[h % TAB_GROUP_COLORS.length];
  }

  // 目标矩形是否已完整落在视口内（容忍 1px 误差）；零尺寸/非法入参视为无需滚动。
  function needsScrollIntoView(rect, viewport) {
    if (!rect || !viewport) return false;
    const width = Number(viewport.width) || 0;
    const height = Number(viewport.height) || 0;
    if (!(width > 0 && height > 0)) return false;
    const left = Number(rect.left);
    const top = Number(rect.top);
    const right = rect.right != null ? Number(rect.right) : left + Number(rect.width);
    const bottom = rect.bottom != null ? Number(rect.bottom) : top + Number(rect.height);
    if (![left, top, right, bottom].every(Number.isFinite)) return false;
    if (!(right > left && bottom > top)) return false;
    const EPS = 1;
    return left < -EPS || top < -EPS || right > width + EPS || bottom > height + EPS;
  }

  // 文件控件是否被藏起来（display:none / visibility 隐藏 / opacity 0 / 零尺寸，任一命中即隐藏）。
  function fileInputHiddenState(raw) {
    const r = raw || {};
    const w = Number(r.width);
    const h = Number(r.height);
    return (
      r.display === 'none' ||
      r.visibility === 'hidden' ||
      r.visibility === 'collapse' ||
      Number(r.opacity) === 0 ||
      !(w > 0) ||
      !(h > 0)
    );
  }

  global.BrowserExtLogic = {
    isPasswordField,
    elementName,
    serializeSnapshotElement,
    isValueSettableField,
    stableIdentityForElement,
    locatorCssPathForElement,
    SNAPSHOT_SOFT_BUDGET_MS,
    SNAPSHOT_HARD_BUDGET_MS,
    snapshotBudgetState,
    mergeFrameSnapshots,
    isFileInput,
    FILE_CHOOSER_MESSAGE,
    isInteractiveLabelBarrier,
    classifyFileChooserPath,
    buildFileChooserBlockedResult,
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
    TAB_GROUP_COLORS,
    sanitizeGroupLabel,
    groupColorForLabel,
    needsScrollIntoView,
    fileInputHiddenState,
    isAllowedPairingOrigin,
    isSameLoopbackOrigin,
    validatePairMessage,
  };
})(globalThis);
