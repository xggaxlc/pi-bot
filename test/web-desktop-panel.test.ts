import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import type { DesktopStatus } from '../src/contracts/desktop.js';
import { h, importWeb, installSsrDialogPortal, readWebSource, renderUi, repoRoot } from './helpers/web.js';

installSsrDialogPortal();

const {
  DESKTOP_SHORTCUTS,
  buildDesktopWsUrl,
  clampDesktopWidth,
  createBoundedRenderQueue,
  domButtonsToRfbMask,
  domKeyToKeysym,
  formatBandwidth,
  parseDirtyRectFrame,
  resolveDesktopLifecycleAction,
  resolveDesktopStatusBadge,
  resolveInitialDesktopQuality,
  shouldPollDesktopStatus,
} = await importWeb<typeof import('../web/src/features/desktop/desktopHelpers.js')>(
  'features/desktop/desktopHelpers',
);

const { DesktopPanel } = await importWeb<typeof import('../web/src/features/desktop/DesktopPanel.js')>(
  'features/desktop/DesktopPanel',
);
const { DesktopToolbar } = await importWeb<typeof import('../web/src/features/desktop/DesktopToolbar.js')>(
  'features/desktop/DesktopToolbar',
);
const { DesktopSetupGuide } = await importWeb<typeof import('../web/src/features/desktop/DesktopSetupGuide.js')>(
  'features/desktop/DesktopSetupGuide',
);
const { DesktopCanvasView } = await importWeb<typeof import('../web/src/features/desktop/DesktopCanvasView.js')>(
  'features/desktop/DesktopCanvasView',
);
const { ChatHeaderBar } = await importWeb<typeof import('../web/src/features/chat/area/ChatHeaderBar.js')>(
  'features/chat/area/ChatHeaderBar',
);
const { CommandPalette } = await importWeb<typeof import('../web/src/shell/CommandPalette.js')>(
  'shell/CommandPalette',
);

function makeStatus(overrides: Partial<DesktopStatus> = {}): DesktopStatus {
  return {
    platform: 'linux',
    mode: 'virtual-xvnc',
    supported: true,
    installed: true,
    running: true,
    managed: true,
    host: '127.0.0.1',
    port: 5999,
    display: ':99',
    resolution: '1280x800',
    pid: 43210,
    passwordlessSudo: true,
    installCommand: 'pi-bot desktop setup',
    aptCommand:
      'sudo apt-get update && sudo apt-get install -y tigervnc-standalone-server xfce4 xfce4-terminal dbus-x11 fonts-noto-cjk',
    dependencies: [
      { name: 'Xvnc', installed: true, command: 'Xvnc', packageHint: 'tigervnc-standalone-server' },
      { name: 'XFCE / Openbox', installed: true, command: 'startxfce4', packageHint: 'xfce4' },
      { name: 'D-Bus X11', installed: true, command: 'dbus-launch', packageHint: 'dbus-x11' },
    ],
    setup: {
      state: 'idle',
      logs: [],
    },
    message: '虚拟桌面运行中',
    ...overrides,
  } as DesktopStatus;
}

test('desktopHelpers: formatBandwidth 正确格式化 B/s、KB/s 与 MB/s', () => {
  assert.equal(formatBandwidth(0), '0 B/s');
  assert.equal(formatBandwidth(-100), '0 B/s');
  assert.equal(formatBandwidth(Number.NaN), '0 B/s');
  assert.equal(formatBandwidth(512.4), '512 B/s');
  assert.equal(formatBandwidth(12.4 * 1024), '12.4 KB/s');
  assert.equal(formatBandwidth(1.2 * 1024 * 1024), '1.2 MB/s');
});

