import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

// popup 最终结构的静态守卫：单列状态行、按需停止按钮、直出的登录表单。
const extDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'tools', 'browser-extension');
const html = fs.readFileSync(path.join(extDir, 'popup.html'), 'utf8');
const js = fs.readFileSync(path.join(extDir, 'popup.js'), 'utf8');
const logic = ['lib/logic-fields.js', 'lib/logic-snapshot.js', 'lib/logic-interact.js', 'lib/logic.js'].map((f) => fs.readFileSync(path.join(extDir, f), 'utf8')).join('\n');
const sw = fs.readFileSync(path.join(extDir, 'sw.js'), 'utf8');
const state = fs.readFileSync(path.join(extDir, 'sw', 'state.js'), 'utf8');

function sectionSegment(id: string): string {
  const start = html.indexOf(`id="${id}"`);
  assert.ok(start >= 0, `#${id} 应存在`);
  const end = html.indexOf('</section>', start);
  assert.ok(end > start, `#${id} 应有结束标签`);
  return html.slice(start, end);
}

/** 用最小 DOM/chrome 桩执行真实 popup.js：验证必填拦截、默认名与登录消息。 */
function runPopup(options: {
  stored?: Record<string, unknown>;
  userAgentData?: unknown;
  loginResult?: Record<string, unknown>;
} = {}) {
  const elements = new Map<string, any>();
  function element(id: string) {
    let el = elements.get(id);
    if (!el) {
      el = {
        id,
        value: '',
        textContent: '',
        hidden: false,
        disabled: false,
        focused: false,
        attrs: {} as Record<string, string>,
        listeners: {} as Record<string, () => void>,
        addEventListener(type: string, fn: () => void) {
          this.listeners[type] = fn;
        },
        setAttribute(key: string, value: string) {
          this.attrs[key] = value;
        },
        removeAttribute(key: string) {
          delete this.attrs[key];
        },
        focus() {
          this.focused = true;
        },
      };
      elements.set(id, el);
    }
    return el;
  }
  for (const id of [
    'browserName',
    'nameError',
    'serverUrl',
    'password',
    'status',
    'statusIcon',
    'statusLine',
    'disconnectBtn',
    'stopRow',
    'stopBtn',
    'connectBtn',
    'connectPanel',
    'urlHint',
    'loginError',
  ]) {
    element(id);
  }
  const messages: Array<Record<string, unknown>> = [];
  const stored = options.stored ?? {};
  const chrome = {
    storage: {
      local: {
        async get(keys: string | string[]) {
          const list = Array.isArray(keys) ? keys : [keys];
          const out: Record<string, unknown> = {};
          for (const key of list) if (stored[key] !== undefined) out[key] = stored[key];
          return out;
        },
      },
    },
    runtime: {
      async sendMessage(msg: Record<string, unknown>) {
        messages.push(msg);
        if (msg.type === 'pibot:status') {
          return { connected: false, connecting: false, serverUrl: '', taskRunning: false };
        }
        if (msg.type === 'pibot:login') return options.loginResult ?? { ok: true };
        return { ok: true };
      },
    },
  };
  const sandbox: Record<string, unknown> = {
    URL,
    document: { getElementById: (id: string) => element(id) },
    chrome,
    navigator: options.userAgentData === undefined ? {} : { userAgentData: options.userAgentData },
    setInterval: () => 0,
    setTimeout: () => 0,
    console,
  };
  vm.createContext(sandbox);
  vm.runInContext(logic, sandbox);
  vm.runInContext(js, sandbox);
  return {
    el: element,
    messages,
    tick: () => new Promise((resolve) => setTimeout(resolve, 0)),
  };
}

