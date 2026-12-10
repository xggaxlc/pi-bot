import test from 'node:test';
import assert from 'node:assert/strict';
import type { ExtCardView, ExtensionView, ThreadEntry, UiBlock } from '../src/contracts/index.js';
import { h, importWeb, renderUi } from './helpers/web.js';

function makePerfMetricsExt(overrides: Partial<ExtensionView> = {}): ExtensionView {
  return {
    id: 'perf-metrics',
    name: '性能指标',
    version: '1.0.0',
    description: '在回复底部显示缓存命中率、首字耗时与输出速度',
    runtime: 'none',
    enabled: true,
    scope: { scope: 'global' },
    config: {},
    status: 'idle',
    tools: [],
    ui: {
      messageFooter: {
        items: [
          {
            label: '缓存',
            template: '{{ round(telemetry.cacheHitRatio * 100) }}%',
            tone: 'success',
            when: 'telemetry.cacheHitRatio != null',
          },
          {
            label: '首字',
            template: '{{ round(telemetry.ttftMs) }}ms',
            tone: 'info',
            when: 'telemetry.ttftMs != null',
          },
          {
            label: '速度',
            template: '{{ fixed(telemetry.tokensPerSecond, 1) }} tok/s',
            tone: 'neutral',
            when: 'telemetry.tokensPerSecond != null',
          },
        ],
      },
    },
    installedAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

function makeTodoExt(overrides: Partial<ExtensionView> = {}): ExtensionView {
  return {
    id: 'interactive-kit',
    name: '交互套件',
    version: '1.0.0',
    description: '待办面板与交互卡',
    runtime: 'node',
    enabled: true,
    scope: { scope: 'selected', bots: ['bot-1'] },
    config: {},
    status: 'running',
    tools: [],
    ui: {
      inspectorPanel: {
        title: '会话待办',
        stateKey: 'todos',
        scope: 'conversation',
        emptyText: '当前会话暂无待办',
      },
    },
    installedAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

test('MessageFooterSlot evaluates Demo 1 (perf-metrics) telemetry, skips null/missing fields, and enforces per-Bot scope', async () => {
  const { MessageFooterSlot } = await importWeb<{ MessageFooterSlot: any }>(
    'features/extensions/MessageFooterSlot',
  );

  const ext = makePerfMetricsExt();
  const fullHtml = await renderUi(
    h(MessageFooterSlot, {
      extensions: [ext],
      botId: 'bot-1',
      telemetry: {
        cacheHitRatio: 0.85,
        ttftMs: 420.4,
        tokensPerSecond: 62.44,
      },
    }),
  );
  assert.match(fullHtml, /data-ext-message-footer/);
  assert.match(fullHtml, /缓存/);
  assert.match(fullHtml, /85%/);
  assert.match(fullHtml, /首字/);
  assert.match(fullHtml, /420ms/);
  assert.match(fullHtml, /速度/);
  assert.match(fullHtml, /62\.4 tok\/s/);

  // Missing cacheHitRatio & ttftMs: only speed badge renders
  const partialHtml = await renderUi(
    h(MessageFooterSlot, {
      extensions: [ext],
      botId: 'bot-1',
      telemetry: {
        tokensPerSecond: 31.2,
      },
    }),
  );
  assert.doesNotMatch(partialHtml, /缓存/);
  assert.doesNotMatch(partialHtml, /首字/);
  assert.match(partialHtml, /31\.2 tok\/s/);

  // All telemetry fields missing -> renders empty string (zero extra DOM)
  const emptyHtml = await renderUi(
    h(MessageFooterSlot, {
      extensions: [ext],
      botId: 'bot-1',
      telemetry: {},
    }),
  );
  assert.equal(emptyHtml, '');

  // Denied bot -> omitted
  const deniedExt = makePerfMetricsExt({ scope: { scope: 'global', deny: ['bot-1'] } });
  const deniedHtml = await renderUi(
    h(MessageFooterSlot, {
      extensions: [deniedExt],
      botId: 'bot-1',
      telemetry: { cacheHitRatio: 0.9, ttftMs: 200, tokensPerSecond: 50 },
    }),
  );
  assert.equal(deniedHtml, '');
});

test('UiBlockRenderer natively renders all 11 UiBlock primitives safely (including masked secret fields)', async () => {
  const { UiBlockRenderer } = await importWeb<{ UiBlockRenderer: any }>(
    'features/extensions/UiBlockRenderer',
  );

  const blocks: UiBlock[] = [
    { type: 'markdown', content: '## 摘要\n- 支持 **加粗** 与 `code` <script>alert(1)</script>' },
    { type: 'badge_row', items: [{ label: '状态', value: '正常', tone: 'success' }] },
    { type: 'kv', items: [{ key: '环境', value: 'staging', monospace: true, copyable: true }] },
    { type: 'list', title: '文件列表', items: [{ id: 'f1', text: 'README.md', badge: 'doc', actionId: 'open' }] },
    {
      type: 'checklist',
      title: '步骤',
      items: [
        { id: 't1', text: '检查配置', status: 'completed', actionId: 'toggle' },
        { id: 't2', text: '运行校验', status: 'in_progress', actionId: 'toggle' },
        { id: 't3', text: '等待审批', status: 'blocked' },
      ],
    },
    {
      type: 'table',
      columns: [
        { key: 'name', label: '名称' },
        { key: 'ms', label: '耗时' },
      ],
      rows: [{ name: 'build', ms: 120 }],
    },
    { type: 'progress', label: '完成度', value: 2, max: 4, detail: '2/4', tone: 'info' },
    { type: 'callout', tone: 'warning', title: '注意', content: '请核对目标环境' },
    { type: 'actions', items: [{ id: 'confirm', label: '确认', variant: 'primary' }] },
    {
      type: 'choice',
      id: 'deploy_env',
      prompt: '选择发布目标',
      allowCustom: true,
      options: [
        { id: 'staging', label: '预发环境', description: '先验证再上线' },
        { id: 'prod', label: '线上环境' },
      ],
    },
    {
      type: 'form',
      id: 'api_secret_form',
      submitLabel: '安全保存',
      cancelLabel: '取消',
      fields: [
        { name: 'note', label: '备注', type: 'text', placeholder: '可选说明' },
        { name: 'token', label: 'API Token', type: 'secret', required: true, secretKeyHint: 'MY_API_KEY' },
      ],
    },
  ];

  const html = await renderUi(h(UiBlockRenderer, { blocks, onAction: () => {} }));

  for (const kind of [
    'markdown',
    'badge_row',
    'kv',
    'list',
    'checklist',
    'table',
    'progress',
    'callout',
    'actions',
    'choice',
    'form',
  ]) {
    assert.match(html, new RegExp(`data-ui-block="${kind}"`), `expected ${kind} block in SSR output`);
  }

  // Raw <script> must be HTML-escaped, never emitted as executable tag
  assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  // 凭据字段必须走统一的 SecretInput：text + 打码 + 三家忽略属性，不能是 password 框
  const secretTag = html.match(/<input\b[^>]*data-secret-input[^>]*>/)?.[0] ?? '';
  assert.ok(secretTag, 'secret 字段应渲染 SecretInput');
  assert.match(secretTag, /type="text"/);
  assert.doesNotMatch(secretTag, /type="password"/);
  assert.match(secretTag, /-webkit-text-security:\s*disc/i);
  assert.match(secretTag, /autocomplete="off"/i);
  assert.match(secretTag, /data-1p-ignore="true"/);
  assert.match(secretTag, /data-lpignore="true"/);
  assert.match(secretTag, /data-bwignore="true"/);
  const revealTag = html.match(/<button[^>]*aria-label="显示输入"[^>]*>/)?.[0] ?? '';
  assert.ok(revealTag, 'secret 字段应有显隐按钮');
  assert.match(revealTag, /aria-pressed="false"/);
  assert.doesNotMatch(revealTag, /tabindex="-1"/i);
  assert.doesNotMatch(html, /type="password"/);
  assert.match(html, /MY_API_KEY/);
  assert.match(html, /安全保存/);
  assert.match(html, /选择发布目标/);
});

test('ExtCardRow renders active, resolved, closed (answered_by_text), and expired states', async () => {
  const { ExtCardRow } = await importWeb<{ ExtCardRow: any }>('features/extensions/ExtCardRow');

  const activeCard: ExtCardView = {
    cardId: 'card-1',
    extId: 'interactive-kit',
    conversationId: 'conv-1',
    title: '选择数据库引擎',
    status: 'active',
    blocks: [
      {
        type: 'choice',
        id: 'db',
        options: [
          { id: 'sqlite', label: 'SQLite' },
          { id: 'pg', label: 'PostgreSQL' },
        ],
      },
    ],
    updatedAt: 1700000000000,
  };
  const activeHtml = await renderUi(h(ExtCardRow, { card: activeCard }));
  assert.match(activeHtml, /data-ext-card-status="active"/);
  assert.match(activeHtml, /选择数据库引擎/);
  assert.match(activeHtml, /SQLite/);

  const resolvedHtml = await renderUi(
    h(ExtCardRow, {
      card: { ...activeCard, status: 'resolved', resolvedText: '已选择：PostgreSQL' },
    }),
  );
  assert.match(resolvedHtml, /data-ext-card-status="resolved"/);
  assert.match(resolvedHtml, /已选择：PostgreSQL/);

  const closedHtml = await renderUi(
    h(ExtCardRow, {
      card: { ...activeCard, status: 'closed', closedReason: 'answered_by_text' },
    }),
  );
  assert.match(closedHtml, /data-ext-card-status="closed"/);
  assert.match(closedHtml, /已通过文字回复，卡片已关闭/);

  const expiredHtml = await renderUi(
    h(ExtCardRow, {
      card: { ...activeCard, status: 'expired' },
    }),
  );
  assert.match(expiredHtml, /data-ext-card-status="expired"/);
  assert.match(expiredHtml, /交互卡片已过期/);
});

test('InspectorExtensionsSection renders Demo 2 todolist panel, empty state, and bot scope filtering', async () => {
  const { InspectorExtensionsSection } = await importWeb<{ InspectorExtensionsSection: any }>(
    'features/extensions/InspectorExtensionsSection',
  );
  const { extStateCacheKey } = await importWeb<{
    extStateCacheKey: (
      extId: string,
      scopeType: 'global' | 'bot' | 'conversation',
      scopeId: string,
      key: string,
    ) => string;
  }>('lib/extExpr');

  const todoExt = makeTodoExt();
  const bot1 = { id: 'bot-1', name: '助手' };
  const bot2 = { id: 'bot-2', name: '其他助手' };

  const cacheKey = extStateCacheKey('interactive-kit', 'conversation', 'conv-1', 'todos');
  const populatedHtml = await renderUi(
    h(InspectorExtensionsSection, {
      extensions: [todoExt],
      activeBot: bot1,
      conversationId: 'conv-1',
      extStates: {
        [cacheKey]: {
          updatedAt: 2000,
          value: {
            blocks: [
              { type: 'progress', label: '完成进度', value: 1, max: 2, detail: '1/2' },
              {
                type: 'checklist',
                items: [
                  { id: 'a', text: '设计数据契约', status: 'completed', actionId: 'toggle_todo' },
                  { id: 'b', text: '补齐单测', status: 'pending', actionId: 'toggle_todo' },
                ],
              },
            ],
          },
        },
      },
    }),
  );
  assert.match(populatedHtml, /data-ext-inspector-panel="interactive-kit"/);
  assert.match(populatedHtml, /会话待办/);
  assert.match(populatedHtml, /设计数据契约/);
  assert.match(populatedHtml, /补齐单测/);
  assert.match(populatedHtml, /1\/2/);

  // Empty state when no state exists yet
  const emptyHtml = await renderUi(
    h(InspectorExtensionsSection, {
      extensions: [todoExt],
      activeBot: bot1,
      conversationId: 'conv-empty',
      extStates: {},
    }),
  );
  assert.match(emptyHtml, /当前会话暂无待办/);

  // Filtered out when activeBot is not in selected bots
  const scopedOutHtml = await renderUi(
    h(InspectorExtensionsSection, {
      extensions: [todoExt],
      activeBot: bot2,
      conversationId: 'conv-1',
      extStates: {},
    }),
  );
  assert.equal(scopedOutHtml, '');
});

test('chatEntryRowPropsEqual tracks extensions/onExtCardUpdated and store mutators preserve reference stability', async () => {
  const { chatEntryRowPropsEqual } = await importWeb<{
    chatEntryRowPropsEqual: (a: any, b: any) => boolean;
  }>('features/chat/ChatEntryRow');
  const { resetStore, store } = await importWeb<{ resetStore: () => void; store: any }>('store/state');
  const { setEntries, patchExtCardInEntries, patchExtState } = await importWeb<{
    setEntries: (entries: ThreadEntry[]) => void;
    patchExtCardInEntries: (card: ExtCardView) => void;
    patchExtState: (
      extId: string,
      scopeType: 'global' | 'bot' | 'conversation',
      scopeId: string,
      key: string,
      value: unknown,
      updatedAt: number,
    ) => void;
  }>('app/appStore');
  const { extStateCacheKey } = await importWeb<{
    extStateCacheKey: (
      extId: string,
      scopeType: 'global' | 'bot' | 'conversation',
      scopeId: string,
      key: string,
    ) => string;
  }>('lib/extExpr');

  const extList = [makePerfMetricsExt()];
  const onExtCardUpdated = () => {};
  const noop = () => {};
  const baseProps = {
    entry: {
      id: 'e1',
      seq: 1,
      role: 'assistant',
      text: 'hi',
      ts: 1000,
      conversationId: 'c1',
      telemetry: { ttftMs: 120 },
    },
    rowKey: 'e1\u00001',
    activeBot: { id: 'bot-1', name: 'Bot' },
    allBots: [{ id: 'bot-1', name: 'Bot' }],
    extensions: extList,
    onExtCardUpdated,
    onSelectBot: noop,
    onToggleReport: noop,
    onToggleWorkCard: noop,
    onContinueWork: noop,
    onAnswerDecision: noop,
  };

  assert.equal(chatEntryRowPropsEqual(baseProps, { ...baseProps }), true);
  assert.equal(
    chatEntryRowPropsEqual(baseProps, { ...baseProps, extensions: [...extList] }),
    false,
    'changing extensions array reference triggers re-render for assistant rows with telemetry',
  );
  const userRowProps = {
    ...baseProps,
    entry: { id: 'u1', seq: 0, role: 'user', text: 'hello', ts: 900, conversationId: 'c1' },
  };
  assert.equal(
    chatEntryRowPropsEqual(userRowProps, { ...userRowProps, extensions: [...extList] }),
    true,
    'non-telemetry rows skip re-render when extensions reference changes',
  );
  assert.equal(
    chatEntryRowPropsEqual(baseProps, { ...baseProps, onExtCardUpdated: () => {} }),
    false,
    'changing onExtCardUpdated callback triggers re-render',
  );

  // Store mutators: patchExtCardInEntries only clones the matching row and rejects stale updatedAt
  resetStore();
  const siblingEntry: ThreadEntry = {
    id: 'e-msg',
    seq: 1,
    role: 'assistant',
    text: 'hello',
    ts: 1000,
    conversationId: 'c1',
  };
  const cardEntry: ThreadEntry = {
    id: 'e-card',
    seq: 2,
    role: 'ext-card',
    text: '',
    ts: 1001,
    conversationId: 'c1',
    extCard: {
      cardId: 'card-42',
      extId: 'interactive-kit',
      conversationId: 'c1',
      status: 'active',
      blocks: [],
      updatedAt: 2000,
    },
  };
  setEntries([siblingEntry, cardEntry]);

  patchExtCardInEntries({
    ...cardEntry.extCard!,
    status: 'resolved',
    resolvedText: '已确认',
    updatedAt: 3000,
  });

  const afterPatch = store.get().threads.entries as ThreadEntry[];
  assert.equal(afterPatch[0], siblingEntry, 'sibling entry keeps exact object reference for React.memo');
  assert.notEqual(afterPatch[1], cardEntry, 'matching ext-card entry gets new object reference');
  assert.equal(afterPatch[1].extCard?.status, 'resolved');
  assert.equal(afterPatch[1].extCard?.resolvedText, '已确认');

  // Stale update ignored
  const beforeStale = store.get().threads.entries;
  patchExtCardInEntries({
    ...cardEntry.extCard!,
    status: 'active',
    updatedAt: 1500,
  });
  assert.equal(store.get().threads.entries, beforeStale);

  // patchExtState monotonicity
  patchExtState('interactive-kit', 'conversation', 'c1', 'todos', { blocks: [] }, 5000);
  const k = extStateCacheKey('interactive-kit', 'conversation', 'c1', 'todos');
  assert.deepEqual(store.get().session.extStates[k], { value: { blocks: [] }, updatedAt: 5000 });
  patchExtState('interactive-kit', 'conversation', 'c1', 'todos', { blocks: [{ type: 'markdown', content: 'old' }] }, 4000);
  assert.equal(store.get().session.extStates[k].updatedAt, 5000);
});

test('frontend review regressions: when-clause unwrapping, malformed UiBlocks, inspector secret blocking, extCard merge/equivalence', async () => {
  const { evaluateMessageFooterBadges, extStateCacheKey } = await importWeb<{
    evaluateMessageFooterBadges: (exts: ExtensionView[], botId: string, telemetry: any) => any[];
    extStateCacheKey: (
      extId: string,
      scopeType: 'global' | 'bot' | 'conversation',
      scopeId: string,
      key: string,
    ) => string;
  }>('lib/extExpr');
  const { UiBlockRenderer } = await importWeb<{ UiBlockRenderer: any }>(
    'features/extensions/UiBlockRenderer',
  );
  const { InspectorExtensionsSection } = await importWeb<{ InspectorExtensionsSection: any }>(
    'features/extensions/InspectorExtensionsSection',
  );
  const { entriesEquivalent } = await importWeb<{
    entriesEquivalent: (a: ThreadEntry[], b: ThreadEntry[]) => boolean;
  }>('app/appEventHelpers');
  const { mergeEntries } = await importWeb<{
    mergeEntries: (a: ThreadEntry[], b: ThreadEntry[]) => ThreadEntry[];
  }>('lib/entryOrder');

  // 1) P0-1 regression: falsy `when` guard must suppress badge even when template resolves cleanly
  const slowOnlyExt = makePerfMetricsExt({
    ui: {
      messageFooter: {
        when: 'telemetry.ttftMs > 5000',
        items: [{ label: '慢响应', template: '{{ round(telemetry.ttftMs) }}ms' }],
      },
    },
  });
  assert.deepEqual(evaluateMessageFooterBadges([slowOnlyExt], 'bot-1', { ttftMs: 420 }), []);
  assert.equal(evaluateMessageFooterBadges([slowOnlyExt], 'bot-1', { ttftMs: 6200 }).length, 1);

  const itemGuardExt = makePerfMetricsExt({
    ui: {
      messageFooter: {
        items: [{ label: '高速', template: '{{ round(telemetry.tokensPerSecond) }}', when: 'telemetry.tokensPerSecond > 100' }],
      },
    },
  });
  assert.deepEqual(evaluateMessageFooterBadges([itemGuardExt], 'bot-1', { tokensPerSecond: 40 }), []);
  assert.equal(evaluateMessageFooterBadges([itemGuardExt], 'bot-1', { tokensPerSecond: 140 }).length, 1);

  // 2) Malformed UiBlocks render safely without throwing
  const malformedHtml = await renderUi(
    h(UiBlockRenderer, {
      blocks: [
        null,
        { type: 'markdown', content: 123 },
        { type: 'badge_row', items: [{ label: 'x', tone: 'bogus' }] },
        { type: 'list' },
        { type: 'table', columns: [{ key: 'a', label: 'A' }], rows: [null] },
        { type: 'progress', value: Number.NaN, max: 0, tone: 'bogus' },
        { type: 'callout', tone: 'bogus', content: 'safe' },
        { type: 'choice', id: 'c1' },
        { type: 'form', id: 'f1' },
      ] as unknown as UiBlock[],
      onAction: () => {},
    }),
  );
  assert.match(malformedHtml, /data-ui-block="callout"/);

  // 3) InspectorExtensionsSection blocks secret inputs (allowSecretFields=false)
  const todoExt = makeTodoExt();
  const cacheKey = extStateCacheKey('interactive-kit', 'conversation', 'conv-sec', 'todos');
  const panelHtml = await renderUi(
    h(InspectorExtensionsSection, {
      extensions: [todoExt],
      activeBot: { id: 'bot-1', name: '助手' },
      conversationId: 'conv-sec',
      extStates: {
        [cacheKey]: {
          updatedAt: 3000,
          value: {
            blocks: [
              {
                type: 'form',
                id: 'secret-attempt',
                fields: [{ name: 'apiKey', label: 'Key', type: 'secret' }],
              },
            ],
          },
        },
      },
    }),
  );
  assert.doesNotMatch(panelHtml, /type="password"/);
  assert.match(panelHtml, /data-secret-field-blocked/);

  // 4) entriesEquivalent detects extCard updates; mergeEntries preserves newer extCard.updatedAt
  const cardA: ThreadEntry = {
    id: '10',
    seq: 10,
    role: 'ext-card',
    text: '',
    ts: 1000,
    conversationId: 'c1',
    extCard: {
      cardId: 'c-1',
      extId: 'interactive-kit',
      conversationId: 'c1',
      status: 'active',
      blocks: [],
      updatedAt: 1000,
    },
  };
  const cardB: ThreadEntry = {
    ...cardA,
    extCard: {
      ...cardA.extCard!,
      status: 'resolved',
      resolvedText: 'Done',
      updatedAt: 2000,
    },
  };
  assert.equal(entriesEquivalent([cardA], [cardB]), false);
  const merged = mergeEntries([cardB], [cardA]);
  assert.equal(merged[0]?.extCard?.status, 'resolved');
  assert.equal(merged[0]?.extCard?.updatedAt, 2000);
});

test('ExtensionsTab & ExtensionsTabView render empty, safe-mode, and populated management UI; hash route supports settings/extensions', async () => {
  const { ExtensionsTab, ExtensionsTabView } = await importWeb<{
    ExtensionsTab: any;
    ExtensionsTabView: any;
  }>('features/settings/ExtensionsTab');
  const { parseHash, formatHash } = await importWeb<{
    parseHash: (hash: string) => { botId: string | null; settingsTab: string | null; workId: string | null };
    formatHash: (route: { botId: string | null; settingsTab: string | null; workId: string | null }) => string;
  }>('store/route');

  // Hash route round-trip for #/b/:id/settings/extensions
  const parsed = parseHash('#/b/bot-1/settings/extensions');
  assert.deepEqual(parsed, { botId: 'bot-1', settingsTab: 'extensions', workId: null });
  assert.equal(formatHash(parsed), '#/b/bot-1/settings/extensions');

  // Stateful ExtensionsTab SSR mounts cleanly without crashing (no effects run in SSR)
  const containerHtml = await renderUi(h(ExtensionsTab, { bots: [{ id: 'bot-1', name: 'ALPHA' }] }));
  assert.match(containerHtml, /data-extensions-tab/);
  assert.match(containerHtml, /功能扩展/);
  assert.match(containerHtml, /导入 \.zip/);

  const noop = () => {};
  const baseViewProps = {
    bots: [
      { id: 'bot-1', name: 'ALPHA' },
      { id: 'bot-2', name: 'BETA' },
    ],
    loading: false,
    reloading: false,
    importing: false,
    busyExtId: null,
    error: null,
    notice: null,
    expandedIds: {},
    logsByExtId: {},
    logsLoadingId: null,
    backupsByExtId: {},
    backupsLoadingId: null,
    confirmDeleteId: null,
    onReload: noop,
    onTriggerImport: noop,
    onToggleExpand: noop,
    onToggleEnabled: noop,
    onSaveScope: noop,
    onSaveConfig: noop,
    onLoadLogs: noop,
    onLoadBackups: noop,
    onRollback: noop,
    onRequestDelete: noop,
    onConfirmDelete: noop,
  };

  // Empty + safeMode banner
  const emptySafeHtml = await renderUi(
    h(ExtensionsTabView, {
      ...baseViewProps,
      extensions: [],
      safeMode: true,
    }),
  );
  assert.match(emptySafeHtml, /data-extensions-safe-mode/);
  assert.match(emptySafeHtml, /PI_BOT_SAFE_MODE=1/);
  assert.match(emptySafeHtml, /data-extensions-empty/);
  assert.match(emptySafeHtml, /尚未安装任何功能扩展/);

  // Populated expanded extension with tools, configSchema, scope, export link, and delete confirmation
  const populatedExt: ExtensionView = makeTodoExt({
    tools: [
      {
        name: 'todo_update',
        fullName: 'ext__interactive-kit__todo_update',
        description: '更新会话待办列表',
        risk: 'write',
      },
      {
        name: 'ask_card',
        fullName: 'ext__interactive-kit__ask_card',
        description: '向用户弹出交互选择卡',
        risk: 'read',
        deferred: false,
      },
    ],
    configSchema: [
      {
        key: 'remindPending',
        label: '未完成时提醒',
        type: 'boolean',
        default: true,
        description: '仍有未完成待办时注入提醒',
      },
      {
        key: 'maxItems',
        label: '最大条数',
        type: 'number',
        default: 20,
      },
    ],
    config: { remindPending: true, maxItems: 20 },
  });

  const populatedHtml = await renderUi(
    h(ExtensionsTabView, {
      ...baseViewProps,
      extensions: [populatedExt],
      safeMode: false,
      expandedIds: { 'interactive-kit': true },
      confirmDeleteId: 'interactive-kit',
    }),
  );
  assert.match(populatedHtml, /data-extension-card="interactive-kit"/);
  assert.match(populatedHtml, /ext__interactive-kit__todo_update/);
  assert.match(populatedHtml, /ext__interactive-kit__ask_card/);
  assert.match(populatedHtml, />常驻</);
  assert.match(populatedHtml, /未完成时提醒/);
  assert.match(populatedHtml, /最大条数/);
  assert.match(populatedHtml, /\/api\/extensions\/interactive-kit\/export/);
  assert.match(populatedHtml, /移入回收站（保留 7 天）/);
  assert.match(populatedHtml, /ALPHA/);
});