test('desktopHelpers: resolveInitialDesktopQuality 根据网络状况选择 hd 或 saver', () => {
  assert.equal(resolveInitialDesktopQuality(null), 'hd');
  assert.equal(resolveInitialDesktopQuality({}), 'hd');
  assert.equal(resolveInitialDesktopQuality({ effectiveType: '4g' }), 'hd');
  assert.equal(resolveInitialDesktopQuality({ saveData: true }), 'saver');
  assert.equal(resolveInitialDesktopQuality({ type: 'cellular' }), 'saver');
  assert.equal(resolveInitialDesktopQuality({ effectiveType: 'slow-2g' }), 'saver');
  assert.equal(resolveInitialDesktopQuality({ effectiveType: '2g' }), 'saver');
  assert.equal(resolveInitialDesktopQuality({ effectiveType: '3g' }), 'saver');
});

test('desktopHelpers: clampDesktopWidth 限制面板宽度在 [420, max(480, floor(vp * 0.72))]', () => {
  assert.equal(clampDesktopWidth(200, 1440), 420);
  assert.equal(clampDesktopWidth(640, 1440), 640);
  assert.equal(clampDesktopWidth(1400, 1440), Math.floor(1440 * 0.72));
  assert.equal(clampDesktopWidth(999, 500), 480);
  assert.equal(clampDesktopWidth(Number.NaN, 1440), 420);
  assert.equal(clampDesktopWidth(600), 600);
});

test('desktopHelpers: buildDesktopWsUrl 按 http/https 协议生成 ws/wss 地址', () => {
  assert.equal(
    buildDesktopWsUrl({ protocol: 'http:', host: '127.0.0.1:3210' }, 'hd'),
    'ws://127.0.0.1:3210/api/desktop/ws?quality=hd',
  );
  assert.equal(
    buildDesktopWsUrl({ protocol: 'https:', host: 'bot.example.com' }, 'saver'),
    'wss://bot.example.com/api/desktop/ws?quality=saver',
  );
});

test('desktopHelpers: parseDirtyRectFrame 解析 10 字节头与 payload，非法帧返回 null', () => {
  assert.equal(parseDirtyRectFrame(new ArrayBuffer(9)), null);

  const badMagic = new Uint8Array(12);
  badMagic[0] = 0x02;
  badMagic[1] = 1;
  assert.equal(parseDirtyRectFrame(badMagic.buffer), null);

  const badFmt = new Uint8Array(12);
  badFmt[0] = 0x01;
  badFmt[1] = 9;
  assert.equal(parseDirtyRectFrame(badFmt.buffer), null);

  const webpFrame = new Uint8Array(14);
  const view = new DataView(webpFrame.buffer);
  view.setUint8(0, 0x01);
  view.setUint8(1, 1);
  view.setUint16(2, 120, false);
  view.setUint16(4, 240, false);
  view.setUint16(6, 640, false);
  view.setUint16(8, 360, false);
  webpFrame.set([0x52, 0x49, 0x46, 0x46], 10);

  const parsedWebp = parseDirtyRectFrame(webpFrame.buffer);
  assert.ok(parsedWebp);
  assert.equal(parsedWebp.format, 'webp');
  assert.equal(parsedWebp.x, 120);
  assert.equal(parsedWebp.y, 240);
  assert.equal(parsedWebp.width, 640);
  assert.equal(parsedWebp.height, 360);
  assert.deepEqual([...parsedWebp.payload], [0x52, 0x49, 0x46, 0x46]);

  const rgbaFrame = new Uint8Array(14);
  const rgbaView = new DataView(rgbaFrame.buffer);
  rgbaView.setUint8(0, 0x01);
  rgbaView.setUint8(1, 2);
  rgbaView.setUint16(2, 0, false);
  rgbaView.setUint16(4, 10, false);
  rgbaView.setUint16(6, 1, false);
  rgbaView.setUint16(8, 1, false);
  rgbaFrame.set([255, 0, 128, 255], 10);

  const parsedRgba = parseDirtyRectFrame(rgbaFrame.buffer);
  assert.ok(parsedRgba);
  assert.equal(parsedRgba.format, 'rgba');
  assert.deepEqual([...parsedRgba.payload], [255, 0, 128, 255]);
});

