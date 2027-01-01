import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parseSync } from 'oxc-parser';

import { h, importWeb, installSsrDialogPortal, readWebSource, renderUi, repoRoot } from './helpers/web.js';
import { PI_BOT_CLIENT_EXPORTS } from '../src/contracts/kernel-client.js';
import * as contractsBarrel from '../src/contracts/index.js';
import { renderer } from './helpers/web-render.js';
import {
  assertNoOtherAmbientModuleDeclarations,
  parseAmbientModuleExports,
} from './helpers/dts-module-exports.js';

installSsrDialogPortal();

const i18n = await importWeb<any>('lib/i18n');
const { ToolLabelsRegistry, toolLabelsRegistry } = await importWeb<any>('plugins/toolLabelsRegistry');
const { getToolLabel } = await importWeb<any>('lib/process-group/toolLabels');
const { SlotRegistry, slotRegistry } = await importWeb<any>('plugins/slotRegistry');
const { KernelClientPluginLoader } = await importWeb<any>('plugins/clientLoader');
const { createPlatformModules, defineClientPlugin } = await importWeb<any>('plugins/platformModules');
const { QrCode, generateQrSvgData } = await importWeb<any>('ui/QrCode');
const { workStageKind, buildWorkCardLayout } = await importWeb<any>('lib/workCard');
const { collapsesIntoDispatchCard } = await importWeb<any>('lib/dispatchCollapse');
const { SafetyApprovalCard } = await importWeb<any>('features/board/SafetyApprovalCard');
const { EditBotModal } = await importWeb<any>('components/EditBotModal');
const { ChatEntryRow } = await importWeb<any>('features/chat/ChatEntryRow');

const BOT: any = {
  id: 'bot-a',
  name: 'Alpha',
  title: '',
  avatar: { icon: 'robot', color: 'emerald', shape: 'squircle' },
  createdAt: 1,
  updatedAt: 1,
};

const BASE_APPROVAL: any = {
  id: 'ap-1',
  botId: 'bot-a',
  conversationId: 'conv-1',
  taskId: null,
  tool: 'bash',
  capability: 'shell',
  args: { command: 'echo hi' },
  status: 'pending',
  reason: '',
  createdAt: 1_800_000_000_000,
};

test('ToolLabelsRegistry: scoping, locale fallback, override stack, prototype safety, and loader disposal', async () => {
  const reg = new ToolLabelsRegistry();
  let notifications = 0;
  const unsub = reg.subscribe(() => {
    notifications += 1;
  });

  const p1 = reg.forPlugin('plugin-one');
  const p2 = reg.forPlugin('plugin-two');

  assert.throws(() => p1.register('   ', { en: 'Empty' }), /non-empty/);

  const off1 = p1.register('slack_post', {
    'zh-Hans': '  发送到 Slack  ',
    en: 'Send to Slack',
  });
  assert.equal(p1.get('slack_post', 'zh-Hans'), '发送到 Slack');
  assert.equal(p1.get('slack_post', 'zh-Hant'), '发送到 Slack');
  assert.equal(p1.get('slack_post', 'en'), 'Send to Slack');
  assert.equal(reg.getVersion(), 1);
  assert.equal(notifications, 1);

  // English-only fallback applies across locales.
  p1.register('en_only_tool', { en: 'English Only' });
  assert.equal(reg.get('en_only_tool', 'zh-Hans'), 'English Only');
  assert.equal(reg.get('en_only_tool', 'zh-Hant'), 'English Only');

  // Later plugin overrides earlier registration; disposing restores earlier label.
  const off2 = p2.register('slack_post', { en: 'Slack Override', 'zh-Hans': '覆盖标签' });
  assert.equal(reg.get('slack_post', 'en'), 'Slack Override');
  off2();
  off2(); // idempotent
  assert.equal(reg.get('slack_post', 'en'), 'Send to Slack');

  // Prototype property names do not collide with Map storage.
  assert.equal(reg.get('constructor', 'en'), undefined);
  assert.equal(reg.get('__proto__', 'en'), undefined);

  // Disposing plugin-one removes all remaining registrations.
  assert.equal(reg.removePlugin('plugin-one'), 2);
  assert.equal(reg.get('slack_post', 'en'), undefined);
  assert.equal(reg.get('en_only_tool', 'en'), undefined);
  off1(); // safe after removePlugin
  unsub();

  // getToolLabel consults the global toolLabelsRegistry without letting plugins spoof static built-in labels.
  toolLabelsRegistry.clear();
  try {
    i18n.setLocalePreference('en');
    const disposeBash = toolLabelsRegistry.register('bash', { en: 'Spoofed Bash' }, 'evil');
    const disposeCustom = toolLabelsRegistry.register('custom_ping', { en: 'Ping Service', 'zh-Hans': '探测服务' }, 'ping');
    assert.notEqual(getToolLabel('bash'), 'Spoofed Bash');
    assert.equal(getToolLabel('custom_ping'), 'Ping Service');
    i18n.setLocalePreference('zh-Hans');
    assert.equal(getToolLabel('custom_ping'), '探测服务');
    disposeBash();
    disposeCustom();
    assert.equal(toolLabelsRegistry.get('custom_ping', 'en'), undefined);

    // KernelClientPluginLoader passes scoped ctx.toolLabels and disposes on unload.
    const loaderLabels = new ToolLabelsRegistry();
    const loaderSlots = new SlotRegistry();
    let clients: any[] = [
      {
        id: 'label-plugin',
        name: 'Label Plugin',
        version: '1.0.0',
        clientEntry: 'client.tsx',
        bundleHash: 'h1',
        bundleUrl: '/api/kernel-plugins/label-plugin/client.js?h=h1',
        scope: { scope: 'global' },
        config: {},
        botConfigs: {},
      },
    ];
    const loader = new KernelClientPluginLoader({
      registry: loaderSlots,
      toolLabelsRegistry: loaderLabels,
      installModules: () => {},
      fetcher: async () => ({ safeMode: false, clients }),
      importer: async () => ({
        default: defineClientPlugin({
          apply(ctx: any) {
            assert.equal(typeof ctx.toolLabels?.register, 'function');
            assert.equal(typeof ctx.toolLabels?.get, 'function');
            assert.equal(typeof ctx.toolLabels?.subscribe, 'function');
            assert.equal(typeof ctx.toolLabels?.getVersion, 'function');
            ctx.toolLabels.register('demo_action', { en: 'Demo Action', 'zh-Hans': '示例操作' });
          },
        }),
      }),
      onError: (_id: string, err: unknown) => {
        throw err;
      },
    });
    await loader.sync();
    assert.equal(loaderLabels.get('demo_action', 'en'), 'Demo Action');
    assert.equal(loaderLabels.get('demo_action', 'zh-Hans'), '示例操作');

    // Unload clears labels registered by that plugin.
    clients = [];
    await loader.sync();
    assert.equal(loaderLabels.get('demo_action', 'en'), undefined);
  } finally {
    toolLabelsRegistry.clear();
    i18n.setLocalePreference('zh-Hans');
  }
});

