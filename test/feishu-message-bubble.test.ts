import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type { EntryRecord } from '@earendil-works/pi-durable';

import { KernelClientBundler } from '../src/kernel/host/client-bundler.js';
import { installKernelModuleHooks, registerKernelPluginRoot } from '../src/kernel/host/module-hooks.js';
import { formatThreadEntry } from '../src/runtime/live-view-entries.js';
import { h, importWeb } from './helpers/web.js';
import { installMinimalDom, renderElement, renderer } from './helpers/web-render.js';

installKernelModuleHooks();
registerKernelPluginRoot(path.resolve('kernel-plugins/feishu'));
const { default: feishuPlugin } = await import('../kernel-plugins/feishu/index.js');
const { noopLogger } = await import('../kernel-plugins/feishu/server/types.js');

// Capture the exact entry-kind spec registered by kernel-plugins/feishu/index.ts.
const entryKindSpecs = new Map<string, any>();
{
  const noopDispose = () => () => {};
  const memDb = new DatabaseSync(':memory:');
  feishuPlugin.apply({
    logger: () => noopLogger,
    storage: { openDb: () => memDb },
    secrets: { scoped: () => ({ get: () => undefined, set: () => ({ name: '', createdAt: 0, updatedAt: 0 }), delete: () => false, list: () => [] }) },
    db: { db: memDb },
    lifecycle: {
      dataDir: '/tmp',
      isTestMode: () => true,
      listTrashBots: () => [],
      subscribeConversation: () => {},
      refreshBeforeDispatch: async () => {},
      hasActiveAcpRun: () => false,
      isConversationRecovering: () => false,
      resetThread: async () => {},
      harness: () => ({}),
      onBeforeResume: noopDispose,
      onReady: noopDispose,
      onBeforeStop: noopDispose,
      onBotPurged: noopDispose,
      onRetention: noopDispose,
      onConversationRunEnded: noopDispose,
    },
    store: { getBot: () => undefined },
    uploads: {},
    media: {},
    conversations: { ensureDmThread: async () => { throw new Error('unused'); } },
    channels: {
      registerWakeSource: noopDispose,
      registerReceiptHandler: noopDispose,
      registerEntryKind: (_pluginId: string, kind: string, spec: any) => {
        entryKindSpecs.set(kind, spec);
        return () => {};
      },
    },
    http: { mountApi: noopDispose },
    harness: { registerExtension: noopDispose },
    acp: { registerPromptSection: noopDispose, registerTool: noopDispose },
    approvals: { registerRequesterResolver: noopDispose },
    events: { subscribe: noopDispose },
    provide: () => {},
    effect: () => {},
  } as never);
  memDb.close();
}

const { installPlatformModules } = await importWeb<{ installPlatformModules: () => void }>('plugins/platformModules');
const { slotRegistry } = await importWeb<{ slotRegistry: any }>('plugins/slotRegistry');
installPlatformModules();
(globalThis as Record<string, unknown>).__PI_BOT_REGISTER_PLUGIN_CSS__ ??= () => {};
const clientBundle = await new KernelClientBundler().bundle('feishu', path.resolve('kernel-plugins/feishu'), 'client.tsx');
const feishuClientMod = (await import(
  `data:text/javascript;base64,${Buffer.from(clientBundle.code, 'utf8').toString('base64')}`
)) as { default: { apply: (ctx: any) => void } };
feishuClientMod.default.apply({
  pluginId: 'feishu',
  slots: {
    registerKeyed: (name: string, key: string, component: any, opts?: any) =>
      slotRegistry.registerKeyed(name, key, component, { ...opts, pluginId: 'feishu' }),
    registerList: (name: string, component: any, opts?: any) =>
      slotRegistry.registerList(name, component, { ...opts, pluginId: 'feishu' }),
    registerSingle: (name: string, component: any, opts?: any) =>
      slotRegistry.registerSingle(name, component, { ...opts, pluginId: 'feishu' }),
    registerChain: (name: string, component: any, opts?: any) =>
      slotRegistry.registerChain(name, component, { ...opts, pluginId: 'feishu' }),
  },
  toolLabels: { register: () => () => {} },
  api: {},
  effect: () => {},
});