test('desktopHelpers: domKeyToKeysym、domButtonsToRfbMask 与 DESKTOP_SHORTCUTS 映射正确', () => {
  assert.equal(domKeyToKeysym('Enter'), 0xff0d);
  assert.equal(domKeyToKeysym('Backspace'), 0xff08);
  assert.equal(domKeyToKeysym('Tab'), 0xff09);
  assert.equal(domKeyToKeysym('Escape'), 0xff1b);
  assert.equal(domKeyToKeysym('Delete'), 0xffff);
  assert.equal(domKeyToKeysym('Home'), 0xff50);
  assert.equal(domKeyToKeysym('End'), 0xff57);
  assert.equal(domKeyToKeysym('PageUp'), 0xff55);
  assert.equal(domKeyToKeysym('PageDown'), 0xff56);
  assert.equal(domKeyToKeysym('Insert'), 0xff63);
  assert.equal(domKeyToKeysym('ArrowLeft'), 0xff51);
  assert.equal(domKeyToKeysym('ArrowUp'), 0xff52);
  assert.equal(domKeyToKeysym('ArrowRight'), 0xff53);
  assert.equal(domKeyToKeysym('ArrowDown'), 0xff54);
  assert.equal(domKeyToKeysym('F1'), 0xffbe);
  assert.equal(domKeyToKeysym('F12'), 0xffc9);
  assert.equal(domKeyToKeysym('Control', 'ControlLeft'), 0xffe3);
  assert.equal(domKeyToKeysym('Control', 'ControlRight'), 0xffe4);
  assert.equal(domKeyToKeysym('Shift', 'ShiftLeft'), 0xffe1);
  assert.equal(domKeyToKeysym('Shift', 'ShiftRight'), 0xffe2);
  assert.equal(domKeyToKeysym('Alt', 'AltLeft'), 0xffe9);
  assert.equal(domKeyToKeysym('Alt', 'AltRight'), 0xffea);
  assert.equal(domKeyToKeysym('Meta', 'MetaLeft'), 0xffeb);
  assert.equal(domKeyToKeysym('Meta', 'MetaRight'), 0xffec);
  assert.equal(domKeyToKeysym(' '), 0x0020);
  assert.equal(domKeyToKeysym('Spacebar'), 0x0020);
  assert.equal(domKeyToKeysym('a'), 0x61);
  assert.equal(domKeyToKeysym('中'), 0x01000000 + '中'.codePointAt(0)!);
  assert.equal(domKeyToKeysym('Dead'), null);
  assert.equal(domKeyToKeysym(''), null);

  assert.equal(domButtonsToRfbMask(0), 0);
  assert.equal(domButtonsToRfbMask(1), 1); // left
  assert.equal(domButtonsToRfbMask(2), 4); // right -> RFB bit2
  assert.equal(domButtonsToRfbMask(4), 2); // middle -> RFB bit1
  assert.equal(domButtonsToRfbMask(7), 7);

  const labels = DESKTOP_SHORTCUTS.map((s) => s.label);
  assert.deepEqual(labels, ['Esc', 'Ctrl+C', 'Ctrl+V', 'Alt+Tab', 'Super']);
});

test('DesktopPanel SSR: 关闭态不输出内容；默认加载态渲染工具栏与检测提示', async () => {
  const closedHtml = await renderUi(h(DesktopPanel, { open: false, onClose: () => {} }));
  assert.equal(closedHtml, '');

  const loadingHtml = await renderUi(h(DesktopPanel, { open: true, onClose: () => {} }));
  assert.ok(loadingHtml.includes('电脑桌面'));
  assert.ok(loadingHtml.includes('高清'));
  assert.ok(loadingHtml.includes('省流'));
  assert.ok(loadingHtml.includes('检测中…'));
  assert.ok(loadingHtml.includes('正在检测桌面环境…'));
  assert.ok(loadingHtml.includes('收起并省流断开'));
});

