// 浏览器扩展的纯逻辑·其余部分（无 DOM / chrome.* 依赖）：通用工具（截断/退避）、连接与配对、
// 标签组与工作标签页决策、文件选择口、设备模拟与整页截图尺寸。由原 lib/logic.js 拆分后留存
// （行为零变化），仍挂 globalThis.BrowserExtLogic；与 lib/logic-fields.js、lib/logic-snapshot.js
// 等按 sw.js / manifest.json 的装配顺序共同加载，合并成同一份逻辑入口。
// 测试里用 vm 把装配顺序下的全部逻辑文件当经典脚本跑一遍取 globalThis.BrowserExtLogic。
(function (global) {
  'use strict';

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

  global.BrowserExtLogic = Object.assign(global.BrowserExtLogic || {}, {
    isFileInput,
    FILE_CHOOSER_MESSAGE,
    isInteractiveLabelBarrier,
    classifyFileChooserPath,
    buildFileChooserBlockedResult,
    summarizeFileSelection,
    decodeBase64Chunked,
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
  });
})(globalThis);
