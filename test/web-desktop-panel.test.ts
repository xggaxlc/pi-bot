import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import type { DesktopStatus } from '../kernel-plugins/desktop/shared/types.js';
import { KernelClientBundler } from '../src/kernel/host/client-bundler.js';
import { REPO_BUILTIN_KERNEL_PLUGINS_DIR } from '../src/kernel/manifest.js';
import { h, importWeb, installSsrDialogPortal, renderUi, repoRoot } from './helpers/web.js';

installSsrDialogPortal();

// Use the host's real platform modules so the compiled desktop plugin bundle runs verbatim.
const { installPlatformModules } = await importWeb<any>('plugins/platformModules');
const { KernelClientPluginLoader } = await importWeb<any>('plugins/clientLoader');
const { panelRegistry, commandRegistry } = await importWeb<any>('plugins/workbenchRegistry');
const { WorkspacePanelDock } = await importWeb<any>('plugins/WorkspacePanelDock');
const { ChatHeaderBar } = await importWeb<typeof import('../web/src/features/chat/area/ChatHeaderBar.js')>(
  'features/chat/area/ChatHeaderBar',
);
const { CommandPalette } = await importWeb<typeof import('../web/src/shell/CommandPalette.js')>(
  'shell/CommandPalette',
);

// Helper modules inside kernel-plugins/desktop/client/ (compiled with vite/tsx? Load via importWeb relative path or esbuild)
import * as desktopHelpers from '../kernel-plugins/desktop/client/helpers.js';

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
} = desktopHelpers;

// Load React components from kernel-plugins/desktop/client via bundled plugin runtime?
// Wait: we can bundle kernel-plugins/desktop/client.tsx directly via KernelClientBundler AND import it,
// plus read source files directly from repoRoot/kernel-plugins/desktop/client/ for wiring checks.
const desktopPluginDir = path.join(REPO_BUILTIN_KERNEL_PLUGINS_DIR, 'desktop');
const desktopClientDir = path.join(desktopPluginDir, 'client');

function readDesktopClientSource(rel: string): string {
  return fs.readFileSync(path.join(desktopClientDir, rel), 'utf8');
}

function makeStatus(overrides: Partial<DesktopStatus> = {}): DesktopStatus {
  const aptCmd =
    'sudo apt-get update && sudo apt-get install -y tigervnc-standalone-server xfce4 xfce4-terminal dbus-x11 fonts-noto-cjk x11vnc';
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
    installCommand: aptCmd,
    aptCommand: aptCmd,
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
  };
}

test('desktopHelpers: formatBandwidth 正确格式化 B/s、KB/s 与 MB/s', () => {
  assert.equal(formatBandwidth(0), '0 B/s');
  assert.equal(formatBandwidth(-100), '0 B/s');
  assert.equal(formatBandwidth(Number.NaN), '0 B/s');
  assert.equal(formatBandwidth(512.4), '512 B/s');
  assert.equal(formatBandwidth(12.4 * 1024), '12.4 KB/s');
  assert.equal(formatBandwidth(1.2 * 1024 * 1024), '1.2 MB/s');
});

test('desktopHelpers: resolveInitialDesktopQuality 根据网络状况和 defaultQuality 选择 hd 或 saver', () => {
  assert.equal(resolveInitialDesktopQuality(null), 'hd');
  assert.equal(resolveInitialDesktopQuality({}), 'hd');
  assert.equal(resolveInitialDesktopQuality({ effectiveType: '4g' }), 'hd');
  assert.equal(resolveInitialDesktopQuality({ saveData: true }), 'saver');
  assert.equal(resolveInitialDesktopQuality({ type: 'cellular' }), 'saver');
  assert.equal(resolveInitialDesktopQuality({ effectiveType: 'slow-2g' }), 'saver');
  assert.equal(resolveInitialDesktopQuality({ effectiveType: '2g' }), 'saver');
  assert.equal(resolveInitialDesktopQuality({ effectiveType: '3g' }), 'saver');
  assert.equal(resolveInitialDesktopQuality({ saveData: true }, 'hd'), 'hd');
  assert.equal(resolveInitialDesktopQuality({ effectiveType: '4g' }, 'saver'), 'saver');
});