const { ChatEntryRow } = await importWeb<{ ChatEntryRow: any }>('features/chat/ChatEntryRow');
const { MessageBubbleRow } = await importWeb<{ MessageBubbleRow: any }>('features/chat/entry/MessageBubbleRow');
const { CollapsibleTextBubble, isLongBubbleText } = await importWeb<{
  CollapsibleTextBubble: any;
  isLongBubbleText: (text: string) => boolean;
}>('features/chat/entry/CollapsibleTextBubble');
const { collapsesIntoDispatchCard } = await importWeb<{
  collapsesIntoDispatchCard: (entry: any, prev: any) => boolean;
}>('lib/dispatchCollapse');
const { workStageKind } = await importWeb<{
  workStageKind: (entry: any) => string | undefined;
}>('lib/workCard');
const { TooltipProvider } = await importWeb<{ TooltipProvider: any }>('components/Tooltip');
const { setLocalePreference, resetLocaleStateForTests } = await importWeb<{
  setLocalePreference: (locale: string) => string;
  resetLocaleStateForTests: () => void;
}>('lib/i18n');
const setLocale = (locale: string) => setLocalePreference(locale);

const SAMPLE_TS = Date.UTC(2026, 11, 25, 2, 30, 0); // 2026-12-25 10:30 CST

const sampleImage = {
  name: 'diagram.png',
  kind: 'image' as const,
  url: '/api/threads/1/attachments/diagram.png',
};

const formatDeps = {
  attachmentsFor: (_cid: string, _id: string, raw: unknown) =>
    Array.isArray(raw) && raw.length > 0 ? [sampleImage] : undefined,
  markAttachmentHidden: () => {},
  decisionOf: () => undefined,
  dispatchToolName: 'assign_task',
  getEntryKindSpec: (kind: string) => entryKindSpecs.get(kind),
};

function feishuRecord(id: number, data: unknown): EntryRecord {
  return {
    id,
    conversationId: 1,
    kind: 'app.feishu-message',
    data,
  } as unknown as EntryRecord;
}

function rowProps(entry: any, overrides: Record<string, unknown> = {}) {
  return {
    entry,
    rowKey: `row-${entry.id}`,
    index: 0,
    hidden: false,
    collapsedIntoPrev: false,
    showTurnHeader: false,
    turnStreaming: false,
    hideBubbleHeader: false,
    thinkingFolded: false,
    displayTs: entry.ts ?? 0,
    activeBot: null,
    allBots: [],
    showThinking: true,
    showTools: false,
    workCardExpanded: false,
    reportExpanded: false,
    onToggleWorkCard: () => {},
    onToggleReport: () => {},
    onSelectBot: () => {},
    onAnswerDecision: () => {},
    ...overrides,
  };
}

function renderWithDom(element: any) {
  const restore = installMinimalDom();
  const rendered = renderElement(h(TooltipProvider, null, element));
  return {
    rendered,
    cleanup: () => {
      rendered.unmount();
      restore();
    },
  };
}

function findCopyTexts(root: any): string[] {
  return root
    .findAll((node: any) => node.props && typeof node.props.text === 'string' && node.props.isBot === false)
    .map((node: any) => node.props.text as string);
}

function collectText(node: any): string {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(collectText).join('');
  return collectText(node.children);
}

