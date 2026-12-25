import assert from 'node:assert/strict';
import test from 'node:test';

import {
  formatBrowserExtOutdatedHint,
  formatChangeSummary,
  formatExtensionError,
  formatFindResult,
  formatSnapshot,
} from '../src/plugins/browser-ext-format.js';

// 易用性回归：回执是模型唯一的「眼睛」。同名按钮分不清、fill 假成功、导航回执没事实、
// 错误码丢失、每行都印默认值吃掉字符预算——这些都只能在这一层（纯函数）钉住。

/** 工具回执里的正文（可能被 wrapExternal 包过一层）。 */
function textOf(result: { output?: Array<unknown> }): string {
  return (result.output ?? [])
    .filter((block) => (block as { type?: string }).type === 'text')
    .map((block) => (block as { text?: string }).text ?? '')
    .join('\n');
}

test('ux 1 format: 同名按钮每行带「匹配 i/N」与附近行文本', () => {
  const text = textOf(
    formatFindResult({
      url: 'https://crm.example.test/list',
      totalMatched: 3,
      scanned: 12,
      matches: [
        { uid: 'e1g1', role: 'button', name: '编辑', matchIndex: 1, matchTotal: 3, nearby: '张三 zhangsan@example.com' },
        { uid: 'e2g1', role: 'button', name: '编辑', matchIndex: 2, matchTotal: 3, nearby: '李四 lisi@example.com' },
        { uid: 'e3g1', role: 'button', name: '编辑', matchIndex: 3, matchTotal: 3, nearby: '王五 wangwu@example.com' },
      ],
    }),
  );
  assert.match(text, /e1g1 button「编辑」 \[匹配 1\/3\] 附近=「张三/);
  assert.match(text, /e2g1 button「编辑」 \[匹配 2\/3\] 附近=「李四/);
  assert.match(text, /e3g1 button「编辑」 \[匹配 3\/3\] 附近=「王五/);

  // 老扩展（没有 matchIndex/nearby）不多印噪音；唯一命中也不印「匹配 1/1」。
  const legacy = textOf(
    formatFindResult({ url: '', totalMatched: 1, scanned: 3, matches: [{ uid: 'e1g1', role: 'button', name: '编辑' }] }),
  );
  assert.equal(legacy.includes('[匹配'), false);
  assert.equal(legacy.includes('附近='), false);
});

test('ux 1+6 format: 同名标注、默认标记不打印、revision 进 details', () => {
  const result = formatSnapshot({
    url: 'https://crm.example.test/list',
    title: 'CRM',
    currentTabId: 3,
    revision: 'abc-1',
    totalElements: 3,
    elements: [
      { uid: 'e1g1', role: 'button', name: '编辑', dupIndex: 1, dupTotal: 2, disabled: false, inViewport: true },
      { uid: 'e2g1', role: 'button', name: '编辑', dupIndex: 2, dupTotal: 2, disabled: true, inViewport: true },
      { uid: 'e3g1', role: 'button', name: '保存', disabled: false, inViewport: false },
    ],
  });
  const text = textOf(result);
  assert.match(text, /e1g1 button「编辑」（同名第 1\/2 个）$/m);
  assert.match(text, /e2g1 button「编辑」（同名第 2\/2 个） disabled=true$/m);
  assert.match(text, /e3g1 button「保存」 viewport=false$/m);
  // 默认值不再进正文（每行 30 字符 × N 行就是 9000 预算的浪费）。
  assert.equal(text.includes('disabled=false'), false);
  assert.equal(text.includes('viewport=true'), false);
  // revision 不进正文，放 details。
  assert.equal(text.includes('快照版本'), false);
  assert.equal((result.details as { revision?: string }).revision, 'abc-1');
  // 元素计数只在页首说一次，列表行不再重复。
  assert.equal(text.split('本次列出').length - 1, 1);
  assert.equal(text.includes('可交互元素 3 个'), false);
});

