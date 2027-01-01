/**
 * 外部 MCP 接入的界面文案：来源统一显示「外部接入」、不露裸 id、不显示 Bot 头像；
 * 设置页 MCP 分区展示 OAuth 2.1 已授权客户端入口、接入地址与 Claude Code / Codex 示例；
 * 登录后回跳路径只接受同源 `/oauth/authorize?...`。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import path from 'node:path';
import { h, importWeb, renderUi, webRoot } from './helpers/web.js';

const requireFromWeb = createRequire(path.join(webRoot, 'package.json'));

const { WorkCard } = await importWeb<{ WorkCard: any }>('features/board/WorkCard');
const { BotMessageEntryRow, TaskCardEntryRow } = await importWeb<{
  BotMessageEntryRow: any;
  TaskCardEntryRow: any;
}>('features/chat/entry/StructuredEntryRows');
const { describeBotMessage } = await importWeb<{ describeBotMessage: any }>('features/chat/entry/rowModel');
const { describeBotMessageTitle } = await importWeb<{ describeBotMessageTitle: any }>('features/chat/area/chatTitles');
const { McpTabView } = await importWeb<{ McpTabView: any }>('features/settings/McpTab');
const { resolveSafeOAuthReturnPath } = await importWeb<{ resolveSafeOAuthReturnPath: (search: string) => string | null }>(
  'lib/auth',
);
const { EXTERNAL_MCP_SOURCE_ID } = await import('../src/contracts/external-mcp.js');

const BOT = { id: 'bot-target', name: '目标 Bot', title: '测试' };

test('describeBotMessage：外部来源显示「外部接入」，不露裸 id', async () => {
  const info = describeBotMessage(
    { role: 'bot-message', from: EXTERNAL_MCP_SOURCE_ID, to: BOT.id, direction: 'request', text: '你好' } as any,
    BOT.id,
    (id?: string) => (id === BOT.id ? BOT : undefined),
  );
  assert.equal(info.peerName, '外部接入');
  assert.equal(info.peerBot, undefined);
  assert.equal(info.isOutgoing, false);

  const title = describeBotMessageTitle(
    { role: 'bot-message', from: EXTERNAL_MCP_SOURCE_ID, to: BOT.id, direction: 'request', text: '你好' } as any,
    BOT.id,
    (id?: string) => (id === BOT.id ? BOT : undefined),
  );
  assert.ok(title.includes('外部接入'), `弹窗标题必须折算为「外部接入」，实际：${title}`);
  assert.equal(title.includes(EXTERNAL_MCP_SOURCE_ID), false, '弹窗标题不得暴露裸 id');
});

test('BotMessageEntryRow / TaskCardEntryRow：外部来源显示中性文字，不出现裸 id 与 Bot 头像', async () => {
  const messageHtml = await renderUi(
    h(BotMessageEntryRow, {
      entry: {
        id: 'e1',
        conversationId: 'c1',
        kind: 'app.bot-message',
        role: 'bot-message',
        from: EXTERNAL_MCP_SOURCE_ID,
        to: BOT.id,
        direction: 'request',
        text: '外部消息',
        ts: 1000,
        seq: 1,
      },
      activeBotId: BOT.id,
      allBots: [BOT],
    }),
  );
  assert.ok(messageHtml.includes('外部接入'));
  assert.equal(messageHtml.includes(EXTERNAL_MCP_SOURCE_ID), false);
  assert.equal(messageHtml.includes('data-avatar-surface'), false, '外部来源不显示 Bot 头像');

  const cardHtml = await renderUi(
    h(TaskCardEntryRow, {
      entry: {
        id: 'e2',
        conversationId: 'c1',
        kind: 'app.task-card',
        role: 'task-card',
        from: EXTERNAL_MCP_SOURCE_ID,
        to: BOT.id,
        cardDirection: 'inbound',
        title: '外部派来的任务',
        taskId: 't1',
        status: 'running',
        ts: 1000,
        seq: 2,
      },
      allBots: [BOT],
    }),
  );
  assert.ok(cardHtml.includes('正在处理来自'));
  assert.ok(cardHtml.includes('外部接入'));
  assert.equal(cardHtml.includes(EXTERNAL_MCP_SOURCE_ID), false);
  assert.equal(cardHtml.includes('data-avatar-surface'), false);
});

test('WorkCard：inbound 外部来源显示「来自 外部接入」与中性图标，不露裸 id 不显示 Bot 头像', async () => {
  const html = await renderUi(
    h(WorkCard, {
      card: {
        taskId: 't1',
        title: '外部任务',
        direction: 'inbound',
        peerBotId: EXTERNAL_MCP_SOURCE_ID,
        status: 'running',
        latest: '正在处理',
        stages: [],
        decisions: [],
      },
      allBots: [BOT],
    }),
  );
  assert.ok(html.includes('来自'));
  assert.ok(html.includes('外部接入'));
  assert.equal(html.includes(EXTERNAL_MCP_SOURCE_ID), false);
  assert.equal(html.includes('data-avatar-surface'), false);
});

test('McpTabView：包含「外部接入（MCP）」OAuth 授权管理、接入地址与 Claude Code / Codex 示例', async () => {
  const html = await renderUi(
    h(McpTabView, {
      servers: [],
      loading: false,
      refreshing: false,
      error: null,
      testingName: null,
      testResultMsg: {},
      expandedTools: {},
      onRefresh: () => {},
      onAdd: () => {},
      onEdit: () => {},
      onDelete: () => {},
      onTest: () => {},
      onToggleTools: () => {},
      secrets: [],
      secretsLoading: false,
    }),
  );
  assert.ok(html.includes('外部接入（MCP）'));
  assert.ok(html.includes('https://&lt;host&gt;/mcp') || html.includes('https://<host>/mcp'));
  assert.ok(html.includes('Claude Code'));
  assert.ok(html.includes('Codex'));
  assert.ok(html.includes('claude mcp add --transport http pi-bot'));
  assert.ok(html.includes('list_bots'));
  assert.ok(html.includes('external-mcp-clients'));
  assert.ok(html.includes('external-mcp-copy-endpoint'));
  assert.ok(html.includes('external-mcp-claude-example'));
  assert.ok(html.includes('external-mcp-codex-example'));
  assert.equal(html.includes('external-mcp-create'), false, '不再有新建静态令牌按钮');
  assert.equal(html.includes('pbm_'), false, '不再有静态令牌示例');
});

test('resolveSafeOAuthReturnPath：只放行同源 /oauth/authorize 回跳', () => {
  assert.equal(
    resolveSafeOAuthReturnPath('?next=%2Foauth%2Fauthorize%3Fclient_id%3Dabc%26state%3D1'),
    '/oauth/authorize?client_id=abc&state=1',
  );
  assert.equal(resolveSafeOAuthReturnPath('?next=//evil.com/oauth/authorize'), null);
  assert.equal(resolveSafeOAuthReturnPath('?next=https://evil.com/oauth/authorize'), null);
  assert.equal(resolveSafeOAuthReturnPath('?next=/api/bots'), null);
  assert.equal(resolveSafeOAuthReturnPath('?next=/oauth/authorize\\@evil.com'), null);
  assert.equal(resolveSafeOAuthReturnPath(''), null);
});

test('McpTabView：showExternalMcpSection=false 时隐藏外部接入区块', async () => {
  const html = await renderUi(
    h(McpTabView, {
      servers: [],
      loading: false,
      refreshing: false,
      error: null,
      testingName: null,
      testResultMsg: {},
      expandedTools: {},
      onRefresh: () => {},
      onAdd: () => {},
      onEdit: () => {},
      onDelete: () => {},
      onTest: () => {},
      onToggleTools: () => {},
      secrets: [],
      secretsLoading: false,
      showExternalMcpSection: false,
    }),
  );
  assert.equal(html.includes('external-mcp-section'), false);
});

test('ExternalMcpSection：collapsibleExamples=true 时配置示例默认折叠在 details 内', async () => {
  const { ExternalMcpSection } = await importWeb<{ ExternalMcpSection: any }>('features/settings/ExternalMcpSection');
  const html = await renderUi(h(ExternalMcpSection, { collapsibleExamples: true }));
  assert.ok(html.includes('data-testid="external-mcp-examples-details"'));
  assert.ok(html.includes('<details'));
  assert.ok(!/<details[^>]*\bopen\b/.test(html), '折叠块默认不展开');
  assert.ok(html.includes('external-mcp-claude-example'));
  assert.ok(html.includes('external-mcp-codex-example'));
});

test('settings.externalMcp.endpointHint：简繁英均不再写死旧数量「三个工具 / 3 tools」', async () => {
  const fsMod = await import('node:fs');
  const pathMod = await import('node:path');
  for (const locale of ['zh-Hans', 'zh-Hant', 'en']) {
    const content = fsMod.readFileSync(
      pathMod.resolve(`web/src/lib/i18n/locales/${locale}/settingsMcp.ts`),
      'utf8',
    );
    assert.ok(!content.includes('三个工具'), `${locale} must not say 三个工具`);
    assert.ok(!content.includes('三個工具'), `${locale} must not say 三個工具`);
    assert.ok(!content.includes('Only 3 tools'), `${locale} must not say Only 3 tools`);
    assert.ok(content.includes("'settings.externalMcp.examplesSummary'"), `${locale} must define examplesSummary`);
  }
});

test('McpTab：插件启用 / 停用 / 加载失败时外部接入区块严格回退且支持撤销授权', async () => {
  const { create, act } = requireFromWeb('react-test-renderer');
  const { McpTab } = await importWeb<{ McpTab: any }>('features/settings/McpTab');
  const { slotRegistry } = await importWeb<{ slotRegistry: any }>('plugins/slotRegistry');
  const { KernelClientPluginLoader } = await importWeb<any>('plugins/clientLoader');
  const { CommandRegistry, PanelRegistry } = await importWeb<any>('plugins/workbenchRegistry');
  const { ToolLabelsRegistry } = await importWeb<any>('plugins/toolLabelsRegistry');

  const prevFetch = globalThis.fetch;
  const prevAct = (globalThis as any).IS_REACT_ACT_ENVIRONMENT;
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  const revokeCalls: string[] = [];
  let clients = [
    { clientId: 'client-1', clientName: 'Demo Client', clientType: 'dcr', scope: 'mcp:tools', authorizedAt: 1000 },
  ];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url === '/api/mcp') return new Response(JSON.stringify({ servers: [] }), { status: 200 });
    if (url === '/api/mcp/secrets') return new Response(JSON.stringify({ secrets: [] }), { status: 200 });
    if (url === '/api/external-mcp/clients') return new Response(JSON.stringify({ clients }), { status: 200 });
    if (url === '/api/external-mcp/clients/revoke') {
      const body = JSON.parse(String(init?.body ?? '{}'));
      revokeCalls.push(body.clientId);
      clients = clients.filter((c) => c.clientId !== body.clientId);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    return new Response('{}', { status: 200 });
  }) as typeof fetch;

  const flush = async () => {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 15));
    });
  };

  let tree: any;
  try {
    slotRegistry.clear();
    // 1. Plugin disabled (no slot entry) => McpTab shows ExternalMcpSection and can revoke
    await act(async () => {
      tree = create(h(McpTab));
    });
    await flush();
    assert.equal(tree.root.findAllByProps({ 'data-testid': 'external-mcp-section' }).length, 1);
    assert.equal(tree.root.findAllByProps({ 'data-testid': 'external-mcp-client-row' }).length, 1);

    // 2. Arbitrary plugin (not hardcoded ID) enables and declares hostedSections: ['external-mcp'] => McpTab hides it
    let offPlugin!: () => void;
    await act(async () => {
      offPlugin = slotRegistry.registerKeyed('app.settings.tab', 'custom-host-plugin', () => null, {
        pluginId: 'custom-host-plugin',
        meta: { id: 'custom-host-plugin', label: 'Custom', hostedSections: ['external-mcp'] },
      });
    });
    await flush();
    assert.equal(tree.root.findAllByProps({ 'data-testid': 'external-mcp-section' }).length, 0);

    // 3. Plugin disabled => McpTab shows it again
    await act(async () => {
      offPlugin();
    });
    await flush();
    assert.equal(tree.root.findAllByProps({ 'data-testid': 'external-mcp-section' }).length, 1);

    // 4. Plugin fails during apply() after registering slot => loader cleans up => McpTab still shows it & revokes
    const loader = new KernelClientPluginLoader({
      fetcher: async () => ({
        safeMode: false,
        clients: [
          {
            id: 'broken-mcp-plugin',
            name: 'broken',
            version: '0.1.0',
            clientEntry: 'client.tsx',
            bundleHash: 'h1',
            bundleUrl: '/broken.js',
            scope: { scope: 'global' },
            config: {},
            botConfigs: {},
          },
        ],
      }),
      importer: async () => ({
        default: {
          apply(ctx: any) {
            ctx.slots.registerKeyed('app.settings.tab', 'broken-mcp-plugin', () => null, {
              meta: { id: 'broken-mcp-plugin', label: 'Broken', hostedSections: ['external-mcp'] },
            });
            throw new Error('boom during apply');
          },
        },
      }),
      registry: slotRegistry,
      panels: new PanelRegistry(),
      commands: new CommandRegistry(),
      toolLabels: new ToolLabelsRegistry(),
      apiClient: async () => ({}),
      installModules: async () => {},
      onError: () => {},
    });
    await act(async () => {
      await loader.sync();
    });
    await flush();
    assert.equal(loader.getSyncState().failedIds.includes('broken-mcp-plugin'), true);
    assert.equal(tree.root.findAllByProps({ 'data-testid': 'external-mcp-section' }).length, 1);

    // Revoke works cleanly while plugin is failed/disabled
    await act(async () => {
      tree.root.findByProps({ 'data-testid': 'external-mcp-revoke-client' }).props.onClick();
    });
    await act(async () => {
      tree.root.findByProps({ 'data-testid': 'external-mcp-revoke-confirm-btn' }).props.onClick();
    });
    await flush();
    assert.deepEqual(revokeCalls, ['client-1']);
    assert.equal(tree.root.findAllByProps({ 'data-testid': 'external-mcp-client-row' }).length, 0);
  } finally {
    slotRegistry.clear();
    if (tree) {
      await act(async () => tree.unmount());
    }
    globalThis.fetch = prevFetch;
    if (prevAct === undefined) delete (globalThis as any).IS_REACT_ACT_ENVIRONMENT;
    else (globalThis as any).IS_REACT_ACT_ENVIRONMENT = prevAct;
  }
});

test('ExternalMcpToolsTab：无重复大标题、接入区在工具区之前、全开/全关样式一致并按状态禁用', async () => {
  const pathMod = await import('node:path');
  const { create, act } = requireFromWeb('react-test-renderer');
  const { KernelClientBundler } = await import('../src/kernel/host/client-bundler.js');
  const { EXTERNAL_MCP_TOOL_CATALOG, EXTERNAL_MCP_TOOL_GROUPS, createDefaultSettings } = await import(
    '../kernel-plugins/external-mcp-tools/shared/catalog.js'
  );
  const { ExternalMcpSection } = await importWeb<{ ExternalMcpSection: any }>('features/settings/ExternalMcpSection');
  const { Button } = await importWeb<{ Button: any }>('ui/Button');
  const { Select } = await importWeb<{ Select: any }>('ui/Select');
  const { Switch } = await importWeb<{ Switch: any }>('ui/Switch');

  const bundler = new KernelClientBundler();
  const compiled = await bundler.bundle(
    'external-mcp-tools',
    pathMod.resolve('kernel-plugins/external-mcp-tools'),
    'client.tsx',
  );
  assert.ok(compiled);

  const settings = createDefaultSettings();
  const fakeReact = requireFromWeb('react');
  const fakeJsx = requireFromWeb('react/jsx-runtime');
  const { PI_BOT_CLIENT_EXPORTS } = await import('../src/contracts/kernel-client.js');
  const { createPluginI18n } = await importWeb<{ createPluginI18n: any }>('plugins/createPluginI18n');
  const fakeSdk = {
    ...Object.fromEntries(PI_BOT_CLIENT_EXPORTS.map((k) => [k, () => null])),
    defineClientPlugin: (def: any) => def,
    Button,
    Select,
    Switch,
    ExternalMcpSection,
    useI18n: () => ({ locale: 'zh-Hans', t: (k: string) => k }),
    createPluginI18n,
    api: async () => ({
      settings,
      groups: EXTERNAL_MCP_TOOL_GROUPS,
      tools: EXTERNAL_MCP_TOOL_CATALOG,
      stats: {
        enabledToolCount: Object.keys(settings.enabledTools).length,
        totalToolCount: EXTERNAL_MCP_TOOL_CATALOG.length,
        rootCount: 0,
        rwRootCount: 0,
        active: true,
      },
    }),
  };

  const prevModules = (globalThis as any).__PI_BOT_MODULES__;
  const prevFetch = globalThis.fetch;
  const prevAct = (globalThis as any).IS_REACT_ACT_ENVIRONMENT;
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as any).__PI_BOT_MODULES__ = {
    react: { ...fakeReact, default: fakeReact },
    'react/jsx-runtime': fakeJsx,
    'pi-bot/client': { default: fakeSdk, ...fakeSdk },
  };
  globalThis.fetch = (async () => new Response(JSON.stringify({ clients: [] }), { status: 200 })) as typeof fetch;

  let tree: any;
  try {
    const dataUrl = `data:text/javascript;base64,${Buffer.from(compiled.code, 'utf8').toString('base64')}`;
    const mod = await import(dataUrl);
    const Tab = mod.ExternalMcpToolsTab;
    await act(async () => {
      tree = create(h(Tab));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    const json = JSON.stringify(tree.toJSON());
    assert.equal(json.includes('"type":"h2"'), false, '插件页内不得重复弹窗已有的大标题 h2');

    // ExternalMcpSection (collapsible examples) must appear BEFORE tool groups
    const extIdx = json.indexOf('external-mcp-section');
    const grpIdx = json.indexOf('external-mcp-group-fs_read');
    assert.ok(extIdx > -1 && grpIdx > -1 && extIdx < grpIdx, '接入地址/客户端区块必须在工具分组之前');
    assert.ok(json.includes('external-mcp-examples-details'), '配置示例应为折叠块');

    const findButton = (testId: string) =>
      tree.root.find((node: any) => node.type === Button && node.props['data-testid'] === testId);

    // fs_read (all 4 read tools ON by default): enable-all disabled, disable-all enabled
    const fsReadEn = findButton('external-mcp-group-fs_read-enable-all');
    const fsReadDis = findButton('external-mcp-group-fs_read-disable-all');
    assert.equal(fsReadEn.props.disabled, true);
    assert.equal(fsReadDis.props.disabled, false);
    assert.equal(fsReadEn.props.variant, fsReadDis.props.variant);

    // fs_write (all 2 write tools OFF by default): enable-all enabled, disable-all disabled
    const fsWriteEn = findButton('external-mcp-group-fs_write-enable-all');
    const fsWriteDis = findButton('external-mcp-group-fs_write-disable-all');
    assert.equal(fsWriteEn.props.disabled, false);
    assert.equal(fsWriteDis.props.disabled, true);

    // platform (4 read ON, 1 write OFF): both enabled
    const platEn = findButton('external-mcp-group-platform-enable-all');
    const platDis = findButton('external-mcp-group-platform-disable-all');
    assert.equal(platEn.props.disabled, false);
    assert.equal(platDis.props.disabled, false);
  } finally {
    if (tree) await act(async () => tree.unmount());
    globalThis.fetch = prevFetch;
    if (prevModules === undefined) delete (globalThis as any).__PI_BOT_MODULES__;
    else (globalThis as any).__PI_BOT_MODULES__ = prevModules;
    if (prevAct === undefined) delete (globalThis as any).IS_REACT_ACT_ENVIRONMENT;
    else (globalThis as any).IS_REACT_ACT_ENVIRONMENT = prevAct;
  }
});