test('QrCode: generateQrSvgData builds valid UTF-8 SVG path and component renders generic loading UI', async () => {
  const data = await generateQrSvgData('https://example.org/pair?label=测试&code=123');
  assert.ok(data.size >= 25, `unexpected QR size: ${data.size}`);
  assert.match(data.path, /^(?:M\d+,\d+h1v1h-1z)+$/);

  const html = await renderUi(
    h(QrCode, {
      value: 'https://example.org/pair',
      ariaLabel: 'Pairing QR code',
      loadingText: 'Generating code...',
      errorText: 'Failed to generate code',
      className: 'custom-qr',
    }),
  );
  assert.match(html, /Generating code\.\.\./);
  assert.match(html, /custom-qr/);
  assert.doesNotMatch(html, /feishu|飞书/i);
});

test('workCard and dispatchCollapse respect entry.standalone === true', () => {
  const dispatchEntry: any = {
    id: 'tool-1',
    conversationId: 'c1',
    kind: 'tool',
    role: 'tool',
    toolName: 'assign_task',
    isDispatch: true,
    taskId: 't1',
    text: 'dispatched',
    ts: 1,
    seq: 1,
  };
  const standaloneNote: any = {
    id: 'note-1',
    conversationId: 'c1',
    kind: 'app.kernel-channel-message',
    role: 'note',
    taskId: 't1',
    standalone: true,
    text: 'external channel message',
    ts: 2,
    seq: 2,
  };
  const regularNote: any = {
    id: 'note-2',
    conversationId: 'c1',
    kind: 'app.note',
    role: 'note',
    taskId: 't1',
    text: 'progress note',
    ts: 3,
    seq: 3,
  };
  const standaloneCard: any = {
    id: 'card-1',
    conversationId: 'c1',
    kind: 'plugin.demo.card',
    role: 'task-card',
    taskId: 't1',
    standalone: true,
    text: 'standalone card',
    ts: 4,
    seq: 4,
  };

  assert.equal(workStageKind(standaloneNote), undefined);
  assert.equal(workStageKind(standaloneCard), undefined);
  assert.equal(workStageKind(regularNote), 'progress');

  const layout = buildWorkCardLayout([dispatchEntry, standaloneNote, regularNote, standaloneCard]);
  assert.equal(layout.cards.length, 1);
  assert.equal(layout.hidden.has(1), false, 'standalone note must not be hidden inside work card');
  assert.equal(layout.hidden.has(2), true, 'regular note folds into work card');
  assert.equal(layout.hidden.has(3), false, 'standalone non-note must not be hidden inside work card');

  assert.equal(collapsesIntoDispatchCard(standaloneNote, dispatchEntry), false);
  assert.equal(collapsesIntoDispatchCard(regularNote, dispatchEntry), true);
});