test('DesktopPanel SSR: Linux 未安装引导态展示依赖清单、自动安装/手动命令及实时日志', async () => {
  const uninstalledSudo = makeStatus({
    installed: false,
    running: false,
    passwordlessSudo: true,
    dependencies: [
      { name: 'Xvnc', installed: false, command: 'Xvnc', packageHint: 'tigervnc-standalone-server' },
      { name: 'XFCE / Openbox', installed: true, command: 'startxfce4', packageHint: 'xfce4' },
    ],
    setup: {
      state: 'running',
      logs: ['Hit:1 http://archive.ubuntu.com/ubuntu noble InRelease', 'Installing tigervnc-standalone-server...'],
    },
    message: '缺少桌面组件 Xvnc',
  });

  const sudoHtml = await renderUi(
    h(DesktopPanel, { open: true, onClose: () => {}, initialStatus: uninstalledSudo }),
  );
  assert.ok(sudoHtml.includes('尚未安装虚拟桌面组件'));
  assert.ok(sudoHtml.includes('缺失'));
  assert.ok(sudoHtml.includes('已安装'));
  assert.ok(sudoHtml.includes('一键自动安装桌面组件'));
  assert.ok(sudoHtml.includes('pi-bot desktop setup'));
  assert.ok(sudoHtml.includes('tigervnc-standalone-server'));
  assert.ok(sudoHtml.includes('正在安装…'));
  assert.ok(sudoHtml.includes('Installing tigervnc-standalone-server...'));

  const noSudo = makeStatus({
    installed: false,
    running: false,
    passwordlessSudo: false,
    message: '需要手动安装桌面依赖',
  });
  const noSudoHtml = await renderUi(h(DesktopPanel, { open: true, onClose: () => {}, initialStatus: noSudo }));
  assert.ok(noSudoHtml.includes('当前账号未配置免密 sudo'));
  assert.equal(noSudoHtml.includes('一键自动安装桌面组件'), false);
  assert.ok(noSudoHtml.includes('pi-bot desktop setup'));
});

test('DesktopPanel SSR: 运行态渲染 canvas 画布、快捷输入与快捷键；后台暂停态渲染省流横幅', async () => {
  const runningHtml = await renderUi(
    h(DesktopPanel, {
      open: true,
      onClose: () => {},
      initialStatus: makeStatus({ running: true, resolution: '1440x900' }),
    }),
  );
  assert.ok(runningHtml.includes('运行中'));
  assert.ok(runningHtml.includes('<canvas'));
  assert.ok(runningHtml.includes('width="1440"'));
  assert.ok(runningHtml.includes('height="900"'));
  assert.ok(runningHtml.includes('aria-label="远程电脑桌面画面"'));
  assert.ok(runningHtml.includes('cursor-default'), '桌面画布使用常规指针，不叠加 + 十字准星');
  assert.equal(runningHtml.includes('cursor-crosshair'), false);
  assert.ok(runningHtml.includes('data-desktop-toolbar=""'));
  assert.equal((runningHtml.match(/border-b\b/g) ?? []).length, 1, '顶部只保留 1 个紧凑工具栏，不再拆两行带分隔线');
  assert.ok(runningHtml.includes('placeholder="发送文字到电脑…"'));
  assert.ok(runningHtml.includes('Ctrl+C'));
  assert.ok(runningHtml.includes('Alt+Tab'));
  assert.ok(runningHtml.includes('Super'));
  assert.ok(runningHtml.includes('aria-label="停止桌面"'));

  const canvasSource = readWebSource('features/desktop/DesktopCanvasView.tsx');
  assert.equal(canvasSource.includes('cursor-crosshair'), false);
  assert.ok(canvasSource.includes('cursor-default'));

  const pausedHtml = await renderUi(
    h(DesktopPanel, {
      open: true,
      onClose: () => {},
      initialStatus: makeStatus({ running: true }),
      initialPaused: true,
    }),
  );
  assert.ok(pausedHtml.includes('已省流暂停'));
  assert.ok(pausedHtml.includes('后台省流已暂停画面传输'));
  assert.ok(pausedHtml.includes('恢复连接'));
  assert.equal(pausedHtml.includes('<canvas'), false);
});