test('popup r17 behavior: default name, stored prefill, required validation blocks login, label sent', async () => {
  // 默认名：系统 + 浏览器品牌。
  const ua = runPopup({ userAgentData: { platform: 'macOS', brands: [{ brand: 'Google Chrome' }] } });
  await ua.tick();
  assert.equal(ua.el('browserName').value, 'macOS · Chrome');

  // userAgentData 缺失 → 浏览器。
  const fallback = runPopup({});
  await fallback.tick();
  assert.equal(fallback.el('browserName').value, '浏览器');

  // 上次名字预填。
  const stored = runPopup({
    userAgentData: { platform: 'macOS', brands: [{ brand: 'Google Chrome' }] },
    stored: { 'pibot:browserLabel': '办公室 Mac 的 Chrome' },
  });
  await stored.tick();
  assert.equal(stored.el('browserName').value, '办公室 Mac 的 Chrome');

  // 空名：不发登录消息、红色提示、聚焦。
  const blank = runPopup({ userAgentData: { platform: 'macOS', brands: [{ brand: 'Google Chrome' }] } });
  await blank.tick();
  blank.el('browserName').value = '   ';
  blank.el('serverUrl').value = 'http://127.0.0.1:3214';
  await blank.el('connectBtn').listeners.click();
  await blank.tick();
  assert.equal(
    blank.messages.some((m) => m.type === 'pibot:login'),
    false,
    '空名不得发起连接',
  );
  assert.equal(blank.el('nameError').textContent, '给这台浏览器起个名字，Bot 靠它找浏览器');
  assert.equal(blank.el('browserName').attrs['aria-invalid'], 'true');
  assert.equal(blank.el('browserName').focused, true);

  // 有名字：消息带 label（trim 后），密码发送后清空。
  const ok = runPopup({ userAgentData: { platform: 'macOS', brands: [{ brand: 'Google Chrome' }] } });
  await ok.tick();
  ok.el('browserName').value = '  测试浏览器  ';
  ok.el('serverUrl').value = '127.0.0.1:3214';
  ok.el('password').value = 'pw';
  await ok.el('connectBtn').listeners.click();
  await ok.tick();
  const login = ok.messages.find((m) => m.type === 'pibot:login');
  assert.ok(login, '非空名应发起连接');
  assert.equal(login!.label, '测试浏览器');
  assert.equal(login!.serverUrl, 'http://127.0.0.1:3214');
  assert.equal(ok.el('password').value, '', '发送后立即清空密码');
});

test('popup: single column, no folded or nested card', () => {
  assert.equal(html.includes('<details'), false, '登录区不得再折叠');
  assert.equal(html.includes('status-card'), false, '状态不得再放进带边框卡片');
  assert.equal(html.includes('class="pill"'), false, '旧状态 pill 不得残留');
  assert.ok(html.includes('class="status-line"'), '状态行应为无卡片单行');
  assert.ok(html.includes('class="connect-panel"'), '连接区应为普通单列区块');
  for (const removed of ['手动连接', '高级', '兜底', '接管', '光标', '状态：']) {
    assert.equal(html.includes(removed), false, `弹窗不得再出现「${removed}」`);
    assert.equal(js.includes(removed), false, `弹窗脚本不得再出现「${removed}」`);
  }
});

test('popup: status line is dot + one-line browser name from SW + disconnect', () => {
  const line = html.slice(html.indexOf('class="status-line"'), html.indexOf('id="stopRow"'));
  assert.ok(line.includes('id="statusIcon"'), '状态行应有可切换的状态图标（未连接空心圈 / 已连接对勾）');
  assert.ok(line.includes('id="status"'), '状态行应有文案');
  assert.ok(line.includes('id="disconnectBtn"'), '已连接时应有断开连接');
  assert.match(line, />断开连接</, '断开连接文案应存在');
  assert.ok(line.includes('>未连接<'), '默认状态应为未连接');
  assert.ok(js.includes('已连接 · ${label}'), '状态文案应是一行式「已连接 · 浏览器名称」');
  assert.ok(js.includes('res.label'), '已连接状态应显示浏览器名称');
  assert.ok(js.includes('connectPanel.hidden = true'), '已连接时隐藏连接表单');
  assert.ok(js.includes('disconnectBtn.hidden = !connected'), '未连接时隐藏断开按钮');
  assert.ok(js.includes("type: 'pibot:disconnect'"), '断开连接应发 SW 消息');
  assert.ok(sw.includes("'pibot:disconnect'"), 'SW 应处理断开连接消息');
});