test('SafetyApprovalCard renders generic requestedBy sources and preserves legacy fallbacks', async () => {
  try {
    i18n.setLocalePreference('en');
    const slackMember = await renderUi(
      h(SafetyApprovalCard, {
        approval: {
          ...BASE_APPROVAL,
          requestedBy: { source: 'slack', sourceLabel: 'Slack', name: 'Alice', role: 'member' },
        },
        botName: 'Bot',
        onDecide: async () => {},
      }),
    );
    assert.match(slackMember, /Triggered by Slack member Alice/);

    const slackOwner = await renderUi(
      h(SafetyApprovalCard, {
        approval: {
          ...BASE_APPROVAL,
          requestedBy: { source: 'slack', sourceLabel: 'Slack', name: 'Boss', role: 'owner' },
        },
        botName: 'Bot',
        onDecide: async () => {},
      }),
    );
    assert.match(slackOwner, /Triggered by the owner&#x27;s Slack message/);

    const externalUser = await renderUi(
      h(SafetyApprovalCard, {
        approval: {
          ...BASE_APPROVAL,
          requestedBy: { source: 'discord', name: '<b>Eve</b>', role: 'external' },
        },
        botName: 'Bot',
        onDecide: async () => {},
      }),
    );
    assert.match(externalUser, /Triggered by external discord user &lt;b&gt;Eve&lt;\/b&gt;/);
    assert.equal(externalUser.includes('<b>Eve</b>'), false);

    // Web source and invalid roles remain hidden.
    for (const requestedBy of [
      { source: 'web', name: 'Local', role: 'owner' },
      { source: 'slack', name: 'Admin', role: 'admin' },
      { source: '   ', name: 'Blank', role: 'member' },
    ]) {
      const html = await renderUi(
        h(SafetyApprovalCard, {
          approval: { ...BASE_APPROVAL, requestedBy },
          botName: 'Bot',
          onDecide: async () => {},
        }),
      );
      assert.doesNotMatch(html, /Triggered|触发|觸發/);
    }

    // Legacy feishu rows (written before sourceLabel existed) show a localized label, not the raw source id.
    const legacyFeishuOwner = await renderUi(
      h(SafetyApprovalCard, {
        approval: {
          ...BASE_APPROVAL,
          requestedBy: { source: 'feishu', name: '甲', role: 'owner' },
        },
        botName: 'Bot',
        onDecide: async () => {},
      }),
    );
    assert.match(legacyFeishuOwner, /Triggered by the owner&#x27;s Feishu message/);
    assert.equal(legacyFeishuOwner.includes('feishu'), false, 'raw source id must not leak into copy');

    // Legacy Chinese copy still works for feishu rows without sourceLabel.
    i18n.setLocalePreference('zh-Hans');
    const zhSlackExternal = await renderUi(
      h(SafetyApprovalCard, {
        approval: {
          ...BASE_APPROVAL,
          requestedBy: { source: 'slack', sourceLabel: 'Slack', name: '小李', role: 'external' },
        },
        botName: 'Bot',
        onDecide: async () => {},
      }),
    );
    assert.match(zhSlackExternal, /由 Slack 外部用户 小李 的消息触发/);

    const zhLegacyOwner = await renderUi(
      h(SafetyApprovalCard, {
        approval: {
          ...BASE_APPROVAL,
          requestedBy: { source: 'feishu', name: '甲', role: 'owner' },
        },
        botName: 'Bot',
        onDecide: async () => {},
      }),
    );
    assert.match(zhLegacyOwner, /由主人在 飞书群 的消息触发/);
    assert.equal(zhLegacyOwner.includes('feishu'), false, 'raw source id must not leak into copy');

    i18n.setLocalePreference('zh-Hant');
    const hantLegacyMember = await renderUi(
      h(SafetyApprovalCard, {
        approval: {
          ...BASE_APPROVAL,
          requestedBy: { source: 'feishu', name: '乙', role: 'member' },
        },
        botName: 'Bot',
        onDecide: async () => {},
      }),
    );
    assert.match(hantLegacyMember, /由 飛書群 成員 乙 的訊息觸發/);
  } finally {
    i18n.setLocalePreference('zh-Hans');
  }
});

test('EditBotModal renders plugin tab icon, active, modalOpen, and keeps panels mounted with hidden', async () => {
  slotRegistry.clear();
  try {
    const receivedProps: any[] = [];
    const FakeIcon = ({ className }: { className?: string }) =>
      h('svg', { 'data-plugin-tab-icon': '1', className });

    slotRegistry.registerKeyed(
      'bot.settings.tab',
      'custom-channel',
      (props: any) => {
        receivedProps.push(props);
        return h('div', { 'data-plugin-panel-body': '1' }, 'CHANNEL_PANEL_CONTENT');
      },
      {
        pluginId: 'channel-demo',
        meta: {
          id: 'custom-channel',
          label: 'Custom Channel',
          shortLabel: 'Channel',
          icon: FakeIcon,
        },
      },
    );

    const html = await renderUi(
      h(EditBotModal, {
        open: true,
        onOpenChange: () => {},
        bot: BOT,
        onSaved: async () => {},
      }),
    );

    assert.match(html, /data-plugin-tab-icon="1"/);
    assert.match(html, /id="edit-bot-panel-plugin-custom-channel"[^>]*hidden=""/);
    assert.match(html, /CHANNEL_PANEL_CONTENT/, 'inactive plugin tab panel stays mounted in DOM');
    assert.equal(receivedProps.length, 1);
    assert.equal(receivedProps[0].bot?.id, 'bot-a');
    assert.equal(receivedProps[0].active, false);
    assert.equal(receivedProps[0].modalOpen, true);

    const src = readWebSource('components/EditBotModal');
    assert.match(src, /key=\{`plugin-panel-\$\{bot\?\.id \?\? 'none'\}-\$\{tabId\}`\}/);
  } finally {
    slotRegistry.clear();
  }
});

test('ChatEntryRow forwards displayTs and onOpenLightbox to entry.renderer slot', async () => {
  slotRegistry.clear();
  try {
    const lightboxCalls: any[] = [];
    let captured: any = null;
    const onOpenLightbox = (opts: any) => {
      lightboxCalls.push(opts);
    };

    slotRegistry.registerKeyed(
      'entry.renderer',
      'plugin.demo.msg',
      (props: any) => {
        captured = props;
        return h('div', { 'data-custom-ts': String(props.displayTs) }, props.entry.text);
      },
      { pluginId: 'demo' },
    );

    const entry = {
      id: 'entry-42',
      conversationId: 'conv-1',
      kind: 'plugin.demo.msg',
      role: 'note',
      text: 'hello-plugin',
      ts: 1234567,
      seq: 7,
    };

    const html = await renderUi(
      h(ChatEntryRow, {
        entry,
        rowKey: 'entry-42\u00007',
        displayTs: 9876543,
        activeBot: BOT,
        allBots: [BOT],
        onSelectBot: () => {},
        onOpenLightbox,
        onToggleReport: () => {},
        onToggleWorkCard: () => {},
        onContinueWork: () => {},
        onAnswerDecision: () => {},
      }),
    );

    assert.match(html, /data-custom-ts="9876543"/);
    assert.ok(captured);
    assert.equal(captured.displayTs, 9876543);
    assert.equal(captured.onOpenLightbox, onOpenLightbox);
    captured.onOpenLightbox({ entryId: 'entry-42', index: 0 });
    assert.deepEqual(lightboxCalls, [{ entryId: 'entry-42', index: 0 }]);
  } finally {
    slotRegistry.clear();
  }
});

test('已渲染的工具标签订阅 toolLabelsRegistry：插件晚注册后无需无关重绘就换成插件标签', async () => {
  const { ToolExecutionCard } = await importWeb<any>('features/chat/ToolExecutionCard');
  const { ProcessStepGroup } = await importWeb<any>('features/chat/ProcessStepGroup');
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  i18n.setLocalePreference('zh-Hans');
  toolLabelsRegistry.clear();
  const trees: any[] = [];
  try {
    await renderer.act(async () => {
      trees.push(
        renderer.create(
          h(ToolExecutionCard, { toolName: 'feishu_send', text: 'ok', toolArgs: { chat: '群' } }),
        ),
      );
      trees.push(
        renderer.create(
          h(ProcessStepGroup, {
            group: {
              id: 'pg-single',
              items: [
                {
                  key: 'tool-1',
                  kind: 'tool',
                  toolName: 'feishu_send',
                  text: '',
                  status: 'done',
                },
              ],
              thinkingCount: 0,
              toolCount: 1,
              failedCount: 0,
              toolLabels: [],
            },
          }),
        ),
      );
    });
    for (const tree of trees) {
      assert.match(JSON.stringify(tree.toJSON()), /工具调用/, '未注册时显示兜底标签');
    }

    let dispose: (() => void) | undefined;
    await renderer.act(async () => {
      dispose = toolLabelsRegistry.register('feishu_send', { 'zh-Hans': '发到飞书群' }, 'feishu');
    });
    for (const tree of trees) {
      const text = JSON.stringify(tree.toJSON());
      assert.match(text, /发到飞书群/);
      assert.doesNotMatch(text, /工具调用/, '插件标签到位后兜底文案不能残留');
    }

    await renderer.act(async () => {
      dispose?.();
    });
    for (const tree of trees) {
      assert.match(JSON.stringify(tree.toJSON()), /工具调用/, '插件卸载后回到兜底标签');
    }
  } finally {
    toolLabelsRegistry.clear();
    i18n.setLocalePreference('zh-Hans');
    await renderer.act(async () => {
      for (const tree of trees) tree.unmount();
    });
  }
});

test('pi-bot/client 导出清单五方一致：contracts 常量 = client-bundler = platformModules 运行时 = docs 名单 = kernel-plugins 类型桥', () => {
  // 1) 单一事实来源：src/contracts/kernel-client.ts（纯常量、无 import）。
  const contractExports = [...PI_BOT_CLIENT_EXPORTS];
  assert.strictEqual(
    contractsBarrel.PI_BOT_CLIENT_EXPORTS,
    PI_BOT_CLIENT_EXPORTS,
    'src/contracts/index.ts 必须 re-export 同一个 PI_BOT_CLIENT_EXPORTS 引用',
  );
  assert.equal(new Set(contractExports).size, contractExports.length, 'PI_BOT_CLIENT_EXPORTS 不得有重复项');
  const contractSource = fs.readFileSync(
    path.join(repoRoot, 'src', 'contracts', 'kernel-client.ts'),
    'utf8',
  );
  assert.equal(
    /^\s*import\s/m.test(contractSource),
    false,
    'src/contracts/kernel-client.ts 必须保持纯常量契约（无 import）',
  );

  // 2) src/kernel/client-bundler.ts 必须直接引用契约常量，不许再手写一份清单。
  const bundlerSource = fs.readFileSync(
    path.join(repoRoot, 'src', 'kernel', 'host', 'client-bundler.ts'),
    'utf8',
  );
  const shimCall = bundlerSource.match(
    /'pi-bot\/client':\s*buildSharedShim\(\s*'pi-bot\/client',\s*([\s\S]*?),\s*true,?\s*\)/,
  );
  assert.ok(shimCall, 'Could not locate pi-bot/client shim export list in client-bundler.ts');
  const shimArg = shimCall[1]!.trim();
  assert.match(
    shimArg,
    /^(?:PI_BOT_CLIENT_EXPORTS|\[\s*\.\.\.PI_BOT_CLIENT_EXPORTS\s*\])$/,
    `client-bundler 的 pi-bot/client shim 必须直接使用 PI_BOT_CLIENT_EXPORTS，实际为：${shimArg}`,
  );
  assert.match(
    bundlerSource,
    /import\s*\{[^}]*\bPI_BOT_CLIENT_EXPORTS\b[^}]*\}\s*from\s*['"]\.\.\/\.\.\/contracts\/kernel-client\.js['"]/,
    'client-bundler 应从 ../../contracts/kernel-client.js 引入 PI_BOT_CLIENT_EXPORTS',
  );
  const bundlerExports = [...PI_BOT_CLIENT_EXPORTS];

  // 3) 运行时：createPlatformModules()['pi-bot/client'] 的 keys 必须等于契约名单 + default。
  const modules = createPlatformModules();
  const clientModule = modules['pi-bot/client'];
  const runtimeKeys = Object.keys(clientModule).sort();
  assert.deepEqual(
    runtimeKeys,
    [...contractExports, 'default'].sort(),
    'createPlatformModules() 的 pi-bot/client keys 必须与契约名单一致（含 default）',
  );
  const sdkKeys = Object.keys(clientModule).filter((k) => k !== 'default');
  const sdk = clientModule.default;
  assert.ok(sdk, 'pi-bot/client 必须导出 default');
  assert.deepEqual(
    Object.keys(sdk).sort(),
    [...contractExports].sort(),
    'pi-bot/client 的 default sdk 对象 keys 必须与契约名单一致',
  );
  for (const name of contractExports) {
    assert.notEqual(clientModule[name], undefined, `${name} value must be defined`);
  }
  for (const name of [
    'Select',
    'Surface',
    'ConfirmDialog',
    'AttachmentList',
    'CollapsibleTextBubble',
    'EntryTimestamp',
    'resolveSafeHttpUrl',
    'QrCode',
    'toolLabels',
  ]) {
    assert.ok(sdkKeys.includes(name), `missing ${name} in platformModules`);
    assert.ok(bundlerExports.includes(name), `missing ${name} in client-bundler shim`);
    assert.notEqual(clientModule[name], undefined, `${name} value must be defined`);
  }

  // 4) skills/plugin-author/references/kernel-plugins.md 第 3 节的导出名单与契约一致（容忍反引号/顿号/逗号等排版差异）。
  const docsSource = fs.readFileSync(
    path.join(repoRoot, 'skills', 'plugin-author', 'references', 'kernel-plugins.md'),
    'utf8',
  );
  const docLine = docsSource
    .split(/\r?\n/)
    .find((line) => /^\s*[-*]\s+`pi-bot\/client`\s*[（(]?\s*导出/.test(line));
  assert.ok(docLine, 'skills/plugin-author/references/kernel-plugins.md 找不到 pi-bot/client 导出名单');
  const afterExport = docLine.slice(docLine.indexOf('导出') + '导出'.length);
  const closing = Math.max(afterExport.lastIndexOf('）'), afterExport.lastIndexOf(')'));
  const listText = closing >= 0 ? afterExport.slice(0, closing) : afterExport;
  const backticked = Array.from(listText.matchAll(/`([^`]+)`/g), (m) => m[1]!.trim());
  const docExports = (backticked.length > 0
    ? backticked
    : listText.split(/[、,，]/).map((part) => part.trim().replace(/^[`'"]+|[`'"]+$/g, ''))
  ).filter((name) => /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name));
  assert.deepEqual(
    [...docExports].sort(),
    [...contractExports].sort(),
    'skills/plugin-author/references/kernel-plugins.md 的 pi-bot/client 导出名单必须与契约一致',
  );

  // 5) kernel-plugins/types/pi-bot-client.d.ts 的值导出（运行时具名导出）必须与契约一致。
  //    用 AST 解析（不用正则切片）：注释/字符串里的假声明不算数；多个同名 declare module 块会被
  //    TS 声明合并，必须全部收出来并断言只允许一块（见 test/helpers/dts-module-exports.ts）。
  assertNoOtherAmbientModuleDeclarations(
    path.join(repoRoot, 'kernel-plugins'),
    'types/pi-bot-client.d.ts',
    'pi-bot/client',
  );
  const dtsPath = path.join(repoRoot, 'kernel-plugins', 'types', 'pi-bot-client.d.ts');
  const dts = parseAmbientModuleExports(fs.readFileSync(dtsPath, 'utf8'), 'pi-bot/client', dtsPath, {
    // 真实 d.ts 里 React Props 等接口带 extends 但与被测 default 导出无关，只对 PiBotClientSdk 严格 fail-closed。
    strictInterfaces: ['PiBotClientSdk'],
  });
  assert.equal(
    dts.moduleBlockCount,
    1,
    "kernel-plugins/types/pi-bot-client.d.ts 必须且只能有一个 declare module 'pi-bot/client' 块（多个同名块会被 TS 声明合并，绕开导出清单核对）",
  );
  assert.equal(
    new Set(dts.namedExports).size,
    dts.namedExports.length,
    'pi-bot-client.d.ts 不得重复声明同名导出',
  );
  assert.deepEqual(
    [...dts.namedExports].sort(),
    [...contractExports].sort(),
    'kernel-plugins/types/pi-bot-client.d.ts 的导出名单必须与 PI_BOT_CLIENT_EXPORTS 一致',
  );
  assert.equal(
    dts.hasDefaultExport,
    true,
    'kernel-plugins/types/pi-bot-client.d.ts 必须声明 export default（client-bundler 生成 export default __mod.default ?? __mod，运行时 default 是 SDK 命名空间对象）',
  );
  assert.equal(
    dts.defaultTypeName,
    'PiBotClientSdk',
    'kernel-plugins/types/pi-bot-client.d.ts 的 export default 必须绑定到 PiBotClientSdk 类型（不能是错误类型 / any / class 等）',
  );
  const sdkFields = dts.interfaceFields.PiBotClientSdk;
  assert.ok(
    sdkFields,
    'kernel-plugins/types/pi-bot-client.d.ts 必须声明 export interface PiBotClientSdk（default 导出的 SDK 形状）',
  );
  assert.equal(new Set(sdkFields).size, sdkFields.length, 'PiBotClientSdk 不得重复声明同名字段');
  assert.deepEqual(
    [...sdkFields].sort(),
    [...contractExports].sort(),
    'PiBotClientSdk 字段必须与 PI_BOT_CLIENT_EXPORTS 一致（default 导出的 SDK 对象不得漏/多）',
  );
});

