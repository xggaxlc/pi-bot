import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

// popup 最终结构的静态守卫：状态卡（点 + 文案）、停止按钮、登录 pi-bot 折叠小节。
const extDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'tools', 'browser-extension');
const html = fs.readFileSync(path.join(extDir, 'popup.html'), 'utf8');
const js = fs.readFileSync(path.join(extDir, 'popup.js'), 'utf8');
const sw = fs.readFileSync(path.join(extDir, 'sw.js'), 'utf8');
const state = fs.readFileSync(path.join(extDir, 'sw', 'state.js'), 'utf8');

function detailsSegment(id: string): string {
  const start = html.indexOf(`id="${id}"`);
  assert.ok(start >= 0, `details#${id} 应存在`);
  const end = html.indexOf('</details>', start);
  assert.ok(end > start, `details#${id} 应有结束标签`);
  return html.slice(start, end);
}

test('popup: only the login section is folded, and it is collapsed by default', () => {
  assert.ok(html.includes('<summary>连接 pi-bot</summary>'), '应有连接 pi-bot 折叠区标题');
  assert.equal(/<details[^>]*\sopen(\s|=|>)/.test(html), false, '折叠区默认必须收起（不得带 open）');
  assert.equal((html.match(/<details/g) || []).length, 1, '弹窗只保留一个折叠区');
  for (const removed of ['手动连接', '高级', '兜底', '接管', '光标']) {
    assert.equal(html.includes(removed), false, `弹窗不得再出现「${removed}」`);
    assert.equal(js.includes(removed), false, `弹窗脚本不得再出现「${removed}」`);
  }
});

test('popup: status card keeps only dot + text; stop button is a primary-area action', () => {
  const firstDetails = html.indexOf('<details');
  assert.ok(firstDetails > 0);
  const main = html.slice(0, firstDetails);
  assert.ok(main.includes('id="status"'), '状态行应在主界面');
  assert.ok(main.includes('id="stopBtn"'), '停止按钮应在主界面');
  assert.match(main, />停止当前操作</, '停止按钮文案应存在');
  for (const removed of ['disconnectBtn', 'tabInfo', 'takeoverBtn', 'cursorFxToggle', 'connectBtn', 'serverUrl', 'password']) {
    assert.equal(main.includes(`id="${removed}"`), false, `主界面不得有 ${removed}`);
  }
  assert.ok(js.includes('taskRunning'), '停止按钮应按在飞任务状态置灰');
  assert.ok(js.includes('pibot:stop'), '停止按钮应走停止消息');
});

test('popup: login section has address + password + connect, password never persisted', () => {
  const connect = detailsSegment('connectPanel');
  assert.ok(connect.includes('id="serverUrl"'), '地址输入应在登录折叠区内');
  assert.ok(connect.includes('id="password"'), '登录密码输入应在登录折叠区内');
  assert.ok(connect.includes('id="connectBtn"'), '连接按钮应在登录折叠区内');
  assert.match(connect, /填 pi-bot 地址和登录密码连接；没设密码的 pi-bot 密码留空。/, '应有连接说明');
  assert.ok(js.includes("type: 'pibot:login'"), '连接按钮应向 SW 发登录消息');
  assert.ok(js.includes("passwordEl.value = ''"), '发送后应立即清空密码输入');
  assert.equal(js.includes('chrome.storage.local.set'), false, 'popup 不得写 storage');
  assert.equal(js.includes("'pibot:token'"), false, 'popup 不得保存 token');
  assert.ok(html.includes('<script src="lib/logic.js"></script>'), 'popup 应加载共享纯逻辑');
});

test('popup: no bot id field; storage keys and SW message types are the new set', () => {
  assert.equal(html.includes('botId'), false);
  assert.equal(js.includes('botId'), false);
  for (const key of ["'pibot:serverUrl'", "'pibot:instanceId'", "'pibot:wsUrl'", "'pibot:token'"]) {
    assert.ok(state.includes(key) || js.includes(key), `storage 键 ${key} 应存在`);
  }
  for (const type of ['pibot:status', 'pibot:connect', 'pibot:login', 'pibot:stop']) {
    assert.ok(sw.includes(type), `SW 消息类型 ${type} 应存在`);
  }
  for (const type of ['pibot:disconnect', 'pibot:takeover', 'pibext:pair']) {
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

test('web card: list-only management, no connection entry', () => {
  const root = path.resolve(extDir, '..', '..');
  const card = fs.readFileSync(path.join(root, 'web/src/features/settings/BrowserPairingCard.tsx'), 'utf8');
  assert.ok(card.includes('assets.filter((a) => !a.revoked)'), 'Web 列表应过滤已撤销资产');
  assert.ok(card.includes('settings.browser.lastSeen'), '列表应显示上次连接时间');
  assert.ok(card.includes('settings.browser.revoke'), '列表应提供撤销');
  assert.ok(card.includes('settings.browser.cleanupDisconnected'), '应保留清理未连接记录');
  for (const removed of ['connectThis', 'manualTitle', 'remoteTitle', 'pairing-token', 'connectBtn', 'takeover']) {
    assert.equal(card.includes(removed), false, `Web 卡片不得再出现 ${removed}`);
  }
  const i18n = fs.readFileSync(path.join(root, 'web/src/lib/i18n/locales/zh-Hans/settingsCore.ts'), 'utf8');
  assert.ok(i18n.includes("'settings.browser.cleanupDisconnected': '清理未连接记录'"));
  assert.ok(i18n.includes("'settings.browser.listTitle': '已连接的浏览器'"));
  assert.equal(i18n.includes('settings.browser.remoteTitle'), false, '远程浏览器文案应删除');
  assert.equal(i18n.includes('settings.browser.manualTitle'), false, '手动连接文案应删除');
});

test('popup css: design tokens, dark mode, focus and details styles kept', () => {
  const css = fs.readFileSync(path.join(extDir, 'popup.css'), 'utf8');
  assert.ok(css.includes('#047857'), '应用 DESIGN 品牌填充色');
  assert.ok(css.includes('prefers-color-scheme: dark'), '跟随系统深色');
  assert.ok(css.includes(':focus-visible'), '交互控件应有聚焦态样式');
  assert.ok(css.includes('details[open]'), '折叠区应有展开态样式细节');
  assert.ok(html.includes('href="popup.css"'), '弹窗应引用独立样式表');
});