test('popup: disconnected state shows address + password + connect directly', () => {
  const connect = sectionSegment('connectPanel');
  assert.ok(connect.includes('id="browserName"'), '浏览器名称输入应在连接表单里');
  assert.ok(connect.includes('id="serverUrl"'), '地址输入应直出');
  assert.ok(connect.includes('id="password"'), '登录密码输入应直出');
  assert.ok(connect.includes('id="connectBtn"'), '连接按钮应直出');
  const connectSection = html.slice(html.indexOf('id="connectPanel"'), html.indexOf('</section>', html.indexOf('id="connectPanel"')));
  assert.ok(connectSection.indexOf('id="browserName"') < connectSection.indexOf('id="serverUrl"'), '名称应在地址上方');
  assert.match(connectSection, /maxlength="30"/, '名称上限 30');
  assert.match(connectSection, /例如：办公室 Mac 的 Chrome/, '名称占位文案');
  assert.match(connect, /填 pi-bot 地址和登录密码连接；没设密码的 pi-bot 密码留空。/, '应有连接说明');
  assert.ok(js.includes("type: 'pibot:login'"), '连接按钮应向 SW 发登录消息');
  assert.ok(js.includes("passwordEl.value = ''"), '发送后应立即清空密码输入');
  assert.equal(js.includes('chrome.storage.local.set'), false, 'popup 不得写 storage');
  assert.equal(js.includes("'pibot:token'"), false, 'popup 不得保存 token');
  assert.ok(html.includes('<script src="lib/logic.js"></script>'), 'popup 应加载共享纯逻辑');
  assert.ok(js.includes('局域网明文连接'), '保留局域网明文提示');
  assert.ok(js.includes('public_http_forbidden'), '保留公网需 https 提示');
  for (const code of ['invalid_password', 'too_many_attempts', 'unreachable']) {
    assert.ok(js.includes(code), `失败提示应保留 ${code}`);
  }
});

test('popup r17: browser name required with smart default; pair sends label + baseLabel', () => {
  const connect = sectionSegment('connectPanel');
  assert.ok(connect.includes('id="browserName"'), '名称输入应存在');
  assert.ok(connect.includes('id="nameError"'), '名称错误提示应存在');
  assert.match(connect, /maxlength="30"/);
  assert.match(connect, /例如：办公室 Mac 的 Chrome/);
  assert.ok(connect.indexOf('id="browserName"') < connect.indexOf('id="serverUrl"'), '名称应在地址上方');

  assert.ok(js.includes('normalizeBrowserName'), '弹窗应做名称必填校验');
  assert.ok(js.includes("const NAME_REQUIRED_TEXT = '给这台浏览器起个名字，Bot 靠它找浏览器'"));
  assert.ok(js.includes('nameEl.focus()'), '空名应聚焦名称输入');
  assert.ok(js.includes('aria-invalid'), '空名应标红');
  assert.ok(js.includes('defaultBrowserName(navigator.userAgentData)'), '无上次名字时用系统+浏览器默认名');
  assert.ok(js.includes('BROWSER_LABEL_KEY'), '上次名字应从 storage 预填');
  assert.ok(js.includes('label: nameResult.name'), 'pair 消息应带名称');
  assert.ok(js.includes('res.code') && js.includes('name_required'), 'SW 拒绝空名时复用同一提示');

  assert.ok(sw.includes('msg.label'), 'SW 应把名称传给登录逻辑');
  const connection = fs.readFileSync(path.join(extDir, 'sw', 'connection.js'), 'utf8');
  assert.ok(connection.includes('label: nameResult.name'), 'pair 请求体应带 label');
  assert.ok(connection.includes('baseLabel'), 'pair 请求体应带 baseLabel');
  assert.ok(connection.includes('buildPairRequestBody'), '请求体应由共享纯逻辑构造');
  assert.ok(connection.includes('LOCAL_BROWSER_LABEL_KEY'), '成功后应记录最终名称');
  assert.ok(state.includes("'pibot:browserLabel'"), '名称存储键应在 SW 单点定义');
});