test('DesktopPanel SSR: 不支持平台与未启动状态渲染友好提示', async () => {
  const unsupportedHtml = await renderUi(
    h(DesktopPanel, {
      open: true,
      onClose: () => {},
      initialStatus: makeStatus({
        platform: 'unsupported',
        supported: false,
        installed: false,
        running: false,
        managed: false,
        message: '暂不支持 win32 桌面',
      }),
    }),
  );
  assert.ok(unsupportedHtml.includes('当前系统暂不支持内置桌面'));
  assert.ok(unsupportedHtml.includes('暂不支持 win32 桌面'));

  const macStoppedHtml = await renderUi(
    h(DesktopPanel, {
      open: true,
      onClose: () => {},
      initialStatus: makeStatus({
        platform: 'darwin',
        supported: true,
        installed: true,
        running: false,
        managed: false,
        port: 5900,
        message: '请在系统设置 → 通用 → 共享 → 屏幕共享 中开启',
      }),
    }),
  );
  assert.ok(macStoppedHtml.includes('远程屏幕共享未开启'));
  assert.ok(macStoppedHtml.includes('重新检测'));
});

test('接线：ChatHeaderBar 电脑桌面开关按钮与 CommandPalette 快捷命令', async () => {
  const headerClosed = await renderUi(
    h(ChatHeaderBar, {
      activeBot: null,
      unreadTotal: 0,
      turns: null,
      maxTurns: null,
      turnBudgetTight: false,
      contextTokens: null,
      contextWindow: null,
      enabledBotSchedulesCount: 0,
      runningBotSchedulesCount: 0,
      stoppableCount: 0,
      desktopOpen: false,
      rightPanelOpen: false,
      hasRunningTasks: false,
      onOpenSchedulesInspector: () => {},
      onOpenStopAll: () => {},
      onOpenConfirmReset: () => {},
      onToggleDesktop: () => {},
      onToggleRightPanel: () => {},
    }),
  );
  assert.ok(headerClosed.includes('aria-label="打开电脑桌面"'));

  const headerOpen = await renderUi(
    h(ChatHeaderBar, {
      activeBot: null,
      unreadTotal: 0,
      turns: null,
      maxTurns: null,
      turnBudgetTight: false,
      contextTokens: null,
      contextWindow: null,
      enabledBotSchedulesCount: 0,
      runningBotSchedulesCount: 0,
      stoppableCount: 0,
      desktopOpen: true,
      rightPanelOpen: false,
      hasRunningTasks: false,
      onOpenSchedulesInspector: () => {},
      onOpenStopAll: () => {},
      onOpenConfirmReset: () => {},
      onToggleDesktop: () => {},
      onToggleRightPanel: () => {},
    }),
  );
  assert.ok(headerOpen.includes('aria-label="收起电脑桌面"'));

  const paletteHtml = await renderUi(
    h(CommandPalette, {
      open: true,
      onOpenChange: () => {},
      bots: [],
      activeBotId: null,
      onSelectBot: () => {},
      onOpenSettings: () => {},
      onToggleDesktop: () => {},
    }),
  );
  assert.ok(paletteHtml.includes('打开/关闭电脑桌面'));

  const appSource = readWebSource('app/App.tsx');
  assert.match(appSource, /toggleDesktopSeq=\{toggleDesktopSeq\}/);
  assert.match(appSource, /onToggleDesktop=\{\(\) => setToggleDesktopSeq/);
});

test('Phase 1 回归: vite.config.ts /api 代理启用 ws: true 并同步重写 proxyReqWs Origin', () => {
  const viteConfig = fs.readFileSync(path.join(repoRoot, 'web', 'vite.config.ts'), 'utf8');
  assert.match(viteConfig, /ws:\s*true/);
  assert.match(viteConfig, /proxy\.on\('proxyReq',\s*rewriteOrigin\)/);
  assert.match(viteConfig, /proxy\.on\('proxyReqWs',\s*rewriteOrigin\)/);
});

test('Phase 1 回归: wsState === "error" 渲染 rose 连接异常徽章且不回落为运行中/未启动', async () => {
  const runningStatus = makeStatus({ running: true });
  const errorBadge = resolveDesktopStatusBadge({
    paused: false,
    wsState: 'error',
    statusLoading: false,
    status: runningStatus,
    manuallyStopped: false,
  });
  assert.equal(errorBadge.label, '连接异常');
  assert.ok(errorBadge.pill.includes('rose'));
  assert.ok(errorBadge.dot.includes('rose'));

  const noop = () => {};
  const toolbarHtml = await renderUi(
    h(DesktopToolbar, {
      status: runningStatus,
      statusLoading: false,
      wsState: 'error',
      paused: false,
      manuallyStopped: false,
      bandwidthBps: 0,
      desktopSize: { width: 1280, height: 800 },
      quality: 'hd',
      fullscreen: false,
      actionBusy: null,
      quickText: '',
      onQualityChange: noop,
      onToggleFullscreen: noop,
      onRestartDesktop: noop,
      onStopDesktop: noop,
      onClose: noop,
      onQuickTextChange: noop,
      onCompositionStart: noop,
      onCompositionEnd: noop,
      onSendQuickText: noop,
      onShortcut: noop,
      onRefreshScreen: noop,
    }),
  );
  assert.ok(toolbarHtml.includes('连接异常'));
  assert.ok(toolbarHtml.includes('text-rose-700'));
  assert.equal(toolbarHtml.includes('运行中'), false);

  const canvasHtml = await renderUi(
    h(DesktopCanvasView, {
      canvasRef: { current: null },
      desktopSize: { width: 1280, height: 800 },
      wsState: 'error',
      wsError: 'RFB 握手失败',
      onPointerDown: noop,
      onPointerMove: noop,
      onPointerUp: noop,
      onKeyDown: noop,
      onKeyUp: noop,
      onBlur: noop,
      onReconnect: noop,
    }),
  );
  assert.ok(canvasHtml.includes('桌面连接异常'));
  assert.ok(canvasHtml.includes('RFB 握手失败'));
  assert.ok(canvasHtml.includes('重新连接'));
});

test('Phase 1 回归: start/restart 校验 res.ok，失败时报错且不触发重连', () => {
  const failed = resolveDesktopLifecycleAction(
    { ok: false, status: makeStatus({ running: false, message: 'Xvnc 启动超时' }) },
    '启动桌面失败',
  );
  assert.equal(failed.ok, false);
  assert.equal(failed.shouldReconnect, false);
  assert.equal(failed.error, 'Xvnc 启动超时');

  const failedNoMsg = resolveDesktopLifecycleAction(
    { ok: false, status: makeStatus({ running: false, message: '' }) },
    '重启桌面失败',
  );
  assert.equal(failedNoMsg.ok, false);
  assert.equal(failedNoMsg.shouldReconnect, false);
  assert.equal(failedNoMsg.error, '重启桌面失败');

  const succeeded = resolveDesktopLifecycleAction(
    { ok: true, status: makeStatus({ running: true }) },
    '启动桌面失败',
  );
  assert.equal(succeeded.ok, true);
  assert.equal(succeeded.shouldReconnect, true);
  assert.equal(succeeded.error, null);

  const connSource = readWebSource('features/desktop/useDesktopConnection.ts');
  assert.match(connSource, /resolveDesktopLifecycleAction\(res,\s*fallbackError\)/);
  assert.match(connSource, /if\s*\(!outcome\.ok\)\s*\{[\s\S]*?setActionError\(outcome\.error\);\s*return;/);
});

test('Phase 1 回归: handleStopDesktop 在 POST 前屏蔽 WS 错误并在失败时回滚；轮询依赖拆细；移除 initialCanvasSize', () => {
  const connSource = readWebSource('features/desktop/useDesktopConnection.ts');
  const stopBlockMatch = connSource.match(/const handleStopDesktop = useCallback\(async \(\) => \{[\s\S]*?\}, \[manuallyStopped\]\);/);
  assert.ok(stopBlockMatch, '应存在 handleStopDesktop');
  const stopBlock = stopBlockMatch[0];
  const suppressIdx = stopBlock.indexOf('suppressWsErrorRef.current = true');
  const manualIdx = stopBlock.indexOf('setManuallyStopped(true)');
  const apiIdx = stopBlock.indexOf("await api<DesktopStartResult>('/api/desktop/stop'");
  assert.ok(suppressIdx !== -1 && manualIdx !== -1 && apiIdx !== -1);
  assert.ok(suppressIdx < apiIdx && manualIdx < apiIdx, '停止请求前必须先置 suppressWsError 与 manuallyStopped');
  assert.match(stopBlock, /catch \(err\)[\s\S]*?suppressWsErrorRef\.current = false[\s\S]*?setManuallyStopped\(prevManuallyStopped\)/);

  // 轮询间隔判断与依赖数组不得依赖整个 status 对象
  assert.deepEqual(shouldPollDesktopStatus(undefined, undefined), { poll: false, intervalMs: 2500 });
  assert.deepEqual(shouldPollDesktopStatus(false, 'idle'), { poll: true, intervalMs: 2500 });
  assert.deepEqual(shouldPollDesktopStatus(false, 'running'), { poll: true, intervalMs: 1500 });
  assert.deepEqual(shouldPollDesktopStatus(true, 'idle'), { poll: false, intervalMs: 2500 });
  assert.match(connSource, /\[open,\s*statusInstalled,\s*setupState,\s*fetchStatus\]/);

  // 移除 initialCanvasSize 与 fetchStatus 内的命令式 canvas.width/height 赋值
  const panelSource = readWebSource('features/desktop/DesktopPanel.tsx');
  const canvasViewSource = readWebSource('features/desktop/DesktopCanvasView.tsx');
  assert.equal(panelSource.includes('initialCanvasSize'), false);
  assert.equal(canvasViewSource.includes('initialCanvasSize'), false);
  assert.equal(connSource.includes('canvas.width = parsed.width'), false);
});

test('Phase 1 回归: createBoundedRenderQueue 在积压时丢弃最旧 WebP 帧但绝不丢弃 resize 与 copyrect', async () => {
  const queue = createBoundedRenderQueue(3);
  const executed: string[] = [];

  let releaseBlocker!: () => void;
  const blocker = new Promise<void>((resolve) => {
    releaseBlocker = resolve;
  });

  queue.enqueue(async () => {
    executed.push('blocker:start');
    await blocker;
    executed.push('blocker:end');
  });

  for (let i = 1; i <= 5; i += 1) {
    queue.enqueue(() => {
      executed.push(`webp-${i}`);
    }, { droppable: true });
    if (i === 2) {
      queue.enqueue(() => {
        executed.push('resize-1');
      }, { droppable: false });
      queue.enqueue(() => {
        executed.push('copyrect-1');
      }, { droppable: false });
    }
  }

  // 队列中积压数大于 0，可丢弃 WebP 队列最多保留 3 个最新帧（webp-3, webp-4, webp-5）
  assert.ok(queue.getPendingCount() >= 5);
  assert.equal(queue.getPendingDroppableCount(), 3);

  // 单帧异常不影响后续帧执行
  queue.enqueue(() => {
    throw new Error('decode failed');
  }, { droppable: false });
  queue.enqueue(() => {
    executed.push('after-error');
  }, { droppable: false });

  releaseBlocker();
  await queue.whenIdle();

  assert.equal(queue.getPendingCount(), 0);
  assert.equal(queue.getPendingDroppableCount(), 0);
  assert.deepEqual(executed, [
    'blocker:start',
    'blocker:end',
    'resize-1',
    'copyrect-1',
    'webp-3',
    'webp-4',
    'webp-5',
    'after-error',
  ]);
});

test('Phase 2 回归: DesktopSetupGuide 子组件独立静态渲染', async () => {
  const html = await renderUi(
    h(DesktopSetupGuide, {
      status: makeStatus({
        installed: false,
        running: false,
        setup: { state: 'failed', logs: ['E: Unable to locate package'], error: 'apt exited with 100' },
      }),
      actionBusy: null,
      onRunSetup: () => {},
    }),
  );
  assert.ok(html.includes('尚未安装虚拟桌面组件'));
  assert.ok(html.includes('安装失败'));
  assert.ok(html.includes('apt exited with 100'));
  assert.ok(html.includes('E: Unable to locate package'));
});
