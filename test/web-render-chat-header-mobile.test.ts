/**
 * 窄屏顶栏收纳（2026-11，对话页顶栏在 390–430px 放不下 8 颗元素）。
 *
 * 判据：
 * 1. 收起态：栏上只剩「未读 / 新话题 / 更多」；被收纳的控件**没被删**（仍在 DOM 里，靠 CSS 隐藏）；
 * 2. 展开态（受控 `moreMenuOpen`）：面板把轮次 / 上下文 / 定时 / 全部停止 / 电脑桌面 / 工作台开关都列出来，
 *    每项有 aria-label 或可见文案，面板贴触发按钮下方（不是全屏遮罩），不碰输入框；
 * 3. 桌面端（≥ sm）：DOM 顺序、间距与收纳前逐字一致 —— 收纳只靠 `hidden sm:flex`，不读 `window.innerWidth`；
 * 4. 交互：点外部 / Esc / Tab 出去都收起，动作点击「先收起再执行」。
 *
 * 静态渲染（`renderToStaticMarkup`）跑不了 effect 与点击，所以交互那部分按仓库既有做法断言**源码接线**
 * （`web-render-evidence` 技能 §1：要测展开态就让组件受控）；真浏览器里的点开 / 点外部收起由 PR 里的
 * CDP 证据负责。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, readWebSource, renderUi } from './helpers/web.js';

const { ChatHeaderBar } = await importWeb<typeof import('../web/src/features/chat/area/ChatHeaderBar.js')>(
  'features/chat/area/ChatHeaderBar',
);
const { panelRegistry } = await importWeb<typeof import('../web/src/plugins/workbenchRegistry.js')>(
  'plugins/workbenchRegistry',
);

const MockMonitorIcon = ({ className }: { className?: string }) => h('svg', { className });

test.beforeEach(() => {
  panelRegistry.clear();
  panelRegistry.register(
    {
      id: 'desktop',
      title: '电脑桌面',
      openLabel: '打开电脑桌面',
      closeLabel: '收起电脑桌面',
      icon: MockMonitorIcon,
      component: () => null,
      order: 10,
    },
    'desktop',
  );
});

test.afterEach(() => {
  panelRegistry.clear();
});

/** 出现次数（`String.match` 带 g 时空匹配返回 null，这里统一成 0）。 */
function countOf(haystack: string, needle: string): number {
  return (haystack.match(new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')) ?? []).length;
}

/** SSR 会在相邻文本节点之间插 `<!-- -->`（水合锚点）：断言正文前先去掉，省得逐字断言假红。 */
function textOf(html: string): string {
  return html.replace(/<!--[\s\S]*?-->/g, '');
}

/** 某个开关当前的 aria-label（label 跟着状态变，别在断言里写死一侧）。 */
const ARIA = {
  desktop: '打开电脑桌面',
  rightPanel: '收起工作台面板',
};

/** 满配的头栏：8 颗元素全在场（PM 截图里的那一帧）。 */
const FULL = {
  activeBot: { id: 'bot-a', name: '豆见' } as any,
  unreadTotal: 2,
  turns: 1,
  maxTurns: 400,
  turnBudgetTight: false,
  contextTokens: 8200,
  contextWindow: 100_000,
  enabledBotSchedulesCount: 1,
  runningBotSchedulesCount: 1,
  stoppableCount: 1,
  rightPanelOpen: true,
  hasRunningTasks: true,
  onOpenMobileMenu: () => {},
  onOpenCommandPalette: () => {},
  onOpenSchedulesInspector: () => {},
  onOpenStopAll: () => {},
  onOpenConfirmReset: () => {},
  onToggleRightPanel: () => {},
};

test('收起态：栏上只剩未读 / 新话题 / 更多，被收纳的控件仍在 DOM 里（CSS 隐藏，不是删除）', async () => {
  const html = await renderUi(h(ChatHeaderBar, { ...FULL }));

  // 保留的两颗 + 「更多」触发器
  assert.equal(countOf(html, 'data-unread-total="2"'), 1, '未读徽标必须在栏上（不重复渲染进菜单）');
  assert.ok(textOf(html).includes('2 条未读'));
  assert.ok(html.includes('aria-label="清空当前上下文并开启新话题（需确认）"'), '新话题必须留在栏上');
  assert.equal(countOf(html, 'data-chat-header-more-trigger'), 1, '窄屏必须有「更多」触发器');
  assert.match(
    html,
    /<button[^>]*aria-label="更多操作"[^>]*data-chat-header-more-trigger/,
    '触发器带 aria-label="更多操作"（可发现 / 可点）',
  );
  assert.ok(html.includes('aria-expanded="false"'), '收起态 aria-expanded=false');
  assert.ok(!html.includes('data-chat-header-more-panel'), '收起态不该渲染面板');

  // 「收起来」不等于「删掉」：桌面端那几颗仍在同一份 DOM 里
  for (const label of [
    'aria-label="查看当前 Bot 的定时任务"',
    'aria-label="全部停止"',
    `aria-label="${ARIA.desktop}"`,
    `aria-label="${ARIA.rightPanel}"`,
  ]) {
    assert.equal(countOf(html, label), 1, `${label} 必须仍渲染（桌面端靠它）`);
  }
  assert.equal(countOf(html, 'aria-label="打开命令面板"'), 1);
  assert.ok(html.includes('aria-label="上下文用量'), '上下文环仍在（桌面端显示）');
  assert.ok(!html.includes('data-theme-mode'), '顶栏不再重复渲染主题切换按钮（左下角版本号上方已有）');
});

test('桌面端（≥ sm）：顺序与间距没动，收纳只靠 2 个 hidden sm:flex 外壳', async () => {
  const html = await renderUi(h(ChatHeaderBar, { ...FULL }));
  const text = textOf(html);

  assert.equal(html.includes('⚡'), false, '顶栏轮次改用 Zap 矢量图标，不使用 emoji');

  // 原顺序：未读 → 轮次 → 上下文 → 命令面板 → 定时 → 全部停止 → 新话题 → 桌面 → 工作台
  const markers = [
    'data-unread-total="2"',
    '1/400',
    'aria-label="上下文用量',
    'aria-label="打开命令面板"',
    'aria-label="查看当前 Bot 的定时任务"',
    'aria-label="全部停止"',
    'aria-label="清空当前上下文并开启新话题（需确认）"',
    `aria-label="${ARIA.desktop}"`,
    `aria-label="${ARIA.rightPanel}"`,
  ];
  const positions = markers.map((marker) => {
    const index = text.indexOf(marker);
    assert.ok(index >= 0, `桌面端缺元素：${marker}`);
    return index;
  });
  assert.deepEqual(
    [...positions].sort((a, b) => a - b),
    positions,
    '桌面端摆放顺序必须与收纳前一致',
  );

  const source = readWebSource('features/chat/area/ChatHeaderBar.tsx');
  // 收纳必须纯粹是 CSS 断点：`hidden sm:flex` 外壳包住两组次要控件（顺序 / 间距 / 子元素都没改）
  assert.equal(countOf(source, 'className="hidden sm:flex items-center gap-1.5"'), 2);
  assert.ok(source.includes('sm:gap-1.5 flex-shrink-0'), '外层间距保持 sm:gap-1.5');
  assert.ok(!/innerWidth|matchMedia/.test(source), '收纳不许靠 JS 读视口宽度（SSR / 首帧会抖）');
  assert.ok(!/innerWidth|matchMedia/.test(readWebSource('features/chat/area/ChatHeaderMoreMenu.tsx')));
  assert.ok(
    readWebSource('features/chat/area/ChatHeaderMoreMenu.tsx').includes('className="sm:hidden relative"'),
    '「更多」整块在 ≥ sm 不占位',
  );
});

test('展开态（受控）：面板列出全部收纳项，每项带 aria-label 或可见文案，且贴着触发按钮往下开', async () => {
  const html = await renderUi(h(ChatHeaderBar, { ...FULL, moreMenuOpen: true }));
  const text = textOf(html);

  assert.ok(html.includes('data-chat-header-more-panel'), '受控展开必须渲染面板');
  assert.ok(html.includes('aria-expanded="true"'), '展开态 aria-expanded=true');
  assert.match(html, /role="group"[^>]*aria-label="更多操作"/);

  // 四项动作 + 两行只读信息，一个不少也不多
  assert.equal(countOf(html, 'data-more-item="'), 4, '定时 / 全部停止 / 电脑桌面 / 工作台面板');
  for (const key of ['schedules', 'stop-all', 'desktop', 'right-panel']) {
    assert.equal(countOf(html, `data-more-item="${key}"`), 1, `缺收纳项 ${key}`);
  }
  assert.equal(countOf(html, 'data-more-info="'), 2, '轮次 + 上下文用量');
  for (const key of ['turns', 'context']) {
    assert.equal(countOf(html, `data-more-info="${key}"`), 1, `缺只读行 ${key}`);
  }

  // 每项都带 aria-label（菜单里名字可能被截断，读屏与测试都认这个）
  for (const label of [
    'aria-label="查看当前 Bot 的定时任务"',
    'aria-label="全部停止"',
    `aria-label="${ARIA.desktop}"`,
    `aria-label="${ARIA.rightPanel}"`,
  ]) {
    assert.equal(countOf(html, label), 2, `${label} 应在栏上与面板里各一颗`);
  }

  // 值对得上（同一份 props 的投影）
  for (const value of ['1 / 400', '8.2k / 100k', '1 运行中', '已收起', '已展开']) {
    assert.ok(text.includes(value), `面板缺值：${value}`);
  }

  // 面板锚在触发按钮的同一块里、往下开，宽度被视口夹住：不是全屏遮罩，够不到底部的输入框
  const triggerAt = html.indexOf('data-chat-header-more-trigger');
  const panelAt = html.indexOf('data-chat-header-more-panel');
  assert.ok(triggerAt >= 0 && panelAt > triggerAt, '面板必须渲染在触发器之后（同一块 relative 容器里）');
  assert.match(html, /data-chat-header-more-panel[^>]*class="[^"]*absolute right-0 top-\[calc\(100%\+6px\)\]/);
  assert.match(html, /data-chat-header-more-panel[^>]*max-w-\[calc\(100vw-1\.5rem\)\]/);
  assert.ok(!html.includes('fixed inset-0'), '面板不是全屏遮罩（那会连输入框一起盖住）');
});

test('空态不渲染空壳：没有轮次 / 上下文 / 可停项时，面板里只剩定时与两个开关', async () => {
  const html = await renderUi(
    h(ChatHeaderBar, {
      ...FULL,
      turns: null,
      maxTurns: null,
      contextTokens: null,
      contextWindow: null,
      stoppableCount: 0,
      unreadTotal: 0,
      moreMenuOpen: true,
    }),
  );

  assert.equal(countOf(html, 'data-more-info="'), 0, '没有数字就不摆只读行');
  assert.equal(countOf(html, 'data-more-item="stop-all"'), 0, '没有可停的就不摆「全部停止」');
  assert.equal(countOf(html, 'data-more-item="'), 3, '定时 + 电脑桌面 + 工作台面板');
  assert.ok(!html.includes('data-unread-total'), '0 条未读不留空壳');

  assert.equal(countOf(html, 'my-1 h-px'), 1, '上面有指示 / 动作时才有那条分隔线');

  // 没有选中 Bot 时「定时任务」整行不出现 —— 与栏上那颗同一条门控（`{activeBot && …}`）
  const noBot = await renderUi(h(ChatHeaderBar, { ...FULL, activeBot: null, moreMenuOpen: true }));
  assert.equal(countOf(noBot, 'data-more-item="schedules"'), 0, '没有 Bot 就不摆「定时任务」');
  assert.equal(countOf(noBot, 'data-more-item="'), 2, '电脑桌面 + 工作台面板');

  // 上面什么都没有时，面板顶上不留一条孤零零的分隔线
  const bare = await renderUi(
    h(ChatHeaderBar, {
      ...FULL,
      activeBot: null,
      turns: null,
      maxTurns: null,
      contextTokens: null,
      contextWindow: null,
      stoppableCount: 0,
      unreadTotal: 0,
      moreMenuOpen: true,
    }),
  );
  assert.equal(countOf(bare, 'my-1 h-px'), 0, '面板顶上不留孤零零的分隔线');
});

test('交互接线：点外部 / Esc / Tab 出去收起，动作先收起再执行', () => {
  const source = readWebSource('features/chat/area/ChatHeaderMoreMenu.tsx');

  // 点面板外面（capture 阶段先于按钮自己的 onClick）
  assert.match(source, /document\.addEventListener\('pointerdown', handlePointerDown, true\)/);
  assert.match(source, /root\.contains\(event\.target\)/);
  // Esc 收起并把焦点还给触发按钮
  assert.match(source, /event\.key !== 'Escape'/);
  assert.match(source, /triggerRef\.current\?\.focus\(\)/);
  // Tab 走出整块（focusout 的 relatedTarget 在外）就收起
  assert.match(source, /rootRef\.current\?\.contains\(next\)/);
  // 每个动作都走 runAndClose：先 setOpen(false) 再执行，浮层不会压在刚弹出的对话框上
  for (const action of ['onOpenSchedulesInspector', 'onOpenStopAll', '() => pluginPanels.toggle(panel.key)', 'onToggleRightPanel']) {
    assert.ok(source.includes(`runAndClose(${action})`), `${action} 必须经过 runAndClose`);
  }
  assert.match(source, /const runAndClose = \(action\?: \(\) => void\) => \(\) => \{/);

  // 收进菜单也要留信号：有可停项 / 定时在跑 / 有任务在跑时，触发按钮上有小圆点
  assert.ok(source.includes('const attention = stoppableCount > 0 || runningBotSchedulesCount > 0 || hasRunningTasks;'));
});

test('层叠上下文：顶栏（及其「更多」下拉）的 z-index 高于待办条与跨 Bot 审批横幅，且低于抽屉与弹窗', async () => {
  const headerHtml = await renderUi(h(ChatHeaderBar, { ...FULL, moreMenuOpen: true }));
  const headerZMatch = headerHtml.match(/<header[^>]*class="[^"]*\bz-(\d+)\b/);
  assert.ok(headerZMatch, 'ChatHeaderBar 的 <header> 必须显式声明 z-index');
  const headerZ = Number(headerZMatch[1]);

  const chatAreaSource = readWebSource('features/chat/area/ChatAreaBanners.tsx');
  const todoWrapperMatch = chatAreaSource.match(/className="([^"]*)"[^>]*>[\s\S]{0,200}<TodoPanel\b/);
  assert.ok(todoWrapperMatch, 'ChatArea 中应能定位 TodoPanel 外壳样式');
  const todoZMatch = todoWrapperMatch[1].match(/\bz-(\d+)\b/);
  const todoZ = todoZMatch ? Number(todoZMatch[1]) : 0;

  assert.ok(
    headerZ > todoZ,
    `顶栏 z-${headerZ} 必须高于 TodoPanel 外壳 z-${todoZ}，否则 <header> 的 backdrop-blur 形成低层级叠上下文会导致「更多」下拉被待办条盖住`,
  );

  const headerSource = readWebSource('features/chat/area/ChatHeaderBar.tsx');
  const bannerZMatch = headerSource.match(/OtherApprovalsBanner[\s\S]*?className="([^"]*)"/);
  assert.ok(bannerZMatch);
  const bannerZ = Number(bannerZMatch[1].match(/\bz-(\d+)\b/)?.[1] ?? 0);
  assert.ok(headerZ > bannerZ, `顶栏 z-${headerZ} 也必须高于 OtherApprovalsBanner z-${bannerZ}`);

  assert.ok(headerZ < 40, `顶栏 z-${headerZ} 必须低于移动端抽屉遮罩（z-40）与弹窗（z-50）`);
});

