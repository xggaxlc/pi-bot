// 浏览器扩展的纯逻辑（无 DOM / chrome.* 依赖）：service worker 与 node 测试共用同一份。
// 测试里用 vm 把本文件当经典脚本跑一遍取 globalThis.BrowserExtLogic（见 test/browser-ext-logic.test.ts）。
(function (global) {
  'use strict';

  function isPasswordField(field) {
    return !!field && String(field.tag || '').toLowerCase() === 'input' && String(field.type || '').toLowerCase() === 'password';
  }

  // 敏感字段（纯函数，快照隐藏与填写/读取跳过共用）：
  // 1) type=password；
  // 2) autocomplete 精确命中支付/验证码语义（current-password/new-password/cc-number/cc-csc/cc-exp/one-time-code）；
  // 3) name/id/placeholder 的整词或连写命中（otp/mfa/2fa/captcha/cvv/cvc/ssn/passport/verification-code/
  //    verify-code/security-code/id-card/idcard/card-number，以及常见的 cc-number/cc-csc/cc-exp 写法）。
  // `code` 不单独算敏感：只有 name/id 里同时出现 otp/verify/sms 等语义时才算（避免优惠码 discount-code、
  // 邮编 postal-code 这类正常业务字段被误伤）；placeholder 不参与 `code` 规则。
  const SENSITIVE_AUTOCOMPLETE = new Set([
    'current-password',
    'new-password',
    'cc-number',
    'cc-csc',
    'cc-exp',
    'one-time-code',
  ]);
  const SENSITIVE_WORDS = new Set(['otp', 'mfa', '2fa', 'captcha', 'cvv', 'cvc', 'ssn', 'passport']);
  const SENSITIVE_PHRASES = new Set([
    'verification-code',
    'verify-code',
    'security-code',
    'card-number',
    'cardnumber',
    'cc-number',
    'cc-csc',
    'cc-exp',
    'id-card',
    'idcard',
  ]);
  const CODE_CONTEXT_WORDS = new Set(['otp', 'verify', 'verification', 'sms', 'mfa', '2fa', 'onetime', 'one-time']);
  const SENSITIVE_VALUE_MASK = '[已隐藏]';

  function splitFieldWords(value) {
    return String(value == null ? '' : value)
      .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(Boolean);
  }

  function containsWordPhrase(words, phrase) {
    const parts = phrase.split('-');
    for (let i = 0; i + parts.length <= words.length; i += 1) {
      let matched = true;
      for (let j = 0; j < parts.length; j += 1) {
        if (words[i + j] !== parts[j]) {
          matched = false;
          break;
        }
      }
      if (matched) return true;
    }
    return false;
  }

  function looksLikeVerificationCode(words) {
    return words.includes('code') && words.some((word) => CODE_CONTEXT_WORDS.has(word));
  }

  function isSensitiveField(field) {
    if (!field || typeof field !== 'object') return false;
    const tag = String(field.tag || '').toLowerCase();
    if (tag === 'input' && String(field.type || '').toLowerCase() === 'password') return true;

    const autocomplete = String(field.autocomplete || '').toLowerCase();
    if (
      autocomplete &&
      autocomplete
        .split(/\s+/)
        .some((token) => SENSITIVE_AUTOCOMPLETE.has(token) || token.startsWith('cc-exp-'))
    ) {
      return true;
    }

    for (const source of [field.nameAttr, field.domId, field.placeholder]) {
      const words = splitFieldWords(source);
      if (!words.length) continue;
      if (words.some((word) => SENSITIVE_WORDS.has(word))) return true;
      for (const phrase of SENSITIVE_PHRASES) {
        if (containsWordPhrase(words, phrase)) return true;
      }
    }
    return looksLikeVerificationCode([...splitFieldWords(field.nameAttr), ...splitFieldWords(field.domId)]);
  }

  // 元素可见名称：aria-label > 关联 label > 自身文本 > placeholder > value（密码框永不取 value，也不取任何文本；
  // 其它敏感字段保留标签/占位符，但不把当前值当作名称回显）。
  function elementName(field) {
    if (isPasswordField(field)) return '';
    const pick = (v) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '');
    return (
      pick(field.ariaLabel) ||
      pick(field.labelText) ||
      pick(field.text) ||
      pick(field.placeholder) ||
      (!isSensitiveField(field) &&
      (String(field.tag || '').toLowerCase() === 'input' || String(field.tag || '').toLowerCase() === 'textarea')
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
  // 敏感字段的值统一打码成 [已隐藏]；普通字段沿用名称回退（值可读）。
  function serializeSnapshotElement(raw, uid) {
    const sensitive = isSensitiveField(raw);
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
    if (sensitive) {
      base.sensitive = true;
      base.value = SENSITIVE_VALUE_MASK;
    }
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
  // 令牌走 WebSocket 子协议（见 wsTokenProtocol），地址里不再携带任何令牌：
  // 旧地址残留的 query/hash（包括历史遗留的 token 参数）一律清掉，避免明文进 URL/日志。
  function buildWsUrl(baseUrl, botId) {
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
    url.search = '';
    url.hash = '';
    if (botId) url.searchParams.set('botId', String(botId));
    return url.toString();
  }

  // WebSocket 子协议承载资产令牌：pibot.token.<token>。令牌形如 pbt_<base64url>，
  // 符合 RFC6455 子协议（HTTP token）字符集；非法字符直接拒绝，避免构造出坏握手。
  const WS_TOKEN_PROTOCOL_PREFIX = 'pibot.token.';
  function wsTokenProtocol(token) {
    const value = String(token == null ? '' : token).trim();
    if (!/^[A-Za-z0-9._~-]+$/.test(value)) throw new Error('资产 token 格式不合法');
    return `${WS_TOKEN_PROTOCOL_PREFIX}${value}`;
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

  // 目标标签解析决策（纯函数）：带 scope 且该 scope 尚无绑定、要操作非 Bot 组标签页时自动接管。
  // 返回 'use'（直接用）/ 'takeover'（接管显式 tab）/ 'takeover_active'（接管活动页）/ 'reject'。
  function decideTabResolution(input) {
    const s = input && typeof input === 'object' ? input : {};
    const hasWorkTab = s.hasWorkTab === true;
    const hasScope = s.hasScope === true;
    if (s.hasExplicitTab === true) {
      if (s.inWorkGroup === true) return 'use';
      if (!hasWorkTab && hasScope) return 'takeover';
      if (!hasWorkTab && !hasScope && (Number(s.knownGroupCount) || 0) === 0) return 'use';
      return 'reject';
    }
    if (hasWorkTab) return 'use';
    return hasScope ? 'takeover_active' : 'reject';
  }

  // 关闭目标分类（纯函数）：只认本对话自己的 pi-bot 分组。
  // 'user_tab'（不在任何标签组）/ 'no_scope_group'（本对话还没建组）/ 'other_group'（别的对话分组）/ 'in_scope_group'。
  function classifyCloseTarget(input) {
    const s = input && typeof input === 'object' ? input : {};
    const tabGroupId = typeof s.tabGroupId === 'number' ? s.tabGroupId : -1;
    const scopeGroupId = typeof s.scopeGroupId === 'number' ? s.scopeGroupId : null;
    if (tabGroupId < 0) return 'user_tab';
    if (scopeGroupId == null) return 'no_scope_group';
    return tabGroupId === scopeGroupId ? 'in_scope_group' : 'other_group';
  }

  // 关闭动作决策（纯函数）：目标已不存在按幂等成功；没有绑定且没点名 tabId 时无事可做；
  // 只有分组归属校验通过才真正关闭，其余一律拒绝（不关闭、不动别的分组）。
  function decideCloseAction(input) {
    const s = input && typeof input === 'object' ? input : {};
    if (s.tabExists === false) return 'already_closed';
    if (s.explicitTab !== true && s.hasWorkTab !== true) return 'no_work_tab';
    return s.target === 'in_scope_group' ? 'close' : 'reject';
  }

  // 关闭后是否解除 scope→tabId 绑定：关掉的正是该 scope 绑定的工作页才解绑。
  function shouldUnbindAfterClose(input) {
    const s = input && typeof input === 'object' ? input : {};
    return (
      typeof s.closedTabId === 'number' &&
      typeof s.boundTabId === 'number' &&
      s.closedTabId === s.boundTabId
    );
  }

  // 私有/本机地址判定（纯函数）：loopback、RFC1918、CGNAT（Tailscale 100.64/10）、
  // 链路本地与 .local/.localhost 视为局域网；其余按公网处理。
  function isPrivateHost(hostname) {
    const host = String(hostname == null ? '' : hostname).trim().toLowerCase().replace(/^\[|\]$/g, '');
    if (!host) return false;
    if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return true;
    if (host === '::1' || host === '0:0:0:0:0:0:0:1') return true;
    const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (v4) {
      const octets = v4.slice(1).map(Number);
      if (octets.some((n) => n > 255)) return false;
      const [a, b] = octets;
      if (a === 127 || a === 10) return true;
      if (a === 192 && b === 168) return true;
      if (a === 172 && b >= 16 && b <= 31) return true;
      if (a === 169 && b === 254) return true;
      if (a === 100 && b >= 64 && b <= 127) return true;
      return false;
    }
    if (/^f[cd][0-9a-f]{0,2}:/.test(host) || /^fe[89ab][0-9a-f]?:/.test(host)) return true;
    return false;
  }

  // 弹窗登录地址归一（纯函数）：接受带/不带协议的主机，仅允许 http/https。
  // 公网地址强制 https；loopback/私有网段/.local 的 http 放行并标记 insecureLan（局域网明文）。
  function normalizeServerUrl(input) {
    const raw = String(input == null ? '' : input).trim();
    if (!raw) return { ok: false, code: 'empty' };
    const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`;
    let u;
    try {
      u = new URL(withScheme);
    } catch {
      return { ok: false, code: 'invalid_url' };
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return { ok: false, code: 'unsupported_protocol' };
    if (!u.hostname || u.username || u.password) return { ok: false, code: 'invalid_url' };
    const privateHost = isPrivateHost(u.hostname);
    if (u.protocol === 'http:' && !privateHost) return { ok: false, code: 'public_http_forbidden' };
    return {
      ok: true,
      baseUrl: `${u.protocol}//${u.host}`,
      wsUrl: `${u.protocol === 'https:' ? 'wss:' : 'ws:'}//${u.host}/api/ext/ws`,
      insecureLan: u.protocol === 'http:',
      privateHost,
    };
  }

  // 弹窗状态行的地址展示：只保留 host[:port]，不带协议与路径。
  function serverAddressLabel(input) {
    const normalized = normalizeServerUrl(input);
    if (!normalized.ok) return '';
    return normalized.baseUrl.replace(/^https?:\/\//i, '');
  }

  // 浏览器名称（弹窗必填）：折叠空白、限长 30（按码点），空名返回 name_required。
  const BROWSER_NAME_MAX_LENGTH = 30;
  function normalizeBrowserName(input) {
    const text = Array.from(String(input == null ? '' : input).replace(/\s+/g, ' ').trim())
      .slice(0, BROWSER_NAME_MAX_LENGTH)
      .join('')
      .trim();
    if (!text) return { ok: false, code: 'name_required' };
    return { ok: true, name: text };
  }

  // UA-CH 品牌名归一：只认 Chrome / Microsoft Edge / Brave / Opera（Chromium 不算独立品牌）。
  const BROWSER_BRAND_PATTERNS = [
    [/^google chrome$/i, 'Chrome'],
    [/^chrome$/i, 'Chrome'],
    [/^microsoft edge$/i, 'Microsoft Edge'],
    [/^brave$/i, 'Brave'],
    [/^opera$/i, 'Opera'],
  ];
  function pickBrowserBrand(brands) {
    if (!Array.isArray(brands)) return '';
    for (const [pattern, label] of BROWSER_BRAND_PATTERNS) {
      for (const entry of brands) {
        const brand = String((entry && entry.brand) || '').trim();
        if (brand && pattern.test(brand)) return label;
      }
    }
    return '';
  }

  // 弹窗默认名：操作系统 + 浏览器品牌（如 `macOS · Chrome`）；接口不可用或拿不到品牌时退回「浏览器」。
  function defaultBrowserName(userAgentData) {
    const platform =
      userAgentData && typeof userAgentData.platform === 'string' ? userAgentData.platform.trim() : '';
    const brand = pickBrowserBrand(userAgentData && userAgentData.brands);
    if (!platform || !brand) return '浏览器';
    return `${platform} · ${brand}`;
  }

  // pair 请求体（单一构造点，便于测试断言 label/baseLabel 一定随请求发送）。
  function buildPairRequestBody(input) {
    const s = input && typeof input === 'object' ? input : {};
    return {
      instanceId: String(s.instanceId == null ? '' : s.instanceId),
      password: typeof s.password === 'string' ? s.password : '',
      label: String(s.label == null ? '' : s.label),
      baseLabel: typeof s.baseLabel === 'string' ? s.baseLabel : '',
    };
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
    isSensitiveField,
    SENSITIVE_VALUE_MASK,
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
    WS_TOKEN_PROTOCOL_PREFIX,
    wsTokenProtocol,
    decideWorkTabAction,
    scopeKeyForConversation,
    workTabForScope,
    TAB_GROUP_COLORS,
    sanitizeGroupLabel,
    groupColorForLabel,
    needsScrollIntoView,
    fileInputHiddenState,
    decideTabResolution,
    classifyCloseTarget,
    decideCloseAction,
    shouldUnbindAfterClose,
    isPrivateHost,
    normalizeServerUrl,
    serverAddressLabel,
    BROWSER_NAME_MAX_LENGTH,
    normalizeBrowserName,
    pickBrowserBrand,
    defaultBrowserName,
    buildPairRequestBody,
  };
})(globalThis);
