import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, readWebSource, renderUi } from './helpers/web.js';

const { ChatHeaderBar } = await importWeb<typeof import('../web/src/features/chat/area/ChatHeaderBar.js')>(
  'features/chat/area/ChatHeaderBar',
);
const { resetStore } = await importWeb<typeof import('../web/src/store/state.js')>('store/state');
const { useBotActions } = await importWeb<typeof import('../web/src/app/useBotActions.js')>('app/useBotActions');

const BASE_HEADER_PROPS = {
  activeBot: { id: 'bot-1', name: 'Helper' } as any,
  unreadTotal: 0,
  turns: 1,
  maxTurns: 100,
  turnBudgetTight: false,
  contextTokens: 1000,
  contextWindow: 100_000,
  enabledBotSchedulesCount: 0,
  runningBotSchedulesCount: 0,
  stoppableCount: 0,
  rightPanelOpen: false,
  hasRunningTasks: false,
  onOpenSchedulesInspector: () => {},
  onOpenStopAll: () => {},
  onOpenConfirmReset: () => {},
  onToggleRightPanel: () => {},
};

test('SSE 重连提示：首次加载与短暂抖动不显示，超时断开后顶栏显示「重连中」，恢复后自动消失', async () => {
  const sseStore = await importWeb<typeof import('../web/src/app/sseConnectionStore.js')>('app/sseConnectionStore');
  sseStore.resetSseConnectionState();

  try {
    // 1. 首次加载默认不提示
    assert.equal(sseStore.isSseReconnectingVisible(), false);
    const initialHtml = await renderUi(h(ChatHeaderBar, BASE_HEADER_PROPS));
    assert.equal(initialHtml.includes('data-sse-status="reconnecting"'), false);

    // 2. 短暂抖动：延迟窗口内不闪烁
    sseStore.markSseReconnecting(1_000);
    assert.equal(
      sseStore.shouldShowSseReconnecting(
        { reconnecting: true, disconnectedAt: 1_000 },
        1_000 + sseStore.SSE_RECONNECT_HINT_DELAY_MS - 1,
      ),
      false,
    );
    const blipHtml = await renderUi(h(ChatHeaderBar, BASE_HEADER_PROPS));
    assert.equal(blipHtml.includes('data-sse-status="reconnecting"'), false, '抖动期不得闪烁重连提示');

    // 3. 持续断开超过延迟阈值后显示
    assert.equal(
      sseStore.shouldShowSseReconnecting(
        { reconnecting: true, disconnectedAt: 1_000 },
        1_000 + sseStore.SSE_RECONNECT_HINT_DELAY_MS,
      ),
      true,
    );
    await new Promise((resolve) => setTimeout(resolve, sseStore.SSE_RECONNECT_HINT_DELAY_MS + 50));
    const reconnectingHtml = await renderUi(h(ChatHeaderBar, BASE_HEADER_PROPS));
    assert.ok(reconnectingHtml.includes('data-sse-status="reconnecting"'), '断开超阈值后顶栏应显示重连中');
    assert.ok(reconnectingHtml.includes('重连中'), '顶栏文案应包含重连中');

    // 4. 恢复连接后自动消失
    sseStore.markSseConnected();
    assert.equal(sseStore.isSseReconnectingVisible(), false);
    const recoveredHtml = await renderUi(h(ChatHeaderBar, BASE_HEADER_PROPS));
    assert.equal(recoveredHtml.includes('data-sse-status="reconnecting"'), false, '恢复后应自动消失');
  } finally {
    sseStore.resetSseConnectionState();
  }

  // 接线检查：沿用既有 EventSource（useAppEvents + systemHandlers），不另建连接
  const useAppEventsSrc = readWebSource('app/useAppEvents.ts');
  const systemHandlersSrc = readWebSource('app/events/systemHandlers.ts');
  assert.match(useAppEventsSrc, /markSseReconnecting/);
  assert.match(useAppEventsSrc, /resetSseConnectionState/);
  assert.match(systemHandlersSrc, /markSseConnected/);
  assert.match(systemHandlersSrc, /markSseReconnecting/);
  assert.equal((useAppEventsSrc.match(/new EventSource\(/g) ?? []).length, 1, '只能有一处 EventSource');
});

test('操作失败提示：useBotActions 失败展示简短提示且只提示一次；AbortError 不算失败；删除弹窗自行报错不重复弹条', async () => {
  const noticeStore = await importWeb<typeof import('../web/src/app/actionNoticeStore.js')>('app/actionNoticeStore');
  noticeStore.clearActionNotice();
  resetStore();

  const realFetch = globalThis.fetch;
  const realError = console.error;
  console.error = () => {};

  let actions: ReturnType<typeof useBotActions> | undefined;
  const Probe = () => {
    actions = useBotActions({ loadBootstrap: async () => {}, onCreatedFromTemplate: () => {} });
    return null;
  };
  await renderUi(h(Probe));
  assert.ok(actions);

  try {
    // 1. 删除分组失败应有提示
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: '分组不存在' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch;
    await actions.handleDeleteGroup('g-1');
    const delNotice = noticeStore.getActionNotice();
    assert.ok(delNotice, '删除分组失败应弹出提示');
    assert.equal(delNotice.tone, 'error');
    assert.ok(delNotice.text.includes('分组不存在'), `提示应包含简短原因，实际: ${delNotice.text}`);
    const { AppActionNotice } = await importWeb<typeof import('../web/src/app/AppActionNotice.js')>('app/AppActionNotice');
    const noticeHtml = await renderUi(h(AppActionNotice, {}));
    assert.ok(noticeHtml.includes('data-ui="action-error-notice"'), 'AppActionNotice 应渲染错误提示条');
    assert.ok(noticeHtml.includes('role="alert"'), '错误提示条应为 role=alert');
    assert.ok(noticeHtml.includes('分组不存在'), '错误提示条应展示失败原因');

    // 2. 其余用户主动操作失败也应提示
    const cases: Array<{ name: string; run: () => Promise<void> }> = [
      { name: 'move', run: () => actions!.handleMoveBot('b-1', 'g-1') },
      { name: 'lock', run: () => actions!.handleToggleBotLocked('b-1', true) },
      { name: 'pinBot', run: () => actions!.handleToggleBotPin('b-1', true) },
      { name: 'pinGroup', run: () => actions!.handleToggleGroupPin('g-1', true) },
      { name: 'clone', run: () => actions!.handleCloneBot('b-1', 'copy') },
      { name: 'update', run: () => actions!.handleUpdateBot('b-1', { pinned: true }) },
      { name: 'reorderBots', run: () => actions!.handleReorderBots({ section: 'ungrouped', botIds: ['b-1'] }) },
      { name: 'reorderGroups', run: () => actions!.handleReorderGroups({ pinned: false, groupIds: ['g-1'] }) },
    ];
    for (const c of cases) {
      noticeStore.clearActionNotice();
      await c.run();
      assert.ok(noticeStore.getActionNotice(), `${c.name} 失败后应显示提示`);
    }

    // 3. 同一错误对象只提示一次
    noticeStore.clearActionNotice();
    const sharedErr = new Error('重复错误');
    assert.equal(noticeStore.reportActionError('操作', sharedErr), true);
    assert.equal(noticeStore.reportActionError('操作', sharedErr), false);

    // 4. 用户主动取消（AbortError）不提示
    noticeStore.clearActionNotice();
    const abortErr = new DOMException('Aborted', 'AbortError');
    globalThis.fetch = (async () => {
      throw abortErr;
    }) as typeof fetch;
    await actions.handleMoveBot('b-1', null);
    assert.equal(noticeStore.getActionNotice(), null, 'AbortError 不应提示失败');

    // 5. handleDeleteBot 抛给 DeleteBotDialog 内联显示，hook 层不重复弹条
    noticeStore.clearActionNotice();
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: '被占用' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch;
    await assert.rejects(() => actions!.handleDeleteBot('b-1'));
    assert.equal(noticeStore.getActionNotice(), null, 'handleDeleteBot 不应重复弹条');
  } finally {
    globalThis.fetch = realFetch;
    console.error = realError;
    noticeStore.clearActionNotice();
  }

  // App.tsx 必须挂载提示条；handleAbortThread 失败也要提示；后台轮询不得引入 reportActionError
  const appSrc = readWebSource('app/App.tsx');
  assert.match(appSrc, /<AppActionNotice\b/);
  assert.match(readWebSource('app/useThreadActions.ts'), /reportActionError/);
  assert.equal(readWebSource('app/useAppBootstrap.ts').includes('reportActionError'), false);
  assert.equal(readWebSource('app/useUnreadAndTasks.ts').includes('reportActionError'), false);
});

test('命令面板接线：App.tsx 传 onToggleSidebar / onToggleInspector 并复用桌面与手机现有开关逻辑', async () => {
  const appSrc = readWebSource('app/App.tsx');
  assert.match(appSrc, /<CommandPalette[\s\S]*onToggleSidebar=\{sidebarShell\.handleToggleSidebar\}/);
  assert.match(appSrc, /<CommandPalette[\s\S]*sidebarOpen=/);
  assert.match(appSrc, /<CommandPalette[\s\S]*onToggleInspector=\{settingsOpen \? undefined : handleToggleInspector\}/);
  assert.match(appSrc, /<CommandPalette[\s\S]*inspectorOpen=\{rightPanelOpen\}/);
  assert.match(appSrc, /useSidebarShellState/);

  const sidebarShellSrc = readWebSource('features/sidebar/useSidebarShellState.ts');
  assert.match(sidebarShellSrc, /pibot:sidebar-collapsed/);
  assert.match(sidebarShellSrc, /setMobileMenuOpen/);

  const sidebarTypesSrc = readWebSource('features/sidebar/sidebarTypes.ts');
  assert.match(sidebarTypesSrc, /desktopCollapsed\?:\s*boolean/);
  assert.match(sidebarTypesSrc, /onToggleDesktopCollapse\?:\s*\(\) => void/);

  const sidebarSrc = readWebSource('features/sidebar/Sidebar.tsx');
  assert.match(sidebarSrc, /desktopCollapsed\s*:\s*desktopCollapsedProp/);
  assert.match(sidebarSrc, /onToggleDesktopCollapse\s*:\s*onToggleDesktopCollapseProp/);

  const inspector = await importWeb<typeof import('../web/src/features/chat/area/useInspectorPanel.js')>(
    'features/chat/area/useInspectorPanel',
  );
  const inspectorSrc = readWebSource('features/chat/area/useInspectorPanel.ts');
  assert.match(inspectorSrc, /pi-right-inspector-open/);
  inspector.setRightPanelOpenShared(false);
  assert.equal(inspector.getRightPanelOpen(), false);
  inspector.toggleRightPanelOpenShared();
  assert.equal(inspector.getRightPanelOpen(), true);
  inspector.toggleRightPanelOpenShared();
  assert.equal(inspector.getRightPanelOpen(), false);
});