test('popup: stop button is hidden by default and compact, shown only while taskRunning', () => {
  const stopRow = html.slice(html.indexOf('id="stopRow"'), html.indexOf('id="connectPanel"'));
  assert.ok(stopRow.includes('hidden'), '停止按钮默认必须隐藏');
  assert.match(stopRow, /class="btn compact danger"/, '停止按钮应是紧凑小按钮');
  assert.match(stopRow, />停止当前操作</, '停止按钮文案应保持');
  assert.ok(js.includes('stopRow.hidden = !(res && res.taskRunning)'), '停止按钮只按在飞任务显示');
  assert.ok(js.includes("type: 'pibot:stop'"), '停止按钮应走停止消息');
  assert.ok(sw.includes('taskRunning: !!currentTask'), 'SW 应上报是否有正在执行的命令');
});

test('popup: no bot id field; storage keys and SW message types are the new set', () => {
  assert.equal(html.includes('botId'), false);
  assert.equal(js.includes('botId'), false);
  for (const key of ["'pibot:serverUrl'", "'pibot:instanceId'", "'pibot:wsUrl'", "'pibot:token'", "'pibot:browserLabel'"]) {
    assert.ok(state.includes(key) || js.includes(key), `storage 键 ${key} 应存在`);
  }
  for (const type of ['pibot:status', 'pibot:connect', 'pibot:login', 'pibot:disconnect', 'pibot:stop']) {
    assert.ok(sw.includes(type), `SW 消息类型 ${type} 应存在`);
  }
  for (const type of ['pibot:takeover', 'pibext:pair']) {
    assert.equal(sw.includes(type), false, `旧消息类型 ${type} 不得残留`);
  }
  assert.equal(sw.includes('onMessageExternal'), false, '不得再有网页配对消息入口');
});

test('manifest: no externally_connectable, key and runtime icons preserved', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(extDir, 'manifest.json'), 'utf8')) as {
    key?: string;
    icons?: Record<string, string>;
    action?: { default_icon?: Record<string, string> };
    externally_connectable?: unknown;
    content_scripts?: Array<{ js?: string[]; world?: string; all_frames?: boolean }>;
  };
  assert.equal(manifest.externally_connectable, undefined, 'manifest 不得再声明 externally_connectable');
  assert.ok(manifest.key && manifest.key.startsWith('MIIBIjAN'), 'manifest key 不得改动');
  for (const size of ['16', '32', '48', '128']) {
    const rel = `icons/icon-${size}.png`;
    assert.equal(manifest.icons?.[size], rel, `manifest.icons[${size}] 应指向 ${rel}`);
    assert.equal(manifest.action?.default_icon?.[size], rel, `action.default_icon[${size}] 应指向 ${rel}`);
    const pngPath = path.join(extDir, rel);
    assert.ok(fs.existsSync(pngPath), `${rel} 应存在`);
    const buf = fs.readFileSync(pngPath);
    assert.equal(buf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', `${rel} 必须是合法 PNG`);
    assert.equal(buf.readUInt32BE(16), Number(size), `${rel} 宽度应为 ${size}`);
    assert.equal(buf.readUInt32BE(20), Number(size), `${rel} 高度应为 ${size}`);
  }
  const hasMainGuard = manifest.content_scripts?.some(
    (cs) => cs.world === 'MAIN' && cs.all_frames === true && cs.js?.includes('content/file-guard-main.js'),
  );
  assert.ok(hasMainGuard, '应注册全框架 MAIN world 文件选择口守卫');
  const hasLogicBeforeContent = manifest.content_scripts?.some(
    (cs) =>
      cs.all_frames === true &&
      cs.js?.[0] === 'lib/logic-fields.js' &&
      cs.js?.[1] === 'lib/logic-snapshot.js' &&
      cs.js?.[2] === 'lib/logic-interact.js' &&
      cs.js?.[3] === 'lib/logic.js' &&
      cs.js?.[4] === 'content/collector.js' &&
      cs.js?.[5] === 'content.js',
  );
  assert.ok(hasLogicBeforeContent, 'content.js 之前应依次加载共享纯逻辑 lib/logic.js 与单一源采集器 collector.js');
});