test('ux 4 format: 导航回执带 waitedMs / created / 空白页事实', () => {
  const created = textOf(
    formatChangeSummary('已导航', {
      created: true,
      tabId: 12,
      waitedMs: 820,
      blankPage: false,
      emptyPage: false,
      changed: { urlChanged: true, urlAfter: 'https://a.test/x' },
    }),
  );
  assert.match(created, /页面已导航到 https:\/\/a\.test\/x/);
  assert.match(created, /新建工作标签页 tabId=12/);
  assert.match(created, /等了 820ms/);

  const blank = textOf(
    formatChangeSummary('已导航', {
      created: false,
      tabId: 7,
      waitedMs: 1200,
      blankPage: true,
      changed: { urlChanged: false },
    }),
  );
  assert.match(blank, /URL 未变，等了 1200ms/);
  assert.match(blank, /只拿到空白页，可能还没加载完/);

  const empty = textOf(
    formatChangeSummary('已导航', { waitedMs: 900, emptyPage: true, changed: { urlChanged: false } }),
  );
  assert.match(empty, /页面还是空的/);

  // 点击回执没有这些字段时保持原样，不凭空加「等了 0ms」。
  const click = textOf(formatChangeSummary('已点击 e1g1', { changed: { urlChanged: false, textChanged: true } }));
  assert.equal(click, '已点击 e1g1。URL 未变。可见文本有变化。');
});

test('ux 5 format: 单步工具回执保留扩展错误码', () => {
  assert.equal(formatExtensionError('covered', '元素被遮挡，点不到。', false), '元素被遮挡，点不到。（code=covered）');
  assert.equal(formatExtensionError('fill_mismatch', '填写没生效：期望 6 字符，页面实际只有 3 字符', false), '填写没生效：期望 6 字符，页面实际只有 3 字符（code=fill_mismatch）');
  // code 为空：退回原来的样子（老扩展不带 code）。
  assert.equal(formatExtensionError('', '没有 code 的老回执', false), '没有 code 的老回执');
  // 正文里已经写了 code 就不重复追加。
  assert.equal(
    formatExtensionError('stale_uid', 'uid e1g1 已失效（code=stale_uid）', false),
    'uid e1g1 已失效（code=stale_uid）',
  );
  // 扩展自身异常仍走「执行失败」前缀。
  assert.equal(formatExtensionError('extension_error', 'boom', true), '浏览器扩展执行失败：boom');
});

test('ux 6 format: 扩展版本旧于平台内置时生成单行更新提示，其余状态返回空串', () => {
  assert.equal(
    formatBrowserExtOutdatedHint('0.2.0', '0.3.0'),
    '（提示：当前浏览器扩展 v0.2.0 旧于平台内置 v0.3.0，部分新功能不可用；请让用户在 设置 → 浏览器 更新扩展。）',
  );
  // 去掉 v 前缀与首尾空白，避免出现 vv0.2.0。
  assert.equal(
    formatBrowserExtOutdatedHint(' v0.2.0 ', ' 0.10.0 '),
    '（提示：当前浏览器扩展 v0.2.0 旧于平台内置 v0.10.0，部分新功能不可用；请让用户在 设置 → 浏览器 更新扩展。）',
  );
  // 相等、更新、语义化数字顺序（0.10.0 > 0.9.0）与 unknown 一律不提示。
  assert.equal(formatBrowserExtOutdatedHint('0.3.0', '0.3.0'), '');
  assert.equal(formatBrowserExtOutdatedHint('0.4.0', '0.3.0'), '');
  assert.equal(formatBrowserExtOutdatedHint('0.10.0', '0.9.0'), '');
  assert.equal(formatBrowserExtOutdatedHint(undefined, '0.3.0'), '');
  assert.equal(formatBrowserExtOutdatedHint('0.2.0', undefined), '');
  assert.equal(formatBrowserExtOutdatedHint('0.2.0-beta', '0.3.0'), '');
  assert.equal(formatBrowserExtOutdatedHint('dev', '0.3.0'), '');
});