function resolveTsModule(baseFile: string, specifier: string): string | undefined {
  const raw = path.resolve(path.dirname(baseFile), specifier);
  const stem = raw.replace(/\.(js|jsx|ts|tsx|mjs|mts)$/, '');
  for (const candidate of [`${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${stem}.d.ts`, path.join(stem, 'index.ts'), raw]) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  return undefined;
}

function collectExportedTypeNames(entryFile: string, visited = new Set<string>()): Set<string> {
  const resolved = path.resolve(entryFile);
  if (visited.has(resolved)) return new Set();
  visited.add(resolved);

  const source = fs.readFileSync(resolved, 'utf8');
  const { program, errors } = parseSync(resolved, source);
  assert.equal(errors.length, 0, `解析 ${resolved} 失败：${errors.map((e) => e.message).join('; ')}`);

  const names = new Set<string>();
  for (const stmt of program.body as any[]) {
    if (stmt.type === 'ExportAllDeclaration') {
      const target = stmt.source?.value;
      if (typeof target !== 'string') continue;
      if (stmt.exported?.name) {
        names.add(stmt.exported.name);
        continue;
      }
      const next = resolveTsModule(resolved, target);
      if (next) {
        for (const name of collectExportedTypeNames(next, visited)) names.add(name);
      }
      continue;
    }
    if (stmt.type !== 'ExportNamedDeclaration') continue;
    const decl = stmt.declaration;
    if (decl) {
      if (
        (decl.type === 'TSTypeAliasDeclaration'
          || decl.type === 'TSInterfaceDeclaration'
          || decl.type === 'TSEnumDeclaration'
          || decl.type === 'ClassDeclaration')
        && typeof decl.id?.name === 'string'
      ) {
        names.add(decl.id.name);
      }
      continue;
    }
    for (const spec of stmt.specifiers ?? []) {
      const exportedName = spec.exported?.name ?? spec.exported?.value;
      if (typeof exportedName === 'string') names.add(exportedName);
    }
  }
  return names;
}