test('web card: list-only management with refresh, source and browser name', () => {
  const root = path.resolve(extDir, '..', '..');
  const card = fs.readFileSync(path.join(root, 'web/src/features/settings/BrowserPairingCard.tsx'), 'utf8');
  assert.ok(card.includes('assets.filter((a) => !a.revoked)'), 'Web 列表应过滤已撤销资产');
  assert.ok(card.includes('settings.browser.lastSeen'), '列表应显示上次连接时间');
  assert.ok(card.includes('settings.browser.revoke'), '列表应提供撤销');
  assert.ok(card.includes('settings.browser.rename'), '列表应提供改名');
  assert.ok(card.includes('settings.browser.cleanupDisconnected'), '应保留清理未连接记录');
  assert.ok(card.includes('settings.browser.refresh'), '标题行应有刷新按钮');
  assert.ok(card.includes('sortBrowserAssets'), '列表应统一排序');
  assert.ok(card.includes('browserAssetTitle'), '列表标题应取浏览器名称');
  assert.equal(card.includes('browserAssetShortCode'), false, '列表不得再显示 assetId 尾码');
  assert.ok(card.includes('renameBrowserAsset'), '改名成功后应更新本地列表');
  assert.ok(card.includes('settings.browser.source'), '列表应显示连接来源');
  for (const removed of ['connectThis', 'manualTitle', 'remoteTitle', 'pairing-token', 'connectBtn', 'takeover']) {
    assert.equal(card.includes(removed), false, `Web 卡片不得再出现 ${removed}`);
  }
  const i18n = fs.readFileSync(path.join(root, 'web/src/lib/i18n/locales/zh-Hans/settingsSecurity.ts'), 'utf8');
  assert.ok(i18n.includes("'settings.browser.cleanupDisconnected': '清理未连接记录'"));
  assert.ok(i18n.includes("'settings.browser.listTitle': '已连接的浏览器'"));
  assert.ok(i18n.includes("'settings.browser.refresh': '刷新'"));
  assert.ok(i18n.includes("'settings.browser.rename': '改名'"));
  assert.ok(i18n.includes("'settings.browser.renamePlaceholder': '浏览器名称'"));
  assert.ok(i18n.includes("'settings.browser.sourceLocal': '本机'"));
  assert.equal(i18n.includes('浏览器资产'), false, '用户界面不再出现「资产」');
  assert.equal(i18n.includes('settings.browser.remoteTitle'), false, '远程浏览器文案应删除');
  assert.equal(i18n.includes('settings.browser.manualTitle'), false, '手动连接文案应删除');
});

test('popup css: design tokens, dark mode, focus and single-column styles', () => {
  const css = fs.readFileSync(path.join(extDir, 'popup.css'), 'utf8');
  assert.ok(css.includes('#047857'), '应用 DESIGN 品牌填充色');
  assert.ok(css.includes('prefers-color-scheme: dark'), '跟随系统深色');
  assert.ok(css.includes(':focus-visible'), '交互控件应有聚焦态样式');
  assert.ok(css.includes('.status-line'), '状态行应有无卡片样式');
  assert.ok(css.includes('[hidden]'), 'hidden 属性必须可靠隐藏');
  assert.equal(css.includes('details[open]'), false, '折叠区样式应删除');
  assert.ok(html.includes('href="popup.css"'), '弹窗应引用独立样式表');
});
