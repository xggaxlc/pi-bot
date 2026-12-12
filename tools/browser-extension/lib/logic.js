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
      ariaLabel: String(raw.ariaLabel || '').replace(/\s+/g, ' ').trim().slice(0, 200),
      type: String(raw.type || ''),
      disabled: raw.disabled === true,
      readOnly: raw.readOnly === true,
      isValueSettable: isValueSettableField(raw),
      identity: stableIdentityForElement(raw),
      inViewport: raw.inViewport === true,
      // find 匹配与摘要要用的可见文本/属性（快照正文不打印这些字段，只随行带出）。
      text: String(raw.text || '').replace(/\s+/g, ' ').trim().slice(0, 200),
      // 同名控件（列表每行的「编辑」）靠附近行文本区分是哪一行；只在 find 正文里打印，快照正文不打印。
      rowText: nearbyRowText(raw.rowText),
      labelText: String(raw.labelText || '').replace(/\s+/g, ' ').trim().slice(0, 200),
      placeholder: String(raw.placeholder || '').slice(0, 120),
      testId: String(raw.testId || '').slice(0, 120),
      inScope: raw.inScope !== false,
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
  // inScopeGroup：这个 tab 在本 scope 自己的组里；inOtherScopeGroup：它记在别的对话名下（跨对话越权，必须拒）。
  // 返回 'use'（直接用）/ 'takeover'（接管显式 tab）/ 'takeover_active'（接管活动页）/
  // 'reject_foreign'（别的对话的工作页）/ 'reject'。
  function decideTabResolution(input) {
    const s = input && typeof input === 'object' ? input : {};
    const hasWorkTab = s.hasWorkTab === true;
    const hasScope = s.hasScope === true;
    if (s.hasExplicitTab === true) {
      if (s.inScopeGroup === true) return 'use';
      if (s.inOtherScopeGroup === true) return 'reject_foreign';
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
  // 默认**不按个数截断**（uid 必须覆盖整页，后面靠字符预算裁剪列表）；只有显式传 maxElements 才截断。
  // 行内保留 locatorPath 供 background 存 uid 映射（background 下发前删掉）。
  function mergeFrameSnapshots(frameResults, maxElements) {
    const cap =
      typeof maxElements === 'number' && maxElements > 0 ? Math.floor(maxElements) : Number.POSITIVE_INFINITY;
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

  // ------------------------------------------------------------------ 快照分页 / uid 世代

  // 快照列表的字符预算：只裁剪「列出」范围，不影响 uid 分配。按行估算（与平台格式化后的行宽接近）。
  // 默认值（disabled=false / viewport=true）不再进正文，所以每行只算 uid/role/name 与分隔符的固定开销；
  // 偏离默认值的那两个标记才计长度——估得准，同样的 9000 字符预算就能多列几个元素。
  const SNAPSHOT_CHAR_BUDGET = 9000;

  function estimateSnapshotRowChars(row) {
    const r = row && typeof row === 'object' ? row : {};
    let chars =
      8 +
      String(r.uid || '').length +
      String(r.role || r.tag || '').length +
      String(r.name || '').length +
      (r.type ? 8 + String(r.type).length : 0) +
      (r.kind === 'file' ? 12 + String(r.accept || '').length : 0) +
      (r.sensitive ? 6 : 0) +
      (r.isValueSettable ? 6 : 0) +
      (r.readOnly ? 6 : 0) +
      (r.disabled === true ? 14 : 0) +
      (r.inViewport === false ? 16 : 0) +
      (typeof r.frameId === 'number' && r.frameId !== 0 ? 14 : 0);
    return chars;
  }

  // 分页窗口（纯函数）：offset 只决定从第几个可交互元素开始列，uid 早已全量分配；
  // 预算到达时停在上一行，并给出 nextOffset 供下一次继续。
  // 同名标注（纯函数）：收集完之后只对重复出现的 name 打标（一遍计数 + 一遍打标，不逐行重算整页）；
  // 名字唯一的行不加字段，避免给快照正文和字符预算加噪音。
  function markDuplicateNames(rows) {
    const list = Array.isArray(rows) ? rows : [];
    const counts = new Map();
    for (const row of list) {
      const name = String((row && row.name) || '').trim();
      if (name) counts.set(name, (counts.get(name) || 0) + 1);
    }
    const seen = new Map();
    return list.map((row) => {
      const name = String((row && row.name) || '').trim();
      const dupTotal = name ? counts.get(name) || 0 : 0;
      if (dupTotal < 2) return row;
      const dupIndex = (seen.get(name) || 0) + 1;
      seen.set(name, dupIndex);
      return { ...row, dupIndex, dupTotal };
    });
  }

  function snapshotPageWindow(rows, opts) {
    const list = Array.isArray(rows) ? rows : [];
    const o = opts && typeof opts === 'object' ? opts : {};
    const total = list.length;
    const offset = Number.isFinite(o.offset) && o.offset > 0 ? Math.floor(o.offset) : 0;
    const limit = Number.isFinite(o.limit) && o.limit > 0 ? Math.floor(o.limit) : Number.POSITIVE_INFINITY;
    const budget = Number.isFinite(o.budgetChars) && o.budgetChars > 0 ? Math.floor(o.budgetChars) : SNAPSHOT_CHAR_BUDGET;
    const out = [];
    let used = 0;
    let i = offset;
    const offsetOutOfRange = total > 0 && offset >= total;
    for (; i < total && out.length < limit; i += 1) {
      const cost = estimateSnapshotRowChars(list[i]);
      if (out.length > 0 && used + cost > budget) break;
      out.push(list[i]);
      used += cost;
    }
    const nextOffset = i < total ? i : null;
    return {
      rows: out,
      offset,
      endOffset: i,
      nextOffset,
      total,
      hasMore: nextOffset != null,
      budgetLimited: nextOffset != null && out.length < limit,
      offsetOutOfRange,
    };
  }

  // uid 世代：uid 尾部带 g<世代号>（e12g3 / f2e7g3）。旧世代 uid 直接判过期，避免与新元素同名误点。
  function uidGenerationOf(uid) {
    const match = /g(\d+)$/.exec(String(uid == null ? '' : uid));
    return match ? Number(match[1]) : null;
  }

  function applyUidGeneration(rows, generation) {
    const gen = Number.isInteger(generation) && generation > 0 ? generation : 1;
    return (Array.isArray(rows) ? rows : []).map((row) => ({ ...row, uid: `${row.uid}g${gen}` }));
  }

  // 元素身份指纹：role + 可访问名称 + 定位路径（不用坐标）。同代重取快照时指纹一致就沿用世代号。
  function snapshotRowFingerprint(row) {
    const r = row && typeof row === 'object' ? row : {};
    const name = typeof r.name === 'string' && r.name ? r.name : elementName(r);
    return [String(r.role || '').toLowerCase(), name, String(r.locatorPath || '')].join('|');
  }

  // uid 查找（纯函数）：命中返回 locator；未命中时区分「上一版快照的 uid」与「根本不存在的 uid」。
  function classifyUidLookup(record, uid) {
    const rec = record && typeof record === 'object' ? record : null;
    const locator = rec && rec.uids ? rec.uids[uid] : undefined;
    if (locator) return { ok: true, locator };
    const generation = uidGenerationOf(uid);
    const current = rec && Number.isInteger(rec.generation) ? rec.generation : null;
    if (generation != null && current != null && generation !== current) {
      return { ok: false, code: 'stale_generation', generation, current };
    }
    return { ok: false, code: 'stale_uid' };
  }

  // 世代决策（纯函数）：previous 是上一次快照落盘的 { generation, fingerprints }，
  // counterGeneration 是该标签页的世代计数器（pibot:uidgen:<tabId>，见 sw/state.js）。
  // 计数器跨导航保留：导航清掉 uid 表时把它推进到「旧文档最后一代 + 1」，新文档第一次取快照
  // 直接消费这个号，而不是从 1 重新开始（#842：导航前后同一元素的 uid 字符串完全相同，
  // 旧 uid 会解析成功并点到新页元素，stale 检测形同虚设）。
  // 规则：base = max(计数器, 上一份记录的世代)；没有上一份记录时返回 base（导航预留的号，
  // 全新标签页 base 为 0 → 第 1 代）；有记录且世代 == base、行指纹完全一致才沿用，否则 base + 1。
  // 记录世代 < base（导航推进了计数器，但旧记录没删掉/删失败）时绝不沿用：那些 uid 属于旧文档。
  function planSnapshotGeneration(previous, rows, counterGeneration) {
    const prev = previous && typeof previous === 'object' ? previous : null;
    const counter = Number.isInteger(counterGeneration) && counterGeneration > 0 ? counterGeneration : 0;
    const prevGen = prev && Number.isInteger(prev.generation) && prev.generation > 0 ? prev.generation : 0;
    const base = Math.max(counter, prevGen);
    const prevFingerprints =
      prev && prev.fingerprints && typeof prev.fingerprints === 'object' ? prev.fingerprints : null;
    const list = Array.isArray(rows) ? rows : [];
    const fingerprints = {};
    let complete = true;
    for (const row of list) {
      if (!row || typeof row !== 'object' || !row.uid) {
        complete = false;
        continue;
      }
      fingerprints[row.uid] = snapshotRowFingerprint(row);
    }
    if (!prev) return { generation: Math.max(base, 1), reused: false, fingerprints };
    if (!prevGen || !prevFingerprints || !complete) {
      return { generation: base + 1, reused: false, fingerprints };
    }
    const prevKeys = Object.keys(prevFingerprints);
    const currentKeys = Object.keys(fingerprints);
    let same = prevKeys.length === currentKeys.length;
    if (same) {
      for (const key of currentKeys) {
        if (prevFingerprints[key] !== fingerprints[key]) {
          same = false;
          break;
        }
      }
    }
    if (same && prevGen === base) return { generation: base, reused: true, fingerprints };
    return { generation: base + 1, reused: false, fingerprints };
  }

  // ------------------------------------------------------------------ 下拉选值

  function normalizeOptionText(value) {
    return String(value == null ? '' : value)
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
  }

  function normalizeSelectOption(option, index) {
    const o = option && typeof option === 'object' ? option : {};
    return {
      index: typeof index === 'number' ? index : o.index,
      label: String(o.label == null ? '' : o.label).replace(/\s+/g, ' ').trim(),
      value: String(o.value == null ? '' : o.value),
      disabled: o.disabled === true,
    };
  }

  // 选项匹配（纯函数）：index 最直接；label 优先于 value；每类先原样精确、再归一化、最后包含。
  // 命中的选项 disabled 时立刻拒绝，不继续往后找「长得像」的可选项。
  function resolveSelectOption(options, query) {
    const list = Array.isArray(options) ? options : [];
    const q = query && typeof query === 'object' ? query : {};
    if (Number.isInteger(q.index)) {
      if (q.index < 0 || q.index >= list.length) {
        return { ok: false, code: 'option_out_of_range', index: q.index };
      }
      const option = normalizeSelectOption(list[q.index], q.index);
      if (option.disabled) return { ok: false, code: 'option_disabled', option };
      return { ok: true, option, matchedBy: 'index' };
    }
    const hasLabel = typeof q.label === 'string' && q.label.trim() !== '';
    const hasValue = typeof q.value === 'string' && q.value.trim() !== '';
    if (!hasLabel && !hasValue) return { ok: false, code: 'missing_selector' };
    const field = hasLabel ? 'label' : 'value';
    const wanted = String(hasLabel ? q.label : q.value);
    const wantedNorm = normalizeOptionText(wanted);
    const stages = [
      {
        name: 'exact',
        hit: (option) => String(field === 'label' ? option.label : option.value) === wanted,
      },
      {
        name: 'normalized',
        hit: (option) => normalizeOptionText(field === 'label' ? option.label : option.value) === wantedNorm,
      },
      {
        name: 'contains',
        hit: (option) => normalizeOptionText(field === 'label' ? option.label : option.value).includes(wantedNorm),
      },
    ];
    for (const stage of stages) {
      for (let i = 0; i < list.length; i += 1) {
        const option = normalizeSelectOption(list[i], i);
        if (!stage.hit(option)) continue;
        if (option.disabled) return { ok: false, code: 'option_disabled', option };
        return { ok: true, option, matchedBy: `${field}_${stage.name}` };
      }
    }
    return { ok: false, code: 'option_not_found', field, wanted };
  }

  // 选项清单文案（找不到选项/自定义下拉打开后列候选）：最多列 max 个 + 总数。
  function formatSelectOptions(options, max) {
    const list = Array.isArray(options) ? options : [];
    const limit = typeof max === 'number' && max > 0 ? Math.floor(max) : 20;
    const shown = list.slice(0, limit).map((raw, i) => {
      const option = normalizeSelectOption(raw, i);
      return `「${option.label || '（空）'}」${option.value ? `(value=${option.value})` : ''}${option.disabled ? '[禁用]' : ''}`;
    });
    const head = shown.length ? shown.join('、') : '（没有可见选项）';
    return {
      total: list.length,
      shown: shown.length,
      text: list.length > shown.length ? `${head}…等共 ${list.length} 个` : `${head}（共 ${list.length} 个）`,
    };
  }

  // 自定义下拉提交判定（纯函数）：触发器显示值没变 = 只高亮没提交；变了且包含目标文本 = 已提交。
  function dropdownCommitVerdict(input) {
    const s = input && typeof input === 'object' ? input : {};
    const before = normalizeOptionText(s.before);
    const after = normalizeOptionText(s.after);
    const label = normalizeOptionText(s.label);
    if (!after) return { committed: false, reason: 'no_display' };
    if (after === before) return { committed: false, reason: 'unchanged' };
    if (label && after.includes(label)) return { committed: true, reason: 'label_visible' };
    return { committed: true, reason: 'changed' };
  }

  // ------------------------------------------------------------------ 语义查找

  function containsLoose(haystack, needle) {
    const text = normalizeOptionText(needle);
    return !!text && normalizeOptionText(haystack).includes(text);
  }

  function findRowMatches(row, criteria) {
    const r = row && typeof row === 'object' ? row : {};
    const c = criteria && typeof criteria === 'object' ? criteria : {};
    if (typeof c.text === 'string' && c.text.trim()) {
      if (!containsLoose(r.text || '', c.text)) return false;
    }
    if (typeof c.role === 'string' && c.role.trim()) {
      if (String(r.role || '').toLowerCase() !== c.role.trim().toLowerCase()) return false;
    }
    if (typeof c.label === 'string' && c.label.trim()) {
      const labelText = [r.labelText, r.ariaLabel].filter(Boolean).join(' | ');
      if (!containsLoose(labelText, c.label)) return false;
    }
    if (typeof c.placeholder === 'string' && c.placeholder.trim()) {
      if (!containsLoose(r.placeholder || '', c.placeholder)) return false;
    }
    if (typeof c.testid === 'string' && c.testid.trim()) {
      const ids = [r.testId, r.testid, r.dataTestId].filter(Boolean).map(String);
      const wanted = c.testid.trim();
      if (!ids.some((id) => id === wanted || containsLoose(id, wanted))) return false;
    }
    return true;
  }

  // 「附近行文本」：最近的祖先行文本，做一次性空白清理后截断。同名按钮光看名字分不出第几行，
  // 模型靠这一行文本才知道点的是哪条记录。
  const NEARBY_TEXT_MAX = 40;

  function nearbyRowText(value) {
    const text = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
    return text.length > NEARBY_TEXT_MAX ? text.slice(0, NEARBY_TEXT_MAX).trim() : text;
  }

  function summarizeFindRow(row) {
    const r = row && typeof row === 'object' ? row : {};
    return {
      uid: String(r.uid || ''),
      tag: String(r.tag || '').toLowerCase(),
      role: String(r.role || ''),
      name: elementName(r).slice(0, 120),
      text: String(r.text || '').replace(/\s+/g, ' ').trim().slice(0, 120),
      type: String(r.type || ''),
      disabled: r.disabled === true,
      isValueSettable: isValueSettableField(r),
      inViewport: r.inViewport === true,
      testId: String(r.testId || ''),
      nearby: nearbyRowText(r.rowText || r.nearby),
    };
  }

  // 查找（纯函数）：所有给定字段取交集；最多返回 limit 条，同时给出总命中数。
  // 每条带「匹配 i/N」（按文档顺序，N 是真实命中数）：同名结果靠序号区分，避免点错。
  function matchFindRows(rows, criteria, limit) {
    const list = Array.isArray(rows) ? rows : [];
    const max = Number.isFinite(limit) && limit > 0 ? Math.min(50, Math.floor(limit)) : 10;
    const matched = [];
    let totalMatched = 0;
    for (const row of list) {
      if (!row || typeof row !== 'object') continue;
      if (!findRowMatches(row, criteria)) continue;
      totalMatched += 1;
      if (matched.length < max) matched.push(summarizeFindRow(row));
    }
    for (let i = 0; i < matched.length; i += 1) {
      matched[i].matchIndex = i + 1;
      matched[i].matchTotal = totalMatched;
    }
    return { matches: matched, totalMatched, limited: totalMatched > matched.length };
  }

  // 零命中的相近候选：同文本前缀优先，其次同 role 前几个；最多 3 条。
  function suggestFindRows(rows, criteria, max) {
    const list = Array.isArray(rows) ? rows : [];
    const c = criteria && typeof criteria === 'object' ? criteria : {};
    const limit = Number.isFinite(max) && max > 0 ? Math.floor(max) : 3;
    const out = [];
    const seen = new Set();
    const push = (row) => {
      if (!row || out.length >= limit) return;
      const uid = String(row.uid || '');
      if (!uid || seen.has(uid)) return;
      seen.add(uid);
      out.push(summarizeFindRow(row));
    };
    const text = typeof c.text === 'string' ? normalizeOptionText(c.text) : '';
    if (text) {
      for (const row of list) {
        const name = normalizeOptionText(elementName(row));
        const visible = normalizeOptionText(row.text || '');
        if ((name && name.startsWith(text)) || (visible && visible.startsWith(text))) push(row);
      }
    }
    const role = typeof c.role === 'string' ? c.role.trim().toLowerCase() : '';
    if (role) {
      for (const row of list) {
        if (String(row.role || '').toLowerCase() === role) push(row);
      }
    }
    return out;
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

  // ------------------------------------------------------------------ 等待收敛（browser_wait）

  // 四种等待条件；判定全部在这里做（纯函数），页面侧只负责「采样」事实，SW 只负责切片轮询。
  const WAIT_CONDITIONS = ['load', 'networkIdle', 'domSettled', 'elementReady'];
  const WAIT_TIMEOUT_DEFAULT_MS = 5000;
  const WAIT_TIMEOUT_MAX_MS = 30000;
  // 静默窗口默认值：网络空闲 500ms（够挡住「请求 A 结束、请求 B 才开始」的间隙），DOM 稳定 150ms。
  const WAIT_QUIET_DEFAULT_MS = { networkIdle: 500, domSettled: 150 };

  function normalizeWaitCondition(value) {
    const raw = String(value == null ? '' : value).trim();
    return WAIT_CONDITIONS.includes(raw) ? raw : null;
  }

  function clampWaitTimeout(ms) {
    if (typeof ms !== 'number' || !Number.isFinite(ms)) return WAIT_TIMEOUT_DEFAULT_MS;
    return Math.min(WAIT_TIMEOUT_MAX_MS, Math.max(200, Math.floor(ms)));
  }

  // idleMs 只对 networkIdle / domSettled 有意义；没给或非法时用该条件的默认静默窗口。
  function waitQuietMs(condition, ms) {
    // load / elementReady 没有「静默窗口」这个概念：给 0，别把 idleMs 混进去。
    const fallback = WAIT_QUIET_DEFAULT_MS[condition] || 0;
    if (!fallback) return 0;
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return fallback;
    return Math.min(10000, Math.floor(ms));
  }

  function normalizeNameForMatch(value) {
    return String(value == null ? '' : value).replace(/\s+/g, ' ').trim().toLowerCase();
  }

  // 元素就绪判定（纯函数）：页面侧只报事实（存在/可见/禁用/中心点被谁挡住），这里给结论和原因。
  function elementReadyVerdict(facts) {
    const f = facts && typeof facts === 'object' ? facts : {};
    const reasons = [];
    if (f.found !== true) reasons.push('missing');
    else {
      if (f.visible !== true) reasons.push('hidden');
      if (f.disabled === true) reasons.push('disabled');
      if (f.centerInViewport !== true) reasons.push('out_of_view');
      if (f.covered === true) reasons.push('covered');
    }
    return { ready: reasons.length === 0, reasons, coveredBy: String(f.coveredBy || '') };
  }

  const ELEMENT_BLOCK_TEXT = {
    missing: '元素已不在页面上',
    hidden: '元素不可见（尺寸为 0 或被样式隐藏）',
    disabled: '元素处于禁用状态',
    out_of_view: '元素中心点不在可视区域内',
    covered: '元素中心点被其他元素盖住',
  };

  // 把「哪一项不满足」翻成一句人话；给 browser_wait 的超时回执与 browser_act 的失败原因共用。
  function describeElementBlock(verdict) {
    const v = verdict && typeof verdict === 'object' ? verdict : {};
    const parts = (Array.isArray(v.reasons) ? v.reasons : []).map((r) => ELEMENT_BLOCK_TEXT[r] || String(r));
    if (v.coveredBy) parts.push(`挡住它的是 ${v.coveredBy}`);
    return parts.join('；');
  }

  function shortUrlForNote(url) {
    const raw = String(url == null ? '' : url);
    if (!raw) return '';
    try {
      const u = new URL(raw);
      const path = `${u.pathname || '/'}${u.search || ''}`;
      return path.length > 60 ? `${path.slice(0, 60)}…` : path;
    } catch {
      return raw.length > 60 ? `${raw.slice(0, 60)}…` : raw;
    }
  }

  // 超时时必须说清「现在是什么状态」，不能只说超时（这是这条 wait 的核心要求）。
  function describeWaitState(condition, sample) {
    const s = sample && typeof sample === 'object' ? sample : {};
    if (condition === 'load') {
      return `页面还没加载完（当前 readyState=${String(s.readyState || 'unknown')}）`;
    }
    if (condition === 'networkIdle') {
      const inflight = Number(s.inflight) || 0;
      const pending = Array.isArray(s.pending) ? s.pending : [];
      if (inflight > 0) {
        const list = pending
          .slice(0, 3)
          .map((p) => {
            const url = shortUrlForNote(p && p.url);
            const age = Math.round(Number(p && p.ageMs) || 0);
            return `${url || '请求'}（已 ${age}ms）`;
          })
          .join('、');
        return `还有 ${inflight} 个请求没结束${list ? `：${list}${inflight > 3 ? ' 等' : ''}` : ''}`;
      }
      return `没有在飞请求，但静默时间只有 ${Math.round(Number(s.quietMs) || 0)}ms（阈值 ${Number(s.idleMs) || 0}ms）`;
    }
    if (condition === 'domSettled') {
      return `页面还在变：最后一次 DOM 变更在 ${Math.round(Number(s.quietMs) || 0)}ms 前（静默阈值 ${Number(s.idleMs) || 0}ms）`;
    }
    if (condition === 'elementReady') {
      const facts = s.facts && typeof s.facts === 'object' ? s.facts : s;
      const verdict = elementReadyVerdict(facts);
      const name = facts.name ? `「${String(facts.name).slice(0, 40)}」` : '';
      return `元素${name}还不能用：${describeElementBlock(verdict) || '未知原因'}`;
    }
    return '未知条件';
  }

  // 单次采样的判定：done=true 表示这次等待可以带着 reason 返回了。
  function waitVerdict(condition, sample, opts) {
    const s = sample && typeof sample === 'object' ? sample : {};
    const idleMs = Number(opts && opts.idleMs) || 0;
    if (condition === 'load') {
      if (s.readyState === 'complete') return { done: true, reason: 'load', detail: '' };
      return { done: false, reason: 'pending', detail: describeWaitState('load', s) };
    }
    if (condition === 'networkIdle') {
      // 页面没有请求计数（扩展装好前的旧页面 / 注入失败）时不假装精确：如实带回 available=false。
      if (s.available === false) {
        return { done: true, reason: 'idle', detail: '该页面没有请求计数，按「没有在飞请求」处理' };
      }
      const inflight = Number(s.inflight) || 0;
      const quietMs = Number(s.quietMs) || 0;
      if (inflight === 0 && quietMs >= idleMs) return { done: true, reason: 'idle', detail: '' };
      return { done: false, reason: 'pending', detail: describeWaitState('networkIdle', { ...s, idleMs }) };
    }
    if (condition === 'domSettled') {
      const quietMs = Number(s.quietMs) || 0;
      if (quietMs >= idleMs) return { done: true, reason: 'settled', detail: '' };
      return { done: false, reason: 'pending', detail: describeWaitState('domSettled', { ...s, idleMs }) };
    }
    if (condition === 'elementReady') {
      // 兼容两种形状：页面侧直接回事实（SW 传 sample），单测/旧调用用 { facts } 包一层。
      const verdict = elementReadyVerdict(s.facts && typeof s.facts === 'object' ? s.facts : s);
      if (verdict.ready) return { done: true, reason: 'ready', detail: '' };
      return { done: false, reason: 'pending', detail: describeWaitState('elementReady', { ...s, verdict }) };
    }
    return { done: false, reason: 'pending', detail: '未知条件' };
  }

  // ------------------------------------------------------------------ 引用失效重锚

  // 记录的锚点：role + 可访问名 + DOM 路径（不用坐标，重渲染后仍可对照）。
  function snapshotAnchorForRow(row) {
    const r = row && typeof row === 'object' ? row : {};
    return {
      role: String(r.role || ''),
      name: String(r.name || ''),
      path: String(r.locatorPath || ''),
      tag: String(r.tag || ''),
      frameId: typeof r.frameId === 'number' ? r.frameId : 0,
    };
  }

  // 重锚（纯函数）：最新快照里按 role + 可访问名找；同名多个时只接受「路径也唯一对上」的那一个。
  // 零命中 / 多命中都判过期——宁可让 Bot 重取快照，也不要在同页两个「提交」里点错一个。
  function reanchorDecision(anchor, rows) {
    const a = anchor && typeof anchor === 'object' ? anchor : null;
    const list = Array.isArray(rows) ? rows : [];
    const name = normalizeNameForMatch(a && a.name);
    const role = normalizeNameForMatch(a && a.role);
    const path = String((a && a.path) || '');
    if (!a || !name) {
      return { ok: false, code: 'no_match', matchedBy: '', count: 0, candidateCount: 0 };
    }
    const sameName = list.filter(
      (row) => row && normalizeNameForMatch(row.name) === name && normalizeNameForMatch(row.role) === role,
    );
    if (sameName.length === 1) {
      return {
        ok: true,
        code: 'ok',
        matchedBy: path && String(sameName[0].locatorPath || '') === path ? 'name+path' : 'name',
        count: 1,
        candidateCount: 1,
        row: sameName[0],
      };
    }
    if (sameName.length > 1) {
      const byPath = sameName.filter((row) => path && String(row.locatorPath || '') === path);
      if (byPath.length === 1) {
        return { ok: true, code: 'ok', matchedBy: 'name+path', count: 1, candidateCount: sameName.length, row: byPath[0] };
      }
      return { ok: false, code: 'ambiguous', matchedBy: '', count: 0, candidateCount: sameName.length };
    }
    return { ok: false, code: 'no_match', matchedBy: '', count: 0, candidateCount: 0 };
  }

  // ------------------------------------------------------------------ 批量操作（browser_act）

  const ACT_ACTIONS = ['click', 'fill', 'select', 'press', 'hover', 'scroll', 'wait'];
  const ACT_MAX_STEPS = 20;

  // 批量步骤校验（纯函数）：错误信息要能直接念给模型听——第几步、什么动作、缺什么。
  function normalizeActSteps(steps) {
    if (!Array.isArray(steps) || steps.length === 0) {
      return { ok: false, code: 'missing_steps', message: 'steps 不能为空：至少 1 步（最多 20 步）。' };
    }
    if (steps.length > ACT_MAX_STEPS) {
      return {
        ok: false,
        code: 'too_many_steps',
        message: `一次最多 ${ACT_MAX_STEPS} 步，收到 ${steps.length} 步：请拆成多次 browser_act。`,
      };
    }
    const out = [];
    for (let i = 0; i < steps.length; i += 1) {
      const raw = steps[i];
      const step = raw && typeof raw === 'object' ? raw : {};
      const action = String(step.action || '').trim();
      const at = `第 ${i + 1} 步`;
      if (!ACT_ACTIONS.includes(action)) {
        return {
          ok: false,
          code: 'bad_step',
          index: i + 1,
          message: `${at} action 不支持「${action || '空'}」：只能是 ${ACT_ACTIONS.join(' / ')}。`,
        };
      }
      const uid = typeof step.uid === 'string' ? step.uid.trim() : '';
      if ((action === 'click' || action === 'fill' || action === 'hover') && !uid) {
        return { ok: false, code: 'bad_step', index: i + 1, message: `${at}（${action}）缺 uid：先取快照拿 uid 再操作。` };
      }
      if (action === 'fill' && typeof step.text !== 'string') {
        return { ok: false, code: 'bad_step', index: i + 1, message: `${at}（fill）缺 text：要填的文本必须是字符串。` };
      }
      if (action === 'select') {
        if (!uid) return { ok: false, code: 'bad_step', index: i + 1, message: `${at}（select）缺 uid：先取快照拿 uid 再选。` };
        const hasLabel = typeof step.label === 'string' && step.label.trim() !== '';
        const hasValue = typeof step.value === 'string' && step.value.trim() !== '';
        const hasIndex = Number.isInteger(step.index) && step.index >= 0;
        if (!hasLabel && !hasValue && !hasIndex) {
          return { ok: false, code: 'bad_step', index: i + 1, message: `${at}（select）需要 label / value / index 之一。` };
        }
      }
      if (action === 'press' && !String(step.key || '').trim()) {
        return { ok: false, code: 'bad_step', index: i + 1, message: `${at}（press）缺 key：例如 Enter / Tab / Escape。` };
      }
      if (action === 'scroll' && !uid && !String(step.direction || '').trim()) {
        return { ok: false, code: 'bad_step', index: i + 1, message: `${at}（scroll）需要 uid 或 direction（up/down）。` };
      }
      if (action === 'wait') {
        const condition = normalizeWaitCondition(step.condition);
        if (!condition) {
          return {
            ok: false,
            code: 'bad_step',
            index: i + 1,
            message: `${at}（wait）condition 只能是 load / networkIdle / domSettled / elementReady。`,
          };
        }
        if (condition === 'elementReady' && !uid) {
          return { ok: false, code: 'bad_step', index: i + 1, message: `${at}（wait/elementReady）需要 uid。` };
        }
      }
      out.push({ ...step, action, uid });
    }
    return { ok: true, steps: out };
  }

  // 每一步的一行回执（纯函数）：成功给「做了什么 + 关键回读」，失败由调用方拼。
  function actStepSummary(action, result) {
    const r = result && typeof result === 'object' ? result : {};
    const notes = [];
    if (r.reanchored === true) notes.push('已按名称重新定位');
    const withNotes = (base) => `${base}${notes.length ? `（${notes.join('；')}）` : ''}`;
    if (action === 'click') {
      if (r.blocked === true) return `未点击 ${String(r.uid || '')}：是文件选择口，改用 browser_upload`;
      const changed = r.changed && typeof r.changed === 'object' ? r.changed : {};
      // 一条括号里说清：重锚 + 结果（导航 / 文本变化 / 没变化），不要堆两对括号。
      const parts = [];
      if (r.reanchored === true) parts.push('已按名称重新定位');
      if (changed.urlChanged === true) parts.push(`页面已导航到 ${shortUrlForNote(changed.urlAfter) || '新地址'}`);
      else parts.push(changed.textChanged === true ? '可见文本有变化' : '未检测到变化');
      return `已点击 ${String(r.uid || '')}（${parts.join('；')}）`;
    }
    if (action === 'fill') {
      if (r.skipped === true) return withNotes(`已跳过 ${String(r.uid || '')}（敏感字段，未填写，提交时该字段会为空）`);
      const uid = String(r.uid || '');
      const name = String(r.name || '');
      return withNotes(`已填写 ${uid}${name ? `「${name}」` : ''}（${Number(r.valueLength) || 0} 字符）`);
    }
    if (action === 'select') {
      const label = r.selected && typeof r.selected === 'object' ? String(r.selected.label || r.selected.value || '') : '';
      if (r.committed !== true) return withNotes(`已高亮「${label}」但未提交`);
      return withNotes(`已选中「${label}」`);
    }
    if (action === 'press') return withNotes(`已按下 ${String(r.key || '')}`);
    if (action === 'hover') return withNotes(`已悬停 ${String(r.uid || '')}`);
    if (action === 'scroll') return withNotes(String(r.message || '已滚动'));
    if (action === 'wait') {
      return withNotes(`等待结束：${String(r.condition || '')}（${Number(r.elapsedMs) || 0}ms，${String(r.reason || '')}）`);
    }
    return withNotes('已完成');
  }

  // ------------------------------------------------------------------ 错误分类（click/fill/select/act 统一）

  const BROWSER_ERROR_CLASSES = ['covered', 'not_committed', 'timeout', 'navigated', 'stale_uid', 'fill_mismatch'];
  const BROWSER_ERROR_ADVICE = {
    covered: '先关掉浮层/弹窗，或把元素滚到可见位置再试。',
    not_committed: '下拉只高亮没提交：改用键盘方向键/回车确认，或先 browser_click 展开再点选项。',
    timeout: '可以调大 timeoutMs，或先用 browser_snapshot 看看页面卡在哪一步。',
    navigated: '页面已经换掉，重新取快照后再继续。',
    stale_uid: '元素已不在页面上，重新取快照后再试。',
    fill_mismatch: '填入的值没落到页面上：核对格式（日期/时间要固定写法）或字段长度限制（maxlength）后再试。',
  };

  // 错误分类（纯函数）：code 来自扩展，navigated 表示「这一步期间页面换了地址」。
  function classifyBrowserError(input) {
    const i = input && typeof input === 'object' ? input : {};
    const code = String(i.code || '');
    const navigated = i.navigated === true;
    let errorClass = 'failed';
    if (code === 'covered') errorClass = 'covered';
    else if (code === 'not_committed' || code === 'select_not_applied' || code === 'option_disabled' || code === 'option_not_found') {
      errorClass = code === 'not_committed' || code === 'select_not_applied' ? 'not_committed' : 'failed';
    } else if (code === 'timeout' || code === 'wait_timeout') errorClass = 'timeout';
    else if (code === 'fill_mismatch') errorClass = 'fill_mismatch';
    else if (code === 'stale_uid' || code === 'stale_generation' || code === 'missing_uid') {
      errorClass = navigated ? 'navigated' : 'stale_uid';
    }
    if (navigated && errorClass === 'failed') errorClass = 'navigated';
    return { errorClass, advice: BROWSER_ERROR_ADVICE[errorClass] || '可以先用 browser_snapshot 看看页面当前状态。' };
  }

  // ------------------------------------------------------------------ 填写回读比对（fill）

  // 日期/时间输入框只认固定格式：参数说明与回读校验共用这张表。
  const FILL_VALUE_FORMATS = {
    date: 'YYYY-MM-DD',
    time: 'HH:mm',
    'datetime-local': 'YYYY-MM-DDTHH:mm',
    month: 'YYYY-MM',
    week: 'YYYY-Www',
  };

  function fillValueFormatHint(type) {
    return FILL_VALUE_FORMATS[String(type || '').toLowerCase()] || '';
  }

  // 填写回读比对（纯函数）：`insertText` 自己不会报错，日期格式不对 / 被 maxlength 截断 / 整段没进去
  // 都只能靠回读值发现；否则「已填写 N 字符」就是假成功。
  function compareFillValue(input) {
    const i = input && typeof input === 'object' ? input : {};
    const expected = String(i.expected == null ? '' : i.expected);
    const actual = String(i.actual == null ? '' : i.actual);
    // 比对用完整值（actual），回执里回显用预览（preview，截断）：长文本不该把整段刷进上下文，
    // 但长度判定必须按完整值来，否则「240 字正常填入」会被预览的 200 字符判成没填够（#849）。
    const preview = String(i.preview == null ? actual : i.preview);
    const type = String(i.type || '').toLowerCase();
    const hint = fillValueFormatHint(type);
    // contenteditable 会带回行尾换行：只抹掉尾部空白，不做别的归一化（免得把真差异抹掉）。
    const want = expected.replace(/\s+$/, '');
    const got = actual.replace(/\s+$/, '');
    if (got === want) return { ok: true, code: '', message: '' };
    if (hint) {
      return {
        ok: false,
        code: 'fill_mismatch',
        message: `页面值是「${preview}」，与期望「${want}」不同：${type} 只认 ${hint} 格式，控件不接受其它写法`,
      };
    }
    if (!got) {
      return {
        ok: false,
        code: 'fill_mismatch',
        message: `页面回读是空的：期望 ${want.length} 字符，实际一个字也没进去`,
      };
    }
    if (got.length < want.length) {
      return {
        ok: false,
        code: 'fill_mismatch',
        message: `期望 ${want.length} 字符，页面实际只有 ${got.length} 字符（多半被 maxlength 截断）：实际值「${preview}」`,
      };
    }
    return { ok: false, code: 'fill_mismatch', message: `页面值是「${preview}」，与期望「${want}」不同` };
  }

  // ------------------------------------------------------------------ 设备模拟（第 17 个工具）
  // 只算「该下发哪些 CDP 命令」「参数合不合法」，不碰 chrome.*：SW 侧（sw/emulate.js）照着命令发，
  // node 单测直接断言命令序列。预设里的宽高是**竖屏基准**，orientation=landscape 时由这里对调。

  const EMULATE_MIN_SIDE = 200;
  const EMULATE_MAX_SIDE = 4000;
  const EMULATE_MIN_DPR = 1;
  const EMULATE_MAX_DPR = 3;
  /** 整页截图的输出边长上限（像素）：超过就整体等比缩小，不裁掉内容。 */
  const FULL_PAGE_MAX_SIDE = 4000;
  const EMULATE_UA_MAX_LENGTH = 512;

  const EMULATE_PRESETS = {
    'iphone-14': { label: 'iPhone 14', width: 390, height: 844, deviceScaleFactor: 3, mobile: true },
    ipad: { label: 'iPad', width: 768, height: 1024, deviceScaleFactor: 2, mobile: true },
    'desktop-1280': { label: '桌面 1280×800', width: 1280, height: 800, deviceScaleFactor: 1, mobile: false },
    'desktop-1920': { label: '桌面 1920×1080', width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false },
  };

  function emulatePresetNames() {
    return Object.keys(EMULATE_PRESETS);
  }

  function emulatePreset(name) {
    const key = String(name == null ? '' : name).trim().toLowerCase();
    if (!key) return null;
    const found = EMULATE_PRESETS[key];
    if (!found) return null;
    return {
      device: key,
      label: found.label,
      width: found.width,
      height: found.height,
      deviceScaleFactor: found.deviceScaleFactor,
      mobile: found.mobile,
    };
  }

  function emulateIntInRange(value, min, max) {
    return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
  }

  /**
   * 归一化模拟参数：只做校验与换算，返回 `{ ok:true, reset }` 或 `{ ok:true, spec }`。
   * 口径：`device` 给了就忽略 width/height（预设自带 DPR/触摸）；显式 width/height 就是你想要的
   * 视口，orientation 只改 `screen.orientation` 上报，不再对调（不然调用方给横屏尺寸会被反向转回去）。
   */
  function normalizeEmulateParams(input) {
    const raw = input && typeof input === 'object' ? input : {};
    const fail = (message) => ({ ok: false, code: 'bad_emulate', message });
    if (raw.reset === true) return { ok: true, reset: true, spec: null };

    const orientationRaw = raw.orientation == null ? '' : String(raw.orientation).trim().toLowerCase();
    if (orientationRaw && orientationRaw !== 'portrait' && orientationRaw !== 'landscape') {
      return fail('orientation 只能是 portrait 或 landscape。');
    }
    const orientation = orientationRaw === 'landscape' ? 'landscape' : 'portrait';

    const deviceRaw = raw.device == null ? '' : String(raw.device).trim();
    let width;
    let height;
    let deviceScaleFactor;
    let mobile;
    let device = '';
    if (deviceRaw) {
      const preset = emulatePreset(deviceRaw);
      if (!preset) return fail(`未知设备预设 ${deviceRaw}：可选 ${emulatePresetNames().join(' / ')}。`);
      device = preset.device;
      width = preset.width;
      height = preset.height;
      deviceScaleFactor = preset.deviceScaleFactor;
      mobile = preset.mobile;
      // 预设只定基准尺寸/DPR/触摸；显式给了 DPR 或 mobile 就以调用方为准（方便微调）。
      if (raw.deviceScaleFactor != null) deviceScaleFactor = raw.deviceScaleFactor;
      if (raw.mobile != null) mobile = raw.mobile;
    } else {
      if (!emulateIntInRange(raw.width, EMULATE_MIN_SIDE, EMULATE_MAX_SIDE)) {
        return fail(`width 必须是 ${EMULATE_MIN_SIDE}–${EMULATE_MAX_SIDE} 的整数（收到 ${String(raw.width)}）；或用 device 预设。`);
      }
      if (!emulateIntInRange(raw.height, EMULATE_MIN_SIDE, EMULATE_MAX_SIDE)) {
        return fail(`height 必须是 ${EMULATE_MIN_SIDE}–${EMULATE_MAX_SIDE} 的整数（收到 ${String(raw.height)}）；或用 device 预设。`);
      }
      width = raw.width;
      height = raw.height;
      deviceScaleFactor = raw.deviceScaleFactor == null ? 1 : raw.deviceScaleFactor;
      mobile = raw.mobile == null ? false : raw.mobile;
    }

    if (
      typeof deviceScaleFactor !== 'number' ||
      !Number.isFinite(deviceScaleFactor) ||
      deviceScaleFactor < EMULATE_MIN_DPR ||
      deviceScaleFactor > EMULATE_MAX_DPR
    ) {
      return fail(`deviceScaleFactor 必须是 ${EMULATE_MIN_DPR}–${EMULATE_MAX_DPR} 之间的数（收到 ${String(deviceScaleFactor)}）。`);
    }
    if (typeof mobile !== 'boolean') return fail('mobile 必须是布尔值。');

    let userAgent = '';
    if (raw.userAgent != null) {
      if (typeof raw.userAgent !== 'string') return fail('userAgent 必须是字符串。');
      const trimmed = raw.userAgent.trim();
      if (trimmed.length > EMULATE_UA_MAX_LENGTH) return fail(`userAgent 太长（上限 ${EMULATE_UA_MAX_LENGTH} 字符）。`);
      if (/[\r\n]/.test(trimmed)) return fail('userAgent 不能包含换行。');
      userAgent = trimmed;
    }

    // 横屏预设：把竖屏基准的长短边对调（390×844 → 844×390）。
    const landscape = orientation === 'landscape' && device;
    return {
      ok: true,
      reset: false,
      spec: {
        device,
        label: device ? EMULATE_PRESETS[device].label : '',
        width: landscape ? height : width,
        height: landscape ? width : height,
        deviceScaleFactor,
        mobile,
        orientation,
        userAgent,
      },
    };
  }

  /** 按 UA 推导平台口径（navigator.platform 与 userAgentMetadata 的 platform），保证 Client Hints 不打架。 */
  function emulateUserAgentProfile(userAgent, options) {
    const ua = String(userAgent || '');
    const mobile = !!(options && options.mobile === true);
    let platform = 'Linux x86_64';
    let metadataPlatform = 'Linux';
    let model = '';
    if (/iPhone/i.test(ua)) {
      platform = 'iPhone';
      metadataPlatform = 'iOS';
      model = 'iPhone';
    } else if (/iPad/i.test(ua)) {
      platform = 'iPad';
      metadataPlatform = 'iOS';
      model = 'iPad';
    } else if (/Android/i.test(ua)) {
      platform = 'Linux armv8l';
      metadataPlatform = 'Android';
      const androidModel = /Android[^;)]*;\s*([^;)]+?)\s*(?:Build|Mobile|\))/i.exec(ua);
      model = androidModel ? androidModel[1] : 'Android';
    } else if (/Macintosh|Mac OS X/i.test(ua)) {
      platform = 'MacIntel';
      metadataPlatform = 'macOS';
    } else if (/Windows/i.test(ua)) {
      platform = 'Win32';
      metadataPlatform = 'Windows';
    }
    const major = /(?:Chrome|Chromium)\/(\d+)/.exec(ua);
    return {
      platform,
      metadata: {
        brands: major ? [{ brand: 'Chromium', version: major[1] }, { brand: 'Google Chrome', version: major[1] }] : [],
        platform: metadataPlatform,
        platformVersion: '',
        architecture: '',
        model,
        mobile,
      },
    };
  }

  /**
   * 状态机（纯函数）：给定当前模拟状态与目标 spec，算出要下发的 CDP 命令与新状态。
   * 关键点：**每次都先 clear 再 set**——Chrome 会忽略「与现有完全一样」的 override，
   * 不先清的话同尺寸连续调用会看起来没生效；reset 从「没在模拟」调用也是幂等的（命令为空）。
   */
  function emulateNextState(prev, spec) {
    const state = prev && typeof prev === 'object' ? prev : null;
    if (!spec || spec.reset === true) {
      if (!state) return { state: null, commands: [] };
      const commands = [
        { method: 'Emulation.clearDeviceMetricsOverride', params: {} },
        { method: 'Emulation.setTouchEmulationEnabled', params: { enabled: false } },
      ];
      if (state.userAgent) commands.push({ method: 'Emulation.setUserAgentOverride', params: { userAgent: '' } });
      return { state: null, commands };
    }
    const commands = [{ method: 'Emulation.clearDeviceMetricsOverride', params: {} }];
    const metrics = {
      width: spec.width,
      height: spec.height,
      deviceScaleFactor: spec.deviceScaleFactor,
      mobile: spec.mobile,
    };
    // 桌面（mobile=false）不传 screenOrientation：那是移动设备的口径，桌面塞进去反而报参数错。
    if (spec.mobile) {
      metrics.screenOrientation =
        spec.orientation === 'landscape'
          ? { type: 'landscapePrimary', angle: 90 }
          : { type: 'portraitPrimary', angle: 0 };
    }
    commands.push({ method: 'Emulation.setDeviceMetricsOverride', params: metrics });
    commands.push({
      method: 'Emulation.setTouchEmulationEnabled',
      params: spec.mobile ? { enabled: true, maxTouchPoints: 5 } : { enabled: false },
    });
    if (spec.userAgent) {
      const profile = emulateUserAgentProfile(spec.userAgent, { mobile: spec.mobile });
      commands.push({
        method: 'Emulation.setUserAgentOverride',
        params: { userAgent: spec.userAgent, platform: profile.platform, userAgentMetadata: profile.metadata },
      });
    } else if (state && state.userAgent) {
      // 上一次覆盖过 UA、这次没给：恢复默认，别让 UA 残留。
      commands.push({ method: 'Emulation.setUserAgentOverride', params: { userAgent: '' } });
    }
    return {
      state: {
        device: spec.device || '',
        label: spec.label || '',
        width: spec.width,
        height: spec.height,
        deviceScaleFactor: spec.deviceScaleFactor,
        mobile: spec.mobile,
        orientation: spec.orientation,
        userAgent: spec.userAgent || '',
      },
      commands,
    };
  }

  /**
   * 整页截图的取景计划：按 CSS 内容尺寸算 clip；输出边长超过上限时整体等比缩小（不裁内容）。
   * `pixelRatio` 是当前 devicePixelRatio —— 模拟成手机（dpr 3）时输出像素是 CSS 的 3 倍，上限按输出像素算。
   */
  function planFullPageCapture(input) {
    const i = input && typeof input === 'object' ? input : {};
    const width = Math.max(1, Math.ceil(Number(i.width) || 0));
    const height = Math.max(1, Math.ceil(Number(i.height) || 0));
    const maxSide = Number(i.maxSide) > 0 ? Number(i.maxSide) : FULL_PAGE_MAX_SIDE;
    const ratio = Number(i.pixelRatio) > 0 ? Number(i.pixelRatio) : 1;
    const rawScale = Math.min(1, maxSide / (width * ratio), maxSide / (height * ratio));
    const scale = Math.round(rawScale * 10000) / 10000;
    return {
      clip: { x: 0, y: 0, width, height, scale },
      scaled: scale < 1,
      width,
      height,
      pixelRatio: ratio,
      outputWidth: Math.max(1, Math.round(width * ratio * scale)),
      outputHeight: Math.max(1, Math.round(height * ratio * scale)),
    };
  }

  /** PNG 像素尺寸（读 IHDR）：返回 null 表示不是合法 PNG。截图回执用它报「真实产物尺寸」。 */
  function pngSizeFromBase64(base64) {
    if (typeof base64 !== 'string' || base64.length < 44) return null;
    let head;
    try {
      head = atob(base64.slice(0, 32));
    } catch {
      return null;
    }
    if (head.length < 24) return null;
    const signature = [137, 80, 78, 71, 13, 10, 26, 10];
    for (let i = 0; i < signature.length; i += 1) {
      if (head.charCodeAt(i) !== signature[i]) return null;
    }
    const be32 = (offset) =>
      ((head.charCodeAt(offset) << 24) |
        (head.charCodeAt(offset + 1) << 16) |
        (head.charCodeAt(offset + 2) << 8) |
        head.charCodeAt(offset + 3)) >>>
      0;
    const width = be32(16);
    const height = be32(20);
    if (!width || !height) return null;
    return { width, height };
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
    SNAPSHOT_CHAR_BUDGET,
    estimateSnapshotRowChars,
    snapshotPageWindow,
    uidGenerationOf,
    classifyUidLookup,
    applyUidGeneration,
    snapshotRowFingerprint,
    planSnapshotGeneration,
    normalizeOptionText,
    resolveSelectOption,
    formatSelectOptions,
    dropdownCommitVerdict,
    findRowMatches,
    matchFindRows,
    suggestFindRows,
    summarizeFindRow,
    NEARBY_TEXT_MAX,
    nearbyRowText,
    markDuplicateNames,
    FILL_VALUE_FORMATS,
    fillValueFormatHint,
    compareFillValue,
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
    WAIT_CONDITIONS,
    WAIT_TIMEOUT_DEFAULT_MS,
    WAIT_TIMEOUT_MAX_MS,
    WAIT_QUIET_DEFAULT_MS,
    normalizeWaitCondition,
    clampWaitTimeout,
    waitQuietMs,
    elementReadyVerdict,
    describeElementBlock,
    describeWaitState,
    waitVerdict,
    normalizeNameForMatch,
    snapshotAnchorForRow,
    reanchorDecision,
    ACT_ACTIONS,
    ACT_MAX_STEPS,
    normalizeActSteps,
    actStepSummary,
    BROWSER_ERROR_CLASSES,
    BROWSER_ERROR_ADVICE,
    classifyBrowserError,
    EMULATE_PRESETS,
    EMULATE_MIN_SIDE,
    EMULATE_MAX_SIDE,
    EMULATE_MAX_DPR,
    FULL_PAGE_MAX_SIDE,
    emulatePresetNames,
    emulatePreset,
    normalizeEmulateParams,
    emulateUserAgentProfile,
    emulateNextState,
    planFullPageCapture,
    pngSizeFromBase64,
  };
})(globalThis);