test('formatThreadEntry: projects app.feishu-message owner/member/image/image-only/legacy via pluginData while preserving role and text', () => {
  const owner = formatThreadEntry(
    feishuRecord(1, { messageId: 'om_1', sender: '张三', role: '主人', text: '早上好\n第二行', at: SAMPLE_TS }),
    formatDeps,
  );
  assert.equal(owner?.role, 'note');
  assert.equal(owner?.text, '飞书 · 张三：早上好\n第二行');
  assert.equal(owner?.ts, SAMPLE_TS);
  assert.equal(owner?.standalone, true);
  assert.deepEqual(owner?.pluginData, { sender: '张三', role: 'owner', text: '早上好\n第二行' });
  assert.equal(owner?.attachments, undefined);

  const member = formatThreadEntry(
    feishuRecord(2, { messageId: 'om_2', sender: ' 李四 ', role: '成员', text: '收到', at: SAMPLE_TS }),
    formatDeps,
  );
  assert.equal(member?.role, 'note');
  assert.equal(member?.text, '飞书 ·  李四 ：收到');
  assert.deepEqual(member?.pluginData, { sender: '李四', role: 'member', text: '收到' });

  const withImage = formatThreadEntry(
    feishuRecord(3, {
      messageId: 'om_3',
      sender: '张三',
      role: '主人',
      text: '看这张图',
      at: SAMPLE_TS,
      attachments: [{ name: 'diagram.png', kind: 'image', url: '/x' }],
    }),
    formatDeps,
  );
  assert.deepEqual(withImage?.pluginData, { sender: '张三', role: 'owner', text: '看这张图' });
  assert.deepEqual(withImage?.attachments, [sampleImage]);

  const imageOnly = formatThreadEntry(
    feishuRecord(4, {
      messageId: 'om_4',
      sender: '李四',
      role: '成员',
      text: '',
      at: SAMPLE_TS,
      attachments: [{ name: 'diagram.png', kind: 'image', url: '/x' }],
    }),
    formatDeps,
  );
  assert.equal(imageOnly?.role, 'note');
  assert.equal(imageOnly?.text, '飞书 · 李四：');
  assert.deepEqual(imageOnly?.pluginData, { sender: '李四', role: 'member', text: '' });
  assert.deepEqual(imageOnly?.attachments, [sampleImage]);

  const legacyNoRole = formatThreadEntry(
    feishuRecord(5, { messageId: 'om_5', sender: '老王', text: '历史消息', at: SAMPLE_TS }),
    formatDeps,
  );
  assert.deepEqual(legacyNoRole?.pluginData, { sender: '老王', text: '历史消息' });

  const legacyNoSender = formatThreadEntry(
    feishuRecord(6, { text: '匿名旧消息' }),
    formatDeps,
  );
  assert.equal(legacyNoSender?.ts, 0);
  assert.deepEqual(legacyNoSender?.pluginData, { sender: '', text: '匿名旧消息' });

  const legacyEmpty = formatThreadEntry(feishuRecord(7, {}), formatDeps);
  assert.equal(legacyEmpty?.role, 'note');
  assert.equal(legacyEmpty?.text, '飞书 · ：');
  assert.deepEqual(legacyEmpty?.pluginData, { sender: '', text: '' });

  const imageOnlyNoText = formatThreadEntry(
    feishuRecord(71, {
      messageId: 'om_71',
      sender: '张三',
      role: '主人',
      at: SAMPLE_TS,
      attachments: [{ name: 'diagram.png', kind: 'image', url: '/x' }],
    }),
    formatDeps,
  );
  assert.deepEqual(imageOnlyNoText?.pluginData, { sender: '张三', role: 'owner', text: '' });
  assert.deepEqual(imageOnlyNoText?.attachments, [sampleImage]);

  const whitespaceNoImage = formatThreadEntry(
    feishuRecord(72, { messageId: 'om_72', sender: '张三', role: '主人', text: '   \n  ', at: SAMPLE_TS }),
    formatDeps,
  );
  assert.deepEqual(whitespaceNoImage?.pluginData, { sender: '张三', role: 'owner', text: '   \n  ' });

  const legacyNull = formatThreadEntry(feishuRecord(8, null), formatDeps);
  assert.deepEqual(legacyNull?.pluginData, { sender: '', text: '' });

  const bgJob = formatThreadEntry(
    { id: 9, conversationId: 1, kind: 'app.bg-job-done', data: { summary: '后台任务已完成' } } as EntryRecord,
    formatDeps,
  );
  assert.equal(bgJob?.role, 'note');
  assert.equal(bgJob?.pluginData, undefined);
});

