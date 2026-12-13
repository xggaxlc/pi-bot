/**
 * 整页背景图（设置 → 外观主题 →「背景图」）：
 * - 类型 / 大小校验是纯函数，8 MB 是**包含**的边界（正好 8 MB 通过，多 1 字节拒绝）；
 * - 图只进 IndexedDB —— 这份实现不碰 localStorage / sessionStorage；
 * - 没图时零痕迹：页面级 CSS 的每条规则都以 `:root[data-page-background='on']` 开头，
 *   外壳的三处降透明度靠 class 接线，样式与组件两头都得对上。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { h, importWeb, readWebSource, renderUi, repoRoot } from './helpers/web.js';

const pageBackground = await importWeb<{
  PAGE_BACKGROUND_MAX_BYTES: number;
  PAGE_BACKGROUND_ACCEPTED_TYPES: readonly string[];
  PAGE_BACKGROUND_ACCEPT_ATTR: string;
  PAGE_BACKGROUND_RECORD_KEY: string;
  validatePageBackgroundFile: (file: { type?: string | null; size?: number | null }) => string | null;
}>('lib/pageBackground');

const stripComments = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//g, '');

/** `webModule` 只认 `.ts/.tsx/.js/.jsx`，样式表得直接读盘。 */
const readPageBackgroundCss = (): string =>
  fs.readFileSync(path.join(repoRoot, 'web', 'src', 'styles', 'page-background.css'), 'utf8');

test('背景图校验：四种类型放行，8 MB 是包含边界，其余一律拒绝', () => {
  assert.equal(pageBackground.PAGE_BACKGROUND_MAX_BYTES, 8 * 1024 * 1024, '上限必须是 8 MB');
  assert.deepEqual(
    [...pageBackground.PAGE_BACKGROUND_ACCEPTED_TYPES],
    ['image/jpeg', 'image/png', 'image/webp', 'image/gif'],
    '只接受 jpeg / png / webp / gif',
  );
  assert.equal(pageBackground.PAGE_BACKGROUND_ACCEPT_ATTR, 'image/jpeg,image/png,image/webp,image/gif');

  for (const type of pageBackground.PAGE_BACKGROUND_ACCEPTED_TYPES) {
    assert.equal(pageBackground.validatePageBackgroundFile({ type, size: 1 }), null, `${type} 应通过`);
    assert.equal(
      pageBackground.validatePageBackgroundFile({ type, size: pageBackground.PAGE_BACKGROUND_MAX_BYTES }),
      null,
      `${type} 正好 8 MB 应通过`,
    );
    assert.equal(
      pageBackground.validatePageBackgroundFile({ type, size: pageBackground.PAGE_BACKGROUND_MAX_BYTES + 1 }),
      'too-large',
      `${type} 超过 8 MB 必须拒绝`,
    );
  }

  // 大小写不敏感：有些系统给的是 IMAGE/PNG。
  assert.equal(pageBackground.validatePageBackgroundFile({ type: 'IMAGE/PNG', size: 1024 }), null);

  for (const type of ['image/svg+xml', 'image/avif', 'image/bmp', 'application/pdf', '', null]) {
    assert.equal(
      pageBackground.validatePageBackgroundFile({ type, size: 1024 }),
      'unsupported-type',
      `${String(type)} 应被判为不支持的格式`,
    );
  }

  assert.equal(pageBackground.validatePageBackgroundFile({ type: 'image/png', size: 0 }), 'empty');
  assert.equal(pageBackground.validatePageBackgroundFile({ type: 'image/png', size: null }), 'empty');
});

test('背景图只存在 IndexedDB：固定单条记录，不写 localStorage', () => {
  const source = readWebSource('lib/pageBackground');
  // 注释里会提到「不进 localStorage」，断言只看代码本身。
  const code = stripComments(source);
  assert.doesNotMatch(code, /localStorage/, '8 MB 的图不能塞进 localStorage');
  assert.doesNotMatch(code, /sessionStorage/);
  assert.equal(pageBackground.PAGE_BACKGROUND_RECORD_KEY, 'current', '固定主键：换图即覆盖，只存这一张');
  assert.match(source, /indexedDB\.open/);
});

test('没图时不留任何痕迹：页面级 CSS 的每条规则都以「有图」为前提', () => {
  const css = stripComments(readPageBackgroundCss());
  const blocks = css
    .split('}')
    .map((chunk) => chunk.trim())
    .filter((chunk) => chunk.includes('{'));

  assert.ok(blocks.length > 0, '样式文件不该是空的');
  for (const block of blocks) {
    const selector = block.slice(0, block.indexOf('{')).trim();
    assert.ok(
      selector.includes("[data-page-background='on']"),
      `这条规则没以「有图」为前提，没图时会改变外观：${selector}`,
    );
  }

  // 整页铺满：固定在视口上、cover、居中、不重复，且压在应用内容后面。
  assert.match(css, /position:\s*fixed/);
  assert.match(css, /background-size:\s*cover/);
  assert.match(css, /background-position:\s*center center/);
  assert.match(css, /background-repeat:\s*no-repeat/);
  assert.match(css, /z-index:\s*-1/);
});

test('外壳三处（根容器 / 侧栏 / 聊天区底）与设置里的「背景图」接线齐全', () => {
  const css = stripComments(readPageBackgroundCss());

  assert.match(readWebSource('app/App'), /page-chrome-canvas/, '根容器要挂让出背景的 class');
  assert.match(readWebSource('features/sidebar/Sidebar'), /page-chrome-sidebar/, '侧栏要挂让出背景的 class');
  assert.match(readWebSource('features/chat/ChatArea'), /page-chrome-surface/, '聊天区底要挂让位用的 class');
  for (const name of ['page-chrome-canvas', 'page-chrome-sidebar', 'page-chrome-surface', 'page-chrome-clear']) {
    assert.ok(css.includes(`.${name}`), `样式里缺少 .${name}`);
  }
  assert.match(css, /background-color:\s*transparent/);
  assert.equal(css.includes('60%'), false, '有图时不要再铺一层半透明底色');
  assert.match(readWebSource('features/chat/area/ChatHeaderBar'), /page-chrome-clear/);
  assert.match(readWebSource('features/sidebar/SidebarFooter'), /page-chrome-clear/);
  assert.match(readWebSource('features/settings/modal/PageBackgroundCard'), /previewUrl/);

  assert.match(readWebSource('features/settings/modal/GeneralTab'), /PageBackgroundCard/);
  for (const locale of ['en', 'zh-Hans', 'zh-Hant']) {
    assert.match(
      readWebSource(`lib/i18n/locales/${locale}/settingsCore`),
      /'settings\.general\.pageBackgroundTitle'/,
      `${locale} 缺少背景图文案`,
    );
  }
  assert.match(
    readWebSource('lib/i18n/locales/zh-Hans/settingsCore'),
    /'settings\.general\.pageBackgroundTitle': '背景图'/,
    '中文文案就叫「背景图」',
  );
});

test('设置面板能渲染出「背景图」这一块（没有图时显示纯色状态）', async () => {
  const { GeneralTab } = await importWeb<{ GeneralTab: any }>('features/settings/modal/GeneralTab');
  const html = await renderUi(
    h(GeneralTab, {
      specs: [],
      drafts: {},
      models: [],
      disabled: false,
      onDraftChange: () => {},
    }),
  );

  assert.ok(html.includes('背景图'), '外观主题下面应该有「背景图」');
  assert.ok(html.includes('当前：纯色背景'), '没图时应显示纯色状态');
  assert.ok(html.includes('accept="image/jpeg,image/png,image/webp,image/gif"'), '文件选择框要限住类型');
});
