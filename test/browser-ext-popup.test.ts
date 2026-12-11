import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

// popup 默认视图的静态结构守卫：主界面只剩状态/当前页，手动配对与接管收进默认收起的折叠区。
const extDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'tools', 'browser-extension');
const html = fs.readFileSync(path.join(extDir, 'popup.html'), 'utf8');
const js = fs.readFileSync(path.join(extDir, 'popup.js'), 'utf8');

function detailsSegment(id: string): string {
  const start = html.indexOf(`id="${id}"`);
  assert.ok(start >= 0, `details#${id} 应存在`);
  const end = html.indexOf('</details>', start);
  assert.ok(end > start, `details#${id} 应有结束标签`);
  return html.slice(start, end);
}

test('popup: folding sections exist and are collapsed by default', () => {
  assert.ok(html.includes('<summary>手动连接</summary>'), '应有手动连接折叠区标题');
  assert.equal(html.includes('兜底'), false, '弹窗用户可见文案不得出现「兜底」');
  assert.equal(js.includes('兜底'), false, '弹窗脚本不得出现「兜底」');
  assert.ok(html.includes('<summary>高级</summary>'), '应有高级折叠区标题');
  assert.equal(/<details[^>]*\sopen(\s|=|>)/.test(html), false, '折叠区默认必须收起（不得带 open）');
});

test('popup: main view keeps only status/disconnect/tab info; no token input or takeover button', () => {
  const firstDetails = html.indexOf('<details');
  assert.ok(firstDetails > 0);
  const main = html.slice(0, firstDetails);
  assert.ok(main.includes('id="status"'), '状态行应在主界面');
  assert.ok(main.includes('id="disconnectBtn"'), '断开按钮应在主界面');
  assert.ok(main.includes('id="tabInfo"'), '当前标签页小字应在主界面');
  assert.equal(main.includes('id="token"'), false, '主界面不得有配对 token 输入框');
  assert.equal(main.includes('id="wsUrl"'), false, '主界面不得有 WebSocket 地址输入框');
  assert.equal(main.includes('id="connectBtn"'), false, '主界面不得有连接按钮');
  assert.equal(main.includes('id="takeoverBtn"'), false, '主界面不得有接管大按钮');
});

test('popup: manual pairing inputs and connect button live inside the manual details section', () => {
  const manual = detailsSegment('manualPairing');
  assert.ok(manual.includes('id="wsUrl"'), 'ws 地址输入应在手动配对折叠区内');
  assert.ok(manual.includes('id="token"'), 'token 输入应在手动配对折叠区内');
  assert.ok(manual.includes('id="connectBtn"'), '连接按钮应在手动配对折叠区内');
});

test('popup: takeover button lives in the advanced section with clear wording and a hint slot', () => {
  const advanced = detailsSegment('advanced');
  assert.ok(advanced.includes('id="takeoverBtn"'), '接管按钮应在高级折叠区内');
  assert.match(advanced, />把当前页交给 Bot 操作</, '接管按钮文案应说清用途');
  assert.ok(advanced.includes('id="takeoverHint"'), '应有不可接管时的原因小字位置');
  assert.equal(html.includes('>接管当前标签页<'), false, '旧的大按钮文案不得残留');
});

test('popup: no bot id field anywhere; storage keys and SW message types unchanged', () => {
  assert.equal(html.includes('botId'), false);
  assert.equal(js.includes('botId'), false);
  for (const key of ["'pibot:wsUrl'", "'pibot:token'"]) {
    assert.ok(js.includes(key), `storage 键 ${key} 应保持不变`);
  }
  for (const type of ['pibot:status', 'pibot:connect', 'pibot:disconnect', 'pibot:takeover']) {
    assert.ok(js.includes(type), `SW 消息类型 ${type} 应保持不变`);
  }
});

test('popup: disconnected status hints web pairing; non-operable tab disables takeover with a reason', () => {
  assert.ok(js.includes('在平台网页点「连接此浏览器」即可配对'), '未连接状态行应提示去网页配对');
  assert.match(js, /takeoverBtn\.disabled\s*=\s*!operable/, '不可操作页应禁用接管按钮');
  assert.ok(js.includes("url.startsWith('http://')"), '可操作判定应认 http/https');
  assert.ok(js.includes('当前页面不可操作（仅支持 http/https 页面）'), '禁用时应注明原因');
});