test('ChatEntryRow renders Feishu owner short message as right-aligned bubble without "你" or member badge', () => {
  setLocale('zh-Hans');
  const entry = {
    id: 'f1',
    conversationId: '1',
    kind: 'app.feishu-message',
    role: 'note',
    text: '飞书 · 张三：第一行\n第二行',
    pluginData: { sender: '张三', role: 'owner', text: '第一行\n第二行' },
    ts: SAMPLE_TS,
    seq: 1,
  };
  const { rendered, cleanup } = renderWithDom(h(ChatEntryRow, rowProps(entry)));
  try {
    const root = rendered.root;
    const wrappers = root.findAll((n: any) => n.props?.['data-feishu-message'] !== undefined);
    assert.equal(wrappers.length, 1);
    assert.equal(root.findAll((n: any) => n.props?.['data-thread-note'] !== undefined).length, 0);
    assert.equal(root.findAll((n: any) => n.props?.['data-feishu-role'] === 'member').length, 0);
    const headerNodes = root.findAll((n: any) => n.props?.['data-feishu-header'] !== undefined);
    assert.equal(headerNodes.length, 1);
    const headerText = collectText(headerNodes[0]);
    assert.ok(headerText.includes('飞书'));
    assert.ok(headerText.includes('张三'));
    assert.ok(!headerText.includes('你'));
    assert.equal(root.findAll((n: any) => n.props?.['aria-expanded'] !== undefined).length, 0);
    assert.deepEqual(findCopyTexts(root), ['第一行\n第二行']);
  } finally {
    cleanup();
  }
});

test('ChatEntryRow renders member badge only when feishu.role is member, never for legacy missing role', () => {
  setLocale('zh-Hans');
  const memberEntry = {
    id: 'f2',
    conversationId: '1',
    kind: 'app.feishu-message',
    role: 'note',
    text: '飞书 · 李四：大家好',
    pluginData: { sender: '李四', role: 'member', text: '大家好' },
    ts: SAMPLE_TS,
    seq: 2,
  };
  const memberRender = renderWithDom(h(ChatEntryRow, rowProps(memberEntry)));
  try {
    const badges = memberRender.rendered.root.findAll((n: any) => n.props?.['data-feishu-role'] === 'member');
    assert.equal(badges.length, 1);
    assert.equal(collectText(badges[0]), '成员');
  } finally {
    memberRender.cleanup();
  }

  const legacyEntry = {
    ...memberEntry,
    id: 'f2b',
    pluginData: { sender: '老王', text: '旧消息无角色' },
    ts: 0,
  };
  const legacyRender = renderWithDom(h(ChatEntryRow, rowProps(legacyEntry, { displayTs: 0 })));
  try {
    const root = legacyRender.rendered.root;
    assert.equal(root.findAll((n: any) => n.props?.['data-feishu-role'] === 'member').length, 0);
    assert.ok(!collectText(root.findAll((n: any) => n.props?.['data-feishu-header'] !== undefined)[0]).includes('刚刚'));
  } finally {
    legacyRender.cleanup();
  }
});

