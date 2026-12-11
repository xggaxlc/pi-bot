import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

// popup 最终结构的静态守卫：单列状态行、按需停止按钮、直出的登录表单。
const extDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'tools', 'browser-extension');
const html = fs.readFileSync(path.join(extDir, 'popup.html'), 'utf8');
const js = fs.readFileSync(path.join(extDir, 'popup.js'), 'utf8');
const sw = fs.readFileSync(path.join(extDir, 'sw.js'), 'utf8');
const state = fs.readFileSync(path.join(extDir, 'sw', 'state.js'), 'utf8');

function sectionSegment(id: string): string {
  const start = html.indexOf(`id="${id}"`);
  assert.ok(start >= 0, `#${id} 应存在`);
  const end = html.indexOf('</section>', start);
  assert.ok(end > start, `#${id} 应有结束标签`);
  return html.slice(start, end);
}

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

test('popup: status line is dot + one-line text + disconnect, address from SW', () => {
  const line = html.slice(html.indexOf('class="status-line"'), html.indexOf('id="stopRow"'));
  assert.ok(line.includes('id="statusIcon"'), '状态行应有可切换的状态图标（未连接空心圈 / 已连接对勾）');
  assert.ok(line.includes('id="status"'), '状态行应有文案');
  assert.ok(line.includes('id="disconnectBtn"'), '已连接时应有断开连接');
  assert.match(line, />断开连接</, '断开连接文案应存在');
  assert.ok(line.includes('>未连接<'), '默认状态应为未连接');
  assert.ok(js.includes('已连接 · ${address}'), '状态文案应是一行式「已连接 · host:port」');
  assert.equal(js.includes('res.label'), false, '状态文案不得再带资产名');
  assert.ok(js.includes('connectPanel.hidden = true'), '已连接时隐藏连接表单');
  assert.ok(js.includes('disconnectBtn.hidden = !connected'), '未连接时隐藏断开按钮');
  assert.ok(js.includes("type: 'pibot:disconnect'"), '断开连接应发 SW 消息');
  assert.ok(sw.includes("'pibot:disconnect'"), 'SW 应处理断开连接消息');
});

test('popup: disconnected state shows address + password + connect directly', () => {
  const connect = sectionSegment('connectPanel');
  assert.ok(connect.includes('id="serverUrl"'), '地址输入应直出');
  assert.ok(connect.includes('id="password"'), '登录密码输入应直出');
  assert.ok(connect.includes('id="connectBtn"'), '连接按钮应直出');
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
  for (const key of ["'pibot:serverUrl'", "'pibot:instanceId'", "'pibot:wsUrl'", "'pibot:token'"]) {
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
      cs.js?.[0] === 'lib/logic.js' &&
      cs.js?.[1] === 'content/collector.js' &&
      cs.js?.[2] === 'content.js',
  );
  assert.ok(hasLogicBeforeContent, 'content.js 之前应依次加载共享纯逻辑 lib/logic.js 与单一源采集器 collector.js');
});

test('web card: list-only management with refresh, source and short asset code', () => {
  const root = path.resolve(extDir, '..', '..');
  const card = fs.readFileSync(path.join(root, 'web/src/features/settings/BrowserPairingCard.tsx'), 'utf8');
  assert.ok(card.includes('assets.filter((a) => !a.revoked)'), 'Web 列表应过滤已撤销资产');
  assert.ok(card.includes('settings.browser.lastSeen'), '列表应显示上次连接时间');
  assert.ok(card.includes('settings.browser.revoke'), '列表应提供撤销');
  assert.ok(card.includes('settings.browser.cleanupDisconnected'), '应保留清理未连接记录');
  assert.ok(card.includes('settings.browser.refresh'), '标题行应有刷新按钮');
  assert.ok(card.includes('sortBrowserAssets'), '列表应统一排序');
  assert.ok(card.includes('browserAssetShortCode'), '列表应显示短 assetId 尾码');
  assert.ok(card.includes('settings.browser.source'), '列表应显示连接来源');
  for (const removed of ['connectThis', 'manualTitle', 'remoteTitle', 'pairing-token', 'connectBtn', 'takeover']) {
    assert.equal(card.includes(removed), false, `Web 卡片不得再出现 ${removed}`);
  }
  const i18n = fs.readFileSync(path.join(root, 'web/src/lib/i18n/locales/zh-Hans/settingsCore.ts'), 'utf8');
  assert.ok(i18n.includes("'settings.browser.cleanupDisconnected': '清理未连接记录'"));
  assert.ok(i18n.includes("'settings.browser.listTitle': '已连接的浏览器'"));
  assert.ok(i18n.includes("'settings.browser.refresh': '刷新'"));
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
