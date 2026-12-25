/**
 * markdown / 代码高亮按需加载（首屏瘦身）+ 检查器默认收起。
 *
 * 钉住：
 * 1. 重库（`react-markdown` / `remark-gfm` / `react-syntax-highlighter` / `lib/codeLanguages`）只被
 *    `features/chat/markdownRuntimeImpl.ts` 值 import，它又只经 `lib/markdownRuntime.ts` 动态 import —— 否则
 *    `vendor-markdown` / `vendor-highlight` 会被拖回首屏闭包（`web/budget.json` 的首屏预算兜底，这里先在源码层红）。
 * 2. **没有纯文本降级**：库没到时 `MessageRenderer` 按 `React.lazy` 语义挂起，`<Suspense>` 只画占位，正文一个字
 *    都不出现；库到了才画 markdown（替换时高度会跳、打断滚动跟随，所以严禁「先纯文本再替换」）。
 * 3. 聊天区闸门：库没到 = 加载态（骨架），到了一次性挂载列表并瞬时贴底。
 * 4. 检查器默认收起，用户开 / 关过就按 localStorage 记住的来。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';

import { h, importWeb, installSsrDialogPortal, react, readWebSource, renderUi, webRoot, webSrcRoot } from './helpers/web.js';

installSsrDialogPortal();

const HEAVY = [/from 'react-markdown'/, /from 'remark-gfm'/, /from 'react-syntax-highlighter[^']*'/, /from '[./]*\/?lib\/codeLanguages'|from '\.\/codeLanguages'/];

function walk(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return walk(full);
    return /\.(ts|tsx)$/.test(entry.name) ? [full] : [];
  });
}

test('重库只在 markdownRuntimeImpl 里值 import（type import 不算）', () => {
  const offenders: string[] = [];
  for (const file of walk(webSrcRoot)) {
    const relative = path.relative(webSrcRoot, file);
    if (relative === path.join('features', 'chat', 'markdownRuntimeImpl.ts')) continue;
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (!/^\s*import\s/.test(line) || /^\s*import\s+type\s/.test(line)) continue;
      if (relative === path.join('lib', 'codeLanguages.ts') && /react-syntax-highlighter/.test(line)) continue;
      if (HEAVY.some((pattern) => pattern.test(line))) offenders.push(`${relative}: ${line.trim()}`);
    }
  }
  assert.deepEqual(offenders, [], '这些 import 会把 markdown / 高亮拖回首屏');

  const runtime = readWebSource('lib/markdownRuntime.ts');
  assert.match(runtime, /import\('\.\.\/features\/chat\/markdownRuntimeImpl'\)/, '只经动态 import 加载');
  assert.match(readWebSource('main.tsx'), /loadMarkdownRuntime\(\)/, '启动即预取，与聊天记录请求并行');
});

test('库没到：MessageRenderer 挂起，Suspense 只画占位，正文一个字都不出现（不做纯文本降级）', async () => {
  const runtime = await importWeb<any>('lib/markdownRuntime');
  assert.equal(runtime.getMarkdownRuntimeState().status, 'loading', '本文件里此前没人加载过');

  const { MessageRenderer } = await importWeb<any>('features/chat/MessageRenderer');
  const { McpElicitationModal } = await importWeb<any>('components/McpElicitationModal');
  const { setMcpElicitations } = await importWeb<any>('app/mcpElicitationStore');
  const { renderToStaticMarkup } = createRequire(path.join(webRoot, 'package.json'))('react-dom/server');
  const { TooltipProvider } = await importWeb<any>('components/Tooltip');

  assert.equal(runtime.getMarkdownRuntimeState().status, 'loading', 'import 组件本身不触发加载');

  // McpElicitationModal 挂在根节点，自带 Suspense 边界，库未就绪时不抛出未捕获挂起而是安全回退文本。
  setMcpElicitations([
    {
      id: 'elicit-pending-md',
      serverName: 'drive',
      message: '**This will be recoverable for 30 days.**',
      createdAt: 1,
      expiresAt: 2,
    },
  ]);
  try {
    const modalHtml = renderToStaticMarkup(h(TooltipProvider, null, h(McpElicitationModal)));
    assert.ok(modalHtml.includes('This will be recoverable for 30 days.'), '挂起期应安全展示原文而非崩溃');
  } finally {
    setMcpElicitations([]);
  }

  const html = renderToStaticMarkup(
    h(TooltipProvider, null,
      h(react().Suspense, { fallback: h('div', { 'data-testid': 'md-placeholder' }) },
        h(MessageRenderer, { content: '**独一无二的正文** 与 `code`' }))),
  );
  assert.match(html, /md-placeholder/, '挂起时只有占位');
  assert.equal(html.includes('独一无二的正文'), false, `库没到时不得渲染纯文本：${html}`);

  // readMarkdownRuntime 在加载中 throw 的是 promise（React.lazy 语义），不是 null / 降级对象。
  let thrown: unknown;
  try {
    runtime.readMarkdownRuntime();
  } catch (error) {
    thrown = error;
  }
  assert.ok(thrown && typeof (thrown as Promise<unknown>).then === 'function', '加载中应 throw promise');
  await thrown;
  assert.equal(runtime.getMarkdownRuntimeState().status, 'ready');
  assert.equal(runtime.readMarkdownRuntime(), await runtime.loadMarkdownRuntime(), '单例：同一份库');
});

test('库到了：同一个组件直接画 markdown 与代码高亮', async () => {
  const { MessageRenderer } = await importWeb<any>('features/chat/MessageRenderer');
  const html = await renderUi(h(MessageRenderer, { content: '**粗体** 正文\n\n```ts\nconst a: number = 1;\n```' }));
  assert.match(html, /<strong>粗体<\/strong>/);
  assert.match(html, /<span class="token" style="color:#569CD6">const<\/span>/, "已注册语言走 Prism 高亮");
});

test('聊天区闸门：库没到算加载态，到了一次性挂载并瞬时贴底；加载失败可重试', () => {
  const source = readWebSource('features/chat/ChatArea.tsx');
  assert.match(source, /loading: transcriptLoading \|\| markdownRuntime\.status === 'loading'/);
  assert.match(source, /markdownRuntimeError \? MARKDOWN_RUNTIME_LOAD_ERROR/);
  const scrollSource = readWebSource('features/chat/area/useChatScrollFollow.ts');
  assert.match(scrollSource, /const markdownJustReady = markdownReady && !lastMarkdownReadyRef\.current;/);
  assert.match(scrollSource, /activeBotId, markdownReady\]\);/, '贴底 effect 依赖库就绪');
});

test('检查器：PC 端（≥1024px）默认展开、移动端与未知视口默认收起；用户手动开 / 关过按记住的来', async () => {
  const { resolveInitialInspectorOpen, DESKTOP_INSPECTOR_MIN_WIDTH } = await importWeb<any>('lib/inspectorDefault');
  assert.equal(DESKTOP_INSPECTOR_MIN_WIDTH, 1024);
  assert.equal(resolveInitialInspectorOpen(null), false, 'SSR / 未知视口默认收起');
  assert.equal(resolveInitialInspectorOpen(null, 390), false, '移动端视口默认收起');
  assert.equal(resolveInitialInspectorOpen(null, 768), false, '窄屏默认收起');
  assert.equal(resolveInitialInspectorOpen(null, 1024), true, 'PC 端（≥1024px）默认展开');
  assert.equal(resolveInitialInspectorOpen(null, 1440), true, 'PC 大屏默认展开');
  assert.equal(resolveInitialInspectorOpen('true', 390), true, '移动端手动打开后按记住的来');
  assert.equal(resolveInitialInspectorOpen('false', 1440), false, 'PC 端手动关闭后按记住的来');

  const inspectorHook = readWebSource('features/chat/area/useInspectorPanel.ts');
  assert.match(inspectorHook, /resolveInitialInspectorOpen\(localStorage\.getItem\('pi-right-inspector-open'\),\s*viewportWidth\)/);

  // 行为级 SSR 断言：SSR 无 window 时默认收起，ChatArea 首屏不渲染 RightTaskPanel 内容，且 InspectorSkeleton 可独立渲染。
  const { InspectorSkeleton } = await importWeb<any>('ui/InspectorSkeleton');
  const skeletonHtml = await renderUi(h(InspectorSkeleton));
  assert.ok(skeletonHtml.includes('role="status"'));
  assert.ok(skeletonHtml.includes('正在加载工作台…'));

  const { ChatArea } = await importWeb<any>('features/chat/ChatArea');
  const noop = () => {};
  const asyncNoop = async () => {};
  const originalError = console.error;
  console.error = (...args: unknown[]) => {
    if (typeof args[0] === 'string' && args[0].includes('useLayoutEffect does nothing on the server')) return;
    originalError(...args);
  };
  let chatHtml = '';
  try {
    chatHtml = await renderUi(
      h(ChatArea, {
        activeBot: { id: 'bot-a', name: 'ALPHA', icon: 'robot', color: 'emerald', group: 'default', soul: '', model: { provider: 'fake', modelId: 'fake-1' } },
        allBots: [],
        availableModels: [],
        entries: [],
        liveState: null,
        tasks: [],
        onSendMessage: asyncNoop,
        onResetThread: asyncNoop,
        onSelectBot: noop,
        onUpdateBot: asyncNoop,
      }),
    );
  } finally {
    console.error = originalError;
  }
  assert.equal(chatHtml.includes('data-inspector-section='), false, 'SSR 默认收起时首屏不挂载工作台面板');
});

test('工作台单面板折叠布局与运行状态指标：无三分页 Tab，展示缓存命中率与 TPS', async () => {
  const panelSource = readWebSource('features/board/RightTaskPanel.tsx');
  assert.doesNotMatch(panelSource, /SegmentedControl/, '工作台不再使用三分页 Tab 切换');

  const { RightTaskPanel } = await importWeb<any>('features/board/RightTaskPanel');
  const noop = () => {};
  const bot = { id: 'bot-a', name: 'ALPHA', avatar: { icon: 'robot', color: 'emerald', shape: 'squircle' }, createdAt: 1, updatedAt: 1 };
  const html = await renderUi(
    h(RightTaskPanel, {
      open: true,
      onClose: noop,
      tasks: [],
      schedules: [],
      allBots: [bot],
      activeBot: bot,
      onSelectTask: noop,
      topicsPanel: {
        topics: [],
        loading: false,
        error: '',
        onReload: noop,
        onOpenTopic: noop,
      },
      liveState: {
        conversationId: 'conv-1',
        running: false,
        partial: '',
        tools: [],
        turns: 2,
        maxTurns: 200,
        contextTokens: 40_000,
        contextWindow: 200_000,
        cacheReadTokens: 32_960,
        cacheHitRatio: 0.824,
        ttftMs: 1420,
        tokensPerSecond: 45.6,
        model: { provider: 'fake', modelId: 'fake-model-1' },
        thinkingLevel: 'high',
      },
      extensions: [
        {
          id: 'perf-metrics',
          name: '运行性能指标',
          version: '1.0.0',
          description: '运行状态指标测试夹具',
          runtime: 'none' as const,
          builtin: true,
          enabled: true,
          scope: { scope: 'global' as const },
          config: {},
          status: 'idle' as const,
          tools: [],
          ui: {
            runtimeMetrics: {
              items: [
                {
                  id: 'runtime-cache-hit',
                  icon: 'cache',
                  label: '缓存命中率',
                  shortLabel: '缓存',
                  metaTemplate: "{{ live.cacheReadTokens > 0 ? tok(live.cacheReadTokens) : '' }}",
                  valueTemplate: "{{ live.cacheHitRatio != null ? pct(live.cacheHitRatio, 1) : '' }}",
                },
                {
                  id: 'runtime-ttft',
                  icon: 'timer',
                  label: '首字耗时',
                  shortLabel: '首字',
                  metaTemplate: 'TTFT',
                  valueTemplate: "{{ live.ttftMs > 0 ? ms(live.ttftMs, 1) : '' }}",
                },
                {
                  id: 'runtime-tps',
                  icon: 'flame',
                  label: '输出速度',
                  shortLabel: '速度',
                  metaTemplate: 'TPS',
                  valueTemplate: "{{ live.tokensPerSecond > 0 ? fixed(live.tokensPerSecond, 1) : '' }}",
                  unit: 'tok/s',
                },
              ],
            },
          },
          installedAt: 1,
          updatedAt: 1,
        },
      ],
    }),
  );

  // 所有模块同屏在一个面板内按折叠块排列
  for (const sectionTitle of ['运行状态', '后台分身', '智能体协作', '定时任务', '记忆与能力', '历史话题']) {
    assert.ok(html.includes(sectionTitle), `单面板应同时挂载模块「${sectionTitle}」`);
  }
  // 缓存命中率（保留 1 位小数）、首字耗时（TTFT）与 TPS 显示
  assert.ok(html.includes('缓存命中率'));
  assert.ok(html.includes('82.4%'));
  assert.ok(html.includes('33.0k'));
  assert.ok(html.includes('首字耗时'));
  assert.ok(html.includes('TTFT'));
  assert.ok(html.includes('1.4'));
  assert.ok(html.includes('输出速度'));
  assert.ok(html.includes('45.6'));
  assert.ok(html.includes('tok/s'));

  // 工作台不再渲染当前模型卡片（聊天框底部已展示）
  assert.equal(html.includes('当前模型'), false, '工作台运行状态不应再渲染当前模型块');
  assert.equal(html.includes('fake-model-1'), false, '工作台运行状态及折叠摘要不应渲染模型 ID');

  // 运行状态默认展开，其余五个分组全部默认折叠
  assert.match(html, /data-inspector-section="runtime"[\s\S]*?aria-expanded="true"/, '运行状态默认展开');
  for (const collapsedId of ['subagents', 'collaborations', 'scheduled-tasks', 'capabilities', 'topics']) {
    assert.match(
      html,
      new RegExp(`data-inspector-section="${collapsedId}"[\\s\\S]*?aria-expanded="false"`),
      `工作台分组 ${collapsedId} 应默认折叠`,
    );
  }

  // 运行状态三栏指标卡保持一排三列，窄容器下通过容器查询自动切换缩写标签避免裁切
  assert.ok(html.includes('runtime-metrics-container'), '指标卡外层应挂容器查询包装');
  assert.ok(html.includes('runtime-metrics-grid'), '指标卡应使用响应式网格类');
  assert.ok(html.includes('data-cols="3"'), '三张指标卡应标记为三列同排');
  assert.ok(html.includes('runtime-metric-label-short'), '指标卡应提供缩写标签供窄容器切换');
  assert.ok(html.includes('缓存') && html.includes('首字') && html.includes('速度'), '三项指标应具备缩写 label');
  const runtimeSource = readWebSource('features/inspector/RuntimeSection.tsx');
  assert.doesNotMatch(runtimeSource, /grid-cols-3/, '网格布局收口到 CSS 容器查询中');
  const indexCss = readWebSource('index.css');
  assert.match(indexCss, /grid-template-columns:\s*repeat\(3,\s*minmax\(0,\s*1fr\)\)/, '移动端默认三列一排');
  assert.match(indexCss, /@container runtime-metrics \(min-width:/, '宽容器时切回完整标签');
});