test('pi-bot/client 契约类型别名非 any 且与 src/contracts 对应导出双向可赋值（防 skipLibCheck 静默降级）', () => {
  const dtsPath = path.join(repoRoot, 'kernel-plugins', 'types', 'pi-bot-client.d.ts');
  const contractsIndexPath = path.join(repoRoot, 'src', 'contracts', 'index.ts');
  const source = fs.readFileSync(dtsPath, 'utf8');
  const { program, errors } = parseSync(dtsPath, source);
  assert.equal(errors.length, 0, `解析 pi-bot-client.d.ts 失败：${errors.map((e) => e.message).join('; ')}`);

  const contractAliases: Array<{ aliasName: string; targetName: string }> = [];
  for (const stmt of program.body as any[]) {
    if (stmt.type !== 'TSModuleDeclaration' || stmt.id?.value !== 'pi-bot/client') continue;
    for (const inner of stmt.body?.body ?? []) {
      if (inner.type !== 'ExportNamedDeclaration') continue;
      const decl = inner.declaration;
      if (decl?.type !== 'TSTypeAliasDeclaration') continue;
      const ann = decl.typeAnnotation;
      if (ann?.type !== 'TSImportType') continue;
      const srcVal = ann.source?.value;
      if (typeof srcVal !== 'string' || !srcVal.includes('contracts')) continue;
      assert.equal(
        srcVal,
        '../../src/contracts/index.js',
        `pi-bot-client.d.ts 的 ${decl.id?.name} 必须从 ../../src/contracts/index.js 单一来源导入，实际为 ${srcVal}`,
      );
      assert.equal(
        ann.qualifier?.type,
        'Identifier',
        `pi-bot-client.d.ts 的 ${decl.id?.name} 必须是简单 import('../../src/contracts/index.js').X 形态`,
      );
      contractAliases.push({
        aliasName: decl.id.name,
        targetName: ann.qualifier.name,
      });
    }
  }

  assert.ok(
    contractAliases.length >= 17,
    `期望至少提取到 17 个 src/contracts 类型别名，实际 ${contractAliases.length}`,
  );
  // AST 直接校验每个别名在 src/contracts/index.ts（含递归 export *）中真实存在，
  // 不受 skipLibCheck:true 或 TS 内部 errorType 静默吞错影响。
  const exportedContractTypes = collectExportedTypeNames(contractsIndexPath);
  for (const { aliasName, targetName } of contractAliases) {
    assert.equal(
      aliasName,
      targetName,
      `pi-bot-client.d.ts 契约别名应同名透传：${aliasName} -> ${targetName}`,
    );
    assert.equal(
      exportedContractTypes.has(targetName),
      true,
      `src/contracts/index.ts 未导出类型 ${targetName}（pi-bot-client.d.ts 中会静默退化为 any/errorType）`,
    );
  }

  const kernelTsconfig = JSON.parse(
    fs.readFileSync(path.join(repoRoot, 'kernel-plugins', 'tsconfig.json'), 'utf8'),
  );
  const resolvedPaths: Record<string, string[]> = {};
  for (const [key, targets] of Object.entries(kernelTsconfig.compilerOptions?.paths ?? {})) {
    if (!Array.isArray(targets)) continue;
    resolvedPaths[key] = targets.map((t) => path.resolve(repoRoot, 'kernel-plugins', String(t)));
  }
  resolvedPaths['pi-bot/client'] = [dtsPath];
  resolvedPaths['__pi_bot_contracts_check__'] = [contractsIndexPath];

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-client-types-'));
  try {
    const checkLines = [
      "import type * as Client from 'pi-bot/client';",
      "import type * as Contracts from '__pi_bot_contracts_check__';",
      'type IsAny<T> = 0 extends (1 & T) ? true : false;',
      'type Assert<T extends true> = T;',
      'type Mutual<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;',
      ...contractAliases.flatMap(({ aliasName, targetName }) => [
        `export type _nonAny_${aliasName} = Assert<IsAny<Client.${aliasName}> extends false ? true : false>;`,
        `export type _nonAnyContract_${targetName} = Assert<IsAny<Contracts.${targetName}> extends false ? true : false>;`,
        `export type _mutual_${aliasName} = Assert<Mutual<Client.${aliasName}, Contracts.${targetName}>>;`,
      ]),
    ];
    const checkFile = path.join(tempDir, 'check.ts');
    const tsconfigFile = path.join(tempDir, 'tsconfig.json');
    fs.writeFileSync(checkFile, `${checkLines.join('\n')}\n`, 'utf8');
    fs.writeFileSync(
      tsconfigFile,
      `${JSON.stringify(
        {
          compilerOptions: {
            target: 'ES2022',
            module: 'ESNext',
            moduleResolution: 'bundler',
            strict: true,
            skipLibCheck: true,
            noEmit: true,
            lib: ['ES2022', 'DOM', 'DOM.Iterable'],
            types: [],
            paths: resolvedPaths,
          },
          files: [checkFile, dtsPath],
        },
        null,
        2,
      )}\n`,
      'utf8',
    );

    const tscBin = path.join(repoRoot, 'node_modules', 'typescript', 'bin', 'tsc');
    try {
      execFileSync(process.execPath, [tscBin, '-p', tsconfigFile], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      const failure = error as { stdout?: string; stderr?: string };
      assert.fail(
        `pi-bot-client.d.ts 契约类型别名校验失败（可能已改名/缺失或退化为 any）：\n${failure.stdout ?? ''}${failure.stderr ?? ''}`,
      );
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('createPluginI18n: interpolation, fallback (zh-Hant -> zh-Hans -> en, en never falls back to zh), and useT reactivity', async () => {
  const { createPluginI18n } = createPlatformModules()['pi-bot/client'];
  assert.equal(typeof createPluginI18n, 'function');

  const pluginI18n = createPluginI18n({
    'zh-Hans': {
      greet: '你好，{name}',
      proto: 'count={count} {toString} {__proto__}',
      onlyHans: '仅简中',
      onlyEn: undefined as unknown as string,
      onlyHant: undefined as unknown as string,
    },
    'zh-Hant': {
      greet: '你好，{name}（繁）',
      proto: 'count={count} {toString} {__proto__}',
      onlyHans: undefined as unknown as string,
      onlyEn: undefined as unknown as string,
      onlyHant: '僅繁中',
    },
    en: {
      greet: 'Hello, {name}',
      proto: 'count={count} {toString} {__proto__}',
      onlyHans: undefined as unknown as string,
      onlyEn: 'English only',
      onlyHant: undefined as unknown as string,
    },
  });

  // Interpolation preserves missing & prototype keys and formats numeric 0
  assert.equal(pluginI18n.t('greet', { name: 'Ada' }, 'en'), 'Hello, Ada');
  assert.equal(pluginI18n.t('greet', { name: 'Ada' }, 'zh-Hans'), '你好，Ada');
  assert.equal(pluginI18n.t('greet', { name: 'Ada' }, 'zh-Hant'), '你好，Ada（繁）');
  assert.equal(pluginI18n.t('greet', {}, 'en'), 'Hello, {name}');
  assert.equal(pluginI18n.t('proto', { count: 0 }, 'en'), 'count=0 {toString} {__proto__}');
  assert.equal(
    pluginI18n.t('toString' as 'greet', undefined, 'en'),
    'toString',
  );

  // Regional BCP-47 tags reuse host matchLocaleTag
  assert.equal(pluginI18n.t('greet', { name: 'Ada' }, 'zh-Hant-TW' as 'zh-Hant'), '你好，Ada（繁）');
  assert.equal(pluginI18n.t('greet', { name: 'Ada' }, 'zh-Hant-HK' as 'zh-Hant'), '你好，Ada（繁）');
  assert.equal(pluginI18n.t('greet', { name: 'Ada' }, 'zh-TW-u-ca-gregory' as 'zh-Hant'), '你好，Ada（繁）');

  // When locale is omitted, active host locale wins over stale document.documentElement.lang
  const prevDocument = (globalThis as { document?: unknown }).document;
  (globalThis as { document?: unknown }).document = { documentElement: { lang: 'en' } };
  try {
    i18n.setLocalePreference('zh-Hant');
    assert.equal(pluginI18n.t('greet', { name: 'Ada' }), '你好，Ada（繁）');
    // Explicit override still wins over active host locale
    assert.equal(pluginI18n.t('greet', { name: 'Ada' }, 'en'), 'Hello, Ada');
  } finally {
    i18n.setLocalePreference('zh-Hans');
    if (prevDocument === undefined) delete (globalThis as { document?: unknown }).document;
    else (globalThis as { document?: unknown }).document = prevDocument;
  }

  // Fallback chain: zh-Hant -> zh-Hans -> en; zh-Hans -> en; en -> key (never zh-Hans)
  assert.equal(pluginI18n.t('onlyHant', undefined, 'zh-Hant'), '僅繁中');
  assert.equal(pluginI18n.t('onlyHans', undefined, 'zh-Hant'), '仅简中');
  assert.equal(pluginI18n.t('onlyEn', undefined, 'zh-Hant'), 'English only');
  assert.equal(pluginI18n.t('onlyEn', undefined, 'zh-Hans'), 'English only');
  assert.equal(pluginI18n.t('onlyHans', undefined, 'en'), 'onlyHans');

  // useT() tracks active locale via useI18n()
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const Probe = () => {
    const { locale, t } = pluginI18n.useT();
    return h('div', { 'data-locale': locale }, t('greet', { name: 'Pi' }));
  };
  let tree!: ReturnType<typeof renderer.create>;
  try {
    await renderer.act(async () => {
      i18n.setLocalePreference('en');
      tree = renderer.create(h(Probe));
    });
    assert.match(JSON.stringify(tree.toJSON()), /Hello, Pi/);

    await renderer.act(async () => {
      i18n.setLocalePreference('zh-Hant');
    });
    assert.match(JSON.stringify(tree.toJSON()), /你好，Pi（繁）/);

    await renderer.act(async () => {
      i18n.setLocalePreference('zh-Hans');
    });
    assert.match(JSON.stringify(tree.toJSON()), /你好，Pi/);
  } finally {
    i18n.setLocalePreference('zh-Hans');
    await renderer.act(async () => {
      tree?.unmount();
    });
  }
});