test('desktopHelpers: clampDesktopWidth 限制面板宽度在 [420, max(480, floor(vp * 0.72))]', () => {
  assert.equal(clampDesktopWidth(200, 1440), 420);
  assert.equal(clampDesktopWidth(640, 1440), 640);
  assert.equal(clampDesktopWidth(1400, 1440), Math.floor(1440 * 0.72));
  assert.equal(clampDesktopWidth(999, 500), 480);
  assert.equal(clampDesktopWidth(Number.NaN, 1440), 420);
  assert.equal(clampDesktopWidth(600), 600);
});

test('desktopHelpers: buildDesktopWsUrl 按 http/https 协议生成插件 /api/p/desktop/ws 地址', () => {
  assert.equal(
    buildDesktopWsUrl({ protocol: 'http:', host: '127.0.0.1:3210' }, 'hd'),
    'ws://127.0.0.1:3210/api/p/desktop/ws?quality=hd',
  );
  assert.equal(
    buildDesktopWsUrl({ protocol: 'https:', host: 'bot.example.com' }, 'saver'),
    'wss://bot.example.com/api/p/desktop/ws?quality=saver',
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
  assert.equal(domButtonsToRfbMask(1), 1);
  assert.equal(domButtonsToRfbMask(2), 4);
  assert.equal(domButtonsToRfbMask(4), 2);
  assert.equal(domButtonsToRfbMask(7), 7);

  const labels = DESKTOP_SHORTCUTS.map((s) => s.label);
  assert.deepEqual(labels, ['Esc', 'Ctrl+C', 'Ctrl+V', 'Alt+Tab', 'Super']);
});

test('desktop plugin bundle: mounts CSS, registers panel in header/palette/dock, and cleans up on disable', async (t) => {
  const prevDoc = (globalThis as any).document;
  const styles: Array<{ attrs: Record<string, string>; textContent: string; removed: boolean }> = [];
  (globalThis as any).document = {
    documentElement: { lang: 'zh-Hans' },
    head: {
      appendChild: (el: any) => {
        styles.push(el);
      },
    },
    createElement: () => ({
      attrs: {} as Record<string, string>,
      textContent: '',
      removed: false,
      setAttribute(k: string, v: string) {
        this.attrs[k] = v;
      },
      remove() {
        this.removed = true;
      },
    }),
    querySelectorAll: (sel: string) => {
      const m = /data-kernel-plugin-css="([^"]+)"/.exec(sel);
      if (!m) return [];
      return styles.filter((s) => !s.removed && s.attrs['data-kernel-plugin-css'] === m[1]);
    },
  };

  panelRegistry.clear();
  commandRegistry.clear();

  const bundler = new KernelClientBundler();
  const compiled = await bundler.bundle('desktop', desktopPluginDir, 'client.tsx');
  assert.ok(compiled.bytes < 2 * 1024 * 1024);
  assert.ok(compiled.code.includes('__PI_BOT_REGISTER_PLUGIN_CSS__'));
  assert.ok(compiled.code.includes('pibot-desktop-root'));

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-desktop-bundle-test-'));
  const bundleFile = path.join(tmpDir, 'desktop-client.mjs');
  fs.writeFileSync(bundleFile, compiled.code, 'utf8');
  const bundleFileUrl = pathToFileURL(fs.realpathSync(bundleFile)).href;

  installPlatformModules();

  let clients: any[] = [
    {
      id: 'desktop',
      name: '电脑桌面',
      version: '1.0.0',
      clientEntry: 'client.tsx',
      bundleHash: compiled.hash,
      bundleUrl: bundleFileUrl,
      scope: { scope: 'global' },
      config: { defaultQuality: 'auto' },
      botConfigs: {},
    },
  ];
  const loader = new KernelClientPluginLoader({
    panelRegistry,
    commandRegistry,
    installModules: () => installPlatformModules(),
    fetcher: async () => ({ clients, safeMode: false }),
    importer: async () => await import(bundleFileUrl),
  });

  t.after(() => {
    loader.disposeAll();
    panelRegistry.clear();
    commandRegistry.clear();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    if (prevDoc === undefined) delete (globalThis as any).document;
    else (globalThis as any).document = prevDoc;
  });

  await loader.sync();
  assert.equal(styles.filter((s) => !s.removed).length, 1);
  assert.equal(styles[0]!.attrs['data-kernel-plugin-css'], 'desktop');
  assert.ok(styles[0]!.textContent.includes('.pibot-desktop-root'));

  // Header closed & open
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
      rightPanelOpen: false,
      hasRunningTasks: false,
      onOpenSchedulesInspector: () => {},
      onOpenStopAll: () => {},
      onOpenConfirmReset: () => {},
      onToggleRightPanel: () => {},
    }),
  );
  assert.ok(headerClosed.includes('aria-label="打开电脑桌面"'));
  assert.ok(headerClosed.includes('data-header-plugin-panel="desktop"'));

  // CommandPalette
  const paletteHtml = await renderUi(
    h(CommandPalette, {
      open: true,
      onOpenChange: () => {},
      bots: [],
      activeBotId: null,
      onSelectBot: () => {},
      onOpenSettings: () => {},
    }),
  );
  assert.ok(paletteHtml.includes('电脑桌面'));

  // Dock closed -> empty
  assert.equal(await renderUi(h(WorkspacePanelDock, { activeBot: null, conversationId: null })), '');

  // Dock open -> renders bundled DesktopView with toolbar and checking state
  panelRegistry.open('desktop');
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
      rightPanelOpen: false,
      hasRunningTasks: false,
      onOpenSchedulesInspector: () => {},
      onOpenStopAll: () => {},
      onOpenConfirmReset: () => {},
      onToggleRightPanel: () => {},
    }),
  );
  assert.ok(headerOpen.includes('aria-label="收起电脑桌面"'));

  const dockOpen = await renderUi(h(WorkspacePanelDock, { activeBot: null, conversationId: null }));
  assert.ok(dockOpen.includes('data-plugin-panel="desktop"'));
  assert.ok(dockOpen.includes('data-desktop-toolbar=""'));
  assert.ok(dockOpen.includes('pibot-desktop-root'));
  assert.ok(dockOpen.includes('高清'));
  assert.ok(dockOpen.includes('省流'));
  assert.ok(dockOpen.includes('检测中…'));
  assert.ok(dockOpen.includes('收起并省流断开'));

  // Config reload keeps CSS mounted even though ESM import is cached
  clients = [{ ...clients[0], config: { defaultQuality: 'saver' } }];
  await loader.sync();
  assert.equal(styles.filter((s) => !s.removed).length, 1);

  // Disabling removes CSS and closes panel
  clients = [];
  await loader.sync();
  assert.equal(styles.filter((s) => !s.removed).length, 0);
  assert.equal(panelRegistry.list().length, 0);
  assert.equal(panelRegistry.isOpen('desktop'), false);
});