test('Feishu long message collapses by default, expands/collapses on click, and copies full body', () => {
  setLocale('zh-Hans');
  const longText = Array.from({ length: 10 }, (_, i) => `第 ${i + 1} 行：https://example.com/path/${'a'.repeat(40)}`).join('\n');
  assert.equal(isLongBubbleText(longText), true);
  assert.equal(isLongBubbleText('短文本\n第二行'), false);

  const entry = {
    id: 'f3',
    conversationId: '1',
    kind: 'app.feishu-message',
    role: 'note',
    text: `飞书 · 李四：${longText}`,
    pluginData: { sender: '李四', role: 'member', text: longText },
    ts: SAMPLE_TS,
    seq: 3,
  };
  const { rendered, cleanup } = renderWithDom(h(ChatEntryRow, rowProps(entry)));
  try {
    const root = rendered.root;
    assert.deepEqual(findCopyTexts(root), [longText]);

    const getToggle = () => root.find((n: any) => n.type === 'button' && n.props?.['aria-expanded'] !== undefined);
    assert.equal(getToggle().props['aria-expanded'], false);
    assert.equal(collectText(getToggle()), '展开');

    renderer.act(() => {
      getToggle().props.onClick();
    });
    assert.equal(getToggle().props['aria-expanded'], true);
    assert.equal(collectText(getToggle()), '收起');

    renderer.act(() => {
      getToggle().props.onClick();
    });
    assert.equal(getToggle().props['aria-expanded'], false);
    assert.equal(collectText(getToggle()), '展开');
  } finally {
    cleanup();
  }
});

test('Feishu image-only message renders right-aligned attachment without empty bubble', () => {
  setLocale('zh-Hans');
  let lightboxOpened = false;
  const entry = {
    id: 'f4',
    conversationId: '1',
    kind: 'app.feishu-message',
    role: 'note',
    text: '飞书 · 李四：',
    pluginData: { sender: '李四', role: 'member', text: '' },
    attachments: [sampleImage],
    ts: SAMPLE_TS,
    seq: 4,
  };
  const { rendered, cleanup } = renderWithDom(
    h(
      ChatEntryRow,
      rowProps(entry, {
        onOpenLightbox: () => {
          lightboxOpened = true;
        },
      }),
    ),
  );
  try {
    const root = rendered.root;
    assert.equal(root.findAll((n: any) => n.props?.['data-feishu-message'] !== undefined).length, 1);
    assert.equal(root.findAllByType(CollapsibleTextBubble).length, 0);
    assert.deepEqual(findCopyTexts(root), []);
    const attach = root.find((n: any) => Array.isArray(n.props?.attachments) && n.props?.align === 'end');
    assert.equal(attach.props.attachments.length, 1);
    attach.props.onOpenLightbox({ entryId: 'f4', index: 0 });
    assert.equal(lightboxOpened, true);
  } finally {
    cleanup();
  }
});

test('Feishu body renders HTML and Markdown literally as plain text', () => {
  setLocale('zh-Hans');
  const hostile = '# 标题\n**粗体** [链接](https://evil.example)\n<script>alert(1)</script>\n<img src=x onerror=alert(2)>';
  const entry = {
    id: 'f5',
    conversationId: '1',
    kind: 'app.feishu-message',
    role: 'note',
    text: `飞书 · 成员甲：${hostile}`,
    pluginData: { sender: '成员甲', role: 'member', text: hostile },
    ts: SAMPLE_TS,
    seq: 5,
  };
  const { rendered, cleanup } = renderWithDom(h(ChatEntryRow, rowProps(entry)));
  try {
    const root = rendered.root;
    assert.equal(root.findAll((n: any) => n.type === 'script').length, 0);
    assert.equal(root.findAll((n: any) => n.type === 'img').length, 0);
    assert.equal(root.findAll((n: any) => n.type === 'strong').length, 0);
    assert.equal(root.findAll((n: any) => n.type === 'a').length, 0);
    assert.equal(root.findAll((n: any) => n.type === 'h1').length, 0);
    assert.deepEqual(findCopyTexts(root), [hostile]);
    assert.ok(rendered.json().includes('<script>alert(1)</script>'));
    assert.ok(rendered.json().includes('**粗体**'));
  } finally {
    cleanup();
  }
});