test('移动端当前 Bot 头像：外层容器用 flex items-center 垂直居中并保持桌面隐藏与点击接线', async () => {
  const html = await renderUi(h(ChatHeaderBar, { ...FULL }));
  const wrapperMatch = html.match(
    /<div class="([^"]*)"[^>]*><div class="relative inline-flex[^"]*"[^>]*><div[^>]*data-avatar-container=""[^>]*data-avatar-size="xs"/,
  );
  assert.ok(wrapperMatch, '应渲染带 xs 尺寸头像的移动端外层容器');
  const renderedClasses = new Set(wrapperMatch[1].split(/\s+/).filter(Boolean));
  for (const cls of ['md:hidden', 'flex', 'items-center', 'flex-shrink-0', 'cursor-pointer']) {
    assert.ok(
      renderedClasses.has(cls),
      `移动端头像外层容器缺少 ${cls}（实际 class="${wrapperMatch[1]}"）`,
    );
  }

  const noBotHtml = await renderUi(h(ChatHeaderBar, { ...FULL, activeBot: null }));
  assert.ok(!noBotHtml.includes('data-avatar-container=""'), '未选中 Bot 时不渲染顶栏头像');

  const source = readWebSource('features/chat/area/ChatHeaderBar.tsx');
  const sourceMatch = source.match(
    /\{activeBot && \(\s*<div className="([^"]+)" onClick=\{onOpenMobileMenu\}>\s*<BotAvatarIcon[^>]*size="xs"/,
  );
  assert.ok(sourceMatch, 'ChatHeaderBar 源码应保留 activeBot 条件渲染、onOpenMobileMenu 点击接线与 size="xs"');
  const sourceClasses = new Set(sourceMatch[1].split(/\s+/).filter(Boolean));
  for (const cls of ['md:hidden', 'flex', 'items-center', 'flex-shrink-0', 'cursor-pointer']) {
    assert.ok(sourceClasses.has(cls), `源码外层容器缺少 ${cls}`);
  }
  assert.ok(!sourceClasses.has('md:flex'), '桌面端不得覆写 md:hidden');
});