test('web card: revoked assets filtered out of the list; browser copy avoids the fallback wording', () => {
  const root = path.resolve(extDir, '..', '..');
  const card = fs.readFileSync(path.join(root, 'web/src/features/settings/BrowserPairingCard.tsx'), 'utf8');
  assert.ok(card.includes('assets.filter((a) => !a.revoked)'), 'Web 列表应过滤已撤销资产');
  assert.equal(card.includes("t('settings.browser.revoked')"), false, 'Web 不应再渲染已撤销状态');
  assert.equal(card.includes('兜底'), false, 'Web 卡片不得出现「兜底」字样');
  const hans = fs.readFileSync(path.join(root, 'web/src/lib/i18n/locales/zh-Hans/settingsCore.ts'), 'utf8');
  assert.ok(hans.includes("'settings.browser.manualTitle': '手动连接'"), '手动连接标题应已改名');
  for (const loc of ['zh-Hans', 'zh-Hant', 'en']) {
    const core = fs.readFileSync(path.join(root, `web/src/lib/i18n/locales/${loc}/settingsCore.ts`), 'utf8');
    const browserLines = core.split('\n').filter((l) => l.includes("'settings.browser."));
    assert.ok(browserLines.length > 0, `${loc} 应有浏览器分区文案`);
    assert.equal(browserLines.some((l) => l.includes('兜底')), false, `${loc} 浏览器分区文案不得含「兜底」`);
  }
});

test('popup: cursor toggle and stop button live in advanced section; styles follow DESIGN tokens', () => {
  const advanced = detailsSegment('advanced');
  assert.ok(advanced.includes('id="cursorFxToggle"'), '光标开关应在高级折叠区内');
  assert.ok(advanced.includes('id="stopBtn"'), '停止按钮应在高级折叠区内');
  assert.match(advanced, />停止当前操作</, '停止按钮文案应存在');
  assert.ok(js.includes('pibot:cursorFx'), '光标开关应读写 cursorFx 存储键');
  assert.ok(js.includes('pibot:stop'), '停止按钮应走停止消息');
  assert.ok(js.includes('taskRunning'), '停止按钮应按在飞任务状态置灰');
  const css = fs.readFileSync(path.join(extDir, 'popup.css'), 'utf8');
  assert.ok(css.includes('#047857'), '应用 DESIGN 品牌填充色');
  assert.ok(css.includes('prefers-color-scheme: dark'), '跟随系统深色');
  assert.ok(css.includes(':focus-visible'), '交互控件应有聚焦态样式');
  assert.ok(css.includes('details[open]'), '折叠区应有展开态样式细节');
  assert.ok(html.includes('href="popup.css"'), '弹窗应引用独立样式表');
});

test('popup & manifest: platform logo in header, real 16/32/48/128 PNG icons registered, key preserved', () => {
  const firstDetails = html.indexOf('<details');
  assert.ok(firstDetails > 0);
  const main = html.slice(0, firstDetails);
  assert.ok(main.includes('icons/logo.svg'), '弹窗标题区应引用平台 logo');
  const manifest = JSON.parse(fs.readFileSync(path.join(extDir, 'manifest.json'), 'utf8')) as {
    key?: string;
    icons?: Record<string, string>;
    action?: { default_icon?: Record<string, string> };
    content_scripts?: Array<{ js?: string[]; world?: string; all_frames?: boolean }>;
  };
  assert.ok(manifest.key && manifest.key.startsWith('MIIBIjAN'), 'manifest key 不得改动');
  for (const size of ['16', '32', '48', '128']) {
    const rel = `icons/icon-${size}.png`;
    assert.equal(manifest.icons?.[size], rel, `manifest.icons[${size}] 应指向 ${rel}`);
    assert.equal(manifest.action?.default_icon?.[size], rel, `action.default_icon[${size}] 应指向 ${rel}`);
    const pngPath = path.join(extDir, rel);
    assert.ok(fs.existsSync(pngPath), `${rel} 应存在`);
    const buf = fs.readFileSync(pngPath);
    assert.equal(buf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', `${rel} 必须是合法 PNG`);
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    assert.equal(width, Number(size), `${rel} 宽度应为 ${size}`);
    assert.equal(height, Number(size), `${rel} 高度应为 ${size}`);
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