test('Feishu entries are never collapsed or folded, while plain system notes stay unchanged', () => {
  setLocale('zh-Hans');
  const feishuEntry = {
    id: 'f6',
    conversationId: '1',
    kind: 'app.feishu-message',
    role: 'note',
    standalone: true,
    text: '飞书 · 张三：跟进一下',
    pluginData: { sender: '张三', role: 'owner', text: '跟进一下' },
    ts: SAMPLE_TS,
    seq: 6,
  };
  const prevDispatch = { id: 't1', role: 'tool', toolName: 'assign_task' };
  assert.equal(collapsesIntoDispatchCard(feishuEntry, prevDispatch), false);
  assert.equal(workStageKind(feishuEntry), undefined);

  const forcedCollapsed = renderWithDom(h(ChatEntryRow, rowProps(feishuEntry, { collapsedIntoPrev: true })));
  try {
    assert.equal(forcedCollapsed.rendered.root.findAll((n: any) => n.props?.['data-feishu-message'] !== undefined).length, 1);
  } finally {
    forcedCollapsed.cleanup();
  }

  const systemNote = {
    id: 'n1',
    conversationId: '1',
    kind: 'app.webhooks-message',
    role: 'note',
    text: '收到 1 条 Webhook 事件',
    ts: SAMPLE_TS,
    seq: 7,
  };
  const noteRender = renderWithDom(h(ChatEntryRow, rowProps(systemNote)));
  try {
    assert.equal(noteRender.rendered.root.findAll((n: any) => n.props?.['data-thread-note'] !== undefined).length, 1);
    assert.equal(noteRender.rendered.root.findAll((n: any) => n.props?.['data-feishu-message'] !== undefined).length, 0);
  } finally {
    noteRender.cleanup();
  }
});

test('User bubble regression: reuses CollapsibleTextBubble for collapse/expand and preserves copy text', () => {
  setLocale('zh-Hans');
  const longBody = 'x'.repeat(300);
  const entry = {
    id: 'u1',
    conversationId: '1',
    kind: 'app.chat',
    role: 'user',
    text: longBody,
    slashCommand: { kind: 'skill', name: 'demo', raw: '/skill:demo' },
    ts: SAMPLE_TS,
    seq: 8,
  };
  const { rendered, cleanup } = renderWithDom(
    h(MessageBubbleRow, {
      entry,
      displayTs: SAMPLE_TS,
      activeBot: null,
      allBots: [],
      showThinking: true,
      onSelectBot: () => {},
    }),
  );
  try {
    const root = rendered.root;
    assert.equal(root.findAllByType(CollapsibleTextBubble).length, 1);
    assert.deepEqual(findCopyTexts(root), [`/skill:demo ${longBody}`]);
    const getToggle = () => root.find((n: any) => n.type === 'button' && n.props?.['aria-expanded'] !== undefined);
    assert.equal(getToggle().props['aria-expanded'], false);
    renderer.act(() => {
      getToggle().props.onClick();
    });
    assert.equal(getToggle().props['aria-expanded'], true);
  } finally {
    cleanup();
  }
});

test('i18n renders Feishu label and member badge across zh-Hans, zh-Hant, and en', () => {
  const entry = {
    id: 'f7',
    conversationId: '1',
    kind: 'app.feishu-message',
    role: 'note',
    text: '飞书 · Alex：Hi',
    pluginData: { sender: 'Alex', role: 'member', text: 'Hi' },
    ts: SAMPLE_TS,
    seq: 9,
  };
  const cases = [
    ['zh-Hans', '飞书', '成员'],
    ['zh-Hant', '飛書', '成員'],
    ['en', 'Feishu', 'Member'],
  ] as const;
  for (const [locale, label, badge] of cases) {
    setLocale(locale);
    const { rendered, cleanup } = renderWithDom(h(ChatEntryRow, rowProps(entry)));
    try {
      const header = collectText(rendered.root.find((n: any) => n.props?.['data-feishu-header'] !== undefined));
      assert.ok(header.includes(label), `${locale}: expected ${label} in ${header}`);
      assert.ok(header.includes(badge), `${locale}: expected ${badge} in ${header}`);
    } finally {
      cleanup();
    }
  }
  resetLocaleStateForTests();
});