test('Phase 1 回归: vite.config.ts /api 代理启用 ws: true 并同步重写 proxyReqWs Origin', () => {
  const viteConfig = fs.readFileSync(path.join(repoRoot, 'web', 'vite.config.ts'), 'utf8');
  assert.match(viteConfig, /ws:\s*true/);
  assert.match(viteConfig, /proxy\.on\('proxyReq',\s*rewriteOrigin\)/);
  assert.match(viteConfig, /proxy\.on\('proxyReqWs',\s*rewriteOrigin\)/);
});

test('Phase 1 回归: wsState === "error" 返回 rose 语义徽章且不回落为运行中/未启动', () => {
  const runningStatus = makeStatus({ running: true });
  const errorBadge = resolveDesktopStatusBadge({
    paused: false,
    wsState: 'error',
    statusLoading: false,
    status: runningStatus,
    manuallyStopped: false,
    locale: 'zh-Hans',
  });
  assert.equal(errorBadge.label, '连接异常');
  assert.ok(errorBadge.pill.includes('pibot-desktop-badge--rose'));
  assert.ok(errorBadge.dot.includes('pibot-desktop-dot--rose'));
});

test('Phase 1 回归: start/restart 校验 res.ok；handleStopDesktop 在 POST 前屏蔽 WS 错误并在失败时回滚；轮询依赖拆细', () => {
  const failed = resolveDesktopLifecycleAction(
    { ok: false, status: makeStatus({ running: false, message: 'Xvnc 启动超时' }) },
    '启动桌面失败',
  );
  assert.equal(failed.ok, false);
  assert.equal(failed.shouldReconnect, false);
  assert.equal(failed.error, 'Xvnc 启动超时');

  const succeeded = resolveDesktopLifecycleAction(
    { ok: true, status: makeStatus({ running: true }) },
    '启动桌面失败',
  );
  assert.equal(succeeded.ok, true);
  assert.equal(succeeded.shouldReconnect, true);
  assert.equal(succeeded.error, null);

  const connSource = readDesktopClientSource('useConnection.ts');
  assert.match(connSource, /resolveDesktopLifecycleAction\(res,\s*fallbackError\)/);
  assert.match(connSource, /if\s*\(!outcome\.ok\)\s*\{[\s\S]*?setActionError\(outcome\.error\);\s*return;/);

  const stopBlockMatch = connSource.match(/const handleStopDesktop = useCallback\(async \(\) => \{[\s\S]*?\}, \[manuallyStopped\]\);/);
  assert.ok(stopBlockMatch, '应存在 handleStopDesktop');
  const stopBlock = stopBlockMatch[0];
  const suppressIdx = stopBlock.indexOf('suppressWsErrorRef.current = true');
  const manualIdx = stopBlock.indexOf('setManuallyStopped(true)');
  const apiIdx = stopBlock.indexOf("await api<DesktopStartResult>('/api/p/desktop/stop'");
  assert.ok(suppressIdx !== -1 && manualIdx !== -1 && apiIdx !== -1);
  assert.ok(suppressIdx < apiIdx && manualIdx < apiIdx, '停止请求前必须先置 suppressWsError 与 manuallyStopped');
  assert.match(stopBlock, /catch \(err\)[\s\S]*?suppressWsErrorRef\.current = false[\s\S]*?setManuallyStopped\(prevManuallyStopped\)/);

  assert.deepEqual(shouldPollDesktopStatus(undefined, undefined), { poll: false, intervalMs: 2500 });
  assert.deepEqual(shouldPollDesktopStatus(false, 'idle'), { poll: true, intervalMs: 2500 });
  assert.deepEqual(shouldPollDesktopStatus(false, 'running'), { poll: true, intervalMs: 1500 });
  assert.deepEqual(shouldPollDesktopStatus(true, 'idle'), { poll: false, intervalMs: 2500 });
  assert.match(connSource, /\[open,\s*statusInstalled,\s*setupState,\s*fetchStatus\]/);

  const viewSource = readDesktopClientSource('DesktopView.tsx');
  const canvasSource = readDesktopClientSource('DesktopCanvasView.tsx');
  assert.equal(viewSource.includes('initialCanvasSize'), false);
  assert.equal(canvasSource.includes('initialCanvasSize'), false);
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

  assert.ok(queue.getPendingCount() >= 5);
  assert.equal(queue.getPendingDroppableCount(), 3);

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