test('User and handoff bubble layout contract: single outer max-width cap via CSS var, no skin width/padding overrides or fuzzy selectors', async () => {
  setLocale('zh-Hans');
  const { rendered, cleanup } = renderWithDom(
    h(CollapsibleTextBubble, { text: '继续', copyText: '继续' }),
  );
  try {
    const root = rendered.root;
    const wrap = root.find((n: any) => n.props?.['data-user-bubble-wrap'] !== undefined);
    const bubble = root.find((n: any) => n.props?.['data-user-bubble'] !== undefined);
    const inner = bubble.children[0];
    const wrapCls = String(wrap?.props?.className);
    const bubbleCls = String(bubble?.props?.className);
    const innerCls = String(inner?.props?.className);

    assert.ok(wrapCls.includes('w-fit'), 'outer wrap sizes to content via w-fit');
    assert.ok(wrapCls.includes('max-w-[var(--user-bubble-max-w,min(85%,600px))]'), 'outer wrap holds single max-width cap via --user-bubble-max-w');
    assert.ok(bubbleCls.includes('max-w-full'), 'inner bubble fills up to 100% of outer wrap');
    assert.ok(!bubbleCls.includes('88%') && !bubbleCls.includes('85%'), 'inner bubble must not apply a second percentage max-width cap');
    assert.ok(bubbleCls.includes('--pb-user-bubble-radius') && bubbleCls.includes('--pb-user-bubble-tail'), 'bubble reads skin radius tokens');
    assert.ok(!innerCls.includes('w-max'), 'inner text avoids circular w-max inside w-fit');
    assert.ok(!innerCls.includes('overflow-wrap:anywhere'), 'inner text avoids overflow-wrap:anywhere');
    assert.ok(innerCls.includes('whitespace-pre-wrap') && innerCls.includes('break-words'), 'inner text preserves newlines and breaks long tokens');
  } finally {
    cleanup();
  }

  // Skin CSS across all 8 presets must not override bubble geometry or use fuzzy bg-user-bubble selectors.
  const { createThemePacks } = await import('../kernel-plugins/app-skins/skins/packs.js');
  for (const pack of createThemePacks()) {
    const css = pack.css ?? '';
    assert.ok(!css.includes("bg-[var(--bg-user-bubble)]"), `${pack.id}: must not contain fuzzy bg-user-bubble class selector`);
    assert.ok(!css.includes('88%'), `${pack.id}: must not force 88% max-width in skin CSS`);
    assert.ok(!css.includes('div.max-w-\\[min\\(85\\%\\,600px\\)\\]'), `${pack.id}: must not target Tailwind max-w class string`);
    const ruleRegex = /([^{}]+)\{([^{}]*)\}/g;
    let matchedBubbleRule = false;
    let match: RegExpExecArray | null;
    while ((match = ruleRegex.exec(css)) !== null) {
      const selectors = match[1]!.split(',').map((s) => s.trim());
      const targetsBubble = selectors.some(
        (s) => s.endsWith('[data-user-bubble]') || s.endsWith('[data-handoff-bubble=""]'),
      );
      if (!targetsBubble) continue;
      matchedBubbleRule = true;
      const decls = match[2]!;
      assert.ok(
        !/(?:^|;)\s*(?:max-width|width|padding)\s*:/.test(decls),
        `${pack.id}: bubble rule "${match[1]!.trim()}" must not override geometry (${decls})`,
      );
    }
    assert.ok(matchedBubbleRule, `${pack.id}: expected at least one user/handoff bubble style rule`);
  }
});
